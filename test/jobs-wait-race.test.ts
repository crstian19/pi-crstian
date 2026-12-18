import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      if (String(args[0]).endsWith("sleep-2.log")) await new Promise((resolve) => setTimeout(resolve, 350));
      return handle;
    },
  };
});

import jobs from "../extensions/jobs/index.ts";

interface Tool {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: { text: string }[] }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("wait race delivery", () => {
  it("delivers a job that settles while a wait is still reading another job's log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-jobs-race-"));
    vi.stubEnv("PI_CRSTIAN_JOBS_DIR", dir);
    const tools = new Map<string, Tool>();
    const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<unknown> | unknown)[]>();
    const messages: string[] = [];
    const pi = {
      registerTool: (def: Tool & { name: string }) => tools.set(def.name, def),
      registerCommand: () => {},
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return () => {};
      },
      sendMessage: (message: { content: string }) => {
        messages.push(message.content);
      },
      getSettings: () => ({}),
    };
    const ctx = {
      cwd: dir,
      hasUI: true,
      sessionManager: { getSessionId: () => "sess", getSessionFile: () => undefined },
      ui: { setStatus: () => {}, notify: () => {} },
      signal: undefined,
    };
    jobs(pi as never);
    const call = async (name: string, params: Record<string, unknown>) => {
      const result = await tools.get(name)!.execute("call", params, new AbortController().signal, undefined, ctx);
      return result.content.map((part) => part.text).join("\n");
    };
    try {
      await call("job_start", { command: "sleep 0.25; exit 4" });
      await call("job_start", { command: "sleep 30" });
      // Make the second log non-empty so wait's read opens it (and hits the delayed open).
      writeFileSync(join(dir, "sess", "sleep-2.log"), "x\n");
      const pending = call("wait", { ids: ["sleep-1", "sleep-2"], timeout_s: 0.05 });
      let delivered = false;
      for (let i = 0; i < 200 && !delivered; i++) {
        delivered = messages.length > 0;
        if (!delivered) await sleep(10);
      }
      expect(delivered).toBe(true);
      expect(messages[0]).toContain("Background job sleep-1 (sleep 0.25; exit 4) has completed.");
      expect(messages[0]).toContain("exit code 4");
      await pending;
    } finally {
      for (const handler of handlers.get("session_shutdown") ?? []) {
        await handler({ type: "session_shutdown", reason: "quit" }, ctx);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
