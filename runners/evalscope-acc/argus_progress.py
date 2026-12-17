#!/usr/bin/env python3
"""Argus runner-side progress relay.

The platform receives runner stdout through Kubernetes/containerd, which frames
container logs by newline.  A tqdm bar that only sends CR updates therefore
stays buffered until its closing newline (or a 16 KiB partial record).  Putting
every CR revision into stdout fixes visibility but floods the log and consumes
the 2 MiB preview budget.

This module is the single helper shared by the AISBench / EvalScope / AgentX runners:

  * run a child under a PTY (Linux) / merged pipe (Windows tests),
  * maintain a small line-oriented terminal model (CR, BS, CSI cursor/erase/SGR),
  * forward only ordinary, committed log lines to stdout (ANSI preserved),
  * write the active progress rows to $AG_OUTPUT_DIR/.argus-progress.json as a
    small throttled snapshot (default <= 4 Hz), outside the log byte budget,
  * keep the original raw output in --raw-log when a runner wants an audit file.

The file is intentionally a *side channel*: platform logs still contain only
normal lines plus the final progress rows, so existing log paging and downloads
stay useful.  This helper has no third-party dependencies.

Only the current progress tail is treated as mutable: ordinary lines above it
are committed and streamed immediately.  See README in docs/research/tqdm-streaming
for the experiments that led to this protocol.
"""
from __future__ import annotations

import argparse
import codecs
import dataclasses
import datetime as _datetime
import errno
import json
import os
import re
import select
import subprocess
import sys
import tempfile
import time
import unicodedata
from typing import Callable, Dict, List, Optional, Sequence, Tuple

PROGRESS_FILENAME = ".argus-progress.json"
PROGRESS_VERSION = 1

# AISBench task monitor: "Monitoring tasks progress:  40%|...|"
# AISBench ProgressBar:  "Progress:  40%|...|"
# tqdm's default/AISBench/EvalScope format puts the percentage before the bar:
#   "Progress:  40%|####      | 4/10 [... ]"
# AIPerf's simple UI puts the bar first (and for unknown totals only after it):
#   "Profiling: 40/100 |####      |  40% [..]"
#   "Processing Records:  40% |####      | [..]"
PROGRESS_PERCENT_FIRST_RE = re.compile(
    r"^(?P<label>.*?)(?P<pct>\d{1,3})\s*%\s*\|[^|]*\|"
)
PROGRESS_BAR_FIRST_RE = re.compile(
    r"^(?P<label>.*?)\|[^|]*\|\s*(?P<pct>\d{1,3})\s*%"
)
INFO_RE = re.compile(r"\b(?:POST|RECV|FAIL|FIN|FINISH)\s*=")


def _progress_match(text: str):
    return PROGRESS_PERCENT_FIRST_RE.match(text) or PROGRESS_BAR_FIRST_RE.match(text)


