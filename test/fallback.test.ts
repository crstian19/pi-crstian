import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  chainFor,
  classifyFailure,
  Cooldown,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FALLBACK_CHAINS,
  defaultFallbackConfig,
  extractRetryHint,
  FallbackChain,
  fallbackPath,
  loadFallbackConfig,
  matchChain,
  parseFallbackConfig,
  parseRetryAfter,
  retryHintFromBody,
  retryHintFromHeaders,
} from "../extensions/fallback/fallback.ts";
import { modelKey, type ModelRef } from "../extensions/roles/roles.ts";

describe("config", () => {
  it("has no chains when the file is missing (model names depend on each user's providers)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-fallback-"));
    const loaded = loadFallbackConfig(join(dir, "fallback.json"));
    expect(loaded.warning).toBeUndefined();
    expect(loaded.config.chains).toEqual(DEFAULT_FALLBACK_CHAINS);
    expect(loaded.config.chains).not.toBe(DEFAULT_FALLBACK_CHAINS);
    expect(defaultFallbackConfig().chains).toEqual({ "*": [] });
  });

  it("reads chains with model keys, role selectors and the * wildcard", () => {
    const config = parseFallbackConfig({
      chains: {
        "acme/a": ["@smol", "acme/b"],
        "*": [],
      },
    });
    expect(config.chains).toEqual({ "acme/a": ["@smol", "acme/b"], "*": [] });
    expect(chainFor(config, "acme/a")).toEqual(["@smol", "acme/b"]);
    expect(chainFor(config, "acme/unknown")).toEqual([]);
  });

  it("turns a broken file into a warning and no fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-fallback-"));
    const path = join(dir, "fallback.json");
    for (const text of [
      "{not json",
      "[]",
      "{}",
      '{"chains": []}',
      '{"chains": {"acme/a": "acme/b"}}',
      '{"chains": {"acme/a": [42]}}',
      '{"chains": {"acme/a": [""]}}',
    ]) {
      writeFileSync(path, text);
      const loaded = loadFallbackConfig(path);
      expect(loaded.config.chains).toEqual({});
      expect(loaded.warning).toContain(path);
    }
  });

  it("honours PI_CRSTIAN_FALLBACK and XDG_CONFIG_HOME", () => {
    expect(fallbackPath({ PI_CRSTIAN_FALLBACK: "/tmp/x.json" })).toBe("/tmp/x.json");
    expect(fallbackPath({ XDG_CONFIG_HOME: "/tmp/cfg" })).toBe("/tmp/cfg/pi-crstian/fallback.json");
  });
});

