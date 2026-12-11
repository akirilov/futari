#!/usr/bin/env python3
"""
Generates CC0-derived alternate Riichi Mahjong tile SVG sets and standalone tile backs
from `apps/web/public/tiles/regular/` (FluffyStuff CC0 Public Domain SVGs).

Run: python3 scripts/generate-tile-sets.py
"""
from pathlib import Path
import re
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
TILES_DIR = ROOT / "apps" / "web" / "public" / "tiles"
REGULAR_DIR = TILES_DIR / "regular"

# Semantic color slots in `regular/*.svg`:
#   face:    #f5f0eb (Front.svg base rect)
#   back:    #ff3737 (Back.svg base rect)
#   black:   #000000 (Manzu numerals, Pinzu/Souzu outlines)
#   crimson: #b93c3c (Manzu 萬, Chun, Pinzu/Souzu red accents)
#   green:   #004900 (Souzu bamboo, Hatsu)
#   indigo:  #142896, #19328c, #000037 (Pinzu circles, Winds)
#   akadora: #d71e1e (Man5-Dora, Pin5-Dora, Sou5-Dora)
#   cutout:  #ffffff (Inner negative-space cutouts in Pinzu/Souzu glyphs)

TILE_SETS = {
    "black_gold": {
        "face": "#101218",
        "back": "#14161f",
        "inner_border": ("#d4af37", 0.55),
        "back_border": ("#d4af37", 0.72),
        "is_dark": True,
        "map": {
            "#000000": "#f3d27a",  # Champagne gold numerals & outlines
            "#b93c3c": "#d49b2a",  # Burnished warm gold 萬 / Chun / red accents
            "#004900": "#e5be5a",  # Bright antique gold Souzu / Hatsu
            "#142896": "#f5dc8e",  # Pale gold Winds / Pinzu
            "#19328c": "#f5dc8e",
            "#000037": "#e8c468",
            "#d71e1e": "#ef4444",  # Jewel crimson Akadora
            "#ffffff": "#101218",  # Dark lacquer negative-space cutouts
        },
    },
    "vintage_bone": {
        "face": "#f4e7c8",
        "back": "#b87d24",
        "inner_border": ("#c5a870", 0.35),
        "back_border": ("#f6dea8", 0.4),
        "is_dark": False,
        "map": {
            "#000000": "#1c1917",
            "#b93c3c": "#b33025",
            "#004900": "#14532d",
            "#142896": "#1e3a5f",
            "#19328c": "#1e3a5f",
            "#000037": "#172554",
            "#d71e1e": "#dc2626",
            "#ffffff": "#f4e7c8",
        },
    },
    "midnight_jade": {
        "face": "#101b30",
        "back": "#1a3668",
        "inner_border": ("#60a5fa", 0.32),
        "back_border": ("#93c5fd", 0.45),
        "is_dark": True,
        "map": {
            "#000000": "#f1f5f9",  # Crisp silver-white numerals & outlines
            "#b93c3c": "#fb7185",  # Soft coral-rose 萬 / Chun / red accents
            "#004900": "#34d399",  # Luminous emerald-jade Souzu / Hatsu
            "#142896": "#60a5fa",  # Sky-ice Winds / Pinzu
            "#19328c": "#60a5fa",
            "#000037": "#38bdf8",
            "#d71e1e": "#ff3b5c",  # Vivid neon-crimson Akadora
            "#ffffff": "#101b30",  # Deep navy negative-space cutouts
        },
    },
    "sakura": {
        "face": "#fff7fa",
        "back": "#be3b6e",
        "inner_border": ("#f472b6", 0.32),
        "back_border": ("#fbcfe8", 0.45),
        "is_dark": False,
        "map": {
            "#000000": "#3b2335",  # Deep plum-charcoal
            "#b93c3c": "#d9467a",  # Blossom rose
            "#004900": "#0f766e",  # Sage teal
            "#142896": "#4f46e5",  # Twilight indigo
            "#19328c": "#4f46e5",
            "#000037": "#4338ca",
            "#d71e1e": "#e11d48",  # Ruby Akadora
            "#ffffff": "#fff7fa",
        },
    },
    "colorblind": {
        "face": "#ffffff",
        "back": "#334155",
        "inner_border": ("#94a3b8", 0.35),
        "back_border": ("#cbd5e1", 0.45),
        "is_dark": False,
        "map": {
            "#000000": "#111827",  # Deep charcoal
            "#b93c3c": "#d55e00",  # Okabe-Ito vermilion
            "#004900": "#009e73",  # Okabe-Ito bluish-green
            "#142896": "#0072b2",  # Okabe-Ito blue
            "#19328c": "#0072b2",
            "#000037": "#005a8d",
            "#d71e1e": "#cc3399",  # Vivid magenta-rose Akadora (distinct from vermilion & green)
            "#ffffff": "#ffffff",
        },
    },
}

