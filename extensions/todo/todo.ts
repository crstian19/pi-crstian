// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük,
// Copyright (c) 2026 Stencil Labs, Inc.
//
// Pure logic for the todo extension: the phased list reducer, the model-facing
// summary, the Markdown rendering and the reminder decisions. No pi imports
// here, so the rules can be tested on their own.

// =============================================================================
// Types
// =============================================================================

/** Lifecycle state of a todo item. */
export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

/** Operation names accepted by the todo tool and echoed in successful result details. */
export type TodoOperation = "init" | "start" | "done" | "rm" | "drop" | "append" | "view";

export const TODO_OPERATIONS = ["init", "start", "done", "rm", "drop", "append", "view"] as const;

export const isTodoOperation = (value: unknown): value is TodoOperation =>
  typeof value === "string" && (TODO_OPERATIONS as readonly string[]).includes(value);

/** A task displayed within a todo phase. */
export interface TodoItem {
  content: string;
  status: TodoStatus;
}

/** A named group of todo tasks. */
export interface TodoPhase {
  name: string;
  tasks: TodoItem[];
}

export type TodoPhases = TodoPhase[];

export const clonePhases = (phases: TodoPhases): TodoPhases =>
  phases.map((phase) => ({ name: phase.name, tasks: phase.tasks.map((task) => ({ content: task.content, status: task.status })) }));

/**
 * Whether a todo is settled: completed or deliberately abandoned. Shared so
 * the footer, the renderers and the reminders can never disagree about what
 * "done" hides.
 */
export const isClosedTodo = <T extends { status: TodoStatus }>(task: T): boolean =>
  task.status === "completed" || task.status === "abandoned";

export const isOpenTask = <T extends { status: TodoStatus }>(task: T): boolean => !isClosedTodo(task);

/** `completed + abandoned` over the total, for the footer status ("3/7"). */
export function closedCount(phases: TodoPhases): { closed: number; total: number } {
  const tasks = phases.flatMap((phase) => phase.tasks);
  const closed = tasks.filter(isClosedTodo).length;
  return { closed, total: tasks.length };
}

/** Default phase name for flat `init` and `append` to an empty list; imported foreign plans land in it too. */
export const DEFAULT_INIT_PHASE = "Tasks";

// =============================================================================
// Task targeting
// =============================================================================

function findTaskByContent(phases: TodoPhases, content: string): { task: TodoItem; phase: TodoPhase } | undefined {
  for (const phase of phases) {
    const task = phase.tasks.find((t) => t.content === content);
    if (task) return { task, phase };
  }
  return undefined;
}

function findPhaseByName(phases: TodoPhases, name: string): TodoPhase | undefined {
  return phases.find((phase) => phase.name === name);
}

/**
 * Delimiters tried, in order, on a `task` string that names no task verbatim.
 * Only explicit delimiters split: a newline, `;` or `,`. Whitespace never
 * splits, so a phrase like "lint test" cannot hit two unrelated one-word
 * tasks (differs from omp, which also splits on whitespace).
 */
const TASK_LIST_DELIMITERS: readonly { pattern: RegExp; partial: boolean }[] = [
  { pattern: /\r?\n/, partial: true },
  { pattern: /;/, partial: true },
  { pattern: /,/, partial: true },
];

