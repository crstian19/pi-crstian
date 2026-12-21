import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The package is meant for anyone: what ships (code, examples, docs, scripts)
// must not name the maintainer's own providers, gateways or hosts. Those names
// live outside the repo, one per line, in ~/.config/pi-crstian/private-terms.txt
// (or $PI_CRSTIAN_PRIVATE_TERMS), so this file does not leak them either.
// Without that file (CI, other people) the scan is skipped.
const root = join(import.meta.dirname, "..");
const SHIPPED = ["extensions", "examples", "scripts", "test", ".github", "README.md", "package.json", "LICENSE", "CHANGELOG.md"];
const termsFile = process.env.PI_CRSTIAN_PRIVATE_TERMS ?? join(homedir(), ".config", "pi-crstian", "private-terms.txt");

export function readTerms(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

export function findTerms(text: string, terms: readonly string[], name = "text"): string[] {
  if (terms.length === 0) return [];
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\w-])(?:${escaped.join("|")})(?![\\w-])`, "i");
  return text.split("\n").flatMap((line, i) => (pattern.test(line) ? [`${name}:${i + 1}: ${line.trim()}`] : []));
}

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

describe("private-term scan", () => {
  it("reads one term per line, ignoring comments and blanks", () => {
    expect(readTerms("# mine\nacme\n\n  beta.example  # gateway\n")).toEqual(["acme", "beta.example"]);
  });

  it("matches whole words, case-insensitively, and escapes regex characters", () => {
    const text = "uses ACME here\nacmecorp is fine\nbeta.example/v1\nbetaXexample\nacme-two is not acme";
    expect(findTerms(text, ["acme", "beta.example"])).toEqual(["text:1: uses ACME here", "text:3: beta.example/v1", "text:5: acme-two is not acme"]);
    expect(findTerms(text, [])).toEqual([]);
  });
});

describe.skipIf(!existsSync(termsFile))("shipped files stay generic", () => {
  const terms = existsSync(termsFile) ? readTerms(readFileSync(termsFile, "utf8")) : [];
  const all = SHIPPED.filter((p) => existsSync(join(root, p)))
    .flatMap((p) => files(join(root, p)))
    .filter((f) => !/\.(png|jpe?g|gif|ico)$/i.test(f));

  it("has terms to look for", () => {
    expect(terms.length).toBeGreaterThan(0);
  });

  it("name no private provider, gateway or host", () => {
    const hits = all.flatMap((f) => findTerms(readFileSync(f, "utf8"), terms, relative(root, f)));
    expect(hits).toEqual([]);
  });
});

// No assistant vendor names in what ships, except where the guards must detect
// them (AI credit trailers) and the tests that prove it.
const VENDOR_ALLOWED = new Set(["extensions/guards/rules.ts", "test/guards.test.ts", "test/generic.test.ts"]);

describe("assistant vendor names", () => {
  it("appear only in the git guards and their tests", () => {
    const hits = SHIPPED.filter((p) => existsSync(join(root, p)))
      .flatMap((p) => files(join(root, p)))
      .filter((f) => !VENDOR_ALLOWED.has(relative(root, f)))
      .flatMap((f) => findTerms(readFileSync(f, "utf8"), ["claude", "anthropic"], relative(root, f)));
    expect(hits).toEqual([]);
  });

  it("are caught by the scan", () => {
    expect(findTerms("see github.com/anthropics/x\nby Claude", ["claude", "anthropic"])).toEqual(["text:2: by Claude"]);
  });
});
