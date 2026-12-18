import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const piBin = join(root, "node_modules", ".bin", "pi");

type Reply = { text?: string; toolArgs?: string; twoTools?: string[] };

let server: Server;
let baseUrl: string;
let dir: string;
/** Replies the fake provider hands out, one per chat request. */
let replies: Reply[] = [];
let chatRequests = 0;

const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
  `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

const sse = (reply: Reply): string => {
  if (reply.twoTools !== undefined) {
    const [first, second] = reply.twoTools;
    return (
      chunk(
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { index: 0, id: "call_1", type: "function", function: { name: "final_result", arguments: "" } },
            { index: 1, id: "call_2", type: "function", function: { name: "final_result", arguments: "" } },
          ],
        },
        null,
      ) +
      chunk({ tool_calls: [{ index: 0, function: { arguments: first } }] }, null) +
      chunk({ tool_calls: [{ index: 1, function: { arguments: second } }] }, null) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    );
  }
  if (reply.toolArgs !== undefined) {
    return (
      chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "final_result", arguments: "" } }] }, null) +
      chunk({ tool_calls: [{ index: 0, function: { arguments: reply.toolArgs } }] }, null) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n"
    );
  }
  return chunk({ role: "assistant", content: reply.text ?? "done" }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
};

const run = (args: string[]): Promise<{ stdout: string; stderr: string; code: number }> =>
  new Promise((done) => {
    const child = spawn(
      piBin,
      ["-ne", "-e", join(root, "extensions", "providers", "index.ts"), "-e", join(root, "extensions", "output-schema", "index.ts"), ...args],
      { env: { ...process.env, PI_CRSTIAN_PROVIDERS: join(dir, "providers.yml"), XDG_CACHE_HOME: join(dir, "cache"), PI_OFFLINE: "" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const killer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (code) => {
      clearTimeout(killer);
      done({ stdout, stderr, code: code ?? 1 });
    });
  });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "pi-crstian-output-schema-"));
  server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "smoke-model", context_length: 65536 }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      chatRequests++;
      const reply = replies.shift() ?? { text: "no more replies" };
      res.setHeader("content-type", "text/event-stream");
      res.end(sse(reply));
    });
  });
  await new Promise<void>((ok) => {
    server.listen(0, "127.0.0.1", ok);
  });
  const { port } = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${port}`;
  writeFileSync(
    join(dir, "providers.yml"),
    `providers:\n  smoke:\n    baseUrl: ${baseUrl}/v1\n    apiKey: x\n    discovery: { type: openai-models-list }\n`,
  );
});

afterAll(() => server.close());

const schema = '{"type":"object","properties":{"answer":{"type":"number"}},"required":["answer"]}';
const model = ["--model", "smoke/smoke-model"];
const base = () => ["--agent-dir", join(dir, "agent"), "-p", ...model];

