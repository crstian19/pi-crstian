import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyOp,
  closedCount,
  type TodoOpEntry,
  type TodoPhase,
  DEFAULT_INIT_PHASE,
  formatTodoSummary,
  inferTodoOp,
  isAwaitingUserAnswer,
  isClosedTodo,
  MID_RUN_NUDGE_MAX_PER_CYCLE,
  MID_RUN_NUDGE_MUTATION_THRESHOLD,
  nextActionableTask,
  normalizeInProgressTask,
  phasesToMarkdown,
  REMINDERS_MAX,
  taskNotFoundHint,
  todoTaskTargets,
  TodoReminderTracker,
} from "../extensions/todo/todo.ts";

const phase = (name: string, ...tasks: Array<[string, TodoPhase["tasks"][number]["status"]]>): TodoPhase => ({
  name,
  tasks: tasks.map(([content, status]) => ({ content, status })),
});

const pending = (name: string, ...contents: string[]): TodoPhase => ({
  name,
  tasks: contents.map((content) => ({ content, status: "pending" as const })),
});

/** Invariants every list must hold after any sequence of ops. */
const invariants = (phases: TodoPhase[]) => {
  const names = new Set(phases.map((p) => p.name));
  expect(names.size).toBe(phases.length); // phase names unique, so every op can target one
  const inProgress = phases.flatMap((p) => p.tasks).filter((t) => t.status === "in_progress");
  expect(inProgress.length).toBeLessThanOrEqual(1); // at most one in_progress
};

describe("init", () => {
  it("builds phases from the canonical list shape", () => {
    const { phases, errors } = applyOp([], {
      op: "init",
      list: [
        { phase: "Investigate", items: ["Read config", "Reproduce bug"] },
        { phase: "Fix", items: ["Patch parser"] },
      ],
    });
    expect(errors).toEqual([]);
    expect(phases.map((p) => p.name)).toEqual(["Investigate", "Fix"]);
    // normalizeInProgressTask auto-starts the first pending task after init
    expect(phases[0]?.tasks.map((t) => t.status)).toEqual(["in_progress", "pending"]);
    invariants(phases);
  });

  it("accepts the flat single-phase shape and names an empty phase Tasks", () => {
    const flat = applyOp([], { op: "init", items: ["Read config", "Patch parser"] });
    expect(flat.errors).toEqual([]);
    expect(flat.phases.map((p) => p.name)).toEqual([DEFAULT_INIT_PHASE]);

    const empty = applyOp([], { op: "init", list: [{ phase: "", items: ["a"] }] });
    expect(empty.phases[0]?.name).toBe(DEFAULT_INIT_PHASE);
  });

  it("rejects duplicate phases and tasks without changing state", () => {
    const seeded = [pending("A", "keep me")];
    const dupPhase = applyOp(seeded, { op: "init", list: [{ phase: "A", items: ["x"] }, { phase: "A", items: ["y"] }] });
    expect(dupPhase.errors.join(" ")).toContain("Duplicate phase");
    expect(dupPhase.phases).toEqual(seeded);

    const dupTask = applyOp(seeded, { op: "init", list: [{ phase: "B", items: ["same", "same"] }] });
    expect(dupTask.errors.join(" ")).toContain("Duplicate task");
    expect(dupTask.phases).toEqual(seeded);
  });

  it("rejects JSON container entries as task labels", () => {
    const { phases, errors } = applyOp([], {
      op: "init",
      list: [{ phase: "A", items: ['{"phase": "B"}', "real task"] }],
    });
    expect(errors.join(" ")).toContain("plain strings");
    expect(phases).toEqual([]);
  });

  it("an empty list with no errors clears the list", () => {
    const seeded = [pending("A", "a1")];
    const { phases, errors } = applyOp(seeded, { op: "init", list: [] });
    expect(errors).toEqual([]);
    expect(phases).toEqual([]);
  });
});

