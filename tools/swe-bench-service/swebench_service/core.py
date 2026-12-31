"""Core state machine for standalone SWE-bench evaluation service."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import threading
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

from .bundle import BundleError, build_bundle, parse_entry_sentinel, safe_instance_key
from .errors import ServiceError, bad_request, conflict, not_found
from .k8s_executor import InstanceJobSpec, JobNotFound, JobStatus

EVAL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
TERMINAL_PHASES = {"succeeded", "failed", "canceled"}
INFRA_REASONS = {
    "OOMKilled",
    "oom_killed",
    "Evicted",
    "evicted",
    "ImagePullFailed",
    "image_pull_failed",
    "Unschedulable",
    "unschedulable",
    "WorkerPodMissing",
    "pod_missing",
    "pod_failed",
    "job_failed",
    "job_create_failed",
    "NodeLost",
    "Shutdown",
}


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _rfc3339(ts: float | int | None) -> str | None:
    if ts is None:
        return None
    return datetime.fromtimestamp(float(ts), tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    pos = (len(ordered) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo), 3)


class SweBenchCore:
    def __init__(
        self,
        settings: Any,
        dataset: Any,
        store: Any,
        backend: Any,
        grader: Any,
        clock: Callable[[], float] = time.time,
    ):
        self.settings = settings
        self.dataset = dataset
        self.store = store
        self.backend = backend
        self.grader = grader
        self._clock = clock
        self._lock = threading.RLock()
        self._last_gc = 0.0
        self.reconcile_errors = 0
        self.jobs_created = 0
        self.jobs_cleaned = 0
        self.tick_count = 0
        self.last_tick_error = ""
        self.last_tick_at: float | None = None
        self.log_dir = Path(settings.data_dir) / "logs"
        self.report_dir = Path(settings.data_dir) / "reports"
        self.log_dir.mkdir(parents=True, exist_ok=True)
        self.report_dir.mkdir(parents=True, exist_ok=True)

    def now(self) -> float:
        return float(self._clock())

    # --------------------------------------------------------------- submission
    def _validate_dataset(self, raw: Any) -> dict[str, str]:
        if isinstance(raw, str):
            name, revision, split = raw, self.settings.dataset_revision, "test"
        elif isinstance(raw, dict):
            name = raw.get("name")
            revision = raw.get("revision", self.settings.dataset_revision)
            split = raw.get("split", "test")
            if not isinstance(name, str) or not isinstance(revision, str) or not isinstance(split, str):
                raise bad_request("dataset 的 name/revision/split 必须是字符串", "INVALID_DATASET")
        else:
            raise bad_request("dataset 必须是字符串或 {name, revision, split} 对象", "INVALID_DATASET")
        if name != self.settings.dataset_name:
            raise bad_request(
                f"未知数据集 {name!r}；本服务固定提供 {self.settings.dataset_name!r}",
                "DATASET_NOT_AVAILABLE",
            )
        if revision != self.settings.dataset_revision:
            raise bad_request(
                f"数据集 revision 不匹配：请求 {revision!r}，服务固定 {self.settings.dataset_revision!r}",
                "DATASET_REVISION_MISMATCH",
            )
        if split != self.dataset.split:
            raise bad_request(f"本服务只提供 split={self.dataset.split!r}", "DATASET_SPLIT_MISMATCH")
        return {"name": name, "revision": revision, "split": split}

    def _normalize_predictions(self, raw: Any) -> dict[str, dict[str, Any]]:
        if not isinstance(raw, list):
            raise bad_request("predictions 必须是数组", "INVALID_PREDICTIONS")
        by_id: dict[str, dict[str, Any]] = {}
        for index, item in enumerate(raw):
            if not isinstance(item, dict):
                raise bad_request(f"predictions[{index}] 必须是对象", "INVALID_PREDICTION")
            iid = item.get("instance_id")
            if not isinstance(iid, str) or not iid.strip():
                raise bad_request(f"predictions[{index}].instance_id 必须是非空字符串", "INVALID_PREDICTION")
            iid = iid.strip()
            if self.dataset.get(iid) is None:
                raise bad_request(f"predictions[{index}] 的实例不存在于固定数据集：{iid}", "INSTANCE_NOT_FOUND", {"instance_id": iid})
            if iid in by_id:
                raise bad_request(f"predictions 含重复 instance_id：{iid}", "DUPLICATE_PREDICTION")
            patch = item.get("model_patch")
            if patch is None:
                patch = ""
            if not isinstance(patch, str):
                raise bad_request(f"predictions[{index}].model_patch 必须是字符串或 null", "INVALID_PREDICTION")
            if len(patch.encode("utf-8")) > self.settings.max_patch_bytes:
                raise bad_request(
                    f"{iid} 的 model_patch 超过 SWEBENCH_MAX_PATCH_BYTES={self.settings.max_patch_bytes}",
                    "PATCH_TOO_LARGE",
                    {"instance_id": iid},
                )
            model_name = item.get("model_name_or_path", "unknown")
            if not isinstance(model_name, str) or not model_name:
                raise bad_request(f"predictions[{index}].model_name_or_path 必须是非空字符串", "INVALID_PREDICTION")
            normalized = dict(item)
            normalized["instance_id"] = iid
            normalized["model_patch"] = patch
            normalized["model_name_or_path"] = model_name
            by_id[iid] = normalized
        return by_id

    def _validate_options(self, payload: dict[str, Any]) -> tuple[int, int]:
        def as_int(key: str, default: int) -> int:
            value = payload.get(key, default)
            if value is None:
                value = default
            if isinstance(value, bool) or not isinstance(value, int):
                raise bad_request(f"{key} 必须是整数", "INVALID_REQUEST")
            return value

        max_parallel = as_int("max_parallel", self.settings.default_max_parallel)
        if max_parallel < 1 or max_parallel > self.settings.max_parallel_limit:
            raise bad_request(
                f"max_parallel 必须在 1..{self.settings.max_parallel_limit} 内，得到 {max_parallel}",
                "INVALID_MAX_PARALLEL",
            )
        timeout_seconds = as_int("timeout_seconds", self.settings.default_timeout_seconds)
        if timeout_seconds < 1 or timeout_seconds > self.settings.max_timeout_seconds:
            raise bad_request(
                f"timeout_seconds 必须在 1..{self.settings.max_timeout_seconds} 内，得到 {timeout_seconds}",
                "INVALID_TIMEOUT",
            )
        return max_parallel, timeout_seconds

    def submit(self, payload: Any, idempotency_key: str | None = None) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise bad_request("请求体必须是 JSON 对象", "INVALID_REQUEST")
        allowed = {
            "evaluation_id",
            "dataset",
            "predictions",
            "instance_ids",
            "max_parallel",
            "timeout_seconds",
        }
        unknown = sorted(set(payload) - allowed)
        if unknown:
            raise bad_request(f"未声明字段：{', '.join(unknown)}", "UNKNOWN_FIELDS")
        evaluation_id = payload.get("evaluation_id")
        if not isinstance(evaluation_id, str) or not EVAL_ID_RE.match(evaluation_id):
            raise bad_request(
                "evaluation_id 必须是 1..128 位字母数字/._:- 且以字母或数字开头",
                "INVALID_EVALUATION_ID",
            )
        if idempotency_key is not None and idempotency_key != evaluation_id:
            raise bad_request("Idempotency-Key 必须与 evaluation_id 相同", "IDEMPOTENCY_KEY_MISMATCH")
        dataset = self._validate_dataset(payload.get("dataset"))
        predictions = self._normalize_predictions(payload.get("predictions"))
        raw_ids = payload.get("instance_ids")
        if raw_ids is None:
            raw_ids = []
        if not isinstance(raw_ids, list) or any(not isinstance(x, str) or not x.strip() for x in raw_ids):
            raise bad_request("instance_ids 必须是非空字符串数组", "INVALID_INSTANCE_IDS")
        if raw_ids:
            if len(set(raw_ids)) != len(raw_ids):
                raise bad_request("instance_ids 含重复值", "DUPLICATE_INSTANCE_IDS")
            missing = [iid for iid in raw_ids if self.dataset.get(iid) is None]
            if missing:
                raise bad_request(
                    f"instance_ids 含未知实例：{', '.join(missing[:5])}", "INSTANCE_NOT_FOUND"
                )
            selected = self.dataset.ordered_ids(raw_ids)
        else:
            selected = self.dataset.ordered_ids(list(predictions.keys()))
        if not selected:
            raise bad_request("没有可评测的实例：请提供 predictions 或 instance_ids", "NO_INSTANCES")
        max_parallel, timeout_seconds = self._validate_options(payload)
        selected_predictions = {iid: predictions[iid] for iid in selected if iid in predictions}
        canonical = {
            "evaluation_id": evaluation_id,
            "dataset": dataset,
            "predictions": predictions,
            "instance_ids": selected,
            "max_parallel": max_parallel,
            "timeout_seconds": timeout_seconds,
        }
        request_hash = _sha256(_canonical_json(canonical))
        with self._lock:
            existing = self.store.get_evaluation(evaluation_id)
            if existing is not None:
                if existing["request_hash"] != request_hash:
                    raise conflict(
                        "相同 evaluation_id 已存在且请求内容不同；请换一个 evaluation_id",
                        "IDEMPOTENCY_CONFLICT",
                    )
                return self.get_evaluation_view(evaluation_id)
            now = self.now()
            instance_rows: list[dict[str, Any]] = []
            for seq, iid in enumerate(selected, start=1):
                pred = selected_predictions.get(iid)
                state, outcome, reason = "pending", None, None
                finished_at = None
                if pred is None:
                    state, outcome, reason, finished_at = "terminal", "incomplete", "missing_prediction", now
                elif not (pred.get("model_patch") or "").strip():
                    state, outcome, reason, finished_at = "terminal", "empty_patch", "empty_patch", now
                instance_rows.append(
                    {
                        "evaluation_id": evaluation_id,
                        "instance_id": iid,
                        "seq": seq,
                        "state": state,
                        "outcome": outcome,
                        "failure_reason": reason,
                        "job_name": None,
                        "configmap_name": None,
                        "pod_name": None,
                        "created_at": now,
                        "started_at": None,
                        "finished_at": finished_at,
                        "duration_ms": None,
                        "queue_wait_ms": None,
                        "report_json": None,
                        "log_path": None,
                        "error": None,
                    }
                )
            has_pending = any(r["state"] == "pending" for r in instance_rows)
            evaluation = {
                "id": evaluation_id,
                "request_hash": request_hash,
                "phase": "queued",
                "dataset_name": dataset["name"],
                "dataset_revision": dataset["revision"],
                "split": dataset["split"],
                "max_parallel": max_parallel,
                "timeout_seconds": timeout_seconds,
                "predictions_json": json.dumps(selected_predictions, ensure_ascii=False),
                "report_json": None,
                "error": None,
                "created_at": now,
                "updated_at": now,
                "started_at": None,
                "finished_at": None,
            }
            self.store.create_evaluation(evaluation, instance_rows)
            if not has_pending:
                self._finalize_evaluation(evaluation_id, now)
            return self.get_evaluation_view(evaluation_id)

    # --------------------------------------------------------------- API views
    def _classification(self, instance: dict[str, Any]) -> tuple[str, str] | None:
        log_path = instance.get("log_path")
        if not log_path:
            return None
        try:
            return self.grader.classify(log_path)
        except Exception:
            return None

    def _final_report(self, evaluation: dict[str, Any], instances: list[dict[str, Any]]) -> dict[str, Any]:
        predictions = json.loads(evaluation["predictions_json"] or "{}")
        resolved: list[str] = []
        unresolved: list[str] = []
        empty: list[str] = []
        incomplete: list[str] = []
        errors: list[str] = []
        infra: list[str] = []
        ambiguous: list[str] = []
        failure_reasons: dict[str, str] = {}
        tier_env = getattr(self.grader, "tier_environment", "environment")
        for inst in sorted(instances, key=lambda x: x["seq"]):
            iid, outcome = inst["instance_id"], inst.get("outcome")
            if outcome == "resolved":
                resolved.append(iid)
                continue
            if outcome == "unresolved":
                unresolved.append(iid)
            elif outcome == "empty_patch":
                empty.append(iid)
                continue
            elif outcome == "incomplete":
                incomplete.append(iid)
                continue
            else:
                errors.append(iid)
            reason = inst.get("failure_reason") or ""
            classified = self._classification(inst)
            tier = ""
            if classified:
                cls_reason, tier = classified
                if cls_reason:
                    reason = cls_reason
            if reason:
                failure_reasons[iid] = reason
            if tier == tier_env or reason in INFRA_REASONS or outcome == "infra_failure":
                infra.append(iid)
            elif tier:
                ambiguous.append(iid)
        return {
            "total_instances": len(instances),
            "submitted_instances": len(predictions),
            "completed_instances": len(resolved) + len(unresolved),
            "resolved_instances": len(resolved),
            "unresolved_instances": len(unresolved),
            "infra_failure_instances": len(infra),
            "ambiguous_failure_instances": len(ambiguous),
            "empty_patch_instances": len(empty),
            "error_instances": len(errors),
            "completed_ids": sorted(resolved + unresolved),
            "incomplete_ids": sorted(incomplete),
            "empty_patch_ids": sorted(empty),
            "submitted_ids": sorted(predictions.keys()),
            "resolved_ids": sorted(resolved),
            "unresolved_ids": sorted(unresolved),
            "infra_failure_ids": sorted(infra),
            "ambiguous_failure_ids": sorted(ambiguous),
            "failure_reasons": dict(sorted(failure_reasons.items())),
            "error_ids": sorted(errors),
            "schema_version": 2,
        }

    def get_evaluation_view(self, evaluation_id: str) -> dict[str, Any]:
        evaluation = self.store.get_evaluation(evaluation_id)
        if evaluation is None:
            raise not_found(f"evaluation 不存在：{evaluation_id}", "EVALUATION_NOT_FOUND")
        instances = self.store.list_instances(evaluation_id)
        report = json.loads(evaluation["report_json"]) if evaluation.get("report_json") else None
        outcomes = Counter(inst.get("outcome") for inst in instances if inst.get("state") == "terminal")
        states = Counter(inst.get("state") for inst in instances)
        infra_count = report["infra_failure_instances"] if report else len(
            [i for i in instances if i.get("failure_reason") in INFRA_REASONS]
        )
        counts = {
            "total": len(instances),
            "pending": states.get("pending", 0),
            "running": states.get("running", 0),
            "resolved": outcomes.get("resolved", 0),
            "unresolved": outcomes.get("unresolved", 0),
            "empty_patch": outcomes.get("empty_patch", 0),
            "incomplete": outcomes.get("incomplete", 0),
            "error": outcomes.get("error", 0),
            "timeout": outcomes.get("timeout", 0),
            "infra_failure": infra_count,
            "ambiguous_failure": report["ambiguous_failure_instances"] if report else 0,
        }
        return {
            "evaluation_id": evaluation_id,
            "phase": evaluation["phase"],
            "dataset": {
                "name": evaluation["dataset_name"],
                "revision": evaluation["dataset_revision"],
                "split": evaluation["split"],
            },
            "max_parallel": evaluation["max_parallel"],
            "timeout_seconds": evaluation["timeout_seconds"],
            "counts": counts,
            "error": evaluation.get("error"),
            "created_at": _rfc3339(evaluation["created_at"]),
            "updated_at": _rfc3339(evaluation["updated_at"]),
            "started_at": _rfc3339(evaluation["started_at"]),
            "finished_at": _rfc3339(evaluation["finished_at"]),
        }

    def list_instances_view(self, evaluation_id: str) -> dict[str, Any]:
        evaluation = self.store.get_evaluation(evaluation_id)
        if evaluation is None:
            raise not_found(f"evaluation 不存在：{evaluation_id}", "EVALUATION_NOT_FOUND")
        report = json.loads(evaluation["report_json"]) if evaluation.get("report_json") else None
        infra = set(report.get("infra_failure_ids", [])) if report else set()
        failure_reasons = report.get("failure_reasons", {}) if report else {}
        items: list[dict[str, Any]] = []
        for inst in self.store.list_instances(evaluation_id):
            iid = inst["instance_id"]
            reason = failure_reasons.get(iid, inst.get("failure_reason"))
            items.append(
                {
                    "instance_id": iid,
                    "state": inst["state"],
                    "outcome": inst.get("outcome"),
                    "failure_reason": reason,
                    "infra_failure": iid in infra,
                    "attempts": inst["attempts"],
                    "duration_ms": inst.get("duration_ms"),
                    "queue_wait_ms": inst.get("queue_wait_ms"),
                    "started_at": _rfc3339(inst.get("started_at")),
                    "finished_at": _rfc3339(inst.get("finished_at")),
                    "has_log": bool(inst.get("log_path") and Path(inst["log_path"]).is_file()),
                    "has_report": bool(inst.get("report_json")),
                }
            )
        return {"evaluation_id": evaluation_id, "instances": items}

    def get_report(self, evaluation_id: str) -> dict[str, Any]:
        evaluation = self.store.get_evaluation(evaluation_id)
        if evaluation is None:
            raise not_found(f"evaluation 不存在：{evaluation_id}", "EVALUATION_NOT_FOUND")
        if evaluation["phase"] != "succeeded" or not evaluation.get("report_json"):
            raise conflict(
                f"evaluation 当前 phase={evaluation['phase']}，尚无最终报告",
                "EVALUATION_NOT_FINISHED",
            )
        return json.loads(evaluation["report_json"])

    def get_logs(self, evaluation_id: str, instance_id: str) -> str:
        inst = self.store.get_instance(evaluation_id, instance_id)
        if inst is None:
            raise not_found(f"实例不存在：{instance_id}", "INSTANCE_NOT_FOUND")
        log_path = inst.get("log_path")
        if not log_path:
            raise not_found("该实例尚无日志", "LOG_NOT_FOUND")
        path = Path(log_path)
        base = Path(self.settings.data_dir).resolve()
        try:
            path = path.resolve()
            path.relative_to(base)
        except ValueError as exc:
            raise not_found("日志路径不可用", "LOG_NOT_FOUND") from exc
        if not path.is_file():
            raise not_found("日志文件已不存在", "LOG_NOT_FOUND")
        return path.read_text(encoding="utf-8", errors="replace")

    def validate_log_stream_target(self, evaluation_id: str, instance_id: str) -> None:
        evaluation = self.store.get_evaluation(evaluation_id)
        if evaluation is None:
            raise not_found(f"evaluation 不存在：{evaluation_id}", "EVALUATION_NOT_FOUND")
        if self.store.get_instance(evaluation_id, instance_id) is None:
            raise not_found(f"实例不存在：{instance_id}", "INSTANCE_NOT_FOUND")

    def _read_log_file(self, instance: dict[str, Any]) -> str:
        log_path = instance.get("log_path")
        if not log_path:
            return ""
        path = Path(log_path)
        base = Path(self.settings.data_dir).resolve()
        try:
            path = path.resolve()
            path.relative_to(base)
        except ValueError:
            return ""
        if not path.is_file():
            return ""
        return path.read_text(encoding="utf-8", errors="replace")

    def _read_stream_log_text(self, instance: dict[str, Any]) -> str:
        if instance["state"] == "running" and instance.get("job_name"):
            try:
                return self.backend.read_logs(instance["job_name"])
            except Exception:  # noqa: BLE001
                return ""
        if instance["state"] == "terminal" or instance.get("log_path"):
            return self._read_log_file(instance)
        return ""

    def stream_instance_logs(
        self,
        evaluation_id: str,
        instance_id: str,
        *,
        attempt: int | None = None,
        follow: bool = True,
        poll_interval: float = 0.5,
        heartbeat_interval: float = 5.0,
    ) -> Iterator[dict[str, Any]]:
        """Yield NDJSON-ready events for exactly one evaluation/instance/attempt.

        Each stream has its own offset and only reads the pod belonging to that
        evaluation's instance row (or that attempt's stored log), so concurrent
        instances/evaluations can never share or splice log text.
        """
        poll_interval = max(0.01, float(poll_interval))
        heartbeat_interval = max(0.05, float(heartbeat_interval))
        previous_attempt: int | None = None
        previous_text = ""
        last_sent = time.monotonic()
        while True:
            evaluation = self.store.get_evaluation(evaluation_id)
            inst = self.store.get_instance(evaluation_id, instance_id)
            if evaluation is None or inst is None:
                yield {"type": "done", "evaluation_id": evaluation_id, "instance_id": instance_id, "reason": "not_found"}
                return
            current_attempt = int(inst.get("attempts") or 0)
            if attempt is not None and current_attempt != int(attempt):
                yield {
                    "type": "done",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": int(attempt),
                    "current_attempt": current_attempt,
                    "state": inst["state"],
                    "reason": "attempt_changed",
                }
                return
            if previous_attempt != current_attempt:
                previous_attempt = current_attempt
                previous_text = ""
                yield {
                    "type": "meta",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": inst["state"],
                    "pod_name": inst.get("pod_name") or "",
                    "evaluation_phase": evaluation["phase"],
                }
            text = self._read_stream_log_text(inst)
            if text != previous_text:
                reset = not text.startswith(previous_text)
                delta = text if reset else text[len(previous_text):]
                previous_text = text
                if delta:
                    yield {
                        "type": "log",
                        "evaluation_id": evaluation_id,
                        "instance_id": instance_id,
                        "attempt": current_attempt,
                        "text": delta,
                        "reset": reset,
                    }
                last_sent = time.monotonic()
            if inst["state"] == "terminal":
                yield {
                    "type": "done",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": "terminal",
                    "outcome": inst.get("outcome"),
                    "failure_reason": inst.get("failure_reason"),
                    "reason": "terminal",
                }
                return
            if not follow:
                yield {
                    "type": "done",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": inst["state"],
                    "outcome": inst.get("outcome"),
                    "reason": "not_following",
                }
                return
            if time.monotonic() - last_sent >= heartbeat_interval:
                yield {
                    "type": "heartbeat",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": inst["state"],
                    "pod_name": inst.get("pod_name") or "",
                }
                last_sent = time.monotonic()
            time.sleep(poll_interval)

    async def stream_instance_logs_async(
        self,
        evaluation_id: str,
        instance_id: str,
        *,
        attempt: int | None = None,
        follow: bool = True,
        poll_interval: float = 0.5,
        heartbeat_interval: float = 5.0,
        executor: Any = None,
    ):
        """Async twin of stream_instance_logs for FastAPI (#419).

        K8s log reads run in the supplied (dedicated) executor; waiting between
        polls uses asyncio.sleep, so a stream never occupies a FastAPI/AnyIO
        worker thread. The event loop stays free for /readyz.
        """
        poll_interval = max(0.01, float(poll_interval))
        heartbeat_interval = max(0.05, float(heartbeat_interval))
        loop = asyncio.get_running_loop()
        previous_attempt: int | None = None
        previous_text = ""
        last_sent = time.monotonic()
        while True:
            if executor is not None:
                evaluation, inst = await loop.run_in_executor(
                    executor, self._stream_snapshot, evaluation_id, instance_id
                )
            else:
                evaluation, inst = await asyncio.to_thread(self._stream_snapshot, evaluation_id, instance_id)
            if evaluation is None or inst is None:
                yield {"type": "done", "evaluation_id": evaluation_id, "instance_id": instance_id, "reason": "not_found"}
                return
            current_attempt = int(inst.get("attempts") or 0)
            if attempt is not None and current_attempt != int(attempt):
                yield {
                    "type": "done",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": int(attempt),
                    "current_attempt": current_attempt,
                    "state": inst["state"],
                    "reason": "attempt_changed",
                }
                return
            if previous_attempt != current_attempt:
                previous_attempt = current_attempt
                previous_text = ""
                yield {
                    "type": "meta",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": inst["state"],
                    "pod_name": inst.get("pod_name") or "",
                    "evaluation_phase": evaluation["phase"],
                }
            # Even terminal/log_path reads touch SQLite/K8s/files; never run
            # them on uvicorn's event loop (#419).
            if executor is not None:
                text = await loop.run_in_executor(executor, self._read_stream_log_text, inst)
            else:
                text = await asyncio.to_thread(self._read_stream_log_text, inst)
            if text != previous_text:
                reset = not text.startswith(previous_text)
                delta = text if reset else text[len(previous_text):]
                previous_text = text
                if delta:
                    yield {
                        "type": "log",
                        "evaluation_id": evaluation_id,
                        "instance_id": instance_id,
                        "attempt": current_attempt,
                        "text": delta,
                        "reset": reset,
                    }
                last_sent = time.monotonic()
            if inst["state"] == "terminal":
                yield {
                    "type": "done",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": "terminal",
                    "outcome": inst.get("outcome"),
                    "failure_reason": inst.get("failure_reason"),
                    "reason": "terminal",
                }
                return
            if not follow:
                yield {
                    "type": "done",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": inst["state"],
                    "outcome": inst.get("outcome"),
                    "reason": "not_following",
                }
                return
            if time.monotonic() - last_sent >= heartbeat_interval:
                yield {
                    "type": "heartbeat",
                    "evaluation_id": evaluation_id,
                    "instance_id": instance_id,
                    "attempt": current_attempt,
                    "state": inst["state"],
                    "pod_name": inst.get("pod_name") or "",
                }
                last_sent = time.monotonic()
            await asyncio.sleep(poll_interval)

    def _stream_snapshot(self, evaluation_id: str, instance_id: str) -> tuple[Any, Any]:
        return (
            self.store.get_evaluation(evaluation_id),
            self.store.get_instance(evaluation_id, instance_id),
        )

    # --------------------------------------------------------------- cancellation
    def cancel_evaluation(self, evaluation_id: str) -> dict[str, Any]:
        with self._lock:
            evaluation = self.store.get_evaluation(evaluation_id)
            if evaluation is None:
                raise not_found(f"evaluation 不存在：{evaluation_id}", "EVALUATION_NOT_FOUND")
            if evaluation["phase"] in TERMINAL_PHASES:
                return self.get_evaluation_view(evaluation_id)
            now = self.now()
            self.store.update_evaluation(evaluation_id, cancel_requested=1)
            for inst in self.store.list_instances(evaluation_id):
                if inst["state"] == "terminal":
                    continue
                if inst["state"] == "running":
                    try:
                        self.backend.cleanup_instance(inst.get("job_name"), inst.get("configmap_name"))
                        self.jobs_cleaned += 1
                    except Exception as exc:  # noqa: BLE001
                        self.reconcile_errors += 1
                        self.last_tick_error = f"cancel cleanup {inst['instance_id']}: {exc}"
                self.store.update_instance(
                    evaluation_id,
                    inst["instance_id"],
                    state="terminal",
                    outcome="canceled",
                    failure_reason="canceled_by_request",
                    finished_at=now,
                    duration_ms=int((now - inst["started_at"]) * 1000) if inst.get("started_at") else None,
                )
            self.store.update_evaluation(
                evaluation_id,
                phase="canceled",
                finished_at=now,
                error="canceled by request",
            )
            return self.get_evaluation_view(evaluation_id)

    # --------------------------------------------------------------- scheduling
    def _write_log(self, evaluation_id: str, instance_id: str, attempt: int, text: str) -> str:
        directory = self.log_dir / _sha256(evaluation_id)[:16] / safe_instance_key(instance_id)
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"try-{attempt}.log"
        path.write_text(text or "", encoding="utf-8")
        return str(path)

    def _cleanup_resources(self, instance: dict[str, Any]) -> None:
        job_name, configmap_name = instance.get("job_name"), instance.get("configmap_name")
        if not job_name and not configmap_name:
            return
        try:
            self.backend.cleanup_instance(job_name, configmap_name)
            self.jobs_cleaned += 1
        except Exception as exc:  # noqa: BLE001
            self.reconcile_errors += 1
            self.last_tick_error = f"cleanup {instance['instance_id']}: {exc}"

    def _finish_instance(
        self,
        evaluation_id: str,
        instance: dict[str, Any],
        outcome: str,
        failure_reason: str | None,
        *,
        now: float,
        report: dict[str, Any] | None = None,
        error: str | None = None,
        cleanup: bool = True,
    ) -> None:
        duration = int((now - instance["started_at"]) * 1000) if instance.get("started_at") else None
        self.store.update_instance(
            evaluation_id,
            instance["instance_id"],
            state="terminal",
            outcome=outcome,
            failure_reason=failure_reason,
            finished_at=now,
            duration_ms=duration,
            report_json=json.dumps(report, ensure_ascii=False) if report is not None else instance.get("report_json"),
            error=error,
        )
        if cleanup:
            self._cleanup_resources(instance)

    def _retry_or_fail_infra(
        self,
        evaluation_id: str,
        instance: dict[str, Any],
        reason: str,
        detail: str,
        *,
        now: float,
        retryable: bool = True,
    ) -> None:
        attempts = int(instance.get("attempts") or 0)
        retry_budget = int(self.settings.max_instance_retries)
        if retryable and attempts <= retry_budget:
            self._cleanup_resources(instance)
            self.store.update_instance(
                evaluation_id,
                instance["instance_id"],
                state="pending",
                outcome=None,
                failure_reason=reason,
                error=detail,
                job_name=None,
                configmap_name=None,
                pod_name=None,
                started_at=None,
                finished_at=None,
                duration_ms=None,
                queue_wait_ms=None,
            )
        else:
            self._finish_instance(
                evaluation_id,
                instance,
                "error",
                reason,
                now=now,
                error=detail,
                cleanup=True,
            )

    def _start_instance(self, evaluation: dict[str, Any], instance: dict[str, Any], now: float) -> bool:
        evaluation_id = evaluation["id"]
        instance_id = instance["instance_id"]
        attempt = int(instance.get("attempts") or 0) + 1
        ds_instance = self.dataset.get(instance_id)
        if ds_instance is None:
            self.store.update_instance(
                evaluation_id,
                instance_id,
                state="terminal",
                outcome="incomplete",
                failure_reason="instance_removed",
                finished_at=now,
            )
            return False
        predictions = json.loads(evaluation["predictions_json"] or "{}")
        prediction = predictions.get(instance_id)
        try:
            bundle = build_bundle(ds_instance, prediction, self.grader, self.settings.bundle_max_bytes)
        except BundleError as exc:
            reason = str(exc).split(":", 1)[0]
            self.store.update_instance(
                evaluation_id,
                instance_id,
                state="terminal",
                outcome="error",
                failure_reason=reason or "bundle_error",
                error=str(exc),
                finished_at=now,
                duration_ms=0,
            )
            return False
        except Exception as exc:  # noqa: BLE001
            self._retry_or_fail_infra(
                evaluation_id, instance, "bundle_error", str(exc), now=now, retryable=False
            )
            return False
        eval_hash = _sha256(evaluation_id)[:10]
        inst_hash = _sha256(instance_id)[:10]
        job_name = f"sweb-{eval_hash}-{inst_hash}-{attempt}"
        configmap_name = f"sweb-b-{eval_hash}-{inst_hash}-{attempt}"
        spec = InstanceJobSpec(
            evaluation_id=evaluation_id,
            instance_id=instance_id,
            instance_hash=inst_hash,
            evaluation_hash=eval_hash,
            attempt=attempt,
            image=ds_instance["image"],
            job_name=job_name,
            configmap_name=configmap_name,
            timeout_seconds=evaluation["timeout_seconds"],
            bundle=bundle,
        )
        try:
            self.backend.create_instance_job(spec)
        except Exception as exc:  # noqa: BLE001
            self.reconcile_errors += 1
            # count this failed launch as an attempt so we do not spin forever
            instance["attempts"] = attempt
            self.store.update_instance(evaluation_id, instance_id, attempts=attempt)
            self._retry_or_fail_infra(
                evaluation_id,
                instance,
                "job_create_failed",
                str(exc),
                now=now,
                retryable=True,
            )
            return False
        self.jobs_created += 1
        self.store.update_instance(
            evaluation_id,
            instance_id,
            state="running",
            attempts=attempt,
            outcome=None,
            failure_reason=None,
            error=None,
            job_name=job_name,
            configmap_name=configmap_name,
            started_at=now,
            finished_at=None,
            duration_ms=None,
            queue_wait_ms=max(0, int((now - instance["created_at"]) * 1000)),
        )
        return True

    def _read_logs_safely(self, instance: dict[str, Any]) -> str:
        job_name = instance.get("job_name")
        if not job_name:
            return ""
        try:
            return self.backend.read_logs(job_name)
        except Exception as exc:  # noqa: BLE001
            self.reconcile_errors += 1
            self.last_tick_error = f"read_logs {instance['instance_id']}: {exc}"
            return ""

    def _handle_succeeded(
        self, evaluation: dict[str, Any], instance: dict[str, Any], job: JobStatus, now: float
    ) -> None:
        evaluation_id, iid = evaluation["id"], instance["instance_id"]
        log = self._read_logs_safely(instance)
        log_path = self._write_log(evaluation_id, iid, int(instance["attempts"]), log)
        self.store.update_instance(evaluation_id, iid, log_path=log_path, pod_name=job.pod_name or instance.get("pod_name"))
        instance = self.store.get_instance(evaluation_id, iid) or instance
        sentinel = parse_entry_sentinel(log)
        patch_state = sentinel.get("patch_apply")
        if patch_state == "empty":
            self._finish_instance(evaluation_id, instance, "empty_patch", "empty_patch", now=now)
            return
        if patch_state == "failed":
            self._finish_instance(evaluation_id, instance, "error", "patch_apply_failed", now=now)
            return
        if patch_state != "ok":
            self._finish_instance(
                evaluation_id, instance, "error", "missing_entry_result", now=now,
                error="实例日志中没有 __SWEBENCH_ENTRY__ 结果标记",
            )
            return
        if sentinel.get("timed_out") == "true":
            self._finish_instance(evaluation_id, instance, "timeout", "test_timeout", now=now)
            return
        ds_instance = self.dataset.get(iid)
        predictions = json.loads(evaluation["predictions_json"] or "{}")
        prediction = predictions.get(iid) or {"instance_id": iid, "model_patch": "", "model_name_or_path": "unknown"}
        try:
            report_entry = self.grader.grade(ds_instance, prediction, log_path)
        except Exception as exc:  # noqa: BLE001
            self.reconcile_errors += 1
            self._finish_instance(
                evaluation_id, instance, "error", "grader_error", now=now, error=str(exc)
            )
            return
        resolved = bool(report_entry.get("resolved"))
        failure_reason = "tests_failed" if not resolved else None
        if report_entry.get("infra_failure"):
            failure_reason = report_entry.get("infra_failure_reason") or "infra_failure"
        self._finish_instance(
            evaluation_id,
            instance,
            "resolved" if resolved else "unresolved",
            failure_reason,
            now=now,
            report=report_entry,
        )

    def _handle_failed(
        self, evaluation: dict[str, Any], instance: dict[str, Any], job: JobStatus, now: float
    ) -> None:
        evaluation_id, iid = evaluation["id"], instance["instance_id"]
        log = self._read_logs_safely(instance)
        log_path = self._write_log(evaluation_id, iid, int(instance["attempts"]), log)
        self.store.update_instance(
            evaluation_id, iid, log_path=log_path, pod_name=job.pod_name or instance.get("pod_name")
        )
        instance = self.store.get_instance(evaluation_id, iid) or instance
        detail = job.message or job.reason or "job failed"
        sentinel = parse_entry_sentinel(log)
        if sentinel.get("timed_out") == "true" or job.reason == "DeadlineExceeded":
            self._finish_instance(
                evaluation_id, instance, "timeout", "pod_deadline_exceeded", now=now, error=detail
            )
            return
        reason = job.reason or "job_failed"
        mapping = {
            "OOMKilled": "oom_killed",
            "Evicted": "evicted",
            "ImagePullFailed": "image_pull_failed",
            "WorkerPodMissing": "pod_missing",
            "BackoffLimitExceeded": "pod_failed",
        }
        if reason not in mapping and reason.startswith("Unschedulable"):
            mapped = "unschedulable"
        else:
            mapped = mapping.get(reason, reason.lower())
        self._retry_or_fail_infra(evaluation_id, instance, mapped, detail, now=now, retryable=True)

    def _finalize_evaluation(self, evaluation_id: str, now: float) -> None:
        evaluation = self.store.get_evaluation(evaluation_id)
        if evaluation is None:
            return
        if evaluation["phase"] in {"failed", "canceled"}:
            return
        if evaluation["phase"] == "succeeded" and evaluation.get("report_json"):
            return
        instances = self.store.list_instances(evaluation_id)
        if any(i["state"] in {"pending", "running"} for i in instances):
            return
        report = self._final_report(evaluation, instances)
        report_path = self.report_dir / f"{_sha256(evaluation_id)[:16]}.json"
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        self.store.update_evaluation(
            evaluation_id,
            phase="succeeded",
            finished_at=now,
            report_json=json.dumps(report, ensure_ascii=False),
        )

    def _gc_orphans(self) -> None:
        try:
            names = self.backend.list_managed_job_names()
        except Exception as exc:  # noqa: BLE001
            self.reconcile_errors += 1
            self.last_tick_error = f"gc list: {exc}"
            return
        active: set[str] = set()
        for evaluation in self.store.list_evaluations():
            for inst in self.store.list_instances(evaluation["id"]):
                if inst["state"] == "running" and inst.get("job_name"):
                    active.add(inst["job_name"])
        for name in names:
            if name in active:
                continue
            try:
                self.backend.cleanup_instance(name, None)
                self.jobs_cleaned += 1
            except Exception as exc:  # noqa: BLE001
                self.reconcile_errors += 1
                self.last_tick_error = f"gc delete {name}: {exc}"

    def tick(self) -> bool:
        if not self._lock.acquire(blocking=False):
            return False
        try:
            self.tick_count += 1
            now = self.now()
            changed = False
            for inst in self.store.list_instances_by_state("running"):
                evaluation = self.store.get_evaluation(inst["evaluation_id"])
                if evaluation is None or evaluation["phase"] in TERMINAL_PHASES or evaluation["cancel_requested"]:
                    continue
                try:
                    job = self.backend.get_job_status(inst["job_name"])
                except JobNotFound:
                    if now - float(inst.get("started_at") or now) < float(self.settings.job_not_found_grace_seconds):
                        continue
                    job = JobStatus("failed", "WorkerPodMissing", "Job 不存在（可能被外部删除）")
                except Exception as exc:  # noqa: BLE001
                    self.reconcile_errors += 1
                    self.last_tick_error = f"get_job {inst['instance_id']}: {exc}"
                    continue
                if job.pod_name and job.pod_name != inst.get("pod_name"):
                    self.store.update_instance(inst["evaluation_id"], inst["instance_id"], pod_name=job.pod_name)
                    inst["pod_name"] = job.pod_name
                if job.state == "succeeded":
                    self._handle_succeeded(evaluation, inst, job, now)
                    changed = True
                elif job.state == "failed":
                    self._handle_failed(evaluation, inst, job, now)
                    changed = True
            active_global = self.store.count_all_running()
            for evaluation_summary in self.store.list_evaluations():
                evaluation = self.store.get_evaluation(evaluation_summary["id"])
                if evaluation is None or evaluation["phase"] in TERMINAL_PHASES or evaluation["cancel_requested"]:
                    continue
                running = self.store.count_state(evaluation["id"], "running")
                if running and evaluation.get("started_at") is None:
                    self.store.update_evaluation(evaluation["id"], started_at=now, phase="running")
                for inst in self.store.list_instances(evaluation["id"]):
                    if inst["state"] != "pending":
                        continue
                    if active_global >= self.settings.max_concurrent_pods or running >= evaluation["max_parallel"]:
                        break
                    evaluation = self.store.get_evaluation(evaluation["id"])
                    self.store.update_evaluation(evaluation["id"], started_at=evaluation.get("started_at") or now, phase="running")
                    if self._start_instance(evaluation, inst, now):
                        active_global += 1
                        running += 1
                        changed = True
                    else:
                        changed = True
            for evaluation_summary in self.store.list_evaluations():
                if evaluation_summary["phase"] not in TERMINAL_PHASES and not evaluation_summary["cancel_requested"]:
                    self._finalize_evaluation(evaluation_summary["id"], now)
            if now - self._last_gc >= float(self.settings.gc_interval_seconds):
                self._last_gc = now
                self._gc_orphans()
            self.last_tick_at = now
            return changed
        except Exception as exc:  # noqa: BLE001
            self.reconcile_errors += 1
            self.last_tick_error = str(exc)
            return False
        finally:
            self._lock.release()

    # --------------------------------------------------------------- metrics
    def metrics_text(self) -> str:
        lines: list[str] = []

        def metric(name: str, help_text: str, samples: list[tuple[str, float]]):
            lines.append(f"# HELP {name} {help_text}")
            lines.append(f"# TYPE {name} gauge")
            for labels, value in samples:
                suffix = f"{{{labels}}}" if labels else ""
                lines.append(f"{name}{suffix} {value}")

        eval_phases = Counter(e["phase"] for e in self.store.list_evaluations())
        metric(
            "swebench_evaluations_total",
            "Evaluations by phase.",
            [(f'phase="{p}"', c) for p, c in sorted(eval_phases.items())],
        )
        outcome_counter: Counter[tuple[str, str]] = Counter()
        state_counter: Counter[str] = Counter()
        for evaluation in self.store.list_evaluations():
            for inst in self.store.list_instances(evaluation["id"]):
                state_counter[inst["state"]] += 1
                if inst.get("outcome"):
                    outcome_counter[(inst["outcome"], inst.get("failure_reason") or "")] += 1
        metric(
            "swebench_instances_total",
            "Finished SWE-bench instances by outcome and failure reason.",
            [
                (f'outcome="{o}",failure_reason="{r}"', c)
                for (o, r), c in sorted(outcome_counter.items())
            ],
        )
        lines.append("# HELP swebench_instances_in_flight Instances currently pending or running.")
        lines.append("# TYPE swebench_instances_in_flight gauge")
        for state, count in sorted(state_counter.items()):
            lines.append(f'swebench_instances_in_flight{{state="{state}"}} {count}')
        lines.append("# HELP swebench_reconcile_errors_total Reconciliation errors since process start.")
        lines.append("# TYPE swebench_reconcile_errors_total counter")
        lines.append(f"swebench_reconcile_errors_total {self.reconcile_errors}")
        lines.append("# HELP swebench_jobs_created_total Instance Jobs created since process start.")
        lines.append("# TYPE swebench_jobs_created_total counter")
        lines.append(f"swebench_jobs_created_total {self.jobs_created}")
        lines.append("# HELP swebench_jobs_cleaned_total Instance Jobs/cleanup operations since process start.")
        lines.append("# TYPE swebench_jobs_cleaned_total counter")
        lines.append(f"swebench_jobs_cleaned_total {self.jobs_cleaned}")
        lines.append("# HELP swebench_last_tick_timestamp_seconds Last reconciliation tick.")
        lines.append("# TYPE swebench_last_tick_timestamp_seconds gauge")
        lines.append(f"swebench_last_tick_timestamp_seconds {self.last_tick_at or 0}")
        return "\n".join(lines) + "\n"
