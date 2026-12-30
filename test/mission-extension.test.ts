import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import mission from "../extensions/mission/index.ts";
import { missionDir, missionFile, prune } from "../extensions/mission/store.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mission-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("HC_TERMINAL_ID", "t7");
});
afterEach(() => vi.unstubAllEnvs());

function start(mode = "tui") {
  const handlers = new Map<string, Handler>();
  const tools: string[] = [];
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerTool: (tool: { name: string }) => tools.push(tool.name),
    getSessionName: () => "Login fix",
  } as unknown as ExtensionAPI;
  mission(pi);
  const ctx = { mode, cwd: "/repo", sessionManager: { getBranch: () => [], getSessionId: () => "s1" } };
  const emit = async (type: string, payload: object = {}) => handlers.get(type)?.({ type, ...payload }, ctx);
  const file = join(missionDir(home), "t7.json");
  const state = () => JSON.parse(readFileSync(file, "utf8"));
  return { emit, tools, file, state, handlers };
}

describe("mission extension", () => {
  it("publishes the session as it goes, readable only by the user", async () => {
    const s = start();
    await s.emit("session_start");
    expect(s.tools).toEqual(["mission"]);
    await s.emit("before_agent_start", { messageType: "user", prompt: "Fix login" });
    await s.emit("agent_start");
    expect(s.state()).toMatchObject({ version: 1, session: "s1", title: "Login fix", request: "Fix login", status: "working" });
    expect(statSync(s.file).mode & 0o777).toBe(0o600);
    expect(readdirSync(missionDir(home))).toEqual(["t7.json"]);
  });

  it("registers its tool once over several sessions", async () => {
    const s = start();
    await s.emit("session_start");
    await s.emit("session_start");
    expect(s.tools).toEqual(["mission"]);
  });

  it("says when a run waits on an answer, but not for a dialog the user opened", async () => {
    const s = start();
    await s.emit("session_start");
    await s.emit("ui_prompt_start", { title: "Todos" });
    expect(s.state().status).toBe("idle");
    await s.emit("agent_start");
    await s.emit("tool_execution_start", { toolCallId: "b1", toolName: "bash" });
    await s.emit("ui_prompt_start", { kind: "custom" });
    expect(s.state().status).toBe("working");
    await s.emit("tool_execution_start", { toolCallId: "q1", toolName: "ask_user_question" });
    await s.emit("ui_prompt_start", { kind: "custom", title: "Which name?" });
    expect(s.state()).toMatchObject({ status: "asking", question: "Which name?" });
    await s.emit("ui_prompt_end");
    expect(s.state().status).toBe("working");
    expect(s.state().question).toBeUndefined();
  });

  it("says when a tool call waits for a yes, but not once every call is over", async () => {
    const s = start();
    await s.emit("session_start");
    await s.emit("agent_start");
    await s.emit("tool_execution_start", { toolCallId: "b1", toolName: "bash" });
    await s.emit("ui_prompt_start", { kind: "confirm", title: "Force-push?" });
    expect(s.state().status).toBe("asking");
    await s.emit("ui_prompt_end");
    await s.emit("tool_execution_end", { toolCallId: "b1" });
    await s.emit("ui_prompt_start", { kind: "confirm", title: "Git guards off" });
    expect(s.state().status).toBe("working");
  });

  it("keeps the last state after the session ends", async () => {
    const s = start();
    await s.emit("session_start");
    await s.emit("tool_result", { toolName: "mission", input: {}, content: [], details: { update: { needs_you: ["merge"] } }, isError: false });
    await s.emit("session_shutdown");
    expect(s.state()).toMatchObject({ status: "ended", needsYou: [{ text: "merge" }] });
  });

  it("publishes the list, and asks for words when a pull request changed", async () => {
    const s = start();
    await s.emit("session_start");
    const done = [{ title: "app#3", text: "Fixes the login" }];
    expect(await s.emit("tool_result", { toolName: "mission", input: {}, content: [], details: { update: { goal: "Ship", done } }, isError: false })).toBeUndefined();
    expect(s.state().list).toMatchObject({ version: 1, title: "Ship", items: [{ section: "done", ...done[0] }] });
    const printed = { type: "text", text: "https://github.com/acme/app/pull/3" };
    const bash = { toolName: "bash", input: { command: "gh pr create" }, content: [printed], isError: false };
    expect(await s.emit("tool_result", bash)).toMatchObject({ content: [printed, { type: "text", text: expect.stringContaining("[mission]") }] });
    expect(await s.emit("tool_result", { ...bash, isError: true })).toBeUndefined();
    const commit = { ...bash, input: { command: "git commit -m x" } };
    expect(await s.emit("tool_result", commit)).toBeUndefined();
    await s.emit("before_agent_start", { messageType: "user", prompt: "next" });
    expect(await s.emit("tool_result", commit)).toMatchObject({ content: [printed, { text: expect.stringContaining("You committed") }] });
  });

  it("reminds the agent of open needs on the next request", async () => {
    const s = start();
    await s.emit("session_start");
    expect(await s.emit("before_agent_start", { messageType: "user", prompt: "hi" })).toMatchObject({ message: { display: false, content: expect.not.stringContaining("still says") } });
    expect(await s.emit("before_agent_start", { messageType: "system", prompt: "hi" })).toBeUndefined();
    await s.emit("tool_result", { toolName: "mission", input: {}, content: [], details: { update: { needs_you: ["merge"] } }, isError: false });
    expect(await s.emit("before_agent_start", { messageType: "user", prompt: "done" })).toMatchObject({ message: { display: false, content: expect.stringContaining("- merge") } });
  });

  it("speaks up after many steps without a word to the panel", async () => {
    const s = start();
    await s.emit("session_start");
    const step = (toolName = "read") => s.emit("tool_result", { toolName, input: {}, content: [], details: {}, isError: false });
    const told: number[] = [];
    for (let i = 1; i <= 26; i++) if (await step()) told.push(i);
    expect(told).toEqual([12, 24]);
    await step("mission");
    for (let i = 1; i < 12; i++) expect(await step()).toBeUndefined();
    expect(await step()).toMatchObject({ content: [{ text: expect.stringContaining("[mission]") }] });
  });

  it("keeps its words out of what a script reads, and the data of a tool beside them", async () => {
    const s = start();
    await s.emit("session_start");
    const commit = { toolName: "bash", input: { command: "git commit -m x" }, content: [], structuredContent: { exit_code: 0 }, isError: false };
    for (let i = 1; i <= 13; i++) expect(await s.emit("tool_result", { ...commit, parentToolCallId: "c1" })).toBeUndefined();
    expect(await s.emit("tool_result", commit)).toMatchObject({ content: [{ text: expect.stringContaining("[mission]") }], structuredContent: { exit_code: 0 } });
  });

  it.each(["print", "json", "rpc"])("leaves the terminal's state alone in %s mode", async (mode) => {
    const s = start(mode);
    await s.emit("session_start");
    await s.emit("before_agent_start", { messageType: "user", prompt: "nested run" });
    await s.emit("agent_start");
    await s.emit("session_tree");
    await s.emit("session_shutdown");
    expect(s.tools).toEqual([]);
    expect(existsSync(s.file)).toBe(false);
  });

  it("does nothing outside herdr", () => {
    vi.stubEnv("HC_TERMINAL_ID", "");
    expect(start().handlers.size).toBe(0);
  });

  it("does not break the agent when the state cannot be written", async () => {
    writeFileSync(join(home, ".local"), "a file where the folder should be");
    const s = start();
    await expect(s.emit("session_start")).resolves.toBeUndefined();
  });
});

describe("mission store", () => {
  it("only makes files directly inside its folder, whatever the terminal id", () => {
    const hostile = fc.oneof(fc.string(), fc.constantFrom("../t1", "t1/../../x", "/etc/t1", "t1\0", "t1\n", "t", "", "T1"), fc.stringMatching(/^t[0-9a-z]{1,6}$/));
    fc.assert(
      fc.property(hostile, (id) => {
        const file = missionFile(id, "/state");
        expect(file).toBe(/^t[0-9a-z]+$/.test(id) && !id.endsWith("\n") ? `/state/${id}.json` : undefined);
      }),
    );
  });

  it("prunes only its own old files", () => {
    const dir = missionDir(home);
    mkdirSync(dir, { recursive: true });
    const old = new Date("2026-01-01");
    for (const name of ["t1.json", "t2.json", "notes.json"]) writeFileSync(join(dir, name), "{}");
    utimesSync(join(dir, "t1.json"), old, old);
    utimesSync(join(dir, "notes.json"), old, old);
    prune(dir);
    expect(readdirSync(dir).sort()).toEqual(["notes.json", "t2.json"]);
  });
});
