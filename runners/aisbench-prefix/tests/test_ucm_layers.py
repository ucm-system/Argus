#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UCM 分层命中率：sidecar 事件桥接（离线，不需要镜像）。

锁住三件事：
1. `cal_prefix_hit_info()` 把 UCM 原始增量放进 pod / ALL_PODS 行，并带上
   `ucm_available` / `layered_ready`；
2. 相同的公式经 `summarize.build_metrics()` 产出 `hit_rate` 的 UCM scopes；
3. 只有 UCM 计数器存在时才出现这些新 scope（非 UCM 部署行为不变，由
   test_summarize.py 的旧用例覆盖）。

跑法：`python runners/aisbench-prefix/tests/test_ucm_layers.py`
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_DIR = os.path.dirname(HERE)
TOOL_DIR = os.path.join(RUNNER_DIR, "tool")
sys.path.insert(0, TOOL_DIR)
sys.path.insert(0, RUNNER_DIR)
os.environ.setdefault("RUNNER_TOOL_DIR", TOOL_DIR)
os.environ.setdefault("AGP_URL", "http://127.0.0.1:1")  # config.py 导入期需要

import aisbench_test as tool  # noqa: E402
import summarize  # noqa: E402


class UcmEventTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="ucm-layers-")
        self.old_cwd = os.getcwd()
        self.old_events = os.environ.get("AGP_EVENTS")
        self.old_batch = tool.EFFECTIVE_BATCH_SIZE
        os.chdir(self.tmp.name)
        os.environ["AGP_EVENTS"] = os.path.join(self.tmp.name, "events.jsonl")
        tool.EFFECTIVE_BATCH_SIZE = "8"

    def tearDown(self):
        os.chdir(self.old_cwd)
        if self.old_events is None:
            os.environ.pop("AGP_EVENTS", None)
        else:
            os.environ["AGP_EVENTS"] = self.old_events
        tool.EFFECTIVE_BATCH_SIZE = self.old_batch
        self.tmp.cleanup()

    def test_cal_prefix_hit_info_emits_ucm_layers(self):
        endpoint = "10.0.0.1:8000"
        before_ucm = {
            "prefix_query_tokens": 1000.0,
            "gpu_hbm_hit_tokens": 800.0,
            "ucm_hit_tokens": 100.0,
            "cache_load_shards": 100.0,
            "cache_load_wait_shards": 20.0,
            "yuanrong": None,
        }
        after_ucm = {
            "prefix_query_tokens": 2000.0,
            "gpu_hbm_hit_tokens": 1700.0,
            "ucm_hit_tokens": 200.0,
            "cache_load_shards": 150.0,
            "cache_load_wait_shards": 40.0,
            "yuanrong": None,
        }
        tool.cal_prefix_hit_info(
            {endpoint: {0: 1000.0}}, {endpoint: {0: 400.0}},
            {endpoint: {0: 500.0}}, {endpoint: {0: 100.0}},
            {endpoint: {0: 2000.0}}, {endpoint: {0: 800.0}},
            {endpoint: {0: 1400.0}}, {endpoint: {0: 300.0}},
            phase="full", labels={endpoint: endpoint}, backends={endpoint: "vllm"},
            gauges={}, ucm_before={endpoint: before_ucm},
            ucm_after={endpoint: after_ucm})
        with open(os.environ["AGP_EVENTS"], encoding="utf-8") as handle:
            event = json.loads(handle.readline())
        self.assertEqual(event["kind"], "hit")
        self.assertTrue(event["ucm_available"])
        rows = {row["scope"]: row for row in event["rows"]}
        pod = rows[endpoint]
        self.assertTrue(pod["layered_ready"])
        self.assertEqual(pod["ucm"]["connector"], {
            "prefix_query_tokens": 1000.0,
            "gpu_hbm_hit_tokens": 900.0,
            "ucm_hit_tokens": 100.0,
        })
        self.assertEqual(pod["ucm"]["cache_shards"],
                         {"load_shards": 50.0, "wait_shards": 20.0})
        all_row = rows["ALL_PODS"]
        self.assertTrue(all_row["layered_ready"])
        self.assertEqual(all_row["ucm"]["connector"]["prefix_query_tokens"], 1000.0)

        # 同一套公式经 summarize 产出最终百分比：
        #   hbm=900/1000=90%，ext=200/400=50%，ext 贡献=50%*(1-90%)=5%
        #   total=95%，cache=5%*(50-20)/50=3%，posix=5%*20/50=2%
        #   ucm_hbm=900/1000=90%，ucm=100/1000=10%，miss=0%
        metrics, _missing, _points = summarize.build_metrics([(1, 8, [event])])
        values = {m["labels"]["scope"]: m["value"] for m in metrics
                  if m["name"] == "hit_rate" and "endpoint" not in m["labels"]}
        self.assertEqual(values["hbm"], 90.0)
        self.assertEqual(values["external"], 50.0)
        self.assertEqual(values["total"], 95.0)
        self.assertEqual(values["cache"], 3.0)
        self.assertEqual(values["posix"], 2.0)
        self.assertEqual(values["ucm_hbm"], 90.0)
        self.assertEqual(values["ucm"], 10.0)
        self.assertEqual(values["miss"], 0.0)

    def test_no_ucm_data_emits_no_ucm_scopes(self):
        endpoint = "10.0.0.1:8000"
        tool.cal_prefix_hit_info(
            {endpoint: {0: 1000.0}}, {endpoint: {}},
            {endpoint: {0: 500.0}}, {endpoint: {}},
            {endpoint: {0: 2000.0}}, {endpoint: {}},
            {endpoint: {0: 1400.0}}, {endpoint: {}},
            phase="full", labels={endpoint: endpoint}, backends={endpoint: "vllm"},
            gauges={}, ucm_before={endpoint: {}}, ucm_after={endpoint: {}})
        with open(os.environ["AGP_EVENTS"], encoding="utf-8") as handle:
            event = json.loads(handle.readline())
        self.assertFalse(event["ucm_available"])
        metrics, _missing, _points = summarize.build_metrics([(1, 8, [event])])
        scopes = {m["labels"]["scope"] for m in metrics if m["name"] == "hit_rate"}
        self.assertEqual(scopes, {"hbm"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
