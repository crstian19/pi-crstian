import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bar, type FooterInfo, formatTokens, levelColor, renderFooter } from "../extensions/brand/footer.ts";
import { visibleLength } from "../extensions/brand/header.ts";
import { COLORS } from "../extensions/brand/logo.ts";
import { formatRate, HISTORY, sparkline, Throughput } from "../extensions/brand/throughput.ts";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("Throughput", () => {
  it("estimates while streaming and uses the provider count at the end", () => {
    const t = new Throughput();
    t.start(0);
    t.delta(500, "x".repeat(400)); // first token at 500 ms → ttft 500
    t.delta(1500, "x".repeat(400)); // 800 chars ≈ 200 tokens in 1 s
    expect(t.ttft).toBe(500);
    expect(t.rate(1500)).toBeCloseTo(200);
    t.end(2500, 300); // 300 real tokens over the whole 2.5 s response
    expect(t.last).toBeCloseTo(120);
    expect(t.history).toEqual([t.last]);
    expect(t.streaming).toBe(false);
    expect(t.rate(9999)).toBeCloseTo(120);
  });

  it("measures a burst response over the whole request (thinking, then all text at once)", () => {
    const t = new Throughput();
    t.request(0);
    expect(t.waiting(3000)).toBe(3000); // thinking, nothing streamed yet
    t.start(3700); // pi's message_start arrives with the first event
    for (let i = 0; i < 61; i++) t.delta(3700 + i / 20, "x".repeat(10)); // 61 chunks in ~3 ms
    expect(t.waiting(3702)).toBeUndefined();
    t.end(3704, 131, 3704); // 131 real tokens, request took 3.7 s
    expect(t.last).toBeCloseTo(131 / 3.704);
  });

  it("uses pi's durationMs over its own clock when present", () => {
    const t = new Throughput();
    t.request(0);
    t.start(100);
    t.delta(100, "x".repeat(40));
    t.end(5000, 200, 2000);
    expect(t.last).toBeCloseTo(100);
  });

  it("falls back to the character estimate when the provider reports no tokens", () => {
    const t = new Throughput();
    t.start(0);
    t.delta(0, "x".repeat(4000));
    t.end(1000, 0);
    expect(t.last).toBeCloseTo(1000);
  });

  it("counts a tool-call-only response (its arguments are generated tokens)", () => {
    const t = new Throughput();
    t.request(0);
    t.start(1000);
    t.end(2000, 50, 2000);
    expect(t.last).toBeCloseTo(25);
  });

  it("ignores responses with no tokens at all and too-short ones", () => {
    const t = new Throughput();
    t.request(0);
    t.start(0);
    t.end(5000, 0, 5000);
    t.request(6000);
    t.start(6000);
    t.delta(6000, "abcd");
    t.end(6100, 10, 100);
    expect(t.history).toEqual([]);
    expect(t.last).toBe(0);
  });

  it("does not record cancelled or failed responses (regression: Esc mid-thinking dented the sparkline)", () => {
    const t = new Throughput();
    t.request(0);
    t.start(2000);
    t.delta(2000, "x".repeat(40));
    t.end(2000, 10, 2000, "aborted");
    t.request(3000);
    t.end(4000, 5, 1000, "error");
    expect(t.history).toEqual([]);
    expect(t.streaming).toBe(false);
    expect(t.waiting(9000)).toBeUndefined();
  });

  it("reset() stops the thinking counter when a run ends with no response (regression: 'thinking 312s' while idle)", () => {
    const t = new Throughput();
    t.request(0);
    expect(t.waiting(5000)).toBe(5000);
    t.reset();
    expect(t.waiting(300_000)).toBeUndefined();
    expect(t.history).toEqual([]);
  });

  it("keeps only the last responses and never reports a negative or infinite rate", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(5000), fc.nat(3000), fc.nat(5000), fc.option(fc.nat(2000), { nil: undefined })), { maxLength: 40 }),
        (responses) => {
          const t = new Throughput();
          let now = 0;
          for (const [wait, chars, duration, tokens] of responses) {
            now += wait;
            t.start(now);
            t.delta(now, "x".repeat(chars));
            const live = t.rate(now + duration);
            expect(Number.isFinite(live) && live >= 0).toBe(true);
            now += duration;
            t.end(now, tokens);
          }
          expect(t.history.length).toBeLessThanOrEqual(HISTORY);
          for (const r of t.history) expect(Number.isFinite(r) && r > 0).toBe(true);
          expect(Number.isFinite(t.mean())).toBe(true);
        },
      ),
    );
  });
});

