#!/usr/bin/env python3
"""FORGE Boot icon: gold USB connector over a red drive body with a
gold boot-power ring, on glossy black. Flat 2D, no white anywhere,
whole mark inside launcher masks. Renders 1024/512/192 PNGs."""
from PIL import Image, ImageDraw

S = 1024
img = Image.new("RGB", (S, S), (10, 10, 12))
d = ImageDraw.Draw(img, "RGBA")
# Glossy black rounded-square field with a red/gold rim.
d.rounded_rectangle([28, 28, S - 28, S - 28], radius=210,
                    fill=(16, 16, 20), outline=(224, 35, 46), width=14)
d.rounded_rectangle([58, 58, S - 58, S - 58], radius=184,
                    outline=(232, 185, 62), width=5)
# Soft radial glow (red lower-left, gold upper-right), kept dark.
for r in range(420, 0, -12):
    a = int(26 * (1 - r / 420))
    d.ellipse([S - 180 - r, 60 - r // 2, S - 180 + r, 60 + r // 2 + r],
              fill=(232, 185, 62, a))
    d.ellipse([-120 - r // 2, S - 240 - r // 2, -120 + r, S - 240 + r],
              fill=(224, 35, 46, a))

cx = S // 2
# USB connector (gold) with two contact windows (dark, never white).
d.rounded_rectangle([cx - 118, 150, cx + 118, 372], radius=26,
                    fill=(232, 185, 62), outline=(146, 104, 18), width=8)
d.rectangle([cx - 118, 150, cx + 118, 196], fill=(255, 217, 112))
for dx in (-64, 28):
    d.rounded_rectangle([cx + dx, 238, cx + dx + 36, 312], radius=8,
                        fill=(24, 18, 6))
# Neck.
d.rectangle([cx - 74, 372, cx + 74, 430], fill=(120, 84, 16))
# Drive body (vivid glossy red) with a darker base band.
d.rounded_rectangle([cx - 216, 424, cx + 216, 884], radius=64,
                    fill=(224, 35, 46), outline=(120, 10, 18), width=8)
d.rounded_rectangle([cx - 216, 424, cx + 216, 560], radius=64,
                    fill=(255, 75, 85))
d.rectangle([cx - 216, 500, cx + 216, 560], fill=(255, 75, 85))
d.rounded_rectangle([cx - 216, 796, cx + 216, 884], radius=64,
                    fill=(150, 16, 26))
d.rectangle([cx - 216, 796, cx + 216, 830], fill=(150, 16, 26))
# Boot power ring (gold) with stem, centred on the body.
ring_cy = 656
d.arc([cx - 104, ring_cy - 104, cx + 104, ring_cy + 104],
      start=-58, end=238, fill=(255, 217, 112), width=40)
d.rounded_rectangle([cx - 21, ring_cy - 150, cx + 21, ring_cy - 34],
                    radius=21, fill=(255, 217, 112))
# Small gold rivets on the body corners.
for dx, dy in ((-158, 486), (158, 486), (-158, 826), (158, 826)):
    d.ellipse([cx + dx - 15, dy - 15, cx + dx + 15, dy + 15],
              fill=(232, 185, 62), outline=(120, 84, 16), width=4)

img.save("icon-1024.png")
img.resize((512, 512), Image.LANCZOS).save("icon-512.png")
img.resize((192, 192), Image.LANCZOS).save("icon-192.png")
print("icons written")
