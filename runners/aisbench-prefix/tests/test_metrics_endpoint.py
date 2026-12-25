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


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path in ("/metrics", "/custom/metrics"):
            body = METRICS_TEXT.encode()
        elif self.path == "/sglang/metrics":
            body = METRICS_TEXT_SGLANG.encode()
        elif self.path == "/gauge/metrics":
            body = METRICS_TEXT_SGLANG_GAUGE.encode()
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
