#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""aisbench-prefix 的**人看报告**：sidecar 事件 → 自包含 result.html（非上游代码）。

三个观察面（分工）::

* ``result.html``（本模块）—— **多组对比报告**：结论速览（组/点、峰值吞吐、最低 TTFT、
  HBM/External 命中率区间）→ **阶梯对比**（一行 = 组 × 并发点，与 ``result.csv`` 同源；
  组行带上写明该组的参数口径：输入/输出长度、预埋率、前缀数、dp、形态；HBM 与 External
  两列命中率，没采集到就是 —）→ 每组全列明细（折叠）→ 前缀预热证据（折叠）
  → 负载口径与缺项说明。
* ``result.csv`` —— 同一份阶梯表的机器可读形态（summarize.py 写，平台 CSV 页直接看）。
* ``result.json`` —— 平台契约（附录 A 长表），UI/报告管线吃它。

为什么是「总览 + 阶梯」而不是「并集透视 / 跨组趋势」（2026-12 用户裁决）::

* **每组的并发阶梯本来就可以不同**（[8,16] vs [64,128]）：把「行 = 并发、列 = 组」对齐
  只会造出一半空格子，x 轴「并发并集」的折线也只能在不同组之间跳着看——都不如让每组
  在自己的行带里顺序读完，组行带上写清该组的参数口径。
* 旧版每组各出一张 18 列宽表（4 组 = 4 张几乎一样的表）：现在拉平成**一张**阶梯对比表，
  组用行带分组、吞吐按全局峰值做背景热力；18 列全量折叠进每组明细。
* 旧版按阶段循环追加组条目（full/prefix 各一次）→ 同一组的表重复渲染；已修。

