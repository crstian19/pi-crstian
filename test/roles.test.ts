import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { visibleLength } from "../extensions/brand/header.ts";
import { switchCompletions } from "../extensions/roles/completions.ts";
import { PickerState, pickerComponent, renderPicker } from "../extensions/roles/picker.ts";
import {
  filterModels,
  firstRoleModel,
  loadRoles,
  matchScore,
  modelDetail,
  type ModelRef,
  modelKey,
  readRoles,
  resolveSelector,
  roleOf,
  rolesFromOmpConfig,
  sanitizeRoles,
  splitLevel,
  writePiDefault,
} from "../extensions/roles/roles.ts";

const MODELS: ModelRef[] = [
  { provider: "acme", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", reasoning: true },
  { provider: "acme", id: "glm5.3-flash", name: "GLM 5.3 Flash", reasoning: true },
  { provider: "acme", id: "kimi-k3.1-pro", reasoning: true },
  { provider: "acme", id: "glm5.3" },
  { provider: "delta", id: "glm5.3-flash" },
  { provider: "beta", id: "qwen3.6" },
];

// The user's real omp config (2026-12-17).
const OMP_CONFIG = `
setupVersion: 3
modelRoles:
  vision: acme/deepseek-v4-flash:auto
  plan: acme/kimi-k3.1-pro:auto
  commit: acme/qwen3.6:auto
  smol: acme/glm5.3-flash:auto
  slow: acme/kimi-k3.1-pro:auto
  tiny: acme/qwen3.6:auto
  advisor: delta/deepseek-v4-flash:high
  default: acme/deepseek-v4-flash
defaultThinkingLevel: auto
`;

describe("splitLevel", () => {
  it.each([
    ["glm:high", { base: "glm", level: "high" }],
    ["acme/glm5.3-flash:low", { base: "acme/glm5.3-flash", level: "low" }],
    ["acme/x:auto", { base: "acme/x" }],
    ["@smol", { base: "@smol" }],
    ["weird:thing", { base: "weird:thing" }],
  ])("%s", (input, expected) => {
    expect(splitLevel(input)).toEqual(expected);
  });
});

describe("fuzzy matching", () => {
  it("finds models by a fragment, ranking exact and prefix matches first", () => {
    expect(filterModels("glm", MODELS).map(modelKey)).toEqual(["acme/glm5.3", "acme/glm5.3-flash", "delta/glm5.3-flash"]); // same id on two providers: provider/id order
    expect(filterModels("kimi pro", MODELS).map(modelKey)).toEqual(["acme/kimi-k3.1-pro"]);
    expect(filterModels("delta/glm", MODELS).map(modelKey)).toEqual(["delta/glm5.3-flash"]);
    expect(filterModels("zzz", MODELS)).toEqual([]);
  });

  it("prefers a provider on near ties, never over an exact match (regression: 'kimi' picked delta over acme)", () => {
    const withDelta = [...MODELS, { provider: "delta", id: "kimi-k3.1-pro" }];
    expect(modelKey(filterModels("kimi", withDelta)[0])).toBe("acme/kimi-k3.1-pro"); // no preference: provider/id order
    expect(modelKey(filterModels("kimi", withDelta, "delta")[0])).toBe("delta/kimi-k3.1-pro");
    expect(modelKey(filterModels("kimi", withDelta, "acme")[0])).toBe("acme/kimi-k3.1-pro");
    expect(modelKey(filterModels("delta/kimi-k3.1-pro", withDelta, "acme")[0])).toBe("delta/kimi-k3.1-pro");
    expect(modelKey(filterModels("glm5.3", MODELS, "delta")[0])).toBe("acme/glm5.3"); // exact id beats preference
    expect(modelKey(resolveSelector("kimi", withDelta, {}, "acme").model!)).toBe("acme/kimi-k3.1-pro");
  });

  it("still matches very long ids by subsequence and keeps tiers apart (regression)", () => {
    const long = { provider: "hf", id: `org/${"x".repeat(250)}-instruct-gguf` };
    const short = { provider: "p", id: "instruct" };
    expect(filterModels("orginstruct", [long])).toEqual([long]);
    // a prefix match on a long id still beats a substring match on a short one
    const prefixLong = { provider: "p", id: `inst${"y".repeat(300)}` };
    const substringShort = { provider: "p", id: "zinst" };
    expect(filterModels("inst", [substringShort, prefixLong])[0]).toBe(prefixLong);
    expect(filterModels("instruct", [long, short])[0]).toBe(short);
  });

  it("matches the display name too", () => {
    expect(filterModels("deepseek v4", MODELS).map((m) => m.id)).toContain("deepseek-v4-flash");
  });

  it("the exact provider/id always ranks first and only matching models come back", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...MODELS), fc.string({ maxLength: 6 }), (m, noise) => {
        expect(filterModels(modelKey(m), MODELS)[0]).toBe(m);
        const hits = filterModels(noise, MODELS);
        for (const h of hits) expect(matchScore(noise, h)).toBeGreaterThan(0);
        expect(hits.length).toBeLessThanOrEqual(MODELS.length);
      }),
    );
  });
});

