#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""Argus Runner「evalscope-acc」的运行期实现。

用 EvalScope（固定 1.16.x）对已在线的 OpenAI 兼容服务做精度评测：
  * 只接受已本地验证、能纯离线运行的基准数据集；
  * 数据集从挂载卷读取，先构造只含符号链接的临时视图，避免 EvalScope/datasets
    在本地数据集目录里删除 dataset_infos.json；
  * 把 EvalScope 的原生 JSON 报告归一化为平台 result.json schema 2.0，并生成
    result.csv / result.html；
  * JSONL 每条非空记录 = 一个独立实验组（独立校验、独立 workdir、labels.group）。
"""
from __future__ import annotations

import argparse
import csv
import html
import importlib.metadata
import json
import math
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

_RUNNER_DIR = Path(__file__).resolve().parent
if str(_RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(_RUNNER_DIR))
import argus_progress  # noqa: E402

RUNNER_NAME = "evalscope-acc"
RUNNER_VERSION = "1.1.0"
SCHEMA_VERSION = "2.0"

# 退出码（§5.8）：0 成功 / 1 业务失败 / 2 参数或输入错误。
EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2

CODE_VALIDATION_ERROR = "VALIDATION_ERROR"
CODE_RUNNER_NONZERO_EXIT = "RUNNER_NONZERO_EXIT"
CODE_RESULT_MISSING = "RESULT_MISSING"
CODE_RESULT_INVALID = "RESULT_INVALID"
CODE_RUNNER_TIMEOUT = "RUNNER_TIMEOUT"
CODE_RUNNER_ERROR = "RUNNER_ERROR"
CODE_CANCELED = "CANCELED"

DEFAULT_DATASET_BASE_PATH = "/mnt/private/dataset/evalscope"
DEFAULT_EVALSCOPE_CMD = "evalscope"
DEFAULT_BATCH_SIZE = 8
DEFAULT_LIMIT = 0
DEFAULT_IGNORE_ERRORS = True
DEFAULT_ENABLE_MULTIMODAL = False
DEFAULT_SEED = 42
DEFAULT_REPEATS = 1
DEFAULT_TEMPERATURE = 0.0
DEFAULT_TOP_P = 1.0
DEFAULT_MAX_TOKENS = 0
DEFAULT_REQUEST_TIMEOUT = 0.0
DEFAULT_RETRIES = 5
DEFAULT_STREAM = False
DEFAULT_COLLECT_PERF = True

# 已收纳的数据集：每个都在本地用 evalscope==1.16.0 + 离线模拟 OpenAI 服务验证过。
# 目录候选既兼容 evalscope benchmark 名，也兼容用户挂载卷里 dataset 仓库名。
DATASET_SPECS: dict[str, dict[str, Any]] = {
    "aime24": {"dirs": ("aime24",), "markers": ("*.parquet", "*.jsonl", "*.json")},
    "aime25": {"dirs": ("aime25",), "markers": ("*.jsonl", "*.json", "*.parquet")},
    "aime26": {"dirs": ("aime26",), "markers": ("*.jsonl", "*.json", "*.parquet")},
    "arc": {"dirs": ("arc", "ai2_arc", "ai2-arc"), "markers": ("ARC-Easy", "ARC-Challenge"),
            "required": ("ARC-Easy", "ARC-Challenge")},
    "arc_agi_2": {"dirs": ("arc_agi_2", "arc-agi-2"), "markers": ("data", "*.parquet")},
    "ceval": {"dirs": ("ceval",), "markers": ("accountant", "data", "*/test-*.parquet")},
    "cmath": {"dirs": ("cmath",), "markers": ("cmath_test.jsonl", "data")},
    "cmmlu": {"dirs": ("cmmlu",), "markers": ("data", "*/test-*.parquet", "test.jsonl")},
    "general_fc": {
        "dirs": ("general_fc", "GeneralFunctionCall-Test", "generalfunctioncall-test"),
        "file_candidates": ("test.jsonl", "default_test.jsonl", "default.jsonl"),
    },
    "gpqa_diamond": {"dirs": ("gpqa_diamond",), "markers": ("train.jsonl", "*.parquet")},
    "gsm8k": {"dirs": ("gsm8k",), "markers": ("main", "train.jsonl", "*.parquet")},
    "longbench_v2": {"dirs": ("longbench_v2", "LongBench-v2"), "markers": ("data.json", "*.parquet")},
    "mmlu": {"dirs": ("mmlu",), "markers": ("abstract_algebra", "all", "data", "*/test-*.parquet")},
    # ---- 多模态数据集：默认不执行，必须显式设置 enable_multimodal=true ----
    "cmmmu": {
        "dirs": ("cmmmu", "CMMMU", "lmms-lab/CMMMU"),
        "markers": ("data", "*.parquet"), "modality": "multimodal",
    },
    "mmmu_pro": {
        "dirs": ("mmmu_pro", "MMMU_Pro", "MMMU-Pro", "mmmu-pro",
                 "evalscope/MMMU_Pro", "AI-ModelScope/MMMU_Pro"),
        "markers": ("standard (4 options)", "standard (10 options)", "vision", "data", "*.parquet"),
        "modality": "multimodal",
    },
    "gsm8k_v": {
        "dirs": ("gsm8k_v", "GSM8K-V", "GSM8K_V", "gsm8k-v", "evalscope/GSM8K-V"),
        "markers": ("*.tsv", "*.parquet", "*.jsonl", "data"), "modality": "multimodal",
    },
    "omni_bench": {
        "dirs": ("omni_bench", "OmniBench", "omnibench", "m-a-p/OmniBench"),
        "markers": ("data", "*.parquet"), "modality": "multimodal",
    },
    "seed_bench_2_plus": {
        "dirs": ("seed_bench_2_plus", "SEED-Bench-2-Plus", "seed-bench-2-plus",
                 "SEED-Bench-2-plus", "evalscope/SEED-Bench-2-Plus"),
        "markers": ("data", "*.parquet"), "modality": "multimodal",
    },
    "docvqa": {
        "dirs": ("docvqa", "DocVQA", "lmms-lab/DocVQA"),
        "markers": ("DocVQA", "data", "*.parquet"), "modality": "multimodal",
    },
}

# 用户输入里常见的 dataset 仓库名/大小写别名 → 内部 benchmark 名。
DATASET_ALIASES = {
    "ai2_arc": "arc",
    "ai2-arc": "arc",
    "ai2arc": "arc",
    "arc-agi-2": "arc_agi_2",
    "arcagi2": "arc_agi_2",
    "generalfunctioncall-test": "general_fc",
    "generalfunctioncalltest": "general_fc",
    "general-function-calling": "general_fc",
    "longbench-v2": "longbench_v2",
    "longbenchv2": "longbench_v2",
    "chinese-simpleqa": "chinese_simpleqa",
    "chinese_simple_qa": "chinese_simpleqa",
    "chinesesimpleqa": "chinese_simpleqa",
    "lmms-lab/cmmmu": "cmmmu",
    "evalscope/mmmu_pro": "mmmu_pro",
    "evalscope/mmmu-pro": "mmmu_pro",
    "ai-modelscope/mmmu_pro": "mmmu_pro",
    "mmmu-pro": "mmmu_pro",
    "mmmupro": "mmmu_pro",
    "evalscope/gsm8k-v": "gsm8k_v",
    "gsm8k-v": "gsm8k_v",
    "gsm8kv": "gsm8k_v",
    "m-a-p/omnibench": "omni_bench",
    "omnibench": "omni_bench",
    "evalscope/seed-bench-2-plus": "seed_bench_2_plus",
    "seed-bench-2-plus": "seed_bench_2_plus",
    "lmms-lab/docvqa": "docvqa",
}

UNSUPPORTED_DATASETS = {
    "chinese_simpleqa": "需要 LLM-as-judge（ScoringPolicy.JUDGE_ONLY），旧流水线也未配置 judge，无法保证纯离线的确定性判分",
    "mmlu_pro": "未在 /mnt/private/dataset/evalscope 预下载，未纳入本地验证集合",
    "mmlu-redux": "未在 /mnt/private/dataset/evalscope 预下载，未纳入本地验证集合",
}

DEFAULTS: dict[str, Any] = {
    "dataset_base_path": DEFAULT_DATASET_BASE_PATH,
    "batch_size": DEFAULT_BATCH_SIZE,
    "limit": DEFAULT_LIMIT,
    "ignore_errors": DEFAULT_IGNORE_ERRORS,
    "enable_multimodal": DEFAULT_ENABLE_MULTIMODAL,
    "dataset_subsets": {},
    "dataset_extra_params": {},
    "seed": DEFAULT_SEED,
    "repeats": DEFAULT_REPEATS,
    "temperature": DEFAULT_TEMPERATURE,
    "top_p": DEFAULT_TOP_P,
    "max_tokens": DEFAULT_MAX_TOKENS,
    "request_timeout": DEFAULT_REQUEST_TIMEOUT,
    "retries": DEFAULT_RETRIES,
    "stream": DEFAULT_STREAM,
    "collect_perf": DEFAULT_COLLECT_PERF,
    "extra_info": "",
    "evalscope_cmd": DEFAULT_EVALSCOPE_CMD,
}
REQUIRED: tuple[str, ...] = ("datasets",)
DECLARED: frozenset[str] = frozenset(DEFAULTS) | frozenset(REQUIRED)

_CURRENT_PROC: subprocess.Popen[str] | None = None
_CANCEL_REQUESTED = False
_MERGED_LOGS: list[str] = []


class ParamError(Exception):
    """业务参数不合法：写 result.json(status=failed/VALIDATION_ERROR) 后退出码 2。"""

    def __init__(self, message: str, detail: str = ""):
        super().__init__(message)
        self.message = message
        self.detail = detail


# ---------------------------------------------------------------- 基础工具

def now_rfc3339() -> str:
    return datetime.now().astimezone().replace(microsecond=0).isoformat()


def log(message: str) -> None:
    """Runner 自己的日志：同时进 stderr（平台采集）与 logs/runner.log。"""
    print(f"[evalscope-acc] {message}", file=sys.stderr, flush=True)
    _MERGED_LOGS.append(f"[{now_rfc3339()}] {message}")
    if len(_MERGED_LOGS) > 2000:
        del _MERGED_LOGS[:1000]


def write_runner_log(output_dir: Path) -> None:
    try:
        logs_dir = output_dir / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        (logs_dir / "runner.log").write_text("\n".join(_MERGED_LOGS) + "\n", encoding="utf-8")
    except OSError:
        pass


def as_text(value: Any, default: str = "") -> str:
    if value is None:
        return default
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value).strip()


def as_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    try:
        text = str(value).strip()
        if not text:
            return default
        return int(text)
    except (TypeError, ValueError):
        return default


def as_float(value: Any, default: float = 0.0) -> float:
    if isinstance(value, bool):
        return default
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return default


def as_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    text = as_text(value).lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off"):
        return False
    return default


def tool_version() -> str:
    """镜像构建期可用 EVALSCOPE_VERSION 固定；否则读安装元数据。"""
    env = as_text(os.environ.get("EVALSCOPE_VERSION"))
    if env:
        return env
    try:
        return importlib.metadata.version("evalscope")
    except Exception:
        return "unknown"


# ---------------------------------------------------------------- 数据集解析

def canonical_dataset_name(raw: Any) -> str:
    """把用户输入（benchmark 名 / 仓库目录名 / 大小写变体）归一成内部名。"""
    name = as_text(raw)
    if not name:
        raise ParamError("datasets 里的数据集名不能为空")
    low = name.lower()
    if low in DATASET_SPECS:
        return low
    target = DATASET_ALIASES.get(low)
    if target in DATASET_SPECS:
        return target
    if target in UNSUPPORTED_DATASETS:
        raise ParamError(f"数据集 {name} 未纳入 evalscope-acc：{UNSUPPORTED_DATASETS[target]}")
    if low in UNSUPPORTED_DATASETS:
        raise ParamError(f"数据集 {name} 未纳入 evalscope-acc：{UNSUPPORTED_DATASETS[low]}")
    raise ParamError(
        f"不支持的数据集：{name}",
        "已收纳并本地验证的数据集：" + ", ".join(sorted(DATASET_SPECS)),
    )


def _marker_exists(directory: Path, marker: str) -> bool:
    if any(ch in marker for ch in "*?["):
        return any(directory.glob(marker))
    return (directory / marker).exists()


def resolve_dataset_source(base_path: Path, canonical: str) -> dict[str, Any]:
    """在 dataset_base_path 下找本地数据集，返回目录/文件与可读的检查信息。"""
    spec = DATASET_SPECS[canonical]
    dirs = [base_path / name for name in spec["dirs"]]
    existing = [path for path in dirs if path.is_dir()]
    if not existing:
        raise ParamError(
            f"数据集 {canonical} 的本地目录不存在：{', '.join(str(p) for p in dirs)}",
            "请确认 EVALSCOPE 数据集已放到 /mnt/private/dataset/evalscope（或输入里设置 dataset_base_path）",
        )
    if "file_candidates" in spec:
        for directory in existing:
            for filename in spec["file_candidates"]:
                candidate = directory / filename
                if candidate.is_file():
                    return {
                        "name": canonical, "kind": "file",
                        "source": str(candidate), "directory": str(directory),
                    }
        expected = " / ".join(spec["file_candidates"])
        raise ParamError(
            f"数据集 {canonical} 的目录存在，但缺少数据文件（期望以下之一：{expected}）："
            f"{', '.join(str(p) for p in existing)}"
        )
    markers = spec.get("markers", ())
    for directory in existing:
        required = spec.get("required", ())
        if (any(_marker_exists(directory, marker) for marker in markers)
                and all((directory / name).exists() for name in required)):
            return {
                "name": canonical, "kind": "dir",
                "source": str(directory), "directory": str(directory),
            }
    raise ParamError(
        f"数据集 {canonical} 的目录存在，但不像完整的数据集（需要 {', '.join(markers)}"
        + (f"，且同时具备 {', '.join(spec.get('required', ()))}" if spec.get("required") else "")
        + f"）："
        f"{', '.join(str(p) for p in existing)}"
    )


def _make_wrapper(source_dir: Path, dest: Path) -> Path:
    """递归创建真实目录 + 文件符号链接的数据集视图；避免修改源目录。"""
    if dest.is_symlink() or dest.is_file():
        dest.unlink()
    elif dest.exists():
        shutil.rmtree(dest, ignore_errors=True)
    dest.mkdir(parents=True, exist_ok=True)

    def link_tree(current_src: Path, current_dest: Path) -> None:
        for entry in current_src.iterdir():
            if entry.name in ("dataset_infos.json", ".git", ".cache"):
                continue
            target = current_dest / entry.name
            if entry.is_dir() and not entry.is_symlink():
                # 目录必须建成真实目录：datasets 的 data_files glob 不会进入符号链接目录。
                target.mkdir(parents=True, exist_ok=True)
                link_tree(entry, target)
                continue
            try:
                target.symlink_to(entry.resolve())
            except OSError:
                # 少数文件系统不支持 symlink：退化到复制（不复制 dataset_infos.json）。
                shutil.copy2(entry, target)

    link_tree(source_dir, dest)
    return dest


def prepare_dataset_args(cfg: dict[str, Any], staging_root: Path,
                         staged: dict[str, str]) -> dict[str, dict[str, Any]]:
    """构造 evalscope --dataset-args；通用数据集目录走临时 symlink 视图。"""
    args: dict[str, dict[str, Any]] = {}
    for item in cfg["resolved_datasets"]:
        name = item["name"]
        if item["kind"] == "file":
            dataset_id = item["source"]
        else:
            if name not in staged:
                wrapper = _make_wrapper(Path(item["source"]), staging_root / name)
                staged[name] = str(wrapper)
            dataset_id = staged[name]
        args[name] = {"dataset_id": dataset_id}
        if name in cfg["dataset_subsets"]:
            args[name]["subset_list"] = list(cfg["dataset_subsets"][name])
        if name in cfg["dataset_extra_params"]:
            args[name]["extra_params"] = dict(cfg["dataset_extra_params"][name])
    return args


# ---------------------------------------------------------------- 参数解析

def parse_cli(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="evalscope-acc：EvalScope 精度评测驱动（Argus Runner 内部实现）")
    parser.add_argument("--params-file", default="",
                        help="输入 JSONL；优先级 --params-file > $AG_PARAMS_FILE > /workspace/input/params.jsonl")
    parser.add_argument("--url", default="", help="覆盖 AG_SERVED_URL")
    parser.add_argument("--model_name", default="", help="覆盖 AG_SERVED_MODEL_NAME")
    return parser.parse_args(argv)


def resolve_params_file(cli_value: str) -> str:
    if cli_value:
        return cli_value
    env_value = os.environ.get("AG_PARAMS_FILE", "").strip()
    if env_value:
        return env_value
    default = "/workspace/input/params.jsonl"
    return default if os.path.isfile(default) else ""


def read_param_records(path: str | None) -> list[tuple[int, dict[str, Any]]]:
    """按 §5.3 逐行解析 JSONL；空白与 # 注释行跳过，返回原始 1-based 行号。"""
    if not path:
        return []
    try:
        fd = open(path, "r", encoding="utf-8")
    except OSError as exc:
        raise ParamError(f"输入文件不可读：{path}（{exc}）") from exc
    records: list[tuple[int, dict[str, Any]]] = []
    with fd:
        for lineno, line in enumerate(fd, start=1):
            text = line.strip()
            if not text or text.startswith("#"):
                continue
            try:
                obj = json.loads(text)
            except json.JSONDecodeError as exc:
                raise ParamError(f"输入第 {lineno} 行不是合法 JSON：{exc}") from exc
            if not isinstance(obj, dict):
                raise ParamError(f"输入第 {lineno} 行必须是 JSON 对象")
            records.append((lineno, obj))
    return records


