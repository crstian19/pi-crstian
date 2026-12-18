import { fitLine, visibleLength } from "./header.ts";
import { COLORS } from "./logo.ts";
import { formatRate, sparkline } from "./throughput.ts";

export interface FooterInfo {
  model?: { id: string; provider: string };
  /** Tag of the role the model is assigned to in /models (DEFAULT, SMOL...). */
  role?: string;
  thinking?: string;
  cwd: string;
  home?: string;
  branch?: string | null;
  context?: { tokens: number | null; window: number; percent: number | null };
  /** `waitingMs`: time since the request while the model has not sent text yet (thinking). */
  tps: { rate: number; streaming: boolean; waitingMs?: number; history: readonly number[]; mean: number };
  usage: { input: number; output: number; cacheRead: number; cost: number };
  timebox?: { label: string; used: number };
  /** Other extensions' setStatus texts, shown last and dropped first. */
  statuses: string[];
}

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(";");
const paint = (hex: string, text: string) => `\x1b[38;2;${rgb(hex)}m${text}\x1b[39m`;
const muted = (t: string) => paint(COLORS.muted, t);
const SEP = muted("  │  ");

/** Rounds first, then picks the unit from the rounded value, so 999.7 is "1.0k", not "1000". */
export function formatTokens(n: number): string {
  const whole = Math.max(0, Math.round(n));
  if (whole < 1000) return String(whole);
  const k = Number((whole / 1000).toFixed(1));
  if (k < 100) return `${k.toFixed(1)}k`;
  if (Math.round(k) < 1000) return `${Math.round(k)}k`;
  const m = whole / 1_000_000;
  return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
}

/** Cyan when there is room, violet past half, pink past 80%. */
export function levelColor(fraction: number): string {
  return fraction >= 0.8 ? COLORS.pink : fraction >= 0.5 ? COLORS.violet : COLORS.cyan;
}

const speedColor = (tps: number) => (tps >= 60 ? COLORS.cyan : tps >= 20 ? COLORS.violet : COLORS.pink);

export function bar(fraction: number, width = 10): string {
  const f = Math.min(1, Math.max(0, fraction));
  const full = Math.round(f * width);
  return paint(levelColor(f), "▰".repeat(full)) + muted("▱".repeat(width - full));
}

function contextSegment(c: FooterInfo["context"]): string | undefined {
  if (!c) return undefined;
  if (c.percent === null || c.tokens === null) return `${muted("ctx")} ${bar(0)} ${muted(`?/${formatTokens(c.window)}`)}`;
  const f = c.percent / 100;
  return `${muted("ctx")} ${bar(f)} ${paint(levelColor(f), `${Math.round(c.percent)}%`)} ${muted(`${formatTokens(c.tokens)}/${formatTokens(c.window)}`)}`;
}

function tpsSegment(t: FooterInfo["tps"], withSpark: boolean): string {
  if (t.waitingMs !== undefined) {
    const spark = withSpark && t.history.length > 1 ? ` ${paint(COLORS.violet, sparkline(t.history))}` : "";
    return `${paint(COLORS.violet, `thinking ${Math.floor(t.waitingMs / 1000)}s`)}${spark}`;
  }
  const rate = t.rate > 0 ? paint(speedColor(t.rate), formatRate(t.rate)) : muted("–");
  const spark = withSpark && t.history.length > 1 ? ` ${paint(COLORS.violet, sparkline(t.history))}` : "";
  const mean = withSpark && t.history.length > 1 ? ` ${muted(`μ${formatRate(t.mean)}`)}` : "";
  return `${rate} ${muted("tps")}${spark}${mean}`;
}

function shortPath(cwd: string, home?: string): string {
  return home && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd;
}

// Only characters every monospace font has: no emoji (⚡ is drawn two cells wide by some
// terminals, which breaks the layout) and no rare symbols (⎇ ⏱ ⟳ show as boxes).

/**
 * Joins segments in priority order and stops at the first one that does not fit,
 * so a narrow terminal drops the least important pieces (the end), never a
 * middle one. Returns how many segments were kept.
 */
function fit(segments: (string | undefined)[], width: number): { line: string; kept: number } {
  const present = segments.filter((s): s is string => Boolean(s));
  const kept: string[] = [];
  for (const s of present) {
    if (visibleLength([...kept, s].join(SEP)) > width) break;
    kept.push(s);
  }
  return { line: kept.join(SEP), kept: kept.length };
}

/** Left and right parts on one line; the right part goes first when space runs out. */
function spread(left: string, right: string, width: number): string {
  const gap = width - visibleLength(left) - visibleLength(right);
  if (gap >= 2) return left + " ".repeat(gap) + right;
  return left;
}

export function renderFooter(width: number, info: FooterInfo): string[] {
  const w = Math.max(1, width - 1);
  const model = info.model
    ? `${paint(COLORS.violet, "●")} ${paint(COLORS.text, info.model.id)}${info.role ? ` ${paint(COLORS.pink, info.role)}` : ""} ${muted(info.model.provider)}${info.thinking ? muted(` · ${info.thinking}`) : ""}`
    : muted("no model");
  const where = `${muted(shortPath(info.cwd, info.home))}${info.branch ? ` ${paint(COLORS.cyan, info.branch)}` : ""}`;

  const u = info.usage;
  const tokens = u.input + u.output > 0 ? `${muted("↑")}${formatTokens(u.input)} ${muted("↓")}${formatTokens(u.output)}${u.cacheRead > 0 ? ` ${muted("cache")} ${formatTokens(u.cacheRead)}` : ""}` : undefined;
  const cost = u.cost > 0 ? paint(COLORS.text, `$${u.cost < 1 ? u.cost.toFixed(3) : u.cost.toFixed(2)}`) : undefined;
  const timebox = info.timebox ? `${muted("timebox")} ${paint(levelColor(info.timebox.used), info.timebox.label)}` : undefined;

  const rest = [timebox, tokens, cost, ...info.statuses.map(muted)];
  const ctx = contextSegment(info.context);
  const tpsAt = ctx ? 1 : 0; // index of the tps segment among the present ones
  let second = fit([ctx, tpsSegment(info.tps, true), ...rest], w);
  // No room for the sparkline: try the compact rate before giving tps up.
  if (second.kept <= tpsAt) second = fit([ctx, tpsSegment(info.tps, false), ...rest], w);

  return [fitLine(spread(model, where, w), w), fitLine(second.line, w)];
}
