"""Offline tests for the shared runner progress relay (stdlib only)."""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

import argus_progress as ap  # noqa: E402

FIXTURES = ROOT / "docs" / "research" / "tqdm-streaming" / "fixtures"


class RelayTests(unittest.TestCase):
    def make_relay(self, progress="", min_interval=0.0, clock=None):
        emitted: list[bytes] = []
        relay = ap.ProgressRelay(
            emitted.append,
            progress_file=progress,
            min_interval=min_interval,
            clock=clock or time.monotonic,
            wall_clock=lambda: "2026-12-17T00:00:00.000Z",
        )
        return relay, emitted

    def test_monitor_fixture_renders_one_row_and_keeps_final_snapshot(self):
        raw = (FIXTURES / "monitor.raw").read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            relay, emitted = self.make_relay(progress)
            # Feed one byte at a time to exercise UTF-8 and ESC/CR chunk boundaries.
            for index in range(len(raw)):
                relay.feed_bytes(raw[index : index + 1])
            relay.finish()
            text = b"".join(emitted).decode("utf-8")
            self.assertEqual(text.count("Monitoring tasks progress: 100%"), 1)
            self.assertNotIn("\r", text)
            snapshot = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertTrue(snapshot["done"])
            self.assertEqual(snapshot["percent"], 100)
            self.assertEqual(len(snapshot["rows"]), 1)
            self.assertEqual(snapshot["rows"][0], text.strip())
            if os.name != "nt":
                self.assertEqual(os.stat(progress).st_mode & 0o777, 0o644)

    def test_two_row_progress_keeps_both_rows(self):
        raw = (FIXTURES / "two-rows.raw").read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            relay, emitted = self.make_relay(progress)
            relay.feed_bytes(raw)
            relay.finish()
            snapshot = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertTrue(snapshot["done"])
            self.assertEqual(snapshot["percent"], 100)
            self.assertEqual(len(snapshot["rows"]), 2)
            self.assertTrue(snapshot["rows"][0].startswith("Progress:"))
            self.assertTrue(snapshot["rows"][1].startswith("POST="))
            history = [
                line
                for line in b"".join(emitted).decode("utf-8").splitlines()
                if line.strip()
            ]
            self.assertEqual(len(history), 2)
            self.assertEqual(history, snapshot["rows"])

    def test_nested_progress_bars_share_one_active_block_and_use_inner_percent(self):
        data = (
            b"\rRunning[eval]:   0%|          | 0/2 [00:00<?, ?benchmark/s]"
            b"\r\n\rEval:  10%|#         | 1/10 [00:00<00:00, 2.00it/s]"
            b"\rEval:  60%|######    | 6/10 [00:01<00:01, 5.00it/s]"
        )
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            relay, emitted = self.make_relay(progress)
            relay.feed_bytes(data)
            mid = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertEqual(mid["percent"], 60)
            self.assertEqual(mid["label"], "Eval")
            self.assertEqual(len(mid["rows"]), 2)
            self.assertEqual(emitted, [], "active outer/inner bars must not be committed as history")
            relay.finish()
            final = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertTrue(final["done"])
            self.assertEqual(final["percent"], 60)
            history = b"".join(emitted).decode("utf-8").splitlines()
            self.assertEqual(len(history), 2)
            self.assertIn("Running[eval]", history[0])
            self.assertIn("Eval:  60%", history[1])

    def test_aiperf_bar_first_and_percent_only_formats(self):
        # Exact bar_format used by agentx-harness 1.0.14 / aiperf TQDMProgressUI.
        total = (
            b"\rProfiling: 500/1,000 |\xe2\x96\x88\xe2\x96\x88\xe2\x96\x88       |  50% [00:01<00:01]\r"
            b"Profiling: 1,000/1,000 |\xe2\x96\x88\xe2\x96\x88\xe2\x96\x88\xe2\x96\x88\xe2\x96\x88\xe2\x96\x88| 100% [00:02<00:00]\r\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            relay, _ = self.make_relay(progress)
            relay.feed_bytes(total)
            snap = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertEqual(snap["label"], "Profiling")
            self.assertEqual(snap["percent"], 100)
            self.assertEqual(len(snap["rows"]), 1)
            relay.finish()
        percent_only = b"\rProcessing Records:  37% |###       | [00:01<00:02]\r\n"
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            relay, _ = self.make_relay(progress)
            relay.feed_bytes(percent_only)
            snap = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertEqual(snap["label"], "Processing Records")
            self.assertEqual(snap["percent"], 37)
            relay.finish()

    def test_normal_logs_stream_immediately_and_keep_ansi(self):
        relay, emitted = self.make_relay()
        relay.feed_bytes(b"\x1b[32mhello\x1b[0m\n")
        self.assertEqual(b"".join(emitted), b"\x1b[0;32mhello\x1b[0m\n")
        relay.feed_bytes(b"world")
        # "world" has no LF yet: it is still the cursor row, so not committed.
        self.assertEqual(len(emitted), 1)
        relay.feed_bytes(b"!\n")
        relay.finish()
        self.assertIn(b"world!\n", b"".join(emitted))

    def test_snapshot_is_throttled_but_tick_flushes_pending(self):
        now = [0.0]
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            relay, _ = self.make_relay(progress, min_interval=0.25, clock=lambda: now[0])
            relay.feed_bytes(b"\rProgress:  10%|#         | 1/10 [00:00<?, ?it/s]")
            first = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertEqual(first["percent"], 10)
            now[0] = 0.1
            relay.feed_bytes(b"\rProgress:  20%|##        | 2/10 [00:00<?, ?it/s]")
            still = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertEqual(still["percent"], 10)
            relay.tick()  # still inside the interval
            self.assertEqual(json.loads(Path(progress).read_text(encoding="utf-8"))["percent"], 10)
            now[0] = 0.3
            relay.tick()
            updated = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertEqual(updated["percent"], 20)

    def test_finishing_logs_leaves_no_progress_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            relay, emitted = self.make_relay(progress)
            relay.feed_bytes(b"plain one\nplain two\n")
            relay.finish()
            self.assertFalse(Path(progress).exists())
            self.assertEqual(b"".join(emitted), b"plain one\nplain two\n")


class RelayCliTests(unittest.TestCase):
    def test_child_stdout_is_line_only_and_raw_log_keeps_cr(self):
        script = r"""
import sys, time
out = sys.stdout.buffer
out.write(b"before\n"); out.flush()
for pct in (0, 40, 100):
    out.write(("\rProgress: %3d%%|##        | %d/3 [00:00<?, ?it/s]" % (pct, pct * 3 // 100)).encode())
    out.flush(); time.sleep(0.03)
out.write(b"\r\n")
out.write(b"after\n"); out.flush()
"""
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            raw_log = str(Path(tmp) / "raw.log")
            emitted: list[bytes] = []
            code = ap.run_child(
                [sys.executable, "-c", script],
                progress_file=progress,
                raw_log=raw_log,
                min_interval=0.0,
                emit=emitted.append,
            )
            self.assertEqual(code, 0)
            output = b"".join(emitted).decode("utf-8")
            self.assertNotIn("\r", output)
            self.assertIn("before\n", output)
            self.assertIn("after\n", output)
            self.assertIn("Progress: 100%", output)
            raw = Path(raw_log).read_bytes()
            self.assertIn(b"\rProgress:", raw)
            snapshot = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertTrue(snapshot["done"])
            self.assertEqual(snapshot["percent"], 100)

    @unittest.skipIf(os.name == "nt", "PTY path is Linux-only; run in the runner image")
    def test_real_tqdm_two_row_progress_under_pty(self):
        script = r"""
import sys
import time
from tqdm import tqdm

print("before", flush=True)
main = tqdm(total=5, desc="Progress", position=0, leave=True, file=sys.stderr)
info = tqdm(total=1, desc="", bar_format="{desc}", position=1, leave=True, file=sys.stderr)
for index in range(5):
    main.update(1)
    info.set_description_str("POST=%d RECV=%d FAIL=0 FIN=%d" % (index * 10, index * 9, index))
    info.refresh()
    time.sleep(0.04)
main.close()
info.close()
print("after", flush=True)
"""
        with tempfile.TemporaryDirectory() as tmp:
            progress = str(Path(tmp) / ap.PROGRESS_FILENAME)
            raw_log = str(Path(tmp) / "raw.log")
            emitted: list[bytes] = []
            code = ap.run_child(
                [sys.executable, "-c", script],
                progress_file=progress,
                raw_log=raw_log,
                min_interval=0.0,
                emit=emitted.append,
            )
            self.assertEqual(code, 0)
            output = b"".join(emitted).decode("utf-8")
            self.assertNotIn("\r", output)
            self.assertTrue(output.startswith("before\n"), repr(output[:200]))
            self.assertIn("after\n", output)
            self.assertIn("Progress: 100%", output)
            self.assertIn("POST=", output)
            raw = Path(raw_log).read_bytes()
            self.assertIn(b"\x1b[A", raw, "PTY mode must preserve tqdm cursor-up in the raw audit log")
            snapshot = json.loads(Path(progress).read_text(encoding="utf-8"))
            self.assertTrue(snapshot["done"])
            self.assertEqual(snapshot["percent"], 100)
            self.assertEqual(len(snapshot["rows"]), 2, snapshot)


if __name__ == "__main__":
    unittest.main()
