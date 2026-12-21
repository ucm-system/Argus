from __future__ import annotations

import importlib.util
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

RUNNER_DIR = Path(__file__).resolve().parents[1]
STUB = Path(__file__).with_name("stub_service.py")


def load_driver():
    spec = importlib.util.spec_from_file_location("swe_bench_eval_driver", RUNNER_DIR / "run_swe_bench_eval.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


driver = load_driver()


class EnvPatch:
    def __init__(self, **updates):
        self.updates = updates
        self.old = {}

    def __enter__(self):
        for key, value in self.updates.items():
            self.old[key] = os.environ.get(key)
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        return self

    def __exit__(self, *args):
        for key, value in self.old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


class StubProcess:
    def __init__(self, *args):
        self.tmpdir = Path(tempfile.mkdtemp(prefix="swe-stub-"))
        self.port_file = self.tmpdir / "port.txt"
        self.proc = subprocess.Popen(
            [sys.executable, str(STUB), "--port", "0", "--port-file", str(self.port_file), *args],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
        )
        deadline = time.time() + 10
        while time.time() < deadline and not self.port_file.is_file():
            if self.proc.poll() is not None:
                raise RuntimeError("stub exited: " + (self.proc.stdout.read() if self.proc.stdout else ""))
            time.sleep(0.05)
        if not self.port_file.is_file():
            raise RuntimeError("stub port file not created")
        self.port = int(self.port_file.read_text(encoding="utf-8"))
        self.base_url = f"http://127.0.0.1:{self.port}"

    def counters(self):
        import urllib.request

        with urllib.request.urlopen(self.base_url + "/__counters", timeout=5) as r:
            return json.loads(r.read().decode("utf-8"))

    def close(self):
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


def write_predictions(path: Path, records: list[dict]) -> None:
    with path.open("w", encoding="utf-8") as fh:
        for record in records:
            fh.write(json.dumps(record) + "\n")


class RunnerTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.out = self.root / "out"
        self.params = self.root / "params.jsonl"
        self.preds = self.root / "preds.jsonl"
        self.token = "stub-secret-token"
        write_predictions(
            self.preds,
            [
                {"instance_id": "demo__repo-1", "model_name_or_path": "m", "model_patch": "diff --git a/x b/x\n+1\n"},
                {"instance_id": "demo__repo-2-fail", "model_name_or_path": "m", "model_patch": "diff --git a/y b/y\n+2\n"},
            ],
        )

    def write_params(self, obj: dict) -> None:
        self.params.write_text(json.dumps(obj) + "\n", encoding="utf-8")

    def base_env(self, url: str):
        return {
            "AG_OUTPUT_DIR": str(self.out),
            "AG_TASK_ID": "t-20261221-ABCD",
            "AG_ATTEMPT": "1",
            "AG_RUNNER_SEQ": "2",
            "AG_RUNNER_IMAGE": "argus-runner-swe-bench-eval:test",
            "AG_SWE_BENCH_SERVICE_URL": url,
            "SWE_BENCH_SERVICE_TOKEN": self.token,
        }


class RunnerFlowTests(RunnerTestBase):
    def test_stub_end_to_end_and_metrics(self):
        stub = StubProcess("--token", self.token, "--steps", "2")
        self.addCleanup(stub.close)
        self.write_params(
            {
                "predictions_path": str(self.preds),
                "max_parallel": 2,
                "timeout_seconds": 1800,
                "poll_interval_seconds": 1,
                "request_timeout_seconds": 5,
            }
        )
        with EnvPatch(**self.base_env(stub.base_url)):
            code = driver.main(["--params-file", str(self.params)])
        self.assertEqual(code, 0)
        result = json.loads((self.out / "result.json").read_text(encoding="utf-8"))
        self.assertEqual(result["schema_version"], "2.0")
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["runner"]["name"], "swe-bench-eval")
        self.assertIsNone(result["error"])
        self.assertEqual(result["task_id"], "t-20261221-ABCD")
        metrics = {m["name"] + ":" + m["statistic"]: m for m in result["metrics"]}
        self.assertEqual(metrics["resolved_rate:mean"]["value"], 0.5)
        self.assertEqual(metrics["completed_rate:mean"]["value"], 1.0)
        self.assertEqual(metrics["infra_failure_rate:mean"]["value"], 0.0)
        self.assertEqual(metrics["resolved_rate:mean"]["labels"]["dataset"], "SWE-bench_Verified")
        self.assertEqual(metrics["instance_duration:p50"]["sample_size"], 2)
        self.assertIsNotNone(metrics["instance_duration:p95"]["value"])
        self.assertTrue((self.out / "raw" / "results.json").is_file())
        self.assertTrue((self.out / "raw" / "instances.jsonl").is_file())
        self.assertTrue((self.out / "raw" / "logs" / "demo__repo-1.log").is_file())
        self.assertTrue((self.out / "raw" / "logs" / "demo__repo-2-fail.log").is_file())
        self.assertIn("resolved_rate", (self.out / "logs" / "runner.log").read_text(encoding="utf-8") + " resolved_rate")
        artifact_paths = {a["path"] for a in result["artifacts"]}
        self.assertIn("raw/results.json", artifact_paths)
        self.assertIn("raw/logs/demo__repo-1.log", artifact_paths)
        counters = stub.counters()
        self.assertEqual(counters["posts"], 1)
        self.assertGreaterEqual(counters["gets"], 2)
        self.assertEqual(counters["deletes"], 0)
        self.assertEqual(counters["logs"], 2)
        payload = counters["last_payload"]
        self.assertEqual(payload["evaluation_id"], "t-20261221-ABCD:1:2")
        self.assertEqual(payload["dataset"]["revision"], driver.DEFAULT_REVISION)
        self.assertEqual(len(payload["predictions"]), 2)
        # token never present in artifacts
        for p in self.out.rglob("*"):
            if p.is_file():
                self.assertNotIn(self.token, p.read_text(encoding="utf-8", errors="replace"), str(p))

    def test_validation_failures_write_result_and_exit_2(self):
        cases = [
            {"predictions_path": str(self.root / "missing.jsonl")},
            {"predictions_path": str(self.preds), "unknown_field": 1},
            {"predictions_path": str(self.preds), "max_parallel": 0},
        ]
        for index, obj in enumerate(cases):
            with self.subTest(case=index):
                out = self.root / f"out-{index}"
                self.write_params(obj)
                env = self.base_env("http://127.0.0.1:9")
                env["AG_OUTPUT_DIR"] = str(out)
                with EnvPatch(**env):
                    code = driver.main(["--params-file", str(self.params)])
                self.assertEqual(code, 2)
                result = json.loads((out / "result.json").read_text(encoding="utf-8"))
                self.assertEqual(result["status"], "failed")
                self.assertEqual(result["error"]["code"], "VALIDATION_ERROR")
        # missing token
        self.write_params({"predictions_path": str(self.preds)})
        out = self.root / "out-no-token"
        env = self.base_env("http://127.0.0.1:9")
        env["AG_OUTPUT_DIR"] = str(out)
        env["SWE_BENCH_SERVICE_TOKEN"] = ""
        with EnvPatch(**env):
            code = driver.main(["--params-file", str(self.params)])
        self.assertEqual(code, 2)
        result = json.loads((out / "result.json").read_text(encoding="utf-8"))
        self.assertEqual(result["error"]["code"], "VALIDATION_ERROR")

    def test_predictions_file_validation(self):
        bad = self.root / "bad.jsonl"
        bad.write_text("not json\n", encoding="utf-8")
        self.write_params({"predictions_path": str(bad)})
        with EnvPatch(**self.base_env("http://127.0.0.1:9")):
            code = driver.main(["--params-file", str(self.params)])
        self.assertEqual(code, 2)
        result = json.loads((self.out / "result.json").read_text(encoding="utf-8"))
        self.assertEqual(result["error"]["code"], "VALIDATION_ERROR")
        # two param records -> single cardinality violation
        self.params.write_text('{"predictions_path":"a"}\n{"predictions_path":"b"}\n', encoding="utf-8")
        with self.assertRaises(driver.ParamError):
            driver.load_params(self.params)

    def test_missing_service_returns_executor_unavailable(self):
        # reserve then release a port so connection is refused immediately
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.write_params({"predictions_path": str(self.preds), "request_timeout_seconds": 3})
        with EnvPatch(**self.base_env(f"http://127.0.0.1:{port}")):
            code = driver.main(["--params-file", str(self.params)])
        self.assertEqual(code, 1)
        result = json.loads((self.out / "result.json").read_text(encoding="utf-8"))
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["error"]["code"], "EXECUTOR_UNAVAILABLE")
        self.assertTrue(result["error"]["retryable"])

    def test_cancel_propagates_to_service(self):
        recorded = {}

        class FakeClient:
            def submit(self, payload):
                recorded["payload"] = payload
                return {"evaluation_id": payload["evaluation_id"], "phase": "queued"}

            def get_evaluation(self, evaluation_id):
                raise AssertionError("should check cancel before polling")

            def cancel(self, evaluation_id):
                recorded["canceled"] = evaluation_id

        cancel_event = threading.Event()
        cancel_event.set()
        cfg = {
            "dataset": "SWE-bench_Verified",
            "dataset_revision": driver.DEFAULT_REVISION,
            "predictions": [{"instance_id": "x", "model_name_or_path": "m", "model_patch": "d"}],
            "predictions_path": str(self.preds),
            "instance_ids": [],
            "max_parallel": 4,
            "timeout_seconds": 1800,
            "poll_interval_seconds": 1,
            "request_timeout_seconds": 5,
            "download_logs": False,
            "service_url": "http://127.0.0.1:9",
        }
        code, _ = driver.run_evaluation(
            cfg,
            {"task_id": "t-x", "attempt_no": 1, "runner_seq": 1, "image_ref": "img", "started_at": "2026-12-21T00:00:00Z"},
            self.out,
            started_monotonic=time.monotonic(),
            client=FakeClient(),
            cancel_event=cancel_event,
            sleep_fn=lambda _: None,
        )
        self.assertEqual(code, driver.EXIT_CANCELED)
        self.assertEqual(recorded["canceled"], "t-x:1:1")
        self.assertEqual(recorded["payload"]["evaluation_id"], "t-x:1:1")

    def test_artifact_metrics_helpers(self):
        report = {
            "total_instances": 2,
            "resolved_instances": 1,
            "completed_instances": 2,
            "infra_failure_instances": 0,
            "empty_patch_instances": 0,
        }
        instances = [{"duration_ms": 100, "queue_wait_ms": 0}, {"duration_ms": 300, "queue_wait_ms": 20}]
        cfg = {"dataset": "d", "dataset_revision": "r"}
        metrics = driver.build_metrics(report, instances, cfg)
        by_key = {(m["name"], m["statistic"]): m for m in metrics}
        self.assertEqual(by_key[("resolved_rate", "mean")]["value"], 0.5)
        self.assertEqual(by_key[("instance_duration", "p50")]["value"], 200)
        self.assertEqual(by_key[("queue_wait", "p50")]["value"], 10)


if __name__ == "__main__":
    unittest.main(verbosity=2)