自包含约束：不引任何 CDN/JS/字体（平台以 sandbox iframe 渲染，脚本与外部资源都不可用）；
工具哨兵（99999/9999）当缺失渲染成「—」，不编数。
"""
from __future__ import annotations

import html
import os

from summarize import SENTINELS, hit_percent, row_percent, endpoint_rows, store_percent  # noqa: E402

# 阶梯总表（主视图）：只留判定要看的列，18 列全量在折叠的每组明细里。
# 列宽有限（平台以 ~900px 的 iframe 渲染），所以这里刻意不含单卡吞吐等次要列。
MAIN_COLUMNS = [
    "conc", "measured_cc", "ttft_avg", "ttft_p90", "tpot_avg", "tpot_p90",
    "e2el_avg", "output_throughput", "hit_rate_hbm", "hit_rate_external",
]

# 每组明细（折叠）：上游 CSV 的口径，缺项照旧渲染成 —
BASE_LADDER_COLUMNS = [
    "conc", "target_cc", "measured_cc", "requests",
    "ttft_avg", "ttft_p90", "tpot_avg", "tpot_p90", "e2el_avg", "e2el_p90",
    "output_throughput", "output_throughput_per_device", "total_token_throughput",
    "input_token_throughput", "prefill_token_throughput", "qps",
    "hit_rate_hbm", "hit_rate_external",
]
UCM_DETAIL_COLUMNS = [
    "hit_rate_ucm_hbm", "hit_rate_ucm", "hit_rate_miss",
    "hit_rate_total", "hit_rate_cache", "hit_rate_posix",
    "hit_rate_yuanrong_dram", "hit_rate_yuanrong_ssd",
]
LADDER_COLUMNS = BASE_LADDER_COLUMNS + UCM_DETAIL_COLUMNS

# UCM 两张表（只在存在 UCM 指标时渲染，见 _ucm_section）：
#   1) Connector token 口径（Grafana Prefix Cache Query Breakdown）
#   2) 分层口径（Grafana KV Cache Hit Rate Breakdown）
UCM_CONNECTOR_COLUMNS = [
    ("hit_rate_ucm_hbm", "Connector HBM (%)"),
    ("hit_rate_ucm", "UCM (%)"),
    ("hit_rate_miss", "未命中 (%)"),
]
UCM_LAYER_COLUMNS = [
    ("hit_rate_hbm", "HBM (%)"),
    ("hit_rate_external", "External (%)"),
    ("hit_rate_total", "Total (%)"),
    ("hit_rate_cache", "Cache (%)"),
    ("hit_rate_posix", "Posix (%)"),
    ("hit_rate_yuanrong_dram", "YuanRong DRAM (%)"),
    ("hit_rate_yuanrong_ssd", "YuanRong SSD (%)"),
]
# 存储层命中率（store_hit_rate）：Get key/调用级，独立于 token 级 hit_rate。
STORE_COLUMNS = [
    ("store_memcache_memory", "MemCache 内存 (%)"),
    ("store_memcache_ssd", "MemCache SSD (%)"),
    ("store_memcache_total", "MemCache Total (%)"),
    ("store_mooncake_memory", "Mooncake 内存 (%)"),
    ("store_mooncake_ssd", "Mooncake SSD (%)"),
    ("store_mooncake_total", "Mooncake Total (%)"),
]

_COLUMN_LABELS = {
    "conc": "并发", "target_cc": "目标并发", "measured_cc": "实测并发",
    "requests": "请求数", "ttft_avg": "TTFT avg (ms)", "ttft_p90": "TTFT P90 (ms)",
    "tpot_avg": "TPOT avg (ms)", "tpot_p90": "TPOT P90 (ms)",
    "e2el_avg": "E2EL avg (ms)", "e2el_p90": "E2EL P90 (ms)",
    "output_throughput": "输出吞吐 (tok/s)", "output_throughput_per_device": "单卡输出吞吐 (tok/s)",
    "total_token_throughput": "总吞吐 (tok/s)", "input_token_throughput": "输入吞吐 (tok/s)",
    "prefill_token_throughput": "Prefill 吞吐 (tok/s)", "qps": "QPS (req/s)",
    "hit_rate_hbm": "命中率 HBM (%)", "hit_rate_external": "命中率 External (%)",
    "hit_rate_ucm_hbm": "Connector HBM (%)", "hit_rate_ucm": "UCM (%)",
    "hit_rate_miss": "未命中 (%)", "hit_rate_total": "Total (%)",
    "hit_rate_cache": "Cache (%)", "hit_rate_posix": "Posix (%)",
    "hit_rate_yuanrong_dram": "YuanRong DRAM (%)",
    "hit_rate_yuanrong_ssd": "YuanRong SSD (%)",
}
# 主表表头（两行：名称 / 单位），窄屏也放得下
_MAIN_HEAD = {
    "conc": ("并发", ""), "measured_cc": ("实测并发", "个"),
    "ttft_avg": ("TTFT avg", "ms"), "ttft_p90": ("TTFT P90", "ms"),
    "tpot_avg": ("TPOT avg", "ms"), "tpot_p90": ("TPOT P90", "ms"),
    "e2el_avg": ("E2EL avg", "ms"), "output_throughput": ("输出吞吐", "tok/s"),
    "hit_rate_hbm": ("命中率 HBM", "%"), "hit_rate_external": ("命中率 Ext", "%"),
}

# 组行带上的固定口径（**参数设置值**，不是实测）：各组并发阶梯可以不同，所以
# 「这组压的是什么形态」必须写在这一行上——输出长度与预埋率（repeat_rate）尤其要看清楚。
_GROUP_PARAMS = [
    ("input_len", "输入"), ("output_len", "输出"),
    ("repeat_rate", "预埋率"), ("prefix_num", "前缀数"),
    ("dp", "dp"), ("dataset_type", "形态"),
]
_GROUP_COLORS = ["#2563eb", "#dc2626", "#059669", "#d97706",
                 "#7c3aed", "#db2777", "#0891b2", "#65a30d"]

_WORKLOAD_LABELS = [
    ("target", "被测服务"), ("model_name", "模型名"), ("model_path", "权重路径"),
    ("input_len", "输入长度"), ("output_len", "输出长度"), ("data_num", "数据条数"),
    ("request_rate", "请求速率"), ("dataset_type", "数据集形态"), ("repeat_rate", "前缀重复率"),
    ("prefix_num", "前缀种类"), ("dp", "dp 域"), ("prefix_test", "前缀预热"),
    ("metrics_backend", "指标后端"),
    ("seed", "随机种子"), ("dataset", "现成数据集"),
    ("summarizer", "汇总器"), ("test_type", "测试形态"), ("npu_num", "卡数"),
]

# 组标签候选键：各组之间**有差异**的口径才会出现在组名里。
# 不放 seed——seed_per_point=true 时 config 事件里的 seed 是按全局序号派生的
# （组 2 起始 seed = 输入 seed + 前面所有点数），把它当差异会误导（用户输入都是同一个 seed）。
_GROUP_DIMS = [
    ("input_len", "输入长度"), ("output_len", "输出长度"), ("data_num", "数据条数"),
    ("repeat_rate", "预埋率"), ("prefix_num", "前缀数"), ("dp", "dp"),
    ("dataset_type", "形态"), ("dataset", "数据集"),
]


def _fmt(value):
    """表格/图例里的数值格式：缺 → —；小数保留 2 位并去尾零。"""
    if value is None:
        return "—"
    if isinstance(value, str):
        return html.escape(value) if value not in SENTINELS else "—"
    if value in SENTINELS:
        return "—"
    text = f"{value:,.2f}" if isinstance(value, float) else str(value)
    return text.rstrip("0").rstrip(".") if "." in text else text


def _num(value):
    """→ float 或 None：哨兵/空串/非数值一律当「没测到」。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str):
        if value in SENTINELS:
            return None
        try:
            return float(value)
        except ValueError:
            return None
    if value in SENTINELS:
        return None
    return float(value) if isinstance(value, (int, float)) else None


def _duration(value):
    """耗时：> 10 s 用秒（多组长跑时「480176 ms」读不出量级）。"""
    ms = _num(value)
    if ms is None:
        return "—"
    return f"{ms / 1000:.1f} s" if ms >= 10000 else f"{ms:.0f} ms"


def _conc_of(row):
    """→ 该行的目标并发（float）或 None：target_cc 缺失时退回目录名里的并发。"""
    value = _num(row.get("target_cc"))
    return _num(row.get("conc")) if value is None else value


def _dims(configs):
    """→ [(key, label)]：各组之间**有差异**的口径（组标签与透视表表头用）。"""
    dims = []
    for key, label in _GROUP_DIMS:
        values = {str(cfg.get(key)) for cfg in configs.values()}
        if len(values) > 1:
            dims.append((key, label))
    return dims


def _dim_value(key, value):
    """组名/差异行里的口径值：预埋率按百分数显示，其余照常。"""
    return _rate(value) if key == "repeat_rate" else _fmt(value)