def parse_datasets(value: Any) -> list[str]:
    if isinstance(value, str):
        items = [part for part in re.split(r"[,\s]+", value.strip()) if part]
    elif isinstance(value, list):
        items = value
    else:
        raise ParamError(f"datasets 必须是字符串数组，实际是 {type(value).__name__}")
    if not items:
        raise ParamError("datasets 不能为空数组")
    cleaned: list[str] = []
    seen: set[str] = set()
    for index, item in enumerate(items):
        if not isinstance(item, str):
            raise ParamError(f"datasets[{index}] 必须是字符串，实际是 {type(item).__name__}")
        name = canonical_dataset_name(item)
        if name in seen:
            log(f"datasets 里的重复项已去重：{item} → {name}")
            continue
        seen.add(name)
        cleaned.append(name)
    if not cleaned:
        raise ParamError("datasets 不能为空数组")
    return cleaned


def is_multimodal_dataset(name: str) -> bool:
    return DATASET_SPECS.get(name, {}).get("modality") == "multimodal"


def _parse_mapping(value: Any, field: str) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ParamError(f"{field} 必须是 JSON 对象（dataset -> 值），实际 {type(value).__name__}")
    return value


def _normalize_dataset_subsets(value: Any, selected: set[str]) -> dict[str, list[str]]:
    """dataset_subsets: {"mmlu": ["abstract_algebra"], "ceval": "law,logic"}。"""
    mapping = _parse_mapping(value, "dataset_subsets")
    result: dict[str, list[str]] = {}
    for raw_name, raw_subs in mapping.items():
        if not isinstance(raw_name, str) or not raw_name.strip():
            raise ParamError("dataset_subsets 的数据集名必须是非空字符串")
        canonical = canonical_dataset_name(raw_name)
        if canonical not in selected:
            raise ParamError(
                f"dataset_subsets 指定了未在 datasets 中选择的数据集：{raw_name}")
        if isinstance(raw_subs, str):
            items = [part for part in re.split(r"[,\s]+", raw_subs.strip()) if part]
        elif isinstance(raw_subs, list):
            items = raw_subs
        else:
            raise ParamError(
                f"dataset_subsets[{raw_name}] 必须是字符串数组（或逗号分隔字符串），"
                f"实际 {type(raw_subs).__name__}")
        if not items:
            raise ParamError(f"dataset_subsets[{raw_name}] 不能为空")
        cleaned: list[str] = []
        seen: set[str] = set()
        for index, item in enumerate(items):
            if not isinstance(item, str) or not item.strip():
                raise ParamError(
                    f"dataset_subsets[{raw_name}][{index}] 必须是非空字符串，实际 {item!r}")
            subset = item.strip()
            if subset in seen:
                continue
            seen.add(subset)
            cleaned.append(subset)
        result[canonical] = cleaned
    return result


