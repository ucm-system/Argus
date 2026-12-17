#!/usr/bin/env python3
"""Measure when a CR-only tqdm stream becomes observable at three read layers.

The child is a real tqdm bar writing to stderr, merged into stdout exactly as in
the Argus runners. We compare:

  1. raw byte pipe (os.read, as run_perf does);
  2. binary readline() (run_acc);
  3. Python text line iteration (aisbench-sla; universal newlines also split on CR);
  4. containerd CRI log line framing (newline or the default 16 KiB partial flush).

Run:
    python docs/research/tqdm-streaming/timeline.py
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time

from capture import PRELUDE

UPDATES = 8
STEP_SECONDS = 0.2
CRI_MAX_LINE = 16 * 1024

CHILD = PRELUDE + f"""
from tqdm import tqdm

bar = tqdm(total={UPDATES}, desc="Monitoring tasks progress", file=sys.stderr)
for _ in range({UPDATES}):
    time.sleep({STEP_SECONDS})
    bar.update(1)
bar.close()
"""


def spawn() -> tuple[subprocess.Popen, float]:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    started = time.perf_counter()
    proc = subprocess.Popen(
        [sys.executable, "-c", CHILD],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
        bufsize=0,
    )
    return proc, started


def percent_snapshots(payload: bytes) -> list[int]:
    # The captured bar text is UTF-8. Every snapshot starts after CR.
    text = payload.decode("utf-8", errors="replace")
    return [int(value) for value in re.findall(r"Monitoring tasks progress:\s+(\d+)%", text)]


def read_raw() -> dict:
    proc, started = spawn()
    events: list[tuple[float, bytes]] = []

    def reader() -> None:
        assert proc.stdout is not None
        while True:
            chunk = os.read(proc.stdout.fileno(), 65536)
            if not chunk:
                break
            events.append((time.perf_counter() - started, chunk))

    thread = threading.Thread(target=reader)
    thread.start()
    proc.wait()
    thread.join()
    payload = b"".join(chunk for _, chunk in events)
    snapshots = percent_snapshots(payload)
    return {
        "first_bytes_seconds": round(events[0][0], 3) if events else None,
        "first_progress_seconds": round(events[0][0], 3) if events else None,
        "read_events": len(events),
        "distinct_progress_snapshots_received": len(snapshots),
        "progress_values_in_order": snapshots,
        "total_bytes": len(payload),
    }


def read_binary_readline() -> dict:
    proc, started = spawn()
    events: list[tuple[float, bytes]] = []
    assert proc.stdout is not None
    for raw in iter(proc.stdout.readline, b""):
        events.append((time.perf_counter() - started, raw))
    proc.wait()
    payload = b"".join(raw for _, raw in events)
    snapshots = percent_snapshots(payload)
    return {
        "first_progress_seconds": round(events[0][0], 3) if events else None,
        "readline_events": len(events),
        "distinct_progress_snapshots_received": len(snapshots),
        "progress_values_in_order": snapshots,
        "total_bytes": len(payload),
    }


def read_text_lines() -> dict:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    started = time.perf_counter()
    proc = subprocess.Popen(
        [sys.executable, "-c", CHILD],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
        text=True,
        encoding="utf-8",
        bufsize=1,
    )
    events: list[tuple[float, str]] = []
    assert proc.stdout is not None
    for line in proc.stdout:
        events.append((time.perf_counter() - started, line))
    proc.wait()
    payload = "".join(line for _, line in events).encode("utf-8")
    snapshots = percent_snapshots(payload)
    return {
        "first_progress_seconds": round(events[0][0], 3) if events else None,
        "line_events": len(events),
        "distinct_progress_snapshots_received": len(snapshots),
        "progress_values_in_order": snapshots,
        "total_bytes": len(payload),
    }


def read_cri() -> dict:
    """Model containerd internal/cri/io/logger.go::redirectLogs (main branch).

    It reads to LF; CR does not end an entry. Only a completed LF line or a
    buffer exceeding max_container_log_line_size (16 KiB default) is emitted.
    """
    proc, started = spawn()
    frames: list[tuple[float, bytes]] = []
    pending = bytearray()

    def consume(chunk: bytes, now: float) -> None:
        nonlocal pending
        pending.extend(chunk)
        while True:
            newline = pending.find(b"\n")
            if newline < 0:
                break
            frames.append((now, bytes(pending[:newline])))
            del pending[: newline + 1]
        while len(pending) > CRI_MAX_LINE:
            frames.append((now, bytes(pending[:CRI_MAX_LINE])))
            del pending[:CRI_MAX_LINE]

    assert proc.stdout is not None
    while True:
        chunk = os.read(proc.stdout.fileno(), 65536)
        now = time.perf_counter() - started
        if not chunk:
            break
        consume(chunk, now)
    proc.wait()
    if pending:
        frames.append((time.perf_counter() - started, bytes(pending)))
    payload = b"".join(frame for _, frame in frames)
    snapshots = percent_snapshots(payload)
    return {
        "first_progress_seconds": round(frames[0][0], 3) if frames else None,
        "log_frames_emitted": len(frames),
        "frame_bytes": [len(frame) for _, frame in frames],
        "distinct_progress_snapshots_received": len(snapshots),
        "progress_values_in_order": snapshots,
        "total_bytes": len(payload),
    }


def main() -> int:
    print(
        json.dumps(
            {
                "child": {"updates": UPDATES, "interval_seconds": STEP_SECONDS},
                "raw_byte_pipe": read_raw(),
                "binary_readline_for_run_acc": read_binary_readline(),
                "python_text_iteration_for_sla": read_text_lines(),
                "containerd_cri_line_framing": read_cri(),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
