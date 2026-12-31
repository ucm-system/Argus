"""Kubernetes backend used by swe-bench-service.

The service is the only component holding K8s API credentials. Evaluation
instances run as one Job/Pod each with entry.sh/eval.sh/patch.diff mounted from
a per-instance ConfigMap. Rollout instances run as long-lived Pods in the same
dedicated worker namespace; the Runner asks the service to execute each agent
bash command in that Pod via the Kubernetes exec stream (no Docker in Runner).
"""
from __future__ import annotations

import json
import re
import shlex
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Protocol

from .config import Settings

MANAGED_BY_LABEL = "app.kubernetes.io/managed-by"
MANAGED_BY_VALUE = "swe-bench-service"


class ExecutorError(RuntimeError):
    pass


class JobNotFound(ExecutorError):
    pass


@dataclass
class JobStatus:
    state: str  # pending | running | succeeded | failed
    reason: str = ""
    message: str = ""
    pod_name: str = ""


@dataclass
class RolloutPodSpec:
    rollout_id: str
    rollout_hash: str
    instance_id: str
    instance_hash: str
    image: str
    pod_name: str
    timeout_seconds: int


@dataclass
class RolloutPodStatus:
    state: str  # pending | running | failed | succeeded
    reason: str = ""
    message: str = ""


@dataclass
class InstanceJobSpec:
    evaluation_id: str
    instance_id: str
    instance_hash: str
    evaluation_hash: str
    attempt: int
    image: str
    job_name: str
    configmap_name: str
    timeout_seconds: int
    bundle: dict[str, str] = field(default_factory=dict)


class JobBackend(Protocol):
    def create_instance_job(self, spec: InstanceJobSpec) -> None: ...

    def get_job_status(self, job_name: str) -> JobStatus: ...

    def read_logs(self, job_name: str) -> str: ...

    def cleanup_instance(self, job_name: str | None, configmap_name: str | None) -> None: ...

    def list_managed_job_names(self) -> list[str]: ...

    def list_managed_rollout_pods(self) -> list[dict[str, Any]]: ...


def rewrite_image_ref(image_ref: str, prefix: str) -> str:
    """Apply an internal Harbor/proxy prefix to a dataset image reference.

    Example: prefix ``harbor.example.com/dockerhub-proxy/`` turns
    ``swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest`` into
    ``harbor.example.com/dockerhub-proxy/swebench/sweb.eval...:latest``.
    Tags/digests are preserved; the mapping is literal (no Docker Hub API call).
    """
    image = image_ref.strip()
    if not image:
        raise ExecutorError("empty image reference")
    prefix = prefix.strip().strip("/")
    if not prefix:
        return image
    if image.startswith(prefix + "/"):
        return image
    return prefix + "/" + image.lstrip("/")


def managed_labels(evaluation_id_hash: str, instance_hash: str, attempt: int) -> dict[str, str]:
    return {
        MANAGED_BY_LABEL: MANAGED_BY_VALUE,
        "swebench.io/evaluation": evaluation_id_hash,
        "swebench.io/instance-hash": instance_hash,
        "swebench.io/try": str(attempt),
    }


def render_configmap_body(
    *,
    name: str,
    namespace: str,
    evaluation_id: str,
    instance_id: str,
    bundle: dict[str, str],
    labels: dict[str, str],
    attempt: int,
) -> dict[str, Any]:
    return {
        "apiVersion": "v1",
        "kind": "ConfigMap",
        "metadata": {
            "name": name,
            "namespace": namespace,
            "labels": dict(labels),
            "annotations": {
                "swebench.io/evaluation-id": evaluation_id,
                "swebench.io/instance-id": instance_id,
                "swebench.io/try": str(attempt),
            },
        },
        "data": bundle,
    }


