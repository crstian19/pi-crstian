import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DiscoveredModel } from "./discovery.ts";

/**
 * Last good `/models` answer per provider, so pi still starts with the full
 * model list when a provider is slow or offline.
 */
export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "pi-crstian", "models");
}

const fileFor = (dir: string, providerId: string) => join(dir, `${providerId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

export function readCachedList(providerId: string, dir = cacheDir()): DiscoveredModel[] | undefined {
  try {
    const data: unknown = JSON.parse(readFileSync(fileFor(dir, providerId), "utf8"));
    return Array.isArray(data) ? (data as DiscoveredModel[]) : undefined;
  } catch {
    return undefined;
  }
}

export function writeCachedList(providerId: string, list: readonly DiscoveredModel[], dir = cacheDir()): void {
  const file = fileFor(dir, providerId);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(list));
  renameSync(tmp, file);
}
