#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""离线冒烟用的 evalscope CLI 桩：只复现参数面与 reports 产物形状。

环境变量故障注入（仅供测试）：
  STUB_FAIL_WORKDIR_CONTAINS  工作目录包含该子串时跳过所有报告并以 1 退出
  STUB_SKIP_DATASETS          逗号分隔的数据集：只为其余数据集写报告
  STUB_EXIT_CODE              写完报告后的退出码（默认 0）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("command", nargs="?")
    parser.add_argument("--model", default="")
    parser.add_argument("--api-url", default="")
    parser.add_argument("--api-key", default="")
    parser.add_argument("--datasets", nargs="+", default=[])
    parser.add_argument("--dataset-args", default="{}")
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--no-timestamp", action="store_true")
    parser.add_argument("--eval-batch-size", type=int, default=1)
    parser.add_argument("--eval-type", default="")
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--ignore-errors", action="store_true")
    parser.add_argument("--generation-config", default="{}")
    parser.add_argument("--seed", type=int, default=None)
    parser.add_argument("--repeats", type=int, default=None)
    parser.add_argument("--no-collect-perf", action="store_true")
    args, unknown = parser.parse_known_args(argv)

    work_dir = Path(args.work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    reports_dir = work_dir / "reports"
    model_dir = reports_dir / (args.model.replace("/", "_") or "model")
    model_dir.mkdir(parents=True, exist_ok=True)
    (work_dir / "predictions" / (args.model.replace("/", "_") or "model")).mkdir(parents=True, exist_ok=True)
    (work_dir / "logs").mkdir(parents=True, exist_ok=True)
    (work_dir / "configs").mkdir(parents=True, exist_ok=True)

    skip = {x.strip() for x in os.environ.get("STUB_SKIP_DATASETS", "").split(",") if x.strip()}
    fail_contains = os.environ.get("STUB_FAIL_WORKDIR_CONTAINS", "")
    fail_this_group = bool(fail_contains and fail_contains in str(work_dir).replace("\\", "/"))
    dataset_args = json.loads(args.dataset_args or "{}")
    num = args.limit if args.limit and args.limit > 0 else 2

    for dataset in args.datasets:
        if fail_this_group or dataset in skip:
            continue
        if dataset == "mmlu":
            subsets = [
                {"name": "abstract_algebra", "score": 0.5, "num": num, "num_correct": num // 2,
                 "metadata": None, "is_aggregate": False},
                {"name": "anatomy", "score": 0.25, "num": num, "num_correct": max(1, num // 4),
                 "metadata": None, "is_aggregate": False},
            ]
        else:
            subsets = [{"name": "default", "score": 0.5, "num": num, "num_correct": num // 2,
                        "metadata": None, "is_aggregate": False}]
        metric = {
            "identity": {"name": "accuracy", "aggregation": "mean", "dimensions": {}},
            "legacy_name": None,
            "num": num,
            "num_correct": max(0, num // 2),
            "score": 0.5,
            "macro_score": 0.5,
            "categories": [{"name": ["default"], "num": num, "num_correct": max(0, num // 2),
                            "score": 0.5, "macro_score": 0.5, "subsets": subsets}],
            "semantics": {"kind": "quality", "raw_unit": None, "display_kind": "percent"},
        }
        report = {
            "schema_version": 2,
            "name": f"{args.model}@{dataset}",
            "dataset_name": dataset,
            "dataset_pretty_name": dataset.upper(),
            "model_name": args.model,
            "metrics": [metric],
            "analysis": "",
            "perf_metrics": {},
            "primary_metric_identity": {"name": "accuracy", "aggregation": "mean", "dimensions": {}},
            "primary_metric_unavailable_reason": None,
            "judge_summary": None,
            "execution_summary": {
                "requested": num, "succeeded": num, "errored": 0, "incomplete": False,
                "subsets": {"default": {"requested": num, "succeeded": num, "errored": 0}},
            },
            "num": num,
        }
        (model_dir / f"{dataset}.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        (work_dir / "predictions" / (args.model.replace("/", "_") or "model") /
         f"{dataset}_default.jsonl").write_text(
            json.dumps({"dataset": dataset, "sample": 1}) + "\n", encoding="utf-8")
        (work_dir / "configs" / "task_config.yaml").write_text(
            f"model: {args.model}\ndatasets:\n- {dataset}\n", encoding="utf-8")
        (work_dir / "logs" / "eval_log.log").write_text(
            f"stub evaluation finished: {dataset}\n", encoding="utf-8")

    (reports_dir / "report.html").write_text(
        "<!doctype html><html><body><h1>stub evalscope report</h1></body></html>", encoding="utf-8")
    (work_dir / "stub-debug.json").write_text(json.dumps({
        "command": args.command,
        "model": args.model,
        "api_url": args.api_url,
        "api_key_in_argv": bool(args.api_key),
        "evalscope_api_key_present": bool(os.environ.get("EVALSCOPE_API_KEY")),
        "datasets": args.datasets,
        "dataset_args": dataset_args,
        "batch_size": args.eval_batch_size,
        "eval_type": args.eval_type,
        "limit": args.limit,
        "ignore_errors": args.ignore_errors,
        "generation_config": json.loads(args.generation_config or "{}"),
        "seed": args.seed,
        "repeats": args.repeats,
        "collect_perf": not args.no_collect_perf,
        "unknown": unknown,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    if fail_this_group:
        return 1
    return int(os.environ.get("STUB_EXIT_CODE", "0") or 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
