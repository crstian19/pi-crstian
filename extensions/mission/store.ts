import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const STATE_FILE = /^t[0-9a-z]+\.json$/;

/** Fixed on purpose: the herdr panel reads this same path, also on other machines. */
export const missionDir = (home = homedir()): string => join(home, ".local", "state", "pi-crstian", "mission");

/** The state file of a herdr terminal, or undefined when the id is not one (it becomes a file name). */
export function missionFile(terminal: string | undefined, dir = missionDir()): string | undefined {
  const name = `${terminal ?? ""}.json`;
  return STATE_FILE.test(name) ? join(dir, name) : undefined;
}

/** Replaces the file in one step, so the panel never reads half of it. Only the user can read it. */
export function writeState(file: string, state: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify(state), { mode: 0o600 });
  renameSync(draft, file);
}

/** Drops the state of terminals untouched for a month. */
export function prune(dir = missionDir(), now = Date.now()): void {
  for (const name of readdirSync(dir)) {
    if (!STATE_FILE.test(name)) continue;
    const file = join(dir, name);
    if (now - statSync(file).mtimeMs > KEEP_MS) rmSync(file);
  }
}