def _group_title(group, config, configs):
    """组名：取组间有差异的口径（最多 3 个），全同则退化为组序号。"""
    dims = _dims(configs) if len(configs) > 1 else []
    if not dims:
        return f"组 {group}"
    detail = "、".join(f"{label}={_dim_value(key, config.get(key))}"
                      for key, label in dims[:3])
    return f"组 {group}（{detail}）"


def _cv(values, scope):
    """命中率百分比 → 两位小数或 None。"""
    hit = values
    if hit is None:
        return None
    percent, _queries = hit_percent(hit, scope)
    return None if percent is None else round(percent, 2)


def _store_cv(values, store, tier):
    """存储层命中率百分比（store_hit_rate）→ 两位小数或 None。"""
    if values is None:
        return None
    percent, _queries = store_percent(values, store, tier)
    return None if percent is None else round(percent, 2)


def collect_groups(events, hits):
    """→ [{"index", "title", "sub", "config", "rows": {phase: [row, ...]}}] 按组升序。

    row 是 LADDER_COLUMNS 的取值 dict（含命中率与并发）。**每个组只出现一次**：
    旧实现按 phase 循环追加（full/prefix 各一次），导致同一组的表与图重复渲染。
    """
    rows_of: dict = {}
    configs: dict = {}
    for group, conc, ev_rows in events:
        config = next((r for r in ev_rows if r.get("kind") == "config"), None)
        if config is not None:
            configs.setdefault(group, config)
        for ev in ev_rows:
            if ev.get("kind") != "metrics":
                continue
            phase = ev.get("phase") or "full"
            values = ev.get("values") or {}
            hit = hits.get((group, conc, phase))
            row = {
                "group": group, "conc": conc,
                "target_cc": _num(values.get("max_cc")),
                "measured_cc": _num(values.get("cc")),
                "requests": _num(values.get("total_req")),
                "ttft_avg": _num(values.get("TTFT avg")),
                "ttft_p90": _num(values.get("TTFT P90")),
                "tpot_avg": _num(values.get("TPOT avg")),
                "tpot_p90": _num(values.get("TPOT SLO_P90")),
                "e2el_avg": _num(values.get("E2EL avg")),
                "e2el_p90": _num(values.get("E2EL P90")),
                "output_throughput": _num(values.get("output_throughput")),
                "output_throughput_per_device": _num(values.get("single_output_throughput")),
                "total_token_throughput": _num(values.get("E2E_throughput")),
                "input_token_throughput": _num(values.get("input_token_throughput")),
                "prefill_token_throughput": _num(values.get("prefill_token_throughput")),
                "qps": _num(values.get("qps")),
                "hit_rate_hbm": _cv(hit, "hbm"),
                "hit_rate_external": _cv(hit, "external"),
                "hit_rate_ucm_hbm": _cv(hit, "ucm_hbm"),
                "hit_rate_ucm": _cv(hit, "ucm"),
                "hit_rate_miss": _cv(hit, "miss"),
                "hit_rate_total": _cv(hit, "total"),
                "hit_rate_cache": _cv(hit, "cache"),
                "hit_rate_posix": _cv(hit, "posix"),
                "hit_rate_yuanrong_dram": _cv(hit, "yuanrong_dram"),
                "hit_rate_yuanrong_ssd": _cv(hit, "yuanrong_ssd"),
                "store_memcache_memory": _store_cv(hit, "memcache", "memory"),
                "store_memcache_ssd": _store_cv(hit, "memcache", "ssd"),
                "store_memcache_total": _store_cv(hit, "memcache", "total"),
                "store_mooncake_memory": _store_cv(hit, "mooncake", "memory"),
                "store_mooncake_ssd": _store_cv(hit, "mooncake", "ssd"),
                "store_mooncake_total": _store_cv(hit, "mooncake", "total"),
            }
            rows_of.setdefault(group, {}).setdefault(phase, []).append(row)
    groups = []
    for group in sorted(rows_of):
        config = configs.get(group) or (next(iter(configs.values()), {}) if configs else {})
        phases = rows_of[group]
        for phase in phases:
            phases[phase].sort(key=lambda r: r["conc"] if isinstance(r["conc"], (int, float)) else 0)
        groups.append({"index": group,
                       "title": _group_title(group, config, configs),
                       "color": _GROUP_COLORS[len(groups) % len(_GROUP_COLORS)],
                       "config": config,
                       "rows": phases})
    return groups, configs


def _main_rows(item):
    """主表展示的行：有 full 阶段就用 full；只有预热阶段（prefix_cache_warmup）时退回 prefix。"""
    return item["rows"].get("full") or item["rows"].get("prefix") or []


def _rate(value):
    """预埋率（repeat_rate）的展示值：工具里可能是 0.9 也可能是 "90%"，统一成百分数。"""
    if value is None:
        return "—"
    if isinstance(value, str):
        text = value.strip()
        if text.endswith("%"):
            return html.escape(text)
        try:
            value = float(text)
        except ValueError:
            return html.escape(text)
    number = _num(value)
    if number is None:
        return "—"
    if 0 < number <= 1:
        number *= 100
    return f"{number:g}%"


def _group_params(item):
    """组行带上的**参数设置值**：输入/输出长度、预埋率、前缀数、dp、形态。

    并发阶梯各组可以不同，所以「这组压的是什么形态」不能等到负载口径表再查——
    输出长度与预埋率直接写在这一行上。"""
    config = item.get("config") or {}
    bits = []
    for key, label in _GROUP_PARAMS:
        value = config.get(key)
        if key == "repeat_rate":
            text = _rate(value)
        else:
            number = _num(value)
            text = _fmt(number) if number is not None else _fmt(value)
        if text in ("", "—"):
            continue
        bits.append(f"{label} {text}")
    return " · ".join(bits)


