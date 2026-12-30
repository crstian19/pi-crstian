// Pure rules for the mission extension: what the "Mission control" panel shows
// about one session, folded from events with their timestamps. The same fold runs
// live and when a session is resumed, so both give the same picture.
import type { TodoPhase, TodoStatus } from "../todo/todo.ts";

export const STATE_VERSION = 1;
const GOAL_MAX = 200;
const NEED_MAX = 240;
const NEEDS_MAX = 5;

export type MissionStatus = "working" | "asking" | "idle" | "ended";

export interface MissionTask {
  phase: string;
  text: string;
  status: TodoStatus;
  startedAt?: number;
  finishedAt?: number;
}

export interface MissionNeed {
  text: string;
  since: number;
}

export interface MissionPr {
  url: string;
  label: string;
  openedAt: number;
}

export interface Mission {
  /** The first request, for when the agent never words the goal. */
  request?: string;
  goal?: string;
  needsYou: MissionNeed[];
  tasks: MissionTask[];
  prs: MissionPr[];
}

/** What the `mission` tool takes. An omitted field keeps its value. */
export interface MissionUpdate {
  goal?: string;
  needs_you?: string[];
}

export const emptyMission = (): Mission => ({ needsYou: [], tasks: [], prs: [] });

/** One line without control characters, cut at `max` characters. */
function oneLine(text: string, max: number): string {
  const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  const chars = [...line];
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

export function applyPrompt(mission: Mission, prompt: string): Mission {
  if (mission.request) return mission;
  const request = oneLine(prompt, GOAL_MAX);
  return request ? { ...mission, request } : mission;
}

export function applyUpdate(mission: Mission, update: MissionUpdate, at: number): Mission {
  const next = { ...mission };
  if (update.goal !== undefined) next.goal = oneLine(update.goal, GOAL_MAX) || mission.goal;
  if (update.needs_you !== undefined) {
    const texts = [...new Set(update.needs_you.map((text) => oneLine(text, NEED_MAX)).filter(Boolean))].slice(0, NEEDS_MAX);
    next.needsYou = texts.map((text) => ({ text, since: mission.needsYou.find((need) => need.text === text)?.since ?? at }));
  }
  return next;
}

const isClosed = (status: TodoStatus): boolean => status === "completed" || status === "abandoned";

/**
 * Copies the todo list, stamping when each task started and finished. A closed task
 * that is open again (a new list can repeat a name) starts from zero.
 */
export function applyTodo(mission: Mission, phases: readonly TodoPhase[], at: number): Mission {
  const known = new Map(mission.tasks.map((task) => [task.text, task]));
  const tasks = phases.flatMap((phase) =>
    phase.tasks.map(({ content, status }): MissionTask => {
      const last = known.get(content);
      const before = last && isClosed(last.status) && !isClosed(status) ? undefined : last;
      const task: MissionTask = { phase: phase.name, text: content, status };
      const startedAt = before?.startedAt ?? (status === "in_progress" ? at : undefined);
      if (startedAt !== undefined) task.startedAt = startedAt;
      if (isClosed(status)) task.finishedAt = before?.finishedAt ?? at;
      return task;
    }),
  );
  return { ...mission, tasks };
}

const OPENS_PR = /\b(?:gh\s+pr\s+create|glab\s+mr\s+create)\b/g;
const USES_FORGE = /\b(?:gh|glab)\s+\w/;
const PR_URL = /https:\/\/[\w.-]+(?::\d+)?\/([\w./-]+?)\/(?:pull|-\/merge_requests)\/(\d+)\b/g;

/**
 * Records the pull or merge requests a shell command opened: one URL per `create`.
 * The same command may print other links, so the ones a later gh or glab call can
 * have printed are left out by counting from the start of the output.
 */
export function applyShell(mission: Mission, command: string, output: string, at: number): Mission {
  const creates = [...command.matchAll(OPENS_PR)];
  const last = creates.at(-1);
  if (!last) return mission;
  const found = new Map([...output.matchAll(PR_URL)].map((match) => [match[0], match]));
  const moreAfter = USES_FORGE.test(command.slice(last.index + last[0].length));
  const opened = moreAfter ? [...found.values()].slice(0, creates.length) : [...found.values()].slice(-creates.length);
  const prs = opened
    .filter(([url]) => !mission.prs.some((pr) => pr.url === url))
    .map(([url, path = "", number]): MissionPr => {
      const sign = url.includes("/-/merge_requests/") ? "!" : "#";
      return { url, label: `${path.split("/").at(-1)}${sign}${number}`, openedAt: at };
    });
  return prs.length ? { ...mission, prs: [...mission.prs, ...prs] } : mission;
}

export interface ToolOutcome {
  toolName: string;
  input: Record<string, unknown>;
  details: unknown;
  output: string;
  isError: boolean;
}

/** Folds one finished tool call. Anything that is not about the mission leaves it as it was. */
export function applyTool(mission: Mission, tool: ToolOutcome, at: number): Mission {
  // Also when it failed: a later step of the same command can fail after the PR is open.
  if (tool.toolName === "bash") return applyShell(mission, String(tool.input.command ?? ""), tool.output, at);
  if (tool.isError) return mission;
  const details = (tool.details ?? {}) as { op?: string; phases?: TodoPhase[]; update?: MissionUpdate };
  if (tool.toolName === "todo" && details.op !== "view" && Array.isArray(details.phases)) return applyTodo(mission, details.phases, at);
  if (tool.toolName === "mission" && details.update) return applyUpdate(mission, details.update, at);
  return mission;
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

interface Entry {
  type: string;
  timestamp: string;
  message?: unknown;
}

interface ReplayMessage {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
}

/** Rebuilds the mission from the messages on a session branch. */
export function replay(entries: readonly Entry[]): Mission {
  const inputs = new Map<string, Record<string, unknown>>();
  let mission = emptyMission();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as ReplayMessage;
    const at = Date.parse(entry.timestamp) || 0;
    if (message.role === "user") mission = applyPrompt(mission, textOf(message.content));
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) if (part?.type === "toolCall") inputs.set(part.id, part.arguments ?? {});
    }
    if (message.role === "toolResult") {
      const tool: ToolOutcome = {
        toolName: message.toolName ?? "",
        input: inputs.get(message.toolCallId ?? "") ?? {},
        details: message.details,
        output: textOf(message.content),
        isError: message.isError === true,
      };
      mission = applyTool(mission, tool, at);
    }
  }
  return mission;
}

/**
 * Whether a dialog opened mid-run is the agent asking: a question tool is running, or a
 * tool call waits for a yes. A picker the user opened with a command is neither.
 */
export function isAgentQuestion(kind: string, runningTools: Iterable<string>): boolean {
  const tools = [...runningTools];
  return tools.some((name) => name.startsWith("ask")) || (kind === "confirm" && tools.length > 0);
}

/** Reminds the agent of what it listed as waiting on the user, once they write again. */
export function needsReminder(mission: Mission): string | undefined {
  if (mission.needsYou.length === 0) return undefined;
  const list = mission.needsYou.map((need) => `- ${need.text}`).join("\n");
  return `The user's panel still says these wait on them:\n${list}\nIf their message settles any, call mission with the needs_you that remain ([] when none).`;
}
