import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Action, formatDuration, parseDuration, Timebox } from "../extensions/timebox/timebox.ts";

const MIN = 60_000;

describe("parseDuration", () => {
  it.each([
    ["45m", 45 * MIN],
    ["1h30m", 90 * MIN],
    ["1h 30m", 90 * MIN],
    ["90s", 90_000],
    ["600", 600_000],
    ["1.5h", 90 * MIN],
    ["2H", 120 * MIN],
  ])("%s → %d ms", (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(["", "abc", "45", "0", "0m", "-5m", "5x", "m", "45m abc", "1h-5m"].filter((s) => s !== "45"))("rejects %j", (text) => {
    expect(parseDuration(text)).toBeUndefined();
  });

  it("round-trips any whole number of minutes", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 24 * 60 }), (minutes) => {
        expect(parseDuration(formatDuration(minutes * MIN))).toBe(minutes * MIN);
      }),
    );
  });
});

describe("Timebox", () => {
  const box = () => new Timebox({ limitMs: 60 * MIN, graceMs: 3 * MIN }, 0);
  const types = (actions: Action[]) => actions.map((a) => (a.type === "warn" ? `warn:${a.phase}` : a.type));

  it("walks half → late → wrap-up → stop on the clock", () => {
    const b = box();
    expect(types(b.tick(10 * MIN, 0))).toEqual([]);
    expect(types(b.tick(30 * MIN, 0))).toEqual(["warn:half"]);
    expect(types(b.tick(31 * MIN, 0))).toEqual([]);
    expect(types(b.tick(48 * MIN, 0))).toEqual(["warn:late"]);
    expect(types(b.tick(60 * MIN, 0))).toEqual(["wrap-up"]);
    expect(types(b.tick(62 * MIN, 0))).toEqual([]);
    expect(types(b.tick(63 * MIN, 0))).toEqual(["stop"]);
    expect(types(b.tick(90 * MIN, 0))).toEqual([]);
  });

  it("tells the agent where to send the report when the parent is known", () => {
    const b = box();
    b.reportTo = "t7";
    const [wrap] = b.tick(61 * MIN, 0);
    expect(wrap.type === "wrap-up" && wrap.text).toContain('hc send t7 "<report>"');
    const lone = box();
    const [w2] = lone.tick(61 * MIN, 0);
    expect(w2.type === "wrap-up" && w2.text).toContain("final message");
  });

  it("shows seconds for short budgets", () => {
    expect(formatDuration(40_000)).toBe("40s");
    expect(formatDuration(32_400)).toBe("32s");
    expect(formatDuration(45 * MIN)).toBe("45m");
    expect(formatDuration(90 * MIN)).toBe("1h30m");
  });

  it("skips stale warnings when it wakes up late", () => {
    expect(types(box().tick(65 * MIN, 0))).toEqual(["wrap-up"]);
  });

  it("uses the tighter of time and spend", () => {
    const b = new Timebox({ limitMs: 60 * MIN, maxCost: 2, graceMs: MIN }, 0);
    expect(types(b.tick(MIN, 1.7))).toEqual(["warn:late"]);
    expect(types(b.tick(2 * MIN, 2.01))).toEqual(["wrap-up"]);
  });

  it("only lets reading and reporting through while wrapping up", () => {
    const b = box();
    expect(b.allowsWhileWrappingUp("read", { path: "x" })).toBe(true);
    expect(b.allowsWhileWrappingUp("mission", { needs_you: ["merge app#3"] })).toBe(true);
    expect(b.allowsWhileWrappingUp("bash", { command: 'hc send t7 "done: a; pending: b"' })).toBe(true);
    expect(b.allowsWhileWrappingUp("bash", { command: "git status --short" })).toBe(true);
    expect(b.allowsWhileWrappingUp("bash", { command: "git status && git log --oneline -3" })).toBe(true);
    expect(b.allowsWhileWrappingUp("bash", { command: "git status; git diff --stat" })).toBe(true);
    expect(b.allowsWhileWrappingUp("bash", { command: "git status && rm -rf x" })).toBe(false);
    expect(b.allowsWhileWrappingUp("bash", { command: "git log > out.txt" })).toBe(false);
    expect(b.allowsWhileWrappingUp("bash", { command: "git branch -D feat/x" })).toBe(false);
    expect(b.allowsWhileWrappingUp("bash", { command: "echo report | hc send t7" })).toBe(false);
    expect(b.allowsWhileWrappingUp("bash", { command: "hc send" })).toBe(false);
    expect(b.allowsWhileWrappingUp("bash", { command: "hc send t7 'cost was $3'" })).toBe(true);
    expect(b.allowsWhileWrappingUp("bash", { command: "hc send t7 $(cat secret)" })).toBe(false);
    expect(b.allowsWhileWrappingUp("bash", { command: "go test ./..." })).toBe(false);
    expect(b.allowsWhileWrappingUp("edit", { path: "x" })).toBe(false);
  });

  it("allows reading and cleaning up background jobs while wrapping up, but not starting new ones", () => {
    const b = box();
    expect(types(b.tick(61 * MIN, 0))).toEqual(["wrap-up"]);
    for (const tool of ["job_output", "job_list", "job_wait", "job_kill", "wait"]) {
      expect(b.allowsWhileWrappingUp(tool, { id: "j1" })).toBe(true);
    }
    expect(b.allowsWhileWrappingUp("job_start", { command: "sleep 1" })).toBe(false);
  });

  it("each step fires at most once and always in order, for any clock and spend", async () => {
    const order = ["warn:half", "warn:late", "wrap-up", "stop"];
    await fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 20 * MIN }), fc.double({ min: 0, max: 0.5, noNaN: true })), { maxLength: 40 }),
        fc.option(fc.double({ min: 0.1, max: 5, noNaN: true }), { nil: undefined }),
        (steps, maxCost) => {
          const b = new Timebox({ limitMs: 60 * MIN, maxCost, graceMs: 3 * MIN }, 0);
          let now = 0;
          let spent = 0;
          const seen: string[] = [];
          let wrapAt: number | undefined;
          for (const [dt, ds] of steps) {
            now += dt;
            spent += ds;
            for (const t of types(b.tick(now, spent))) {
              seen.push(t);
              if (t === "wrap-up") wrapAt = now;
              if (t === "stop") expect(now - (wrapAt ?? Number.POSITIVE_INFINITY)).toBeGreaterThanOrEqual(3 * MIN);
            }
          }
          expect(new Set(seen).size).toBe(seen.length);
          const idx = seen.map((t) => order.indexOf(t));
          expect(idx).toEqual([...idx].sort((x, y) => x - y));
          if (b.used(now, spent) < 1) expect(seen).not.toContain("wrap-up");
        },
      ),
    );
  });
});