def _heat(value, peak):
    """吞吐单元格的背景条：按 value/peak 从右侧填充，宽度零成本（不挤占列宽）。"""
    if value is None or not peak:
        return ""
    width = max(4.0, min(100.0, value / peak * 100.0))
    return f' style="background-size:{width:.0f}% 100%"'


def collect_endpoints(events, hits):
    """→ ({group: {conc: {端点标签: {"hbm": %, "ext": %}, "_all": {...}}}}, 标签列表，有无 ext)。

    metrics_info 给了多个端点时，聚合值之外还要能**按端点分开看**（PD 分离时判断
    「每个 P 节点是否都吃到了流量」）。老事件（无 level=pod 行）返回空。
    """
    data: dict = {}
    labels = []
    has_ext = False
    for group, conc, ev_rows in events:
        # 端点表优先取 **full 阶段**：每个点目录里 hit 事件有 prefix（预热）与 full 两条，
        # 取第一条会把预热命中率当成 full 展示；只有分离式预热运行（无 full）才退回 prefix。
        hit_rows = [r for r in ev_rows if r.get("kind") == "hit"]
        event = next((r for r in hit_rows if (r.get("phase") or "full") == "full"), None)
        if event is None:
            # 分离式预热运行只有 prefix 阶段快照
            event = next((r for r in hit_rows if r.get("phase") == "prefix"), None)
        if event is None:
            continue
        rows = endpoint_rows(event)
        if not rows:
            continue
        bucket = data.setdefault(group, {}).setdefault(conc, {})
        for label, row in rows:
            hbm, _q = row_percent(row, "hbm", event.get("external_available"))
            ext, _q2 = row_percent(row, "external", event.get("external_available"))
            if hbm is not None:
                bucket.setdefault(label, {})["hbm"] = round(hbm, 2)
            if ext is not None:
                bucket.setdefault(label, {})["ext"] = round(ext, 2)
                has_ext = True
            if label not in labels:
                labels.append(label)
        all_hbm, _ = hit_percent(event, "hbm")
        all_ext, _ = hit_percent(event, "external")
        bucket.setdefault("_all", {})
        if all_hbm is not None:
            bucket["_all"]["hbm"] = round(all_hbm, 2)
        if all_ext is not None:
            bucket["_all"]["ext"] = round(all_ext, 2)
            has_ext = True
    labels.sort()
    return data, labels, has_ext


def _endpoint_table(groups, data, labels, scope, title):
    """按端点的命中率表：行 = 组 × 并发点，列 = 每个 metrics 端点 + 合计。"""
    if not labels:
        return ""
    head = ('<tr><th class="rowhead">并发</th>'
            + "".join(f"<th>{html.escape(label)}</th>" for label in labels)
            + '<th class="sum">合计</th></tr>')
    body = []
    for item in groups:
        group = item["index"]
        rows = [row for row in _main_rows(item) if group in data and row["conc"] in data[group]]
        if not rows:
            continue
        body.append(f'<tr class="band"><th colspan="{len(labels) + 2}">'
                    f'<i class="dot" style="background:{item["color"]}"></i>'
                    f'<span class="band-title">{html.escape(item["title"])}</span></th></tr>')
        for row in rows:
            cells = [f'<th class="rowhead">c={_fmt(row["conc"])}</th>']
            bucket = data.get(group, {}).get(row["conc"], {})
            for label in labels:
                value = bucket.get(label, {}).get(scope)
                cells.append('<td class="missing">—</td>' if value is None
                             else f"<td class=\"n\">{_fmt(value)}</td>")
            total = bucket.get("_all", {}).get(scope)
            cells.append('<td class="missing">—</td>' if total is None
                         else f'<td class="n sum">{_fmt(total)}</td>')
            body.append("<tr>" + "".join(cells) + "</tr>")
    if not body:
        return ""
    return (f"<h3>{html.escape(title)}</h3>"
            '<div class="tablewrap tight"><table class="pivot"><thead>'
            f"{head}</thead><tbody>{''.join(body)}</tbody></table></div>")


def _main_table(groups, peak_throughput):
    """阶梯对比表：一行 = 组 × 并发点（full），组用行带分隔。

    每组的并发阶梯**可以不同**，所以不做「行 = 并发、列 = 组」的并集对齐（那会造出
    一半空格子），只在组行带上写清该组的参数口径（输入/输出长度、预埋率等），
    组内按自己的阶梯顺序排列。"""
    head = "".join(
        f'<th>{_MAIN_HEAD[c][0]}<span class="sub">{_MAIN_HEAD[c][1]}</span></th>'
        for c in MAIN_COLUMNS)
    body = []
    for item in groups:
        rows = _main_rows(item)
        if not rows:
            continue
        params = _group_params(item)
        body.append(f'<tr class="band"><th colspan="{len(MAIN_COLUMNS)}">'
                    f'<i class="dot" style="background:{item["color"]}"></i>'
                    f'<span class="band-title">{html.escape(item["title"])}</span>'
                    + (f'<span class="band-params">{html.escape(params)}</span>' if params else "")
                    + f'<span class="band-note">{len(rows)} 个并发点</span></th></tr>')
        for row in rows:
            cells = []
            for col in MAIN_COLUMNS:
                value = row.get(col)
                if value is None:
                    cells.append('<td class="missing">—</td>')
                elif col == "output_throughput":
                    cells.append(f'<td class="n heat"{_heat(_num(value), peak_throughput)}>'
                                 f'<span>{_fmt(value)}</span></td>')
                else:
                    cells.append(f'<td class="n"><span>{_fmt(value)}</span></td>')
            body.append("<tr>" + "".join(cells) + "</tr>")
    return ('<div class="tablewrap tall"><table class="main"><thead><tr>'
            f"{head}</tr></thead><tbody>{''.join(body)}</tbody></table></div>")


