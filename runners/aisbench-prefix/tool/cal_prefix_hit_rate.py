import logging
import math
import re
import requests
from urllib.parse import urlsplit, urlunsplit

logging.getLogger().setLevel(logging.INFO)

DEFAULT_METRICS_PATH = "/metrics"

# vLLM 前缀缓存计数器（旧版本可能不带 vllm: 前缀）
VLLM_QUERY_NAMES = ("vllm:prefix_cache_queries_total",
                    "prefix_cache_queries_total")
VLLM_HIT_NAMES = ("vllm:prefix_cache_hits_total",
                  "prefix_cache_hits_total")
VLLM_EXTERNAL_QUERY_NAMES = (
    "vllm:external_prefix_cache_queries_total",
    "external_prefix_cache_queries_total",
)
VLLM_EXTERNAL_HIT_NAMES = (
    "vllm:external_prefix_cache_hits_total",
    "external_prefix_cache_hits_total",
)

# SGLang：
#   * 新版本用累计计数器 sglang:prompt_tokens_total / sglang:cached_tokens_total
#     （cached_tokens_total 带 cache_source 标签，求和即可）；
#   * 老版本只有 gauge sglang:cache_hit_rate（最近一次 prefill 批次的命中率）。
SGLANG_PROMPT_NAMES = ("sglang:prompt_tokens_total",)
SGLANG_CACHED_NAMES = ("sglang:cached_tokens_total",)
SGLANG_GAUGE_NAMES = ("sglang:cache_hit_rate",)

# UCM（Unified Cache Manager）与 vLLM 导出的 vllm:* 指标在同一个 /metrics 端口。
# 口径见 UCM Metrics Reference §2.1 Hit Rate 与 Grafana vllm dashboard：
#   * Connector 查询 token 构成：
#       gpu_hbm_hit_tokens / total_prefix_query_tokens
#       ucm_hit_tokens     / total_prefix_query_tokens（分母包含 HBM 已覆盖 token）
#       miss               = total - gpu_hbm - ucm（clamp 到 0）
#   * 分层命中率（KV Cache Hit Rate Breakdown）：
#       hbm    = vllm:prefix_cache_hits_total / vllm:prefix_cache_queries_total
#       ext    = vllm:external_prefix_cache_hits_total / external_queries_total
#       total  = hbm + ext * (1 - hbm)
#       cache  = ext * (1 - hbm) * (cache_load_shards - cache_load_wait_shards) / cache_load_shards
#       posix  = ext * (1 - hbm) * cache_load_wait_shards / cache_load_shards
#                （YuanRong 计数器存在时按 YuanRong 的 Posix 回退分片占比）
#       yuanrong_dram/ssd = ext * (1 - hbm) * yuanrong 来源占比 * DRAM/SSD 占比
# 指标名默认带 ucm: 前缀，同时兼容不带前缀的注册名（与 vLLM 计数器的写法一致）。
UCM_QUERY_TOKEN_NAMES = (
    "ucm:total_prefix_query_tokens_total",
    "total_prefix_query_tokens_total",
)
UCM_GPU_HBM_HIT_TOKEN_NAMES = (
    "ucm:gpu_hbm_hit_tokens_total",
    "gpu_hbm_hit_tokens_total",
)
UCM_HIT_TOKEN_NAMES = (
    "ucm:ucm_hit_tokens_total",
    "ucm_hit_tokens_total",
)
UCM_CACHE_LOAD_SHARDS_NAMES = (
    "ucm:cache_load_shards_total",
    "cache_load_shards_total",
)
UCM_CACHE_LOAD_WAIT_SHARDS_NAMES = (
    "ucm:cache_load_wait_shards_total",
    "cache_load_wait_shards_total",
)
# YuanRong 分层拆分需要这 6 个计数器齐全；缺任何一个都不估算（缺失 ≠ 0）。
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

