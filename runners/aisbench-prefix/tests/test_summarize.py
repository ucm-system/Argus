#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""`summarize.py`：sidecar 事件 → result.json 的映射（离线，不需要镜像）。

重点锁四件事：
1. 指标名**不编码维度**（附录 A / openapi ResultMetric）：统计量走 `statistic`、
   单位走 `unit`、并发与阶段走 `labels`；
2. `DEFAULT_METRICS` 的哨兵值（99999 / 9999）= 「没解析到」，绝不能当成测量值写出去，
   要落到 `notes` 的「未写入的指标」里；
3. 命中率按 `ALL_PODS` 差分给出，hbm 与 external 用 `labels.scope` 区分；
4. 退出码 0 但一条指标都没有 ⇒ `RESULT_INVALID`（§5.8「执行完成」要有可消费的结果）。

跑法：`py -3.11 runners/aisbench-prefix/tests/test_summarize.py`
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_DIR = os.path.dirname(HERE)
SUMMARIZE = os.path.join(RUNNER_DIR, "summarize.py")

FULL_METRICS = {
    "current_time": "2026-11-27 12:00:00",
    "input_len": 2048, "output_len": 1024, "total_req": 64, "max_cc": 8, "cc": 7.6,
    "rr": 0, "repeat_rate": 0.9,
    "TTFT avg": 120.5, "TTFT P90": 310.25, "TPOT avg": 8.4, "TPOT SLO_P90": 15.75,
    "E2E_time": 99999, "E2EL avg": 980.0, "E2EL P90": 1500.0,
    "output_throughput": 512.25, "single_output_throughput": 64.03,
    "E2E_throughput": 1580.0, "single_E2E_throughput": 197.5,
    "qps": 0.5, "qpm": 30.0, "input_token_throughput": 1024.5,
    "prefill_token_throughput": 9999,          # 哨兵：= 没解析到
}

CONFIG_EVENT = {
    "kind": "config", "input_len": 2048, "output_len": 1024, "data_num": 64,
    "request_rate": 0, "target": "http://mock:18080/v1（url）", "model_name": "mock-llm",
    "model_path": "/models/mock", "dataset_type": "prefix_cache", "prefix_num": 1,
    "repeat_rate": 0.9, "seed": 1, "dp": 1, "dataset": "none",
    "dataset_path": "/tmp/ds/c8", "work_path": "/tmp/prefix-ws",
    "summarizer": "default_perf", "test_type": "stream", "npu_num": 8,
}

HIT_EVENT = {
    "kind": "hit", "phase": "full", "concurrency": "8",
    "external_available": True,
    "rows": [
        {"scope": "10.0.0.1:18080/engine0", "hbm_hits": 900, "hbm_queries": 1000,
         "external_hits": 10, "external_queries": 100, "external_available": True},
        {"scope": "ALL_PODS", "hbm_hits": 900, "hbm_queries": 1000,
         "external_hits": 20, "external_queries": 200, "external_available": True},
    ],
    "skipped_pods": [], "reason": "",
}

# vLLM 默认只有 vllm:prefix_cache_*（external_* 是连接器才有的）——kind 真跑就是这个形态：
# 上游会因为 8 个字典不齐而把整张命中率表丢掉，现在只丢 external 那一列。
HIT_EVENT_HBM_ONLY = {
    "kind": "hit", "phase": "full", "concurrency": "8", "external_available": False,
    "rows": [
        {"scope": "ALL_PODS", "hbm_hits": 500, "hbm_queries": 1000,
         "external_hits": 0, "external_queries": 0, "external_available": False},
    ],
    "skipped_pods": [], "reason": "",
}


def write_events(root, point, events, group=1):
    """写一组点目录（g<组>-c<并发>，与 run.sh 的多组目录约定一致）。"""
    directory = os.path.join(root, "prefix_out", "points", "g%d-c%s" % (group, point))
    os.makedirs(directory, exist_ok=True)
    with open(os.path.join(directory, "events.jsonl"), "w", encoding="utf-8") as handle:
        for event in events:
            handle.write(json.dumps(event, ensure_ascii=False) + "\n")
    # 两个产物文件，验证 artifacts 的相对路径与大小
    with open(os.path.join(directory, "aisbench.log"), "w", encoding="utf-8") as handle:
        handle.write("│ TTFT │ total │ 1.00 ms │\n")
    return directory


def run_summarize(root, env_extra=None):
    env = dict(os.environ)
    env.update({"AG_TASK_ID": "t-test", "AG_ATTEMPT": "3", "AG_RUNNER_SEQ": "2",
                "AG_STATUS": "succeeded", "AG_CODE": "", "AG_REASON": "",
                "AG_RC": "0", "AG_RETRYABLE": "false", "AG_EXTRA_NOTE": "",
                "AG_RUNNER_VERSION": "0.1.0", "AG_RUNNER_IMAGE": "img:0.1.0",
                "AG_TOOL_VERSION": "0.1.0"})
    env.update(env_extra or {})
    result = subprocess.run([sys.executable, SUMMARIZE, "--out", root],
                            capture_output=True, text=True, env=env)
    assert result.returncode == 0, result.stderr
    with open(os.path.join(root, "result.json"), "r", encoding="utf-8") as handle:
        return json.load(handle)


class SummarizeTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="prefix-sum-")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def metrics_by(self, data, name, **labels):
        out = []
        for metric in data["metrics"]:
            if metric["name"] != name:
                continue
            if all(metric.get("labels", {}).get(k) == v for k, v in labels.items()):
                out.append(metric)
        return out

    # ------------------------------------------------------------------ 用例
    def test_happy_path_maps_metrics(self):
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "prefix", "concurrency": "1",
             "values": dict(FULL_METRICS, max_cc=1, cc=1.0)},
            HIT_EVENT,
            {"kind": "metrics", "phase": "full", "concurrency": "8",
             "values": FULL_METRICS},
        ])
        data = run_summarize(self.root)
        self.assertEqual(data["status"], "succeeded")
        self.assertEqual(data["schema_version"], "2.0")
        self.assertEqual(data["task_id"], "t-test")
        self.assertEqual(data["attempt_no"], 3)
        self.assertEqual(data["runner"]["name"], "aisbench-prefix")
        self.assertIsNone(data["error"])

        ttft = self.metrics_by(data, "ttft", concurrency="8", phase="full")
        stats = {item["statistic"]: item for item in ttft}
        self.assertEqual(stats["mean"]["value"], 120.5)
        self.assertEqual(stats["mean"]["unit"], "ms")
        self.assertEqual(stats["p90"]["value"], 310.25)
        self.assertEqual(stats["mean"]["sample_size"], 64)

        throughput = self.metrics_by(data, "output_throughput", concurrency="8",
                                     phase="full", scope="per_device")
        self.assertEqual(throughput[0]["value"], 64.03)

        # 名字不编码维度：同一个 name 靠 labels 区分并发/阶段
        names = {m["name"] for m in data["metrics"]}
        self.assertNotIn("ttft_p90_ms", names)
        self.assertIn("measured_concurrency", names)

        hits = self.metrics_by(data, "hit_rate", phase="full")
        scopes = {item["labels"]["scope"]: item["value"] for item in hits}
        self.assertEqual(scopes["hbm"], 90.0)         # 900 / 1000
        self.assertEqual(scopes["external"], 10.0)    # 20 / 200

        self.assertIn("prefill_token_throughput", str(data["notes"]))

    def test_sentinels_are_not_reported_as_measurements(self):
        """全是哨兵值 ⇒ 一条指标都不写，并在 notes 说明。"""
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8",
             "values": {"input_len": 99999, "output_len": 99999, "total_req": 99999,
                        "max_cc": 99999, "cc": 99999, "TTFT avg": 99999,
                        "E2EL avg": 9999, "qps": 9999,
                        "output_throughput": 99999, "single_output_throughput": 99999,
                        "input_token_throughput": 9999, "prefill_token_throughput": 9999,
                        "E2E_throughput": 9999, "single_E2E_throughput": 9999}},
        ])
        data = run_summarize(self.root)
        self.assertEqual(data["metrics"], [])
        self.assertEqual(data["status"], "failed")
        self.assertEqual(data["error"]["code"], "RESULT_INVALID")
        self.assertIn("没解析到任何性能统计量", data["notes"])

    def test_no_events_is_result_invalid(self):
        os.makedirs(os.path.join(self.root, "prefix_out", "points"), exist_ok=True)
        data = run_summarize(self.root, {"AG_STATUS": "succeeded"})
        self.assertEqual(data["status"], "failed")
        self.assertEqual(data["error"]["code"], "RESULT_INVALID")

    def test_failed_status_keeps_error_object(self):
        write_events(self.root, "8", [dict(CONFIG_EVENT),
                                      {"kind": "metrics", "phase": "full",
                                       "concurrency": "8", "values": FULL_METRICS}])
        data = run_summarize(self.root, {"AG_STATUS": "failed",
                                         "AG_CODE": "RUNNER_NONZERO_EXIT",
                                         "AG_REASON": "2 个并发点全部失败",
                                         "AG_RC": "4"})
        self.assertEqual(data["status"], "failed")
        self.assertEqual(data["error"]["code"], "RUNNER_NONZERO_EXIT")
        self.assertEqual(data["error"]["message"], "2 个并发点全部失败")
        self.assertEqual(data["error"]["detail"]["tool_exit_code"], 4)

    def test_hit_rate_absent_is_explained(self):
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            {"kind": "hit", "phase": "full", "concurrency": "8", "rows": [],
             "skipped_pods": ["10.0.0.1:18080"], "reason": "快照不完整"},
        ])
        data = run_summarize(self.root)
        self.assertEqual(self.metrics_by(data, "hit_rate"), [])
        self.assertIn("hit_rate", data["notes"])

    def test_hit_rate_hbm_only_when_external_missing(self):
        """只有 vllm:prefix_cache_* 的服务（kind 实测形态）：hbm 出数，external 说明而不是 0。"""
        import copy
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            copy.deepcopy(HIT_EVENT_HBM_ONLY),
        ])
        data = run_summarize(self.root)
        hbm = self.metrics_by(data, "hit_rate", scope="hbm")
        ext = self.metrics_by(data, "hit_rate", scope="external")
        self.assertEqual(len(hbm), 1)
        self.assertEqual(hbm[0]["value"], 50.0)          # 500 / 1000
        self.assertEqual(ext, [], "external 没有计数器就不该编一个 0%")
        self.assertIn("external_prefix_cache", data["notes"])
        # 非 UCM 部署：不得出现新增的 UCM scopes
        for scope in ("ucm_hbm", "ucm", "miss", "total", "cache", "posix",
                      "yuanrong_dram", "yuanrong_ssd"):
            self.assertEqual(self.metrics_by(data, "hit_rate", scope=scope), [])
        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        self.assertNotIn("<h2>UCM 分层命中率</h2>", doc)
        self.assertNotIn("Connector 查询 token 构成", doc)

    def test_hit_rate_per_point_in_sweep(self):
        """阶梯里每个并发点都要有自己的命中率（kind 实测发现只取了最后一点）。"""
        import copy
        write_events(self.root, "2", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "2", "values": FULL_METRICS},
            dict(copy.deepcopy(HIT_EVENT_HBM_ONLY), concurrency="2"),
        ])
        write_events(self.root, "4", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "4", "values": FULL_METRICS},
            dict(copy.deepcopy(HIT_EVENT_HBM_ONLY), concurrency="4"),
        ])
        data = run_summarize(self.root)
        hits = self.metrics_by(data, "hit_rate", scope="hbm")
        self.assertEqual(len(hits), 2, "两点阶梯应出两条命中率")
        self.assertEqual(sorted(str(item["labels"]["concurrency"]) for item in hits), ["2", "4"])

    def test_hit_rate_per_endpoint_rows(self):
        """metrics_info：聚合（不带 endpoint）与逐端点（labels.endpoint）都要有。

        PD 分离时默认端点往往采集不到；给了 metrics_info 以后，每个端点各算一份，
        报告里既能看「合计」，也能看「每个 P 节点吃多少」。"""
        import copy
        hit = copy.deepcopy(HIT_EVENT_HBM_ONLY)
        hit["external_available"] = True
        hit["rows"] = [
            {"level": "pod", "scope": "10.3.4.1:8090", "endpoint": "10.3.4.1:8090",
             "hbm_hits": 700, "hbm_queries": 1000,
             "external_hits": 60, "external_queries": 200, "external_available": True},
            {"level": "pod", "scope": "10.3.4.2:8091", "endpoint": "10.3.4.2:8091",
             "hbm_hits": 800, "hbm_queries": 1000,
             "external_hits": 80, "external_queries": 200, "external_available": True},
            {"level": "all", "scope": "ALL_PODS",
             "hbm_hits": 1500, "hbm_queries": 2000,
             "external_hits": 140, "external_queries": 400, "external_available": True},
        ]
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            hit,
        ])
        data = run_summarize(self.root)
        # 聚合：不带 endpoint 的那条（70% = 1500/2000 之外，hbm=75%）
        aggregate = [m for m in self.metrics_by(data, "hit_rate", scope="hbm")
                     if "endpoint" not in m["labels"]]
        self.assertEqual(len(aggregate), 1)
        self.assertEqual(aggregate[0]["value"], 75.0)          # 1500 / 2000
        # 逐端点：两条 HBM + 两条 External
        hbm = {m["labels"]["endpoint"]: m["value"]
               for m in self.metrics_by(data, "hit_rate", scope="hbm")
               if m["labels"].get("endpoint")}
        self.assertEqual(hbm, {"10.3.4.1:8090": 70.0, "10.3.4.2:8091": 80.0})
        ext = {m["labels"]["endpoint"]: m["value"]
               for m in self.metrics_by(data, "hit_rate", scope="external")
               if m["labels"].get("endpoint")}
        self.assertEqual(ext, {"10.3.4.1:8090": 30.0, "10.3.4.2:8091": 40.0})
        self.assertEqual(data["workload"]["metrics_endpoints"],
                         ["10.3.4.1:8090", "10.3.4.2:8091"])
        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        self.assertIn("按 metrics 端点", doc)
        self.assertIn("10.3.4.1:8090", doc)
        self.assertIn("合计", doc)

    def test_single_endpoint_does_not_duplicate_hit_rate(self):
        """只给一个 metrics 端点：不额外画「按端点」的表（与合计完全一样）。"""
        import copy
        hit = copy.deepcopy(HIT_EVENT_HBM_ONLY)
        hit["rows"] = [
            {"level": "pod", "scope": "10.3.4.1:8090", "endpoint": "10.3.4.1:8090",
             "hbm_hits": 500, "hbm_queries": 1000,
             "external_hits": 0, "external_queries": 0, "external_available": False},
            {"level": "all", "scope": "ALL_PODS",
             "hbm_hits": 500, "hbm_queries": 1000,
             "external_hits": 0, "external_queries": 0, "external_available": False},
        ]
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            hit,
        ])
        data = run_summarize(self.root)
        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        self.assertNotIn("按 metrics 端点", doc)
        # 但机器可读面仍然带 endpoint（表格不画，数据不丢）
        self.assertTrue([m for m in self.metrics_by(data, "hit_rate")
                         if m["labels"].get("endpoint")])

    def test_endpoint_table_uses_full_phase_only(self):
        """端点表只能取 full 阶段：点目录里同时有 prefix（预热）与 full 两条 hit 时，
        旧实现取第一条 → 表里显示预热命中率，与上表 full 值对不上。"""
        import copy
        def hit_event(phase, hits, queries):
            return {
                "kind": "hit", "phase": phase, "concurrency": "8",
                "external_available": False,
                "rows": [
                    {"level": "pod", "scope": "10.3.4.1:8090", "endpoint": "10.3.4.1:8090",
                     "hbm_hits": hits, "hbm_queries": queries,
                     "external_hits": 0, "external_queries": 0, "external_available": False},
                    {"level": "pod", "scope": "10.3.4.2:8091", "endpoint": "10.3.4.2:8091",
                     "hbm_hits": hits, "hbm_queries": queries,
                     "external_hits": 0, "external_queries": 0, "external_available": False},
                    {"level": "all", "scope": "ALL_PODS",
                     "hbm_hits": hits * 2, "hbm_queries": queries * 2,
                     "external_hits": 0, "external_queries": 0, "external_available": False},
                ],
                "skipped_pods": [], "reason": "",
            }
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            hit_event("prefix", 30, 90),      # 33.33%
            hit_event("full", 700, 1000),     # 70%
        ])
        run_summarize(self.root)
        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        section = doc[doc.index("按 metrics 端点"):]
        self.assertIn("70", section)
        self.assertNotIn("33.33", section)

    def test_metric_keys_are_unique(self):
        """平台侧硬规则：`name+statistic+labels` 在同一 result.json 内必须唯一，
        否则整个 Task 判 RESULT_INVALID（kind 真跑就是这么翻车的）。
        两点阶梯的预热阶段并发相同（都= prefix_num），必须靠 labels.point 区分。
        """
        import copy
        import json
        from collections import Counter
        for point, conc in (("2", "2"), ("4", "4")):
            write_events(self.root, point, [
                dict(CONFIG_EVENT),
                {"kind": "metrics", "phase": "prefix", "concurrency": "1",
                 "values": dict(FULL_METRICS, max_cc=1, cc=1.0)},
                copy.deepcopy(HIT_EVENT_HBM_ONLY) | {"concurrency": conc},
                {"kind": "metrics", "phase": "full", "concurrency": conc,
                 "values": dict(FULL_METRICS, max_cc=int(conc))},
            ])
        data = run_summarize(self.root)
        keys = Counter((m["name"], m["statistic"],
                        json.dumps(m.get("labels") or {}, sort_keys=True, ensure_ascii=False))
                       for m in data["metrics"])
        dupes = [key for key, count in keys.items() if count > 1]
        self.assertEqual(dupes, [], f"有重复的指标键：{dupes[:2]}")
        self.assertGreater(len(data["metrics"]), 30)
        self.assertEqual(data["status"], "succeeded")

    def test_result_csv_is_aggregated(self):
        """观察面：输出根目录的 **result.csv**（原 aisbench_result.csv 升格）要保持上游列序，
        一行 = 一个并发点的一个阶段；哨兵值留空而不是照抄 99999。"""
        import copy
        import csv as csv_mod
        for point, conc in (("2", "2"), ("4", "4")):
            write_events(self.root, point, [
                dict(CONFIG_EVENT, model_path="/models/mini"),
                {"kind": "metrics", "phase": "prefix", "concurrency": "1",
                 "values": dict(FULL_METRICS, max_cc=1, cc=1.0,
                                **{"TTFT P90": 99999, "prefill_token_throughput": 9999})},
                copy.deepcopy(HIT_EVENT_HBM_ONLY) | {"concurrency": conc},
                {"kind": "metrics", "phase": "full", "concurrency": conc,
                 "values": dict(FULL_METRICS, max_cc=int(conc))},
            ])
        data = run_summarize(self.root)
        path = os.path.join(self.root, "result.csv")
        self.assertTrue(os.path.isfile(path), "聚合 CSV 没写到输出根目录的 result.csv")
        self.assertFalse(os.path.exists(os.path.join(self.root, "aisbench_result.csv")),
                         "输出根目录不该再有旧的 aisbench_result.csv（已升格为 result.csv）")
        with open(path, newline="", encoding="utf-8") as handle:
            rows = list(csv_mod.DictReader(handle))
        self.assertEqual(len(rows), 4, "2 点 × 2 阶段 = 4 行")
        # 列序 = 上游列序（前面只多 group/point/phase，后面只多两列命中率）
        self.assertEqual(rows[0]["model_name"], "mini")       # 上游规则：MODEL_PATH 的最后一段
        self.assertIn("TTFT avg", list(rows[0].keys()))
        self.assertEqual(float(rows[0]["TTFT avg"]), 120.5)
        # 阶段与点
        self.assertEqual([r["phase"] for r in rows], ["prefix", "full", "prefix", "full"])
        self.assertEqual([r["point"] for r in rows], ["2", "2", "4", "4"])
        # 哨兵值 → 留空（TTFT P90=99999 / prefill=9999 只出现在 prefix 行）
        self.assertEqual(rows[0]["TTFT P90"], "")
        self.assertEqual(rows[0]["prefill_token_throughput"], "")
        self.assertNotEqual(rows[1]["TTFT P90"], "")
        # 命中率列：prefix/full 都取各自阶段的快照
        self.assertEqual(float(rows[1]["hit_rate_hbm"]), 50.0)
        self.assertEqual(rows[1]["hit_rate_external"], "")   # 没有计数器 → 留空
        # artifacts 里列了这份 CSV
        self.assertIn("result.csv", {a["path"] for a in data["artifacts"]})
        self.assertIn("result.csv", data["notes"])

    def test_html_report_is_generated(self):
        """观察面：result.html —— 自包含报告（结论速览 + 阶梯对比表 + 折叠明细）。

        2026-12 用户裁决：各组并发阶梯**不一定相同**，所以只留「总览 + 阶梯对比」，
        不做「行 = 并发、列 = 组」的并集对齐（透视表/并集趋势图都已去掉）。
        """
        import copy
        import re
        for point, conc in (("2", "2"), ("4", "4"), ("8", "8")):
            write_events(self.root, point, [
                dict(CONFIG_EVENT),
                {"kind": "metrics", "phase": "prefix", "concurrency": "1",
                 "values": dict(FULL_METRICS, max_cc=1, cc=1.0)},
                copy.deepcopy(HIT_EVENT_HBM_ONLY) | {"concurrency": conc},
                {"kind": "metrics", "phase": "full", "concurrency": conc,
                 "values": dict(FULL_METRICS, max_cc=int(conc),
                                **{"TTFT avg": 100.0 + int(conc) * 5,
                                   "output_throughput": 100.0 + int(conc) * 30})},
            ])
        data = run_summarize(self.root)
        path = os.path.join(self.root, "result.html")
        self.assertTrue(os.path.isfile(path), "result.html 没生成")
        doc = open(path, encoding="utf-8").read()
        # 自包含：不引外部资源（用户数据里的 URL 字符串不算——负载表本来就要显示被测地址）
        self.assertNotIn('src="http', doc)
        self.assertNotIn('href="http', doc)
        self.assertNotIn("url(", doc.replace("url（", ""))   # css @import/url() 也不允许
        self.assertNotIn("<script", doc)
        # 结构 = 结论速览 + 阶梯对比（不再有透视表/趋势图）
        self.assertIn("峰值输出吞吐", doc)
        self.assertEqual(len(re.findall(r'<h2>各实验组阶梯', doc)), 1)
        self.assertNotIn("单指标透视", doc)
        self.assertNotIn("<svg", doc)
        # 并发值与命中率列都在表里
        for conc in ("2", "4", "8"):
            self.assertIn(f"<span>{conc}</span>", doc)
        self.assertIn("命中率 HBM", doc)
        # 外部命中率列：没采集到就是 —（不是省略列、也不是 0）
        self.assertIn("命中率 Ext", doc)
        # 组行带写清参数（输出长度 / 预埋率），不只靠负载口径表
        self.assertIn("输出 1,024", doc)
        self.assertIn("预埋率 90%", doc)
        # 哨兵值（E2E_time=99999）→ 显示为 — 而非数字
        self.assertIn("—", doc)
        # artifacts 里列了 result.html
        self.assertIn("result.html", {a["path"] for a in data["artifacts"]})

    def test_html_multi_group_sections_are_rendered_once(self):
        """两组 × (full+prefix)：每个组**只出现一次**。

        旧实现按 phase 循环追加组条目，同一组的表/图会渲染两遍（用户反馈
        「result.html 根本看不清结果」里的一条）。这里锁住：组带 = 组数、
        明细折叠 = 组数 × 2，且组行带带出该组的参数口径（输出长度 / 预埋率）。"""
        import copy
        for group, input_len in ((1, 128), (2, 256)):
            for point, conc in (("2", "2"), ("4", "4")):
                write_events(self.root, point, [
                    dict(CONFIG_EVENT, input_len=input_len),
                    {"kind": "metrics", "phase": "prefix", "concurrency": "1",
                     "values": dict(FULL_METRICS, max_cc=1, cc=1.0)},
                    {"kind": "metrics", "phase": "full", "concurrency": conc,
                     "values": dict(FULL_METRICS, max_cc=int(conc))},
                ], group=group)
        run_summarize(self.root)
        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        self.assertEqual(doc.count('class="band"'), 2, "组带应等于组数（不是组数 × 阶段数）")
        self.assertEqual(doc.count("<details>"), 4, "每组 full/prefix 各一个折叠区")
        self.assertIn("组 1（输入长度=128）", doc)
        self.assertIn("组 2（输入长度=256）", doc)
        # 组行带写明参数设置值：输出长度与预埋率（repeat_rate）——各组阶梯不同也不怕
        self.assertIn("输出 1,024", doc)
        self.assertIn("预埋率 90%", doc)
        self.assertNotIn("单指标透视", doc)


    def test_html_report_single_point_groups_renders(self):
        """#159 回归的常驻版本：多组 × 每组只有 1 个并发点也必须出报告。

        旧实现按「组内点序」画折线，单点组会除零并把整份 result.json 带走；现在报告
        只剩总览 + 阶梯表（没有坐标轴），单点组天然安全——这里锁住「不崩、指标齐全、
        每组一行」。"""
        for group, conc in ((1, "2"), (2, "4"), (3, "8")):
            write_events(self.root, conc, [
                dict(CONFIG_EVENT),
                {"kind": "metrics", "phase": "full", "concurrency": conc,
                 "values": dict(FULL_METRICS, max_cc=int(conc),
                                **{"TTFT avg": 100.0 + int(conc) * 5})},
            ], group=group)
        data = run_summarize(self.root)
        # 指标一个不少（这正是 #159 丢掉的东西）：3 组 × ttft.mean 各一条
        self.assertEqual(len(self.metrics_by(data, "ttft", phase="full")), 6)  # mean + p90
        self.assertEqual({str(m["labels"]["group"]) for m in self.metrics_by(data, "ttft")}, {"1", "2", "3"})
        self.assertEqual(data["status"], "succeeded")
        path = os.path.join(self.root, "result.html")
        self.assertTrue(os.path.isfile(path), "result.html 没生成")
        doc = open(path, encoding="utf-8").read()
        # 三个单点组 → 三条组带、三条数据行
        self.assertEqual(doc.count('class="band"'), 3)
        self.assertNotIn("<polyline", doc)

    def test_html_failure_does_not_take_down_result_json(self):
        """#159 第二层兜底：result.html 是给人看的观察面，它的任何异常都不得连带
        result.json（平台契约）落盘失败。summarize.py 跑在子进程里，用
        AGP_TEST_FAIL_HTML=1 让 report 模块抛异常（测试钩子），断言 result.json
        照常写出、指标齐全、错误只进 notes。"""
        write_events(self.root, "8", [dict(CONFIG_EVENT),
                                      {"kind": "metrics", "phase": "full", "concurrency": "8",
                                       "values": dict(FULL_METRICS)}])
        data = run_summarize(self.root, {"AGP_TEST_FAIL_HTML": "1"})
        self.assertEqual(data["status"], "succeeded")
        self.assertEqual(len(self.metrics_by(data, "ttft", phase="full")), 2)  # mean + p90
        self.assertIn("result.html 生成失败", data["notes"])
        self.assertIn("ZeroDivisionError", data["notes"])
        # artifacts 里不该列一个不存在的 result.html
        self.assertNotIn("result.html", {a["path"] for a in data["artifacts"]})

    def test_workload_base_url_is_clean(self):
        write_events(self.root, "8", [
            dict(CONFIG_EVENT, base_url="http://10.0.0.9:8000/",
                 target="http://10.0.0.9:8000/（url）", output_len="16", seed="7"),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
        ])
        data = run_summarize(self.root)
        self.assertEqual(data["workload"]["base_url"], "http://10.0.0.9:8000/")
        self.assertEqual(data["workload"]["output_len"], 16)
        self.assertEqual(data["workload"]["seed"], 7)

    def test_artifacts_are_relative_and_hashed(self):
        directory = write_events(self.root, "8", [dict(CONFIG_EVENT)])
        data = run_summarize(self.root)
        paths = {item["path"] for item in data["artifacts"]}
        self.assertIn("prefix_out/points/g1-c8/events.jsonl", paths)
        self.assertIn("prefix_out/points/g1-c8/aisbench.log", paths)
        for item in data["artifacts"]:
            self.assertFalse(os.path.isabs(item["path"]))
            self.assertEqual(len(item["sha256"]), 64)
            self.assertGreater(item["size_bytes"], 0)
        self.assertTrue(os.path.isabs(directory))

    def test_workload_keeps_common_params(self):
        write_events(self.root, "8", [dict(CONFIG_EVENT),
                                      {"kind": "metrics", "phase": "full",
                                       "concurrency": "8", "values": FULL_METRICS}])
        data = run_summarize(self.root)
        workload = data["workload"]
        self.assertEqual(workload["concurrency"], "8")
        self.assertEqual(workload["model_path"], "/models/mock")
        self.assertEqual(workload["seed"], 1)
        self.assertNotIn("dataset", workload)      # "none" 不进 workload

    def test_warmup_only_mode_reports_prefix_phase(self):
        """prefix_cache_warmup 只跑预热阶段：指标 phase=prefix，无 hit_rate，报告退回展示 prefix 行。"""
        write_events(self.root, "8", [
            dict(CONFIG_EVENT, dataset_type="prefix_cache_warmup"),
            {"kind": "metrics", "phase": "prefix", "concurrency": "1",
             "values": dict(FULL_METRICS, max_cc=1, cc=1.0)},
            {"kind": "hit", "phase": "prefix", "concurrency": "1",
             "external_available": False,
             "rows": [{"scope": "ALL_PODS", "hbm_hits": 0, "hbm_queries": 100,
                       "external_hits": 0, "external_queries": 0,
                       "external_available": False}],
             "skipped_pods": [], "reason": ""},
        ])
        data = run_summarize(self.root)
        self.assertEqual(data["status"], "succeeded")
        self.assertTrue(self.metrics_by(data, "ttft", phase="prefix"))
        self.assertEqual(self.metrics_by(data, "hit_rate"), [])
        self.assertIn("prefix_cache_warmup", data["notes"])
        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        self.assertIn("各实验组阶梯（prefix 阶段）", doc)
        self.assertIn("本次只运行了 prefix 预热阶段", doc)

    def test_sglang_gauge_hit_rate_without_sample_size(self):
        """SGLang 老版本只有 sglang:cache_hit_rate gauge：直接上报百分比，不编 sample_size。"""
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            {"kind": "hit", "phase": "full", "concurrency": "8",
             "backend": "sglang_gauge", "external_available": False,
             "rows": [
                 {"level": "pod", "scope": "10.0.0.1:18080", "endpoint": "10.0.0.1:18080",
                  "hbm_rate_percent": 72.5, "rate_kind": "gauge",
                  "external_hits": 0, "external_queries": 0,
                  "external_available": False, "backend": "sglang_gauge"},
                 {"level": "all", "scope": "ALL_PODS", "hbm_rate_percent": 72.5,
                  "rate_kind": "gauge", "hbm_hits": 0, "hbm_queries": 0,
                  "external_hits": 0, "external_queries": 0,
                  "external_available": False, "backend": "sglang_gauge"},
             ],
             "skipped_pods": [], "reason": ""},
        ])
        data = run_summarize(self.root)
        hbm = self.metrics_by(data, "hit_rate", phase="full", scope="hbm")
        aggregate = [m for m in hbm if "endpoint" not in m["labels"]]
        endpoint = [m for m in hbm if m["labels"].get("endpoint") == "10.0.0.1:18080"]
        self.assertEqual(len(aggregate), 1)
        self.assertEqual(len(endpoint), 1)
        self.assertEqual(aggregate[0]["value"], 72.5)
        self.assertEqual(endpoint[0]["value"], 72.5)
        self.assertNotIn("sample_size", aggregate[0])
        self.assertNotIn("sample_size", endpoint[0])
        self.assertEqual(data["workload"]["metrics_backend"], "sglang_gauge")
        self.assertIn("sglang:cache_hit_rate", data["notes"])

    def test_store_hit_rate_metrics_csv_and_html(self):
        """MemCache/Mooncake 存储层命中率：独立 store_hit_rate 指标 + CSV/HTML 章节。"""
        hit = {
            "kind": "hit", "phase": "full", "concurrency": "8",
            "backend": "unknown", "external_available": False,
            "ucm_available": False, "store_available": True, "rows": [],
            "store_rows": [
                {"store": "memcache", "tier": "memory", "hits": 50, "queries": 100},
                {"store": "memcache", "tier": "ssd", "hits": 20, "queries": 100},
                {"store": "memcache", "tier": "total", "hits": 70, "queries": 100},
                {"store": "memcache", "tier": "miss", "hits": 30, "queries": 100},
            ],
            "skipped_pods": [], "reason": "",
        }
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            hit,
        ])
        data = run_summarize(self.root)
        store_metrics = {m["labels"]["tier"]: m
                         for m in data["metrics"] if m["name"] == "store_hit_rate"}
        self.assertEqual({tier: m["value"] for tier, m in store_metrics.items()}, {
            "memory": 50.0, "ssd": 20.0, "total": 70.0, "miss": 30.0})
        self.assertEqual(store_metrics["memory"]["labels"]["store"], "memcache")
        self.assertEqual(store_metrics["memory"]["unit"], "percent")
        self.assertEqual(store_metrics["memory"]["sample_size"], 100)
        self.assertIn("存储层命中率来源", data["notes"])
        self.assertIn("不是 token 级", data["notes"])
        self.assertIn("hit_rate@", data["notes"])  # 没有 vLLM 端点时说明 token 级缺失

        import csv as csv_mod
        with open(os.path.join(self.root, "result.csv"), newline="",
                  encoding="utf-8") as handle:
            rows = list(csv_mod.DictReader(handle))
        full = [r for r in rows if r["phase"] == "full"][0]
        self.assertEqual(float(full["store_hit_rate_memcache_memory"]), 50.0)
        self.assertEqual(float(full["store_hit_rate_memcache_total"]), 70.0)
        self.assertEqual(full["store_hit_rate_mooncake_memory"], "")

        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        self.assertIn("<h2>存储层命中率（MemCache / Mooncake）</h2>", doc)
        self.assertIn("MemCache 内存 (%)", doc)
        self.assertNotIn("Mooncake 内存 (%)", doc)   # 没数据的列不渲染

    def test_store_hit_rate_missing_tiers_not_fabricated(self):
        """缺 SSD 命中计数器时只出 memory 层，total/miss 不上报并在 notes 说明。"""
        hit = {
            "kind": "hit", "phase": "full", "concurrency": "8",
            "backend": "unknown", "external_available": False,
            "ucm_available": False, "store_available": True, "rows": [],
            "store_rows": [
                {"store": "mooncake", "tier": "memory", "hits": 50, "queries": 100},
            ],
            "skipped_pods": [], "reason": "",
        }
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            hit,
        ])
        data = run_summarize(self.root)
        store_metrics = [m for m in data["metrics"] if m["name"] == "store_hit_rate"]
        self.assertEqual([m["labels"]["tier"] for m in store_metrics], ["memory"])
        self.assertEqual(store_metrics[0]["value"], 50.0)
        self.assertIn("store_hit_rate 未上报", data["notes"])
        self.assertIn("mooncake:total", data["notes"])

    def test_sglang_counter_backend_is_noted(self):
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            {"kind": "hit", "phase": "full", "concurrency": "8",
             "backend": "sglang", "external_available": False,
             "rows": [{"scope": "ALL_PODS", "hbm_hits": 700, "hbm_queries": 1000,
                       "external_hits": 0, "external_queries": 0,
                       "external_available": False, "backend": "sglang"}],
             "skipped_pods": [], "reason": ""},
        ])
        data = run_summarize(self.root)
        hbm = self.metrics_by(data, "hit_rate", phase="full", scope="hbm")
        self.assertEqual(hbm[0]["value"], 70.0)
        self.assertEqual(hbm[0]["sample_size"], 1000)
        self.assertEqual(data["workload"]["metrics_backend"], "sglang")
        self.assertIn("SGLang 计数器", data["notes"])

    @staticmethod
    def _ucm_row(scope, ucm):
        return {
            "level": "all" if scope == "ALL_PODS" else "pod",
            "scope": scope,
            "endpoint": "10.0.0.1:8000",
            "hbm_hits": 500, "hbm_queries": 1000,
            "external_hits": 400, "external_queries": 1000,
            "external_available": True, "backend": "vllm", "layered_ready": True,
            "ucm": ucm,
        }

    def test_ucm_connector_token_breakdown_and_layered_hit_rates(self):
        """UCM 两张视图：Connector token 构成 + Grafana 分层命中率。"""
        ucm = {
            "connector": {"prefix_query_tokens": 1000,
                          "gpu_hbm_hit_tokens": 480, "ucm_hit_tokens": 120},
            "cache_shards": {"load_shards": 100, "wait_shards": 20},
        }
        hit = {
            "kind": "hit", "phase": "full", "concurrency": "8", "backend": "vllm",
            "external_available": True, "ucm_available": True,
            "rows": [self._ucm_row("10.0.0.1:8000", ucm),
                     self._ucm_row("ALL_PODS", ucm)],
            "skipped_pods": [], "reason": "",
        }
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            hit,
        ])
        data = run_summarize(self.root)
        values = {}
        for scope in ("hbm", "external", "total", "cache", "posix",
                      "ucm_hbm", "ucm", "miss"):
            found = self.metrics_by(data, "hit_rate", phase="full", scope=scope)
            found = [m for m in found if "endpoint" not in m["labels"]]
            self.assertEqual(len(found), 1, f"scope={scope} 应有一条聚合指标")
            values[scope] = found[0]["value"]
        # hbm=500/1000=50%；ext=400/1000=40%；ext 贡献=40%*(1-50%)=20%
        # total=50+20=70%；cache=20%*(100-20)/100=16%；posix=20%*20/100=4%
        # Connector token：gpu_hbm=480/1000=48%，ucm=120/1000=12%，miss=40%
        self.assertEqual(values, {
            "hbm": 50.0, "external": 40.0, "total": 70.0,
            "cache": 16.0, "posix": 4.0,
            "ucm_hbm": 48.0, "ucm": 12.0, "miss": 40.0,
        })
        ucm_metric = [m for m in self.metrics_by(data, "hit_rate", phase="full", scope="ucm")
                      if "endpoint" not in m["labels"]][0]
        self.assertEqual(ucm_metric["sample_size"], 1000)
        # 逐端点也要带同样的 UCM scopes
        self.assertTrue(self.metrics_by(data, "hit_rate", scope="ucm",
                                        endpoint="10.0.0.1:8000"))
        self.assertIn("UCM 命中率来源", data["notes"])

        import csv as csv_mod
        with open(os.path.join(self.root, "result.csv"), newline="",
                  encoding="utf-8") as handle:
            rows = list(csv_mod.DictReader(handle))
        full = [r for r in rows if r["phase"] == "full"][0]
        for column, expected in (("hit_rate_ucm_hbm", "48.0"), ("hit_rate_ucm", "12.0"),
                                 ("hit_rate_miss", "40.0"), ("hit_rate_total", "70.0"),
                                 ("hit_rate_cache", "16.0"), ("hit_rate_posix", "4.0")):
            self.assertEqual(float(full[column]), float(expected), column)
        doc = open(os.path.join(self.root, "result.html"), encoding="utf-8").read()
        self.assertIn("UCM 分层命中率", doc)
        self.assertIn("Connector 查询 token 构成", doc)
        self.assertIn("YuanRong DRAM (%)", doc)
        self.assertIn("UCM (%)", doc)

    def test_ucm_yuanrong_tiers_follow_source_shares(self):
        """YuanRong 计数齐全时：Posix/DRAM/SSD 按来源占比拆分 External 贡献。"""
        ucm = {"yuanrong": {
            "load_success_shards": 50,
            "lookup_miss_posix_load_success_shards": 30,
            "load_fallback_posix_load_success_shards": 20,
            "local_dram_load_hits": 60,
            "remote_load_hits": 20,
            "local_ssd_load_hits": 20,
        }}
        hit = {
            "kind": "hit", "phase": "full", "concurrency": "8", "backend": "vllm",
            "external_available": True, "ucm_available": True,
            "rows": [self._ucm_row("10.0.0.1:8000", ucm),
                     self._ucm_row("ALL_PODS", ucm)],
            "skipped_pods": [], "reason": "",
        }
        write_events(self.root, "8", [
            dict(CONFIG_EVENT),
            {"kind": "metrics", "phase": "full", "concurrency": "8", "values": FULL_METRICS},
            hit,
        ])
        data = run_summarize(self.root)
        values = {scope: [m for m in self.metrics_by(data, "hit_rate", phase="full",
                                                      scope=scope)
                          if "endpoint" not in m["labels"]][0]["value"]
                  for scope in ("total", "posix", "yuanrong_dram", "yuanrong_ssd")}
        # ext 贡献=40%*(1-50%)=20%；YuanRong 命中占比=50/100=50%
        # posix=(30+20)/100=50% → 10%；DRAM=(60+20)/100=80% → 20%*50%*80%=8%
        # SSD=20/100=20% → 20%*50%*20%=2%
        self.assertEqual(values, {"total": 70.0, "posix": 10.0,
                                  "yuanrong_dram": 8.0, "yuanrong_ssd": 2.0})
        # 没有 Cache 计数器 / Connector token 计数器 → 不编 0%
        for scope in ("cache", "ucm_hbm", "ucm", "miss"):
            self.assertEqual(self.metrics_by(data, "hit_rate", phase="full", scope=scope), [])
        self.assertIn("UCM 命中率未上报的 scope", data["notes"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