describe("normalizeInProgressTask", () => {
  it("keeps only the first in_progress task", () => {
    const phases = [
      phase("A", ["a1", "in_progress"], ["a2", "in_progress"]),
      phase("B", ["b1", "in_progress"]),
    ];
    normalizeInProgressTask(phases);
    expect(phases.flatMap((p) => p.tasks).map((t) => t.status)).toEqual(["in_progress", "pending", "pending"]);
  });

  it("auto-starts the first pending task when nothing is in progress", () => {
    const phases = [pending("A", "a1", "a2"), pending("B", "b1")];
    normalizeInProgressTask(phases);
    expect(phases[0]?.tasks[0]?.status).toBe("in_progress");
    expect(phases[0]?.tasks[1]?.status).toBe("pending");
    expect(phases[1]?.tasks[0]?.status).toBe("pending");
  });

  it("holds at most one in_progress for any op sequence (property)", async () => {
    const contents = ["t1", "t2", "t3", "t4", "t5"];
    const opArb: fc.Arbitrary<TodoOpEntry> = fc.oneof(
      fc.constant({ op: "view" as const }),
      fc.record({ op: fc.constant("start" as const), task: fc.constantFrom(...contents) }),
      fc.record({ op: fc.constant("done" as const), task: fc.constantFrom(...contents) }),
      fc.record({ op: fc.constant("drop" as const), task: fc.constantFrom(...contents) }),
      fc.record({ op: fc.constant("rm" as const), task: fc.constantFrom(...contents) }),
      fc.record({ op: fc.constant("append" as const), items: fc.array(fc.constantFrom(...contents), { minLength: 1, maxLength: 3 }) }),
    );
    await fc.assert(
      fc.property(fc.array(opArb, { maxLength: 30 }), (ops) => {
        let phases: TodoPhase[] = applyOp([], { op: "init", items: ["t1", "t2", "t3"] }).phases;
        for (const op of ops) {
          phases = applyOp(phases, op).phases;
          invariants(phases);
        }
      }),
    );
  });
});

describe("start", () => {
  it("demotes the previous in_progress task, even across phases", () => {
    const seeded = [phase("A", ["a1", "in_progress"], ["a2", "pending"]), pending("B", "b1")];
    const { phases } = applyOp(seeded, { op: "start", task: "b1" });
    expect(phases[0]?.tasks[0]?.status).toBe("pending");
    expect(phases[1]?.tasks[0]?.status).toBe("in_progress");
  });

  it("rejects more than one target and does not mutate", () => {
    const seeded = [pending("A", "a1", "a2")];
    const { phases, errors } = applyOp(seeded, { op: "start", task: ["a1", "a2"] });
    expect(errors.join(" ")).toContain("single task");
    expect(phases).toEqual(seeded);
  });
});

describe("done / drop / rm targeting", () => {
  const seeded = (): TodoPhase[] => [phase("A", ["a1", "in_progress"], ["a2", "pending"]), pending("B", "b1", "b2")];

  it("done applies to every task in an array across phases", () => {
    const { phases } = applyOp(seeded(), { op: "done", task: ["a1", "b2"] });
    const statuses = phases.flatMap((p) => p.tasks.map((t) => t.status));
    expect(statuses).toEqual(["completed", "in_progress", "pending", "completed"]);
  });

  it("done on a phase completes all of its tasks", () => {
    const { phases } = applyOp(seeded(), { op: "done", phase: "B" });
    expect(phases[1]?.tasks.every(isClosedTodo)).toBe(true);
  });

  it("rm removes named tasks and leaves the rest alone", () => {
    const { phases } = applyOp(seeded(), { op: "rm", task: "a2" });
    expect(phases[0]?.tasks.map((t) => t.content)).toEqual(["a1"]);
  });

  it("a failed batch is discarded wholesale", () => {
    const before = seeded();
    const { phases, errors } = applyOp(before, { op: "done", task: ["a1", "nope"] });
    expect(errors.join(" ")).toContain("not found");
    expect(phases).toEqual(before); // a1 stayed in_progress: nothing half-applied
  });

  it("answers a numeric index miss with the label format and a capped list of open tasks", () => {
    const many = [pending("A", "a1", "a2", "a3", "a4", "a5", "a6", "a7")];
    const { errors } = applyOp(many, { op: "done", task: "1" });
    const hint = taskNotFoundHint(many, ["1"]);
    expect(hint).toContain("exact text, not by index or ID");
    expect(hint).toContain('"a1"');
    expect(hint).toContain("+2 more; use view");
    expect(errors.join(" ")).toContain(hint);
  });
});

