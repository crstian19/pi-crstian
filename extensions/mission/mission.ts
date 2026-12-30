// Pure rules for the mission extension: what the "Mission control" panel shows
// about one session, folded from events with their timestamps. The same fold runs
// live and when a session is resumed, so both give the same picture.
import type { TodoPhase, TodoStatus } from "../todo/todo.ts";

export const STATE_VERSION = 1;
const GOAL_MAX = 200;
const NEED_MAX = 240;
const NEEDS_MAX = 5;
const TITLE_MAX = 80;
const DONE_MAX = 30;
/** The list the panel draws: the same contract as `reader/list.mjs` in herdr-glow. */
const LIST_VERSION = 1;

export type MissionStatus = "working" | "asking" | "idle" | "ended";

export interface MissionTask {
  phase: string;
  text: string;
  status: TodoStatus;
  startedAt?: number;
  finishedAt?: number;
}

/** A line of the panel: a short name and what it means for somebody who has not read the chat. */
export interface MissionLine {
  title: string;
  text: string;
  url?: string;
}

export interface MissionNeed {
  /** Missing in sessions from before the needs had a name. */
  title?: string;
  text: string;
  url?: string;
  since: number;
}

export interface MissionDone extends MissionLine {
  at: number;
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
  done: MissionDone[];
  tasks: MissionTask[];
  prs: MissionPr[];
}

/** What the `mission` tool takes. An omitted field keeps its value. */
export interface MissionUpdate {
  goal?: string;
  /** Plain strings come from sessions saved by an older version. */
  needs_you?: (string | MissionLine)[];
  done?: MissionLine[];
}

export const emptyMission = (): Mission => ({ needsYou: [], done: [], tasks: [], prs: [] });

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
    const lines = new Map(update.needs_you.map((need) => (typeof need === "string" ? { text: oneLine(need, NEED_MAX) } : tidy(need))).map((need) => [nameOf(need), need]));
    lines.delete("");
    next.needsYou = [...lines].slice(0, NEEDS_MAX).map(([name, need]) => ({ ...need, since: mission.needsYou.find((old) => nameOf(old) === name)?.since ?? at }));
  }
  if (update.done !== undefined) {
    // A line told again is a correction: it keeps its place in time.
    const lines = new Map(mission.done.map((line) => [nameOf(line), line]));
    for (const line of update.done.map(tidy)) if (line.title) lines.set(nameOf(line), { ...line, at: lines.get(nameOf(line))?.at ?? at });
    next.done = [...lines.values()].sort((one, other) => other.at - one.at).slice(0, DONE_MAX);
  }
  return next;
}

const nameOf = ({ title, text }: { title?: string; text: string }): string => (title ?? text).toLowerCase();

function tidy({ title, text, url }: MissionLine): MissionLine {
  const line = { title: oneLine(title, TITLE_MAX), text: oneLine(text, NEED_MAX) };
  const link = cleanLink(url);
  return link ? { ...line, url: link } : line;
}

/**
 * A web link in the form the panel opens, or undefined. Leaves out a user and password, and
 * encodes the characters a shell or a terminal could read as something else.
 */
export function cleanLink(link: string | undefined): string | undefined {
  if (!link || !URL.canParse(link)) return undefined;
  const { protocol, host, pathname, search, hash } = new URL(link);
  if (protocol !== "https:" || !/^[\w.-]+(:\d+)?$/.test(host)) return undefined;
  const encoded = `${pathname}${search}${hash}`.replace(/[^\w./~%#?&=+-]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  return `https://${host}${encoded}`;
}

/** What the agent said about its session, for the panel. Nothing until it says something. */
export function listOf(mission: Mission, title: string | undefined, now: number): object | undefined {
  const heading = mission.goal ?? title ?? mission.request;
  if (!heading || !(mission.goal || mission.needsYou.length || mission.done.length)) return undefined;
  const needs = mission.needsYou.map(({ since, title: name, text, url }) => ({ section: "needs", title: name ?? text, text: name ? text : "", ...(url ? { url } : {}), at: since }));
  const done = mission.done.map((line) => ({ section: "done", ...line }));
  return { version: LIST_VERSION, title: heading, updatedAt: now, items: [...needs, ...done] };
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

const CHANGES_PR = /\b(?:gh\s+pr|glab\s+mr)\s+(?:create|new|merge|accept|close|reopen)\b/;

const COMMITS = /\bgit\s+(?:-\S+\s+\S+\s+)*commit\b/;
const TELL = "call the mission tool in your next step, before you answer: `done` with what it changes for the user, `needs_you` with what waits on them.";

/**
 * Told after a pull request changed, and after a commit when this request has not reached the
 * panel yet: the panel only knows a number, or nothing, until the agent explains it.
 */
export function milestoneReminder(command: string, told: boolean): string | undefined {
  if (CHANGES_PR.test(command)) return `[mission] A pull request changed: ${TELL}`;
  return COMMITS.test(command) && !told ? `[mission] You committed. If that finishes something, ${TELL}` : undefined;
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

/**
 * Goes beside each request of the user. Small models ignore a tool that is only described
 * in the system prompt, so this says it where they are looking.
 */
export function requestReminder(mission: Mission): string {
  const start = mission.goal ? "" : "The user's panel is empty for this session. If this request changes something or takes several steps, call mission with its goal beside your first tool call. ";
  const list = mission.needsYou.map((need) => `- ${need.title ?? need.text}`).join("\n");
  const open = list ? `The user's panel still says these wait on them:\n${list}\nIf this message settles any, call mission with the needs_you that remain ([] when none). ` : "";
  return `[mission] ${start}${open}Before your final answer, call mission with done for what you finished and needs_you for what they must decide or do. Skip it when you only answered a question.`;
}

/** Steps without a word to the panel before the agent is told. */
export const QUIET_STEPS = 12;

export const quietReminder = `[mission] The user's panel has said nothing new for ${QUIET_STEPS} steps. If something was finished or waits on them, call mission beside your next tool call.`;
