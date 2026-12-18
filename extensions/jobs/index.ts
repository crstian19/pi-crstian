// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs, Inc.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  defineTool,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DEFAULT_OUTPUT_LIMITS,
  describeStatus,
  endsWithBackgroundOperator,
  formatJobList,
  formatRuntime,
  JobRegistry,
  renderTail,
  runtimeMs,
  waitForAllBackgroundJobs,
} from "./jobs.ts";
import {
  formatBackgroundNotice,
  renderAsyncResult,
  renderWaitElapsed,
  waitDescription,
} from "./prompts.ts";

const POLL_MS = 50;
const KILL_GRACE_MS = 5_000;
const DEFAULT_WAIT_S = 60;
const MAX_WAIT_S = 600;
/** A quick successful job stays silent: it is still readable with job_output and job_list. */
const QUIET_SUCCESS_MS = 1_000;
const RESULT_TAIL_LINES = 20;

interface JobRuntime {
  logPath: string;
  child?: ChildProcess;
  pid?: number;
  killTimer?: ReturnType<typeof setTimeout>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  /** Set only when job_kill/shutdown asked to stop it: those kills stay silent. */
  killRequested?: boolean;
  timedOut?: boolean;
  groupWatchTimer?: ReturnType<typeof setTimeout>;
}

interface ShellSettings {
  shellPath?: string;
  shellCommandPrefix?: string;
}

const jobsBaseDir = (): string =>
  process.env.PI_CRSTIAN_JOBS_DIR ? resolve(process.env.PI_CRSTIAN_JOBS_DIR) : join(homedir(), ".cache", "pi-crstian", "jobs");

const safeSegment = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, "_") || "session";

function sessionIdOf(ctx: ExtensionContext | undefined): string {
  const id = ctx?.sessionManager?.getSessionId?.();
  return safeSegment(typeof id === "string" && id !== "" ? id : `ephemeral-${process.pid}`);
}

function groupAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sendGroupSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

function waitMs(ms: number, signals: (AbortSignal | undefined)[]): Promise<void> {
  return new Promise((resolveWait) => {
    if (signals.some((s) => s?.aborted)) return resolveWait();
    let timer: ReturnType<typeof setTimeout>;
    const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
    const finish = () => {
      clearTimeout(timer);
      for (const { signal, listener } of listeners) signal.removeEventListener("abort", listener);
      resolveWait();
    };
    timer = setTimeout(finish, ms);
    for (const signal of signals) {
      if (!signal) continue;
      const listener = finish;
      signal.addEventListener("abort", listener, { once: true });
      listeners.push({ signal, listener });
    }
  });
}

function sessionEnv(ctx: ExtensionContext | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  if (!ctx) return env;
  const sessionId = ctx.sessionManager?.getSessionId?.();
  if (typeof sessionId === "string") env.PI_SESSION_ID = sessionId;
  const sessionFile = ctx.sessionManager?.getSessionFile?.();
  if (sessionFile) env.PI_SESSION_FILE = sessionFile;
  const model = ctx.model;
  if (model?.provider) env.PI_PROVIDER = model.provider;
  if (model?.id) env.PI_MODEL = model.id;
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  return env;
}

async function logSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

interface LogChunk {
  text: string;
  nextOffset: number;
  skippedBytes: number;
}

async function readLogSince(path: string, offset: number): Promise<LogChunk> {
  const size = await logSize(path);
  if (size <= offset) return { text: "", nextOffset: offset, skippedBytes: 0 };
  const start = Math.max(offset, size - DEFAULT_OUTPUT_LIMITS.maxBytes);
  const handle = await open(path, "r");
  try {
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    let slice = buffer.subarray(0, bytesRead);
    if (start > offset) {
      while (slice.length > 0 && (slice[0] & 0xc0) === 0x80) slice = slice.subarray(1);
    }
    const text = slice.toString("utf8");
    const skippedBytes = Math.max(0, size - offset - Buffer.byteLength(text));
    return { text, nextOffset: start + bytesRead, skippedBytes };
  } finally {
    await handle.close();
  }
}

