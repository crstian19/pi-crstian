import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { type ProviderSummary, shared } from "../shared/state.ts";
import { readCachedList, writeCachedList } from "./cache.ts";
import { ConfigError, defaultConfigPath, loadProvidersConfig, type ProviderSettings } from "./config.ts";
import { buildModels, type DiscoveredModel, fetchModelList, modelOrigins } from "./discovery.ts";

/** How long startup waits for each provider's `/models` before using the cached list. */
const STARTUP_TIMEOUT_MS = 4_000;

interface Discovery {
  list: DiscoveredModel[];
  source: ProviderSummary["source"];
  warning?: string;
}

async function fetchAndCache(provider: ProviderSettings, signal: AbortSignal): Promise<Discovery> {
  try {
    const list = await fetchModelList(provider, signal);
    writeCachedList(provider.id, list);
    return { list, source: "live" };
  } catch (err) {
    const cached = readCachedList(provider.id);
    const reason = err instanceof Error ? err.message : String(err);
    return cached
      ? { list: cached, source: "cache", warning: `${provider.id}: model discovery failed (${reason}), using the cached list` }
      : { list: [], source: "none", warning: `${provider.id}: model discovery failed (${reason}) and there is no cached list` };
  }
}

/** A /models answer this recent is reused instead of asking again. */
const FRESH_MS = 60_000;
const recent = new Map<string, { at: number; result: Promise<Discovery> }>();

/**
 * One /models request per provider at a time: the background refresh, pi's own
 * model refresh (`/model`) share an in-flight or fresh answer.
 * `force` always asks again.
 */
function discover(provider: ProviderSettings, signal: AbortSignal, force = false): Promise<Discovery> {
  const hit = recent.get(provider.id);
  if (!force && hit && Date.now() - hit.at < FRESH_MS) return hit.result;
  const result = fetchAndCache(provider, signal);
  recent.set(provider.id, { at: Date.now(), result });
  // A failed answer is not worth reusing.
  void result.then((r) => {
    if (r.source !== "live" && recent.get(provider.id)?.result === result) recent.delete(provider.id);
  });
  return result;
}

const summarize = (provider: ProviderSettings, list: DiscoveredModel[], source: ProviderSummary["source"], error?: string): ProviderSummary => ({
  id: provider.id,
  models: buildModels(provider, list).length,
  source,
  error,
});

function saveOrigins(provider: ProviderSettings, list: DiscoveredModel[]): void {
  const state = shared();
  state.origins ??= new Map();
  state.origins.set(provider.id, modelOrigins(list));
}

/** `onRefresh` hears about every pi-driven refresh (`/model`), so the header can follow it. */
function register(
  pi: ExtensionAPI,
  provider: ProviderSettings,
  startupList: DiscoveredModel[],
  onRefresh?: (result: Discovery) => void,
): void {
  saveOrigins(provider, startupList);
  const config: ProviderConfig = {
    name: provider.name ?? provider.id,
    baseUrl: provider.baseUrl,
    api: provider.api as ProviderConfig["api"],
    apiKey: provider.apiKey,
    headers: provider.headers,
    models: buildModels(provider, startupList),
  };
  if (provider.discovery) {
    config.refreshModels = async ({ signal, allowNetwork, force }) => {
      if (!allowNetwork) return buildModels(provider, readCachedList(provider.id) ?? startupList);
      const result = await discover(provider, signal, force);
      saveOrigins(provider, result.list);
      onRefresh?.(result);
      return buildModels(provider, result.list);
    };
  }
  pi.registerProvider(provider.id, config);
}

/** How long a background refresh waits for a provider before giving up. */
const BACKGROUND_TIMEOUT_MS = 15_000;

export interface StartupPlan {
  /** Models to register before pi starts. */
  list: DiscoveredModel[];
  source: ProviderSummary["source"];
  /** Fetch /models before startup continues (only when there is nothing cached). */
  block: boolean;
  /** Fetch /models in the background after startup. */
  background: boolean;
}

/** Cache first: pi starts from the last good list and refreshes it in the background. */
export function startupPlan(provider: ProviderSettings, cached: DiscoveredModel[] | undefined, offline: boolean): StartupPlan {
  if (!provider.discovery) return { list: [], source: "static", block: false, background: false };
  if (offline) return { list: cached ?? [], source: cached ? "cache" : "none", block: false, background: false };
  if (cached) return { list: cached, source: "pending", block: false, background: true };
  return { list: [], source: "none", block: true, background: false };
}

/** Every field read from a discovered entry, so any change re-registers. */
const ids = (list: DiscoveredModel[]) =>
  JSON.stringify(list.map((m) => [m.id, m.context_length, m.max_model_len, m.context_window, m.max_input_tokens, m.max_tokens, m.owned_by, m.cost]).sort());
export const sameList = (a: DiscoveredModel[], b: DiscoveredModel[]) => ids(a) === ids(b);

export default async function providers(pi: ExtensionAPI): Promise<void> {
  const warnings: string[] = [];
  let settings: ProviderSettings[] = [];
  try {
    settings = loadProvidersConfig();
  } catch (err) {
    const why = err instanceof ConfigError ? err.message : String(err);
    warnings.push(`pi-crstian: cannot read ${defaultConfigPath()}: ${why}`);
  }

  const offline = /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "");
  const state = shared();
  const plans = settings.map((provider) => startupPlan(provider, readCachedList(provider.id), offline));

  const update = (i: number, summary: ProviderSummary) => {
    state.providers = state.providers.map((p, j) => (j === i ? summary : p));
    state.notify?.();
  };

  // Only providers with no cached list hold startup back (the first run, or a new provider).
  state.providers = await Promise.all(
    settings.map(async (provider, i) => {
      const plan = plans[i];
      let { list, source } = plan;
      let error: string | undefined;
      if (plan.block) {
        const result = await discover(provider, AbortSignal.timeout(STARTUP_TIMEOUT_MS));
        ({ list, source } = result);
        if (result.warning) warnings.push((error = result.warning));
      }
      register(pi, provider, list, (r) => update(i, summarize(provider, r.list, r.source, r.warning)));
      return summarize(provider, list, source, error);
    }),
  );

  // Background refresh: re-register only when the list changed, then let the header redraw.
  settings.forEach((provider, i) => {
    if (!plans[i].background) return;
    void discover(provider, AbortSignal.timeout(BACKGROUND_TIMEOUT_MS)).then((result) => {
      if (result.source === "live" && !sameList(result.list, plans[i].list))
        register(pi, provider, result.list, (r) => update(i, summarize(provider, r.list, r.source, r.warning)));
      update(i, summarize(provider, result.list, result.source, result.warning));
    });
  });

  if (warnings.length > 0) {
    pi.on("session_start", async (_event, ctx) => {
      for (const w of warnings) ctx.ui.notify(w, "warning");
    });
  }
}
