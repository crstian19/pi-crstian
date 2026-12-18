import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shared } from "../extensions/shared/state.ts";
import title from "../extensions/title/index.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

/** A pi with one session name, a model whose reply the test releases, and a recorded terminal title. */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  let name: string | undefined;
  // Like pi: once the session is gone, any use of its pi or ctx throws.
  let stale = false;
  const alive = <T>(value: T): T => {
    if (stale) throw new Error("This extension ctx is stale");
    return value;
  };
  const titles: string[] = [];
  const replies: Array<(text: string) => void> = [];
  const failures: Array<() => void> = [];
  const signals: AbortSignal[] = [];
  const asked: unknown[] = [];
  const available: { provider: string; id: string }[] = [];
  const pi = {
    on: (event: string, h: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h]);
      return () => {};
    },
    getSessionName: () => alive(name),
    setSessionName: (n: string) => {
      name = alive(n);
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    hasUI: true,
    get model() {
      return alive({ provider: "p", id: "m" });
    },
    ui: { setTitle: (t: string) => titles.push(alive(t)) },
    modelRegistry: {
      getAvailable: () => available,
      complete: (model: { id: string }, _request: unknown, options: { signal: AbortSignal }) => {
        asked.push(model);
        signals.push(options.signal);
        if (model.id === "broken") return Promise.reject(new Error("503"));
        return new Promise((resolve, reject) => {
          replies.push((text) => resolve({ content: [{ type: "text", text }] }));
          failures.push(() => reject(new Error("aborted")));
        });
      },
    },
  };
  const emit = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const h of handlers.get(event) ?? []) await h({ type: event, ...payload }, ctx);
  };
  const prompt = (text: string) => emit("before_agent_start", { messageType: "user", prompt: text });
  return {
    pi,
    emit,
    prompt,
    titles,
    replies,
    failures,
    signals,
    asked,
    available,
    name: () => name,
    shutdown: async () => {
      await emit("session_shutdown");
      stale = true;
    },
    newSession: () => {
      name = undefined;
      return emit("session_start", { reason: "new" });
    },
  };
}

const settle = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
};

describe("title extension", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    shared().roles = undefined;
  });

  it("falls back to the session model when the role's model fails (regression: no title at all)", async () => {
    const f = fakePi();
    f.available.push({ provider: "p", id: "broken" });
    shared().roles = () => ({ tiny: "p/broken" });
    title(f.pi);
    await f.prompt("fix the login bug");
    await settle();
    expect(f.asked.map((m) => (m as { id: string }).id)).toEqual(["broken", "m"]);
    f.replies[0]("Fix login bug");
    await settle();
    expect(f.name()).toBe("Fix login bug");
  });

  it("asks the Tiny role's model, then Fast's, and the session model when neither is set", async () => {
    for (const [roles, expected] of [
      [{ tiny: "p/tiny", smol: "p/fast" }, "tiny"],
      [{ smol: "p/fast" }, "fast"],
      [{ tiny: "p/gone" }, "m"],
      [{}, "m"],
    ] as const) {
      const f = fakePi();
      f.available.push({ provider: "p", id: "tiny" }, { provider: "p", id: "fast" });
      shared().roles = () => ({ ...roles });
      title(f.pi);
      await f.prompt("fix the login bug");
      await settle();
      expect((f.asked[0] as { id: string }).id).toBe(expected);
      f.replies[0]?.("Fix login");
      await settle();
    }
  });

  it("shows the first words at once, then names the session with the model's title", async () => {
    const f = fakePi();
    title(f.pi);
    await f.emit("session_start", { reason: "startup" });
    await f.prompt("arregla el login de wishlist que falla con pocket-id");
    await settle();
    expect(f.titles.at(-1)).toBe("Arregla el login de wishlist que falla con");
    f.replies[0]("Arreglar login de wishlist");
    await settle();
    expect(f.name()).toBe("Arreglar login de wishlist");
  });

  it("falls back to the first words when the model gives nothing usable", async () => {
    const f = fakePi();
    title(f.pi);
    await f.prompt("review the diff");
    f.replies[0]("<think>hmm");
    await settle();
    expect(f.name()).toBe("Review the diff");
  });

  it("asks once per session", async () => {
    const f = fakePi();
    title(f.pi);
    await f.prompt("first task");
    await f.prompt("second message");
    expect(f.replies).toHaveLength(1);
  });

  it("keeps a name set by hand while the model was thinking", async () => {
    const f = fakePi();
    title(f.pi);
    await f.prompt("first task");
    f.pi.setSessionName("mine");
    f.replies[0]("Model title");
    await settle();
    expect(f.name()).toBe("mine");
  });

  // Regression: a late reply named the session started meanwhile after the old request.
  it("does not name a session started after the request", async () => {
    const f = fakePi();
    title(f.pi);
    await f.prompt("old task");
    await f.newSession();
    f.replies[0]("Old task title");
    await settle();
    expect(f.name()).toBeUndefined();
    await f.prompt("new task");
    f.replies[1]("New task title");
    await settle();
    expect(f.name()).toBe("New task title");
  });

  // Regression: `pi -p` answered and then exited 1, because the title came back after
  // the session was gone. An unhandled rejection here fails the vitest run.
  it.each([
    ["a late title", (f: ReturnType<typeof fakePi>) => f.replies[0]("Late title")],
    ["a failed request", (f: ReturnType<typeof fakePi>) => f.failures[0]()],
  ])("survives %s after the session is closed", async (_name, finish) => {
    const f = fakePi();
    f.available.push({ provider: "p", id: "tiny" });
    shared().roles = () => ({ tiny: "p/tiny" });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    process.on("uncaughtException", unhandled);
    try {
      title(f.pi);
      await f.prompt("first task");
      await f.shutdown(); // before the pending setTitle runs, too
      expect(f.signals[0].aborted).toBe(true);
      finish(f);
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
      expect(f.name()).toBeUndefined();
      expect(f.asked).toHaveLength(1); // no second request for a closed session
    } finally {
      process.off("unhandledRejection", unhandled);
      process.off("uncaughtException", unhandled);
    }
  });

  it("does nothing with PI_AUTO_TITLE=0", async () => {
    vi.stubEnv("PI_AUTO_TITLE", "0");
    const f = fakePi();
    title(f.pi);
    await f.prompt("some task");
    await settle();
    expect(f.replies).toHaveLength(0);
    expect(f.titles).toHaveLength(0);
  });
});