# MemCache MetaService /metrics（客户端周期上报的带宽/UBS 指标之外，缓存命中的
# get_hits_dram/ssd 是 Meta 端被动统计的 key 级计数器；见 MemCache RESTful API §5）。
# 分层口径：命中 key 数 / Get 请求次数（get_requests 含 BatchGet 子项，按 key 计）。
# 注意：DRAM 指标定义是 HBM/DRAM 内存层（"Get hits served from DRAM" 文案较窄）。
MEMCACHE_REQUEST_NAMES = ("memcache_get_requests_total", "memcache_get_requests")
MEMCACHE_DRAM_HIT_NAMES = ("memcache_get_hits_dram_total", "memcache_get_hits_dram")
MEMCACHE_SSD_HIT_NAMES = ("memcache_get_hits_ssd_total", "memcache_get_hits_ssd")

# Mooncake Store master /metrics（若 client HTTP 端点也导出这些计数器，同样会被自动识别）：
#   mem_cache_hit_nums_  = GetReplicaList 由内存池直接提供的结果数
#   file_cache_hit_nums_ = GetReplicaList 由 SSD cache 提供的结果数
#   total_get_nums_      = GetReplicaList 调用数（Batch 按 key 逐项计）
# 上游源码注释明确这些是 Store 观测的缓存复用指标，不是请求/token 级端到端命中率。
# 名称里的尾下划线是 Mooncake 实际导出名（Grafana dashboard 也按此查询），同时兼容
# 去掉尾下划线 / 加 _total 的后续版本命名。
MOONCAKE_TOTAL_GET_NAMES = (
    "total_get_nums_", "total_get_nums", "total_get_nums_total",
)
MOONCAKE_MEMORY_HIT_NAMES = (
    "mem_cache_hit_nums_", "mem_cache_hit_nums", "mem_cache_hit_nums_total",
)
MOONCAKE_SSD_HIT_NAMES = (
    "file_cache_hit_nums_", "file_cache_hit_nums", "file_cache_hit_nums_total",
)

_METRIC_NAME_RE = re.compile(r"[A-Za-z_:][A-Za-z0-9_:]*")
_LABEL_RE = re.compile(r'([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:\\.|[^"\\])*)"')


def normalize_metrics_endpoint(spec):
    """把 metrics 端点归一成完整 URL（PD 分离时每行一个 P 节点）。

    允许三种写法：
      * ``http://10.3.4.1:8090/metrics``  —— 完整 URL（路径/查询串按给的原样用）
      * ``10.3.4.1:8090``                 —— host:port（补 ``http://`` 与 ``/metrics``）
      * ``10.3.4.1:8090/custom/metrics``  —— host:port + 自定义路径

    为什么不让调用方自己拼：上游只认 ``POD_INFO = ["ip:port"]`` 并固定拼 ``/metrics``，
    PD 分离/多连接器场景下 metrics 端口与路径都可能不是 8000/metrics。
    """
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
        # §12.4：凭据只走环境变量，不能进参数文件/日志/产物。本 Runner 也没有给
        # metrics 端点做鉴权的参数——能塞凭据的地方就这一个 URL，所以直接拒。
        raise ValueError("metrics 端点不支持带凭据（user:pass@host）；"
                         "需要鉴权的端点暂不支持，请不要把凭据写进 URL")
    path = parts.path or DEFAULT_METRICS_PATH
    if path == "/":
        path = DEFAULT_METRICS_PATH
    return urlunsplit((parts.scheme, parts.netloc, path, parts.query, ""))


def endpoint_label(spec, with_path=False):
    """端点标签：``host:port``（同名不同路径时 with_path=True 带上路径）。"""
    parts = urlsplit(normalize_metrics_endpoint(spec))
    return parts.netloc + (parts.path if with_path else "")


def fetch_metrics(spec):
    """抓取 metrics 端点文本（显式绕过系统代理：内网地址常被代理劫持）。"""
    url = normalize_metrics_endpoint(spec)
    resp = requests.get(url, proxies={"http": None, "https": None}, timeout=30)
    resp.raise_for_status()
    return resp.text


def _decode_label_value(value):
    return (value.replace("\\\\", "\\").replace('\\"', '"')
            .replace("\\n", "\n"))


