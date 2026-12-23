import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isBunManaged, planInstall, planPull, type UpdateState } from "../scripts/update-plan.ts";

const base: UpdateState = { branch: "main", clean: true, behind: 2, ahead: 0 };

describe("planPull", () => {
  it.each([
    ["clean main behind origin → pull", base, { pull: true }],
    ["up to date → nothing", { ...base, behind: 0 }, { pull: false }],
    ["feature branch → leave it", { ...base, branch: "feat/x" }, { pull: false, skipPull: "checkout is on feat/x, not main" }],
    ["uncommitted work → leave it", { ...base, clean: false }, { pull: false, skipPull: "checkout has uncommitted changes" }],
    ["local commits → leave it", { ...base, ahead: 1 }, { pull: false, skipPull: "checkout is 1 commit(s) ahead of origin/main" }],
  ])("%s", (_name, state, expected) => {
    expect(planPull(state)).toEqual(expected);
  });

  it("only pulls when the checkout is main, clean, behind and not ahead", async () => {
    await fc.assert(
      fc.property(fc.constantFrom("main", "feat/x", "HEAD"), fc.boolean(), fc.nat(5), fc.nat(5), (branch, clean, behind, ahead) => {
        const { pull } = planPull({ branch, clean, behind, ahead });
        expect(pull).toBe(branch === "main" && clean && behind > 0 && ahead === 0);
      }),
    );
  });
});

describe("planInstall", () => {
  it.each([
    ["pinned newer than installed", "1.9.0", "1.8.0", { install: "1.9.0" }],
    ["already on the pinned version", "1.8.0", "1.8.0", {}],
    ["pi missing", "1.8.0", undefined, { install: "1.8.0" }],
    ["pinned older (rollback on main) → follow the pin", "1.7.0", "1.8.0", { install: "1.7.0" }],
    ["prerelease pin", "2.0.0-rc.1", "1.8.0", { install: "2.0.0-rc.1" }],
  ])("%s", (_name, pinned, installed, expected) => {
    expect(planInstall(pinned, installed)).toEqual(expected);
  });

  it.each([
    ["newer system pi → only check it", "1.8.0", "1.10.0", { check: "1.10.0" }],
    ["older system pi → only check it", "1.10.0", "1.8.0", { check: "1.8.0" }],
    ["system pi on the pinned version", "1.10.0", "1.10.0", {}],
  ])("pi from a system package: %s", (_name, pinned, installed, expected) => {
    expect(planInstall(pinned, installed, false)).toEqual(expected);
  });

  it("never installs over a pi it does not manage", () => {
    for (const installed of ["0.1.0", "1.8.0", "1.10.0", "99.0.0"]) {
      expect(planInstall("1.9.0", installed, false).install).toBeUndefined();
    }
  });

  it.each([["^1.8.0"], ["~1.8.0"], ["latest"], ["1.8"], [""]])("refuses a range or tag (%j)", (pinned) => {
    const r = planInstall(pinned, "1.8.0");
    expect(r.install).toBeUndefined();
    expect(r.error).toBeDefined();
  });

  it("refuses when nothing is pinned", () => {
    expect(planInstall(undefined, "1.8.0").error).toMatch(/does not pin/);
  });
});

describe("isBunManaged", () => {
  const bun = "/home/alice/.bun";
  it.each([
    ["bun global bin", "/home/alice/.bun/bin/pi", true],
    ["bun global package", "/home/alice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", true],
    ["AUR / pacman", "/opt/pi-coding-agent/pi", false],
    ["/usr/bin", "/usr/bin/pi", false],
    ["Homebrew", "/opt/homebrew/bin/pi", false],
    ["npm global", "/home/alice/.npm-global/bin/pi", false],
    ["sibling dir with the same prefix", "/home/alice/.bun-old/bin/pi", false],
    ["pi missing", undefined, true],
  ])("%s", (_name, path, expected) => {
    expect(isBunManaged(path, bun)).toBe(expected);
  });

  it("accepts a trailing slash on the bun dir", () => {
    expect(isBunManaged("/home/alice/.bun/bin/pi", "/home/alice/.bun/")).toBe(true);
  });
});
