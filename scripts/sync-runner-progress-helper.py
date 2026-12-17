#!/usr/bin/env python3
"""Copy the shared Argus progress relay into the runner build contexts.

Runner images build with their own directory as Docker context, so a shared
module under runners/_shared cannot be COPYed directly.  This repo keeps one
canonical source and six byte-identical copies; --check is the CI guard.

    python scripts/sync-runner-progress-helper.py
    python scripts/sync-runner-progress-helper.py --check
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "runner-progress" / "argus_progress.py"
TARGETS = [
    ROOT / "runners" / name / "argus_progress.py"
    for name in (
        "agentx",
        "aisbench-acc",
        "aisbench-perf",
        "aisbench-prefix",
        "aisbench-sla",
        "evalscope-acc",
    )
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    source = SOURCE.read_bytes()
    if args.check:
        stale = [str(target.relative_to(ROOT)) for target in TARGETS
                 if not target.exists() or target.read_bytes() != source]
        if stale:
            print(
                "runner progress helper copies are stale:\n  "
                + "\n  ".join(stale)
                + "\nrun: python scripts/sync-runner-progress-helper.py",
                file=sys.stderr,
            )
            return 1
        print("runner progress helper copies: OK")
        return 0
    for target in TARGETS:
        target.write_bytes(source)
        if target.read_bytes() != source:
            print(f"failed to sync {target}", file=sys.stderr)
            return 1
    print(f"synced {SOURCE.relative_to(ROOT)} -> {len(TARGETS)} runners")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
