import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fitLine, orderProviders, renderHeader, visibleLength } from "../extensions/brand/header.ts";
import { COLORS, logo, markBitmap, toAnsi, wordmarkBitmap } from "../extensions/brand/logo.ts";

const info = {
  version: "0.1.0",
  piVersion: "1.8.0",
  model: "acme/deepseek-v4-flash",
  providers: [
    { id: "acme", models: 16, source: "live" as const },
    { id: "delta", models: 19, source: "cache" as const },
    { id: "beta", models: 0, source: "none" as const },
  ],
  guardsEnabled: true,
  timebox: "45m",
};

describe("logo", () => {
  it("draws the mark as the 4x4 tile monogram with the cursor bar", () => {
    const b = markBitmap();
    expect(b.length).toBe(15);
    expect(b[0][0]).toBe(COLORS.violet); // top bar
    expect(b[4][0]).toBe(COLORS.cyan); // stem
    expect(b[8][12]).toBe(COLORS.pink); // the "i"
    expect(b[13][12]).toBe(COLORS.text); // cursor
    expect(b[12][12]).toBeUndefined(); // cursor is shorter than a tile
    expect(b[3][0]).toBeUndefined(); // gap between tiles
  });

  it("puts the wordmark next to the mark when there is room, the mark alone when not", () => {
    const wide = logo(120);
    expect(wide.width).toBeGreaterThan(80);
    expect(wide.cells.length).toBe(8);
    const narrow = logo(40);
    expect(narrow.width).toBe(15);
    expect(narrow.cells.length).toBe(8);
  });

  it("every logo line has the same width, whatever the terminal width", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 300 }), (w) => {
        const l = logo(w);
        for (const row of l.cells) expect(row.length).toBe(l.width);
      }),
    );
  });

  it("colours only the hyphen with the accent", () => {
    const b = wordmarkBitmap("pi-crstian");
    const colours = new Set(b.flat().filter(Boolean));
    expect(colours).toEqual(new Set([COLORS.text, COLORS.violet]));
  });

  it("rejects characters the font does not have", () => {
    expect(() => wordmarkBitmap("pi!")).toThrow();
  });

  it("renders truecolor ANSI without dangling colour", () => {
    for (const line of toAnsi(logo(120).cells, 2)) expect(line.endsWith("\x1b[39m")).toBe(true);
  });
});

describe("header", () => {
  it("shows the model, every provider with its source, guards, timebox and the menu", () => {
    const plain = renderHeader(120, info).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    for (const s of ["pi-crstian 0.1.0", "pi 1.8.0", "acme/deepseek-v4-flash", "acme 16", "delta 19 (cache)", "beta 0 (down)", "guards on", "timebox 45m", "/switch", "/models", "/timebox", "/guards"]) {
      expect(plain).toContain(s);
    }
  });

  it("never draws a line wider than the terminal", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 20, max: 250 }), fc.boolean(), fc.option(fc.string({ maxLength: 80 }), { nil: undefined }), (w, guards, model) => {
        for (const line of renderHeader(w, { ...info, guardsEnabled: guards, model })) expect(visibleLength(line)).toBeLessThanOrEqual(w);
      }),
    );
  });

  it("lists the active model's provider first and keeps the rest in config order", () => {
    const ids = (m?: string) => orderProviders(info.providers, m).map((p) => p.id);
    expect(ids("beta/glm5.3")).toEqual(["beta", "acme", "delta"]);
    expect(ids("delta/x")).toEqual(["delta", "acme", "beta"]);
    expect(ids(undefined)).toEqual(["acme", "delta", "beta"]);
  });

  it("fitLine keeps text that fits and cuts the rest with an ellipsis", () => {
    expect(fitLine("\x1b[31mhello\x1b[39m", 10)).toBe("\x1b[31mhello\x1b[39m");
    const cut = fitLine("\x1b[31mhello world\x1b[39m", 6);
    expect(visibleLength(cut)).toBe(6);
    expect(cut.replace(/\x1b\[[0-9;]*m/g, "")).toBe("hello…");
  });
});
