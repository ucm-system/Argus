"""SWE-bench service evaluation client used by the single swe-bench Runner.

After rollout produces ``predictions.jsonl`` in AG_OUTPUT_DIR, the same Runner
submits it to swe-bench-service, waits for per-instance K8s evaluation Jobs,
and writes the quality artifacts/metrics next to the rollout/LLM performance
outputs. No second Runner or shared-storage handoff is required.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

DEFAULT_DATASET = "SWE-bench_Verified"
DEFAULT_REVISION = "78f471bf655a3137b2e8a75af1501690ec009ec3"
MAX_PREDICTIONS_BYTES = 64 * 1024 * 1024
MAX_PATCH_BYTES = 8 * 1024 * 1024


class EvalParamError(ValueError):
    """Invalid evaluation parameters, env or predictions."""


class ServiceUnavailable(Exception):
    """swe-bench-service is unreachable or returned a transient error."""


class ServiceHTTPError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(f"HTTP {status} {code}: {message}")
        self.status = status
        self.code = code
        self.message = message


def validate_environment(env_cfg: dict[str, Any]) -> tuple[str, str]:
    url = str(env_cfg.get("swe_service_url") or "").strip().rstrip("/")
    if not url:
        raise EvalParamError("缺少环境变量 AG_SWE_BENCH_SERVICE_URL（rollout Pod 与评测都需要）")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise EvalParamError("AG_SWE_BENCH_SERVICE_URL 必须是 http(s)://host[:port] 形式的基地址")
    token = str(env_cfg.get("swe_service_token") or "").strip()
    if not token:
        raise EvalParamError("缺少环境变量 SWE_BENCH_SERVICE_TOKEN（通过 Task secret 注入；rollout Pod 与评测都需要）")
    return url, token


def load_predictions(path_text: str | Path) -> list[dict[str, Any]]:
    path = Path(path_text)
    if not path.is_file():
        raise EvalParamError(f"predictions 文件不存在：{path_text}")
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise EvalParamError(f"无法读取 predictions 文件：{exc}") from exc
    if size > MAX_PREDICTIONS_BYTES:
        raise EvalParamError(f"predictions 文件超过 {MAX_PREDICTIONS_BYTES} 字节：{size}")
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise EvalParamError(f"无法读取 predictions 文件：{exc}") from exc
    by_id: dict[str, dict[str, Any]] = {}
    for lineno, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as exc:
            raise EvalParamError(f"predictions 第 {lineno} 行不是合法 JSON：{exc}") from exc
        if not isinstance(obj, dict):
            raise EvalParamError(f"predictions 第 {lineno} 行必须是 JSON 对象")
        iid = obj.get("instance_id")
        if not isinstance(iid, str) or not iid.strip():
            raise EvalParamError(f"predictions 第 {lineno} 行缺少有效 instance_id")
        iid = iid.strip()
        if iid in by_id:
            raise EvalParamError(f"predictions 第 {lineno} 行 instance_id 重复：{iid}")
        patch = obj.get("model_patch")
        if patch is None:
            patch = ""
        if not isinstance(patch, str):
            raise EvalParamError(f"predictions 第 {lineno} 行 model_patch 必须是字符串或 null")
        if len(patch.encode("utf-8")) > MAX_PATCH_BYTES:
            raise EvalParamError(f"predictions 第 {lineno} 行 model_patch 超过 {MAX_PATCH_BYTES} 字节")
        model = obj.get("model_name_or_path", "unknown")
        if not isinstance(model, str) or not model:
            raise EvalParamError(f"predictions 第 {lineno} 行 model_name_or_path 必须是非空字符串")
        by_id[iid] = {"instance_id": iid, "model_name_or_path": model, "model_patch": patch}
    if not by_id:
        raise EvalParamError("predictions 文件没有任何有效预测记录")
    return list(by_id.values())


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

    def stream_logs(self, evaluation_id: str, instance_id: str, attempt: int | None = None):
        params: dict[str, str] = {"follow": "true"}
        if attempt is not None:
            params["attempt"] = str(attempt)
        url = (
            f"{self.base_url}/v1/evaluations/{urllib.parse.quote(evaluation_id, safe='')}/instances/"
            f"{urllib.parse.quote(instance_id, safe='')}/logs/stream?{urllib.parse.urlencode(params)}"
        )
        req = urllib.request.Request(
            url,
            headers={"Authorization": f"Bearer {self.token}", "Accept": "application/x-ndjson"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=max(15, self.request_timeout)) as resp:
                for raw in resp:
                    line = raw.decode("utf-8", "replace").strip()
                    if not line:
                        continue
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(event, dict):
                        yield event
        except urllib.error.HTTPError as exc:
            raw = b""
            try:
                raw = exc.read()
                payload = json.loads(raw.decode("utf-8", "replace"))
            except Exception:  # noqa: BLE001
                payload = {}
            error = payload.get("error") if isinstance(payload, dict) else None
            code = str(error.get("code") or "HTTP_ERROR") if isinstance(error, dict) else "HTTP_ERROR"
            message = str(error.get("message") or exc.reason or "") if isinstance(error, dict) else str(exc.reason or "")
            if exc.code == 429 or 500 <= exc.code < 600:
                raise ServiceUnavailable(f"服务返回 HTTP {exc.code}：{message[:300]}") from exc
            raise ServiceHTTPError(exc.code, code, message[:1000]) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ServiceUnavailable(f"日志流失败：{exc}") from exc

    def cancel(self, evaluation_id: str) -> None:
        try:
            self._raw_request("DELETE", f"/v1/evaluations/{urllib.parse.quote(evaluation_id, safe='')}")
        except ServiceHTTPError as exc:
            if exc.status not in {404, 409}:
                raise

    # ------------------------------------------------- rollout session API
    def create_rollout(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._json("POST", "/v1/rollout-sessions", payload)

    def get_rollout(self, rollout_id: str) -> dict[str, Any]:
        return self._json("GET", f"/v1/rollout-sessions/{urllib.parse.quote(rollout_id, safe='')}")

    def exec_rollout(self, rollout_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._json("POST", f"/v1/rollout-sessions/{urllib.parse.quote(rollout_id, safe='')}/exec", payload)

    def delete_rollout(self, rollout_id: str) -> dict[str, Any]:
        return self._json("DELETE", f"/v1/rollout-sessions/{urllib.parse.quote(rollout_id, safe='')}")


def _percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    pos = (len(ordered) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo), 3)


def _rate(numerator: Any, denominator: Any) -> float | None:
    if isinstance(numerator, bool) or isinstance(denominator, bool):
        return None
    if not isinstance(numerator, (int, float)) or not isinstance(denominator, (int, float)):
        return None
    if denominator <= 0:
        return None
    return round(float(numerator) / float(denominator), 6)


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


def fetch_and_write_results(
    client: ServiceClient, evaluation_id: str, output_dir: Path, cfg: dict[str, Any], log_fn: Callable[[str], None]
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
                log_fn(f"拉取 {iid} 日志失败（不改变评测结果）：{exc}")
    return report, instances


MAX_FORWARDED_LIVE_LINES = 200


def _follow_live_logs(
    client: ServiceClient,
    evaluation_id: str,
    instance_id: str,
    attempt: int,
    output_dir: Path,
    log_fn: Callable[[str], None],
) -> None:
    """Collect one instance/attempt's live test log without mixing streams."""
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", instance_id)[:120]
    directory = output_dir / "raw" / "logs-live"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{safe}.try-{attempt}.log"
    forwarded = 0
    try:
        with path.open("a", encoding="utf-8") as fh:
            for event in client.stream_logs(evaluation_id, instance_id, attempt):
                event_type = event.get("type")
                if event_type == "log":
                    text = str(event.get("text") or "")
                    if not text:
                        continue
                    fh.write(text)
                    fh.flush()
                    if forwarded < MAX_FORWARDED_LIVE_LINES:
                        for line in text.splitlines():
                            if not line.strip():
                                continue
                            log_fn(f"评测日志 [{instance_id}] {line[:500]}")
                            forwarded += 1
                            if forwarded >= MAX_FORWARDED_LIVE_LINES:
                                break
                elif event_type == "done":
                    break
    except Exception as exc:  # noqa: BLE001
        log_fn(f"读取 {instance_id} 实时评测日志中断（最终日志仍会收集）：{exc}")