describe("parseRetryAfter", () => {
  it("parses delta seconds and HTTP dates", () => {
    const now = Date.UTC(2025, 0, 1, 0, 0, 0);
    expect(parseRetryAfter("30", now)).toBe(30_000);
    expect(parseRetryAfter("1.5", now)).toBe(1_500);
    expect(parseRetryAfter("0", now)).toBe(0);
    expect(parseRetryAfter(new Date(now + 90_000).toUTCString(), now)).toBe(90_000);
    expect(parseRetryAfter(new Date(now - 10_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
    expect(parseRetryAfter("", now)).toBeUndefined();
    expect(parseRetryAfter("soonish", now)).toBeUndefined();
    expect(parseRetryAfter("-5", now)).toBeUndefined();
  });
});

describe("classifyFailure", () => {
  it.each([
    [{ status: 429 }, "rate-limit"],
    [{ errorMessage: "429 Too Many Requests" }, "rate-limit"],
    [{ errorMessage: "rate limit exceeded, retry in 20s" }, "rate-limit"],
    [{ errorMessage: "Throttling error: slow down" }, "rate-limit"],
    [{ status: 402 }, "quota"],
    [{ status: 503, errorMessage: "upstream access denied: service overloaded" }, "overloaded"],
    [{ status: 429, errorMessage: "request id 403 rate limit" }, "rate-limit"],
    [{ status: 500, errorMessage: "upstream permission denied" }, "server"],
    [{ errorMessage: "insufficient credit for this request" }, "quota"],
    [{ errorMessage: "insufficient_quota" }, "quota"],
    [{ errorMessage: "quota exceeded" }, "quota"],
    [{ errorMessage: "overloaded_error" }, "overloaded"],
    [{ status: 529, errorMessage: "model is overloaded" }, "overloaded"],
    [{ status: 500 }, "server"],
    [{ status: 503, errorMessage: "Service Unavailable" }, "server"],
    [{ status: 599 }, "server"],
    [{ errorMessage: "HTTP 502 Bad Gateway" }, "server"],
    [{ errorMessage: "internal server error" }, "server"],
    [{ errorMessage: "status 503" }, "server"],
    [{ errorMessage: "API error (503)" }, "server"],
    [{ errorMessage: "error code 500" }, "server"],
    [{ errorMessage: "HTTP 529" }, "server"],
  ])("switches on %j (%s)", (signal, kind) => {
    expect(classifyFailure({ stopReason: "error", ...signal })).toMatchObject({ switchable: true, kind });
  });

  it.each([
    [{ aborted: true, errorMessage: "429 rate limit" }, "aborted"],
    [{ stopReason: "aborted", errorMessage: "429 rate limit" }, "aborted"],
    [{ stopReason: "stop", errorMessage: "429 rate limit" }, "none"],
    [{ stopReason: "length", errorMessage: "429 rate limit" }, "none"],
    [{ toolError: true, errorMessage: "503 service unavailable" }, "tool"],
    [{ errorMessage: "Tool bash failed: exit 1" }, "tool"],
    [{ status: 401, errorMessage: "429 too many requests" }, "auth"],
    [{ status: 403, errorMessage: "503 overloaded" }, "auth"],
    [{ errorMessage: "401 Unauthorized" }, "auth"],
    [{ errorMessage: "invalid api key" }, "auth"],
    [{ status: 413 }, "context-overflow"],
    [{ errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" }, "context-overflow"],
    [{ errorMessage: "This endpoint's maximum context length is 128000 tokens" }, "context-overflow"],
    [{ errorMessage: "context_length_exceeded" }, "context-overflow"],
    [{ errorMessage: "Please reduce the length of the messages or completion" }, "context-overflow"],
    [{ errorMessage: "invalid request: missing field" }, "unknown"],
    [{ errorMessage: "fetch failed" }, "unknown"],
    [{ errorMessage: "max_tokens must be <= 512" }, "unknown"],
    [{ errorMessage: "max_tokens must be <= 529" }, "unknown"],
    [{ errorMessage: "invalid parameter: limit 500" }, "unknown"],
  ])("never switches on %j (%s)", (signal, kind) => {
    expect(classifyFailure({ stopReason: "error", ...signal })).toMatchObject({ switchable: false, kind });
  });

  it("reports retry-after from the header", () => {
    const now = 1_000_000;
    expect(classifyFailure({ status: 429, retryAfter: "45", now })).toMatchObject({ switchable: true, retryAfterMs: 45_000 });
    expect(classifyFailure({ status: 503, retryAfter: "not-a-date", now })).toMatchObject({ switchable: true });
    expect(classifyFailure({ status: 503, retryAfter: "not-a-date", now }).retryAfterMs).toBeUndefined();
  });

  const AUTH_OR_OVERFLOW_OR_TOOL =
    /\b(?:401|403)\b|unauthori[sz]ed|forbidden|authentication|api key|permission denied|access denied|bearer|context|prompt (?:is )?too long|too many tokens|token limit|request_too_large|request exceeds|413|tool\b|bad gateway|service unavailable|gateway timeout|internal server error|overload|529/i;

  it("never switches on aborts, auth errors, context overflow or tool errors, for any text", async () => {
    const text = fc.string();
    await fc.assert(
      fc.property(text, (s) => {
        expect(classifyFailure({ stopReason: "aborted", errorMessage: s, status: 429 }).switchable).toBe(false);
        expect(classifyFailure({ aborted: true, errorMessage: s, status: 429 }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", toolError: true, errorMessage: s, status: 429 }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: `unauthorized: ${s}` }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: s, status: 401 }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: s, status: 403 }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: `invalid api key: ${s}` }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: `context length exceeded: ${s}` }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: `context length exceeded: ${s}`, status: 400 }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: `prompt is too long: ${s}`, status: 400 }).switchable).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it("always switches on 429, 402 and 5xx whatever the error text says", async () => {
    await fc.assert(
      fc.property(fc.string(), fc.constantFrom(429, 402, 500, 502, 503, 504, 529, 599), (text, status) => {
        expect(classifyFailure({ stopReason: "error", errorMessage: `upstream: ${text}`, status }).switchable).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("does not treat arbitrary 5xx-sized numbers in validation text as server errors", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 500, max: 599 }), (n) => {
        expect(classifyFailure({ stopReason: "error", errorMessage: `max_tokens must be <= ${n}` }).switchable).toBe(false);
        expect(classifyFailure({ stopReason: "error", errorMessage: `invalid parameter: limit ${n}` }).switchable).toBe(false);
      }),
    );
  });

  it("does not switch on unknown error text", async () => {
    const safe = fc.string().filter(
      (s) =>
        !AUTH_OR_OVERFLOW_OR_TOOL.test(s) &&
        !/rate|429|too many requests|throttl|quota|credit|402|billing|balance|5\d\d|gateway|payment|usage limit/i.test(s) &&
        !/^tool\b/i.test(s.trim()),
    );
    await fc.assert(
      fc.property(safe, (message) => {
        expect(classifyFailure({ stopReason: "error", errorMessage: message }).switchable).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});

describe("omp classification additions", () => {
  it.each([
    [{ status: 408 }, "timeout"],
    [{ errorMessage: "You have exceeded your monthly spending limit" }, "quota"],
    [{ errorMessage: "budget has been exceeded" }, "quota"],
    [{ errorMessage: "Usage credits are required for this model" }, "quota"],
    [{ errorMessage: "Your prepaid balance is used up" }, "quota"],
    [{ errorMessage: "access_terminated_error" }, "quota"],
    [{ errorMessage: "RESOURCE_EXHAUSTED: model capacity exhausted" }, "overloaded"],
    [{ errorMessage: "Too many concurrent requests" }, "overloaded"],
  ])("switches on %j (%s)", (signal, kind) => {
    expect(classifyFailure({ stopReason: "error", ...signal })).toMatchObject({ switchable: true, kind });
  });

  it("does not treat 429 or 402 inside identifiers as status codes", () => {
    expect(classifyFailure({ stopReason: "error", errorMessage: "request_id: req_429" })).toMatchObject({ switchable: false, kind: "unknown" });
    expect(classifyFailure({ stopReason: "error", errorMessage: "request_id: req_402" })).toMatchObject({ switchable: false, kind: "unknown" });
    expect(classifyFailure({ stopReason: "error", errorMessage: "429 Too Many Requests" })).toMatchObject({ switchable: true, kind: "rate-limit" });
    expect(classifyFailure({ stopReason: "error", errorMessage: "status 429" })).toMatchObject({ switchable: true, kind: "rate-limit" });
    expect(classifyFailure({ stopReason: "error", errorMessage: "HTTP 402" })).toMatchObject({ switchable: true, kind: "quota" });
  });

  it("requires HTTP status context for 5xx server errors", () => {
    expect(classifyFailure({ stopReason: "error", errorMessage: "Error: max_tokens 512 is too large" })).toMatchObject({ switchable: false, kind: "unknown" });
    expect(classifyFailure({ stopReason: "error", errorMessage: "HTTP 529" })).toMatchObject({ switchable: true, kind: "server" });
    expect(classifyFailure({ stopReason: "error", errorMessage: "status 503" })).toMatchObject({ switchable: true, kind: "server" });
  });

  it("matches quota wording case-insensitively on 400 and statusless errors", () => {
    expect(classifyFailure({ stopReason: "error", errorMessage: "Quota exceeded for this model", status: 400 })).toMatchObject({ switchable: true, kind: "quota" });
    expect(classifyFailure({ stopReason: "error", errorMessage: "QUOTA EXCEEDED" })).toMatchObject({ switchable: true, kind: "quota" });
  });

  it("keeps a deterministic 4xx terminal unless it names a quota", () => {
    expect(classifyFailure({ stopReason: "error", status: 400, errorMessage: "429 rate limit exceeded" })).toMatchObject({ switchable: false, kind: "unknown" });
    expect(classifyFailure({ stopReason: "error", status: 400, errorMessage: "upstream error code 500" })).toMatchObject({ switchable: false, kind: "unknown" });
    expect(classifyFailure({ stopReason: "error", status: 400, errorMessage: "You exceeded your current quota" })).toMatchObject({ switchable: true, kind: "quota" });
  });

  it("understands structured Google RESOURCE_EXHAUSTED bodies", () => {
    const errorInfo = (reason: string) =>
      JSON.stringify({
        error: {
          status: "RESOURCE_EXHAUSTED",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }],
        },
      });
    const quotaFailure = (quotaId: string) =>
      JSON.stringify({
        error: {
          status: "RESOURCE_EXHAUSTED",
          details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] }],
        },
      });
    expect(classifyFailure({ stopReason: "error", errorMessage: errorInfo("MODEL_CAPACITY_EXHAUSTED") })).toMatchObject({ switchable: true, kind: "overloaded" });
    expect(classifyFailure({ stopReason: "error", errorMessage: errorInfo("QUOTA_EXHAUSTED") })).toMatchObject({ switchable: true, kind: "quota" });
    expect(classifyFailure({ stopReason: "error", errorMessage: quotaFailure("GenerateRequestsPerDayPerProjectPerModel") })).toMatchObject({ switchable: true, kind: "quota" });
    expect(classifyFailure({ stopReason: "error", errorMessage: quotaFailure("GenerateRequestsPerMinutePerProjectPerModel") })).toMatchObject({ switchable: true, kind: "rate-limit" });
  });
});

describe("extractRetryHint", () => {
  const now = Date.UTC(2025, 0, 1, 0, 0, 0);

  it("reads retry-after-ms and rate-limit reset headers", () => {
    expect(retryHintFromHeaders({ "retry-after-ms": "2500" }, now)).toBe(2500);
    expect(retryHintFromHeaders({ "retry-after": "30" }, now)).toBe(30_000);
    expect(retryHintFromHeaders({ "x-ratelimit-reset": String(Math.floor(now / 1000) + 45) }, now)).toBe(45_000);
    expect(retryHintFromHeaders({ "x-ratelimit-reset-ms": "12000" }, now)).toBe(12_000);
    expect(retryHintFromHeaders({ "x-ratelimit-reset-after": "7" }, now)).toBe(7_000);
    expect(retryHintFromHeaders({}, now)).toBeUndefined();
  });

  it("reads retry hints from provider bodies", () => {
    expect(retryHintFromBody("Please retry in 250ms", now)).toBe(250);
    expect(retryHintFromBody("Rate limit will reset in 13 minutes", now)).toBe(13 * 60_000);
    expect(retryHintFromBody("Resets in 2hr 15min", now)).toBe((2 * 60 + 15) * 60_000);
    expect(retryHintFromBody("try again in 2h", now)).toBe(2 * 3_600_000);
    expect(retryHintFromBody("retry-after-ms=98497000", now)).toBe(98_497_000);
    expect(retryHintFromBody('{"retryDelay":"34.5s"}', now)).toBe(34_500);
    expect(retryHintFromBody('{"quotaResetDelay":"1m30s"}', now)).toBe(90_000);
    expect(retryHintFromBody("retry-after: 45", now)).toBe(45_000);
    expect(retryHintFromBody("nothing to see here", now)).toBeUndefined();
  });

  it("prefers headers and lets classifyFailure use body hints", () => {
    expect(extractRetryHint({ "retry-after": "20" }, "try again in 2 minutes", now)).toBe(20_000);
    expect(extractRetryHint(undefined, "try again in 2 minutes", now)).toBe(120_000);
    expect(classifyFailure({ stopReason: "error", errorMessage: "429 rate limit; try again in 30s", now })).toMatchObject({
      switchable: true,
      kind: "rate-limit",
      retryAfterMs: 30_000,
    });
  });
});

describe("Cooldown", () => {
  it("honours retry-after, else defaults to 60 s", () => {
    const cooldown = new Cooldown();
    expect(cooldown.mark("a/x", 1_000, 5_000)).toBe(6_000);
    expect(cooldown.isCooling("a/x", 5_999)).toBe(true);
    expect(cooldown.isCooling("a/x", 6_000)).toBe(false);
    expect(cooldown.mark("a/y", 1_000)).toBe(1_000 + DEFAULT_COOLDOWN_MS);
    expect(cooldown.mark("a/z", 1_000, 0)).toBe(1_000);
    expect(cooldown.isCooling("a/z", 1_000)).toBe(false);
  });

  it("remaining is never negative for any clock", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 0, max: 1_000_000 }), fc.option(fc.integer({ min: 0, max: 120_000 }), { nil: undefined }), (now, delta, retry) => {
        const cooldown = new Cooldown();
        cooldown.mark("k", now, retry);
        expect(cooldown.remaining("k", now + delta)).toBeGreaterThanOrEqual(0);
        expect(cooldown.remaining("k", now + delta)).toBe(Math.max(0, cooldown.endsAt("k")! - (now + delta)));
      }),
    );
  });
});

describe("FallbackChain", () => {
  const a1: ModelRef = { provider: "a", id: "m1", name: "A1" };
  const a2: ModelRef = { provider: "a", id: "m2", name: "A2" };
  const b1: ModelRef = { provider: "b", id: "m1", name: "B1" };
  const available = [a1, a2, b1];

  it("walks the chain in order and resolves role selectors", () => {
    const config = parseFallbackConfig({ chains: { "a/m1": ["@smol", "a/m2"], "b/m1": ["a/m1"] } });
    const chain = new FallbackChain();
    chain.addFailure("a/m1");
    expect(modelKey(chain.pickNext("a/m1", config, available, { smol: "b/m1" })!)).toBe("b/m1");
    expect(modelKey(chain.pickNext("a/m1", config, available, { smol: "b/m1" })!)).toBe("a/m2");
    expect(chain.pickNext("a/m1", config, available, { smol: "b/m1" })).toBeUndefined();
  });

  it("skips unavailable models and the wildcard chain when the model has its own", () => {
    const config = parseFallbackConfig({ chains: { "a/m1": ["z/none", "a/m2"], "*": ["b/m1"] } });
    const chain = new FallbackChain();
    chain.addFailure("a/m1");
    expect(modelKey(chain.pickNext("a/m1", config, [a1, a2])!)).toBe("a/m2");
    expect(chain.pickNext("a/m1", config, [a1])).toBeUndefined();
    // Unknown failed model uses the wildcard chain.
    const other = new FallbackChain();
    other.addFailure("z/none");
    expect(modelKey(other.pickNext("z/none", config, available)!)).toBe("b/m1");
  });

  it("skips models that are still cooling down", () => {
    const config = parseFallbackConfig({ chains: { "a/m1": ["b/m1", "a/m2"] } });
    const chain = new FallbackChain();
    chain.addFailure("a/m1");
    expect(modelKey(chain.pickNext("a/m1", config, available, {}, undefined, (key) => key === "b/m1")!)).toBe("a/m2");
  });

  it("does not ping-pong on chains that point at each other", () => {
    const config = parseFallbackConfig({ chains: { "a/m1": ["b/m1"], "b/m1": ["a/m1"] } });
    const chain = new FallbackChain();
    chain.addFailure("a/m1");
    const first = chain.pickNext("a/m1", config, available)!;
    expect(modelKey(first)).toBe("b/m1");
    chain.addFailure(modelKey(first));
    expect(chain.pickNext(modelKey(first), config, available)).toBeUndefined();
  });

  it("keeps walking the pinned chain across hops, then the current model's own chain", () => {
    const universe: ModelRef[] = [
      { provider: "a", id: "m1" },
      { provider: "a", id: "m2" },
      { provider: "b", id: "m1" },
      { provider: "b", id: "m2" },
    ];
    const config = parseFallbackConfig({ chains: { "a/m1": ["a/m2", "b/m1"], "b/m1": ["b/m2"] } });
    const chain = new FallbackChain();
    chain.addFailure("a/m1");
    const first = chain.pickNext("a/m1", config, universe)!;
    expect(modelKey(first)).toBe("a/m2");
    chain.addFailure(modelKey(first));
    const second = chain.pickNext("a/m2", config, universe)!;
    expect(modelKey(second)).toBe("b/m1");
    chain.addFailure(modelKey(second));
    const third = chain.pickNext("b/m1", config, universe)!;
    expect(modelKey(third)).toBe("b/m2");
    chain.addFailure(modelKey(third));
    expect(chain.pickNext("b/m2", config, universe)).toBeUndefined();
  });

  it("resolves provider wildcard keys by specificity", () => {
    const config = parseFallbackConfig({ chains: { "a/*": ["b/m2"], "a/vendor/*": ["b/m1"], "*": ["a/m1"] } });
    expect(chainFor(config, "a/vendor/x")).toEqual(["b/m1"]);
    expect(chainFor(config, "a/m1")).toEqual(["b/m2"]);
    expect(chainFor(config, "c/m1")).toEqual(["a/m1"]);
    expect(matchChain(config, "a/m1").key).toBe("a/*");
    expect(matchChain(config, "z/m1").key).toBe("*");
  });

  it("resolves provider wildcard entries by swapping provider or re-prefixing the model id", () => {
    const models: ModelRef[] = [
      { provider: "openrouter", id: "google/gemini-x" },
      { provider: "google", id: "gemini-x" },
      { provider: "other", id: "vendor/gemini-x" },
    ];
    const swap = parseFallbackConfig({ chains: { "openrouter/google/gemini-x": ["google/*", "other/*"] } });
    const chain = new FallbackChain();
    chain.addFailure("openrouter/google/gemini-x");
    expect(modelKey(chain.pickNext("openrouter/google/gemini-x", swap, models)!)).toBe("google/gemini-x");

    const prefix = parseFallbackConfig({ chains: { "openrouter/google/gemini-x": ["other/vendor/*"] } });
    const second = new FallbackChain();
    second.addFailure("openrouter/google/gemini-x");
    expect(modelKey(second.pickNext("openrouter/google/gemini-x", prefix, models)!)).toBe("other/vendor/gemini-x");
  });

  it("never fuzzy-matches a non-wildcard chain entry", () => {
    // "a/" is a prefix of a/m1 and a/m2; fuzzy resolution used to pick one.
    const typo = parseFallbackConfig({ chains: { "b/m1": ["a/"] } });
    const chain = new FallbackChain();
    chain.addFailure("b/m1");
    expect(chain.pickNext("b/m1", typo, available)).toBeUndefined();

    const exact = parseFallbackConfig({ chains: { "b/m1": ["a/m2"] } });
    const second = new FallbackChain();
    second.addFailure("b/m1");
    expect(modelKey(second.pickNext("b/m1", exact, available)!)).toBe("a/m2");
  });

  it("carries the thinking level of a chain entry", () => {
    const config = parseFallbackConfig({ chains: { "a/m1": ["b/m1:low", "a/m2"] } });
    const chain = new FallbackChain();
    chain.addFailure("a/m1");
    const target = chain.pickNextTarget("a/m1", config, available)!;
    expect(modelKey(target.model)).toBe("b/m1");
    expect(target.level).toBe("low");
    expect(chain.pickNextTarget("a/m1", config, available)?.level).toBeUndefined();
  });

  it("never revisits a model in the same failure chain", async () => {
    const universe: ModelRef[] = [
      { provider: "a", id: "m1" },
      { provider: "a", id: "m2" },
      { provider: "b", id: "m1" },
      { provider: "b", id: "m2" },
    ];
    const keys = universe.map(modelKey);
    const chainKeys = [...keys, "*", "z/none"];
    const selectors = [...keys, "@smol", "@missing", "unknown"];
    const availableArb = fc.uniqueArray(fc.constantFrom(...keys), { maxLength: keys.length }).map((picked) => universe.filter((m) => picked.includes(modelKey(m))));
    const chainsArb = fc.array(fc.tuple(fc.constantFrom(...chainKeys), fc.array(fc.constantFrom(...selectors), { maxLength: 4 })), { maxLength: 8 });
    const roleArb = fc.option(fc.constantFrom(...keys, "z/missing"), { nil: undefined });
    const initialArb = fc.constantFrom(...keys, "z/none");

    await fc.assert(
      fc.property(availableArb, chainsArb, roleArb, initialArb, (avail, pairs, smol, initial) => {
        const chains: Record<string, string[]> = {};
        for (const [key, list] of pairs) chains[key] = list;
        const config: { chains: Record<string, string[]> } = { chains };
        const roles: Record<string, string> = smol ? { smol } : {};
        const chain = new FallbackChain();
        const seen = new Set<string>([initial]);
        chain.addFailure(initial);
        const picked: string[] = [];
        let current = initial;
        for (let step = 0; step < 12; step++) {
          const next = chain.pickNext(current, config, avail, roles);
          if (!next) break;
          const key = modelKey(next);
          expect(seen.has(key)).toBe(false);
          expect(avail.some((m) => modelKey(m) === key)).toBe(true);
          seen.add(key);
          picked.push(key);
          current = key;
          chain.addFailure(key);
        }
        expect(new Set(picked).size).toBe(picked.length);
        expect(picked.length).toBeLessThanOrEqual(avail.length);
      }),
      { numRuns: 300 },
    );
  });
});
