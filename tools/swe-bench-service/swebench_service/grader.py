"""Thin adapter around the pinned upstream SWE-bench harness.

No grading logic is reimplemented here. The service uses the upstream TestSpec,
log parsers, ``get_eval_report`` and ``classify_logs`` so results stay comparable
with the official Docker harness.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Any


class HarnessUnavailable(RuntimeError):
    """swebench is not importable in this process."""


class Grader:
    def __init__(self) -> None:
        harness_path = os.environ.get("SWEBENCH_HARNESS_PATH", "").strip()
        if harness_path and harness_path not in sys.path:
            sys.path.insert(0, harness_path)
        try:
            from swebench.harness import grading, infra_failure, utils
        except Exception as exc:  # noqa: BLE001
            raise HarnessUnavailable(
                "无法导入上游 swebench.harness；请在镜像中安装固定 commit 的 swebench，"
                "或在开发环境设置 PYTHONPATH/SWEBENCH_HARNESS_PATH。"
                f" 原因：{exc}"
            ) from exc
        self._utils = utils
        self._grading = grading
        self._infra_failure = infra_failure

    def make_test_spec(self, instance: dict[str, Any]):
        return self._utils.make_test_spec(instance)

    def eval_script(self, instance: dict[str, Any]) -> str:
        """Same transformation as upstream run_instance: capture test exit code."""
        return self.make_test_spec(instance).eval_script

    def grade(self, instance: dict[str, Any], prediction: dict[str, Any], log_path: str | Path) -> dict[str, Any]:
        spec = self.make_test_spec(instance)
        report = self._grading.get_eval_report(
            test_spec=spec,
            prediction=prediction,
            test_log_path=str(log_path),
            include_tests_status=True,
        )
        return report[instance["instance_id"]]

    def classify(self, log_path: str | Path) -> tuple[str, str] | None:
        path = Path(log_path)
        if not path.is_file():
            return None
        try:
            return self._infra_failure.classify_logs(path)
        except Exception:  # noqa: BLE001 - classification is advisory
            return None

    @property
    def tier_environment(self) -> str:
        return self._infra_failure.TIER_ENVIRONMENT