describe("sparkline and formats", () => {
  it("scales blocks to the largest value", () => {
    expect(sparkline([10, 20, 40])).toBe("▃▅█");
    expect(sparkline([])).toBe("");
    expect(sparkline([0, 0])).toBe("");
  });

  it.each([
    [0, "–"],
    [4.25, "4.3"],
    [42.4, "42"],
    [312.9, "313"],
  ])("formatRate(%d) = %s", (n, s) => {
    expect(formatRate(n)).toBe(s);
  });

  it.each([
    [812, "812"],
    [12_400, "12.4k"],
    [124_000, "124k"],
    [1_000_000, "1M"],
    [1_048_576, "1.0M"],
    // regressions at unit edges
    [999.7, "1.0k"],
    [99_999, "100k"],
    [999_999, "1.0M"],
    [99_949, "99.9k"],
  ])("formatTokens(%d) = %s", (n, s) => {
    expect(formatTokens(n)).toBe(s);
  });

  it("colours levels cyan, then violet past half, then pink past 80%", () => {
    expect(levelColor(0.2)).toBe(COLORS.cyan);
    expect(levelColor(0.5)).toBe(COLORS.violet);
    expect(levelColor(0.85)).toBe(COLORS.pink);
    expect(plain(bar(0.3))).toBe("▰▰▰▱▱▱▱▱▱▱");
    expect(plain(bar(2))).toBe("▰".repeat(10));
  });
});

const info: FooterInfo = {
  model: { id: "deepseek-v4-flash", provider: "acme" },
  thinking: "medium",
  cwd: "/home/alice/src/project",
  home: "/home/alice",
  branch: "main",
  context: { tokens: 124_000, window: 1_048_576, percent: 11.8 },
  tps: { rate: 42, streaming: true, history: [30, 38, 42], mean: 36.7 },
  usage: { input: 12_400, output: 3_100, cacheRead: 8_000, cost: 0.041 },
  timebox: { label: "13m/45m", used: 0.29 },
  statuses: ["orca: idle"],
};

describe("renderFooter", () => {
  it("shows model, folder, branch, context, tps with sparkline, tokens, cost, timebox and other statuses", () => {
    const [top, bottom] = renderFooter(200, info).map(plain);
    expect(top).toContain("deepseek-v4-flash acme · medium");
    expect(top).toContain("~/src/project main");
    for (const s of ["ctx ▰▱▱▱▱▱▱▱▱▱ 12% 124k/1.0M", "42 tps ▆▇█ μ37", "↑12.4k ↓3.1k cache 8.0k", "$0.041", "timebox 13m/45m", "orca: idle"]) {
      expect(bottom).toContain(s);
    }
  });

  it("drops the least important pieces first on a narrow terminal but keeps context and tps", () => {
    const [, bottom] = renderFooter(60, info).map(plain);
    expect(bottom).toContain("ctx");
    expect(bottom).toContain("tps");
    expect(bottom).not.toContain("orca");
  });

  it("keeps other extensions' statuses while the model is thinking (regression: they vanished)", () => {
    const [, bottom] = renderFooter(220, { ...info, tps: { ...info.tps, streaming: false, waitingMs: 2000 } }).map(plain);
    expect(bottom).toContain("thinking 2s");
    expect(bottom).toContain("orca: idle");
  });

  it("a status containing 'tps' does not fool the fallback", () => {
    const [, bottom] = renderFooter(200, { ...info, statuses: ["https://example.com"] }).map(plain);
    expect(bottom).toContain("42 tps");
  });

  it("drops from the end only: a long timebox is never skipped while later pieces stay (regression)", () => {
    const long = { ...info, timebox: { label: "13m/45m · $0.42/$2", used: 0.3 } };
    for (let w = 40; w <= 200; w++) {
      const [, bottom] = renderFooter(w, long).map(plain);
      if (!bottom.includes("timebox")) {
        expect(bottom).not.toContain("$0.041");
        expect(bottom).not.toContain("↑");
      }
    }
  });

  it("shows the thinking time before the first token", () => {
    const [, bottom] = renderFooter(200, { ...info, tps: { ...info.tps, streaming: false, waitingMs: 3400 } }).map(plain);
    expect(bottom).toContain("thinking 3s");
  });

  it("handles a fresh session: no model, no usage, unknown context", () => {
    const [top, bottom] = renderFooter(120, {
      cwd: "/tmp/x",
      context: { tokens: null, window: 128_000, percent: null },
      tps: { rate: 0, streaming: false, history: [], mean: 0 },
      usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      statuses: [],
    }).map(plain);
    expect(top).toContain("no model");
    expect(bottom).toContain("?/128k");
    expect(bottom).toContain("– tps");
    expect(bottom).not.toContain("$");
  });

  it("uses only characters every monospace font has (no emoji, no rare symbols)", () => {
    const text = renderFooter(200, info).map(plain).join("") + plain(renderFooter(200, { ...info, tps: { ...info.tps, waitingMs: 1000 } })[1]);
    // Latin, punctuation, arrows ↑↓, box drawing │, blocks/shapes ▁-█ ▰▱ ●, μ, …
    expect(text).toMatch(/^[\x20-\x7e↑↓│▁▂▃▄▅▆▇█▰▱●μ…–·]*$/u);
  });

  it("never draws a line wider than the terminal", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 10, max: 260 }), fc.string({ maxLength: 60 }), fc.option(fc.string({ maxLength: 30 }), { nil: undefined }), (w, cwd, branch) => {
        for (const line of renderFooter(w, { ...info, cwd: `/x/${cwd}`, branch })) expect(visibleLength(line)).toBeLessThanOrEqual(w);
      }),
    );
  });
});
