import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readCachedList, writeCachedList } from "../extensions/providers/cache.ts";
import { ConfigError, parseProvidersConfig, type ProviderSettings } from "../extensions/providers/config.ts";
import {
  buildModels,
  FALLBACK_CONTEXT_WINDOW,
  FALLBACK_MAX_TOKENS,
  fetchModelList,
  globToRegExp,
  modelOrigins,
  resolveApiKey,
} from "../extensions/providers/discovery.ts";

const OMP_STYLE = `
providers:
  acme:
    baseUrl: https://ai.acme.example/v1/
    api: openai-completions
    apiKey: $FOSC_API_KEY
    compat:
      supportsDeveloperRole: true
    discovery:
      type: openai-models-list
    modelOverrides:
      kimi-k3.1-pro:
        name: Example Kimi K3.1 Pro
        reasoning: true
        contextWindow: 1048576
        maxTokens: 32768
        cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 }
`;

function provider(overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    id: "p",
    baseUrl: "https://example.test/v1",
    api: "openai-completions",
    exclude: ["*embed*"],
    defaults: {},
    modelOverrides: {},
    models: [],
    discovery: { type: "openai-models-list" },
    ...overrides,
  };
}

describe("parseProvidersConfig", () => {
  it("reads an omp models.yml unchanged", () => {
    const [acme] = parseProvidersConfig(OMP_STYLE);
    expect(acme.id).toBe("acme");
    expect(acme.baseUrl).toBe("https://ai.acme.example/v1");
    expect(acme.apiKey).toBe("$FOSC_API_KEY");
    expect(acme.discovery).toEqual({ type: "openai-models-list" });
    expect(acme.modelOverrides["kimi-k3.1-pro"].reasoning).toBe(true);
    expect(acme.exclude).toEqual(["*embed*", "*rerank*", "*whisper*", "*kokoro*", "*flux*", "*-image*"]);
  });

  it.each([
    ["missing baseUrl", "providers:\n  x:\n    api: openai-completions\n"],
    ["unknown discovery type", "providers:\n  x:\n    baseUrl: http://a\n    discovery: { type: magic }\n"],
    ["models without id", "providers:\n  x:\n    baseUrl: http://a\n    models: [{ name: no-id }]\n"],
    ["providers as a list", "providers:\n  - x\n"],
  ])("rejects %s", (_name, text) => {
    expect(() => parseProvidersConfig(text)).toThrow(ConfigError);
  });

  it("treats an empty file as no providers", () => {
    expect(parseProvidersConfig("")).toEqual([]);
  });
});

describe("modelOrigins", () => {
  it("maps each model to its upstream when the list mixes them", () => {
    const list = [{ id: "glm5.4", owned_by: "corp" }, { id: "abl", owned_by: "beta" }, { id: "bare" }];
    expect([...modelOrigins(list)]).toEqual([["glm5.4", "corp"], ["abl", "beta"]]);
  });

  it("is empty when every model says the same", () => {
    expect(modelOrigins([{ id: "a", owned_by: "openai" }, { id: "b", owned_by: "openai" }]).size).toBe(0);
  });

  it("never yields text that could break the terminal, whatever the server sends", async () => {
    const owner = fc.oneof(fc.string({ unit: "binary" }), fc.constantFrom("corp", "\x1b[31mred", "a\nb", "", " "), fc.anything());
    await fc.assert(
      fc.property(fc.array(fc.record({ id: fc.string(), owned_by: owner })), (list) => {
        for (const o of modelOrigins(list as never).values()) expect(o).toMatch(/^[\w.-]{1,40}$/);
      }),
    );
  });
});

