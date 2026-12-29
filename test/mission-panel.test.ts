import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { STATE_VERSION as WRITTEN } from "../extensions/mission/mission.ts";
import { missionDir, missionFile } from "../extensions/mission/store.ts";
import { clock, duration, isWebLink, keyAction, locate, onScreen, parseMission, STATE_VERSION, shortcut, took } from "../herdr/mission-control/view.js";

const MIN = 60_000;
const state = (fields: object) => JSON.stringify({ version: STATE_VERSION, status: "idle", updatedAt: 1, needsYou: [], tasks: [], prs: [], ...fields });

describe("panel state", () => {
  it("agrees with the extension on version and place", () => {
    expect(STATE_VERSION).toBe(WRITTEN);
    expect(`/home/me/${locate("t7")?.path}`).toBe(missionFile("t7", missionDir("/home/me")));
  });

  it("splits tasks by state, newest finished first", () => {
    const mission = parseMission(
      state({
        goal: "Ship",
        tasks: [
          { text: "a", status: "completed", startedAt: 0, finishedAt: 5 * MIN },
          { text: "b", status: "completed", finishedAt: 9 * MIN },
          { text: "c", status: "in_progress", startedAt: 9 * MIN },
          { text: "d", status: "pending" },
          { text: "e", status: "abandoned" },
        ],
      }),
    );
    expect(mission?.done.map((task) => [task.text, took(task)])).toEqual([["b", null], ["a", "5m"]]);
    expect(mission?.doing.map((task) => task.text)).toEqual(["c"]);
    expect(mission?.next.map((task) => task.text)).toEqual(["d"]);
    expect(mission?.progress).toEqual({ closed: 3, total: 5 });
  });

  it("shows ten finished tasks and counts the rest", () => {
    const tasks = Array.from({ length: 13 }, (_, i) => ({ text: `t${i}`, status: "completed", finishedAt: i }));
    const mission = parseMission(state({ tasks }));
    expect(mission?.done).toHaveLength(10);
    expect(mission?.doneHidden).toBe(3);
  });

  it("puts an open question above the other needs", () => {
    const mission = parseMission(state({ status: "asking", question: "Which name?", needsYou: [{ text: "merge", since: 1 }] }));
    expect(mission?.needs.map((need) => need.text)).toEqual(["Which name?", "merge"]);
  });

  it("asks for nothing while no question is open", () => {
    expect(parseMission(state({ status: "working" }))?.needs).toEqual([]);
  });

  it("prefers the goal, then the short session title, then the raw request", () => {
    const request = "please fix the login, it broke yesterday";
    expect(parseMission(state({ goal: "Fix login", title: "Login fix", request }))?.goal).toBe("Fix login");
    expect(parseMission(state({ title: "Login fix", request }))?.goal).toBe("Login fix");
    expect(parseMission(state({ request }))?.goal).toBe(request);
  });

  it.each([null, "", "{", "null", "[]", '{"version":99}'])("shows nothing for %j", (raw) => {
    expect(parseMission(raw)).toBeNull();
  });

  it("never throws, whatever the file holds", () => {
    const fields = fc.dictionary(fc.constantFrom("goal", "status", "needsYou", "tasks", "prs", "updatedAt", "question", "title"), fc.jsonValue());
    fc.assert(fc.property(fields, (value) => void parseMission(JSON.stringify({ ...value, version: STATE_VERSION }))));
  });
});

describe("panel helpers", () => {
  const panes = { children: [{ content: { tab: "active" } }] };
  const block = { children: [{ children: [{ content: { agent: "focused" } }] }] };
  it.each([
    ["the focused pane", { terminal: "t7", agent: "t9" }, panes, "t7"],
    ["the agent block", { terminal: "t7", agent: "t9" }, block, "t9"],
    ["what replaced the pane", { terminal: "t7", shown: "t8", agent: "t9" }, block, "t8"],
    ["the pane when the block is empty", { terminal: "t7", agent: null }, block, "t7"],
    ["nothing", null, panes, null],
  ])("follows %s", (_name, focus, layout, expected) => expect(onScreen(focus, layout)).toBe(expected));

  it.each([
    ["t7", { machine: null, path: ".local/state/pi-crstian/mission/t7.json" }],
    ["box/t1b", { machine: "box", path: ".local/state/pi-crstian/mission/t1b.json" }],
    ["box/../t1;rm", null],
    [null, null],
  ])("locates %j", (address, expected) => expect(locate(address)).toEqual(expected));

  it.each([
    ["https://github.com/acme/app/pull/1", true],
    ["https://git.example.com:8443/a/b/-/merge_requests/2", true],
    ["http://github.com/a", false],
    ["file:///etc/passwd", false],
    ["--help", false],
    ["https://a.com/x\n--flag", false],
    ["https://user@evil.com/", false],
    [undefined, false],
  ])("web link %j is %s", (url, expected) => expect(isWebLink(url)).toBe(expected));

  it.each([
    [-5, "<1m"],
    [42 * MIN, "42m"],
    [65 * MIN, "1h 05m"],
    [51 * 60 * MIN, "2d 3h"],
  ])("duration %d is %s", (ms, expected) => expect(duration(ms)).toBe(expected));

  it("adds the day to a time once it is a day old", () => {
    const at = new Date(2026, 11, 28, 9, 5).getTime();
    expect(clock(at, at + MIN)).toBe("09:05");
    expect(clock(at, at + 48 * 60 * MIN)).toBe("28 Dec 09:05");
  });
});

describe("panel keys", () => {
  const panel = { at: 1, links: [null, "https://x/1", "https://x/2", null] };

  it.each([
    ["down", { type: "select", to: 2 }],
    ["k", { type: "select", to: 0 }],
    ["escape", { type: "leave" }],
    ["h", { type: "leave" }],
    ["q", { type: "hide" }],
    ["enter", { type: "open", url: "https://x/1" }],
    ["o", { type: "open", url: "https://x/1" }],
    ["2", { type: "open", url: "https://x/2" }],
    ["3", null],
    ["0", null],
    ["x", null],
  ])("%s", (key, action) => expect(keyAction(key, panel)).toEqual(action));

  it("opens nothing from a row without a link", () => {
    expect(keyAction("enter", { ...panel, at: 0 })).toBeNull();
    expect(keyAction("o", { at: 0, links: [] })).toBeNull();
  });

  it("always selects a row that exists", () => {
    fc.assert(
      fc.property(fc.nat(12), fc.array(fc.constantFrom("up", "down", "j", "k"), { maxLength: 40 }), (count, presses) => {
        const links = Array(count).fill(null);
        let at = 0;
        for (const key of presses) {
          const action = keyAction(key, { at, links });
          if (action?.type === "select") at = action.to as number;
          expect(at).toBeGreaterThanOrEqual(0);
          expect(at).toBeLessThanOrEqual(Math.max(0, count - 1));
        }
      }),
    );
  });

  it("names the key bound to an action, or nothing", () => {
    const keys = [{ keys: "ctrl-shift-g", action: "layout.toggle:mission-control" }];
    expect(shortcut(keys, "layout.toggle:mission-control")).toBe("Ctrl+Shift+G");
    expect(shortcut(keys, "app.help")).toBe("");
  });
});