describe("append", () => {
  it("appends to the active phase unless an explicit phase overrides it", () => {
    const seeded = [phase("A", ["a1", "in_progress"], ["a2", "pending"]), pending("B", "b1")];
    const active = applyOp(seeded, { op: "append", items: ["a3"] });
    expect(active.phases[0]?.tasks.map((t) => t.content)).toContain("a3");

    const explicit = applyOp(seeded, { op: "append", phase: "B", items: ["b2"] });
    expect(explicit.phases[1]?.tasks.map((t) => t.content)).toEqual(["b1", "b2"]);
  });

  it("creates a missing phase and reuses the default Tasks phase for an empty list", () => {
    const created = applyOp([], { op: "append", phase: "Work", items: ["First"] });
    expect(created.phases[0]?.name).toBe("Work");
    const empty = applyOp([], { op: "append", items: ["First"] });
    expect(empty.phases[0]?.name).toBe(DEFAULT_INIT_PHASE);
  });

  it("rejects a batch containing any duplicate without half-applying it", () => {
    const seeded = [pending("A", "a1")];
    const { phases, errors } = applyOp(seeded, { op: "append", items: ["new", "a1", "new"] });
    expect(errors.join(" ")).toContain("already exists");
    expect(phases).toEqual(seeded);
  });
});

describe("todoTaskTargets", () => {
  const phases = [pending("A", "Fix foo, bar", "a1", "a2")];

  it("a verbatim match is one target", () => {
    expect(todoTaskTargets(phases, "a1")).toEqual(["a1"]);
    expect(todoTaskTargets(phases, "Fix foo, bar")).toEqual(["Fix foo, bar"]);
  });

  it("splits a flattened string like a path list when every part names a task", () => {
    expect(todoTaskTargets(phases, "a1; a2")).toEqual(["a1", "a2"]);
  });

  it("never splits on whitespace, so unrelated one-word tasks are safe", () => {
    expect(todoTaskTargets(phases, "a1 a2")).toEqual(["a1 a2"]);
  });

  it("keeps a partial split when only some parts name a task", () => {
    expect(todoTaskTargets(phases, "a1; nope")).toEqual(["a1", "nope"]);
  });

  it("unknown text stays one target so the error names it", () => {
    expect(todoTaskTargets(phases, "whatever")).toEqual(["whatever"]);
    expect(todoTaskTargets(phases, undefined)).toEqual([]);
    expect(todoTaskTargets(phases, "")).toEqual([]);
  });
});

describe("inferTodoOp", () => {
  it("infers only unambiguous shapes", () => {
    expect(inferTodoOp({ list: [{ phase: "A", items: ["a"] }] }, false)).toBe("init");
    expect(inferTodoOp({ items: ["a"], phase: "A" }, true)).toBe("append");
    expect(inferTodoOp({ items: ["a"] }, false)).toBe("init");
    expect(inferTodoOp({ items: ["a"] }, true)).toBeUndefined();
    expect(inferTodoOp({ task: "a" }, false)).toBeUndefined();
  });
});

describe("view and summary", () => {
  it("view echoes state without mutating it", () => {
    const seeded = [pending("A", "a1")];
    const { phases, errors } = applyOp(seeded, { op: "view" });
    expect(errors).toEqual([]);
    expect(phases).toEqual(seeded);
  });

  it("formatTodoSummary lists remaining items, overall counts and the active phase", () => {
    const seeded = [phase("A", ["a1", "completed"], ["a2", "in_progress"]), pending("B", "b1")];
    const summary = formatTodoSummary(seeded, []);
    expect(summary).toContain("Remaining items (2):");
    expect(summary).toContain("- a2 [in_progress] (A)");
    expect(summary).toContain("Overall: 1/3 done, 2 open.");
    expect(summary).toContain('Active phase 1/2 "A" (1/2).');
    expect(summary).toContain("(in progress)");
  });

  it("formatTodoSummary reports an empty list differently per read mode", () => {
    expect(formatTodoSummary([], [])).toBe("Todo list cleared.");
    expect(formatTodoSummary([], [], true)).toBe("Todo list is empty.");
  });
});

describe("phasesToMarkdown", () => {
  it("renders omp's checkbox markers", () => {
    const md = phasesToMarkdown([phase("A", ["a1", "in_progress"], ["a2", "completed"], ["a3", "abandoned"])]);
    expect(md).toContain("# A");
    expect(md).toContain("- [/] a1");
    expect(md).toContain("- [x] a2");
    expect(md).toContain("- [-] a3");
  });
});

describe("closedCount", () => {
  it("counts completed + abandoned as closed", () => {
    const seeded = [
      phase("A", ["a1", "completed"], ["a2", "abandoned"], ["a3", "in_progress"], ["a4", "pending"]),
    ];
    expect(closedCount(seeded)).toEqual({ closed: 2, total: 4 });
  });
});

