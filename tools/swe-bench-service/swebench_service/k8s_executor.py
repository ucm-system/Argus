"""Kubernetes Job backend used by swe-bench-service.

The service is the only component holding K8s API credentials. Each SWE-bench
instance becomes one Job (and therefore one Pod) in a dedicated namespace.
No ``pods/exec`` is used: entry.sh, eval.sh and patch.diff are mounted from a
per-instance ConfigMap.
"""
from __future__ import annotations

import json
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


class KubernetesJobBackend:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._core = None
        self._batch = None

    def _apis(self):
        if self._core is not None and self._batch is not None:
            return self._core, self._batch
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
        self._api_exception = ApiException
        self._core = client.CoreV1Api()
        self._batch = client.BatchV1Api()
        return self._core, self._batch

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
                raise ExecutorError(f"创建 ConfigMap 失败：{exc}") from exc
        try:
            existing = core.read_namespaced_config_map(spec.configmap_name, self.settings.namespace)
            body["metadata"]["resourceVersion"] = existing.metadata.resource_version
            core.replace_namespaced_config_map(spec.configmap_name, self.settings.namespace, body)
        except Exception as exc:  # noqa: BLE001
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
            job = batch.read_namespaced_job_status(job_name, self.settings.namespace)
        except self._api_exception as exc:
            if self._is_not_found(exc):
                raise JobNotFound(job_name) from exc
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
            raise ExecutorError(f"列出托管 Job 失败：{exc}") from exc
        return [j.metadata.name for j in jobs if j.metadata and j.metadata.name]