def parse_prometheus_text(text):
    """解析 Prometheus 文本格式，返回 (samples, families)。

    samples:  {metric_name: [(labels_dict, float_value), ...]}
    families: 出现在样本行或 # HELP / # TYPE 行里的 metric family 名称集合。

    families 用来做后端自动探测：SGLang 的 cached_tokens_total 在还没有任何
    缓存命中时可能没有样本行，但 # HELP/# TYPE 仍在；只按样本行探测会把
    预热前的快照判成未知后端。
    """
    samples = {}
    families = set()
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            match = re.match(r"^#\s+(?:HELP|TYPE)\s+([A-Za-z_:][A-Za-z0-9_:]*)",
                             line)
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
        labels = {}
        if idx < size and line[idx] == "{":
            idx += 1
            start = idx
            in_quote = False
            escaped = False
            while idx < size:
                char = line[idx]
                if in_quote:
                    if escaped:
                        escaped = False
                    elif char == "\\":
                        escaped = True
                    elif char == '"':
                        in_quote = False
                else:
                    if char == '"':
                        in_quote = True
                    elif char == "}":
                        break
                idx += 1
            if idx >= size:
                continue
            labels_text = line[start:idx]
            for key, value in _LABEL_RE.findall(labels_text):
                labels[key] = _decode_label_value(value)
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


def _has_family(samples, families, names):
    return any(name in families or name in samples for name in names)


def _vllm_by_engine(samples, names):
    """vLLM 计数器按 engine label 分组，返回 {engine_id: value}。"""
    result = {}
    for name in names:
        for labels, value in samples.get(name, []):
            if not math.isfinite(value):
                continue
            engine = labels.get("engine")
            if engine is None:
                key = 0
            else:
                try:
                    key = int(engine)
                except (TypeError, ValueError):
                    key = engine
            result[key] = result.get(key, 0.0) + value
    return result


def _sum_metric(samples, names):
    """把同一指标的所有 label 序列相加（SGLang 按 cache_source / is_streaming 拆分）。"""
    total = 0.0
    found = False
    for name in names:
        for _labels, value in samples.get(name, []):
            if math.isfinite(value):
                total += value
                found = True
    return total, found


def _sum_metric_or_none(samples, names):
    """同 `_sum_metric`，但「一条样本都没有」返回 None（缺失 ≠ 0）。"""
    total, found = _sum_metric(samples, names)
    return total if found else None


def _sum_metric_first(samples, names, prefer_without_label=None):
    """按顺序取第一个有样本的指标名，返回所有序列之和；缺失返回 None。

    MemCache 开启 MMC_ENABLE_PER_RANK_METRICS 时，会在总数之外额外输出
    ``{rank="N"}`` 明细（明细已包含在总数里）。有聚合序列时只用聚合序列，
    否则才对各 rank 求和，避免双倍计数。
    """
    for name in names:
        rows = samples.get(name) or []
        if not rows:
            continue
        if prefer_without_label:
            aggregate = [(labels, value) for labels, value in rows
                         if prefer_without_label not in labels]
            if aggregate:
                rows = aggregate
        total = 0.0
        found = False
        for _labels, value in rows:
            if math.isfinite(value):
                total += value
                found = True
        if found:
            return total
    return None


def _mean_gauge(samples, names):
    values = []
    for name in names:
        for _labels, value in samples.get(name, []):
            if math.isfinite(value):
                values.append(value)
    if not values:
        return None
    return sum(values) / len(values)


