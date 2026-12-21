import { execSync } from "node:child_process";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ModelFields, ProviderSettings } from "./config.ts";

/** One entry of an OpenAI-style `GET /models` response. vLLM and LiteLLM add the context size. */
export interface DiscoveredModel {
  id: string;
  context_length?: number;
  max_model_len?: number;
  context_window?: number;
  /** LiteLLM-style input limit. */
  max_input_tokens?: number;
  /** LiteLLM model kind: chat, embedding, rerank, audio_speech, audio_transcription, image_generation... */
  mode?: string;
  max_tokens?: number;
  /** Who serves the model. Gateways that route to several upstreams often put the upstream here. */
  owned_by?: string;
  /**
   * Dollars per million tokens, as some LiteLLM-style gateways publish them. Not part of the
   * OpenAI list: it is read only when it holds usable rates.
   */
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const FALLBACK_MAX_TOKENS = 16_384;
/**
 * OpenAI-style /models lists do not say which models take images, so discovered
 * models accept text and images unless the config says `input: [text]`. A text-only
 * model then answers an image with an error, instead of pi refusing to send it.
 */
export const DEFAULT_INPUT: readonly ("text" | "image")[] = Object.freeze(["text", "image"] as const);
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** A price pi can multiply: a finite number that is not negative. */
const rate = (n: unknown): number | undefined => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);

/**
 * The cost a server published for a model, or undefined when it published none or
 * one pi cannot use. Input and output are required; a missing or null cache rate counts as 0.
 */
function discoveredCost(cost: unknown): ChatModelConfig["cost"] | undefined {
  if (typeof cost !== "object" || cost === null) return undefined;
  const c = cost as Record<string, unknown>;
  const input = rate(c.input);
  const output = rate(c.output);
  if (input === undefined || output === undefined) return undefined;
  // Missing or null cache rates mean "no charge", not "no price".
  const cacheRead = c.cacheRead == null ? 0 : rate(c.cacheRead);
  const cacheWrite = c.cacheWrite == null ? 0 : rate(c.cacheWrite);
  if (cacheRead === undefined || cacheWrite === undefined) return undefined;
  return { input, output, cacheRead, cacheWrite };
}

/** LiteLLM modes a chat agent can use; anything else (embedding, audio_*, image_generation...) is skipped. */
const CHAT_MODES = new Set(["chat", "completion", "responses"]);

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

/** A usable token count: a finite number that is still at least 1 after rounding down. */
const positive = (n: unknown): number | undefined => {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const whole = Math.floor(n);
  return whole >= 1 ? whole : undefined;
};

/** The chat variant of pi's model config: the only kind an OpenAI-style /models list yields here. */
export type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

function toModel(provider: ProviderSettings, id: string, discovered: DiscoveredModel | undefined, fields: ModelFields): ChatModelConfig {
  const contextWindow =
    positive(fields.contextWindow) ??
    positive(discovered?.context_length) ??
    positive(discovered?.max_model_len) ??
    positive(discovered?.context_window) ??
    positive(discovered?.max_input_tokens) ??
    FALLBACK_CONTEXT_WINDOW;
  const maxTokens = Math.min(positive(fields.maxTokens) ?? positive(discovered?.max_tokens) ?? FALLBACK_MAX_TOKENS, contextWindow);
  const compat = provider.compat || fields.compat ? { ...provider.compat, ...fields.compat } : undefined;

  const model: ChatModelConfig = {
    ...fields,
    id,
    name: fields.name ?? id,
    reasoning: fields.reasoning ?? false,
    input: fields.input ?? [...DEFAULT_INPUT],
    cost: fields.cost ?? discoveredCost(discovered?.cost) ?? { ...ZERO_COST },
    contextWindow,
    maxTokens,
  };
  if (compat) model.compat = compat as ChatModelConfig["compat"];
  return model;
}

/**
 * Turns a discovered model list into pi model definitions:
 * excluded ids are dropped, `defaults` then the per-model override are applied,
 * and the static `models` of the config are added (a static model wins over a discovered one).
 */
export function buildModels(provider: ProviderSettings, discovered: readonly DiscoveredModel[]): ChatModelConfig[] {
  const excluded = provider.exclude.map(globToRegExp);
  const out = new Map<string, ChatModelConfig>();

  for (const entry of discovered) {
    if (typeof entry?.id !== "string" || entry.id === "" || out.has(entry.id)) continue;
    if (excluded.some((re) => re.test(entry.id))) continue;
    if (entry.mode !== undefined && !CHAT_MODES.has(entry.mode)) continue;
    out.set(entry.id, toModel(provider, entry.id, entry, { ...provider.defaults, ...provider.modelOverrides[entry.id] }));
  }
  for (const m of provider.models) {
    out.set(m.id, toModel(provider, m.id, undefined, { ...provider.defaults, ...m }));
  }
  return [...out.values()];
}

/** A short plain word: it is printed in the terminal, so no spaces or control characters. */
const ORIGIN = /^[A-Za-z0-9._-]{1,40}$/;

/**
 * Model id → who serves it, for a list that mixes origins. Empty when every entry
 * says the same (LiteLLM answers "openai" for all), since that tells nothing.
 */
export function modelOrigins(list: readonly DiscoveredModel[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of list) if (typeof m.owned_by === "string" && ORIGIN.test(m.owned_by)) out.set(m.id, m.owned_by);
  return new Set(out.values()).size > 1 ? out : new Map();
}

/** Resolves an apiKey the way pi does: `$NAME`, `${NAME}`, `!command`, or a literal. */
export function resolveApiKey(value: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (value.startsWith("$$")) return value.slice(1);
  if (value.startsWith("$!")) return value.slice(1);
  const envRef = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value);
  if (envRef) return env[envRef[1]];
  if (value.startsWith("!")) return execSync(value.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  return value;
}

export async function fetchModelList(provider: ProviderSettings, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<DiscoveredModel[]> {
  const key = resolveApiKey(provider.apiKey);
  const headers: Record<string, string> = { accept: "application/json", ...provider.headers };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetchImpl(`${provider.baseUrl}/models`, { headers, signal });
  if (!res.ok) throw new Error(`${provider.id}: GET /models answered ${res.status}`);
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) throw new Error(`${provider.id}: /models response has no data list`);
  return body.data.filter((m): m is DiscoveredModel => typeof (m as DiscoveredModel)?.id === "string");
}