def _store_section(groups):
    """MemCache / Mooncake 存储层命中率表（只有提供对应 store metrics 时才出现）。"""
    main_rows = [(item, row) for item in groups for row in _main_rows(item)]
    columns = [(column, label) for column, label in STORE_COLUMNS
               if any(row.get(column) is not None
                      for _item, row in main_rows)]
    if not columns:
        return ""
    head = ('<tr><th class="rowhead">并发</th>'
            + "".join(f"<th>{html.escape(label)}</th>"
                      for _column, label in columns) + "</tr>")
    body = []
    for item in groups:
        rows = _main_rows(item)
        if not rows:
            continue
        body.append(f'<tr class="band store-band"><th colspan="{len(columns) + 1}">'
                    f'<i class="dot" style="background:{item["color"]}"></i>'
                    f'<span class="band-title">{html.escape(item["title"])}</span></th></tr>')
        for row in rows:
            cells = [f'<th class="rowhead">c={_fmt(row["conc"])}</th>']
            for column, _label in columns:
                value = row.get(column)
                cells.append('<td class="missing">—</td>' if value is None
                             else f'<td class="n">{_fmt(value)}</td>')
            body.append("<tr>" + "".join(cells) + "</tr>")
    return ('<h2>存储层命中率（MemCache / Mooncake）</h2>'
            '<p class="table-note">Get key/调用级存储侧观测，不是 token 级命中率，'
            '不与上方的 hit_rate 相加：MemCache 内存层取 '
            '<code>memcache_get_hits_dram_total</code>（HBM/DRAM），SSD 层取 '
            '<code>memcache_get_hits_ssd_total</code>，分母 <code>memcache_get_requests_total</code>；'
            'Mooncake 内存层取 <code>mem_cache_hit_nums_</code>，SSD 层取 '
            '<code>file_cache_hit_nums_</code>，分母 <code>total_get_nums_</code>。'
            'Total = 内存 + SSD；— 表示计数器缺失或无增量，不是 0%。</p>'
            '<div class="tablewrap tight"><table class="pivot"><thead>'
            f"{head}</thead><tbody>{''.join(body)}</tbody></table></div>")


def _ucm_section(groups):
    """UCM 两张小表：Connector 查询 token 构成 + 分层命中率。

    没有 UCM 数据（所有新列都是 None）时返回空串，老报告不出现该章节。
    — 表示对应计数器缺失或无增量，不是 0%。
    """
    main_rows = [(item, row) for item in groups for row in _main_rows(item)]

    def table(columns, title, gate_columns):
        # 只有 UCM 特有列出现数据才渲染该表；HBM/External 旧列不能触发 UCM 章节。
        if not any(row.get(column) is not None
                   for _item, row in main_rows for column in gate_columns):
            return ""
        head = ('<tr><th class="rowhead">并发</th>'
                + "".join(f"<th>{html.escape(label)}</th>"
                          for _column, label in columns) + "</tr>")
        body = []
        for item in groups:
            rows = _main_rows(item)
            if not rows:
                continue
            body.append(f'<tr class="band ucm-band"><th colspan="{len(columns) + 1}">'
                        f'<i class="dot" style="background:{item["color"]}"></i>'
                        f'<span class="band-title">{html.escape(item["title"])}</span></th></tr>')
            for row in rows:
                cells = [f'<th class="rowhead">c={_fmt(row["conc"])}</th>']
                for column, _label in columns:
                    value = row.get(column)
                    cells.append('<td class="missing">—</td>' if value is None
                                 else f'<td class="n">{_fmt(value)}</td>')
                body.append("<tr>" + "".join(cells) + "</tr>")
        return (f'<h3>{html.escape(title)}</h3>'
                '<div class="tablewrap tight"><table class="pivot"><thead>'
                f"{head}</thead><tbody>{''.join(body)}</tbody></table></div>")

    connector = table(UCM_CONNECTOR_COLUMNS, "Connector 查询 token 构成（%）",
                      ["hit_rate_ucm_hbm", "hit_rate_ucm", "hit_rate_miss"])
    layered = table(UCM_LAYER_COLUMNS, "分层命中率（%）",
                    ["hit_rate_total", "hit_rate_cache", "hit_rate_posix",
                     "hit_rate_yuanrong_dram", "hit_rate_yuanrong_ssd"])
    if not connector and not layered:
        return ""
    return ('<h2>UCM 分层命中率</h2>'
            '<p class="table-note">Connector 查询 token 构成使用 '
            '<code>ucm:gpu_hbm_hit_tokens_total</code> / <code>ucm:ucm_hit_tokens_total</code> / '
            '<code>ucm:total_prefix_query_tokens_total</code> 前后差分：UCM = UCM 命中 token '
            '占 Connector 查询 token（分母包含 HBM 已覆盖的 token），未命中 = 1 − HBM − UCM'
            '（不小于 0）。分层命中率使用 vLLM HBM/external 计数器与 UCM 加载来源计数器：'
            'Total = HBM + External × (1 − HBM)，Cache / Posix / YuanRong DRAM / SSD 是按 '
            'UCM 来源占比拆分的 External 贡献。— 表示计数器缺失或无增量，不是 0%。</p>'
            + connector + layered)