def _normalize_dataset_extra_params(value: Any, selected: set[str]) -> dict[str, dict[str, Any]]:
    """dataset_extra_params: {"mmmu_pro": {"dataset_format": "vision"}}。"""
    mapping = _parse_mapping(value, "dataset_extra_params")
    result: dict[str, dict[str, Any]] = {}
    for raw_name, raw_params in mapping.items():
        if not isinstance(raw_name, str) or not raw_name.strip():
            raise ParamError("dataset_extra_params 的数据集名必须是非空字符串")
        canonical = canonical_dataset_name(raw_name)
        if canonical not in selected:
            raise ParamError(
                f"dataset_extra_params 指定了未在 datasets 中选择的数据集：{raw_name}")
        if raw_params is None:
            continue
        if not isinstance(raw_params, dict):
            raise ParamError(
                f"dataset_extra_params[{raw_name}] 必须是 JSON 对象，实际 {type(raw_params).__name__}")
        cleaned: dict[str, Any] = {}
        for key, val in raw_params.items():
            if not isinstance(key, str) or not key.strip():
                raise ParamError(f"dataset_extra_params[{raw_name}] 的键必须是非空字符串")
            cleaned[key.strip()] = val
        if cleaned:
            result[canonical] = cleaned
    return result


def _int_field(merged: dict[str, Any], name: str, default: int, minimum: int) -> int:
    raw = merged.get(name, default)
    if isinstance(raw, bool):
        raise ParamError(f"{name} 必须是整数，实际 {raw!r}")
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        raise ParamError(f"{name} 必须是整数，实际 {raw!r}")
    if value < minimum:
        raise ParamError(f"{name} 必须 >= {minimum}，实际 {value}")
    return value


