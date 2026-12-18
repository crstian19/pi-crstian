import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

/**
 * Per-model fields that can be set in `modelOverrides`, `models` or `defaults`.
 * They are copied as-is into the pi model definition.
 */
export interface ModelFields {
  name?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  compat?: Record<string, unknown>;
  thinkingLevelMap?: Record<string, string | null>;
  samplingParams?: Record<string, unknown>;
  samplingParamsByThinkingLevel?: Record<string, Record<string, unknown>>;
  headers?: Record<string, string>;
}

export interface StaticModel extends ModelFields {
  id: string;
}

export interface ProviderSettings {
  id: string;
  name?: string;
  baseUrl: string;
  api: string;
  /** Literal key, `$ENV` / `${ENV}`, or `!command`, as pi itself accepts. */
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  /** Present when the provider lists its models at `<baseUrl>/models`. */
  discovery?: { type: "openai-models-list" };
  /** Glob patterns (`*` wildcard) of discovered ids to drop. */
  exclude: string[];
  /** Fields applied to every discovered model before its own override. */
  defaults: ModelFields;
  modelOverrides: Record<string, ModelFields>;
  models: StaticModel[];
}

/**
 * Models that cannot chat, hidden unless the config sets its own `exclude`:
 * embeddings, rerankers, speech (whisper, kokoro) and image generation (flux, *-image).
 * LiteLLM lists also say so in `mode`, which discovery checks too.
 */
export const DEFAULT_EXCLUDE = ["*embed*", "*rerank*", "*whisper*", "*kokoro*", "*flux*", "*-image*"];

export class ConfigError extends Error {}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CRSTIAN_PROVIDERS ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pi-crstian", "providers.yml");
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Parses the providers file. The format is the same as omp's `models.yml`
 * (`providers.<id>.{baseUrl, api, apiKey, compat, discovery, modelOverrides, models}`),
 * plus `exclude` and `defaults`, so an omp file can be copied over unchanged.
 */
export function parseProvidersConfig(text: string): ProviderSettings[] {
  const doc: unknown = parse(text) ?? {};
  if (!isObject(doc)) throw new ConfigError("providers file must be a YAML mapping");
  const providers = doc.providers ?? {};
  if (!isObject(providers)) throw new ConfigError("`providers` must be a mapping of provider id to settings");

  return Object.entries(providers).map(([id, raw]) => {
    if (!isObject(raw)) throw new ConfigError(`provider ${id}: settings must be a mapping`);
    if (typeof raw.baseUrl !== "string" || raw.baseUrl === "") throw new ConfigError(`provider ${id}: baseUrl is required`);
    const api = typeof raw.api === "string" ? raw.api : "openai-completions";

    let discovery: ProviderSettings["discovery"];
    if (raw.discovery !== undefined) {
      if (!isObject(raw.discovery) || raw.discovery.type !== "openai-models-list") {
        throw new ConfigError(`provider ${id}: only discovery.type "openai-models-list" is supported`);
      }
      discovery = { type: "openai-models-list" };
    }

    const models = raw.models ?? [];
    if (!Array.isArray(models) || !models.every((m) => isObject(m) && typeof m.id === "string")) {
      throw new ConfigError(`provider ${id}: models must be a list of mappings with an id`);
    }
    const overrides = raw.modelOverrides ?? {};
    if (!isObject(overrides) || !Object.values(overrides).every(isObject)) {
      throw new ConfigError(`provider ${id}: modelOverrides must map model ids to mappings`);
    }
    const exclude = raw.exclude ?? DEFAULT_EXCLUDE;
    if (!Array.isArray(exclude) || !exclude.every((p) => typeof p === "string")) {
      throw new ConfigError(`provider ${id}: exclude must be a list of glob patterns`);
    }
    if (raw.defaults !== undefined && !isObject(raw.defaults)) throw new ConfigError(`provider ${id}: defaults must be a mapping`);

    return {
      id,
      name: typeof raw.name === "string" ? raw.name : undefined,
      baseUrl: raw.baseUrl.replace(/\/+$/, ""),
      api,
      apiKey: raw.apiKey === undefined ? undefined : String(raw.apiKey),
      headers: isObject(raw.headers) ? (raw.headers as Record<string, string>) : undefined,
      compat: isObject(raw.compat) ? raw.compat : undefined,
      discovery,
      exclude,
      defaults: (raw.defaults as ModelFields | undefined) ?? {},
      modelOverrides: overrides as Record<string, ModelFields>,
      models: models as StaticModel[],
    };
  });
}

export function loadProvidersConfig(path = defaultConfigPath()): ProviderSettings[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return parseProvidersConfig(text);
}
