#!/usr/bin/env python3
"""Replay the deploy-Pod log API cursor across a CR-only tqdm line.

This models two current production facts:
  - server/internal/api/deploy_logs.go::readAllLines splits on LF only;
  - web/src/components/app/DeployLogsPanel.tsx consumes immutable line ranges
    by offset and ignores an entry whose text is empty.

It shows why an already-consumed last line cannot receive later CR revisions.

Run:
    python docs/research/tqdm-streaming/deploy_cursor.py
"""
from __future__ import annotations

import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
raw = (HERE / "fixtures" / "monitor.raw").read_bytes()


def read_all_lines(data: bytes) -> list[str]:
    out: list[str] = []
    for line in data.decode("utf-8").split("\n"):
        if line == "" and out and out[-1] == "":
            continue
        out.append(line)
    return out


# Every revision starts with CR; the last one is terminated by the bar's final LF.
# Capture the stream right after each revision has been written, before the next.
starts = [index for index, byte in enumerate(raw) if byte == 13]
# tqdm.close() ends with CRLF. The trailing CR itself is not a new progress
# snapshot; the LF is what finally gives the server a second (empty) line.
starts = [start for start in starts if raw[start + 1 : start + 2] not in (b"\n", b"")]
snapshots: list[bytes] = []
for index, start in enumerate(starts):
    end = starts[index + 1] if index + 1 < len(starts) else raw.rfind(b"\r")
    snapshots.append(raw[:end])
snapshots.append(raw)

timeline: list[dict] = []
cursor = 0
for number, payload in enumerate(snapshots):
    lines = read_all_lines(payload)
    api_lines = lines[cursor:]
    api_text = "\n".join(api_lines)
    consumed = len(api_lines) > 0 and len(api_text) > 0
    if consumed:
        cursor += len(api_lines)
    timeline.append(
        {
            "revision": number + 1 if number < len(snapshots) - 1 else "closed",
            "last_rendered_percent": re.findall(r":\s+(\d+)%", payload.decode("utf-8"))[-1],
            "payload_has_final_lf": payload.endswith(b"\n"),
            "server_line_count": len(lines),
            "request_offset": cursor - (len(api_lines) if consumed else 0),
            "server_api_lines": api_lines,
            "ui_consumed": consumed,
            "cursor_after": cursor,
        }
    )

# The interesting rows: initial display, mid-run poll, final newline.
picked = [timeline[0], timeline[len(timeline) // 2], timeline[-1]]
print(json.dumps({"total_snapshots": len(timeline), "snapshots": picked}, ensure_ascii=False, indent=2))
