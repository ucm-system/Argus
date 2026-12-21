"""Pinned SWE-bench dataset loading and TestSpec helpers."""
from __future__ import annotations

import copy
import json
import math
from pathlib import Path
from typing import Any

import pandas as pd


class DatasetError(RuntimeError):
    """The configured dataset cannot be used."""


REQUIRED_COLUMNS = {
    "instance_id",
    "repo",
    "version",
    "image",
    "eval_script",
    "log_parser",
    "eval_type",
    "FAIL_TO_PASS",
    "PASS_TO_PASS",
}


def _jsonable(value: Any) -> Any:
    """Convert pandas/numpy scalars and arrays to plain JSON-compatible Python."""
    if hasattr(value, "tolist"):
        value = value.tolist()
    if isinstance(value, float) and math.isnan(value):
        return None
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    return value


class DatasetRegistry:
    """Loads one pinned parquet snapshot and exposes instances by id."""

    def __init__(self, path: str | Path, name: str, revision: str, split: str = "test"):
        self.path = Path(path)
        self.name = name
        self.revision = revision
        self.split = split
        if not self.path.is_file():
            raise DatasetError(f"数据集文件不存在：{self.path}（设置 SWEBENCH_DATASET_PATH）")
        try:
            frame = pd.read_parquet(self.path)
        except Exception as exc:  # noqa: BLE001 - surface a clear config error
            raise DatasetError(f"无法读取数据集 parquet {self.path}：{exc}") from exc
        missing = REQUIRED_COLUMNS - set(frame.columns)
        if missing:
            raise DatasetError(
                "数据集 schema 不兼容：缺少 "
                + ", ".join(sorted(missing))
                + "。当前服务需要 v5 格式（含 image/eval_script/log_parser），"
                "请使用 SWE-bench/SWE-bench_Verified 新 revision，而不是旧 princeton-nlp 快照。"
            )
        self._instances: dict[str, dict[str, Any]] = {}
        for raw in frame.to_dict(orient="records"):
            row = {k: _jsonable(v) for k, v in raw.items()}
            iid = str(row.get("instance_id") or "").strip()
            if not iid:
                raise DatasetError("数据集含空 instance_id")
            if iid in self._instances:
                raise DatasetError(f"数据集含重复 instance_id：{iid}")
            row["instance_id"] = iid
            # Some parquet writers store list fields as JSON strings.
            for key in ("FAIL_TO_PASS", "PASS_TO_PASS"):
                if isinstance(row.get(key), str):
                    try:
                        row[key] = json.loads(row[key])
                    except json.JSONDecodeError as exc:
                        raise DatasetError(f"{iid} 的 {key} 不是合法 JSON") from exc
                if not isinstance(row.get(key), list):
                    raise DatasetError(f"{iid} 的 {key} 必须是数组")
            for key in ("image", "eval_script", "log_parser", "eval_type", "repo", "version"):
                if not isinstance(row.get(key), str) or not row[key]:
                    raise DatasetError(f"{iid} 缺少有效字段 {key}")
            self._instances[iid] = row
        self._order = list(self._instances)

    @property
    def ids(self) -> list[str]:
        return list(self._order)

    def __len__(self) -> int:
        return len(self._instances)

    def get(self, instance_id: str) -> dict[str, Any] | None:
        item = self._instances.get(instance_id)
        return copy.deepcopy(item) if item is not None else None

    def ordered_ids(self, subset: list[str] | None = None) -> list[str]:
        if subset is None:
            return self.ids
        wanted = set(subset)
        return [iid for iid in self._order if iid in wanted]

