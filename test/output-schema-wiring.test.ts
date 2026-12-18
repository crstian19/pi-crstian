import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import outputSchema from "../extensions/output-schema/index.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;

const SCHEMA = '{"type":"object","properties":{"answer":{"type":"number"}},"required":["answer"]}';

interface HarnessCtx {
  mode: string;
  hasPendingMessages: () => boolean;
  abortCount: () => number;
}

interface Harness {
  emit: (event: string, payload?: Record<string, unknown>) => Promise<any>;
  tool: () => { execute: (id: string, params: unknown) => Promise<any> } | undefined;
  appended: Array<{ customType: string; data: unknown }>;
  ctx: HarnessCtx;
  setFlag: (value: string | undefined) => void;
}

/** A pi with the pieces output-schema touches: flags, tools, active-tool list and appendEntry. */
function fakePi(options: { flag?: string; activeTools?: string[] } = {}): Harness {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<any> }>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const activeTools = options.activeTools ?? ["read", "bash", "final_result"];
  const flagState = { value: "flag" in options ? options.flag : SCHEMA };
  const pending = { value: false };
  const aborted = { count: 0 };
  const ctx: HarnessCtx = {
    mode: "print",
    hasPendingMessages: () => pending.value,
    abort: () => aborted.count++,
    abortCount: () => aborted.count,
    isIdle: () => true,
  } as HarnessCtx & { abort: () => void; isIdle: () => boolean };
  const pi = {
    registerFlag: () => {},
    getFlag: (name: string) => (name === "output-schema" ? flagState.value : undefined),
    on: (event: string, h: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h]);
      return () => {};
    },
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<any> }) => tools.set(tool.name, tool),
    getActiveTools: () => activeTools,
    getAllTools: () => activeTools.map((name) => ({ name })),
    appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
  } as unknown as ExtensionAPI;
  const emit = async (event: string, payload: Record<string, unknown> = {}) => {
    let last: any;
    for (const h of handlers.get(event) ?? []) last = await h({ type: event, ...payload }, ctx);
    return last;
  };
  outputSchema(pi);
  return {
    emit,
    tool: () => {
      const t = tools.get("final_result");
      if (!t) return undefined;
      return { execute: (id: string, params: unknown) => t.execute(id, params, undefined, undefined, ctx) };
    },
    appended,
    ctx,
    setFlag: (value: string | undefined) => {
      flagState.value = value;
    },
  };
}

const startSession = (h: Harness) => h.emit("session_start", { reason: "startup" });

let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  process.exitCode = undefined;
});

afterEach(() => {
  exitSpy.mockRestore();
  process.exitCode = undefined;
});

