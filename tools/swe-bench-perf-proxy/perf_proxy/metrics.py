"""Dependency-free Prometheus text metrics for the performance proxy."""
from __future__ import annotations

import math
import threading
from collections import defaultdict

BUCKETS = (
    0.001,
    0.002,
    0.005,
    0.01,
    0.02,
    0.05,
    0.1,
    0.2,
    0.5,
    1.0,
    2.0,
    5.0,
    10.0,
    30.0,
    60.0,
    120.0,
    300.0,
    600.0,
    1200.0,
)


def _escape(value: object) -> str:
    return str(value).replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _labels(labels: dict[str, object]) -> str:
    if not labels:
        return ""
    return "{" + ",".join(f'{key}="{_escape(value)}"' for key, value in sorted(labels.items())) + "}"


class Histogram:
    def __init__(self) -> None:
        self.counts = [0 for _ in BUCKETS]
        self.total = 0
        self.sum = 0.0

    def observe(self, value: float) -> None:
        if value is None or not math.isfinite(value) or value < 0:
            return
        self.total += 1
        self.sum += value
        for i, bound in enumerate(BUCKETS):
            if value <= bound:
                self.counts[i] += 1


class MetricsRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._requests: dict[tuple, int] = defaultdict(int)
        self._errors: dict[tuple, int] = defaultdict(int)
        self._tokens: dict[tuple, int] = defaultdict(int)
        self._in_flight: dict[tuple, int] = defaultdict(int)
        self._hists: dict[tuple[str, tuple], Histogram] = {}

    def request_started(self, api: str) -> None:
        with self._lock:
            self._in_flight[(api,)] += 1

    def _hist(self, name: str, labels: tuple) -> Histogram:
        key = (name, labels)
        hist = self._hists.get(key)
        if hist is None:
            hist = Histogram()
            self._hists[key] = hist
        return hist

    def record(self, rec: dict) -> None:
        api = str(rec.get("api") or "other")
        model = str(rec.get("model") or "unknown")[:128]
        stream = "true" if rec.get("stream") else "false"
        status = str(rec.get("status") or 0)
        error_type = rec.get("error_type") or ""
        with self._lock:
            self._in_flight[(api,)] = max(0, self._in_flight.get((api,), 0) - 1)
            self._requests[(api, model, stream, status)] += 1
            if error_type:
                self._errors[(api, str(error_type))] += 1
            base = (api, model)
            for field, name in (
                ("ttft_ms", "swebench_llm_ttft_seconds"),
                ("ttft_visible_ms", "swebench_llm_ttft_visible_seconds"),
                ("ttft_reasoning_ms", "swebench_llm_ttft_reasoning_seconds"),
                ("tpot_ms", "swebench_llm_tpot_seconds"),
                ("e2e_ms", "swebench_llm_e2e_seconds"),
            ):
                value = rec.get(field)
                if value is not None:
                    self._hist(name, base).observe(float(value) / 1000.0)
            for gap in rec.get("inter_chunk_ms") or []:
                if isinstance(gap, (int, float)):
                    self._hist("swebench_llm_inter_chunk_seconds", base).observe(float(gap) / 1000.0)
            for kind in ("input", "output", "cached", "reasoning"):
                token_field = {
                    "input": "input_tokens",
                    "output": "output_tokens",
                    "cached": "cached_tokens",
                    "reasoning": "reasoning_tokens",
                }[kind]
                value = rec.get(token_field)
                if isinstance(value, (int, float)):
                    self._tokens[(api, model, kind)] += int(value)

    def render(self) -> str:
        lines: list[str] = []
        with self._lock:
            lines.append("# HELP swebench_llm_requests_total LLM API requests observed by the performance proxy.")
            lines.append("# TYPE swebench_llm_requests_total counter")
            for (api, model, stream, status), count in sorted(self._requests.items()):
                lines.append(
                    "swebench_llm_requests_total"
                    + _labels({"api": api, "model": model, "stream": stream, "status": status})
                    + f" {count}"
                )

            lines.append("# HELP swebench_llm_errors_total LLM API requests with an error classification.")
            lines.append("# TYPE swebench_llm_errors_total counter")
            for (api, error_type), count in sorted(self._errors.items()):
                lines.append(
                    "swebench_llm_errors_total" + _labels({"api": api, "error_type": error_type}) + f" {count}"
                )

            lines.append("# HELP swebench_llm_tokens_total Token counts reported by model API usage.")
            lines.append("# TYPE swebench_llm_tokens_total counter")
            for (api, model, kind), count in sorted(self._tokens.items()):
                lines.append(
                    "swebench_llm_tokens_total" + _labels({"api": api, "model": model, "kind": kind}) + f" {count}"
                )

            lines.append("# HELP swebench_llm_in_flight In-flight LLM API requests at the proxy.")
            lines.append("# TYPE swebench_llm_in_flight gauge")
            for (api,), count in sorted(self._in_flight.items()):
                lines.append("swebench_llm_in_flight" + _labels({"api": api}) + f" {count}")

            hist_help = {
                "swebench_llm_ttft_seconds": "Time to first token-bearing output chunk (any type).",
                "swebench_llm_ttft_visible_seconds": "Time to first visible content or tool-call output.",
                "swebench_llm_ttft_reasoning_seconds": "Time to first reasoning/thinking output.",
                "swebench_llm_tpot_seconds": "Time per output token, (e2e - ttft_any) / (output_tokens - 1).",
                "swebench_llm_e2e_seconds": "Full LLM request wall time at the proxy.",
                "swebench_llm_inter_chunk_seconds": "Gaps between consecutive token-bearing SSE events.",
            }
            for name in sorted(hist_help):
                lines.append(f"# HELP {name} {hist_help[name]}")
                lines.append(f"# TYPE {name} histogram")
                for (hname, labels), hist in sorted(self._hists.items(), key=lambda item: (item[0][0], item[0][1])):
                    if hname != name:
                        continue
                    api, model = labels
                    for bound, count in zip(BUCKETS, hist.counts):
                        lines.append(
                            f"{name}_bucket"
                            + _labels({"api": api, "model": model, "le": _format_bound(bound)})
                            + f" {count}"
                        )
                    lines.append(f"{name}_bucket" + _labels({"api": api, "model": model, "le": "+Inf"}) + f" {hist.total}")
                    lines.append(f"{name}_sum" + _labels({"api": api, "model": model}) + f" {hist.sum:.9f}")
                    lines.append(f"{name}_count" + _labels({"api": api, "model": model}) + f" {hist.total}")
        return "\n".join(lines) + "\n"


def _format_bound(value: float) -> str:
    return ("%g" % value)