def render_job_body(spec: InstanceJobSpec, settings: Settings) -> dict[str, Any]:
    labels = managed_labels(spec.evaluation_hash, spec.instance_hash, spec.attempt)
    requests, limits = settings.worker_resources()
    container: dict[str, Any] = {
        "name": "evaluator",
        "image": rewrite_image_ref(spec.image, settings.image_prefix),
        "imagePullPolicy": settings.image_pull_policy,
        "command": ["/bin/bash", "/swe/entry.sh"],
        "workingDir": "/testbed",
        "env": [{"name": "SWE_TEST_TIMEOUT", "value": str(spec.timeout_seconds)}],
        "resources": {"requests": requests, "limits": limits},
        "volumeMounts": [{"name": "bundle", "mountPath": "/swe", "readOnly": True}],
    }
    pod_spec: dict[str, Any] = {
        "restartPolicy": "Never",
        "automountServiceAccountToken": False,
        "enableServiceLinks": False,
        "terminationGracePeriodSeconds": 10,
        "containers": [container],
        "volumes": [{"name": "bundle", "configMap": {"name": spec.configmap_name}}],
        "securityContext": {"seccompProfile": {"type": settings.worker_seccomp_profile}},
    }
    if settings.image_pull_secrets:
        pod_spec["imagePullSecrets"] = [{"name": n} for n in settings.image_pull_secrets]
    if settings.worker_node_selector:
        pod_spec["nodeSelector"] = dict(settings.worker_node_selector)
    if settings.worker_runtime_class:
        pod_spec["runtimeClassName"] = settings.worker_runtime_class
    if settings.worker_tolerations_json:
        pod_spec["tolerations"] = settings.tolerations()
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": spec.job_name,
            "namespace": settings.namespace,
            "labels": dict(labels),
            "annotations": {
                "swebench.io/evaluation-id": spec.evaluation_id,
                "swebench.io/instance-id": spec.instance_id,
                "swebench.io/try": str(spec.attempt),
            },
        },
        "spec": {
            "backoffLimit": 0,
            "completions": 1,
            "parallelism": 1,
            "activeDeadlineSeconds": spec.timeout_seconds + settings.timeout_grace_seconds,
            "template": {
                "metadata": {"labels": dict(labels)},
                "spec": pod_spec,
            },
        },
    }


def render_rollout_pod_body(spec: RolloutPodSpec, settings: Settings) -> dict[str, Any]:
    """Render a long-lived per-instance rollout Pod (no SA token, no Docker)."""
    labels = {
        MANAGED_BY_LABEL: MANAGED_BY_VALUE,
        "swebench.io/role": "rollout",
        "swebench.io/rollout": spec.rollout_hash,
        "swebench.io/instance-hash": spec.instance_hash,
    }
    requests, limits = settings.worker_resources()
    container: dict[str, Any] = {
        "name": "instance",
        "image": spec.image,
        "imagePullPolicy": settings.image_pull_policy,
        # Keep the instance container alive; the Runner drives bash commands
        # through the service's K8s exec endpoint.
        "command": ["/bin/bash", "-lc", "sleep infinity"],
        "workingDir": "/testbed",
        # Issue #13: rollout Pods have no external internet access. Make pip/uv
        # fail fast with a clear offline error instead of hanging until command timeout.
        "env": [
            {"name": "PIP_NO_INDEX", "value": "1"},
            {"name": "PIP_DISABLE_PIP_VERSION_CHECK", "value": "1"},
            {"name": "PIP_TIMEOUT", "value": "3"},
            {"name": "PIP_RETRIES", "value": "0"},
            {"name": "UV_OFFLINE", "value": "1"},
        ],
        "resources": {"requests": requests, "limits": limits},
    }
    pod_spec: dict[str, Any] = {
        "restartPolicy": "Never",
        "automountServiceAccountToken": False,
        "enableServiceLinks": False,
        "terminationGracePeriodSeconds": 10,
        "containers": [container],
        "securityContext": {"seccompProfile": {"type": settings.worker_seccomp_profile}},
    }
    if settings.image_pull_secrets:
        pod_spec["imagePullSecrets"] = [{"name": n} for n in settings.image_pull_secrets]
    if settings.worker_node_selector:
        pod_spec["nodeSelector"] = dict(settings.worker_node_selector)
    if settings.worker_runtime_class:
        pod_spec["runtimeClassName"] = settings.worker_runtime_class
    if settings.worker_tolerations_json:
        pod_spec["tolerations"] = settings.tolerations()
    return {
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": spec.pod_name,
            "namespace": settings.namespace,
            "labels": labels,
            "annotations": {
                "swebench.io/rollout-id": spec.rollout_id,
                "swebench.io/instance-id": spec.instance_id,
            },
        },
        "spec": pod_spec,
    }


