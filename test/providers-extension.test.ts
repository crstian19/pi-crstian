import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import providers from "../extensions/providers/index.ts";
import { shared } from "../extensions/shared/state.ts";

// The provider answers 500 until `up` is set, then two models.
let up = false;
const server = createServer((_req, res) => {
  if (!up) {
    res.statusCode = 500;
    return res.end("down");
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ data: [{ id: "m1", owned_by: "corp" }, { id: "m2", owned_by: "beta" }] }));
});

const saved = { ...process.env };
beforeAll(async () => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  const dir = mkdtempSync(join(tmpdir(), "pi-crstian-ext-"));
  writeFileSync(join(dir, "providers.yml"), `providers:\n  p:\n    baseUrl: http://127.0.0.1:${port}/v1\n    apiKey: x\n    discovery: { type: openai-models-list }\n`);
  process.env.PI_CRSTIAN_PROVIDERS = join(dir, "providers.yml");
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  process.env.PI_OFFLINE = "";
});
afterAll(() => {
  server.close();
  process.env = saved;
});

describe("providers extension", () => {
  it("updates the header summary when pi's /model refresh succeeds (regression: '(down)' stuck)", async () => {
    const configs = new Map<string, { refreshModels?: (c: unknown) => Promise<unknown[]> }>();
    const pi = { registerProvider: (id: string, c: never) => configs.set(id, c), on: () => {} };
    shared().providers = [];
    await providers(pi as never);
    expect(shared().providers[0]).toMatchObject({ id: "p", source: "none", models: 0 });

    const notify = vi.fn();
    shared().notify = notify;
    up = true;
    const models = await configs.get("p")!.refreshModels!({ signal: AbortSignal.timeout(5000), allowNetwork: true, force: true });
    expect(models).toHaveLength(2);
    expect(shared().providers[0]).toMatchObject({ id: "p", source: "live", models: 2 });
    expect(notify).toHaveBeenCalled();
    expect(shared().origins?.get("p")?.get("m2")).toBe("beta");
  });
});
