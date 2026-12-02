"""Lightbox logo: a tissue section in pixel space (round dots), with a few red dots = an excluded region.

usage: python scripts/make_logo.py            writes docs/logo/*.svg (PNGs: scripts/render_logo_png.mjs)

Design S6 from slides/logo/make_logos2.py: an 8x7 grid of round dots in a round section shape, teal #5FD0C0, red
#E5484D for the excluded region. Files:
  lightbox-icon.svg              icon only, transparent background
  lightbox-icon-dark.svg         icon on the dark background (#111)
  lightbox-icon-light.svg        icon on white
  lightbox-logo-dark.svg         icon + "Lightbox" wordmark, white text on #111
  lightbox-logo-light.svg        icon + wordmark, dark text on white
  favicon-32.svg                 the full grid, square, for 32 px
  favicon-16.svg                 simplified 5x5 grid (2 px dots, 1 px gaps) that still reads at 16 px
"""
from pathlib import Path

TEAL, RED, DARK_BG, LIGHT_TEXT, DARK_TEXT = "#5FD0C0", "#E5484D", "#111111", "#FFFFFF", "#1C2B3A"
FONT = 'font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-weight="700"'
SHAPE = ["..####..", ".######.", "########", "########", "#######.", ".######.", "..####.."]
REDS = {(5, 3), (6, 3), (6, 4), (5, 4), (4, 5), (5, 5), (6, 2)}
OUT = Path(__file__).resolve().parent.parent / "docs" / "logo"


def dots(step=15, r=6, off=8):
    """The S6 grid: 8x7 dots, 125 x 110 user units."""
    out = []
    for j, row in enumerate(SHAPE):
        for i, ch in enumerate(row):
            if ch == "#":
                out.append(f'<circle cx="{off + i * step}" cy="{off + j * step}" r="{r}" fill="{RED if (i, j) in REDS else TEAL}"/>')
    return "".join(out)


def svg(w, h, body, bg=None):
    rect = f'<rect width="{w}" height="{h}" fill="{bg}"/>' if bg else ""
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">{rect}{body}</svg>\n'


def icon(bg=None, pad=10):
    w, h = 125 + 2 * pad, 125 + 2 * pad  # square; the 110-high grid centred vertically
    return svg(w, h, f'<g transform="translate({pad},{pad + 7.5})">{dots()}</g>', bg)


def logo(bg, text):
    # icon 110 high, wordmark baseline aligned to the dots' lower third
    return svg(470, 150, f'<g transform="translate(20,20)">{dots()}</g>'
                         f'<text x="170" y="96" {FONT} font-size="64" fill="{text}">Lightbox</text>', bg)


def favicon32():
    # 8x7 grid on 32 px: 4 px pitch, r = 1.6 (dots of ~3 px with ~1 px gaps)
    body = "".join(f'<circle cx="{2 + i * 4}" cy="{3.5 + j * 4}" r="1.6" fill="{RED if (i, j) in REDS else TEAL}"/>'
                   for j, row in enumerate(SHAPE) for i, ch in enumerate(row) if ch == "#")
    return svg(32, 32, body)


def favicon16():
    # at 16 px the 8x7 round dots blur into one blob, so: a 5x5 round section of 2 px square "pixels" with 1 px gaps
    # (pitch 3 px), the excluded region as 3 red pixels at the right
    shape = [".###.", "#####", "#####", "#####", ".###."]
    reds = {(3, 1), (4, 2), (3, 2)}
    body = "".join(f'<rect x="{1 + i * 3}" y="{1 + j * 3}" width="2" height="2" fill="{RED if (i, j) in reds else TEAL}"/>'
                   for j, row in enumerate(shape) for i, ch in enumerate(row) if ch == "#")
    return svg(16, 16, body)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    files = {
        "lightbox-icon.svg": icon(),
        "lightbox-icon-dark.svg": icon(DARK_BG),
        "lightbox-icon-light.svg": icon("#FFFFFF"),
        "lightbox-logo-dark.svg": logo(DARK_BG, LIGHT_TEXT),
        "lightbox-logo-light.svg": logo("#FFFFFF", DARK_TEXT),
        "favicon-32.svg": favicon32(),
        "favicon-16.svg": favicon16(),
    }
    for name, text in files.items():
        (OUT / name).write_text(text)
    print("wrote", ", ".join(files), "to", OUT)
