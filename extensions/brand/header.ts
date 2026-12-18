import type { ProviderSummary } from "../shared/state.ts";
import { COLORS, logo, toAnsi } from "./logo.ts";

export interface HeaderInfo {
  version: string;
  piVersion: string;
  model?: string;
  providers: ProviderSummary[];
  guardsEnabled: boolean;
  timebox?: string;
}

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(";");
const paint = (hex: string, text: string) => `\x1b[38;2;${rgb(hex)}m${text}\x1b[39m`;
const muted = (t: string) => paint(COLORS.muted, t);
const text = (t: string) => paint(COLORS.text, t);
const DOT = muted("  ·  ");

const ANSI = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s: string) => [...s.replace(ANSI, "")].length;

/** Cuts a line to `width` visible columns, keeping colour codes intact. */
export function fitLine(line: string, width: number): string {
  if (visibleLength(line) <= width) return line;
  let out = "";
  let seen = 0;
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      out += part;
      continue;
    }
    for (const ch of part) {
      if (seen >= width - 1) return `${out}…\x1b[39m`;
      out += ch;
      seen++;
    }
  }
  return out;
}

/** The active model's provider first, the rest in config order. */
export function orderProviders(providers: ProviderSummary[], model?: string): ProviderSummary[] {
  const active = model?.split("/")[0];
  return [...providers].sort((a, b) => Number(b.id === active) - Number(a.id === active));
}

function providerLine(providers: ProviderSummary[], model?: string): string {
  if (providers.length === 0) return muted("no providers in ~/.config/pi-crstian/providers.yml");
  return orderProviders(providers, model)
    .map((p) => {
      const note =
        p.source === "pending" ? muted(" …") : p.source === "cache" ? muted(" (cache)") : p.source === "none" ? paint(COLORS.pink, " (down)") : "";
      return `${text(p.id)} ${paint(COLORS.cyan, String(p.models))}${note}`;
    })
    .join(DOT);
}

/** The startup header: logo, then one line each for versions/model, providers, safety, and the menu hint. */
export function renderHeader(width: number, info: HeaderInfo): string[] {
  const indent = 2;
  const art = logo(width - indent);
  const on = (yes: boolean, label: string) => (yes ? paint(COLORS.cyan, label) : paint(COLORS.pink, label));
  const lines = [
    "",
    ...toAnsi(art.cells, indent),
    "",
    `${paint(COLORS.violet, "pi-crstian")} ${muted(info.version)}${DOT}${muted(`pi ${info.piVersion}`)}${info.model ? `${DOT}${text(info.model)}` : ""}`,
    providerLine(info.providers, info.model),
    `${muted("guards")} ${on(info.guardsEnabled, info.guardsEnabled ? "on" : "off")}${DOT}${muted("timebox")} ${info.timebox ? paint(COLORS.cyan, info.timebox) : muted("off")}`,
    `${paint(COLORS.violet, "/switch")} ${muted("model")}${DOT}${paint(COLORS.violet, "/models")} ${muted("roles")}${DOT}${paint(COLORS.violet, "/timebox")} ${muted("45m · off")}${DOT}${paint(COLORS.violet, "/guards")} ${muted("on · off")}`,
    "",
  ];
  return lines.map((l, i) => (i <= art.cells.length + 1 ? l : fitLine(" ".repeat(indent) + l, width)));
}
