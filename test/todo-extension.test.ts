import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import todo from "../extensions/todo/index.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

interface ToolDef {
  name: string;
  promptGuidelines?: string[];
  prepareArguments?: (args: unknown) => unknown;
  execute: (id: string, params: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text?: string }>;
    details?: unknown;
    isError?: boolean;
  }>;
}

/** A completed run with open items: exactly what agent_before_settle sees in pi. */
const boundaryContext = (closingText = "Done with the refactor.") => ({
  contextEntries: [],
  contextMessages: [],
  llmMessages: [{ role: "assistant", content: [{ type: "text", text: closingText }] }],
  pendingMessages: [],
  canContinue: true,
});

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const tools: ToolDef[] = [];
  const statuses = new Map<string, string | undefined>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const steered: Array<{ customType?: string; content: string; display?: boolean }> = [];

  const pi = {
    on: (event: string, h: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h]);
      return () => {};
    },
    registerTool: (def: ToolDef) => tools.push(def),
    registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, def),
    sendMessage: (message: { customType?: string; content: string; display?: boolean }) => steered.push(message),
  } as unknown as ExtensionAPI;

  const entries: Array<Record<string, unknown>> = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: { getBranch: () => entries },
    ui: {
      setStatus: (key: string, text?: string) => statuses.set(key, text),
      notify: () => {},
      custom: async () => {},
    },
  };

  const emit = async (event: string, payload: Record<string, unknown> = {}) => {
    let result: unknown;
    for (const h of handlers.get(event) ?? []) {
      const r = await h({ type: event, entries: [], ...payload }, ctx);
      if (r !== undefined) result = r;
    }
    return result;
  };
  const tool = () => {
    const t = tools.find((x) => x.name === "todo");
    if (!t) throw new Error("todo tool not registered");
    return t;
  };
  /** Runs the tool through prepareArguments, like pi does before execute. */
  const call = async (params: Record<string, unknown>) => {
    const t = tool();
    const prepared = (t.prepareArguments ? t.prepareArguments(params) : params) as Record<string, unknown>;
    return t.execute("call-1", prepared);
  };
  return { pi, ctx, emit, entries, statuses, commands, steered, call, tool };
}

