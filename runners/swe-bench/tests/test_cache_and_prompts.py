"""Unit tests for swe-bench prompt_profile, metrics_collector, and cache/length reporting."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import metrics_collector
import prompt_profiles
import report
import run_swe_bench_agent as runner


class PromptProfileTests(unittest.TestCase):
    def test_fixed_tiers_and_seed_determinism(self) -> None:
        base = "You are a helpful coding agent. Submit via COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT."
        p_def, t_def = prompt_profiles.build_system_prompt(base, "default")
        self.assertTrue(p_def.startswith(base))
        self.assertIn("Offline Execution Environment Rules", p_def)
        self.assertIn("PIP_NO_INDEX=1", p_def)
        self.assertGreater(t_def, 100)

        p5a, t5a = prompt_profiles.build_system_prompt(base, "5k", prompt_seed=0)
        p5b, t5b = prompt_profiles.build_system_prompt(base, "5k", prompt_seed=0)
        self.assertEqual(p5a, p5b)
        self.assertEqual(t5a, t5b)
        self.assertTrue(p5a.startswith(base))
        self.assertIn("Offline Execution Environment Rules", p5a)
        self.assertGreaterEqual(t5a, 4500)
        self.assertLessEqual(t5a, 5800)

        p5s, _ = prompt_profiles.build_system_prompt(base, "5k", prompt_seed=42)
        self.assertNotEqual(p5a, p5s)
        self.assertIn("Cache-Isolation-Seed: 42", p5s)

        for tier, lo, hi in (("10k", 9000, 11500), ("20k", 18500, 22000), ("30k", 28500, 32500)):
            expanded, toks = prompt_profiles.build_system_prompt(base, tier)
            self.assertTrue(expanded.startswith(base))
            self.assertIn("Offline Execution Environment Rules", expanded)
            self.assertGreaterEqual(toks, lo)
            self.assertLessEqual(toks, hi)

    def test_invalid_profile_rejected(self) -> None:
        with self.assertRaises(runner.ParamError):
            runner.validate_params({"prompt_profile": "64k"})

    def test_service_env_stall_guard_and_cancel(self) -> None:
        import threading
        from minisweagent.exceptions import LimitsExceeded
        import service_env

        env = service_env.K8sServiceEnvironment.__new__(service_env.K8sServiceEnvironment)
        env.rollout_id = "r1"
        env.instance_id = "i1"
        env.pod_name = "p1"
        env.config = type("Cfg", (), {"cwd": "/testbed", "timeout": 30})()
        env._cancel_event = threading.Event()
        env._instance_timeout_seconds = 1800
        env._max_consecutive_stalls = 3
        env._started_monotonic = 0.0
        env._consecutive_stalls = 0
        env._last_failed_cmd = ""
        env._closed = False
        env._close_lock = threading.Lock()

        class FakeClient:
            def __init__(self) -> None:
                self.deleted = 0

            def exec_rollout(self, _rid, _payload):
                return {"output": "timeout", "returncode": 124, "exception_info": ""}

            def delete_rollout(self, _rid):
                self.deleted += 1
                return {"deleted": True}

        env._client = FakeClient()
        env._started_monotonic = service_env.time.monotonic()
        out1 = env.execute({"command": "pip download django"})
        self.assertIn("OFFLINE", out1["output"])
        env.execute({"command": "pip download django"})
        with self.assertRaises(LimitsExceeded):
            env.execute({"command": "pip download django"})
        # Idempotent close
        env.close()
        env.close()
        self.assertEqual(env._client.deleted, 1)


class MetricsCollectorTests(unittest.TestCase):
    def test_default_endpoint_from_served_url(self) -> None:
        eps, src = metrics_collector.resolve_metrics_endpoints(None, "http://192.0.2.10:8000/v1")
        self.assertEqual(src, "auto_served_url")
        self.assertEqual(eps, ["http://192.0.2.10:8000/metrics"])

        eps2, src2 = metrics_collector.resolve_metrics_endpoints(
            ["192.0.2.11:8090", "http://192.0.2.12:8091/custom/metrics"],
            "http://192.0.2.10:8000/v1",
        )
        self.assertEqual(src2, "metrics_info")
        self.assertEqual(eps2, ["http://192.0.2.11:8090/metrics", "http://192.0.2.12:8091/custom/metrics"])

    def test_vllm_ucm_and_store_diff(self) -> None:
        before_text = """