def collect_prefix_metrics(spec):
    """抓取一次 metrics 并自动识别后端，返回一个快照字典。

    后端自动探测顺序：
      1. vLLM：vllm:prefix_cache_{queries,hits}_total 计数器；
      2. SGLang 计数器：sglang:prompt_tokens_total + sglang:cached_tokens_total；
      3. SGLang gauge：sglang:cache_hit_rate（老版本兜底）。

    返回值字段：
      backend           "vllm" / "sglang" / "sglang_gauge" / "unknown"
      query_tokens      {engine_id: 累计 prompt/query token 数}（计数器后端）
      query_external    同上的 external 计数器（仅 vLLM）
      hit_tokens        {engine_id: 累计命中 token 数}
      hit_tokens_external
      gauge_rate        SGLang gauge 的原始比例（0..1，可能为 None）
      error             抓取失败原因（成功为空）
    """
    snapshot = {
        "endpoint": spec,
        "backend": "unknown",
        "query_tokens": {},
        "query_external": {},
        "hit_tokens": {},
        "hit_tokens_external": {},
        "gauge_rate": None,
        "prompt_tokens_total": None,
        "cached_tokens_total": None,
        "ucm": {
            "prefix_query_tokens": None,
            "gpu_hbm_hit_tokens": None,
            "ucm_hit_tokens": None,
            "cache_load_shards": None,
            "cache_load_wait_shards": None,
            "yuanrong": None,
        },
        # None = 抓取失败（无法确认窗口起点）；成功解析后是带各字段的 dict
        # （缺某条序列的字段保持 None）。
        "stores": None,
        "error": "",
    }
    try:
        text = fetch_metrics(spec)
    except Exception as exc:  # noqa: BLE001 —— 单个端点失败不影响其它端点
        snapshot["error"] = str(exc)
        logging.error(f"获取 metrics 失败（{spec}）: {exc}")
        return snapshot

    samples, families = parse_prometheus_text(text)
    has_vllm = (
        _has_family(samples, families, VLLM_QUERY_NAMES)
        and _has_family(samples, families, VLLM_HIT_NAMES)
    )
    has_sglang_counters = (
        _has_family(samples, families, SGLANG_PROMPT_NAMES)
        and _has_family(samples, families, SGLANG_CACHED_NAMES)
    )
    has_sglang_gauge = _has_family(samples, families, SGLANG_GAUGE_NAMES)

    # UCM 指标与 vLLM 指标同端口，独立于后端探测采集；缺某条序列就保持 None。
    ucm = snapshot["ucm"]
    for key, names in _UCM_CONNECTOR_KEYS:
        ucm[key] = _sum_metric_or_none(samples, names)
    ucm["cache_load_shards"] = _sum_metric_or_none(
        samples, UCM_CACHE_LOAD_SHARDS_NAMES)
    ucm["cache_load_wait_shards"] = _sum_metric_or_none(
        samples, UCM_CACHE_LOAD_WAIT_SHARDS_NAMES)
    yuanrong = {key: _sum_metric_or_none(samples, names)
                for key, names in UCM_YUANRONG_METRICS.items()}
    if all(value is not None for value in yuanrong.values()):
        ucm["yuanrong"] = yuanrong

    # MemCache / Mooncake 存储层指标：可以出现在 vLLM 同端口，也可以来自
    # metrics_info 里单独列出的 MemCache MetaService / Mooncake master 端点。
    snapshot["stores"] = {
        "memcache": {
            "get_requests": _sum_metric_first(
                samples, MEMCACHE_REQUEST_NAMES, prefer_without_label="rank"),
            "dram_hits": _sum_metric_first(
                samples, MEMCACHE_DRAM_HIT_NAMES, prefer_without_label="rank"),
            "ssd_hits": _sum_metric_first(
                samples, MEMCACHE_SSD_HIT_NAMES, prefer_without_label="rank"),
        },
        "mooncake": {
            "total_get": _sum_metric_first(samples, MOONCAKE_TOTAL_GET_NAMES),
            "memory_hits": _sum_metric_first(samples, MOONCAKE_MEMORY_HIT_NAMES),
            "ssd_hits": _sum_metric_first(samples, MOONCAKE_SSD_HIT_NAMES),
        },
    }

    if has_vllm:
        snapshot["backend"] = "vllm"
        snapshot["query_tokens"] = _vllm_by_engine(samples, VLLM_QUERY_NAMES)
        snapshot["hit_tokens"] = _vllm_by_engine(samples, VLLM_HIT_NAMES)
        snapshot["query_external"] = _vllm_by_engine(
            samples, VLLM_EXTERNAL_QUERY_NAMES)
        snapshot["hit_tokens_external"] = _vllm_by_engine(
            samples, VLLM_EXTERNAL_HIT_NAMES)
    elif has_sglang_counters:
        snapshot["backend"] = "sglang"
        prompt_total, _ = _sum_metric(samples, SGLANG_PROMPT_NAMES)
        cached_total, _ = _sum_metric(samples, SGLANG_CACHED_NAMES)
        snapshot["prompt_tokens_total"] = prompt_total
        snapshot["cached_tokens_total"] = cached_total
        # 用单一分组承接：cal_prefix_hit_info 会按端点汇总，不会伪造 engine 行。
        snapshot["query_tokens"] = {"total": prompt_total}
        snapshot["hit_tokens"] = {"total": cached_total}
    elif has_sglang_gauge:
        snapshot["backend"] = "sglang_gauge"
        snapshot["gauge_rate"] = _mean_gauge(samples, SGLANG_GAUGE_NAMES)

    logging.info(
        "metrics backend @ %s: %s%s",
        normalize_metrics_endpoint(spec),
        snapshot["backend"],
        f"（{snapshot['error']}）" if snapshot["error"] else "",
    )
    return snapshot