describe("todo extension", () => {
  it("registers the tool, the command and prompt guidelines", () => {
    const f = fakePi();
    todo(f.pi);
    const def = f.tool();
    expect(def.name).toBe("todo");
    expect(def.promptGuidelines?.length).toBeGreaterThan(0);
    expect(def.promptGuidelines?.every((g) => g.includes("todo"))).toBe(true);
    expect(f.commands.has("todos")).toBe(true);
  });

  it("init flow keeps one in_progress and updates the footer", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");

    const init = await f.call({ op: "init", items: ["write tests", "write code"] });
    expect(init.isError).toBeUndefined();
    expect(f.statuses.get("todo")).toBe("todo 0/2");
    // normalizeInProgressTask auto-starts the first pending task
    const details = init.details as { op: string; phases: Array<{ tasks: Array<{ status: string }> }> };
    expect(details.op).toBe("init");
    expect(details.phases[0]?.tasks.map((t) => t.status)).toEqual(["in_progress", "pending"]);

    await f.call({ op: "start", task: "write code" });
    const done = await f.call({ op: "done", task: "write tests" });
    const afterDone = done.details as { phases: Array<{ tasks: Array<{ status: string }> }> };
    expect(afterDone.phases[0]?.tasks.map((t) => t.status)).toEqual(["completed", "in_progress"]);
    expect(f.statuses.get("todo")).toBe("todo 1/2");

    await f.call({ op: "done", task: "write code" });
    expect(f.statuses.get("todo")).toBe("todo ✓ 2/2");
  });

  it("repairs a missing op with an unambiguous payload", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    const repaired = await f.call({ items: ["a", "b"] }); // no op, empty list → init
    expect((repaired.details as { op: string }).op).toBe("init");
  });

  it("reconstructs the list from the branch on session_start, skipping view and errors", async () => {
    const f = fakePi();
    todo(f.pi);
    f.entries.push(
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo",
          isError: true,
          details: { op: "done", phases: [{ name: "A", tasks: [{ content: "gone", status: "pending" }] }] },
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo",
          details: { op: "view", phases: [{ name: "A", tasks: [{ content: "not durable", status: "pending" }] }] },
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo",
          details: { op: "init", phases: [{ name: "A", tasks: [{ content: "real", status: "pending" }] }] },
        },
      },
    );
    await f.emit("session_start");
    const result = await f.call({ op: "view" });
    expect(result.content[0]?.text).toContain("- [ ] real");
  });

  it("reminds before settling with open items, at most three times per prompt", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["still open"] });

    const settle = () => f.emit("agent_before_settle", { outcome: "completed", context: boundaryContext() });
    const first = (await settle()) as { continue?: boolean; entries: unknown[] } | undefined;
    expect(first?.continue).toBe(true);
    expect(first?.entries.at(-1)).toMatchObject({ type: "custom_message", display: false });
    expect(JSON.stringify(first?.entries.at(-1))).toContain("(Reminder 1/3)");
    // The second reminder waits for a tool call after the first.
    expect(await settle()).toBeUndefined();
    await f.emit("tool_result", { toolName: "bash", isError: false });
    const second = (await settle()) as { continue?: boolean } | undefined;
    expect(second?.continue).toBe(true);
    await f.emit("tool_result", { toolName: "bash", isError: false });
    expect(((await settle()) as { continue?: boolean } | undefined)?.continue).toBe(true);
    await f.emit("tool_result", { toolName: "bash", isError: false });
    expect(await settle()).toBeUndefined();

    // a new user prompt resets the cap
    await f.emit("before_agent_start", { messageType: "user", prompt: "again" });
    expect(((await settle()) as { continue?: boolean } | undefined)?.continue).toBe(true);
  });

  it("never reminds before settle when the run was aborted", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["open"] });
    // Real order: agent_before_settle carries the outcome; agent_settled fires after.
    expect(await f.emit("agent_before_settle", { outcome: "aborted", context: boundaryContext() })).toBeUndefined();
  });

  it("never reminds before settle when the run ended in error", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["open"] });
    // A 429/500 must not get two more requests fired into the same rate limit.
    expect(await f.emit("agent_before_settle", { outcome: "error", context: boundaryContext() })).toBeUndefined();
  });

  it("never reminds before settle when the context cannot continue", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["open"] });
    const event = { outcome: "completed", context: { ...boundaryContext(), canContinue: false } };
    expect(await f.emit("agent_before_settle", event)).toBeUndefined();
  });

  it("stays silent when the closing turn asks the user a question", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["open"] });
    const event = { outcome: "completed", context: boundaryContext("Which option should I take?") };
    expect(await f.emit("agent_before_settle", event)).toBeUndefined();
  });

  it("steers a hidden nudge after 12 successful mutating results without touching todo", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["open"] });
    for (let i = 0; i < 11; i++) await f.emit("tool_result", { toolName: "bash", isError: false });
    expect(f.steered).toHaveLength(0);
    await f.emit("tool_result", { toolName: "bash", isError: false }); // 12th mutation steers
    expect(f.steered).toHaveLength(1);
    expect(f.steered[0]).toMatchObject({ customType: "todo-mid-run-nudge", display: false });
    expect(f.steered[0]?.content).toContain("1 todo item still open");
    // errors and reads do not count
    f.steered.length = 0;
    for (let i = 0; i < 30; i++) await f.emit("tool_result", { toolName: "read", isError: false });
    for (let i = 0; i < 10; i++) await f.emit("tool_result", { toolName: "bash", isError: true });
    expect(f.steered).toHaveLength(0);
    // a todo result resets the chain
    for (let i = 0; i < 11; i++) await f.emit("tool_result", { toolName: "bash", isError: false });
    await f.emit("tool_result", { toolName: "todo", isError: false });
    for (let i = 0; i < 11; i++) await f.emit("tool_result", { toolName: "bash", isError: false });
    expect(f.steered).toHaveLength(0);
    await f.emit("tool_result", { toolName: "bash", isError: false });
    expect(f.steered).toHaveLength(1);
  });

  it("/todos writes the Markdown checklist to stdout in print mode (notify is a no-op there)", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["a", "b"] });
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      await f.commands.get("todos")?.handler("", { ...f.ctx, mode: "print" });
    } finally {
      spy.mockRestore();
    }
    const out = writes.join("");
    expect(out).toContain("# Tasks");
    expect(out).toContain("- [/] a");
    expect(out).toContain("- [ ] b");
  });

  it("errors never corrupt the list", async () => {
    const f = fakePi();
    todo(f.pi);
    await f.emit("session_start");
    await f.call({ op: "init", items: ["only one"] });
    const bad = await f.call({ op: "done", task: "nope" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]?.text).toContain("not found");
    const list = await f.call({ op: "view" });
    expect(list.content[0]?.text).toContain("- [ ] only one");
    expect(f.statuses.get("todo")).toBe("todo 0/1");
  });
});