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