def _float_field(merged: dict[str, Any], name: str, default: float,
                 minimum: float | None = None, maximum: float | None = None,
                 exclusive_minimum: bool = False) -> float:
    raw = merged.get(name, default)
    if isinstance(raw, bool):
        raise ParamError(f"{name} 必须是数值，实际 {raw!r}")
    try:
        value = float(str(raw).strip())
    except (TypeError, ValueError):
        raise ParamError(f"{name} 必须是数值，实际 {raw!r}")
    if not math.isfinite(value):
        raise ParamError(f"{name} 必须是有限数值，实际 {raw!r}")
    if minimum is not None:
        if exclusive_minimum and value <= minimum:
            raise ParamError(f"{name} 必须 > {minimum}，实际 {value}")
        if not exclusive_minimum and value < minimum:
            raise ParamError(f"{name} 必须 >= {minimum}，实际 {value}")
    if maximum is not None and value > maximum:
        raise ParamError(f"{name} 必须 <= {maximum}，实际 {value}")
    return value


def _normalize_record(row: dict[str, Any], defaults: dict[str, Any]) -> dict[str, Any]:
    unknown = sorted(set(row) - set(DECLARED))
    if unknown:
        raise ParamError(f"未声明字段：{', '.join(unknown)}")
    merged = dict(defaults)
    merged.update(row)
    if "datasets" not in merged or merged.get("datasets") is None:
        raise ParamError("缺少必填参数 datasets")
    datasets = parse_datasets(merged["datasets"])
    enable_multimodal = as_bool(merged.get("enable_multimodal"), DEFAULT_ENABLE_MULTIMODAL)
    active_datasets = [
        name for name in datasets
        if enable_multimodal or not is_multimodal_dataset(name)
    ]
    skipped_datasets = [
        name for name in datasets
        if is_multimodal_dataset(name) and not enable_multimodal
    ]
    if not active_datasets:
        raise ParamError(
            "所选数据集均为多模态数据集，但当前未开启多模态测试（enable_multimodal=false）："
            + ", ".join(skipped_datasets),
            "多模态数据集默认不执行；请在输入里显式设置 enable_multimodal=true，"
            "或同时选择纯文本数据集",
        )
    merged["enable_multimodal"] = enable_multimodal
    merged["datasets"] = datasets
    merged["active_datasets"] = active_datasets
    merged["skipped_datasets"] = skipped_datasets

    selected_set = set(datasets)
    merged["dataset_subsets"] = _normalize_dataset_subsets(
        merged.get("dataset_subsets"), selected_set)
    merged["dataset_extra_params"] = _normalize_dataset_extra_params(
        merged.get("dataset_extra_params"), selected_set)

    base = as_text(merged.get("dataset_base_path")) or DEFAULT_DATASET_BASE_PATH
    if not os.path.isabs(base):
        raise ParamError(f"dataset_base_path 必须是绝对路径，实际 {base!r}")
    base_path = Path(base)
    if not base_path.is_dir():
        raise ParamError(f"dataset_base_path 不存在或不是目录：{base}")
    merged["dataset_base_path"] = base
    merged["resolved_datasets"] = [
        resolve_dataset_source(base_path, name) for name in active_datasets
    ]

    merged["batch_size"] = _int_field(merged, "batch_size", DEFAULT_BATCH_SIZE, 1)
    limit_raw = merged.get("limit", DEFAULT_LIMIT)
    if limit_raw is None or (isinstance(limit_raw, str) and not limit_raw.strip()):
        limit = 0
    elif isinstance(limit_raw, bool) or isinstance(limit_raw, float) and not limit_raw.is_integer():
        raise ParamError(f"limit 必须是非负整数（0 = 全部），实际 {limit_raw!r}")
    else:
        try:
            limit = int(str(limit_raw).strip())
        except (TypeError, ValueError):
            raise ParamError(f"limit 必须是非负整数（0 = 全部），实际 {limit_raw!r}")
    if limit < 0:
        raise ParamError(f"limit 必须 >= 0（0 = 全部），实际 {limit}")
    merged["limit"] = limit

    merged["ignore_errors"] = as_bool(merged.get("ignore_errors"), DEFAULT_IGNORE_ERRORS)
    merged["seed"] = _int_field(merged, "seed", DEFAULT_SEED, 0)
    merged["repeats"] = _int_field(merged, "repeats", DEFAULT_REPEATS, 1)
    merged["temperature"] = _float_field(
        merged, "temperature", DEFAULT_TEMPERATURE, minimum=0.0, maximum=2.0)
    merged["top_p"] = _float_field(
        merged, "top_p", DEFAULT_TOP_P, minimum=0.0, maximum=1.0,
        exclusive_minimum=True)
    merged["max_tokens"] = _int_field(merged, "max_tokens", DEFAULT_MAX_TOKENS, 0)
    merged["request_timeout"] = _float_field(
        merged, "request_timeout", DEFAULT_REQUEST_TIMEOUT, minimum=0.0)
    merged["retries"] = _int_field(merged, "retries", DEFAULT_RETRIES, 0)
    merged["stream"] = as_bool(merged.get("stream"), DEFAULT_STREAM)
    merged["collect_perf"] = as_bool(merged.get("collect_perf"), DEFAULT_COLLECT_PERF)
    merged["extra_info"] = as_text(merged.get("extra_info"))
    merged["evalscope_cmd"] = as_text(merged.get("evalscope_cmd")) or DEFAULT_EVALSCOPE_CMD
    return merged


