// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs, Inc.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ModelRef, modelKey, type RoleMap, resolveSelector, splitLevel, type ThinkingLevel } from "../roles/roles.ts";

/**
 * Fallback chains when ~/.config/pi-crstian/fallback.json does not exist: none,
 * since model names depend on the providers each user configures.
 */
export const DEFAULT_FALLBACK_CHAINS: Readonly<Record<string, readonly string[]>> = {
  "*": [],
};

export const DEFAULT_COOLDOWN_MS = 60_000;

export interface FallbackConfig {
  /** Failed model key ("provider/id", "provider/*" or "*") → next selectors in order. */
  chains: Record<string, string[]>;
}

export function defaultFallbackConfig(): FallbackConfig {
  return { chains: Object.fromEntries(Object.entries(DEFAULT_FALLBACK_CHAINS).map(([key, list]) => [key, [...list]])) };
}

export function fallbackPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CRSTIAN_FALLBACK ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pi-crstian", "fallback.json");
}

/** Strict shape check: one bad chain invalidates the file instead of half-applying it. */
export function parseFallbackConfig(raw: unknown): FallbackConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("config must be a JSON object");
  const chainsRaw = (raw as { chains?: unknown }).chains;
  if (typeof chainsRaw !== "object" || chainsRaw === null || Array.isArray(chainsRaw)) throw new Error("chains must be an object");
  const chains: Record<string, string[]> = {};
  for (const [rawKey, value] of Object.entries(chainsRaw)) {
    const key = rawKey.trim();
    if (!key) throw new Error("chain keys must not be empty");
    if (!Array.isArray(value)) throw new Error(`chain "${key}" must be an array`);
    const entries: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") throw new Error(`chain "${key}" must contain only strings`);
      const selector = item.trim();
      if (!selector) throw new Error(`chain "${key}" has an empty selector`);
      entries.push(selector);
    }
    chains[key] = entries;
  }
  return { chains };
}

export type ConfigLoad = { config: FallbackConfig; warning?: string };

/** Missing file → built-in default. Broken file → no fallback and a warning, never a crash. */
export function loadFallbackConfig(path = fallbackPath()): ConfigLoad {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { config: defaultFallbackConfig() };
    return { config: { chains: {} }, warning: `cannot read ${path} (${(err as Error).message}); fallback is off` };
  }
  try {
    return { config: parseFallbackConfig(JSON.parse(text)) };
  } catch (err) {
    return { config: { chains: {} }, warning: `cannot read ${path} (${(err as Error).message}); fallback is off` };
  }
}

/** `retry-after` is either delta seconds or an HTTP date. Undefined when absent or unreadable. */
export function parseRetryAfter(value: string | number | null | undefined, now: number = Date.now()): number | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Math.round(Number(text) * 1000);
    return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
  }
  if (/^[-+]/.test(text)) return undefined;
  const date = Date.parse(text);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

// --- Retry hints, adapted from oh-my-pi's extractRetryHint (packages/utils/src/fetch-retry.ts) ---

export type HeaderMap = Record<string, string | undefined> | undefined;

function headerValue(headers: HeaderMap, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value !== undefined && value !== null) return String(value);
  }
  return undefined;
}

// Google's structured metadata uses Go duration strings, including abbreviated durations like `30m`.
const GOOGLE_RPC_RESET_DELAY_PATTERN =
  /"quotaResetDelay"\s*:\s*"((?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)(ms|s))?)"/i;
