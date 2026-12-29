import { splitCommand } from "../guards/shell.ts";

/** Parses `45m`, `1h30m`, `90s`, `2h` or a bare number of seconds into milliseconds. */
export function parseDuration(text: string): number | undefined {
  const s = text.replace(/\s+/g, "").toLowerCase();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(s)) ms = Number(s) * 1000;
  else if (/^(\d+(\.\d+)?[hms])+$/.test(s)) {
    const unit = { h: 3_600_000, m: 60_000, s: 1_000 };
    ms = [...s.matchAll(/(\d+(?:\.\d+)?)([hms])/g)].reduce((sum, m) => sum + Number(m[1]) * unit[m[2] as keyof typeof unit], 0);
  } else return undefined;
  ms = Math.round(ms);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

export function formatDuration(ms: number): string {
  if (ms < 120_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const totalMin = Math.round(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h${m > 0 ? `${m}m` : ""}` : `${m}m`;
}

export type Phase = "running" | "half" | "late" | "wrapping-up" | "stopped";

export type Action =
  | { type: "warn"; phase: "half" | "late"; text: string }
  | { type: "wrap-up"; text: string }
  | { type: "stop"; reason: string };

export interface TimeboxOptions {
  /** Time budget in ms. */
  limitMs?: number;
  /** Spend budget in USD. */
  maxCost?: number;
  /** How long the agent gets to write its report once the budget is used up. */
  graceMs: number;
}

/**
 * Budget tracker. Feed it the clock and the money spent; it returns what to do,
 * each step at most once and always in the order half → late → wrap-up → stop.
 */
export class Timebox {
  phase: Phase = "running";
  /** herdr terminal that should get the report (the parent), when known. */
  reportTo?: string;
  private wrapUpAt?: number;

  constructor(
    readonly options: TimeboxOptions,
    readonly startedAt: number,
  ) {}

  /** Fraction of the tightest budget used so far. */
  used(now: number, spent: number): number {
    const byTime = this.options.limitMs ? (now - this.startedAt) / this.options.limitMs : 0;
    const byCost = this.options.maxCost ? spent / this.options.maxCost : 0;
    return Math.max(byTime, byCost);
  }

  private describe(now: number, spent: number): string {
    const parts: string[] = [];
    if (this.options.limitMs) parts.push(`${formatDuration(now - this.startedAt)} of ${formatDuration(this.options.limitMs)}`);
    if (this.options.maxCost) parts.push(`$${spent.toFixed(2)} of $${this.options.maxCost.toFixed(2)}`);
    return parts.join(", ");
  }

  tick(now: number, spent: number): Action[] {
    const actions: Action[] = [];
    if (this.phase === "stopped") return actions;
    const used = this.used(now, spent);
    const where = this.describe(now, spent);

    if (this.phase === "running" && used >= 0.5) {
      this.phase = "half";
      if (used < 0.8)
        actions.push({ type: "warn", phase: "half", text: `Timebox: half of the budget is used (${where}). Say in one or two lines where you are and what is left, then carry on.` });
    }
    if (this.phase === "half" && used >= 0.8) {
      this.phase = "late";
      if (used < 1)
        actions.push({
          type: "warn",
          phase: "late",
          text: `Timebox: 80% of the budget is used (${where}). Do not start anything new. Finish the step you are on, commit only if it is complete and tested, and prepare your report.`,
        });
    }
    if (this.phase === "late" && used >= 1) {
      this.phase = "wrapping-up";
      this.wrapUpAt = now;
      actions.push({
        type: "wrap-up",
        text: `Timebox: the budget is used up (${where}). Stop working now: tools are blocked except reading, git status/log/diff and hc send. Write your report: what is done, what is pending, the state of the branch and worktree. ${
          this.reportTo ? `Send it with: hc send ${this.reportTo} "<report>"` : "Put the report in your final message"
        }, then end your turn.`,
      });
    }
    if (this.phase === "wrapping-up" && this.wrapUpAt !== undefined && now - this.wrapUpAt >= this.options.graceMs) {
      this.phase = "stopped";
      actions.push({ type: "stop", reason: `budget used up (${where}) and the ${formatDuration(this.options.graceMs)} grace period is over` });
    }
    return actions;
  }

  /** While wrapping up, only calls that read, report or clean up jobs are allowed. */
  allowsWhileWrappingUp(toolName: string, input: unknown): boolean {
    if (toolName === "read" || toolName === "grep" || toolName === "find" || toolName === "ls") return true;
    if (["job_output", "job_list", "job_wait", "job_kill", "wait"].includes(toolName)) return true;
    if (toolName === "mission") return true; // How the agent leaves what it needs in the user's panel.
    if (toolName !== "bash") return false;
    const command = String((input as { command?: unknown })?.command ?? "");
    // No command substitution: it could run anything inside an allowed command.
    if (/\$\(|`/.test(command.replace(/'[^']*'/g, ""))) return false;
    const segments = splitCommand(command);
    return segments.length > 0 && segments.every(({ tokens }) => allowedReportCommand(tokens));
  }
}

const READ_ONLY_GIT = new Set(["status", "log", "diff", "show"]);

function allowedReportCommand(tokens: string[]): boolean {
  if (tokens.some((t) => /^[0-9&]?>>?$/.test(t))) return false;
  const [cmd, sub, ...rest] = tokens;
  if (cmd === "hc") return sub === "send" && rest.length >= 2;
  if (cmd !== "git") return false;
  if (READ_ONLY_GIT.has(sub ?? "")) return true;
  return sub === "branch" && rest.every((a) => ["-a", "-v", "-vv", "--show-current", "--list", "-r"].includes(a));
}