describe("nextActionableTask", () => {
  it("prefers an in_progress item over the first pending one", () => {
    expect(nextActionableTask([pending("A", "a1"), phase("B", ["b1", "in_progress"])])?.content).toBe("b1");
    expect(nextActionableTask([pending("A", "a1", "a2")])?.content).toBe("a1");
    expect(nextActionableTask([])).toBeUndefined();
  });
});

describe("TodoReminderTracker: completion reminders", () => {
  const openPhases = (): TodoPhase[] => [phase("Work", ["task one", "in_progress"], ["task two", "pending"])];

  it("allows at most REMINDERS_MAX reminders per prompt and numbers them", () => {
    const tracker = new TodoReminderTracker();
    const first = tracker.takeCompletionReminder(openPhases());
    expect(first).toContain("You stopped with 2 incomplete todo item(s):");
    expect(first).toContain("(Reminder 1/3)");
    expect(first).toContain("- Work\n  - task one\n  - task two");
    // The second reminder only fires once the agent made a tool call since the first.
    expect(tracker.takeCompletionReminder(openPhases())).toBeUndefined();
    tracker.onToolResult("bash", false);
    expect(tracker.takeCompletionReminder(openPhases())?.includes("(Reminder 2/3)")).toBe(true);
    tracker.onToolResult("bash", false);
    expect(tracker.takeCompletionReminder(openPhases())?.includes("(Reminder 3/3)")).toBe(true);
    tracker.onToolResult("bash", false);
    expect(tracker.takeCompletionReminder(openPhases())).toBeUndefined();
    expect(REMINDERS_MAX).toBe(3);
  });

  it("resets on the next user prompt", () => {
    const tracker = new TodoReminderTracker();
    tracker.takeCompletionReminder(openPhases());
    tracker.onToolResult("bash", false);
    tracker.takeCompletionReminder(openPhases());
    tracker.onToolResult("bash", false);
    tracker.takeCompletionReminder(openPhases());
    expect(tracker.takeCompletionReminder(openPhases())).toBeUndefined();
    tracker.onUserPrompt();
    expect(tracker.takeCompletionReminder(openPhases())).toBeDefined();
  });

  it("does not remind when the list is empty or fully closed", () => {
    const tracker = new TodoReminderTracker();
    expect(tracker.takeCompletionReminder([])).toBeUndefined();
    expect(tracker.takeCompletionReminder([phase("A", ["a1", "completed"])]))
      .toBeUndefined();
  });

  it("stays silent when the closing turn asks the user something", () => {
    const tracker = new TodoReminderTracker();
    expect(tracker.takeCompletionReminder(openPhases(), "Shall I proceed with option A?")).toBeUndefined();
    // The slot was not consumed: a declarative closing still reminds.
    expect(tracker.takeCompletionReminder(openPhases(), "Done with the refactor.")).toBeDefined();
  });

  it("reminders only ever come from the capped set (property)", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), (steps) => {
        const tracker = new TodoReminderTracker();
        let reminds = 0;
        for (let i = 0; i < steps; i++) {
          if (tracker.takeCompletionReminder(openPhases()) !== undefined) reminds++;
          tracker.onToolResult("bash", false);
        }
        expect(reminds).toBeLessThanOrEqual(REMINDERS_MAX);
      }),
    );
  });
});