describe("output-schema wiring", () => {
  it("registers final_result only with the flag", async () => {
    const h = fakePi({ flag: undefined });
    await startSession(h);
    expect(h.tool()).toBe(undefined);
    expect(exitSpy).not.toHaveBeenCalled();
  });
  it("exits 2 when the schema is bad", async () => {
    const h = fakePi({ flag: "{broken" });
    await startSession(h);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it("exits 2 when an allowlist drops final_result from the active tools", async () => {
    const h = fakePi({ activeTools: ["read"] });
    await startSession(h);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it("marks an execute that fails strict validation as isError", async () => {
    const h = fakePi();
    await startSession(h);
    const result = await h.tool()!.execute("call_1", { answer: "not-a-number" });
    expect(result.isError).toBe(true);
  });

  it("names the remaining retries in the invalid-arguments hint (omp wording)", async () => {
    const h = fakePi();
    await startSession(h);
    const text = async () => {
      const result = await h.tool()!.execute("call_1", { answer: "not-a-number" });
      const content = result.content as Array<{ type: string; text: string }>;
      return content.map((c) => c.text).join("\n");
    };
    expect(await text()).toContain("2 retry attempt(s) remain before the run is set to fail with a schema violation");
    await h.emit("tool_execution_end", { toolName: "final_result", isError: true });
    expect(await text()).toContain("1 retry attempt(s) remain");
    await h.emit("tool_execution_end", { toolName: "final_result", isError: true });
    expect(await text()).toContain("this is the final retry before the run is set to fail with a schema violation");
  });

  it("tells the model the schema is its only way to return a result (omp wording)", async () => {
    const h = fakePi();
    await startSession(h);
    const note = await h.emit("before_agent_start", { messageType: "user", prompt: "go", systemPrompt: "base" });
    const text = note?.systemPrompt as string;
    expect(text).toContain("This is your only way to return a final result");
    expect(text).toContain("NEVER put the result in plain text or substitute a text summary");
    expect(text).toContain("MUST use exactly this shape");
    expect(text).toContain("NEVER a stringified summary");
    expect(text).toContain(JSON.stringify(JSON.parse(SCHEMA), null, 2));
  });

  it("ignores a second final_result once a result is recorded", async () => {
    const h = fakePi({ activeTools: ["final_result"] });
    h.ctx.mode = "json";
    await startSession(h);
    const first = await h.tool()!.execute("call_1", { answer: 42 });
    expect(first.isError).toBe(undefined);
    const second = await h.tool()!.execute("call_2", { answer: 7 });
    expect(second.isError).toBe(true);
    // The recorded result (and its entry) is the first one, never overwritten.
    expect(h.appended.map((e) => e.data)).toEqual([{ answer: 42 }]);
  });

  it("resets the invalid-attempt counter per run", async () => {
    const h = fakePi();
    await startSession(h);
    const invalid = () => h.emit("tool_execution_end", { toolName: "final_result", isError: true });
    await invalid();
    await invalid();
    expect(h.ctx.abortCount()).toBe(0);
    await h.emit("before_agent_start", { messageType: "user", prompt: "step 2" });
    await invalid();
    await invalid();
    // Two more invalid calls after the reset must not abort: the counter restarted.
    expect(h.ctx.abortCount()).toBe(0);
    await invalid();
    expect(h.ctx.abortCount()).toBe(1);
  });

  it("records the outcome at settle and only exits via the normal path", async () => {
    const h = fakePi();
    await startSession(h);
    await h.emit("agent_settled", { aborted: false });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(3);
    await h.emit("session_shutdown", { reason: "quit" });
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("records success at settle", async () => {
    const h = fakePi();
    await startSession(h);
    await h.tool()!.execute("call_1", { answer: 42 });
    await h.emit("agent_settled", { aborted: false });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("the last settle wins over an earlier one (multi-prompt print mode)", async () => {
    const h = fakePi();
    await startSession(h);
    // Prompt 1 produces a result; prompt 2 produces nothing: the failure must win.
    await h.tool()!.execute("call_1", { answer: 42 });
    await h.emit("agent_settled", { aborted: false });
    await h.emit("before_agent_start", { messageType: "user", prompt: "step two" });
    await h.emit("agent_settled", { aborted: false });
    expect(process.exitCode).toBe(3);
  });

  it("never calls process.exit from event handlers", async () => {
    const h = fakePi();
    await startSession(h);
    await h.emit("agent_settled", { aborted: false });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(3);
  });

  it("treats an aborted settle as failure even with a recorded result", async () => {
    const h = fakePi();
    await startSession(h);
    await h.tool()!.execute("call_1", { answer: 42 });
    await h.emit("agent_settled", { aborted: true });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(3);
  });

  it("strips post-result assistant text in print mode instead of exiting", async () => {
    const h = fakePi();
    await startSession(h);
    await h.tool()!.execute("call_1", { answer: 42 });
    const replacement = await h.emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "extra prose" }], stopReason: "stop" },
    });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(replacement?.message?.content).toEqual([]);
  });

  it("keeps tool-call messages untouched", async () => {
    const h = fakePi();
    await startSession(h);
    const replacement = await h.emit("message_end", {
      message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "final_result", arguments: {} }], stopReason: "toolUse" },
    });
    expect(replacement).toBe(undefined);
  });
});