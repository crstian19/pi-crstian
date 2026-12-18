import { basename, isAbsolute, resolve } from "node:path";
import { commandWords, type GitInvocation, parseGit, splitCommand } from "./shell.ts";

export type Decision = { decision: "allow" } | { decision: "deny" | "ask"; reason: string };

export interface GuardEnv {
  cwd: string;
  /** Current branch of the repository at `dir`, or undefined when it cannot be read. */
  currentBranch(dir: string): string | undefined;
  /** File contents, or undefined when the file does not exist or cannot be read. */
  readFile(path: string): string | undefined;
}

const ALLOW: Decision = { decision: "allow" };
const deny = (reason: string): Decision => ({ decision: "deny", reason });
const ask = (reason: string): Decision => ({ decision: "ask", reason });

const PROTECTED = /^(refs\/heads\/)?(main|master)$/;

/** Trailers and footers that credit an AI tool. A commit that only talks about Claude is fine. */
const AI_SIGNATURES = [
  /co-authored-by:[^\n]*\b(claude|anthropic|openai|chatgpt|gpt-?\d|copilot|gemini|qwen|deepseek|glm|kimi|mistral|llama|cursor|codex|omp|oh-my-pi|ai assistant)\b/i,
  /noreply@anthropic\.com/i,
  /generated (with|by)\s*\[?\s*(claude|chatgpt|copilot|gemini|codex|cursor|an? ai\b|ai\b)/i,
  /🤖/u,
];

const RULES = {
  push: "Never push to main/master: push a feature branch and open a PR.",
  pushAll: "`git push --all/--mirror` would also push main: push the feature branch by name.",
  force: "Force-pushing rewrites remote history and needs a human yes.",
  remove: "Deleting branches or tags needs a human yes.",
  noVerify: "Do not skip git hooks (--no-verify / -n): fix what the hook reports instead.",
  aiMention:
    "No Claude/AI mentions in git history or on GitHub (no Co-Authored-By, no 'Generated with'): remove that line and retry.",
  gitignore:
    "Do not remove or rewrite .gitignore entries: only append new ones. If an entry looks wrong, report it instead of changing it.",
};

const strongest = (decisions: Decision[]): Decision =>
  decisions.find((d) => d.decision === "deny") ?? decisions.find((d) => d.decision === "ask") ?? ALLOW;

export function hasAiSignature(text: string): boolean {
  return AI_SIGNATURES.some((re) => re.test(text));
}

const isGitignore = (path: string) => basename(path) === ".gitignore";
const nonEmptyLines = (text: string) =>
  new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== ""),
  );

/** True when some non-empty line of `before` is missing from `after`. */
export function removesLines(before: string, after: string): boolean {
  const kept = nonEmptyLines(after);
  return [...nonEmptyLines(before)].some((l) => !kept.has(l));
}

function pushDecision(git: GitInvocation, dir: string, env: GuardEnv): Decision {
  const decisions: Decision[] = [];
  const positional: string[] = [];
  let deleting = false;
  for (let i = 0; i < git.args.length; i++) {
    const a = git.args[i];
    if (a === "--no-verify") decisions.push(deny(RULES.noVerify));
    else if (a === "--all" || a === "--mirror") decisions.push(deny(RULES.pushAll));
    else if (a === "-f" || a === "--force" || a.startsWith("--force-with-lease") || a === "--force-if-includes")
      decisions.push(ask(RULES.force));
    else if (a === "-d" || a === "--delete") deleting = true;
    else if (a === "-o" || a === "--push-option" || a === "--repo" || a === "--receive-pack" || a === "--exec") i++;
    else if (a.startsWith("-")) {
      if (/^-[a-z]*f/.test(a) && !a.startsWith("--")) decisions.push(ask(RULES.force));
    } else positional.push(a);
  }

  const refspecs = positional.slice(1);
  const current = () => env.currentBranch(dir);
  if (refspecs.length === 0) {
    const branch = current();
    if (branch && PROTECTED.test(branch) && !deleting) decisions.push(deny(RULES.push));
  }
  for (const spec of refspecs) {
    const force = spec.startsWith("+");
    const s = force ? spec.slice(1) : spec;
    if (force) decisions.push(ask(RULES.force));
    const [src, dst] = s.includes(":") ? [s.slice(0, s.indexOf(":")), s.slice(s.indexOf(":") + 1)] : [s, undefined];
    if (deleting || (dst !== undefined && src === "")) {
      decisions.push(ask(RULES.remove));
      if (PROTECTED.test(dst ?? src)) decisions.push(deny(RULES.push));
      continue;
    }
    const target = dst ?? (src === "HEAD" || src === "@" ? current() : src);
    if (target && PROTECTED.test(target)) decisions.push(deny(RULES.push));
  }
  return strongest(decisions);
}

function messageFiles(args: string[], flags: string[]): string[] {
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    for (const f of flags) {
      if (a === f && i + 1 < args.length) files.push(args[i + 1]);
      else if (a.startsWith(`${f}=`)) files.push(a.slice(f.length + 1));
    }
  }
  return files;
}