def _counter_delta(before_value, after_value):
    """计数器窗口增量；测后缺失 / 非有限值 / 回落（进程重启）→ None。"""
    if after_value is None:
        return None
    try:
        after_value = float(after_value)
        before_value = 0.0 if before_value is None else float(before_value)
    except (TypeError, ValueError):
        return None
    if (not math.isfinite(after_value) or not math.isfinite(before_value)
            or after_value < before_value):
        return None
    return after_value - before_value


def ucm_deltas(before, after):
    """UCM 前后快照 → 窗口内增量（只保留三组都可信的字段）。

    ``before`` / ``after`` 是 ``collect_prefix_metrics()['ucm']``。
    - 测后没有该序列 → 无法确认，不上报；
    - 测前没有该序列（服务启动后尚未走过该路径）按 0 起算：counter 在窗口内
      首次出现时，其值就是窗口内的累计增量；
    - 计数回落（进程重启）→ 该组不上报，绝不产出负增量。
    """
    after = after if isinstance(after, dict) else {}
    before = before if isinstance(before, dict) else {}
    result = {}

    connector = {
        key: _counter_delta(before.get(key), after.get(key))
        for key, _names in _UCM_CONNECTOR_KEYS
    }
    if all(value is not None for value in connector.values()):
        result["connector"] = connector

    cache = {
        "load_shards": _counter_delta(
            before.get("cache_load_shards"), after.get("cache_load_shards")),
        "wait_shards": _counter_delta(
            before.get("cache_load_wait_shards"),
            after.get("cache_load_wait_shards")),
    }
    if all(value is not None for value in cache.values()):
        result["cache_shards"] = cache

    after_yuanrong = after.get("yuanrong")
    if isinstance(after_yuanrong, dict):
        before_yuanrong = before.get("yuanrong")
        if not isinstance(before_yuanrong, dict):
            before_yuanrong = {}
        yuanrong = {
            key: _counter_delta(before_yuanrong.get(key),
                                after_yuanrong.get(key))
            for key in UCM_YUANRONG_METRICS
        }
        if all(value is not None for value in yuanrong.values()):
            result["yuanrong"] = yuanrong
    return result


# 存储层字段映射：snapshot['stores'][store] 的键名 → 统一语义
_STORE_FIELDS = {
    "memcache": {"requests": "get_requests", "memory": "dram_hits", "ssd": "ssd_hits"},
    "mooncake": {"requests": "total_get", "memory": "memory_hits", "ssd": "ssd_hits"},
}


