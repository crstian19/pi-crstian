import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cleanTitle, fallbackTitle, MAX_TITLE, titlePrompt } from "../extensions/title/title.ts";

describe("fallbackTitle", () => {
  it.each([
    ["arregla el login de wishlist", "Arregla el login de wishlist"],
    ["  \n\nadd a dark mode toggle to the settings page please, it should persist", "Add a dark mode toggle to the settings"],
    ["/skill review the diff", "Review the diff"],
    ["```go\nfunc main() {}\n```\nwhy does this panic?", "Why does this panic"],
    ["# Plan\n- step one", "Plan"],
    ["fix `parseDuration` for **1h**", "Fix parseDuration for 1h"],
  ])("%j → %j", (prompt, title) => {
    expect(fallbackTitle(prompt)).toBe(title);
  });

  it.each(["", "   ", "```\ncode only\n```", "!!! ???", "\x1b]0;\x07"])("has nothing to show for %j", (prompt) => {
    expect(fallbackTitle(prompt)).toBeUndefined();
  });
});

describe("cleanTitle", () => {
  it.each([
    ["Fix pi titles in herdr", "Fix pi titles in herdr"],
    ['"Fix pi titles in herdr."', "Fix pi titles in herdr"],
    ["Title: Session titles for pi", "Session titles for pi"],
    ["**Título:** Títulos de sesión en pi", "Títulos de sesión en pi"],
    ["<think>the user wants…</think>\n\nArreglar títulos de pi", "Arreglar títulos de pi"],
    ["\n\n« arreglar títulos »\nsecond line", "Arreglar títulos"],
  ])("%j → %j", (raw, title) => {
    expect(cleanTitle(raw)).toBe(title);
  });

  it.each(["", "\n\n", '""', "<think>never closed", "..."])("rejects %j", (raw) => {
    expect(cleanTitle(raw)).toBeUndefined();
  });
});

describe("titles from any input", () => {
  // Bias towards the shapes that break terminal titles: escapes, BEL, newlines, long words.
  const nasty = fc.oneof(
    fc.string({ maxLength: 300 }),
    fc.array(fc.constantFrom("\x1b", "\x07", "\x9c", "\n", " ", "`", '"', "a", "ñ", "Z", "9", "x".repeat(80), "/cmd "), { maxLength: 40 }).map((p) => p.join("")),
  );

  it("are short, single-line and free of control characters", () => {
    fc.assert(
      fc.property(nasty, (input) => {
        for (const t of [fallbackTitle(input), cleanTitle(input)]) {
          if (t === undefined) continue;
          expect(t.length).toBeLessThanOrEqual(MAX_TITLE);
          expect(t).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
          expect(t).toBe(t.trim());
          expect(t).toMatch(/[\p{L}\p{N}]/u);
        }
      }),
    );
  });
});

describe("titlePrompt", () => {
  it("keeps the request inside its tags and bounded", () => {
    const p = titlePrompt("a".repeat(10_000));
    expect(p).toContain("<request>\n");
    expect(p.length).toBeLessThan(4_600);
  });
});