def run_evaluation(
    cfg: dict[str, Any],
    context: dict[str, Any],
    output_dir: Path,
    *,
    cancel_event: threading.Event,
    log_fn: Callable[[str], None],
) -> dict[str, Any]:
    """Submit predictions and wait for the service evaluation.

    Returns a dict with status succeeded/failed/canceled, plus metrics,
    workload, notes, metadata and report/instances when available. Caller maps
    failures into the single combined result.json.
    """
    evaluation_id = make_evaluation_id(context)
    client = ServiceClient(cfg["service_url"], cfg["token"], cfg["eval_request_timeout_seconds"])
    payload: dict[str, Any] = {
        "evaluation_id": evaluation_id,
        "dataset": {
            "name": cfg["dataset"],
            "revision": cfg["dataset_revision"],
            "split": "test",
        },
        "predictions": cfg["predictions"],
        "max_parallel": cfg["max_parallel"],
        "timeout_seconds": cfg["eval_timeout_seconds"],
    }
    if cfg.get("instance_ids"):
        payload["instance_ids"] = cfg["instance_ids"]
    log_fn(
        f"提交评测 evaluation_id={evaluation_id} dataset={cfg['dataset']} predictions={len(cfg['predictions'])} "
        f"max_parallel={cfg['max_parallel']} timeout={cfg['eval_timeout_seconds']}s"
    )
    try:
        client.submit(payload)
    except ServiceHTTPError as exc:
        if exc.status in {400, 401, 403, 422}:
            raise EvalParamError(f"服务拒绝请求（{exc.status} {exc.code}）：{exc.message}") from exc
        raise
    base_workload = {
        "evaluation_id": evaluation_id,
        "dataset": cfg["dataset"],
        "dataset_revision": cfg["dataset_revision"],
        "max_parallel": cfg["max_parallel"],
        "eval_timeout_seconds": cfg["eval_timeout_seconds"],
        "predictions_for_eval": len(cfg["predictions"]),
    }
    base_metadata = {"evaluation_id": evaluation_id, "dataset_revision": cfg["dataset_revision"], "service_url": cfg["service_url"]}
    live_threads: dict[tuple[str, int], threading.Thread] = {}
    last_instance_states: dict[str, tuple[Any, ...]] = {}

    def report_instance_progress(instances_now: list[dict[str, Any]]) -> None:
        for item in instances_now:
            iid = str(item.get("instance_id") or "")
            if not iid:
                continue
            state_name = str(item.get("state") or "unknown")
            outcome = item.get("outcome")
            reason = item.get("failure_reason")
            attempts = int(item.get("attempts") or 0)
            signature = (state_name, outcome, reason, attempts)
            previous = last_instance_states.get(iid)
            if previous != signature:
                if previous is None:
                    line = f"评测进度 {iid}: state={state_name} attempts={attempts}"
                else:
                    line = f"评测进度 {iid}: {previous[0]} -> {state_name} attempts={attempts}"
                if outcome:
                    line += f" outcome={outcome}"
                if reason:
                    line += f" failure_reason={reason}"
                log_fn(line)
                last_instance_states[iid] = signature
            if state_name == "running" and attempts > 0 and cfg.get("download_logs", True):
                key = (iid, attempts)
                existing = live_threads.get(key)
                if existing is None or not existing.is_alive():
                    thread = threading.Thread(
                        target=_follow_live_logs,
                        args=(client, evaluation_id, iid, attempts, output_dir, log_fn),
                        name=f"eval-live-log-{iid[:30]}-{attempts}",
                        daemon=True,
                    )
                    live_threads[key] = thread
                    thread.start()

    try:
        last_phase = ""
        last_counts: Any = None
        unavailable_since: float | None = None
        outage_grace = max(60.0, min(600.0, float(cfg.get("eval_timeout_seconds") or 1800)))
        while True:
            if cancel_event.is_set():
                log_fn("收到取消信号，通知服务取消并清理实例 Pod")
                try:
                    client.cancel(evaluation_id)
                except Exception as exc:  # noqa: BLE001
                    log_fn(f"通知服务取消失败：{exc}")
                return {
                    "status": "canceled",
                    "workload": base_workload,
                    "metrics": [],
                    "notes": "评测阶段收到取消信号；已请求服务清理实例 Pod。",
                    "metadata": base_metadata,
                }
            try:
                state = client.get_evaluation(evaluation_id)
            except ServiceUnavailable as exc:
                now_mono = time.monotonic()
                if unavailable_since is None:
                    unavailable_since = now_mono
                elapsed = now_mono - unavailable_since
                if elapsed >= outage_grace:
                    raise
                log_fn(
                    f"swe-bench-service 暂不可用（已持续 {elapsed:.0f}s，最多等待 {outage_grace:.0f}s），"
                    f"继续轮询评测：{exc}"
                )
                if cancel_event.wait(cfg["poll_interval_seconds"]):
                    continue
                continue
            if unavailable_since is not None:
                log_fn("swe-bench-service 已恢复，继续评测")
                unavailable_since = None
            phase = state.get("phase")
            counts = state.get("counts")
            if phase != last_phase or counts != last_counts:
                log_fn(f"评测状态 phase={phase} counts={json.dumps(counts, ensure_ascii=False)}")
                last_phase, last_counts = phase, counts
            try:
                report_instance_progress(client.get_instances(evaluation_id))
            except (ServiceHTTPError, ServiceUnavailable) as exc:
                log_fn(f"读取评测实例进度失败（继续轮询）：{exc}")
            if phase == "succeeded":
                break
            if phase in {"failed", "canceled"}:
                message = state.get("error") or f"服务评测终态 {phase}"
                return {
                    "status": "failed",
                    "error": {
                        "code": "CANCELED" if phase == "canceled" else "INTERNAL_ERROR",
                        "message": str(message)[:1000],
                        "retryable": False,
                    },
                    "workload": base_workload,
                    "metrics": [],
                    "notes": f"服务评测未成功完成（phase={phase}）",
                    "metadata": base_metadata,
                }
            if cancel_event.wait(cfg["poll_interval_seconds"]):
                continue
        report, instances = fetch_and_write_results(client, evaluation_id, output_dir, cfg, log_fn)
    except ServiceHTTPError:
        raise
    except ServiceUnavailable:
        raise
    finally:
        for thread in live_threads.values():
            if thread.is_alive():
                thread.join(timeout=2.0)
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
        **base_workload,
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
    return {
        "status": "succeeded",
        "report": report,
        "instances": instances,
        "metrics": metrics,
        "workload": workload,
        "notes": notes,
        "metadata": base_metadata,
    }
