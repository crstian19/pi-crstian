"""Builds the pi-crstian logo SVGs in assets/.

The mark is a 4x4 grid of separate square tiles (a blocky "P" plus an "i" whose
lower half is a terminal cursor). The wordmark is Lexend, converted to paths so
the SVGs do not depend on the font being installed.

    uv run --with fonttools --with brotli scripts/build-logo.py [path/to/Lexend.woff2]
"""

import sys
from io import BytesIO
import os
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets"
# Lexend variable font (SIL OFL, https://fonts.google.com/specimen/Lexend): pass its path
# as the first argument or in LOGO_FONT.
USAGE = "usage: build-logo.py <Lexend-VariableFont_wght.ttf|woff2>  (or set LOGO_FONT)"

TILE, GAP = 96, 16
PITCH = TILE + GAP
MARK = 4 * PITCH - GAP  # 432
CURSOR_H = 56  # the cursor is a short bar sitting on the bottom row's baseline

VIOLET, CYAN, PINK = "#7a5cff", "#3dd6ff", "#ff4fa3"
THEMES = {
    # name: (text and cursor colour, background used for previews and the favicon)
    "dark": ("#ededf6", "#000000"),
    "light": ("#161430", "#fcfcff"),
}

# (column, row, colour) of every full tile
TILES = [
    (0, 0, VIOLET), (1, 0, VIOLET), (2, 0, VIOLET),
    (0, 1, CYAN), (2, 1, VIOLET),
    (0, 2, CYAN), (1, 2, CYAN), (3, 2, PINK),
    (0, 3, CYAN),
]
CURSOR_CELL = (3, 3)


def mark_shapes(fg: str, x0: float = 0, y0: float = 0, gap: int = GAP) -> str:
    """Tiles as <rect>s. gap=0 merges them into the solid blocks used for small sizes."""
    tile = PITCH - gap
    rects = [
        f'<rect x="{x0 + c * PITCH:g}" y="{y0 + r * PITCH:g}" width="{tile}" height="{tile}" fill="{color}"/>'
        for c, r, color in TILES
    ]
    c, r = CURSOR_CELL
    cy = y0 + r * PITCH + tile - CURSOR_H
    rects.append(f'<rect x="{x0 + c * PITCH:g}" y="{cy:g}" width="{tile}" height="{CURSOR_H}" fill="{fg}"/>')
    return "\n  ".join(rects)


def load_font(path: Path, weight: int) -> TTFont:
    font = TTFont(path)
    if "fvar" in font:
        font = instancer.instantiateVariableFont(font, {"wght": weight})
    buf = BytesIO()
    font.flavor = None
    font.save(buf)
    buf.seek(0)
    return TTFont(buf)


def text_paths(font: TTFont, text: str, size: float, x: float, baseline: float) -> tuple[list[tuple[str, str]], float]:
    """One SVG path per character, laid out with the font's advance widths (no kerning)."""
    scale = size / font["head"].unitsPerEm
    cmap, glyphs, hmtx = font.getBestCmap(), font.getGlyphSet(), font["hmtx"]
    paths, pen_x = [], x
    for ch in text:
        name = cmap[ord(ch)]
        svg_pen = SVGPathPen(glyphs)
        glyphs[name].draw(TransformPen(svg_pen, (scale, 0, 0, -scale, pen_x, baseline)))
        paths.append((ch, svg_pen.getCommands()))
        pen_x += hmtx[name][0] * scale
    return paths, pen_x - x


def svg(width: float, height: float, body: str, bg: str | None = None, title: str = "pi-crstian") -> str:
    background = f'<rect width="100%" height="100%" fill="{bg}"/>\n  ' if bg else ""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width:g} {height:g}" role="img">\n'
        f"  <title>{title}</title>\n  {background}{body}\n</svg>\n"
    )


def main() -> None:
    font_path = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("LOGO_FONT")
    if not font_path:
        sys.exit(USAGE)
    font = load_font(Path(font_path), weight=600)
    OUT.mkdir(exist_ok=True)

    # Wordmark: x-height spans rows 1-2 of the mark, baseline on the bottom of row 2.
    x_height = font["OS/2"].sxHeight
    upm = font["head"].unitsPerEm
    size = (2 * PITCH - GAP) / x_height * upm
    baseline = 2 * PITCH + TILE
    text_x = MARK + 1.0 * PITCH
    paths, text_w = text_paths(font, "pi-crstian", size, text_x, baseline)
    descender = -font["hhea"].descent / upm * size
    pad = 48
    width = text_x + text_w + pad
    height = max(MARK, baseline + descender)

    for theme, (fg, bg) in THEMES.items():
        letters = "\n  ".join(
            f'<path fill="{VIOLET if ch == "-" else fg}" d="{d}"/>' for ch, d in paths
        )
        lockup = f'<g transform="translate({pad} {pad})">\n  {mark_shapes(fg)}\n  {letters}\n  </g>'
        (OUT / f"logo-{theme}.svg").write_text(svg(width + pad, height + 2 * pad, lockup))
        (OUT / f"logo-{theme}-bg.svg").write_text(svg(width + pad, height + 2 * pad, lockup, bg))
        mark = f'<g transform="translate({pad} {pad})">\n  {mark_shapes(fg)}\n  </g>'
        (OUT / f"mark-{theme}.svg").write_text(svg(MARK + 2 * pad, MARK + 2 * pad, mark))

    # Favicon: solid blocks (gaps blur at 16 px) on a black rounded square, readable on any tab bar.
    inset, solid = 64, 4 * PITCH
    side = solid + 2 * inset
    fav = (
        f'<rect width="{side}" height="{side}" rx="96" fill="#000000"/>\n  '
        f"{mark_shapes(THEMES['dark'][0], inset, inset, gap=0)}"
    )
    (OUT / "favicon.svg").write_text(svg(side, side, fav))
    print("wrote", ", ".join(sorted(p.name for p in OUT.glob("*.svg"))))


if __name__ == "__main__":
    main()