def store_deltas(before, after):
    """MemCache / Mooncake 单个端点的前后快照 → 窗口增量（缺的字段不补 0）。

    before / after 是 collect_prefix_metrics()['stores']。
    - after 或 before 不是 dict：after 抓取失败，或测前抓取失败无法确认窗口起点 → {};
    - 测后没有该序列 → 字段不上报；测前没有而测后有 → 从 0 起算（与 UCM 差分一致）；
    - 计数回落（进程重启）→ 该字段不上报，绝不产出负增量。
    """
    if not isinstance(after, dict) or not isinstance(before, dict):
        return {}
    result = {}
    for store, fields in _STORE_FIELDS.items():
        after_store = after.get(store)
        before_store = before.get(store)
        if not isinstance(after_store, dict):
            continue
        if not isinstance(before_store, dict):
            before_store = {}
        deltas = {}
        for key in fields.values():
            value = _counter_delta(before_store.get(key), after_store.get(key))
            if value is not None:
                deltas[key] = value
        if deltas:
            result[store] = deltas
    return result


def store_hit_rows(before_by_endpoint, after_by_endpoint):
    """把所有 metrics 端点的 MemCache/Mooncake 增量汇总成 sidecar 行。

    返回 ``[{"store": "memcache", "tier": "memory", "hits": Δ命中, "queries": Δ查询}]``；
    tier 依次可能为 memory / ssd / total / miss。total 与 miss 只在同一个 store 的
    memory、ssd 两个命中计数器都可信时生成（缺一个就不拿已有的那个当全部）。
    分母 requests 是 Get 调用/key 级次数，与命中的 key 数同口径。
    """
    totals = {store: {} for store in _STORE_FIELDS}
    for endpoint in (after_by_endpoint or {}):
        deltas = store_deltas((before_by_endpoint or {}).get(endpoint),
                              (after_by_endpoint or {}).get(endpoint))
        for store, values in deltas.items():
            for key, value in values.items():
                totals[store][key] = totals[store].get(key, 0.0) + value
    rows = []
    for store, fields in _STORE_FIELDS.items():
        values = totals.get(store) or {}
        requests = values.get(fields["requests"])
        if requests is None:
            continue
        for tier in ("memory", "ssd"):
            hits = values.get(fields[tier])
            if hits is None:
                continue
            rows.append({"store": store, "tier": tier,
                         "hits": hits, "queries": requests})
        memory = values.get(fields["memory"])
        ssd = values.get(fields["ssd"])
        if memory is not None and ssd is not None:
            total_hits = memory + ssd
            rows.append({"store": store, "tier": "total",
                         "hits": total_hits, "queries": requests})
            rows.append({"store": store, "tier": "miss",
                         "hits": max(requests - total_hits, 0.0), "queries": requests})
    return rows


def _get_prefix_cache_metrics(spec, metric_type):
    """
    通用的前缀缓存指标获取函数

    Args:
        spec: metrics 端点（完整 URL 或 host:port，见 normalize_metrics_endpoint）
        metric_type: 指标类型，'queries' 或 'hits'

    Returns:
        tuple: (normal_stats, external_stats) 两个字典，key 为 engine_id(int)，value 为指标值
    """
    snapshot = collect_prefix_metrics(spec)
    if snapshot["backend"] == "vllm":
        if metric_type == "queries":
            normal_stats = snapshot["query_tokens"]
            external_stats = snapshot["query_external"]
        else:
            normal_stats = snapshot["hit_tokens"]
            external_stats = snapshot["hit_tokens_external"]
        logging.info(f"{metric_type} @ {normalize_metrics_endpoint(spec)}: "
                     f"normal={normal_stats}, external={external_stats}")
        return normal_stats, external_stats
    if snapshot["backend"] == "sglang":
        # 兼容旧调用方：SGLang 计数器同样可按 engine 字典形态返回。
        value = (snapshot["prompt_tokens_total"] if metric_type == "queries"
                 else snapshot["cached_tokens_total"])
        return {0: value or 0.0}, {}
    return {}, {}


def get_prefix_queries_total(spec):
    """
    获取查询token总数,返回{engine:tokens}
    """
    return _get_prefix_cache_metrics(spec, 'queries')


def get_prefix_hits_total(spec):
    """
    获取命中token总数,返回{engine:tokens}
    """
    return _get_prefix_cache_metrics(spec, 'hits')