def _full_table(rows):
    columns = list(BASE_LADDER_COLUMNS)
    if any(row.get(col) is not None
           for row in rows for col in UCM_DETAIL_COLUMNS):
        columns += UCM_DETAIL_COLUMNS
    head = "".join(f"<th>{_COLUMN_LABELS[c]}</th>" for c in columns)
    body = []
    for row in rows:
        cells = []
        for col in columns:
            value = row.get(col)
            cells.append('<td class="n">—</td>' if value is None
                         else f'<td class="n">{_fmt(value)}</td>')
        body.append("<tr>" + "".join(cells) + "</tr>")
    return ('<div class="tablewrap"><table class="detail"><thead><tr>'
            f"{head}</tr></thead><tbody>{''.join(body)}</tbody></table></div>")


def _kpis(groups):
    """结论速览：组/点数、峰值吞吐、最低 TTFT、命中率区间——先给结论再给明细。"""
    rows = [(item, row) for item in groups for row in _main_rows(item)]
    peak = best_ttft = None
    for item, row in rows:
        value = _num(row.get("output_throughput"))
        if value is not None and (peak is None or value > peak[0]):
            peak = (value, f'{item["title"]} · c={_fmt(row.get("conc"))}')
        ttft = _num(row.get("ttft_avg"))
        if ttft is not None and (best_ttft is None or ttft < best_ttft[0]):
            best_ttft = (ttft, f'{item["title"]} · c={_fmt(row.get("conc"))}')

    def span_text(key):
        found = [_num(row.get(key)) for _item, row in rows]
        found = [v for v in found if v is not None]
        if not found:
            return "—"
        return f"{_fmt(round(min(found), 1))}% – {_fmt(round(max(found), 1))}%"

    hbm, ext = span_text("hit_rate_hbm"), span_text("hit_rate_external")
    ucm = span_text("hit_rate_ucm")
    hint = f"External {ext}" + ("（未采集）" if ext == "—" else "")
    if ucm != "—":
        hint += f" · UCM {ucm}"
    tiles = [
        ("命中率区间 HBM", hbm, hint, True),
        ("峰值输出吞吐", "—" if not peak else f"{_fmt(round(peak[0], 1))} tok/s",
         "—" if not peak else peak[1], True),
        ("最低 TTFT avg", "—" if not best_ttft else f"{_fmt(round(best_ttft[0], 1))} ms",
         "—" if not best_ttft else best_ttft[1], True),
        ("实验组 / 并发点", f"{len(groups)} 组 · {len(rows)} 点",
         "各组并发阶梯见下表", False),
    ]
    parts = ['<div class="kpis">']
    for label, value, hint, primary in tiles:
        parts.append(f'<div class="kpi{" primary" if primary else ""}"><span class="kpi-label">{html.escape(label)}</span>'
                     f'<span class="kpi-value">{html.escape(value)}</span>'
                     f'<span class="kpi-hint">{html.escape(hint)}</span></div>')
    parts.append("</div>")
    return "".join(parts)


