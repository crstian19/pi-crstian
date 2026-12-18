/**
 * State shared by the pi-crstian extensions. Each extension is loaded as its own
 * module, so the state lives on globalThis under one key instead of in a module.
 */
export interface ProviderSummary {
  id: string;
  models: number;
  /** live: answered /models now; pending: cached list while the refresh runs; cache: refresh failed, last good list; static: no discovery. */
  source: "live" | "pending" | "cache" | "static" | "none";
  error?: string;
}

export interface TimeboxControl {
  /** Human label of the active budget, e.g. "45m / $2", or undefined when off. */
  label(): string | undefined;
  /** Arms a budget for the rest of the session. Returns an error message, or undefined on success. */
  arm(limitText: string): string | undefined;
  /** Turns the budget off. */
  disarm(): void;
  /** For the footer: "13m/45m" and the fraction of the tighter budget used, or undefined when off. */
  progress(): { label: string; used: number } | undefined;
}

export interface CrstianState {
  providers: ProviderSummary[];
  /** Called when provider summaries change (background discovery); the header redraws. */
  notify?: () => void;
  guardsEnabled: boolean;
  /** Role → "provider/id[:level]" from /models (roles extension). */
  roles?: () => Record<string, string>;
  timebox?: TimeboxControl;
  /** Provider id → model id → who serves it, for gateways that mix upstreams (providers extension). */
  origins?: Map<string, Map<string, string>>;
}

const KEY = "__piCrstian";

export function shared(): CrstianState {
  const g = globalThis as unknown as Record<string, CrstianState | undefined>;
  g[KEY] ??= { providers: [], guardsEnabled: true };
  return g[KEY];
}
