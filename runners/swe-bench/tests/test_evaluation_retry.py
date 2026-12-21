"""Unit regression for #419: Runner keeps polling through transient service outage."""
from __future__ import annotations

import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import evaluation


class FlakyClient:
    def __init__(self, *args, **kwargs):
        self.calls = 0

    def submit(self, payload):
        return {"evaluation_id": payload["evaluation_id"], "phase": "queued"}

    def get_evaluation(self, evaluation_id):
        self.calls += 1
        if self.calls == 1:
            raise evaluation.ServiceUnavailable("connection refused")
        if self.calls == 2:
            return {"phase": "running", "counts": {"total": 0}}
        return {"phase": "succeeded", "counts": {"total": 0}}

    def get_instances(self, evaluation_id):
        return []

    def get_report(self, evaluation_id):
        return {
            "total_instances": 0, "submitted_instances": 0, "completed_instances": 0,
            "resolved_instances": 0, "unresolved_instances": 0, "infra_failure_instances": 0,
            "ambiguous_failure_instances": 0, "empty_patch_instances": 0, "error_instances": 0,
        }

    def get_logs(self, evaluation_id, instance_id):
        return ""

    def cancel(self, evaluation_id):
        return None


class EvaluationRetryTests(unittest.TestCase):
    def test_polling_survives_transient_service_unavailable(self) -> None:
        fake = FlakyClient()
        cfg = {
            "dataset": evaluation.DEFAULT_DATASET, "dataset_revision": evaluation.DEFAULT_REVISION,
            "predictions": [], "instance_ids": [], "max_parallel": 1,
            "eval_timeout_seconds": 60, "poll_interval_seconds": 0.01,
            "eval_request_timeout_seconds": 10, "download_logs": True,
            "service_url": "http://service", "token": "test-token",
        }
        messages: list[str] = []
        with tempfile.TemporaryDirectory() as tmp, patch.object(evaluation, "ServiceClient", return_value=fake):
            result = evaluation.run_evaluation(
                cfg, {"task_id": "t-retry", "attempt_no": 1, "runner_seq": 1},
                Path(tmp), cancel_event=threading.Event(), log_fn=messages.append,
            )
        self.assertEqual(result["status"], "succeeded")
        self.assertGreaterEqual(fake.calls, 3)
        self.assertTrue(any("暂不可用" in m for m in messages), messages)
        self.assertTrue(any("已恢复" in m for m in messages), messages)


if __name__ == "__main__":
    unittest.main()