_STYLE = """
:root{--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--bg:#f8fafc;--accent:#2563eb;
--good:#047857;--bad:#b91c1c;--band:#eef2ff;--card:#ffffff;--th:#f1f5f9;--rowhead:#f8fafc;
--hover:#f0f9ff;--code:#f1f5f9;--heat:#dbeafe;--win-bg:#ecfdf5;--band-line:#c7d2fe}
@media(prefers-color-scheme:dark){
:root{--ink:#e2e8f0;--muted:#94a3b8;--line:#334155;--bg:#0f172a;--accent:#60a5fa;
--good:#34d399;--bad:#f87171;--band:#1e293b;--card:#1e293b;--th:#1e293b;--rowhead:#0f172a;
--hover:#1e3a5f;--code:#334155;--heat:#1e3a5f;--win-bg:#064e3b;--band-line:#475569}
}
*{box-sizing:border-box}
body{font:13px/1.5 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--ink);
margin:0;background:var(--bg)}
main{max-width:1180px;margin:0 auto;padding:20px}
h1{font-size:19px;margin:0 0 6px}
h2{font-size:15px;margin:22px 0 8px;padding-bottom:5px;border-bottom:1px solid var(--line)}
h3{font-size:13px;margin:14px 0 5px;font-weight:600}
.badge{display:inline-block;padding:1px 9px;border-radius:999px;font-weight:600;font-size:11px}
.badge.ok{background:#dcfce7;color:#166534}.badge.bad{background:#fee2e2;color:#991b1b}
.muted{color:var(--muted)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin:14px 0}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;
display:flex;flex-direction:column;gap:2px}
.kpi.primary{border-color:var(--accent);box-shadow:inset 3px 0 0 var(--accent)}
.kpi-label{font-size:11px;color:var(--muted)}
.kpi-value{font-size:18px;font-weight:650;font-variant-numeric:tabular-nums}
.kpi-hint{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
table{border-collapse:collapse;width:100%;background:var(--card);font-size:12.5px}
th,td{border:1px solid var(--line);padding:5px 9px;text-align:right;white-space:nowrap}
th{background:var(--th);text-align:center;font-weight:600}
th.rowhead{text-align:left;background:var(--rowhead)}
tbody tr:hover{background:var(--hover)}
td.n,th.n{font-variant-numeric:tabular-nums}
td.missing{color:var(--muted);text-align:center}
td.win{background:var(--win-bg);color:var(--good);font-weight:650}
td.sum,th.sum{background:var(--rowhead);font-weight:650}
tr.band th{background:var(--band);text-align:left;border-top:2px solid var(--band-line)}
.band-title{font-weight:650}
.band-params{margin-left:10px;font-weight:400;color:var(--muted);font-size:11px}
.band-note{margin-left:10px;font-weight:400;color:var(--muted);font-size:11px}
.sub{display:block;font-weight:400;color:var(--muted);font-size:10px;line-height:1.2}
.dot{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:5px;
vertical-align:middle}
.tablewrap{overflow:auto;border:1px solid var(--line);border-radius:6px;background:var(--card)}
.tablewrap.tall{max-height:520px}
.tablewrap thead th{position:sticky;top:0;z-index:1}
table.main th{white-space:normal;line-height:1.3;padding:5px 7px}
table.main td{padding:5px 7px}
td.heat{background-image:linear-gradient(to left,var(--heat),var(--heat));background-repeat:no-repeat;
background-position:right center}
td.heat span{position:relative}
.table-note{color:var(--muted);font-size:11.5px;margin:6px 0}
details{background:var(--card);border:1px solid var(--line);border-radius:8px;margin:8px 0;padding:0 12px}
summary{cursor:pointer;padding:9px 0;font-weight:600;font-size:13px}
summary .muted{font-weight:400}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));
gap:0 22px;margin:6px 0 12px}
.grid2 div{display:flex;justify-content:space-between;gap:12px;border-bottom:1px dashed var(--line);
padding:4px 0;font-size:12px}
.grid2 span:first-child{color:var(--muted)}
.grid2 span:last-child{font-variant-numeric:tabular-nums}
.grid2 .diff{color:#b45309}
ul.notes{margin:6px 0;padding-left:20px}
ul.notes li{margin:3px 0;font-size:12px}
code{background:var(--code);padding:1px 5px;border-radius:4px;font-size:12px}
footer{margin-top:26px;color:var(--muted);font-size:11.5px;border-top:1px solid var(--line);
padding-top:10px}
@media(max-width:620px){main{padding:12px}.kpi-value{font-size:16px}}
"""


