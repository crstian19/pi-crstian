import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { formatTokens } from "../brand/footer.ts";

/**
 * Model roles, after omp's: a role names what a model is for, and a selector like
 * `@smol` picks whatever model the role points at. Only the roles that make sense
 * outside omp are kept (omp's memory, advisor, widget, image, speech... have no
 * counterpart in pi).
 */
export interface RoleInfo {
  id: string;
  tag: string;
  name: string;
  description: string;
}

export const ROLES: readonly RoleInfo[] = [
  { id: "default", tag: "DEFAULT", name: "Default", description: "new sessions start here (pi's default model)" },
  { id: "smol", tag: "SMOL", name: "Fast", description: "quick, cheap work" },
  { id: "slow", tag: "SLOW", name: "Thinking", description: "hard problems, deep reasoning" },
  { id: "plan", tag: "PLAN", name: "Architect", description: "planning and design" },
  { id: "vision", tag: "VISION", name: "Vision", description: "reading images and screenshots" },
  { id: "commit", tag: "COMMIT", name: "Commit", description: "commit messages and changelogs" },
  { id: "tiny", tag: "TINY", name: "Tiny", description: "session titles and other one-liners" },
  { id: "task", tag: "TASK", name: "Subtask", description: "sub-agents launched with pi --role task" },
];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** role id → "provider/id" or "provider/id:level". */
export type RoleMap = Record<string, string>;

export interface ModelRef {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
}

const TIER = 1000;
/** Score of an exact provider/id or id match: above every other tier, preference included. */
const EXACT = 10 * TIER;

export const modelKey = (m: Pick<ModelRef, "provider" | "id">) => `${m.provider}/${m.id}`;

/** Muted text after a model in the pickers: who serves it, its name when it adds something, size, thinking. */
export function modelDetail(m: ModelRef & { contextWindow: number }, origin?: string): string {
  return [origin ? `via ${origin}` : undefined, m.name && m.name !== m.id ? m.name : undefined, `${formatTokens(m.contextWindow)} ctx`, m.reasoning ? "thinking" : undefined]
    .filter(Boolean)
    .join(" · ");
}

/** Splits a trailing `:level` off a selector when it is a known thinking level. */
export function splitLevel(selector: string): { base: string; level?: ThinkingLevel } {
  const i = selector.lastIndexOf(":");
  if (i <= 0) return { base: selector };
  const level = selector.slice(i + 1).toLowerCase();
  if ((THINKING_LEVELS as readonly string[]).includes(level)) return { base: selector.slice(0, i), level: level as ThinkingLevel };
  // omp writes ":auto"; pi has no automatic level, so it means "no override".
  if (level === "auto") return { base: selector.slice(0, i) };
  return { base: selector };
}

/**
 * How well `query` matches a model: exact id or key > id prefix > substring >
 * every query character in order (subsequence). 0 means no match. Matching is on
 * "provider/id name", lower case, so "glm", "openrouter/glm" and "kimi pro" all work.
 */
export function matchScore(query: string, m: ModelRef): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const id = m.id.toLowerCase();
  const key = modelKey(m).toLowerCase();
  const hay = `${key} ${(m.name ?? "").toLowerCase()}`;
  // Tiers stay apart whatever the id length; within a tier, shorter ids rank higher.
  const tier = (t: number) => t * TIER - Math.min(id.length, TIER - 1);
  if (q === id || q === key) return EXACT;
  if (id.startsWith(q) || key.startsWith(q)) return tier(3);
  const words = q.split(/\s+/);
  if (words.every((w) => hay.includes(w))) return tier(2);
  let at = 0;
  for (const ch of q.replace(/\s+/g, "")) {
    at = hay.indexOf(ch, at);
    if (at < 0) return 0;
    at++;
  }
  return tier(1);
}

/**
 * Bonus for the preferred provider: one and a half tiers, so its substring match
 * beats a prefix match elsewhere whatever the id lengths, and never reaches EXACT.
 */
const PREFERRED_BONUS = TIER + TIER / 2;

/**
 * Models matching `query`, best first. With `preferred`, that provider's models
 * win ties and near ties (the active provider's kimi-k3.1-pro over another provider's for "kimi"),
 * while an exact provider/id or id still comes first.
 */
