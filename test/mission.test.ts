import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyPrompt, applyShell, applyTodo, applyUpdate, cleanLink, emptyMission, listOf, milestoneReminder, replay, requestReminder } from "../extensions/mission/mission.ts";
import type { TodoStatus } from "../extensions/todo/todo.ts";

const phases = (...tasks: Array<[string, TodoStatus]>) => [{ name: "Tasks", tasks: tasks.map(([content, status]) => ({ content, status })) }];

describe("goal", () => {
  it("keeps the first request apart from the goal, and only the first", () => {
    const first = applyPrompt(emptyMission(), "  Fix the\nlogin bug ");
    expect(first).toMatchObject({ request: "Fix the login bug" });
    expect(first.goal).toBeUndefined();
    expect(applyPrompt(first, "and hurry").request).toBe("Fix the login bug");
  });

  it("is the agent's wording, never replaced by an empty one", () => {
    const mission = applyUpdate(emptyMission(), { goal: "Fix the login bug" }, 1);
    expect(mission.goal).toBe("Fix the login bug");
    expect(applyUpdate(mission, { goal: "  " }, 2).goal).toBe("Fix the login bug");
  });

  it("is always one short line without control characters", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 600 }), (prompt) => {
        const goal = applyPrompt(emptyMission(), prompt).request ?? "";
        expect([...goal].length).toBeLessThanOrEqual(200);
        expect(goal).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
      }),
    );
  });
});

describe("needs you", () => {
  it("replaces the list, keeps when each item was first asked and drops repeats", () => {
    const before = applyUpdate(emptyMission(), { needs_you: ["merge !2", "a token"] }, 10);
    const after = applyUpdate(before, { needs_you: ["a token", "a token", "pick a name"] }, 20);
    expect(after.needsYou).toEqual([
      { text: "a token", since: 10 },
      { text: "pick a name", since: 20 },
    ]);
  });

  it("survives an update that does not mention it and clears with []", () => {
    const before = applyUpdate(emptyMission(), { needs_you: ["merge !2"] }, 10);
    expect(applyUpdate(before, { goal: "ship" }, 20).needsYou).toHaveLength(1);
    expect(applyUpdate(before, { needs_you: [] }, 20).needsYou).toEqual([]);
  });

  it("reminds the agent only while something is listed", () => {
    expect(requestReminder(emptyMission())).toContain("panel is empty");
    expect(requestReminder(applyUpdate(emptyMission(), { goal: "Ship" }, 1))).not.toMatch(/panel is empty|still says/);
    expect(requestReminder(applyUpdate(emptyMission(), { needs_you: ["merge !2"] }, 1))).toContain("- merge !2");
  });
});

describe("tasks", () => {
  it("stamps start and finish once", () => {
    let mission = applyTodo(emptyMission(), phases(["a", "in_progress"], ["b", "pending"]), 100);
    mission = applyTodo(mission, phases(["a", "completed"], ["b", "in_progress"]), 200);
    mission = applyTodo(mission, phases(["a", "completed"], ["b", "completed"]), 300);
    expect(mission.tasks).toEqual([
      { phase: "Tasks", text: "a", status: "completed", startedAt: 100, finishedAt: 200 },
      { phase: "Tasks", text: "b", status: "completed", startedAt: 200, finishedAt: 300 },
    ]);
  });

  it("starts from zero when a new list repeats a finished task", () => {
    let mission = applyTodo(emptyMission(), phases(["Run tests", "in_progress"]), 100);
    mission = applyTodo(mission, phases(["Run tests", "completed"]), 200);
    mission = applyTodo(mission, phases(["Run tests", "pending"]), 900);
    expect(mission.tasks[0]).toEqual({ phase: "Tasks", text: "Run tests", status: "pending" });
    mission = applyTodo(mission, phases(["Run tests", "completed"]), 950);
    expect(mission.tasks[0]).toMatchObject({ finishedAt: 950 });
  });

  it("does not invent a start for a task that was never in progress", () => {
    const mission = applyTodo(emptyMission(), phases(["a", "completed"]), 100);
    expect(mission.tasks[0]).not.toHaveProperty("startedAt");
  });
});

