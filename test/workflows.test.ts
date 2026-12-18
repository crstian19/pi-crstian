import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Supply-chain guard for CI: every action is pinned to a full commit SHA and
// every workflow states its token permissions instead of inheriting the default.
const dir = join(import.meta.dirname, "..", ".github", "workflows");
const workflows = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));

describe("GitHub workflows", () => {
  it("finds the workflows", () => {
    expect(workflows).toContain("ci.yml");
    expect(workflows).toContain("release-please.yml");
  });

  for (const file of workflows) {
    const text = readFileSync(join(dir, file), "utf8");

    it(`${file}: pins every action to a commit SHA`, () => {
      const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
      const unpinned = uses.filter((u) => !u.startsWith("./") && !/@[0-9a-f]{40}$/.test(u));
      expect(unpinned).toEqual([]);
    });

    it(`${file}: declares top-level permissions`, () => {
      expect(text).toMatch(/^permissions:/m);
    });
  }
});
