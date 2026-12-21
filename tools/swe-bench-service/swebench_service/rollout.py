"""K8s Pod-backed rollout sessions for the single swe-bench-agent Runner.

The Runner never runs Docker or holds K8s credentials. It asks this service to
create one Pod with the instance's prebuilt SWE-bench image, then executes each
mini-swe-agent bash tool call via ``POST /v1/rollout-sessions/{id}/exec``.
The service uses namespace-scoped pods/exec and deletes the Pod on close.
"""
from __future__ import annotations

import hashlib
import re
import time
from typing import Any, Callable

from .errors import bad_request, not_found
from .k8s_executor import (
    ExecutorError,
    JobNotFound,
    RolloutPodSpec,
    RolloutPodStatus,
    rewrite_image_ref,
)

ROLLOUT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")


class RolloutManager:
    def __init__(self, settings: Any, dataset: Any, backend: Any, clock: Callable[[], float] = time.time):
        self.settings = settings
        self.dataset = dataset
        self.backend = backend
        self._clock = clock

    @staticmethod
    def _hash(text: str, length: int) -> str:
        return hashlib.sha256(text.encode("utf-8")).hexdigest()[:length]

    @classmethod
    def pod_name(cls, rollout_id: str) -> str:
        return "swe-rollout-" + cls._hash(rollout_id, 16)

    @staticmethod
    def _validate_rollout_id(value: Any) -> str:
        if not isinstance(value, str) or not ROLLOUT_ID_RE.match(value):
            raise bad_request("rollout_id 必须是 1..128 位字母数字/._:- 且以字母或数字开头", "INVALID_ROLLOUT_ID")
        return value

    def _view(self, rollout_id: str, instance_id: str, status: RolloutPodStatus) -> dict[str, Any]:
        return {
            "rollout_id": rollout_id,
            "instance_id": instance_id,
            "pod_name": self.pod_name(rollout_id),
            "phase": status.state,
            "reason": status.reason,
            "message": status.message,
            "updated_at": self._clock(),
        }

    def create(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise bad_request("请求体必须是 JSON 对象", "INVALID_REQUEST")
        allowed = {"rollout_id", "instance_id", "image_prefix"}
        unknown = sorted(set(payload) - allowed)
        if unknown:
            raise bad_request(f"未声明字段：{', '.join(unknown)}", "UNKNOWN_FIELDS")
        rollout_id = self._validate_rollout_id(payload.get("rollout_id"))
        instance_id = payload.get("instance_id")
        if not isinstance(instance_id, str) or not instance_id.strip():
            raise bad_request("instance_id 必须是非空字符串", "INVALID_INSTANCE_ID")
        instance_id = instance_id.strip()
        instance = self.dataset.get(instance_id)
        if instance is None:
            raise bad_request(f"实例不存在于固定数据集：{instance_id}", "INSTANCE_NOT_FOUND", {"instance_id": instance_id})
        image = instance.get("image") or instance.get("image_name") or instance.get("docker_image")
        if not isinstance(image, str) or not image.strip():
            raise bad_request(f"实例 {instance_id} 缺少 image", "INSTANCE_IMAGE_NOT_AVAILABLE")
        prefix = payload.get("image_prefix")
        if prefix is not None and not isinstance(prefix, str):
            raise bad_request("image_prefix 必须是字符串", "INVALID_IMAGE_PREFIX")
        effective_prefix = self.settings.image_prefix if prefix is None else prefix
        try:
            final_image = rewrite_image_ref(image, effective_prefix)
        except ExecutorError as exc:
            raise bad_request(str(exc), "INVALID_IMAGE_PREFIX") from exc
        rollout_hash = self._hash(rollout_id, 16)
        instance_hash = self._hash(instance_id, 12)
        pod_name = self.pod_name(rollout_id)
        spec = RolloutPodSpec(
            rollout_id=rollout_id,
            rollout_hash=rollout_hash,
            instance_id=instance_id,
            instance_hash=instance_hash,
            image=final_image,
            pod_name=pod_name,
            timeout_seconds=int(self.settings.max_timeout_seconds),
        )
        try:
            self.backend.create_rollout_pod(spec)
            status = self.backend.get_rollout_pod_status(pod_name)
        except JobNotFound:
            status = RolloutPodStatus("pending", "", "")
        except ExecutorError as exc:
            raise bad_request(str(exc), "ROLLOUT_CREATE_FAILED") from exc
        return self._view(rollout_id, instance_id, status)

    def get(self, rollout_id: str) -> dict[str, Any]:
        rollout_id = self._validate_rollout_id(rollout_id)
        pod_name = self.pod_name(rollout_id)
        try:
            status = self.backend.get_rollout_pod_status(pod_name)
        except JobNotFound as exc:
            raise not_found(f"rollout session 不存在：{rollout_id}", "ROLLOUT_NOT_FOUND") from exc
        except ExecutorError as exc:
            raise bad_request(str(exc), "ROLLOUT_STATUS_FAILED") from exc
        return self._view(rollout_id, "", status)

    def exec(self, rollout_id: str, payload: Any) -> dict[str, Any]:
        rollout_id = self._validate_rollout_id(rollout_id)
        if not isinstance(payload, dict):
            raise bad_request("请求体必须是 JSON 对象", "INVALID_REQUEST")
        allowed = {"command", "cwd", "timeout_seconds"}
        unknown = sorted(set(payload) - allowed)
        if unknown:
            raise bad_request(f"未声明字段：{', '.join(unknown)}", "UNKNOWN_FIELDS")
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip():
            raise bad_request("command 必须是非空字符串", "INVALID_COMMAND")
        if len(command.encode("utf-8")) > 256 * 1024:
            raise bad_request("command 超过 256 KiB", "COMMAND_TOO_LARGE")
        cwd = payload.get("cwd") or "/testbed"
        if not isinstance(cwd, str) or not (cwd == "/testbed" or cwd.startswith("/testbed/")):
            raise bad_request("cwd 必须是 /testbed 或其子目录", "INVALID_CWD")
        timeout = payload.get("timeout_seconds", 300)
        if isinstance(timeout, bool) or not isinstance(timeout, int) or timeout < 1 or timeout > self.settings.max_timeout_seconds:
            raise bad_request(f"timeout_seconds 必须在 1..{self.settings.max_timeout_seconds} 内", "INVALID_TIMEOUT")
        pod_name = self.pod_name(rollout_id)
        try:
            result = self.backend.exec_rollout_command(pod_name, command, cwd, timeout)
        except JobNotFound as exc:
            raise not_found(f"rollout session 不存在：{rollout_id}", "ROLLOUT_NOT_FOUND") from exc
        except ExecutorError as exc:
            raise bad_request(str(exc), "ROLLOUT_EXEC_FAILED") from exc
        if not isinstance(result, dict):
            raise bad_request("exec 返回格式错误", "ROLLOUT_EXEC_FAILED")
        return {
            "rollout_id": rollout_id,
            "output": str(result.get("output") or ""),
            "stdout": str(result.get("stdout") or ""),
            "stderr": str(result.get("stderr") or ""),
            "returncode": result.get("returncode", -1),
            "exception_info": str(result.get("exception_info") or ""),
        }

    def delete(self, rollout_id: str) -> dict[str, Any]:
        rollout_id = self._validate_rollout_id(rollout_id)
        pod_name = self.pod_name(rollout_id)
        try:
            self.backend.delete_rollout_pod(pod_name)
        except ExecutorError as exc:
            raise bad_request(str(exc), "ROLLOUT_DELETE_FAILED") from exc
        return {"rollout_id": rollout_id, "deleted": True}

