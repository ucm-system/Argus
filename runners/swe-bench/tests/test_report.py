"""Regression for #426: large SWE-bench reports have independent collapsible sections."""
from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import report


class CollapsibleReportTests(unittest.TestCase):
    def _make_report(self, tmp: Path, n_instances: int, n_requests: int) -> str:
        (tmp / "raw").mkdir(parents=True, exist_ok=True)
        result = {
            "task_id": "t-report", "status": "succeeded", "attempt_no": 1, "runner_seq": 1,
            "runner": {"version": "0.5.4"},
            "metrics": [
                {"name": "resolved_rate", "value": 0.25},
                {"name": "completed_rate", "value": 0.25},
                {"name": "infra_failure_rate", "value": 0.0},
                {"name": "empty_patch_rate", "value": 0.5},
            ],
            "metadata": {"failed_instances": []},
        }
        summary = {
            "total_requests": n_requests, "error_requests": 0, "error_rate": 0.0,
            "tokens": {"input_tokens": 1000, "output_tokens": 200},
            "metrics": {"ttft_ms": {"p50": 10, "p95": 20}, "tpot_ms": {"p50": 2, "p95": 3}},
        }
        ids = [f"django__django-{i}" for i in range(n_instances)]
        with (tmp / "predictions.jsonl").open("w", encoding="utf-8") as fh:
            for iid in ids:
                fh.write(json.dumps({"instance_id": iid, "model_patch": "diff"}) + "\n")
        with (tmp / "raw" / "instances.jsonl").open("w", encoding="utf-8") as fh:
            for iid in ids:
                fh.write(json.dumps({
                    "instance_id": iid, "state": "terminal", "outcome": "resolved",
                    "duration_ms": 100, "queue_wait_ms": 10, "attempts": 1,
                }) + "\n")
        (tmp / "raw" / "results.json").write_text(json.dumps({
            "total_instances": n_instances, "resolved_instances": n_instances,
            "completed_instances": n_instances, "infra_failure_instances": 0,
            "empty_patch_instances": 0, "error_instances": 0,
        }), encoding="utf-8")
        records = [
            {"instance_id": ids[i % len(ids)], "api": "chat.completions", "model": "m",
             "stream": True, "status": 200, "ttft_ms": 10, "tpot_ms": 2, "output_tokens": 5}
            for i in range(n_requests)
        ]
        path = report.write_result_html(tmp, result, summary=summary, records=records)
        return path.read_text(encoding="utf-8")

    def test_large_report_sections_are_collapsed_by_default_with_counts(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            html = self._make_report(Path(td), 120, 130)
        self.assertNotIn("<script", html)
        for title in ("实例（120）", "SWE-bench 质量评测（120 个实例）", "逐请求明细（130 条"):
            m = re.search(
                r'<details class="section"([^>]*)><summary>' + re.escape(title) + r'.*?</summary>(.*?)</details>',
                html, re.S,
            )
            self.assertIsNotNone(m, f"缺少折叠区块：{title}")
            assert m is not None
            self.assertNotIn(" open", m.group(1), f"大列表区块应默认折叠：{title}")
            self.assertIn("<tr>", m.group(2), f"展开后应包含行数据：{title}")
        # Instance and evaluation tables render all 120 rows inside details.
        inst = re.search(r'<details class="section"[^>]*><summary>实例（120）</summary>(.*?)</details>', html, re.S)
        eval_sec = re.search(r'<details class="section"[^>]*><summary>SWE-bench 质量评测（120 个实例）</summary>(.*?)</details>', html, re.S)
        req = re.search(r'<details class="section"[^>]*><summary>逐请求明细（130 条.*?</summary>(.*?)</details>', html, re.S)
        assert inst and eval_sec and req
        self.assertEqual(inst.group(1).count("<tr>"), 121)  # header + 120 instances
        self.assertEqual(eval_sec.group(1).count("<code>"), 120)  # all 120 eval rows inside details
        self.assertEqual(req.group(1).count("<tr>"), 131)  # header + 130 requests
        # Top KPI cards are outside details and remain visible.
        self.assertLess(html.index('class="kpis"'), html.index('<details class="section"'))

    def test_small_report_sections_open_by_default(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            html = self._make_report(Path(td), 3, 2)
        self.assertIn('<details class="section" open><summary>实例（3）</summary>', html)
        self.assertIn('<details class="section" open><summary>SWE-bench 质量评测（3 个实例）</summary>', html)
        self.assertIn('<details class="section" open><summary>逐请求明细（2 条', html)


if __name__ == "__main__":
    unittest.main()
