// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs, Inc.
/**
 * Pure logic for background jobs: ids, state transitions, output tail
 * truncation and the detector for bash commands ending in `&`.
 */

import { deriveBashJobSlug, sanitizeJobSlug } from "./job-id.ts";

export type JobStatus = "running" | "exited" | "killed" | "failed";

export interface JobRecord {
  id: string;
  name?: string;
  /** Truncated one-line command label, in omp's job label format. */
  label: string;
  command: string;
  cwd: string;
  status: JobStatus;
  /** Exit code when the process exited normally, otherwise null. */
  exitCode: number | null;
  /** Termination signal when it was killed, otherwise null. */
  signal: string | null;
  startedAt: number;
  endedAt?: number;
  /** Byte offset of the log already returned to the agent. */
  readOffset: number;
  /** True once a wait result or an async-result follow-up handed the result over. */
  consumed: boolean;
  /** Always send the async-result follow-up, even for a quick success (bash `cmd &`). */
  notifyOnComplete: boolean;
}

export interface JobStartInput {
  command: string;
  cwd: string;
  name?: string;
  /** Preferred explicit job id (omp's restored/preferred id path). */
  id?: string;
  /** Always deliver a settled result, even when the job succeeded in under a second. */
  notifyOnComplete?: boolean;
}

/** Maximum characters kept in a command-derived job label. */
export const ASYNC_JOB_LABEL_MAX_CHARS = 120;

/** Collapse a launch command to one display line (inline scripts embed newlines/tabs). */
export function collapseCommand(command: string | undefined): string {
  return command ? command.replaceAll(/\s+/gu, " ").trim() : "";
}

/** Truncate a string to maxLen characters, appending an ellipsis if truncated. */
export function truncate(str: string, maxLen: number, ellipsis = "…"): string {
  if (str.length <= maxLen) return str;
  let sliceLen = Math.max(0, maxLen - ellipsis.length);
  const last = str.charCodeAt(sliceLen - 1);
  if (last >= 0xd800 && last <= 0xdbff) sliceLen--;
  return `${str.slice(0, sliceLen)}${ellipsis}`;
}

/** Format a command into a single-line bounded label stored on a managed job row. */
export function formatAsyncJobLabel(command: string): string {
  return truncate(collapseCommand(command), ASYNC_JOB_LABEL_MAX_CHARS, "...");
}

export interface JobOutcome {
  exitCode: number | null;
  signal: string | null;
}

export interface TailLimits {
  maxLines: number;
  maxBytes: number;
}

export const DEFAULT_OUTPUT_LIMITS: TailLimits = { maxLines: 200, maxBytes: 20 * 1024 };

export interface TailWindow {
  text: string;
  truncated: boolean;
  omittedBytes: number;
}

/** Keeps the last `maxLines` lines and the last `maxBytes` bytes of a string, never splitting a UTF-8 character. */
export function tailWindow(text: string, limits: Partial<TailLimits> = {}): TailWindow {
  const maxLines = Math.max(1, Math.floor(limits.maxLines ?? DEFAULT_OUTPUT_LIMITS.maxLines));
  const maxBytes = Math.max(1, Math.floor(limits.maxBytes ?? DEFAULT_OUTPUT_LIMITS.maxBytes));
  let result = text;
  let truncated = false;

  const lines = result.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (lines.length > maxLines) {
    result = lines.slice(-maxLines).join("");
    truncated = true;
  }
  const buf = Buffer.from(result, "utf8");
  if (buf.length > maxBytes) {
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    result = buf.subarray(start).toString("utf8");
    truncated = true;
  }
  const omittedBytes = Math.max(0, Buffer.byteLength(text, "utf8") - Buffer.byteLength(result, "utf8"));
  return { text: result, truncated, omittedBytes };
}

/**
 * Formats a chunk for the model, adding a note on top when tailWindow cut
 * something or when bytes were already skipped before reading the chunk.
 */
export function renderTail(text: string, limits: Partial<TailLimits> = {}, skippedBytes = 0): string {
  const maxLines = Math.max(1, Math.floor(limits.maxLines ?? DEFAULT_OUTPUT_LIMITS.maxLines));
  const maxBytes = Math.max(1, Math.floor(limits.maxBytes ?? DEFAULT_OUTPUT_LIMITS.maxBytes));
  const window = tailWindow(text, { maxLines, maxBytes });
  const omitted = window.omittedBytes + Math.max(0, skippedBytes);
  if (!window.truncated && omitted === 0) return window.text;
  const note = `[output truncated: showing the last ${maxLines} lines / ${maxBytes} bytes; omitted ${omitted} bytes]`;
  return window.text ? `${note}\n${window.text}` : note;
}

/**
 * True when the command ends with a lone unquoted `&` background operator.
 * `&&`, `&>`/`2>&1`, escapes, quotes and text after `&` do not count.
 */
