/** Longest title shown in a terminal tab. */
export const MAX_TITLE = 48;

/** Cuts text to at most `max` characters, on a word boundary when there is one. */
function cut(text: string, max = MAX_TITLE): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  const space = head.lastIndexOf(" ");
  return (space > max / 2 ? head.slice(0, space) : text.slice(0, max)).trim();
}

/** Drops control characters (an escape in a title would end the OSC sequence) and squeezes spaces. */
function flatten(text: string): string {
  return text
    .replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)?|\[[0-?]*[ -/]*[@-~]?|.?)/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A title made from the request itself, used at once and when the model cannot
 * name the session: its first non-empty line without code, markup or a leading
 * slash command, cut to the first few words.
 */
export function fallbackTitle(prompt: string): string | undefined {
  const text = prompt.replace(/```[\s\S]*?(```|$)/g, " ");
  for (const raw of text.split("\n")) {
    const line = flatten(raw.replace(/^\s*(?:[#>*-]+\s+|\/\S+\s*)/, "").replace(/[`*_~]/g, ""));
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    const words = line.split(" ").slice(0, 8).join(" ");
    return tidy(words);
  }
  return undefined;
}

/**
 * The model's answer as a title: first line with text, without a "Title:" label,
 * quotes, markup or a closing period. Undefined when nothing usable is left.
 */
export function cleanTitle(raw: string): string | undefined {
  const withoutThinking = raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, " ");
  for (const rawLine of withoutThinking.split("\n")) {
    let line = flatten(rawLine.replace(/[`*_#]/g, ""));
    line = line.replace(/^(?:title|título|titulo)\s*:\s*/i, "");
    line = line.replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, "").trim();
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    return tidy(line);
  }
  return undefined;
}

function tidy(text: string): string | undefined {
  const t = cut(flatten(text)).replace(/[\s.,;:!?…-]+$/u, "");
  if (!/[\p{L}\p{N}]/u.test(t)) return undefined;
  return t.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
}

/** Prompt that asks the model for a tab title. */
export function titlePrompt(request: string): string {
  return [
    "Write a title for a coding-agent session that starts with the request below.",
    "Rules: 2 to 6 words, at most 40 characters, in the same language as the request,",
    "sentence case, no quotes, no final period. It names the task, like a short commit subject.",
    "Answer with the title only.",
    "",
    "<request>",
    request.slice(0, 4000),
    "</request>",
  ].join("\n");
}