describe("resolveSelector", () => {
  const roles = rolesFromOmpConfig(OMP_CONFIG);

  it.each([
    ["@smol", "acme/glm5.3-flash", undefined],
    ["@slow:high", "acme/kimi-k3.1-pro", "high"],
    ["acme/glm5.3", "acme/glm5.3", undefined],
    ["glm:low", "acme/glm5.3", "low"],
    ["kimi", "acme/kimi-k3.1-pro", undefined],
  ])("%s → %s", (selector, key, level) => {
    const r = resolveSelector(selector, MODELS, roles);
    expect(r.model && modelKey(r.model)).toBe(key);
    expect(r.level).toBe(level);
  });

  it.each([
    ["@task", "has no model"],
    ["@tiny", "not available"], // omp points it at acme/qwen3.6, which this model list lacks
    ["nothing-like-this", "no model matches"],
    ["", "empty"],
  ])("explains why %j fails", (selector, message) => {
    expect(resolveSelector(selector, MODELS, roles).error).toContain(message);
  });

  it("any listed model resolves to itself by provider/id", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...MODELS), fc.constantFrom("", ":high", ":off"), (m, level) => {
        expect(resolveSelector(`${modelKey(m)}${level}`, MODELS, {}).model).toBe(m);
      }),
    );
  });
});

describe("roles", () => {
  it("imports omp's roles, dropping the ones pi has no use for", () => {
    const roles = rolesFromOmpConfig(OMP_CONFIG);
    expect(Object.keys(roles).sort()).toEqual(["commit", "default", "plan", "slow", "smol", "tiny", "vision"]);
    expect(roles.advisor).toBeUndefined();
  });

  it("sanitize keeps known roles with a provider/id value only", () => {
    expect(sanitizeRoles({ smol: "acme/x", bogus: "acme/y", slow: "no-slash", plan: 3, task: " p/m:high ", tiny: "p/t:auto" })).toEqual({
      smol: "acme/x",
      task: "p/m:high",
      tiny: "p/t",
    });
    expect(sanitizeRoles(null)).toEqual({});
  });

  it("roleOf tags the model with its first role, firstRoleModel skips unavailable ones", () => {
    const roles = rolesFromOmpConfig(OMP_CONFIG);
    expect(roleOf({ provider: "acme", id: "deepseek-v4-flash" }, roles)?.tag).toBe("DEFAULT");
    expect(roleOf({ provider: "acme", id: "kimi-k3.1-pro" }, roles)?.tag).toBe("SLOW");
    expect(roleOf({ provider: "acme", id: "glm5.3" }, roles)).toBeUndefined();
    expect(firstRoleModel(["tiny", "smol"], MODELS, roles)?.id).toBe("glm5.3-flash");
  });

  it("loads from omp the first time, then from roles.json only", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-roles-"));
    const omp = join(dir, "config.yml");
    const path = join(dir, "roles.json");
    writeFileSync(omp, OMP_CONFIG);
    expect(loadRoles(path, omp).roles.smol).toBe("acme/glm5.3-flash"); // omp's ":auto" means nothing in pi
    expect(readRoles(path)).toMatchObject({ status: "ok", roles: { smol: "acme/glm5.3-flash" } });
    writeFileSync(omp, "modelRoles:\n  smol: acme/other\n");
    expect(loadRoles(path, omp).roles.smol).toBe("acme/glm5.3-flash"); // roles.json wins once it exists
  });

  it("starts empty without omp", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-roles-"));
    expect(loadRoles(join(dir, "roles.json"), join(dir, "missing.yml"))).toEqual({ roles: {} });
  });

  it("never overwrites a roles.json it cannot parse (regression: a trailing comma lost every role)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-roles-"));
    const path = join(dir, "roles.json");
    const broken = '{ "smol": "acme/x", }';
    writeFileSync(path, broken);
    const r = loadRoles(path, join(dir, "missing.yml"));
    expect(r.roles).toEqual({});
    expect(r.warning).toContain("cannot read");
    expect(readFileSync(path, "utf8")).toBe(broken);
  });

  it("loads even when the config folder cannot be written (regression: the extension failed to load)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-roles-"));
    const notADir = join(dir, "file");
    writeFileSync(notADir, "x");
    const omp = join(dir, "config.yml");
    writeFileSync(omp, OMP_CONFIG);
    const r = loadRoles(join(notADir, "roles.json"), omp); // mkdir fails with ENOTDIR
    expect(r.roles.smol).toBe("acme/glm5.3-flash");
    expect(r.warning).toContain("this session only");
  });

  it("writePiDefault drops a thinking level left from the previous default (regression)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-settings-"));
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ defaultProvider: "acme", defaultModel: "kimi", defaultThinkingLevel: "xhigh" }));
    writePiDefault(path, "acme", "glm");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ defaultProvider: "acme", defaultModel: "glm" });
  });

  it("writePiDefault sets the default model and keeps every other setting", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-crstian-settings-"));
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ theme: "dark", quietStartup: "header", packages: ["x"], defaultProvider: "beta" }));
    writePiDefault(path, "acme", "glm5.3-flash", "high");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      theme: "dark",
      quietStartup: "header",
      packages: ["x"],
      defaultProvider: "acme",
      defaultModel: "glm5.3-flash",
      defaultThinkingLevel: "high",
    });
  });
});

