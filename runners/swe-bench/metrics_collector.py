"""Server-side /metrics prefix-cache & storage hit-rate collector for swe-bench.

Mirrors the metric scraping and backend auto-detection semantics of
``aisbench-prefix`` (vLLM, SGLang counters/gauge, UCM connector & tiered layers,
MemCache MetaService, Mooncake Store master) using Python stdlib only.

When ``metrics_info`` is omitted, automatically derives ``<scheme>://<host[:port]>/metrics``
from ``AG_SERVED_URL``. Scraping failures are non-fatal and never fail the Runner.
"""
from __future__ import annotations

import math
import re
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urlsplit, urlunsplit

DEFAULT_METRICS_PATH = "/metrics"

VLLM_QUERY_NAMES = ("vllm:prefix_cache_queries_total", "prefix_cache_queries_total")
VLLM_HIT_NAMES = ("vllm:prefix_cache_hits_total", "prefix_cache_hits_total")
VLLM_EXTERNAL_QUERY_NAMES = (
    "vllm:external_prefix_cache_queries_total",
    "external_prefix_cache_queries_total",
)
VLLM_EXTERNAL_HIT_NAMES = (
    "vllm:external_prefix_cache_hits_total",
    "external_prefix_cache_hits_total",
)

SGLANG_PROMPT_NAMES = ("sglang:prompt_tokens_total",)
SGLANG_CACHED_NAMES = ("sglang:cached_tokens_total",)
SGLANG_GAUGE_NAMES = ("sglang:cache_hit_rate",)

UCM_QUERY_TOKEN_NAMES = ("ucm:total_prefix_query_tokens_total", "total_prefix_query_tokens_total")
UCM_GPU_HBM_HIT_TOKEN_NAMES = ("ucm:gpu_hbm_hit_tokens_total", "gpu_hbm_hit_tokens_total")
UCM_HIT_TOKEN_NAMES = ("ucm:ucm_hit_tokens_total", "ucm_hit_tokens_total")
UCM_CACHE_LOAD_SHARDS_NAMES = ("ucm:cache_load_shards_total", "cache_load_shards_total")
UCM_CACHE_LOAD_WAIT_SHARDS_NAMES = ("ucm:cache_load_wait_shards_total", "cache_load_wait_shards_total")
UCM_YUANRONG_METRICS = {
    "load_success_shards": (
        "ucm:yuanrong_load_success_shards_total",
        "yuanrong_load_success_shards_total",
    ),
    "lookup_miss_posix_load_success_shards": (
        "ucm:yuanrong_lookup_miss_posix_load_success_shards_total",
        "yuanrong_lookup_miss_posix_load_success_shards_total",
    ),
    "load_fallback_posix_load_success_shards": (
        "ucm:yuanrong_load_fallback_posix_load_success_shards_total",
        "yuanrong_load_fallback_posix_load_success_shards_total",
    ),
    "local_dram_load_hits": (
        "ucm:yuanrong_local_dram_load_hits_total",
        "yuanrong_local_dram_load_hits_total",
    ),
    "remote_load_hits": (
        "ucm:yuanrong_remote_load_hits_total",
        "yuanrong_remote_load_hits_total",
    ),
    "local_ssd_load_hits": (
        "ucm:yuanrong_local_ssd_load_hits_total",
        "yuanrong_local_ssd_load_hits_total",
    ),
}
_UCM_CONNECTOR_KEYS = (
    ("prefix_query_tokens", UCM_QUERY_TOKEN_NAMES),
    ("gpu_hbm_hit_tokens", UCM_GPU_HBM_HIT_TOKEN_NAMES),
    ("ucm_hit_tokens", UCM_HIT_TOKEN_NAMES),
)

MEMCACHE_REQUEST_NAMES = ("memcache_get_requests_total", "memcache_get_requests")
MEMCACHE_DRAM_HIT_NAMES = ("memcache_get_hits_dram_total", "memcache_get_hits_dram")
MEMCACHE_SSD_HIT_NAMES = ("memcache_get_hits_ssd_total", "memcache_get_hits_ssd")

