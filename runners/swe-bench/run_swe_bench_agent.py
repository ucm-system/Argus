#!/usr/bin/env python3
"""Argus Runner「swe-bench」：mini-swe-agent K8s Pod rollout + perf proxy + integrated SWE-bench evaluation."""
from __future__ import annotations

import copy
import json
import math
import os
import re
import signal
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

RUNNER_DIR = Path(__file__).resolve().parent
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

import evaluation
import metrics_collector
import prompt_profiles

RUNNER_NAME = "swe-bench"
RUNNER_VERSION = "0.5.9"
SCHEMA_VERSION = "2.0"
EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2
EXIT_CANCELED = 143

DEFAULT_SPLIT = "test"
DEFAULT_STEP_LIMIT = 50
MAX_DATASET_BYTES = 256 * 1024 * 1024
BUNDLED_DATASET_PATH = "/runner/data/swe-bench-verified.parquet"
DEFAULT_IMAGE_PREFIX = ""
CANCEL_EVENT = threading.Event()
LOG_LOCK = threading.Lock()


class ParamError(Exception):
    """Invalid input/config: write failed result with VALIDATION_ERROR, exit 2."""


class ExecutorUnavailable(Exception):
    """Agent runtime or dataset dependency unavailable: exit 1."""


def now_rfc3339() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(message: str, log_dir: Path | None = None) -> None:
    line = f"[{now_rfc3339()}] [{RUNNER_NAME}] {message}"
    # Rollout workers log concurrently; keep each line whole in stdout/log.
    with LOG_LOCK:
        print(line, flush=True)
        if log_dir is not None:
            try:
                with (log_dir / "runner.log").open("a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
            except OSError:
                pass


def _handle_signal(_signum, _frame) -> None:
    CANCEL_EVENT.set()


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _int_param(params: dict[str, Any], name: str, default: int, minimum: int, maximum: int) -> int:
    value = params.get(name, default)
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
        if arg in {"--help", "-h"}:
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
    return default if default.is_file() else None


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
        raise ParamError(f"input_cardinality=single：第 {records[1][0]} 行出现第二条有效记录")
    return records[0][1] if records else {}


def validate_params(raw: dict[str, Any]) -> dict[str, Any]:
    allowed = {
        "dataset_path", "split", "instance_ids", "limit",
        "step_limit", "request_timeout_seconds", "instance_timeout_seconds", "max_tokens", "temperature", "include_usage", "image_prefix",
        "prompt_profile", "prompt_seed", "metrics_info",
        "evaluate", "dataset", "dataset_revision", "max_parallel", "rollout_parallel", "eval_timeout_seconds",
        "poll_interval_seconds", "eval_request_timeout_seconds", "download_logs",
    }
    unknown = sorted(set(raw) - allowed)
    if unknown:
        raise ParamError(f"不支持的参数：{', '.join(unknown)}")
    prompt_profile = raw.get("prompt_profile", "default")
    if prompt_profile in (None, ""):
        prompt_profile = "default"
    if not isinstance(prompt_profile, str) or prompt_profile.strip().lower() not in prompt_profiles.PROMPT_PROFILE_TARGETS:
        allowed_profiles = ", ".join(prompt_profiles.PROMPT_PROFILE_TARGETS)
        raise ParamError(f"prompt_profile 必须是 {allowed_profiles} 之一，得到 {prompt_profile!r}")
    prompt_profile = prompt_profile.strip().lower()
    prompt_seed = _int_param(raw, "prompt_seed", 0, 0, 2147483647)
    metrics_info_raw = raw.get("metrics_info")
    metrics_info: list[str] = []
    if metrics_info_raw is not None:
        if not isinstance(metrics_info_raw, list) or any(not isinstance(x, str) or not x.strip() for x in metrics_info_raw):
            raise ParamError("metrics_info 必须是非空字符串数组（每项为 URL 或 host:port）")
        try:
            metrics_info = [metrics_collector.normalize_metrics_endpoint(x) for x in metrics_info_raw]
        except ValueError as exc:
            raise ParamError(str(exc)) from exc
    dataset_path = raw.get("dataset_path", BUNDLED_DATASET_PATH)
    if dataset_path in (None, ""):
        dataset_path = BUNDLED_DATASET_PATH
    if not isinstance(dataset_path, str) or not dataset_path.strip():
        raise ParamError("dataset_path 必须是非空字符串（省略时使用镜像内置的 SWE-bench Verified parquet）")
    image_prefix = raw.get("image_prefix", DEFAULT_IMAGE_PREFIX)
    if not isinstance(image_prefix, str):
        raise ParamError("image_prefix 必须是字符串（空=不改写实例镜像）")
    image_prefix = image_prefix.strip()
    if image_prefix:
        image_prefix = image_prefix.rstrip("/") + "/"
    split = raw.get("split", DEFAULT_SPLIT)
    if not isinstance(split, str) or not split.strip():
        raise ParamError("split 必须是非空字符串")
    instance_ids = raw.get("instance_ids")
    if instance_ids is not None:
        if not isinstance(instance_ids, list) or any(not isinstance(x, str) or not x for x in instance_ids):
            raise ParamError("instance_ids 必须是非空字符串数组")
        instance_ids = list(dict.fromkeys(instance_ids))
    temperature = raw.get("temperature", 0.0)
    if isinstance(temperature, bool) or not isinstance(temperature, (int, float)) or not math.isfinite(temperature):
        raise ParamError("temperature 必须是数字")
    if not 0 <= float(temperature) <= 2:
        raise ParamError("temperature 必须在 0..2 之间")
    include_usage = raw.get("include_usage", True)
    if not isinstance(include_usage, bool):
        raise ParamError("include_usage 必须是布尔值")
    evaluate = raw.get("evaluate", True)
    if not isinstance(evaluate, bool):
        raise ParamError("evaluate 必须是布尔值")
    dataset = raw.get("dataset", evaluation.DEFAULT_DATASET)
    if not isinstance(dataset, str) or not dataset.strip():
        raise ParamError("dataset 必须是非空字符串")
    dataset_revision = raw.get("dataset_revision", evaluation.DEFAULT_REVISION)
    if not isinstance(dataset_revision, str) or not dataset_revision.strip():
        raise ParamError("dataset_revision 必须是非空字符串")
    download_logs = raw.get("download_logs", True)
    if not isinstance(download_logs, bool):
        raise ParamError("download_logs 必须是布尔值")
    max_parallel = _int_param(raw, "max_parallel", 4, 1, 500)
    rollout_parallel = _int_param(raw, "rollout_parallel", 0, 0, 500)
    if rollout_parallel == 0:
        # Backward-compatible intuitive default: max_parallel controls both
        # rollout and evaluation concurrency unless explicitly separated.
        rollout_parallel = max_parallel
    return {
        "dataset_path": dataset_path.strip(),
        "split": split.strip(),
        "instance_ids": instance_ids,
        "limit": _int_param(raw, "limit", 0, 0, 100000),
        "step_limit": _int_param(raw, "step_limit", DEFAULT_STEP_LIMIT, 1, 1000),
        "request_timeout_seconds": _int_param(raw, "request_timeout_seconds", 600, 1, 7200),
        "instance_timeout_seconds": _int_param(raw, "instance_timeout_seconds", 1800, 0, 86400),
        "max_tokens": _int_param(raw, "max_tokens", 0, 0, 200000),
        "temperature": float(temperature),
        "include_usage": include_usage,
        "image_prefix": image_prefix,
        "prompt_profile": prompt_profile,
        "prompt_seed": prompt_seed,
        "metrics_info": metrics_info,
        "evaluate": evaluate,
        "dataset": dataset.strip(),
        "dataset_revision": dataset_revision.strip(),
        "max_parallel": max_parallel,
        "rollout_parallel": rollout_parallel,
        "eval_timeout_seconds": _int_param(raw, "eval_timeout_seconds", 1800, 1, 86400),
        "poll_interval_seconds": _int_param(raw, "poll_interval_seconds", 5, 1, 60),
        "eval_request_timeout_seconds": _int_param(raw, "eval_request_timeout_seconds", 30, 3, 600),
        "download_logs": download_logs,
    }


def load_context(started_at: str) -> dict[str, Any]:
    def positive_int(name: str, default: int) -> int:
        raw = os.environ.get(name, str(default)).strip() or str(default)
        try:
            value = int(raw)
        except ValueError as exc:
            raise ParamError(f"{name} 必须是正整数，得到 {raw!r}") from exc
        if value < 1:
            raise ParamError(f"{name} 必须是正整数，得到 {raw!r}")
        return value

    return {
        "task_id": (os.environ.get("AG_TASK_ID") or "local").strip() or "local",
        "attempt_no": positive_int("AG_ATTEMPT", 1),
        "runner_seq": positive_int("AG_RUNNER_SEQ", 1),
        "image_ref": os.environ.get("AG_RUNNER_IMAGE") or "unknown",
        "started_at": started_at,
    }


def load_env_config() -> dict[str, str]:
    served_url = (os.environ.get("AG_SERVED_URL") or "").strip()
    model_name = (os.environ.get("AG_SERVED_MODEL_NAME") or "").strip()
    model_path = (os.environ.get("AG_MODEL_PATH") or "").strip()
    if not served_url:
        raise ParamError("缺少 AG_SERVED_URL（真实模型 OpenAI 兼容入口；Runner 内置性能代理转发到它）")
    if not model_name:
        raise ParamError("缺少 AG_SERVED_MODEL_NAME")
    if not model_path:
        raise ParamError("缺少 AG_MODEL_PATH（本地 tokenizer/模型目录，用于校验和记录）")
    if not Path(model_path).exists():
        raise ParamError(f"AG_MODEL_PATH 指向的路径不存在：{model_path}")
    parsed = urllib.parse.urlsplit(served_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ParamError("AG_SERVED_URL 必须是 http(s):// 开头的地址")
    return {
        "served_url": served_url.rstrip("/"),
        "model_name": model_name,
        "model_path": model_path,
        "api_key": os.environ.get("ENDPOINT_API_KEY", ""),
        "upstream_url": served_url.rstrip("/"),
        "swe_service_url": os.environ.get("AG_SWE_BENCH_SERVICE_URL", "").strip(),
        "swe_service_token": os.environ.get("SWE_BENCH_SERVICE_TOKEN", "").strip(),
    }


def _load_json_records(path: Path) -> list[dict[str, Any]]:
    if path.stat().st_size > MAX_DATASET_BYTES:
        raise ParamError(f"dataset 文件过大（>{MAX_DATASET_BYTES} 字节）：{path}")
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ParamError(f"无法读取 dataset：{exc}") from exc
    if path.suffix.lower() in {".jsonl", ".ndjson"}:
        rows: list[Any] = []
        for lineno, line in enumerate(text.splitlines(), start=1):
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            try:
                value = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ParamError(f"dataset 第 {lineno} 行不是合法 JSON：{exc}") from exc
            rows.append(value)
    else:
        try:
            value = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ParamError(f"dataset JSON 解析失败：{exc}") from exc
        rows = value if isinstance(value, list) else value.get("instances") if isinstance(value, dict) else None
        if not isinstance(rows, list):
            raise ParamError("dataset JSON 必须是实例数组，或含 instances 数组的对象")
    if any(not isinstance(row, dict) for row in rows):
        raise ParamError("dataset 每条记录必须是 JSON 对象")
    return rows


def load_instances(dataset_path: str, split: str) -> list[dict[str, Any]]:
    path = Path(dataset_path)
    if not path.exists():
        raise ParamError(f"dataset_path 不存在：{dataset_path}")
    if path.is_file() and path.suffix.lower() in {".jsonl", ".ndjson", ".json"}:
        rows = _load_json_records(path)
    else:
        try:
            from datasets import load_dataset
        except ImportError as exc:  # pragma: no cover - optional in local smoke
            raise ExecutorUnavailable(f"缺少 datasets 依赖，无法加载 {dataset_path}：{exc}") from exc
        try:
            if path.is_file():
                if path.suffix.lower() in {".parquet", ".pq"}:
                    dataset = load_dataset("parquet", data_files=str(path), split="train")
                else:
                    dataset = load_dataset(str(path), split=split)
            elif path.is_dir():
                try:
                    dataset = load_dataset(str(path), split=split)
                except ValueError:
                    # A local directory may only have an inferred train split.
                    if split == "test":
                        dataset = load_dataset(str(path), split="train")
                    else:
                        raise
            else:
                dataset = load_dataset(str(path), split=split)
            rows = [dict(item) for item in dataset]
        except Exception as exc:
            raise ParamError(f"无法加载 SWE-bench 任务数据 {dataset_path}：{exc}") from exc
    instances: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in rows:
        iid = row.get("instance_id")
        problem = row.get("problem_statement")
        if not isinstance(iid, str) or not iid:
            raise ParamError("dataset 实例缺少字符串 instance_id")
        if not isinstance(problem, str) or not problem:
            raise ParamError(f"实例 {iid} 缺少 problem_statement")
        if iid in seen:
            raise ParamError(f"dataset 中 instance_id 重复：{iid}")
        seen.add(iid)
        instances.append(row)
    if not instances:
        raise ParamError("dataset 中没有实例")
    return instances


def select_instances(instances: list[dict[str, Any]], params: dict[str, Any]) -> list[dict[str, Any]]:
    selected = instances
    wanted = params.get("instance_ids")
    if wanted:
        by_id = {row["instance_id"]: row for row in selected}
        missing = [iid for iid in wanted if iid not in by_id]
        if missing:
            raise ParamError(f"instance_ids 不在 dataset 中：{', '.join(missing)}")
        selected = [by_id[iid] for iid in wanted]
    limit = params.get("limit", 0)
    if limit:
        selected = selected[:limit]
    if not selected:
        raise ParamError("过滤后没有可运行的实例")
    return selected


def _perf_urls(cfg: dict[str, str]) -> tuple[str, str]:
    base = (cfg.get("perf_base_url") or "").rstrip("/")
    if not base:
        parts = urllib.parse.urlsplit(cfg.get("upstream_url") or cfg["served_url"])
        base = f"{parts.scheme}://{parts.netloc}"
    return base + "/v1/summaries", base + "/v1/requests"


def _http_get_json(url: str, headers: dict[str, str], timeout: float) -> dict[str, Any]:
    req = urllib.request.Request(url, headers=headers, method="GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("unexpected JSON shape")
    return data


def _fetch_perf(cfg: dict[str, str], context: dict[str, Any], output_dir: Path, log_dir: Path) -> tuple[dict[str, Any] | None, list[dict[str, Any]] | None]:
    summary_url, requests_url = _perf_urls(cfg)
    headers = {"Accept": "application/json"}
    filters = {
        "task_id": context["task_id"],
        "attempt_no": str(context["attempt_no"]),
        "runner_seq": str(context["runner_seq"]),
    }
    query = urllib.parse.urlencode(filters)
    summary: dict[str, Any] | None = None
    try:
        summary = _http_get_json(f"{summary_url}?{query}", headers, timeout=15)
        (output_dir / "raw").mkdir(parents=True, exist_ok=True)
        (output_dir / "raw" / "llm-summary.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        log(f"已读取 Runner 内置性能代理汇总（{summary.get('total_requests', '?')} 个请求）", log_dir)
    except Exception as exc:
        log(f"Runner 内置性能代理汇总不可用（不影响解题，仅不写 LLM 性能指标）：{exc}", log_dir)
        return None, None
    records: list[dict[str, Any]] | None = None
    try:
        payload = _http_get_json(f"{requests_url}?{query}", headers, timeout=15)
        raw_records = payload.get("records")
        if isinstance(raw_records, list):
            records = [r for r in raw_records if isinstance(r, dict)]
            with (output_dir / "raw" / "llm-requests.jsonl").open("w", encoding="utf-8") as fh:
                for item in records:
                    fh.write(json.dumps(item, ensure_ascii=False, sort_keys=True) + "\n")
            log(f"已读取 Runner 内置性能代理请求明细：{len(records)} 条", log_dir)
    except Exception as exc:
        log(f"Runner 内置性能代理请求明细不可用（不影响解题）：{exc}", log_dir)
    return summary, records


def build_llm_metrics(summary: dict[str, Any] | None, model_name: str) -> list[dict[str, Any]]:
    if not summary:
        return []
    labels = {"model": model_name, "source": "perf_proxy"}
    metrics: list[dict[str, Any]] = []
    names = {
        "ttft_ms": ("llm_ttft", "ms"),
        "ttft_visible_ms": ("llm_ttft_visible", "ms"),
        "ttft_content_ms": ("llm_ttft_content", "ms"),
        "ttft_reasoning_ms": ("llm_ttft_reasoning", "ms"),
        "tpot_ms": ("llm_tpot", "ms"),
        "e2e_ms": ("llm_e2e", "ms"),
        "decode_ms": ("llm_decode", "ms"),
        "output_tps": ("llm_output_tps", "tokens/s"),
        "prefill_tps": ("llm_prefill_tps", "tokens/s"),
        "inter_chunk_avg_ms": ("llm_inter_chunk_avg", "ms"),
        "input_tokens": ("llm_input_tokens", "tokens"),
        "output_tokens": ("llm_output_tokens", "tokens"),
        "total_tokens": ("llm_total_tokens", "tokens"),
        "cached_tokens": ("llm_cached_tokens", "tokens"),
        "cache_hit_rate": ("llm_cache_hit_rate", "ratio"),
    }
    stats = (("p50", "p50"), ("p90", "p90"), ("p95", "p95"), ("p99", "p99"), ("avg", "mean"), ("min", "min"), ("max", "max"))
    for field, (name, unit) in names.items():
        entry = (summary.get("metrics") or {}).get(field)
        if not isinstance(entry, dict):
            continue
        for source_stat, statistic in stats:
            # For cache_hit_rate, weighted ratio is emitted below as mean; keep p50/p95/max per-request.
            if field == "cache_hit_rate" and statistic == "mean":
                continue
            value = entry.get(source_stat)
            if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
                metric: dict[str, Any] = {
                    "name": name,
                    "value": float(value),
                    "unit": unit,
                    "statistic": statistic,
                    "labels": dict(labels),
                }
                if isinstance(entry.get("count"), int):
                    metric["sample_size"] = entry["count"]
                metrics.append(metric)
    cache = summary.get("cache") if isinstance(summary.get("cache"), dict) else {}
    weighted_hit = cache.get("weighted_hit_rate")
    if isinstance(weighted_hit, (int, float)) and not isinstance(weighted_hit, bool) and math.isfinite(weighted_hit):
        metrics.append({
            "name": "llm_cache_hit_rate",
            "value": float(weighted_hit),
            "unit": "ratio",
            "statistic": "mean",
            "sample_size": cache.get("reported_requests"),
            "labels": dict(labels),
        })
    for scope_key in ("first_turn", "followup_turns"):
        bucket = cache.get(scope_key)
        if isinstance(bucket, dict) and isinstance(bucket.get("weighted_hit_rate"), (int, float)):
            metrics.append({
                "name": "llm_cache_hit_rate",
                "value": float(bucket["weighted_hit_rate"]),
                "unit": "ratio",
                "statistic": "mean",
                "sample_size": bucket.get("cache_reported_requests"),
                "labels": {**labels, "scope": scope_key},
            })
    conc = summary.get("concurrency") if isinstance(summary.get("concurrency"), dict) else {}
    for key, mname, unit, stat in (
        ("measured", "measured_concurrency", "requests", "mean"),
        ("peak", "peak_concurrency", "requests", "max"),
        ("qps", "qps", "requests/s", "mean"),
        ("input_tps", "input_token_throughput", "tokens/s", "mean"),
        ("output_tps", "output_token_throughput", "tokens/s", "mean"),
        ("total_tps", "total_token_throughput", "tokens/s", "mean"),
    ):
        val = conc.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val):
            metrics.append({"name": mname, "value": float(val), "unit": unit, "statistic": stat, "labels": dict(labels)})
    total = summary.get("total_requests")
    if isinstance(total, int):
        metrics.append({"name": "llm_requests", "value": total, "unit": "requests", "statistic": "count", "labels": dict(labels), "sample_size": total})
        errors = summary.get("error_requests") if isinstance(summary.get("error_requests"), int) else 0
        metrics.append({"name": "llm_errors", "value": errors, "unit": "requests", "statistic": "count", "labels": dict(labels), "sample_size": total})
        if total > 0:
            metrics.append({"name": "llm_error_rate", "value": float(summary.get("error_rate") or 0.0), "unit": "ratio", "statistic": "mean", "labels": dict(labels), "sample_size": total})
    tokens = summary.get("tokens") if isinstance(summary.get("tokens"), dict) else {}
    for key, name in (("input_tokens", "llm_input_tokens"), ("output_tokens", "llm_output_tokens"), ("cached_tokens", "llm_cached_tokens"), ("reasoning_tokens", "llm_reasoning_tokens")):
        value = tokens.get(key, 0)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            metrics.append({"name": name, "value": value, "unit": "tokens", "statistic": "sum", "labels": dict(labels), "sample_size": total if isinstance(total, int) else None})
    # Remove sample_size=None (optional field) for clean JSON.
    for item in metrics:
        if item.get("sample_size") is None:
            item.pop("sample_size", None)
    return metrics


def _run_instances(
    instances: list[dict[str, Any]],
    params: dict[str, Any],
    env_cfg: dict[str, str],
    context: dict[str, Any],
    output_dir: Path,
    log_dir: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    try:
        from minisweagent.agents.default import DefaultAgent
        from minisweagent.config import get_config_from_spec
        from minisweagent.models import get_model
        import minisweagent
    except ImportError as exc:
        raise ExecutorUnavailable(f"mini-swe-agent 运行时不可用：{exc}") from exc

    base_config = get_config_from_spec("swebench.yaml")
    base_agent_cfg = dict(base_config.get("agent") or {})
    base_sys_prompt = str(base_agent_cfg.get("system_template") or "")
    expanded_sys_prompt, system_prompt_tokens = prompt_profiles.build_system_prompt(
        base_sys_prompt,
        params.get("prompt_profile", "default"),
        tokenizer_path=env_cfg.get("model_path", ""),
        prompt_seed=int(params.get("prompt_seed", 0)),
    )
    # Always apply so offline_rules.md is injected even for prompt_profile=default (Issue #13).
    base_agent_cfg["system_template"] = expanded_sys_prompt
    base_config["agent"] = base_agent_cfg
    log(
        f"提示词档位：prompt_profile={params.get('prompt_profile', 'default')} "
        f"prompt_seed={params.get('prompt_seed', 0)} system_prompt_tokens≈{system_prompt_tokens}",
        log_dir,
    )

    metrics_endpoints, metrics_source = metrics_collector.resolve_metrics_endpoints(
        params.get("metrics_info"), env_cfg["upstream_url"]
    )
    collector = (
        metrics_collector.MetricsCollector(metrics_endpoints, source=metrics_source)
        if metrics_endpoints
        else None
    )
    if collector is not None:
        log(f"采集服务端 /metrics 测前快照（source={metrics_source} endpoints={metrics_endpoints}）", log_dir)
        collector.snapshot_before()

    raw_agent = output_dir / "raw" / "agent"
    raw_agent.mkdir(parents=True, exist_ok=True)
    predictions: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    completed = 0
    submitted = 0
    api_model = env_cfg["model_name"] if env_cfg["model_name"].startswith("openai/") else "openai/" + env_cfg["model_name"]
    # Do not put the upstream API key in model_kwargs/trajectory: litellm
    # consumes it from OPENAI_API_KEY in the process environment.
    if env_cfg.get("api_key"):
        os.environ["OPENAI_API_KEY"] = env_cfg["api_key"]
    os.environ.setdefault("OPENAI_API_KEY", "EMPTY")
    run_id = f"{context['task_id']}:{context['attempt_no']}:{context['runner_seq']}"

    rollout_parallel = max(1, min(int(params.get("rollout_parallel") or params["max_parallel"]), len(instances) or 1))
    log(
        f"Rollout 阶段：实例数={len(instances)} 并发={rollout_parallel} "
        f"（rollout_parallel={params.get('rollout_parallel', params['max_parallel'])} max_parallel={params['max_parallel']}）；"
        f"评测阶段并发={params['max_parallel']}",
        log_dir,
    )

    active_envs_lock = threading.Lock()
    active_envs: set[Any] = set()
    cleanup_stop = threading.Event()

    def close_all_active_envs() -> None:
        with active_envs_lock:
            snapshot = list(active_envs)
        for active_env in snapshot:
            try:
                active_env.close()
            except Exception:  # noqa: BLE001
                pass

    def _cancel_watcher() -> None:
        while not cleanup_stop.is_set():
            if cancel_event.wait(timeout=0.5):
                log("收到取消信号，立即删除所有活跃 rollout Pod", log_dir)
                close_all_active_envs()
                return

    watcher_thread = threading.Thread(target=_cancel_watcher, name="swe-cancel-cleanup", daemon=True)
    watcher_thread.start()

    def run_one(index: int, instance: dict[str, Any]) -> dict[str, Any]:
        iid = instance["instance_id"]
        log(f"开始实例 {index}/{len(instances)}：{iid}", log_dir)
        headers = {
            "X-Swe-Task-Id": context["task_id"],
            "X-Swe-Attempt-No": str(context["attempt_no"]),
            "X-Swe-Runner-Seq": str(context["runner_seq"]),
            "X-Swe-Instance-Id": iid,
            "X-Swe-Agent-Run-Id": f"{run_id}:{iid}",
        }
        model_cfg = copy.deepcopy(base_config.get("model", {}))
        model_kwargs = dict(model_cfg.get("model_kwargs") or {})
        model_kwargs.update(
            {
                "api_base": f"{env_cfg['perf_base_url']}/v1",
                "extra_headers": headers,
                "timeout": params["request_timeout_seconds"],
                "temperature": params["temperature"],
            }
        )
        model_kwargs.pop("stream", None)
        if params["max_tokens"] > 0:
            model_kwargs["max_tokens"] = params["max_tokens"]
        if params["include_usage"]:
            model_kwargs["stream_options"] = {"include_usage": True}
        else:
            model_kwargs.pop("stream_options", None)
        model_cfg.update(
            {
                "model_name": api_model,
                "model_class": "streaming_model.StreamingLitellmModel",
                "model_kwargs": model_kwargs,
                "cost_tracking": "ignore_errors",
            }
        )
        config = copy.deepcopy(base_config)
        agent_cfg = dict(config.get("agent") or {})
        agent_cfg["step_limit"] = params["step_limit"]
        agent_cfg["cost_limit"] = 0.0
        env = None
        try:
            model = get_model(config=model_cfg)
            from service_env import K8sServiceEnvironment, make_rollout_id

            rollout_id = make_rollout_id(context, iid)
            env = K8sServiceEnvironment(
                service_url=env_cfg["swe_service_url"],
                token=env_cfg["swe_service_token"],
                rollout_id=rollout_id,
                instance_id=iid,
                image_prefix=params["image_prefix"],
                timeout=params["request_timeout_seconds"],
                request_timeout=params["eval_request_timeout_seconds"],
                cancel_event=cancel_event,
                instance_timeout_seconds=params.get("instance_timeout_seconds", 1800),
            )
            with active_envs_lock:
                active_envs.add(env)
            agent = DefaultAgent(model, env, **agent_cfg)
            try:
                info = agent.run(instance["problem_statement"])
            finally:
                with active_envs_lock:
                    active_envs.discard(env)
                close = getattr(env, "close", None)
                if callable(close):
                    try:
                        close()
                    except Exception as exc:  # noqa: BLE001
                        log(f"清理 rollout 环境失败（不改变实例结果）：{iid}: {exc}", log_dir)
                    env = None
            if not isinstance(info, dict):
                info = {}
            exit_status = info.get("exit_status")
            submission = info.get("submission") if isinstance(info.get("submission"), str) else ""
            safe_iid = re.sub(r"[^A-Za-z0-9._-]+", "_", iid)[:120]
            traj_path = raw_agent / f"{safe_iid}.traj.json"
            try:
                agent.save(traj_path, {"instance_id": iid, "info": info})
            except Exception as exc:
                log(f"保存轨迹失败（不改变实例结果）：{iid}: {exc}", log_dir)
            log(f"实例完成 {iid}：exit_status={exit_status} patch_bytes={len(submission)}", log_dir)
            return {
                "index": index,
                "iid": iid,
                "prediction": {"instance_id": iid, "model_name_or_path": env_cfg["model_name"], "model_patch": submission},
                "completed": True,
                "submitted": exit_status == "Submitted",
                "failed": None,
            }
        except Exception as exc:
            log(f"实例失败 {iid}：{type(exc).__name__}: {exc}", log_dir)
            return {
                "index": index,
                "iid": iid,
                "prediction": {"instance_id": iid, "model_name_or_path": env_cfg["model_name"], "model_patch": ""},
                "completed": False,
                "submitted": False,
                "failed": {"instance_id": iid, "error": f"{type(exc).__name__}: {exc}"[:1000]},
            }

    results: dict[int, dict[str, Any]] = {}
    futures: dict[Any, int] = {}
    executor = ThreadPoolExecutor(max_workers=rollout_parallel, thread_name_prefix="swe-rollout")
    try:
        for index, instance in enumerate(instances, start=1):
            if cancel_event.is_set():
                log("收到取消信号，停止后续实例", log_dir)
                break
            futures[executor.submit(run_one, index, instance)] = index
        for fut in as_completed(futures):
            try:
                result = fut.result()
            except Exception as exc:  # defensive: run_one catches normal failures
                idx = futures[fut]
                iid = instances[idx - 1]["instance_id"]
                result = {
                    "index": idx,
                    "iid": iid,
                    "prediction": {"instance_id": iid, "model_name_or_path": env_cfg["model_name"], "model_patch": ""},
                    "completed": False,
                    "submitted": False,
                    "failed": {"instance_id": iid, "error": f"{type(exc).__name__}: {exc}"[:1000]},
                }
            results[int(result["index"])] = result
            if cancel_event.is_set():
                for pending in futures:
                    pending.cancel()
                log("收到取消信号，停止等待未开始实例", log_dir)
                break
    finally:
        cleanup_stop.set()
        close_all_active_envs()
        executor.shutdown(wait=True, cancel_futures=True)

    predictions: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    completed = 0
    submitted = 0
    for index in sorted(results):
        item = results[index]
        predictions.append(item["prediction"])
        if item["failed"]:
            failed.append(item["failed"])
        if item["completed"]:
            completed += 1
        if item["submitted"]:
            submitted += 1
    pred_path = output_dir / "predictions.jsonl"
    with pred_path.open("w", encoding="utf-8") as fh:
        for row in predictions:
            fh.write(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n")
    server_cache_summary: dict[str, Any] | None = None
    if collector is not None:
        collector.snapshot_after()
        server_cache_summary = collector.summary()
        try:
            (output_dir / "raw").mkdir(parents=True, exist_ok=True)
            (output_dir / "raw" / "server-cache-metrics.json").write_text(
                json.dumps(server_cache_summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
            ov = server_cache_summary.get("overall") or {}
            log(
                f"服务端 /metrics 测后汇总：backend={ov.get('backend')} "
                f"hbm_hit_rate={ov.get('hbm_hit_rate')} external_hit_rate={ov.get('external_hit_rate')}",
                log_dir,
            )
        except OSError as exc:
            log(f"写入 server-cache-metrics.json 失败（不影响结果）：{exc}", log_dir)
    summary, records = _fetch_perf(env_cfg, context, output_dir, log_dir)
    return {
        "completed": completed,
        "submitted": submitted,
        "failed": failed,
        "predictions": predictions,
        "agent_version": getattr(minisweagent, "__version__", "unknown"),
        "perf_summary": summary,
        "perf_records": records,
        "system_prompt_tokens": system_prompt_tokens,
        "server_cache_summary": server_cache_summary,
    }


def run_instances(
    instances: list[dict[str, Any]],
    params: dict[str, Any],
    env_cfg: dict[str, str],
    context: dict[str, Any],
    output_dir: Path,
    log_dir: Path,
    cancel_event: threading.Event,
) -> dict[str, Any]:
    """Run rollout with a loopback-only perf proxy owned by this Runner run."""
    try:
        from embedded_proxy import EmbeddedPerfProxy
    except ImportError as exc:
        raise ExecutorUnavailable(f"Runner 内置性能代理不可用：{exc}") from exc
    try:
        proxy = EmbeddedPerfProxy(
            upstream_url=env_cfg["upstream_url"],
            data_dir=output_dir / "raw" / "perf-proxy",
            tokenizer_path=env_cfg["model_path"],
            request_timeout_seconds=params["request_timeout_seconds"],
        ).start()
    except Exception as exc:  # noqa: BLE001
        raise ExecutorUnavailable(f"Runner 内置性能代理启动失败：{exc}") from exc
    proxy_env = dict(env_cfg)
    proxy_env["perf_base_url"] = proxy.base_url
    log(f"Runner 内置性能代理已启动：127.0.0.1:{proxy.port} -> {env_cfg['upstream_url']}", log_dir)
    try:
        return _run_instances(instances, params, proxy_env, context, output_dir, log_dir, cancel_event)
    finally:
        proxy.stop()


def _redact_raw_tree(output_dir: Path, secret: str) -> None:
    if not secret:
        return
    raw = output_dir / "raw"
    if not raw.is_dir():
        return
    for path in raw.rglob("*"):
        if not path.is_file() or path.stat().st_size > 64 * 1024 * 1024:
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        if secret in text:
            path.write_text(text.replace(secret, "<redacted>"), encoding="utf-8")


def list_artifacts(output_dir: Path) -> list[dict[str, Any]]:
    artifacts: list[dict[str, Any]] = []
    raw_dir = output_dir / "raw"
    if raw_dir.is_dir():
        for path in sorted(p for p in raw_dir.rglob("*") if p.is_file()):
            rel = path.relative_to(output_dir).as_posix()
            artifacts.append({"name": rel, "path": rel, "size_bytes": path.stat().st_size})
    pred = output_dir / "predictions.jsonl"
    if pred.is_file():
        artifacts.append({"name": "predictions.jsonl", "path": "predictions.jsonl", "size_bytes": pred.stat().st_size})
    return artifacts


def base_result(context: dict[str, Any]) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "task_id": context["task_id"],
        "attempt_no": context["attempt_no"],
        "runner_seq": context["runner_seq"],
        "runner": {"name": RUNNER_NAME, "version": RUNNER_VERSION, "image_ref": context.get("image_ref") or "unknown"},
        "status": "failed",
        "started_at": context["started_at"],
        "finished_at": context["started_at"],
        "duration_ms": 0,
        "workload": {},
        "metrics": [],
        "error": None,
        "artifacts": [],
        "notes": "",
        "metadata": {"tool": "mini-swe-agent", "runner": RUNNER_NAME, "runner_version": RUNNER_VERSION},
    }


def finish_result(
    output_dir: Path,
    context: dict[str, Any],
    *,
    status: str,
    error: dict[str, Any] | None,
    metrics: list[dict[str, Any]] | None,
    workload: dict[str, Any] | None,
    notes: str,
    metadata: dict[str, Any] | None,
    started_monotonic: float,
) -> None:
    result = base_result(context)
    result.update(
        {
            "status": status,
            "finished_at": now_rfc3339(),
            "duration_ms": max(0, int((time.monotonic() - started_monotonic) * 1000)),
            "workload": workload or {},
            "metrics": metrics or [],
            "error": error,
            "artifacts": list_artifacts(output_dir),
            "notes": notes,
            "metadata": {**base_result(context)["metadata"], **(metadata or {})},
        }
    )
    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / "result.json"
    tmp = output_dir / "result.json.tmp"
    _write_json(result, path, tmp)
    try:
        import report as report_module

        html_path = report_module.write_result_html(output_dir, result)
        if html_path and html_path.is_file():
            artifacts = result.setdefault("artifacts", [])
            if not any(isinstance(item, dict) and item.get("path") == "result.html" for item in artifacts):
                artifacts.append(
                    {
                        "name": "result.html",
                        "path": "result.html",
                        "size_bytes": html_path.stat().st_size,
                    }
                )
            _write_json(result, path, tmp)
    except Exception as exc:  # noqa: BLE001 — report is an observation surface
        message = f"result.html 生成失败（{type(exc).__name__}: {exc}）；指标仍在 result.json"
        result["notes"] = ((result.get("notes") or "") + ("; " if result.get("notes") else "") + message).strip()
        _write_json(result, path, tmp)
        print(f"[{RUNNER_NAME}] {message}", file=sys.stderr)


def _write_json(result: dict[str, Any], path: Path, tmp: Path) -> None:
    tmp.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def _error(code: str, message: str, retryable: bool = False) -> dict[str, Any]:
    return {"code": code, "message": message[:1000], "detail": "", "retryable": retryable}


def main(argv: list[str] | None = None) -> int:
    started_wall = now_rfc3339()
    started_monotonic = time.monotonic()
    output_dir = Path(os.environ.get("AG_OUTPUT_DIR") or "/workspace/output")
    log_dir = output_dir / "logs"
    try:
        (output_dir / "logs").mkdir(parents=True, exist_ok=True)
        (output_dir / "raw").mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        print(f"[{RUNNER_NAME}] 无法创建输出目录 {output_dir}：{exc}", file=sys.stderr)
        return EXIT_USAGE
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)
    context = {
        "task_id": (os.environ.get("AG_TASK_ID") or "local").strip() or "local",
        "attempt_no": 1,
        "runner_seq": 1,
        "image_ref": os.environ.get("AG_RUNNER_IMAGE") or "unknown",
        "started_at": started_wall,
    }
    params: dict[str, Any] = {}
    env_cfg: dict[str, str] = {}
    try:
        context = load_context(started_wall)
        params_path = resolve_params_path(argv if argv is not None else sys.argv[1:])
        raw_params = load_params(params_path)
        params = validate_params(raw_params)
        env_cfg = load_env_config()
        try:
            evaluation.validate_environment(env_cfg)
        except evaluation.EvalParamError as exc:
            raise ParamError(str(exc)) from exc
        log(f"加载任务数据：{params['dataset_path']} split={params['split']}", log_dir)
        instances = select_instances(load_instances(params["dataset_path"], params["split"]), params)
        log(f"实例数={len(instances)} environment=k8s model={env_cfg['model_name']} upstream={env_cfg['upstream_url']} perf_proxy=embedded", log_dir)
        run = run_instances(instances, params, env_cfg, context, output_dir, log_dir, CANCEL_EVENT)
        if CANCEL_EVENT.is_set():
            _redact_raw_tree(output_dir, env_cfg.get("api_key", ""))
            finish_result(output_dir, context, status="failed", error=_error("CANCELED", "收到取消信号"), metrics=[], workload={"dataset_path": params["dataset_path"], "instances_total": len(instances), "instances_completed": run["completed"]}, notes="实例被取消，已停止后续实例。", metadata={"agent_version": run["agent_version"]}, started_monotonic=started_monotonic)
            return EXIT_CANCELED
        summary, records = run.get("perf_summary"), run.get("perf_records")
        server_cache = run.get("server_cache_summary")
        metrics = build_llm_metrics(summary, env_cfg["model_name"])
        metrics.extend(metrics_collector.build_server_cache_metrics(server_cache, env_cfg["model_name"]))
        workload = {
            "dataset_path": params["dataset_path"],
            "split": params["split"],
            "model": env_cfg["model_name"],
            "served_url": env_cfg["upstream_url"],
            "upstream_url": env_cfg["upstream_url"],
            "perf_proxy": "embedded",
            "prompt_profile": params["prompt_profile"],
            "prompt_seed": params["prompt_seed"],
            "system_prompt_tokens": run.get("system_prompt_tokens"),
            "metrics_info": params["metrics_info"] or None,
            "metrics_backend": ((server_cache or {}).get("overall") or {}).get("backend") if server_cache else None,
            "instances_total": len(instances),
            "instances_completed": run["completed"],
            "instances_submitted": run["submitted"],
            "instances_failed": len(run["failed"]),
            "rollout_parallel": params["rollout_parallel"],
            "max_parallel": params["max_parallel"],
            "step_limit": params["step_limit"],
            "include_usage": params["include_usage"],
            "tokenizer": env_cfg["model_path"],
            "image_prefix": params["image_prefix"],
        }
        metadata: dict[str, Any] = {
            "agent": "mini-swe-agent",
            "agent_version": run["agent_version"],
            "perf_summary_available": summary is not None,
            "perf_requests_count": len(records) if records is not None else 0,
            "failed_instances": run["failed"],
            "tokenizer_path": env_cfg["model_path"],
        }
        notes_parts: list[str] = []
        if run["failed"]:
            notes_parts.append(f"{len(run['failed'])} 个实例失败，详见 metadata.failed_instances")
        if summary is None:
            notes_parts.append("Runner 内置性能代理汇总不可用：未写 llm_* 指标")
        if records:
            sources: dict[str, int] = {}
            for rec in records:
                source = str(rec.get("token_count_source") or "unknown")
                sources[source] = sources.get(source, 0) + 1
            notes_parts.append("token_count_source=" + ",".join(f"{k}:{v}" for k, v in sorted(sources.items())))
        _redact_raw_tree(output_dir, env_cfg.get("api_key", ""))
        if run["completed"] == 0:
            finish_result(output_dir, context, status="failed", error=_error("AGENT_FAILED", "所有实例均未完成"), metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata=metadata, started_monotonic=started_monotonic)
            return EXIT_FAILED
        if summary is not None and not metrics:
            notes_parts.append("性能代理汇总为空：没有任何被代理记录的模型请求")
        if not params["evaluate"]:
            notes_parts.append("evaluate=false：未执行 SWE-bench 质量评测")
        else:
            try:
                predictions = evaluation.load_predictions(output_dir / "predictions.jsonl")
                if params["instance_ids"]:
                    wanted = set(params["instance_ids"])
                    predictions = [p for p in predictions if p["instance_id"] in wanted]
                    if not predictions:
                        raise evaluation.EvalParamError("过滤 instance_ids 后 predictions 文件没有任何匹配记录")
                service_url, service_token = evaluation.validate_environment(env_cfg)
                eval_cfg = {
                    "dataset": params["dataset"],
                    "dataset_revision": params["dataset_revision"],
                    "predictions": predictions,
                    "instance_ids": params["instance_ids"] or [],
                    "max_parallel": params["max_parallel"],
                    "eval_timeout_seconds": params["eval_timeout_seconds"],
                    "poll_interval_seconds": params["poll_interval_seconds"],
                    "eval_request_timeout_seconds": params["eval_request_timeout_seconds"],
                    "download_logs": params["download_logs"],
                    "service_url": service_url,
                    "token": service_token,
                }
                eval_result = evaluation.run_evaluation(
                    eval_cfg,
                    context,
                    output_dir,
                    cancel_event=CANCEL_EVENT,
                    log_fn=lambda message: log(message, log_dir),
                )
            except evaluation.EvalParamError as exc:
                notes_parts.append("SWE-bench 质量评测参数/输入错误")
                finish_result(output_dir, context, status="failed", error=_error("VALIDATION_ERROR", str(exc)), metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata=metadata, started_monotonic=started_monotonic)
                log(f"评测参数错误：{exc}", log_dir)
                return EXIT_USAGE
            except evaluation.ServiceHTTPError as exc:
                if exc.status in {400, 401, 403, 422}:
                    code_, exit_code = "VALIDATION_ERROR", EXIT_USAGE
                elif exc.status == 409:
                    code_, exit_code = "INTERNAL_ERROR", EXIT_FAILED
                else:
                    code_, exit_code = "EXECUTOR_UNAVAILABLE", EXIT_FAILED
                notes_parts.append("swe-bench-service 请求失败")
                finish_result(output_dir, context, status="failed", error=_error(code_, f"服务返回 HTTP {exc.status} {exc.code}：{exc.message}"), metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata=metadata, started_monotonic=started_monotonic)
                log(f"评测服务失败：HTTP {exc.status} {exc.code}：{exc.message}", log_dir)
                return exit_code
            except evaluation.ServiceUnavailable as exc:
                notes_parts.append("swe-bench-service 不可用或重试耗尽")
                finish_result(output_dir, context, status="failed", error=_error("EXECUTOR_UNAVAILABLE", str(exc), retryable=True), metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata=metadata, started_monotonic=started_monotonic)
                log(f"评测服务不可用：{exc}", log_dir)
                return EXIT_FAILED
            except Exception as exc:  # noqa: BLE001
                notes_parts.append("SWE-bench 评测阶段内部错误")
                finish_result(output_dir, context, status="failed", error=_error("INTERNAL_ERROR", f"{type(exc).__name__}: {exc}"), metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata={**metadata, "traceback": traceback.format_exc()[-4000:]}, started_monotonic=started_monotonic)
                log(f"评测内部错误：{type(exc).__name__}: {exc}", log_dir)
                return EXIT_FAILED
            if eval_result["status"] == "canceled":
                notes_parts.append(eval_result.get("notes", ""))
                finish_result(output_dir, context, status="failed", error=_error("CANCELED", "评测阶段收到取消信号；已请求服务清理实例 Pod。"), metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata=metadata, started_monotonic=started_monotonic)
                return EXIT_CANCELED
            if eval_result["status"] == "failed":
                eval_error = eval_result.get("error") or _error("INTERNAL_ERROR", "SWE-bench 服务评测失败", retryable=False)
                notes_parts.append(eval_result.get("notes", ""))
                finish_result(output_dir, context, status="failed", error=eval_error, metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata=metadata, started_monotonic=started_monotonic)
                return EXIT_CANCELED if eval_error.get("code") == "CANCELED" else EXIT_FAILED
            metrics.extend(eval_result.get("metrics", []))
            workload.update(eval_result.get("workload", {}))
            metadata.update(eval_result.get("metadata", {}))
            notes_parts.append(eval_result.get("notes", ""))
            _redact_raw_tree(output_dir, env_cfg.get("api_key", ""))
        finish_result(output_dir, context, status="succeeded", error=None, metrics=metrics, workload=workload, notes="; ".join(notes_parts), metadata=metadata, started_monotonic=started_monotonic)
        log(f"完成：status=succeeded instances={run['completed']}/{len(instances)} submitted={run['submitted']} metrics={len(metrics)} evaluate={params['evaluate']}", log_dir)
        return EXIT_OK
    except SystemExit as exc:
        return int(exc.code or 0)
    except ParamError as exc:
        finish_result(output_dir, context, status="failed", error=_error("VALIDATION_ERROR", str(exc)), metrics=[], workload={}, notes="输入或环境参数校验失败。", metadata={}, started_monotonic=started_monotonic)
        log(f"参数错误：{exc}", log_dir)
        return EXIT_USAGE
    except ExecutorUnavailable as exc:
        finish_result(output_dir, context, status="failed", error=_error("EXECUTOR_UNAVAILABLE", str(exc), retryable=True), metrics=[], workload={}, notes="SWE-bench 执行依赖不可用。", metadata={}, started_monotonic=started_monotonic)
        log(f"执行器不可用：{exc}", log_dir)
        return EXIT_FAILED
    except Exception as exc:  # noqa: BLE001
        _redact_raw_tree(output_dir, env_cfg.get("api_key", ""))
        finish_result(output_dir, context, status="failed", error=_error("INTERNAL_ERROR", f"{type(exc).__name__}: {exc}"), metrics=[], workload={}, notes="Runner 内部错误。", metadata={"traceback": traceback.format_exc()[-4000:]}, started_monotonic=started_monotonic)
        log(f"内部错误：{type(exc).__name__}: {exc}", log_dir)
        return EXIT_FAILED


if __name__ == "__main__":
    raise SystemExit(main())
