"""Environment-driven configuration for swe-bench-service."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path


class ConfigError(ValueError):
    """Raised when service configuration is invalid."""


def _env(name: str, default: str = "") -> str:
    value = os.environ.get(name)
    return default if value is None else value.strip()


def _env_int(name: str, default: int, minimum: int | None = None, maximum: int | None = None) -> int:
    raw = _env(name, str(default))
    try:
        value = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} 必须是整数，得到 {raw!r}") from exc
    if minimum is not None and value < minimum:
        raise ConfigError(f"{name} 必须 >= {minimum}，得到 {value}")
    if maximum is not None and value > maximum:
        raise ConfigError(f"{name} 必须 <= {maximum}，得到 {value}")
    return value


def _env_float(name: str, default: float, minimum: float | None = None) -> float:
    raw = _env(name, str(default))
    try:
        value = float(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} 必须是数字，得到 {raw!r}") from exc
    if minimum is not None and value < minimum:
        raise ConfigError(f"{name} 必须 >= {minimum}，得到 {value}")
    return value


def _env_bool(name: str, default: bool) -> bool:
    raw = _env(name, "1" if default else "0").lower()
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    raise ConfigError(f"{name} 必须是布尔值（true/false/1/0），得到 {raw!r}")


def _env_list(name: str) -> tuple[str, ...]:
    raw = _env(name)
    return tuple(x.strip() for x in raw.split(",") if x.strip())


def _env_json_dict(name: str) -> dict[str, str]:
    raw = _env(name)
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ConfigError(f"{name} 必须是 JSON 对象：{exc}") from exc
    if not isinstance(value, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in value.items()):
        raise ConfigError(f"{name} 必须是字符串到字符串的 JSON 对象")
    return dict(value)


@dataclass(frozen=True)
class Settings:
    """All knobs are environment variables; see README parameter table."""

    dataset_path: str = "/data/swe-bench-verified.parquet"
    dataset_name: str = "SWE-bench_Verified"
    dataset_revision: str = "78f471bf655a3137b2e8a75af1501690ec009ec3"
    namespace: str = "argus-swe"
    service_token: str = ""
    image_prefix: str = "registry.example.internal/"
    image_pull_policy: str = "IfNotPresent"
    image_pull_secrets: tuple[str, ...] = ()
    data_dir: str = "/var/lib/swebench-service"

    max_concurrent_pods: int = 500
    default_max_parallel: int = 4
    max_parallel_limit: int = 500
    default_timeout_seconds: int = 1800
    max_timeout_seconds: int = 7200
    timeout_grace_seconds: int = 120
    max_instance_retries: int = 1
    job_not_found_grace_seconds: float = 30.0
    reconcile_interval_seconds: float = 2.0
    gc_interval_seconds: float = 60.0

    worker_cpu_request: str = "500m"
    worker_cpu_limit: str = "2"
    worker_memory_request: str = "1Gi"
    worker_memory_limit: str = "4Gi"
    worker_ephemeral_request: str = "5Gi"
    worker_ephemeral_limit: str = "20Gi"
    worker_node_selector: dict[str, str] = field(default_factory=dict)
    worker_runtime_class: str = ""
    worker_tolerations_json: str = ""
    worker_seccomp_profile: str = "RuntimeDefault"

    bundle_max_bytes: int = 900_000
    max_patch_bytes: int = 8 * 1024 * 1024
    background_worker: bool = True
    kubeconfig: str = ""
    health_port: int = 8081
    # 可选：PostgreSQL DSN（postgres://...）；空 = 使用 SQLite（SWEBENCH_DATA_DIR/state.sqlite3）。
    database_url: str = ""

    @classmethod
    def from_env(cls) -> "Settings":
        settings = cls(
            dataset_path=_env("SWEBENCH_DATASET_PATH", cls.dataset_path),
            dataset_name=_env("SWEBENCH_DATASET_NAME", cls.dataset_name),
            dataset_revision=_env("SWEBENCH_DATASET_REVISION", cls.dataset_revision),
            namespace=_env("SWEBENCH_NAMESPACE", cls.namespace),
            service_token=_env("SWEBENCH_SERVICE_TOKEN"),
            image_prefix=(lambda raw: raw.rstrip("/") + "/" if raw else "")(_env("SWEBENCH_IMAGE_PREFIX", cls.image_prefix)),
            image_pull_policy=_env("SWEBENCH_IMAGE_PULL_POLICY", cls.image_pull_policy),
            image_pull_secrets=_env_list("SWEBENCH_IMAGE_PULL_SECRETS"),
            data_dir=_env("SWEBENCH_DATA_DIR", cls.data_dir),
            max_concurrent_pods=_env_int("SWEBENCH_MAX_CONCURRENT_PODS", cls.max_concurrent_pods, 1, 512),
            default_max_parallel=_env_int("SWEBENCH_DEFAULT_MAX_PARALLEL", cls.default_max_parallel, 1, 512),
            max_parallel_limit=_env_int("SWEBENCH_MAX_PARALLEL_LIMIT", cls.max_parallel_limit, 1, 1024),
            default_timeout_seconds=_env_int("SWEBENCH_DEFAULT_TIMEOUT_SECONDS", cls.default_timeout_seconds, 1, 86400),
            max_timeout_seconds=_env_int("SWEBENCH_MAX_TIMEOUT_SECONDS", cls.max_timeout_seconds, 1, 86400),
            timeout_grace_seconds=_env_int("SWEBENCH_TIMEOUT_GRACE_SECONDS", cls.timeout_grace_seconds, 0, 3600),
            max_instance_retries=_env_int("SWEBENCH_MAX_INSTANCE_RETRIES", cls.max_instance_retries, 0, 10),
            job_not_found_grace_seconds=_env_float("SWEBENCH_JOB_NOT_FOUND_GRACE_SECONDS", cls.job_not_found_grace_seconds, 0.0),
            reconcile_interval_seconds=_env_float("SWEBENCH_RECONCILE_INTERVAL_SECONDS", cls.reconcile_interval_seconds, 0.1),
            gc_interval_seconds=_env_float("SWEBENCH_GC_INTERVAL_SECONDS", cls.gc_interval_seconds, 1.0),
            worker_cpu_request=_env("SWEBENCH_WORKER_CPU_REQUEST", cls.worker_cpu_request),
            worker_cpu_limit=_env("SWEBENCH_WORKER_CPU_LIMIT", cls.worker_cpu_limit),
            worker_memory_request=_env("SWEBENCH_WORKER_MEMORY_REQUEST", cls.worker_memory_request),
            worker_memory_limit=_env("SWEBENCH_WORKER_MEMORY_LIMIT", cls.worker_memory_limit),
            worker_ephemeral_request=_env("SWEBENCH_WORKER_EPHEMERAL_STORAGE_REQUEST", cls.worker_ephemeral_request),
            worker_ephemeral_limit=_env("SWEBENCH_WORKER_EPHEMERAL_STORAGE_LIMIT", cls.worker_ephemeral_limit),
            worker_node_selector=_env_json_dict("SWEBENCH_WORKER_NODE_SELECTOR"),
            worker_runtime_class=_env("SWEBENCH_WORKER_RUNTIME_CLASS", ""),
            worker_tolerations_json=_env("SWEBENCH_WORKER_TOLERATIONS_JSON", ""),
            worker_seccomp_profile=_env("SWEBENCH_WORKER_SECCOMP_PROFILE", cls.worker_seccomp_profile),
            bundle_max_bytes=_env_int("SWEBENCH_BUNDLE_MAX_BYTES", cls.bundle_max_bytes, 1024, 900_000),
            max_patch_bytes=_env_int("SWEBENCH_MAX_PATCH_BYTES", cls.max_patch_bytes, 1, 16 * 1024 * 1024),
            background_worker=_env_bool("SWEBENCH_BACKGROUND_WORKER", True),
            kubeconfig=_env("SWEBENCH_KUBECONFIG", ""),
            health_port=_env_int("SWEBENCH_HEALTH_PORT", cls.health_port, 0, 65535),
            database_url=_env("SWEBENCH_DATABASE_URL"),
        )
        settings.validate()
        return settings

    def validate(self) -> None:
        if not self.service_token:
            raise ConfigError("SWEBENCH_SERVICE_TOKEN 不能为空（服务 API 必须开启 Bearer 鉴权）")
        if self.health_port == 8080:
            raise ConfigError("SWEBENCH_HEALTH_PORT 不能与主 HTTP 端口 8080 相同（0 表示禁用独立 liveness 端口）")
        if self.database_url:
            lowered = self.database_url.lower()
            if lowered.startswith("sqlite"):
                raise ConfigError("SWEBENCH_DATABASE_URL 只支持 PostgreSQL DSN（postgres://... 或 libpq 参数串）")
            if "://" in lowered and not lowered.startswith(("postgres://", "postgresql://")):
                raise ConfigError("SWEBENCH_DATABASE_URL 必须是 PostgreSQL DSN（postgres://...）")
        if not self.dataset_name:
            raise ConfigError("SWEBENCH_DATASET_NAME 不能为空")
        if not self.dataset_revision:
            raise ConfigError("SWEBENCH_DATASET_REVISION 不能为空（请固定数据集快照）")
        if not self.namespace:
            raise ConfigError("SWEBENCH_NAMESPACE 不能为空")
        if self.default_max_parallel > self.max_parallel_limit:
            raise ConfigError("SWEBENCH_DEFAULT_MAX_PARALLEL 不能大于 SWEBENCH_MAX_PARALLEL_LIMIT")
        if self.default_timeout_seconds > self.max_timeout_seconds:
            raise ConfigError("SWEBENCH_DEFAULT_TIMEOUT_SECONDS 不能大于 SWEBENCH_MAX_TIMEOUT_SECONDS")
        if self.image_pull_policy not in {"Always", "IfNotPresent", "Never"}:
            raise ConfigError("SWEBENCH_IMAGE_PULL_POLICY 只能是 Always/IfNotPresent/Never")
        if self.worker_seccomp_profile not in {"RuntimeDefault", "Unconfined", "Localhost"}:
            raise ConfigError("SWEBENCH_WORKER_SECCOMP_PROFILE 只能是 RuntimeDefault/Unconfined/Localhost")
        if self.worker_tolerations_json:
            try:
                value = json.loads(self.worker_tolerations_json)
            except json.JSONDecodeError as exc:
                raise ConfigError(f"SWEBENCH_WORKER_TOLERATIONS_JSON 不是合法 JSON：{exc}") from exc
            if not isinstance(value, list):
                raise ConfigError("SWEBENCH_WORKER_TOLERATIONS_JSON 必须是数组")

    def ensure_dirs(self) -> None:
        Path(self.data_dir).mkdir(parents=True, exist_ok=True)
        (Path(self.data_dir) / "logs").mkdir(parents=True, exist_ok=True)
        (Path(self.data_dir) / "reports").mkdir(parents=True, exist_ok=True)

    def tolerations(self) -> list[dict]:
        if not self.worker_tolerations_json:
            return []
        return json.loads(self.worker_tolerations_json)

    def worker_resources(self) -> tuple[dict[str, str], dict[str, str]]:
        requests = {
            "cpu": self.worker_cpu_request,
            "memory": self.worker_memory_request,
            "ephemeral-storage": self.worker_ephemeral_request,
        }
        limits = {
            "cpu": self.worker_cpu_limit,
            "memory": self.worker_memory_limit,
            "ephemeral-storage": self.worker_ephemeral_limit,
        }
        return requests, limits
