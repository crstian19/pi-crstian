import { decodeKittyPrintable, Key, matchesKey } from "@earendil-works/pi-tui";
import { fitLine } from "../brand/header.ts";
import { COLORS } from "../brand/logo.ts";

/**
 * A list with type-to-filter, for picking a model or a role: typing narrows the
 * list, ↑↓ move, enter picks, esc cancels, backspace edits the query.
 */
export interface PickerItem {
  /** What the filter matches and what is returned. */
  value: string;
  label: string;
  /** Muted text after the label. */
  detail?: string;
  /** Short coloured badges (role tags). */
  tags?: string[];
}

export class PickerState {
  query = "";
  index = 0;
  private shown: PickerItem[];

  constructor(
    private readonly items: readonly PickerItem[],
    private readonly filter: (query: string, items: readonly PickerItem[]) => PickerItem[],
    initial?: string,
  ) {
    this.shown = [...items];
    const at = initial ? this.shown.findIndex((i) => i.value === initial) : -1;
    this.index = Math.max(0, at);
  }

  get visible(): readonly PickerItem[] {
    return this.shown;
  }

  current(): PickerItem | undefined {
    return this.shown[this.index];
  }

  type(text: string): void {
    this.query += text;
    this.refilter();
  }

  backspace(): void {
    this.query = this.query.slice(0, -1);
    this.refilter();
  }

  move(delta: number): void {
    if (this.shown.length === 0) return;
    this.index = (this.index + delta + this.shown.length) % this.shown.length;
  }

  private refilter(): void {
    this.shown = this.query ? this.filter(this.query, this.items) : [...this.items];
    this.index = 0;
  }
}

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(";");
const paint = (hex: string, text: string) => `\x1b[38;2;${rgb(hex)}m${text}\x1b[39m`;
const muted = (t: string) => paint(COLORS.muted, t);

export const MAX_ROWS = 12;

export function renderPicker(width: number, title: string, state: PickerState, hint: string): string[] {
  const w = Math.max(10, width - 2);
  const rows = state.visible;
  // Keep the selected row in view.
  const start = Math.max(0, Math.min(state.index - Math.floor(MAX_ROWS / 2), rows.length - MAX_ROWS));
  const page = rows.slice(start, start + MAX_ROWS);
  const lines = [
    paint(COLORS.violet, title),
    `${paint(COLORS.cyan, "›")} ${state.query}${paint(COLORS.cyan, "▏")}${state.query ? "" : muted(" type to filter")}`,
    "",
  ];
  if (page.length === 0) lines.push(muted("  no match"));
  page.forEach((item, i) => {
    const selected = start + i === state.index;
    const tags = (item.tags ?? []).map((t) => paint(COLORS.pink, t)).join(" ");
    const text = `${selected ? paint(COLORS.cyan, "→") : " "} ${selected ? paint(COLORS.text, item.label) : item.label}${item.detail ? `  ${muted(item.detail)}` : ""}${tags ? `  ${tags}` : ""}`;
    lines.push(fitLine(text, w));
  });
  if (rows.length > MAX_ROWS) lines.push(muted(`  ${state.index + 1}/${rows.length}`));
  lines.push("", muted(hint));
  return lines.map((l) => fitLine(` ${l}`, width));
}

type Done = (value: string | undefined) => void;

/** Component for ctx.ui.custom(): returns the picked item's value, or undefined on esc. */
export function pickerComponent(title: string, state: PickerState, done: Done, requestRender: () => void, hint = "type to filter · ↑↓ move · enter pick · esc cancel") {
  return {
    render: (width: number) => renderPicker(width, title, state, hint),
    invalidate() {},
    handleInput(data: string) {
      if (matchesKey(data, Key.escape)) return done(undefined);
      if (matchesKey(data, Key.enter)) {
        // Enter on "no match" does nothing: only esc cancels (a hub would read undefined as "close").
        const picked = state.current();
        return picked ? done(picked.value) : undefined;
      }
      if (matchesKey(data, Key.up)) state.move(-1);
      else if (matchesKey(data, Key.down)) state.move(1);
      else if (matchesKey(data, Key.backspace)) state.backspace();
      else {
        const ch = decodeKittyPrintable(data) ?? (data.length === 1 && data >= " " && data !== "\x7f" ? data : undefined);
        if (ch) state.type(ch);
      }
      requestRender();
    },
  };
}