MOONCAKE_TOTAL_GET_NAMES = ("total_get_nums_", "total_get_nums", "total_get_nums_total")
MOONCAKE_MEMORY_HIT_NAMES = ("mem_cache_hit_nums_", "mem_cache_hit_nums", "mem_cache_hit_nums_total")
MOONCAKE_SSD_HIT_NAMES = ("file_cache_hit_nums_", "file_cache_hit_nums", "file_cache_hit_nums_total")

_STORE_FIELDS = {
    "memcache": {"requests": "get_requests", "memory": "dram_hits", "ssd": "ssd_hits"},
    "mooncake": {"requests": "total_get", "memory": "memory_hits", "ssd": "ssd_hits"},
}

_METRIC_NAME_RE = re.compile(r"[A-Za-z_:][A-Za-z0-9_:]*")
_LABEL_RE = re.compile(r'([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:\\.|[^"\\])*)"')


def normalize_metrics_endpoint(spec: Any) -> str:
    text = str(spec or "").strip()
    if not text:
        raise ValueError("metrics 端点不能为空")
    if "://" not in text:
        text = "http://" + text
    parts = urlsplit(text)
    if parts.scheme not in ("http", "https"):
        raise ValueError(f"metrics 端点只支持 http/https：{spec!r}")
    if not parts.netloc:
        raise ValueError(f"metrics 端点缺少 host：{spec!r}")
    if parts.username is not None or parts.password is not None:
        raise ValueError("metrics 端点不支持带凭据（user:pass@host）")
    path = parts.path or DEFAULT_METRICS_PATH
    if path == "/":
        path = DEFAULT_METRICS_PATH
    return urlunsplit((parts.scheme, parts.netloc, path, parts.query, ""))


def default_endpoint_from_served_url(served_url: str) -> list[str]:
    text = str(served_url or "").strip()
    if not text:
        return []
    parts = urlsplit(text)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return []
    return [urlunsplit((parts.scheme, parts.netloc, DEFAULT_METRICS_PATH, "", ""))]


def resolve_metrics_endpoints(metrics_info: list[str] | None, served_url: str) -> tuple[list[str], str]:
    if metrics_info:
        normalized = list(dict.fromkeys(normalize_metrics_endpoint(x) for x in metrics_info))
        return normalized, "metrics_info"
    return default_endpoint_from_served_url(served_url), "auto_served_url"


def endpoint_label(spec: str, with_path: bool = False) -> str:
    parts = urlsplit(normalize_metrics_endpoint(spec))
    return parts.netloc + (parts.path if with_path else "")


