#!/usr/bin/env python3
"""从 summary.json + evidence/**/out/result.json 生成人类可读的验收报表。

产出（均在本目录）：
  - acceptance-results.csv   30 个用例的验收总览（UTF-8 BOM，Excel 可直接打开）
  - acceptance-metrics.csv   所有用例 metrics 的长表（runner/case/group/metric/statistic/value/unit/labels）
  - acceptance-report.html   自包含 HTML 报告（可直接浏览器打开，无脚本/外链）
"""
from __future__ import annotations

import csv
import html
import json
from collections import defaultdict
from pathlib import Path

SNAP = Path(__file__).resolve().parent


def load_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def rel(path: Path) -> str:
    return path.relative_to(SNAP).as_posix()


def artifact_links(runner: str, case: str, out: Path) -> list[tuple[str, str]]:
    links: list[tuple[str, str]] = []
    for name in ("result.json", "result.csv", "result.html", "accuracy_result.csv",
                 "prefix_bench_result.csv", "deploy-state.json", "exports.env"):
        path = out / name
        if path.is_file():
            links.append((name, rel(path)))
    if runner == "endpoint-probe" and (out / "requests.jsonl").is_file():
        links.append(("requests.jsonl", rel(out / "requests.jsonl")))
    if runner == "sleep" and (out / "logs/sleep.log").is_file():
        links.append(("sleep.log", rel(out / "logs/sleep.log")))
    if runner == "genet-clean" and (out / "logs/clean.log").is_file():
        links.append(("clean.log", rel(out / "logs/clean.log")))
    return links