STANDALONE_BACKS = {
    "red": ("#d92b2b", ("#fecaca", 0.38)),
    "emerald": ("#15803d", ("#bbf7d0", 0.38)),
    "blue": ("#1d4ed8", ("#bfdbfe", 0.42)),
    "gold": ("#c48b22", ("#fef08a", 0.48)),
    "obsidian": ("#14161f", ("#d4af37", 0.72)),
    "sakura": ("#be3b6e", ("#fbcfe8", 0.45)),
}

HEX_RE = re.compile(r"#[0-9a-fA-F]{6}")


def remap_body_colors(svg_text: str, color_map: dict[str, str]) -> str:
    """Remaps hex colors strictly inside the rendered layer (after </defs> / </metadata>)."""
    split_marker = "<g"
    idx = svg_text.find(split_marker)
    if idx < 0:
        return svg_text
    head = svg_text[:idx]
    body = svg_text[idx:]

    def repl(match: re.Match[str]) -> str:
        c = match.group(0).lower()
        return color_map.get(c, match.group(0))

    return head + HEX_RE.sub(repl, body)


def inject_inner_border(svg_text: str, stroke_color: str, stroke_opacity: float) -> str:
    border_rect = (
        f'\n    <rect x="14" y="666.3" width="272" height="372.5" rx="28" ry="28" '
        f'style="fill:none;stroke:{stroke_color};stroke-width:5;stroke-opacity:{stroke_opacity}" />\n'
    )
    closing = "  </g>\n</svg>"
    if closing in svg_text:
        return svg_text.replace(closing, border_rect + closing, 1)
    return svg_text.replace("</g>", border_rect + "</g>", 1)


def generate_front_svg(regular_front: str, face_hex: str, is_dark: bool, border: tuple[str, float] | None) -> str:
    out = remap_body_colors(regular_front, {"#f5f0eb": face_hex})
    if is_dark:
        # Soften top specular highlight on dark tile faces just like FluffyStuff's black/Front.svg
        out = out.replace("fill:#ffffff;fill-opacity:1", "fill:#ffffff;fill-opacity:0.16")
        out = out.replace("fill:#000000;fill-opacity:0.19607843", "fill:#000000;fill-opacity:0.55")
    if border:
        out = inject_inner_border(out, border[0], border[1])
    return out


def generate_back_svg(regular_back: str, back_hex: str, border: tuple[str, float] | None) -> str:
    out = remap_body_colors(regular_back, {"#ff3737": back_hex})
    if back_hex in ("#14161f", "#1a3668"):
        out = out.replace("fill:#ffffff;fill-opacity:0.78431373", "fill:#ffffff;fill-opacity:0.18")
    if border:
        out = inject_inner_border(out, border[0], border[1])
    return out


def main() -> None:
    regular_svgs = sorted(REGULAR_DIR.glob("*.svg"))
    assert len(regular_svgs) == 39, f"Expected 39 SVGs in regular/, found {len(regular_svgs)}"

    regular_front = (REGULAR_DIR / "Front.svg").read_text(encoding="utf-8")
    regular_back = (REGULAR_DIR / "Back.svg").read_text(encoding="utf-8")

    total_written = 0

    for set_id, cfg in TILE_SETS.items():
        out_dir = TILES_DIR / set_id
        out_dir.mkdir(parents=True, exist_ok=True)

        for src in regular_svgs:
            name = src.name
            if name == "Front.svg":
                rendered = generate_front_svg(
                    regular_front, cfg["face"], cfg["is_dark"], cfg.get("inner_border")
                )
            elif name == "Back.svg":
                rendered = generate_back_svg(regular_back, cfg["back"], cfg.get("back_border"))
            else:
                raw = src.read_text(encoding="utf-8")
                rendered = remap_body_colors(raw, cfg["map"])

            # Validate XML well-formedness
            ET.fromstring(rendered)
            (out_dir / name).write_text(rendered, encoding="utf-8")
            total_written += 1

    backs_dir = TILES_DIR / "backs"
    backs_dir.mkdir(parents=True, exist_ok=True)
    for back_id, (back_hex, border) in STANDALONE_BACKS.items():
        rendered = generate_back_svg(regular_back, back_hex, border)
        ET.fromstring(rendered)
        (backs_dir / f"{back_id}.svg").write_text(rendered, encoding="utf-8")
        total_written += 1

    print(
        f"Generated {total_written} validated SVG files across {len(TILE_SETS)} tile sets + {len(STANDALONE_BACKS)} standalone backs."
    )


if __name__ == "__main__":
    main()
