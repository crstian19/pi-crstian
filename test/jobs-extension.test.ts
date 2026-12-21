import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import jobs from "../extensions/jobs/index.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

interface Tool {
  description?: string;
  execute: (id: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: unknown, ctx: unknown) => Promise<{ content: { text: string }[] }>;
}

const cleanups: (() => Promise<void>)[] = [];

function setup(
  options: {
    hasUI?: boolean;
    sessionId?: string;
    sessionFile?: string;
    thinkingLevel?: string;
    model?: { provider: string; id: string };
    settings?: Record<string, unknown> | ((dir: string) => Record<string, unknown>);
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pi-crstian-jobs-ext-"));
  vi.stubEnv("PI_CRSTIAN_JOBS_DIR", dir);
  const settings =
    typeof options.settings === "function" ? options.settings(dir) : (options.settings ?? {});
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Handler>();
  const handlers = new Map<string, Handler[]>();
  const statuses: (string | undefined)[] = [];
  const messages: { message: { customType: string; content: string; details?: unknown }; options?: unknown }[] = [];
  const pi = {
    registerTool: (def: Tool & { name: string }) => tools.set(def.name, def),
    registerCommand: (name: string, def: { handler: Handler }) => commands.set(name, def.handler),
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    sendMessage: (message: { customType: string; content: string; details?: unknown }, sendOptions?: unknown) => {
      messages.push({ message, ...(sendOptions ? { options: sendOptions } : {}) });
    },
    getSettings: () => settings,
  };
  const ctx = {
    cwd: dir,
    hasUI: options.hasUI ?? true,
    ...(options.model ? { model: options.model } : {}),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
    sessionManager: {
      getSessionId: () => options.sessionId ?? "sess",
      getSessionFile: () => options.sessionFile,
    },
    ui: {
      setStatus: (key: string, value: string | undefined) => {
        if (key === "jobs") statuses.push(value);
      },
      notify: vi.fn(),
    },
  };
  jobs(pi as never);
  const emit = async (event: string, payload: Record<string, unknown> = {}) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) result = await handler({ type: event, ...payload }, ctx);
    return result;
  };
  const call = async (name: string, params: Record<string, unknown>, signal = new AbortController().signal) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    const result = await tool.execute("call", params, signal, undefined, ctx);
    return result.content.map((c) => c.text).join("\n");
  };
  const shutdown = async () => {
    await emit("session_shutdown", { reason: "quit" });
  };
  cleanups.push(async () => {
    await shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, tools, commands, statuses, messages, ctx, emit, call, shutdown };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitUntil = async (predicate: () => boolean, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !predicate()) await new Promise((r) => setImmediate(r));
  return predicate();
};
const writeSparseTail = (path: string, marker: string, preserve = false) => {
  const bytes = Buffer.byteLength(marker, "utf8");
  const size = 3 * 1024 * 1024 * 1024;
  const fd = openSync(path, preserve ? "r+" : "w");
  try {
    ftruncateSync(fd, size);
    writeSync(fd, marker, size - bytes, "utf8");
  } finally {
    closeSync(fd);
  }
};

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.unstubAllEnvs();
});

