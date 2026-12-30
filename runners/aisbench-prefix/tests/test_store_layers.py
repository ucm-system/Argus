#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MemCache / Mooncake 存储层命中率：计数器差分、sidecar 事件与结果映射（离线）。

口径与 UCM 的 token 级 hit_rate 分开：
  * MemCache MetaService /metrics：get_hits_dram_total / get_hits_ssd_total
    除以 get_requests_total（Get key 级，含 Batch 子项）；
  * Mooncake master /metrics：mem_cache_hit_nums_ / file_cache_hit_nums_
    除以 total_get_nums_（GetReplicaList 调用级，Batch 按 key 逐项计）。
输出指标名 store_hit_rate，labels.store=memcache|mooncake，labels.tier=memory|ssd|total|miss。

跑法：python runners/aisbench-prefix/tests/test_store_layers.py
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
import cal_prefix_hit_rate as hit  # noqa: E402
import summarize  # noqa: E402


def store_snapshot(memcache=None, mooncake=None):
    return {
        "memcache": memcache or {
            "get_requests": None, "dram_hits": None, "ssd_hits": None},
        "mooncake": mooncake or {
            "total_get": None, "memory_hits": None, "ssd_hits": None},
    }


class StoreDeltaTests(unittest.TestCase):
    def test_store_hit_rows_tiers(self):
        before = {
            "memcache": {"get_requests": 100.0, "dram_hits": 60.0, "ssd_hits": 10.0},
            "mooncake": {"total_get": 100.0, "memory_hits": 60.0, "ssd_hits": 10.0},
        }
        after = {
            "memcache": {"get_requests": 200.0, "dram_hits": 110.0, "ssd_hits": 30.0},
            "mooncake": {"total_get": 200.0, "memory_hits": 110.0, "ssd_hits": 30.0},
        }
        rows = hit.store_hit_rows({"ep": before}, {"ep": after})
        by = {(r["store"], r["tier"]): (r["hits"], r["queries"]) for r in rows}
        for store in ("memcache", "mooncake"):
            # Δ请求=100，Δ内存命中=50，ΔSSD命中=20
            self.assertEqual(by[(store, "memory")], (50.0, 100.0))
            self.assertEqual(by[(store, "ssd")], (20.0, 100.0))
            self.assertEqual(by[(store, "total")], (70.0, 100.0))
            self.assertEqual(by[(store, "miss")], (30.0, 100.0))

    def test_missing_ssd_counter_does_not_fabricate_total(self):
        before = {"memcache": {"get_requests": 100.0, "dram_hits": 60.0},
                  "mooncake": {"total_get": 100.0, "memory_hits": 60.0}}
        after = {"memcache": {"get_requests": 200.0, "dram_hits": 110.0},
                 "mooncake": {"total_get": 200.0, "memory_hits": 110.0}}
        rows = hit.store_hit_rows({"ep": before}, {"ep": after})
        tiers = {(r["store"], r["tier"]) for r in rows}
        self.assertEqual(tiers, {("memcache", "memory"), ("mooncake", "memory")})
        # 没有任一命中计数器时可用的 total/miss 也不能拿 0 填空
        self.assertNotIn(("memcache", "total"), tiers)
        self.assertNotIn(("mooncake", "miss"), tiers)

    def test_fetch_failure_on_either_side_is_not_trusted(self):
        after = {"memcache": {"get_requests": 100.0, "dram_hits": 60.0,
                              "ssd_hits": 10.0}}
        self.assertEqual(hit.store_deltas(None, after), {})
        self.assertEqual(hit.store_deltas({}, None), {})
        # 测前成功但该指标尚未出现（{}）→ 允许从 0 起算
        deltas = hit.store_deltas({}, after)
        self.assertEqual(deltas["memcache"]["get_requests"], 100.0)
        self.assertEqual(deltas["memcache"]["dram_hits"], 60.0)

    def test_counter_reset_skips_only_that_field(self):
        before = {"memcache": {"get_requests": 100.0, "dram_hits": 60.0,
                               "ssd_hits": 10.0}}
        after = {"memcache": {"get_requests": 150.0, "dram_hits": 20.0,
                              "ssd_hits": 30.0}}
        deltas = hit.store_deltas(before, after)
        self.assertNotIn("dram_hits", deltas["memcache"])
        self.assertEqual(deltas["memcache"]["get_requests"], 50.0)
        self.assertEqual(deltas["memcache"]["ssd_hits"], 20.0)
        rows = hit.store_hit_rows({"ep": before}, {"ep": after})
        self.assertEqual({(r["store"], r["tier"]) for r in rows},
                         {("memcache", "ssd")})

    def test_multiple_store_endpoints_are_summed(self):
        def snap(requests, dram, ssd):
            return {"memcache": {"get_requests": requests, "dram_hits": dram,
                                 "ssd_hits": ssd},
                    "mooncake": {"total_get": None, "memory_hits": None,
                                 "ssd_hits": None}}
        before = {"a": snap(100.0, 50.0, 10.0), "b": snap(200.0, 100.0, 20.0)}
        after = {"a": snap(200.0, 100.0, 30.0), "b": snap(400.0, 200.0, 60.0)}
        rows = hit.store_hit_rows(before, after)
        by = {(r["store"], r["tier"]): (r["hits"], r["queries"]) for r in rows}
        # 两个端点的增量相加：请求 100+200=300，内存 50+100=150，SSD 20+40=60
        self.assertEqual(by[("memcache", "memory")], (150.0, 300.0))
        self.assertEqual(by[("memcache", "ssd")], (60.0, 300.0))
        self.assertEqual(by[("memcache", "total")], (210.0, 300.0))


class StoreEventTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="store-layers-")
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

    def _read_event(self):
        with open(os.environ["AGP_EVENTS"], encoding="utf-8") as handle:
            return json.loads(handle.readline())

    def test_store_only_endpoints_emit_store_hit_rate(self):
        mem_ep = "10.0.0.5:8000"
        moon_ep = "10.0.0.6:9003"
        before = {
            mem_ep: store_snapshot(memcache={
                "get_requests": 100.0, "dram_hits": 60.0, "ssd_hits": 10.0}),
            moon_ep: store_snapshot(mooncake={
                "total_get": 100.0, "memory_hits": 60.0, "ssd_hits": 10.0}),
        }
        after = {
            mem_ep: store_snapshot(memcache={
                "get_requests": 200.0, "dram_hits": 110.0, "ssd_hits": 30.0}),
            moon_ep: store_snapshot(mooncake={
                "total_get": 200.0, "memory_hits": 110.0, "ssd_hits": 30.0}),
        }
        tool.cal_prefix_hit_info(
            {}, {}, {}, {}, {}, {}, {}, {}, phase="full",
            labels={mem_ep: mem_ep, moon_ep: moon_ep},
            backends={mem_ep: "unknown", moon_ep: "unknown"}, gauges={},
            ucm_before={}, ucm_after={}, store_before=before, store_after=after)
        event = self._read_event()
        self.assertEqual(event["kind"], "hit")
        self.assertTrue(event["store_available"])
        self.assertEqual(event["rows"], [])
        self.assertEqual(len(event["store_rows"]), 8)

        metrics, missing, _points = summarize.build_metrics([(1, 8, [event])])
        values = {(m["labels"]["store"], m["labels"]["tier"]): m["value"]
                  for m in metrics if m["name"] == "store_hit_rate"}
        for store in ("memcache", "mooncake"):
            self.assertEqual(values[(store, "memory")], 50.0)
            self.assertEqual(values[(store, "ssd")], 20.0)
            self.assertEqual(values[(store, "total")], 70.0)
            self.assertEqual(values[(store, "miss")], 30.0)
        # 没有 vLLM 端点时不伪造 token 级 hit_rate
        self.assertEqual([m for m in metrics if m["name"] == "hit_rate"], [])
        sample = [m for m in metrics if m["name"] == "store_hit_rate"][0]
        self.assertEqual(sample["unit"], "percent")
        self.assertEqual(sample["sample_size"], 100)
        self.assertTrue(any("hit_rate@" in item for item in missing))

    def test_vllm_and_store_endpoints_together(self):
        vllm_ep = "10.0.0.1:8000"
        mem_ep = "10.0.0.5:8000"
        before = {mem_ep: store_snapshot(memcache={
            "get_requests": 100.0, "dram_hits": 60.0, "ssd_hits": 10.0})}
        after = {mem_ep: store_snapshot(memcache={
            "get_requests": 200.0, "dram_hits": 110.0, "ssd_hits": 30.0})}
        tool.cal_prefix_hit_info(
            {vllm_ep: {0: 1000.0}}, {vllm_ep: {0: 400.0}},
            {vllm_ep: {0: 500.0}}, {vllm_ep: {0: 100.0}},
            {vllm_ep: {0: 2000.0}}, {vllm_ep: {0: 800.0}},
            {vllm_ep: {0: 1400.0}}, {vllm_ep: {0: 300.0}},
            phase="full", labels={vllm_ep: vllm_ep, mem_ep: mem_ep},
            backends={vllm_ep: "vllm", mem_ep: "unknown"}, gauges={},
            ucm_before={}, ucm_after={}, store_before=before, store_after=after)
        event = self._read_event()
        self.assertTrue(event["store_available"])
        rows = {row["scope"]: row for row in event["rows"]}
        self.assertIn(vllm_ep, rows)
        self.assertIn("ALL_PODS", rows)
        self.assertNotIn(mem_ep, rows)  # store-only 端点不算 vLLM POD
        metrics, _missing, _points = summarize.build_metrics([(1, 8, [event])])
        hit_values = {m["labels"]["scope"]: m["value"] for m in metrics
                      if m["name"] == "hit_rate" and "endpoint" not in m["labels"]}
        self.assertEqual(hit_values["hbm"], 90.0)
        store_values = {m["labels"]["tier"]: m["value"] for m in metrics
                        if m["name"] == "store_hit_rate"
                        and m["labels"]["store"] == "memcache"}
        self.assertEqual(store_values, {"memory": 50.0, "ssd": 20.0,
                                        "total": 70.0, "miss": 30.0})
        # 两种指标名/标签空间互不冲突
        self.assertFalse(any(m["name"] == "hit_rate"
                             and m["labels"].get("store")
                             for m in metrics))


if __name__ == "__main__":
    unittest.main(verbosity=2)
