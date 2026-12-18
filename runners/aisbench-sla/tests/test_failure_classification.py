#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""issue #284：探测点执行异常/无数据 与 SLA 阈值不满足 的归类与提示回归。"""
from __future__ import annotations

import os
import sys
import unittest
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_DIR = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(RUNNER_DIR, "tool"))

from sla_tool import sla_spec  # noqa: E402
from sla_tool import report as sla_report  # noqa: E402
from sla_tool.search import PointResult, SearchResult, SlaSearch  # noqa: E402


def rule():
    return sla_spec.build_rule("ttft_avg", 1200.0)


def cfg():
    return SimpleNamespace(start=2, sla_rules=lambda: [rule()])


class FailureClassificationTests(unittest.TestCase):
    def test_process_exit_is_unevaluable(self):
        p = PointResult(concurrency=1, ok=False, returncode=137, metrics={},
                        reason="进程退出码 137；TTFT AVG 无数据")
        kind, detail = p.failure_classification(cfg())
        self.assertEqual(kind, "unevaluable")
        self.assertIn("进程异常退出", detail)
        self.assertIn("137", detail)

    def test_missing_metrics_is_unevaluable(self):
        p = PointResult(concurrency=1, ok=False, returncode=0, metrics={}, reason="TTFT AVG 无数据")
        kind, detail = p.failure_classification(cfg())
        self.assertEqual(kind, "unevaluable")
        self.assertIn("指标无数据", detail)
        self.assertIn("ttft_avg_ms", detail)

    def test_threshold_violation_is_sla(self):
        p = PointResult(concurrency=1, ok=False, returncode=0,
                        metrics={"ttft_avg_ms": 1500.0},
                        reason="TTFT AVG <= 1200ms（实测 1500）")
        kind, detail = p.failure_classification(cfg())
        self.assertEqual(kind, "sla")
        self.assertIn("1200", detail)

    def test_ok_point_has_no_failure(self):
        p = PointResult(concurrency=1, ok=True, returncode=0,
                        metrics={"ttft_avg_ms": 100.0})
        self.assertEqual(p.failure_classification(cfg()), ("", ""))

    def _preflight_for(self, point):
        s = object.__new__(SlaSearch)
        s.cfg = cfg()
        s.on_point = None
        s.on_event = lambda _msg: None
        s.full_probes = 0
        s._probe = lambda concurrency, kind="probe": point
        result = SearchResult()
        s._preflight(result)
        return result

    def test_preflight_unevaluable_does_not_suggest_relaxing_sla(self):
        p = PointResult(concurrency=1, ok=False, returncode=1, metrics={},
                        reason="进程退出码 1", log_path="sla_out/g1/points/c1/full.log",
                        failure_kind="unevaluable", unevaluable_reason="进程异常退出（exit=1）")
        result = self._preflight_for(p)
        self.assertEqual(result.status, "preflight_unevaluable")
        self.assertIn("预检未得到可判定结果", result.note)
        self.assertIn("点日志", result.note)
        self.assertNotIn("请放宽 SLA", result.note)
        self.assertNotIn("能力矛盾", result.note)

    def test_preflight_threshold_failure_keeps_relax_hint(self):
        p = PointResult(concurrency=1, ok=False, returncode=0,
                        metrics={"ttft_avg_ms": 1500.0},
                        reason="TTFT AVG <= 1200ms（实测 1500）",
                        failure_kind="sla")
        result = self._preflight_for(p)
        self.assertEqual(result.status, "preflight_failed")
        self.assertIn("放宽 SLA", result.note)

    # ---- 真实 run() → _preflight → _ladder → _bisect → _finalize 状态机回归 ----
    def _run_config(self, *, start=1, max_concurrency=8):
        return SimpleNamespace(
            start=start, max_concurrency=max_concurrency, dry_run=False,
            sla_rules=lambda: [rule()], tolerance=1, max_bisect=5, max_probes=20,
            seed_per_point=False, reset_cache=False, request_rate=0,
            validate_for_search=lambda: None, validate_for_run=lambda: None,
        )

    def _run_with_points(self, points, *, start=1, max_concurrency=8):
        s = object.__new__(SlaSearch)
        s.cfg = self._run_config(start=start, max_concurrency=max_concurrency)
        s.on_point = None
        s.on_event = lambda _msg: None
        s.full_probes = 0
        s._probe_seq = 0
        s._round = 0
        s._warmup_done = False
        s.prefix_path = ""
        s.dataset_path = ""
        s._prepare = lambda: None
        seq = iter(points)
        # _probe 返回预置点；_preflight 的 kind 参数也要落到同一个点对象上。
        def fake_probe(concurrency, kind="probe"):
            p = next(seq)
            p.concurrency = concurrency
            p.kind = kind
            return p
        s._probe = fake_probe
        return s.run()

    def test_run_preflight_unevaluable_stops_and_exits_2(self):
        p = PointResult(concurrency=1, ok=False, returncode=1, metrics={},
                        reason="进程退出码 1", log_path="sla_out/g1/points/c1/full.log",
                        failure_kind="unevaluable", unevaluable_reason="进程异常退出（exit=1）")
        result = self._run_with_points([p], start=2, max_concurrency=8)
        self.assertEqual(result.status, "preflight_unevaluable")
        self.assertEqual(result.exit_code, 2)
        self.assertEqual(len(result.points), 1)
        self.assertNotEqual(result.status, "ok")
        self.assertNotIn("请放宽 SLA", result.note)
        self.assertIn("点日志", result.note)

    def test_run_default_start1_unevaluable_is_not_none_passed(self):
        p = PointResult(concurrency=1, ok=False, returncode=1, metrics={},
                        reason="进程退出码 1", log_path="sla_out/g1/points/c1/full.log",
                        failure_kind="unevaluable", unevaluable_reason="进程异常退出（exit=1）")
        result = self._run_with_points([p], start=1, max_concurrency=8)
        self.assertEqual(result.status, "unevaluable")
        self.assertEqual(result.exit_code, 3)
        self.assertIsNone(result.max_ok)
        self.assertNotEqual(result.status, "none_passed")
        self.assertIn("无法判定", result.note)
        self.assertNotIn("请放宽 SLA", result.note)

    def test_run_default_start1_real_sla_failure_is_none_passed(self):
        p = PointResult(concurrency=1, ok=False, returncode=0,
                        metrics={"ttft_avg_ms": 1500.0},
                        reason="TTFT AVG <= 1200ms（实测 1500）", failure_kind="sla")
        result = self._run_with_points([p], start=1, max_concurrency=8)
        self.assertEqual(result.status, "none_passed")
        self.assertEqual(result.exit_code, 3)
        self.assertIn("不满足 SLA", result.note)
        self.assertNotIn("无法判定", result.note)

    def test_run_ladder_unevaluable_after_pass_reports_partial(self):
        good = PointResult(concurrency=1, ok=True, returncode=0,
                           metrics={"ttft_avg_ms": 100.0})
        bad = PointResult(concurrency=2, ok=False, returncode=1, metrics={},
                          reason="进程退出码 1", log_path="sla_out/g1/points/c2/full.log",
                          failure_kind="unevaluable", unevaluable_reason="进程异常退出（exit=1）")
        result = self._run_with_points([good, bad], start=1, max_concurrency=8)
        self.assertEqual(result.status, "unevaluable")
        self.assertEqual(result.exit_code, 3)
        self.assertEqual(result.max_ok, 1)
        self.assertIn("已确认 c=1 满足 SLA", result.note)
        self.assertNotIn("请放宽 SLA", result.note)

    def test_run_bisect_unevaluable_does_not_narrow_as_sla_failure(self):
        points = [
            PointResult(concurrency=1, ok=True, returncode=0, metrics={"ttft_avg_ms": 100.0}),
            PointResult(concurrency=2, ok=True, returncode=0, metrics={"ttft_avg_ms": 100.0}),
            PointResult(concurrency=4, ok=True, returncode=0, metrics={"ttft_avg_ms": 100.0}),
            PointResult(concurrency=8, ok=False, returncode=0, metrics={"ttft_avg_ms": 1500.0},
                        reason="TTFT AVG <= 1200ms（实测 1500）", failure_kind="sla"),
            PointResult(concurrency=6, ok=False, returncode=1, metrics={},
                        reason="进程退出码 1", log_path="sla_out/g1/points/c6/full.log",
                        failure_kind="unevaluable", unevaluable_reason="进程异常退出（exit=1）"),
        ]
        result = self._run_with_points(points, start=1, max_concurrency=16)
        self.assertEqual(result.status, "unevaluable")
        self.assertEqual(result.max_ok, 4)
        self.assertEqual(result.exit_code, 3)
        self.assertIn("二分 c=6 无法判定", result.note)
        self.assertIn("已确认 c=4 满足 SLA", result.note)

    def test_csv_fields_include_failure_kind_and_reason(self):
        self.assertIn("failure_kind", sla_report.CSV_FIELDS)
        self.assertIn("unevaluable_reason", sla_report.CSV_FIELDS)


if __name__ == "__main__":
    unittest.main()
