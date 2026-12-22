#!/usr/bin/env python3
"""Self-contained human-facing result.html for swe-bench.

No CDN, external CSS/fonts, or JavaScript: the Argus report iframe may run
with a strict sandbox. The report is derived from result.json plus the raw
perf-proxy summary/request records and mini-swe-agent trajectories. It is an
observation surface only; a failure here must never take down result.json.
"""
from __future__ import annotations

import html
import json
import re
from pathlib import Path
from typing import Any

_STYLE = """
:root{--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--bg:#f8fafc;--accent:#2563eb;
--good:#047857;--bad:#b91c1c;--warn:#b45309;--band:#eef2ff;--card:#fff}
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
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px;margin:14px 0}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;
display:flex;flex-direction:column;gap:2px;min-width:0}
.kpi-label{font-size:11px;color:var(--muted)}
.kpi-value{font-size:18px;font-weight:650;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis}
.kpi-hint{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
table{border-collapse:collapse;width:100%;background:#fff;font-size:12.5px}
th,td{border:1px solid var(--line);padding:5px 9px;text-align:right;white-space:nowrap}
th{background:#f1f5f9;text-align:center;font-weight:600}
th.rowhead{text-align:left;background:#f8fafc}
tbody tr:hover{background:#f0f9ff}
td.n,th.n{font-variant-numeric:tabular-nums}
td.left,th.left{text-align:left}
td.wrap{white-space:normal;word-break:break-word}
td.missing{color:#cbd5e1;text-align:center}
.tablewrap{overflow:auto;border:1px solid var(--line);background:#fff;margin:8px 0}
.tablewrap.tall{max-height:520px}
.tablewrap thead th{position:sticky;top:0;z-index:1}
.sub{display:block;font-weight:400;color:var(--muted);font-size:10px;line-height:1.2}
.table-note{color:var(--muted);font-size:11.5px;margin:6px 0}
details{background:#fff;border:1px solid var(--line);border-radius:8px;margin:8px 0;padding:0 12px}
summary{cursor:pointer;padding:9px 0;font-weight:600;font-size:13px}
summary .muted{font-weight:400}
details.section>summary{font-size:15px;font-weight:650;padding:11px 0}
details.section[open]>summary{border-bottom:1px solid var(--line);margin-bottom:6px}
details.section .tablewrap{margin-top:4px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));
gap:0 22px;margin:6px 0 12px}
.grid2 div{display:flex;justify-content:space-between;gap:12px;border-bottom:1px dashed #eef2f7;
padding:4px 0;font-size:12px}
.grid2 span:first-child{color:var(--muted)}
.grid2 span:last-child{font-variant-numeric:tabular-nums;text-align:right;word-break:break-all}
ul.notes{margin:6px 0;padding-left:20px}
ul.notes li{margin:3px 0;font-size:12px}
code{background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:12px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
footer{margin-top:26px;color:var(--muted);font-size:11.5px;border-top:1px solid var(--line);padding-top:10px}
.tag{display:inline-block;padding:1px 6px;border-radius:4px;background:#f1f5f9;font-size:11px}
.tag.ok{background:#dcfce7;color:#166534}.tag.warn{background:#fef3c7;color:#92400e}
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


def _ms(value: Any) -> str:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return "—"
    return f"{_fmt(float(value), 2)} ms"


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


def _instance_rows(output_dir: Path, records: list[dict[str, Any]], result: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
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
    failed = {str(x.get("instance_id")): str(x.get("error") or "") for x in (result.get("metadata") or {}).get("failed_instances") or [] if isinstance(x, dict)}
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
        return '<p class="table-note">尚无实例明细（未产生 predictions 或代理明细）。</p>', []
    rows: list[str] = []
    for iid in ids:
        recs = by_instance.get(iid, [])
        ttfts = [float(r["ttft_ms"]) for r in recs if isinstance(r.get("ttft_ms"), (int, float))]
        tpots = [float(r["tpot_ms"]) for r in recs if isinstance(r.get("tpot_ms"), (int, float))]
        tokens = [int(r["output_tokens"]) for r in recs if isinstance(r.get("output_tokens"), (int, float))]
        trajectory = output_dir / "raw" / "agent" / f"{_safe_iid(iid)}.traj.json"
        exit_status = ""
        if trajectory.is_file():
            traj = _read_json(trajectory)
            exit_status = str((traj.get("info") or {}).get("exit_status") or "")
        if iid in failed:
            outcome = _tag("failed", "warn")
        elif exit_status == "Submitted":
            outcome = _tag("submitted", "ok")
        elif iid in predictions:
            outcome = _tag(exit_status or "finished")
        else:
            outcome = _tag("no prediction")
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
            f'<td class="n">{_fmt(len(recs), 0)}</td>'
            f'<td class="n">{_fmt(_median(ttfts))}</td>'
            f'<td class="n">{_fmt(_median(tpots))}</td>'
            f'<td class="n">{_fmt(sum(tokens) if tokens else None, 0)}</td>'
            f'<td class="n">{_fmt(patch_bytes, 0)}</td>'
            f'<td>{traj_cell}</td>'
            "</tr>"
        )
    table = (
        '<div class="tablewrap"><table><thead><tr>'
        '<th class="left">Instance</th><th>状态</th><th>模型请求</th><th>TTFT P50 ms</th>'
        '<th>TPOT P50 ms</th><th>输出 tokens</th><th>patch bytes</th><th>轨迹</th>'
        "</tr></thead><tbody>" + "".join(rows) + "</tbody></table></div>"
    )
    return table, [{"iid": iid} for iid in ids]


def _request_rows(records: list[dict[str, Any]], limit: int = 200) -> str:
    if not records:
        return '<p class="table-note">没有逐请求明细（raw/llm-requests.jsonl 不存在或为空）。</p>'
    rows: list[str] = []
    for rec in records[:limit]:
        error = rec.get("error_type") or ""
        status = rec.get("status")
        status_cell = _fmt(status, 0) + (f" {_tag(str(error), 'warn')}" if error else "")
        source = rec.get("token_count_source") or "—"
        rows.append(
            "<tr>"
            f'<td class="left"><code>{html.escape(str(rec.get("instance_id") or "—"))}</code></td>'
            f'<td class="left">{html.escape(str(rec.get("api") or "—"))}</td>'
            f'<td class="left">{html.escape(str(rec.get("model") or "—"))}</td>'
            f'<td>{_fmt(rec.get("stream"))}</td>'
            f'<td>{status_cell}</td>'
            f'<td class="n">{_fmt(rec.get("ttft_ms"))}</td>'
            f'<td class="n">{_fmt(rec.get("ttft_visible_ms"))}</td>'
            f'<td class="n">{_fmt(rec.get("ttft_reasoning_ms"))}</td>'
            f'<td class="n">{_fmt(rec.get("tpot_ms"))}</td>'
            f'<td class="n">{_fmt(rec.get("e2e_ms"))}</td>'
            f'<td class="n">{_fmt(rec.get("output_tokens"), 0)}</td>'
            f'<td class="left">{html.escape(str(source))}</td>'
            "</tr>"
        )
    more = f'<p class="table-note">仅显示前 {limit}/{len(records)} 条；完整明细见 <a href="raw/llm-requests.jsonl">raw/llm-requests.jsonl</a>。</p>' if len(records) > limit else ""
    return (
        '<div class="tablewrap tall"><table><thead><tr>'
        '<th class="left">Instance</th><th class="left">API</th><th class="left">Model</th>'
        '<th>Stream</th><th>Status</th><th>TTFT</th><th>TTFT visible</th><th>TTFT reasoning</th>'
        '<th>TPOT</th><th>E2E</th><th>Output tokens</th><th class="left">Token source</th>'
        "</tr></thead><tbody>" + "".join(rows) + "</tbody></table></div>" + more
    )


def _workload_rows(result: dict[str, Any]) -> str:
    workload = result.get("workload") if isinstance(result.get("workload"), dict) else {}
    metadata = result.get("metadata") if isinstance(result.get("metadata"), dict) else {}
    items: list[tuple[str, Any]] = [
        ("任务 ID", result.get("task_id")),
        ("模型", workload.get("model") or metadata.get("model")),
        ("模型入口", workload.get("served_url")),
        ("数据集", workload.get("dataset_path")),
        ("Split", workload.get("split")),
        ("环境", workload.get("environment_class") or "k8s (swe-bench-service)"),
        ("实例 total / completed / submitted / failed", f'{_fmt(workload.get("instances_total"), 0)} / {_fmt(workload.get("instances_completed"), 0)} / {_fmt(workload.get("instances_submitted"), 0)} / {_fmt(workload.get("instances_failed"), 0)}'),
        ("Step limit", workload.get("step_limit")),
        ("Rollout / 评测并发", f'{_fmt(workload.get("rollout_parallel"), 0)} / {_fmt(workload.get("max_parallel"), 0)}' if workload.get("rollout_parallel") is not None else None),
        ("Include usage", workload.get("include_usage")),
        ("Tokenizer", workload.get("tokenizer") or metadata.get("tokenizer_path")),
        ("Agent", f'{metadata.get("agent") or "mini-swe-agent"} {metadata.get("agent_version") or ""}'.strip()),
        ("性能汇总可用", metadata.get("perf_summary_available")),
        ("性能请求明细数", metadata.get("perf_requests_count")),
    ]
    parts = []
    for label, value in items:
        if value is None or value == "":
            continue
        parts.append(
            f'<div><span>{html.escape(label)}</span><span>{html.escape(str(value))}</span></div>'
        )
    return "".join(parts)


def write_result_html(
    out: str | Path,
    result: dict[str, Any],
    summary: dict[str, Any] | None = None,
    records: list[dict[str, Any]] | None = None,
) -> Path:
    """Write result.html next to result.json and return its path."""
    output_dir = Path(out)
    if summary is None:
        summary = _read_json(output_dir / "raw" / "llm-summary.json")
    if records is None:
        records = _read_records(output_dir / "raw" / "llm-requests.jsonl")
    eval_summary = _read_json(output_dir / "raw" / "results.json")
    eval_instances = _read_records(output_dir / "raw" / "instances.jsonl")
    status = str(result.get("status") or "unknown")
    status_cls = "ok" if status == "succeeded" else "bad"
    metrics = summary.get("metrics") if isinstance(summary.get("metrics"), dict) else {}
    tokens = summary.get("tokens") if isinstance(summary.get("tokens"), dict) else {}
    total = summary.get("total_requests")
    error_count = summary.get("error_requests")
    error_rate = summary.get("error_rate")
    ttft = metrics.get("ttft_ms") if isinstance(metrics.get("ttft_ms"), dict) else {}
    tpot = metrics.get("tpot_ms") if isinstance(metrics.get("tpot_ms"), dict) else {}
    e2e = metrics.get("e2e_ms") if isinstance(metrics.get("e2e_ms"), dict) else {}
    if total is None:
        total = len(records)
    workload = result.get("workload") if isinstance(result.get("workload"), dict) else {}
    instances = workload.get("instances_completed")
    submitted = workload.get("instances_submitted")
    failed = workload.get("instances_failed")
    tiles = [
        ("实例完成 / 提交", f"{_fmt(instances, 0)} / {_fmt(submitted, 0)}", f"失败 {_fmt(failed, 0)}"),
        ("模型请求数", _fmt(total, 0), f"错误 {_fmt(error_count, 0)}" if total else "代理汇总不可用"),
        ("错误率", f"{_fmt(float(error_rate) * 100, 2)}%" if isinstance(error_rate, (int, float)) else "—", "全部被观测请求"),
        ("TTFT P50 / P95", f"{_fmt(ttft.get('p50'))} / {_fmt(ttft.get('p95'))} ms", "首个任意 token-bearing 输出"),
        ("TPOT P50 / P95", f"{_fmt(tpot.get('p50'))} / {_fmt(tpot.get('p95'))} ms", "(e2e − ttft)/(output_tokens − 1)"),
        ("E2E P50 / P95", f"{_fmt(e2e.get('p50'))} / {_fmt(e2e.get('p95'))} ms", "streaming tool calls"),
        ("输出 tokens", _fmt(tokens.get("output_tokens"), 0), f"input {_fmt(tokens.get('input_tokens'), 0)}"),
        ("Runner 耗时", _fmt(result.get("duration_ms"), 0) + " ms", str(result.get("finished_at") or "")),
    ]
    if eval_summary:
        eval_total = eval_summary.get("total_instances")

        def pct(key: str) -> str:
            num = eval_summary.get(key)
            if isinstance(num, (int, float)) and not isinstance(num, bool) and isinstance(eval_total, (int, float)) and eval_total > 0:
                return f"{num / eval_total * 100:g}%"
            return "—"

        tiles.insert(1, ("SWE-bench resolved", pct("resolved_instances"),
                         f"resolved {_fmt(eval_summary.get('resolved_instances'), 0)} / {_fmt(eval_total, 0)}"))
        tiles.insert(2, ("完成率 / 空补丁", f"{pct('completed_instances')} / {pct('empty_patch_instances')}",
                         f"infra {pct('infra_failure_instances')} · error {_fmt(eval_summary.get('error_instances'), 0)}"))
    kpis = "".join(
        f'<div class="kpi"><span class="kpi-label">{html.escape(label)}</span>'
        f'<span class="kpi-value">{html.escape(value)}</span>'
        f'<span class="kpi-hint">{html.escape(hint)}</span></div>'
        for label, value, hint in tiles
    )
    instance_table, instance_ids = _instance_rows(output_dir, records, result)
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
            if eval_rows else '<p class="table-note">评测没有逐实例记录。</p>'
        )
        eval_metrics_rows = []
        for label, key in (
            ("resolve 率", "resolved_rate"),
            ("完成率", "completed_rate"),
            ("infra failure 率", "infra_failure_rate"),
            ("空补丁率", "empty_patch_rate"),
        ):
            value = next((m.get("value") for m in result.get("metrics", [])
                          if isinstance(m, dict) and m.get("name") == key), None)
            eval_metrics_rows.append(
                f'<tr><th class="rowhead">{label}</th><td class="n">{_fmt(float(value) * 100, 2) + "%" if isinstance(value, (int, float)) else "—"}</td></tr>'
            )
        eval_section = (
            f'<details class="section"{" open" if eval_count <= 20 else ""}>'
            f"<summary>SWE-bench 质量评测（{eval_count} 个实例）</summary>"
            '<p class="table-note">同一 Runner 在 rollout 后自动提交 predictions.jsonl 给 swe-bench-service，'
            '由服务在 K8s 实例 Pod 中运行官方测试。未通过测试是质量结果，不是 Runner 失败。</p>'
            '<div class="grid2"><div class="tablewrap tight" style="border:0"><table><tbody>'
            + "".join(eval_metrics_rows)
            + "</tbody></table></div></div>" + eval_table
            + "</details>"
        )
    notes = [x.strip() for x in str(result.get("notes") or "").split(";") if x.strip()]
    error = result.get("error") if isinstance(result.get("error"), dict) else None
    notes_html = ""
    if error:
        notes_html += f'<li><b>{html.escape(str(error.get("code") or "ERROR"))}</b>：{html.escape(str(error.get("message") or ""))}</li>'
    if not summary:
        notes_html += '<li>未读取到性能代理汇总（raw/llm-summary.json 不存在或不可用）；无法展示 LLM 性能指标。</li>'
    notes_html += "".join(f"<li>{html.escape(note)}</li>" for note in notes)
    notes_section = (
        f'<details class="section" open><summary>说明</summary><ul class="notes">{notes_html}</ul></details>'
        if notes_html else ""
    )
    model_table = ""
    by_model = summary.get("by_model") if isinstance(summary.get("by_model"), dict) else {}
    if len(by_model) > 1:
        model_rows = []
        for model, data in sorted(by_model.items()):
            mttft = ((data.get("metrics") or {}).get("ttft_ms") or {}) if isinstance(data, dict) else {}
            mtpot = ((data.get("metrics") or {}).get("tpot_ms") or {}) if isinstance(data, dict) else {}
            model_rows.append(
                f"<tr><td class=\"left\">{html.escape(str(model))}</td><td>{_fmt(data.get('total_requests'), 0)}</td>"
                f"<td>{_fmt(data.get('error_rate'))}</td><td>{_fmt(mttft.get('p50'))}</td><td>{_fmt(mtpot.get('p50'))}</td></tr>"
            )
        model_table = (
            '<h3>按模型</h3><div class="tablewrap"><table><thead><tr><th class="left">Model</th>'
            '<th>请求</th><th>错误率</th><th>TTFT P50 ms</th><th>TPOT P50 ms</th></tr></thead><tbody>'
            + "".join(model_rows) + "</tbody></table></div>"
        )
    request_count = len(records)
    request_section = (
        f'<details class="section"{" open" if request_count <= 20 else ""}>'
        f"<summary>逐请求明细（{request_count} 条；显示前 {min(200, request_count)} 条）</summary>"
        + _request_rows(records)
        + "</details>"
    )
    perf_section = (
        f'<details class="section" open><summary>LLM API 性能（{len(records)} 个被代理请求）</summary>'
        '<p class="table-note">TTFT = 首个 token-bearing 事件（content、reasoning 或 tool_calls）；'
        'TPOT 只在流式且 output_tokens &gt; 1 时可计算。— 表示缺失，不造 0。单位：ms（吞吐除外）。</p>'
        + (_metric_rows(summary) if summary else '<p class="table-note">没有性能汇总。</p>')
        + model_table
        + "</details>"
    )
    workload_section = (
        '<details class="section" open><summary>负载口径与运行信息</summary>'
        '<div class="grid2">' + _workload_rows(result) + "</div></details>"
    )
    html_doc = "".join(
        [
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
            '<meta name="viewport" content="width=device-width, initial-scale=1">',
            "<title>SWE-bench · 解题、评测与 LLM API 性能报告</title><style>",
            _STYLE,
            "</style></head><body><main>",
            "<h1>SWE-bench · 解题、评测与 LLM API 性能报告</h1>",
            f'<p><span class="badge {status_cls}">{html.escape(status)}</span> '
            f'<span class="muted">task={html.escape(str(result.get("task_id") or "local"))} · '
            f'attempt={html.escape(str(result.get("attempt_no") or "?"))} · '
            f'runner_seq={html.escape(str(result.get("runner_seq") or "?"))} · '
            f'runner v{html.escape(str((result.get("runner") or {}).get("version") or "?"))} · '
            f'duration {_fmt(result.get("duration_ms"), 0)} ms · '
            f'{_fmt(len(records), 0)} 个要求被代理记录的模型请求</span></p>',
            f'<div class="kpis">{kpis}</div>',
            instance_section,
            eval_section,
            perf_section,
            request_section,
            workload_section,
            notes_section,
            '<footer>自包含报告：数据来自 result.json、raw/llm-summary.json、raw/llm-requests.jsonl、'
            'raw/results.json、raw/instances.jsonl、predictions.jsonl 与 raw/agent；无 CDN/JS/外部字体依赖。'
            '质量评测与 LLM 性能指标由同一个 swe-bench Runner 产出。</footer>',
            "</main></body></html>",
        ]
    )
    path = output_dir / "result.html"
    path.write_text(html_doc, encoding="utf-8")
    return path