describe("TodoReminderTracker: mid-run nudges", () => {
  const openPhases = (): TodoPhase[] => [phase("Work", ["task one", "in_progress"])];

  it("nudges after 12 successful mutating results, then at most twice per cycle", () => {
    const tracker = new TodoReminderTracker();
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD - 1; i++) {
      tracker.onToolResult("bash", false);
      expect(tracker.takeMidRunNudge(openPhases())).toBeUndefined();
    }
    tracker.onToolResult("bash", false);
    const first = tracker.takeMidRunNudge(openPhases());
    expect(first).toContain("1 todo item still open");
    expect(first).toContain("mark it done now so progress stays visible");
    expect(first).toContain("<system-reminder>");
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD; i++) tracker.onToolResult("bash", false);
    expect(tracker.takeMidRunNudge(openPhases())).toContain("1 todo item still open");
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD; i++) tracker.onToolResult("bash", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeUndefined(); // capped at MID_RUN_NUDGE_MAX_PER_CYCLE
    expect(MID_RUN_NUDGE_MAX_PER_CYCLE).toBe(2);
  });

  it("counts only successful mutating results", () => {
    const tracker = new TodoReminderTracker();
    for (let i = 0; i < 30; i++) {
      tracker.onToolResult("read", false);
      tracker.onToolResult("grep", false);
      tracker.onToolResult("bash", true); // failed commands do not count
    }
    expect(tracker.takeMidRunNudge(openPhases())).toBeUndefined();
    tracker.onToolResult("edit", false);
    tracker.onToolResult("write", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeUndefined();
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD - 2; i++) tracker.onToolResult("bash", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeDefined();
  });

  it("a todo result resets the mutation counter and a list write re-arms the nudge budget", () => {
    const tracker = new TodoReminderTracker();
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD; i++) tracker.onToolResult("bash", false);
    tracker.onToolResult("todo", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeUndefined();
    // two nudges per cycle, then a real todo write re-arms the budget
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD; i++) tracker.onToolResult("bash", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeDefined();
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD; i++) tracker.onToolResult("bash", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeDefined();
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD; i++) tracker.onToolResult("bash", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeUndefined(); // capped
    tracker.onPhasesChanged();
    for (let i = 0; i < MID_RUN_NUDGE_MUTATION_THRESHOLD; i++) tracker.onToolResult("bash", false);
    expect(tracker.takeMidRunNudge(openPhases())).toBeDefined();
  });

  it("does not nudge when nothing is open or on a fresh prompt (property)", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), (calls) => {
        const tracker = new TodoReminderTracker();
        for (let i = 0; i < calls; i++) tracker.onToolResult("bash", false);
        expect(tracker.takeMidRunNudge([phase("A", ["a1", "completed"])])) .toBeUndefined();
        tracker.onUserPrompt();
        expect(tracker.takeMidRunNudge(openPhases())).toBeUndefined(); // counter reset with the prompt
      }),
    );
  });
});

describe("regressions (todo-review2)", () => {
  it("drop on a phase changes only open tasks: completed tasks are not reopened or re-dropped", () => {
    const seeded = [phase("A", ["a1", "completed"], ["a2", "pending"])];
    const { phases } = applyOp(seeded, { op: "drop", phase: "A" });
    expect(phases[0]?.tasks.map((t) => t.status)).toEqual(["completed", "abandoned"]);
  });

  it("done on a phase leaves abandoned tasks alone", () => {
    const seeded = [phase("A", ["a1", "abandoned"], ["a2", "pending"])];
    const { phases } = applyOp(seeded, { op: "done", phase: "A" });
    expect(phases[0]?.tasks.map((t) => t.status)).toEqual(["abandoned", "completed"]);
  });

  it("start refuses to reopen a completed or abandoned task", () => {
    const seeded = [phase("A", ["a1", "completed"], ["a2", "abandoned"], ["a3", "pending"])];
    const done = applyOp(seeded, { op: "start", task: "a1" });
    expect(done.errors.join(" ")).toContain("a1");
    expect(done.phases).toEqual(seeded);
    const dropped = applyOp(seeded, { op: "start", task: "a2" });
    expect(dropped.errors.join(" ")).toContain("a2");
    expect(dropped.phases).toEqual(seeded);
  });

  it("a task string that names no task is never split on whitespace", () => {
    const seeded = [pending("A", "lint", "test")];
    const { phases, errors } = applyOp(seeded, { op: "rm", task: "lint test" });
    expect(errors.join(" ")).toContain('Task "lint test" not found');
    expect(phases).toEqual(seeded); // "lint" and "test" both survive
  });
});

describe("isAwaitingUserAnswer", () => {
  it("detects questions, confirmation requests and recommendations", () => {
    expect(isAwaitingUserAnswer("The change is in. Shall I also update the docs?")).toBe(true);
    expect(isAwaitingUserAnswer("Please confirm before I delete the branch.")).toBe(true);
    expect(isAwaitingUserAnswer("If you approve, I will proceed.")).toBe(true);
    expect(isAwaitingUserAnswer("Q1 - Which adapter?\n\n- Redis\n- Postgres\n\nRecommended: Redis.")).toBe(true);
  });

  it("stays silent on declarative closings", () => {
    expect(isAwaitingUserAnswer("Done. All tests pass.")).toBe(false);
    expect(isAwaitingUserAnswer("")).toBe(false);
    // A self-answered question still allows the run to continue.
    expect(isAwaitingUserAnswer("Do you need the migration?\n\nNo, the schema is unchanged.")).toBe(false);
  });
});