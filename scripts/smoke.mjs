#!/usr/bin/env node
// Starts a pi binary with every pi-crstian extension against a fake local provider
// and checks that they load: the models are discovered, and the flags exist.
// Used by CI (pi from node_modules) and by the updater (a freshly installed pi).
//
//   node scripts/smoke.mjs [path/to/pi]      (default: node_modules/.bin/pi)
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pi = process.argv[2] ?? join(root, "node_modules", ".bin", "pi");
const extensions = ["brand", "providers", "roles", "guards", "timebox", "title", "jobs", "todo", "fallback", "web", "output-schema"].flatMap((e) => ["-e", join(root, "extensions", e, "index.ts")]);

// Request bodies from model calls, so the smoke test can see which tools pi sent.
const chatRequests = [];
const server = createServer(async (req, res) => {
  if (req.method === "POST" && req.url.endsWith("/chat/completions")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    chatRequests.push(parsed);
    const { model } = parsed;
    if (model === "smoke-model") {
      res.statusCode = 429;
      res.setHeader("content-type", "application/json");
      res.setHeader("retry-after", "30");
      return res.end(JSON.stringify({ error: { message: "429 rate limit exceeded", type: "rate_limit_error" } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, finish) =>
      JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] });
    res.write(`data: ${chunk({ role: "assistant", content: "smoke backup ok" }, null)}\n\n`);
    res.write(`data: ${chunk({}, "stop")}\n\n`);
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ data: [{ id: "smoke-model", context_length: 65536 }, { id: "smoke-backup", context_length: 65536 }, { id: "smoke-embedding" }] }));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const { port } = server.address();

const dir = mkdtempSync(join(tmpdir(), "pi-crstian-smoke-"));
writeFileSync(
  join(dir, "providers.yml"),
  `providers:\n  smoke:\n    baseUrl: http://127.0.0.1:${port}/v1\n    apiKey: x\n    discovery: { type: openai-models-list }\n`,
);
mkdirSync(join(dir, "agent"), { recursive: true });
writeFileSync(join(dir, "agent", "settings.json"), JSON.stringify({ retry: { maxRetries: 0 } }));
writeFileSync(
  join(dir, "fallback.json"),
  JSON.stringify({ chains: { "smoke/smoke-model": ["smoke/smoke-backup"], "*": [] } }),
);
const env = {
  ...process.env,
  PI_CRSTIAN_PROVIDERS: join(dir, "providers.yml"),
  PI_CRSTIAN_FALLBACK: join(dir, "fallback.json"),
  XDG_CACHE_HOME: join(dir, "cache"),
  PI_CRSTIAN_ROLES: join(dir, "roles.json"),
  PI_OFFLINE: "",
};
const piArgs = (...args) => ["--agent-dir", join(dir, "agent"), "-ne", ...extensions, ...args];

const failures = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failures.push(`${name}: ${detail}`);
};

try {
  const version = (await run(pi, ["--version"], { env })).stdout.trim();
  console.log(`pi ${version} (${pi})`);

  const list = await run(pi, piArgs("--list-models", "smoke"), { env, timeout: 60_000 });
  const out = list.stdout + list.stderr;
  check("providers: discovers models from /models", out.includes("smoke-model"), out);
  check("providers: hides embedding models", !out.includes("smoke-embedding"), out);
  check("extensions load without errors", !/error|failed to load/i.test(list.stderr), list.stderr);

  const help = (await run(pi, piArgs("--help"), { env, timeout: 60_000 })).stdout;
  check("timebox: --timebox flag", help.includes("--timebox"), help);
  check("timebox: --max-cost flag", help.includes("--max-cost"), help);
  check("roles: --role flag", help.includes("--role"), help);
  check("output-schema: --output-schema flag", help.includes("--output-schema"), help);

  const fallbackExtensions = ["providers", "fallback"].flatMap((e) => ["-e", join(root, "extensions", e, "index.ts")]);
  const fallbackArgs = [
    "--agent-dir",
    join(dir, "agent"),
    "-ne",
    ...fallbackExtensions,
    "--model",
    "smoke/smoke-model",
    "-p",
    "say ok",
  ];
  const fallback = await run("bash", ["-c", '"$0" "$@" < /dev/null', pi, ...fallbackArgs], { env, timeout: 60_000 });
  const fallbackOut = fallback.stdout + fallback.stderr;
  check("fallback: switches model on 429 and continues headless", fallback.stdout.includes("smoke backup ok") && /fallback:.*switched to smoke\/smoke-backup/.test(fallback.stderr), fallbackOut);

  // One headless turn with every extension against the fake provider: its request lists the agent's tools.
  chatRequests.length = 0;
  await run("sh", ["-c", 'exec "$0" "$@" < /dev/null', pi, ...piArgs("--no-session", "-p", "say ok", "--model", "smoke/smoke-backup")], { env, timeout: 60_000 });
  const agentRequest = chatRequests.find((r) => Array.isArray(r.tools) && r.tools.length > 0) ?? {};
  const tools = new Set((agentRequest.tools ?? []).map((t) => t?.function?.name ?? t?.name));
  check("web: web_search and web_fetch are registered", tools.has("web_search") && tools.has("web_fetch"), [...tools].join(", "));
} catch (err) {
  failures.push(`pi did not run: ${err.message}`);
} finally {
  server.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} smoke check(s) failed:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("smoke: all checks passed");