describe("pull requests", () => {
  const gh = "https://github.com/acme/app/pull/12";
  const cases: Array<[string, string, string, string[]]> = [
    ["GitHub", "git push && gh pr create --fill", `Creating pull request\n${gh}\n`, ["app#12"]],
    ["GitLab subgroup", "glab mr create --fill", "https://gitlab.example.com/acme/team/app/-/merge_requests/7", ["app!7"]],
    ["only listing", "gh pr list", gh, []],
    ["no link printed", "gh pr create --web", "Opening in your browser", []],
    ["a link that is not https", "gh pr create", "http://github.com/acme/app/pull/12", []],
  ];
  it.each(cases)("%s", (_name, command, output, labels) => {
    expect(applyShell(emptyMission(), command, output, 1).prs.map((pr) => pr.label)).toEqual(labels);
  });

  it("records every one a command opens, and no link from what follows", () => {
    const [api, web, other] = [1, 2, 3].map((n) => `https://github.com/acme/app/pull/${n}`);
    const labels = (command: string, output: string) => applyShell(emptyMission(), command, output, 1).prs.map((pr) => pr.label);
    expect(labels("(cd api && gh pr create); (cd web && gh pr create)", `${api}\n${web}`)).toEqual(["app#1", "app#2"]);
    expect(labels("gh pr create --fill && gh pr view 3 --json url", `${api}\n${other}`)).toEqual(["app#1"]);
    expect(labels("gh pr list; gh pr create --fill", `${other}\n${api}`)).toEqual(["app#1"]);
  });

  it("lists the same one once", () => {
    const once = applyShell(emptyMission(), "gh pr create", gh, 1);
    expect(applyShell(once, "gh pr create", `already exists: ${gh}`, 2)).toBe(once);
  });
});

describe("replay", () => {
  const at = (minute: number) => `2026-12-29T10:0${minute}:00.000Z`;
  const call = (id: string, name: string, args: object) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
  const result = (toolCallId: string, toolName: string, details: unknown, text = "", isError = false) => ({
    role: "toolResult", toolCallId, toolName, details, isError, content: [{ type: "text", text }],
  });
  const entry = (minute: number, message: unknown) => ({ type: "message", timestamp: at(minute), message });

  it("rebuilds goal, tasks, needs and pull requests with their original times", () => {
    const mission = replay([
      entry(0, { role: "user", content: [{ type: "text", text: "Fix login" }] }),
      entry(1, result("t1", "todo", { op: "init", phases: phases(["a", "in_progress"]) })),
      entry(2, result("t2", "todo", { op: "view", phases: [] })),
      entry(3, result("t3", "todo", { op: "done", phases: phases(["a", "completed"]) })),
      entry(4, call("b1", "bash", { command: "gh pr create --fill" })),
      entry(4, result("b1", "bash", undefined, "https://github.com/acme/app/pull/3")),
      entry(5, result("m1", "mission", { update: { needs_you: ["merge app#3"] } })),
    ]);
    expect(mission.request).toBe("Fix login");
    expect(mission.tasks[0]).toMatchObject({ startedAt: Date.parse(at(1)), finishedAt: Date.parse(at(3)) });
    expect(mission.prs).toEqual([{ url: "https://github.com/acme/app/pull/3", label: "app#3", openedAt: Date.parse(at(4)) }]);
    expect(mission.needsYou).toEqual([{ text: "merge app#3", since: Date.parse(at(5)) }]);
  });

  it("ignores failed calls, except for a PR opened before the command failed", () => {
    const mission = replay([
      entry(1, call("b1", "bash", { command: "gh pr create && gh pr checks --watch" })),
      entry(1, result("b1", "bash", undefined, "https://github.com/acme/app/pull/3", true)),
      entry(2, result("m1", "mission", { update: { goal: "no" } }, "", true)),
    ]);
    expect(mission.goal).toBeUndefined();
    expect(mission.prs.map((pr) => pr.label)).toEqual(["app#3"]);
  });
});