export function endsWithBackgroundOperator(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let last: "amp" | "other" | undefined;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < command.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i++;
      last = "other";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      last = "other";
      continue;
    }
    if (ch === "#") {
      const prev = i > 0 ? command[i - 1] : "";
      if (i === 0 || /\s/.test(prev) || ";&|()".includes(prev)) break;
      last = "other";
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === "&") {
      if (command[i + 1] === "&") {
        last = "other";
        i++;
        continue;
      }
      const prev = i > 0 ? command[i - 1] : "";
      if (command[i + 1] === ">" || prev === ">" || prev === "<" || prev === "|") {
        last = "other";
        continue;
      }
      last = "amp";
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      last = "other";
      continue;
    }
    last = "other";
  }
  return last === "amp";
}

/**
 * Command wrapper for a bash call ending in `&`: wait for every background job
 * of that shell (not just `$!`) and exit with the last non-zero status.
 */
export function waitForAllBackgroundJobs(command: string): string {
  return `${command}
__pi_status=0
for __pi_job in $(jobs -p); do wait "$__pi_job" || __pi_status=$?; done
exit "$__pi_status"`;
}

export class JobRegistry {
  private readonly jobs = new Map<string, JobRecord>();
  /** Session-wide ids already exposed on background/settled jobs; auto slugs never recycle these. */
  private readonly usedAutoIds = new Set<string>();

  private resolveJobId(preferredId: string | undefined, command: string): string {
    const preferred = preferredId?.trim();
    if (preferred) {
      if (!this.jobs.has(preferred)) return preferred;
      let suffix = 2;
      let candidate = `${preferred}-${suffix}`;
      while (this.jobs.has(candidate)) {
        suffix += 1;
        candidate = `${preferred}-${suffix}`;
      }
      return candidate;
    }
    const base = sanitizeJobSlug(deriveBashJobSlug(command)) ?? "bash";
    // A one-word id (`test`, `sleep`) reads as a prose word wherever a reply mentions it, so it is
    // always numbered (`test-1`); a two-word id (`bun-test`) is distinct as is.
    const oneWord = !base.includes("-");
    if (!oneWord && !this.jobs.has(base) && !this.usedAutoIds.has(base)) return base;
    let suffix = oneWord ? 1 : 2;
    let candidate = `${base}-${suffix}`;
    while (this.jobs.has(candidate) || this.usedAutoIds.has(candidate)) {
      suffix += 1;
      candidate = `${base}-${suffix}`;
    }
    return candidate;
  }

  start(input: JobStartInput, now: number): JobRecord {
    const id = this.resolveJobId(input.id, input.command);
    this.usedAutoIds.add(id);
    const job: JobRecord = {
      id,
      ...(input.name ? { name: input.name } : {}),
      label: formatAsyncJobLabel(input.command),
      command: input.command,
      cwd: input.cwd,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: now,
      readOffset: 0,
      consumed: false,
      notifyOnComplete: input.notifyOnComplete === true,
    };
    this.jobs.set(id, job);
    return job;
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id);
  }

  all(): JobRecord[] {
    return [...this.jobs.values()];
  }

  running(): JobRecord[] {
    return this.all().filter((job) => job.status === "running");
  }

  /** Marks a running job finished. Returns undefined when it was unknown or already finished. */
  complete(id: string, outcome: JobOutcome, now: number): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running") return undefined;
    job.exitCode = outcome.exitCode;
    job.signal = outcome.signal;
    job.status = outcome.signal ? "killed" : "exited";
    job.endedAt = now;
    return job;
  }

  fail(id: string, now: number): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running") return undefined;
    job.status = "failed";
    job.exitCode = null;
    job.signal = null;
    job.endedAt = now;
    return job;
  }

  markRead(id: string, offset: number): void {
    const job = this.jobs.get(id);
    if (job && offset > job.readOffset) job.readOffset = offset;
  }

  markConsumed(id: string): void {
    const job = this.jobs.get(id);
    if (job) job.consumed = true;
  }

  isConsumed(id: string): boolean {
    return this.jobs.get(id)?.consumed === true;
  }

  reset(): void {
    this.jobs.clear();
    this.usedAutoIds.clear();
  }
}

export function runtimeMs(job: JobRecord, now = Date.now()): number {
  return Math.max(0, (job.endedAt ?? now) - job.startedAt);
}

export function formatRuntime(ms: number): string {
  if (ms < 60_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

export function describeStatus(job: JobRecord): string {
  if (job.status === "running") return "running";
  if (job.status === "failed") return "failed";
  if (job.status === "killed") return `killed (${job.signal ?? "signal"})`;
  return `exited, exit code ${job.exitCode ?? 0}`;
}

export function formatJobLine(job: JobRecord, now = Date.now()): string {
  const name = job.name ? ` (${job.name})` : "";
  return `${job.id}${name}: ${describeStatus(job)}, runtime ${formatRuntime(runtimeMs(job, now))}: ${job.label}`;
}

export function formatJobList(jobs: readonly JobRecord[], now = Date.now()): string {
  if (jobs.length === 0) return "No jobs in this session.";
  return jobs.map((job) => formatJobLine(job, now)).join("\n");
}
