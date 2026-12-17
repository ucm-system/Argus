#!/usr/bin/env python3
"""Cross-check the research prototype against pyte, an independent VT emulator.

Optional prerequisite:
    python -m pip install pyte

Then:
    python docs/research/tqdm-streaming/verify-reference.py
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from pyte import ByteStream, Screen

ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "fixtures"


def terminal_rows(data: bytes) -> list[str]:
    screen = Screen(160, 60)
    ByteStream(screen).feed(data)
    return [line.rstrip() for line in screen.display if line.rstrip()]


proto = subprocess.run(
    ["node", str(ROOT / "prototype-terminal.mjs")],
    check=True,
    capture_output=True,
)
observed = json.loads(proto.stdout.decode("utf-8"))

all_ok = True
for name in ("monitor.raw", "two-rows.raw"):
    expected = terminal_rows((FIXTURES / name).read_bytes())
    actual = observed[name]["rows"]
    ok = expected == actual
    all_ok &= ok
    print(f"{name}: {'MATCH' if ok else 'MISMATCH'} ({len(actual)} rows)")
    if not ok:
        print("  pyte:", expected)
        print("  prototype:", actual)

raise SystemExit(0 if all_ok else 1)