async function readFileTail(path: string, maxBytes: number): Promise<{ text: string; size: number; skippedBytes: number }> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = length > 0 ? await handle.read(buffer, 0, length, start) : { bytesRead: 0 };
    let slice = buffer.subarray(0, bytesRead);
    if (start > 0) {
      while (slice.length > 0 && (slice[0] & 0xc0) === 0x80) slice = slice.subarray(1);
    }
    const text = slice.toString("utf8");
    return { text, size, skippedBytes: Math.max(0, size - Buffer.byteLength(text)) };
  } finally {
    await handle.close();
  }
}

const StartParams = Type.Object({
  command: Type.String({ description: "Shell command to run with bash -lc" }),
  cwd: Type.Optional(Type.String({ description: "Working directory relative to the session cwd (default: session cwd)" })),
  name: Type.Optional(Type.String({ description: "Short label shown in job_list and /jobs" })),
});

const WaitParams = Type.Object({
  ids: Type.Optional(Type.Array(Type.String(), { description: "Job ids to wait for (default: every job in this session)" })),
  timeout_s: Type.Optional(Type.Number({ description: `Seconds to wait before returning (default ${DEFAULT_WAIT_S}, max ${MAX_WAIT_S})` })),
  until: Type.Optional(StringEnum(["exit", "output"] as const, { description: "Wait for job exit (default) or for new output" })),
});

const OutputParams = Type.Object({
  id: Type.String({ description: "Job id" }),
  tail: Type.Optional(Type.Number({ description: "Show only the last N lines (default 200, capped at 20 KB)" })),
});

const KillParams = Type.Object({
  id: Type.String({ description: "Job id" }),
});

/**
 * Background jobs: a bash call ending in `&` becomes a job (like omp), and
 * job_start starts one explicitly; wait blocks for the next result, output/kill/list
 * inspect or stop some, and every job of the session dies on shutdown.
 */
