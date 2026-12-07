#!/usr/bin/env python3
"""
The 「鹤」 avatar, layered for the idle motion (iter-1203 动画迭代, 2026-12-03).

The cleaned felt-crane figure (the same clean-up as gen-crane-figure.py: 585 × 798 crop of the user's concept art,
despill, 1.5 px alpha erode) is cut into five layers that the avatar moves separately:

  wingr  right wing (behind everything; the beak that overlapped it is cut out and the hole refilled from the wing)
  leg    the bent (raised) leg, behind the body — tucked up for 「单脚站」
  head   head + neck, cut from the body at the chest and extended 55 px down behind it (real pixels, hidden at rest)
  body   body, tail and the standing leg; the part under the left wing is refilled so a flap never shows a hole
  wingl  left wing, in front

Cut lines are hand-traced polygons in the 585 × 798 crop (both colours share the pose), feathered 1.5 px so the seams
blend; holes are filled with a push-pull pyramid (alpha-weighted averages, Pillow only, no numpy). Pivots (where each
part turns) are in the same pixels. Output, per colour and part, each layer cropped to its own box:

  ui/src/avatar/assets/plush/crane-layer-{white,black}-{wingr,leg,head,body,wingl}-{512,256,128}.webp
  ui/src/avatar/craneLayers.ts   (generated: imports, layer boxes and pivots in the avatar's 100-box)

At rest the five layers composite back to the single figure (see --check: max channel difference over opaque pixels).
Usage:  python3 scripts/assets/gen-crane-layers.py /path/to/avatar-concepts [--check] [--preview out.png]
"""
import importlib.util, os, sys, tempfile
from PIL import Image, ImageChops, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "..")
OUT = os.path.join(ROOT, "ui", "src", "avatar", "assets", "plush")
TS = os.path.join(ROOT, "ui", "src", "avatar", "craneLayers.ts")
_spec = importlib.util.spec_from_file_location("fig", os.path.join(HERE, "gen-crane-figure.py"))
fig = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fig)

W, H = fig.BOX[0], fig.BOX[1]          # 585 × 798
K, X0, Y0 = fig.K, fig.X0, fig.Y0      # px → 100-box units (before the shared fit)
SIDES = (512, 256, 128)
ORDER = ("wingr", "leg", "head", "body", "wingl")  # back to front

HEAD = [(264, 0), (440, 0), (440, 104), (452, 118), (480, 139), (498, 154), (502, 166), (498, 177), (490, 177), (470, 166),
        (440, 154), (418, 150), (408, 180), (410, 200), (420, 237), (450, 290), (470, 330), (484, 365), (484, 380), (312, 380),
        (312, 335), (300, 300), (290, 250), (280, 200), (272, 150), (270, 60)]
NECK_CUT = 326          # the body covers the neck below this line (the head layer continues behind it to y 380)
WING_L = [(0, 0), (264, 0), (270, 60), (272, 150), (280, 200), (290, 250), (300, 300), (312, 335), (322, 400), (312, 442),
          (262, 460), (200, 456), (150, 428), (110, 408), (60, 402), (0, 398)]
WING_R = [(432, 0), (585, 0), (585, 402), (482, 402), (484, 365), (470, 330), (450, 290), (420, 237), (410, 200), (420, 170),
          (416, 120)]
LEG = [(298, 602), (326, 586), (384, 618), (444, 648), (444, 742), (360, 742), (352, 690), (330, 662), (300, 642)]
# where the body would be under the left wing (body ellipse + tail), refilled in the body layer
BODY_UNDER = {"ellipse": (148, 318, 488, 604), "tail": [(36, 404), (176, 396), (196, 560), (120, 594), (36, 524)]}
# the part of the beak that lies over the right wing: refilled from the wing in the wing layer
WING_UNDER_BEAK = [(440, 104), (452, 118), (480, 139), (498, 154), (502, 166), (498, 177), (490, 177), (470, 166), (440, 154)]  # the beak, x ≥ 430

# pivots (crop px): where each part turns
PIVOT = {"wingl": (306, 408), "wingr": (478, 340), "head": (352, 352), "leg": (312, 600), "body": (290, 790)}


def poly(points, blur=1.5):
    m = Image.new("L", (W, H), 0)
    ImageDraw.Draw(m).polygon(points, fill=255)
    return m.filter(ImageFilter.GaussianBlur(blur)) if blur else m


def body_under():
    m = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(m)
    d.ellipse(BODY_UNDER["ellipse"], fill=255)
    d.polygon(BODY_UNDER["tail"], fill=255)
    return m