describe("output-schema extension (fake provider)", () => {
  vi.setConfig({ testTimeout: 90_000 });

  it("prints only the result JSON and exits 0 on a valid final_result", async () => {
    replies = [{ toolArgs: '{"answer":42}' }];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "--output-schema", schema, "What is 6*7?"]);
    expect(code).toBe(0);
    expect(stdout).toBe('{"answer":42}\n');
    expect(chatRequests).toBe(1);
  });

  it("accepts a JTD schema and converts it before use", async () => {
    // JTD has no `required` keyword: properties are required and closed by default; int32 becomes integer.
    const jtd = '{"properties":{"answer":{"type":"int32"}}}';
    replies = [{ toolArgs: '{"answer":42}' }];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "--output-schema", jtd, "go"]);
    expect(code).toBe(0);
    expect(stdout).toBe('{"answer":42}\n');
    expect(chatRequests).toBe(1);
  });

  it("retries on invalid arguments and accepts the fixed call", async () => {
    replies = [{ toolArgs: '{"wrong":1}' }, { toolArgs: '{"answer":7}' }];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "--output-schema", schema, "go"]);
    expect(code).toBe(0);
    expect(stdout).toBe('{"answer":7}\n');
    expect(chatRequests).toBe(2);
  });

  it("exits 3 with empty stdout when the model never calls final_result", async () => {
    replies = [{ text: "I will not use tools." }];
    chatRequests = 0;
    const { stdout, stderr, code } = await run([...base(), "--output-schema", schema, "go"]);
    expect(code).toBe(3);
    expect(stdout).toBe("");
    expect(stderr).toContain("did not return a valid final result");
  });

  it("exits 2 with empty stdout on a bad schema, before any model call", async () => {
    for (const bad of ["not json", '{"type":"array"}', "[1,2]"]) {
      chatRequests = 0;
      const { stdout, stderr, code } = await run([...base(), "--output-schema", bad, "go"]);
      expect(code, bad).toBe(2);
      expect(stdout, bad).toBe("");
      expect(stderr, bad).toContain("output-schema:");
      expect(chatRequests, bad).toBe(0);
    }
  });

  it("does nothing without the flag", async () => {
    replies = [{ text: "plain answer" }];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "go"]);
    expect(code).toBe(0);
    expect(stdout).toContain("plain answer");
  });

  it("puts the result in an output_schema_result entry in json mode", async () => {
    replies = [{ toolArgs: '{"answer":3}' }];
    chatRequests = 0;
    const { stdout, code } = await run(["--agent-dir", join(dir, "agent"), "--mode", "json", ...model, "--output-schema", schema, "go"]);
    expect(code).toBe(0);
    const entry = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; entry?: { customType?: string; data?: unknown } })
      .find((event) => event.type === "entry_appended" && event.entry?.customType === "output_schema_result");
    expect(entry?.entry?.data).toEqual({ answer: 3 });
  });

  it("decides after the last of several prompts, not after the first", async () => {
    // Prompt 1 ends without a result; prompt 2 produces it. The settle of prompt 1 must not exit.
    replies = [{ text: "working on it" }, { toolArgs: '{"answer":42}' }];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "--output-schema", schema, "step one", "step two"]);
    expect(code).toBe(0);
    expect(stdout).toBe('{"answer":42}\n');
    expect(chatRequests).toBe(2);
  });

  it("does not keep a stale result from an earlier prompt", async () => {
    // Prompt 1 produces a result, prompt 2 does not: the last run decides, so no stale JSON.
    replies = [{ toolArgs: '{"answer":42}' }, { text: "nothing here" }];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "--output-schema", schema, "step one", "step two"]);
    expect(code).toBe(3);
    expect(stdout).toBe("");
    expect(chatRequests).toBe(2);
  });

  it("resets the invalid-attempt counter for each prompt", async () => {
    // Prompt 1: two invalid calls then a valid result. Prompt 2: three invalid calls, which must
    // abort prompt 2 (fresh counter) and not be saved by prompt 1's result.
    replies = [
      { toolArgs: '{"wrong":1}' },
      { toolArgs: '{"wrong":2}' },
      { toolArgs: '{"answer":42}' },
      { toolArgs: '{"wrong":3}' },
      { toolArgs: '{"wrong":4}' },
      { toolArgs: '{"wrong":5}' },
    ];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "--output-schema", schema, "step one", "step two"]);
    // Prompt 2 aborts: no valid JSON on stdout; pi's own aborted-run exit code (1) stands.
    expect(code).not.toBe(0);
    expect(stdout).toBe("");
    expect(chatRequests).toBe(6);
  });

  it("keeps the first result when the model calls final_result twice in one batch", async () => {
    replies = [{ twoTools: ['{"answer":42}', '{"answer":7}'] }];
    chatRequests = 0;
    const { stdout, code } = await run([...base(), "--output-schema", schema, "go"]);
    expect(code).toBe(0);
    expect(stdout).toBe('{"answer":42}\n');
  });

  it("exits 2 when a tool allowlist drops final_result, before any model call", async () => {
    replies = [{ toolArgs: '{"answer":42}' }];
    chatRequests = 0;
    const { stdout, stderr, code } = await run([...base(), "--tools", "read", "--output-schema", schema, "go"]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("final_result");
    expect(chatRequests).toBe(0);
  });
});