def fetch_metrics(spec: str, timeout: float = 15.0) -> str:
    url = normalize_metrics_endpoint(spec)
    req = urllib.request.Request(url, method="GET", headers={"Accept": "text/plain; version=0.0.4, */*"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _decode_label_value(value: str) -> str:
    return value.replace("\\\\", "\\").replace('\\"', '"').replace("\\n", "\n")


def parse_prometheus_text(text: str) -> tuple[dict[str, list[tuple[dict[str, str], float]]], set[str]]:
    samples: dict[str, list[tuple[dict[str, str], float]]] = {}
    families: set[str] = set()
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            match = re.match(r"^#\s+(?:HELP|TYPE)\s+([A-Za-z_:][A-Za-z0-9_:]*)", line)
            if match:
                families.add(match.group(1))
            continue
        match = _METRIC_NAME_RE.match(line)
        if not match:
            continue
        name = match.group(0)
        idx = match.end()
        size = len(line)
        while idx < size and line[idx] in " \t":
            idx += 1
        labels: dict[str, str] = {}
        if idx < size and line[idx] == "{":
            idx += 1
            start = idx
            in_quote = False
            escaped = False
            while idx < size:
                ch = line[idx]
                if in_quote:
                    if escaped:
                        escaped = False
                    elif ch == "\\":
                        escaped = True
                    elif ch == '"':
                        in_quote = False
                else:
                    if ch == '"':
                        in_quote = True
                    elif ch == "}":
                        break
                idx += 1
            if idx >= size:
                continue
            for key, val in _LABEL_RE.findall(line[start:idx]):
                labels[key] = _decode_label_value(val)
            idx += 1
        fields = line[idx:].split()
        if not fields:
            continue
        try:
            value = float(fields[0])
        except ValueError:
            continue
        samples.setdefault(name, []).append((labels, value))
        families.add(name)
    return samples, families


def _has_family(samples: dict[str, Any], families: set[str], names: tuple[str, ...]) -> bool:
    return any(n in families or n in samples for n in names)


def _sum_metric(samples: dict[str, list[tuple[dict[str, str], float]]], names: tuple[str, ...]) -> tuple[float, bool]:
    total = 0.0
    found = False
    for name in names:
        for _labels, value in samples.get(name, []):
            if math.isfinite(value):
                total += value
                found = True
    return total, found


def _sum_metric_or_none(samples: dict[str, list[tuple[dict[str, str], float]]], names: tuple[str, ...]) -> float | None:
    total, found = _sum_metric(samples, names)
    return total if found else None


def _sum_metric_first(
    samples: dict[str, list[tuple[dict[str, str], float]]],
    names: tuple[str, ...],
    prefer_without_label: str | None = None,
) -> float | None:
    for name in names:
        rows = samples.get(name) or []
        if not rows:
            continue
        if prefer_without_label:
            agg = [(labels, val) for labels, val in rows if prefer_without_label not in labels]
            if agg:
                rows = agg
        total = 0.0
        found = False
        for _labels, val in rows:
            if math.isfinite(val):
                total += val
                found = True
        if found:
            return total
    return None


def _mean_gauge(samples: dict[str, list[tuple[dict[str, str], float]]], names: tuple[str, ...]) -> float | None:
    vals = [v for n in names for _l, v in samples.get(n, []) if math.isfinite(v)]
    return (sum(vals) / len(vals)) if vals else None


def collect_snapshot(spec: str, timeout: float = 15.0) -> dict[str, Any]:
    snap: dict[str, Any] = {
        "endpoint": spec,
        "backend": "unknown",
        "query_tokens": None,
        "hit_tokens": None,
        "external_query_tokens": None,
        "external_hit_tokens": None,
        "gauge_rate": None,
        "ucm": {
            "prefix_query_tokens": None,
            "gpu_hbm_hit_tokens": None,
            "ucm_hit_tokens": None,
            "cache_load_shards": None,
            "cache_load_wait_shards": None,
            "yuanrong": None,
        },
        "stores": None,
        "error": "",
    }
    try:
        text = fetch_metrics(spec, timeout=timeout)
    except Exception as exc:  # noqa: BLE001
        snap["error"] = str(exc)
        return snap

    samples, families = parse_prometheus_text(text)
    has_vllm = _has_family(samples, families, VLLM_QUERY_NAMES) and _has_family(samples, families, VLLM_HIT_NAMES)
    has_sglang = _has_family(samples, families, SGLANG_PROMPT_NAMES) and _has_family(samples, families, SGLANG_CACHED_NAMES)
    has_sglang_gauge = _has_family(samples, families, SGLANG_GAUGE_NAMES)

    ucm = snap["ucm"]
    for key, names in _UCM_CONNECTOR_KEYS:
        ucm[key] = _sum_metric_or_none(samples, names)
    ucm["cache_load_shards"] = _sum_metric_or_none(samples, UCM_CACHE_LOAD_SHARDS_NAMES)
    ucm["cache_load_wait_shards"] = _sum_metric_or_none(samples, UCM_CACHE_LOAD_WAIT_SHARDS_NAMES)
    yr = {key: _sum_metric_or_none(samples, names) for key, names in UCM_YUANRONG_METRICS.items()}
    if all(v is not None for v in yr.values()):
        ucm["yuanrong"] = yr

    snap["stores"] = {
        "memcache": {
            "get_requests": _sum_metric_first(samples, MEMCACHE_REQUEST_NAMES, prefer_without_label="rank"),
            "dram_hits": _sum_metric_first(samples, MEMCACHE_DRAM_HIT_NAMES, prefer_without_label="rank"),
            "ssd_hits": _sum_metric_first(samples, MEMCACHE_SSD_HIT_NAMES, prefer_without_label="rank"),
        },
        "mooncake": {
            "total_get": _sum_metric_first(samples, MOONCAKE_TOTAL_GET_NAMES),
            "memory_hits": _sum_metric_first(samples, MOONCAKE_MEMORY_HIT_NAMES),
            "ssd_hits": _sum_metric_first(samples, MOONCAKE_SSD_HIT_NAMES),
        },
    }

    if has_vllm:
        snap["backend"] = "vllm"
        q, _ = _sum_metric(samples, VLLM_QUERY_NAMES)
        h, _ = _sum_metric(samples, VLLM_HIT_NAMES)
        snap["query_tokens"] = q
        snap["hit_tokens"] = h
        snap["external_query_tokens"] = _sum_metric_or_none(samples, VLLM_EXTERNAL_QUERY_NAMES)
        snap["external_hit_tokens"] = _sum_metric_or_none(samples, VLLM_EXTERNAL_HIT_NAMES)
    elif has_sglang:
        snap["backend"] = "sglang"
        q, _ = _sum_metric(samples, SGLANG_PROMPT_NAMES)
        h, _ = _sum_metric(samples, SGLANG_CACHED_NAMES)
        snap["query_tokens"] = q
        snap["hit_tokens"] = h
    elif has_sglang_gauge:
        snap["backend"] = "sglang_gauge"
        snap["gauge_rate"] = _mean_gauge(samples, SGLANG_GAUGE_NAMES)

    return snap


def _counter_delta(before: Any, after: Any) -> float | None:
    if after is None:
        return None
    try:
        a = float(after)
        b = 0.0 if before is None else float(before)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(a) or not math.isfinite(b) or a < b:
        return None
    return a - b


def _ratio(num: float | None, den: float | None) -> float | None:
    if num is None or den is None or den <= 0:
        return None
    return round(max(0.0, min(1.0, num / den)), 6)


def compute_diff(
    before_snaps: dict[str, dict[str, Any]],
    after_snaps: dict[str, dict[str, Any]],
    *,
    source: str = "auto_served_url",
) -> dict[str, Any]:
    endpoints = list(after_snaps.keys())
    netlocs = [urlsplit(normalize_metrics_endpoint(ep)).netloc for ep in endpoints]
    need_path = len(netlocs) != len(set(netlocs))

    ep_rows: list[dict[str, Any]] = []
    tot_q = 0.0
    tot_h = 0.0
    has_q = False
    tot_ext_q = 0.0
    tot_ext_h = 0.0
    has_ext_q = False
    gauge_rates: list[float] = []
    backends: set[str] = set()

    # UCM accumulators
    ucm_conn = {"prefix_query_tokens": 0.0, "gpu_hbm_hit_tokens": 0.0, "ucm_hit_tokens": 0.0}
    has_ucm_conn = False
    ucm_shards = {"load_shards": 0.0, "wait_shards": 0.0}
    has_ucm_shards = False
    ucm_yr = {k: 0.0 for k in UCM_YUANRONG_METRICS}
    has_ucm_yr = False

    # Store accumulators
    store_totals: dict[str, dict[str, float]] = {s: {} for s in _STORE_FIELDS}

    for ep in endpoints:
        b = before_snaps.get(ep) or {}
        a = after_snaps.get(ep) or {}
        label = endpoint_label(ep, with_path=need_path)
        backend = str(a.get("backend") or b.get("backend") or "unknown")
        if backend != "unknown":
            backends.add(backend)
        row: dict[str, Any] = {
            "endpoint": label,
            "url": ep,
            "backend": backend,
            "error": a.get("error") or b.get("error") or "",
            "query_tokens": None,
            "hit_tokens": None,
            "hbm_hit_rate": None,
            "external_query_tokens": None,
            "external_hit_tokens": None,
            "external_hit_rate": None,
        }
        if not row["error"]:
            if backend in {"vllm", "sglang"}:
                dq = _counter_delta(b.get("query_tokens"), a.get("query_tokens"))
                dh = _counter_delta(b.get("hit_tokens"), a.get("hit_tokens"))
                if dq is not None and dh is not None:
                    row["query_tokens"] = dq
                    row["hit_tokens"] = dh
                    row["hbm_hit_rate"] = _ratio(dh, dq)
                    tot_q += dq
                    tot_h += dh
                    has_q = True
                if backend == "vllm":
                    deq = _counter_delta(b.get("external_query_tokens"), a.get("external_query_tokens"))
                    deh = _counter_delta(b.get("external_hit_tokens"), a.get("external_hit_tokens"))
                    if deq is not None and deh is not None:
                        row["external_query_tokens"] = deq
                        row["external_hit_tokens"] = deh
                        row["external_hit_rate"] = _ratio(deh, deq)
                        tot_ext_q += deq
                        tot_ext_h += deh
                        has_ext_q = True
            elif backend == "sglang_gauge":
                gr = a.get("gauge_rate")
                if isinstance(gr, (int, float)) and math.isfinite(gr):
                    row["hbm_hit_rate"] = round(max(0.0, min(1.0, float(gr))), 6)
                    gauge_rates.append(row["hbm_hit_rate"])

            # UCM deltas
            b_ucm = b.get("ucm") if isinstance(b.get("ucm"), dict) else {}
            a_ucm = a.get("ucm") if isinstance(a.get("ucm"), dict) else {}
            c_deltas = {k: _counter_delta(b_ucm.get(k), a_ucm.get(k)) for k, _ in _UCM_CONNECTOR_KEYS}
            if all(v is not None for v in c_deltas.values()):
                has_ucm_conn = True
                for k, v in c_deltas.items():
                    ucm_conn[k] += float(v)
            s_load = _counter_delta(b_ucm.get("cache_load_shards"), a_ucm.get("cache_load_shards"))
            s_wait = _counter_delta(b_ucm.get("cache_load_wait_shards"), a_ucm.get("cache_load_wait_shards"))
            if s_load is not None and s_wait is not None:
                has_ucm_shards = True
                ucm_shards["load_shards"] += s_load
                ucm_shards["wait_shards"] += s_wait
            a_yr = a_ucm.get("yuanrong")
            if isinstance(a_yr, dict):
                b_yr = b_ucm.get("yuanrong") if isinstance(b_ucm.get("yuanrong"), dict) else {}
                yr_d = {k: _counter_delta(b_yr.get(k), a_yr.get(k)) for k in UCM_YUANRONG_METRICS}
                if all(v is not None for v in yr_d.values()):
                    has_ucm_yr = True
                    for k, v in yr_d.items():
                        ucm_yr[k] += float(v)

            # Store deltas
            b_st = b.get("stores")
            a_st = a.get("stores")
            if isinstance(b_st, dict) and isinstance(a_st, dict):
                for store_name, fields in _STORE_FIELDS.items():
                    as_map = a_st.get(store_name)
                    bs_map = b_st.get(store_name) if isinstance(b_st.get(store_name), dict) else {}
                    if not isinstance(as_map, dict):
                        continue
                    for fk in fields.values():
                        dv = _counter_delta(bs_map.get(fk), as_map.get(fk))
                        if dv is not None:
                            store_totals[store_name][fk] = store_totals[store_name].get(fk, 0.0) + dv

        ep_rows.append(row)

    hbm_rate = _ratio(tot_h, tot_q) if has_q else (round(sum(gauge_rates) / len(gauge_rates), 6) if gauge_rates else None)
    ext_rate = _ratio(tot_ext_h, tot_ext_q) if has_ext_q else None

    ucm_summary: dict[str, Any] = {}
    if has_ucm_conn and ucm_conn["prefix_query_tokens"] > 0:
        q_tok = ucm_conn["prefix_query_tokens"]
        h_tok = ucm_conn["gpu_hbm_hit_tokens"]
        u_tok = ucm_conn["ucm_hit_tokens"]
        m_tok = max(q_tok - h_tok - u_tok, 0.0)
        ucm_summary["ucm_hbm"] = _ratio(h_tok, q_tok)
        ucm_summary["ucm"] = _ratio(u_tok, q_tok)
        ucm_summary["miss"] = _ratio(m_tok, q_tok)

    if hbm_rate is not None and ext_rate is not None:
        ext_eff = ext_rate * (1.0 - hbm_rate)
        if has_ucm_shards or has_ucm_yr:
            ucm_summary["total"] = round(max(0.0, min(1.0, hbm_rate + ext_eff)), 6)
            if has_ucm_yr:
                yr_total = (
                    ucm_yr["load_success_shards"]
                    + ucm_yr["lookup_miss_posix_load_success_shards"]
                    + ucm_yr["load_fallback_posix_load_success_shards"]
                )
                if yr_total > 0:
                    posix_share = (
                        ucm_yr["lookup_miss_posix_load_success_shards"]
                        + ucm_yr["load_fallback_posix_load_success_shards"]
                    ) / yr_total
                    yr_share = ucm_yr["load_success_shards"] / yr_total
                    ucm_summary["posix"] = round(ext_eff * posix_share, 6)
                    yr_hits_sum = (
                        ucm_yr["local_dram_load_hits"] + ucm_yr["remote_load_hits"] + ucm_yr["local_ssd_load_hits"]
                    )
                    if yr_hits_sum > 0:
                        dram_share = (ucm_yr["local_dram_load_hits"] + ucm_yr["remote_load_hits"]) / yr_hits_sum
                        ssd_share = ucm_yr["local_ssd_load_hits"] / yr_hits_sum
                        ucm_summary["yuanrong_dram"] = round(ext_eff * yr_share * dram_share, 6)
                        ucm_summary["yuanrong_ssd"] = round(ext_eff * yr_share * ssd_share, 6)
            elif has_ucm_shards and ucm_shards["load_shards"] > 0:
                load_s = ucm_shards["load_shards"]
                wait_s = min(ucm_shards["wait_shards"], load_s)
                ucm_summary["cache"] = round(ext_eff * (load_s - wait_s) / load_s, 6)
                ucm_summary["posix"] = round(ext_eff * wait_s / load_s, 6)

    store_rows: list[dict[str, Any]] = []
    for store_name, fields in _STORE_FIELDS.items():
        vals = store_totals.get(store_name) or {}
        reqs = vals.get(fields["requests"])
        if reqs is None:
            continue
        mem = vals.get(fields["memory"])
        ssd = vals.get(fields["ssd"])
        if mem is not None:
            store_rows.append({"store": store_name, "tier": "memory", "hits": mem, "queries": reqs, "hit_rate": _ratio(mem, reqs)})
        if ssd is not None:
            store_rows.append({"store": store_name, "tier": "ssd", "hits": ssd, "queries": reqs, "hit_rate": _ratio(ssd, reqs)})
        if mem is not None and ssd is not None:
            total_hits = mem + ssd
            store_rows.append({"store": store_name, "tier": "total", "hits": total_hits, "queries": reqs, "hit_rate": _ratio(total_hits, reqs)})
            store_rows.append({"store": store_name, "tier": "miss", "hits": max(reqs - total_hits, 0.0), "queries": reqs, "hit_rate": _ratio(max(reqs - total_hits, 0.0), reqs)})

    overall = {
        "backend": ",".join(sorted(backends)) if backends else "unknown",
        "hbm_hit_rate": hbm_rate,
        "external_hit_rate": ext_rate,
        "query_tokens": tot_q if has_q else None,
        "hit_tokens": tot_h if has_q else None,
        "external_query_tokens": tot_ext_q if has_ext_q else None,
        "external_hit_tokens": tot_ext_h if has_ext_q else None,
    }
    return {
        "source": source,
        "endpoints": ep_rows,
        "overall": overall,
        "ucm": ucm_summary,
        "stores": store_rows,
    }


class MetricsCollector:
    """Before/after Prometheus snapshot collector for SWE-bench rollout."""

    def __init__(self, endpoints: list[str], *, source: str = "auto_served_url", timeout: float = 15.0) -> None:
        self.endpoints = list(endpoints)
        self.source = source
        self.timeout = timeout
        self._before: dict[str, dict[str, Any]] = {}
        self._after: dict[str, dict[str, Any]] = {}

    def snapshot_before(self) -> dict[str, dict[str, Any]]:
        self._before = {ep: collect_snapshot(ep, timeout=self.timeout) for ep in self.endpoints}
        return self._before

    def snapshot_after(self) -> dict[str, dict[str, Any]]:
        self._after = {ep: collect_snapshot(ep, timeout=self.timeout) for ep in self.endpoints}
        return self._after

    def summary(self) -> dict[str, Any]:
        return compute_diff(self._before, self._after, source=self.source)


def build_server_cache_metrics(cache_summary: dict[str, Any] | None, model_name: str) -> list[dict[str, Any]]:
    """Convert server-side /metrics diff into Argus result.json metrics."""
    if not isinstance(cache_summary, dict):
        return []
    metrics: list[dict[str, Any]] = []
    overall = cache_summary.get("overall") if isinstance(cache_summary.get("overall"), dict) else {}
    base_labels = {"model": model_name, "source": "server_metrics"}

    if isinstance(overall.get("hbm_hit_rate"), (int, float)):
        metrics.append({
            "name": "hit_rate",
            "value": float(overall["hbm_hit_rate"]),
            "unit": "ratio",
            "statistic": "mean",
            "labels": {**base_labels, "scope": "hbm"},
        })
    if isinstance(overall.get("external_hit_rate"), (int, float)):
        metrics.append({
            "name": "hit_rate",
            "value": float(overall["external_hit_rate"]),
            "unit": "ratio",
            "statistic": "mean",
            "labels": {**base_labels, "scope": "external"},
        })

    ucm = cache_summary.get("ucm") if isinstance(cache_summary.get("ucm"), dict) else {}
    for scope in ("ucm_hbm", "ucm", "miss", "total", "cache", "posix", "yuanrong_dram", "yuanrong_ssd"):
        val = ucm.get(scope)
        if isinstance(val, (int, float)):
            metrics.append({
                "name": "hit_rate",
                "value": float(val),
                "unit": "ratio",
                "statistic": "mean",
                "labels": {**base_labels, "scope": scope},
            })

    endpoints = cache_summary.get("endpoints") if isinstance(cache_summary.get("endpoints"), list) else []
    if len(endpoints) > 1:
        for ep in endpoints:
            if not isinstance(ep, dict):
                continue
            ep_label = str(ep.get("endpoint") or "")
            if not ep_label:
                continue
            if isinstance(ep.get("hbm_hit_rate"), (int, float)):
                metrics.append({
                    "name": "hit_rate",
                    "value": float(ep["hbm_hit_rate"]),
                    "unit": "ratio",
                    "statistic": "mean",
                    "labels": {**base_labels, "scope": "hbm", "endpoint": ep_label},
                })
            if isinstance(ep.get("external_hit_rate"), (int, float)):
                metrics.append({
                    "name": "hit_rate",
                    "value": float(ep["external_hit_rate"]),
                    "unit": "ratio",
                    "statistic": "mean",
                    "labels": {**base_labels, "scope": "external", "endpoint": ep_label},
                })

    stores = cache_summary.get("stores") if isinstance(cache_summary.get("stores"), list) else []
    for row in stores:
        if not isinstance(row, dict) or not isinstance(row.get("hit_rate"), (int, float)):
            continue
        metrics.append({
            "name": "store_hit_rate",
            "value": float(row["hit_rate"]),
            "unit": "ratio",
            "statistic": "mean",
            "labels": {**base_labels, "store": str(row.get("store") or ""), "tier": str(row.get("tier") or "")},
        })
    return metrics