describe("what the agent says for the panel", () => {
  const url = "https://github.com/acme/app/pull/3";

  it("adds what is done, newest first, and corrects a line told again", () => {
    let mission = applyUpdate(emptyMission(), { done: [{ title: "Login", text: "Works" }] }, 10);
    mission = applyUpdate(mission, { done: [{ title: "app#3", text: "Open", url }] }, 20);
    mission = applyUpdate(mission, { done: [{ title: "login", text: "Works on phones too" }] }, 30);
    expect(mission.done).toEqual([
      { title: "app#3", text: "Open", url, at: 20 },
      { title: "login", text: "Works on phones too", at: 10 },
    ]);
    expect(applyUpdate(mission, { goal: "x" }, 40).done).toHaveLength(2);
  });

  it("keeps at most thirty and drops links that are not https and lines without a name", () => {
    const done = Array.from({ length: 40 }, (_, i) => ({ title: `s${i}`, text: "x", url: "file:///etc/passwd" }));
    const mission = applyUpdate(emptyMission(), { done: [...done, { title: " ", text: "x" }] }, 1);
    expect(mission.done).toHaveLength(30);
    expect(mission.done[0]).toEqual({ title: "s0", text: "x", at: 1 });
  });

  it("keeps since when a need changes only its explanation", () => {
    const before = applyUpdate(emptyMission(), { needs_you: [{ title: "Merge app#3", text: "Ready", url }] }, 10);
    const after = applyUpdate(before, { needs_you: [{ title: "Merge app#3", text: "Ready, I would merge it" }] }, 20);
    expect(after.needsYou).toEqual([{ title: "Merge app#3", text: "Ready, I would merge it", since: 10 }]);
    expect(requestReminder(after)).toContain("- Merge app#3");
  });

  it("gives the panel a list, also from needs of an older session", () => {
    const mission = applyUpdate(emptyMission(), { goal: "Fix login", needs_you: ["merge !2"], done: [{ title: "app#3", text: "Fixed", url }] }, 10);
    expect(listOf(mission, "Title", 50)).toEqual({
      version: 1,
      title: "Fix login",
      updatedAt: 50,
      items: [
        { section: "needs", title: "merge !2", text: "", at: 10 },
        { section: "done", title: "app#3", text: "Fixed", url, at: 10 },
      ],
    });
  });

  it("gives no list until the agent says something", () => {
    expect(listOf(applyPrompt(emptyMission(), "hello"), "Title", 1)).toBeUndefined();
  });

  it.each([
    ["gh pr create --fill", true],
    ["cd a && glab mr merge 3", true],
    ["git add -A && git commit -m x", true],
    ["git -C /repo commit -m x", true],
    ["gh pr view 3", false],
    ["git log", false],
    ["ls", false],
  ])("reminds after %s: %s", (command, reminds) => expect(Boolean(milestoneReminder(command, false))).toBe(reminds));

  it("asks after a commit only until the panel was told, and always after a pull request", () => {
    expect(milestoneReminder("git commit -m x", true)).toBeUndefined();
    expect(milestoneReminder("gh pr merge 3", true)).toContain("[mission]");
  });
});

describe("cleanLink", () => {
  const OPENS = /^https:\/\/[\w.-]+(:\d+)?\/[\w./~%#?&=+-]*$/;
  it.each([
    ["https://shop.example.com", "https://shop.example.com/"],
    ["https://a.b/c:d@e,f?q=1#x", "https://a.b/c%3Ad%40e%2Cf?q=1#x"],
    ["https://me:secret@a.b/c", "https://a.b/c"],
    ["http://a.b/c", undefined],
    ["https://a.b:99999/x", undefined],
    ["javascript:alert(1)", undefined],
  ])("reads %s", (link, want) => expect(cleanLink(link)).toBe(want));

  it("gives only links the panel opens, and the same one twice", () => {
    const link = fc.oneof(fc.string(), fc.webUrl({ validSchemes: ["https"], withFragments: true, withQueryParameters: true }), fc.string().map((rest) => `https://a.b/${rest}`), fc.string({ unit: "grapheme" }).map((rest) => `https://${rest}`));
    fc.assert(
      fc.property(link, (text) => {
        const clean = cleanLink(text);
        if (clean === undefined) return;
        expect(clean).toMatch(OPENS);
        expect(cleanLink(clean)).toBe(clean);
      }),
    );
  });
});
