#!/usr/bin/env python3
"""
The 「鹤」 Bot avatar, v2 (2026-12-03, user pick 「全身」 / concept B): the user's felt crane figure rasters.

Input (not in the repo, the user's concept art, 1024² RGBA):
  <src>/crane-avatar-B-full.png   white crane, one leg, wings spread (a faint green rounded-frame ghost around it)
  <src>/crane-avatar-B-black.png  the same pose as a black crane with a white neck stripe
Output (ui/src/avatar/assets/plush/):
  crane-figure-{white,black}-{512,256,128}.webp   the full figure, cropped to the subject's bounding box (585×798),
                                                   longest side 512 / 256 / 128
  crane-head-{white,black}-{128,64}.webp           head-and-neck close-up (240² crop of the same picture) for ≤ 24 px
and prints the numbers ui/src/avatar/craneFigure.tsx carries (eye boxes, the silhouette path in the 100-box).

Clean-up, ImageMagick (`convert`) + Pillow, no numpy:
  1. crop to the alpha bounding box of the subject component (8% alpha threshold, 8-connected) — this drops the
     frame-ghost corners, which are separate components outside that box;
  2. despill: the cut-out edge carries a 1–2 px green/teal rim from the generator's matte; pixels whose green or blue
     exceeds red (no real teal in the art: white / grey / black felt, red crown, pink-grey legs) are set to grey(R);
  3. erode alpha by 1.5 px so the rim is gone, and zero alpha below 3%;
  4. the head close-up keeps only head + neck: the wing behind the beak is cut by a hand-traced polygon around the beak
     (per colour: the black crane's beak is longer) plus a luminance key in that corner, and the neck fades out at
     the bottom.
Usage:  python3 scripts/assets/gen-crane-figure.py /path/to/avatar-concepts
"""
import os, subprocess, sys, tempfile
from PIL import Image, ImageChops, ImageDraw, ImageFilter

OUT = os.path.join(os.path.dirname(__file__), "..", "..", "ui", "src", "avatar", "assets", "plush")
SRC = {"white": "crane-avatar-B-full.png", "black": "crane-avatar-B-black.png"}
BOX = (585, 798, 221, 157)  # subject bounding box in the 1024² concepts (both colours)
HEAD = (240, 240, 262, 0)   # head close-up, in the cropped figure
# Figure placement in the avatar's 100-box (before the shared fit): 92 units tall, centred, top at 4.
K = 92 / BOX[1]
X0, Y0 = 50 - BOX[0] * K / 2, 4.0


def im(*args):
    subprocess.run(["convert", *map(str, args)], check=True)


def clean(src, dst):
    w, h, x, y = BOX
    im(src, "-crop", f"{w}x{h}+{x}+{y}", "+repage",
       "-channel", "RGB", "-fx", "(u.g-u.r>0.025 || u.b-u.r>0.04) ? u.r : u", "+channel",
       "(", "+clone", "-alpha", "extract", "-morphology", "Erode", "Disk:1.5", ")",
       "-compose", "copy_opacity", "-composite", "-channel", "A", "-fx", "u<0.03?0:u", "+channel", dst)


