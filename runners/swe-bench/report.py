#!/usr/bin/env python3
"""Self-contained human-facing result.html for swe-bench.

No CDN, external CSS/fonts, or JavaScript: the Argus report iframe may run
with a strict sandbox. Highlights cache hit rate (usage + server /metrics),
request length & turn trends, LLM latency/throughput, and SWE-bench quality.
"""
from __future__ import annotations

import html
import json
import re
from pathlib import Path
from typing import Any

_STYLE = """
:root{--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--bg:#f8fafc;--accent:#2563eb;
--accent-soft:#dbeafe;--good:#047857;--good-bg:#dcfce7;--bad:#b91c1c;--bad-bg:#fee2e2;
--warn:#b45309;--warn-bg:#fef3c7;--card:#ffffff;--th:#f1f5f9;--rowhead:#f8fafc;
--hover:#f0f9ff;--code:#f1f5f9;--bar:#2563eb;--bar2:#059669}
@media(prefers-color-scheme:dark){
:root{--ink:#e2e8f0;--muted:#94a3b8;--line:#334155;--bg:#0f172a;--accent:#60a5fa;
--accent-soft:#1e3a5f;--good:#34d399;--good-bg:#064e3b;--bad:#f87171;--bad-bg:#7f1d1d;
--warn:#fbbf24;--warn-bg:#78350f;--card:#1e293b;--th:#1e293b;--rowhead:#0f172a;
--hover:#1e3a5f;--code:#334155;--bar:#60a5fa;--bar2:#34d399}
}
*{box-sizing:border-box}
body{font:13px/1.5 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--ink);
margin:0;background:var(--bg)}
main{max-width:1200px;margin:0 auto;padding:20px}
h1{font-size:19px;margin:0 0 6px;letter-spacing:-0.01em}
h2{font-size:15px;margin:20px 0 8px;padding-bottom:5px;border-bottom:1px solid var(--line)}
h3{font-size:13px;margin:14px 0 6px;font-weight:600}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;font-weight:600;font-size:11px}
.badge.ok{background:var(--good-bg);color:var(--good)}.badge.bad{background:var(--bad-bg);color:var(--bad)}
.muted{color:var(--muted)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px;margin:14px 0}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;
display:flex;flex-direction:column;gap:2px;min-width:0}
.kpi.primary{border-color:var(--accent);box-shadow:inset 3px 0 0 var(--accent)}
.kpi-label{font-size:11px;color:var(--muted)}
.kpi-value{font-size:18px;font-weight:650;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis}
.kpi-hint{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
table{border-collapse:collapse;width:100%;background:var(--card);font-size:12.5px}
th,td{border:1px solid var(--line);padding:5px 8px;text-align:right;white-space:nowrap}
th{background:var(--th);text-align:center;font-weight:600}
th.rowhead{text-align:left;background:var(--rowhead)}
tbody tr:hover{background:var(--hover)}
td.n,th.n{font-variant-numeric:tabular-nums}
td.left,th.left{text-align:left}
td.wrap{white-space:normal;word-break:break-word}
td.missing{color:var(--muted);text-align:center}
.tablewrap{overflow:auto;border:1px solid var(--line);border-radius:6px;background:var(--card);margin:8px 0}
.tablewrap.tall{max-height:520px}
.tablewrap thead th{position:sticky;top:0;z-index:1}
.sub{display:block;font-weight:400;color:var(--muted);font-size:10px;line-height:1.2}
.table-note{color:var(--muted);font-size:11.5px;margin:6px 0}
details{background:var(--card);border:1px solid var(--line);border-radius:8px;margin:10px 0;padding:0 12px}
summary{cursor:pointer;padding:9px 0;font-weight:600;font-size:13px}
details.section>summary{font-size:14.5px;font-weight:650;padding:10px 0}
details.section[open]>summary{border-bottom:1px solid var(--line);margin-bottom:8px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:0 22px;margin:6px 0 10px}
.grid2 div{display:flex;justify-content:space-between;gap:12px;border-bottom:1px dashed var(--line);padding:4px 0;font-size:12px}
.grid2 span:first-child{color:var(--muted)}
.grid2 span:last-child{font-variant-numeric:tabular-nums;text-align:right;word-break:break-all}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;margin:8px 0}
.chart-box{border:1px solid var(--line);border-radius:6px;padding:10px;background:var(--bg)}
.chart-title{font-size:12px;font-weight:600;margin-bottom:6px;color:var(--ink)}
ul.notes{margin:6px 0;padding-left:20px}
ul.notes li{margin:3px 0;font-size:12px}
code{background:var(--code);padding:1px 5px;border-radius:4px;font-size:11.5px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
footer{margin-top:24px;color:var(--muted);font-size:11.5px;border-top:1px solid var(--line);padding-top:10px}
.tag{display:inline-block;padding:1px 6px;border-radius:4px;background:var(--code);font-size:11px}
.tag.ok{background:var(--good-bg);color:var(--good)}.tag.warn{background:var(--warn-bg);color:var(--warn)}
.tag.bad{background:var(--bad-bg);color:var(--bad)}
@media(max-width:620px){main{padding:12px}.kpi-value{font-size:16px}}
"""


def _fmt(value: Any, digits: int = 2) -> str:
    if value is None:
        return "—"
    if isinstance(value, bool):
        return "是" if value else "否"
    if isinstance(value, (int, float)):
        if value != value:  # NaN
            return "—"
        text = f"{value:,.{digits}f}" if isinstance(value, float) else f"{value:,}"
        if "." in text:
            text = text.rstrip("0").rstrip(".")
        return text
    return html.escape(str(value))