def normalize_records(records: list[tuple[int, dict[str, Any]]],
                      defaults: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """逐条独立套默认值/校验；每条输入记录即一个实验组。"""
    defaults = defaults if defaults is not None else DEFAULTS
    if not records:
        raise ParamError(
            "缺少必填参数 datasets",
            '例：{"datasets":["gsm8k"],"batch_size":8}',
        )
    configs: list[dict[str, Any]] = []
    for group, (lineno, row) in enumerate(records, start=1):
        try:
            cfg = _normalize_record(dict(row), defaults)
        except ParamError as exc:
            message = exc.message
            if not (message.startswith("输入第") or message.startswith("第 ")):
                message = f"输入第 {lineno} 行（第 {group} 组）：{message}"
            raise ParamError(message, exc.detail) from exc
        cfg["group"] = group
        cfg["input_line"] = lineno
        configs.append(cfg)
    return configs


def sanitize_url(raw: str) -> str:
    url = raw.strip()
    if not url:
        return ""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ParamError(
            f"被测服务地址必须是 http(s) URL，实际 {raw!r}",
            "平台注入 AG_SERVED_URL（如 http://svc.ns.svc:8000/v1），独立运行用 --url",
        )
    netloc = parsed.hostname or ""
    if ":" in netloc and not netloc.startswith("["):
        netloc = f"[{netloc}]"
    if parsed.port:
        netloc += f":{parsed.port}"
    return parsed._replace(netloc=netloc).geturl()


def build_child_env(api_key: str, url: str) -> dict[str, str]:
    """离线/无代理子进程环境；API key 只经环境变量传递，不进 argv。"""
    env = dict(os.environ)
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env.pop(key, None)
    env.update({
        "HF_HUB_OFFLINE": "1",
        "HF_DATASETS_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "MODELSCOPE_OFFLINE": "1",
        "PYTHONUNBUFFERED": "1",
        "EVALSCOPE_API_KEY": api_key or "EMPTY",
    })
    host = urlparse(url).hostname
    if host:
        for key in ("NO_PROXY", "no_proxy"):
            existing = env.get(key, "")
            hosts = [part.strip() for part in existing.split(",") if part.strip()]
            if host not in hosts:
                hosts.append(host)
            env[key] = ",".join(hosts)
    return env


def build_command(cfg: dict[str, Any], model_name: str, url: str,
                  work_dir: str, dataset_args: dict[str, dict[str, Any]]) -> list[str]:
    try:
        base = shlex.split(cfg["evalscope_cmd"])
    except ValueError as exc:
        raise ParamError(f"evalscope_cmd 解析失败：{exc}") from exc
    if not base:
        raise ParamError("evalscope_cmd 不能为空")
    cmd = base + [
        "eval",
        "--model", model_name,
        "--api-url", url,
        "--api-key", "",                # 真凭据走 EVALSCOPE_API_KEY，避免进 argv/ps
        "--datasets", *cfg["active_datasets"],
        "--dataset-args", json.dumps(dataset_args, ensure_ascii=False, separators=(",", ":")),
        "--work-dir", work_dir,
        "--no-timestamp",
        "--eval-batch-size", str(cfg["batch_size"]),
        "--eval-type", "openai_api",
        "--seed", str(cfg["seed"]),
        "--repeats", str(cfg["repeats"]),
    ]
    generation_config: dict[str, Any] = {
        "temperature": cfg["temperature"],
        "top_p": cfg["top_p"],
        "retries": cfg["retries"],
        "stream": cfg["stream"],
    }
    if cfg["max_tokens"] > 0:
        generation_config["max_tokens"] = cfg["max_tokens"]
    if cfg["request_timeout"] > 0:
        generation_config["timeout"] = cfg["request_timeout"]
    cmd += ["--generation-config",
            json.dumps(generation_config, ensure_ascii=False, separators=(",", ":"))]
    if cfg["limit"] > 0:
        cmd += ["--limit", str(cfg["limit"])]
    if cfg["ignore_errors"]:
        cmd += ["--ignore-errors"]
    if not cfg["collect_perf"]:
        cmd += ["--no-collect-perf"]
    return cmd


# ---------------------------------------------------------------- 执行

def _terminate_process(proc: subprocess.Popen[str] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        if os.name != "nt":
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        else:
            # proc 是进度适配器；Windows 上必须按进程树杀，不能只杀包装进程
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
            )
    except OSError:
        try:
            proc.terminate()
        except OSError:
            pass


def _handle_signal(signum: int, _frame: Any) -> None:
    global _CANCEL_REQUESTED
    _CANCEL_REQUESTED = True
    log(f"收到信号 {signum}：终止 evalscope 子进程（Task 取消）")
    _terminate_process(_CURRENT_PROC)


def run_command(cmd: list[str], env: dict[str, str], cwd: Path,
                log_path: Path) -> tuple[int, bool]:
    """流式运行 evalscope，输出同时进平台日志与 logs/evalscope*.log。"""
    global _CURRENT_PROC
    log_path.parent.mkdir(parents=True, exist_ok=True)
    # 统一进度适配器：EvalScope 的 TqdmLogging 在 TTY 下用 tqdm（外层 Running[eval]
    # + 各数据集内层条）不断用 CR/ANSI 重绘。适配器把当前进度行写独立快照、stdout
    # 只保留普通日志与最终行；evalscope*.log 由适配器按原始字节落盘。
    progress_file = argus_progress.default_progress_file(
        str(Path(log_path).resolve().parent.parent)
    )
    argus_progress.clear_progress(progress_file)
    try:
        log_path.write_bytes(b"")
    except OSError as exc:
        message = f"无法初始化 evalscope 日志 {log_path}：{exc}\n"
        sys.stderr.write(message)
        return 1, False
    wrapped = argus_progress.wrap_command(cmd, progress_file, raw_log=str(log_path))
    try:
        proc = subprocess.Popen(
            wrapped,
            cwd=str(cwd),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
            start_new_session=(os.name != "nt"),
        )
    except OSError as exc:
        message = f"无法启动 evalscope 命令 {cmd[0]!r}：{exc}\n"
        with log_path.open("a", encoding="utf-8", errors="replace") as sink:
            sink.write(message)
        sys.stderr.write(message)
        return 127, False
    _CURRENT_PROC = proc
    try:
        assert proc.stdout is not None
        out = getattr(sys.stdout, "buffer", None)
        while True:
            chunk = os.read(proc.stdout.fileno(), 65536)
            if not chunk:
                break
            if out is not None:
                out.write(chunk)
                out.flush()
            else:
                sys.stdout.write(chunk.decode("utf-8", "replace"))
                sys.stdout.flush()
        code = proc.wait()
    finally:
        _CURRENT_PROC = None
    return code, _CANCEL_REQUESTED


# ---------------------------------------------------------------- 报告解析

def _normalize_metric_name(raw: Any) -> str:
    name = re.sub(r"[^0-9A-Za-z]+", "_", str(raw or "")).strip("_").lower()
    return name or "score"


def _finite_number(value: Any) -> float | int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        return value
    try:
        number = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number):
        return None
    return int(number) if number.is_integer() else number


def _metric_unit_stat(name: str, metric: dict[str, Any]) -> tuple[str, str]:
    sem = metric.get("semantics") if isinstance(metric.get("semantics"), dict) else {}
    kind = as_text(sem.get("kind")).lower()
    raw_unit = as_text(sem.get("raw_unit")).lower()
    if name.startswith("count_") or kind == "count" or raw_unit == "count":
        return "count", "count"
    return "score", "mean"


