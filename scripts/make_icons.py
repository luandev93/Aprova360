#!/usr/bin/env python3
"""Draw the PorFarRev icons. No external assets."""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "public" / "icons"

BG = (14, 59, 52, 255)
CREAM = (244, 239, 228, 255)
GOLD = (227, 177, 90, 255)
TEAL = (18, 122, 99, 255)
INK = (18, 40, 34, 255)


def chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def write_png(path: Path, width: int, height: int, pixels: bytearray) -> None:
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(pixels[y * stride : (y + 1) * stride])
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)


def in_round_rect(x: float, y: float, x0: float, y0: float, x1: float, y1: float, r: float) -> bool:
    if x < x0 or y > y1 or y < y0 or x > x1:
        return False
    if x0 + r <= x <= x1 - r or y0 + r <= y <= y1 - r:
        return True
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def paint(size: int, maskable: bool) -> bytearray:
    scale = 4
    big = size * scale
    buf = bytearray(big * big * 4)
    for i in range(0, len(buf), 4):
        buf[i : i + 4] = bytes(BG)

    def fill(predicate, color: tuple[int, int, int, int]) -> None:
        blob = bytes(color)
        for y in range(big):
            row = y * big * 4
            for x in range(big):
                if predicate(x + 0.5, y + 0.5):
                    buf[row + x * 4 : row + x * 4 + 4] = blob

    margin = 0.19 if maskable else 0.08
    side = big * (1 - 2 * margin)
    x0 = (big - side) / 2
    y0 = (big - side) / 2
    fill(lambda x, y: in_round_rect(x, y, x0, y0, x0 + side, y0 + side, side * 0.18), CREAM)

    cx = big / 2
    cy = big / 2 + side * 0.06
    page_w = side * 0.30
    page_h = side * 0.36
    gap = side * 0.035
    top = cy - page_h * 0.42
    left_x0 = cx - gap - page_w
    right_x0 = cx + gap
    radius = side * 0.04
    fill(
        lambda x, y: in_round_rect(x, y, left_x0, top, left_x0 + page_w, top + page_h, radius),
        TEAL,
    )
    fill(
        lambda x, y: in_round_rect(x, y, right_x0, top, right_x0 + page_w, top + page_h, radius),
        TEAL,
    )
    spine_w = side * 0.025
    fill(
        lambda x, y: abs(x - cx) <= spine_w / 2 and top - side * 0.01 <= y <= top + page_h + side * 0.01,
        INK,
    )

    def rules(x_start: float) -> None:
        for i, width_factor in enumerate((0.62, 0.48, 0.70)):
            ry = top + page_h * (0.28 + i * 0.18)
            rh = max(2.0, side * 0.018)
            rw = page_w * width_factor
            fill(
                lambda x, y, ry=ry, rh=rh, rw=rw, x_start=x_start: x_start + page_w * 0.16 <= x <= x_start + page_w * 0.16 + rw
                and ry <= y <= ry + rh,
                GOLD,
            )

    rules(left_x0)
    rules(right_x0)

    arm = side * 0.075
    thick = side * 0.045
    px = cx
    py = top - side * 0.11
    fill(lambda x, y: abs(x - px) <= thick / 2 and abs(y - py) <= arm, GOLD)
    fill(lambda x, y: abs(y - py) <= thick / 2 and abs(x - px) <= arm, GOLD)

    out = bytearray(size * size * 4)
    for y in range(size):
        for x in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(scale):
                for sx in range(scale):
                    src = ((y * scale + sy) * big + (x * scale + sx)) * 4
                    for channel in range(4):
                        acc[channel] += buf[src + channel]
            base = (y * size + x) * 4
            samples = scale * scale
            for channel in range(4):
                out[base + channel] = acc[channel] // samples
    return out


def main() -> None:
    ROOT.mkdir(parents=True, exist_ok=True)
    specs = {
        "icon-192.png": (192, False),
        "icon-512.png": (512, False),
        "icon-maskable-192.png": (192, True),
        "icon-maskable-512.png": (512, True),
        "apple-touch-icon.png": (180, False),
    }
    for name, (size, maskable) in specs.items():
        write_png(ROOT / name, size, size, paint(size, maskable))
        print(name, size)


if __name__ == "__main__":
    main()