describe("buildModels", () => {
  it("uses the context size the server reports when there is no override", () => {
    const [m] = buildModels(provider(), [{ id: "glm", context_length: 1_048_576 }]);
    expect(m).toMatchObject({ id: "glm", name: "glm", contextWindow: 1_048_576, maxTokens: FALLBACK_MAX_TOKENS, reasoning: false });
  });

  it("accepts images by default, so nobody has to declare it", () => {
    const [m] = buildModels(provider(), [{ id: "any" }]);
    expect(m.input).toEqual(["text", "image"]);
  });

  it("gives every model its own input list (regression: one shared array)", () => {
    const [a, b] = buildModels(provider(), [{ id: "a" }, { id: "b" }]);
    a.input.pop();
    expect(b.input).toEqual(["text", "image"]);
    expect(buildModels(provider(), [{ id: "c" }])[0].input).toEqual(["text", "image"]);
  });

  it("keeps text-only when the config says so, per model or for the provider", () => {
    const [perModel] = buildModels(provider({ modelOverrides: { t: { input: ["text"] } } }), [{ id: "t" }]);
    const [perProvider] = buildModels(provider({ defaults: { input: ["text"] } }), [{ id: "t" }]);
    expect(perModel.input).toEqual(["text"]);
    expect(perProvider.input).toEqual(["text"]);
  });

  it("skips models whose LiteLLM mode is not chat, and known non-chat families by name", () => {
    const list = [
      { id: "glm", mode: "chat" },
      { id: "plain" },
      { id: "qwen3-embedding", mode: "embedding" },
      { id: "kokoro", mode: "audio_speech" },
      { id: "speech-to-text", mode: "audio_transcription" },
      { id: "flux-2-klein" },
      { id: "qwen-image-2.1" },
    ];
    const p = parseProvidersConfig("providers:\n  n:\n    baseUrl: http://a\n    discovery: { type: openai-models-list }\n")[0];
    expect(buildModels(p, list).map((m) => m.id)).toEqual(["glm", "plain"]);
  });

  it("reads LiteLLM's max_input_tokens as the context window", () => {
    const [m] = buildModels(provider(), [{ id: "n", max_input_tokens: 262_144 }]);
    expect(m.contextWindow).toBe(262_144);
  });

  it("reads the cost the gateway publishes (dollars per million tokens)", () => {
    const cost = { input: 0.21, output: 0.84, cacheRead: 0.0042, cacheWrite: 0 };
    const [m] = buildModels(provider(), [{ id: "deepseek-v4-flash", cost }]);
    expect(m.cost).toEqual(cost);
  });

  it("fills a missing cache rate with 0 and keeps a configured cost over the published one", () => {
    const [published] = buildModels(provider(), [{ id: "a", cost: { input: 1, output: 2 } }]);
    expect(published.cost).toEqual({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
    // regression: a null cache rate used to throw the whole price away
    const [nulled] = buildModels(provider(), [{ id: "b", cost: { input: 1.6, output: 4.8, cacheRead: 0.2, cacheWrite: null } } as never]);
    expect(nulled.cost).toEqual({ input: 1.6, output: 4.8, cacheRead: 0.2, cacheWrite: 0 });
    const mine = { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 };
    const [configured] = buildModels(provider({ modelOverrides: { a: { cost: mine } } }), [{ id: "a", cost: { input: 1, output: 2 } }]);
    expect(configured.cost).toEqual(mine);
  });

  it("ignores a published cost that is not a usable price", () => {
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const cost of [{ input: -1, output: 1 }, { input: 1 }, { input: "1", output: 2 }, { input: Number.NaN, output: 1 }, null, 3]) {
      const [m] = buildModels(provider(), [{ id: "a", cost } as never]);
      expect(m.cost).toEqual(zero);
    }
  });

  it("falls back to safe sizes when the server says nothing", () => {
    const [m] = buildModels(provider(), [{ id: "bare" }]);
    expect(m.contextWindow).toBe(FALLBACK_CONTEXT_WINDOW);
  });

  it("applies defaults, then the per-model override, then provider compat", () => {
    const [m] = buildModels(
      provider({
        compat: { supportsDeveloperRole: true },
        defaults: { reasoning: true, maxTokens: 8000 },
        modelOverrides: { kimi: { name: "Kimi", maxTokens: 32768, compat: { supportsStore: false } } },
      }),
      [{ id: "kimi", context_length: 1_048_576 }],
    );
    expect(m).toMatchObject({ name: "Kimi", reasoning: true, maxTokens: 32768 });
    expect(m.compat).toEqual({ supportsDeveloperRole: true, supportsStore: false });
  });

  it("hides embedding models and keeps static models", () => {
    const ids = buildModels(provider({ models: [{ id: "local-only" }] }), [{ id: "qwen3-embedding" }, { id: "glm" }]).map((m) => m.id);
    expect(ids).toEqual(["glm", "local-only"]);
  });

  it("never lets maxTokens exceed the context window", () => {
    const [m] = buildModels(provider({ modelOverrides: { tiny: { maxTokens: 50_000 } } }), [{ id: "tiny", context_length: 4096 }]);
    expect(m.maxTokens).toBe(4096);
  });
});

describe("buildModels properties", () => {
  const id = fc.oneof(fc.constantFrom("glm", "qwen3-embedding", "kimi", "a.b", "x*y", "rerank-v2", ""), fc.string({ maxLength: 12 }));
  const size = fc.oneof(fc.constant(undefined), fc.integer({ min: -5, max: 2_000_000 }), fc.constant(Number.NaN), fc.double());
  const discovered = fc.array(fc.record({ id, context_length: size, max_model_len: size }, { requiredKeys: ["id"] }), { maxLength: 30 });
  const overrides = fc.dictionary(id, fc.record({ maxTokens: size, contextWindow: size, name: fc.string() }, { requiredKeys: [] }));

  it("returns unique ids, no excluded ids, and sizes pi accepts", async () => {
    await fc.assert(
      fc.property(discovered, overrides, (list, modelOverrides) => {
        const p = provider({ exclude: ["*embed*", "rerank*"], modelOverrides: modelOverrides as ProviderSettings["modelOverrides"] });
        const out = buildModels(p, list as never);
        const ids = out.map((m) => m.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const m of out) {
          expect(m.id).not.toBe("");
          expect(/embed/i.test(m.id) || /^rerank/i.test(m.id)).toBe(false);
          expect(list.some((d) => d.id === m.id)).toBe(true);
          const w = m.contextWindow;
          const t = m.maxTokens;
          expect(Number.isInteger(w) && w > 0).toBe(true);
          expect(Number.isInteger(t) && t > 0 && t <= w).toBe(true);
        }
      }),
    );
  });

  it("every model gets a cost pi can multiply: four finite, non-negative rates", async () => {
    const rate = fc.oneof(fc.double(), fc.integer({ min: -10, max: 100 }), fc.constant(undefined), fc.constant(null), fc.string({ maxLength: 3 }));
    const cost = fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      fc.record({ input: rate, output: rate, cacheRead: rate, cacheWrite: rate }, { requiredKeys: [] }),
    );
    await fc.assert(
      fc.property(fc.array(fc.record({ id: fc.stringMatching(/^[a-z]{1,6}$/), cost }), { maxLength: 10 }), (list) => {
        for (const m of buildModels(provider({ exclude: [] }), list as never)) {
          for (const kind of ["input", "output", "cacheRead", "cacheWrite"] as const) {
            const v = m.cost[kind];
            expect(typeof v === "number" && Number.isFinite(v) && v >= 0).toBe(true);
          }
        }
      }),
    );
  });

  it("an override name always wins over the discovered id", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9.-]{0,10}$/), fc.string({ minLength: 1 }), (modelId, name) => {
        const [m] = buildModels(provider({ exclude: [], modelOverrides: { [modelId]: { name } } }), [{ id: modelId }]);
        expect(m.name).toBe(name);
      }),
    );
  });
});

