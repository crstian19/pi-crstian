/**
 * The pi-crstian logo for the terminal, as a grid of cells (character + colour).
 *
 * Pixels are drawn with half blocks: one terminal cell is 1 pixel wide and
 * 2 pixels tall, and a cell is about twice as tall as it is wide, so pixels
 * come out square. The mark is the 4x4 tile monogram of assets/logo-*.svg
 * (3x3-pixel tiles, 1-pixel gaps); the wordmark is a hand-drawn pixel font.
 */

export const COLORS = {
  violet: "#7a5cff",
  cyan: "#3dd6ff",
  pink: "#ff4fa3",
  text: "#ededf6",
  muted: "#8f8aa8",
} as const;

export interface Cell {
  ch: string;
  /** Foreground colour, or undefined for a blank cell. */
  fg?: string;
}

type Bitmap = (string | undefined)[][]; // [y][x] → colour of the pixel, undefined = empty

const TILE = 3;
const PITCH = 4;

/** Colour of every full tile, by [row][column]; the cursor sits in row 3, column 3. */
const TILES: (keyof typeof COLORS | null)[][] = [
  ["violet", "violet", "violet", null],
  ["cyan", null, "violet", null],
  ["cyan", "cyan", null, "pink"],
  ["cyan", null, null, null],
];

function blank(w: number, h: number): Bitmap {
  return Array.from({ length: h }, () => Array.from({ length: w }, () => undefined));
}

function fill(b: Bitmap, x: number, y: number, w: number, h: number, color: string): void {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) b[yy][xx] = color;
}

export function markBitmap(cursorColor: string = COLORS.text): Bitmap {
  const size = 4 * PITCH - 1; // 15
  const b = blank(size, size);
  TILES.forEach((row, r) =>
    row.forEach((c, col) => {
      if (c) fill(b, col * PITCH, r * PITCH, TILE, TILE, COLORS[c]);
    }),
  );
  // Cursor: a short bar on the bottom edge of the last cell
  fill(b, 3 * PITCH, 3 * PITCH + 1, TILE, 2, cursorColor);
  return b;
}

/**
 * Lowercase pixel font with 2-pixel strokes, 13 rows: 0-2 ascender, 3-9 x-height
 * (baseline under row 9), 10-12 descender. Missing rows are blank.
 */
const G = (rows: Record<number, string>): string[] => Array.from({ length: 13 }, (_, i) => rows[i] ?? "");
const GLYPHS: Record<string, string[]> = {
  p: G({ 3: "######.", 4: "#######", 5: "##...##", 6: "##...##", 7: "##...##", 8: "#######", 9: "######.", 10: "##", 11: "##", 12: "##" }),
  i: G({ 0: "##", 1: "##", 3: "##", 4: "##", 5: "##", 6: "##", 7: "##", 8: "##", 9: "##" }),
  "-": G({ 6: "####", 7: "####" }),
  c: G({ 3: ".#####", 4: "######", 5: "##", 6: "##", 7: "##", 8: "######", 9: ".#####" }),
  r: G({ 3: "#####", 4: "#####", 5: "##", 6: "##", 7: "##", 8: "##", 9: "##" }),
  s: G({ 3: ".#####", 4: "######", 5: "##", 6: "######", 7: "....##", 8: "######", 9: "#####." }),
  t: G({ 1: ".##", 2: ".##", 3: "#####", 4: "#####", 5: ".##", 6: ".##", 7: ".##", 8: ".####", 9: "..###" }),
  a: G({ 3: "######.", 4: "#######", 5: ".....##", 6: ".######", 7: "##...##", 8: "#######", 9: ".######" }),
  n: G({ 3: "######.", 4: "#######", 5: "##...##", 6: "##...##", 7: "##...##", 8: "##...##", 9: "##...##" }),
};
const GLYPH_ROWS = 13;
const GLYPH_GAP = 2;
/** First x-height row of a glyph. */
const X_HEIGHT_TOP = 3;

export function wordmarkBitmap(text: string, color: string = COLORS.text, accent: string = COLORS.violet): Bitmap {
  const glyphs = [...text].map((ch) => {
    const g = GLYPHS[ch];
    if (!g) throw new Error(`no glyph for ${JSON.stringify(ch)}`);
    return { ch, rows: g, width: Math.max(...g.map((r) => r.length)) };
  });
  const width = glyphs.reduce((w, g) => w + g.width, 0) + (glyphs.length - 1) * GLYPH_GAP;
  const b = blank(width, GLYPH_ROWS);
  let x = 0;
  for (const g of glyphs) {
    g.rows.forEach((row, y) => {
      [...row].forEach((px, dx) => {
        if (px === "#") b[y][x + dx] = g.ch === "-" ? accent : color;
      });
    });
    x += g.width + GLYPH_GAP;
  }
  return b;
}

/** Pastes `src` into `dst` at pixel (x, y). */
function paste(dst: Bitmap, src: Bitmap, x: number, y: number): void {
  src.forEach((row, sy) => row.forEach((c, sx) => {
    if (c) dst[y + sy][x + sx] = c;
  }));
}

/** Turns a bitmap with an even number of rows into cells using ▀ ▄ █. */
export function toCells(b: Bitmap): Cell[][] {
  const rows: Cell[][] = [];
  for (let y = 0; y < b.length; y += 2) {
    const top = b[y];
    const bottom = b[y + 1] ?? [];
    rows.push(
      top.map((t, x) => {
        const u = bottom[x];
        if (t && u) return t === u ? { ch: "█", fg: t } : { ch: "▀", fg: t }; // two colours in one cell: keep the top one
        if (t) return { ch: "▀", fg: t };
        if (u) return { ch: "▄", fg: u };
        return { ch: " " };
      }),
    );
  }
  return rows;
}

export interface LogoLayout {
  cells: Cell[][];
  width: number;
}

/**
 * Mark plus wordmark when `maxWidth` allows it, otherwise the mark alone.
 * The wordmark's x-height lines up with tile rows 1-2, as in the SVG lockup.
 */
export function logo(maxWidth: number, cursorColor?: string): LogoLayout {
  const mark = markBitmap(cursorColor);
  const word = wordmarkBitmap("pi-crstian");
  const gap = 6;
  const markH = mark.length + 1; // 16 rows → 8 lines
  const withWord = mark[0].length + gap + word[0].length;
  if (withWord > maxWidth) {
    const b = blank(mark[0].length, markH);
    paste(b, mark, 0, 0);
    return { cells: toCells(b), width: mark[0].length };
  }
  const b = blank(withWord, markH);
  paste(b, mark, 0, 0);
  // x-height starts on tile row 1 (pixel row 4) and ends with tile row 2, as in the SVG lockup
  paste(b, word, mark[0].length + gap, PITCH - X_HEIGHT_TOP);
  return { cells: toCells(b), width: withWord };
}

const hexToRgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

/** ANSI truecolor rendering of a cell grid, one string per line. */
export function toAnsi(cells: Cell[][], indent = 0): string[] {
  return cells.map((row) => {
    let out = " ".repeat(indent);
    let current: string | undefined;
    for (const c of row) {
      if (c.fg !== current) {
        out += c.fg ? `\x1b[38;2;${hexToRgb(c.fg).join(";")}m` : "\x1b[39m";
        current = c.fg;
      }
      out += c.ch;
    }
    return `${out}\x1b[39m`.replace(/\s+\x1b\[39m$/, "\x1b[39m");
  });
}
