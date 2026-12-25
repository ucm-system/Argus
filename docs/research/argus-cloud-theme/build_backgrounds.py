#!/usr/bin/env python3
"""Encode the supplied light/dark Argus cloud backgrounds for the web theme.

Both source images are complete 1368x736 RGB illustrations: the surrounding artwork
(Argus logo, planet, clipboard/clouds, printed chibi girl + robot) is already smaller
and leaves the center calm. The browser only has to swap one full-bleed image per color
scheme, so no masking, cropping, inpainting or recoloring is done here.

Usage:
  python build_backgrounds.py --light <light.jpg> --dark <dark.jpg> --out <dir>
"""
from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image


def main() -> None:
    parser = argparse.ArgumentParser(description="Build bg-light.webp / bg-dark.webp from the supplied backgrounds.")
    parser.add_argument("--light", required=True, help="1368x736 light background (JPEG/PNG)")
    parser.add_argument("--dark", required=True, help="1368x736 dark background (JPEG/PNG)")
    parser.add_argument("--out", required=True, help="output directory, normally web/public/theme/argus-sky")
    parser.add_argument("--quality", type=int, default=92, help="WebP quality (default: 92)")
    args = parser.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for scheme, source in (("light", args.light), ("dark", args.dark)):
        image = Image.open(source).convert("RGB")
        if image.size != (1368, 736):
            raise SystemExit(f"{scheme}: expected 1368x736, got {image.size[0]}x{image.size[1]}")
        target = out / f"bg-{scheme}.webp"
        image.save(target, "WEBP", quality=args.quality, method=6)
        print(f"{target.name}: {image.size[0]}x{image.size[1]}, {target.stat().st_size} bytes")


if __name__ == "__main__":
    main()