def _pct(ratio: Any, digits: int = 2) -> str:
    if not isinstance(ratio, (int, float)) or isinstance(ratio, bool) or ratio != ratio:
        return "—"
    return f"{_fmt(float(ratio) * 100.0, digits)}%"


def _read_json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _read_records(path: Path) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    if not path.is_file():
        return records
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return records
    for line in lines:
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(item, dict):
            records.append(item)
    return records


def _percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    pos = q * (len(ordered) - 1)
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    frac = pos - lo
    return ordered[lo] * (1 - frac) + ordered[hi] * frac


def _median(values: list[float]) -> float | None:
    return _percentile(values, 0.5)


def _safe_iid(iid: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", iid)[:120]


def _tag(text: Any, cls: str = "") -> str:
    return f'<span class="tag {cls}">{html.escape(str(text))}</span>'


def _metric_rows(summary: dict[str, Any]) -> str:
    metrics = summary.get("metrics") if isinstance(summary.get("metrics"), dict) else {}
    rows = [
        ("TTFT（首个任意 token）", "ttft_ms", "ms"),
        ("TTFT（可见 content/tool call）", "ttft_visible_ms", "ms"),
        ("TTFT（文本 content）", "ttft_content_ms", "ms"),
        ("TTFT（reasoning/thinking）", "ttft_reasoning_ms", "ms"),
        ("TPOT", "tpot_ms", "ms"),
        ("E2E", "e2e_ms", "ms"),
        ("Decode 时间", "decode_ms", "ms"),
        ("相邻 token chunk 间隔（avg）", "inter_chunk_avg_ms", "ms"),
        ("Prefill 吞吐", "prefill_tps", "tok/s"),
        ("输出吞吐", "output_tps", "tok/s"),
    ]
    body: list[str] = []
    for label, key, unit in rows:
        entry = metrics.get(key)
        if not isinstance(entry, dict):
            continue
        body.append(
            "<tr>"
            f'<th class="rowhead">{html.escape(label)}<span class="sub">{html.escape(unit)}</span></th>'
            f'<td class="n">{_fmt(entry.get("p50"))}</td>'
            f'<td class="n">{_fmt(entry.get("p90"))}</td>'
            f'<td class="n">{_fmt(entry.get("p95"))}</td>'
            f'<td class="n">{_fmt(entry.get("p99"))}</td>'
            f'<td class="n">{_fmt(entry.get("avg"))}</td>'
            f'<td class="n">{_fmt(entry.get("min"))}</td>'
            f'<td class="n">{_fmt(entry.get("max"))}</td>'
            f'<td class="n">{_fmt(entry.get("count"), 0)}</td>'
            "</tr>"
        )
    if not body:
        return ""
    return (
        '<div class="tablewrap"><table><thead><tr>'
        '<th class="left">指标<span class="sub">单位</span></th>'
        '<th>P50</th><th>P90</th><th>P95</th><th>P99</th><th>Avg</th><th>Min</th><th>Max</th><th>N</th>'
        "</tr></thead><tbody>" + "".join(body) + "</tbody></table></div>"
    )


def _length_rows(summary: dict[str, Any]) -> str:
    metrics = summary.get("metrics") if isinstance(summary.get("metrics"), dict) else {}
    tokens = summary.get("tokens") if isinstance(summary.get("tokens"), dict) else {}
    rows = [
        ("输入长度（input_tokens）", "input_tokens", "tokens", tokens.get("input_tokens")),
        ("缓存命中（cached_tokens）", "cached_tokens", "tokens", tokens.get("cached_tokens")),
        ("未命中输入（uncached_input）", "uncached_input_tokens", "tokens", None),
        ("输出长度（output_tokens）", "output_tokens", "tokens", tokens.get("output_tokens")),
        ("总长度（total_tokens）", "total_tokens", "tokens", None),
        ("单请求命中率（usage）", "cache_hit_rate", "%", None),
    ]
    body: list[str] = []
    for label, key, unit, total_val in rows:
        entry = metrics.get(key)
        if not isinstance(entry, dict):
            continue
        is_pct = key == "cache_hit_rate"
        fmt = _pct if is_pct else (lambda v: _fmt(v, 1))
        body.append(
            "<tr>"
            f'<th class="rowhead">{html.escape(label)}<span class="sub">{html.escape(unit)}</span></th>'
            f'<td class="n">{fmt(entry.get("avg"))}</td>'
            f'<td class="n">{fmt(entry.get("p50"))}</td>'
            f'<td class="n">{fmt(entry.get("p90"))}</td>'
            f'<td class="n">{fmt(entry.get("p95"))}</td>'
            f'<td class="n">{fmt(entry.get("p99"))}</td>'
            f'<td class="n">{fmt(entry.get("min"))}</td>'
            f'<td class="n">{fmt(entry.get("max"))}</td>'
            f'<td class="n">{_fmt(total_val, 0) if total_val is not None else "—"}</td>'
            f'<td class="n">{_fmt(entry.get("count"), 0)}</td>'
            "</tr>"
        )
    if not body:
        return ""
    return (
        '<div class="tablewrap"><table><thead><tr>'
        '<th class="left">长度与命中分布<span class="sub">单位</span></th>'
        '<th>Avg</th><th>P50</th><th>P90</th><th>P95</th><th>P99</th><th>Min</th><th>Max</th><th>Sum</th><th>N</th>'
        "</tr></thead><tbody>" + "".join(body) + "</tbody></table></div>"
    )


def _svg_turn_bar_chart(
    title: str,
    turns: list[tuple[str, float | None]],
    *,
    color: str,
    unit: str,
    is_pct: bool = False,
) -> str:
    points = [(t, v) for t, v in turns if isinstance(v, (int, float))]
    if len(points) < 2:
        return ""
    # Cap displayed bars for readability on very long trajectories
    if len(points) > 25:
        points = points[:25]
    max_val = 1.0 if is_pct else max((v for _, v in points), default=1.0)
    if max_val <= 0:
        max_val = 1.0
    width, height = 460, 150
    pad_l, pad_r, pad_t, pad_b = 44, 12, 14, 26
    plot_w = width - pad_l - pad_r
    plot_h = height - pad_t - pad_b
    n = len(points)
    slot = plot_w / n
    bar_w = max(4.0, min(22.0, slot * 0.65))
    bars: list[str] = []
    labels: list[str] = []
    for i, (t, val) in enumerate(points):
        bh = max(1.0, (val / max_val) * plot_h)
        x = pad_l + i * slot + (slot - bar_w) / 2
        y = pad_t + plot_h - bh
        tip = f"Turn {t}: {_pct(val) if is_pct else _fmt(val, 0)} {'' if is_pct else unit}".strip()
        bars.append(
            f'<rect x="{x:.1f}" y="{y:.1f}" width="{bar_w:.1f}" height="{bh:.1f}" rx="2" fill="{color}">'
            f"<title>{html.escape(tip)}</title></rect>"
        )
        if n <= 12 or i % max(1, n // 10) == 0 or i == n - 1:
            lx = pad_l + i * slot + slot / 2
            labels.append(
                f'<text x="{lx:.1f}" y="{height - 8}" text-anchor="middle" font-size="10" fill="var(--muted)">T{html.escape(t)}</text>'
            )
    top_label = "100%" if is_pct else _fmt(max_val, 0)
    mid_label = "50%" if is_pct else _fmt(max_val / 2, 0)
    svg = (
        f'<svg viewBox="0 0 {width} {height}" width="100%" style="display:block;max-width:{width}px">'
        f'<line x1="{pad_l}" y1="{pad_t}" x2="{width - pad_r}" y2="{pad_t}" stroke="var(--line)" stroke-dasharray="3,3"/>'
        f'<line x1="{pad_l}" y1="{pad_t + plot_h / 2:.1f}" x2="{width - pad_r}" y2="{pad_t + plot_h / 2:.1f}" stroke="var(--line)" stroke-dasharray="3,3"/>'
        f'<line x1="{pad_l}" y1="{pad_t + plot_h}" x2="{width - pad_r}" y2="{pad_t + plot_h}" stroke="var(--line)"/>'
        f'<text x="{pad_l - 6}" y="{pad_t + 4}" text-anchor="end" font-size="10" fill="var(--muted)">{html.escape(top_label)}</text>'
        f'<text x="{pad_l - 6}" y="{pad_t + plot_h / 2 + 4:.1f}" text-anchor="end" font-size="10" fill="var(--muted)">{html.escape(mid_label)}</text>'
        f'<text x="{pad_l - 6}" y="{pad_t + plot_h + 3}" text-anchor="end" font-size="10" fill="var(--muted)">0</text>'
        + "".join(bars)
        + "".join(labels)
        + "</svg>"
    )
    return f'<div class="chart-box"><div class="chart-title">{html.escape(title)}</div>{svg}</div>'


def _turn_section_html(summary: dict[str, Any]) -> str:
    by_turn = summary.get("by_turn") if isinstance(summary.get("by_turn"), dict) else {}
    if not by_turn:
        return ""
    ordered = sorted(by_turn.items(), key=lambda kv: int(kv[0]) if kv[0].isdigit() else 999999)
    len_chart = _svg_turn_bar_chart(
        "各轮次平均输入长度（tokens）",
        [(t, d.get("avg_input_tokens")) for t, d in ordered if isinstance(d, dict)],
        color="var(--bar)",
        unit="tok",
    )
    hit_chart = _svg_turn_bar_chart(
        "各轮次缓存命中率（usage）",
        [(t, d.get("weighted_hit_rate")) for t, d in ordered if isinstance(d, dict)],
        color="var(--bar2)",
        unit="%",
        is_pct=True,
    )
    charts = f'<div class="charts">{len_chart}{hit_chart}</div>' if (len_chart or hit_chart) else ""
    rows: list[str] = []
    for t, data in ordered[:50]:
        if not isinstance(data, dict):
            continue
        rows.append(
            "<tr>"
            f'<th class="rowhead">Turn {html.escape(t)}</th>'
            f'<td class="n">{_fmt(data.get("requests"), 0)}</td>'
            f'<td class="n">{_fmt(data.get("avg_input_tokens"), 1)}</td>'
            f'<td class="n">{_fmt(data.get("avg_output_tokens"), 1)}</td>'
            f'<td class="n">{_pct(data.get("weighted_hit_rate"))}</td>'
            f'<td class="n">{_fmt(data.get("ttft_p50_ms"))}</td>'
            f'<td class="n">{_fmt(data.get("tpot_p50_ms"))}</td>'
            "</tr>"
        )
    table = (
        '<div class="tablewrap tall"><table><thead><tr>'
        '<th class="left">轮次</th><th>请求数</th><th>平均输入 tok</th><th>平均输出 tok</th>'
        '<th>命中率</th><th>TTFT P50 ms</th><th>TPOT P50 ms</th>'
        "</tr></thead><tbody>" + "".join(rows) + "</tbody></table></div>"
    )
    return charts + table


def _cache_section_html(summary: dict[str, Any], server_cache: dict[str, Any]) -> str:
    parts: list[str] = []
    cache = summary.get("cache") if isinstance(summary.get("cache"), dict) else {}
    if isinstance(cache.get("weighted_hit_rate"), (int, float)):
        rows = [
            (
                "全部请求（usage 加权）",
                cache.get("reported_requests"),
                cache.get("total_input_tokens"),
                cache.get("total_cached_tokens"),
                cache.get("weighted_hit_rate"),
                ((summary.get("metrics") or {}).get("ttft_ms") or {}).get("p50"),
            )
        ]
        for label, key in (("首轮（Turn 1 · 共享前缀）", "first_turn"), ("后续轮次（Turn 2+ · 多轮增量）", "followup_turns")):
            b = cache.get(key)
            if isinstance(b, dict) and b.get("requests"):
                rows.append((
                    label,
                    b.get("cache_reported_requests"),
                    b.get("total_input_tokens"),
                    b.get("total_cached_tokens"),
                    b.get("weighted_hit_rate"),
                    b.get("ttft_p50_ms"),
                ))
        trs = "".join(
            "<tr>"
            f'<th class="rowhead">{html.escape(label)}</th>'
            f'<td class="n">{_fmt(n, 0)}</td>'
            f'<td class="n">{_fmt(inp, 0)}</td>'
            f'<td class="n">{_fmt(hit, 0)}</td>'
            f'<td class="n"><b>{_pct(rate)}</b></td>'
            f'<td class="n">{_fmt(ttft)}</td>'
            "</tr>"
            for label, n, inp, hit, rate, ttft in rows
        )
        parts.append(
            "<h3>请求级缓存命中（API usage）</h3>"
            '<div class="tablewrap"><table><thead><tr>'
            '<th class="left">范围</th><th>上报请求数</th><th>输入 tokens</th>'
            '<th>命中 tokens</th><th>加权命中率</th><th>TTFT P50 ms</th>'
            "</tr></thead><tbody>" + trs + "</tbody></table></div>"
        )

    overall = server_cache.get("overall") if isinstance(server_cache.get("overall"), dict) else {}
    endpoints = server_cache.get("endpoints") if isinstance(server_cache.get("endpoints"), list) else []
    has_server_hit = isinstance(overall.get("hbm_hit_rate"), (int, float)) or isinstance(overall.get("external_hit_rate"), (int, float))
    if has_server_hit:
        ep_trs: list[str] = []
        for ep in endpoints:
            if not isinstance(ep, dict):
                continue
            ep_trs.append(
                "<tr>"
                f'<td class="left"><code>{html.escape(str(ep.get("endpoint") or "—"))}</code></td>'
                f'<td class="left">{html.escape(str(ep.get("backend") or "unknown"))}</td>'
                f'<td class="n">{_pct(ep.get("hbm_hit_rate"))}</td>'
                f'<td class="n">{_pct(ep.get("external_hit_rate"))}</td>'
                f'<td class="n">{_fmt(ep.get("hit_tokens"), 0)}</td>'
                f'<td class="n">{_fmt(ep.get("query_tokens"), 0)}</td>'
                "</tr>"
            )
        if len(endpoints) > 1:
            ep_trs.append(
                "<tr>"
                '<th class="rowhead">合计</th>'
                f'<td class="left">{html.escape(str(overall.get("backend") or "—"))}</td>'
                f'<td class="n"><b>{_pct(overall.get("hbm_hit_rate"))}</b></td>'
                f'<td class="n"><b>{_pct(overall.get("external_hit_rate"))}</b></td>'
                f'<td class="n">{_fmt(overall.get("hit_tokens"), 0)}</td>'
                f'<td class="n">{_fmt(overall.get("query_tokens"), 0)}</td>'
                "</tr>"
            )
        parts.append(
            "<h3>服务端前缀缓存命中（/metrics 前后差分）</h3>"
            '<div class="tablewrap"><table><thead><tr>'
            '<th class="left">端点</th><th class="left">后端</th>'
            '<th>HBM 命中率</th><th>External 命中率</th><th>命中 tokens</th><th>查询 tokens</th>'
            "</tr></thead><tbody>" + "".join(ep_trs) + "</tbody></table></div>"
        )

    ucm = server_cache.get("ucm") if isinstance(server_cache.get("ucm"), dict) else {}
    if ucm:
        ucm_labels = [
            ("ucm_hbm", "Connector HBM"),
            ("ucm", "UCM"),
            ("miss", "未命中"),
            ("total", "Total"),
            ("cache", "Cache"),
            ("posix", "Posix"),
            ("yuanrong_dram", "YuanRong DRAM"),
            ("yuanrong_ssd", "YuanRong SSD"),
        ]
        ucm_trs = "".join(
            f'<tr><th class="rowhead">{html.escape(lbl)}</th><td class="n">{_pct(ucm.get(k))}</td></tr>'
            for k, lbl in ucm_labels
            if isinstance(ucm.get(k), (int, float))
        )
        if ucm_trs:
            parts.append(
                "<h3>UCM 分层命中率</h3>"
                '<div class="tablewrap"><table><thead><tr><th class="left">层级</th><th>命中率</th></tr></thead>'
                "<tbody>" + ucm_trs + "</tbody></table></div>"
            )

    stores = server_cache.get("stores") if isinstance(server_cache.get("stores"), list) else []
    if stores:
        st_trs = "".join(
            "<tr>"
            f'<td class="left">{html.escape(str(r.get("store") or "—"))}</td>'
            f'<td class="left">{html.escape(str(r.get("tier") or "—"))}</td>'
            f'<td class="n">{_pct(r.get("hit_rate"))}</td>'
            f'<td class="n">{_fmt(r.get("hits"), 0)}</td>'
            f'<td class="n">{_fmt(r.get("queries"), 0)}</td>'
            "</tr>"
            for r in stores
            if isinstance(r, dict)
        )
        parts.append(
            "<h3>存储层命中率（Key / Get 级）</h3>"
            '<div class="tablewrap"><table><thead><tr>'
            '<th class="left">Store</th><th class="left">层级</th><th>命中率</th><th>命中数</th><th>请求数</th>'
            "</tr></thead><tbody>" + st_trs + "</tbody></table></div>"
        )

    if not parts:
        return ""
    return '<details class="section" open><summary>缓存命中率</summary>' + "".join(parts) + "</details>"


def _instance_rows(
    output_dir: Path,
    records: list[dict[str, Any]],
    result: dict[str, Any],
    eval_instances: list[dict[str, Any]],
) -> tuple[str, list[dict[str, Any]]]:
    predictions: dict[str, dict[str, Any]] = {}
    pred_path = output_dir / "predictions.jsonl"
    if pred_path.is_file():
        try:
            for line in pred_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    item = json.loads(line)
                    if isinstance(item, dict):
                        predictions[str(item.get("instance_id"))] = item
        except (OSError, json.JSONDecodeError):
            pass
    eval_by_id = {
        str(item.get("instance_id")): str(item.get("outcome") or item.get("state") or "")
        for item in eval_instances
        if isinstance(item, dict) and item.get("instance_id")
    }
    failed = {
        str(x.get("instance_id")): str(x.get("error") or "")
        for x in (result.get("metadata") or {}).get("failed_instances") or []
        if isinstance(x, dict)
    }
    by_instance: dict[str, list[dict[str, Any]]] = {}
    for rec in records:
        iid = rec.get("instance_id")
        if isinstance(iid, str) and iid:
            by_instance.setdefault(iid, []).append(rec)
    ids: list[str] = []
    for iid in list(predictions) + list(by_instance) + list(failed):
        if iid not in ids:
            ids.append(iid)
    if not ids:
        return '<p class="table-note">尚无实例明细。</p>', []
    rows: list[str] = []
    for iid in ids:
        recs = by_instance.get(iid, [])
        ttfts = [float(r["ttft_ms"]) for r in recs if isinstance(r.get("ttft_ms"), (int, float))]
        tpots = [float(r["tpot_ms"]) for r in recs if isinstance(r.get("tpot_ms"), (int, float))]
        in_toks = [int(r["input_tokens"]) for r in recs if isinstance(r.get("input_tokens"), (int, float))]
        out_toks = [int(r["output_tokens"]) for r in recs if isinstance(r.get("output_tokens"), (int, float))]
        c_in = sum(int(r["input_tokens"]) for r in recs if isinstance(r.get("input_tokens"), (int, float)) and r["input_tokens"] > 0 and isinstance(r.get("cached_tokens"), (int, float)))
        c_hit = sum(int(r["cached_tokens"]) for r in recs if isinstance(r.get("input_tokens"), (int, float)) and r["input_tokens"] > 0 and isinstance(r.get("cached_tokens"), (int, float)))
        hit_rate = (c_hit / c_in) if c_in > 0 else None
        avg_in = (sum(in_toks) / len(in_toks)) if in_toks else None
        trajectory = output_dir / "raw" / "agent" / f"{_safe_iid(iid)}.traj.json"
        exit_status = ""
        if trajectory.is_file():
            traj = _read_json(trajectory)
            exit_status = str((traj.get("info") or {}).get("exit_status") or "")
        if iid in failed:
            outcome = _tag("failed", "bad")
        elif exit_status == "Submitted":
            outcome = _tag("submitted", "ok")
        elif iid in predictions:
            outcome = _tag(exit_status or "finished", "warn" if exit_status == "LimitsExceeded" else "")
        else:
            outcome = _tag("no prediction")
        eval_badge = "—"
        if iid in eval_by_id and eval_by_id[iid]:
            ev = eval_by_id[iid]
            cls = "ok" if ev == "resolved" else ("warn" if ev in {"empty_patch", "unresolved"} else "bad")
            eval_badge = _tag(ev, cls)
        patch = predictions.get(iid, {}).get("model_patch")
        patch_bytes = len(patch.encode("utf-8")) if isinstance(patch, str) else None
        traj_cell = (
            f'<a href="raw/agent/{html.escape(_safe_iid(iid))}.traj.json">轨迹</a>'
            if trajectory.is_file()
            else "—"
        )
        rows.append(
            "<tr>"
            f'<td class="left"><code>{html.escape(iid)}</code></td>'
            f"<td>{outcome}</td>"
            f"<td>{eval_badge}</td>"
            f'<td class="n">{_fmt(len(recs), 0)}</td>'
            f'<td class="n">{_fmt(avg_in, 1)}</td>'
            f'<td class="n">{_pct(hit_rate)}</td>'
            f'<td class="n">{_fmt(_median(ttfts))}</td>'
            f'<td class="n">{_fmt(_median(tpots))}</td>'
            f'<td class="n">{_fmt(sum(out_toks) if out_toks else None, 0)}</td>'
            f'<td class="n">{_fmt(patch_bytes, 0)}</td>'
            f"<td>{traj_cell}</td>"
            "</tr>"
        )
    table = (
        '<div class="tablewrap"><table><thead><tr>'
        '<th class="left">Instance</th><th>解题状态</th><th>评测结果</th><th>请求数</th>'
        '<th>平均输入 tok</th><th>命中率</th><th>TTFT P50 ms</th>'
        '<th>TPOT P50 ms</th><th>输出 tok</th><th>patch bytes</th><th>轨迹</th>'
        "</tr></thead><tbody>" + "".join(rows) + "</tbody></table></div>"
    )
    return table, [{"iid": iid} for iid in ids]


def _request_rows(records: list[dict[str, Any]], limit: int = 200) -> str:
    if not records:
        return '<p class="table-note">没有逐请求明细。</p>'
    rows: list[str] = []
    for rec in records[:limit]:
        error = rec.get("error_type") or ""
        status = rec.get("status")
        status_cell = _fmt(status, 0) + (f" {_tag(str(error), 'warn')}" if error else "")
        rows.append(
            "<tr>"
            f'<td class="left"><code>{html.escape(str(rec.get("instance_id") or "—"))}</code></td>'
            f'<td class="n">{_fmt(rec.get("turn"), 0) if rec.get("turn") is not None else "—"}</td>'
            f"<td>{status_cell}</td>"
            f'<td class="n">{_fmt(rec.get("input_tokens"), 0)}</td>'
            f'<td class="n">{_fmt(rec.get("cached_tokens"), 0)}</td>'
            f'<td class="n">{_pct(rec.get("cache_hit_rate"))}</td>'
            f'<td class="n">{_fmt(rec.get("output_tokens"), 0)}</td>'
            f'<td class="n">{_fmt(rec.get("ttft_ms"))}</td>'
            f'<td class="n">{_fmt(rec.get("tpot_ms"))}</td>'
            f'<td class="n">{_fmt(rec.get("e2e_ms"))}</td>'
            f'<td class="left">{html.escape(str(rec.get("token_count_source") or "—"))}</td>'
            "</tr>"
        )
    more = (
        f'<p class="table-note">显示前 {limit}/{len(records)} 条；完整明细见 <a href="raw/llm-requests.jsonl">raw/llm-requests.jsonl</a>。</p>'
        if len(records) > limit
        else ""
    )
    return (
        '<div class="tablewrap tall"><table><thead><tr>'
        '<th class="left">Instance</th><th>Turn</th><th>Status</th>'
        '<th>Input tok</th><th>Cached tok</th><th>命中率</th><th>Output tok</th>'
        '<th>TTFT ms</th><th>TPOT ms</th><th>E2E ms</th><th class="left">Token source</th>'
        "</tr></thead><tbody>" + "".join(rows) + "</tbody></table></div>" + more
    )


def _workload_rows(result: dict[str, Any], summary: dict[str, Any]) -> str:
    workload = result.get("workload") if isinstance(result.get("workload"), dict) else {}
    metadata = result.get("metadata") if isinstance(result.get("metadata"), dict) else {}
    conc = summary.get("concurrency") if isinstance(summary.get("concurrency"), dict) else {}
    items: list[tuple[str, Any]] = [
        ("任务 ID", result.get("task_id")),
        ("模型", workload.get("model") or metadata.get("model")),
        ("模型入口", workload.get("served_url")),
        ("数据集", workload.get("dataset_path")),
        ("提示词档位", workload.get("prompt_profile")),
        ("Prompt seed", workload.get("prompt_seed") if workload.get("prompt_seed") else None),
        ("System prompt tokens", _fmt(workload.get("system_prompt_tokens"), 0) if workload.get("system_prompt_tokens") else None),
        ("Metrics 后端", workload.get("metrics_backend")),
        ("实例 total / completed / submitted / failed", f'{_fmt(workload.get("instances_total"), 0)} / {_fmt(workload.get("instances_completed"), 0)} / {_fmt(workload.get("instances_submitted"), 0)} / {_fmt(workload.get("instances_failed"), 0)}'),
        ("Step limit", workload.get("step_limit")),
        ("Rollout / 评测并发", f'{_fmt(workload.get("rollout_parallel"), 0)} / {_fmt(workload.get("max_parallel"), 0)}' if workload.get("rollout_parallel") is not None else None),
        ("实测 / 峰值并发", f'{_fmt(conc.get("measured"))} / {_fmt(conc.get("peak"), 0)}' if conc.get("peak") is not None else None),
        ("QPS / 总吞吐", f'{_fmt(conc.get("qps"))} req/s · {_fmt(conc.get("total_tps"))} tok/s' if conc.get("qps") is not None else None),
        ("Include usage", workload.get("include_usage")),
        ("Tokenizer", workload.get("tokenizer") or metadata.get("tokenizer_path")),
        ("Agent", f'{metadata.get("agent") or "mini-swe-agent"} {metadata.get("agent_version") or ""}'.strip()),
    ]
    parts = []
    for label, value in items:
        if value is None or value == "" or value == "—":
            continue
        parts.append(f"<div><span>{html.escape(label)}</span><span>{html.escape(str(value))}</span></div>")
    return "".join(parts)


def write_result_html(
    out: str | Path,
    result: dict[str, Any],
    summary: dict[str, Any] | None = None,
    records: list[dict[str, Any]] | None = None,
    server_cache: dict[str, Any] | None = None,
) -> Path:
    """Write result.html next to result.json and return its path."""
    output_dir = Path(out)
    if summary is None:
        summary = _read_json(output_dir / "raw" / "llm-summary.json")
    if records is None:
        records = _read_records(output_dir / "raw" / "llm-requests.jsonl")
    if server_cache is None:
        server_cache = _read_json(output_dir / "raw" / "server-cache-metrics.json")
    eval_summary = _read_json(output_dir / "raw" / "results.json")
    eval_instances = _read_records(output_dir / "raw" / "instances.jsonl")
    status = str(result.get("status") or "unknown")
    status_cls = "ok" if status == "succeeded" else "bad"

    metrics = summary.get("metrics") if isinstance(summary.get("metrics"), dict) else {}
    tokens = summary.get("tokens") if isinstance(summary.get("tokens"), dict) else {}
    cache = summary.get("cache") if isinstance(summary.get("cache"), dict) else {}
    conc = summary.get("concurrency") if isinstance(summary.get("concurrency"), dict) else {}
    overall_srv = server_cache.get("overall") if isinstance(server_cache.get("overall"), dict) else {}

    total = summary.get("total_requests")
    if total is None:
        total = len(records)
    error_count = summary.get("error_requests")
    ttft = metrics.get("ttft_ms") if isinstance(metrics.get("ttft_ms"), dict) else {}
    tpot = metrics.get("tpot_ms") if isinstance(metrics.get("tpot_ms"), dict) else {}
    in_stat = metrics.get("input_tokens") if isinstance(metrics.get("input_tokens"), dict) else {}
    out_stat = metrics.get("output_tokens") if isinstance(metrics.get("output_tokens"), dict) else {}
    workload = result.get("workload") if isinstance(result.get("workload"), dict) else {}
    instances_completed = workload.get("instances_completed")
    avg_turns = (total / instances_completed) if isinstance(total, int) and isinstance(instances_completed, int) and instances_completed > 0 else None

    tiles: list[tuple[str, str, str, bool]] = []
    if isinstance(cache.get("weighted_hit_rate"), (int, float)):
        tiles.append((
            "缓存命中率（Usage）",
            _pct(cache.get("weighted_hit_rate")),
            f"cached {_fmt(cache.get('total_cached_tokens'), 0)} / {_fmt(cache.get('total_input_tokens'), 0)} tok",
            True,
        ))
    if isinstance(overall_srv.get("hbm_hit_rate"), (int, float)) or isinstance(overall_srv.get("external_hit_rate"), (int, float)):
        srv_val = _pct(overall_srv.get("hbm_hit_rate"))
        if isinstance(overall_srv.get("external_hit_rate"), (int, float)):
            srv_val += f" / {_pct(overall_srv.get('external_hit_rate'))}"
        tiles.append((
            "服务端命中率（HBM / Ext）",
            srv_val,
            f"backend {overall_srv.get('backend') or '—'}",
            True,
        ))
    if eval_summary:
        eval_total = eval_summary.get("total_instances")

        def epct(key: str) -> str:
            num = eval_summary.get(key)
            if isinstance(num, (int, float)) and not isinstance(num, bool) and isinstance(eval_total, (int, float)) and eval_total > 0:
                return f"{num / eval_total * 100:g}%"
            return "—"

        tiles.append((
            "SWE-bench Resolved",
            epct("resolved_instances"),
            f"resolved {_fmt(eval_summary.get('resolved_instances'), 0)}/{_fmt(eval_total, 0)} · 空补丁 {epct('empty_patch_instances')}",
            True,
        ))
    tiles.extend([
        (
            "模型请求数",
            _fmt(total, 0),
            (f"均值 {_fmt(avg_turns, 1)} 轮/实例 · 错误 {_fmt(error_count, 0)}" if avg_turns is not None else f"错误 {_fmt(error_count, 0)}"),
            False,
        ),
        (
            "平均请求长度",
            f"{_fmt(in_stat.get('avg'), 0)} / {_fmt(out_stat.get('avg'), 0)} tok",
            f"输入 P95 {_fmt(in_stat.get('p95'), 0)} · 总输入 {_fmt(tokens.get('input_tokens'), 0)}",
            False,
        ),
        (
            "TTFT P50 / P95",
            f"{_fmt(ttft.get('p50'))} / {_fmt(ttft.get('p95'))} ms",
            f"avg {_fmt(ttft.get('avg'))} ms",
            False,
        ),
        (
            "TPOT P50 / P95",
            f"{_fmt(tpot.get('p50'))} / {_fmt(tpot.get('p95'))} ms",
            f"avg {_fmt(tpot.get('avg'))} ms",
            False,
        ),
    ])
    if conc.get("total_tps") is not None or conc.get("peak") is not None:
        tiles.append((
            "总吞吐 / 峰值并发",
            f"{_fmt(conc.get('total_tps'), 1)} tok/s",
            f"实测并发 {_fmt(conc.get('measured'))} · 峰值 {_fmt(conc.get('peak'), 0)}",
            False,
        ))
    else:
        tiles.append((
            "Runner 耗时",
            _fmt(result.get("duration_ms"), 0) + " ms",
            f"实例 {_fmt(instances_completed, 0)} / {_fmt(workload.get('instances_submitted'), 0)}",
            False,
        ))

    kpis = "".join(
        f'<div class="kpi{" primary" if primary else ""}"><span class="kpi-label">{html.escape(label)}</span>'
        f'<span class="kpi-value">{html.escape(value)}</span>'
        f'<span class="kpi-hint">{html.escape(hint)}</span></div>'
        for label, value, hint, primary in tiles
    )

    cache_section = _cache_section_html(summary, server_cache)
    length_table = _length_rows(summary)
    turn_html = _turn_section_html(summary)
    length_section = (
        '<details class="section" open><summary>请求长度与轮次趋势</summary>'
        + length_table
        + turn_html
        + "</details>"
        if (length_table or turn_html)
        else ""
    )

    instance_table, instance_ids = _instance_rows(output_dir, records, result, eval_instances)
    instance_count = len(instance_ids)
    instance_section = (
        f'<details class="section"{" open" if instance_count <= 20 else ""}>'
        f"<summary>实例（{instance_count}）</summary>{instance_table}</details>"
    )

    eval_section = ""
    if eval_summary:
        eval_count = len(eval_instances)
        eval_rows = []
        for item in eval_instances:
            outcome = str(item.get("outcome") or item.get("state") or "—")
            failure = item.get("failure_reason") or ""
            eval_rows.append(
                "<tr>"
                f'<td class="left"><code>{html.escape(str(item.get("instance_id") or "—"))}</code></td>'
                f'<td class="left">{html.escape(outcome)}</td>'
                f'<td class="left">{html.escape(str(failure) or "—")}</td>'
                f'<td>{_fmt(item.get("infra_failure"))}</td>'
                f'<td class="n">{_fmt(item.get("duration_ms"))}</td>'
                f'<td class="n">{_fmt(item.get("queue_wait_ms"))}</td>'
                f'<td class="n">{_fmt(item.get("attempts"), 0)}</td>'
                "</tr>"
            )
        eval_table = (
            '<div class="tablewrap tall"><table><thead><tr>'
            '<th class="left">Instance</th><th class="left">评测结果</th><th class="left">failure_reason</th>'
            '<th>infra_failure</th><th>测试耗时 ms</th><th>排队 ms</th><th>attempts</th>'
            "</tr></thead><tbody>" + "".join(eval_rows) + "</tbody></table></div>"
            if eval_rows
            else '<p class="table-note">评测没有逐实例记录。</p>'
        )
        eval_metrics_rows = []
        for label, key in (
            ("resolve 率", "resolved_rate"),
            ("完成率", "completed_rate"),
            ("infra failure 率", "infra_failure_rate"),
            ("空补丁率", "empty_patch_rate"),
        ):
            value = next(
                (m.get("value") for m in result.get("metrics", []) if isinstance(m, dict) and m.get("name") == key),
                None,
            )
            eval_metrics_rows.append(f'<tr><th class="rowhead">{label}</th><td class="n">{_pct(value)}</td></tr>')
        eval_section = (
            f'<details class="section"{" open" if eval_count <= 20 else ""}>'
            f"<summary>SWE-bench 质量评测（{eval_count} 个实例）</summary>"
            '<div class="grid2"><div class="tablewrap" style="border:0"><table><tbody>'
            + "".join(eval_metrics_rows)
            + "</tbody></table></div></div>"
            + eval_table
            + "</details>"
        )

    perf_section = (
        f'<details class="section" open><summary>LLM API 性能（{len(records)} 个请求）</summary>'
        + (_metric_rows(summary) if summary else '<p class="table-note">没有性能汇总。</p>')
        + "</details>"
    )

    request_count = len(records)
    request_section = (
        f'<details class="section"{" open" if request_count <= 20 else ""}>'
        f"<summary>逐请求明细（{request_count} 条；显示前 {min(200, request_count)} 条）</summary>"
        + _request_rows(records)
        + "</details>"
    )

    workload_section = (
        '<details class="section" open><summary>负载口径与运行信息</summary>'
        '<div class="grid2">' + _workload_rows(result, summary) + "</div></details>"
    )

    notes = [x.strip() for x in str(result.get("notes") or "").split(";") if x.strip()]
    error = result.get("error") if isinstance(result.get("error"), dict) else None
    notes_html = ""
    if error:
        notes_html += f'<li><b>{html.escape(str(error.get("code") or "ERROR"))}</b>：{html.escape(str(error.get("message") or ""))}</li>'
    notes_html += "".join(f"<li>{html.escape(note)}</li>" for note in notes)
    notes_section = (
        f'<details class="section" open><summary>说明</summary><ul class="notes">{notes_html}</ul></details>'
        if notes_html
        else ""
    )

    profile_tag = workload.get("prompt_profile")
    profile_meta = f" · prompt={html.escape(str(profile_tag))}" if profile_tag else ""
    html_doc = "".join(
        [
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
            '<meta name="viewport" content="width=device-width, initial-scale=1">',
            "<title>SWE-bench · 缓存性能与质量评测报告</title><style>",
            _STYLE,
            "</style></head><body><main>",
            "<h1>SWE-bench · 缓存性能与质量评测报告</h1>",
            f'<p><span class="badge {status_cls}">{html.escape(status)}</span> '
            f'<span class="muted">task={html.escape(str(result.get("task_id") or "local"))} · '
            f'attempt={html.escape(str(result.get("attempt_no") or "?"))} · '
            f'runner v{html.escape(str((result.get("runner") or {}).get("version") or "?"))}'
            f"{profile_meta} · "
            f'duration {_fmt(result.get("duration_ms"), 0)} ms · '
            f'{_fmt(len(records), 0)} requests</span></p>',
            f'<div class="kpis">{kpis}</div>',
            cache_section,
            length_section,
            perf_section,
            instance_section,
            eval_section,
            request_section,
            workload_section,
            notes_section,
            "<footer>数据来源：result.json · raw/llm-summary.json · raw/llm-requests.jsonl · raw/server-cache-metrics.json · raw/results.json</footer>",
            "</main></body></html>",
        ]
    )
    path = output_dir / "result.html"
    path.write_text(html_doc, encoding="utf-8")
    return path
