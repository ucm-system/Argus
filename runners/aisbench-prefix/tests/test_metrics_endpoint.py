#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""metrics 端点归一化 + 按 URL 采集（`tool/cal_prefix_hit_rate.py`）。

背景（2026-12 用户反馈）：PD 分离场景里各 P 节点的 metrics 往往在**不同端口/路径**，
上游的 `POD_INFO = ["ip:port"]` + 固定拼 `/metrics` 表达不了。Runner 新增 `metrics_info`
（完整 URL 列表）后，这里锁住三件事：

1. `host:port` / `http://…` / `host:port/custom` 三种写法都能归一成可用的 URL；
2. 采集器真的按给定 URL 抓（路径不同也能抓到）；
3. 非法输入（空、非 http(s)）明确报错，而不是静默回退到默认端点。

跑法：`py -3.11 runners/aisbench-prefix/tests/test_metrics_endpoint.py`（需要 requests）。
"""
from __future__ import annotations

import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL_DIR = os.path.join(os.path.dirname(HERE), "tool")
sys.path.insert(0, TOOL_DIR)

import cal_prefix_hit_rate as hit  # noqa: E402

METRICS_TEXT = """# HELP vllm:prefix_cache_queries_total
vllm:prefix_cache_queries_total{model_name="mock-llm",engine="0"} 1000
vllm:prefix_cache_hits_total{model_name="mock-llm",engine="0"} 700
external_prefix_cache_queries_total{model_name="mock-llm",engine="0"} 200
external_prefix_cache_hits_total{model_name="mock-llm",engine="0"} 60
"""

METRICS_TEXT_SGLANG = """# HELP sglang:prompt_tokens_total Number of prefill tokens processed.
# TYPE sglang:prompt_tokens_total counter
sglang:prompt_tokens_total{model_name="mock-llm",engine_type="unified",is_streaming="true"} 1000
# HELP sglang:cached_tokens_total Number of cached prompt tokens by source.
# TYPE sglang:cached_tokens_total counter
sglang:cached_tokens_total{model_name="mock-llm",engine_type="unified",cache_source="device"} 600
sglang:cached_tokens_total{model_name="mock-llm",engine_type="unified",cache_source="host"} 100
# TYPE sglang:cache_hit_rate gauge
sglang:cache_hit_rate{model_name="mock-llm",engine_type="unified"} 0.7
"""

# 老版本 SGLang 只有 gauge、没有 cached_tokens_total 计数器
METRICS_TEXT_SGLANG_GAUGE = """# TYPE sglang:prompt_tokens_total counter
sglang:prompt_tokens_total{model_name="mock-llm",is_streaming="true"} 1000
# TYPE sglang:cache_hit_rate gauge
sglang:cache_hit_rate{model_name="mock-llm",tp_rank="0"} 0.3
sglang:cache_hit_rate{model_name="mock-llm",tp_rank="1"} 0.5
"""

# UCM 与 vLLM 同端口：同一个 /metrics 同时有 vllm:* 与 ucm:*。
# 两条 engine 序列要按 label 求和；YuanRong 6 个计数器齐全才估算分层。
METRICS_TEXT_UCM = """
# TYPE ucm:total_prefix_query_tokens_total counter
ucm:total_prefix_query_tokens_total{model_name="mock-llm",engine="0",worker_rank="0"} 1000
ucm:total_prefix_query_tokens_total{model_name="mock-llm",engine="1",worker_rank="0"} 200
ucm:gpu_hbm_hit_tokens_total{model_name="mock-llm",engine="0",worker_rank="0"} 600
ucm:gpu_hbm_hit_tokens_total{model_name="mock-llm",engine="1",worker_rank="0"} 100
ucm:ucm_hit_tokens_total{model_name="mock-llm",engine="0",worker_rank="0"} 150
ucm:ucm_hit_tokens_total{model_name="mock-llm",engine="1",worker_rank="0"} 50
ucm:cache_load_shards_total{model_name="mock-llm",engine="0",worker_rank="0"} 100
ucm:cache_load_wait_shards_total{model_name="mock-llm",engine="0",worker_rank="0"} 20
ucm:yuanrong_load_success_shards_total{model_name="mock-llm",engine="0"} 50
ucm:yuanrong_lookup_miss_posix_load_success_shards_total{model_name="mock-llm",engine="0"} 30
ucm:yuanrong_load_fallback_posix_load_success_shards_total{model_name="mock-llm",engine="0"} 20
ucm:yuanrong_local_dram_load_hits_total{model_name="mock-llm",engine="0"} 60
ucm:yuanrong_remote_load_hits_total{model_name="mock-llm",engine="0"} 20
ucm:yuanrong_local_ssd_load_hits_total{model_name="mock-llm",engine="0"} 20
"""

# MemCache MetaService /metrics：总数 + per-rank 明细共存（明细已包含在总数里）。
# SSD 命中没有聚合序列，只有 per-rank → 按 rank 求和。
METRICS_TEXT_MEMCACHE = """
# TYPE memcache_get_requests_total counter
memcache_get_requests_total 100
memcache_get_requests_total{rank="0"} 60
memcache_get_requests_total{rank="1"} 40
# TYPE memcache_get_hits_dram_total counter
memcache_get_hits_dram_total 70
memcache_get_hits_dram_total{rank="0"} 40
memcache_get_hits_dram_total{rank="1"} 30
# TYPE memcache_get_hits_ssd_total counter
memcache_get_hits_ssd_total{rank="0"} 10
memcache_get_hits_ssd_total{rank="1"} 5
"""

# Mooncake master /metrics：实际导出名带尾下划线。
METRICS_TEXT_MOONCAKE = """
# TYPE mem_cache_hit_nums_ counter
mem_cache_hit_nums_ 60
# TYPE file_cache_hit_nums_ counter
file_cache_hit_nums_ 20
# TYPE valid_get_nums_ counter
valid_get_nums_ 80
# TYPE total_get_nums_ counter
total_get_nums_ 100
"""


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path in ("/metrics", "/custom/metrics"):
            body = METRICS_TEXT.encode()
        elif self.path == "/sglang/metrics":
            body = METRICS_TEXT_SGLANG.encode()
        elif self.path == "/gauge/metrics":
            body = METRICS_TEXT_SGLANG_GAUGE.encode()
        elif self.path == "/ucm/metrics":
            body = (METRICS_TEXT + METRICS_TEXT_UCM).encode()
        elif self.path == "/ucm-partial/metrics":
            # 有 Connector token 计数器，但 YuanRong 少一个 → 不得猜 YuanRong 分层
            partial = METRICS_TEXT_UCM.replace(
                'ucm:yuanrong_local_ssd_load_hits_total{model_name="mock-llm",engine="0"} 20\n', "")
            body = (METRICS_TEXT + partial).encode()
        elif self.path == "/memcache/metrics":
            body = METRICS_TEXT_MEMCACHE.encode()
        elif self.path == "/mooncake/metrics":
            body = METRICS_TEXT_MOONCAKE.encode()
        else:
            self.send_response(404)
            self.end_headers()
            return
        if body:
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; version=0.0.4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def log_message(self, *args):  # 安静
        pass


class EndpointNormalizeTests(unittest.TestCase):
    def test_host_port_gets_scheme_and_default_path(self):
        self.assertEqual(hit.normalize_metrics_endpoint("10.3.4.1:8090"),
                         "http://10.3.4.1:8090/metrics")
        self.assertEqual(hit.normalize_metrics_endpoint("127.0.0.1"),
                         "http://127.0.0.1/metrics")

    def test_full_url_is_kept(self):
        self.assertEqual(hit.normalize_metrics_endpoint("http://10.3.4.1:8090/metrics"),
                         "http://10.3.4.1:8090/metrics")
        self.assertEqual(hit.normalize_metrics_endpoint("https://p1.svc:8443/custom/metrics"),
                         "https://p1.svc:8443/custom/metrics")

    def test_host_port_with_custom_path(self):
        self.assertEqual(hit.normalize_metrics_endpoint("10.3.4.1:8090/custom/metrics"),
                         "http://10.3.4.1:8090/custom/metrics")

    def test_whitespace_and_root_path(self):
        self.assertEqual(hit.normalize_metrics_endpoint("  http://h:1/  "),
                         "http://h:1/metrics")

    def test_invalid_endpoints_raise(self):
        for bad in ("", "   ", "ftp://h:1/metrics", "http:///metrics"):
            with self.assertRaises(ValueError):
                hit.normalize_metrics_endpoint(bad)

    def test_credentials_in_url_are_rejected(self):
        # §12.4：凭据只走环境变量。metrics URL 是本 Runner 唯一能塞凭据的地方，
        # 一旦允许 userinfo，它就会进日志/result.json（SLA 还进 argv）。
        for bad in ("http://user:pass@10.3.4.1:8090/metrics",
                    "http://user@10.3.4.1:8090/metrics",
                    "user:pass@10.3.4.1:8090"):
            with self.assertRaises(ValueError):
                hit.normalize_metrics_endpoint(bad)

    def test_label(self):
        self.assertEqual(hit.endpoint_label("http://10.3.4.1:8090/metrics"), "10.3.4.1:8090")
        self.assertEqual(hit.endpoint_label("http://10.3.4.1:8090/custom/metrics", with_path=True),
                         "10.3.4.1:8090/custom/metrics")


class EndpointFetchTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_fetch_by_host_port(self):
        normal, external = hit.get_prefix_queries_total(f"127.0.0.1:{self.port}")
        self.assertEqual(normal, {0: 1000})
        self.assertEqual(external, {0: 200})

    def test_fetch_by_custom_path_url(self):
        normal, external = hit.get_prefix_hits_total(
            f"http://127.0.0.1:{self.port}/custom/metrics")
        self.assertEqual(normal, {0: 700})
        self.assertEqual(external, {0: 60})

    def test_missing_path_falls_back_to_404(self):
        normal, external = hit.get_prefix_queries_total(
            f"http://127.0.0.1:{self.port}/nope")
        self.assertEqual((normal, external), ({}, {}))

    def test_sglang_counter_backend_is_auto_detected(self):
        snapshot = hit.collect_prefix_metrics(
            f"http://127.0.0.1:{self.port}/sglang/metrics")
        self.assertEqual(snapshot["backend"], "sglang")
        self.assertEqual(snapshot["prompt_tokens_total"], 1000.0)
        self.assertEqual(snapshot["cached_tokens_total"], 700.0)
        self.assertEqual(snapshot["query_tokens"], {"total": 1000.0})
        self.assertEqual(snapshot["hit_tokens"], {"total": 700.0})
        # 旧调用方也兼容
        normal, external = hit.get_prefix_hits_total(
            f"http://127.0.0.1:{self.port}/sglang/metrics")
        self.assertEqual(normal, {0: 700.0})
        self.assertEqual(external, {})

    def test_sglang_gauge_backend_is_auto_detected(self):
        snapshot = hit.collect_prefix_metrics(
            f"http://127.0.0.1:{self.port}/gauge/metrics")
        self.assertEqual(snapshot["backend"], "sglang_gauge")
        self.assertAlmostEqual(snapshot["gauge_rate"], 0.4)  # 多序列取平均
        self.assertEqual(snapshot["query_tokens"], {})
        self.assertEqual(snapshot["hit_tokens"], {})

    def test_vllm_backend_is_auto_detected(self):
        snapshot = hit.collect_prefix_metrics(f"127.0.0.1:{self.port}")
        self.assertEqual(snapshot["backend"], "vllm")
        self.assertEqual(snapshot["query_tokens"], {0: 1000.0})
        self.assertEqual(snapshot["hit_tokens"], {0: 700.0})

    def test_ucm_metrics_on_same_port_are_collected(self):
        """UCM 与 vLLM 同端口：后端仍是 vllm，ucm:* 计数器按 label 序列求和。"""
        snapshot = hit.collect_prefix_metrics(
            f"http://127.0.0.1:{self.port}/ucm/metrics")
        self.assertEqual(snapshot["backend"], "vllm")
        ucm = snapshot["ucm"]
        self.assertEqual(ucm["prefix_query_tokens"], 1200.0)
        self.assertEqual(ucm["gpu_hbm_hit_tokens"], 700.0)
        self.assertEqual(ucm["ucm_hit_tokens"], 200.0)
        self.assertEqual(ucm["cache_load_shards"], 100.0)
        self.assertEqual(ucm["cache_load_wait_shards"], 20.0)
        self.assertEqual(ucm["yuanrong"], {
            "load_success_shards": 50.0,
            "lookup_miss_posix_load_success_shards": 30.0,
            "load_fallback_posix_load_success_shards": 20.0,
            "local_dram_load_hits": 60.0,
            "remote_load_hits": 20.0,
            "local_ssd_load_hits": 20.0,
        })

    def test_ucm_metrics_absent_are_none_not_zero(self):
        snapshot = hit.collect_prefix_metrics(f"127.0.0.1:{self.port}")
        ucm = snapshot["ucm"]
        for key in ("prefix_query_tokens", "gpu_hbm_hit_tokens", "ucm_hit_tokens",
                    "cache_load_shards", "cache_load_wait_shards", "yuanrong"):
            self.assertIsNone(ucm[key], f"{key} 没有计数器时不能被当成 0")

    def test_ucm_yuanrong_needs_all_six_counters(self):
        snapshot = hit.collect_prefix_metrics(
            f"http://127.0.0.1:{self.port}/ucm-partial/metrics")
        self.assertIsNone(snapshot["ucm"]["yuanrong"])
        self.assertEqual(snapshot["ucm"]["ucm_hit_tokens"], 200.0)

    def test_memcache_store_metrics_with_rank_dedup(self):
        """MemCache：有聚合序列时不叠加 per-rank 明细；只有 rank 明细时求和。"""
        snapshot = hit.collect_prefix_metrics(
            f"http://127.0.0.1:{self.port}/memcache/metrics")
        self.assertEqual(snapshot["backend"], "unknown")
        self.assertEqual(snapshot["stores"]["memcache"], {
            "get_requests": 100.0,
            "dram_hits": 70.0,
            "ssd_hits": 15.0,
        })
        self.assertIsNone(snapshot["stores"]["mooncake"]["total_get"])

    def test_mooncake_store_metrics_are_collected(self):
        snapshot = hit.collect_prefix_metrics(
            f"http://127.0.0.1:{self.port}/mooncake/metrics")
        self.assertEqual(snapshot["backend"], "unknown")
        self.assertEqual(snapshot["stores"]["mooncake"], {
            "total_get": 100.0,
            "memory_hits": 60.0,
            "ssd_hits": 20.0,
        })
        self.assertIsNone(snapshot["stores"]["memcache"]["get_requests"])

    def test_store_metrics_absent_are_none_not_zero(self):
        snapshot = hit.collect_prefix_metrics(f"127.0.0.1:{self.port}")
        self.assertEqual(snapshot["stores"]["memcache"], {
            "get_requests": None, "dram_hits": None, "ssd_hits": None})
        self.assertEqual(snapshot["stores"]["mooncake"], {
            "total_get": None, "memory_hits": None, "ssd_hits": None})


class UcmDeltaTests(unittest.TestCase):
    def _snapshot(self, base, yr_base=0):
        return {
            "prefix_query_tokens": base + 1000.0,
            "gpu_hbm_hit_tokens": base + 600.0,
            "ucm_hit_tokens": base + 100.0,
            "cache_load_shards": base + 100.0,
            "cache_load_wait_shards": base + 20.0,
            "yuanrong": {
                "load_success_shards": yr_base + 50.0,
                "lookup_miss_posix_load_success_shards": yr_base + 30.0,
                "load_fallback_posix_load_success_shards": yr_base + 20.0,
                "local_dram_load_hits": yr_base + 60.0,
                "remote_load_hits": yr_base + 20.0,
                "local_ssd_load_hits": yr_base + 20.0,
            },
        }

    def test_deltas_cover_all_three_groups(self):
        deltas = hit.ucm_deltas(self._snapshot(0), self._snapshot(500, 10))
        self.assertEqual(deltas["connector"], {
            "prefix_query_tokens": 500.0,
            "gpu_hbm_hit_tokens": 500.0,
            "ucm_hit_tokens": 500.0,
        })
        self.assertEqual(deltas["cache_shards"],
                         {"load_shards": 500.0, "wait_shards": 500.0})
        self.assertEqual(deltas["yuanrong"]["load_success_shards"], 10.0)
        self.assertEqual(deltas["yuanrong"]["local_ssd_load_hits"], 10.0)

    def test_missing_before_counter_starts_from_zero(self):
        """测前没有该序列（服务启动后还没走过该路径）→ 测后值就是窗口增量。"""
        after = {
            "prefix_query_tokens": 400.0,
            "gpu_hbm_hit_tokens": 100.0,
            "ucm_hit_tokens": 50.0,
        }
        deltas = hit.ucm_deltas({}, after)
        self.assertEqual(deltas["connector"], {
            "prefix_query_tokens": 400.0,
            "gpu_hbm_hit_tokens": 100.0,
            "ucm_hit_tokens": 50.0,
        })
        self.assertNotIn("cache_shards", deltas)

    def test_missing_after_or_counter_reset_is_not_fabricated(self):
        before = self._snapshot(0)
        after_missing = self._snapshot(100)
        after_missing["ucm_hit_tokens"] = None
        deltas = hit.ucm_deltas(before, after_missing)
        self.assertNotIn("connector", deltas)

        after_reset = self._snapshot(0)
        after_reset["gpu_hbm_hit_tokens"] = 599.0  # before 是 600 → 回落
        deltas = hit.ucm_deltas(before, after_reset)
        self.assertNotIn("connector", deltas)
        # 其它两组不受影响
        self.assertIn("cache_shards", deltas)
        self.assertIn("yuanrong", deltas)

    def test_yuanrong_partial_snapshot_is_not_estimated(self):
        before = self._snapshot(0)
        after = self._snapshot(100)
        after["yuanrong"] = None
        deltas = hit.ucm_deltas(before, after)
        self.assertNotIn("yuanrong", deltas)
        self.assertIn("connector", deltas)


if __name__ == "__main__":
    unittest.main(verbosity=2)