describe("globToRegExp", () => {
  it.each([
    ["*embed*", "qwen3-embedding", true],
    ["*embed*", "glm", false],
    ["qwen.*", "qwen.x", true],
    ["qwen.*", "qwenXx", false],
  ])("%s on %s is %s", (glob, value, expected) => {
    expect(globToRegExp(glob).test(value)).toBe(expected);
  });
});

describe("resolveApiKey", () => {
  it.each([
    ["$KEY", "secret"],
    ["${KEY}", "secret"],
    ["literal-key", "literal-key"],
    ["$$literal", "$literal"],
    ["!echo from-command", "from-command"],
    ["$!not-a-command", "!not-a-command"],
  ])("%s resolves to %s", (value, expected) => {
    expect(resolveApiKey(value, { KEY: "secret" })).toBe(expected);
  });
});

describe("fetchModelList", () => {
  it("sends the key as a bearer token and keeps only entries with an id", async () => {
    let seen: { url: string; auth?: string } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen = { url, auth: (init.headers as Record<string, string>).authorization };
      return new Response(JSON.stringify({ data: [{ id: "glm", context_length: 10 }, { object: "model" }] }));
    }) as unknown as typeof fetch;
    const list = await fetchModelList(provider({ apiKey: "k" }), AbortSignal.timeout(1000), fakeFetch);
    expect(seen).toEqual({ url: "https://example.test/v1/models", auth: "Bearer k" });
    expect(list).toEqual([{ id: "glm", context_length: 10 }]);
  });

  it("fails on an error status so the cache is used instead", async () => {
    const fakeFetch = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    await expect(fetchModelList(provider(), AbortSignal.timeout(1000), fakeFetch)).rejects.toThrow("401");
  });
});