# HELP vllm:prefix_cache_queries_total q
# TYPE vllm:prefix_cache_queries_total counter
vllm:prefix_cache_queries_total{engine="0"} 1000
vllm:prefix_cache_hits_total{engine="0"} 200
vllm:external_prefix_cache_queries_total{engine="0"} 800
vllm:external_prefix_cache_hits_total{engine="0"} 400
ucm:total_prefix_query_tokens_total 1000
ucm:gpu_hbm_hit_tokens_total 200
ucm:ucm_hit_tokens_total 400
memcache_get_requests_total 10
memcache_get_hits_dram_total 4
memcache_get_hits_ssd_total 2
"""
        after_text = """
# HELP vllm:prefix_cache_queries_total q
# TYPE vllm:prefix_cache_queries_total counter
vllm:prefix_cache_queries_total{engine="0"} 11000
vllm:prefix_cache_hits_total{engine="0"} 5200
vllm:external_prefix_cache_queries_total{engine="0"} 5800
vllm:external_prefix_cache_hits_total{engine="0"} 2900
ucm:total_prefix_query_tokens_total 11000
ucm:gpu_hbm_hit_tokens_total 5200
ucm:ucm_hit_tokens_total 2900
memcache_get_requests_total 110
memcache_get_hits_dram_total 64
memcache_get_hits_ssd_total 22
"""
        ep = "http://192.0.2.10:8000/metrics"
        orig_fetch = metrics_collector.fetch_metrics
        try:
            metrics_collector.fetch_metrics = lambda spec, timeout=15.0: before_text
            before = {ep: metrics_collector.collect_snapshot(ep)}
            metrics_collector.fetch_metrics = lambda spec, timeout=15.0: after_text
            after = {ep: metrics_collector.collect_snapshot(ep)}
        finally:
            metrics_collector.fetch_metrics = orig_fetch

        diff = metrics_collector.compute_diff(before, after)
        self.assertEqual(diff["overall"]["backend"], "vllm")
        self.assertAlmostEqual(diff["overall"]["hbm_hit_rate"], 0.5, places=5)
        self.assertAlmostEqual(diff["overall"]["external_hit_rate"], 0.5, places=5)
        self.assertAlmostEqual(diff["ucm"]["ucm_hbm"], 0.5, places=5)
        self.assertAlmostEqual(diff["ucm"]["ucm"], 0.25, places=5)
        self.assertAlmostEqual(diff["ucm"]["miss"], 0.25, places=5)
        metrics = metrics_collector.build_server_cache_metrics(diff, "test-model")
        names = {(m["name"], m["labels"].get("scope") or m["labels"].get("tier")) for m in metrics}
        self.assertIn(("hit_rate", "hbm"), names)
        self.assertIn(("hit_rate", "external"), names)
        self.assertIn(("hit_rate", "ucm"), names)
        self.assertIn(("store_hit_rate", "memory"), names)
        self.assertIn(("store_hit_rate", "total"), names)


class ReportEnhancedTests(unittest.TestCase):
    def test_report_renders_cache_lengths_turns_and_server_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            (out / "raw").mkdir(parents=True, exist_ok=True)
            result = {
                "task_id": "t-cache",
                "status": "succeeded",
                "attempt_no": 1,
                "runner_seq": 1,
                "runner": {"version": "0.5.8"},
                "duration_ms": 12000,
                "workload": {
                    "prompt_profile": "10k",
                    "prompt_seed": 7,
                    "system_prompt_tokens": 10240,
                    "instances_total": 1,
                    "instances_completed": 1,
                    "instances_submitted": 1,
                    "instances_failed": 0,
                },
                "metrics": [],
                "metadata": {"failed_instances": []},
            }
            summary = {
                "total_requests": 2,
                "error_requests": 0,
                "error_rate": 0.0,
                "tokens": {"input_tokens": 22000, "output_tokens": 400, "cached_tokens": 18000},
                "metrics": {
                    "ttft_ms": {"p50": 120, "p95": 200, "avg": 150, "min": 100, "max": 200, "count": 2},
                    "tpot_ms": {"p50": 12, "p95": 15, "avg": 13, "min": 11, "max": 15, "count": 2},
                    "input_tokens": {"avg": 11000, "p50": 11000, "p95": 12000, "min": 10000, "max": 12000, "count": 2},
                    "output_tokens": {"avg": 200, "p50": 200, "p95": 250, "min": 150, "max": 250, "count": 2},
                    "cache_hit_rate": {"avg": 0.8, "p50": 0.8, "p95": 0.9, "min": 0.7, "max": 0.9, "count": 2},
                },
                "cache": {
                    "reported_requests": 2,
                    "total_input_tokens": 22000,
                    "total_cached_tokens": 18000,
                    "weighted_hit_rate": 0.818182,
                    "first_turn": {"requests": 1, "cache_reported_requests": 1, "total_input_tokens": 10000, "total_cached_tokens": 7000, "weighted_hit_rate": 0.7, "ttft_p50_ms": 200},
                    "followup_turns": {"requests": 1, "cache_reported_requests": 1, "total_input_tokens": 12000, "total_cached_tokens": 11000, "weighted_hit_rate": 0.916667, "ttft_p50_ms": 100},
                },
                "concurrency": {"peak": 2, "measured": 1.5, "qps": 0.5, "total_tps": 1120.0},
                "by_turn": {
                    "1": {"requests": 1, "avg_input_tokens": 10000, "avg_output_tokens": 150, "weighted_hit_rate": 0.7, "ttft_p50_ms": 200, "tpot_p50_ms": 12},
                    "2": {"requests": 1, "avg_input_tokens": 12000, "avg_output_tokens": 250, "weighted_hit_rate": 0.916667, "ttft_p50_ms": 100, "tpot_p50_ms": 14},
                },
            }
            server_cache = {
                "overall": {"backend": "vllm", "hbm_hit_rate": 0.82, "external_hit_rate": 0.1, "hit_tokens": 18040, "query_tokens": 22000},
                "endpoints": [{"endpoint": "192.0.2.10:8000", "backend": "vllm", "hbm_hit_rate": 0.82, "external_hit_rate": 0.1, "hit_tokens": 18040, "query_tokens": 22000}],
                "ucm": {},
                "stores": [],
            }
            records = [
                {"instance_id": "demo__repo-1", "turn": "1", "status": 200, "input_tokens": 10000, "cached_tokens": 7000, "cache_hit_rate": 0.7, "output_tokens": 150, "ttft_ms": 200, "tpot_ms": 12, "e2e_ms": 2000, "token_count_source": "usage"},
                {"instance_id": "demo__repo-1", "turn": "2", "status": 200, "input_tokens": 12000, "cached_tokens": 11000, "cache_hit_rate": 0.916667, "output_tokens": 250, "ttft_ms": 100, "tpot_ms": 14, "e2e_ms": 3600, "token_count_source": "usage"},
            ]
            html_path = report.write_result_html(out, result, summary=summary, records=records, server_cache=server_cache)
            text = html_path.read_text(encoding="utf-8")
            self.assertNotIn("<script", text)
            self.assertIn("缓存命中率（Usage）", text)
            self.assertIn("服务端命中率（HBM / Ext）", text)
            self.assertIn("请求长度与轮次趋势", text)
            self.assertIn("<svg", text)
            self.assertIn("prefers-color-scheme:dark", text)
            self.assertIn("prompt=10k", text)


if __name__ == "__main__":
    unittest.main()
