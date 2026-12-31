"""mini-swe-agent environment that executes commands in a K8s Pod via swe-bench-service.

No Docker CLI/daemon and no K8s credentials are needed in the Runner process.
The service creates the per-instance Pod and runs each bash command through its
namespace-scoped pods/exec endpoint.
"""
from __future__ import annotations

import hashlib
import platform
import re
import threading
import time
from types import SimpleNamespace
from typing import Any

from minisweagent.exceptions import LimitsExceeded, Submitted
from minisweagent.utils.serialize import recursive_merge

import evaluation


def make_rollout_id(context: dict[str, Any], instance_id: str) -> str:
    raw = f"{context['task_id']}:{context['attempt_no']}:{context['runner_seq']}:{instance_id}"
    cleaned = re.sub(r"[^A-Za-z0-9._:-]+", "-", raw).lstrip("._:-") or "local"
    if len(cleaned) > 128:
        cleaned = cleaned[:119] + "-" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
    return cleaned


class K8sServiceEnvironment:
    """mini-swe environment backed by a swe-bench-service rollout Pod."""

    def __init__(
        self,
        *,
        service_url: str,
        token: str,
        rollout_id: str,
        instance_id: str,
        image_prefix: str = "",
        cwd: str = "/testbed",
        timeout: int = 300,
        request_timeout: int = 30,
        cancel_event: threading.Event | None = None,
        instance_timeout_seconds: int = 1800,
        max_consecutive_stalls: int = 5,
    ):
        self.rollout_id = rollout_id
        self.instance_id = instance_id
        self._client = evaluation.ServiceClient(service_url, token, request_timeout)
        self.config = SimpleNamespace(cwd=cwd, timeout=timeout, rollout_id=rollout_id, instance_id=instance_id)
        self.pod_name = ""
        self._cancel_event = cancel_event
        self._instance_timeout_seconds = max(0, int(instance_timeout_seconds))
        self._max_consecutive_stalls = max(1, int(max_consecutive_stalls))
        self._started_monotonic = time.monotonic()
        self._consecutive_stalls = 0
        self._last_failed_cmd = ""
        self._closed = False
        self._close_lock = threading.Lock()
        payload: dict[str, Any] = {"rollout_id": rollout_id, "instance_id": instance_id}
        if image_prefix:
            payload["image_prefix"] = image_prefix
        try:
            view = self._client.create_rollout(payload)
            self.pod_name = str(view.get("pod_name") or "")
            self._wait_running(view)
        except Exception:
            self.close()
            raise

    def _wait_running(self, view: dict[str, Any]) -> None:
        deadline = time.monotonic() + max(300.0, float(self.config.timeout))
        while True:
            if self._cancel_event is not None and self._cancel_event.is_set():
                raise RuntimeError("收到取消信号，停止等待 rollout Pod 启动")
            phase = str(view.get("phase") or "")
            if phase == "running":
                return
            if phase in {"failed", "succeeded"}:
                raise RuntimeError(f"rollout Pod {self.pod_name} 启动失败：phase={phase} reason={view.get('reason')} message={view.get('message')}")
            if time.monotonic() >= deadline:
                raise RuntimeError(f"等待 rollout Pod {self.pod_name} running 超时")
            time.sleep(0.5)
            view = self._client.get_rollout(self.rollout_id)

    def execute(self, action: dict, cwd: str = "", *, timeout: int | None = None) -> dict[str, Any]:
        if self._cancel_event is not None and self._cancel_event.is_set():
            raise LimitsExceeded({"role": "exit", "content": "Task canceled", "extra": {"exit_status": "Canceled"}})
        if self._instance_timeout_seconds > 0:
            elapsed = time.monotonic() - self._started_monotonic
            if elapsed >= self._instance_timeout_seconds:
                raise LimitsExceeded({
                    "role": "exit",
                    "content": f"Instance rollout exceeded time budget ({self._instance_timeout_seconds}s)",
                    "extra": {"exit_status": "LimitsExceeded"},
                })
        command = str(action.get("command", ""))
        payload = {
            "command": command,
            "cwd": cwd or self.config.cwd,
            "timeout_seconds": int(timeout or self.config.timeout),
        }
        try:
            result = self._client.exec_rollout(self.rollout_id, payload)
            output = {
                "output": str(result.get("output") or ""),
                "returncode": int(result.get("returncode", -1)),
                "exception_info": str(result.get("exception_info") or ""),
            }
        except Exception as exc:  # noqa: BLE001
            output = {
                "output": "",
                "returncode": -1,
                "exception_info": f"K8s rollout exec 失败：{type(exc).__name__}: {exc}",
                "extra": {"exception_type": type(exc).__name__, "exception": str(exc)},
            }
        self._check_finished(output)
        self._check_stall(command, output)
        return output

    def _check_stall(self, command: str, output: dict[str, Any]) -> None:
        rc = output.get("returncode", 0)
        exc_info = str(output.get("exception_info") or "").lower()
        normalized_cmd = command.strip()
        is_timeout = rc == 124 or "timed out" in exc_info or "timeout" in exc_info
        is_repeat_fail = bool(normalized_cmd) and rc != 0 and normalized_cmd == self._last_failed_cmd
        if is_timeout or is_repeat_fail:
            self._consecutive_stalls += 1
            notice = (
                "\n[Environment Notice] This container is OFFLINE (no internet access). "
                "Do NOT run pip install/download or repeat a timed-out/failing command. "
                "Use pre-installed tools in /testbed instead."
            )
            output["output"] = str(output.get("output") or "") + notice
        else:
            self._consecutive_stalls = 0
        self._last_failed_cmd = normalized_cmd if rc != 0 else ""
        if self._consecutive_stalls >= self._max_consecutive_stalls:
            raise LimitsExceeded({
                "role": "exit",
                "content": (
                    f"Aborted instance after {self._consecutive_stalls} consecutive timed-out or "
                    "repeated failing commands without progress."
                ),
                "extra": {"exit_status": "LimitsExceeded"},
            })

    def _check_finished(self, output: dict[str, Any]) -> None:
        lines = output.get("output", "").lstrip().splitlines(keepends=True)
        if lines and lines[0].strip() == "COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT" and output.get("returncode") == 0:
            submission = "".join(lines[1:])
            raise Submitted(
                {
                    "role": "exit",
                    "content": submission,
                    "extra": {"exit_status": "Submitted", "submission": submission},
                }
            )

    def get_template_vars(self, **kwargs) -> dict[str, Any]:
        base = {
            "cwd": self.config.cwd,
            "timeout": self.config.timeout,
            "env": {},
            "rollout_id": self.rollout_id,
            "instance_id": self.instance_id,
        }
        return recursive_merge(base, platform.uname()._asdict(), kwargs)

    def serialize(self) -> dict[str, Any]:
        return {
            "info": {
                "config": {
                    "environment": {
                        "cwd": self.config.cwd,
                        "timeout": self.config.timeout,
                        "rollout_id": self.rollout_id,
                        "instance_id": self.instance_id,
                    },
                    "environment_type": f"{self.__class__.__module__}.{self.__class__.__name__}",
                }
            }
        }

    def close(self) -> None:
        with self._close_lock:
            if self._closed or not getattr(self, "rollout_id", ""):
                return
            self._closed = True
        try:
            self._client.delete_rollout(self.rollout_id)
        except Exception:  # noqa: BLE001
            pass

