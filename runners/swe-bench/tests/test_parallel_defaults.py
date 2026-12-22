"""Verify Runner's default evaluation parallelism and high-concurrency limit."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import run_swe_bench_agent as runner


class ParallelDefaultsTests(unittest.TestCase):
    def test_default_max_parallel_is_four(self) -> None:
        params = runner.validate_params({"instance_ids": ["demo__repo-1"]})
        self.assertEqual(params["max_parallel"], 4)
        self.assertEqual(params["rollout_parallel"], 4)

    def test_rollout_parallel_follows_max_parallel_or_can_be_separate(self) -> None:
        self.assertEqual(runner.validate_params({"max_parallel": 8})["rollout_parallel"], 8)
        self.assertEqual(runner.validate_params({"max_parallel": 8, "rollout_parallel": 3})["rollout_parallel"], 3)
        with self.assertRaises(runner.ParamError):
            runner.validate_params({"rollout_parallel": 501})

    def test_max_parallel_limit_is_500(self) -> None:
        self.assertEqual(runner.validate_params({"max_parallel": 500})["max_parallel"], 500)
        with self.assertRaises(runner.ParamError):
            runner.validate_params({"max_parallel": 501})
        with self.assertRaises(runner.ParamError):
            runner.validate_params({"max_parallel": 0})


if __name__ == "__main__":
    unittest.main()