const QUOTED_TASK_RE = /^(["'`])(.*)\1$/s;

function normalizeTaskPart(part: string): string {
  const trimmed = part.trim();
  return QUOTED_TASK_RE.exec(trimmed)?.[2].trim() ?? trimmed;
}

function splitTaskList(content: string, known: ReadonlySet<string>): string[] {
  if (known.has(content)) return [content];
  let partial: string[] | undefined;
  for (const delimiter of TASK_LIST_DELIMITERS) {
    const parts = content
      .split(delimiter.pattern)
      .map(normalizeTaskPart)
      .filter((part) => part.length > 0);
    const named = parts.filter((part) => known.has(part)).length;
    if (named > 0 && named === parts.length) return parts;
    if (!partial && delimiter.partial && named > 0 && parts.length > 1) partial = parts;
  }
  return partial ?? [content];
}

/**
 * Task contents a todo `task` arg targets, shared by the todo tool and its renderer. A string naming
 * a task verbatim is one target; otherwise a string flattening several tasks (`"a; b"`, `"a, b"`,
 * newline-separated) splits like a path list, with parts trimmed and unquoted (see
 * {@link TASK_LIST_DELIMITERS}). Array entries expand the same way; absent, `""` and `[]` target none.
 */
export function todoTaskTargets(
  phases: readonly { readonly tasks: readonly { readonly content: string }[] }[],
  task: string | readonly string[] | undefined,
): string[] {
  if (task === undefined || task === "") return [];
  const known = new Set(phases.flatMap((phase) => phase.tasks.map((item) => item.content)));
  return (typeof task === "string" ? [task] : task).flatMap((content) => splitTaskList(content, known));
}

// =============================================================================
// In-progress normalization
// =============================================================================

export function normalizeInProgressTask(phases: TodoPhases): void {
  const orderedTasks = phases.flatMap((phase) => phase.tasks);
  if (orderedTasks.length === 0) return;

  const inProgressTasks = orderedTasks.filter((task) => task.status === "in_progress");
  if (inProgressTasks.length > 1) {
    for (const task of inProgressTasks.slice(1)) {
      task.status = "pending";
    }
  }

  if (inProgressTasks.length > 0) return;

  const firstPendingTask = orderedTasks.find((task) => task.status === "pending");
  if (firstPendingTask) firstPendingTask.status = "in_progress";
}

/** Return the active todo task, preferring an in-progress item over the first pending item. */
export function nextActionableTask(phases: readonly TodoPhase[]): TodoItem | undefined {
  let firstPending: TodoItem | undefined;
  for (const phase of phases) {
    for (const task of phase.tasks) {
      if (task.status === "in_progress") return task;
      if (!firstPending && task.status === "pending") firstPending = task;
    }
  }
  return firstPending;
}

// =============================================================================
// Errors and hints
// =============================================================================

/** Max open-task labels quoted in a not-found hint; keeps repeated misses cheap. */
const NOT_FOUND_LABEL_LIMIT = 5;

/**
 * One hint per failed lookup batch: says `task` takes exact task text (never an
 * index or ID) and quotes the first few open labels so the model can retry
 * without a `view` round trip.
 */
export function taskNotFoundHint(phases: TodoPhases, missing: readonly string[]): string {
  let total = 0;
  const open: string[] = [];
  for (const phase of phases) {
    for (const task of phase.tasks) {
      total++;
      if (task.status === "pending" || task.status === "in_progress") open.push(task.content);
    }
  }
  if (total === 0) return "The todo list is empty — was it replaced or not yet created?";
  const byIndexOrId = missing.some((content) => /^(?:task-)?\d+$/.test(content));
  const lead = byIndexOrId
    ? "Tasks are referenced by their exact text, not by index or ID (task-1)."
    : "`task` must be a task's exact text.";
  if (open.length === 0) return `${lead} No open tasks remain; use view to list all tasks.`;
  const shown = open
    .slice(0, NOT_FOUND_LABEL_LIMIT)
    .map((content) => JSON.stringify(content))
    .join(", ");
  const more = open.length > NOT_FOUND_LABEL_LIMIT ? ` (+${open.length - NOT_FOUND_LABEL_LIMIT} more; use view)` : "";
  return `${lead} Open tasks: ${shown}${more}`;
}

function resolveTaskOrError(
  phases: TodoPhases,
  content: string | undefined,
  errors: string[],
): { task: TodoItem; phase: TodoPhase } | undefined {
  return resolveTasksOrError(phases, content ? [content] : [], errors)[0];
}

/** Resolve every targeted task, recording one error per missing content. */
function resolveTasksOrError(
  phases: TodoPhases,
  contents: string[],
  errors: string[],
): { task: TodoItem; phase: TodoPhase }[] {
  if (contents.length === 0) {
    errors.push("Missing task content");
    return [];
  }
  const hits: { task: TodoItem; phase: TodoPhase }[] = [];
  const missing: string[] = [];
  for (const content of contents) {
    const hit = findTaskByContent(phases, content);
    if (hit) {
      hits.push(hit);
    } else {
      missing.push(content);
      errors.push(`Task "${content}" not found`);
    }
  }
  if (missing.length > 0) errors.push(taskNotFoundHint(phases, missing));
  return hits;
}

function resolvePhaseOrError(phases: TodoPhases, name: string | undefined, errors: string[]): TodoPhase | undefined {
  if (!name) {
    errors.push("Missing phase name");
    return undefined;
  }
  const phase = findPhaseByName(phases, name);
  if (!phase) errors.push(`Phase "${name}" not found`);
  return phase;
}

/** The tasks `done`/`drop`/`rm` name: `task`, else `items` (the list models pass alongside), as contents. */
function namedTaskContents(phases: TodoPhases, entry: TodoOpEntry): string[] {
  const contents = todoTaskTargets(phases, entry.task);
  return contents.length > 0 ? contents : (entry.items ?? []);
}

function getTaskTargets(phases: TodoPhases, entry: TodoOpEntry, errors: string[]): TodoItem[] {
  const contents = namedTaskContents(phases, entry);
  if (contents.length > 0) return resolveTasksOrError(phases, contents, errors).map((hit) => hit.task);
  if (entry.phase) {
    const phase = resolvePhaseOrError(phases, entry.phase, errors);
    // A phase target changes only open tasks: drop must not turn completed
    // tasks into abandoned and done must not reopen abandoned ones.
    return phase ? phase.tasks.filter(isOpenTask) : [];
  }
  errors.push(`${entry.op} needs a task, items or a phase`);
  return [];
}

// =============================================================================
// Argument shapes
// =============================================================================

/** A single todo op entry (the params object itself). */
export interface TodoOpEntry {
  op: TodoOperation;
  /** phases for init */
  list?: Array<{ phase?: string; items?: string[] }>;
  /** exact task text, never an index or ID; array targets several (not start) */
  task?: string | string[];
  phase?: string;
  /** tasks for flat init or append */
  items?: string[];
}

/**
 * Whether a task entry is a JSON object/array rather than task text. The
 * argument repair layer stringifies non-string entries of a string array (a
 * phase object passed in `items`), so by the time they reach the tool they are
 * JSON text; storing that as a task label makes the task unaddressable.
 */
function isEncodedContainer(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
}

/** Reject task entries that are not plain text; returns whether any were found. */
function rejectNonTextTasks(items: readonly string[], errors: string[]): boolean {
  let rejected = false;
  for (const content of items) {
    if (!isEncodedContainer(content)) continue;
    const preview = content.length > 80 ? `${content.slice(0, 80)}…` : content;
    errors.push(
      `Task entries must be plain strings, got ${preview}; group tasks into phases with list: [{phase, items: [...]}]`,
    );
    rejected = true;
  }
  return rejected;
}

export const INIT_SHAPE_HINT =
  'init wants list: [{"phase": "Name", "items": ["task", ...]}] or flat items: ["task", ...] (JSON arrays, not strings)';

export const TODO_FIELDS = new Set(["op", "list", "task", "phase", "items"]);

// =============================================================================
// Operations
// =============================================================================

function initPhases(entry: TodoOpEntry, errors: string[]): TodoPhases {
  // Models routinely flatten the single-phase init into `{op:"init", items:[...]}`
  // (optionally with a bare `phase`) instead of the canonical
  // `list: [{phase, items}]`. Accept that shape by synthesizing a one-phase list
  // so a common, recoverable mistake isn't a hard error. Models also fill unused
  // params with `[]`, so an empty `list` must not shadow non-empty `items`.
  const flat = entry.items && entry.items.length > 0 ? [{ phase: entry.phase, items: entry.items }] : undefined;
  const list = entry.list?.length ? entry.list : (flat ?? entry.list);
  if (!list) {
    errors.push(`Missing list for init operation; ${INIT_SHAPE_HINT}`);
    return [];
  }
  // An empty phase name cannot be explicitly targeted, so it gets the default.
  // Duplicate phase names / task contents would be permanently unaddressable
  // too (every targeting op resolves the first match), so reject them up front.
  const phases: TodoPhases = [];
  const seenPhases = new Set<string>();
  const seenTasks = new Set<string>();
  for (const listEntry of list) {
    if (rejectNonTextTasks(listEntry.items ?? [], errors)) continue;
    const name = listEntry.phase || DEFAULT_INIT_PHASE;
    if (seenPhases.has(name)) {
      errors.push(`Duplicate phase "${name}" in init list`);
    }
    seenPhases.add(name);
    const tasks: TodoItem[] = [];
    for (const content of listEntry.items ?? []) {
      if (seenTasks.has(content)) {
        errors.push(`Duplicate task "${content}" in init list`);
      }
      seenTasks.add(content);
      tasks.push({ content, status: "pending" });
    }
    phases.push({ name, tasks });
  }
  return phases;
}

function appendItems(phases: TodoPhases, entry: TodoOpEntry, errors: string[]): TodoPhases {
  if (entry.phase === "") {
    errors.push("Missing phase name for append operation");
    return phases;
  }
  if (!entry.items || entry.items.length === 0) {
    errors.push("Missing items for append operation");
    return phases;
  }
  if (rejectNonTextTasks(entry.items, errors)) return phases;

  // Validate the whole batch before mutating so a failing op reports every
  // duplicate and leaves nothing half-applied.
  const seen = new Set<string>();
  let hasDuplicate = false;
  for (const content of entry.items) {
    if (seen.has(content) || findTaskByContent(phases, content)) {
      errors.push(`Task "${content}" already exists`);
      hasDuplicate = true;
    }
    seen.add(content);
  }
  if (hasDuplicate) return phases;

  const active = entry.phase === undefined ? nextActionableTask(phases) : undefined;
  const name =
    entry.phase ??
    (active ? phases.find((phase) => phase.tasks.includes(active))?.name : undefined) ??
    phases.at(-1)?.name ??
    DEFAULT_INIT_PHASE;
  let phase = findPhaseByName(phases, name);
  if (!phase) {
    phase = { name, tasks: [] };
    phases.push(phase);
  }

  for (const content of entry.items) {
    phase.tasks.push({ content, status: "pending" });
  }
  return phases;
}

function removeTasks(phases: TodoPhases, entry: TodoOpEntry, errors: string[]): TodoPhases {
  const contents = namedTaskContents(phases, entry);
  if (contents.length > 0) {
    for (const hit of resolveTasksOrError(phases, contents, errors)) {
      hit.phase.tasks = hit.phase.tasks.filter((candidate) => candidate !== hit.task);
    }
    return phases;
  }
  if (entry.phase) {
    const phase = resolvePhaseOrError(phases, entry.phase, errors);
    if (!phase) return phases;
    phase.tasks = [];
    return phases;
  }
  errors.push("rm needs a task, items or a phase");
  return phases;
}

function applyEntry(phases: TodoPhases, entry: TodoOpEntry, errors: string[]): TodoPhases {
  switch (entry.op) {
    case "init":
      return initPhases(entry, errors);
    case "start": {
      const contents = todoTaskTargets(phases, entry.task);
      if (contents.length > 1) {
        errors.push("start takes a single task: only one task can be in progress");
        return phases;
      }
      const hit = resolveTaskOrError(phases, contents[0], errors);
      if (!hit) return phases;
      // Done work is never reopened (differs from omp, whose start reopens it).
      if (isClosedTodo(hit.task)) {
        errors.push(`Task "${hit.task.content}" is ${hit.task.status}; completed work is never reopened`);
        return phases;
      }
      for (const phase of phases) {
        for (const candidate of phase.tasks) {
          if (candidate.status === "in_progress" && candidate !== hit.task) {
            candidate.status = "pending";
          }
        }
      }
      hit.task.status = "in_progress";
      return phases;
    }
    case "done": {
      for (const task of getTaskTargets(phases, entry, errors)) {
        task.status = "completed";
      }
      return phases;
    }
    case "drop": {
      for (const task of getTaskTargets(phases, entry, errors)) {
        task.status = "abandoned";
      }
      return phases;
    }
    case "rm":
      return removeTasks(phases, entry, errors);
    case "append":
      return appendItems(phases, entry, errors);
    case "view":
      return phases;
  }
}

/**
 * Infer a missing `op` from the raw argument shape. Only unambiguous shapes
 * are inferred:
 * - `list` → `init` (list is init-only)
 * - `items` + `phase` → `append` (lazily creates the phase, so the result
 *   matches a single-phase init when nothing exists yet)
 * - bare `items` with no existing todos → `init` (nothing to overwrite)
 * Targeting args alone (`task`/`phase`) map to several ops and stay an error.
 */
export function inferTodoOp(args: Record<string, unknown>, hasExistingPhases: boolean): TodoOperation | undefined {
  if (Array.isArray(args.list) && args.list.length > 0) return "init";
  if (Array.isArray(args.items) && args.items.length > 0) {
    if (typeof args.phase === "string" && args.phase) return "append";
    if (!hasExistingPhases) return "init";
  }
  return undefined;
}

/**
 * Apply one todo op to a copy of the list. A batch with any error is
 * discarded wholesale: persisting a half-applied batch makes the natural
 * retry hit "already exists" for the ops that did land, so the state comes
 * back untouched.
 */
export function applyOp(current: TodoPhases, entry: TodoOpEntry): { phases: TodoPhases; errors: string[] } {
  // Pure-view calls are reads: no normalization, no state write.
  if (entry.op === "view") return { phases: clonePhases(current), errors: [] };
  const errors: string[] = [];
  const next = clonePhases(current);
  const updated = applyEntry(next, entry, errors);
  normalizeInProgressTask(updated);
  if (errors.length > 0) return { phases: clonePhases(current), errors };
  return { phases: updated, errors };
}

// =============================================================================
// Model-facing summary
// =============================================================================

/** The model-facing summary of a todo list (remaining items, then progress). */
export function formatTodoSummary(phases: TodoPhases, errors: string[], readOnly = false): string {
  const tasks = phases.flatMap((phase) => phase.tasks);
  if (tasks.length === 0) {
    if (errors.length > 0) return `Errors: ${errors.join("; ")}`;
    return readOnly ? "Todo list is empty." : "Todo list cleared.";
  }

  const remainingByPhase = phases
    .map((phase) => ({
      name: phase.name,
      tasks: phase.tasks.filter((task) => task.status === "pending" || task.status === "in_progress"),
    }))
    .filter((phase) => phase.tasks.length > 0);
  const remainingTasks = remainingByPhase.flatMap((phase) => phase.tasks.map((task) => ({ ...task, phase: phase.name })));

  // The active phase holds the in-progress task (`start` can pick one in any phase); without one, the earliest
  // phase with open work.
  let currentIdx = phases.findIndex((phase) => phase.tasks.some((task) => task.status === "in_progress"));
  if (currentIdx === -1) {
    currentIdx = phases.findIndex((phase) => phase.tasks.some((task) => task.status === "pending"));
  }
  if (currentIdx === -1) currentIdx = phases.length - 1;
  const current = phases[currentIdx];
  const done = current.tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length;

  const lines: string[] = [];
  if (errors.length > 0) lines.push(`Errors: ${errors.join("; ")}`);
  if (remainingTasks.length === 0) {
    lines.push("Remaining items: none.");
  } else {
    lines.push(`Remaining items (${remainingTasks.length}):`);
    for (const task of remainingTasks) {
      lines.push(`  - ${task.content} [${task.status}] (${task.phase})`);
    }
  }
  // Closed = completed + abandoned, mirroring the per-phase `done` count.
  const closedAll = tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length;
  // The in-progress pointer can sit in a phase whose successors already have
  // completed tasks. Detect that "worked ahead" case to explain the
  // otherwise-surprising backward pointer instead of letting it read as a
  // completed task reverting to pending.
  const workedAhead = phases.some(
    (phase, idx) =>
      idx > currentIdx && phase.tasks.some((task) => task.status === "completed" || task.status === "abandoned"),
  );
  lines.push(`Overall: ${closedAll}/${tasks.length} done, ${remainingTasks.length} open.`);
  lines.push(
    `Active phase ${currentIdx + 1}/${phases.length} "${current.name}" (${done}/${current.tasks.length})${
      workedAhead
        ? " — the in-progress pointer auto-advances to the earliest open task on each completion, so it can sit behind out-of-order work (nothing was un-completed)."
        : "."
    }`,
  );
  for (const phase of phases) {
    lines.push(`  ${phase.name}:`);
    for (const task of phase.tasks) {
      const checkbox = task.status === "completed" ? "[X]" : "[ ]";
      const tag = task.status === "in_progress" ? " (in progress)" : task.status === "abandoned" ? " (dropped)" : "";
      lines.push(`    - ${checkbox} ${task.content}${tag}`);
    }
  }
  return lines.join("\n");
}

// =============================================================================
// Markdown round-trip
// =============================================================================

const STATUS_TO_MARKER: Record<TodoStatus, string> = {
  pending: " ",
  in_progress: "/",
  completed: "x",
  abandoned: "-",
};

const TODO_CONTINUATION_INDENT = "  ";

/** Render todo phases as a Markdown checklist suitable for editing/copying. */
export function phasesToMarkdown(phases: TodoPhases): string {
  if (phases.length === 0) return "# Todos\n";
  const out: string[] = [];
  for (let i = 0; i < phases.length; i++) {
    if (i > 0) out.push("");
    out.push(`# ${phases[i].name}`);
    for (const task of phases[i].tasks) {
      const [firstLine, ...continuations] = task.content.split("\n");
      out.push(`- [${STATUS_TO_MARKER[task.status]}] ${firstLine}`);
      for (const line of continuations) {
        // Escape heading/list prefixes and mark blank lines that belong to the task.
        const escaped = line.replace(/^(\s*)(?=[#*+\\-]|$)/, "$1\\");
        out.push(`${TODO_CONTINUATION_INDENT}${escaped}`);
      }
    }
  }
  return `${out.join("\n")}\n`;
}

// =============================================================================
// Reminders (adapted from omp's session/todo-tracker.ts)
// =============================================================================

/**
 * Maximum number of settle reminders before giving up per user prompt
 * (omp's `todo.remindersMax` default).
 */
export const REMINDERS_MAX = 3;
/** Successful mutating tool results since the last `todo` touch before a mid-run nudge (omp: 12). */
export const MID_RUN_NUDGE_MUTATION_THRESHOLD = 12;
/** Unanswered nudges allowed per cycle before going silent until the next reset (omp: 2). */
export const MID_RUN_NUDGE_MAX_PER_CYCLE = 2;
/**
 * The tools whose successful results count as "the agent is changing things"
 * for the mid-run nudge. omp counts `bash`, `eval`, `edit`, `write`,
 * `ast_edit`; pi's built-ins are `bash`, `edit` and `write`.
 */
const MUTATING_TOOLS: Record<string, true> = {
  bash: true,
  edit: true,
  write: true,
};

/** The hidden completion reminder, verbatim from omp. */
export function completionReminderText(phases: TodoPhases, incomplete: TodoItem[], attempt: number, max: number): string {
  const incompleteByPhase = phases
    .map((phase) => ({
      name: phase.name,
      tasks: phase.tasks.filter((task): task is TodoItem & { status: "pending" | "in_progress" } => isOpenTask(task)),
    }))
    .filter((phase) => phase.tasks.length > 0);
  const todoList = incompleteByPhase
    .map((phase) => `- ${phase.name}\n${phase.tasks.map((task) => `  - ${task.content}`).join("\n")}`)
    .join("\n");
  return (
    `<system-reminder>\n` +
    `You stopped with ${incomplete.length} incomplete todo item(s):\n${todoList}\n\n` +
    `Please continue working on these tasks or mark them complete if finished.\n` +
    `(Reminder ${attempt}/${max})\n` +
    `</system-reminder>`
  );
}

/** The hidden mid-run reconciliation nudge, verbatim from omp's mid-run-todo-nudge prompt. */
export function midRunNudgeText(incompleteCount: number): string {
  const plural = incompleteCount !== 1;
  return (
    `<system-reminder>\n` +
    `${incompleteCount} todo item${plural ? "s" : ""} still open. If you finished a task since last \`todo\` update, ` +
    `mark it done now so progress stays visible; otherwise keep working.\n` +
    `</system-reminder>`
  );
}

// =============================================================================
// Awaiting-user-answer detection (verbatim from omp's todo-tracker)
// =============================================================================

const MARKDOWN_PROMPT_PREFIX_RE = /^(?:>\s*)?(?:(?:[-*+]|\d+[.)])\s+)*/;
const PROMPT_LABEL_RE = /^(?:q(?:uestion)?|ask)\s*\d*\s*[:.)-]\s*/i;
const INLINE_EMPHASIS_RE = /(\*\*|__)(.*?)\1/g;
const OPTION_LINE_RE = /^(?:[-*+]|\d+[.)])\s+\S/;
// A recommendation hands the choice back rather than answering it: English/Chinese lead
// words, or the `➡️` that leads each recommended answer in the grilling skill's rounds (#17253).
const RECOMMENDATION_RE =
  /^(?:\u27A1\uFE0F?|(?:i(?:'d| would)?\s+recommend|(?:my\s+)?recommendation)\b|recommended\s*[:：]|我?(?:推荐|建议))/iu;
const CHOICE_CONFIRMATION_RE = /^(?:go|proceed|continue|stick)\s+with\b/i;
const QUESTION_PROMPT_RE =
  /^(?:what|which|when|where|why|how|who|whom|whose|do|does|did|can|could|would|will|should|is|are|am|may|shall)\b/i;
const USER_DIRECTED_PROMPT_RE = /\b(?:you|your|we|our)\b/i;
const ADDRESSEE_RE = /\b(?:you|your)\b/i;
// Imperatives ("tell me", "message me") and conditional permission ("If you confirm, I'll…").
const USER_RESPONSE_CUE_RE =
  /^(?:please\s+)?(?:confirm|reply|choose|pick|decide|advise|answer|approve)\b|^(?:please\s+)?(?:let\s+me\s+know|(?:tell|message|ping)\s+me)\b|^(?:if|once|when)\s+you\s+(?:confirm|approve|agree|allow|okay|ok|give)\b/i;
// Strip a connective only before an explicit address/permission cue; bare response
// words can be nouns ("Finally, answer validation is complete.").
const LEADING_CONNECTIVE_RE =
  /^(?:and|or|so|then|also|otherwise|alternatively|separately|finally)\b,?\s*(?=(?:please\b|let\s+me\s+know\b|(?:tell|message|ping)\s+me\b|(?:if|once|when)\s+you\b))/i;
// Western terminators need trailing whitespace (so `foo?: string` stays whole); CJK ones do not.
const SENTENCE_BREAK_RE = /(?<=[.!?…])\s+|(?<=[。！？])/;
/**
 * A trailing question mark is the universal signal that a line is a question, but
 * the English word/pronoun gates above exist to filter incidental "?" out of prose
 * (e.g. a TypeScript `foo?: string` tail). Non-English text has no cheap word list,
 * yet any non-ASCII character in a "?"/"？"-terminated line reliably marks it as
 * genuine prose — CJK/Japanese/Korean, Spanish `¿…?`, accented Latin — so treat it
 * as a real user-directed question. Fixes non-Latin prompts going undetected (#7803).
 */
const NON_ASCII_TEXT_RE = /[^\x00-\x7F]/;

// A question wrapped whole in italics (`*…*`, `_…_`) — or the `*…*` that
// INLINE_EMPHASIS_RE leaves of `***…***` — must still match the ^-anchored
// QUESTION_PROMPT_RE. Strikethrough is deliberately absent: `~~…~~` marks the
// author as having discarded the span, so unwrapping it would promote a retracted
// question back to a live one and idle the session waiting for an answer nobody is going to give.
const WRAPPED_EMPHASIS_RE = /^(\*\*\*|\*\*|\*|___|__|_)([\s\S]+)\1$/;

interface PromptLine {
  text: string;
  hadPromptLabel: boolean;
}

function promptLine(line: string): PromptLine {
  const withoutMarkdownPrefix = line
    .trim()
    .replace(INLINE_EMPHASIS_RE, "$2")
    .replace(MARKDOWN_PROMPT_PREFIX_RE, "")
    .trim();
  const withoutPromptLabel = withoutMarkdownPrefix.replace(PROMPT_LABEL_RE, "").trim();
  const withoutEmphasis = withoutPromptLabel.replace(WRAPPED_EMPHASIS_RE, "$2").trim();
  return {
    text: withoutEmphasis,
    hadPromptLabel: withoutPromptLabel !== withoutMarkdownPrefix,
  };
}

function isQuestionPromptLine(line: string): boolean {
  const candidate = promptLine(line);
  if (!/[?？]\s*$/.test(candidate.text)) return false;
  return (
    candidate.hadPromptLabel ||
    QUESTION_PROMPT_RE.test(candidate.text) ||
    CHOICE_CONFIRMATION_RE.test(candidate.text) ||
    USER_DIRECTED_PROMPT_RE.test(candidate.text) ||
    NON_ASCII_TEXT_RE.test(candidate.text)
  );
}

function isResponseCueLine(line: string): boolean {
  const candidate = promptLine(line);
  const text = candidate.text.replace(/[.!?。！？]+$/, "").replace(LEADING_CONNECTIVE_RE, "").trim();
  return USER_RESPONSE_CUE_RE.test(text);
}

/**
 * How a closing span hands control back, strongest first: `cue` instructs the user
 * ("tell me…", "If you confirm, I'll…") and no later prose can answer it; `request`
 * asks outright (labelled, user-addressed, or non-English question) but the agent may
 * still answer it itself; `question` is only question-shaped ("What's next?") and may
 * be a heading.
 */
type ClosingAsk = "none" | "question" | "request" | "cue";

function askOf(span: string): ClosingAsk {
  if (isResponseCueLine(span)) return "cue";
  if (!isQuestionPromptLine(span)) return "none";
  const candidate = promptLine(span);
  return candidate.hadPromptLabel || ADDRESSEE_RE.test(candidate.text) || NON_ASCII_TEXT_RE.test(candidate.text)
    ? "request"
    : "question";
}

/** The last two sentences of the prose lines closing `paragraph`; a list item ends the walk. */
function closingSentences(paragraph: string): string[] {
  const sentences: string[] = [];
  const lines = paragraph.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0 && sentences.length < 2; index--) {
    const line = lines[index];
    if (!line) continue;
    if (OPTION_LINE_RE.test(line)) break;
    const lineSentences = line.split(SENTENCE_BREAK_RE).filter(Boolean);
    sentences.unshift(...lineSentences.slice(-2));
  }
  return sentences;
}

function closingAsk(paragraph: string): ClosingAsk {
  const lastLine = paragraph.slice(paragraph.lastIndexOf("\n") + 1).trim();
  const sentences = closingSentences(paragraph);
  const asks = [askOf(lastLine), ...sentences.slice(-1).map(askOf)];
  // No lexicon recognizes a non-English follow-up ("…? Отдельно скажите…"), and none
  // recognizes a non-English self-answer either; an open request is the costlier miss.
  const foreignQuestion =
    sentences.length === 2 && NON_ASCII_TEXT_RE.test(sentences[0]) && isQuestionPromptLine(sentences[0]);
  if (asks.includes("cue")) return "cue";
  if (foreignQuestion || asks.includes("request")) return "request";
  return asks.includes("question") ? "question" : "none";
}

/**
 * Whether the assistant's closing text hands the turn back to the user (asks a
 * question, requests confirmation, offers a recommendation). Reminding such a
 * turn wastes a request on a run that is correctly waiting.
 */
export function isAwaitingUserAnswer(text: string): boolean {
  if (!text) return false;
  const paragraphs = text.split(/\r?\n\s*\r?\n/);
  const lastParagraph = paragraphs.at(-1)?.trim() ?? "";
  if (closingAsk(lastParagraph) !== "none") return true;
  // A one-line closing note ("Repository unchanged, no commits.") does not withdraw an
  // instruction in the paragraph before it. A question there may be self-answered by
  // that note ("Do you need…?\n\nNo, …"), but not by a recommendation, which leaves the
  // choice open ("❓ Q1 - …?\n\n➡️ Recommended: accept.").
  const previousParagraph = paragraphs.at(-2)?.trim();
  if (previousParagraph && !OPTION_LINE_RE.test(lastParagraph)) {
    const previousAsk = closingAsk(previousParagraph);
    if (previousAsk === "cue" && !lastParagraph.includes("\n")) return true;
    const openingLine = lastParagraph.split(/\r?\n/, 1)[0];
    if (previousAsk !== "none" && RECOMMENDATION_RE.test(promptLine(openingLine).text)) return true;
  }
  const lines = text.split(/\r?\n/);

  // Options and a recommendation do not answer the question on the user's behalf.
  // Stop at other prose so self-answered questions still allow unfinished work to resume.
  let optionCount = 0;
  let hasRecommendation = false;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line) continue;
    if (OPTION_LINE_RE.test(line)) {
      optionCount++;
      continue;
    }
    const candidate = promptLine(line);
    if (optionCount > 0) {
      return (
        optionCount >= 2 &&
        isQuestionPromptLine(line) &&
        (hasRecommendation ||
          candidate.hadPromptLabel ||
          USER_DIRECTED_PROMPT_RE.test(candidate.text) ||
          CHOICE_CONFIRMATION_RE.test(candidate.text))
      );
    }
    if (RECOMMENDATION_RE.test(candidate.text)) {
      hasRecommendation = true;
      continue;
    }
    return false;
  }
  return false;
}

// =============================================================================
// Reminder tracker
// =============================================================================

/**
 * Decides the reminders for one agent run, with omp's budgets and gates:
 * - at most REMINDERS_MAX hidden reminders when the agent tries to settle with
 *   open items, never while a previous reminder still awaits progress and
 *   never when the closing turn asks the user something;
 * - one steering nudge after MID_RUN_NUDGE_MUTATION_THRESHOLD successful
 *   mutating tool results without the agent touching `todo`, at most
 *   MID_RUN_NUDGE_MAX_PER_CYCLE per cycle.
 * Both budgets reset on the next user prompt.
 */
export class TodoReminderTracker {
  private reminderCount = 0;
  private reminderAwaitingProgress = false;
  private mutationsSinceLastTouch = 0;
  private midRunNudgeCount = 0;

  /** A new user prompt: both budgets reset. */
  onUserPrompt(): void {
    this.reminderCount = 0;
    this.reminderAwaitingProgress = false;
    this.mutationsSinceLastTouch = 0;
    this.midRunNudgeCount = 0;
  }

  /** Records a completed tool result before the reminder decisions run. */
  onToolResult(toolName: string, isError: boolean): void {
    if (toolName === "todo") {
      this.mutationsSinceLastTouch = 0;
    } else if (!isError && MUTATING_TOOLS[toolName]) {
      this.mutationsSinceLastTouch++;
    }
    this.reminderAwaitingProgress = false;
  }

  /** Called after every successful write to the list: the nudge budget re-arms. */
  onPhasesChanged(): void {
    this.midRunNudgeCount = 0;
  }

  /**
   * Returns the completion reminder when the run should be continued with a
   * hidden reminder (and consumes a slot), otherwise undefined. `closingText`
   * is the assistant's last text, used to stay silent when it asks the user.
   */
  takeCompletionReminder(phases: TodoPhases, closingText = ""): string | undefined {
    if (isAwaitingUserAnswer(closingText)) return undefined;
    if (this.reminderAwaitingProgress) return undefined;
    if (this.reminderCount >= REMINDERS_MAX) return undefined;
    if (phases.length === 0) {
      this.reminderCount = 0;
      this.reminderAwaitingProgress = false;
      return undefined;
    }
    const incomplete = phases.flatMap((phase) => phase.tasks).filter(isOpenTask);
    if (incomplete.length === 0) {
      this.reminderCount = 0;
      this.reminderAwaitingProgress = false;
      return undefined;
    }
    this.reminderCount++;
    this.reminderAwaitingProgress = true;
    this.mutationsSinceLastTouch = 0;
    return completionReminderText(phases, incomplete, this.reminderCount, REMINDERS_MAX);
  }

  /** Returns the mid-run nudge when its budget and the open items allow it, otherwise undefined. */
  takeMidRunNudge(phases: TodoPhases): string | undefined {
    if (this.midRunNudgeCount >= MID_RUN_NUDGE_MAX_PER_CYCLE) return undefined;
    if (this.mutationsSinceLastTouch < MID_RUN_NUDGE_MUTATION_THRESHOLD) return undefined;
    const incomplete = phases.flatMap((phase) => phase.tasks).filter(isOpenTask);
    if (incomplete.length === 0) return undefined;
    this.mutationsSinceLastTouch = 0;
    this.midRunNudgeCount++;
    return midRunNudgeText(incomplete.length);
  }
}