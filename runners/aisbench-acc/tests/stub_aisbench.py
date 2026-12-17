#!/usr/bin/env python3
"""离线冒烟用的假 ais_bench（精度模式）。

只为验证「Runner 怎么调 ais_bench、怎么解析它的产物」，不模拟任何模型行为。
真 ais_bench 会把汇总写成 `<output_dir>/<dataset>/results/*.csv`；这里照那个结构造
一份最小产物，让 run_acc.py 的 collect_scores 走完整条解析链路。

失败模式（环境变量）：
  STUB_AISBENCH_EXIT=1    直接非零退出
  STUB_AISBENCH_EMPTY=1   退出 0 但不写任何产物（验证「没分数 = 失败」）
  STUB_AISBENCH_SLEEP=秒  执行前睡眠（验证超时）
  STUB_AISBENCH_SCORE_MAP={"数据集名":"0.1234"}  按数据集给不同分数（验证多组断言）
  STUB_AISBENCH_GROUP_SCORE_MAP={"1":"0.1111","2":"0.2222"}  按组给不同分数
    （组号从 --work-dir 路径里的 acc_out/g<组>/ 推导；同一数据集跨组也能验值）
  STUB_AISBENCH_FAIL_DATASETS=ds1,ds2            只让这些数据集非零退出（验证组隔离）
"""

import csv
import json
import os
import re
import sys
import time


def find(args, flag, default=None):
    for index, item in enumerate(args):
        if item == flag and index + 1 < len(args):
            return args[index + 1]
        if item.startswith(flag + "="):
            return item.split("=", 1)[1]
    return default


def group_from_work_dir(path):
    """多组时 --work-dir 形如 .../acc_out/g<组>/ds<i>_<dataset>，取出组号；单组返回 0。"""
    parts = os.path.normpath(path or "").replace("\\", "/").split("/")
    for part in reversed(parts):
        match = re.fullmatch(r"g(\d+)", part)
        if match:
            return int(match.group(1))
    return 0


def main(argv):
    exit_code = int(os.environ.get("STUB_AISBENCH_EXIT", "0"))
    empty = os.environ.get("STUB_AISBENCH_EMPTY") == "1"
    sleep_for = float(os.environ.get("STUB_AISBENCH_SLEEP", "0"))
    fail_datasets = {
        item.strip() for item in os.environ.get("STUB_AISBENCH_FAIL_DATASETS", "").split(",")
        if item.strip()
    }
    score_map = {}
    try:
        loaded = json.loads(os.environ.get("STUB_AISBENCH_SCORE_MAP", "") or "{}")
        if isinstance(loaded, dict):
            score_map = loaded
    except ValueError:
        score_map = {}
    group_score_map = {}
    try:
        loaded_groups = json.loads(os.environ.get("STUB_AISBENCH_GROUP_SCORE_MAP", "") or "{}")
        if isinstance(loaded_groups, dict):
            group_score_map = {str(key): value for key, value in loaded_groups.items()}
    except ValueError:
        group_score_map = {}

    print("[stub-ais_bench acc] argv: %s" % " ".join(argv))
    if sleep_for > 0:
        time.sleep(sleep_for)
    if exit_code != 0:
        print("[stub-ais_bench acc] 模拟失败，退出码 %d" % exit_code)
        return exit_code

    dataset = find(argv, "--datasets", "stub_dataset")
    if dataset in fail_datasets:
        print("[stub-ais_bench acc] 模拟数据集 %s 失败" % dataset)
        return 3
    if empty:
        print("[stub-ais_bench acc] 模拟「跑完了但没写产物」")
        return 0

    model = find(argv, "--models", "stub_model")
    output_dir = find(argv, "--work-dir") or os.getcwd()
    mode = find(argv, "--mode", "all")
    group = group_from_work_dir(output_dir)
    if group and str(group) in group_score_map:
        score = str(group_score_map[str(group)])
    else:
        score = str(score_map.get(dataset, "0.8750"))

    # 照真 ais_bench 的布局：<work_dir>/results/<dataset>.csv
    # （Runner 的 collect_scores 在 --work-dir 下找 results/**/*.csv）
    ds_dir = os.path.join(output_dir, "results")
    os.makedirs(ds_dir, exist_ok=True)

    rows = [
        # dataset, version, metric, mode, model, score
        (dataset, "stub", "accuracy", mode, model, score),
        (dataset, "stub", "score", mode, model, score),
    ]
    csv_path = os.path.join(ds_dir, "%s.csv" % dataset)
    with open(csv_path, "w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["dataset", "version", "metric", "mode", "type", "model", "score"])
        for row in rows:
            writer.writerow(list(row[:5]) + [row[5]])

    # 同时写一份 results JSON（验证 JSON 兜底路径）
    json_dir = os.path.join(output_dir, "results")
    with open(os.path.join(json_dir, "%s.json" % dataset), "w", encoding="utf-8") as handle:
        json.dump({dataset: {"accuracy": float(score), "num": 1319}}, handle,
                  ensure_ascii=False, indent=2)

    print("[stub-ais_bench acc] wrote %s" % csv_path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
