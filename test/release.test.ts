import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The README's install command pins a release tag. release-please rewrites it on
// every release (generic extra-file, block markers), so it never points at an old one.
const root = join(import.meta.dirname, "..");
const read = (f: string) => readFileSync(join(root, f), "utf8");
const version = (JSON.parse(read("package.json")) as { version: string }).version;

describe("README release pin", () => {
  const readme = read("README.md");

  it("pins the current package version", () => {
    const pins = [...readme.matchAll(/pi-crstian@v(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
    expect(pins.length).toBeGreaterThan(0);
    expect(new Set(pins)).toEqual(new Set([version]));
  });

  it("keeps every pin inside a release-please version block", () => {
    const block = /x-release-please-start-version[\s\S]*?x-release-please-end/g;
    const outside = readme.replace(block, "");
    expect(outside).not.toMatch(/pi-crstian@v\d/);
  });

  it("is listed as a generic extra-file in the release-please config", () => {
    const config = JSON.parse(read("release-please-config.json")) as {
      packages: Record<string, { "extra-files"?: Array<string | { type: string; path: string }> }>;
    };
    expect(config.packages["."]["extra-files"]).toContainEqual({ type: "generic", path: "README.md" });
  });
});
