"""Append-only per-request JSONL trace store and summary aggregation."""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from .observers import percentile

SUMMARY_FIELDS = (
    "ttft_ms",
    "ttft_visible_ms",
    "ttft_content_ms",
    "ttft_reasoning_ms",
    "tpot_ms",
    "e2e_ms",
    "decode_ms",
    "output_tps",
    "inter_chunk_avg_ms",
)
TOKEN_FIELDS = ("input_tokens", "output_tokens", "cached_tokens", "reasoning_tokens")
FILTER_KEYS = (
    "task_id",
    "attempt_no",
    "runner_seq",
    "instance_id",
    "agent_run_id",
    "turn",
    "model",
    "api",
    "route_id",
)


class TraceStore:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._records: list[dict[str, Any]] = []
        if self.path.exists():
            # Recover summaries across proxy restarts. Corrupt/truncated lines
            # are ignored rather than preventing startup.
            with self.path.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    try:
                        item = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(item, dict):
                        self._records.append(item)

    def append(self, record: dict[str, Any]) -> None:
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            with self.path.open("a", encoding="utf-8", newline="\n") as fh:
                fh.write(line + "\n")
                fh.flush()
            self._records.append(record)

    def records(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._records)

    def summarize(self, filters: dict[str, str] | None = None) -> dict[str, Any]:
        filters = {k: str(v) for k, v in (filters or {}).items() if v is not None and v != ""}
        with self._lock:
            records = list(self._records)
        matched = []
        for rec in records:
            if all(str(rec.get(key)) == value for key, value in filters.items()):
                matched.append(rec)

        def summary_for(items: list[dict[str, Any]]) -> dict[str, Any]:
            metrics: dict[str, Any] = {}
            for field in SUMMARY_FIELDS:
                vals = [float(r[field]) for r in items if isinstance(r.get(field), (int, float))]
                if not vals:
                    continue
                p = percentile(vals, 0.5)
                p95 = percentile(vals, 0.95)
                p99 = percentile(vals, 0.99)
                metrics[field] = {
                    "count": len(vals),
                    "avg": round(sum(vals) / len(vals), 5),
                    "min": round(min(vals), 5),
                    "p50": round(p, 5) if p is not None else None,
                    "p90": round(percentile(vals, 0.9), 5),
                    "p95": round(p95, 5) if p95 is not None else None,
                    "p99": round(p99, 5) if p99 is not None else None,
                    "max": round(max(vals), 5),
                }
            tokens = {
                field: sum(int(r[field]) for r in items if isinstance(r.get(field), (int, float)))
                for field in TOKEN_FIELDS
            }
            errors = sum(1 for r in items if r.get("error_type"))
            return {
                "total_requests": len(items),
                "error_requests": errors,
                "error_rate": round(errors / len(items), 5) if items else None,
                "metrics": metrics,
                "tokens": tokens,
            }

        result = summary_for(matched)
        by_model: dict[str, Any] = {}
        models = sorted({str(r.get("model") or "unknown") for r in matched})
        for model in models:
            by_model[model] = summary_for([r for r in matched if str(r.get("model") or "unknown") == model])
        result["filters"] = filters
        result["by_model"] = by_model
        return result