def head(fig, color):
    w, h, x, y = HEAD
    img = Image.open(fig).convert("RGBA").crop((x, y, x + w, y + h))
    m = Image.new("L", (w, h), 255)
    d = ImageDraw.Draw(m)
    if color == "white":
        d.polygon([(190, 92), (240, 92), (240, 240), (145, 240), (145, 141), (180, 159.5), (200, 169.5), (222, 179), (229, 178.5),
                   (235, 173.5), (235.5, 167), (230.5, 156.5), (220.5, 144), (205, 135), (190, 126)], fill=0)
    else:
        d.polygon([(190, 92), (240, 92), (240, 153), (233, 152.5), (222, 144.3), (205, 135), (190, 126)], fill=0)
        d.polygon([(240, 178.5), (240, 240), (145, 240), (145, 140), (180, 155.5), (200, 163), (220, 171), (232, 175.5)], fill=0)
    d.polygon([(0, 196), (0, 240), (34, 240), (26, 196)], fill=0)
    fade = Image.new("L", (w, h), 255)
    g = ImageDraw.Draw(fade)
    for yy in range(185, h):
        g.line([(0, yy), (w, yy)], fill=int(255 * max(0, 1 - (yy - 185) / 55) ** 1.4))
    m = ImageChops.multiply(m, fade).filter(ImageFilter.GaussianBlur(1))
    a = ImageChops.multiply(img.getchannel("A"), m)
    px, ap = img.load(), a.load()
    # luminance key for the wing still touching the beak: white felt behind the white crane's dark beak; behind the
    # black crane's light-grey beak only the near-white wing is keyed out.
    x0, y0, lo, hi = (175, 125, 150, 185) if color == "white" else (205, 128, 205, 225)
    for yy in range(y0, h):
        for xx in range(x0, w):
            r, gg, b, _ = px[xx, yy]
            lum = (r * 3 + gg * 6 + b) / 10
            if lum > lo:
                ap[xx, yy] = int(ap[xx, yy] * max(0.0, min(1.0, (hi - lum) / (hi - lo))))
    img.putalpha(a)
    return img


def save(img, path, side):
    w, h = img.size
    s = side / max(w, h)
    img.resize((max(1, round(w * s)), max(1, round(h * s))), Image.LANCZOS).save(path, "WEBP", quality=88, method=6)


def silhouette(fig, step=3, eps=1.1):
    """Outer contour of the figure's alpha (≥ 50%), on a `step`-px grid, Douglas-Peucker simplified, as a 100-box path."""
    a = Image.open(fig).getchannel("A")
    w, h = a.size
    gw, gh = w // step, h // step
    small = a.resize((gw, gh), Image.BOX).load()
    inside = lambda x, y: 0 <= x < gw and 0 <= y < gh and small[x, y] >= 128
    start = next((x, y) for y in range(gh) for x in range(gw) if inside(x, y))
    dirs = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)]
    pts, cur, back = [start], start, 4
    while True:  # Moore-neighbour tracing
        for k in range(8):
            d = (back + 1 + k) % 8
            nx, ny = cur[0] + dirs[d][0], cur[1] + dirs[d][1]
            if inside(nx, ny):
                back = (d + 4) % 8
                cur = (nx, ny)
                break
        if cur == start:
            break
        pts.append(cur)

    def rdp(p):
        if len(p) < 3:
            return p
        (ax, ay), (bx, by) = p[0], p[-1]
        L = ((bx - ax) ** 2 + (by - ay) ** 2) ** 0.5 or 1
        dist = [abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / L for x, y in p]
        i = max(range(len(p)), key=dist.__getitem__)
        return rdp(p[: i + 1])[:-1] + rdp(p[i:]) if dist[i] > eps else [p[0], p[-1]]

    mid = len(pts) // 2
    simple = rdp(pts[: mid + 1])[:-1] + rdp(pts[mid:] + [pts[0]])[:-1]
    f = lambda v: f"{v:.1f}".rstrip("0").rstrip(".")
    return "M" + "L".join(f"{f(X0 + (x + .5) * step * K)} {f(Y0 + (y + .5) * step * K)}" for x, y in simple) + "Z"


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else "."
    os.makedirs(OUT, exist_ok=True)
    tmp = tempfile.mkdtemp()
    for color, name in SRC.items():
        fig = os.path.join(tmp, f"{color}.png")
        clean(os.path.join(src, name), fig)
        img = Image.open(fig)
        for side in (512, 256, 128):
            save(img, os.path.join(OUT, f"crane-figure-{color}-{side}.webp"), side)
        hd = head(fig, color)
        for side in (128, 64):
            save(hd, os.path.join(OUT, f"crane-head-{color}-{side}.webp"), side)
        if color == "white":
            print("silhouette", silhouette(fig))
    print("figure box (100-box):", round(X0, 2), Y0, round(BOX[0] * K, 2), round(BOX[1] * K, 2), "units/px", round(K, 6))


if __name__ == "__main__":
    main()
