import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { shared } from "../shared/state.ts";
import { type Action, formatDuration, parseDuration, Timebox } from "./timebox.ts";

const TICK_MS = 5_000;
const DEFAULT_GRACE_MS = 3 * 60_000;

/**
 * Time and spend budget for a session: `--timebox 45m` and/or `--max-cost 2`
 * (or PI_TIMEBOX / PI_MAX_COST, handy from `hc run`). It nudges the agent at 50%
 * and 80%, blocks everything but reading and reporting at 100%, and after a
 * grace period stops pi and tells the herdr parent where the work stopped.
 */
export default function timebox(pi: ExtensionAPI): void {
  pi.registerFlag("timebox", { type: "string", description: "Time budget, e.g. 45m or 1h30m (env PI_TIMEBOX)" });
  pi.registerFlag("max-cost", { type: "string", description: "Spend budget in USD (env PI_MAX_COST)" });

  let box: Timebox | undefined;
  let ctxRef: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let spent = 0;
  let lastText = "";
  let parentNotified = false;

  /** The herdr terminal that launched this one, if pi runs under `hc run`. */
  const findParent = async (): Promise<string | undefined> => {
    const self = process.env.HC_TERMINAL_ID;
    if (!self) return undefined;
    try {
      const got = await pi.exec("hc", ["get", self], { timeout: 5_000 });
      return (JSON.parse(got.stdout) as { parent?: string | null }).parent ?? undefined;
    } catch {
      return undefined;
    }
  };

  const notifyParent = async (reason: string) => {
    if (parentNotified) return;
    parentNotified = true;
    try {
      const parent = box?.reportTo ?? (await findParent());
      if (!parent) return;
      const where = basename(ctxRef?.cwd ?? process.cwd());
      const last = lastText.replace(/\s+/g, " ").trim().slice(0, 500);
      await pi.exec("hc", ["send", parent, `[timebox] ${where}: ${reason}.${last ? ` Last message: ${last}` : ""}`], { timeout: 10_000 });
    } catch {
      // Reporting is best effort: a missing hc must not keep pi from stopping.
    }
  };

  const run = async (actions: Action[]) => {
    const ctx = ctxRef;
    if (!ctx) return;
    for (const a of actions) {
      if (a.type === "warn") {
        pi.sendMessage({ customType: "timebox", content: a.text, display: true }, { deliverAs: "steer" });
      } else if (a.type === "wrap-up") {
        if (ctx.isIdle()) ctx.ui.notify(a.text, "warning");
        else pi.sendMessage({ customType: "timebox", content: a.text, display: true }, { deliverAs: "steer" });
      } else {
        if (timer) clearInterval(timer);
        await notifyParent(`stopped, ${a.reason}`);
        ctx.abort();
        ctx.shutdown();
      }
    }
  };
  const tick = () => {
    if (box) void run(box.tick(Date.now(), spent));
  };

  let label: string | undefined;

  /** Starts (or restarts) the budget from now. */
  const arm = (ctx: ExtensionContext, limitMs: number | undefined, maxCost: number | undefined) => {
    if (timer) clearInterval(timer);
    const graceMs = parseDuration(process.env.PI_TIMEBOX_GRACE ?? "") ?? DEFAULT_GRACE_MS;
    box = new Timebox({ limitMs, maxCost, graceMs }, Date.now());
    spent = 0;
    parentNotified = false;
    ctxRef = ctx;
    void findParent().then((parent) => {
      if (box && parent) box.reportTo = parent;
    });
    timer = setInterval(tick, TICK_MS);
    timer.unref?.();
    label = [limitMs && formatDuration(limitMs), maxCost && `$${maxCost}`].filter(Boolean).join(" / ");
    ctx.ui.setStatus?.("timebox", `⏱ ${label}`);
  };

  const disarm = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    box = undefined;
    label = undefined;
    ctxRef?.ui.setStatus?.("timebox", undefined);
  };

  const control = {
    label: () => label,
    arm(limitText: string) {
      const limitMs = parseDuration(limitText);
      if (!limitMs) return `cannot read "${limitText}" (use 45m, 1h30m or seconds)`;
      if (!ctxRef) return "no session yet";
      arm(ctxRef, limitMs, box?.options.maxCost);
      return undefined;
    },
    disarm,
    progress() {
      if (!box) return undefined;
      const now = Date.now();
      const parts: string[] = [];
      if (box.options.limitMs) parts.push(`${formatDuration(now - box.startedAt)}/${formatDuration(box.options.limitMs)}`);
      if (box.options.maxCost) parts.push(`$${spent.toFixed(2)}/$${box.options.maxCost}`);
      return { label: parts.join(" · "), used: Math.min(1, box.used(now, spent)) };
    },
  };

  pi.registerCommand("timebox", {
    description: "Time budget for this session: /timebox 45m, /timebox off",
    getArgumentCompletions: (prefix) => {
      const items = ["20m", "45m", "1h30m", "off"].filter((i) => i.startsWith(prefix));
      return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      ctxRef = ctx;
      let value = args.trim();
      if (!value) {
        const current = label ? `Current: ${label}. ` : "";
        value = (await ctx.ui.input(`${current}Time budget (45m, 1h30m, off)`, "45m"))?.trim() ?? "";
        if (!value) return;
      }
      if (value === "off") {
        disarm();
        return ctx.ui.notify("Timebox off", "info");
      }
      const error = control.arm(value);
      ctx.ui.notify(error ? `Timebox: ${error}` : `Timebox: ${label} from now`, error ? "error" : "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    shared().timebox = control;

    const flag = (name: string, env: string) => {
      const v = pi.getFlag(name);
      return typeof v === "string" && v !== "" ? v : process.env[env];
    };
    const limitText = flag("timebox", "PI_TIMEBOX");
    const costText = flag("max-cost", "PI_MAX_COST");
    const limitMs = limitText ? parseDuration(limitText) : undefined;
    const maxCost = costText ? Number(costText) : undefined;
    if (limitText && !limitMs) ctx.ui.notify(`timebox: cannot read "${limitText}" (use 45m, 1h30m or seconds)`, "error");
    if (costText && !(maxCost && maxCost > 0)) ctx.ui.notify(`timebox: cannot read max cost "${costText}"`, "error");
    if (!limitMs && !(maxCost && maxCost > 0)) return;
    arm(ctx, limitMs, maxCost && maxCost > 0 ? maxCost : undefined);
  });

  pi.on("message_end", async (event, ctx) => {
    const m = event.message as { role?: string; usage?: { cost?: { total?: number } }; content?: unknown };
    if (m.role !== "assistant") return;
    ctxRef = ctx;
    spent += m.usage?.cost?.total ?? 0;
    if (Array.isArray(m.content)) {
      const text = m.content.filter((c: { type?: string }) => c.type === "text").map((c: { text?: string }) => c.text ?? "").join("\n");
      if (text.trim()) lastText = text;
    }
    tick();
  });

  pi.on("tool_call", async (event) => {
    if (!box || (box.phase !== "wrapping-up" && box.phase !== "stopped")) return;
    if (box.allowsWhileWrappingUp(event.toolName, event.input)) return;
    return { block: true, reason: "Timebox: the budget is used up. Only reading, git status/log/diff and hc send are allowed. Write your report and end your turn." };
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    if (box && (box.phase === "wrapping-up" || box.phase === "stopped")) await notifyParent("ended after the budget was used up");
  });
}
