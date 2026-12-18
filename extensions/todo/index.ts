// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük,
// Copyright (c) 2026 Stencil Labs, Inc.
//
// pi wiring for the todo extension: tool, reminders, footer, /todos command.
// All rules live in ./todo.ts.
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  applyOp,
  closedCount,
  type TodoOperation,
  type TodoOpEntry,
  type TodoPhase,
  type TodoStatus,
  TODO_FIELDS,
  TODO_OPERATIONS,
  inferTodoOp,
  INIT_SHAPE_HINT,
  isTodoOperation,
  phasesToMarkdown,
  TodoReminderTracker,
  formatTodoSummary,
} from "./todo.ts";

/** State persisted in every tool result, so branching keeps the right list per branch. */
interface TodoDetails {
  op: TodoOperation;
  phases: TodoPhase[];
}

const InitListEntry = Type.Object({
  phase: Type.Optional(Type.String({ description: "Phase name (defaults to \"Tasks\" when empty)" })),
  items: Type.Array(Type.String({ description: "Task labels" })),
});

const TodoParams = Type.Object({
  op: StringEnum([...TODO_OPERATIONS] as const, {
    description:
      "init replaces the whole list; start marks one task in_progress; done/drop complete or abandon tasks; rm removes them; append adds tasks; view prints the list",
  }),
  list: Type.Optional(Type.Array(InitListEntry, { description: "Phases with their tasks (action: init)" })),
  task: Type.Optional(
    Type.Union([Type.String(), Type.Array(Type.String())], {
      description: "Exact task text, never an index or ID; an array targets several tasks (not start)",
    }),
  ),
  phase: Type.Optional(Type.String({ description: "Phase name (actions: init entries, append, done, drop, rm)" })),
  items: Type.Optional(Type.Array(Type.String({ description: "Task labels (actions: flat init, append, or the tasks for done/drop/rm)" }))),
});

/** Tool description, verbatim from omp's prompts/tools/todo.md. */
const TODO_DESCRIPTION = [
  "`todo` NEVER takes a turn of its own: emit it in the same response as your next real tool call (parallel tool calls), `init` beside the first read or action, `done`/`start` beside the next action or check. A response whose only call is `todo` wastes a full model round trip.",
  "Params: `op` plus `list`, `items`, `task`, `phase` only (no `tasks` field). Examples:",
  "- `{\"op\":\"init\",\"list\":[{\"phase\":\"Investigate\",\"items\":[\"Read config\",\"Reproduce bug\"]},{\"phase\":\"Fix\",\"items\":[\"Patch parser\"]}]}`",
  "- `{\"op\":\"init\",\"items\":[\"Read config\",\"Patch parser\"]}`",
  "- `{\"op\":\"done\",\"task\":\"Read config\"}`",
  "`task` is a task's verbatim text string (or array of them), NEVER a list index (1) or generated ID (task-1). Unique, stable task/phase names; lost text: view, NEVER guess.",
  "`append` requires `items`; omitted `phase` uses the in-progress task's phase, else the first pending task's phase, else the last phase, else a new `Tasks` phase. Supply `phase` to target another phase; an empty name is invalid.",
  "Before work, init for 3+ steps, requested task sets, or new instructions. MUST list EVERY user item separately (phased/numbered/bulleted/N); NEVER omit or remember leftovers.",
  "After successful mutation: no active means earliest pending starts (phase order); multiple active means only earliest stays. Done out of order may rewind pointer but NEVER reopen completed. Mark done immediately; follow phase order.",
].join("\n");

/** The status checkbox used by the tool result and /todos renderers, as in omp. */
const MARKERS: Record<TodoStatus, string> = { pending: "[ ]", in_progress: "[/]", completed: "[x]", abandoned: "[-]" };

