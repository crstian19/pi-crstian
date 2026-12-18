import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { shared } from "../shared/state.ts";
import { checkToolCall, type GuardEnv } from "./rules.ts";

/**
 * Git guards: block pushes to main, skipped hooks, AI credits in commits and PRs,
 * and edits that drop .gitignore entries. Force-pushes and branch/tag deletions
 * need a human yes, so they are blocked when there is no UI (`pi -p`, `hc run`).
 * Secrets and `rm -rf` are agent-guard's job and are not repeated here.
 */
export default function guards(pi: ExtensionAPI): void {
  pi.registerCommand("guards", {
    description: "Git guards for this session: /guards on, /guards off",
    getArgumentCompletions: (prefix) => {
      const items = ["on", "off"].filter((i) => i.startsWith(prefix));
      return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const state = shared();
      const arg = args.trim();
      if (arg !== "" && arg !== "on" && arg !== "off") return ctx.ui.notify(`Unknown option "${arg}": use /guards on or /guards off`, "error");
      const turnOn = arg === "on" ? true : arg === "off" ? false : !state.guardsEnabled;
      if (!turnOn && state.guardsEnabled) {
        const ok = await ctx.ui.confirm("Git guards off", "Pushes to main, --no-verify, AI credits and .gitignore edits will go through for this session.");
        if (!ok) return;
      }
      state.guardsEnabled = turnOn;
      ctx.ui.notify(`Git guards ${turnOn ? "on" : "off"} for this session`, turnOn ? "info" : "warning");
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!shared().guardsEnabled) return;
    const env: GuardEnv = {
      cwd: ctx.cwd,
      currentBranch(dir) {
        try {
          return execFileSync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 3_000,
          }).trim();
        } catch {
          return undefined;
        }
      },
      readFile(path) {
        try {
          return readFileSync(path, "utf8");
        } catch {
          return undefined;
        }
      },
    };

    // checkToolCall runs the bash checks for both bash and job_start commands.
    const result = checkToolCall(event.toolName, event.input, env);
    if (result.decision === "allow") return;
    if (result.decision === "deny") return { block: true, reason: `pi-crstian guard: ${result.reason}` };
    if (!ctx.hasUI) return { block: true, reason: `pi-crstian guard: ${result.reason} No UI to ask in this mode, so it was blocked.` };
    const what = typeof (event.input as { command?: unknown }).command === "string" ? (event.input as { command: string }).command : event.toolName;
    const ok = await ctx.ui.confirm("pi-crstian guard", `${result.reason}\n\n${what}`);
    if (!ok) return { block: true, reason: `pi-crstian guard: the user declined. ${result.reason}` };
  });
}