def main() -> int:
    summary = load_json(SNAP / "summary.json")
    if not summary:
        raise SystemExit("summary.json 不存在或无法解析，请先运行 harness.py")
    cases = summary.get("cases") or []

    # ---------- acceptance-results.csv ----------
    result_rows = []
    for c in cases:
        evidence_dir = SNAP / "evidence" / c["runner"] / c["case"]
        out = evidence_dir / "out"
        result = load_json(out / "result.json") or {}
        state = load_json(out / "deploy-state.json") or {}
        rs = c.get("result_summary") or {}
        ds = c.get("deploy_state") or {}
        links = artifact_links(c["runner"], c["case"], out)
        result_rows.append({
            "runner": c["runner"],
            "case": c["case"],
            "description": c["description"],
            "input": (c.get("input") or "").replace("\r", ""),
            "exit_code": c.get("exit_code"),
            "expected_exit": c.get("expected_exit"),
            "result": "PASS" if c.get("ok") else "FAIL",
            "status": rs.get("status") or ds.get("phase") or "",
            "error_code": rs.get("error_code") or ((ds.get("failure") or {}).get("code")) or "",
            "metrics_count": rs.get("metrics_count", 0),
            "metric_groups": ",".join(str(g) for g in (rs.get("metric_groups") or [])),
            "notes": (rs.get("notes") or "").replace("\n", " "),
            "evidence_dir": rel(evidence_dir),
            "artifacts": ";".join(f"{name}={path}" for name, path in links),
        })
    with (SNAP / "acceptance-results.csv").open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(result_rows[0].keys()))
        writer.writeheader()
        writer.writerows(result_rows)

    # ---------- acceptance-metrics.csv ----------
    metric_rows = []
    for c in cases:
        out = SNAP / "evidence" / c["runner"] / c["case"] / "out"
        result = load_json(out / "result.json") or {}
        for metric in result.get("metrics") or []:
            labels = metric.get("labels") or {}
            metric_rows.append({
                "runner": c["runner"],
                "case": c["case"],
                "group": labels.get("group", ""),
                "metric": metric.get("name", ""),
                "statistic": metric.get("statistic", ""),
                "value": metric.get("value", ""),
                "unit": metric.get("unit", ""),
                "sample_size": metric.get("sample_size", ""),
                "labels": json.dumps(labels, ensure_ascii=False, sort_keys=True),
            })
    with (SNAP / "acceptance-metrics.csv").open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=[
            "runner", "case", "group", "metric", "statistic", "value", "unit",
            "sample_size", "labels",
        ])
        writer.writeheader()
        writer.writerows(metric_rows)

    # ---------- acceptance-report.html ----------
    e = html.escape
    by_runner: dict[str, list[dict]] = defaultdict(list)
    for row in result_rows:
        by_runner[row["runner"]].append(row)

    parts: list[str] = []
    parts.append("<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">")
    parts.append("<title>Runner 多行 JSONL / input_cardinality 端到端验收报告</title>")
    parts.append("""<style>
:root { color-scheme: light; }
body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 24px auto; max-width: 1500px; padding: 0 20px; color: #1f2937; line-height: 1.55; }
h1 { font-size: 24px; margin-bottom: 4px; }
h2 { font-size: 18px; margin-top: 28px; border-bottom: 1px solid #e5e7eb; padding-bottom: 6px; }
h3 { font-size: 15px; margin: 18px 0 6px; }
.meta { color: #6b7280; font-size: 13px; margin-bottom: 14px; }
.summary { display: flex; gap: 12px; flex-wrap: wrap; margin: 14px 0 20px; }
.card { border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 16px; min-width: 130px; background: #f9fafb; }
.card .num { font-size: 22px; font-weight: 600; }
.card .label { font-size: 12px; color: #6b7280; }
.pass { color: #047857; font-weight: 600; } .fail { color: #b91c1c; font-weight: 600; }
table { border-collapse: collapse; width: 100%; font-size: 13px; margin: 8px 0 18px; }
th, td { border: 1px solid #e5e7eb; padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: #f3f4f6; font-weight: 600; position: sticky; top: 0; }
tr:nth-child(even) td { background: #fafafa; }
code, .mono { font-family: Consolas, "SFMono-Regular", Menlo, monospace; font-size: 12px; }
pre { background: #f3f4f6; padding: 8px; border-radius: 6px; overflow: auto; white-space: pre-wrap; word-break: break-all; font-size: 12px; }
details { margin: 6px 0 14px; }
summary { cursor: pointer; font-weight: 600; font-size: 13px; color: #1d4ed8; }
a { color: #1d4ed8; text-decoration: none; } a:hover { text-decoration: underline; }
.tag { display: inline-block; padding: 0 6px; border-radius: 999px; background: #eef2ff; color: #3730a3; font-size: 12px; margin-right: 4px; }
.small { font-size: 12px; color: #6b7280; }
td.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
</style></head><body>""")
    parts.append("<h1>Runner 多行 JSONL / input_cardinality 端到端验收报告</h1>")
    parts.append(
        f"<div class=\"meta\">基线 {e(str(summary.get('base_commit') or ''))} · 生成 {e(str(summary.get('generated_at') or ''))} · "
        "环境 WSL Python 3.12 + 离线 mock/stub（无 Docker/GPU/外网）</div>")
    parts.append("<div class=\"summary\">")
    for num, label, cls in (
        (summary.get("total", 0), "用例总数", ""),
        (summary.get("passed", 0), "通过", "pass"),
        (summary.get("failed", 0), "失败", "fail" if summary.get("failed") else ""),
        (len(metric_rows), "指标行数", ""),
    ):
        parts.append(f"<div class=\"card\"><div class=\"num {cls}\">{e(str(num))}</div><div class=\"label\">{e(label)}</div></div>")
    parts.append("</div>")
    parts.append("<p class=\"small\">每个用例的原始输入、stdout/stderr、完整产物与断言见 <code>evidence/</code>；"
                 "机器可读清单见 <code>summary.json</code>；复现脚本见 <code>harness.py</code>。</p>")

    parts.append("<h2>各 Runner 汇总</h2><table><thead><tr>"
                 "<th>Runner</th><th>用例数</th><th>通过</th><th>单组</th><th>多组</th><th>拒绝/预检</th></tr></thead><tbody>")
    for runner, rows in by_runner.items():
        kinds = [r["case"] for r in rows]
        has_single = any(k.startswith("single") for k in kinds)
        has_multi = any(k.startswith("multi") and "invalid" not in k and "rejected" not in k for k in kinds)
        has_reject = any("invalid" in k or "rejected" in k or "partial" in k for k in kinds)
        parts.append(
            f"<tr><td><code>{e(runner)}</code></td><td class=\"num\">{len(rows)}</td>"
            f"<td class=\"num pass\">{sum(1 for r in rows if r['result']=='PASS')}</td>"
            f"<td>{'✓' if has_single else '—'}</td><td>{'✓' if has_multi else '—'}</td><td>{'✓' if has_reject else '—'}</td></tr>")
    parts.append("</tbody></table>")

    parts.append("<h2>全部用例结果</h2><table><thead><tr>"
                 "<th>结果</th><th>Runner</th><th>用例</th><th>说明</th><th>exit</th><th>status / error</th>"
                 "<th>metrics</th><th>group</th><th>产物（相对本报告）</th></tr></thead><tbody>")
    for row in result_rows:
        links = row["artifacts"]
        link_html = []
        if links:
            for item in links.split(";"):
                if "=" in item:
                    name, path = item.split("=", 1)
                    link_html.append(f"<a href=\"{e(path)}\">{e(name)}</a>")
        parts.append(
            f"<tr><td class=\"{'pass' if row['result']=='PASS' else 'fail'}\">{row['result']}</td>"
            f"<td><code>{e(row['runner'])}</code></td><td><code>{e(row['case'])}</code></td>"
            f"<td>{e(row['description'])}</td><td class=\"num\">{e(str(row['exit_code']))}</td>"
            f"<td>{e(str(row['status'] or ''))}{(' / ' + e(row['error_code'])) if row['error_code'] else ''}</td>"
            f"<td class=\"num\">{e(str(row['metrics_count']))}</td><td>{e(row['metric_groups'])}</td>"
            f"<td>{' · '.join(link_html) if link_html else '—'}</td></tr>")
    parts.append("</tbody></table>")

    # 按 Runner 展开指标（人读）
    parts.append("<h2>按 Runner 查看指标明细</h2>")
    for runner, rows in by_runner.items():
        parts.append(f"<h3>{e(runner)}</h3>")
        for row in rows:
            out = SNAP / "evidence" / runner / row["case"] / "out"
            result = load_json(out / "result.json") or {}
            metrics = result.get("metrics") or []
            summary_line = (
                f"{row['case']} · {row['description']} · exit={row['exit_code']} · "
                f"status={row['status'] or '—'} · metrics={len(metrics)}")
            parts.append(f"<details{' open' if row['case'] in ('multi','multi-prefix','multi-perf','mixed-perf-prefix','multi-partial-fail','multi-partial-retryable') else ''}>"
                         f"<summary>{e(summary_line)}</summary>")
            if row.get("notes"):
                parts.append(f"<p class=\"small\">备注：{e(row['notes'])}</p>")
            if metrics:
                parts.append("<table><thead><tr><th>group</th><th>指标</th><th>statistic</th><th>值</th><th>单位</th>"
                             "<th>sample_size</th><th>labels</th></tr></thead><tbody>")
                for m in metrics[:200]:
                    labels = m.get("labels") or {}
                    parts.append(
                        f"<tr><td class=\"num\">{e(str(labels.get('group','')))}</td>"
                        f"<td><code>{e(str(m.get('name','')))}</code></td>"
                        f"<td>{e(str(m.get('statistic','')))}</td>"
                        f"<td class=\"num\">{e(str(m.get('value','')))}</td>"
                        f"<td>{e(str(m.get('unit','')))}</td>"
                        f"<td class=\"num\">{e(str(m.get('sample_size','') or ''))}</td>"
                        f"<td class=\"mono\">{e(json.dumps(labels, ensure_ascii=False, sort_keys=True))}</td></tr>")
                parts.append("</tbody></table>")
                if len(metrics) > 200:
                    parts.append(f"<p class=\"small\">仅展示前 200 条，共 {len(metrics)} 条；完整数据见 evidence 下 result.json 与 acceptance-metrics.csv。</p>")
            else:
                state = load_json(out / "deploy-state.json")
                if state:
                    parts.append(f"<pre>{e(json.dumps({'phase': state.get('phase'), 'failure': state.get('failure'), 'exports': state.get('exports')}, ensure_ascii=False, indent=2))}</pre>")
                if row.get("input"):
                    parts.append(f"<p class=\"small\">输入：<code>{e(row['input'][:600])}</code></p>")
            parts.append("</details>")
    parts.append("</body></html>")
    (SNAP / "acceptance-report.html").write_text("\n".join(parts), encoding="utf-8")

    print(f"acceptance-results.csv: {len(result_rows)} rows")
    print(f"acceptance-metrics.csv: {len(metric_rows)} metric rows")
    print("acceptance-report.html: written")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
