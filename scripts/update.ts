#!/usr/bin/env bun
// Daily pi updater (systemd user timer, or by hand). It keeps the global pi on the
// version pinned in package.json, which CI has tested with these extensions:
//   1. fast-forward this checkout to origin/main (only when on main, clean, not ahead)
//   2. install the pinned pi with bun if it differs from the installed one; a pi from
//      a system package (AUR, Homebrew...) is never replaced, only smoke-tested
//   3. run the smoke test against the new pi; on failure, put the old pi back
//   4. tell the user (desktop notification + log)
//
//   bun scripts/update.ts [--dry-run]
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isBunManaged, planInstall, planPull } from "./update-plan.ts";

const PACKAGE = "@earendil-works/pi-coding-agent";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");
const logFile = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi-crstian", "update.log");

function sh(cmd: string, args: string[], cwd = root): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 300_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}
const git = (...args: string[]) => sh("git", args);

function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  if (dryRun) return;
  mkdirSync(dirname(logFile), { recursive: true });
  appendFileSync(logFile, `${stamped}\n`);
}

function notify(summary: string, body: string, urgency: "normal" | "critical" = "normal"): void {
  if (!dryRun) sh("notify-send", ["-a", "pi-crstian", "-u", urgency, summary, body]);
}

function installedPi(): string | undefined {
  const r = sh("pi", ["--version"]);
  return r.ok ? r.out.split("\n").pop()?.trim() : undefined;
}

/** The pi on PATH with symlinks resolved, or undefined when there is none. */
function piPath(): string | undefined {
  const r = sh("which", ["pi"]);
  if (!r.ok || !r.out) return undefined;
  try {
    return realpathSync(r.out);
  } catch {
    return r.out;
  }
}

function pinnedPi(): string | undefined {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
  return pkg.devDependencies?.[PACKAGE] ?? pkg.dependencies?.[PACKAGE];
}

function main(): number {
  // 1. Checkout
  if (!git("fetch", "-q", "origin").ok) log("warning: git fetch failed, using the local checkout as is");
  const count = (range: string) => Number(git("rev-list", "--count", range).out) || 0;
  const plan = planPull({
    branch: git("rev-parse", "--abbrev-ref", "HEAD").out,
    clean: git("status", "--porcelain").out === "",
    behind: count("HEAD..origin/main"),
    ahead: count("origin/main..HEAD"),
  });
  if (plan.skipPull) log(`checkout not updated: ${plan.skipPull}`);
  if (plan.pull) {
    const before = git("rev-parse", "--short", "HEAD").out;
    if (dryRun) log("would fast-forward to origin/main");
    else if (!git("merge", "--ff-only", "-q", "origin/main").ok) {
      log("error: fast-forward failed");
      notify("pi-crstian update failed", "Could not fast-forward the checkout to origin/main.", "critical");
      return 1;
    } else {
      log(`checkout ${before} → ${git("rev-parse", "--short", "HEAD").out}`);
      const deps = sh("bun", ["install", "--frozen-lockfile"]);
      if (!deps.ok) log(`warning: bun install failed: ${deps.out.slice(-300)}`);
    }
  }

  // 2. pi version
  const installed = installedPi();
  const path = piPath();
  const bunDir = process.env.BUN_INSTALL ?? join(homedir(), ".bun");
  const pinned = pinnedPi();
  const { install, check, error } = planInstall(pinned, installed, isBunManaged(path, bunDir));
  if (error) {
    log(`error: ${error}`);
    notify("pi-crstian update failed", error, "critical");
    return 1;
  }
  if (check) {
    // Not ours to replace: tell the user only when it breaks the extensions.
    if (dryRun) {
      log(`would smoke-test pi ${check} at ${path} (not installed by bun; pinned ${pinned})`);
      return 0;
    }
    const smoke = sh("node", [join(root, "scripts", "smoke.mjs"), path ?? "pi"]);
    if (!smoke.ok) {
      log(`error: pi ${check} at ${path} (pinned ${pinned}) failed the smoke test:\n${smoke.out}`);
      notify("pi-crstian: pi breaks the extensions", `pi ${check} at ${path} failed the smoke test (CI tested ${pinned}). See ${logFile}.`, "critical");
      return 1;
    }
    log(`pi ${check} at ${path} is not installed by bun, left alone (pinned ${pinned}); smoke test passed`);
    return 0;
  }
  if (!install) {
    log(`pi ${installed} is current`);
    return 0;
  }
  if (dryRun) {
    log(`would install pi ${install} (installed: ${installed ?? "none"}) and run the smoke test`);
    return 0;
  }

  log(`installing pi ${install} (was ${installed ?? "none"})`);
  const add = sh("bun", ["add", "-g", `${PACKAGE}@${install}`]);
  if (!add.ok) {
    log(`error: install failed: ${add.out.slice(-500)}`);
    notify("pi-crstian update failed", `Could not install pi ${install}; pi ${installed} is still in place.`, "critical");
    return 1;
  }

  // 3. Smoke test against the pi that is now on PATH
  const pi = sh("which", ["pi"]).out;
  const smoke = sh("node", [join(root, "scripts", "smoke.mjs"), pi]);
  if (!smoke.ok) {
    log(`error: smoke test failed on pi ${install}:\n${smoke.out}`);
    if (installed) {
      const back = sh("bun", ["add", "-g", `${PACKAGE}@${installed}`]);
      log(back.ok ? `rolled back to pi ${installed}` : `error: rollback to pi ${installed} failed: ${back.out.slice(-300)}`);
    }
    notify("pi-crstian: pi update rolled back", `pi ${install} failed the smoke test; kept pi ${installed}. See ${logFile}.`, "critical");
    return 1;
  }

  // 4. Done
  log(`pi ${installed ?? "none"} → ${install}: smoke test passed`);
  notify("pi updated", `pi ${installed ?? "none"} → ${install}, tested with pi-crstian.`);
  return 0;
}

process.exit(main());