describe("model list cache", () => {
  it("round-trips and ignores missing or broken files", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-"));
    expect(readCachedList("acme", dir)).toBeUndefined();
    writeCachedList("acme", [{ id: "glm" }], dir);
    expect(readCachedList("acme", dir)).toEqual([{ id: "glm" }]);
  });
});

describe("startup plan (cache first)", () => {
  // Importing index.ts pulls in pi types only; the plan is a pure function.
  const load = () => import("../extensions/providers/index.ts");

  it.each([
    ["cached list → start from it, refresh in the background", { cached: [{ id: "a" }], offline: false }, { source: "pending", block: false, background: true, models: 1 }],
    ["no cache yet → wait for /models once", { cached: undefined, offline: false }, { source: "none", block: true, background: false, models: 0 }],
    ["offline with cache → cache only", { cached: [{ id: "a" }], offline: true }, { source: "cache", block: false, background: false, models: 1 }],
    ["offline without cache → nothing, no network", { cached: undefined, offline: true }, { source: "none", block: false, background: false, models: 0 }],
  ])("%s", async (_name, input, expected) => {
    const { startupPlan } = await load();
    const plan = startupPlan(provider(), input.cached, input.offline);
    expect({ source: plan.source, block: plan.block, background: plan.background, models: plan.list.length }).toEqual(expected);
  });

  it("a provider without discovery never touches the network", async () => {
    const { startupPlan } = await load();
    expect(startupPlan(provider({ discovery: undefined }), [{ id: "a" }], false)).toMatchObject({ source: "static", block: false, background: false });
  });

  it("never blocks startup when there is a cached list, whatever its content", async () => {
    const { startupPlan } = await load();
    await fc.assert(
      fc.property(fc.array(fc.record({ id: fc.string() }), { maxLength: 20 }), fc.boolean(), (cached, offline) => {
        expect(startupPlan(provider(), cached, offline).block).toBe(false);
      }),
    );
  });

  it("sameList ignores order and notices added models or a changed context size", async () => {
    const { sameList } = await load();
    expect(sameList([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "a" }])).toBe(true);
    expect(sameList([{ id: "a" }], [{ id: "a" }, { id: "b" }])).toBe(false);
    expect(sameList([{ id: "a", context_length: 1 }], [{ id: "a", context_length: 2 }])).toBe(false);
    // regression: these fields feed the context window too, and changes went unnoticed
    expect(sameList([{ id: "a", max_input_tokens: 131072 }], [{ id: "a", max_input_tokens: 262144 }])).toBe(false);
    expect(sameList([{ id: "a", context_window: 1 }], [{ id: "a", context_window: 2 }])).toBe(false);
    expect(sameList([{ id: "a", owned_by: "openai" }], [{ id: "a", owned_by: "corp" }])).toBe(false);
    expect(sameList([{ id: "a", max_tokens: 1 }], [{ id: "a", max_tokens: 2 }])).toBe(false);
    // a price change must re-register too, or pi keeps counting at the old rate
    expect(sameList([{ id: "a", cost: { input: 1, output: 2 } }], [{ id: "a", cost: { input: 1, output: 3 } }])).toBe(false);
  });
});
