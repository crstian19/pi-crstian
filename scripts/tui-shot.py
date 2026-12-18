"""Renders a `tmux capture-pane -p -e` dump (ANSI colours, half blocks) to a PNG.

    tmux capture-pane -t <session> -p -e > screen.ansi
    uv run --with pillow scripts/tui-shot.py screen.ansi screen.png
"""

import re
import sys

from PIL import Image, ImageDraw, ImageFont

CELL_W, CELL_H = 10, 20
ESC = re.compile(r"\x1b\[([0-9;:]*)([A-Za-z])")
BASE16 = [(0, 0, 0), (205, 0, 0), (0, 205, 0), (205, 205, 0), (0, 0, 238), (205, 0, 205), (0, 205, 205), (229, 229, 229),
          (127, 127, 127), (255, 0, 0), (0, 255, 0), (255, 255, 0), (92, 92, 255), (255, 0, 255), (0, 255, 255), (255, 255, 255)]


def c256(n: int) -> tuple[int, int, int]:
    if n < 16:
        return BASE16[n]
    if n < 232:
        n -= 16
        return (n // 36 * 51, n // 6 % 6 * 51, n % 6 * 51)
    v = 8 + (n - 232) * 10
    return (v, v, v)


def main(src: str, dst: str) -> None:
    lines = open(src, encoding="utf-8", errors="replace").read().split("\n")
    cols = max(1, max(len(ESC.sub("", l)) for l in lines))
    img = Image.new("RGB", (cols * CELL_W + 20, len(lines) * CELL_H + 20), "#0b0b10")
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype("/usr/share/fonts/TTF/DejaVuSansMono.ttf", 15)
    except OSError:
        font = ImageFont.load_default()
    default = (220, 220, 220)
    for y, line in enumerate(lines):
        fg, x, i = default, 0, 0
        while i < len(line):
            m = ESC.match(line, i)
            if m:
                if m.group(2) == "m":
                    p = [int(t) if t else 0 for t in re.split("[;:]", m.group(1))] or [0]
                    j = 0
                    while j < len(p):
                        if p[j] in (0, 39):
                            fg = default
                        elif p[j] == 38 and j + 1 < len(p) and p[j + 1] == 2:
                            fg = tuple(p[j + 2:j + 5])
                            j += 4
                        elif p[j] == 38 and j + 1 < len(p) and p[j + 1] == 5:
                            fg = c256(p[j + 2])
                            j += 2
                        elif 30 <= p[j] <= 37:
                            fg = c256(p[j] - 30)
                        elif 90 <= p[j] <= 97:
                            fg = c256(p[j] - 82)
                        j += 1
                i = m.end()
                continue
            ch, x0, y0 = line[i], 10 + x * CELL_W, 10 + y * CELL_H
            if ch == "█":
                draw.rectangle([x0, y0, x0 + CELL_W - 1, y0 + CELL_H - 1], fill=fg)
            elif ch == "▀":
                draw.rectangle([x0, y0, x0 + CELL_W - 1, y0 + CELL_H // 2 - 1], fill=fg)
            elif ch == "▄":
                draw.rectangle([x0, y0 + CELL_H // 2, x0 + CELL_W - 1, y0 + CELL_H - 1], fill=fg)
            elif ch != " ":
                draw.text((x0, y0 + 1), ch, fill=fg, font=font)
            x += 1
            i += 1
    img.save(dst)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