/** UI for the /todos command: a static list, closed with escape or ctrl+c. */
class TodoListComponent {
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    private readonly phases: TodoPhase[],
    private readonly theme: Theme,
    private readonly onClose: () => void,
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.onClose();
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const th = this.theme;
    const lines: string[] = [""];
    const title = th.fg("accent", " Todos ");
    lines.push(truncateToWidth(th.fg("borderMuted", "───") + title + th.fg("borderMuted", "─".repeat(Math.max(0, width - 10))), width));
    lines.push("");
    const { closed, total } = closedCount(this.phases);
    if (total === 0) {
      lines.push(truncateToWidth(`  ${th.fg("dim", "No todos yet.")}`, width));
    } else {
      lines.push(truncateToWidth(`  ${th.fg("muted", `${closed}/${total} closed`)}`, width));
      lines.push("");
      for (const phase of this.phases) {
        lines.push(truncateToWidth(`  ${th.fg("borderMuted", phase.name)}`, width));
        for (const item of phase.tasks) {
          const closedTask = item.status === "completed" || item.status === "abandoned";
          const text = closedTask ? th.fg("dim", item.content) : item.status === "in_progress" ? th.fg("error", item.content) : th.fg("text", item.content);
          lines.push(truncateToWidth(`    ${th.fg("muted", MARKERS[item.status])} ${text}`, width));
        }
      }
    }
    lines.push("");
    lines.push(truncateToWidth(`  ${th.fg("dim", "Press Escape to close")}`, width));
    lines.push("");
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

/** Text of the last assistant message, for the awaiting-user-answer check. */
function lastAssistantText(context: { llmMessages?: unknown[] } | undefined): string {
  const messages = (context?.llmMessages ?? []) as Array<{ role?: string; content?: unknown }>;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    return msg.content
      .filter((block): block is { type: "text"; text: string } => (block as { type?: string }).type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
  }
  return "";
}

export default function todo(pi: ExtensionAPI): void {
  let list: TodoPhase[] = [];
  let ctxRef: ExtensionContext | undefined;
  const reminders = new TodoReminderTracker();

  /** Rebuilds the list from the successful, state-changing todo results on the current branch. */
  const reconstruct = (ctx: ExtensionContext) => {
    list = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "message") continue;
      const msg = entry.message as { role?: string; toolName?: string; isError?: boolean; details?: unknown };
      if (msg.role !== "toolResult" || msg.toolName !== "todo" || msg.isError) continue;
      const details = msg.details as TodoDetails | undefined;
      if (!details || details.op === "view" || !isTodoOperation(details.op)) continue;
      if (Array.isArray(details.phases)) list = details.phases.map((p) => ({ name: p.name, tasks: p.tasks.map((t) => ({ ...t })) }));
    }
  };

  const refreshFooter = () => {
    const { closed, total } = closedCount(list);
    const status = ctxRef?.ui.setStatus?.bind(ctxRef.ui);
    if (total === 0) status?.("todo", undefined);
    else if (closed === total) status?.("todo", `todo ✓ ${closed}/${total}`);
    else status?.("todo", `todo ${closed}/${total}`);
  };

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    reconstruct(ctx);
    reminders.onUserPrompt();
    refreshFooter();
  });
  pi.on("session_tree", async (_event, ctx) => {
    ctxRef = ctx;
    reconstruct(ctx);
    refreshFooter();
  });

  pi.on("before_agent_start", async (event) => {
    // Only a real user prompt starts a new reminder window.
    if (event.messageType !== "user") return;
    reminders.onUserPrompt();
  });

  pi.on("tool_result", async (event) => {
    reminders.onToolResult(event.toolName, event.isError);
    // A long run that keeps changing things without touching the todo list
    // gets a steering nudge, on omp's budgets.
    const nudge = reminders.takeMidRunNudge(list);
    if (nudge) pi.sendMessage({ customType: "todo-mid-run-nudge", content: nudge, display: false }, { deliverAs: "steer" });
  });

  pi.on("agent_before_settle", async (event) => {
    // Only a completed run that can continue gets a reminder: never an aborted
    // run (Escape) and never an errored one (provider failure, 429) we would
    // fire more requests into.
    if (event.outcome !== "completed" || !event.context.canContinue) return;
    const text = reminders.takeCompletionReminder(list, lastAssistantText(event.context));
    if (!text) return;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: "todo-reminder", content: text, display: false },
      ],
      continue: true,
    };
  });

  pi.registerTool({
    name: "todo",
    label: "Todo",
    description: TODO_DESCRIPTION,
    promptGuidelines: [
      "Use the todo tool for any task with 3 or more steps: call it with op \"init\" to lay out the plan before starting work.",
      "Update the todo tool beside real tool calls, never in a turn of its own: start the next task and mark finished ones done or dropped immediately, so the list never goes stale.",
    ],
    parameters: TodoParams,

    // Repair the one recoverable shape omp repairs: a missing `op` alongside an
    // unambiguous payload (models routinely send `{list:[...]}` with no op).
    prepareArguments(args: unknown) {
      if (args && typeof args === "object" && !Array.isArray(args)) {
        const raw = args as Record<string, unknown>;
        if (raw.op === undefined) {
          const hasExisting = list.length > 0;
          const inferred = inferTodoOp(raw, hasExisting);
          if (inferred) return { ...raw, op: inferred };
        }
      }
      return args as never;
    },

    async execute(_toolCallId, params) {
      const raw = params as unknown as Record<string, unknown>;
      const op = raw.op as TodoOperation;
      const phases = (): TodoPhase[] => list;

      // Undeclared keys are otherwise dropped silently, so `{op:"init", tasks:[...]}`
      // would fail as "missing list" without telling the model which key was wrong.
      if (op === "init" || op === "append") {
        const unknown = Object.keys(raw).filter((key) => !TODO_FIELDS.has(key));
        if (unknown.length > 0) {
          const names = unknown.map((key) => `"${key}"`).join(", ");
          const message = `Invalid todo arguments: unknown field ${names}; ${op === "init" ? INIT_SHAPE_HINT : "append wants items: [\"task\", ...] and optional phase"}`;
          return { content: [{ type: "text", text: message }], details: { op, phases: phases() } as TodoDetails, isError: true };
        }
      }

      const entry: TodoOpEntry = {
        op,
        list: Array.isArray(raw.list) ? (raw.list as Array<{ phase?: string; items?: string[] }>) : undefined,
        task: (raw.task as string | string[] | undefined) ?? undefined,
        phase: typeof raw.phase === "string" ? raw.phase : undefined,
        items: Array.isArray(raw.items) ? (raw.items as string[]) : undefined,
      };

      // Pure-view calls are reads: no normalization, no state write.
      if (op === "view") {
        return {
          content: [{ type: "text", text: formatTodoSummary(phases(), [], true) }],
          details: { op, phases: phases() } as TodoDetails,
        };
      }

      const result = applyOp(phases(), entry);
      if (result.errors.length === 0) {
        list = result.phases;
        reminders.onPhasesChanged();
        refreshFooter();
      }
      const details: TodoDetails = { op, phases: result.phases };
      return {
        content: [{ type: "text", text: formatTodoSummary(result.phases, result.errors) }],
        details,
        ...(result.errors.length > 0 ? { isError: true } : {}),
      };
    },

    renderCall(args: Partial<Record<string, unknown>>, theme) {
      let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", String(args.op ?? ""));
      if (typeof args.task === "string") text += ` ${theme.fg("dim", `"${args.task}"`)}`;
      if (Array.isArray(args.task)) text += ` ${theme.fg("dim", `(${args.task.length} tasks)`)}`;
      if (typeof args.phase === "string" && args.phase) text += ` ${theme.fg("accent", args.phase)}`;
      if (Array.isArray(args.items)) text += ` ${theme.fg("dim", `(${args.items.length} items)`)}`;
      if (Array.isArray(args.list)) text += ` ${theme.fg("dim", `(${args.list.length} phases)`)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as TodoDetails | undefined;
      const text = result.content[0];
      if (!details || !Array.isArray(details.phases)) {
        return new Text(text?.type === "text" ? text.text : "", 0, 0);
      }
      if (result.isError) return new Text(theme.fg("error", text?.type === "text" ? text.text : "Error"), 0, 0);

      const { closed, total } = closedCount(details.phases);
      if (total === 0) return new Text(theme.fg("dim", "Todo list is empty."), 0, 0);

      let out = theme.fg("muted", `${closed}/${total} closed`);
      let shown = 0;
      for (const phase of details.phases) {
        out += `\n${theme.fg("borderMuted", phase.name)}`;
        for (const item of phase.tasks) {
          if (!expanded && shown >= 8) break;
          shown++;
          const isClosed = item.status === "completed" || item.status === "abandoned";
          const label = theme.fg(isClosed ? "dim" : "muted", item.content);
          out += `\n  ${theme.fg("muted", MARKERS[item.status])} ${label}`;
        }
      }
      if (!expanded && total > shown) out += `\n${theme.fg("dim", `... ${total - shown} more`)}`;
      return new Text(out, 0, 0);
    },
  });

  pi.registerCommand("todos", {
    description: "Show the todo list on the current branch",
    handler: async (_args, ctx) => {
      if (ctx.mode === "tui") {
        await ctx.ui.custom<void>((_tui, theme, _kb, done) => new TodoListComponent(list, theme, () => done()));
        return;
      }
      const markdown = list.length ? phasesToMarkdown(list).trimEnd() : "No todos";
      if (ctx.mode === "print" || ctx.mode === "json") {
        // Print/json mode has a no-op UI: notify would be swallowed, so write to stdout.
        process.stdout.write(`${markdown}\n`);
        return;
      }
      ctx.ui.notify(markdown, "info");
    },
  });
}