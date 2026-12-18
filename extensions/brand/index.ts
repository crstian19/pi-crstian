import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { roleOf } from "../roles/roles.ts";
import { shared } from "../shared/state.ts";
import { type FooterInfo, renderFooter } from "./footer.ts";
import { renderHeader } from "./header.ts";
import { Throughput } from "./throughput.ts";

/** Footer repaint rate while a response streams. */
const STREAM_REDRAW_MS = 250;

function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "dev";
  }
}

interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cost?: { total?: number };
}

type Totals = FooterInfo["usage"];

function addUsage(total: Totals, u: Usage | undefined): void {
  total.input += u?.input ?? 0;
  total.output += u?.output ?? 0;
  total.cacheRead += u?.cacheRead ?? 0;
  total.cost += u?.cost?.total ?? 0;
}

/** Token and cost totals of the current branch. Walks the session: call it on session or branch changes only. */
function branchUsage(ctx: ExtensionContext): Totals {
  const total = { input: 0, output: 0, cacheRead: 0, cost: 0 };
  for (const e of ctx.sessionManager.getBranch()) {
    if (e.type === "message" && e.message.role === "assistant") addUsage(total, (e.message as { usage?: Usage }).usage);
  }
  return total;
}

/**
 * pi-crstian look: the logo and a status block replace pi's startup header, and a
 * two-line footer shows model, folder and branch, context use, live tokens per
 * second, tokens, cost and the timebox. Interactive UI only.
 */
export default function brand(pi: ExtensionAPI): void {
  const version = packageVersion();
  const tps = new Throughput();
  // Running totals, so a frame does not walk the whole session (4 frames/s while streaming).
  let usage: Totals = { input: 0, output: 0, cacheRead: 0, cost: 0 };
  let redraw: (() => void) | undefined;
  let streamTimer: ReturnType<typeof setInterval> | undefined;

  const showHeader = (ctx: ExtensionContext) => {
    ctx.ui.setHeader((tui) => {
      // Background model discovery lands after the first frame: redraw when it does.
      shared().notify = () => tui.requestRender();
      return {
        render: (width: number) => {
          const state = shared();
          return renderHeader(width, {
            version,
            piVersion: VERSION,
            model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
            providers: state.providers,
            guardsEnabled: state.guardsEnabled,
            timebox: state.timebox?.label(),
          });
        },
        invalidate() {},
        dispose() {
          shared().notify = undefined;
        },
      };
    });
  };

  const showFooter = (ctx: ExtensionContext) => {
    ctx.ui.setFooter((tui, _theme, footerData) => {
      redraw = () => tui.requestRender();
      const offBranch = footerData.onBranchChange(() => tui.requestRender());
      // Timebox minutes tick even when nothing streams.
      const clock = setInterval(() => tui.requestRender(), 30_000);
      clock.unref?.();
      return {
        render: (width: number) => {
          const now = Date.now();
          const statuses = [...footerData.getExtensionStatuses()].filter(([key]) => key !== "timebox").map(([, text]) => text);
          return renderFooter(width, {
            model: ctx.model ? { id: ctx.model.id, provider: ctx.model.provider } : undefined,
            role: roleOf(ctx.model, shared().roles?.() ?? {})?.tag,
            thinking: ctx.model?.reasoning ? pi.getThinkingLevel() : undefined,
            cwd: ctx.cwd,
            home: homedir(),
            branch: footerData.getGitBranch(),
            context: (() => {
              const c = ctx.getContextUsage();
              return c ? { tokens: c.tokens, window: c.contextWindow, percent: c.percent } : undefined;
            })(),
            tps: { rate: tps.rate(now), streaming: tps.streaming, waitingMs: tps.waiting(now), history: tps.history, mean: tps.mean() },
            usage,
            timebox: shared().timebox?.progress(),
            statuses,
          });
        },
        invalidate() {},
        dispose() {
          offBranch();
          clearInterval(clock);
          redraw = undefined;
        },
      };
    });
  };

  // The branch can change under us (resume, /tree, fork, compaction): recount then.
  const recount = async (_event: unknown, ctx: ExtensionContext) => {
    usage = branchUsage(ctx);
    redraw?.();
  };
  pi.on("session_tree", recount);
  pi.on("session_compact", recount);

  pi.on("session_start", async (_event, ctx) => {
    usage = branchUsage(ctx);
    if (ctx.mode !== "tui") return;
    showHeader(ctx);
    showFooter(ctx);
  });

  const startRedraws = () => {
    if (streamTimer) return;
    streamTimer = setInterval(() => redraw?.(), STREAM_REDRAW_MS);
    streamTimer.unref?.();
  };
  const stopRedraws = () => {
    if (streamTimer) clearInterval(streamTimer);
    streamTimer = undefined;
  };

  // pi emits the assistant's message_start only with its first event, after any
  // silent thinking, so the request time comes from turn_start.
  pi.on("turn_start", async () => {
    tps.request(Date.now());
    startRedraws();
  });

  pi.on("message_start", async (event) => {
    if ((event.message as { role?: string }).role !== "assistant") return;
    tps.start(Date.now());
    startRedraws();
  });

  pi.on("message_update", async (event) => {
    const e = event.assistantMessageEvent as { type: string; delta?: string };
    if ((e.type === "text_delta" || e.type === "thinking_delta") && e.delta) tps.delta(Date.now(), e.delta);
  });

  pi.on("message_end", async (event) => {
    const m = event.message as { role?: string; usage?: Usage; durationMs?: number; stopReason?: string };
    if (m.role !== "assistant") return;
    addUsage(usage, m.usage);
    tps.end(Date.now(), m.usage?.output, m.durationMs, m.stopReason);
    stopRedraws();
    redraw?.();
  });

  pi.on("agent_end", async () => {
    // A run can end with no assistant message_end (request failed, aborted while waiting).
    tps.reset();
    stopRedraws();
    redraw?.();
  });

  pi.on("model_select", async () => redraw?.());
  pi.on("thinking_level_select", async () => redraw?.());
}