def _utc_now() -> str:
    return (
        _datetime.datetime.now(_datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _char_width(ch: str) -> int:
    if not ch:
        return 0
    if unicodedata.combining(ch) or unicodedata.category(ch) in ("Mn", "Me", "Cf"):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


@dataclasses.dataclass(frozen=True)
class AnsiStyle:
    fg: Optional[int] = None
    bg: Optional[int] = None
    bold: bool = False
    dim: bool = False
    italic: bool = False
    underline: bool = False


DEFAULT_STYLE = AnsiStyle()


@dataclasses.dataclass
class Cell:
    ch: str
    style: AnsiStyle = DEFAULT_STYLE


def _apply_sgr(style: AnsiStyle, raw_params: str) -> AnsiStyle:
    values: List[int] = []
    for part in (raw_params or "0").split(";"):
        try:
            values.append(int(part) if part else 0)
        except ValueError:
            values.append(0)
    fg, bg = style.fg, style.bg
    bold, dim, italic, underline = style.bold, style.dim, style.italic, style.underline
    index = 0
    while index < len(values):
        code = values[index]
        if code == 0:
            fg = bg = None
            bold = dim = italic = underline = False
        elif code == 1:
            bold = True
        elif code == 2:
            dim = True
        elif code == 3:
            italic = True
        elif code == 4:
            underline = True
        elif code == 22:
            bold = dim = False
        elif code == 23:
            italic = False
        elif code == 24:
            underline = False
        elif 30 <= code <= 37:
            fg = code - 30
        elif code == 39:
            fg = None
        elif 40 <= code <= 47:
            bg = code - 40
        elif code == 49:
            bg = None
        elif 90 <= code <= 97:
            fg = code - 90 + 8
        elif 100 <= code <= 107:
            bg = code - 100 + 8
        elif code in (38, 48):
            # Extended colour: skip its mode/arguments, don't reinterpret them
            # as another SGR code.
            mode = values[index + 1] if index + 1 < len(values) else None
            if mode == 5:
                index += 2
            elif mode == 2:
                index += 4
            elif mode is not None:
                index += 1
        index += 1
    return AnsiStyle(fg=fg, bg=bg, bold=bold, dim=dim, italic=italic, underline=underline)


def _sgr(style: AnsiStyle) -> str:
    if style == DEFAULT_STYLE:
        return "\x1b[0m"
    codes: List[str] = ["0"]
    if style.bold:
        codes.append("1")
    if style.dim:
        codes.append("2")
    if style.italic:
        codes.append("3")
    if style.underline:
        codes.append("4")
    if style.fg is not None:
        codes.append(str(30 + style.fg) if style.fg < 8 else str(90 + style.fg - 8))
    if style.bg is not None:
        codes.append(str(40 + style.bg) if style.bg < 8 else str(100 + style.bg - 8))
    return "\x1b[" + ";".join(codes) + "m"


class LineTerminalModel:
    """Small line-oriented terminal state used only to isolate tqdm rows.

    It is deliberately not a full VT emulator (no alt screen, mouse, clipboard
    or complete Unicode width tables).  It supports the sequences tqdm emits:
    CR/LF/BS/TAB, SGR colours and CSI A/B/C/D/E/F/G/H/J/K.
    """

    def __init__(self) -> None:
        self.rows: List[Dict[int, Cell]] = [{}]
        self.cursor_row = 0
        self.cursor_col = 0
        self.style = DEFAULT_STYLE
        self._pending = ""

    def ensure(self, row: Optional[int] = None) -> int:
        target = self.cursor_row if row is None else max(0, row)
        while len(self.rows) <= target:
            self.rows.append({})
        return target

    @staticmethod
    def _position_width(ch: str) -> int:
        return max(1, _char_width(ch))

    def _clear_range(self, row_index: int, start: int, end: int) -> None:
        row = self.rows[row_index]
        for col in list(row):
            cell = row[col]
            width = self._position_width(cell.ch)
            if col < end and col + width > start:
                del row[col]

    def put(self, ch: str) -> None:
        row_index = self.ensure()
        width = _char_width(ch)
        if width == 0:
            row = self.rows[row_index]
            left = [col for col in row if col < self.cursor_col]
            if left:
                row[max(left)].ch += ch
            return
        self._clear_range(row_index, self.cursor_col, self.cursor_col + width)
        self.rows[row_index][self.cursor_col] = Cell(ch=ch, style=self.style)
        self.cursor_col += width

    def _erase_line(self, mode: int) -> None:
        row_index = self.ensure()
        if mode == 2:
            self.rows[row_index] = {}
        elif mode == 1:
            self._clear_range(row_index, 0, self.cursor_col + 1)
        else:
            self._clear_range(row_index, self.cursor_col, 1 << 30)

    def _erase_display(self, mode: int) -> None:
        if mode == 2:
            self.rows = [{}]
            self.cursor_row = 0
            self.cursor_col = 0
        elif mode == 0:
            self._erase_line(0)
            del self.rows[self.cursor_row + 1 :]
        elif mode == 1:
            for row_index in range(0, min(self.cursor_row, len(self.rows))):
                self.rows[row_index] = {}
            self._erase_line(1)

    def _handle_csi(self, raw_params: str, final: str) -> None:
        private = raw_params.startswith("?")
        params: List[int] = []
        for part in raw_params.lstrip("?").split(";"):
            try:
                params.append(int(part) if part else 0)
            except ValueError:
                params.append(0)
        first = (params[0] if params else 0) or 1
        if private:
            return
        if final == "A":
            self.cursor_row = max(0, self.cursor_row - first)
        elif final == "B":
            self.cursor_row += first
            self.ensure()
        elif final == "C":
            self.cursor_col += first
        elif final == "D":
            self.cursor_col = max(0, self.cursor_col - first)
        elif final == "E":
            self.cursor_row += first
            self.cursor_col = 0
            self.ensure()
        elif final == "F":
            self.cursor_row = max(0, self.cursor_row - first)
            self.cursor_col = 0
        elif final == "G":
            self.cursor_col = max(0, first - 1)
        elif final in ("H", "f"):
            self.cursor_row = max(0, first - 1)
            self.cursor_col = max(0, ((params[1] if len(params) > 1 else 0) or 1) - 1)
            self.ensure()
        elif final == "K":
            self._erase_line(params[0] if params else 0)
        elif final == "J":
            self._erase_display(params[0] if params else 0)
        elif final == "m":
            self.style = _apply_sgr(self.style, raw_params)

    def feed(self, text: str) -> None:
        data = self._pending + text
        self._pending = ""
        index = 0
        while index < len(data):
            ch = data[index]
            if ch == "\x1b":
                if index + 1 >= len(data):
                    self._pending = data[index:]
                    break
                nxt = data[index + 1]
                if nxt == "[":
                    cursor = index + 2
                    while cursor < len(data) and 0x30 <= ord(data[cursor]) <= 0x3F:
                        cursor += 1
                    params_end = cursor
                    while cursor < len(data) and 0x20 <= ord(data[cursor]) <= 0x2F:
                        cursor += 1
                    if cursor >= len(data):
                        self._pending = data[index:]
                        break
                    self._handle_csi(data[index + 2 : params_end], data[cursor])
                    index = cursor + 1
                    continue
                if nxt == "]":
                    cursor = index + 2
                    end = -1
                    while cursor < len(data):
                        if data[cursor] == "\x07":
                            end = cursor + 1
                            break
                        if data[cursor] == "\x1b" and cursor + 1 < len(data) and data[cursor + 1] == "\\":
                            end = cursor + 2
                            break
                        cursor += 1
                    if end < 0:
                        self._pending = data[index:]
                        break
                    index = end
                    continue
                index += 2
                continue
            if ch == "\r":
                self.cursor_col = 0
            elif ch == "\n":
                # Logs are line-oriented and are not passed through a PTY's
                # ONLCR at ingestion time, so LF also returns to column 0.
                self.cursor_row += 1
                self.cursor_col = 0
                self.ensure()
            elif ch == "\b":
                self.cursor_col = max(0, self.cursor_col - 1)
            elif ch == "\t":
                self.cursor_col = (self.cursor_col // 8 + 1) * 8
            else:
                code = ord(ch)
                if code >= 0x20 and code != 0x7F:
                    self.put(ch)
            index += 1

    def plain_row(self, row_index: int) -> str:
        if row_index < 0 or row_index >= len(self.rows):
            return ""
        row = self.rows[row_index]
        parts: List[str] = []
        position = 0
        for col in sorted(row):
            if col < position:
                continue
            if col > position:
                parts.append(" " * (col - position))
            cell = row[col]
            parts.append(cell.ch)
            position = col + self._position_width(cell.ch)
        return "".join(parts)

    def ansi_row(self, row_index: int) -> str:
        """Serialize one row, preserving basic SGR styling and trimming edges."""
        if row_index < 0 or row_index >= len(self.rows):
            return ""
        row = self.rows[row_index]
        non_space = [col for col, cell in row.items() if cell.ch.strip()]
        if not non_space:
            return ""
        last_end = max(col + self._position_width(row[col].ch) for col in non_space)
        parts: List[str] = []
        active = DEFAULT_STYLE
        position = 0
        for col in sorted(row):
            if col >= last_end or col < position:
                continue
            cell = row[col]
            if col > position:
                if active != DEFAULT_STYLE:
                    parts.append(_sgr(DEFAULT_STYLE))
                    active = DEFAULT_STYLE
                parts.append(" " * (col - position))
            if cell.style != active:
                parts.append(_sgr(cell.style))
                active = cell.style
            parts.append(cell.ch)
            position = col + self._position_width(cell.ch)
        if active != DEFAULT_STYLE:
            parts.append(_sgr(DEFAULT_STYLE))
        return "".join(parts)

    def last_nonempty(self) -> int:
        for row_index in range(len(self.rows) - 1, -1, -1):
            if self.plain_row(row_index).strip():
                return row_index
        return -1

    def active_progress(self) -> Optional[Tuple[int, int]]:
        last = self.last_nonempty()
        if last < 0:
            return None
        # EvalScope keeps an outer `Running[eval]` bar plus inner per-dataset
        # bars active at the same time. Treat the whole trailing contiguous
        # block (progress rows, optionally one AISBench stats row right below a
        # bar) as live, so outer rows are not emitted as history on every
        # redraw. A normal log line above the block still streams immediately.
        start = last
        has_progress = False
        while start >= 0:
            plain = self.plain_row(start)
            if not plain.strip():
                break
            if _progress_match(plain):
                has_progress = True
                start -= 1
                continue
            if INFO_RE.search(plain) and start < last and _progress_match(self.plain_row(start + 1)):
                start -= 1
                continue
            break
        if not has_progress:
            return None
        return (start + 1, last)


def _write_json_atomic(path: str, payload: dict) -> None:
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".argus-progress-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))
            handle.write("\n")
            handle.flush()
        # API 进程可能以不同 UID 读取共享存储上的这帧进度；不要沿用
        # mkstemp 的 0600（否则 UI 永远读到 null）。
        try:
            os.chmod(tmp, 0o644)
        except OSError:
            pass
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def clear_progress(path: str) -> None:
    if not path:
        return
    try:
        os.unlink(path)
    except OSError:
        pass


def _progress_label(text: str) -> str:
    match = _progress_match(text)
    if not match:
        return ""
    label = match.group("label").strip().rstrip(":").strip()
    if PROGRESS_BAR_FIRST_RE.match(text):
        # AIPerf renders "<desc>: <n>/<total> |bar| pct%". Keep the desc only.
        label = re.sub(r":\s*[\d,._/]+\s*$", "", label).strip().rstrip(":").strip()
    return label[:120]


def _progress_percent(text: str) -> Optional[int]:
    match = _progress_match(text)
    if not match:
        return None
    try:
        return max(0, min(100, int(match.group("pct"))))
    except ValueError:
        return None


class ProgressRelay:
    """Feed raw child bytes; emits clean log lines and throttled progress snapshots."""

    def __init__(
        self,
        emit: Callable[[bytes], None],
        progress_file: str = "",
        min_interval: float = 0.25,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], str] = _utc_now,
    ) -> None:
        self.model = LineTerminalModel()
        self.emit = emit
        self.progress_file = progress_file
        self.min_interval = max(0.0, min_interval)
        self.clock = clock
        self.wall_clock = wall_clock
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.emitted_rows = 0
        self._last_snapshot: Optional[dict] = None
        self._last_write_at = float("-inf")
        self._pending_snapshot: Optional[dict] = None
        self._done = False
        if progress_file:
            clear_progress(progress_file)

    def _emit_line(self, text: str) -> None:
        self.emit((text + "\n").encode("utf-8"))

    def _snapshot(self, start: int, end: int, done: bool) -> Optional[dict]:
        rows: List[str] = []
        percent: Optional[int] = None
        label = ""
        for row_index in range(start, end + 1):
            plain = self.model.plain_row(row_index).rstrip()
            if not plain.strip():
                continue
            rows.append(plain)
            if _progress_match(plain):
                percent = _progress_percent(plain)
                label = _progress_label(plain)
        if not rows or percent is None:
            return None
        return {
            "version": PROGRESS_VERSION,
            "label": label or "执行进度",
            "percent": percent,
            # Prefer the innermost (last drawn) bar for progress; if rows are
            # trimmed keep the first (overall context) and latest 3 rows.
            "rows": rows if len(rows) <= 4 else [rows[0], *rows[-3:]],
            "updated_at": self.wall_clock(),
            "done": bool(done),
        }

    def _write_snapshot(self, snapshot: dict) -> bool:
        if not self.progress_file:
            return False
        try:
            _write_json_atomic(self.progress_file, snapshot)
            return True
        except OSError:
            # Progress telemetry must never break the actual test process.
            return False

    def _clear_progress_file(self) -> None:
        clear_progress(self.progress_file)

    def _consider_snapshot(self, snapshot: Optional[dict], force: bool = False) -> None:
        if snapshot is None:
            self._pending_snapshot = None
            self._last_snapshot = None
            self._clear_progress_file()
            return
        snapshot = dict(snapshot)
        now = self.clock()
        changed = not self._same_snapshot(snapshot, self._last_snapshot)
        if not force:
            if not changed:
                return
            if now - self._last_write_at < self.min_interval:
                self._pending_snapshot = snapshot
                return
        if self._write_snapshot(snapshot):
            self._last_snapshot = snapshot
            self._last_write_at = now
            self._pending_snapshot = None

    @staticmethod
    def _same_snapshot(left: Optional[dict], right: Optional[dict]) -> bool:
        if left is None or right is None:
            return False
        fields = ("label", "percent", "rows", "done", "version")
        return all(left.get(field) == right.get(field) for field in fields)

    def _finished_snapshot_in_rows(self, limit: int) -> Optional[dict]:
        """The last progress row already committed, as a done snapshot."""
        for row_index in range(limit - 1, -1, -1):
            plain = self.model.plain_row(row_index).rstrip()
            if not _progress_match(plain):
                continue
            end = row_index
            if row_index + 1 < limit and INFO_RE.search(self.model.plain_row(row_index + 1)):
                end = row_index + 1
            return self._snapshot(row_index, end, True)
        return None

    def _drain(self, final: bool = False) -> None:
        last = self.model.last_nonempty()
        if last < 0:
            # A completed progress snapshot is intentionally retained while
            # the runner continues printing ordinary logs (and after EOF).
            if not (self._last_snapshot and self._last_snapshot.get("done")):
                self._consider_snapshot(None)
            return
        active = self.model.active_progress()
        if active is not None:
            committed_count = active[0]
        else:
            # Rows above the cursor are complete; the row carrying the cursor
            # may still be a partial normal line, so don't emit it yet.
            committed_count = max(0, min(self.model.cursor_row, last + 1))
        for row_index in range(self.emitted_rows, committed_count):
            self._emit_line(self.model.ansi_row(row_index))
        self.emitted_rows = max(self.emitted_rows, committed_count)

        if active is not None:
            snapshot = self._snapshot(active[0], active[1], False)
            if not final:
                self._consider_snapshot(snapshot)
        else:
            # The bar may have finished before any normal log arrived. Keep a
            # done snapshot for the most recent committed progress block, while
            # ordinary logging continues; it is replaced once a new bar starts.
            done_snapshot = self._finished_snapshot_in_rows(committed_count)
            if done_snapshot is not None:
                self._consider_snapshot(done_snapshot, force=True)
            elif self._last_snapshot is not None:
                if not self._last_snapshot.get("done"):
                    base = self._pending_snapshot or self._last_snapshot
                    done_snapshot = dict(base)
                    done_snapshot["done"] = True
                    done_snapshot["updated_at"] = self.wall_clock()
                    self._consider_snapshot(done_snapshot, force=True)
            else:
                self._consider_snapshot(None)

        if final:
            # Flush the active rows and any unterminated final normal line as
            # ordinary log history. The final snapshot stays as a done record.
            for row_index in range(self.emitted_rows, last + 1):
                self._emit_line(self.model.ansi_row(row_index))
            self.emitted_rows = last + 1
            if active is not None:
                final_snapshot = self._snapshot(active[0], active[1], True)
                self._consider_snapshot(final_snapshot, force=True)
            self._done = True
            return

        # Drop already-emitted history so a long-running process does not keep
        # every log line in memory. Cursor coordinates are adjusted with it.
        drop = min(committed_count, len(self.model.rows))
        if drop > 0:
            self.model.rows = self.model.rows[drop:]
            self.model.cursor_row = max(0, self.model.cursor_row - drop)
            self.emitted_rows = 0
            if not self.model.rows:
                self.model.rows = [{}]

    def feed_bytes(self, chunk: bytes) -> None:
        text = self._decoder.decode(chunk, final=False)
        if text:
            self.model.feed(text)
        self._drain()

    def tick(self) -> None:
        """Flush a snapshot deferred only by the rate limiter."""
        snapshot = self._pending_snapshot
        if snapshot is None or self.clock() - self._last_write_at < self.min_interval:
            return
        if self._write_snapshot(snapshot):
            self._last_snapshot = snapshot
            self._last_write_at = self.clock()
            self._pending_snapshot = None

    def finish(self) -> None:
        if self._done:
            return
        tail = self._decoder.decode(b"", final=True)
        if tail:
            self.model.feed(tail)
        self._drain(final=True)


def default_progress_file(fallback_dir: str = "") -> str:
    output_dir = os.environ.get("AG_OUTPUT_DIR", "")
    if output_dir:
        return os.path.join(output_dir, PROGRESS_FILENAME)
    if fallback_dir:
        return os.path.join(fallback_dir, PROGRESS_FILENAME)
    return ""


def _helper_path() -> str:
    return os.path.abspath(__file__)


def wrap_command(
    cmd: Sequence[str] | str,
    progress_file: str,
    raw_log: str = "",
    cols: int = 140,
    rows: int = 40,
    shell: bool = False,
    min_interval_ms: int = 250,
) -> List[str]:
    """Return argv that runs `cmd` through this relay."""
    argv = [
        sys.executable,
        _helper_path(),
        "run",
        "--progress-file",
        progress_file or "",
        "--cols",
        str(cols),
        "--rows",
        str(rows),
        "--min-interval-ms",
        str(min_interval_ms),
    ]
    if raw_log:
        argv += ["--raw-log", raw_log]
    if shell:
        argv += ["--shell"]
    argv += ["--"]
    if isinstance(cmd, str):
        argv.append(cmd)
    else:
        argv.extend(str(part) for part in cmd)
    return argv


def run_child(
    cmd: Sequence[str] | str,
    progress_file: str = "",
    raw_log: str = "",
    cols: int = 140,
    rows: int = 40,
    min_interval: float = 0.25,
    shell: bool = False,
    env: Optional[Dict[str, str]] = None,
    emit: Optional[Callable[[bytes], None]] = None,
) -> int:
    """Run one child under the relay and return its exit code."""
    if emit is None:
        buffer = getattr(sys.stdout, "buffer", None)

        def emit(data: bytes) -> None:
            if buffer is not None:
                buffer.write(data)
                buffer.flush()
            else:  # tests may replace sys.stdout with a text-only tap
                sys.stdout.write(data.decode("utf-8", "replace"))
                sys.stdout.flush()

    relay = ProgressRelay(emit, progress_file, min_interval=min_interval)
    raw_handle = None
    if raw_log:
        try:
            raw_handle = open(raw_log, "ab", buffering=0)
        except OSError:
            raw_handle = None

    def raw_write(data: bytes) -> None:
        if raw_handle is not None:
            try:
                raw_handle.write(data)
            except OSError:
                pass

    child: Optional[subprocess.Popen] = None
    master_fd: Optional[int] = None
    pty_mode = os.name != "nt"
    try:
        try:
            if pty_mode:
                import fcntl
                import pty
                import struct
                import termios

                master_fd, slave_fd = pty.openpty()
                try:
                    fcntl.ioctl(
                        slave_fd,
                        termios.TIOCSWINSZ,
                        struct.pack("HHHH", max(1, rows), max(20, cols), 0, 0),
                    )
                    child = subprocess.Popen(
                        cmd if not shell else (cmd if isinstance(cmd, str) else " ".join(cmd)),
                        stdin=slave_fd,
                        stdout=slave_fd,
                        stderr=slave_fd,
                        close_fds=True,
                        shell=shell,
                        env=env,
                    )
                finally:
                    os.close(slave_fd)
                os.set_blocking(master_fd, False)
            else:
                child = subprocess.Popen(
                    cmd if not shell else (cmd if isinstance(cmd, str) else " ".join(cmd)),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    shell=shell,
                    env=env,
                )
                master_fd = child.stdout.fileno() if child.stdout is not None else None
        except FileNotFoundError as exc:
            message = ("命令不存在：%s（%s）\n" % (cmd[0] if not isinstance(cmd, str) else cmd, exc)).encode("utf-8")
            raw_write(message)
            emit(message)
            return 127
        except OSError as exc:
            message = ("命令无法启动：%s\n" % exc).encode("utf-8")
            raw_write(message)
            emit(message)
            return 126

        assert master_fd is not None
        while True:
            try:
                if pty_mode:
                    ready, _, _ = select.select([master_fd], [], [], 0.05)
                    if not ready:
                        relay.tick()
                        if child.poll() is not None:
                            # Drain what remains, then a closed PTY gives EIO.
                            # A tiny grace window avoids dropping the last chunk
                            # if the child exited just before the kernel wakes us.
                            ready, _, _ = select.select([master_fd], [], [], 0.05)
                            if not ready:
                                break
                        else:
                            continue
                chunk = os.read(master_fd, 65536)
                if not chunk:
                    break
                raw_write(chunk)
                relay.feed_bytes(chunk)
            except OSError as exc:
                if exc.errno == errno.EIO or not pty_mode:
                    break
                raise
        relay.finish()
        child.wait()
        code = child.returncode or 0
        return code if code >= 0 else 128 + (-code)
    finally:
        if child is not None and child.poll() is None:
            try:
                child.terminate()
                child.wait(timeout=3)
            except Exception:
                try:
                    child.kill()
                except Exception:
                    pass
        if not pty_mode and child is not None and child.stdout is not None:
            try:
                child.stdout.close()
            except OSError:
                pass
        elif master_fd is not None:
            try:
                os.close(master_fd)
            except OSError:
                pass
        if raw_handle is not None:
            try:
                raw_handle.close()
            except OSError:
                pass


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="argus_progress", description="Argus runner tqdm/progress relay")
    sub = parser.add_subparsers(dest="action", required=True)
    run = sub.add_parser("run")
    run.add_argument("--progress-file", default="")
    run.add_argument("--raw-log", default="")
    run.add_argument("--cols", type=int, default=140)
    run.add_argument("--rows", type=int, default=40)
    run.add_argument("--min-interval-ms", type=int, default=250)
    run.add_argument("--shell", action="store_true")
    run.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    command = list(args.command)
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        parser.error("run requires a command after --")
    progress_file = args.progress_file or default_progress_file()
    return run_child(
        command[0] if args.shell else command,
        progress_file=progress_file,
        raw_log=args.raw_log,
        cols=args.cols,
        rows=args.rows,
        min_interval=max(0.0, args.min_interval_ms / 1000.0),
        shell=args.shell,
    )


if __name__ == "__main__":
    raise SystemExit(main())
