// What the panel shows, without any drawing: pure functions, tested with vitest.

export const STATE_VERSION = 1;
const DONE_MAX = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const STATUSES = ["working", "asking", "idle", "ended"];

/** Where the state of a terminal lives: "t7" here, "box/t7" on the machine called box. */
export function locate(/** @type {string | null | undefined} */ address) {
  const parts = (address ?? "").split("/");
  const id = parts.pop() ?? "";
  if (!/^t[0-9a-z]+$/.test(id)) return null;
  return { machine: parts.join("/") || null, path: `.local/state/pi-crstian/mission/${id}.json` };
}

const hasAgentBlock = (/** @type {any} */ node) => Boolean(node?.content?.agent) || (Array.isArray(node?.children) && node.children.some(hasAgentBlock));

/** The terminal on screen: what replaced the pane's own, the layout's agent block, or the focused one. */
export function onScreen(/** @type {any} */ focus, /** @type {any} */ layout) {
  if (focus?.shown) return focus.shown;
  return (hasAgentBlock(layout) ? focus?.agent : null) ?? focus?.terminal ?? focus?.agent ?? null;
}

const list = (/** @type {any} */ value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
const text = (/** @type {any} */ value) => (typeof value === "string" ? value : "");
const time = (/** @type {any} */ value) => (Number.isFinite(value) ? value : null);

/** Only web links open: the state file holds text an agent wrote. */
export const isWebLink = (/** @type {any} */ url) => typeof url === "string" && /^https:\/\/[\w.-]+(:\d+)?\/[\w./~%#?&=+-]*$/.test(url);

/** Reads a state file into sections, or null when there is nothing to show. */
export function parseMission(/** @type {string | null} */ raw) {
  if (!raw) return null;
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    return null;
  }
  if (state?.version !== STATE_VERSION) return null;

  const tasks = list(state.tasks).map((task) => ({
    text: text(task.text),
    phase: text(task.phase),
    status: text(task.status),
    startedAt: time(task.startedAt),
    finishedAt: time(task.finishedAt),
  }));
  const status = STATUSES.includes(state.status) ? state.status : "idle";
  const needs = list(state.needsYou).map((need) => ({ text: text(need.text), since: time(need.since) }));
  if (status === "asking") needs.unshift({ text: text(state.question) || "Waiting for your answer in the terminal", since: time(state.updatedAt) });
  const done = tasks.filter((task) => task.status === "completed").sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));

  return {
    goal: text(state.goal) || text(state.title) || text(state.request),
    status,
    updatedAt: time(state.updatedAt),
    needs,
    doing: tasks.filter((task) => task.status === "in_progress"),
    next: tasks.filter((task) => task.status === "pending"),
    done: done.slice(0, DONE_MAX),
    doneHidden: Math.max(0, done.length - DONE_MAX),
    progress: { closed: tasks.filter((task) => ["completed", "abandoned"].includes(task.status)).length, total: tasks.length },
    prs: list(state.prs)
      .filter((pr) => isWebLink(pr.url))
      .map((pr) => ({ url: pr.url, label: text(pr.label) || pr.url, openedAt: time(pr.openedAt) }))
      .reverse(),
  };
}

/** "<1m", "42m", "1h 05m" or "2d 3h". */
export function duration(/** @type {number} */ ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** How long a task took, or null when its start was never seen. */
export const took = (/** @type {{ startedAt: number | null, finishedAt: number | null }} */ task) =>
  task.startedAt === null || task.finishedAt === null ? null : duration(task.finishedAt - task.startedAt);

/** "15:29", with the day in front ("28 Dec 15:29") once it is a day old. */
export function clock(/** @type {number | null} */ at, /** @type {number} */ now) {
  if (at === null) return "";
  const date = new Date(at);
  const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (now - at < DAY_MS) return hhmm;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${date.getDate()} ${months[date.getMonth()]} ${hhmm}`;
}

/** What a key does while the panel has the keyboard, or null. `links` has one entry per row, its
 *  URL or null; `at` is the selected row. */
export function keyAction(key, { at, links }) {
  const last = Math.max(0, links.length - 1);
  if (key === "down" || key === "j") return { type: "select", to: Math.min(last, at + 1) };
  if (key === "up" || key === "k") return { type: "select", to: Math.max(0, at - 1) };
  if (key === "escape" || key === "left" || key === "h") return { type: "leave" };
  if (key === "q") return { type: "hide" };
  const urls = links.filter(Boolean);
  const url = key === "enter" ? links[at] : key === "o" ? urls[0] : /^[1-9]$/.test(key) ? urls[Number(key) - 1] : null;
  return url ? { type: "open", url } : null;
}

/** The key bound to an action, as people write it ("Ctrl+Shift+G"), or "". */
export function shortcut(bindings, action) {
  const bound = bindings.find((binding) => binding.action === action)?.keys ?? "";
  return bound.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("+");
}
