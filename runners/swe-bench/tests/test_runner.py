"""Local end-to-end test for swe-bench (mock LLM + embedded perf proxy + stub service).

Requires local host packages from requirements.txt (mini-swe-agent/datasets)
and a local tokenizer directory. Run with:

  SWE_BENCH_TEST_TOKENIZER=D:\\Models\\Qwen3-0.6B \
    python runners/swe-bench/tests/test_runner.py -v

No cluster, Docker daemon, or real LLM is used. The mock model returns streaming
tool calls; mini-swe-agent executes them in a temporary local directory and
submits a mock patch through its normal COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT
protocol.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
RUNNER_DIR = Path(__file__).resolve().parents[1]
STUB = Path(__file__).with_name("stub_service.py")
for extra in (RUNNER_DIR,):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

class StubServiceProcess:
    """Run tests/stub_service.py (in-memory swe-bench-service) for host E2E."""

    def __init__(self, *args: str):
        self.tmpdir = Path(tempfile.mkdtemp(prefix="swe-eval-stub-"))
        self.port_file = self.tmpdir / "port.txt"
        self.proc = subprocess.Popen(
            [sys.executable, str(STUB), "--port", "0", "--port-file", str(self.port_file), *args],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8",
        )
        deadline = time.time() + 10
        while time.time() < deadline and not self.port_file.is_file():
            if self.proc.poll() is not None:
                raise RuntimeError("stub service exited: " + (self.proc.stdout.read() if self.proc.stdout else ""))
            time.sleep(0.05)
        if not self.port_file.is_file():
            raise RuntimeError("stub service port file not created")
        self.base_url = f"http://127.0.0.1:{int(self.port_file.read_text(encoding='utf-8'))}"

    def close(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)
        if self.proc.stdout is not None:
            self.proc.stdout.close()
        self.port_file.unlink(missing_ok=True)
        try:
            self.tmpdir.rmdir()
        except OSError:
            pass


def _sse(obj: dict) -> bytes:
    return ("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


class MockModelState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.calls = 0
        self.active = 0
        self.max_active = 0
        self.delay = 0.0
        self.requests: list[dict] = []
        self.headers: list[dict] = []


def make_mock_handler(state: MockModelState):
    patch = "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-old\n+new\n"
    command_create = "python -c \"open('patch.txt','w').write(" + repr(patch) + ")\""
    command_submit = (
        "python -c \"print('COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT'); "
        "print(open('patch.txt').read(), end='')\""
    )

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args) -> None:
            pass

        def do_POST(self) -> None:
            with state.lock:
                state.active += 1
                state.max_active = max(state.max_active, state.active)
            try:
                self._do_post()
            finally:
                with state.lock:
                    state.active -= 1

        def _do_post(self) -> None:
            length = int(self.headers.get("content-length", "0"))
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:
                body = {}
            if state.delay:
                time.sleep(state.delay)
            with state.lock:
                state.calls += 1
                n = state.calls
                state.requests.append(body)
                state.headers.append({k.lower(): v for k, v in self.headers.items()})
            # Decide per conversation (not global call parity) so multiple
            # concurrent rollout sessions each create then submit their patch.
            has_tool_result = any(m.get("role") == "tool" for m in body.get("messages", []))
            command = command_submit if has_tool_result else command_create
            tool_call = {
                "index": 0,
                "id": f"call_{n}",
                "type": "function",
                "function": {"name": "bash", "arguments": json.dumps({"command": command})},
            }
            if not body.get("stream", False):
                # Kept as a diagnostic fallback; the streaming adapter always sends stream=true.
                payload = {
                    "id": f"chatcmpl-{n}",
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": "mock-model",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": None, "tool_calls": [tool_call]}, "finish_reason": "tool_calls"}],
                }
                data = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            call_chunk = {
                "id": f"chatcmpl-{n}",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "mock-model",
                "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [tool_call]}, "finish_reason": None}],
            }
            # Deliberately split the arguments JSON across chunks; no usage is
            # sent, so the real perf proxy must use its local tokenizer fallback.
            args = call_chunk["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"]
            call_chunk["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"] = ""
            chunks = [
                _sse(call_chunk),
                _sse({"id": f"chatcmpl-{n}", "object": "chat.completion.chunk", "model": "mock-model", "choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": args[: len(args) // 2]}}]}, "finish_reason": None}]}),
                _sse({"id": f"chatcmpl-{n}", "object": "chat.completion.chunk", "model": "mock-model", "choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": args[len(args) // 2 :]}}]}, "finish_reason": None}]}),
                _sse({"id": f"chatcmpl-{n}", "object": "chat.completion.chunk", "model": "mock-model", "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]}),
                b"data: [DONE]\n\n",
            ]
            for chunk in chunks:
                self.wfile.write(chunk)
                self.wfile.flush()
                time.sleep(0.015)

    return Handler


class AgentRunnerE2ETests(unittest.TestCase):
    def test_parallel_rollout_sessions_are_really_concurrent(self):
        tokenizer = os.environ.get("SWE_BENCH_TEST_TOKENIZER", "").strip()
        if not tokenizer or not Path(tokenizer).exists():
            raise unittest.SkipTest("set SWE_BENCH_TEST_TOKENIZER to a local tokenizer/model directory")
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            state = MockModelState()
            state.delay = 0.15  # ensure overlapping in-flight model requests
            mock = ThreadingHTTPServer(("127.0.0.1", 0), make_mock_handler(state))
            mock_thread = threading.Thread(target=mock.serve_forever, daemon=True)
            mock_thread.start()
            mock_port = mock.server_address[1]
            try:
                tasks = tmp / "tasks.jsonl"
                tasks.write_text(
                    "".join(
                        json.dumps({
                            "instance_id": f"demo__task-{i}",
                            "problem_statement": "Fix the mock issue. Create a patch and submit it.",
                            "repo": "demo/repo", "base_commit": "abc123",
                        }) + "\n"
                        for i in range(1, 4)
                    ),
                    encoding="utf-8",
                )
                params_file = tmp / "params.jsonl"
                params_file.write_text(json.dumps({
                    "dataset_path": str(tasks),
                    "split": "test",
                    "limit": 3,
                    "step_limit": 6,
                    "include_usage": False,
                    "evaluate": False,
                    "max_parallel": 3,
                    "rollout_parallel": 3,
                }) + "\n", encoding="utf-8")
                eval_token = "eval-test-secret"
                stub_service = StubServiceProcess("--token", eval_token, "--steps", "2")
                out_dir = tmp / "out"
                env = os.environ.copy()
                env.update({
                    "AG_SERVED_URL": f"http://127.0.0.1:{mock_port}/v1",
                    "AG_SERVED_MODEL_NAME": "mock-model",
                    "AG_MODEL_PATH": tokenizer,
                    "AG_OUTPUT_DIR": str(out_dir),
                    "AG_TASK_ID": "t-agent-parallel",
                    "AG_ATTEMPT": "1",
                    "AG_RUNNER_SEQ": "1",
                    "AG_RUNNER_IMAGE": "local-test",
                    "AG_SWE_BENCH_SERVICE_URL": stub_service.base_url,
                    "SWE_BENCH_SERVICE_TOKEN": eval_token,
                    "PYTHONIOENCODING": "utf-8",
                    "MSWEA_SILENT_STARTUP": "1",
                    "LITELLM_LOCAL_MODEL_COST_MAP": "True",
                })
                proc = subprocess.run(
                    [sys.executable, str(RUNNER_DIR / "run_swe_bench_agent.py"), "--params-file", str(params_file)],
                    cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8", timeout=180,
                )
                self.assertEqual(proc.returncode, 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
                self.assertGreaterEqual(
                    state.max_active, 2,
                    "rollout_parallel=3 应至少有 2 个同时在途的模型请求（串行实现 max_active 只会是 1）",
                )
                result = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
                self.assertEqual(result["status"], "succeeded")
                self.assertEqual(result["workload"]["instances_completed"], 3)
                self.assertEqual(result["workload"]["instances_submitted"], 3)
                self.assertEqual(result["workload"]["rollout_parallel"], 3)
                preds = [json.loads(x) for x in (out_dir / "predictions.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
                self.assertEqual(sorted(p["instance_id"] for p in preds), ["demo__task-1", "demo__task-2", "demo__task-3"])
                self.assertTrue(all("diff --git a/app.py" in p["model_patch"] for p in preds))
                for i in range(1, 4):
                    self.assertTrue((out_dir / "raw" / "agent" / f"demo__task-{i}.traj.json").is_file())
                log_text = (out_dir / "logs" / "runner.log").read_text(encoding="utf-8")
                self.assertIn("Rollout 阶段", log_text)
                self.assertIn("并发=3", log_text)
            finally:
                if "stub_service" in locals():
                    stub_service.close()
                mock.shutdown()
                mock.server_close()
                mock_thread.join(timeout=3)

    def test_mock_llm_through_real_proxy_with_local_tokenizer(self):
        tokenizer = os.environ.get("SWE_BENCH_TEST_TOKENIZER", "").strip()
        if not tokenizer or not Path(tokenizer).exists():
            raise unittest.SkipTest("set SWE_BENCH_TEST_TOKENIZER to a local tokenizer/model directory")
        with tempfile.TemporaryDirectory() as tmp_name:
            tmp = Path(tmp_name)
            state = MockModelState()
            mock = ThreadingHTTPServer(("127.0.0.1", 0), make_mock_handler(state))
            mock_thread = threading.Thread(target=mock.serve_forever, daemon=True)
            mock_thread.start()
            mock_port = mock.server_address[1]

            try:
                tasks = tmp / "tasks.jsonl"
                tasks.write_text(
                    json.dumps({
                        "instance_id": "demo__task-1",
                        "problem_statement": "Fix the mock issue. Create a patch and submit it.",
                        "repo": "demo/repo",
                        "base_commit": "abc123",
                    }, ensure_ascii=False) + "\n",
                    encoding="utf-8",
                )
                workdir = tmp / "agent-workdir"
                workdir.mkdir()
                params_file = tmp / "params.jsonl"
                params_file.write_text(
                    json.dumps({
                        "dataset_path": str(tasks),
                        "split": "test",
                        "limit": 1,
                        "step_limit": 6,
                        "include_usage": False,
                        "evaluate": True,
                        "max_parallel": 2,
                        "eval_timeout_seconds": 60,
                        "poll_interval_seconds": 1,
                        "eval_request_timeout_seconds": 10,
                        "download_logs": True,
                    }) + "\n",
                    encoding="utf-8",
                )
                eval_token = "eval-test-secret"
                stub_service = StubServiceProcess("--token", eval_token, "--steps", "2")
                out_dir = tmp / "out"
                env = os.environ.copy()
                env.update({
                    "AG_SERVED_URL": f"http://127.0.0.1:{mock_port}/v1",
                    "AG_SERVED_MODEL_NAME": "mock-model",
                    "AG_MODEL_PATH": tokenizer,
                    "AG_OUTPUT_DIR": str(out_dir),
                    "AG_TASK_ID": "t-agent-local",
                    "AG_ATTEMPT": "1",
                    "AG_RUNNER_SEQ": "1",
                    "AG_RUNNER_IMAGE": "local-test",
                    "AG_SWE_BENCH_SERVICE_URL": stub_service.base_url,
                    "SWE_BENCH_SERVICE_TOKEN": eval_token,
                    "PYTHONIOENCODING": "utf-8",
                    "MSWEA_SILENT_STARTUP": "1",
                    "LITELLM_LOCAL_MODEL_COST_MAP": "True",
                })
                proc = subprocess.run(
                    [sys.executable, str(RUNNER_DIR / "run_swe_bench_agent.py"), "--params-file", str(params_file)],
                    cwd=str(ROOT),
                    env=env,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=180,
                )
                self.assertEqual(proc.returncode, 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
                self.assertNotIn("Provider List:", proc.stdout + proc.stderr)
                result = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
                self.assertEqual(result["status"], "succeeded")
                self.assertEqual(result["schema_version"], "2.0")
                self.assertEqual(result["runner"]["name"], "swe-bench")
                self.assertEqual(result["runner"]["version"], "0.5.7")
                self.assertTrue((out_dir / "result.html").is_file())
                html_doc = (out_dir / "result.html").read_text(encoding="utf-8")
                self.assertIn("SWE-bench ·", html_doc)
                self.assertIn("demo__task-1", html_doc)
                self.assertIn("LLM API 性能", html_doc)
                self.assertIn("result.html", {a["path"] for a in result["artifacts"]})
                self.assertEqual(result["workload"]["instances_completed"], 1)
                self.assertEqual(result["workload"]["instances_submitted"], 1)
                self.assertEqual(result["workload"]["resolved_instances"], 1)
                self.assertEqual(result["workload"]["total_instances"], 1)
                self.assertTrue(result["metadata"]["evaluation_id"])
                self.assertTrue(result["metadata"]["perf_summary_available"])
                self.assertEqual(result["metadata"]["perf_requests_count"], 2)
                self.assertTrue((out_dir / "predictions.jsonl").is_file())
                pred = json.loads((out_dir / "predictions.jsonl").read_text(encoding="utf-8").splitlines()[0])
                self.assertEqual(pred["instance_id"], "demo__task-1")
                self.assertIn("diff --git a/app.py", pred["model_patch"])
                self.assertTrue((out_dir / "raw" / "llm-requests.jsonl").is_file())
                records = [
                    json.loads(line)
                    for line in (out_dir / "raw" / "llm-requests.jsonl").read_text(encoding="utf-8").splitlines()
                    if line.strip()
                ]
                self.assertEqual(len(records), 2)
                self.assertTrue(all(r["task_id"] == "t-agent-local" for r in records))
                self.assertTrue(all(r["instance_id"] == "demo__task-1" for r in records))
                self.assertTrue(all(r["runner_seq"] == "1" and r["attempt_no"] == "1" for r in records))
                self.assertTrue(all(r["stream"] is True for r in records))
                self.assertTrue(all(r["token_count_source"] == "tokenizer" for r in records))
                self.assertTrue(all(isinstance(r["output_tokens"], int) and r["output_tokens"] > 1 for r in records))
                self.assertTrue(all(r["tpot_ms"] is not None for r in records))
                self.assertTrue(all(r["ttft_ms"] is not None for r in records))
                names = {m["name"] for m in result["metrics"]}
                self.assertIn("llm_ttft", names)
                self.assertIn("llm_tpot", names)
                self.assertIn("llm_e2e", names)
                self.assertIn("llm_requests", names)
                self.assertIn("resolved_rate", names)
                self.assertIn("completed_rate", names)
                self.assertIn("instance_duration", names)
                self.assertTrue((out_dir / "raw" / "results.json").is_file())
                self.assertTrue((out_dir / "raw" / "instances.jsonl").is_file())
                self.assertTrue((out_dir / "raw" / "logs" / "demo__task-1.log").is_file())
                self.assertTrue((out_dir / "raw" / "logs-live" / "demo__task-1.try-1.log").is_file())
                self.assertTrue((out_dir / "raw" / "perf-proxy" / "requests.jsonl").is_file())
                self.assertIn("SWE-bench 质量评测", html_doc)
                self.assertIn("resolve 率", html_doc)
                self.assertIn("token_count_source=tokenizer:2", result["notes"])
                self.assertEqual(len(state.headers), 2)
                # Internal identity/proxy headers must be consumed by the proxy
                # and must not be forwarded to the upstream model.
                self.assertTrue(all(not any(k.startswith("x-swe-") for k in h) for h in state.headers))
                self.assertTrue((out_dir / "raw" / "agent" / "demo__task-1.traj.json").is_file())
            finally:
                if "stub_service" in locals():
                    stub_service.close()
                mock.shutdown()
                mock.server_close()
                mock_thread.join(timeout=3)


if __name__ == "__main__":
    unittest.main()
