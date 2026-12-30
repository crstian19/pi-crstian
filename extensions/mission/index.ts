import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { applyPrompt, applyTool, emptyMission, isAgentQuestion, listOf, milestoneReminder, type MissionStatus, type MissionUpdate, QUIET_STEPS, quietReminder, replay, requestReminder, STATE_VERSION, textOf } from "./mission.ts";
import { missionDir, missionFile, prune, writeState } from "./store.ts";

/**
 * Publishes what this session is about for the "Mission control" panel in herdr:
 * goal, what waits on the user, what is done, tasks and pull requests. Tasks, times
 * and pull requests come from the session itself; the agent words the goal, what it
 * needs and what it finished, with the `mission` tool. Off outside herdr and in headless runs: a `pi -p`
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
  let quiet = 0;
  let told = false;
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
    const title = pi.getSessionName();
    const updatedAt = Date.now();
    quietly(() => writeState(file, { version: STATE_VERSION, session: id, cwd, title, status, question, updatedAt, ...state, list: listOf(state, title, updatedAt) }));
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
    quiet = 0;
    told = false;
    return { message: { customType: "mission-needs", content: requestReminder(state), display: false } };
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
    if (next !== state) {
      state = next;
      publish();
    }
    // A script that called this tool reads its result as data: words added there would break it.
    if (!session || event.parentToolCallId) return;
    quiet = toolName === "mission" ? 0 : quiet + 1;
    if (toolName === "mission" && !isError) told = (details as { update?: MissionUpdate } | undefined)?.update?.done !== undefined || told;
    let reminder = toolName === "bash" && !isError ? milestoneReminder(String(input.command ?? ""), told) : undefined;
    if (!reminder && quiet >= QUIET_STEPS) reminder = quietReminder;
    if (reminder) quiet = 0;
    return reminder ? { content: [...event.content, { type: "text", text: reminder }], structuredContent: event.structuredContent } : undefined;
  });
}

const line = (title: string, text: string) =>
  Type.Object({
    title: Type.String({ description: `${title}, under 80 characters` }),
    text: Type.String({ description: `${text}, under 240 characters` }),
    url: Type.Optional(Type.String({ description: "https link to open from the panel" })),
  });

function registerTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "mission",
    label: "Mission",
    description:
      "Updates the panel the user reads beside this chat, instead of the chat. `goal`: the result this session is after, in one plain sentence. `needs_you`: what only the user can decide or do, with your recommendation; it replaces the previous list, and [] clears it. `done`: what you just finished; it is added to what was done before. Each line must make sense to someone who has not read the chat: what changed for them, not a number or a file name alone. An omitted field keeps its value. Tasks and times are already tracked. Write in the user's language, without secrets.",
    promptGuidelines: [
      "Call mission with a goal once you understand a task that changes something or takes several steps, and again only when the goal changes. Call it beside your next real tool call, never in a turn of its own.",
      "Tell mission what is done after each result the user would care about: a fix that works, a pull request opened or merged, a deploy. Not every small step.",
      "Before you stop on something only the user can decide or do, list it with mission needs_you; clear it as soon as it is settled.",
    ],
    parameters: Type.Object({
      goal: Type.Optional(Type.String({ description: "The result this session is after, in one sentence" })),
      needs_you: Type.Optional(Type.Array(line("What they must do or decide", "Why, and what you recommend"), { description: "Everything that waits on the user now, at most 5" })),
      done: Type.Optional(Type.Array(line("What was finished, such as `app#12` for a pull request", "What changed for them, in one or two plain sentences"), { description: "Only what is newly finished" })),
    }),
    async execute(_id, params) {
      const update: MissionUpdate = params;
      return { content: [{ type: "text", text: "Panel updated." }], details: { update } };
    },
    renderCall(args, theme) {
      const parts = [args.goal, args.needs_you?.length && `needs you: ${args.needs_you.length}`, args.done?.length && `done: ${args.done.length}`];
      return new Text(`${theme.fg("toolTitle", theme.bold("mission "))}${theme.fg("muted", parts.filter(Boolean).join(" · "))}`, 0, 0);
    },
  });
}
