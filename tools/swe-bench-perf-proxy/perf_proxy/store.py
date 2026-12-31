"""Append-only per-request JSONL trace store and summary aggregation."""
from __future__ import annotations

import json
import threading
from datetime import datetime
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
    "prefill_tps",
    "inter_chunk_avg_ms",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "cached_tokens",
    "uncached_input_tokens",
    "cache_hit_rate",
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


def _parse_iso_ts(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        text = value[:-1] + "+00:00" if value.endswith("Z") else value
        return datetime.fromisoformat(text).timestamp()
    except ValueError:
        return None


def _weighted_hit_rate(items: list[dict[str, Any]]) -> tuple[int, int, int, float | None]:
    reported = 0
    total_input = 0
    total_cached = 0
    for rec in items:
        inp = rec.get("input_tokens")
        cached = rec.get("cached_tokens")
        if (
            isinstance(inp, (int, float))
            and not isinstance(inp, bool)
            and inp > 0
            and isinstance(cached, (int, float))
            and not isinstance(cached, bool)
        ):
            reported += 1
            total_input += int(inp)
            total_cached += int(cached)
    rate = round(max(0.0, min(1.0, total_cached / total_input)), 6) if total_input > 0 else None
    return reported, total_input, total_cached, rate


def _concurrency_stats(items: list[dict[str, Any]], tokens: dict[str, int]) -> dict[str, Any]:
    intervals: list[tuple[float, float]] = []
    for rec in items:
        start = _parse_iso_ts(rec.get("started_at"))
        end = _parse_iso_ts(rec.get("finished_at"))
        if start is not None and end is not None and end >= start:
            intervals.append((start, end))
    if not intervals:
        return {}
    wall_start = min(s for s, _ in intervals)
    wall_end = max(e for _, e in intervals)
    wall_seconds = max(0.0, wall_end - wall_start)
    events: list[tuple[float, int]] = []
    for start, end in intervals:
        events.append((start, 1))
        events.append((end, -1))
    # Process decrements before increments at the exact same timestamp.
    events.sort(key=lambda item: (item[0], item[1]))
    active = 0
    peak = 0
    for _, delta in events:
        active += delta
        if active > peak:
            peak = active
    total_busy = sum(end - start for start, end in intervals)
    stats: dict[str, Any] = {
        "wall_seconds": round(wall_seconds, 3),
        "peak": peak,
    }
    if wall_seconds > 0:
        stats["measured"] = round(total_busy / wall_seconds, 3)
        stats["qps"] = round(len(items) / wall_seconds, 4)
        inp = tokens.get("input_tokens", 0)
        out = tokens.get("output_tokens", 0)
        if inp > 0:
            stats["input_tps"] = round(inp / wall_seconds, 3)
        if out > 0:
            stats["output_tps"] = round(out / wall_seconds, 3)
        if inp + out > 0:
            stats["total_tps"] = round((inp + out) / wall_seconds, 3)
    return stats


def _turn_bucket_summary(items: list[dict[str, Any]]) -> dict[str, Any]:
    inp_vals = [float(r["input_tokens"]) for r in items if isinstance(r.get("input_tokens"), (int, float)) and not isinstance(r.get("input_tokens"), bool)]
    out_vals = [float(r["output_tokens"]) for r in items if isinstance(r.get("output_tokens"), (int, float)) and not isinstance(r.get("output_tokens"), bool)]
    ttfts = [float(r["ttft_ms"]) for r in items if isinstance(r.get("ttft_ms"), (int, float)) and not isinstance(r.get("ttft_ms"), bool)]
    tpots = [float(r["tpot_ms"]) for r in items if isinstance(r.get("tpot_ms"), (int, float)) and not isinstance(r.get("tpot_ms"), bool)]
    reported, total_in, total_cached, hit_rate = _weighted_hit_rate(items)
    ttft_p50 = percentile(ttfts, 0.5)
    tpot_p50 = percentile(tpots, 0.5)
    return {
        "requests": len(items),
        "avg_input_tokens": round(sum(inp_vals) / len(inp_vals), 2) if inp_vals else None,
        "avg_output_tokens": round(sum(out_vals) / len(out_vals), 2) if out_vals else None,
        "cache_reported_requests": reported,
        "total_input_tokens": total_in,
        "total_cached_tokens": total_cached,
        "weighted_hit_rate": hit_rate,
        "ttft_p50_ms": round(ttft_p50, 3) if ttft_p50 is not None else None,
        "tpot_p50_ms": round(tpot_p50, 3) if tpot_p50 is not None else None,
    }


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
                vals = [
                    float(r[field])
                    for r in items
                    if isinstance(r.get(field), (int, float)) and not isinstance(r.get(field), bool)
                ]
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
                field: sum(
                    int(r[field])
                    for r in items
                    if isinstance(r.get(field), (int, float)) and not isinstance(r.get(field), bool)
                )
                for field in TOKEN_FIELDS
            }
            errors = sum(1 for r in items if r.get("error_type"))
            reported, cache_in, cache_hits, weighted_rate = _weighted_hit_rate(items)
            cache: dict[str, Any] = {
                "reported_requests": reported,
                "total_input_tokens": cache_in,
                "total_cached_tokens": cache_hits,
                "weighted_hit_rate": weighted_rate,
            }
            by_turn_buckets: dict[int, list[dict[str, Any]]] = {}
            for rec in items:
                raw_turn = rec.get("turn")
                try:
                    t = int(str(raw_turn))
                except (TypeError, ValueError):
                    continue
                if t >= 1:
                    by_turn_buckets.setdefault(t, []).append(rec)
            by_turn: dict[str, Any] = {}
            if by_turn_buckets:
                for t in sorted(by_turn_buckets):
                    by_turn[str(t)] = _turn_bucket_summary(by_turn_buckets[t])
                first_items = by_turn_buckets.get(1, [])
                follow_items = [rec for t, recs in by_turn_buckets.items() if t > 1 for rec in recs]
                if first_items:
                    cache["first_turn"] = _turn_bucket_summary(first_items)
                if follow_items:
                    cache["followup_turns"] = _turn_bucket_summary(follow_items)
            out: dict[str, Any] = {
                "total_requests": len(items),
                "error_requests": errors,
                "error_rate": round(errors / len(items), 5) if items else None,
                "metrics": metrics,
                "tokens": tokens,
                "cache": cache,
                "concurrency": _concurrency_stats(items, tokens),
            }
            if by_turn:
                out["by_turn"] = by_turn
            return out

        result = summary_for(matched)
        by_model: dict[str, Any] = {}
        models = sorted({str(r.get("model") or "unknown") for r in matched})
        for model in models:
            by_model[model] = summary_for([r for r in matched if str(r.get("model") or "unknown") == model])
        result["filters"] = filters
        result["by_model"] = by_model
        return result