def write_result_html(out, events, hits, config, meta):
    """→ 写出的 result.html 路径；一条 metrics 事件都没有时返回 None（不产空报告）。"""
    # 测试钩子（tests/test_summarize.py）：模拟图表层任意异常，验证 summary 层兜底。
    if os.environ.get("AGP_TEST_FAIL_HTML"):
        raise ZeroDivisionError("division by zero (simulated by AGP_TEST_FAIL_HTML)")
    has_metrics = any(ev.get("kind") == "metrics" for _g, _c, rows in events for ev in rows)
    if not has_metrics:
        return None
    groups, configs = collect_groups(events, hits)
    endpoint_data, endpoint_labels, endpoint_ext = collect_endpoints(events, hits)
    full_rows = [row for item in groups for row in item["rows"].get("full", [])]
    main_rows = [row for item in groups for row in _main_rows(item)]
    main_phase = "full" if full_rows else "prefix"
    peak_throughput = max((_num(r.get("output_throughput")) or 0.0) for r in main_rows) \
        if main_rows else None
    peak_throughput = peak_throughput or None

    status = html.escape(str(meta.get("status") or "unknown"))
    status_cls = "ok" if status == "succeeded" else "bad"
    config = meta.get("config") or config or {}

    def workload_cell(key, label):
        """口径格：值在各组之间不同时并排给出（多组实验下「2048」只代表第一组是错的）。"""
        sources = [cfg for _g, cfg in sorted(configs.items())] if configs else [config]
        shown = []
        for cfg in sources:
            text = _rate(cfg.get(key)) if key == "repeat_rate" else _fmt(cfg.get(key))
            if text != "—" and text not in shown:
                shown.append(text)
        if not shown:
            return f'<div><span>{html.escape(label)}</span><span class="missing">—</span></div>'
        if len(sources) > 1 and len(shown) > 1:
            text = " / ".join(shown[:5]) + (" …" if len(shown) > 5 else "")
            return (f'<div><span>{html.escape(label)}</span>'
                    f'<span class="diff" title="各组不同">{html.escape(text)}</span></div>')
        return f'<div><span>{html.escape(label)}</span><span>{html.escape(shown[0])}</span></div>'

    workload_rows = "".join(workload_cell(key, label) for key, label in _WORKLOAD_LABELS)

    parts = [f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>aisbench-prefix · 前缀缓存性能报告</title>
<style>{_STYLE}</style></head><body><main>"""]
    parts.append("<h1>aisbench-prefix · 前缀缓存性能报告</h1>")
    parts.append(f'<p><span class="badge {status_cls}">{status}</span> '
                 f'<span class="muted">task={html.escape(str(meta.get("task_id") or "local"))} · '
                 f'runner v{html.escape(str(meta.get("runner_version") or "?"))} · '
                 f'tool {html.escape(str(meta.get("tool_version") or "?"))} · '
                 f'ais_bench {html.escape(str(meta.get("aisbench_version") or "?"))} · '
                 f'耗时 {html.escape(_duration(meta.get("duration_ms")))} · '
                 f'{len(groups)} 组实验 / {len(main_rows)} 个 {html.escape(main_phase)} 数据点'
                 + (f' · {len(endpoint_labels)} 个 metrics 端点'
                    if len(endpoint_labels) > 1 else '') + '</span></p>')

    parts.append(_kpis(groups))

    # 组间差异（多组时才有）：一眼看出这轮实验变的是哪个口径
    dims = _dims(configs)
    if len(groups) > 1 and dims:
        parts.append('<p class="table-note">组间差异：' + "；".join(
            f'{html.escape(label)} = ' + " / ".join(
                _dim_value(key, cfg.get(key)) for _g, cfg in sorted(configs.items()))
            for key, label in dims) + "。每组完整口径见下方「负载口径」。</p>")

    parts.append(f"<h2>各实验组阶梯（{html.escape(main_phase)} 阶段）</h2>")
    if main_rows:
        if main_phase == "full":
            intro = ('一行 = 一个并发点的全量数据集测量；组行带上写的是'
                     '<b>该组的参数口径</b>（输入/输出长度、预埋率等）——各组阶梯可以不同，'
                     '所以只在本组内比较、不做跨组同并发对齐。')
        else:
            intro = ('本次只运行了 prefix 预热阶段（<code>dataset_type=prefix_cache_warmup</code>），'
                     '没有 full 阶段测量；以下为预热阶段自己的指标。')
        parts.append('<p class="table-note">' + intro +
                     '预埋率 = 参数 <code>repeat_rate</code>（前缀重复率），<b>不是</b>实测命中率：'
                     '实测命中率见 HBM / Ext 两列（External 没采集到就是 —）。'
                     '吞吐单元格的背景深浅 = 该点相对全局峰值的比例；— = 工具没解析到（哨兵值），'
                     '不是 0。同一张表也以 CSV 形态给出：<a href="result.csv">result.csv</a>。</p>')
        parts.append(_main_table(groups, peak_throughput))
    else:
        parts.append('<p class="table-note">没有 full 阶段数据（压测未执行或全部失败）。</p>')

    # UCM 命中率（仅在存在 UCM 计数器时出现）：Connector token 构成 + 分层命中率。
    parts.append(_ucm_section(groups))
    # MemCache / Mooncake 存储层命中率（仅在提供对应 store metrics 时出现）。
    parts.append(_store_section(groups))

    # metrics_info 的「分开展示」：多于一个端点才有信息量，单端点与合计相同就不重复画表。
    if len(endpoint_labels) > 1:
        parts.append("<h2>命中率（按 metrics 端点）</h2>")
        parts.append('<p class="table-note">metrics_info 里每个端点各算一份（快照差分），'
                     '「合计」= 所有端点合计 = 上表的命中率列；— = 该端点没拿到对应计数器'
                     '（不是 0%）。</p>')
        parts.append(_endpoint_table(groups, endpoint_data, endpoint_labels, "hbm",
                                     "HBM 命中率（%）"))
        if endpoint_ext:
            parts.append(_endpoint_table(groups, endpoint_data, endpoint_labels, "ext",
                                         "External 命中率（%）"))

    details = []
    for item in groups:
        rows = item["rows"].get("full", [])
        if not rows:
            continue
        details.append(
            f'<details><summary>{html.escape(item["title"])}'
            f'<span class="muted"> · full {len(rows)} 点</span></summary>'
            + _full_table(rows) +
            '<p class="table-note">上游口径全列（E2EL P90 / 输入吞吐 / Prefill 吞吐 / QPS / '
            'External 命中率'
            + (' / UCM 分层命中率' if any(
                row.get(col) is not None for row in rows for col in UCM_DETAIL_COLUMNS)
               else '') + '）。</p></details>')
    prefix_any = [item for item in groups if item["rows"].get("prefix")]
    for item in prefix_any:
        rows = item["rows"]["prefix"]
        details.append(
            f'<details><summary>{html.escape(item["title"])}'
            f'<span class="muted"> · 前缀预热（prefix 阶段，仅作证据）</span></summary>'
            + _full_table(rows) +
            '<p class="table-note">预热阶段并发 = dp（dp=1 时 = prefix_num）；'
            '纯 prefill 下 TPOT 无意义，缺失属预期。</p></details>')
    if details:
        parts.append("<h2>每组明细（全列，点击展开）</h2>")
        parts.append("".join(details))

    parts.append('<h2>负载口径（各组共有部分）</h2><div class="grid2">' + workload_rows + "</div>")
    if len(groups) > 1:
        parts.append('<p class="table-note">组间不同的口径见每组标题；每行的完整口径在 '
                     '<code>result.csv</code> 与 <code>result.json</code> 里。</p>')

    notes = meta.get("notes") or []
    missing = meta.get("missing") or []
    if notes or missing:
        parts.append("<h2>说明与缺失项</h2><ul class=notes>")
        for item in notes:
            parts.append(f"<li>{html.escape(str(item))}</li>")
        for item in missing:
            parts.append(f'<li class="muted">未写入的指标：{html.escape(str(item))}</li>')
        parts.append("</ul>")

    parts.append('<footer>数据来源：工具 sidecar 事件（prefix_out/points/g&lt;组&gt;-c&lt;并发&gt;/'
                 'events.jsonl），由 summarize.py 汇出；本报告为自包含 HTML（无外部依赖），'
                 '可直接归档或分享。</footer>')
    parts.append("</main></body></html>")

    path = os.path.join(out, "result.html")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("".join(parts))
    return path