export function filterModels<M extends ModelRef>(query: string, models: readonly M[], preferred?: string): M[] {
  return models
    .map((m) => {
      const base = matchScore(query, m);
      const s = base === 0 ? 0 : base >= EXACT ? base : base + (m.provider === preferred ? PREFERRED_BONUS : 0);
      return { m, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || modelKey(a.m).localeCompare(modelKey(b.m)))
    .map((x) => x.m);
}

export interface Resolved<M> {
  model?: M;
  level?: ThinkingLevel;
  /** Why nothing was found, for the user. */
  error?: string;
}

/**
 * Resolves `@role`, `provider/id`, or a fuzzy name, each optionally with `:level`
 * (a level on the selector wins over the role's own).
 */
export function resolveSelector<M extends ModelRef>(selector: string, models: readonly M[], roles: RoleMap, preferred?: string): Resolved<M> {
  const { base, level } = splitLevel(selector.trim());
  if (!base) return { error: "empty model selector" };
  if (base.startsWith("@")) {
    const role = base.slice(1);
    const target = roles[role];
    if (!target) return { error: `role @${role} has no model (set it with /models)` };
    const inner = splitLevel(target);
    const model = models.find((m) => modelKey(m) === inner.base);
    if (!model) return { error: `@${role} points at ${inner.base}, which is not available` };
    return { model, level: level ?? inner.level };
  }
  const exact = models.find((m) => modelKey(m) === base);
  if (exact) return { model: exact, level };
  const [best] = filterModels(base, models, preferred);
  return best ? { model: best, level } : { error: `no model matches "${base}"` };
}

/** The model of the first role in `order` that is set and available, e.g. tiny, then smol. */
export function firstRoleModel<M extends ModelRef>(order: readonly string[], models: readonly M[], roles: RoleMap): M | undefined {
  for (const role of order) {
    const r = resolveSelector(`@${role}`, models, roles);
    if (r.model) return r.model;
  }
  return undefined;
}

/** The first role (in ROLES order) whose model is `m`, for the footer tag. */
export function roleOf(m: Pick<ModelRef, "provider" | "id"> | undefined, roles: RoleMap): RoleInfo | undefined {
  if (!m) return undefined;
  const key = modelKey(m);
  return ROLES.find((r) => roles[r.id] !== undefined && splitLevel(roles[r.id]).base === key);
}

export function rolesPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CRSTIAN_ROLES ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pi-crstian", "roles.json");
}

const KNOWN = new Set(ROLES.map((r) => r.id));
const SELECTOR = /^[^\s/]+\/\S+$/;

/** Keeps only known roles with a "provider/id[:level]" value; omp's ":auto" (no pi equivalent) is dropped. */
export function sanitizeRoles(raw: unknown): RoleMap {
  const out: RoleMap = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [role, value] of Object.entries(raw)) {
    if (!KNOWN.has(role) || typeof value !== "string" || !SELECTOR.test(value.trim())) continue;
    const { base, level } = splitLevel(value.trim());
    out[role] = level ? `${base}:${level}` : base;
  }
  return out;
}

/** omp keeps its roles under `modelRoles` in ~/.omp/agent/config.yml. */
export function rolesFromOmpConfig(yamlText: string): RoleMap {
  const doc = parse(yamlText) as { modelRoles?: unknown } | null;
  return sanitizeRoles(doc?.modelRoles);
}

export type ReadResult = { status: "ok"; roles: RoleMap } | { status: "missing" } | { status: "invalid"; error: string };

/** Distinguishes a missing file (first run) from a broken one, which must not be overwritten. */
export function readRoles(path = rolesPath()): ReadResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "invalid", error: (err as Error).message };
  }
  try {
    return { status: "ok", roles: sanitizeRoles(JSON.parse(text)) };
  } catch (err) {
    return { status: "invalid", error: (err as Error).message };
  }
}

export function writeRoles(roles: RoleMap, path = rolesPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(roles, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * Roles from roles.json; the first time, imported from omp's config and saved.
 * Never throws: a broken roles.json is left alone (with a warning) and a failed
 * first save keeps the import in memory, so the extension always loads.
 */
export function loadRoles(path = rolesPath(), ompConfig = join(homedir(), ".omp", "agent", "config.yml")): { roles: RoleMap; warning?: string } {
  const existing = readRoles(path);
  if (existing.status === "ok") return { roles: existing.roles };
  if (existing.status === "invalid") return { roles: {}, warning: `cannot read ${path} (${existing.error}); fix it by hand, roles are empty until then` };
  let imported: RoleMap = {};
  try {
    imported = rolesFromOmpConfig(readFileSync(ompConfig, "utf8"));
  } catch {
    // no omp: start empty
  }
  try {
    writeRoles(imported, path);
  } catch (err) {
    return { roles: imported, warning: `cannot save ${path} (${(err as Error).message}); roles kept for this session only` };
  }
  return { roles: imported };
}

/** Writes pi's default model into its settings.json, keeping every other key. */
export function writePiDefault(settingsPath: string, provider: string, id: string, level?: ThinkingLevel): void {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
  } catch {
    // missing or unreadable: start from an empty object
  }
  settings.defaultProvider = provider;
  settings.defaultModel = id;
  // A level left from the previous default would apply to the new model.
  if (level) settings.defaultThinkingLevel = level;
  else delete settings.defaultThinkingLevel;
  mkdirSync(dirname(settingsPath), { recursive: true });
  const tmp = `${settingsPath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, settingsPath);
}
