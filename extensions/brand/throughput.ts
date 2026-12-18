/**
 * Tokens-per-second meter for the main agent.
 *
 * - A finished response counts its real output tokens (thinking included) over
 *   the whole request, `durationMs` from pi: that works whether the provider
 *   streams token by token or sends everything in one burst after thinking
 *   (some gateways do the latter, so a "first token to last" window is ~4 ms).
 * - While text streams in gradually, the rate is estimated from the characters
 *   received (~4 per token), as omp-throughput does.
 * - Between the request and the first token, `waiting()` gives the elapsed time.
 */
export const HISTORY = 12;
const CHARS_PER_TOKEN = 4;
/** Below this the rate is noise (a single burst divided by a few milliseconds). */
const MIN_ELAPSED_MS = 300;

export class Throughput {
  /** Rates of the last completed responses, oldest first. */
  readonly history: number[] = [];
  last = 0;
  /** Time to first token of the last response, in ms. */
  ttft?: number;
  streaming = false;
  /** When the current request was sent, undefined when idle. */
  private requestedAt: number | undefined;
  private startedAt = 0;
  /** Time of the first streamed character, undefined until it arrives. */
  private firstAt: number | undefined;
  private chars = 0;

  /** A request to the model was sent (turn start). */
  request(now: number): void {
    this.requestedAt = now;
  }

  /** ms since the request while no text has arrived yet, otherwise undefined. */
  waiting(now: number): number | undefined {
    if (this.requestedAt === undefined || this.firstAt !== undefined) return undefined;
    return now - this.requestedAt;
  }

  start(now: number): void {
    this.requestedAt ??= now;
    this.streaming = true;
    this.startedAt = now;
    this.firstAt = undefined;
    this.chars = 0;
  }

  delta(now: number, text: string): void {
    if (!this.streaming || text.length === 0) return;
    if (this.firstAt === undefined) {
      this.firstAt = now;
      this.ttft = now - this.startedAt;
    }
    this.chars += text.length;
  }

  /** Live estimate while streaming, otherwise the last completed rate. */
  rate(now: number): number {
    if (!this.streaming || this.firstAt === undefined) return this.last;
    const elapsed = now - this.firstAt;
    return elapsed >= MIN_ELAPSED_MS ? this.chars / CHARS_PER_TOKEN / (elapsed / 1000) : this.last;
  }

  /**
   * Closes the response. `outputTokens` is the provider's count and `durationMs`
   * pi's request-to-end time, when they are known.
   */
  end(now: number, outputTokens?: number, durationMs?: number, stopReason?: string): void {
    // A cancelled or failed response did not finish: its partial rate would skew the history.
    if (stopReason === "aborted" || stopReason === "error") return this.reset();
    const tokens = outputTokens && outputTokens > 0 ? outputTokens : this.chars / CHARS_PER_TOKEN;
    const since = this.requestedAt ?? this.startedAt;
    const elapsed = durationMs && durationMs > 0 ? durationMs : this.streaming ? now - since : 0;
    if (elapsed >= MIN_ELAPSED_MS && tokens > 0) {
      this.last = tokens / (elapsed / 1000);
      this.history.push(this.last);
      if (this.history.length > HISTORY) this.history.shift();
    }
    this.streaming = false;
    this.requestedAt = undefined;
    this.firstAt = undefined;
    this.chars = 0;
  }

  /** Forgets the request in flight without recording it (run ended, aborted or failed). */
  reset(): void {
    this.streaming = false;
    this.requestedAt = undefined;
    this.firstAt = undefined;
    this.chars = 0;
  }

  mean(): number {
    return this.history.length === 0 ? 0 : this.history.reduce((a, b) => a + b, 0) / this.history.length;
  }
}

const BARS = "▁▂▃▄▅▆▇█";

/** One block per value, scaled to the largest. */
export function sparkline(values: readonly number[]): string {
  const max = Math.max(...values, 0);
  if (max <= 0) return "";
  return values.map((v) => BARS[Math.min(BARS.length - 1, Math.max(0, Math.round((v / max) * (BARS.length - 1))))]).join("");
}

export function formatRate(tps: number): string {
  if (tps <= 0) return "–";
  return tps < 10 ? tps.toFixed(1) : Math.round(tps).toString();
}
