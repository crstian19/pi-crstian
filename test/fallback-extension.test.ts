import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fallback from "../extensions/fallback/index.ts";
import { shared } from "../extensions/shared/state.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

const MODELS = [
  { provider: "acme", id: "a", name: "A", reasoning: true, contextWindow: 1000 },
  { provider: "acme", id: "b", name: "B", reasoning: true, contextWindow: 1000 },
  { provider: "acme", id: "c", name: "C", reasoning: true, contextWindow: 1000 },
];

let dir: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-crstian-fallback-ext-"));
  process.env.PI_CRSTIAN_FALLBACK = join(dir, "fallback.json");
  shared().roles = undefined;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env = { ...saved };
  shared().roles = undefined;
});

function load(opts: { hasUI?: boolean; models?: typeof MODELS; setModel?: (m: (typeof MODELS)[number]) => boolean } = {}) {
  const handlers = new Map<string, Handler[]>();
  const models = opts.models ?? MODELS;
  const state = { current: models[0], level: "high" as string };
  const setModel = vi.fn(async (model: (typeof MODELS)[number]) => {
    if (opts.setModel && !opts.setModel(model)) return false;
    state.current = model;
    return true;
  });
  const setThinkingLevel = vi.fn((level: string) => {
    state.level = level;
  });
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    setModel,
    setThinkingLevel,
    getThinkingLevel: () => state.level,
  };
  fallback(pi as never);
  const ctx = {
    get hasUI() {
      return opts.hasUI ?? true;
    },
    get model() {
      return state.current;
    },
    modelRegistry: { getAvailable: () => models },
    ui: { notify: vi.fn(), setStatus: vi.fn() },
  };
  const emit = async (event: string, payload: Record<string, unknown> = {}) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) result = await handler({ type: event, ...payload }, ctx);
    return result;
  };
  return { pi, ctx, state, setModel, setThinkingLevel, emit };
}

const writeConfig = (chains: Record<string, string[]>) => writeFileSync(join(dir, "fallback.json"), JSON.stringify({ chains }));

const fail = async (
  ext: ReturnType<typeof load>,
  opts: {
    status?: number;
    errorMessage?: string;
    retryAfter?: string;
    headers?: Record<string, string>;
    model?: (typeof MODELS)[number];
  } = {},
) => {
  const model = opts.model ?? ext.state.current;
  await ext.emit("agent_start");
  if (opts.status !== undefined) {
    await ext.emit("after_provider_response", {
      status: opts.status,
      headers: opts.headers ?? (opts.retryAfter !== undefined ? { "retry-after": opts.retryAfter } : {}),
    });
  }
  await ext.emit("agent_end", {
    messages: [
      {
        role: "assistant",
        provider: model.provider,
        model: model.id,
        stopReason: "error",
        errorMessage: opts.errorMessage ?? "429 Too Many Requests",
      },
    ],
  });
};

const settle = (ext: ReturnType<typeof load>, outcome: "error" | "completed" | "aborted" = "error") =>
  ext.emit("agent_before_settle", { outcome, entries: [], continue: false, context: {} });