export default function jobs(pi: ExtensionAPI): void {
  const registry = new JobRegistry();
  const runtimes = new Map<string, JobRuntime>();
  const watched = new Map<string, number>();
  let ctxRef: ExtensionContext | undefined;
  let shuttingDown = false;

  const isWatched = (id: string) => (watched.get(id) ?? 0) > 0;
  const watch = (id: string) => watched.set(id, (watched.get(id) ?? 0) + 1);
  const unwatch = (id: string) => {
    const count = (watched.get(id) ?? 0) - 1;
    if (count > 0) watched.set(id, count);
    else watched.delete(id);
  };

  const readShellSettings = (): ShellSettings => {
    try {
      const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
      return {
        ...(settings?.shellPath ? { shellPath: settings.shellPath } : {}),
        ...(settings?.shellCommandPrefix ? { shellCommandPrefix: settings.shellCommandPrefix } : {}),
      };
    } catch {
      return {};
    }
  };

  const refreshStatus = () => {
    const ctx = ctxRef;
    if (!ctx?.ui?.setStatus) return;
    try {
      const running = registry.running().length;
      ctx.ui.setStatus("jobs", running > 0 ? `jobs ${running}` : undefined);
    } catch {
      // Status is cosmetic; a headless or torn-down UI must not break jobs.
    }
  };

  const clearPidIfGone = (runtime: JobRuntime | undefined): boolean => {
    if (!runtime?.pid) return false;
    if (groupAlive(runtime.pid)) return true;
    runtime.pid = undefined;
    return false;
  };

  const watchGroupGone = (runtime: JobRuntime) => {
    if (runtime.groupWatchTimer || !runtime.pid) return;
    const check = () => {
      runtime.groupWatchTimer = undefined;
      if (!runtime.pid) return;
      if (!groupAlive(runtime.pid)) {
        runtime.pid = undefined;
        return;
      }
      runtime.groupWatchTimer = setTimeout(check, 100);
      runtime.groupWatchTimer.unref?.();
    };
    runtime.groupWatchTimer = setTimeout(check, 100);
    runtime.groupWatchTimer.unref?.();
  };

  const applyKill = (id: string): boolean => {
    const runtime = runtimes.get(id);
    if (!runtime?.pid) return false;
    if (!clearPidIfGone(runtime)) return false;
    const pid = runtime.pid;
    sendGroupSignal(pid, "SIGTERM");
    if (!runtime.killTimer) {
      runtime.killTimer = setTimeout(() => {
        runtime.killTimer = undefined;
        if (!runtime.pid) return;
        if (clearPidIfGone(runtime)) sendGroupSignal(runtime.pid, "SIGKILL");
      }, KILL_GRACE_MS);
      runtime.killTimer.unref?.();
    }
    return true;
  };

  const summarize = (id: string): string => {
    const job = registry.get(id);
    if (!job) return `${id}: unknown job`;
    return `${job.id}${job.name ? ` (${job.name})` : ""}: ${describeStatus(job)}, runtime ${formatRuntime(runtimeMs(job))}`;
  };

  /** Deliver a settled job's result as a follow-up, like omp's async-result notice. */
  const deliverResult = async (id: string): Promise<void> => {
    if (shuttingDown) return;
    const job = registry.get(id);
    const runtime = runtimes.get(id);
    if (!job || job.status === "running" || job.consumed || isWatched(id)) return;
    if (runtime?.killRequested) return;
    if (
      job.status === "exited" &&
      job.exitCode === 0 &&
      runtimeMs(job) <= QUIET_SUCCESS_MS &&
      !job.notifyOnComplete &&
      !runtime?.timedOut
    ) {
      return;
    }
    let output = "";
    if (runtime) {
      try {
        const read = await readFileTail(runtime.logPath, DEFAULT_OUTPUT_LIMITS.maxBytes);
        output = renderTail(read.text, { maxLines: RESULT_TAIL_LINES, maxBytes: DEFAULT_OUTPUT_LIMITS.maxBytes }, read.skippedBytes);
      } catch {
        output = "";
      }
    }
    if (shuttingDown || isWatched(id)) return;
    const latest = registry.get(id);
    if (!latest || latest.consumed || latest.status === "running") return;
    registry.markConsumed(id);
    const result = `${describeStatus(latest)}${output ? `\n${output}` : ""}\nOutput: ${runtime?.logPath ?? ""}`;
    const text = renderAsyncResult(latest.id, latest.command, result);
    if (typeof pi.sendMessage === "function") {
      try {
        pi.sendMessage(
          { customType: "async-result", content: text, display: true, details: { jobId: latest.id } },
          { deliverAs: "followUp", triggerTurn: true },
        );
      } catch {
        // The session may be tearing down; the job stays inspectable with job_output.
      }
    }
  };

  const finishJob = (id: string, outcome: { exitCode: number | null; signal: string | null }) => {
    const runtime = runtimes.get(id);
    if (runtime) {
      const alive = clearPidIfGone(runtime);
      if (runtime.killTimer && !alive) {
        clearTimeout(runtime.killTimer);
        runtime.killTimer = undefined;
      }
      if (runtime.timeoutTimer) {
        clearTimeout(runtime.timeoutTimer);
        runtime.timeoutTimer = undefined;
      }
      if (alive) watchGroupGone(runtime);
      else if (runtime.killTimer) {
        clearTimeout(runtime.killTimer);
        runtime.killTimer = undefined;
      }
    }
    const done = registry.complete(id, outcome, Date.now());
    if (done) {
      refreshStatus();
      if (!isWatched(id)) void deliverResult(id);
    }
  };

  const failJob = (id: string, reason: string) => {
    const runtime = runtimes.get(id);
    if (runtime?.killTimer) {
      clearTimeout(runtime.killTimer);
      runtime.killTimer = undefined;
    }
    if (runtime?.timeoutTimer) {
      clearTimeout(runtime.timeoutTimer);
      runtime.timeoutTimer = undefined;
    }
    const done = registry.fail(id, Date.now());
    if (done) {
      try {
        appendFileSync(runtime!.logPath, `[failed to start: ${reason}]\n`);
      } catch {
        // Best effort.
      }
      refreshStatus();
      if (!isWatched(id)) void deliverResult(id);
    }
  };

  const startJob = (
    input: { command: string; cwd: string; name?: string; id?: string },
    ctx: ExtensionContext,
    options: { runCommand?: string; timeoutSec?: number; alwaysDeliver?: boolean } = {},
  ) => {
    const job = registry.start(
      {
        command: input.command,
        cwd: input.cwd,
        ...(input.name ? { name: input.name } : {}),
        ...(input.id ? { id: input.id } : {}),
        ...(options.alwaysDeliver ? { notifyOnComplete: true } : {}),
      },
      Date.now(),
    );
    const dir = join(jobsBaseDir(), sessionIdOf(ctx));
    const logPath = join(dir, `${job.id}.log`);
    let runtime: JobRuntime;
    try {
      mkdirSync(dir, { recursive: true });
      const fd = openSync(logPath, "w");
      try {
        const shellSettings = readShellSettings();
        const shellConfig = getShellConfig(shellSettings.shellPath);
        const baseCommand = options.runCommand ?? input.command;
        const resolvedCommand = shellSettings.shellCommandPrefix
          ? `${shellSettings.shellCommandPrefix}\n${baseCommand}`
          : baseCommand;
        const env = sessionEnv(ctx);
        const transport = shellConfig.commandTransport ?? "argv";
        if (transport === "env") env[SHELL_COMMAND_ENV_VAR] = resolvedCommand;
        const child = spawn(
          shellConfig.shell,
          transport === "argv" ? [...shellConfig.args, resolvedCommand] : shellConfig.args,
          {
            cwd: input.cwd,
            detached: true,
            stdio: [transport === "stdin" ? "pipe" : "ignore", fd, fd],
            env,
            windowsHide: true,
          },
        );
        if (transport === "stdin") {
          child.stdin?.on("error", () => {});
          child.stdin?.end(resolvedCommand);
        }
        runtime = { logPath, child, pid: child.pid };
        runtimes.set(job.id, runtime);
        if (options.timeoutSec !== undefined && options.timeoutSec > 0) {
          runtime.timeoutTimer = setTimeout(() => {
            runtime.timeoutTimer = undefined;
            runtime.timedOut = true;
            if (registry.get(job.id)?.status === "running") applyKill(job.id);
          }, options.timeoutSec * 1000);
          runtime.timeoutTimer.unref?.();
        }
        child.on("error", (err) => {
          failJob(job.id, err.message);
        });
        child.on("exit", (code, signal) => {
          runtime.child = undefined;
          finishJob(job.id, { exitCode: code, signal });
        });
        child.unref();
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      runtimes.set(job.id, { logPath });
      failJob(job.id, message);
      refreshStatus();
      return { job, logPath, startError: message };
    }
    refreshStatus();
    return { job, logPath };
  };

  const executeWait = async (
    params: { ids?: string[]; timeout_s?: number; until?: "exit" | "output" },
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ) => {
    ctxRef = ctx;
    const explicitIds = Boolean(params.ids && params.ids.length > 0);
    const ids = explicitIds
      ? [...new Set(params.ids!)]
      : registry
          .all()
          .filter((job) => !job.consumed)
          .map((job) => job.id);
    if (ids.length === 0) {
      return { content: [{ type: "text" as const, text: "No jobs in this session." }], details: {} };
    }
    const missing = ids.filter((id) => !registry.get(id));
    if (missing.length > 0) throw new Error(`Unknown job id${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`);

    const rawTimeout = params.timeout_s ?? DEFAULT_WAIT_S;
    if (!Number.isFinite(rawTimeout) || rawTimeout < 0) throw new Error(`timeout_s must be a non-negative number, got ${rawTimeout}`);
    const timeoutS = Math.min(MAX_WAIT_S, rawTimeout);
    const timeoutMs = timeoutS * 1000;
    const until = params.until ?? "exit";
    const deadline = Date.now() + timeoutMs;
    const aborted = () => Boolean(signal?.aborted || ctx.signal?.aborted);
    let timedOut = false;
    let cancelled = false;
    const done = (current: ReturnType<JobRegistry["all"]>) =>
      explicitIds
        ? current.every((job) => job.status !== "running")
        : current.some((job) => job.status !== "running");
    for (const id of ids) watch(id);

    try {
      while (true) {
        if (aborted()) {
          cancelled = true;
          break;
        }
        const current = ids.map((id) => registry.get(id)!);
        if (until === "exit") {
          if (done(current)) break;
        } else {
          let hasNewOutput = false;
          for (const job of current) {
            const runtime = runtimes.get(job.id);
            if (runtime && (await logSize(runtime.logPath)) > job.readOffset) {
              hasNewOutput = true;
              break;
            }
          }
          if (hasNewOutput || done(current)) break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          break;
        }
        await waitMs(Math.min(POLL_MS, remaining), [signal, ctx.signal]);
      }

      if (cancelled) {
        const lines = ids.map((id) => summarize(id));
        return {
          content: [{ type: "text" as const, text: `Wait cancelled; jobs keep running.\n${lines.join("\n")}` }],
          details: {},
        };
      }

      const blocks: string[] = [];
      for (const id of ids) {
        const job = registry.get(id)!;
        const runtime = runtimes.get(id);
        const read: LogChunk = runtime
          ? await readLogSince(runtime.logPath, job.readOffset)
          : { text: "", nextOffset: job.readOffset, skippedBytes: 0 };
        if (read.nextOffset > job.readOffset) registry.markRead(id, read.nextOffset);
        const settled = job.status !== "running";
        if (settled) registry.markConsumed(id);
        const head = summarize(id);
        const body = read.text || read.skippedBytes > 0 ? renderTail(read.text, {}, read.skippedBytes) : "(no new output)";
        blocks.push(`${head}\n${body}`);
      }
      const prefix = timedOut
        ? `${renderWaitElapsed({
            what: until === "output" ? "No output" : "No job finished",
            durationMs: timeoutMs,
            topMs: MAX_WAIT_S * 1000,
          })}${registry.running().length > 0 ? " Jobs still running." : ""}\n`
        : "";
      return { content: [{ type: "text" as const, text: `${prefix}${blocks.join("\n\n")}` }], details: {} };
    } finally {
      for (const id of ids) unwatch(id);
      for (const id of ids) {
        const job = registry.get(id);
        if (job && job.status !== "running" && !job.consumed) void deliverResult(id);
      }
    }
  };

  const registerWaitTools = (headless: boolean) => {
    const base = {
      label: "Wait",
      description: waitDescription(headless),
      promptSnippet: "Wait for the next result of a background job you started",
      promptGuidelines: [
        "Use wait to block on a background job you started (including one from a bash `cmd &`), never `sleep; tail` or `while pgrep`.",
        "A bash command ending in `&` starts a background job immediately; it returns a job id, not the output.",
        headless
          ? "Need a shell child's result before your final answer? Call wait now; background jobs do not keep the run open."
          : "Nothing left but an expected result? End your turn; its arrival wakes you. Need the result before you can answer? Use wait.",
      ],
    };
    pi.registerTool(
      defineTool({
        ...base,
        name: "wait",
        parameters: WaitParams,
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          return executeWait({ ...params, until: params.until as "exit" | "output" | undefined }, signal, ctx);
        },
      }),
    );
    // Backwards-compatible alias for sessions/tests that still call job_wait.
    pi.registerTool(
      defineTool({
        ...base,
        name: "job_wait",
        defaultActive: false,
        parameters: WaitParams,
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          return executeWait({ ...params, until: params.until as "exit" | "output" | undefined }, signal, ctx);
        },
      }),
    );
  };
  registerWaitTools(false);

  pi.registerTool(
    defineTool({
      name: "job_start",
      label: "Start background job",
      description:
        "Start a shell command in the background and return its job id. A bash call ending in `&` does the same; use job_start when you want an explicit command, name or cwd. Output goes to a log file; read it with wait or job_output.",
      promptSnippet: "Start a long-running or open-ended shell command in the background",
      promptGuidelines: [
        "Use `cmd &` in bash for a background job, or job_start when you need a name or cwd.",
        "Use wait to wait for a background job and read its new output, job_output to peek without waiting and job_kill to stop it.",
      ],
      parameters: StartParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        ctxRef = ctx;
        if (endsWithBackgroundOperator(params.command)) {
          throw new Error("job_start: the command must not end with '&'; job_start already runs it in the background");
        }
        const cwd = params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd;
        const started = startJob(
          { command: params.command, cwd, ...(params.name ? { name: params.name } : {}) },
          ctx,
        );
        if (started.startError) {
          return {
            content: [{ type: "text" as const, text: `${started.job.id} failed to start: ${started.startError}` }],
            details: {},
          };
        }
        const name = started.job.name ? ` (${started.job.name})` : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `Started ${started.job.id}${name} in ${cwd}.\nlog: ${started.logPath}\nUse wait { ids: ["${started.job.id}"] } to wait for it.`,
            },
          ],
          details: {},
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "job_output",
      label: "Show job output",
      description: "Show the current output tail of a job without waiting and mark it as read. Use tail to pick how many last lines to show (default 200, capped at 20 KB).",
      promptSnippet: "Peek at a background job's current output",
      parameters: OutputParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        ctxRef = ctx;
        const job = registry.get(params.id);
        const runtime = runtimes.get(params.id);
        if (!job || !runtime) throw new Error(`Unknown job id: ${params.id}`);
        const tail = params.tail === undefined ? DEFAULT_OUTPUT_LIMITS.maxLines : Math.floor(params.tail);
        if (!Number.isFinite(tail) || tail < 1) throw new Error(`tail must be a positive number, got ${params.tail}`);
        let read: { text: string; size: number; skippedBytes: number } | undefined;
        try {
          read = await readFileTail(runtime.logPath, DEFAULT_OUTPUT_LIMITS.maxBytes);
        } catch {
          read = undefined;
        }
        const text = read?.text ?? "";
        const skippedBytes = read?.skippedBytes ?? 0;
        const body = renderTail(text, { maxLines: tail, maxBytes: DEFAULT_OUTPUT_LIMITS.maxBytes }, skippedBytes);
        if (read) registry.markRead(job.id, read.size);
        const head = summarize(job.id);
        return { content: [{ type: "text" as const, text: `${head}\n${body || "(no output yet)"}` }], details: {} };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "job_kill",
      label: "Kill job",
      description: "Send SIGTERM to the job's process group, then SIGKILL after 5 seconds if it does not exit.",
      promptSnippet: "Stop a background job",
      parameters: KillParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        ctxRef = ctx;
        const job = registry.get(params.id);
        if (!job) throw new Error(`Unknown job id: ${params.id}`);
        const runtime = runtimes.get(params.id);
        const alive = runtime ? clearPidIfGone(runtime) : false;
        if (job.status !== "running" && !alive) {
          return { content: [{ type: "text" as const, text: `${job.id}: already ${describeStatus(job)}` }], details: {} };
        }
        if (!applyKill(job.id)) {
          return { content: [{ type: "text" as const, text: `${job.id}: no live process group to signal` }], details: {} };
        }
        if (runtime) runtime.killRequested = true;
        return {
          content: [{ type: "text" as const, text: `${job.id}: sent SIGTERM to the process group (SIGKILL in ${KILL_GRACE_MS / 1000}s if it does not exit)` }],
          details: {},
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "job_list",
      label: "List jobs",
      description: "List background jobs in this session with id, name, command, status and runtime.",
      promptSnippet: "List background jobs",
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        ctxRef = ctx;
        return { content: [{ type: "text" as const, text: formatJobList(registry.all(), Date.now()) }], details: {} };
      },
    }),
  );

  // omp's model: a bash call ending in `&` becomes a background job and returns its id.
  const bashTools = new Map<string, ReturnType<typeof createBashToolDefinition>>();
  const bashFor = (cwd: string, settings: ShellSettings) => {
    const key = `${cwd}\0${settings.shellPath ?? ""}\0${settings.shellCommandPrefix ?? ""}`;
    let tool = bashTools.get(key);
    if (!tool) {
      tool = createBashToolDefinition(cwd, {
        ...(settings.shellPath ? { shellPath: settings.shellPath } : {}),
        ...(settings.shellCommandPrefix ? { commandPrefix: settings.shellCommandPrefix } : {}),
      });
      bashTools.set(key, tool);
    }
    return tool;
  };
  const baseBash = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...baseBash,
    description: `${baseBash.description}\n\nRun finite commands directly. Need the foreground back immediately? Use \`cmd &\`. Each surviving shell job gets a job ID; \`nohup\`/\`disown\` do not hide it.\nNeed a job's outcome? Use \`wait\`, not \`sleep; tail\` or \`while pgrep\`. A build lock? Run the build; let it wait on the lock.`,
    promptGuidelines: [
      ...(baseBash.promptGuidelines ?? []),
      "Need the foreground back immediately? Use `cmd &`. Each surviving shell job gets a job ID; `nohup`/`disown` do not hide it.",
      "Need a job's outcome? Use `wait`, not `sleep; tail` or `while pgrep`. A build lock? Run the build; let it wait on the lock.",
    ],
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      ctxRef = ctx;
      if (endsWithBackgroundOperator(params.command)) {
        const timeoutSec = typeof params.timeout === "number" && params.timeout > 0 ? params.timeout : undefined;
        const started = startJob(
          { command: params.command.trimEnd(), cwd: ctx.cwd },
          ctx,
          {
            runCommand: waitForAllBackgroundJobs(params.command),
            alwaysDeliver: true,
            ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          },
        );
        if (started.startError) {
          return {
            content: [{ type: "text" as const, text: `${started.job.id} failed to start: ${started.startError}` }],
            details: {},
          };
        }
        return {
          content: [{ type: "text" as const, text: formatBackgroundNotice(started.job.id, timeoutSec) }],
          details: {},
        };
      }
      const cwd = ctx?.cwd ?? process.cwd();
      return bashFor(cwd, readShellSettings()).execute(toolCallId, params, signal, onUpdate, ctx as never);
    },
  });

  pi.registerCommand("jobs", {
    description: "List background jobs in this session",
    handler: async (_args, ctx) => {
      ctxRef = ctx;
      ctx.ui.notify(formatJobList(registry.all(), Date.now()), "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    shuttingDown = false;
    registerWaitTools(!ctx.hasUI);
    refreshStatus();
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    watched.clear();
    const ids = registry
      .all()
      .filter((job) => {
        const runtime = runtimes.get(job.id);
        return Boolean(runtime?.pid && clearPidIfGone(runtime));
      })
      .map((job) => job.id);
    const aliveGroups = () => ids.filter((id) => clearPidIfGone(runtimes.get(id)));
    for (const id of ids) {
      const runtime = runtimes.get(id);
      if (!runtime) continue;
      runtime.killRequested = true;
      if (clearPidIfGone(runtime)) sendGroupSignal(runtime.pid!, "SIGTERM");
    }
    if (ids.length > 0) {
      const deadline = Date.now() + 500;
      while (Date.now() < deadline && aliveGroups().length > 0) {
        await new Promise((r) => setTimeout(r, 20));
      }
      for (const id of aliveGroups()) {
        const runtime = runtimes.get(id);
        if (runtime?.pid && clearPidIfGone(runtime)) sendGroupSignal(runtime.pid, "SIGKILL");
      }
    }
    for (const runtime of runtimes.values()) {
      if (runtime.killTimer) clearTimeout(runtime.killTimer);
      if (runtime.timeoutTimer) clearTimeout(runtime.timeoutTimer);
      if (runtime.groupWatchTimer) clearTimeout(runtime.groupWatchTimer);
    }
    runtimes.clear();
    registry.reset();
    const ctx = ctxRef;
    ctxRef = undefined;
    if (ctx?.ui?.setStatus) {
      try {
        ctx.ui.setStatus("jobs", undefined);
      } catch {
        // Ignore a torn-down UI.
      }
    }
  });
}
