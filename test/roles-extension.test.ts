import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import roles from "../extensions/roles/index.ts";
import { shared } from "../extensions/shared/state.ts";

type Handler = (args: string, ctx: unknown) => Promise<unknown>;
type On = (e: unknown, ctx: unknown) => Promise<unknown>;

const MODELS = [
  { provider: "acme", id: "a", name: "A", reasoning: false, contextWindow: 1000 },
  { provider: "acme", id: "b", name: "B", reasoning: false, contextWindow: 1000 },
  { provider: "corp", id: "c", name: "C", reasoning: false, contextWindow: 1000 },
];

let dir: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-crstian-roles-ext-"));
  process.env.PI_CRSTIAN_ROLES = join(dir, "roles.json");
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  process.exitCode = undefined;
});
afterEach(() => {
  process.env = { ...saved };
  process.exitCode = undefined;
  shared().roles = undefined;
});

function load(opts: { flag?: string; credentials?: boolean } = {}) {
  const commands = new Map<string, Handler>();
  const on = new Map<string, On[]>();
  const setModel = vi.fn(async () => opts.credentials ?? true);
  const pi = {
    registerFlag: () => {},
    getFlag: (name: string) => (name === "role" ? opts.flag : undefined),
    registerCommand: (name: string, c: { handler: Handler }) => commands.set(name, c.handler),
    on: (ev: string, h: On) => on.set(ev, [...(on.get(ev) ?? []), h]),
    setModel,
    setThinkingLevel: vi.fn(),
  };
  roles(pi as never);
  const ctx = (answers: (string | undefined)[] = [], hasUI = true) => ({
    hasUI,
    model: MODELS[0],
    modelRegistry: { getAvailable: () => MODELS },
    ui: { notify: vi.fn(), custom: vi.fn(async () => answers.shift()) },
    shutdown: vi.fn(),
  });
  const start = async (c: ReturnType<typeof ctx>) => {
    for (const h of on.get("session_start") ?? []) await h({}, c);
  };
  return { commands, setModel, ctx, start };
}

const writeRoles = (r: Record<string, string>) => writeFileSync(join(dir, "roles.json"), JSON.stringify(r));
const readRolesFile = () => JSON.parse(readFileSync(join(dir, "roles.json"), "utf8"));

describe("roles extension", () => {
  it("applies --role once: /new keeps what the user switched to (regression)", async () => {
    writeRoles({ smol: "acme/b" });
    const ext = load({ flag: "smol" });
    const c = ext.ctx();
    await ext.start(c);
    await ext.start(c); // /new, resume, fork
    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(ext.setModel).toHaveBeenCalledWith(MODELS[1]);
  });

  it("stops a headless sub-agent whose --role cannot be resolved (regression: ran on the default model)", async () => {
    writeRoles({});
    const ext = load({ flag: "task" });
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const c = ext.ctx([], false);
    await ext.start(c);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("--role task"));
    expect(process.exitCode).toBe(2);
    expect(c.shutdown).toHaveBeenCalled();
    expect(ext.setModel).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("only notifies when there is a UI", async () => {
    writeRoles({});
    const ext = load({ flag: "task" });
    const c = ext.ctx([], true);
    await ext.start(c);
    expect(c.ui.notify).toHaveBeenCalledWith(expect.stringContaining("--role task"), "error");
    expect(c.shutdown).not.toHaveBeenCalled();
  });

  it("does not save Default when pi cannot use the model (regression: settings pointed at an unusable model)", async () => {
    writeRoles({ default: "acme/a" });
    const ext = load({ credentials: false });
    const c = ext.ctx(["default", "corp/c", undefined]); // hub → Default → model c → close
    await ext.commands.get("models")!("", c);
    expect(readRolesFile()).toEqual({ default: "acme/a" });
    expect(() => readFileSync(join(dir, "agent", "settings.json"))).toThrow();
    expect(c.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Default →"), "info");
  });

  it("saves Default to roles.json and pi's settings when it works", async () => {
    writeRoles({});
    const ext = load();
    await ext.commands.get("models")!("", ext.ctx(["default", "acme/b", undefined]));
    expect(readRolesFile()).toEqual({ default: "acme/b" });
    expect(JSON.parse(readFileSync(join(dir, "agent", "settings.json"), "utf8"))).toMatchObject({ defaultProvider: "acme", defaultModel: "b" });
  });

  it("keeps changes another session saved meanwhile (regression: /models wrote back a stale copy)", async () => {
    writeRoles({ smol: "acme/a" });
    const ext = load();
    writeRoles({ smol: "acme/a", slow: "corp/c" }); // another pi saved a role after this one loaded
    await ext.commands.get("models")!("", ext.ctx(["plan", "acme/b", undefined]));
    expect(readRolesFile()).toEqual({ smol: "acme/a", slow: "corp/c", plan: "acme/b" });
  });

  it("/switch resolves a role for this session only", async () => {
    writeRoles({ smol: "acme/b" });
    const ext = load();
    await ext.commands.get("switch")!("@smol", ext.ctx());
    expect(ext.setModel).toHaveBeenCalledWith(MODELS[1]);
    expect(() => readFileSync(join(dir, "agent", "settings.json"))).toThrow(); // nothing persisted
  });
});
