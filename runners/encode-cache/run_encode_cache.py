#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""Argus Runner「encode-cache」：多模态 encode cache 功能与加速测量。

核心方法（同类媒体 + 全新文本前缀）：
  * 每次请求都在图片之前插入一个全局唯一的文本 nonce，强制 KV / prefix cache miss；
  * 同一张数据集图片（CMMMU / MMMU-Pro）重复请求时 encode cache 命中（warm）；
  * 冷对照使用同一张图片派生出的「同分辨率、同格式、字节与像素略有不同」的孪生图，
    它从未发送过，因此 encode cache 必然 miss（cold），且图片编码开销与 warm 一致。

支持两种模式（JSONL 每行一个独立实验组）：
  * latency：逐对发送 prime → warm probe → cold control，比较 TTFT；
  * throughput：先预热图片池，再并发循环请求（每次新 nonce），与全新冷图片流比较 QPS / TTFT。

产物：result.json（schema 2.0）、result.csv、result.html、logs/runner.log、raw/requests.jsonl。
"""
from __future__ import annotations

import argparse
import ast
import asyncio
import base64
import csv
import hashlib
import html
import io
import json
import math
import os
import random
import re
import sys
import threading
import time
import uuid
import wave
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

import pyarrow as pa
import pyarrow.parquet as pq
import requests
from PIL import Image, ImageDraw

RUNNER_NAME = "encode-cache"
RUNNER_VERSION = "0.4.0"
SCHEMA_VERSION = "2.0"

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2

CODE_VALIDATION_ERROR = "VALIDATION_ERROR"
CODE_ENDPOINT_UNREACHABLE = "ENDPOINT_UNREACHABLE"
CODE_RUNNER_NONZERO_EXIT = "RUNNER_NONZERO_EXIT"

DEFAULT_DATASET = "cmmmu"
DEFAULT_DATASET_BASE_PATH = "/mnt/private/dataset/evalscope"
DEFAULT_MODE = "latency"
DEFAULT_CONCURRENCY = [1]
DEFAULT_SAMPLES = 16
DEFAULT_ROUNDS = 1
DEFAULT_REQUESTS = 64
DEFAULT_IMAGE_COUNT = 1
DEFAULT_OUTPUT_LEN = 1
DEFAULT_SEED = 42
DEFAULT_REQUEST_TIMEOUT = 120.0
DEFAULT_MMMU_PRO_FORMAT = "standard (4 options)"
DEFAULT_VIDEO_FRAMES = 8
DEFAULT_VIDEO_WIDTH = 224
DEFAULT_VIDEO_HEIGHT = 224
DEFAULT_VIDEO_FPS = 1.0
MEDIA_KINDS = ("image", "audio", "video")

DATASET_ALIASES = {
    "cmmmu": "cmmmu",
    "lmms-lab/cmmmu": "cmmmu",
    "lmms_lab/cmmmu": "cmmmu",
    "lmms-lab_cmmmu": "cmmmu",
    "c-mmmu": "cmmmu",
    "mmmu_pro": "mmmu_pro",
    "mmmu-pro": "mmmu_pro",
    "mmmupro": "mmmu_pro",
    "mmmu_pro_test": "mmmu_pro",
    "evalscope/mmmu_pro": "mmmu_pro",
    "evalscope/mmmu-pro": "mmmu_pro",
    "ai-modelscope/mmmu_pro": "mmmu_pro",
    "ai-modelscope/mmmu-pro": "mmmu_pro",
    "docvqa": "docvqa",
    "doc-vqa": "docvqa",
    "lmms-lab/docvqa": "docvqa",
    "omni_bench": "omni_bench",
    "omnibench": "omni_bench",
    "omni-bench": "omni_bench",
    "m-a-p/omnibench": "omni_bench",
    "video": "video",
    "synthetic_video": "video",
    "video_frames": "video",
    "video-frames": "video",
}

# 数据集目录候选（相对 dataset_base_path）与“自身目录名”识别。
DATASET_DIRS: dict[str, tuple[str, ...]] = {
    "cmmmu": ("CMMMU", "cmmmu", "lmms-lab/CMMMU", "lmms-lab/cmmmu",
              "lmms-lab_CMMMU", "lmms-lab-cmmmu"),
    "mmmu_pro": ("MMMU_Pro", "mmmu_pro", "MMMU-Pro", "mmmu-pro",
                 "evalscope/MMMU_Pro", "AI-ModelScope/MMMU_Pro",
                 "lmms-lab/MMMU_Pro"),
    "docvqa": ("DocVQA", "docvqa", "lmms-lab/DocVQA"),
    "omni_bench": ("OmniBench", "omni_bench", "m-a-p/OmniBench",
                   "omnibench", "Omni_Bench"),
    "video": (),
}
DATASET_SELF_NAMES: dict[str, set[str]] = {
    "cmmmu": {"cmmmu", "lmms-lab_cmmmu", "lmms-lab-cmmmu"},
    "mmmu_pro": {"mmmu_pro", "mmmu-pro", "evalscope_mmmu_pro", "mmmu_pro_test"},
    "docvqa": {"docvqa", "lmms-lab_docvqa"},
    "omni_bench": {"omni_bench", "omnibench", "m-a-p_omnibench"},
    "video": set(),
}
DATASET_MODALITIES: dict[str, tuple[str, ...]] = {
    "cmmmu": ("image",),
    "mmmu_pro": ("image",),
    "docvqa": ("image",),
    "omni_bench": ("image", "audio"),
    "video": ("video",),
}
DEFAULT_MODALITIES: dict[str, list[str]] = {
    "cmmmu": ["image"],
    "mmmu_pro": ["image"],
    "docvqa": ["image"],
    "omni_bench": ["image", "audio"],
    "video": ["video"],
}
# MMMU-Pro 的三种配置目录 / dataset_format 取值归一。
MMMU_PRO_FORMAT_ALIASES: dict[str, str] = {}
for _canonical in ("standard (4 options)", "standard (10 options)", "vision"):
    _normalized = re.sub(r"[^a-z0-9]+", " ", _canonical.lower()).strip()
    MMMU_PRO_FORMAT_ALIASES[_normalized] = _canonical
    MMMU_PRO_FORMAT_ALIASES[_canonical.lower()] = _canonical
MMMU_PRO_FORMAT_ALIASES.update({
    "standard": "standard (4 options)",
    "standard 4": "standard (4 options)",
    "standard 4 options": "standard (4 options)",
    "standard4": "standard (4 options)",
    "standard10": "standard (10 options)",
    "standard 10": "standard (10 options)",
    "standard 10 options": "standard (10 options)",
    "vision only": "vision",
    "visiononly": "vision",
})
MMMU_PRO_KNOWN_FORMATS = tuple(dict.fromkeys(MMMU_PRO_FORMAT_ALIASES.values()))

DEFAULTS: dict[str, Any] = {
    "dataset": DEFAULT_DATASET,
    "dataset_base_path": DEFAULT_DATASET_BASE_PATH,
    "dataset_format": "",
    "mode": DEFAULT_MODE,
    "concurrency": DEFAULT_CONCURRENCY,
    "samples": DEFAULT_SAMPLES,
    "rounds": DEFAULT_ROUNDS,
    "requests": DEFAULT_REQUESTS,
    "image_count": DEFAULT_IMAGE_COUNT,
    "modalities": [],
    "video_frames": DEFAULT_VIDEO_FRAMES,
    "video_width": DEFAULT_VIDEO_WIDTH,
    "video_height": DEFAULT_VIDEO_HEIGHT,
    "video_fps": DEFAULT_VIDEO_FPS,
    "output_len": DEFAULT_OUTPUT_LEN,
    "seed": DEFAULT_SEED,
    "request_timeout": DEFAULT_REQUEST_TIMEOUT,
    "headers": {},
    "extra_info": "",
}
DECLARED_FIELDS = frozenset(DEFAULTS)
MODES = ("latency", "throughput")

IMAGE_EXTS = (".parquet", ".arrow")
MIME_BY_FORMAT = {
    "JPEG": "image/jpeg",
    "JPG": "image/jpeg",
    "PNG": "image/png",
    "WEBP": "image/webp",
    "GIF": "image/gif",
    "BMP": "image/bmp",
    "TIFF": "image/tiff",
}
HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
FORBIDDEN_HEADERS = {"host", "content-length", "transfer-encoding"}
OPTION_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"

_LOGS: list[str] = []


@dataclass(frozen=True)
class MediaItem:
    data: bytes
    mime: str
    width: int
    height: int
    format: str
    sha256: str
    kind: str = "image"
    # 音频：规范化成 PCM16 WAV 后的元数据
    sample_rate: int = 0
    channels: int = 0
    duration_s: float = 0.0
    # 视频：JPEG 帧序列（vLLM data:video/jpeg;base64,<frame1>,<frame2>,...）
    frames: tuple[bytes, ...] = ()
    fps: float = 0.0


@dataclass(frozen=True)
class Sample:
    sample_id: str
    question: str
    options: tuple[str, ...]
    media: tuple[MediaItem, ...]

    @property
    def images(self) -> tuple[MediaItem, ...]:
        """兼容旧代码/测试：只返回图片媒体项。"""
        return tuple(item for item in self.media if item.kind == "image")


@dataclass(frozen=True)
class PreparedSample:
    sample: Sample
    question_text: str
    media_items: tuple[MediaItem, ...]
    media_parts: tuple[dict[str, Any], ...]
    media_hashes: tuple[str, ...]
    media_kinds: tuple[str, ...]


@dataclass(frozen=True)
class RequestResult:
    ok: bool
    ttft_ms: float | None
    e2e_ms: float | None
    status: int | None
    error: str
    error_kind: str  # "" | "http" | "network"
    benchmark_data: Any = None


class ParamError(Exception):
    """参数 / 输入 / 数据集预检错误：写 result.json(failed/VALIDATION_ERROR) 后退出码 2。"""

    def __init__(self, message: str, detail: str = ""):
        super().__init__(message)
        self.message = message
        self.detail = detail


class EndpointUnavailable(Exception):
    """发送请求时出现连接级失败（超时 / 连接拒绝 / DNS 等）。"""


# ---------------------------------------------------------------- 基础工具


def now_rfc3339() -> str:
    return datetime.now().astimezone().replace(microsecond=0).isoformat()


def log(message: str) -> None:
    print(f"[encode-cache] {message}", file=sys.stderr, flush=True)
    _LOGS.append(f"[{now_rfc3339()}] {message}")
    if len(_LOGS) > 5000:
        del _LOGS[:2000]


def write_runner_log(output_dir: Path) -> None:
    try:
        logs_dir = output_dir / "logs"
        logs_dir.mkdir(parents=True, exist_ok=True)
        (logs_dir / "runner.log").write_text("\n".join(_LOGS) + "\n", encoding="utf-8")
    except OSError:
        pass


def canonical_dataset(name: Any, line_no: int = 0, group_no: int = 0) -> str:
    if not isinstance(name, str) or not name.strip():
        raise ParamError(_group_prefix(line_no, group_no) + "dataset 必须是非空字符串")
    key = name.strip().lower()
    canonical = DATASET_ALIASES.get(key)
    if canonical not in DATASET_MODALITIES:
        supported = " / ".join(sorted(DATASET_MODALITIES))
        raise ParamError(
            _group_prefix(line_no, group_no)
            + f"dataset={name!r} 不支持；本 Runner 支持：{supported}"
        )
    return canonical


def _format_key(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", name.lower()).strip()


def normalize_dataset_format(dataset: str, raw: Any, line_no: int, group_no: int) -> str:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return DEFAULT_MMMU_PRO_FORMAT if dataset == "mmmu_pro" else ""
    if not isinstance(raw, str):
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"dataset_format 必须是字符串（当前值：{raw!r}）")
    if dataset != "mmmu_pro":
        raise ParamError(_group_prefix(line_no, group_no)
                         + "dataset_format 仅用于 mmmu_pro；"
                           f"{dataset} 不需要该参数")
    key = _format_key(raw)
    canonical = MMMU_PRO_FORMAT_ALIASES.get(key)
    if not canonical:
        allowed = " / ".join(("standard (4 options)", "standard (10 options)", "vision"))
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"mmmu_pro 的 dataset_format={raw!r} 不支持；可选：{allowed}")
    return canonical


def _group_prefix(line_no: int, group_no: int) -> str:
    if line_no and group_no:
        return f"第 {line_no} 行（组 {group_no}）："
    if line_no:
        return f"第 {line_no} 行："
    if group_no:
        return f"组 {group_no}："
    return ""


def _as_int(value: Any, field: str, line_no: int, group_no: int,
            default: int | None = None, minimum: int | None = None) -> int:
    if value is None and default is not None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"{field} 必须是整数（当前值：{value!r}）")
    if minimum is not None and value < minimum:
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"{field} 必须 >= {minimum}（当前值：{value}）")
    return value


def _as_float(value: Any, field: str, line_no: int, group_no: int,
              default: float) -> float:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"{field} 必须是数字（当前值：{value!r}）")
    result = float(value)
    if not math.isfinite(result) or result <= 0:
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"{field} 必须是大于 0 的有限数字（当前值：{value!r}）")
    return result


def _as_str(value: Any, field: str, line_no: int, group_no: int,
            default: str) -> str:
    if value is None:
        return default
    if not isinstance(value, str):
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"{field} 必须是字符串（当前值：{value!r}）")
    return value


def _validate_headers(value: Any, line_no: int, group_no: int) -> dict[str, str]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ParamError(_group_prefix(line_no, group_no)
                         + "headers 必须是对象（例如 {\"X-data-parallel-rank\":\"0\"}）")
    result: dict[str, str] = {}
    seen: dict[str, str] = {}
    for raw_name, raw_value in value.items():
        if not isinstance(raw_name, str) or not HEADER_NAME_RE.match(raw_name):
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"headers 里的 header 名不合法：{raw_name!r}")
        lower = raw_name.lower()
        if lower in FORBIDDEN_HEADERS:
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"headers 不允许覆盖受保护的 header：{raw_name!r}")
        if lower in seen:
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"headers 里大小写不敏感重复：{seen[lower]!r} 与 {raw_name!r}")
        if isinstance(raw_value, (dict, list)) or raw_value is None:
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"header {raw_name!r} 的值必须是标量字符串/数字/布尔")
        text = str(raw_value)
        if any(ch in text for ch in ("\r", "\n", "\x00")):
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"header {raw_name!r} 的值不能包含 CR/LF/NUL")
        seen[lower] = raw_name
        result[raw_name] = text
    return result


def normalize_modalities(dataset: str, raw: Any, line_no: int, group_no: int) -> list[str]:
    supported = DATASET_MODALITIES[dataset]
    if raw is None:
        return list(DEFAULT_MODALITIES[dataset])
    if not isinstance(raw, list) or not raw:
        raise ParamError(_group_prefix(line_no, group_no)
                         + "modalities 必须是非空字符串数组，例如 [\"audio\"] 或 [\"image\",\"audio\"]")
    modalities: list[str] = []
    for item in raw:
        if not isinstance(item, str) or item.strip().lower() not in MEDIA_KINDS:
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"modalities 只能是 {' / '.join(MEDIA_KINDS)}（当前值：{item!r}）")
        kind = item.strip().lower()
        if kind not in supported:
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"dataset={dataset} 不支持模态 {kind!r}；可用：{', '.join(supported)}")
        if kind not in modalities:
            modalities.append(kind)
    if not modalities:
        raise ParamError(_group_prefix(line_no, group_no) + "modalities 不能为空")
    return modalities


def normalize_group(record: dict[str, Any], line_no: int, group_no: int) -> dict[str, Any]:
    if not isinstance(record, dict):
        raise ParamError(_group_prefix(line_no, group_no) + "JSONL 每行必须是 JSON 对象")
    unknown = sorted(k for k in record.keys() if k not in DECLARED_FIELDS)
    if unknown:
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"包含未声明字段：{', '.join(unknown)}")
    cfg: dict[str, Any] = {
        "group": group_no,
        "line": line_no,
    }
    cfg["dataset"] = canonical_dataset(record.get("dataset", DEFAULT_DATASET), line_no, group_no)
    cfg["dataset_base_path"] = _as_str(
        record.get("dataset_base_path"), "dataset_base_path", line_no, group_no,
        DEFAULT_DATASET_BASE_PATH,
    )
    if not cfg["dataset_base_path"].strip():
        raise ParamError(_group_prefix(line_no, group_no) + "dataset_base_path 不能为空")
    cfg["dataset_format"] = normalize_dataset_format(
        cfg["dataset"], record.get("dataset_format"), line_no, group_no
    )

    mode_raw = record.get("mode", DEFAULT_MODE)
    if not isinstance(mode_raw, str) or mode_raw.strip().lower() not in MODES:
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"mode 只能是 {' / '.join(MODES)}（当前值：{mode_raw!r}）")
    cfg["mode"] = mode_raw.strip().lower()

    concurrency_raw = record.get("concurrency", DEFAULT_CONCURRENCY)
    if not isinstance(concurrency_raw, list) or not concurrency_raw:
        raise ParamError(_group_prefix(line_no, group_no)
                         + "concurrency 必须是非空整数数组，例如 [1] 或 [1,2,4]")
    concurrency: list[int] = []
    for item in concurrency_raw:
        value = _as_int(item, "concurrency[]", line_no, group_no, minimum=1)
        if value not in concurrency:
            concurrency.append(value)
    cfg["concurrency"] = concurrency

    cfg["samples"] = _as_int(record.get("samples"), "samples", line_no, group_no,
                             default=DEFAULT_SAMPLES, minimum=1)
    cfg["rounds"] = _as_int(record.get("rounds"), "rounds", line_no, group_no,
                            default=DEFAULT_ROUNDS, minimum=1)
    cfg["requests"] = _as_int(record.get("requests"), "requests", line_no, group_no,
                              default=DEFAULT_REQUESTS, minimum=1)
    cfg["image_count"] = _as_int(record.get("image_count"), "image_count", line_no, group_no,
                                 default=DEFAULT_IMAGE_COUNT, minimum=1)
    cfg["modalities"] = normalize_modalities(cfg["dataset"], record.get("modalities"),
                                             line_no, group_no)
    video_fields_present = [key for key in ("video_frames", "video_width", "video_height", "video_fps")
                            if key in record]
    if cfg["dataset"] != "video" and video_fields_present:
        raise ParamError(_group_prefix(line_no, group_no)
                         + f"{', '.join(video_fields_present)} 仅用于 dataset=video")
    cfg["video_frames"] = _as_int(record.get("video_frames"), "video_frames", line_no, group_no,
                                  default=DEFAULT_VIDEO_FRAMES, minimum=1)
    cfg["video_width"] = _as_int(record.get("video_width"), "video_width", line_no, group_no,
                                 default=DEFAULT_VIDEO_WIDTH, minimum=16)
    cfg["video_height"] = _as_int(record.get("video_height"), "video_height", line_no, group_no,
                                  default=DEFAULT_VIDEO_HEIGHT, minimum=16)
    cfg["video_fps"] = _as_float(record.get("video_fps"), "video_fps", line_no, group_no,
                                 DEFAULT_VIDEO_FPS)
    if cfg["dataset"] == "video" and cfg["image_count"] != 1:
        raise ParamError(_group_prefix(line_no, group_no)
                         + "dataset=video 每个样本只有 1 段视频，image_count 必须是 1")
    cfg["output_len"] = _as_int(record.get("output_len"), "output_len", line_no, group_no,
                                default=DEFAULT_OUTPUT_LEN, minimum=1)
    cfg["seed"] = _as_int(record.get("seed"), "seed", line_no, group_no,
                          default=DEFAULT_SEED)
    cfg["request_timeout"] = _as_float(record.get("request_timeout"), "request_timeout",
                                       line_no, group_no, DEFAULT_REQUEST_TIMEOUT)
    cfg["headers"] = _validate_headers(record.get("headers"), line_no, group_no)
    cfg["extra_info"] = _as_str(record.get("extra_info"), "extra_info", line_no, group_no, "")

    if cfg["mode"] == "latency" and cfg["concurrency"] != [1]:
        raise ParamError(_group_prefix(line_no, group_no)
                         + "latency 模式一次只测一条请求，concurrency 必须是 [1]；"
                           "并发吞吐请用 mode=throughput")
    if cfg["mode"] == "throughput":
        max_c = max(cfg["concurrency"])
        if cfg["requests"] < max_c:
            raise ParamError(_group_prefix(line_no, group_no)
                             + f"throughput 模式的 requests={cfg['requests']} 不能小于"
                               f"最大并发 {max_c}")
    return cfg


def read_param_records(path: Path) -> list[tuple[int, Any]]:
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise ParamError(f"无法读取输入文件 {path}：{exc}") from exc
    records: list[tuple[int, Any]] = []
    for line_no, raw in enumerate(text.splitlines(), 1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ParamError(f"第 {line_no} 行不是合法 JSON：{exc.msg}") from exc
        records.append((line_no, obj))
    return records


def normalize_records(records: list[tuple[int, Any]]) -> list[dict[str, Any]]:
    if not records:
        raise ParamError("输入文件里没有有效记录；JSONL 每行应是一个实验组对象")
    cfgs: list[dict[str, Any]] = []
    for idx, (line_no, record) in enumerate(records, 1):
        cfgs.append(normalize_group(record, line_no, idx))
    return cfgs


def resolve_params_file(cli_path: str | None) -> Path:
    if cli_path:
        path = Path(cli_path).expanduser()
        if not path.is_file():
            raise ParamError(f"找不到 --params-file 指定的输入文件：{path}")
        return path
    env_path = os.environ.get("AG_PARAMS_FILE")
    if env_path:
        path = Path(env_path).expanduser()
        if not path.is_file():
            raise ParamError(f"找不到 AG_PARAMS_FILE 指定的输入文件：{path}")
        return path
    default_path = Path("/workspace/input/params.jsonl")
    if default_path.is_file():
        return default_path
    raise ParamError(
        "找不到输入文件：未传 --params-file，未设置 AG_PARAMS_FILE，"
        "默认路径 /workspace/input/params.jsonl 也不存在"
    )


def validate_base_url(raw: str) -> str:
    text = (raw or "").strip()
    if not text:
        raise ParamError("缺少被测服务地址：平台注入 AG_SERVED_URL，或独立运行时用 --url 指定")
    parsed = urlparse_parts(text)
    if not parsed[0] or not parsed[1]:
        raise ParamError(f"被测服务地址不合法：{text!r}（需要 http(s)://host[:port][/path]）")
    return text


def urlparse_parts(url: str) -> tuple[str, str]:
    from urllib.parse import urlparse

    parsed = urlparse(url)
    return parsed.scheme.lower(), parsed.netloc


# ---------------------------------------------------------------- 数据集（CMMMU / MMMU-Pro）


def _dataset_roots(base: Path, dataset: str) -> list[Path]:
    if base.is_file():
        return [base]
    if not base.is_dir():
        return []
    roots: list[Path] = []
    if base.name.lower() in DATASET_SELF_NAMES.get(dataset, set()) or _canonical_mmmu_format_dir(base.name):
        roots.append(base)
    for name in DATASET_DIRS.get(dataset, ()):
        candidate = base / name
        if candidate.is_dir() and candidate not in roots:
            roots.append(candidate)
    return roots


def _scan_data_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in IMAGE_EXTS:
            continue
        if path.name.startswith("cache-"):
            continue
        try:
            relative = path.relative_to(root)
        except ValueError:
            relative = path.name  # type: ignore[assignment]
        if any(part.startswith(".") for part in Path(relative).parts):
            continue
        files.append(path)
    return files


def _canonical_mmmu_format_dir(name: str) -> str | None:
    return MMMU_PRO_FORMAT_ALIASES.get(_format_key(name))


def resolve_dataset_files(base_path: str, dataset: str,
                           dataset_format: str = "") -> list[Path]:
    base = Path(base_path).expanduser()
    if base.is_file():
        if base.suffix.lower() not in IMAGE_EXTS:
            raise ParamError(
                f"dataset_base_path={base_path!r} 是文件但不是 .parquet / .arrow"
            )
        return [base]
    if not base.is_dir():
        raise ParamError(f"dataset_base_path={base_path!r} 不存在或不是目录/数据文件")
    roots = _dataset_roots(base, dataset)
    if not roots:
        expected = " / ".join(DATASET_DIRS.get(dataset, ()))
        raise ParamError(
            f"找不到 {dataset} 数据集目录：dataset_base_path={base_path!r} "
            f"下需要 {expected} 目录（或直接指向包含数据文件的目录/文件）"
        )

    files: list[Path] = []
    seen: set[Path] = set()

    def add_files(root: Path) -> None:
        for path in _scan_data_files(root):
            resolved = path.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            files.append(path)

    if dataset in ("cmmmu", "docvqa", "omni_bench"):
        for root in roots:
            add_files(root)
        if not files:
            searched = ", ".join(str(c) for c in roots)
            raise ParamError(
                f"在 {searched} 里没有找到 {dataset} 数据文件（.parquet / .arrow）"
            )
    else:
        target_format = dataset_format or DEFAULT_MMMU_PRO_FORMAT
        found_formats: set[str] = set()
        for root in roots:
            root_format = _canonical_mmmu_format_dir(root.name)
            if root_format:
                found_formats.add(root_format)
                if root_format == target_format:
                    add_files(root)
                continue
            # 先找根目录下的配置子目录（standard (4 options) / standard (10 options) / vision），
            # 也兼容嵌套版本目录（如 HF cache 的 0.0.0/<hash> 里再放配置目录）。
            format_dirs: dict[str, list[Path]] = {}
            for subdir in sorted(p for p in root.rglob("*") if p.is_dir()):
                canonical = _canonical_mmmu_format_dir(subdir.name)
                if canonical:
                    format_dirs.setdefault(canonical, []).append(subdir)
            if format_dirs:
                found_formats.update(format_dirs.keys())
                for fmt in sorted(set(format_dirs) & {target_format}):
                    for directory in format_dirs[fmt]:
                        add_files(directory)
            else:
                # 没有配置子目录：把根目录当扁平数据集（仅默认格式场景常见），扫描所有数据文件。
                add_files(root)
        if not files:
            searched = ", ".join(str(c) for c in roots)
            if found_formats:
                available = " / ".join(sorted(found_formats))
                raise ParamError(
                    f"在 {searched} 里没有找到 mmmu_pro 的 {target_format} 数据文件"
                    f"（.parquet / .arrow）；当前可用格式：{available}，"
                    f"请调整 dataset_format 或检查数据集目录是否完整"
                )
            raise ParamError(f"在 {searched} 里没有找到 mmmu_pro 数据文件（.parquet / .arrow）")

    files.sort(key=lambda p: (p.suffix.lower() != ".parquet", str(p)))
    return files


def _wanted_columns(available: Iterable[str]) -> set[str]:
    names = list(available)
    wanted = {"id", "questionId", "question_id", "data_id", "question", "index"}
    wanted.update(f"option{i}" for i in range(1, 10))
    wanted.update(name for name in ("options", "answers") if name in names)
    for kind in ("image", "audio", "video"):
        wanted.update(name for name in names if re.fullmatch(rf"{kind}(_\d+)?", name))
        wanted.update(name for name in names if name in (f"{kind}s",))
    return wanted


def _iter_parquet_rows(path: Path) -> list[dict[str, Any]]:
    pf = pq.ParquetFile(path)
    available = list(pf.schema_arrow.names)
    wanted = _wanted_columns(available)
    columns = [name for name in available if name in wanted]
    if not columns:
        return []
    rows: list[dict[str, Any]] = []
    for batch in pf.iter_batches(batch_size=32, columns=columns):
        rows.extend(batch.to_pylist())
    return rows


def _iter_arrow_rows(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    try:
        with pa.memory_map(str(path), "r") as source:
            reader = pa.ipc.open_stream(source)
            available = list(reader.schema.names)
            wanted = _wanted_columns(available)
            for batch in reader:
                filtered = [name for name in available if name in wanted]
                if not filtered:
                    continue
                small = pa.table({name: batch.column(name) for name in filtered})
                rows.extend(small.to_pylist())
        return rows
    except pa.ArrowInvalid:
        table = pa.ipc.open_file(str(path)).read_all()
        available = list(table.column_names)
        wanted = _wanted_columns(available)
        columns = [name for name in available if name in wanted]
        return table.select(columns).to_pylist() if columns else []


def _image_bytes_from_value(value: Any) -> bytes | None:
    if value is None:
        return None
    if isinstance(value, dict):
        data = value.get("bytes", value.get("data", value.get("content")))
        if isinstance(data, (bytes, bytearray, memoryview)):
            return bytes(data)
        return None
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value)
    return None


def _media_from_bytes(data: bytes) -> MediaItem | None:
    if not data:
        return None
    try:
        with Image.open(io.BytesIO(data)) as image:
            width, height = image.size
            fmt = (image.format or "").upper()
    except Exception:
        return None
    if width <= 0 or height <= 0:
        return None
    mime = MIME_BY_FORMAT.get(fmt)
    if not mime:
        mime = "image/png" if data.startswith(b"\x89PNG") else "image/jpeg"
        fmt = "PNG" if mime == "image/png" else "JPEG"
    return MediaItem(
        data=data,
        mime=mime,
        width=int(width),
        height=int(height),
        format=fmt,
        sha256=hashlib.sha256(data).hexdigest(),
        kind="image",
    )


def _normalize_audio_to_wav(data: bytes) -> tuple[bytes, int, int, float] | None:
    """把任意 vLLM 可解码音频（mp3/wav/...）统一成 PCM16 WAV，便于做同格式冷对照。"""
    if not data:
        return None
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        try:
            with wave.open(io.BytesIO(data), "rb") as reader:
                sample_rate = int(reader.getframerate())
                channels = int(reader.getnchannels())
                sample_width = int(reader.getsampwidth())
                frames = int(reader.getnframes())
                if sample_width == 2 and channels >= 1 and sample_rate > 0:
                    return data, sample_rate, channels, frames / sample_rate
        except Exception:
            pass
    try:
        import av
    except ImportError as exc:
        raise RuntimeError("读取 mp3 等非 WAV 音频需要 PyAV（Python 包 av）") from exc
    try:
        with av.open(io.BytesIO(data)) as container:
            if not container.streams.audio:
                return None
            stream = container.streams.audio[0]
            sample_rate = int(stream.rate)
            layout_obj = getattr(stream, "layout", None)
            layout = getattr(layout_obj, "name", None) or "mono"
            channels = int(
                getattr(layout_obj, "nb_channels", None)
                or getattr(stream, "channels", None)
                or 1
            )
            resampler = av.AudioResampler(format="s16", layout=layout, rate=sample_rate)
            raw = bytearray()

            def drain(frames: Any) -> None:
                items = frames if isinstance(frames, list) else [frames]
                for frame in items:
                    if frame is not None:
                        raw.extend(frame.to_ndarray().tobytes())

            for frame in container.decode(stream):
                drain(resampler.resample(frame))
            try:
                drain(resampler.resample(None))
            except Exception:
                pass
            if not raw:
                return None
            buffer = io.BytesIO()
            with wave.open(buffer, "wb") as writer:
                writer.setnchannels(channels)
                writer.setsampwidth(2)
                writer.setframerate(sample_rate)
                writer.writeframes(bytes(raw))
            wav = buffer.getvalue()
            frame_count = len(raw) // (2 * channels) if channels else 0
            return wav, sample_rate, channels, (frame_count / sample_rate if sample_rate else 0.0)
    except Exception:
        return None


def _audio_from_bytes(data: bytes) -> MediaItem | None:
    normalized = _normalize_audio_to_wav(data)
    if normalized is None:
        return None
    wav, sample_rate, channels, duration_s = normalized
    return MediaItem(
        data=wav,
        mime="audio/wav",
        width=0,
        height=0,
        format="WAV",
        sha256=hashlib.sha256(wav).hexdigest(),
        kind="audio",
        sample_rate=sample_rate,
        channels=channels,
        duration_s=duration_s,
    )


def _numbered_media_columns(columns: Iterable[str], kind: str) -> list[str]:
    numbered: list[tuple[int, str]] = []
    others: list[str] = []
    for name in columns:
        match = re.fullmatch(rf"{kind}_(\d+)", name)
        if match:
            numbered.append((int(match.group(1)), name))
        elif name in (kind, f"{kind}s"):
            others.append(name)
    numbered.sort(key=lambda item: item[0])
    ordered = [name for _, name in numbered]
    if not ordered:
        ordered.extend(sorted(others))
    return ordered


def _image_columns(columns: Iterable[str]) -> list[str]:
    return _numbered_media_columns(columns, "image")


def _audio_columns(columns: Iterable[str]) -> list[str]:
    return _numbered_media_columns(columns, "audio")


def _extract_row_images(row: dict[str, Any]) -> tuple[MediaItem, ...]:
    values: list[Any] = []
    for column in _image_columns(row.keys()):
        value = row.get(column)
        if value is None:
            continue
        if column in ("images",) and isinstance(value, list):
            values.extend(value)
        else:
            values.append(value)
    images: list[MediaItem] = []
    for value in values:
        data = _image_bytes_from_value(value)
        if not data:
            continue
        item = _media_from_bytes(data)
        if item is not None:
            images.append(item)
    return tuple(images)


def _extract_row_audio(row: dict[str, Any]) -> tuple[MediaItem, ...]:
    values: list[Any] = []
    for column in _audio_columns(row.keys()):
        value = row.get(column)
        if value is None:
            continue
        if column == "audios" and isinstance(value, list):
            values.extend(value)
        else:
            values.append(value)
    audios: list[MediaItem] = []
    for value in values:
        data = _image_bytes_from_value(value)
        if not data:
            continue
        item = _audio_from_bytes(data)
        if item is not None:
            audios.append(item)
    return tuple(audios)


def _extract_row_media(row: dict[str, Any]) -> tuple[MediaItem, ...]:
    return _extract_row_images(row) + _extract_row_audio(row)


def _sample_id_from_row(row: dict[str, Any]) -> str:
    for key in ("id", "questionId", "question_id", "data_id", "index"):
        value = row.get(key)
        if value is not None and str(value).strip():
            return str(value).strip()
    return ""


def _parse_options_value(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(item).strip() for item in value if str(item).strip()]
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return []
        parsed: Any = None
        try:
            parsed = ast.literal_eval(text)
        except Exception:
            try:
                parsed = json.loads(text)
            except Exception:
                parsed = None
        if isinstance(parsed, (list, tuple)):
            return [str(item).strip() for item in parsed if str(item).strip()]
    return []


def load_dataset_rows(files: list[Path], dataset: str = DEFAULT_DATASET) -> list[Sample]:
    samples: list[Sample] = []
    seen_ids: set[str] = set()
    seen_fallbacks: set[tuple[str, ...]] = set()
    for path in files:
        log(f"读取数据集文件：{path}")
        rows = _iter_parquet_rows(path) if path.suffix.lower() == ".parquet" else _iter_arrow_rows(path)
        for index, row in enumerate(rows):
            sample_id = _sample_id_from_row(row)
            if sample_id and sample_id in seen_ids:
                continue
            media = _extract_row_media(row)
            if not media:
                continue
            fallback_key = tuple(item.sha256 for item in media)
            if not sample_id:
                if fallback_key in seen_fallbacks:
                    continue
                seen_fallbacks.add(fallback_key)
                sample_id = f"{path.stem}-{index}"
            question = str(row.get("question") or "").strip()
            if not question:
                question = "请根据媒体内容回答问题。"
            # CMMMU 用 option1..optionN；MMMU-Pro / OmniBench 用 options（可能是 Python list 字符串）。
            options = _parse_options_value(row.get("options"))
            if not options:
                numbered: list[tuple[int, str]] = []
                for key, value in row.items():
                    match = re.fullmatch(r"option(\d+)", str(key))
                    if match and value is not None and str(value).strip():
                        numbered.append((int(match.group(1)), str(value).strip()))
                numbered.sort(key=lambda item: item[0])
                options = [value for _, value in numbered]
            samples.append(Sample(
                sample_id=sample_id,
                question=question,
                options=tuple(options),
                media=media,
            ))
            seen_ids.add(sample_id)
    if not samples:
        raise ParamError(
            f"{dataset} 数据文件里没有解析到可用媒体样本"
            "（期望 image_1..image_N / audio / image 等字段）"
        )
    return samples


def load_cmmmu_rows(files: list[Path]) -> list[Sample]:
    """兼容旧函数名；等价于 load_dataset_rows(files, "cmmmu")。"""
    return load_dataset_rows(files, "cmmmu")


def dataset_label(dataset: str, dataset_format: str = "") -> str:
    return f"{dataset} [{dataset_format}]" if dataset_format else dataset


def _video_digest(frames: tuple[bytes, ...]) -> str:
    hasher = hashlib.sha256()
    for frame in frames:
        hasher.update(len(frame).to_bytes(8, "little"))
        hasher.update(frame)
    return hasher.hexdigest()


def _encode_jpeg(image: Image.Image, quality: int = 90) -> bytes:
    buffer = io.BytesIO()
    if image.mode not in ("RGB", "L"):
        image = image.convert("RGB")
    try:
        image.save(buffer, format="JPEG", quality=quality)
    except Exception:
        buffer = io.BytesIO()
        image.convert("RGB").save(buffer, format="JPEG", quality=quality)
    return buffer.getvalue()


def generate_video_samples(cfg: dict[str, Any]) -> list[Sample]:
    """合成轻量视频数据集（vLLM 原生支持的 data:video/jpeg 帧序列，不需要 ffmpeg）。"""
    width = int(cfg["video_width"])
    height = int(cfg["video_height"])
    frame_count = int(cfg["video_frames"])
    fps = float(cfg["video_fps"])
    samples: list[Sample] = []
    for index in range(int(cfg["samples"])):
        rng = random.Random(abs(int(cfg["seed"])) * 100003 + index * 7919 + 17)
        background = (rng.randrange(90, 210), rng.randrange(90, 210), rng.randrange(90, 210))
        foreground = (rng.randrange(256), rng.randrange(256), rng.randrange(256))
        box_w = max(8, width // 5)
        box_h = max(8, height // 5)
        frames: list[bytes] = []
        for frame_index in range(frame_count):
            image = Image.new("RGB", (width, height), background)
            draw = ImageDraw.Draw(image)
            if frame_count > 1:
                x = int((width - box_w) * frame_index / (frame_count - 1))
            else:
                x = (width - box_w) // 2
            y = (height - box_h) // 2
            draw.rectangle([x, y, min(width - 1, x + box_w - 1), min(height - 1, y + box_h - 1)],
                           fill=foreground)
            px = rng.randrange(max(1, width - 8))
            py = rng.randrange(max(1, height - 8))
            draw.rectangle([px, py, min(width - 1, px + 7), min(height - 1, py + 7)],
                           fill=(rng.randrange(256), rng.randrange(256), rng.randrange(256)))
            frames.append(_encode_jpeg(image))
        frame_tuple = tuple(frames)
        item = MediaItem(
            data=b"",
            mime="video/jpeg",
            width=width,
            height=height,
            format="JPEG",
            sha256=_video_digest(frame_tuple),
            kind="video",
            frames=frame_tuple,
            fps=fps,
        )
        samples.append(Sample(
            sample_id=f"video-{index:04d}",
            question="请描述这段视频中发生了什么。",
            options=(),
            media=(item,),
        ))
    return samples


def select_target_samples(rows: list[Sample], cfg: dict[str, Any]) -> list[Sample]:
    selected_kinds = list(cfg["modalities"])
    expected = int(cfg["image_count"])

    def eligible(row: Sample) -> bool:
        counts = {kind: 0 for kind in selected_kinds}
        for item in row.media:
            if item.kind in counts:
                counts[item.kind] += 1
        return all(counts[kind] == expected for kind in selected_kinds)

    candidates = [row for row in rows if eligible(row)]
    candidates.sort(key=lambda row: row.sample_id)
    if len(candidates) < cfg["samples"]:
        raise ParamError(
            _group_prefix(cfg["line"], cfg["group"])
            + f"{dataset_label(cfg['dataset'], cfg.get('dataset_format', ''))} 中"
              f"模态 {','.join(selected_kinds)} 各为 {expected} 项的样本只有"
              f" {len(candidates)} 条，无法满足 samples={cfg['samples']}"
        )
    rng = random.Random(cfg["seed"])
    pool = candidates[:]
    rng.shuffle(pool)
    return pool[:cfg["samples"]]


def build_question_text(sample: Sample) -> str:
    lines = [sample.question]
    if sample.options:
        option_lines = []
        for index, option in enumerate(sample.options):
            letter = OPTION_LETTERS[index] if index < len(OPTION_LETTERS) else str(index + 1)
            option_lines.append(f"{letter}. {option}")
        lines.append("选项：\n" + "\n".join(option_lines))
        lines.append("请直接回答选项字母。")
    else:
        lines.append("请简要回答问题。")
    return "\n".join(lines)


def _media_content_part(item: MediaItem) -> dict[str, Any]:
    if item.kind == "image":
        encoded = base64.b64encode(item.data).decode("ascii")
        return {"type": "image_url", "image_url": {"url": f"data:{item.mime};base64,{encoded}"}}
    if item.kind == "audio":
        encoded = base64.b64encode(item.data).decode("ascii")
        return {"type": "input_audio", "input_audio": {"data": encoded, "format": "wav"}}
    if item.kind == "video":
        frames = ",".join(base64.b64encode(frame).decode("ascii") for frame in item.frames)
        return {"type": "video_url", "video_url": {"url": f"data:video/jpeg;base64,{frames}"}}
    raise ValueError(f"不支持的媒体类型：{item.kind!r}")


def prepare_sample(sample: Sample, modalities: list[str]) -> PreparedSample:
    items: list[MediaItem] = []
    for kind in modalities:
        items.extend(item for item in sample.media if item.kind == kind)
    if not items:
        raise ParamError(f"样本 {sample.sample_id} 不包含所选模态 {modalities}")
    return PreparedSample(
        sample=sample,
        question_text=build_question_text(sample),
        media_items=tuple(items),
        media_parts=tuple(_media_content_part(item) for item in items),
        media_hashes=tuple(item.sha256 for item in items),
        media_kinds=tuple(item.kind for item in items),
    )


def build_messages(question_text: str, nonce: str,
                   media_parts: tuple[dict[str, Any], ...] | list[dict[str, Any]]) -> list[dict[str, Any]]:
    # nonce 必须在任何媒体之前（并且尽量落在第一个 KV block 内），确保 prefix cache 从首块就 miss。
    content: list[dict[str, Any]] = [
        {"type": "text", "text": f"Nonce {nonce}\n{question_text}"},
    ]
    content.extend(media_parts)
    return [{"role": "user", "content": content}]


def _mime_for_format(fmt: str, fallback: str) -> str:
    return MIME_BY_FORMAT.get(fmt.upper(), fallback)


def _perturb_image(item: MediaItem, variant: str, seen_hashes: set[str]) -> MediaItem:
    """生成同分辨率、同格式、字节/像素不同的冷对照图片（从未发送过 → encode miss）。"""
    for attempt in range(12):
        seed_material = f"encode-cache-cold:{variant}:{attempt}".encode("utf-8")
        rng = random.Random(int(hashlib.sha256(seed_material).hexdigest()[:16], 16))
        try:
            with Image.open(io.BytesIO(item.data)) as source:
                fmt = (source.format or item.format or "PNG").upper()
                image = source.copy()
        except Exception:
            continue
        if image.mode not in ("RGB", "RGBA", "L"):
            image = image.convert("RGB")
        width, height = image.size
        if width <= 0 or height <= 0:
            continue
        if image.mode == "L":
            fill: Any = rng.randrange(1, 255)
        elif image.mode == "RGBA":
            fill = (rng.randrange(256), rng.randrange(256), rng.randrange(256), 255)
        else:
            fill = (rng.randrange(256), rng.randrange(256), rng.randrange(256))
        draw = ImageDraw.Draw(image)
        bw = max(2, min(width, max(2, width // 6)))
        bh = max(2, min(height, max(2, height // 6)))
        x0 = rng.randint(0, max(0, width - bw))
        y0 = rng.randint(0, max(0, height - bh))
        draw.rectangle([x0, y0, min(width - 1, x0 + bw - 1), min(height - 1, y0 + bh - 1)],
                       fill=fill)
        x1 = rng.randint(0, max(0, width - 1))
        y1 = rng.randint(0, max(0, height - 1))
        if image.mode == "L":
            fill2: Any = rng.randrange(1, 255)
        elif image.mode == "RGBA":
            fill2 = (rng.randrange(256), rng.randrange(256), rng.randrange(256), 255)
        else:
            fill2 = (rng.randrange(256), rng.randrange(256), rng.randrange(256))
        draw.point((x1, y1), fill=fill2)

        save_fmt = fmt if fmt in ("JPEG", "PNG", "WEBP", "BMP", "TIFF", "GIF") else "PNG"
        if save_fmt == "JPEG" and image.mode not in ("RGB", "L"):
            image = image.convert("RGB")
        if save_fmt == "GIF" and image.mode not in ("P", "L"):
            image = image.convert("P", palette=Image.Palette.ADAPTIVE)
        buffer = io.BytesIO()
        try:
            if save_fmt == "JPEG":
                image.save(buffer, format=save_fmt, quality=92)
            else:
                image.save(buffer, format=save_fmt)
        except Exception:
            continue
        data = buffer.getvalue()
        digest = hashlib.sha256(data).hexdigest()
        if not data or digest == item.sha256 or digest in seen_hashes:
            continue
        try:
            with Image.open(io.BytesIO(data)) as check:
                if check.size != (item.width, item.height):
                    continue
        except Exception:
            continue
        seen_hashes.add(digest)
        return MediaItem(
            data=data,
            mime=_mime_for_format(save_fmt, item.mime),
            width=item.width,
            height=item.height,
            format=save_fmt,
            sha256=digest,
            kind="image",
        )
    raise RuntimeError(
        f"无法为样本 {item.sha256[:12]} 生成不同的冷对照图片（重试 12 次仍失败）"
    )


def _perturb_audio(item: MediaItem, variant: str, seen_hashes: set[str]) -> MediaItem:
    """保持采样率/声道/时长不变，修改少量 PCM16 采样点后重新写 WAV（vLLM 对解码音频求 hash）。"""
    try:
        with wave.open(io.BytesIO(item.data), "rb") as reader:
            channels = int(reader.getnchannels())
            sample_width = int(reader.getsampwidth())
            sample_rate = int(reader.getframerate())
            frame_count = int(reader.getnframes())
            raw = bytearray(reader.readframes(frame_count))
    except Exception as exc:
        raise RuntimeError(f"音频 {item.sha256[:12]} 不是可解析的 PCM WAV：{exc}") from exc
    if sample_width != 2 or channels < 1 or not raw:
        raise RuntimeError(f"音频 {item.sha256[:12]} 不是 16-bit PCM WAV，无法安全生成冷对照")
    total_samples = len(raw) // (2 * channels)
    if total_samples <= 0:
        raise RuntimeError(f"音频 {item.sha256[:12]} 没有采样点")
    for attempt in range(12):
        rng = random.Random(int(hashlib.sha256(
            f"encode-cache-audio:{variant}:{attempt}".encode("utf-8")
        ).hexdigest()[:16], 16))
        data = bytearray(raw)
        sample_count = min(max(1, total_samples // 100), 256)
        start = rng.randrange(max(1, total_samples - sample_count + 1)) if total_samples > sample_count else 0
        for offset in range(sample_count):
            sample_index = (start + offset) % total_samples
            for channel in range(channels):
                position = (sample_index * channels + channel) * 2
                value = int.from_bytes(data[position:position + 2], "little", signed=True)
                delta = rng.choice((-257, -129, 129, 257))
                new_value = value + delta
                if new_value > 32767:
                    new_value = value - abs(delta)
                elif new_value < -32768:
                    new_value = value + abs(delta)
                if new_value == value:
                    new_value = value + 1 if value < 32767 else value - 1
                data[position:position + 2] = new_value.to_bytes(2, "little", signed=True)
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as writer:
            writer.setnchannels(channels)
            writer.setsampwidth(2)
            writer.setframerate(sample_rate)
            writer.writeframes(bytes(data))
        wav = buffer.getvalue()
        digest = hashlib.sha256(wav).hexdigest()
        if digest == item.sha256 or digest in seen_hashes:
            continue
        seen_hashes.add(digest)
        return MediaItem(
            data=wav,
            mime="audio/wav",
            width=0,
            height=0,
            format="WAV",
            sha256=digest,
            kind="audio",
            sample_rate=sample_rate,
            channels=channels,
            duration_s=item.duration_s or (frame_count / sample_rate if sample_rate else 0.0),
        )
    raise RuntimeError(f"无法为音频 {item.sha256[:12]} 生成不同的冷对照（重试 12 次仍失败）")


def _perturb_video(item: MediaItem, variant: str, seen_hashes: set[str]) -> MediaItem:
    """保持帧数/分辨率不变，改动少数帧像素后重编码 JPEG 帧序列。"""
    if not item.frames:
        raise RuntimeError(f"视频 {item.sha256[:12]} 没有帧数据")
    for attempt in range(12):
        rng = random.Random(int(hashlib.sha256(
            f"encode-cache-video:{variant}:{attempt}".encode("utf-8")
        ).hexdigest()[:16], 16))
        frames = list(item.frames)
        indices = [0]
        if len(frames) > 2:
            indices.append(len(frames) // 2)
        for frame_index in indices:
            try:
                with Image.open(io.BytesIO(frames[frame_index])) as source:
                    image = source.convert("RGB")
            except Exception:
                continue
            width, height = image.size
            if width <= 0 or height <= 0:
                continue
            draw = ImageDraw.Draw(image)
            bw = max(2, min(width, max(2, width // 6)))
            bh = max(2, min(height, max(2, height // 6)))
            x0 = rng.randint(0, max(0, width - bw))
            y0 = rng.randint(0, max(0, height - bh))
            draw.rectangle([x0, y0, min(width - 1, x0 + bw - 1), min(height - 1, y0 + bh - 1)],
                           fill=(rng.randrange(256), rng.randrange(256), rng.randrange(256)))
            frames[frame_index] = _encode_jpeg(image, quality=90)
        frame_tuple = tuple(frames)
        digest = _video_digest(frame_tuple)
        if digest == item.sha256 or digest in seen_hashes:
            continue
        seen_hashes.add(digest)
        return MediaItem(
            data=b"",
            mime="video/jpeg",
            width=item.width,
            height=item.height,
            format="JPEG",
            sha256=digest,
            kind="video",
            frames=frame_tuple,
            fps=item.fps,
        )
    raise RuntimeError(f"无法为视频 {item.sha256[:12]} 生成不同的冷对照（重试 12 次仍失败）")


def make_cold_media_parts(prepared: PreparedSample, variant: str,
                          seen_hashes: set[str]) -> tuple[tuple[dict[str, Any], ...], tuple[str, ...]]:
    parts: list[dict[str, Any]] = []
    hashes: list[str] = []
    for index, item in enumerate(prepared.media_items):
        seed = f"{variant}:{index}"
        if item.kind == "image":
            twin = _perturb_image(item, seed, seen_hashes)
        elif item.kind == "audio":
            twin = _perturb_audio(item, seed, seen_hashes)
        elif item.kind == "video":
            twin = _perturb_video(item, seed, seen_hashes)
        else:
            raise RuntimeError(f"不支持的媒体类型：{item.kind!r}")
        parts.append(_media_content_part(twin))
        hashes.append(twin.sha256)
    return tuple(parts), tuple(hashes)


# ---------------------------------------------------------------- HTTP 客户端


def resolve_model_name(base_url: str, model_name: str, api_key: str, timeout: float) -> str:
    """用协议自带的 GET /models 在一个没给模型名的独立运行场景里推断模型名。"""
    if model_name:
        return model_name
    raw = base_url.strip().rstrip("/")
    root = raw[: -len("/chat/completions")] if raw.endswith("/chat/completions") else raw
    models_url = root + "/models"
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    try:
        response = requests.get(models_url, headers=headers, timeout=timeout)
    except requests.RequestException as exc:
        raise EndpointUnavailable(
            f"查询模型列表失败：{type(exc).__name__}: {str(exc)[:300]}"
        ) from exc
    if response.status_code < 200 or response.status_code >= 300:
        raise EndpointUnavailable(
            f"查询模型列表返回 HTTP {response.status_code}：{response.text[:200]}"
        )
    try:
        payload = response.json()
        data = payload.get("data") or []
        model_id = str(data[0].get("id") or "").strip() if data else ""
    except Exception:
        model_id = ""
    if not model_id:
        raise EndpointUnavailable(
            f"无法从 {models_url} 推断模型名（响应为空或没有 data[0].id）；"
            "请提供 AG_SERVED_MODEL_NAME 或 --model_name"
        )
    return model_id


def _summarize_evalscope_error(raw: Any, limit: int = 300) -> str:
    """EvalScope 会把完整 traceback 放进 error；只保留最后一行可读错误。"""
    text = str(raw or "").strip()
    if not text:
        return "no error detail"
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    for line in reversed(lines):
        if re.match(r"^[A-Za-z_][A-Za-z0-9_.]*(Error|Exception|Timeout|Interrupt)", line):
            return line[:limit]
    return (lines[-1] if lines else text)[:limit]


def _make_evalscope_plugin(args: Any) -> Any:
    from evalscope.perf.plugin.api.openai_api import OpenaiPlugin

    class EncodeCacheOpenaiPlugin(OpenaiPlugin):
        def parse_responses(self, responses: Any, request: str = None, **kwargs: Any) -> tuple[int, int]:
            try:
                prompt_tokens, completion_tokens = super().parse_responses(
                    responses, request=request, **kwargs
                )
                return prompt_tokens, completion_tokens
            except Exception:
                # 服务端不返回 usage 且没有 tokenizer 时，只放弃 token 统计，不把成功请求误判成失败。
                return 0, 0

    return EncodeCacheOpenaiPlugin(args)


class EvalScopeClient:
    """用 EvalScope perf 的 OpenaiPlugin + AioHttpClient 发送请求并计时（ClawPerf 同款用法）。

    - 请求体由 ``OpenaiPlugin.build_request(messages)`` 构造（自动带 stream_options.include_usage）；
    - 发送与 SSE 解析由 ``AioHttpClient.post()`` 完成；
    - 返回的 ``BenchmarkData.first_chunk_latency / query_latency`` 即 TTFT / E2E（秒）；
    - ``BenchmarkData`` 同时交给 ``MetricsAccumulator`` 产出 EvalScope 标准汇总。
    """

    def __init__(self, *, model_name: str, base_url: str, api_key: str,
                 headers: dict[str, str], timeout: float, max_tokens: int,
                 concurrency: int):
        from evalscope.perf.arguments import Arguments
        from evalscope.perf.core.http_client import AioHttpClient

        raw = base_url.strip().rstrip("/")
        if raw.endswith("/chat/completions"):
            chat_url = raw
        else:
            chat_url = raw + "/chat/completions"
        self.chat_url = chat_url
        try:
            args = Arguments(
                model=model_name,
                url=chat_url,
                api="openai",
                stream=True,
                max_tokens=max_tokens,
                temperature=0,
                total_timeout=max(1, int(math.ceil(timeout))),
                no_test_connection=True,
                apply_chat_template=False,
                number=1,
                parallel=max(1, int(concurrency)),
            )
        except Exception as exc:
            raise RuntimeError(f"初始化 EvalScope Arguments 失败：{exc}") from exc
        # EvalScope 的 Arguments 会把 number / parallel 归一成 list（供 sweep 用），
        # 单点运行前要像 ClawPerf 一样拆成标量，否则 AioHttpClient 里 list <= 0 会报错。
        for attr in ("parallel", "number"):
            value = getattr(args, attr, None)
            if isinstance(value, list):
                setattr(args, attr, value[0] if value else 1)
        if api_key:
            args.headers["Authorization"] = f"Bearer {api_key}"
        for name, value in (headers or {}).items():
            args.headers[name] = value
        self.args = args
        self.plugin = _make_evalscope_plugin(args)
        try:
            self.http = AioHttpClient(args, self.plugin)
        except Exception as exc:
            raise RuntimeError(
                f"初始化 EvalScope AioHttpClient 失败：{exc}（需要安装 evalscope[perf]）"
            ) from exc

    async def chat(self, messages: list[dict[str, Any]]) -> RequestResult:
        try:
            body = self.plugin.build_request(messages)
        except Exception as exc:
            return RequestResult(False, None, None, None,
                                 f"build_request 失败：{exc}", "http", None)
        if not isinstance(body, dict):
            return RequestResult(False, None, None, None,
                                 "build_request 没有返回 JSON 对象", "http", None)
        try:
            benchmark_data = await self.http.post(body)
        except Exception as exc:  # 防御性兜底：EvalScope 通常自己捕获 transport 异常
            return RequestResult(False, None, None, None,
                                 f"{type(exc).__name__}: {str(exc)[:300]}", "network", None)
        if benchmark_data.success:
            try:
                benchmark_data.finalize(self.plugin)
            except Exception:
                pass
            ttft_s = getattr(benchmark_data, "first_chunk_latency", 0.0) or 0.0
            e2e_s = getattr(benchmark_data, "query_latency", 0.0) or 0.0
            status = getattr(benchmark_data, "status_code", None) or 200
            return RequestResult(
                True,
                float(ttft_s) * 1000.0,
                float(e2e_s) * 1000.0,
                int(status),
                "",
                "",
                benchmark_data,
            )
        status = getattr(benchmark_data, "status_code", None)
        error = _summarize_evalscope_error(getattr(benchmark_data, "error", None))
        error_kind = "network" if status is None else "http"
        return RequestResult(False, None, None, status, error, error_kind, benchmark_data)

    async def aclose(self) -> None:
        client = getattr(getattr(self, "http", None), "client", None)
        if client is not None and not getattr(client, "closed", False):
            try:
                await client.close()
            except Exception:
                pass


def build_evalscope_summary(benchmark_data_list: list[Any], plugin: Any,
                            concurrency: int) -> dict[str, Any]:
    """把一组 BenchmarkData 交给 EvalScope MetricsAccumulator，返回标准汇总字典。"""
    if not benchmark_data_list or plugin is None:
        return {}
    try:
        from evalscope.perf.utils.benchmark_util import MetricsAccumulator

        accumulator = MetricsAccumulator(concurrency=concurrency, rate=-1)
        for benchmark_data in benchmark_data_list:
            if benchmark_data is None:
                continue
            try:
                accumulator.update(benchmark_data, plugin)
            except Exception:
                continue
        metrics = accumulator.to_result()
        try:
            summary = metrics.create_message(api_type="openai")
        except Exception:
            summary = {}
        return summary if isinstance(summary, dict) else {}
    except Exception as exc:  # noqa: BLE001
        log(f"EvalScope MetricsAccumulator 统计失败（忽略该汇总）：{exc}")
        return {}


# ---------------------------------------------------------------- 实验执行


def new_nonce() -> str:
    return uuid.uuid4().hex


def _request_record(group: int, cfg: dict[str, Any], point_c: int, kind: str,
                    sample_id: str, media_hashes: tuple[str, ...],
                    result: RequestResult, *, round_no: int = 1,
                    request_index: int = 0,
                    media_kinds: tuple[str, ...] = ()) -> dict[str, Any]:
    return {
        "group": group,
        "mode": cfg["mode"],
        "concurrency": point_c,
        "round": round_no,
        "request_index": request_index,
        "kind": kind,
        "sample_id": sample_id,
        "media_kinds": list(media_kinds),
        "media_sha256": list(media_hashes),
        "ok": result.ok,
        "http_status": result.status,
        "ttft_ms": None if result.ttft_ms is None else round(result.ttft_ms, 3),
        "e2e_ms": None if result.e2e_ms is None else round(result.e2e_ms, 3),
        "error": result.error,
    }


async def warmup_endpoint(client: EvalScopeClient) -> None:
    messages = [{"role": "user", "content": f"Nonce {new_nonce()}\n请回复一个字母 A。"}]
    result = await client.chat(messages)
    if result.ok:
        log("服务预热完成（EvalScope AioHttpClient）")
    elif result.error_kind == "network":
        raise EndpointUnavailable(result.error)
    else:
        log(f"服务预热请求失败（不影响后续测量，继续）：{result.error}")


def _empty_point(group: int, cfg: dict[str, Any], concurrency: int) -> dict[str, Any]:
    return {
        "group": group,
        "mode": cfg["mode"],
        "concurrency": concurrency,
        "warm_ttft": [],
        "cold_ttft": [],
        "warm_qps": None,
        "cold_qps": None,
        "warm_requests": 0,
        "cold_requests": 0,
        "warm_failures": 0,
        "cold_failures": 0,
        "status": "failed",
        "error": "",
        "network_error": False,
        "_warm_bds": [],
        "_cold_bds": [],
        "evalscope_warm": {},
        "evalscope_cold": {},
    }


def _finalize_point(point: dict[str, Any], plugin: Any = None) -> dict[str, Any]:
    point["evalscope_warm"] = build_evalscope_summary(
        point.pop("_warm_bds", []), plugin, point["concurrency"]
    )
    point["evalscope_cold"] = build_evalscope_summary(
        point.pop("_cold_bds", []), plugin, point["concurrency"]
    )
    has_warm = bool(point["warm_ttft"])
    has_cold = bool(point["cold_ttft"])
    if has_warm and has_cold:
        point["status"] = "succeeded"
    else:
        point["status"] = "failed"
        if not point["error"]:
            if not has_warm and not has_cold:
                point["error"] = "没有成功完成任何 warm/cold 测量请求"
            elif not has_warm:
                point["error"] = "warm 请求全部失败"
            else:
                point["error"] = "cold 请求全部失败"
    return point


async def run_latency_point(cfg: dict[str, Any], prepared_targets: list[PreparedSample],
                            client: EvalScopeClient, run_id: str,
                            seen_hashes: set[str],
                            raw_records: list[dict[str, Any]]) -> dict[str, Any]:
    group = cfg["group"]
    concurrency = cfg["concurrency"][0]
    point = _empty_point(group, cfg, concurrency)
    errors: list[str] = []

    for round_no in range(1, cfg["rounds"] + 1):
        for index, target in enumerate(prepared_targets):
            # 1) prime：把目标图片放进 encode cache（不计时；首轮是冷 encode，后续轮是命中/刷新 LRU）。
            prime_messages = build_messages(target.question_text, new_nonce(), target.media_parts)
            prime_result = await client.chat(prime_messages)
            if not prime_result.ok:
                if prime_result.error_kind == "network":
                    raise EndpointUnavailable(prime_result.error)
                point["error"] = (
                    f"prime 请求失败（样本 {target.sample.sample_id}）：{prime_result.error}"
                )
                point["network_error"] = point["network_error"] or prime_result.error_kind == "network"
                return _finalize_point(point, client.plugin)

            # 2) warm probe：同图片 + 新 nonce → KV miss，encode 预期 hit。
            warm_messages = build_messages(target.question_text, new_nonce(), target.media_parts)
            warm_result = await client.chat(warm_messages)
            raw_records.append(_request_record(
                group, cfg, concurrency, "warm", target.sample.sample_id,
                target.media_hashes, warm_result, round_no=round_no,
                request_index=index, media_kinds=target.media_kinds,
            ))
            point["warm_requests"] += 1
            if warm_result.benchmark_data is not None:
                point["_warm_bds"].append(warm_result.benchmark_data)
            if warm_result.ok and warm_result.ttft_ms is not None:
                point["warm_ttft"].append(warm_result.ttft_ms)
            else:
                point["warm_failures"] += 1
                point["network_error"] = point["network_error"] or warm_result.error_kind == "network"
                errors.append(f"warm {target.sample.sample_id}: {warm_result.error}")

            # 3) cold control：同分辨率/格式但字节与像素不同的孪生图 + 新 nonce → 双 miss。
            variant = f"{run_id}-g{group}-lat-r{round_no}-i{index}"
            cold_parts, cold_hashes = make_cold_media_parts(target, variant, seen_hashes)
            cold_messages = build_messages(target.question_text, new_nonce(), cold_parts)
            cold_result = await client.chat(cold_messages)
            raw_records.append(_request_record(
                group, cfg, concurrency, "cold", target.sample.sample_id,
                cold_hashes, cold_result, round_no=round_no,
                request_index=index, media_kinds=target.media_kinds,
            ))
            point["cold_requests"] += 1
            if cold_result.benchmark_data is not None:
                point["_cold_bds"].append(cold_result.benchmark_data)
            if cold_result.ok and cold_result.ttft_ms is not None:
                point["cold_ttft"].append(cold_result.ttft_ms)
            else:
                point["cold_failures"] += 1
                point["network_error"] = point["network_error"] or cold_result.error_kind == "network"
                errors.append(f"cold {target.sample.sample_id}: {cold_result.error}")

            # 如果连续多个配对都因连接失败失败，提前结束避免 120s 超时把整组拖住。
            if (point["warm_failures"] + point["cold_failures"] >= 6
                    and not point["warm_ttft"] and not point["cold_ttft"]):
                point["error"] = "前 6 个测量请求全部失败：" + "; ".join(errors[:2])
                return _finalize_point(point, client.plugin)

    if errors and not point["error"]:
        point["error"] = "; ".join(errors[:3])
    return _finalize_point(point, client.plugin)


async def _run_batch(specs: list[dict[str, Any]], concurrency: int, cfg: dict[str, Any],
                     client: EvalScopeClient, point: dict[str, Any],
                     raw_records: list[dict[str, Any]], kind: str) -> float:
    """用 asyncio + Semaphore 并发执行一批 EvalScope 请求，返回墙钟秒数。"""
    group = cfg["group"]
    semaphore = asyncio.Semaphore(max(1, concurrency))

    async def execute(spec: dict[str, Any]) -> tuple[dict[str, Any], RequestResult]:
        async with semaphore:
            try:
                result = await client.chat(spec["messages"])
            except Exception as exc:  # 防御性兜底：未预期异常也记成失败请求
                result = RequestResult(False, None, None, None,
                                       f"内部异常：{type(exc).__name__}: {exc}", "http", None)
            record = _request_record(
                group, cfg, point["concurrency"], kind, spec["sample_id"],
                spec["media_hashes"], result, round_no=1,
                request_index=spec["request_index"],
                media_kinds=tuple(spec.get("media_kinds") or ()),
            )
            return record, result

    started = time.perf_counter()
    results = await asyncio.gather(*(execute(spec) for spec in specs))
    elapsed_s = time.perf_counter() - started

    for spec, (record, result) in zip(specs, results):
        raw_records.append(record)
        if kind == "warm":
            point["warm_requests"] += 1
            if result.benchmark_data is not None:
                point["_warm_bds"].append(result.benchmark_data)
            if result.ok and result.ttft_ms is not None:
                point["warm_ttft"].append(result.ttft_ms)
            else:
                point["warm_failures"] += 1
                point["network_error"] = point["network_error"] or result.error_kind == "network"
        else:
            point["cold_requests"] += 1
            if result.benchmark_data is not None:
                point["_cold_bds"].append(result.benchmark_data)
            if result.ok and result.ttft_ms is not None:
                point["cold_ttft"].append(result.ttft_ms)
            else:
                point["cold_failures"] += 1
                point["network_error"] = point["network_error"] or result.error_kind == "network"
    return max(elapsed_s, 1e-9)


async def run_throughput_for_concurrency(cfg: dict[str, Any], concurrency: int,
                                         prepared_targets: list[PreparedSample],
                                         client: EvalScopeClient, run_id: str,
                                         seen_hashes: set[str],
                                         raw_records: list[dict[str, Any]]) -> dict[str, Any]:
    group = cfg["group"]
    point = _empty_point(group, cfg, concurrency)
    requests_count = cfg["requests"]

    # 1) cold 阶段：每个请求使用一张从目标池派生、但从未发送过的新孪生图 → KV miss + encode miss。
    cold_specs: list[dict[str, Any]] = []
    for index in range(requests_count):
        source = prepared_targets[index % len(prepared_targets)]
        variant = f"{run_id}-g{group}-tp-c{concurrency}-cold-{index}"
        cold_parts, cold_hashes = make_cold_media_parts(source, variant, seen_hashes)
        cold_specs.append({
            "request_index": index,
            "sample_id": source.sample.sample_id,
            "media_hashes": cold_hashes,
            "media_kinds": source.media_kinds,
            "messages": build_messages(source.question_text, new_nonce(), cold_parts),
        })
    cold_elapsed = await _run_batch(cold_specs, concurrency, cfg, client, point,
                                    raw_records, "cold")
    cold_ok = len(point["cold_ttft"])
    if cold_ok > 0:
        point["cold_qps"] = cold_ok / cold_elapsed
    elif point["network_error"]:
        point["error"] = "cold 阶段连接失败"
        return _finalize_point(point, client.plugin)
    else:
        point["error"] = "cold 阶段没有成功请求"
        return _finalize_point(point, client.plugin)

    # 2) prime 目标图片池（不计时；失败重试一次后剔除该目标）。
    primed: list[PreparedSample] = []
    prime_errors: list[str] = []
    for target in prepared_targets:
        ok = False
        for _attempt in range(2):
            messages = build_messages(target.question_text, new_nonce(), target.media_parts)
            result = await client.chat(messages)
            if result.ok:
                ok = True
                break
            if result.error_kind == "network":
                raise EndpointUnavailable(result.error)
            prime_errors.append(f"{target.sample.sample_id}: {result.error}")
        if ok:
            primed.append(target)
    if not primed:
        point["error"] = "目标图片池 prime 全部失败：" + "; ".join(prime_errors[:2])
        return _finalize_point(point, client.plugin)
    if len(primed) < len(prepared_targets):
        log(f"组 {group} 并发 {concurrency}：{len(prepared_targets) - len(primed)} 个目标图片 prime 失败，已从 warm 池剔除")

    # 3) warm 阶段：新 nonce（KV miss），重复已预热图片池（encode hit）。
    warm_specs: list[dict[str, Any]] = []
    for index in range(requests_count):
        source = primed[index % len(primed)]
        warm_specs.append({
            "request_index": index,
            "sample_id": source.sample.sample_id,
            "media_hashes": source.media_hashes,
            "media_kinds": source.media_kinds,
            "messages": build_messages(source.question_text, new_nonce(), source.media_parts),
        })
    warm_elapsed = await _run_batch(warm_specs, concurrency, cfg, client, point,
                                    raw_records, "warm")
    warm_ok = len(point["warm_ttft"])
    if warm_ok > 0:
        point["warm_qps"] = warm_ok / warm_elapsed
    if not point["error"]:
        if warm_ok == 0:
            point["error"] = "warm 阶段没有成功请求"
        elif point["warm_failures"] or point["cold_failures"]:
            point["error"] = (
                f"部分请求失败：warm_failures={point['warm_failures']}，"
                f"cold_failures={point['cold_failures']}"
            )
    return _finalize_point(point, client.plugin)


async def execute_group(cfg: dict[str, Any], prepared_targets: list[PreparedSample],
                        model_name: str, base_url: str, api_key: str,
                        run_id: str, seen_hashes: set[str],
                        raw_records: list[dict[str, Any]],
                        do_warmup: bool) -> dict[str, Any]:
    started = time.time()
    points: list[dict[str, Any]] = []
    error = ""
    network_error = False
    client = EvalScopeClient(
        model_name=model_name,
        base_url=base_url,
        api_key=api_key,
        headers=cfg["headers"],
        timeout=cfg["request_timeout"],
        max_tokens=cfg["output_len"],
        concurrency=max(cfg["concurrency"]),
    )
    try:
        if do_warmup:
            await warmup_endpoint(client)
        for concurrency in cfg["concurrency"]:
            if cfg["mode"] == "latency":
                point = await run_latency_point(cfg, prepared_targets, client, run_id,
                                                seen_hashes, raw_records)
            else:
                point = await run_throughput_for_concurrency(
                    cfg, concurrency, prepared_targets, client, run_id,
                    seen_hashes, raw_records
                )
            points.append(point)
            log(
                f"组 {cfg['group']}（{cfg['mode']}，并发 {concurrency}）："
                f"warm={len(point['warm_ttft'])} cold={len(point['cold_ttft'])} "
                f"status={point['status']}"
                + (f" error={point['error']}" if point["error"] else "")
            )
    except EndpointUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - 单组失败不终止其他组
        error = f"{type(exc).__name__}: {exc}"
    finally:
        await client.aclose()

    succeeded = any(point["status"] == "succeeded" for point in points) and not error
    if not error and not succeeded:
        first_error = next((p["error"] for p in points if p.get("error")), "")
        error = first_error or "没有成功的测量点"
    if not network_error:
        network_error = any(point.get("network_error") for point in points)
    return {
        "group": cfg["group"],
        "line": cfg["line"],
        "cfg": cfg,
        "status": "succeeded" if succeeded else "failed",
        "error": error,
        "network_error": network_error,
        "points": points,
        "duration_s": round(time.time() - started, 3),
    }


# ---------------------------------------------------------------- 统计与结果


def percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(float(v) for v in values)
    if len(ordered) == 1:
        return ordered[0]
    rank = (len(ordered) - 1) * pct / 100.0
    low = int(math.floor(rank))
    high = int(math.ceil(rank))
    if low == high:
        return ordered[low]
    fraction = rank - low
    return ordered[low] + (ordered[high] - ordered[low]) * fraction


def build_metrics(outcomes: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[str]]:
    metrics: list[dict[str, Any]] = []
    notes: list[str] = []
    seen: set[tuple[str, str, str]] = set()

    def add(name: str, value: float | int | None, unit: str, statistic: str,
            labels: dict[str, Any], sample_size: int | None = None) -> None:
        if value is None:
            return
        if isinstance(value, float) and not math.isfinite(value):
            return
        key = (name, statistic, json.dumps(labels, sort_keys=True, ensure_ascii=False))
        if key in seen:
            notes.append(f"重复指标已跳过：{name}/{statistic}{labels}")
            return
        seen.add(key)
        entry: dict[str, Any] = {
            "name": name,
            "value": round(float(value), 6) if isinstance(value, float) else value,
            "unit": unit,
            "statistic": statistic,
            "labels": labels,
        }
        if sample_size is not None:
            entry["sample_size"] = sample_size
        metrics.append(entry)

    for outcome in outcomes:
        group = outcome["group"]
        for point in outcome["points"]:
            mode = point["mode"]
            concurrency = point["concurrency"]
            base_labels = {"group": group, "mode": mode, "concurrency": concurrency}
            warm = point["warm_ttft"]
            cold = point["cold_ttft"]
            warm_p50 = percentile(warm, 50)
            warm_p95 = percentile(warm, 95)
            cold_p50 = percentile(cold, 50)
            cold_p95 = percentile(cold, 95)
            if warm_p50 is not None:
                add("ttft", warm_p50, "ms", "p50", {**base_labels, "cache": "warm"}, len(warm))
                add("ttft", warm_p95, "ms", "p95", {**base_labels, "cache": "warm"}, len(warm))
            if cold_p50 is not None:
                add("ttft", cold_p50, "ms", "p50", {**base_labels, "cache": "cold"}, len(cold))
                add("ttft", cold_p95, "ms", "p95", {**base_labels, "cache": "cold"}, len(cold))
            if warm_p50 is not None and cold_p50 is not None:
                reduction = cold_p50 - warm_p50
                add("ttft_reduction", reduction, "ms", "p50", base_labels,
                    min(len(warm), len(cold)))
                if warm_p50 > 0:
                    add("ttft_speedup", cold_p50 / warm_p50, "ratio", "p50", base_labels,
                        min(len(warm), len(cold)))
                if cold_p50 > 0:
                    add("ttft_reduction_percent", reduction / cold_p50 * 100.0,
                        "percent", "p50", base_labels, min(len(warm), len(cold)))
            if mode == "throughput":
                warm_qps = point["warm_qps"]
                cold_qps = point["cold_qps"]
                if warm_qps is not None:
                    add("request_throughput", warm_qps, "req_per_s", "mean",
                        {**base_labels, "cache": "warm"}, len(warm))
                if cold_qps is not None:
                    add("request_throughput", cold_qps, "req_per_s", "mean",
                        {**base_labels, "cache": "cold"}, len(cold))
                if warm_qps is not None and cold_qps is not None and cold_qps > 0:
                    add("throughput_gain_percent", (warm_qps - cold_qps) / cold_qps * 100.0,
                        "percent", "mean", base_labels, len(warm))

            # EvalScope MetricsAccumulator 的标准汇总（平均值/QPS/token 吞吐）。
            for cache in ("warm", "cold"):
                summary = point.get(f"evalscope_{cache}") or {}
                if not isinstance(summary, dict) or not summary:
                    continue
                sample_size = len(point["warm_ttft"] if cache == "warm" else point["cold_ttft"])
                cache_labels = {**base_labels, "cache": cache}

                def _summary_num(*keys: str) -> float | None:
                    # EvalScope 1.8 用 "TTFT (ms)"，1.16 改为 "Avg TTFT (ms)"；两者都兼容。
                    for key in keys:
                        value = summary.get(key)
                        if isinstance(value, bool) or value is None:
                            continue
                        try:
                            number = float(value)
                        except (TypeError, ValueError):
                            continue
                        if math.isfinite(number):
                            return number
                    return None

                ttft_avg = _summary_num("Avg TTFT (ms)", "TTFT (ms)")
                if ttft_avg is not None and ttft_avg >= 0:
                    add("evalscope_ttft_avg", ttft_avg, "ms", "mean", cache_labels, sample_size)
                latency_s = _summary_num("Avg Latency (s)")
                if latency_s is not None and latency_s >= 0:
                    add("evalscope_e2e_avg", latency_s * 1000.0, "ms", "mean",
                        cache_labels, sample_size)
                tpot = _summary_num("Avg TPOT (ms)", "TPOT (ms)")
                if tpot is not None and tpot >= 0:
                    add("evalscope_tpot_avg", tpot, "ms", "mean", cache_labels, sample_size)
                itl = _summary_num("Avg ITL (ms)", "ITL (ms)")
                if itl is not None and itl >= 0:
                    add("evalscope_itl_avg", itl, "ms", "mean", cache_labels, sample_size)
                qps = _summary_num("Req Throughput (req/s)")
                if qps is not None and qps >= 0:
                    add("evalscope_request_throughput", qps, "req_per_s", "mean",
                        cache_labels, sample_size)
                out_tp = _summary_num("Output Throughput (tok/s)")
                if out_tp is not None and out_tp > 0:
                    add("evalscope_output_throughput", out_tp, "tokens_per_s", "mean",
                        cache_labels, sample_size)
                total_tp = _summary_num("Total Throughput (tok/s)")
                if total_tp is not None and total_tp > 0:
                    add("evalscope_total_throughput", total_tp, "tokens_per_s", "mean",
                        cache_labels, sample_size)
                total_requests = _summary_num("Total Requests")
                if total_requests is not None and total_requests >= 0:
                    add("evalscope_total_requests", int(total_requests), "count", "count",
                        cache_labels, sample_size)
                success_requests = _summary_num("Success Requests")
                if success_requests is not None and success_requests >= 0:
                    add("evalscope_success_requests", int(success_requests), "count", "count",
                        cache_labels, sample_size)
    return metrics, notes


CSV_HEADER = [
    "group", "input_line", "dataset", "dataset_format", "modalities", "status", "mode",
    "concurrency", "samples", "rounds",
    "requests", "warm_samples", "cold_samples",
    "warm_ttft_p50_ms", "warm_ttft_p95_ms", "cold_ttft_p50_ms", "cold_ttft_p95_ms",
    "ttft_reduction_ms", "ttft_speedup", "ttft_reduction_percent",
    "warm_qps", "cold_qps", "throughput_gain_percent", "error",
]


def _number(value: float | None, digits: int = 3) -> str:
    if value is None:
        return ""
    return f"{value:.{digits}f}"


def write_tables(output_dir: Path, outcomes: list[dict[str, Any]],
                 context: dict[str, Any]) -> None:
    rows: list[list[Any]] = []
    html_rows: list[str] = []
    for outcome in outcomes:
        cfg = outcome["cfg"]
        if not outcome["points"]:
            rows.append([
                outcome["group"], outcome["line"], cfg["dataset"], cfg["dataset_format"],
                ",".join(cfg["modalities"]),
                outcome["status"], cfg["mode"], "", "",
                cfg["rounds"], cfg["requests"], *[""] * 12,
                outcome["error"],
            ])
            html_rows.append(
                "<tr><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td>"
                "<td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>"
                "<td>{}</td></tr>".format(
                    outcome["group"], outcome["line"],
                    html.escape(dataset_label(cfg["dataset"], cfg["dataset_format"])
                                + " / " + "+".join(cfg["modalities"])),
                    html.escape(outcome["status"]), html.escape(cfg["mode"]),
                    html.escape(outcome["error"]),
                )
            )
            continue
        for point in outcome["points"]:
            warm = point["warm_ttft"]
            cold = point["cold_ttft"]
            warm_p50 = percentile(warm, 50)
            warm_p95 = percentile(warm, 95)
            cold_p50 = percentile(cold, 50)
            cold_p95 = percentile(cold, 95)
            reduction = (cold_p50 - warm_p50) if warm_p50 is not None and cold_p50 is not None else None
            speedup = (cold_p50 / warm_p50) if warm_p50 and cold_p50 is not None else None
            reduction_percent = (
                reduction / cold_p50 * 100.0
                if reduction is not None and cold_p50 else None
            )
            warm_qps = point["warm_qps"]
            cold_qps = point["cold_qps"]
            gain = (
                (warm_qps - cold_qps) / cold_qps * 100.0
                if warm_qps is not None and cold_qps is not None and cold_qps > 0 else None
            )
            rows.append([
                outcome["group"], outcome["line"], cfg["dataset"], cfg["dataset_format"],
                ",".join(cfg["modalities"]),
                point["status"], point["mode"],
                point["concurrency"], cfg["samples"], cfg["rounds"], cfg["requests"],
                len(warm), len(cold),
                _number(warm_p50), _number(warm_p95), _number(cold_p50), _number(cold_p95),
                _number(reduction), _number(speedup, 3), _number(reduction_percent),
                _number(warm_qps), _number(cold_qps), _number(gain),
                point["error"],
            ])
            html_rows.append(
                "<tr>"
                f"<td>{outcome['group']}</td><td>{outcome['line']}</td>"
                f"<td>{html.escape(dataset_label(cfg['dataset'], cfg['dataset_format']) + ' / ' + '+'.join(cfg['modalities']))}</td>"
                f"<td>{html.escape(point['status'])}</td>"
                f"<td>{html.escape(point['mode'])}</td><td>{point['concurrency']}</td>"
                f"<td>{_number(warm_p50, 1) if warm_p50 is not None else '—'}</td>"
                f"<td>{_number(cold_p50, 1) if cold_p50 is not None else '—'}</td>"
                f"<td>{_number(reduction, 1) if reduction is not None else '—'}</td>"
                f"<td>{_number(speedup, 2) if speedup is not None else '—'}</td>"
                f"<td>{_number(warm_qps, 2) if warm_qps is not None else '—'}</td>"
                f"<td>{_number(cold_qps, 2) if cold_qps is not None else '—'}</td>"
                f"<td>{html.escape(point['error'])}</td>"
                "</tr>"
            )
    with (output_dir / "result.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(CSV_HEADER)
        writer.writerows(rows)

    title = "Encode Cache 测试报告"
    table_head = [
        "组", "行号", "数据集", "状态", "模式", "并发", "warm TTFT P50 (ms)",
        "cold TTFT P50 (ms)", "TTFT 降低 (ms)", "TTFT 加速比",
        "warm QPS", "cold QPS", "错误",
    ]
    datasets_used = sorted({
        dataset_label(o["cfg"]["dataset"], o["cfg"]["dataset_format"])
        + " / " + "+".join(o["cfg"]["modalities"])
        for o in outcomes
    })
    dataset_text = " / ".join(datasets_used) if datasets_used else "—"
    document = (
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
        f"<title>{title}</title>"
        "<style>body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;margin:24px;color:#172033}"
        "table{border-collapse:collapse;width:100%;font-size:13px}"
        "th,td{border:1px solid #d5dbe7;padding:6px 8px;text-align:left}th{background:#eef3fb}"
        "tr:nth-child(even){background:#f8fafc}</style></head><body>"
        f"<h1>{title}</h1>"
        f"<p>模型：{html.escape(context.get('model_name', ''))} · "
        f"数据集：{html.escape(dataset_text)} · 开始时间：{html.escape(context['started_at'])}</p>"
        "<p>warm = 已预热图片的 encode cache 命中请求；cold = 同分辨率、字节不同的未见图片请求；"
        "两者都使用新的文本 nonce，强制 KV/prefix cache miss。</p>"
        "<table><thead><tr>"
        + "".join(f"<th>{html.escape(h)}</th>" for h in table_head)
        + "</tr></thead><tbody>"
        + "".join(html_rows)
        + "</tbody></table></body></html>"
    )
    (output_dir / "result.html").write_text(document, encoding="utf-8")


def list_artifacts(output_dir: Path) -> list[dict[str, Any]]:
    excluded = {"result.json", "result.csv", "result.html"}
    artifacts: list[dict[str, Any]] = []
    try:
        paths = sorted(p for p in output_dir.rglob("*") if p.is_file())
    except OSError:
        return artifacts
    for path in paths:
        rel = path.relative_to(output_dir).as_posix()
        if rel in excluded:
            continue
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        artifacts.append({"name": rel, "path": rel, "size_bytes": size})
        if len(artifacts) >= 300:
            break
    return artifacts


def write_result(output_dir: Path, result: dict[str, Any]) -> None:
    path = output_dir / "result.json"
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def workload_payload(cfgs: list[dict[str, Any]], context: dict[str, Any]) -> dict[str, Any]:
    groups = []
    for cfg in cfgs:
        groups.append({
            "group": cfg["group"],
            "input_line": cfg["line"],
            "dataset": cfg["dataset"],
            "dataset_format": cfg["dataset_format"],
            "modalities": cfg["modalities"],
            "dataset_base_path": cfg["dataset_base_path"],
            "mode": cfg["mode"],
            "concurrency": cfg["concurrency"],
            "samples": cfg["samples"],
            "rounds": cfg["rounds"],
            "requests": cfg["requests"],
            "image_count": cfg["image_count"],
            "output_len": cfg["output_len"],
            "seed": cfg["seed"],
            **({
                "video_frames": cfg["video_frames"],
                "video_width": cfg["video_width"],
                "video_height": cfg["video_height"],
                "video_fps": cfg["video_fps"],
            } if cfg["dataset"] == "video" else {}),
            "request_timeout": cfg["request_timeout"],
            "extra_info": cfg["extra_info"],
        })
    datasets = sorted({cfg["dataset"] for cfg in cfgs})
    dataset_formats = sorted({
        f"{cfg['dataset']}:{cfg['dataset_format']}"
        for cfg in cfgs if cfg.get("dataset_format")
    })
    return {
        "dataset": datasets[0] if len(datasets) == 1 else ("mixed" if datasets else DEFAULT_DATASET),
        "datasets": datasets or [DEFAULT_DATASET],
        "dataset_formats": dataset_formats,
        "dataset_base_path": (
            cfgs[0]["dataset_base_path"] if cfgs else DEFAULT_DATASET_BASE_PATH
        ),
        "model_name": context.get("model_name", ""),
        "api_url": context.get("api_url", ""),
        "group_count": len(groups),
        "groups": groups,
    }


def build_result(context: dict[str, Any], status: str, metrics: list[dict[str, Any]],
                 cfgs: list[dict[str, Any]], error: dict[str, Any] | None,
                 artifacts: list[dict[str, Any]], notes: str,
                 outcomes: list[dict[str, Any]]) -> dict[str, Any]:
    elapsed_ms = int(round((time.time() - context["start_epoch"]) * 1000))
    if outcomes:
        context["workload"] = workload_payload(cfgs, context)
        context["workload"]["outcomes"] = [
            {
                "group": o["group"],
                "status": o["status"],
                "error": o["error"],
                "points": [
                    {
                        "mode": p["mode"],
                        "concurrency": p["concurrency"],
                        "status": p["status"],
                        "warm_samples": len(p["warm_ttft"]),
                        "cold_samples": len(p["cold_ttft"]),
                        "warm_failures": p["warm_failures"],
                        "cold_failures": p["cold_failures"],
                        "error": p["error"],
                        "evalscope": {
                            "warm": p.get("evalscope_warm") or {},
                            "cold": p.get("evalscope_cold") or {},
                        },
                    }
                    for p in o["points"]
                ],
            }
            for o in outcomes
        ]
    else:
        context["workload"] = workload_payload(cfgs, context)
    return {
        "schema_version": SCHEMA_VERSION,
        "task_id": context["task_id"],
        "attempt_no": context["attempt_no"],
        "runner_seq": context["runner_seq"],
        "runner": {
            "name": RUNNER_NAME,
            "version": context["runner_version"],
            "image_ref": context["image_ref"],
        },
        "status": status,
        "started_at": context["started_at"],
        "finished_at": now_rfc3339(),
        "duration_ms": elapsed_ms,
        "workload": context["workload"],
        "metrics": metrics,
        "error": error,
        "artifacts": artifacts,
        "notes": notes,
        "metadata": {
            "tool": "encode-cache",
            "tool_version": RUNNER_VERSION,
            "runner": RUNNER_NAME,
            "model_name": context.get("model_name", ""),
            "api_url": context.get("api_url", ""),
            "dataset": context["workload"].get("dataset", DEFAULT_DATASET),
            "datasets": context["workload"].get("datasets", [DEFAULT_DATASET]),
            "dataset_formats": context["workload"].get("dataset_formats", []),
        },
    }


def _failure_payload(context: dict[str, Any], code: str, message: str,
                     retryable: bool = False) -> dict[str, Any]:
    error = {
        "code": code,
        "message": message[:1000],
        "detail": "",
        "retryable": retryable,
    }
    return build_result(context, "failed", [], [], error, [], "", [])


def parse_cli(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="run.sh",
        description="Argus Runner encode-cache：用 CMMMU / MMMU-Pro 图片测量多模态 encode cache 功能与加速能力",
    )
    parser.add_argument("--params-file", default=None,
                        help="JSONL 输入文件（优先级高于 AG_PARAMS_FILE）")
    parser.add_argument("--url", default=None,
                        help="被测服务 OpenAI 兼容 base URL（独立运行覆盖 AG_SERVED_URL）")
    parser.add_argument("--model_name", default=None,
                        help="被测模型名（独立运行覆盖 AG_SERVED_MODEL_NAME）")
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    started = time.time()
    output_dir = Path(os.environ.get("AG_OUTPUT_DIR") or "/workspace/output")
    try:
        output_dir.mkdir(parents=True, exist_ok=True)
        (output_dir / "logs").mkdir(parents=True, exist_ok=True)
        (output_dir / "raw").mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        print(f"[encode-cache] 无法创建产物目录 {output_dir}：{exc}", file=sys.stderr)
        return EXIT_USAGE

    def env_int(name: str, default: int) -> int:
        try:
            return max(1, int(os.environ.get(name) or default))
        except ValueError:
            return default

    context: dict[str, Any] = {
        "task_id": (os.environ.get("AG_TASK_ID") or "local").strip() or "local",
        "attempt_no": env_int("AG_ATTEMPT", 1),
        "runner_seq": env_int("AG_RUNNER_SEQ", 1),
        "runner_version": os.environ.get("AG_RUNNER_VERSION") or RUNNER_VERSION,
        "image_ref": os.environ.get("AG_RUNNER_IMAGE") or "unknown",
        "started_at": now_rfc3339(),
        "start_epoch": started,
    }

    cfgs: list[dict[str, Any]] = []
    outcomes: list[dict[str, Any]] = []
    raw_records: list[dict[str, Any]] = []
    try:
        args = parse_cli(argv)
        params_file = resolve_params_file(args.params_file)
        records = read_param_records(params_file)
        cfgs = normalize_records(records)
        raw_url = validate_base_url(args.url or os.environ.get("AG_SERVED_URL", ""))
        context["api_url"] = raw_url
        model_name = (args.model_name or os.environ.get("AG_SERVED_MODEL_NAME") or "").strip()
        api_key = (os.environ.get("ENDPOINT_API_KEY") or "").strip()

        # 数据集预检 + 选样本（开跑前全部完成；任何非法都在这里以 exit 2 拒绝）。
        dataset_cache: dict[tuple[str, str, str], list[Sample]] = {}
        prepared_by_group: dict[int, list[PreparedSample]] = {}
        seen_hashes: set[str] = set()
        for cfg in cfgs:
            if cfg["dataset"] == "video":
                rows = generate_video_samples(cfg)
            else:
                key = (cfg["dataset"], cfg["dataset_format"], cfg["dataset_base_path"])
                if key not in dataset_cache:
                    files = resolve_dataset_files(cfg["dataset_base_path"], cfg["dataset"],
                                                  cfg["dataset_format"])
                    dataset_cache[key] = load_dataset_rows(files, cfg["dataset"])
                rows = dataset_cache[key]
            selected = select_target_samples(rows, cfg)
            prepared = [prepare_sample(sample, cfg["modalities"]) for sample in selected]
            for item in prepared:
                for digest in item.media_hashes:
                    seen_hashes.add(digest)
            prepared_by_group[cfg["group"]] = prepared
            log(
                f"组 {cfg['group']}：dataset="
                f"{dataset_label(cfg['dataset'], cfg['dataset_format'])}，"
                f"modalities={','.join(cfg['modalities'])}，mode={cfg['mode']}，"
                f"concurrency={cfg['concurrency']}，samples={cfg['samples']}"
                f"（每模态媒体数={cfg['image_count']}，rounds={cfg['rounds']}，"
                f"requests={cfg['requests']}），已选样本："
                + ", ".join(p.sample.sample_id for p in prepared[:5])
                + (" ..." if len(prepared) > 5 else "")
            )
    except ParamError as exc:
        result = _failure_payload(context, CODE_VALIDATION_ERROR, exc.message, False)
        write_result(output_dir, result)
        write_runner_log(output_dir)
        log(f"参数/预检失败：{exc.message}")
        return EXIT_USAGE
    except Exception as exc:  # noqa: BLE001
        result = _failure_payload(context, CODE_RUNNER_NONZERO_EXIT,
                                  f"初始化失败：{type(exc).__name__}: {exc}", False)
        write_result(output_dir, result)
        write_runner_log(output_dir)
        log(f"初始化失败：{exc}")
        return EXIT_FAILED

    try:
        first_timeout = cfgs[0]["request_timeout"] if cfgs else DEFAULT_REQUEST_TIMEOUT
        model_name = resolve_model_name(context["api_url"], model_name, api_key, first_timeout)
        context["model_name"] = model_name
    except EndpointUnavailable as exc:
        result = _failure_payload(context, CODE_ENDPOINT_UNREACHABLE,
                                  f"被测服务不可达：{exc}", True)
        write_result(output_dir, result)
        write_runner_log(output_dir)
        log(f"服务不可达：{exc}")
        return EXIT_FAILED
    except Exception as exc:  # noqa: BLE001
        result = _failure_payload(context, CODE_RUNNER_NONZERO_EXIT,
                                  f"初始化被测服务失败：{type(exc).__name__}: {exc}", False)
        write_result(output_dir, result)
        write_runner_log(output_dir)
        return EXIT_FAILED

    run_id = uuid.uuid4().hex[:12]

    async def run_groups_async() -> list[dict[str, Any]]:
        group_outcomes: list[dict[str, Any]] = []
        for index, cfg in enumerate(cfgs):
            outcome = await execute_group(
                cfg, prepared_by_group[cfg["group"]], model_name,
                context["api_url"], api_key, run_id, seen_hashes,
                raw_records, do_warmup=(index == 0),
            )
            group_outcomes.append(outcome)
        return group_outcomes

    try:
        outcomes = asyncio.run(run_groups_async())
    except EndpointUnavailable as exc:
        result = _failure_payload(context, CODE_ENDPOINT_UNREACHABLE,
                                  f"被测服务不可达：{exc}", True)
        write_result(output_dir, result)
        write_runner_log(output_dir)
        log(f"服务不可达：{exc}")
        return EXIT_FAILED
    except Exception as exc:  # noqa: BLE001
        result = _failure_payload(context, CODE_RUNNER_NONZERO_EXIT,
                                  f"执行失败：{type(exc).__name__}: {exc}", False)
        write_result(output_dir, result)
        write_runner_log(output_dir)
        log(f"执行失败：{exc}")
        return EXIT_FAILED

    metrics, metric_notes = build_metrics(outcomes)
    notes: list[str] = []
    failed_groups = [str(o["group"]) for o in outcomes if o["status"] != "succeeded"]
    if failed_groups:
        notes.append(f"失败组：[{','.join(failed_groups)}]")
    for outcome in outcomes:
        for point in outcome["points"]:
            if point.get("error") and outcome["status"] == "succeeded":
                notes.append(
                    f"组 {outcome['group']} 并发 {point['concurrency']}：{point['error']}"
                )
    any_network_error = any(
        outcome.get("network_error")
        or any(point.get("network_error") for point in outcome["points"])
        for outcome in outcomes
    )
    if failed_groups and len(failed_groups) == len(outcomes):
        overall_status = "failed"
        error = {
            "code": CODE_ENDPOINT_UNREACHABLE if any_network_error else CODE_RUNNER_NONZERO_EXIT,
            "message": "全部实验组失败：" + "；".join(
                f"组 {o['group']}：{o['error']}" for o in outcomes
            )[:800],
            "detail": "",
            "retryable": any_network_error,
        }
    else:
        overall_status = "succeeded"
        error = None
        notes.append(f"成功组：[{','.join(str(o['group']) for o in outcomes if o['status'] == 'succeeded')}]")
    notes.extend(metric_notes)

    if raw_records:
        try:
            with (output_dir / "raw" / "requests.jsonl").open("w", encoding="utf-8") as handle:
                for record in raw_records:
                    handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        except OSError as exc:
            notes.append(f"写入 raw/requests.jsonl 失败：{exc}")

    evalscope_metrics: dict[str, Any] = {}
    for outcome in outcomes:
        group_key = f"g{outcome['group']}"
        for point in outcome["points"]:
            point_key = f"c{point['concurrency']}"
            warm_summary = point.get("evalscope_warm") or {}
            cold_summary = point.get("evalscope_cold") or {}
            if warm_summary or cold_summary:
                evalscope_metrics.setdefault(group_key, {})[point_key] = {
                    "warm": warm_summary,
                    "cold": cold_summary,
                }
    if evalscope_metrics:
        try:
            (output_dir / "raw" / "evalscope_metrics.json").write_text(
                json.dumps(evalscope_metrics, ensure_ascii=False, indent=2) + chr(10),
                encoding="utf-8",
            )
        except OSError as exc:
            notes.append(f"写入 raw/evalscope_metrics.json 失败：{exc}")

    try:
        write_tables(output_dir, outcomes, context)
    except Exception as exc:  # noqa: BLE001
        notes.append(f"写入 result.csv/html 失败：{exc}")
    write_runner_log(output_dir)
    artifacts = list_artifacts(output_dir)
    result = build_result(context, overall_status, metrics, cfgs, error,
                          artifacts, "；".join(notes), outcomes)
    log(f"结束：status={overall_status}，metrics={len(metrics)}，"
        f"failed_groups={failed_groups or '无'}")
    write_result(output_dir, result)
    write_runner_log(output_dir)
    return EXIT_OK if overall_status == "succeeded" else EXIT_FAILED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