class KubernetesJobBackend:
    def __init__(self, settings: Settings):
        self.settings = settings
        # #431: kubernetes-client ApiClient/websocket state is not safe to share
        # across threads. Each service worker/request thread gets its own
        # CoreV1Api/BatchV1Api; websocket exec clients are dropped after use.
        self._local = threading.local()
        self._init_lock = threading.Lock()
        self._client_module = None
        self._api_exception = None

    def _ensure_modules(self):
        if self._client_module is not None:
            return
        with self._init_lock:
            if self._client_module is not None:
                return
            try:
                from kubernetes import client, config as k8s_config
                from kubernetes.client.exceptions import ApiException
            except Exception as exc:  # noqa: BLE001
                raise ExecutorError(f"kubernetes Python client 不可用：{exc}") from exc
            try:
                import os

                if os.environ.get("KUBERNETES_SERVICE_HOST"):
                    k8s_config.load_incluster_config()
                else:
                    k8s_config.load_kube_config(config_file=self.settings.kubeconfig or None)
            except Exception as exc:  # noqa: BLE001
                raise ExecutorError(f"无法加载 Kubernetes 配置：{exc}") from exc
            self._client_module = client
            self._api_exception = ApiException

    def _apis(self):
        self._ensure_modules()
        core = getattr(self._local, "core", None)
        batch = getattr(self._local, "batch", None)
        if core is None or batch is None:
            core = self._client_module.CoreV1Api()
            batch = self._client_module.BatchV1Api()
            self._local.core = core
            self._local.batch = batch
        return core, batch

    def _discard_local_apis(self) -> None:
        # Drop the per-thread client after a websocket exec/error so the next
        # REST call on this thread starts from clean connection state (#431).
        self._local.core = None
        self._local.batch = None

    def _is_not_found(self, exc: Exception) -> bool:
        return getattr(exc, "status", None) == 404

    def _is_conflict(self, exc: Exception) -> bool:
        return getattr(exc, "status", None) == 409

    def _upsert_configmap(self, spec: InstanceJobSpec) -> None:
        core, _ = self._apis()
        labels = managed_labels(spec.evaluation_hash, spec.instance_hash, spec.attempt)
        body = render_configmap_body(
            name=spec.configmap_name,
            namespace=self.settings.namespace,
            evaluation_id=spec.evaluation_id,
            instance_id=spec.instance_id,
            bundle=spec.bundle,
            labels=labels,
            attempt=spec.attempt,
        )
        try:
            core.create_namespaced_config_map(self.settings.namespace, body)
            return
        except self._api_exception as exc:
            if not self._is_conflict(exc):
                self._discard_local_apis()
                raise ExecutorError(f"创建 ConfigMap 失败：{exc}") from exc
        try:
            existing = core.read_namespaced_config_map(spec.configmap_name, self.settings.namespace)
            body["metadata"]["resourceVersion"] = existing.metadata.resource_version
            core.replace_namespaced_config_map(spec.configmap_name, self.settings.namespace, body)
        except Exception as exc:  # noqa: BLE001
            self._discard_local_apis()
            raise ExecutorError(f"更新 ConfigMap 失败：{exc}") from exc

    def create_instance_job(self, spec: InstanceJobSpec) -> None:
        _, batch = self._apis()
        self._upsert_configmap(spec)
        body = render_job_body(spec, self.settings)
        try:
            batch.create_namespaced_job(self.settings.namespace, body)
        except self._api_exception as exc:
            if self._is_conflict(exc):
                return  # deterministic job name: idempotent retry/reconcile
            self._discard_local_apis()
            raise ExecutorError(f"创建 Job 失败：{exc}") from exc

    def _pod_reason(self, core, pods: list[Any]) -> str:
        for pod in pods:
            status = pod.status
            if status is None:
                continue
            if status.reason in {"Evicted", "NodeLost", "Shutdown"}:
                return status.reason
            for condition in status.conditions or []:
                if condition.type == "PodScheduled" and condition.status == "False" and condition.reason:
                    return f"Unschedulable:{condition.reason}"
            for cs in status.container_statuses or []:
                state = cs.state
                if state and state.terminated:
                    if state.terminated.reason == "OOMKilled":
                        return "OOMKilled"
                    if state.terminated.reason and state.terminated.reason not in {"Completed", "Error"}:
                        return state.terminated.reason
                if state and state.waiting and state.waiting.reason:
                    if state.waiting.reason in {
                        "ErrImagePull",
                        "ImagePullBackOff",
                        "InvalidImageName",
                        "ErrImageNeverPull",
                    }:
                        return "ImagePullFailed"
                    return state.waiting.reason
                last = cs.last_state
                if last and last.terminated and last.terminated.reason == "OOMKilled":
                    return "OOMKilled"
        return ""

    def get_job_status(self, job_name: str) -> JobStatus:
        core, batch = self._apis()
        try:
            # RBAC grants get on jobs (not jobs/status); the main resource
            # includes .status and works on real clusters without extra
            # subresource permission.
            job = batch.read_namespaced_job(job_name, self.settings.namespace)
        except self._api_exception as exc:
            if self._is_not_found(exc):
                raise JobNotFound(job_name) from exc
            self._discard_local_apis()
            raise ExecutorError(f"读取 Job 失败：{exc}") from exc
        try:
            pods = core.list_namespaced_pod(
                self.settings.namespace, label_selector=f"job-name={job_name}"
            ).items
        except Exception:  # noqa: BLE001
            pods = []
        pod_name = pods[0].metadata.name if pods else ""
        pod_reason = self._pod_reason(core, pods)
        status = job.status
        conditions = {c.type: c for c in (status.conditions or [])} if status else {}
        complete = conditions.get("Complete")
        failed = conditions.get("Failed")
        if complete and complete.status == "True":
            return JobStatus("succeeded", "Complete", complete.message or "", pod_name)
        if failed and failed.status == "True":
            reason = failed.reason or pod_reason or "JobFailed"
            if failed.reason == "DeadlineExceeded" and pod_reason:
                # A Pod that never got to run (image pull / scheduling fault) is
                # infrastructure, not a test-time timeout. Pod was actively
                # running when the Job deadline hit -> keep DeadlineExceeded.
                if pod_reason == "ImagePullFailed" or pod_reason.startswith("Unschedulable"):
                    reason = pod_reason
            if reason == "BackoffLimitExceeded" and pod_reason:
                reason = pod_reason
            return JobStatus("failed", reason, failed.message or "", pod_name)
        if status and (status.active or status.start_time):
            return JobStatus("running", "", "", pod_name)
        return JobStatus("pending", "", "", pod_name)

    def read_logs(self, job_name: str) -> str:
        core, _ = self._apis()
        try:
            pods = core.list_namespaced_pod(
                self.settings.namespace, label_selector=f"job-name={job_name}"
            ).items
        except Exception as exc:  # noqa: BLE001
            self._discard_local_apis()
            raise ExecutorError(f"列出实例 Pod 失败：{exc}") from exc
        chunks: list[str] = []
        for pod in pods:
            try:
                text = core.read_namespaced_pod_log(
                    pod.metadata.name, self.settings.namespace, container="evaluator"
                )
                if text:
                    chunks.append(text if isinstance(text, str) else text.decode("utf-8", "replace"))
            except self._api_exception as exc:
                if self._is_not_found(exc):
                    continue
                self._discard_local_apis()
                raise ExecutorError(f"读取 Pod 日志失败：{exc}") from exc
        return "\n".join(chunks)

    def cleanup_instance(self, job_name: str | None, configmap_name: str | None) -> None:
        core, batch = self._apis()
        if job_name:
            try:
                batch.delete_namespaced_job(
                    job_name, self.settings.namespace, propagation_policy="Background"
                )
            except self._api_exception as exc:
                if not self._is_not_found(exc):
                    raise ExecutorError(f"删除 Job 失败：{exc}") from exc
        if configmap_name:
            try:
                core.delete_namespaced_config_map(configmap_name, self.settings.namespace)
            except self._api_exception as exc:
                if not self._is_not_found(exc):
                    raise ExecutorError(f"删除 ConfigMap 失败：{exc}") from exc

    def list_managed_job_names(self) -> list[str]:
        _, batch = self._apis()
        try:
            jobs = batch.list_namespaced_job(
                self.settings.namespace,
                label_selector=f"{MANAGED_BY_LABEL}={MANAGED_BY_VALUE}",
            ).items
        except Exception as exc:  # noqa: BLE001
            self._discard_local_apis()
            raise ExecutorError(f"列出托管 Job 失败：{exc}") from exc
        return [j.metadata.name for j in jobs if j.metadata and j.metadata.name]

    def list_managed_rollout_pods(self) -> list[dict[str, Any]]:
        """List rollout Pods owned by this service (label selector) for GC (#425)."""
        core, _ = self._apis()
        selector = f"{MANAGED_BY_LABEL}={MANAGED_BY_VALUE},swebench.io/role=rollout"
        try:
            pods = core.list_namespaced_pod(self.settings.namespace, label_selector=selector).items
        except Exception as exc:  # noqa: BLE001
            self._discard_local_apis()
            raise ExecutorError(f"列出 rollout Pod 失败：{exc}") from exc
        result: list[dict[str, Any]] = []
        for pod in pods:
            meta = getattr(pod, "metadata", None)
            name = getattr(meta, "name", None) if meta is not None else None
            if not name:
                continue
            ts = getattr(meta, "creation_timestamp", None)
            try:
                created = float(ts.timestamp()) if ts is not None else 0.0
            except Exception:  # noqa: BLE001
                created = 0.0
            result.append({"name": name, "created_at": created})
        return result

    # ----------------------------------------------------------- rollout Pods
    def create_rollout_pod(self, spec: RolloutPodSpec) -> None:
        core, _ = self._apis()
        body = render_rollout_pod_body(spec, self.settings)
        try:
            core.create_namespaced_pod(self.settings.namespace, body)
        except self._api_exception as exc:
            if self._is_conflict(exc):
                return  # deterministic pod name: idempotent create
            self._discard_local_apis()
            raise ExecutorError(f"创建 rollout Pod 失败：{exc}") from exc

    def get_rollout_pod_status(self, pod_name: str) -> RolloutPodStatus:
        core, _ = self._apis()
        try:
            pod = core.read_namespaced_pod(pod_name, self.settings.namespace)
        except self._api_exception as exc:
            if self._is_not_found(exc):
                raise JobNotFound(pod_name) from exc
            self._discard_local_apis()
            raise ExecutorError(f"读取 rollout Pod 失败：{exc}") from exc
        status = pod.status
        if status is None:
            return RolloutPodStatus("pending")
        phase = status.phase or "Pending"
        if phase == "Running":
            return RolloutPodStatus("running")
        if phase == "Succeeded":
            return RolloutPodStatus("succeeded")
        if phase == "Failed":
            reason = status.reason or "PodFailed"
            return RolloutPodStatus("failed", reason, status.message or "")
        for cs in status.container_statuses or []:
            state = cs.state
            if state and state.waiting and state.waiting.reason:
                waiting = state.waiting.reason
                if waiting in {"ErrImagePull", "ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull"}:
                    return RolloutPodStatus("failed", "ImagePullFailed", state.waiting.message or "")
                return RolloutPodStatus("pending", waiting, state.waiting.message or "")
        return RolloutPodStatus("pending")

    def exec_rollout_command(self, pod_name: str, command: str, cwd: str, timeout_seconds: int) -> dict[str, Any]:
        core, _ = self._apis()
        try:
            from kubernetes.stream import stream
        except Exception as exc:  # noqa: BLE001
            raise ExecutorError(f"kubernetes exec stream 不可用：{exc}") from exc
        script = (
            f"cd {shlex.quote(cwd)} || exit 97\n"
            f"{command}\n"
            "__swe_rc=$?\n"
            "printf '\\n__SWE_EXIT_CODE__:%s\\n' \"$__swe_rc\"\n"
            "exit \"$__swe_rc\"\n"
        )
        stdout_parts: list[str] = []
        stderr_parts: list[str] = []
        deadline = time.monotonic() + max(1, int(timeout_seconds))
        resp = None
        try:
            resp = stream(
                core.connect_get_namespaced_pod_exec,
                pod_name,
                self.settings.namespace,
                command=["/bin/bash", "-lc", script],
                stderr=True,
                stdin=False,
                stdout=True,
                tty=False,
                _preload_content=False,
            )
            timed_out = False
            while resp.is_open():
                if time.monotonic() >= deadline:
                    timed_out = True
                    break
                resp.update(timeout=0.25)
                if resp.peek_stdout():
                    stdout_parts.append(resp.read_stdout())
                if resp.peek_stderr():
                    stderr_parts.append(resp.read_stderr())
            if not timed_out:
                if resp.peek_stdout():
                    stdout_parts.append(resp.read_stdout())
                if resp.peek_stderr():
                    stderr_parts.append(resp.read_stderr())
        except self._api_exception as exc:
            raise ExecutorError(f"rollout Pod exec 失败：{exc}") from exc
        except Exception as exc:  # noqa: BLE001
            raise ExecutorError(f"rollout Pod exec 失败：{exc}") from exc
        finally:
            if resp is not None:
                try:
                    resp.close()
                except Exception:  # noqa: BLE001
                    pass
            self._discard_local_apis()
        stdout = "".join(stdout_parts)
        stderr = "".join(stderr_parts)
        if timed_out:
            return {
                "output": stdout + ("\n" + stderr if stderr else ""),
                "stdout": stdout,
                "stderr": stderr,
                "returncode": 124,
                "exception_info": f"命令超时（>{timeout_seconds}s）",
            }
        marker = re.search(r"\n?__SWE_EXIT_CODE__:(-?\d+)\s*$", stdout)
        returncode = int(marker.group(1)) if marker else -1
        if marker:
            stdout = stdout[: marker.start()]
        output = stdout + ("\n" + stderr if stderr else "")
        return {
            "output": output,
            "stdout": stdout,
            "stderr": stderr,
            "returncode": returncode,
            "exception_info": "" if marker else "未取得命令退出码",
        }

    def delete_rollout_pod(self, pod_name: str) -> None:
        core, _ = self._apis()
        try:
            core.delete_namespaced_pod(pod_name, self.settings.namespace, grace_period_seconds=0)
        except self._api_exception as exc:
            if not self._is_not_found(exc):
                self._discard_local_apis()
                raise ExecutorError(f"删除 rollout Pod 失败：{exc}") from exc
        finally:
            self._discard_local_apis()
