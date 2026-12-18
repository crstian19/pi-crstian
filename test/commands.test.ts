import { beforeEach, describe, expect, it, vi } from "vitest";
import guards from "../extensions/guards/index.ts";
import { shared } from "../extensions/shared/state.ts";
import timebox from "../extensions/timebox/index.ts";

type Handler = (args: string, ctx: unknown) => Promise<unknown>;

/** Just enough of pi to load an extension and call its commands. */
function fakePi() {
  const commands = new Map<string, Handler>();
  const handlers = new Map<string, ((e: unknown, ctx: unknown) => unknown)[]>();
  const pi = {
    registerCommand: (name: string, c: { handler: Handler }) => commands.set(name, c.handler),
    registerFlag: () => {},
    getFlag: () => undefined,
    on: (ev: string, h: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
    exec: async () => ({ stdout: "{}", stderr: "", code: 0 }),
    sendMessage: () => {},
  };
  return { pi, commands, handlers };
}

function fakeCtx(answers: { confirm?: boolean; input?: string } = {}) {
  return {
    cwd: "/tmp",
    hasUI: true,
    isIdle: () => true,
    abort: () => {},
    shutdown: () => {},
    ui: {
      notify: vi.fn(),
      confirm: vi.fn(async () => answers.confirm ?? true),
      input: vi.fn(async () => answers.input),
      setStatus: vi.fn(),
    },
  };
}

beforeEach(() => {
  shared().guardsEnabled = true;
  shared().timebox = undefined;
});

describe("/guards", () => {
  it("turns off only after a confirmation, and back on without one", async () => {
    const { pi, commands } = fakePi();
    guards(pi as never);
    const run = commands.get("guards")!;

    const declined = fakeCtx({ confirm: false });
    await run("off", declined);
    expect(shared().guardsEnabled).toBe(true);

    const accepted = fakeCtx({ confirm: true });
    await run("off", accepted);
    expect(shared().guardsEnabled).toBe(false);

    const on = fakeCtx();
    await run("on", on);
    expect(on.ui.confirm).not.toHaveBeenCalled();
    expect(shared().guardsEnabled).toBe(true);
  });

  it("rejects an unknown argument instead of toggling (regression: '/guards of' turned them off)", async () => {
    const { pi, commands } = fakePi();
    guards(pi as never);
    const ctx = fakeCtx({ confirm: true });
    await commands.get("guards")!("of", ctx);
    expect(shared().guardsEnabled).toBe(true);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Unknown option"), "error");
  });

  it("toggles with no argument", async () => {
    const { pi, commands } = fakePi();
    guards(pi as never);
    await commands.get("guards")!("", fakeCtx({ confirm: true }));
    expect(shared().guardsEnabled).toBe(false);
  });
});

describe("/timebox", () => {
  async function loaded() {
    const f = fakePi();
    timebox(f.pi as never);
    const ctx = fakeCtx();
    for (const h of f.handlers.get("session_start") ?? []) await h({}, ctx);
    return { ...f, ctx };
  }

  it("arms a budget, shows progress, and turns off", async () => {
    const { commands, ctx } = await loaded();
    await commands.get("timebox")!("45m", ctx);
    expect(shared().timebox?.label()).toBe("45m");
    expect(shared().timebox?.progress()).toMatchObject({ label: expect.stringMatching(/\/45m$/), used: expect.any(Number) });

    await commands.get("timebox")!("off", ctx);
    expect(shared().timebox?.label()).toBeUndefined();
    expect(shared().timebox?.progress()).toBeUndefined();
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("timebox", undefined);
  });

  it("asks for the budget when no argument is given, and rejects nonsense", async () => {
    const { commands } = await loaded();
    const ask = fakeCtx({ input: "1h30m" });
    await commands.get("timebox")!("", ask);
    expect(ask.ui.input).toHaveBeenCalled();
    expect(shared().timebox?.label()).toBe("1h30m");

    const bad = fakeCtx();
    await commands.get("timebox")!("soon", bad);
    expect(bad.ui.notify).toHaveBeenCalledWith(expect.stringContaining("cannot read"), "error");
    expect(shared().timebox?.label()).toBe("1h30m");
    await commands.get("timebox")!("off", bad);
  });
});
