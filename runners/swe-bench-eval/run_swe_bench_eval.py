#!/usr/bin/env python3
"""Argus Runner「swe-bench-eval」客户端实现（仅 stdlib）。

它只负责 Argus 契约和 swe-bench-service HTTP 调用；实例 Pod、判分、重试都在
独立服务端完成。token 不写日志/产物/argv。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import signal
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

RUNNER_NAME = "swe-bench-eval"
RUNNER_VERSION = "0.1.0"
SCHEMA_VERSION = "2.0"

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2
EXIT_CANCELED = 143

CODE_VALIDATION_ERROR = "VALIDATION_ERROR"
CODE_EXECUTOR_UNAVAILABLE = "EXECUTOR_UNAVAILABLE"
CODE_INTERNAL_ERROR = "INTERNAL_ERROR"
CODE_CANCELED = "CANCELED"

DEFAULT_DATASET = "SWE-bench_Verified"
DEFAULT_REVISION = "78f471bf655a3137b2e8a75af1501690ec009ec3"
MAX_PREDICTIONS_BYTES = 64 * 1024 * 1024
MAX_PATCH_BYTES = 8 * 1024 * 1024


class ParamError(Exception):
    """Invalid input/config: write failed result with VALIDATION_ERROR, exit 2."""


class ServiceUnavailable(Exception):
    """Transport/5xx failure after bounded retries."""


class ServiceHTTPError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


CANCEL_EVENT = threading.Event()


def _handle_signal(_signum, _frame):
    CANCEL_EVENT.set()


def now_rfc3339() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(message: str, output_dir: Path | None = None) -> None:
    line = f"[{now_rfc3339()}] [swe-bench-eval] {message}"
    print(line, flush=True)
    if output_dir is not None:
        try:
            with (output_dir / "logs" / "runner.log").open("a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        except OSError:
            pass


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _as_positive_int(name: str, value: Any, default: int, minimum: int, maximum: int) -> int:
    if value is None:
        value = default
    if not _is_int(value) or value < minimum or value > maximum:
        raise ParamError(f"{name} 必须是 {minimum}..{maximum} 的整数，得到 {value!r}")
    return value


def resolve_params_path(argv: list[str]) -> Path | None:
    explicit: str | None = None
    rest: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--help" or arg == "-h":
            print(__doc__)
            print("用法: run.sh [--params-file <jsonl>]")
            raise SystemExit(EXIT_USAGE)
        if arg == "--params-file":
            if i + 1 >= len(argv):
                raise ParamError("--params-file 缺少路径")
            explicit = argv[i + 1]
            i += 2
            continue
        if arg.startswith("--params-file="):
            explicit = arg.split("=", 1)[1]
            i += 1
            continue
        rest.append(arg)
        i += 1
    if rest:
        raise ParamError(f"不支持的参数：{' '.join(rest)}")
    if explicit:
        path = Path(explicit)
        if not path.is_file():
            raise ParamError(f"--params-file 指向的文件不存在：{explicit}")
        return path
    env_path = os.environ.get("AG_PARAMS_FILE", "").strip()
    if env_path:
        path = Path(env_path)
        if not path.is_file():
            raise ParamError(f"AG_PARAMS_FILE 指向的文件不存在：{env_path}")
        return path
    default = Path("/workspace/input/params.jsonl")
    if default.is_file():
        return default
    return None


def load_params(path: Path | None) -> dict[str, Any]:
    if path is None:
        return {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ParamError(f"无法读取参数文件：{exc}") from exc
    records: list[tuple[int, dict[str, Any]]] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ParamError(f"输入第 {lineno} 行不是合法 JSON：{exc}") from exc
        if not isinstance(obj, dict):
            raise ParamError(f"输入第 {lineno} 行必须是 JSON 对象")
        records.append((lineno, obj))
    if len(records) > 1:
        raise ParamError(
            f"input_cardinality=single：最多一条有效 JSON 记录，第 {records[1][0]} 行出现第二条"
        )
    return records[0][1] if records else {}


def load_predictions(path_text: str) -> list[dict[str, Any]]:
    if not isinstance(path_text, str) or not path_text.strip():
        raise ParamError("缺少必填参数 predictions_path")
    path = Path(path_text)
    if not path.is_file():
        raise ParamError(f"predictions_path 不存在或不是文件：{path_text}")
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise ParamError(f"无法读取 predictions_path：{exc}") from exc
    if size > MAX_PREDICTIONS_BYTES:
        raise ParamError(f"predictions_path 超过 {MAX_PREDICTIONS_BYTES} 字节：{size}")
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ParamError(f"无法读取 predictions_path：{exc}") from exc
    by_id: dict[str, dict[str, Any]] = {}
    for lineno, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ParamError(f"predictions 第 {lineno} 行不是合法 JSON：{exc}") from exc
        if not isinstance(obj, dict):
            raise ParamError(f"predictions 第 {lineno} 行必须是 JSON 对象")
        iid = obj.get("instance_id")
        if not isinstance(iid, str) or not iid.strip():
            raise ParamError(f"predictions 第 {lineno} 行缺少有效 instance_id")
        iid = iid.strip()
        if iid in by_id:
            raise ParamError(f"predictions 第 {lineno} 行 instance_id 重复：{iid}")
        patch = obj.get("model_patch")
        if patch is None:
            patch = ""
        if not isinstance(patch, str):
            raise ParamError(f"predictions 第 {lineno} 行 model_patch 必须是字符串或 null")
        if len(patch.encode("utf-8")) > MAX_PATCH_BYTES:
            raise ParamError(f"predictions 第 {lineno} 行 model_patch 超过 {MAX_PATCH_BYTES} 字节")
        model = obj.get("model_name_or_path", "unknown")
        if not isinstance(model, str) or not model:
            raise ParamError(f"predictions 第 {lineno} 行 model_name_or_path 必须是非空字符串")
        by_id[iid] = {"instance_id": iid, "model_name_or_path": model, "model_patch": patch}
    if not by_id:
        raise ParamError("predictions 文件没有任何有效预测记录")
    return list(by_id.values())


def validate_config(params: dict[str, Any]) -> dict[str, Any]:
    allowed = {
        "predictions_path",
        "dataset",
        "dataset_revision",
        "instance_ids",
        "max_parallel",
        "timeout_seconds",
        "poll_interval_seconds",
        "request_timeout_seconds",
        "download_logs",
    }
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise ParamError(f"未声明字段：{', '.join(unknown)}")
    dataset = params.get("dataset", DEFAULT_DATASET)
    if not isinstance(dataset, str) or not dataset.strip():
        raise ParamError("dataset 必须是非空字符串")
    revision = params.get("dataset_revision", DEFAULT_REVISION)
    if not isinstance(revision, str) or not revision.strip():
        raise ParamError("dataset_revision 必须是非空字符串")
    predictions_path = params.get("predictions_path")
    if not isinstance(predictions_path, str) or not predictions_path.strip():
        raise ParamError("缺少必填参数 predictions_path")
    raw_ids = params.get("instance_ids", [])
    if raw_ids is None:
        raw_ids = []
    if not isinstance(raw_ids, list) or any(not isinstance(x, str) or not x.strip() for x in raw_ids):
        raise ParamError("instance_ids 必须是非空字符串数组")
    if len(set(raw_ids)) != len(raw_ids):
        raise ParamError("instance_ids 含重复值")
    if not _is_int(params.get("max_parallel", 4)):
        raise ParamError("max_parallel 必须是整数")
    max_parallel = _as_positive_int("max_parallel", params.get("max_parallel"), 4, 1, 128)
    timeout_seconds = _as_positive_int("timeout_seconds", params.get("timeout_seconds"), 1800, 1, 86400)
    poll_interval = _as_positive_int("poll_interval_seconds", params.get("poll_interval_seconds"), 5, 1, 60)
    request_timeout = _as_positive_int(
        "request_timeout_seconds", params.get("request_timeout_seconds"), 30, 3, 600
    )
    download_logs = params.get("download_logs", True)
    if not isinstance(download_logs, bool):
        raise ParamError("download_logs 必须是布尔值")
    url = os.environ.get("AG_SWE_BENCH_SERVICE_URL", "").strip().rstrip("/")
    if not url:
        raise ParamError("缺少环境变量 AG_SWE_BENCH_SERVICE_URL")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ParamError("AG_SWE_BENCH_SERVICE_URL 必须是 http(s)://host[:port] 形式的基地址")
    token = os.environ.get("SWE_BENCH_SERVICE_TOKEN", "").strip()
    if not token:
        raise ParamError("缺少环境变量 SWE_BENCH_SERVICE_TOKEN（通过 Task secret 注入）")
    predictions = load_predictions(predictions_path)
    if raw_ids:
        wanted = set(raw_ids)
        predictions = [p for p in predictions if p["instance_id"] in wanted]
        if not predictions:
            raise ParamError("过滤 instance_ids 后 predictions 文件没有任何匹配记录")
    return {
        "dataset": dataset.strip(),
        "dataset_revision": revision.strip(),
        "predictions_path": predictions_path.strip(),
        "instance_ids": raw_ids,
        "max_parallel": max_parallel,
        "timeout_seconds": timeout_seconds,
        "poll_interval_seconds": poll_interval,
        "request_timeout_seconds": request_timeout,
        "download_logs": download_logs,
        "service_url": url,
        "predictions": predictions,
    }


def make_evaluation_id(context: dict[str, Any]) -> str:
    raw = f"{context['task_id']}:{context['attempt_no']}:{context['runner_seq']}"
    cleaned = re.sub(r"[^A-Za-z0-9._:-]+", "-", raw)
    cleaned = cleaned.lstrip("._:-") or "local"
    if len(cleaned) > 120:
        cleaned = cleaned[:111] + "-" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
    return cleaned


class ServiceClient:
    def __init__(self, base_url: str, token: str, request_timeout: int = 30, attempts: int = 3):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.request_timeout = request_timeout
        self.attempts = max(1, attempts)

    def _raw_request(
        self, method: str, path: str, body: dict[str, Any] | None = None, *, idempotency_key: str | None = None
    ) -> bytes:
        url = self.base_url + path
        data = None
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/json"}
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.request_timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            raw = b""
            try:
                raw = exc.read()
                payload = json.loads(raw.decode("utf-8", "replace"))
            except Exception:  # noqa: BLE001
                payload = {}
            error = payload.get("error") if isinstance(payload, dict) else None
            if isinstance(error, dict):
                code = str(error.get("code") or "HTTP_ERROR")
                message = str(error.get("message") or exc.reason or "")
            else:
                detail = payload.get("detail") if isinstance(payload, dict) else None
                code = "HTTP_ERROR"
                message = str(detail or exc.reason or "")
            if exc.code == 429 or 500 <= exc.code < 600:
                raise ServiceUnavailable(f"服务返回 HTTP {exc.code}：{message[:300]}") from exc
            raise ServiceHTTPError(exc.code, code, message[:1000]) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ServiceUnavailable(f"服务调用失败：{exc}") from exc

    def _request(
        self, method: str, path: str, body: dict[str, Any] | None = None, *, idempotency_key: str | None = None
    ) -> bytes:
        last_error: Exception | None = None
        for attempt in range(1, self.attempts + 1):
            try:
                return self._raw_request(method, path, body, idempotency_key=idempotency_key)
            except ServiceUnavailable as exc:
                last_error = exc
                if attempt < self.attempts:
                    time.sleep(min(4.0, 0.5 * (2 ** (attempt - 1))))
        raise ServiceUnavailable(str(last_error))

    def _json(self, method: str, path: str, body: dict[str, Any] | None = None, *, idempotency_key: str | None = None) -> Any:
        raw = self._request(method, path, body, idempotency_key=idempotency_key)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            raise ServiceUnavailable(f"服务响应不是合法 JSON：{exc}") from exc

    def submit(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._json("POST", "/v1/evaluations", payload, idempotency_key=payload["evaluation_id"])

    def get_evaluation(self, evaluation_id: str) -> dict[str, Any]:
        return self._json("GET", f"/v1/evaluations/{urllib.parse.quote(evaluation_id, safe='')}")

    def get_report(self, evaluation_id: str) -> dict[str, Any]:
        return self._json("GET", f"/v1/evaluations/{urllib.parse.quote(evaluation_id, safe='')}/report")

    def get_instances(self, evaluation_id: str) -> list[dict[str, Any]]:
        data = self._json("GET", f"/v1/evaluations/{urllib.parse.quote(evaluation_id, safe='')}/instances")
        instances = data.get("instances") if isinstance(data, dict) else None
        if not isinstance(instances, list):
            raise ServiceUnavailable("服务 instances 响应格式不正确")
        return instances

    def get_logs(self, evaluation_id: str, instance_id: str) -> str:
        raw = self._request(
            "GET",
            f"/v1/evaluations/{urllib.parse.quote(evaluation_id, safe='')}/instances/"
            f"{urllib.parse.quote(instance_id, safe='')}/logs",
        )
        return raw.decode("utf-8", "replace")

    def cancel(self, evaluation_id: str) -> None:
        try:
            self._raw_request(
                "DELETE", f"/v1/evaluations/{urllib.parse.quote(evaluation_id, safe='')}"
            )
        except ServiceHTTPError as exc:
            if exc.status not in {404, 409}:
                raise


def _percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    pos = (len(ordered) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo), 3)


def _rate(numerator: Any, denominator: Any) -> float | None:
    try:
        den = int(denominator)
        num = int(numerator)
    except (TypeError, ValueError):
        return None
    if den <= 0:
        return None
    return round(num / den, 6)


def build_metrics(report: dict[str, Any], instances: list[dict[str, Any]], cfg: dict[str, Any]) -> list[dict[str, Any]]:
    labels = {
        "dataset": cfg["dataset"],
        "split": "test",
        "dataset_revision": cfg["dataset_revision"],
    }
    total = report.get("total_instances")
    metrics: list[dict[str, Any]] = []
    for name, key in (
        ("resolved_rate", "resolved_instances"),
        ("completed_rate", "completed_instances"),
        ("infra_failure_rate", "infra_failure_instances"),
        ("empty_patch_rate", "empty_patch_instances"),
    ):
        metrics.append(
            {
                "name": name,
                "value": _rate(report.get(key), total),
                "unit": "ratio",
                "statistic": "mean",
                "sample_size": int(total) if isinstance(total, int) and total > 0 else 0,
                "labels": dict(labels),
            }
        )
    durations = [float(i["duration_ms"]) for i in instances if isinstance(i.get("duration_ms"), (int, float))]
    for stat, q in (("p50", 0.5), ("p95", 0.95)):
        metrics.append(
            {
                "name": "instance_duration",
                "value": _percentile(durations, q),
                "unit": "ms",
                "statistic": stat,
                "sample_size": len(durations),
                "labels": dict(labels),
            }
        )
    waits = [float(i["queue_wait_ms"]) for i in instances if isinstance(i.get("queue_wait_ms"), (int, float))]
    for stat, q in (("p50", 0.5), ("p95", 0.95)):
        metrics.append(
            {
                "name": "queue_wait",
                "value": _percentile(waits, q),
                "unit": "ms",
                "statistic": stat,
                "sample_size": len(waits),
                "labels": dict(labels),
            }
        )
    return metrics


def list_artifacts(output_dir: Path) -> list[dict[str, Any]]:
    artifacts: list[dict[str, Any]] = []
    raw_dir = output_dir / "raw"
    if not raw_dir.is_dir():
        return artifacts
    for path in sorted(p for p in raw_dir.rglob("*") if p.is_file()):
        rel = path.relative_to(output_dir).as_posix()
        artifacts.append({"name": rel, "path": rel, "size_bytes": path.stat().st_size})
    return artifacts


def write_result(output_dir: Path, result: dict[str, Any]) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / "result.json"
    tmp = output_dir / "result.json.tmp"
    tmp.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def base_result(context: dict[str, Any]) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "task_id": context["task_id"],
        "attempt_no": context["attempt_no"],
        "runner_seq": context["runner_seq"],
        "runner": {
            "name": RUNNER_NAME,
            "version": RUNNER_VERSION,
            "image_ref": context.get("image_ref") or "unknown",
        },
        "status": "failed",
        "started_at": context["started_at"],
        "finished_at": context["started_at"],
        "duration_ms": 0,
        "workload": {},
        "metrics": [],
        "error": None,
        "artifacts": [],
        "notes": "",
        "metadata": {"tool": "swe-bench-service-client", "tool_version": RUNNER_VERSION, "runner": RUNNER_NAME},
    }


def finish_result(
    output_dir: Path,
    context: dict[str, Any],
    *,
    status: str,
    error: dict[str, Any] | None,
    metrics: list[dict[str, Any]] | None = None,
    workload: dict[str, Any] | None = None,
    notes: str = "",
    metadata: dict[str, Any] | None = None,
    started_monotonic: float,
) -> None:
    finished = now_rfc3339()
    result = base_result(context)
    result.update(
        {
            "status": status,
            "finished_at": finished,
            "duration_ms": max(0, int((time.monotonic() - started_monotonic) * 1000)),
            "workload": workload or {},
            "metrics": metrics or [],
            "error": error,
            "artifacts": list_artifacts(output_dir),
            "notes": notes,
            "metadata": {**result["metadata"], **(metadata or {})},
        }
    )
    write_result(output_dir, result)


def fetch_and_write_results(
    client: ServiceClient, evaluation_id: str, output_dir: Path, cfg: dict[str, Any]
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    report = client.get_report(evaluation_id)
    instances = client.get_instances(evaluation_id)
    raw_dir = output_dir / "raw"
    logs_dir = raw_dir / "logs"
    raw_dir.mkdir(parents=True, exist_ok=True)
    (raw_dir / "results.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    with (raw_dir / "instances.jsonl").open("w", encoding="utf-8") as fh:
        for item in instances:
            fh.write(json.dumps(item, ensure_ascii=False, sort_keys=True) + "\n")
    if cfg.get("download_logs"):
        logs_dir.mkdir(parents=True, exist_ok=True)
        for item in instances:
            if not item.get("has_log"):
                continue
            iid = str(item.get("instance_id") or "unknown")
            safe = re.sub(r"[^A-Za-z0-9._-]+", "_", iid)[:120]
            try:
                text = client.get_logs(evaluation_id, iid)
                (logs_dir / f"{safe}.log").write_text(text, encoding="utf-8")
            except (ServiceHTTPError, ServiceUnavailable) as exc:
                log(f"拉取 {iid} 日志失败（不改变评测结果）：{exc}", output_dir)
    return report, instances


def run_evaluation(
    cfg: dict[str, Any],
    context: dict[str, Any],
    output_dir: Path,
    *,
    started_monotonic: float,
    client: ServiceClient | None = None,
    cancel_event: threading.Event | None = None,
    sleep_fn: Callable[[float], None] | None = None,
) -> tuple[int, dict[str, Any] | None]:
    cancel_event = cancel_event or CANCEL_EVENT
    sleep_fn = sleep_fn or (lambda seconds: cancel_event.wait(seconds))
    client = client or ServiceClient(cfg["service_url"], os.environ.get("SWE_BENCH_SERVICE_TOKEN", ""), cfg["request_timeout_seconds"])
    evaluation_id = make_evaluation_id(context)
    payload: dict[str, Any] = {
        "evaluation_id": evaluation_id,
        "dataset": {
            "name": cfg["dataset"],
            "revision": cfg["dataset_revision"],
            "split": "test",
        },
        "predictions": cfg["predictions"],
        "max_parallel": cfg["max_parallel"],
        "timeout_seconds": cfg["timeout_seconds"],
    }
    if cfg.get("instance_ids"):
        payload["instance_ids"] = cfg["instance_ids"]
    log(
        f"提交评测 evaluation_id={evaluation_id} dataset={cfg['dataset']} predictions={len(cfg['predictions'])} "
        f"max_parallel={cfg['max_parallel']} timeout={cfg['timeout_seconds']}s",
        output_dir,
    )
    try:
        client.submit(payload)
    except ServiceHTTPError as exc:
        if exc.status in {400, 401, 403, 422}:
            raise ParamError(f"服务拒绝请求（{exc.status} {exc.code}）：{exc.message}") from exc
        raise
    try:
        last_phase = ""
        last_counts: Any = None
        while True:
            if cancel_event.is_set():
                log("收到取消信号，通知服务取消并清理实例 Pod", output_dir)
                try:
                    client.cancel(evaluation_id)
                except Exception as exc:  # noqa: BLE001
                    log(f"通知服务取消失败：{exc}", output_dir)
                return EXIT_CANCELED, None
            state = client.get_evaluation(evaluation_id)
            phase = state.get("phase")
            counts = state.get("counts")
            if phase != last_phase or counts != last_counts:
                log(f"评测状态 phase={phase} counts={json.dumps(counts, ensure_ascii=False)}", output_dir)
                last_phase, last_counts = phase, counts
            if phase == "succeeded":
                break
            if phase in {"failed", "canceled"}:
                message = state.get("error") or f"服务评测终态 {phase}"
                code = CODE_CANCELED if phase == "canceled" else CODE_INTERNAL_ERROR
                finish_result(
                    output_dir,
                    context,
                    status="failed",
                    error={"code": code, "message": str(message)[:1000], "retryable": False},
                    workload={"dataset": cfg["dataset"], "dataset_revision": cfg["dataset_revision"], "evaluation_id": evaluation_id},
                    notes=f"服务评测未成功完成（phase={phase}）",
                    metadata={"evaluation_id": evaluation_id},
                    started_monotonic=started_monotonic,
                )
                return (EXIT_CANCELED if phase == "canceled" else EXIT_FAILED), None
            sleep_fn(cfg["poll_interval_seconds"])
        report, instances = fetch_and_write_results(client, evaluation_id, output_dir, cfg)
        metrics = build_metrics(report, instances, cfg)
        notes = (
            f"SWE-bench 评测完成：总 {report.get('total_instances', 0)}，"
            f"resolved {report.get('resolved_instances', 0)}，unresolved {report.get('unresolved_instances', 0)}，"
            f"infra_failure {report.get('infra_failure_instances', 0)}，empty_patch {report.get('empty_patch_instances', 0)}，"
            f"error {report.get('error_instances', 0)}；未通过测试是评测结果，不是 Runner 执行失败。"
        )
        if report.get("infra_failure_instances") or report.get("error_instances"):
            notes += " 存在实例错误，请按 failure_reasons 排查环境/镜像/资源问题。"
        workload = {
            "dataset": cfg["dataset"],
            "dataset_revision": cfg["dataset_revision"],
            "predictions_path": cfg["predictions_path"],
            "evaluation_id": evaluation_id,
            "max_parallel": cfg["max_parallel"],
            "timeout_seconds": cfg["timeout_seconds"],
            "total_instances": report.get("total_instances", 0),
            "submitted_instances": report.get("submitted_instances", 0),
            "completed_instances": report.get("completed_instances", 0),
            "resolved_instances": report.get("resolved_instances", 0),
            "unresolved_instances": report.get("unresolved_instances", 0),
            "infra_failure_instances": report.get("infra_failure_instances", 0),
            "ambiguous_failure_instances": report.get("ambiguous_failure_instances", 0),
            "empty_patch_instances": report.get("empty_patch_instances", 0),
            "error_instances": report.get("error_instances", 0),
        }
        finish_result(
            output_dir,
            context,
            status="succeeded",
            error=None,
            metrics=metrics,
            workload=workload,
            notes=notes,
            metadata={"evaluation_id": evaluation_id, "dataset_revision": cfg["dataset_revision"], "service_url": cfg["service_url"]},
            started_monotonic=started_monotonic,
        )
        log(
            f"完成：status=succeeded resolved={report.get('resolved_instances', 0)}/"
            f"{report.get('total_instances', 0)}",
            output_dir,
        )
        return EXIT_OK, report
    except ParamError:
        raise
    except ServiceHTTPError:
        raise


def main(argv: list[str]) -> int:
    started_monotonic = time.monotonic()
    output_dir = Path(os.environ.get("AG_OUTPUT_DIR") or "/workspace/output")
    try:
        output_dir.mkdir(parents=True, exist_ok=True)
        (output_dir / "logs").mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        print(f"[swe-bench-eval] 无法创建产物目录 {output_dir}：{exc}", file=sys.stderr)
        return EXIT_USAGE
    task_id = os.environ.get("AG_TASK_ID") or "local"
    try:
        attempt_no = int(os.environ.get("AG_ATTEMPT") or 1)
    except ValueError:
        attempt_no = 1
    try:
        runner_seq = int(os.environ.get("AG_RUNNER_SEQ") or 1)
    except ValueError:
        runner_seq = 1
    context = {
        "task_id": task_id,
        "attempt_no": attempt_no,
        "runner_seq": runner_seq,
        "image_ref": os.environ.get("AG_RUNNER_IMAGE") or "unknown",
        "started_at": now_rfc3339(),
    }
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)
    cfg: dict[str, Any] | None = None
    try:
        params_path = resolve_params_path(argv)
        params = load_params(params_path)
        cfg = validate_config(params)
        code, _ = run_evaluation(cfg, context, output_dir, started_monotonic=started_monotonic)
        if code == EXIT_CANCELED and not (output_dir / "result.json").is_file():
            finish_result(
                output_dir,
                context,
                status="failed",
                error={"code": CODE_CANCELED, "message": "评测被取消；已请求服务清理实例 Pod。", "retryable": False},
                workload=cfg and {"dataset": cfg["dataset"], "dataset_revision": cfg["dataset_revision"]},
                notes="Runner 收到取消信号",
                started_monotonic=started_monotonic,
            )
        return code
    except ParamError as exc:
        finish_result(
            output_dir,
            context,
            status="failed",
            error={"code": CODE_VALIDATION_ERROR, "message": str(exc)[:1000], "retryable": False},
            notes="输入/配置校验失败",
            started_monotonic=started_monotonic,
        )
        return EXIT_USAGE
    except ServiceHTTPError as exc:
        if exc.status in {400, 401, 403, 422}:
            code_ = CODE_VALIDATION_ERROR
            exit_code = EXIT_USAGE
        else:
            code_ = CODE_EXECUTOR_UNAVAILABLE
            exit_code = EXIT_FAILED
        finish_result(
            output_dir,
            context,
            status="failed",
            error={"code": code_, "message": f"服务返回 HTTP {exc.status} {exc.code}：{exc.message}"[:1000], "retryable": False},
            notes="swe-bench-service 请求失败",
            started_monotonic=started_monotonic,
        )
        return exit_code
    except ServiceUnavailable as exc:
        finish_result(
            output_dir,
            context,
            status="failed",
            error={"code": CODE_EXECUTOR_UNAVAILABLE, "message": str(exc)[:1000], "retryable": True},
            notes="swe-bench-service 不可用或重试耗尽",
            started_monotonic=started_monotonic,
        )
        return EXIT_FAILED
    except Exception as exc:  # noqa: BLE001
        finish_result(
            output_dir,
            context,
            status="failed",
            error={"code": CODE_INTERNAL_ERROR, "message": str(exc)[:1000], "retryable": False},
            notes="Runner 内部错误",
            started_monotonic=started_monotonic,
        )
        return EXIT_FAILED


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