describe("/switch completions", () => {
  const roles = { default: "acme/a", smol: "acme/b", slow: "acme/c" };

  it("suggests nothing until @ is typed (regression: Enter on '/switch' picked @default)", () => {
    expect(switchCompletions("", roles)).toBeNull();
    expect(switchCompletions("glm", roles)).toBeNull();
  });

  it("suggests assigned roles matching what follows @", () => {
    expect(switchCompletions("@", roles)?.map((c) => c.value)).toEqual(["@default", "@smol", "@slow"]);
    expect(switchCompletions("@s", roles)?.map((c) => c.value)).toEqual(["@smol", "@slow"]);
    expect(switchCompletions("@task", roles)).toBeNull();
  });
});

describe("picker", () => {
  const items = MODELS.map((m) => ({ value: modelKey(m), label: modelKey(m) }));
  const filter = (q: string, all: readonly { value: string; label: string }[]) => {
    const order = filterModels(q, MODELS).map(modelKey);
    return all.filter((i) => order.includes(i.value)).sort((a, b) => order.indexOf(a.value) - order.indexOf(b.value));
  };

  it("filters as you type, restores on backspace, wraps with the arrows", () => {
    const s = new PickerState(items, filter, "acme/glm5.3");
    expect(s.current()?.value).toBe("acme/glm5.3"); // starts on the current model
    s.type("k");
    s.type("i");
    expect(s.current()?.value).toBe("acme/kimi-k3.1-pro"); // best match first, selected
    expect(s.visible.length).toBeLessThan(MODELS.length);
    s.backspace();
    s.backspace();
    expect(s.visible).toHaveLength(MODELS.length);
    s.move(-1);
    expect(s.current()?.value).toBe(items.at(-1)?.value);
    s.move(1);
    expect(s.current()?.value).toBe(items[0].value);
  });

  it("Enter on 'no match' keeps the picker open; only esc cancels (regression: it closed the hub)", () => {
    const s = new PickerState(items, filter);
    const done = vi.fn();
    const c = pickerComponent("Pick", s, done, () => {});
    for (const ch of "zzzz") c.handleInput(ch);
    c.handleInput("\r");
    expect(done).not.toHaveBeenCalled();
    c.handleInput("\x1b");
    expect(done).toHaveBeenCalledWith(undefined);
  });

  it("an empty result picks nothing", () => {
    const s = new PickerState(items, filter);
    s.type("zzzz");
    expect(s.current()).toBeUndefined();
    s.move(1);
    expect(s.current()).toBeUndefined();
  });

  it("never draws wider than the terminal and always shows the selected row", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ value: `p/model-${i}`, label: `p/model-${i}`, detail: "x".repeat(i), tags: ["SMOL"] }));
    await fc.assert(
      fc.property(fc.integer({ min: 12, max: 200 }), fc.nat(120), (w, moves) => {
        const s = new PickerState(many, (q, all) => all.filter((i) => i.value.includes(q)));
        s.move(moves);
        const lines = renderPicker(w, "Pick", s, "hint");
        for (const l of lines) expect(visibleLength(l)).toBeLessThanOrEqual(w);
        expect(lines.some((l) => l.includes("→"))).toBe(true);
      }),
    );
  });
});

describe("modelDetail", () => {
  const m = { provider: "acme", id: "glm5.4", name: "GLM 5.4", reasoning: true, contextWindow: 200_000 };
  it("puts the origin first and leaves the name alone", () => {
    expect(modelDetail(m, "corp")).toMatch(/^via corp · GLM 5\.4 · .+ ctx · thinking$/);
  });
  it("says nothing about the origin when it is unknown", () => {
    expect(modelDetail(m)).toMatch(/^GLM 5\.4 · /);
  });
});
