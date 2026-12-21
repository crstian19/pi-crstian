/** What the daily updater found, before it changes anything. */
export interface UpdateState {
  /** Branch of the pi-crstian checkout pi loads. */
  branch: string;
  /** No uncommitted changes in that checkout. */
  clean: boolean;
  /** Commits on origin/main that the checkout does not have. */
  behind: number;
  /** Commits in the checkout that origin/main does not have. */
  ahead: number;
}

export interface UpdatePlan {
  /** Fast-forward the checkout to origin/main. */
  pull: boolean;
  /** Why the checkout was left alone, when it was. */
  skipPull?: string;
}

/**
 * The checkout is only fast-forwarded when that cannot lose or mix in work:
 * on main, clean, and not ahead of origin.
 */
export function planPull(s: UpdateState): UpdatePlan {
  if (s.behind === 0) return { pull: false };
  if (s.branch !== "main") return { pull: false, skipPull: `checkout is on ${s.branch}, not main` };
  if (!s.clean) return { pull: false, skipPull: "checkout has uncommitted changes" };
  if (s.ahead > 0) return { pull: false, skipPull: `checkout is ${s.ahead} commit(s) ahead of origin/main` };
  return { pull: true };
}

const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * True when the pi on PATH (resolved through symlinks) lives under bun's global
 * install dir, so `bun add -g` owns it. A missing pi counts as managed: the
 * updater installs it with bun. A pi from a system package (AUR, Homebrew, nix,
 * npm) is someone else's and is never replaced.
 */
export function isBunManaged(piPath: string | undefined, bunDir: string): boolean {
  if (!piPath) return true;
  const dir = bunDir.replace(/\/+$/, "");
  return piPath.startsWith(`${dir}/`);
}

/**
 * What to do with pi. The pinned version (what CI tested with the extensions) is
 * installed only when bun manages pi, it is exact and it differs from the
 * installed one. A pi the updater does not manage is only smoke-tested (`check`)
 * when its version differs from the pin.
 */
export function planInstall(
  pinned: string | undefined,
  installed: string | undefined,
  managed = true,
): { install?: string; check?: string; error?: string } {
  if (!pinned) return { error: "package.json does not pin @earendil-works/pi-coding-agent" };
  if (!EXACT.test(pinned)) return { error: `pinned pi version "${pinned}" is not exact; pin it so CI tests what gets installed` };
  if (pinned === installed) return {};
  return managed || !installed ? { install: pinned } : { check: installed };
}
