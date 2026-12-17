#!/usr/bin/env python3
"""Capture real tqdm 4.67 byte streams used by the Argus tqdm research.

The captures target the Linux container path (the runner images are Linux):
tqdm's Windows-only missing-cursor-up workaround is patched to its POSIX form,
and no Windows newline translation is applied.

Run from any directory:

    python docs/research/tqdm-streaming/capture.py

It writes fixtures/*.raw plus fixtures/manifest.json. No network or GPU is used.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "fixtures"

# Same cadence as AISBench 3.1.20260630:
#   - benchmark/runners/base.py: refresh_interval = 0.3, one task-level bar.
#   - benchmark/tasks/utils.py: ProgressBar (main + info at positions 0/1), 1s stats.
PRELUDE = r"""
import sys
import time
from tqdm import std as tqdm_std

# The target is a Linux container. On Windows tqdm suppresses cursor-up when
# colorama is absent from a pipe; force the POSIX helper so this local capture
# matches what the runner container emits.
tqdm_std._term_move_up = lambda: "\x1b[A"
"""

MONITOR = PRELUDE + r"""
from tqdm import tqdm

bar = tqdm(total=10, desc="Monitoring tasks progress", file=sys.stderr)
for _ in range(10):
    time.sleep(0.3)
    bar.update(1)
bar.close()
"""

# Mirrors the two tqdm objects created by AISBench ProgressBar._draw_progress.
TWO_ROWS = PRELUDE + r"""
from tqdm import tqdm

main_bar = tqdm(total=20, desc="Progress", unit="case", position=0, leave=True, file=sys.stderr)
info_bar = tqdm(total=1, desc="", bar_format="{desc}", position=1, leave=True, file=sys.stderr)
for index in range(20):
    main_bar.update(1)
    if index % 3 == 0:
        info_bar.set_description_str(
            "POST=%d (12.3/s)  RECV=%d (11.0/s)  FAIL=0 (0.0/s)  FIN=%d"
            % (index * 10, index * 9, index)
        )
        info_bar.refresh()
    time.sleep(0.15)
main_bar.close()
info_bar.close()
"""


def run_child(source: str) -> bytes:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    proc = subprocess.run(
        [sys.executable, "-c", source],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
        check=True,
    )
    return proc.stdout


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> int:
    FIXTURES.mkdir(parents=True, exist_ok=True)
    captures = {"monitor.raw": run_child(MONITOR), "two-rows.raw": run_child(TWO_ROWS)}
    for name, data in captures.items():
        (FIXTURES / name).write_bytes(data)

    manifest = {
        "purpose": "Raw tqdm output captured before any Argus / Kubernetes processing",
        "captured_with": {
            "python": sys.version.split()[0],
            "tqdm": importlib.metadata.version("tqdm"),
            "ais_bench_benchmark": importlib.metadata.version("ais_bench_benchmark"),
            "os_emulation": "Linux container cursor semantics; no CRLF translation",
        },
        "fixtures": {
            name: {
                "bytes": len(data),
                "sha256": sha256(data),
                "cr": data.count(b"\r"),
                "lf": data.count(b"\n"),
                "esc": data.count(b"\x1b"),
                "csi_cursor_up": data.count(b"\x1b[A"),
            }
            for name, data in captures.items()
        },
        "sources": {
            "aisbench_monitor": "ais_bench/benchmark/runners/base.py::_update_tasks_progress",
            "aisbench_two_rows": "ais_bench/benchmark/tasks/utils.py::ProgressBar._draw_progress",
            "tqdm": "tqdm/std.py::format_meter + status_printer",
        },
    }
    (FIXTURES / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps(manifest["fixtures"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
