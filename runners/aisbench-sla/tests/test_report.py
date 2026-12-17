#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""report.py（SLA 阶梯 HTML 报告）+ run.sh 结果映射的离线测试。

不需要 docker / ais_bench：直接用 sla_summary.json 夹具跑 report.py，
断言报告内容；再用 run.sh 的 PYRESULT 逻辑等价物（fixtures → result.json 字段）
锁住映射口径。跑法：`py -3.11 runners/aisbench-sla/tests/test_report.py`。
"""
from __future__ import annotations

import copy
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_DIR = os.path.dirname(HERE)
REPORT = os.path.join(RUNNER_DIR, "report.py")

FIXTURE_SUMMARY = {
    "tool": "aisbench-sla 0.7.0",
    "status": "completed",
    "exit_code": 0,
    "note": "搜索收敛：二分 2 轮",
    "error": None,
    "max_ok_concurrency": 8,
    "max_ok_concurrency_measured": 4,
    "measured_concurrency_min_ratio": 0.8,
    "degraded_points": [{"concurrency": 8, "measured_concurrency": 5.5,
                         "measured_concurrency_ratio": 0.6875, "reason": "实测并发未达 80%"}],
    "sla": {"ttft_avg_ms": 1200, "output_token_throughput_avg": 500},
    "sla_labels": ["TTFT avg ≤ 1200ms", "输出吞吐 ≥ 500 tok/s"],
    "search": {"start": 1, "max": 16, "tolerance": 1, "max_probes": 20,
               "max_bisect": 5, "prefix_warmup": "per-point"},
    "target": {"base_url": "http://mock:18080", "model": "mock-llm", "pods": ["mock:18080"]},
    "workload": {"input_len": 2048, "output_len": 32, "data_num": 64,
                 "request_rate": 0, "prefix_num": 1, "repeat_rate": "90%",
                 "seed": 1, "dp": 1, "dataset_type": "prefix_cache"},
    "dataset": {"source": "generated", "path": "/tmp/ds"},
    "duration_s": 123.4,
    "warnings": ["request_rate=3 且目标并发高时可能压不满"],
    "throughput": {"peak": {"value": 512.3, "concurrency": 8},
                   "best_within_sla": {"value": 380.1, "concurrency": 4}},
    "points": [
        {"kind": "preflight", "concurrency": 1, "seed": 1, "output_len": 32,
         "verdict": "PASS", "degraded": False, "degraded_reason": None,
         "measured_concurrency_ratio": 1.0, "reason": "",
         "output_token_throughput": 41.5, "request_throughput_qps": 3.2,
         "request_rate": 0, "total_requests": 64,
         "ttft_avg_ms": 142.7, "ttft_p90_ms": 142.7,
         "tpot_avg_ms": -1, "tpot_p90_ms": -1,
         "e2el_avg_ms": 151.0, "e2el_p90_ms": 151.0,
         "measured_concurrency": 1.0, "hbm_hit_rate": 0.0, "ext_hit_rate": None,
         "hit_rate_note": "", "elapsed_s": 12.1, "log_path": "logs"},
        {"kind": "probe", "concurrency": 2, "seed": 2, "output_len": 32,
         "verdict": "PASS", "degraded": False, "degraded_reason": None,
         "measured_concurrency_ratio": 0.99, "reason": "",
         "output_token_throughput": 91.5, "request_throughput_qps": 5.7,
         "request_rate": 0, "total_requests": 64,
         "ttft_avg_ms": 194.9, "ttft_p90_ms": 215.7,
         "tpot_avg_ms": 10.0, "tpot_p90_ms": 11.1,
         "e2el_avg_ms": 344.9, "e2el_p90_ms": 381.9,
         "measured_concurrency": 1.97, "hbm_hit_rate": 0.427, "ext_hit_rate": None,
         "hit_rate_note": "", "elapsed_s": 30.5, "log_path": "logs"},
        {"kind": "probe", "concurrency": 4, "seed": 3, "output_len": 32,
         "verdict": "PASS", "degraded": False, "degraded_reason": None,
         "measured_concurrency_ratio": 0.93, "reason": "",
         "output_token_throughput": 195.1, "request_throughput_qps": 12.2,
         "request_rate": 0, "total_requests": 64,
         "ttft_avg_ms": 173.5, "ttft_p90_ms": 196.5,
         "tpot_avg_ms": 8.9, "tpot_p90_ms": 10.2,
         "e2el_avg_ms": 307.6, "e2el_p90_ms": 347.1,
         "measured_concurrency": 3.72, "hbm_hit_rate": 0.6611, "ext_hit_rate": None,
         "hit_rate_note": "", "elapsed_s": 45.2, "log_path": "logs"},
        {"kind": "probe", "concurrency": 8, "seed": 4, "output_len": 32,
         "verdict": "FAIL", "degraded": True, "degraded_reason": "实测并发未达 80%",
         "measured_concurrency_ratio": 0.6875, "reason": "tpot_p90_ms 超阈值",
         "output_token_throughput": 313.4, "request_throughput_qps": 20.1,
         "request_rate": 0, "total_requests": 64,
         "ttft_avg_ms": 201.1, "ttft_p90_ms": 240.0,
         "tpot_avg_ms": 12.4, "tpot_p90_ms": 18.9,
         "e2el_avg_ms": 402.0, "e2el_p90_ms": 460.0,
         "measured_concurrency": 5.5, "hbm_hit_rate": 0.75, "ext_hit_rate": None,
         "hit_rate_note": "", "elapsed_s": 60.0, "log_path": "logs"},
    ],
}


def run_report(out_dir, summary, env_extra=None):
    summary_path = os.path.join(out_dir, "sla_summary.json")
    with open(summary_path, "w", encoding="utf-8") as handle:
        json.dump(summary, handle, ensure_ascii=False)
    env = dict(os.environ)
    env.update({
        "AG_STATUS": "succeeded", "AG_CODE": "", "AG_REASON": "",
        "AG_TASK_ID": "t-test", "AG_ATTEMPT": "2", "AG_RUNNER_SEQ": "3",
        "AG_RUNNER_VERSION": "0.6.0", "AG_DURATION_MS": "76825",
        "AG_OUTPUT_DIR": out_dir,
    })
    env.update(env_extra or {})
    result = subprocess.run([sys.executable, REPORT, "--summary", summary_path,
                             "--out", out_dir],
                            capture_output=True, text=True, env=env)
    assert result.returncode == 0, result.stderr
    return os.path.join(out_dir, "result.html")


def run_report_multi(out_dir, summaries, env_extra=None):
    """旧 CLI 的可重复 --summary：出现顺序 = 组号 1..N。"""
    env = dict(os.environ)
    env.update({
        "AG_STATUS": "succeeded", "AG_CODE": "", "AG_REASON": "",
        "AG_TASK_ID": "t-test-multi", "AG_ATTEMPT": "2", "AG_RUNNER_SEQ": "3",
        "AG_RUNNER_VERSION": "0.8.5", "AG_DURATION_MS": "45000",
    })
    env.update(env_extra or {})
    arguments = []
    for index, summary in enumerate(summaries, 1):
        path = os.path.join(out_dir, "summary-g%d.json" % index)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(summary, handle, ensure_ascii=False)
        arguments += ["--summary", path]
    result = subprocess.run([sys.executable, REPORT] + arguments
                            + ["--out", out_dir],
                            capture_output=True, text=True, env=env)
    assert result.returncode == 0, result.stderr
    return os.path.join(out_dir, "result.html")


def run_report_groups_root(out_dir, entries, env_extra=None):
    """run.sh 的新 CLI：--groups-root sla_out（读 g<组>/group.json + summary）。"""
    env = dict(os.environ)
    env.update({
        "AG_STATUS": "succeeded", "AG_CODE": "", "AG_REASON": "",
        "AG_TASK_ID": "t-test-root", "AG_ATTEMPT": "1", "AG_RUNNER_SEQ": "1",
        "AG_RUNNER_VERSION": "0.8.5", "AG_DURATION_MS": "30000",
    })
    env.update(env_extra or {})
    sla_root = os.path.join(out_dir, "sla_out")
    for entry in entries:
        directory = os.path.join(sla_root, "g%d" % entry["group"])
        os.makedirs(directory, exist_ok=True)
        if entry.get("summary") is not None:
            with open(os.path.join(directory, "sla_summary.json"), "w",
                      encoding="utf-8") as handle:
                json.dump(entry["summary"], handle, ensure_ascii=False)
        meta = {
            "group": entry["group"], "line": entry.get("line", entry["group"]),
            "params": entry.get("params", {"sla": ["ttft.avg:1200"],
                                           "work_path": "/tmp/aisbench-ws"}),
            "rc": entry.get("rc", 0),
            "status": entry.get("status", "succeeded"),
            "code": entry.get("code", ""),
            "reason": entry.get("reason", "工具退出码 0：已得到 SLA 搜索结论"),
            "retryable": False, "exit_code": 0, "duration_ms": 100,
            "summary": "sla_out/g%d/sla_summary.json" % entry["group"],
            "summary_valid": entry.get("summary_valid", entry.get("summary") is not None),
            "summary_problem": entry.get("summary_problem", ""),
            "tool_version": "0.7.0",
            "effective_work_path": "/tmp/aisbench-ws/argus-g%d" % entry["group"],
        }
        with open(os.path.join(directory, "group.json"), "w", encoding="utf-8") as handle:
            json.dump(meta, handle, ensure_ascii=False)
    result = subprocess.run([sys.executable, REPORT, "--groups-root", sla_root,
                             "--out", out_dir],
                            capture_output=True, text=True, env=env)
    assert result.returncode == 0, result.stderr
    return os.path.join(out_dir, "result.html")


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="sla-report-")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_ladder_report_content(self):
        path = run_report(self.root, FIXTURE_SUMMARY)
        self.assertTrue(os.path.isfile(path), "result.html 没生成")
        doc = io.open(path, encoding="utf-8").read()
        # 自包含：无外部资源引用（用户数据里的 URL 不算）
        self.assertNotIn('src="http', doc)
        self.assertNotIn('href="http', doc)
        self.assertNotIn("<script", doc)
        # 结论卡：实测口径 / 配置口径分开
        self.assertIn("最大可行并发（实测口径）", doc)
        self.assertIn("最大可行并发（配置口径）", doc)
        # 阶梯表 4 行（含 FAIL 点 + 预检行），verdict 徽标
        self.assertEqual(len(re.findall(r'<span class="v-(?:pass|fail)">', doc)), 4)
        self.assertIn("降级", doc)
        # 并发列在行里、点类型作副标（曾经漏掉这一格导致整行右移一列）
        self.assertIn('<td class="n">1<span class="sub">预检</span></td>', doc)
        # SLA 口径：阈值直接印在表头（≤ / ≥），不再只放一张独立表
        self.assertIn("TTFT avg", doc)
        self.assertIn("判定口径与负载形态", doc)
        self.assertIn("输出吞吐 ≥ 500 tok/s", doc)
        # 负载口径也在同一网格里（旧版完全没有：看不出压的是多长上下文）
        self.assertIn("输入 / 输出长度", doc)
        # 趋势图 ≥ 3 张（TTFT/TPOT/E2EL/吞吐/命中率）
        self.assertGreaterEqual(len(re.findall(r"<svg ", doc)), 3)
        # SLA 阈值虚线标签（吞吐 500、延迟 1200——_fmt 千分位逗号）
        self.assertIn("阈值 500", doc)
        self.assertIn("阈值 1,200", doc)
        # 高亮行：c=4 是实测口径的最大可行并发
        self.assertIn('class="chosen"', doc)
        # 命中率按百分数显示（0.427 → 42.7）；外部命中率列必须存在（没采集到渲染 —）
        self.assertIn("42.7", doc)
        self.assertIn("命中率 Ext", doc)
        # 哨兵 → —（preflight 行 tpot=-1）
        self.assertIn("—", doc)
        # 降级点单独列出
        self.assertIn("c=8", doc)

    def test_result_csv_matches_ladder(self):
        """result.csv：与阶梯表同列同序、一行一个探测点（按并发升序）。

        这是「SLA 结果放哪」的一部分：人看 result.html，横比/二次处理用 result.csv，
        机器消费仍走 result.json；工具的全列原始数据在 sla_out/sla_points.csv 不动。"""
        import csv as csv_mod
        path = run_report(self.root, FIXTURE_SUMMARY)
        csv_path = os.path.join(os.path.dirname(path), "result.csv")
        self.assertTrue(os.path.isfile(csv_path), "result.csv 没生成")
        with open(csv_path, newline="", encoding="utf-8") as handle:
            rows = list(csv_mod.DictReader(handle))
        self.assertEqual(len(rows), 4, "4 个探测点（warmup 不在这里，但本夹具没有 warmup）")
        self.assertEqual([row["concurrency"] for row in rows], ["1", "2", "4", "8"],
                         "按并发升序、并发不带小数点")
        self.assertEqual([row["verdict"] for row in rows], ["PASS", "PASS", "PASS", "FAIL"])
        self.assertEqual([row["kind"] for row in rows],
                         ["preflight", "probe", "probe", "probe"])
        self.assertEqual(rows[1]["hbm_hit_rate_pct"], "42.7")   # 0.427 → 百分数
        self.assertEqual(rows[1]["ext_hit_rate_pct"], "")        # 没有 external 计数器 → 空
        self.assertEqual(rows[0]["tpot_avg_ms"], "")            # -1 哨兵 → 空，不写 -1
        self.assertEqual(rows[3]["degraded"], "true")
        self.assertEqual(rows[3]["reason"], "tpot_p90_ms 超阈值")

    def test_hit_rate_by_endpoint_table(self):
        """metrics_info：逐端点命中率表（PD 分离时看每个 P 节点）。

        老摘要没有 hit_rate_by_endpoint → 不画这张表（单端点也没有信息量）。"""
        summary = json.loads(json.dumps(FIXTURE_SUMMARY))
        for point in summary["points"]:
            point["hit_rate_by_endpoint"] = {
                "10.3.4.1:8090": {"hbm_hit_rate": 0.60, "ext_hit_rate": 0.20},
                "10.3.4.2:8091": {"hbm_hit_rate": 0.70, "ext_hit_rate": None},
            }
        path = run_report(self.root, summary)
        doc = io.open(path, encoding="utf-8").read()
        self.assertIn("按 metrics 端点", doc)
        self.assertIn("10.3.4.1:8090", doc)
        self.assertIn("10.3.4.2:8091", doc)
        self.assertIn("60", doc)          # 0.60 → 60%
        self.assertIn("70", doc)          # 0.70 → 70%
        self.assertIn("合计", doc)
        # 没有 metrics_info 的普通摘要（夹具默认）：不出这张表
        path2 = run_report(self.root, dict(FIXTURE_SUMMARY))
        doc2 = io.open(path2, encoding="utf-8").read()
        self.assertNotIn("按 metrics 端点", doc2)
        # 上下文里仍然写明 metrics 端点（夹具 target.pods = mock:18080）
        self.assertIn("metrics 端点", doc2)

    def test_failed_status_renders(self):
        summary = dict(FIXTURE_SUMMARY, status="failed",
                       error="SLA 无法满足：预检不达标", max_ok_concurrency=None)
        path = run_report(self.root, summary, {"AG_STATUS": "failed",
                                               "AG_CODE": "SLA_PRECHECK_FAILED",
                                               "AG_REASON": "预检不达标"})
        doc = io.open(path, encoding="utf-8").read()
        self.assertIn('class="badge bad">failed', doc)
        self.assertIn("工具报错：SLA 无法满足", doc)

    def test_single_point_no_charts(self):
        summary = dict(FIXTURE_SUMMARY, points=[FIXTURE_SUMMARY["points"][0]])
        path = run_report(self.root, summary)
        doc = io.open(path, encoding="utf-8").read()
        self.assertNotIn("<svg ", doc)
        self.assertIn("探测点不足 2 个", doc)

    def test_multi_group_report_and_csv(self):
        """多组对比：结论速览 + 按组阶梯/关键指标；CSV 开头 group 列且可横比。"""
        second = copy.deepcopy(FIXTURE_SUMMARY)
        second["sla"] = {"ttft_avg_ms": 800, "tpot_avg_ms": 20}
        second["sla_labels"] = ["TTFT avg ≤ 800ms", "TPOT avg ≤ 20ms"]
        second["max_ok_concurrency"] = 2
        second["max_ok_concurrency_measured"] = 2
        second["sla_max_concurrency"] = 2
        for point in second["points"]:
            point["ttft_avg_ms"] = 80.0
            point["tpot_p90_ms"] = 9.0
        path = run_report_multi(self.root, [FIXTURE_SUMMARY, second])
        doc = io.open(path, encoding="utf-8").read()
        self.assertNotIn("<script", doc)
        self.assertNotIn('src="http', doc)
        self.assertNotIn('href="http', doc)
        self.assertIn("结论速览", doc)
        self.assertIn("实验组 1", doc)
        self.assertIn("实验组 2", doc)
        self.assertIn("TTFT avg ≤ 1200ms", doc)
        self.assertIn("TTFT avg ≤ 800ms", doc)
        self.assertIn("最大可行并发（实测口径）", doc)
        self.assertIn("探测阶梯", doc)
        self.assertIn("趋势（x = 并发）", doc)  # 多组同样有趋势章节
        # 两组的探测阶梯都在（4 点 × 2 组），不是只有最后一组
        self.assertGreaterEqual(len(re.findall(r'<span class="v-(?:pass|fail)">', doc)), 8)
        csv_path = os.path.join(self.root, "result.csv")
        self.assertTrue(os.path.isfile(csv_path), "多组 result.csv 没生成")
        with open(csv_path, newline="", encoding="utf-8") as handle:
            reader = __import__("csv").DictReader(handle)
            self.assertEqual(reader.fieldnames[0], "group", "group 必须是第一列")
            rows = list(reader)
        self.assertEqual(len(rows), 8)
        self.assertEqual(rows[0]["group"], "1")
        self.assertEqual(rows[4]["group"], "2")
        self.assertEqual([row["concurrency"] for row in rows[:4]],
                         ["1", "2", "4", "8"])
        self.assertEqual([row["concurrency"] for row in rows[4:]],
                         ["1", "2", "4", "8"])
        self.assertEqual(rows[4]["ttft_avg_ms"], "80")

    def test_groups_root_includes_failed_group(self):
        """run.sh 的 --groups-root：失败组也在报告里，且列明错误码/原因/参数。"""
        second = {"sla": ["ttft.avg:1"], "work_path": "/tmp/aisbench-ws",
                  "input_len": 64, "max": 8}
        path = run_report_groups_root(self.root, [
            {"group": 1, "summary": FIXTURE_SUMMARY,
             "params": {"sla": ["ttft.avg:1200"], "work_path": "/tmp/aisbench-ws"}},
            {"group": 2, "summary": None, "status": "failed", "rc": 1,
             "code": "RUNNER_NONZERO_EXIT", "reason": "工具退出码 1：执行失败",
             "summary_valid": False, "line": 3, "params": second},
        ])
        doc = io.open(path, encoding="utf-8").read()
        self.assertNotIn("<script", doc)
        self.assertIn("结论速览", doc)
        self.assertIn("实验组 1", doc)
        self.assertIn("实验组 2", doc)
        self.assertIn("原文件第 3 行", doc)
        self.assertIn("RUNNER_NONZERO_EXIT", doc)
        self.assertIn("工具退出码 1：执行失败", doc)
        self.assertIn("组参数", doc)
        self.assertIn("ttft.avg:1", doc)
        csv_path = os.path.join(self.root, "result.csv")
        with open(csv_path, newline="", encoding="utf-8") as handle:
            rows = list(__import__("csv").DictReader(handle))
        self.assertEqual({row["group"] for row in rows}, {"1"},
                         "失败组没有探测点，不应伪造 CSV 行")


if __name__ == "__main__":
    unittest.main(verbosity=2)
