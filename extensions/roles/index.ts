import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { shared } from "../shared/state.ts";
import { type PickerItem, PickerState, pickerComponent } from "./picker.ts";
import { switchCompletions } from "./completions.ts";
import {
  filterModels,
  loadRoles,
  readRoles,
  modelDetail,
  type ModelRef,
  modelKey,
  ROLES,
  type RoleMap,
  resolveSelector,
  splitLevel,
  THINKING_LEVELS,
  type ThinkingLevel,
  writePiDefault,
  writeRoles,
} from "./roles.ts";

type Model = ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>[number];

const CLEAR = "\u0000clear";
const KEEP_LEVEL = "\u0000keep";

/**
 * Model roles and switching, after omp:
 * - `/models`: assign a model (and thinking level) to each role; Default is also pi's default model.
 * - `/switch [selector]`: change the model for this session only; `@role`, `provider/id`,
 *   a fuzzy name, each with an optional `:level`. No argument opens a filterable picker.
 * - `--role <id>`: start with a role's model (`pi --role task` for sub-agents).
 */
export default function roles(pi: ExtensionAPI): void {
  const loaded = loadRoles();
  let assigned: RoleMap = loaded.roles;
  shared().roles = () => assigned;
  /** Picks up changes saved by other pi sessions; keeps the in-memory map when the file is missing or broken. */
  const refresh = () => {
    const r = readRoles();
    if (r.status === "ok") assigned = r.roles;
  };

  pi.registerFlag("role", { type: "string", description: "Start with the model of a role set in /models, e.g. --role smol" });

  /** Available models, `prefer` (default: the active model's provider) first, then pi's order. */
  const models = (ctx: ExtensionContext, prefer = ctx.model?.provider): Model[] => {
    const list = ctx.modelRegistry.getAvailable() as Model[];
    return [...list.filter((m) => m.provider === prefer), ...list.filter((m) => m.provider !== prefer)];
  };
  const tagsFor = (m: ModelRef) => ROLES.filter((r) => assigned[r.id] && splitLevel(assigned[r.id]).base === modelKey(m)).map((r) => r.tag);
  const modelItems = (list: Model[]): PickerItem[] =>
    list.map((m) => ({
      value: modelKey(m),
      label: modelKey(m),
      detail: modelDetail(m, shared().origins?.get(m.provider)?.get(m.id)),
      tags: tagsFor(m),
    }));
  const byQuery = (list: Model[], prefer?: string) => (query: string, items: readonly PickerItem[]) => {
    const order = filterModels(query, list, prefer).map(modelKey);
    const rank = new Map(order.map((k, i) => [k, i]));
    return items.filter((i) => rank.has(i.value)).sort((a, b) => (rank.get(a.value) ?? 0) - (rank.get(b.value) ?? 0));
  };

  const pick = (ctx: ExtensionContext, title: string, items: PickerItem[], filter: (q: string, items: readonly PickerItem[]) => PickerItem[], initial?: string) =>
    ctx.ui.custom<string | undefined>((tui, _theme, _kb, done) => pickerComponent(title, new PickerState(items, filter, initial), done, () => tui.requestRender()));

  const plainFilter = (q: string, items: readonly PickerItem[]) => items.filter((i) => `${i.label} ${i.detail ?? ""}`.toLowerCase().includes(q.toLowerCase()));

  const apply = async (ctx: ExtensionContext, model: Model, level?: ThinkingLevel): Promise<boolean> => {
    const ok = await pi.setModel(model);
    if (!ok) {
      ctx.ui.notify(`No credentials for ${model.provider}`, "error");
      return false;
    }
    if (level) pi.setThinkingLevel(level);
    return true;
  };

  // --- /switch: this session only -------------------------------------------------
  pi.registerCommand("switch", {
    description: "Switch model for this session: /switch, /switch @smol, /switch glm:high",
    // Roles are suggested only once "@" is typed: with an empty prefix, Enter must
    // open the picker, not accept the first suggestion.
    getArgumentCompletions: (prefix) => switchCompletions(prefix, assigned),
    handler: async (args, ctx) => {
      const list = models(ctx);
      const selector = args.trim();
      if (!selector) {
        const current = ctx.model ? modelKey(ctx.model) : undefined;
        const value = await pick(ctx, "Switch model (this session)", modelItems(list), byQuery(list, ctx.model?.provider), current);
        const model = value ? list.find((m) => modelKey(m) === value) : undefined;
        if (model && (await apply(ctx, model))) ctx.ui.notify(`Session model: ${modelKey(model)}`, "info");
        return;
      }
      const r = resolveSelector(selector, list, assigned, ctx.model?.provider);
      if (!r.model) return ctx.ui.notify(r.error ?? `Unknown model: ${selector}`, "error");
      if (await apply(ctx, r.model, r.level)) ctx.ui.notify(`Session model: ${modelKey(r.model)}${r.level ? `:${r.level}` : ""}`, "info");
    },
  });

  // --- /models: roles hub ---------------------------------------------------------
  const roleItems = (list: Model[]): PickerItem[] =>
    ROLES.map((r) => {
      const value = assigned[r.id];
      const available = value ? list.some((m) => modelKey(m) === splitLevel(value).base) : false;
      return {
        value: r.id,
        label: `${r.name.padEnd(9)} ${value ?? "—"}`,
        detail: value && !available ? "not available" : r.description,
        tags: [r.tag],
      };
    });

  const assign = async (ctx: ExtensionCommandContext, roleId: string): Promise<void> => {
    const role = ROLES.find((r) => r.id === roleId);
    if (!role) return;
    const current = assigned[roleId] ? splitLevel(assigned[roleId]).base : undefined;
    // The role's current provider first (else the active one): changing an openrouter role starts among openrouter models.
    const prefer = current?.split("/")[0] ?? ctx.model?.provider;
    const list = models(ctx, prefer);
    const items = [...modelItems(list)];
    if (assigned[roleId] && roleId !== "default") items.unshift({ value: CLEAR, label: "(clear this role)" });
    const value = await pick(ctx, `${role.name} (${role.tag}): ${role.description}`, items, (q, all) => [...all.filter((i) => i.value === CLEAR), ...byQuery(list, prefer)(q, all)], current);
    if (!value) return;
    if (value === CLEAR) {
      refresh();
      const { [roleId]: _gone, ...rest } = assigned;
      assigned = rest;
      writeRoles(assigned);
      return ctx.ui.notify(`${role.name} cleared`, "info");
    }
    const model = list.find((m) => modelKey(m) === value);
    if (!model) return;

    let level: ThinkingLevel | undefined;
    if (model.reasoning) {
      const levels: PickerItem[] = [{ value: KEEP_LEVEL, label: "model default" }, ...THINKING_LEVELS.map((l) => ({ value: l, label: l }))];
      const chosen = await pick(ctx, `Thinking level for ${role.name}`, levels, plainFilter, splitLevel(assigned[roleId] ?? "").level ?? KEEP_LEVEL);
      if (!chosen) return;
      if (chosen !== KEEP_LEVEL) level = chosen as ThinkingLevel;
    }

    // Default must be usable before it is saved anywhere (no credentials → nothing written).
    if (roleId === "default" && !(await apply(ctx, model, level))) return;
    refresh(); // merge into what other sessions may have saved meanwhile
    assigned = { ...assigned, [roleId]: level ? `${value}:${level}` : value };
    writeRoles(assigned);
    if (roleId === "default") writePiDefault(join(getAgentDir(), "settings.json"), model.provider, model.id, level);
    ctx.ui.notify(`${role.name} → ${assigned[roleId]}`, "info");
  };

  pi.registerCommand("models", {
    description: "Model roles: default, fast, thinking, architect, vision, commit, tiny, subtask",
    handler: async (_args, ctx) => {
      // Stay in the hub until esc, like omp's.
      for (;;) {
        refresh();
        const roleId = await pick(ctx, "Model roles  (enter: change · esc: close)", roleItems(models(ctx)), plainFilter);
        if (!roleId) return;
        await assign(ctx, roleId);
      }
    },
  });

  // --- --role at startup ----------------------------------------------------------
  // Applied once: /new, resume and fork must keep whatever the user switched to.
  let roleApplied = false;
  pi.on("session_start", async (_event, ctx) => {
    if (loaded.warning) ctx.ui.notify(`roles: ${loaded.warning}`, "warning");
    const role = pi.getFlag("role");
    if (roleApplied || typeof role !== "string" || role === "") return;
    roleApplied = true;
    const r = resolveSelector(`@${role.replace(/^@/, "")}`, models(ctx), assigned);
    if (r.model) {
      await apply(ctx, r.model, r.level);
      return;
    }
    const message = `--role ${role}: ${r.error}`;
    if (ctx.hasUI) return ctx.ui.notify(message, "error");
    // Headless sub-agent: stop loudly instead of running (and paying for) the default model.
    process.stderr.write(`pi-crstian: ${message}\n`);
    process.exitCode = 2;
    ctx.shutdown();
  });
}