def shrink(m, r):
    return m.filter(ImageFilter.MinFilter(2 * r + 1))


def binary(a, t=8):
    return a.point(lambda v: 255 if v >= t else 0)


def push_pull(img, known):
    """Fill every pixel from the alpha-weighted average of the `known` pixels around it (coarse-to-fine pyramid)."""
    cur = img.copy()
    cur.putalpha(known)
    if min(cur.size) <= 2:
        return cur
    half = (max(1, cur.size[0] // 2), max(1, cur.size[1] // 2))
    small = cur.convert("RGBa").resize(half, Image.BOX).convert("RGBA")
    filled = push_pull(small, binary(small.getchannel("A"), 1))
    up = filled.resize(cur.size, Image.BILINEAR)
    up.putalpha(255)
    return Image.alpha_composite(up, cur)


def grow(m, r):
    return m.filter(ImageFilter.MaxFilter(2 * r + 1))


def layers(src):
    """The cuts partition the figure exactly (hard edges: no see-through seam at rest; the 512 / 256 / 128 downscale
    smooths them). Where a part hides more of the one behind it, that one keeps the hidden pixels (the neck runs on to
    y 380 behind the body, the raised leg 3 px up under it) or gets them refilled (body under the left wing, wing behind
    the beak), so a moving part never opens a hole."""
    full = Image.open(src).convert("RGBA")
    a = full.getchannel("A")
    hard = {k: poly(v, 0) for k, v in {"head": HEAD, "wingl": WING_L, "wingr": WING_R, "leg": LEG}.items()}
    out = {}

    def take(mask):
        im = full.copy()
        im.putalpha(ImageChops.multiply(a, mask))
        return im

    out["wingl"] = take(hard["wingl"])
    out["leg"] = take(ImageChops.subtract(grow(hard["leg"], 3), hard["wingl"]))
    # head: feathered against the wing behind it, reaching under the left wing and (to y 380) under the body
    out["head"] = take(ImageChops.subtract(hard["head"], hard["wingl"]))
    # right wing: reaches under the head's edge; the patch hidden behind the beak is refilled from the wing
    wr = ImageChops.subtract(hard["wingr"], hard["head"])
    wing = take(wr)
    # only where the wing itself runs on under the beak: the beak ∩ the wing's silhouette closed over the beak's width
    wing_sil = shrink(grow(binary(ImageChops.multiply(a, wr), 128), 14), 14)
    hole = ImageChops.multiply(ImageChops.multiply(poly(WING_UNDER_BEAK, 0), wing_sil), binary(a))
    fill = push_pull(full, binary(ImageChops.multiply(a, ImageChops.subtract(hard["wingr"], grow(hard["head"], 2))), 200))
    fill.putalpha(ImageChops.multiply(hole, a))
    out["wingr"] = Image.alpha_composite(fill, wing)
    # body: everything else — feathered against the head (above the neck cut), right wing and leg behind it, reaching
    # under the left wing; the part of the body / tail hidden under the left wing is refilled
    head_cut = ImageChops.multiply(hard["head"], poly([(0, 0), (W, 0), (W, NECK_CUT), (0, NECK_CUT)], 2.5))
    rest = Image.new("L", (W, H), 255)
    for m in (head_cut, hard["wingr"], hard["leg"], hard["wingl"]):
        rest = ImageChops.subtract(rest, m)
    body = take(rest)
    under = ImageChops.multiply(hard["wingl"], body_under())
    known = binary(ImageChops.multiply(body.getchannel("A"), ImageChops.invert(grow(hard["wingl"], 4))), 230)
    bfill = push_pull(full, known)
    bfill.putalpha(under.filter(ImageFilter.GaussianBlur(3)))
    out["body"] = Image.alpha_composite(bfill, body)
    return full, out


def bbox(im, pad=2):
    b = im.getchannel("A").point(lambda v: 255 if v > 2 else 0).getbbox()
    return (max(0, b[0] - pad), max(0, b[1] - pad), min(W, b[2] + pad), min(H, b[3] + pad))


def composite(out):
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    for p in ORDER:
        canvas = Image.alpha_composite(canvas, out[p])
    return canvas


def u(v):
    return round(v, 3)


def main():
    args = [x for x in sys.argv[1:] if not x.startswith("--")]
    src = args[0] if args else "."
    check = "--check" in sys.argv
    preview = sys.argv[sys.argv.index("--preview") + 1] if "--preview" in sys.argv else None
    tmp = tempfile.mkdtemp()
    boxes = {}
    imports = []
    outs = {}
    for color, name in fig.SRC.items():
        f = os.path.join(tmp, f"{color}.png")
        fig.clean(os.path.join(src, name), f)
        full, out = layers(f)
        outs[color] = out
        if check:
            diff = ImageChops.difference(composite(out), full)
            mx = 0
            px, al = diff.load(), full.getchannel("A").load()
            for y in range(H):
                for x in range(W):
                    if al[x, y] > 250:
                        mx = max(mx, max(px[x, y][:3]))
            print(f"{color}: rest composite vs figure, max RGB diff over opaque pixels = {mx}")
        if preview and color == "white":
            sheet = Image.new("RGBA", (W * 3, H), (110, 160, 110, 255))
            sheet.alpha_composite(composite(out), (0, 0))
            sheet.alpha_composite(full, (W, 0))
            tint = {"wingl": (255, 80, 80), "wingr": (80, 80, 255), "head": (255, 200, 0), "leg": (0, 220, 220), "body": (200, 200, 200)}
            for p in ORDER:
                t = Image.new("RGBA", (W, H), tint[p] + (0,))
                t.putalpha(out[p].getchannel("A"))
                sheet.alpha_composite(t, (W * 2, 0))
            sheet.convert("RGB").save(preview)
    for p in ORDER:  # one box per part for both colours (the union), so the black and white layers line up
        bs = [bbox(outs[c][p]) for c in outs]
        boxes[p] = (min(b[0] for b in bs), min(b[1] for b in bs), max(b[2] for b in bs), max(b[3] for b in bs))
    for color, out in outs.items():
        for p in ORDER:
            crop = out[p].crop(boxes[p])
            for side in SIDES:
                s = side / H
                im = crop.resize((max(1, round(crop.size[0] * s)), max(1, round(crop.size[1] * s))), Image.LANCZOS)
                im.save(os.path.join(OUT, f"crane-layer-{color}-{p}-{side}.webp"), "WEBP", quality=88, method=6)
                imports.append((color, p, side))
    lines = [
        "/**",
        " * GENERATED by scripts/assets/gen-crane-layers.py — do not edit by hand.",
        " * The 「鹤」 figure cut into five layers (back to front: right wing, raised leg, head + neck, body, left wing) for the",
        " * idle motion. Boxes and pivots are in the avatar's 100-box before the shared fit (same frame as CRANE_FIGURE_BOX).",
        " */",
    ]
    var = lambda c, p, s: f"{c}{p.capitalize()}{s}"
    for c, p, s in imports:
        # plain import (madge/arch can resolve it); ui/vite.config.ts keeps crane-layer-*.webp out of base64 inlining,
        # so the small layers stay files (fetched only when a crane moves) instead of bloating the JS chunk
        lines.append(f'import {var(c, p, s)} from "./assets/plush/crane-layer-{c}-{p}-{s}.webp";')
    lines.append("")
    lines.append('export type CraneLayerId = "wingr" | "leg" | "head" | "body" | "wingl";')
    lines.append("/** Back to front. */")
    lines.append(f"export const CRANE_LAYER_ORDER: readonly CraneLayerId[] = {list(ORDER)!r};".replace("'", '"'))
    lines.append("/** Per layer: its box and the point it turns about (100-box units), and its rasters [512, 256, 128] per colour. */")
    lines.append("export const CRANE_LAYERS: Record<CraneLayerId, { x: number; y: number; w: number; h: number; pivot: readonly [number, number];")
    lines.append("  href: { white: readonly [string, string, string]; black: readonly [string, string, string] } }> = {")
    for p in ORDER:
        x0, y0, x1, y1 = boxes[p]
        pv = PIVOT[p]
        hw = ", ".join(var("white", p, s) for s in SIDES)
        hb = ", ".join(var("black", p, s) for s in SIDES)
        lines.append(f"  {p}: {{ x: {u(X0 + x0 * K)}, y: {u(Y0 + y0 * K)}, w: {u((x1 - x0) * K)}, h: {u((y1 - y0) * K)}, "
                     f"pivot: [{u(X0 + pv[0] * K)}, {u(Y0 + pv[1] * K)}],")
        lines.append(f"    href: {{ white: [{hw}], black: [{hb}] }} }},")
    lines.append("};")
    with open(TS, "w") as fh:
        fh.write("\n".join(lines) + "\n")
    print("wrote", TS)


if __name__ == "__main__":
    main()