// "reset after 1h2m3s" / "10m15s" / "39s" / "Resets in 71h48m47s" / "835ms"
const QUOTA_RESET_PATTERN = /(?:reset after|resets?\s+in)\s*(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)(ms|s)\b/i;
// "Please retry in 250ms" / "Please retry in 12s"
const PLEASE_RETRY_PATTERN = /Please retry in ([0-9.]+)(ms|s)/i;
// JSON field: "retryDelay": "34.074824224s"
const RETRY_DELAY_FIELD_PATTERN = /"retryDelay":\s*"([0-9.]+)(ms|s)"/i;
// "try again in 250ms" / "try again in 12s" / "try again in 5 min" / "try again in 2h" / "try again in 90 minutes"
const TRY_AGAIN_PATTERN = /try again in\s+~?\s*([0-9.]+)\s*(ms|sec|s|minutes?|mins?|m|hours?|hrs?|h)\b/i;
// "Your limit will reset in 13 minutes" / "Resets in 3 days" / "Resets in 45min"
const WILL_RESET_IN_PATTERN =
  /(?:will\s+)?resets?\s+in\s+~?\s*([0-9.]+)\s*(ms|sec|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i;
// Compound hours-and-minutes remainder: "Resets in 2hr 15min", "1 hour 1 minute".
const RESET_IN_HR_MIN_PATTERN =
  /resets?\s+in\s+~?\s*(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\s*(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)\b/i;
// "Your limit will reset at 2026-09-01 09:44:51" / "rests until 2026-11-25T14:30:00Z"
const WILL_RESET_AT_PATTERN =
  /\b(?:(?:will\s+)?reset at|rests until)\s+([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)/i;
const CN_RESET_AT_PATTERN = /将在\s*([0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9]{2}:[0-9]{2}:[0-9]{2})\s*重置/i;
const RESET_AT_PATTERNS: readonly RegExp[] = [WILL_RESET_AT_PATTERN, CN_RESET_AT_PATTERN];
// "retry-after-ms=98497000" / "retry-after-ms: 7200000"
const RETRY_AFTER_MS_BODY_PATTERN = /\bretry-after-ms\s*[:=]\s*([0-9]+)\b/i;
// "retry-after: <value>", "retry-after=<value>", or JSON `"retry-after": "<value>"`
const RETRY_AFTER_BODY_LABEL_PATTERN = /\bretry-after['"]?[ \t]*[:=][ \t]*['"]?/gi;
const HTTP_DATE_PATTERN =
  /(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),[ \t]+\d{1,2}[ \t]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[ \t]+\d{4}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+(?:GMT|UTC|[+-]\d{4})\b|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),[ \t]+\d{1,2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2,4}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+(?:GMT|UTC)\b/iy;
const ASCTIME_DATE_PATTERN =
  /(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[ \t]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[ \t]+\d{1,2}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+\d{4}\b/iy;
const ISO_RETRY_DATE_PATTERN =
  /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?(?=$|[\s,;"')\]}]|\.(?:\s|$))/iy;
const RETRY_AFTER_SECONDS_PATTERN = /-?(?:\d+(?:\.\d+)?|\.\d+)(?=$|[\s,;"')\]}]|\.(?:\s|$))/y;

function stickyMatch(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

function unitToMs(unit: string): number | undefined {
  switch (unit.toLowerCase()) {
    case "ms":
      return 1;
    case "s":
    case "sec":
      return 1000;
    case "m":
    case "min":
    case "mins":
    case "minute":
    case "minutes":
      return 60_000;
    case "h":
    case "hr":
    case "hrs":
    case "hour":
    case "hours":
      return 60 * 60_000;
    case "d":
    case "day":
    case "days":
      return 24 * 60 * 60_000;
    default:
      return undefined;
  }
}

function parseResetHeader(value: string | undefined, unit: "ms" | "s", now: number): number | undefined {
  if (!value) return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  let targetMs: number | undefined;
  if (unit === "ms") {
    if (numeric > 1e12) targetMs = numeric;
    else if (numeric > 1e9) targetMs = numeric * 1000;
    else return Math.ceil(numeric);
  } else {
    if (numeric > 1e12) targetMs = numeric;
    else if (numeric > 1e9) targetMs = numeric * 1000;
    else return Math.ceil(numeric * 1000);
  }
  if (targetMs <= now) return undefined;
  return Math.ceil(targetMs - now);
}

/** Retry delay from response headers (same precedence as omp). */
export function retryHintFromHeaders(headers: HeaderMap, now: number = Date.now()): number | undefined {
  if (!headers) return undefined;
  const retryAfterMsRaw = headerValue(headers, "retry-after-ms");
  if (retryAfterMsRaw) {
    const ms = Number(retryAfterMsRaw);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  const retryAfter = parseRetryAfter(headerValue(headers, "retry-after"), now);
  if (retryAfter !== undefined) return retryAfter;
  const resetMs = parseResetHeader(headerValue(headers, "x-ratelimit-reset-ms"), "ms", now);
  if (resetMs !== undefined) return resetMs;
  const resetSeconds = parseResetHeader(headerValue(headers, "x-ratelimit-reset"), "s", now);
  if (resetSeconds !== undefined) return resetSeconds;
  const resetAfterRaw = headerValue(headers, "x-ratelimit-reset-after");
  if (resetAfterRaw) {
    const seconds = Number(resetAfterRaw);
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);
  }
  return undefined;
}

function parseRetryAfterBodyValue(body: string, at: number, now: number): { delayMs: number; naive: boolean } | undefined {
  let dateMs: number;
  let naive = false;
  const httpDate = stickyMatch(HTTP_DATE_PATTERN, body, at);
  const asctime = httpDate ? null : stickyMatch(ASCTIME_DATE_PATTERN, body, at);
  const iso = httpDate || asctime ? null : stickyMatch(ISO_RETRY_DATE_PATTERN, body, at);
  if (httpDate) {
    dateMs = Date.parse(httpDate[0]);
  } else if (asctime) {
    dateMs = Date.parse(`${asctime[0]} GMT`);
  } else if (iso) {
    const normalized = iso[0].replace(" ", "T");
    naive = normalized.includes("T") && iso[1] === undefined;
    dateMs = Date.parse(naive ? `${normalized}Z` : normalized);
  } else {
    const seconds = Number(stickyMatch(RETRY_AFTER_SECONDS_PATTERN, body, at)?.[0] ?? Number.NaN);
    return Number.isFinite(seconds) ? { delayMs: seconds * 1000, naive: false } : undefined;
  }
  if (Number.isNaN(dateMs)) return undefined;
  return { delayMs: dateMs - now, naive };
}

/** Retry delay found in a provider error body (same patterns as omp; longest wins, 0 means retry now). */
export function retryHintFromBody(message: string | undefined, now: number = Date.now()): number | undefined {
  const body = message;
  if (!body) return undefined;
  let longestMs: number | undefined;
  let retryNow = false;
  let longestNaiveMs: number | undefined;
  const considerNaive = (ms: number | undefined): void => {
    if (ms !== undefined && ms > 0 && (longestNaiveMs === undefined || ms > longestNaiveMs)) longestNaiveMs = ms;
  };
  const consider = (ms: number | undefined): void => {
    if (ms !== undefined && ms > 0 && (longestMs === undefined || ms > longestMs)) longestMs = ms;
  };
  const considerClamped = (ms: number | undefined): void => {
    if (ms === undefined) return;
    if (ms > 0) consider(ms);
    else retryNow = true;
  };

  const quotaResetDelay = GOOGLE_RPC_RESET_DELAY_PATTERN.exec(body);
  const quotaResetDelayMs = quotaResetDelay?.[1]
    ? Math.floor(
        Number(quotaResetDelay[2] ?? 0) * 3_600_000 +
          Number(quotaResetDelay[3] ?? 0) * 60_000 +
          Number(quotaResetDelay[4] ?? 0) * (quotaResetDelay[5]?.toLowerCase() === "ms" ? 1 : 1_000),
      )
    : undefined;
  const hasStructuredQuotaDelay = quotaResetDelayMs !== undefined && Number.isFinite(quotaResetDelayMs);
  if (hasStructuredQuotaDelay) considerClamped(quotaResetDelayMs);

  const quotaMatch = hasStructuredQuotaDelay ? null : QUOTA_RESET_PATTERN.exec(body);
  if (quotaMatch) {
    const hours = quotaMatch[1] ? Number.parseInt(quotaMatch[1], 10) : 0;
    const minutes = quotaMatch[2] ? Number.parseInt(quotaMatch[2], 10) : 0;
    const seconds = Number.parseFloat(quotaMatch[3]!);
    if (!Number.isNaN(seconds)) {
      const subMinuteMs = quotaMatch[4]!.toLowerCase() === "ms" ? seconds : seconds * 1000;
      const totalMs = (hours * 60 + minutes) * 60_000 + subMinuteMs;
      consider(totalMs > 0 ? totalMs : undefined);
    }
  }
  for (const pattern of RESET_AT_PATTERNS) {
    const match = pattern.exec(body);
    if (!match?.[1]) continue;
    const normalized = match[1].replace(" ", "T");
    const hasOffset = /(?:Z|[+-][0-9]{2}:?[0-9]{2})$/i.test(normalized);
    const parsed = Date.parse(hasOffset ? normalized : `${normalized}Z`);
    if (!Number.isNaN(parsed) && parsed > now) {
      if (hasOffset) consider(parsed - now);
      else considerNaive(parsed - now);
    }
  }
  const compoundResetMatch = hasStructuredQuotaDelay ? null : RESET_IN_HR_MIN_PATTERN.exec(body);
  if (compoundResetMatch?.[1] && compoundResetMatch[2]) {
    const hours = Number.parseFloat(compoundResetMatch[1]);
    const minutes = Number.parseFloat(compoundResetMatch[2]);
    const totalMs = (hours * 60 + minutes) * 60_000;
    if (Number.isFinite(totalMs) && hours >= 0 && minutes >= 0 && totalMs > 0) consider(totalMs);
  }
  const accountResetMatch = hasStructuredQuotaDelay ? null : WILL_RESET_IN_PATTERN.exec(body);
  if (accountResetMatch?.[1]) {
    const value = Number.parseFloat(accountResetMatch[1]);
    if (Number.isFinite(value) && value > 0) {
      const unitMs = unitToMs(accountResetMatch[2]!);
      if (unitMs !== undefined) consider(value * unitMs);
    }
  }

  const retryAfterMsMatch = RETRY_AFTER_MS_BODY_PATTERN.exec(body);
  if (retryAfterMsMatch?.[1]) {
    const ms = Number(retryAfterMsMatch[1]);
    if (Number.isFinite(ms)) considerClamped(ms);
  }

  for (const pattern of [PLEASE_RETRY_PATTERN, RETRY_DELAY_FIELD_PATTERN, TRY_AGAIN_PATTERN]) {
    const match = pattern.exec(body);
    if (match?.[1]) {
      const value = Number.parseFloat(match[1]);
      if (Number.isFinite(value) && value > 0) {
        const unitMs = unitToMs(match[2]!);
        if (unitMs !== undefined) consider(value * unitMs);
      }
    }
  }

  for (const match of body.matchAll(RETRY_AFTER_BODY_LABEL_PATTERN)) {
    const parsed = parseRetryAfterBodyValue(body, match.index + match[0].length, now);
    if (parsed === undefined) continue;
    // An absolute timestamp without an offset is ambiguous; it resolves only as a fallback.
    if (parsed.naive) considerNaive(parsed.delayMs);
    else considerClamped(parsed.delayMs);
  }

  const resetMsMatch = /x-ratelimit-reset-ms\s*[:=]\s*(\d+)/i.exec(body);
  if (resetMsMatch) {
    const resetMs = Number(resetMsMatch[1]);
    if (!Number.isNaN(resetMs)) considerClamped(resetMs > 1_000_000_000_000 ? resetMs - now : resetMs);
  }
  const resetMatch = /x-ratelimit-reset\s*[:=]\s*(\d+)/i.exec(body);
  if (resetMatch) {
    const resetSeconds = Number(resetMatch[1]);
    if (!Number.isNaN(resetSeconds)) {
      considerClamped(resetSeconds > 1_000_000_000 ? resetSeconds * 1000 - now : resetSeconds * 1000);
    }
  }
  return longestMs ?? longestNaiveMs ?? (retryNow ? 0 : undefined);
}

/** Server-suggested retry delay from response headers, else from the error body. */
export function extractRetryHint(headers: HeaderMap, message?: string, now: number = Date.now()): number | undefined {
  const fromHeaders = retryHintFromHeaders(headers, now);
  if (fromHeaders !== undefined) return fromHeaders;
  return retryHintFromBody(message, now);
}

export type FailureKind =
  | "rate-limit"
  | "quota"
  | "overloaded"
  | "server"
  | "timeout"
  | "auth"
  | "context-overflow"
  | "aborted"
  | "tool"
  | "none"
  | "unknown";

export interface FailureSignal {
  stopReason?: string;
  errorMessage?: string;
  status?: number;
  retryAfter?: string | number | null;
  /** Already-parsed retry delay in ms (wins over `retryAfter` and body hints). */
  retryAfterMs?: number;
  aborted?: boolean;
  toolError?: boolean;
  now?: number;
}

export interface FailureClassification {
  /** Whether switching to another model can help. */
  switchable: boolean;
  kind: FailureKind;
  /** Parsed retry hint (header or body), when present. */
  retryAfterMs?: number;
}

const AUTH_PATTERN =
  /\b(?:401|403)\b|unauthori[sz]ed|forbidden|authentication (?:failed|error|required)|invalid[ _-]?api[ _-]?key|incorrect api key|no api key|missing api key|api key (?:is )?(?:invalid|missing|required)|permission denied|access denied|invalid x-api-key|invalid bearer/i;

const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt (?:is )?too long/i,
  /prompt exceeds max length/i,
  /request_too_large/i,
  /decoded body exceeds \d+ bytes/i,
  /input is too long/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length/i,
  /context window exceeded/i,
  /context[_ ]length[_ ]exceeded/i,
  /context window exceeds limit/i,
  /maximum context length is \d+ tokens/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /input token count.*exceeds the maximum/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /exceeded model token limit/i,
  /too large for model with \d+ maximum context length/i,
  /model_context_window_exceeded/i,
  /range of input length should be/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /request exceeds the maximum size/i,
  /^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i,
];

// Patterns adapted from oh-my-pi's error classifiers (packages/ai/src/error/rate-limit.ts and flags.ts).
const RATE_LIMIT_PATTERN =
  /rate[ _-]?limit|too many requests|throttl|(?<![a-z0-9_-])429(?![a-z0-9_-])|requests? (?:per|\/) ?minute|(?:requests?|tokens?|calls?)\s*(?:\/|per)\s*(?:s|sec|second|m|min|minute)\b|\brpm\b|tokens? (?:per|\/) ?minute|\btpm\b/i;
const OVERLOADED_PATTERN =
  /overload|server[ _-]?busy|high[ _-]?demand|peak[ _-]?load|(?:at|over|insufficient|no)[ _-]?capacity|capacity[ _-]?(?:exceeded|exhausted)|resource[ _.-]?exhausted|model[ _-]?capacity[ _-]?(?:exhausted|exceeded)|too many\s+concurren\w*\s+(?:requests?|invocations?)|concurren\w*\b[^\n]{0,60}\b(?:limit|quota|exceed\w*|reach\w*)|(?:limit|quota|exceed\w*|reach\w*)[^\n]{0,60}\bconcurren\w*/i;
const QUOTA_PATTERNS: readonly RegExp[] = [
  /quota/i,
  /insufficient[ _-]?(?:credit|credits|funds|balance)/i,
  /credit balance/i,
  /out of credits?/i,
  /run out of credits/i,
  /no credits?/i,
  /payment[ _-]?required/i,
  /billing/i,
  /usage[ _-]?limit/i,
  /usage_limit_reached|usage_not_included|limit_reached/i,
  /available balance/i,
  /(?<![a-z0-9_-])402(?![a-z0-9_-])/i,
  /spend(?:ing)?[\s_-]?(?:limit|cap)\b/i,
  /\bbudget(?:[\s_-]+has[\s_-]+been)?[\s_-]+exceeded\b/i,
  /\busage credits are required\b|\bcredits_required\b/i,
  /\bprepaid balance\b[^\n]{0,40}\b(?:used up|exhausted|depleted)\b/i,
  /\baccess_terminated_error\b/i,
  /\bbalance[ _-]?exhausted\b/i,
  /\bout of (?:extra )?usage\b/i,
  /\bpersonal-team-blocked\b/i,
  /\bclinepass limit\b|\bfree limit reached on model\b/i,
  /\b(?:tokens|requests|usage|allowance) per (?:day|month)\b/i,
  /\breached (?:today's|your monthly)\b[^\n]{0,80}\b(?:limit|allowance)\b/i,
  /\bfree[-_ ]models[-_ ]per[-_ ]day\b/i,
  /\bx-ratelimit-limit-[a-z0-9-]+:\s*0(?![\d.])/i,
  /(?:额度|配额)已?(?:用|耗)(?:完|尽)|限额.{0,30}重置|余额不足/i,
];
const SUBSCRIPTION_CAP_PATTERN =
  /\b(?:subscription|plan|membership)\b[^\n]{0,80}\b(?:rate.?limits?|quota|cap)\b|\b(?:rate.?limits?|quota|cap)\b[^\n]{0,80}\b(?:subscription|plan|membership)\b/i;
const TRANSIENT_INTERVAL_PATTERN = /\bper\s+(?:second|minute)\b/i;
const CN_QUOTA_EXHAUSTED_PATTERN = /(?:使用|用量).{0,30}?上限/i;
const CN_TRANSIENT_CAP_PATTERN = /速率.{0,30}上限|频率.{0,30}上限|每分钟.{0,30}上限|并发.{0,30}上限|使用.{0,30}(?:速率|频率|每分钟|并发).{0,30}上限/i;
const SERVER_PATTERN =
  /internal server error|bad gateway|service unavailable|gateway timeout|server error|\b(?:http|status)(?:\s+code)?\s*[:=]?\s*\(?5\d\d(?![a-z0-9])|\b(?:error|status)\s+code\s*[:=]?\s*\(?5\d\d(?![a-z0-9])|\bAPI error\s*\(\s*5\d\d\s*\)|\b5\d\d\s*(?:status|error|internal server error|bad gateway|gateway timeout|service unavailable)\b/i;
const TOOL_ERROR_PATTERN = /^(?:tool\b.*\b(?:failed|error|not found|blocked)|tool execution (?:failed|error))/i;

function matchesQuotaText(text: string): boolean {
  if (QUOTA_PATTERNS.some((p) => p.test(text))) return true;
  if (SUBSCRIPTION_CAP_PATTERN.test(text) && !TRANSIENT_INTERVAL_PATTERN.test(text)) return true;
  if (CN_QUOTA_EXHAUSTED_PATTERN.test(text) && !CN_TRANSIENT_CAP_PATTERN.test(text)) return true;
  return false;
}

// --- Structured Google RPC RESOURCE_EXHAUSTED bodies, adapted from oh-my-pi's parseGoogleRpcRateLimitReason ---

const GOOGLE_RPC_ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const GOOGLE_RPC_QUOTA_FAILURE_TYPE = "type.googleapis.com/google.rpc.QuotaFailure";
const GOOGLE_RPC_RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";
const LONG_RATE_LIMIT_DELAY_MS = 5 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseJsonBody(errorMessage: string): Record<string, unknown> | undefined {
  const start = errorMessage.indexOf("{");
  const end = errorMessage.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    return asRecord(JSON.parse(errorMessage.slice(start, end + 1)));
  } catch {
    return undefined;
  }
}

function parseGoogleRpcFailure(errorMessage: string, hintMs: number | undefined): FailureKind | undefined {
  const body = parseJsonBody(errorMessage);
  const error = asRecord(body?.error);
  if (typeof error?.status !== "string" || error.status.trim().toUpperCase() !== "RESOURCE_EXHAUSTED") return undefined;
  if (!Array.isArray(error.details)) return undefined;

  let sawGenericRateLimitInfo = false;
  for (const value of error.details) {
    const detail = asRecord(value);
    if (detail?.["@type"] !== GOOGLE_RPC_ERROR_INFO_TYPE || typeof detail.reason !== "string") continue;
    const reason = detail.reason.trim().toUpperCase();
    if (reason === "MODEL_CAPACITY_EXHAUSTED" || reason === "MODEL_CAPACITY_EXCEEDED") return "overloaded";
    if (reason === "QUOTA_EXHAUSTED" || reason === "INSUFFICIENT_G1_CREDITS_BALANCE") return "quota";
    if (reason === "RATE_LIMIT_EXCEEDED") sawGenericRateLimitInfo = true;
  }

  let sawShortWindowViolation = false;
  for (const value of error.details) {
    const detail = asRecord(value);
    if (detail?.["@type"] !== GOOGLE_RPC_QUOTA_FAILURE_TYPE || !Array.isArray(detail.violations)) continue;
    for (const v of detail.violations) {
      const violation = asRecord(v);
      const quotaValue = violation?.quotaValue;
      if (
        (typeof quotaValue === "string" || typeof quotaValue === "number") &&
        /^\s*0+(?:\.0+)?\s*$/.test(String(quotaValue))
      ) {
        return "quota";
      }
      const quotaId = typeof violation?.quotaId === "string" ? violation.quotaId.toLowerCase() : "";
      const quotaMetric = typeof violation?.quotaMetric === "string" ? violation.quotaMetric.toLowerCase() : "";
      const combined = `${quotaId} ${quotaMetric}`;
      if (combined.includes("perday") || combined.includes("daily") || combined.includes("per_day")) return "quota";
      if (
        combined.includes("perminute") ||
        combined.includes("per_minute") ||
        combined.includes("persecond") ||
        combined.includes("per_second") ||
        combined.includes("per100seconds") ||
        combined.includes("per_100_seconds")
      ) {
        sawShortWindowViolation = true;
      }
    }
  }
  if (sawShortWindowViolation || sawGenericRateLimitInfo) {
    return hintMs !== undefined && hintMs >= LONG_RATE_LIMIT_DELAY_MS ? "quota" : "rate-limit";
  }
  for (const value of error.details) {
    const detail = asRecord(value);
    if (detail?.["@type"] !== GOOGLE_RPC_RETRY_INFO_TYPE) continue;
    if (hintMs !== undefined) return hintMs >= LONG_RATE_LIMIT_DELAY_MS ? "quota" : "rate-limit";
  }
  return undefined;
}

/**
 * Classifies a failed assistant turn. Only provider-side throttling, quota/credit,
 * overload, timeout and 5xx errors switch models; aborts, tool errors, context
 * overflow and auth errors never do.
 */
export function classifyFailure(signal: FailureSignal): FailureClassification {
  if (signal.aborted || signal.stopReason === "aborted") return { switchable: false, kind: "aborted" };
  if (signal.toolError) return { switchable: false, kind: "tool" };
  if (signal.stopReason !== undefined && signal.stopReason !== "error") return { switchable: false, kind: "none" };

  const text = signal.errorMessage ?? "";
  const status = signal.status;
  const now = signal.now ?? Date.now();
  const retryAfterMs =
    signal.retryAfterMs ?? parseRetryAfter(signal.retryAfter, now) ?? retryHintFromBody(text, now);

  if (TOOL_ERROR_PATTERN.test(text)) return { switchable: false, kind: "tool" };

  const withRetry = (kind: FailureKind): FailureClassification =>
    retryAfterMs === undefined ? { switchable: true, kind } : { switchable: true, kind, retryAfterMs };

  // The HTTP status is authoritative: a 429 or 5xx body mentioning "access denied"
  // or a 403 request id must still switch, and 401/403 statuses stay auth errors.
  if (status === 401 || status === 403) return { switchable: false, kind: "auth" };
  if (status === 413) return { switchable: false, kind: "context-overflow" };
  if (status === 408) return withRetry("timeout");

  const rpc = parseGoogleRpcFailure(text, retryAfterMs);
  if (rpc && (status === undefined || status === 429 || status === 400)) return withRetry(rpc);

  if (status === 429) return withRetry("rate-limit");
  if (status === 402) return withRetry("quota");
  if (status !== undefined && status >= 500 && status <= 599) {
    return withRetry(status === 529 || OVERLOADED_PATTERN.test(text) ? "overloaded" : "server");
  }

  // Text fallback: loose auth phrases are only trusted without an HTTP status.
  if (status === undefined && AUTH_PATTERN.test(text)) return { switchable: false, kind: "auth" };
  const rateLimited = RATE_LIMIT_PATTERN.test(text);
  if (OVERFLOW_PATTERNS.some((p) => p.test(text)) && !rateLimited) return { switchable: false, kind: "context-overflow" };
  // A 4xx the provider rejected as a deterministic client error replays identically:
  // transient wording riding on it must not flip it to a switch. Only quota/usage-limit
  // wording still counts, as in omp.
  if (status !== undefined && status >= 400 && status < 500) {
    if (matchesQuotaText(text)) return withRetry("quota");
    return { switchable: false, kind: "unknown" };
  }
  if (rateLimited) return withRetry("rate-limit");
  if (OVERLOADED_PATTERN.test(text)) return withRetry("overloaded");
  if (matchesQuotaText(text)) return withRetry("quota");
  if (SERVER_PATTERN.test(text)) return withRetry("server");
  return { switchable: false, kind: "unknown" };
}

// --- Chain resolution, adapted from oh-my-pi's retry-fallback-chains.ts ---

function splitKey(key: string): [provider: string | undefined, id: string] {
  const slash = key.indexOf("/");
  if (slash < 0) return [undefined, key];
  return [key.slice(0, slash), key.slice(slash + 1)];
}

/** Whether a chain key or entry is a provider wildcard (`provider/*` or `provider/prefix/*`). */
export function isWildcardSelector(selector: string): boolean {
  return selector.endsWith("/*");
}

/** Splits a provider wildcard into its provider and optional model-id prefix. */
export function parseWildcardSelector(
  selector: string,
  hasProvider: (provider: string) => boolean,
): { provider: string; idPrefix?: string } {
  const template = selector.slice(0, -2);
  const slash = template.indexOf("/");
  if (slash < 0 || hasProvider(template)) return { provider: template };
  return { provider: template.slice(0, slash), idPrefix: template.slice(slash + 1) };
}

export interface ChainMatch {
  key?: string;
  selectors: readonly string[];
}

/**
 * Resolves the chain that owns a failed model by specificity: exact model key,
 * longest matching `provider/*` wildcard (`provider/prefix/*` beats `provider/*`),
 * then the `"*"` default chain.
 */
export function matchChain(
  config: FallbackConfig,
  failedKey: string,
  providers: ReadonlySet<string> = new Set(),
): ChainMatch {
  const exact = config.chains[failedKey];
  if (Array.isArray(exact)) return { key: failedKey, selectors: exact };

  const [provider, id] = splitKey(failedKey);
  if (provider !== undefined) {
    let bestKey: string | undefined;
    let bestPrefix = -1;
    for (const key of Object.keys(config.chains)) {
      if (!isWildcardSelector(key)) continue;
      const chain = config.chains[key];
      if (!Array.isArray(chain)) continue;
      const { provider: keyProvider, idPrefix } = parseWildcardSelector(key, (candidate) => providers.has(candidate));
      if (keyProvider !== provider) continue;
      if (idPrefix !== undefined && !id.startsWith(`${idPrefix}/`)) continue;
      const prefixLength = idPrefix?.length ?? 0;
      if (prefixLength > bestPrefix) {
        bestKey = key;
        bestPrefix = prefixLength;
      }
    }
    if (bestKey) return { key: bestKey, selectors: config.chains[bestKey]! };
  }

  const fallback = config.chains["*"];
  if (Array.isArray(fallback)) return { key: "*", selectors: fallback };
  return { selectors: [] };
}

/** Selectors configured for a failed model: its own chain, its provider wildcard, else `"*"`. */
export function chainFor(config: FallbackConfig, failedKey: string, providers?: ReadonlySet<string>): readonly string[] {
  return matchChain(config, failedKey, providers).selectors;
}

export interface CooldownEntry {
  key: string;
  endsAt: number;
}

/**
 * Per-model cooldown after a failure. A failed model stays cooling until `retry-after`
 * (or the default 60 s) elapses; an expired entry means it can be used again.
 */
export class Cooldown {
  private readonly until = new Map<string, number>();

  constructor(readonly defaultMs: number = DEFAULT_COOLDOWN_MS) {}

  /** Marks a model cooling and returns when its cooldown ends. */
  mark(key: string, now: number, retryAfterMs?: number): number {
    const duration = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : this.defaultMs;
    const end = now + duration;
    this.until.set(key, end);
    return end;
  }

  endsAt(key: string): number | undefined {
    return this.until.get(key);
  }

  remaining(key: string, now: number): number {
    const end = this.until.get(key);
    return end === undefined ? 0 : Math.max(0, end - now);
  }

  isCooling(key: string, now: number): boolean {
    return this.remaining(key, now) > 0;
  }

  clear(key: string): void {
    this.until.delete(key);
  }

  reset(): void {
    this.until.clear();
  }
}

export interface FallbackTarget<M extends ModelRef> {
  model: M;
  /** Thinking level carried by the chain entry (`provider/model:level`), if any. */
  level?: ThinkingLevel;
}

/**
 * One interrupted piece of work: remembers which models were already tried so a
 * failure chain never revisits a model, even when chains point at each other.
 */
export class FallbackChain {
  /** The model the session was on when the chain started; its chain stays pinned for later hops. */
  origin?: string;
  /** Every model tried in this failure chain, in order. */
  tried: string[] = [];

  addFailure(key: string): void {
    if (this.origin === undefined) this.origin = key;
    if (!this.tried.includes(key)) this.tried.push(key);
  }

  hasTried(key: string): boolean {
    return this.tried.includes(key);
  }

  private resolveEntry<M extends ModelRef>(
    selector: string,
    currentKey: string,
    available: readonly M[],
    roles: RoleMap,
    preferred: string | undefined,
    providers: ReadonlySet<string>,
  ): FallbackTarget<M> | undefined {
    if (isWildcardSelector(selector)) {
      const [currentProvider, currentId] = splitKey(currentKey);
      if (currentProvider === undefined) return undefined;
      const { provider, idPrefix } = parseWildcardSelector(selector, (candidate) => providers.has(candidate));
      const has = (id: string) => available.some((m) => modelKey(m) === `${provider}/${id}`);
      const bareId = currentId.slice(currentId.lastIndexOf("/") + 1);
      let id: string;
      if (idPrefix !== undefined) {
        id = `${idPrefix}/${bareId}`;
      } else if (bareId !== currentId && !has(currentId) && has(bareId)) {
        // Aggregator → direct: the failing id carries a vendor prefix the target provider does not use.
        id = bareId;
      } else {
        id = currentId;
      }
      const model = available.find((m) => modelKey(m) === `${provider}/${id}`);
      return model ? { model } : undefined;
    }
    const trimmed = selector.trim();
    if (trimmed.startsWith("@")) {
      // Role selectors may resolve through the roles extension's map.
      const resolved = resolveSelector(trimmed, available, roles, preferred);
      if (!resolved.model) return undefined;
      return resolved.level ? { model: resolved.model, level: resolved.level } : { model: resolved.model };
    }
    // Model keys must match an available model exactly: a typo or delisted id is
    // unavailable, never a fuzzy match onto another (possibly costly) model.
    const { base, level } = splitLevel(trimmed);
    const model = available.find((m) => modelKey(m) === base);
    if (!model) return undefined;
    return level ? { model, level } : { model };
  }

  /**
   * Next available model from the chain that owns this failure, keeping the
   * chain pinned to the first failed model across hops (omp's pinned chain key)
   * and then consulting the current model's own chain. Resolves role selectors
   * (`@smol`) and provider wildcards, records the returned model as tried so it
   * cannot be picked again in this chain, and returns any `:level` suffix.
   */
  pickNextTarget<M extends ModelRef>(
    failedKey: string,
    config: FallbackConfig,
    available: readonly M[],
    roles: RoleMap = {},
    preferred?: string,
    isCooling?: (key: string) => boolean,
  ): FallbackTarget<M> | undefined {
    const providers = new Set(available.map((m) => m.provider));
    const prefer = preferred ?? splitKey(failedKey)[0];
    const keys: string[] = [];
    const pushKey = (key: string | undefined) => {
      if (key !== undefined && !keys.includes(key)) keys.push(key);
    };
    const origin = this.origin ?? failedKey;
    pushKey(matchChain(config, origin, providers).key);
    if (origin !== failedKey) pushKey(matchChain(config, failedKey, providers).key);

    for (const key of keys) {
      for (const selector of config.chains[key] ?? []) {
        const target = this.resolveEntry(selector, failedKey, available, roles, prefer, providers);
        if (!target) continue;
        const candidateKey = modelKey(target.model);
        if (candidateKey === failedKey || this.hasTried(candidateKey)) continue;
        if (isCooling?.(candidateKey)) continue;
        this.tried.push(candidateKey);
        return target;
      }
    }
    return undefined;
  }

  /** Model-only form of {@link pickNextTarget}. */
  pickNext<M extends ModelRef>(
    failedKey: string,
    config: FallbackConfig,
    available: readonly M[],
    roles: RoleMap = {},
    preferred?: string,
    isCooling?: (key: string) => boolean,
  ): M | undefined {
    return this.pickNextTarget(failedKey, config, available, roles, preferred, isCooling)?.model;
  }

  reset(): void {
    this.origin = undefined;
    this.tried = [];
  }
}
