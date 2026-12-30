import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { applyPrompt, applyTool, emptyMission, isAgentQuestion, type MissionStatus, type MissionUpdate, needsReminder, replay, STATE_VERSION, textOf } from "./mission.ts";
import { missionDir, missionFile, prune, writeState } from "./store.ts";

/**
 * Publishes what this session is about for the "Mission control" panel in herdr:
 * goal, what waits on the user, tasks and pull requests. Tasks, times and pull
 * requests come from the session itself; the agent only words the goal and what it
 * needs, with the `mission` tool. Off outside herdr and in headless runs: a `pi -p`
 * started by an agent inherits its terminal id and would overwrite its state.
 */
export default function mission(pi: ExtensionAPI): void {
  const file = missionFile(process.env.HC_TERMINAL_ID);
  if (!file) return;

  let state = emptyMission();
  let status: MissionStatus = "idle";
  let question: string | undefined;
  let session: { id: string; cwd: string } | undefined;
  let registered = false;
  const running = new Map<string, string>();

  // A panel must never break the agent: a full disk only leaves it stale.
  const quietly = (work: () => void) => {
    try {
      work();
    } catch {}
  };
  const publish = () => {
    if (!session) return;
    const { id, cwd } = session;
    quietly(() => writeState(file, { version: STATE_VERSION, session: id, cwd, title: pi.getSessionName(), status, question, updatedAt: Date.now(), ...state }));
  };
  const rebuild = (ctx: ExtensionContext) => {
    state = replay(ctx.sessionManager.getBranch());
    publish();
  };

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    session = { id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
    status = "idle";
    question = undefined;
    running.clear();
    if (!registered) registerTool(pi);
    registered = true;
    rebuild(ctx);
    quietly(() => prune(missionDir()));
  });
  pi.on("session_tree", async (_event, ctx) => rebuild(ctx));
  pi.on("session_info_changed", async () => publish());
  pi.on("session_shutdown", async () => {
    status = "ended";
    question = undefined;
    publish();
    session = undefined;
  });

  pi.on("before_agent_start", async (event) => {
    if (!session || event.messageType !== "user") return;
    state = applyPrompt(state, event.prompt);
    publish();
    const content = needsReminder(state);
    return content ? { message: { customType: "mission-needs", content, display: false } } : undefined;
  });
  pi.on("agent_start", async () => {
    status = "working";
    publish();
  });
  pi.on("agent_settled", async () => {
    status = "idle";
    running.clear();
    question = undefined;
    publish();
  });

  pi.on("tool_execution_start", async (event) => void running.set(event.toolCallId, event.toolName));
  pi.on("tool_execution_end", async (event) => void running.delete(event.toolCallId));
  pi.on("ui_prompt_start", async (event) => {
    if (status !== "working" || !isAgentQuestion(event.kind, running.values())) return;
    status = "asking";
    question = event.title;
    publish();
  });
  pi.on("ui_prompt_end", async () => {
    if (status !== "asking") return;
    status = "working";
    question = undefined;
    publish();
  });

  pi.on("tool_result", async (event) => {
    const { toolName, input, details, isError } = event;
    const next = applyTool(state, { toolName, input, details, output: textOf(event.content), isError }, Date.now());
    if (next === state) return;
    state = next;
    publish();
  });
}

function registerTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "mission",
    label: "Mission",
    description:
      "Updates the panel the user reads beside this chat. `goal`: what this session is for, in one plain sentence. `needs_you`: what only the user can decide or do, each with your recommendation; it replaces the previous list, and [] clears it. An omitted field keeps its value. Tasks, times and pull requests are already tracked. Write in the user's language.",
    promptGuidelines: [
      "Call mission with a goal once you understand a task that changes something or takes several steps, and again only when the goal changes. Call it beside your next real tool call, never in a turn of its own.",
      "Before you stop on something only the user can decide or do, list it with mission needs_you; clear it as soon as it is settled.",
    ],
    parameters: Type.Object({
      goal: Type.Optional(Type.String({ description: "What this session is for, in one sentence" })),
      needs_you: Type.Optional(Type.Array(Type.String(), { description: "Everything that waits on the user now, at most 5" })),
    }),
    async execute(_id, params) {
      const update: MissionUpdate = params;
      return { content: [{ type: "text", text: "Panel updated." }], details: { update } };
    },
    renderCall(args, theme) {
      const needs = args.needs_you?.length ? ` · needs you: ${args.needs_you.length}` : "";
      return new Text(`${theme.fg("toolTitle", theme.bold("mission "))}${theme.fg("muted", `${args.goal ?? ""}${needs}`)}`, 0, 0);
    },
  });
}