function gitDecision(git: GitInvocation, dir: string, env: GuardEnv): Decision {
  const at = (p: string) => (isAbsolute(p) ? p : resolve(dir, p));
  switch (git.subcommand) {
    case "push":
      return pushDecision(git, dir, env);
    case "commit": {
      const shortFlags = git.args.filter((a) => /^-[a-zA-Z]+$/.test(a)).join("");
      if (git.args.includes("--no-verify") || shortFlags.includes("n")) return deny(RULES.noVerify);
      const files = messageFiles(git.args, ["-F", "--file"]);
      if (files.some((f) => hasAiSignature(env.readFile(at(f)) ?? ""))) return deny(RULES.aiMention);
      return ALLOW;
    }
    case "branch":
      return git.args.some((a) => a === "-d" || a === "-D" || a === "--delete") ? ask(RULES.remove) : ALLOW;
    case "tag":
      return git.args.some((a) => a === "-d" || a === "--delete") ? ask(RULES.remove) : ALLOW;
    case "rm":
    case "mv":
      return git.args.some(isGitignore) ? deny(RULES.gitignore) : ALLOW;
    case "checkout":
    case "restore":
      return git.args.some(isGitignore) ? deny(RULES.gitignore) : ALLOW;
    default:
      return ALLOW;
  }
}

const READERS = new Set(["cat", "grep", "rg", "head", "tail", "less", "more", "wc", "bat", "diff", "file", "stat", "ls", "test", "["]);
const EDITORS_IN_PLACE = new Set(["sed", "perl", "ruby", "sd"]);
const OVERWRITERS = new Set(["rm", "mv", "cp", "truncate", "install", "ln", "unlink", "shred"]);

function gitignoreShellDecision(words: string[], tokens: string[]): Decision {
  // Overwriting redirection into .gitignore (`>` but not `>>`)
  for (let i = 0; i < tokens.length - 1; i++) {
    if (/^[0-9&]?>$/.test(tokens[i]) && isGitignore(tokens[i + 1])) return deny(RULES.gitignore);
  }
  if (!words.some(isGitignore)) return ALLOW;
  const cmd = basename(words[0] ?? "");
  if (READERS.has(cmd)) return ALLOW;
  if (EDITORS_IN_PLACE.has(cmd) && words.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith("--in-place"))) return deny(RULES.gitignore);
  if (OVERWRITERS.has(cmd)) {
    if (cmd === "cp" || cmd === "install" || cmd === "ln") return isGitignore(words[words.length - 1]) ? deny(RULES.gitignore) : ALLOW;
    return deny(RULES.gitignore);
  }
  if (cmd === "tee" && !words.includes("-a") && !words.includes("--append")) return deny(RULES.gitignore);
  return ALLOW;
}

const GIT_TEXT_COMMANDS = new Set(["commit", "tag", "notes", "merge"]);
const FORGE_TEXT_COMMANDS = new Set(["pr", "mr", "release", "issue"]);

/** True when a segment writes text that ends up in git history or on the forge. */
function shipsText(words: string[]): boolean {
  const git = parseGit(words);
  if (git) return GIT_TEXT_COMMANDS.has(git.subcommand);
  return (words[0] === "gh" || words[0] === "glab") && FORGE_TEXT_COMMANDS.has(words[1] ?? "");
}

export function checkBash(command: string, env: GuardEnv): Decision {
  const decisions: Decision[] = [];
  const segments = splitCommand(command);
  // The whole command is checked, so a message built in a heredoc or $(...) is covered too.
  if (segments.some((seg) => shipsText(commandWords(seg.tokens))) && hasAiSignature(command)) decisions.push(deny(RULES.aiMention));

  let dir = env.cwd;
  for (const seg of segments) {
    const words = commandWords(seg.tokens);
    if (words[0] === "cd") {
      if (words[1] && words[1] !== "-") dir = isAbsolute(words[1]) ? words[1] : resolve(dir, words[1].replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
      continue;
    }
    const git = parseGit(words);
    if (git) decisions.push(gitDecision(git, git.dir ? resolve(dir, git.dir) : dir, env));
    if (words[0] === "gh" || words[0] === "glab") {
      const files = messageFiles(words, ["--body-file", "-F"]);
      if (files.some((f) => f !== "-" && hasAiSignature(env.readFile(resolve(dir, f)) ?? ""))) decisions.push(deny(RULES.aiMention));
    }
    decisions.push(gitignoreShellDecision(words, seg.tokens));
  }
  return strongest(decisions);
}

interface EditInput {
  path: string;
  edits: { oldText: string; newText: string }[];
}
interface WriteInput {
  path: string;
  content: string;
}

export function checkToolCall(toolName: string, input: unknown, env: GuardEnv): Decision {
  const i = (input ?? {}) as Record<string, unknown>;
  if (toolName === "bash" && typeof i.command === "string") return checkBash(i.command, env);
  if (toolName === "job_start" && typeof i.command === "string") {
    const cwd = typeof i.cwd === "string" ? resolve(env.cwd, i.cwd) : env.cwd;
    return checkBash(i.command, { ...env, cwd });
  }

  if ((toolName === "edit" || toolName === "write") && typeof i.path === "string") {
    const path = isAbsolute(i.path) ? i.path : resolve(env.cwd, i.path);
    if (basename(path) === "COMMIT_EDITMSG") {
      const text = toolName === "write" ? String(i.content ?? "") : ((i as unknown as EditInput).edits ?? []).map((e) => e.newText).join("\n");
      if (hasAiSignature(text)) return deny(RULES.aiMention);
    }
    if (isGitignore(path)) {
      if (toolName === "edit") {
        const edits = (i as unknown as EditInput).edits ?? [];
        if (edits.some((e) => removesLines(e.oldText ?? "", e.newText ?? ""))) return deny(RULES.gitignore);
      } else {
        const before = env.readFile(path);
        if (before !== undefined && removesLines(before, (i as unknown as WriteInput).content ?? "")) return deny(RULES.gitignore);
      }
    }
  }
  return ALLOW;
}