describe("fallback extension", () => {
  it("switches model on 429, keeps thinking level, notifies and continues once", async () => {
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429, errorMessage: "Too Many Requests", retryAfter: "30" });
    const result = (await settle(ext)) as { continue: boolean; entries: unknown[] };

    expect(ext.setModel).toHaveBeenCalledWith(MODELS[1]);
    expect(ext.setThinkingLevel).toHaveBeenCalledWith("high");
    expect(ext.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("switched to acme/b"), "warning");
    expect(ext.ctx.ui.setStatus).toHaveBeenCalledWith("fallback", expect.stringContaining("acme/b"));
    expect(result.continue).toBe(true);
    expect(result.entries).toEqual(expect.arrayContaining([expect.objectContaining({ type: "custom_message", customType: "fallback", content: expect.stringContaining("acme/a") })]));

    // One continuation per failure: the same boundary without a new failure does nothing.
    expect(await settle(ext)).toBeUndefined();
    expect(ext.setModel).toHaveBeenCalledTimes(1);
  });

  it("skips a model still cooling down when a fresh failure starts a new chain", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    writeConfig({ "acme/a": ["acme/b"], "acme/b": ["acme/a", "acme/c"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429, retryAfter: "60" });
    await settle(ext);
    expect(ext.state.current).toBe(MODELS[1]);
    await settle(ext, "completed");

    vi.setSystemTime(new Date(10_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "next" });
    expect(ext.state.current).toBe(MODELS[1]);

    await fail(ext, { model: MODELS[1], status: 503, errorMessage: "503 Service Unavailable" });
    const result = (await settle(ext)) as { continue: boolean };
    expect(result.continue).toBe(true);
    expect(ext.setModel).toHaveBeenLastCalledWith(MODELS[2]);
  });

  it("keeps walking the original chain after a fallback model fails", async () => {
    writeConfig({ "acme/a": ["acme/b", "acme/c"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429 });
    expect(((await settle(ext)) as { continue: boolean }).continue).toBe(true);
    expect(ext.state.current).toBe(MODELS[1]);

    await fail(ext, { model: MODELS[1], status: 503, errorMessage: "503 Service Unavailable" });
    expect(((await settle(ext)) as { continue: boolean }).continue).toBe(true);
    expect(ext.state.current).toBe(MODELS[2]);

    await fail(ext, { model: MODELS[2], status: 503, errorMessage: "503 Service Unavailable" });
    expect(await settle(ext)).toBeUndefined();
    expect(ext.ctx.ui.setStatus).toHaveBeenLastCalledWith("fallback", "fallback: exhausted");
  });

  it("applies the thinking level from a chain entry", async () => {
    writeConfig({ "acme/a": ["acme/b:low"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429 });
    await settle(ext);
    expect(ext.setModel).toHaveBeenCalledWith(MODELS[1]);
    expect(ext.setThinkingLevel).toHaveBeenLastCalledWith("low");
  });

  it("uses retry-after-ms headers for the cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });
    await fail(ext, { status: 429, headers: { "retry-after-ms": "5000" } });
    await settle(ext);
    await settle(ext, "completed");

    vi.setSystemTime(new Date(4_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "still cooling" });
    expect(ext.state.current).toBe(MODELS[1]);
    vi.setSystemTime(new Date(6_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "now" });
    expect(ext.state.current).toBe(MODELS[0]);
  });

  it("uses retry hints in the provider error body for the cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });
    await fail(ext, { status: 429, errorMessage: "Too Many Requests; try again in 2 minutes" });
    await settle(ext);
    await settle(ext, "completed");

    vi.setSystemTime(new Date(119_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "still cooling" });
    expect(ext.state.current).toBe(MODELS[1]);
    vi.setSystemTime(new Date(121_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "now" });
    expect(ext.state.current).toBe(MODELS[0]);
  });

  it("gives up when the chain is exhausted and never loops between two models", async () => {
    writeConfig({ "acme/a": ["acme/b"], "acme/b": ["acme/a"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429 });
    await settle(ext);
    expect(ext.state.current).toBe(MODELS[1]);

    await fail(ext, { model: MODELS[1], status: 503, errorMessage: "503 Service Unavailable" });
    const result = await settle(ext);
    expect(result).toBeUndefined();
    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(ext.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("no model left"), "error");
    expect(ext.ctx.ui.setStatus).toHaveBeenLastCalledWith("fallback", "fallback: exhausted");
  });

  it("uses role selectors in chains", async () => {
    writeConfig({ "acme/a": ["@smol"] });
    shared().roles = () => ({ smol: "acme/c" });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429 });
    await settle(ext);
    expect(ext.setModel).toHaveBeenCalledWith(MODELS[2]);
  });

  it("does not switch on a user abort", async () => {
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });
    await ext.emit("agent_end", { messages: [{ role: "assistant", provider: "acme", model: "a", stopReason: "aborted" }] });
    expect(await settle(ext, "aborted")).toBeUndefined();
    expect(ext.setModel).not.toHaveBeenCalled();
    expect(ext.state.current).toBe(MODELS[0]);
  });

  it.each([
    ["auth 401", { status: 401, errorMessage: "Unauthorized" }],
    ["auth 403", { status: 403, errorMessage: "Forbidden" }],
    ["context overflow", { errorMessage: "prompt is too long: 200000 tokens > 128000 maximum" }],
    ["tool error", { errorMessage: "Tool bash failed: exit 1" }],
  ] as const)("does not switch on %s", async (_name, failure) => {
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });
    await fail(ext, failure);
    expect(await settle(ext)).toBeUndefined();
    expect(ext.setModel).not.toHaveBeenCalled();
    expect(ext.state.current).toBe(MODELS[0]);
  });

  it("returns to the original model on the first user prompt after its cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429, retryAfter: "30" });
    await settle(ext);
    expect(ext.state.current).toBe(MODELS[1]);
    await settle(ext, "completed");

    // Still cooling: the next prompt stays on the fallback model.
    vi.setSystemTime(new Date(10_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "hello" });
    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(ext.state.current).toBe(MODELS[1]);

    vi.setSystemTime(new Date(31_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "hello again" });
    expect(ext.setModel).toHaveBeenCalledTimes(2);
    expect(ext.setModel).toHaveBeenLastCalledWith(MODELS[0]);
    expect(ext.setThinkingLevel).toHaveBeenLastCalledWith("high");
    expect(ext.state.current).toBe(MODELS[0]);
    expect(ext.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("back to acme/a"), "info");
    expect(ext.ctx.ui.setStatus).toHaveBeenLastCalledWith("fallback", undefined);
  });

  it("restores the original thinking level after the backup clamped it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });

    await fail(ext, { status: 429, retryAfter: "30" });
    await settle(ext);
    expect(ext.state.current).toBe(MODELS[1]);
    ext.state.level = "low"; // pi.setModel clamped the level to what the backup supports
    await settle(ext, "completed");

    vi.setSystemTime(new Date(31_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "back to a" });
    expect(ext.setModel).toHaveBeenLastCalledWith(MODELS[0]);
    expect(ext.setThinkingLevel).toHaveBeenLastCalledWith("high");
  });

  it("defaults the cooldown to 60 seconds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });
    await fail(ext, { status: 429 });
    await settle(ext);
    await settle(ext, "completed");

    vi.setSystemTime(new Date(59_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "still cooling" });
    expect(ext.setModel).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(61_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "now" });
    expect(ext.setModel).toHaveBeenLastCalledWith(MODELS[0]);
  });

  it("does not return after the user picked a model by hand", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    writeConfig({ "acme/a": ["acme/b"] });
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });
    await fail(ext, { status: 429, retryAfter: "10" });
    await settle(ext);
    await settle(ext, "completed");

    ext.state.current = MODELS[2];
    await ext.emit("model_select", { model: MODELS[2], source: "set" });
    vi.setSystemTime(new Date(20_000));
    await ext.emit("before_agent_start", { messageType: "user", prompt: "next" });
    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(ext.state.current).toBe(MODELS[2]);
  });

  it("warns once on a broken config and disables fallback without crashing", async () => {
    writeFileSync(join(dir, "fallback.json"), "{broken");
    const ext = load();
    await ext.emit("session_start", { reason: "startup" });
    await ext.emit("session_start", { reason: "new" });
    const warnings = ext.ctx.ui.notify.mock.calls.filter((c) => c[1] === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toContain("fallback is off");

    await fail(ext, { status: 429 });
    expect(await settle(ext)).toBeUndefined();
    expect(ext.setModel).not.toHaveBeenCalled();
  });

  it("writes the same messages to stderr when headless", async () => {
    writeConfig({ "acme/a": ["acme/b"] });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const ext = load({ hasUI: false });
    await ext.emit("session_start", { reason: "startup" });
    await fail(ext, { status: 429 });
    const result = (await settle(ext)) as { continue: boolean };
    expect(result.continue).toBe(true);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("pi-crstian: fallback: acme/a failed"));
    expect(ext.ctx.ui.notify).not.toHaveBeenCalled();
    expect(ext.ctx.ui.setStatus).not.toHaveBeenCalled();
  });
});
