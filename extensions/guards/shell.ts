/**
 * Just enough shell parsing to read what an agent's bash command does: it splits
 * on unquoted `&&`, `||`, `;`, `|`, `&` and newlines, and tokenises each piece with
 * single quotes, double quotes and backslash escapes. Redirections are kept as
 * tokens (`>`, `>>`, `2>`...). It is a pattern matcher for slips, not a shell.
 */
export interface Segment {
  tokens: string[];
  /** The segment's source text, used for redirection checks. */
  raw: string;
}

const OPERATORS = ["&&", "||", ";", "|", "&", "\n"];

export function splitCommand(command: string): Segment[] {
  const segments: Segment[] = [];
  let tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let raw = "";
  let quote: "'" | '"' | null = null;

  const pushToken = () => {
    if (hasToken) tokens.push(current);
    current = "";
    hasToken = false;
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) segments.push({ tokens, raw: raw.trim() });
    tokens = [];
    raw = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      raw += ch;
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i];
        raw += command[i];
      } else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      raw += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      if (command[i + 1] === "\n") {
        i++;
        continue;
      }
      current += command[++i];
      hasToken = true;
      raw += ch + command[i];
      continue;
    }
    const op = OPERATORS.find((o) => command.startsWith(o, i));
    if (op) {
      pushSegment();
      i += op.length - 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      pushToken();
      raw += ch;
      continue;
    }
    if (ch === ">" || ch === "<") {
      // `>`, `>>`, `2>`, `&>` become their own token
      const prevIsFd = /^[0-9&]$/.test(current) && hasToken;
      const op2 = command.startsWith(">>", i) || command.startsWith("<<", i) ? ch + ch : ch;
      if (!prevIsFd) pushToken();
      tokens.push((prevIsFd ? current : "") + op2);
      current = "";
      hasToken = false;
      raw += op2;
      i += op2.length - 1;
      continue;
    }
    current += ch;
    hasToken = true;
    raw += ch;
  }
  pushSegment();
  return segments;
}

/** Drops leading `VAR=value` assignments and wrappers that only run the next command. */
export function commandWords(tokens: string[]): string[] {
  let i = 0;
  const wrappers = new Set(["sudo", "env", "command", "time", "nice", "nohup", "exec"]);
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) i++;
    else if (wrappers.has(t)) i++;
    else if (t === "timeout" && i + 1 < tokens.length) i += 2;
    else break;
  }
  return tokens.slice(i);
}

export interface GitInvocation {
  /** Directory from `-C`, if given. */
  dir?: string;
  subcommand: string;
  args: string[];
}

/** Parses `git [global options] <subcommand> args`, or returns undefined if the words are not a git call. */
export function parseGit(words: string[]): GitInvocation | undefined {
  if (words.length === 0 || !/(^|\/)git$/.test(words[0])) return undefined;
  let dir: string | undefined;
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) {
    const w = words[i];
    if (w === "-C") {
      dir = words[i + 1];
      i += 2;
    } else if (w === "-c" || w === "--git-dir" || w === "--work-tree" || w === "--namespace") i += 2;
    else i++;
  }
  if (i >= words.length) return undefined;
  return { dir, subcommand: words[i], args: words.slice(i + 1) };
}