def extract_metrics(report: dict[str, Any], dataset: str, group: int) -> list[dict[str, Any]]:
    """把 evalscope 1.16 report.metrics 转成平台 ResultMetric[]（含总体与子集）。"""
    metrics: list[dict[str, Any]] = []
    raw_metrics = report.get("metrics")
    if not isinstance(raw_metrics, list):
        return metrics
    primary_identity = report.get("primary_metric_identity") or {}
    for metric in raw_metrics:
        if not isinstance(metric, dict):
            continue
        identity = metric.get("identity") if isinstance(metric.get("identity"), dict) else {}
        raw_name = as_text(identity.get("name") or metric.get("name") or metric.get("legacy_name")) or "score"
        name = _normalize_metric_name(raw_name)
        aggregation = as_text(identity.get("aggregation") or metric.get("aggregation")) or "mean"
        dimensions = identity.get("dimensions") if isinstance(identity.get("dimensions"), dict) else {}
        value = _finite_number(metric.get("score"))
        if value is None:
            value = _finite_number(metric.get("value"))
        if value is None:
            continue
        unit, statistic = _metric_unit_stat(name, metric)
        base_labels: dict[str, Any] = {
            "dataset": dataset,
            "metric": raw_name,
            "aggregation": aggregation,
            "group": int(group),
        }
        if dimensions:
            base_labels["dimensions"] = json.dumps(
                dimensions, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        if primary_identity and identity == primary_identity:
            base_labels["primary"] = True
        sample_size = metric.get("num")
        if not isinstance(sample_size, int) or isinstance(sample_size, bool):
            sample_size = None
        metrics.append({
            "name": name,
            "value": value,
            "unit": unit,
            "statistic": statistic,
            **({"sample_size": sample_size} if sample_size is not None else {}),
            "labels": dict(base_labels),
        })
        categories = metric.get("categories") if isinstance(metric.get("categories"), list) else []
        subsets: list[tuple[str, dict[str, Any]]] = []
        for category in categories:
            if not isinstance(category, dict):
                continue
            cat_names = category.get("name") or []
            cat_name = "/".join(str(x) for x in cat_names) if isinstance(cat_names, list) else str(cat_names)
            for sub in category.get("subsets") or []:
                if isinstance(sub, dict) and as_text(sub.get("name")):
                    subsets.append((cat_name, sub))
        # 单子集（aime/gsm8k 等）不重复出子集行；多子集（MMLU/C-Eval 等）保留细粒度分数。
        if len(subsets) > 1:
            for cat_name, sub in subsets:
                sub_value = _finite_number(sub.get("score"))
                if sub_value is None:
                    continue
                sub_labels = {k: v for k, v in base_labels.items() if k != "primary"}
                sub_labels["subset"] = as_text(sub.get("name"))
                if cat_name:
                    sub_labels["category"] = cat_name
                sub_num = sub.get("num")
                if not isinstance(sub_num, int) or isinstance(sub_num, bool):
                    sub_num = sample_size
                metrics.append({
                    "name": name,
                    "value": sub_value,
                    "unit": unit,
                    "statistic": statistic,
                    **({"sample_size": sub_num} if sub_num is not None else {}),
                    "labels": sub_labels,
                })
    return metrics


def read_reports(report_dir: Path) -> tuple[dict[str, tuple[Path, dict[str, Any]]], list[str]]:
    """读取 evalscope reports 下所有 JSON；按 report.dataset_name 建索引。"""
    found: dict[str, tuple[Path, dict[str, Any]]] = {}
    errors: list[str] = []
    if not report_dir.is_dir():
        return found, errors
    for path in sorted(report_dir.rglob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            errors.append(f"{path.name}: {exc}")
            continue
        if not isinstance(data, dict):
            continue
        raw_name = as_text(data.get("dataset_name")) or path.stem
        try:
            canonical = canonical_dataset_name(raw_name)
        except ParamError:
            canonical = raw_name
        found[canonical] = (path, data)
    return found, errors


def log_tail(path: Path, lines: int = 8) -> str:
    try:
        content = path.read_text(encoding="utf-8", errors="replace").splitlines()
        return " / ".join(line.strip() for line in content[-lines:] if line.strip())
    except OSError:
        return ""


def collect_group_outcomes(cfg: dict[str, Any], group_dir: Path, rc: int,
                           canceled: bool, elapsed_s: float,
                           log_path: Path) -> tuple[list[dict[str, Any]], list[str]]:
    reports, read_errors = read_reports(group_dir / "reports")
    notes: list[str] = []
    for error in read_errors:
        notes.append(f"第 {cfg['group']} 组报告解析失败：{error}")
    outcomes: list[dict[str, Any]] = []
    for dataset in cfg["active_datasets"]:
        entry = reports.get(dataset)
        status = "failed"
        reason = ""
        error_code = ""
        metrics: list[dict[str, Any]] = []
        pretty = dataset
        execution_summary: dict[str, Any] = {}
        if entry is not None:
            _path, report = entry
            pretty = as_text(report.get("dataset_pretty_name")) or dataset
            metrics = extract_metrics(report, dataset, cfg["group"])
            execution_summary = report.get("execution_summary") if isinstance(
                report.get("execution_summary"), dict) else {}
            if metrics:
                status = "succeeded"
            else:
                reason = "报告没有可解析的指标"
                error_code = CODE_RESULT_MISSING
        else:
            reason = f"evalscope 未产出 {dataset} 的报告（exit={rc}）"
            error_code = CODE_CANCELED if canceled else (
                CODE_RUNNER_NONZERO_EXIT if rc != 0 else CODE_RESULT_MISSING)
        if status == "succeeded":
            errored = execution_summary.get("errored")
            if isinstance(errored, int) and errored > 0:
                notes.append(
                    f"第 {cfg['group']} 组数据集 {dataset} 有 {errored} 条样本请求失败（ignore_errors={cfg['ignore_errors']}）")
            if execution_summary.get("incomplete"):
                notes.append(f"第 {cfg['group']} 组数据集 {dataset} 执行不完整")
        outcomes.append({
            "group": cfg["group"],
            "input_line": cfg["input_line"],
            "dataset": dataset,
            "dataset_pretty": pretty,
            "status": status,
            "reason": reason,
            "error_code": error_code,
            "metrics": metrics,
            "duration_s": round(elapsed_s, 2),
            "execution_summary": execution_summary,
        })
    for dataset in cfg.get("skipped_datasets") or []:
        outcomes.append({
            "group": cfg["group"],
            "input_line": cfg["input_line"],
            "dataset": dataset,
            "dataset_pretty": dataset,
            "status": "skipped",
            "reason": "未开启多模态测试（enable_multimodal=false），已跳过",
            "error_code": "",
            "metrics": [],
            "duration_s": 0.0,
            "execution_summary": {},
        })
    if rc != 0 and not canceled:
        tail = log_tail(log_path)
        notes.append(
            f"第 {cfg['group']} 组 evalscope 退出码 {rc}" + (f"：{tail}" if tail else ""))
    return outcomes, notes


# ---------------------------------------------------------------- 产物

def list_artifacts(output_dir: Path) -> list[dict[str, Any]]:
    excluded = {"result.json", "result.csv", "result.html", "evaluation_summary.csv"}
    artifacts: list[dict[str, Any]] = []
    try:
        paths = sorted(output_dir.rglob("*"))
    except OSError:
        return artifacts
    for path in paths:
        try:
            if path.is_symlink() or not path.is_file():
                continue
            rel = path.relative_to(output_dir).as_posix()
            if rel in excluded or rel.endswith(".tmp"):
                continue
            artifacts.append({"name": rel, "path": rel, "size_bytes": path.stat().st_size})
        except OSError:
            continue
        if len(artifacts) >= 300:
            break
    return artifacts


def _group_summary(cfg: dict[str, Any], outcomes: list[dict[str, Any]]) -> dict[str, Any]:
    group_outcomes = [o for o in outcomes if int(o.get("group", 0)) == int(cfg["group"])]
    succeeded = [o for o in group_outcomes if o["status"] == "succeeded"]
    skipped = [o for o in group_outcomes if o["status"] == "skipped"]
    failed = [o for o in group_outcomes if o["status"] == "failed"]
    return {
        "group": cfg["group"],
        "input_line": cfg["input_line"],
        "datasets": cfg["datasets"],
        "active_datasets": cfg["active_datasets"],
        "skipped_datasets": cfg["skipped_datasets"],
        "dataset_base_path": cfg["dataset_base_path"],
        "batch_size": cfg["batch_size"],
        "limit": cfg["limit"],
        "ignore_errors": cfg["ignore_errors"],
        "enable_multimodal": cfg["enable_multimodal"],
        "dataset_subsets": cfg["dataset_subsets"],
        "dataset_extra_params": cfg["dataset_extra_params"],
        "seed": cfg["seed"],
        "repeats": cfg["repeats"],
        "temperature": cfg["temperature"],
        "top_p": cfg["top_p"],
        "max_tokens": cfg["max_tokens"],
        "request_timeout": cfg["request_timeout"],
        "retries": cfg["retries"],
        "stream": cfg["stream"],
        "collect_perf": cfg["collect_perf"],
        "extra_info": cfg["extra_info"],
        "status": "succeeded" if succeeded else "failed",
        "datasets_total": len(group_outcomes),
        "datasets_succeeded": len(succeeded),
        "datasets_skipped": len(skipped),
        "datasets_failed": len(failed),
    }


def build_result(cfgs: list[dict[str, Any]], context: dict[str, Any],
                 outcomes: list[dict[str, Any]], overall_status: str,
                 error: dict[str, Any] | None, notes: list[str],
                 artifacts: list[dict[str, Any]]) -> dict[str, Any]:
    raw_metrics: list[dict[str, Any]] = []
    for outcome in outcomes:
        raw_metrics.extend(outcome.get("metrics") or [])
    seen: set[tuple[Any, ...]] = set()
    metrics: list[dict[str, Any]] = []
    dropped = 0
    for metric in raw_metrics:
        key = (
            metric["name"], metric["statistic"],
            json.dumps(metric.get("labels") or {}, ensure_ascii=False, sort_keys=True),
        )
        if key in seen:
            dropped += 1
            continue
        seen.add(key)
        metrics.append(metric)
    if dropped:
        notes.append(f"{dropped} 条指标因 (name,statistic,labels) 重复被丢弃")
    for outcome in outcomes:
        if outcome["status"] == "skipped":
            notes.append(
                f"第 {outcome['group']} 组数据集 {outcome['dataset']} 已跳过：{outcome['reason']}")
        elif outcome["status"] != "succeeded":
            notes.append(
                f"第 {outcome['group']} 组数据集 {outcome['dataset']} 未出数：{outcome['reason']}")
    first = cfgs[0]
    workload: dict[str, Any] = {
        "model_name": first.get("model_name", ""),
        "datasets": first["datasets"],
        "active_datasets": first["active_datasets"],
        "skipped_datasets": first["skipped_datasets"],
        "dataset_base_path": first["dataset_base_path"],
        "batch_size": first["batch_size"],
        "limit": first["limit"],
        "ignore_errors": first["ignore_errors"],
        "enable_multimodal": first["enable_multimodal"],
        "dataset_subsets": first["dataset_subsets"],
        "dataset_extra_params": first["dataset_extra_params"],
        "seed": first["seed"],
        "repeats": first["repeats"],
        "temperature": first["temperature"],
        "top_p": first["top_p"],
        "max_tokens": first["max_tokens"],
        "request_timeout": first["request_timeout"],
        "retries": first["retries"],
        "stream": first["stream"],
        "collect_perf": first["collect_perf"],
        "extra_info": first["extra_info"],
        "target": first.get("target", {}),
    }
    if len(cfgs) > 1:
        workload["group_count"] = len(cfgs)
        workload["groups"] = [_group_summary(cfg, outcomes) for cfg in cfgs]
    elapsed_ms = int(round((time.time() - context["start_epoch"]) * 1000))
    result: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "task_id": context["task_id"],
        "attempt_no": context["attempt_no"],
        "runner_seq": context["runner_seq"],
        "runner": {
            "name": context["runner_name"],
            "version": context["runner_version"],
            "image_ref": context["image_ref"],
        },
        "status": overall_status,
        "started_at": context["started_at"],
        "finished_at": now_rfc3339(),
        "duration_ms": elapsed_ms,
        "workload": workload,
        "metrics": metrics,
        "error": error,
        "artifacts": artifacts,
        "notes": "；".join(notes) if notes else "",
        "metadata": {
            "tool": "evalscope",
            "tool_version": context.get("tool_version") or tool_version(),
            "runner": RUNNER_NAME,
            "model_name": first.get("model_name", ""),
            "api_url": first.get("target", {}).get("api_url", ""),
            "extra_info": first["extra_info"],
        },
    }
    return result


def write_result(output_dir: Path, result: dict[str, Any]) -> None:
    path = output_dir / "result.json"
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def write_tables(output_dir: Path, cfgs: list[dict[str, Any]],
                 outcomes: list[dict[str, Any]], context: dict[str, Any]) -> None:
    """写 result.csv / evaluation_summary.csv / result.html（纯自包含）。"""
    model_name = cfgs[0].get("model_name", "") if cfgs else ""
    api_url = cfgs[0].get("target", {}).get("api_url", "") if cfgs else ""
    csv_rows: list[list[Any]] = []
    for outcome in outcomes:
        metrics = outcome.get("metrics") or []
        if not metrics:
            csv_rows.append([
                outcome["group"], outcome["input_line"], outcome["status"], model_name,
                outcome["dataset"], "", "", "", "", "", "",
                outcome["reason"], f"{outcome['duration_s']:.2f}",
            ])
            continue
        for metric in metrics:
            labels = metric.get("labels") or {}
            csv_rows.append([
                outcome["group"], outcome["input_line"], outcome["status"], model_name,
                outcome["dataset"], labels.get("metric", metric["name"]),
                labels.get("aggregation", ""), labels.get("subset", ""),
                metric["value"], metric["unit"], metric.get("sample_size", ""),
                outcome["reason"], f"{outcome['duration_s']:.2f}",
            ])
    header = [
        "group", "input_line", "status", "model_name", "dataset", "metric",
        "aggregation", "subset", "value", "unit", "sample_size", "reason", "duration_s",
    ]
    with (output_dir / "result.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(header)
        writer.writerows(csv_rows)

    # 兼容 Jenkins 旧 evaluation_summary.csv 的列；每行取总体指标（不带 subset 标签）。
    summary_header = ["Timestamp", "Model Name", "API URL", "Dataset", "Metric", "Score", "Num Samples"]
    with (output_dir / "evaluation_summary.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(summary_header)
        for outcome in outcomes:
            for metric in outcome.get("metrics") or []:
                labels = metric.get("labels") or {}
                if labels.get("subset"):
                    continue
                writer.writerow([
                    context["started_at"], model_name, api_url,
                    outcome["dataset_pretty"], labels.get("metric", metric["name"]),
                    metric["value"], metric.get("sample_size", ""),
                ])

    title = f"EvalScope accuracy report - {html.escape(model_name)}"
    table_header = ["Group", "Dataset", "Metric", "Aggregation", "Subset", "Score", "Samples", "Status"]
    body_rows: list[str] = []
    for outcome in outcomes:
        rows_for_outcome = [m for m in (outcome.get("metrics") or [])]
        if not rows_for_outcome:
            cells = [outcome["group"], outcome["dataset_pretty"], outcome["reason"],
                     "", "", "", "", outcome["status"]]
            body_rows.append("<tr>" + "".join(f"<td>{html.escape(str(c))}</td>" for c in cells) + "</tr>")
            continue
        for metric in rows_for_outcome:
            labels = metric.get("labels") or {}
            cells = [
                outcome["group"], outcome["dataset_pretty"],
                labels.get("metric", metric["name"]), labels.get("aggregation", ""),
                labels.get("subset", ""), metric["value"], metric.get("sample_size", ""),
                outcome["status"],
            ]
            body_rows.append("<tr>" + "".join(f"<td>{html.escape(str(c))}</td>" for c in cells) + "</tr>")
    document = (
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
        f"<title>{title}</title>"
        "<style>body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;margin:24px;color:#172033}"
        "table{border-collapse:collapse;width:100%;font-size:13px}"
        "th,td{border:1px solid #d5dbe7;padding:6px 8px;text-align:left}th{background:#eef3fb}"
        "tr:nth-child(even){background:#f8fafc}</style></head><body>"
        f"<h1>{title}</h1><p>API URL: {html.escape(api_url)}</p>"
        f"<p>Started: {html.escape(context['started_at'])}</p>"
        "<table><thead><tr>" + "".join(f"<th>{html.escape(h)}</th>" for h in table_header)
        + "</tr></thead><tbody>" + "".join(body_rows) + "</tbody></table></body></html>"
    )
    (output_dir / "result.html").write_text(document, encoding="utf-8")


def build_failure_payload(context: dict[str, Any], code: str, message: str,
                          detail: dict[str, Any] | None = None,
                          notes: str = "") -> dict[str, Any]:
    elapsed_ms = int(round((time.time() - context["start_epoch"]) * 1000))
    return {
        "schema_version": SCHEMA_VERSION,
        "task_id": context["task_id"],
        "attempt_no": context["attempt_no"],
        "runner_seq": context["runner_seq"],
        "runner": {
            "name": context["runner_name"],
            "version": context["runner_version"],
            "image_ref": context["image_ref"],
        },
        "status": "failed",
        "started_at": context["started_at"],
        "finished_at": now_rfc3339(),
        "duration_ms": elapsed_ms,
        "workload": {
            "model_name": context.get("model_name", ""),
            "datasets": [],
            "active_datasets": [],
            "skipped_datasets": [],
            "dataset_base_path": DEFAULT_DATASET_BASE_PATH,
            "batch_size": DEFAULT_BATCH_SIZE,
            "limit": DEFAULT_LIMIT,
            "ignore_errors": DEFAULT_IGNORE_ERRORS,
            "enable_multimodal": DEFAULT_ENABLE_MULTIMODAL,
            "dataset_subsets": {},
            "dataset_extra_params": {},
            "seed": DEFAULT_SEED,
            "repeats": DEFAULT_REPEATS,
            "temperature": DEFAULT_TEMPERATURE,
            "top_p": DEFAULT_TOP_P,
            "max_tokens": DEFAULT_MAX_TOKENS,
            "request_timeout": DEFAULT_REQUEST_TIMEOUT,
            "retries": DEFAULT_RETRIES,
            "stream": DEFAULT_STREAM,
            "collect_perf": DEFAULT_COLLECT_PERF,
            "extra_info": "",
            "target": {"api_url": context.get("api_url", ""), "model_name": context.get("model_name", "")},
        },
        "metrics": [],
        "error": {
            "code": code,
            "message": message[:1000],
            "detail": detail or {},
            "retryable": False,
        },
        "artifacts": [],
        "notes": notes,
        "metadata": {
            "tool": "evalscope",
            "tool_version": context.get("tool_version") or tool_version(),
            "runner": RUNNER_NAME,
        },
    }


# ---------------------------------------------------------------- 主流程

def main(argv: list[str]) -> int:
    started = time.time()
    output_dir = Path(os.environ.get("AG_OUTPUT_DIR") or "/workspace/output")
    try:
        output_dir.mkdir(parents=True, exist_ok=True)
        (output_dir / "logs").mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        print(f"[evalscope-acc] 无法创建产物目录 {output_dir}：{exc}", file=sys.stderr)
        return EXIT_USAGE
    context: dict[str, Any] = {
        "task_id": as_text(os.environ.get("AG_TASK_ID")) or "local",
        "attempt_no": as_int(os.environ.get("AG_ATTEMPT"), 1) or 1,
        "runner_seq": as_int(os.environ.get("AG_RUNNER_SEQ"), 1) or 1,
        "runner_name": RUNNER_NAME,
        "runner_version": os.environ.get("AG_RUNNER_VERSION") or RUNNER_VERSION,
        "image_ref": os.environ.get("AG_RUNNER_IMAGE") or "unknown",
        "started_at": now_rfc3339(),
        "start_epoch": started,
        "tool_version": tool_version(),
    }
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _handle_signal)
        except (ValueError, OSError):
            pass
    try:
        args = parse_cli(argv)
        params_file = resolve_params_file(args.params_file)
        records = read_param_records(params_file) if params_file else []
        cfgs = normalize_records(records, DEFAULTS)
        model_name = as_text(args.model_name or os.environ.get("AG_SERVED_MODEL_NAME"))
        if not model_name:
            raise ParamError(
                "缺少被测模型名（AG_SERVED_MODEL_NAME）",
                "由 service/deploy 导出，或独立运行时用 --model_name 指定",
            )
        raw_url = as_text(args.url or os.environ.get("AG_SERVED_URL"))
        if not raw_url:
            raise ParamError(
                "缺少被测服务地址（AG_SERVED_URL）",
                "由 service 块提供，或独立运行时用 --url 或 AG_SERVED_URL 指定",
            )
        url = sanitize_url(raw_url)
        api_key = as_text(os.environ.get("ENDPOINT_API_KEY"))
    except ParamError as exc:
        result = build_failure_payload(
            context, CODE_VALIDATION_ERROR, exc.message,
            {"reason": exc.detail} if exc.detail else {},
        )
        write_result(output_dir, result)
        write_runner_log(output_dir)
        log(f"失败：{CODE_VALIDATION_ERROR} {exc.message}")
        return EXIT_USAGE
    except Exception as exc:
        result = build_failure_payload(context, CODE_RUNNER_ERROR, f"初始化失败：{exc}")
        write_result(output_dir, result)
        write_runner_log(output_dir)
        return EXIT_FAILED

    context["model_name"] = model_name
    context["api_url"] = url
    for cfg in cfgs:
        cfg["model_name"] = model_name
        cfg["target"] = {"api_url": url, "model_name": model_name}

    outcomes: list[dict[str, Any]] = []
    notes: list[str] = []
    canceled = False
    staging_root = Path(tempfile.mkdtemp(prefix="evalscope-runner-datasets-"))
    staged: dict[str, str] = {}
    try:
        for cfg in cfgs:
            group = cfg["group"]
            multi = len(cfgs) > 1
            group_dir = (output_dir / "evalscope_out" / f"g{group}") if multi else (output_dir / "evalscope_out")
            if group_dir.exists():
                shutil.rmtree(group_dir, ignore_errors=True)
            group_dir.mkdir(parents=True, exist_ok=True)
            log_path = output_dir / "logs" / (f"evalscope-g{group}.log" if multi else "evalscope.log")
            if log_path.exists():
                try:
                    log_path.unlink()
                except OSError:
                    pass
            log(
                f"第 {group}/{len(cfgs)} 组：active={', '.join(cfg['active_datasets'])}"
                f"（batch_size={cfg['batch_size']}，limit={cfg['limit']}，"
                f"enable_multimodal={cfg['enable_multimodal']}）"
                + (f"，skipped={', '.join(cfg['skipped_datasets'])}" if cfg["skipped_datasets"] else "")
            )
            started_group = time.time()
            rc = 1
            try:
                dataset_args = prepare_dataset_args(cfg, staging_root, staged)
                command = build_command(cfg, model_name, url, str(group_dir), dataset_args)
                log("命令：" + " ".join(shlex.quote(part) for part in command))
                env = build_child_env(api_key, url)
                rc, was_canceled = run_command(command, env, group_dir, log_path)
                canceled = canceled or was_canceled
            except Exception as exc:
                log(f"第 {group} 组执行异常：{exc}")
                with log_path.open("a", encoding="utf-8", errors="replace") as handle:
                    handle.write(f"runner error: {exc}\n")
                notes.append(f"第 {group} 组执行异常：{exc}")
                rc = 1
            elapsed = time.time() - started_group
            group_outcomes, group_notes = collect_group_outcomes(
                cfg, group_dir, rc, canceled, elapsed, log_path)
            outcomes.extend(group_outcomes)
            notes.extend(group_notes)
            if canceled:
                break
    finally:
        shutil.rmtree(staging_root, ignore_errors=True)

    successes = [o for o in outcomes if o["status"] == "succeeded"]
    overall_status = "succeeded" if successes and not canceled else "failed"
    error: dict[str, Any] | None = None
    if canceled:
        error = {
            "code": CODE_CANCELED,
            "message": "执行被取消，结果不完整",
            "detail": {}, "retryable": False,
        }
        notes.append("Task 取消，结果不完整")
    elif overall_status == "failed":
        failed = next((o for o in outcomes if o["status"] == "failed"), None)
        code = (failed or {}).get("error_code") or CODE_RESULT_MISSING
        message = ((failed or {}).get("reason") or "evalscope 评测未产出任何结果")
        error = {"code": code, "message": message[:1000], "detail": {
            "failed_datasets": [
                {"group": o["group"], "dataset": o["dataset"], "reason": o["reason"]}
                for o in outcomes if o["status"] == "failed"
            ]},
            "retryable": False,
        }
    artifacts = list_artifacts(output_dir)
    result = build_result(cfgs, context, outcomes, overall_status, error, notes, artifacts)
    write_result(output_dir, result)
    try:
        write_tables(output_dir, cfgs, outcomes, context)
    except OSError as exc:
        log(f"写入结果表失败：{exc}")
    write_runner_log(output_dir)
    log(f"完成：status={overall_status} 指标数={len(result['metrics'])} 组数={len(cfgs)}")
    return EXIT_OK if overall_status == "succeeded" else EXIT_FAILED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