// These tests spawn real processes and wait on them (waitUntil and job_wait allow up to
// 5 s each), so the default 5 s test timeout is shorter than one test's own waits and
// fails on a slow CI runner. Give each test room for its waits.
describe("jobs extension", { timeout: 20_000 }, () => {
  it("starts a job, logs under the session dir, shows the footer status and waits for exit", async () => {
    const f = setup();
    const started = await f.call("job_start", { command: "sleep 0.2; echo hello", name: "greet" });
    expect(started).toContain("Started sleep-1 (greet)");
    expect(f.statuses.at(-1)).toBe("jobs 1");

    const waited = await f.call("job_wait", { ids: ["sleep-1"], timeout_s: 5 });
    expect(waited).toContain("sleep-1 (greet): exited, exit code 0");
    expect(waited).toContain("hello");
    expect(f.statuses.at(-1)).toBeUndefined();
    expect(readFileSync(join(f.dir, "sess", "sleep-1.log"), "utf8")).toBe("hello\n");
  });

  it("returns new output since the last read, and until:'output' returns early", async () => {
    const f = setup();
    await f.call("job_start", { command: "printf 'alpha\\n'; sleep 0.6; printf 'beta\\n'" });

    const first = await f.call("wait", { ids: ["printf-1"], until: "output", timeout_s: 5 });
    expect(first).toContain("running");
    expect(first).toContain("alpha");
    expect(first).not.toContain("beta");

    const second = await f.call("wait", { ids: ["printf-1"], timeout_s: 5 });
    expect(second).toContain("exit code 0");
    expect(second).toContain("beta");
    expect(second).not.toContain("alpha");
  });

  it("job_output shows the current tail without waiting and marks it read", async () => {
    const f = setup();
    await f.call("job_start", { command: "for i in 1 2 3 4 5; do echo line$i; done; sleep 0.2" });
    await f.call("job_wait", { ids: ["sh-1"], timeout_s: 5 });

    const tail = await f.call("job_output", { id: "sh-1", tail: 2 });
    expect(tail).toContain("line4\nline5");
    expect(tail).not.toContain("line3");

    const waited = await f.call("job_wait", { ids: ["sh-1"], timeout_s: 1 });
    expect(waited).toContain("(no new output)");
  });

  it("job_kill sends SIGTERM to the process group and waits for the exit", async () => {
    const f = setup();
    await f.call("job_start", { command: "sleep 30" });
    const killed = await f.call("job_kill", { id: "sleep-1" });
    expect(killed).toContain("SIGTERM");
    const waited = await f.call("job_wait", { ids: ["sleep-1"], timeout_s: 5 });
    expect(waited).toContain("sleep-1: killed (SIGTERM)");
    expect(f.statuses.at(-1)).toBeUndefined();
  });

  it("aborting a wait leaves the job running", async () => {
    const f = setup();
    await f.call("job_start", { command: "sleep 30" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const before = Date.now();
    const out = await f.call("job_wait", { ids: ["sleep-1"], timeout_s: 10 }, controller.signal);
    expect(Date.now() - before).toBeLessThan(2000);
    expect(out).toContain("Wait cancelled");
    expect(out).toContain("running");
    expect(await f.call("job_list", {})).toContain("running");
  });

  it("job_list and /jobs list id, name, command, status and runtime", async () => {
    const f = setup();
    await f.call("job_start", { command: "sleep 0.5", name: "nap" });
    const listed = await f.call("job_list", {});
    expect(listed).toMatch(/sleep-1 \(nap\): running, runtime \d+(\.\d)?s: sleep 0\.5/);
    await f.commands.get("jobs")!("", f.ctx);
    expect(f.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("sleep-1 (nap)"), "info");
  });

  it("turns a bash command ending in a lone & into a job and returns omp's background notice", async () => {
    const f = setup();
    const started = await f.call("bash", { command: "sleep 0.2; echo hi &" });
    expect(started).toBe("[backgrounded as sleep-1, no deadline; result arrives as follow-up; never poll]");
    expect(f.statuses.at(-1)).toBe("jobs 1");
    const waited = await f.call("wait", { ids: ["sleep-1"], timeout_s: 5 });
    expect(waited).toContain("exited, exit code 0");
    expect(waited).toContain("hi");
  });

  it("keeps the built-in bash behaviour for commands that do not end in &", async () => {
    const f = setup();
    const out = await f.call("bash", { command: "echo plain" });
    expect(out).toContain("plain");
    expect(f.tools.has("bash")).toBe(true);
    expect(f.tools.has("wait")).toBe(true);
  });

  it("auto-delivers a settled non-quiet job with omp's async-result notice", async () => {
    const f = setup();
    await f.call("job_start", { command: "echo boom; exit 3" });
    expect(await waitUntil(() => f.messages.length > 0)).toBe(true);
    const sent = f.messages[0]!;
    expect(sent.message.customType).toBe("async-result");
    expect(sent.message.content).toContain("<system-notice>");
    expect(sent.message.content).toContain("Background job echo-boom (echo boom; exit 3) has completed.");
    expect(sent.message.content).toContain("Resume your work using the result below.");
    expect(sent.message.content).toContain("boom");
    expect(sent.message.content).toContain("exited, exit code 3");
    expect(sent.message.content).toContain("</system-notice>");
    expect(sent.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
    expect((await f.call("wait", { ids: ["echo-boom"], timeout_s: 5 })).includes("boom")).toBe(true);
    await sleep(50);
    expect(f.messages).toHaveLength(1);
  });

  it("stays silent for a quick successful job that nobody waits on", async () => {
    const f = setup();
    await f.call("job_start", { command: "echo fast" });
    let listed = "";
    for (let i = 0; i < 100; i++) {
      listed = await f.call("job_list", {});
      if (listed.includes("exited, exit code 0")) break;
      await sleep(10);
    }
    expect(listed).toContain("exited, exit code 0");
    await sleep(50);
    expect(f.messages).toEqual([]);
  });

  it("does not auto-deliver a job a wait watches", async () => {
    const f = setup();
    await f.call("job_start", { command: "sleep 0.3; exit 2" });
    const waited = await f.call("wait", { ids: ["sleep-1"], timeout_s: 5 });
    expect(waited).toContain("exit code 2");
    await sleep(100);
    expect(f.messages).toEqual([]);
  });

  it("uses omp's wait-elapsed wording when a wait times out", async () => {
    const f = setup();
    await f.call("job_start", { command: "sleep 30" });
    const out = await f.call("wait", { ids: ["sleep-1"], timeout_s: 0.2 });
    expect(out).toContain("No job finished within 200ms.");
    expect(out).toContain("Still need the result? Call `wait` again; it blocks up to 10m.");
  });

  it("kills every job of the session on session_shutdown", async () => {
    const f = setup();
    await f.call("job_start", { command: "echo $$; sleep 30" });
    const out = await f.call("job_wait", { ids: ["echo-1"], until: "output", timeout_s: 5 });
    const line = out.split("\n").find((l) => /^\d+$/.test(l.trim()));
    expect(line).toBeDefined();
    const pid = Number(line!.trim());

    await f.emit("session_shutdown", { reason: "quit" });
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await sleep(20);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });

  it("truncates a reused session log so a resumed session never reads old output as new", async () => {
    const f = setup();
    mkdirSync(join(f.dir, "sess"), { recursive: true });
    writeFileSync(join(f.dir, "sess", "echo-fresh.log"), "stale old output\n");
    await f.call("job_start", { command: "echo fresh" });
    const waited = await f.call("job_wait", { ids: ["echo-fresh"], timeout_s: 5 });
    expect(waited).toContain("fresh");
    expect(waited).not.toContain("stale old output");
  });

  it("job_output reads only the tail of a huge log", async () => {
    const f = setup();
    await f.call("job_start", { command: "true" });
    await f.call("job_wait", { ids: ["bash-1"], timeout_s: 5 });
    writeSparseTail(join(f.dir, "sess", "bash-1.log"), "TAILMARK\n");
    const out = await f.call("job_output", { id: "bash-1" });
    expect(out).toContain("TAILMARK");
    expect(out).toContain("output truncated");
    expect(out).not.toContain("(no output yet)");
  });

  it("job_wait skips a huge unread gap and reports the tail", async () => {
    const f = setup();
    await f.call("job_start", { command: "printf 'start\\n'; sleep 30" });
    const first = await f.call("wait", { ids: ["printf-1"], until: "output", timeout_s: 5 });
    expect(first).toContain("start");
    writeSparseTail(join(f.dir, "sess", "printf-1.log"), "TAILMARK\n", true);
    const second = await f.call("wait", { ids: ["printf-1"], until: "output", timeout_s: 5 });
    expect(second).toContain("TAILMARK");
    expect(second).toContain("output truncated");
  });

  it("rejects job_start commands that end with a lone &", async () => {
    const f = setup();
    await expect(f.call("job_start", { command: "sleep 5 &" })).rejects.toThrow(/must not end with '&'/);
    expect(await f.call("job_list", {})).toContain("No jobs in this session.");
  });

  it("job_kill still kills the process group after the shell leader exited", async () => {
    const f = setup();
    const pidFile = join(f.dir, "orphan.pid");
    await f.call("job_start", { command: `sleep 30 & echo $! > "${pidFile}"` });
    expect(await waitUntil(() => existsSync(pidFile))).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    const waited = await f.call("job_wait", { ids: ["sleep-1"], timeout_s: 5 });
    expect(waited).toContain("exited, exit code 0");
    expect(isAlive(pid)).toBe(true);
    const killed = await f.call("job_kill", { id: "sleep-1" });
    expect(killed).toContain("sent SIGTERM");
    expect(await waitUntil(() => !isAlive(pid))).toBe(true);
  });

  it("session_shutdown kills a still-running process group after the shell leader exited", async () => {
    const f = setup();
    const pidFile = join(f.dir, "orphan.pid");
    await f.call("job_start", { command: `sleep 30 & echo $! > "${pidFile}"` });
    expect(await waitUntil(() => existsSync(pidFile))).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await f.call("job_wait", { ids: ["sleep-1"], timeout_s: 5 });
    expect(isAlive(pid)).toBe(true);
    await f.emit("session_shutdown", { reason: "quit" });
    expect(await waitUntil(() => !isAlive(pid))).toBe(true);
  });

  it("escalates to SIGKILL when the leader exits but a child in the group ignores SIGTERM", async () => {
    const f = setup();
    const pidFile = join(f.dir, "stubborn.pid");
    await f.call("job_start", { command: `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 30' & wait` });
    expect(await waitUntil(() => existsSync(pidFile))).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await f.call("job_kill", { id: "trap-1" });
      // The leader exits on SIGTERM while the child ignores it; the escalation timer must survive.
      let leaderGone = false;
      for (let i = 0; i < 500 && !leaderGone; i++) {
        await new Promise((r) => setImmediate(r));
        leaderGone = !(await f.call("job_list", {})).includes("running");
      }
      expect(leaderGone).toBe(true);
      expect(isAlive(pid)).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await waitUntil(() => !isAlive(pid))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a per-process folder when the session has no id", async () => {
    const f = setup({ sessionId: "" });
    const started = await f.call("job_start", { command: "echo hi" });
    expect(started).toContain(join(`ephemeral-${process.pid}`, "echo-hi.log"));
  });

  it("respects cwd and works headless", async () => {
    const f = setup({ hasUI: false });
    mkdirSync(join(f.dir, "sub"));
    await f.call("job_start", { command: "pwd", cwd: "sub" });
    const out = await f.call("job_wait", { ids: ["pwd-1"], timeout_s: 5 });
    expect(out).toContain(join(f.dir, "sub"));
    expect(out).toContain("exit code 0");
  });

  it("reports a timeout kill and an outside signal kill, but stays silent for job_kill", async () => {
    const f = setup();
    await f.call("bash", { command: "sleep 30 &", timeout: 0.1 });
    expect(await waitUntil(() => f.messages.length > 0)).toBe(true);
    expect(f.messages[0]!.message.content).toContain("Background job sleep-1");
    expect(f.messages[0]!.message.content).toMatch(/killed \(SIGTERM\)/);
    expect(f.messages[0]!.message.content).toContain("Output:");

    const g = setup();
    await g.call("job_start", { command: "echo bye; kill -KILL $$" });
    expect(await waitUntil(() => g.messages.length > 0)).toBe(true);
    expect(g.messages[0]!.message.content).toContain("bye");
    expect(g.messages[0]!.message.content).toContain("killed (SIGKILL)");

    const h = setup();
    await h.call("job_start", { command: "sleep 30" });
    await h.call("job_kill", { id: "sleep-1" });
    let listed = "";
    for (let i = 0; i < 100; i++) {
      listed = await h.call("job_list", {});
      if (listed.includes("killed")) break;
      await sleep(10);
    }
    expect(listed).toContain("killed");
    await sleep(50);
    expect(h.messages).toEqual([]);
  });

  it("always delivers the follow-up promised by a bash cmd & notice, even for a quick success", async () => {
    const f = setup();
    const notice = await f.call("bash", { command: "echo quick &" });
    expect(notice).toContain("result arrives as follow-up");
    expect(await waitUntil(() => f.messages.length > 0)).toBe(true);
    expect(f.messages[0]!.message.content).toContain("Background job echo-quick (echo quick &) has completed.");
    expect(f.messages[0]!.message.content).toContain("exited, exit code 0");
  });

  it("uses the configured shell, prefix and PI_* env in bash and background jobs", async () => {
    const f = setup({
      sessionId: "sess-env",
      sessionFile: "/tmp/pi-session.jsonl",
      thinkingLevel: "high",
      model: { provider: "acme", id: "m1" },
      settings: (dir) => {
        const script = join(dir, "custom-shell.sh");
        writeFileSync(script, '#!/bin/sh\necho CUSTOM-SHELL >&2\nexec /bin/bash "$@"\n');
        chmodSync(script, 0o755);
        return { shellPath: script, shellCommandPrefix: "export PREFIXED=42" };
      },
    });
    const started = await f.call("job_start", {
      command: "echo \"id=$PI_SESSION_ID file=$PI_SESSION_FILE prov=$PI_PROVIDER model=$PI_MODEL think=$PI_REASONING_LEVEL prefix=$PREFIXED\"",
    });
    const id = /Started (\S+)/.exec(started)![1]!;
    const waited = await f.call("wait", { ids: [id], timeout_s: 5 });
    expect(waited).toContain("id=sess-env file=/tmp/pi-session.jsonl prov=acme model=m1 think=high prefix=42");
    expect(waited).toContain("CUSTOM-SHELL");

    const bgNotice = await f.call("bash", { command: "echo bg=$PREFIXED &" });
    const bgId = /\[backgrounded as (\S+),/.exec(bgNotice)![1]!;
    const bgWait = await f.call("wait", { ids: [bgId], timeout_s: 5 });
    expect(bgWait).toContain("bg=42");
    expect(bgWait).toContain("CUSTOM-SHELL");

    const plain = await f.call("bash", { command: "echo plain=$PREFIXED" });
    expect(plain).toContain("plain=42");
    expect(plain).toContain("CUSTOM-SHELL");
  });

  it("keeps a job watched until every concurrent wait on it finishes", async () => {
    const f = setup();
    await f.call("job_start", { command: "sleep 0.2; exit 5" });
    const first = f.call("wait", { ids: ["sleep-1"], timeout_s: 0.05 });
    const second = f.call("wait", { ids: ["sleep-1"], timeout_s: 5 });
    const [a, b] = await Promise.all([first, second]);
    expect(a).toContain("No job finished");
    expect(b).toContain("exit code 5");
    await sleep(100);
    expect(f.messages).toEqual([]);
  });

  it("waits for every background job of a bash cmd & call, not just the last", async () => {
    const f = setup();
    const notice = await f.call("bash", { command: "(sleep 0.35; echo one) & (sleep 0.05; echo two) &" });
    const id = /\[backgrounded as (\S+),/.exec(notice)![1]!;
    const before = Date.now();
    const waited = await f.call("wait", { ids: [id], timeout_s: 3 });
    expect(Date.now() - before).toBeGreaterThanOrEqual(300);
    expect(waited).toContain("exit code 0");
    expect(waited).toContain("one");
    expect(waited).toContain("two");
  });

  it("uses the headless wait description when ctx.hasUI is false", async () => {
    const headless = setup({ hasUI: false });
    await headless.emit("session_start", { reason: "startup" });
    const headlessDesc = headless.tools.get("wait")?.description ?? "";
    expect(headlessDesc).toContain("Need a shell child's result before your final answer? `wait` now; it will not keep the run open.");
    expect(headlessDesc).not.toContain("End your turn");

    const interactive = setup({ hasUI: true });
    await interactive.emit("session_start", { reason: "startup" });
    expect(interactive.tools.get("wait")?.description ?? "").toContain("End your turn");
  });

  it("returns on the first settled job by default and leaves consumed jobs out", async () => {
    const f = setup();
    await f.call("job_start", { command: "sleep 30" });
    await f.call("job_start", { command: "sleep 0.1; exit 4" });
    const before = Date.now();
    const out = await f.call("wait", { timeout_s: 0.8 });
    expect(Date.now() - before).toBeLessThan(700);
    expect(out).not.toContain("No job finished");
    expect(out).toContain("exit code 4");

    const g = setup();
    await g.call("job_start", { command: "echo done; exit 4" });
    const first = await g.call("wait", { ids: ["echo-done"], timeout_s: 5 });
    expect(first).toContain("exit code 4");
    expect(await g.call("wait", { timeout_s: 0.1 })).toBe("No jobs in this session.");
  });

  it("clears a settled job's pid so shutdown never signals a reused process group", async () => {
    const f = setup();
    await f.call("job_start", { command: "echo $$" });
    const out = await f.call("wait", { ids: ["echo-1"], timeout_s: 5 });
    const line = out.split("\n").find((l) => /^\d+$/.test(l.trim()));
    expect(line).toBeDefined();
    const pid = Number(line!.trim());
    const spy = vi.spyOn(process, "kill");
    try {
      await f.emit("session_shutdown", { reason: "quit" });
      const calls = spy.mock.calls.filter(([target]) => target === -pid || target === pid);
      expect(calls).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

});
