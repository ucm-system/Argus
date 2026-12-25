#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""evalscope-acc Runner 的离线单元回归（不调用真实 evalscope、不联网）。"""
from __future__ import annotations

import csv
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUNNER_DIR = HERE.parent

spec = importlib.util.spec_from_file_location("run_evalscope", RUNNER_DIR / "run_evalscope.py")
assert spec and spec.loader
runner = importlib.util.module_from_spec(spec)
sys.modules["run_evalscope"] = runner
spec.loader.exec_module(runner)

FAILS: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    if condition:
        print("PASS", name)
    else:
        print("FAIL", name, detail)
        FAILS.append(name)


def expect_param_error(name: str, fn) -> None:
    try:
        fn()
    except runner.ParamError:
        print("PASS", name)
    except Exception as exc:  # noqa: BLE001
        print("FAIL", name, f"预期 ParamError，实际 {type(exc).__name__}: {exc}")
        FAILS.append(name)
    else:
        print("FAIL", name, "没有抛 ParamError")
        FAILS.append(name)


def make_fake_base(root: Path, aliases: bool = False) -> Path:
    """造出通过 preflight 的最小目录；stub 不读内容。"""
    base = root / ("alias-base" if aliases else "base")
    for name, spec_info in runner.DATASET_SPECS.items():
        if aliases:
            if name == "arc":
                dirname = "ai2_arc"
            elif name == "arc_agi_2":
                dirname = "arc-agi-2"
            elif name == "general_fc":
                dirname = "GeneralFunctionCall-Test"
            elif name == "longbench_v2":
                dirname = "LongBench-v2"
            else:
                dirname = spec_info["dirs"][0]
        else:
            dirname = spec_info["dirs"][0]
        directory = base / dirname
        directory.mkdir(parents=True, exist_ok=True)
        if "file_candidates" in spec_info:
            (directory / spec_info["file_candidates"][0]).write_text("{}\n", encoding="utf-8")
        else:
            for required in spec_info.get("required", ()):
                (directory / required).mkdir(parents=True, exist_ok=True)
            for marker in spec_info.get("markers", ()):
                if any(ch in marker for ch in "*?["):
                    target = directory / marker.replace("*", "dummy")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text("fake\n", encoding="utf-8")
                else:
                    node = directory / marker
                    if not node.exists():
                        node.mkdir()
                break
    return base


with tempfile.TemporaryDirectory(prefix="evalscope-acc-tests-") as tmp_text:
    tmp = Path(tmp_text)

    # --- 1. 名字归一与排除项 ------------------------------------------------
    check("仓库目录名 ai2_arc → arc", runner.canonical_dataset_name("ai2_arc") == "arc")
    check("仓库目录名 arc-agi-2 → arc_agi_2",
          runner.canonical_dataset_name("arc-agi-2") == "arc_agi_2")
    check("仓库目录名 GeneralFunctionCall-Test → general_fc",
          runner.canonical_dataset_name("GeneralFunctionCall-Test") == "general_fc")
    check("仓库目录名 LongBench-v2 → longbench_v2",
          runner.canonical_dataset_name("LongBench-v2") == "longbench_v2")
    check("大小写不敏感", runner.canonical_dataset_name("GSM8K") == "gsm8k")
    check("多模态仓库别名 lmms-lab/CMMMU → cmmmu",
          runner.canonical_dataset_name("lmms-lab/CMMMU") == "cmmmu")
    check("多模态仓库别名 evalscope/MMMU_Pro → mmmu_pro",
          runner.canonical_dataset_name("evalscope/MMMU_Pro") == "mmmu_pro")
    check("多模态仓库别名 evalscope/GSM8K-V → gsm8k_v",
          runner.canonical_dataset_name("evalscope/GSM8K-V") == "gsm8k_v")
    check("多模态仓库别名 m-a-p/OmniBench → omni_bench",
          runner.canonical_dataset_name("m-a-p/OmniBench") == "omni_bench")
    check("多模态仓库别名 evalscope/SEED-Bench-2-Plus → seed_bench_2_plus",
          runner.canonical_dataset_name("evalscope/SEED-Bench-2-Plus") == "seed_bench_2_plus")
    check("多模态仓库别名 lmms-lab/DocVQA → docvqa",
          runner.canonical_dataset_name("lmms-lab/DocVQA") == "docvqa")
    expect_param_error("Chinese-SimpleQA 明确不支持",
                       lambda: runner.canonical_dataset_name("Chinese-SimpleQA"))
    expect_param_error("未知数据集被拒", lambda: runner.canonical_dataset_name("not_a_dataset"))

    # --- 2. 全部已收纳数据集都能在 alias 布局里解析 --------------------------
    alias_base = make_fake_base(tmp, aliases=True)
    records = [(1, {"datasets": list(runner.DATASET_SPECS.keys()), "dataset_base_path": str(alias_base),
                    "enable_multimodal": True})]
    cfgs = runner.normalize_records(records)
    check("已收纳 19 个数据集全部预检通过", len(cfgs) == 1 and
          len(cfgs[0]["resolved_datasets"]) == len(runner.DATASET_SPECS) == 19)
    resolved = {item["name"]: item for item in cfgs[0]["resolved_datasets"]}
    check("general_fc 的 dataset_id 指向 test.jsonl 文件",
          resolved["general_fc"]["kind"] == "file"
          and resolved["general_fc"]["source"].endswith("test.jsonl"))
    check("arc 使用 ai2_arc 目录", str(resolved["arc"]["source"]).endswith("ai2_arc"))
    check("longbench_v2 使用 LongBench-v2 目录",
          str(resolved["longbench_v2"]["source"]).endswith("LongBench-v2"))
    check("默认 batch_size=8 / limit=0 / ignore_errors=true",
          cfgs[0]["batch_size"] == 8 and cfgs[0]["limit"] == 0
          and cfgs[0]["ignore_errors"] is True)
    check("默认关闭多模态测试", runner.DEFAULTS["enable_multimodal"] is False)
    check("默认生成配置保持兼容（seed=42/temperature=0/top_p=1/retries=5/stream=false）",
          cfgs[0]["seed"] == 42 and cfgs[0]["temperature"] == 0.0
          and cfgs[0]["top_p"] == 1.0 and cfgs[0]["retries"] == 5
          and cfgs[0]["stream"] is False and cfgs[0]["collect_perf"] is True)
    check("默认 dataset_base_path 是 /mnt/private/dataset/evalscope",
          runner.DEFAULTS["dataset_base_path"] == "/mnt/private/dataset/evalscope")

    default_cfg = runner.normalize_records([(
        1, {"datasets": list(runner.DATASET_SPECS.keys()), "dataset_base_path": str(alias_base)}
    )])[0]
    multimodal_names = {
        "cmmmu", "mmmu_pro", "gsm8k_v", "omni_bench", "seed_bench_2_plus", "docvqa",
    }
    check("多模态默认 false：只运行文本数据集，多模态被跳过",
          default_cfg["enable_multimodal"] is False
          and set(default_cfg["skipped_datasets"]) == multimodal_names
          and set(default_cfg["active_datasets"]) == set(runner.DATASET_SPECS) - multimodal_names
          and len(default_cfg["resolved_datasets"]) == 13)
    expect_param_error(
        "仅选多模态且未开启开关被预检拒绝",
        lambda: runner.normalize_records([(
            1, {"datasets": ["cmmmu", "lmms-lab/DocVQA"], "dataset_base_path": str(alias_base)}
        )]),
    )

    # --- 3. 缺目录/缺文件/非绝对路径/空 datasets ------------------------------
    base = make_fake_base(tmp)
    expect_param_error(
        "缺少数据集目录被预检拒绝",
        lambda: runner.normalize_records([(1, {"datasets": ["not_a_dataset"], "dataset_base_path": str(base)})]),
    )
    empty_base = tmp / "empty-base"
    (empty_base / "gsm8k").mkdir(parents=True)
    expect_param_error(
        "空数据集目录被预检拒绝",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(empty_base)})]),
    )
    expect_param_error(
        "dataset_base_path 非绝对路径被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": "relative/path"})]),
    )
    expect_param_error(
        "datasets 空数组被拒",
        lambda: runner.normalize_records([(1, {"datasets": [], "dataset_base_path": str(base)})]),
    )
    expect_param_error(
        "缺少必填 datasets 被拒",
        lambda: runner.normalize_records([(1, {"batch_size": 8, "dataset_base_path": str(base)})]),
    )
    expect_param_error(
        "未知字段被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "oops": 1})]),
    )
    expect_param_error(
        "batch_size<=0 被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "batch_size": 0})]),
    )
    expect_param_error(
        "limit<0 被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "limit": -1})]),
    )
    expect_param_error(
        "repeats<1 被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "repeats": 0})]),
    )
    expect_param_error(
        "temperature>2 被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "temperature": 3})]),
    )
    expect_param_error(
        "top_p<=0 被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "top_p": 0})]),
    )
    expect_param_error(
        "max_tokens<0 被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "max_tokens": -1})]),
    )
    expect_param_error(
        "dataset_subsets 非对象被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base),
                                                  "dataset_subsets": ["main"]})]),
    )
    expect_param_error(
        "dataset_subsets 指定未选择的数据集被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base),
                                                  "dataset_subsets": {"mmlu": ["math"]}})]),
    )
    expect_param_error(
        "dataset_subsets 空子项列表被拒",
        lambda: runner.normalize_records([(1, {"datasets": ["gsm8k"], "dataset_base_path": str(base),
                                                  "dataset_subsets": {"gsm8k": []}})]),
    )

    subset_cfg = runner.normalize_records([(
        1, {
            "datasets": ["general_fc", "mmlu"],
            "dataset_base_path": str(base),
            "dataset_subsets": {
                "GeneralFunctionCall-Test": ["default"],
                "mmlu": "abstract_algebra,anatomy",
            },
            "dataset_extra_params": {"general_fc": {"custom": True}},
        }
    )])[0]
    check("dataset_subsets 归一化并去重/兼容逗号字符串",
          subset_cfg["dataset_subsets"] == {"general_fc": ["default"], "mmlu": ["abstract_algebra", "anatomy"]})
    prepared = runner.prepare_dataset_args(subset_cfg, tmp / "staging", {})
    check("dataset_subsets 写入 dataset_args.subset_list",
          prepared["mmlu"].get("subset_list") == ["abstract_algebra", "anatomy"]
          and prepared["general_fc"].get("subset_list") == ["default"])
    check("dataset_extra_params 写入 dataset_args.extra_params",
          prepared["general_fc"].get("extra_params") == {"custom": True})

    # --- 4. 多行 JSONL：逐行独立套默认值/校验，错误带行号 ---------------------
    records = [
        (1, {"datasets": ["gsm8k"], "dataset_base_path": str(base), "limit": 3, "extra_info": "g1"}),
        (2, {"datasets": ["mmlu", "ai2_arc"], "dataset_base_path": str(base), "batch_size": 2}),
        (3, {"datasets": ["gsm8k"], "dataset_base_path": str(base)}),
    ]
    cfgs = runner.normalize_records(records)
    check("多行记录分别成组", [c["group"] for c in cfgs] == [1, 2, 3])
    check("第 1 组 limit=3 / 第 2 组仍默认 limit=0",
          cfgs[0]["limit"] == 3 and cfgs[1]["limit"] == 0)
    check("第 2 组 batch_size=2 / 第 3 组仍默认 8",
          cfgs[1]["batch_size"] == 2 and cfgs[2]["batch_size"] == 8)
    check("第 2 组别名归一并去重前保留顺序",
          cfgs[1]["datasets"] == ["mmlu", "arc"])
    try:
        runner.normalize_records([
            (1, {"datasets": ["gsm8k"], "dataset_base_path": str(base)}),
            (2, {"batch_size": 8, "dataset_base_path": str(base)}),
        ])
    except runner.ParamError as exc:
        check("多行里第 2 行缺必填带行号/组号",
              "输入第 2 行" in exc.message and "第 2 组" in exc.message, exc.message)
    else:
        check("多行里第 2 行缺必填带行号/组号", False)

    dup_cfg = runner.normalize_records([
        (1, {"datasets": ["gsm8k", "ai2_arc", "arc"], "dataset_base_path": str(base)}),
    ])[0]
    check("重复/别名重复项去重", dup_cfg["datasets"] == ["gsm8k", "arc"])

    # --- 5. 报告解析：总体 + 子集 + 同名不同 aggregation -----------------------
    fake_report = {
        "dataset_name": "arc_agi_2",
        "dataset_pretty_name": "ARC-AGI-2",
        "primary_metric_identity": {"name": "accuracy", "aggregation": "mean", "dimensions": {}},
        "execution_summary": {"requested": 2, "succeeded": 2, "errored": 0, "incomplete": False},
        "metrics": [
            {
                "identity": {"name": "accuracy", "aggregation": "mean", "dimensions": {}},
                "num": 2, "num_correct": 1, "score": 0.5,
                "categories": [{"name": ["default"], "subsets": [
                    {"name": "easy", "score": 1.0, "num": 1},
                    {"name": "hard", "score": 0.0, "num": 1},
                ]}],
                "semantics": {"kind": "quality"},
            },
            {
                "identity": {"name": "accuracy", "aggregation": "pass_hat_k", "dimensions": {"k": 1}},
                "num": 2, "score": 0.25,
                "categories": [{"name": ["default"], "subsets": [{"name": "default", "score": 0.25, "num": 2}]}],
                "semantics": {"kind": "quality"},
            },
        ],
    }
    metrics = runner.extract_metrics(fake_report, "arc_agi_2", 2)
    overall = [m for m in metrics if "subset" not in m["labels"]]
    subsets = [m for m in metrics if "subset" in m["labels"]]
    check("两个同名 accuracy 用 labels.aggregation 区分", len(overall) == 2 and
          {m["labels"]["aggregation"] for m in overall} == {"mean", "pass_hat_k"})
    check("多子集展开两条 subset 行", len(subsets) == 2 and
          {m["labels"]["subset"] for m in subsets} == {"easy", "hard"})
    check("指标 labels 带 group 与 dataset",
          all(m["labels"]["group"] == 2 and m["labels"]["dataset"] == "arc_agi_2" for m in metrics))
    check("单子集不重复展开（pass_hat_k 只有总体）",
          sum(1 for m in metrics if m["labels"]["aggregation"] == "pass_hat_k") == 1)
    check("dimensions 以 JSON 标量放进 labels",
          any(m["labels"].get("dimensions") == '{"k":1}' for m in metrics))
    check("primary 标记只落在 primary identity 上",
          sum(1 for m in metrics if m["labels"].get("primary")) == 1)
    check("Mean 指标 unit=score / statistic=mean",
          all(m["unit"] == "score" and m["statistic"] == "mean" for m in metrics))

    count_metrics = runner.extract_metrics({
        "metrics": [{
            "identity": {"name": "count_finish_reason_tool_call", "aggregation": "identity"},
            "num": 3, "score": 2,
            "semantics": {"kind": "count"},
            "categories": [{"name": ["default"], "subsets": [{"name": "default", "score": 2, "num": 3}]}],
        }],
    }, "general_fc", 1)
    check("count_ 指标映射为 unit=count / statistic=count",
          count_metrics and count_metrics[0]["unit"] == "count"
          and count_metrics[0]["statistic"] == "count")

    # --- 6. 目录视图：不修改源目录、屏蔽 dataset_infos.json --------------------
    src = tmp / "src-dataset"
    (src / "sub").mkdir(parents=True)
    (src / "dataset_infos.json").write_text('{"x": 1}', encoding="utf-8")
    (src / "README.md").write_text("readme", encoding="utf-8")
    (src / "sub" / "data.jsonl").write_text('{"a":1}\n', encoding="utf-8")
    wrapper = runner._make_wrapper(src, tmp / "wrapper-view" / "demo")
    check("源目录 dataset_infos.json 仍保留", (src / "dataset_infos.json").is_file())
    check("视图不含 dataset_infos.json", not (wrapper / "dataset_infos.json").exists())
    check("视图 README 可读", (wrapper / "README.md").read_text(encoding="utf-8") == "readme")
    check("视图子目录可读", (wrapper / "sub" / "data.jsonl").read_text(encoding="utf-8").strip() == '{"a":1}')

    # --- 7. 命令构造 / 凭据不落 argv / URL 清洗 -------------------------------
    cfg = cfgs[0]
    cmd = runner.build_command(cfg, "mock-model", "http://svc:8000/v1", str(tmp / "work"),
                               {"gsm8k": {"dataset_id": "/mnt/private/dataset/evalscope/gsm8k"}})
    joined = " ".join(cmd)
    check("命令包含 eval / --eval-type openai_api / --model",
          cmd[0] == "evalscope" and "eval" in cmd and "--eval-type" in cmd
          and cmd[cmd.index("--eval-type") + 1] == "openai_api"
          and cmd[cmd.index("--model") + 1] == "mock-model")
    check("命令带 batch-size 与 ignore-errors", "--eval-batch-size" in cmd and "--ignore-errors" in cmd)
    check("limit=3 时传 --limit", "--limit" in cmd and cmd[cmd.index("--limit") + 1] == "3")
    check("命令带 seed / repeats", cmd[cmd.index("--seed") + 1] == "42"
          and cmd[cmd.index("--repeats") + 1] == "1")
    gen_cfg = json.loads(cmd[cmd.index("--generation-config") + 1])
    check("默认 generation-config 显式传递 temperature/top_p/retries/stream",
          gen_cfg == {"temperature": 0.0, "top_p": 1.0, "retries": 5, "stream": False}
          and "max_tokens" not in gen_cfg and "timeout" not in gen_cfg)
    tune_cfg = dict(cfg)
    tune_cfg.update({
        "seed": 7, "repeats": 3, "temperature": 0.6, "top_p": 0.9,
        "max_tokens": 512, "request_timeout": 30.0, "retries": 2,
        "stream": True, "collect_perf": False,
    })
    cmd_tuned = runner.build_command(tune_cfg, "m", "http://svc:8000/v1", str(tmp / "w"), {})
    gen_tuned = json.loads(cmd_tuned[cmd_tuned.index("--generation-config") + 1])
    check("额外生成参数写入 generation-config 与 CLI",
          gen_tuned == {
              "temperature": 0.6, "top_p": 0.9, "max_tokens": 512,
              "timeout": 30.0, "retries": 2, "stream": True,
          }
          and cmd_tuned[cmd_tuned.index("--seed") + 1] == "7"
          and cmd_tuned[cmd_tuned.index("--repeats") + 1] == "3"
          and "--no-collect-perf" in cmd_tuned)
    check("--api-key 恒为空串（真 key 走环境变量）",
          cmd[cmd.index("--api-key") + 1] == "")
    check("命令不含任何 secret 字段", "secret" not in joined.lower())
    check("dataset-args 是 JSON 对象",
          json.loads(cmd[cmd.index("--dataset-args") + 1])["gsm8k"]["dataset_id"].endswith("gsm8k"))
    zero_cfg = dict(cfg); zero_cfg["limit"] = 0; zero_cfg["ignore_errors"] = False
    cmd0 = runner.build_command(zero_cfg, "m", "http://svc:8000/v1", str(tmp / "w"), {})
    check("limit=0 不传 --limit；ignore_errors=false 不传 --ignore-errors",
          "--limit" not in cmd0 and "--ignore-errors" not in cmd0)
    check("URL 去掉 userinfo 保留 /v1",
          runner.sanitize_url("http://user:pass@svc:8000/v1") == "http://svc:8000/v1")
    expect_param_error("非 http(s) URL 被拒", lambda: runner.sanitize_url("ftp://svc/v1"))
    env = runner.build_child_env("my-secret-key", "http://svc.ns:8000/v1")
    check("子进程强制离线开关",
          env.get("HF_HUB_OFFLINE") == "1" and env.get("HF_DATASETS_OFFLINE") == "1"
          and env.get("TRANSFORMERS_OFFLINE") == "1" and env.get("MODELSCOPE_OFFLINE") == "1")
    check("API key 走 EVALSCOPE_API_KEY 环境变量", env.get("EVALSCOPE_API_KEY") == "my-secret-key")
    check("NO_PROXY 含目标 host", "svc.ns" in env.get("NO_PROXY", ""))
    check("无 API key 时用 EMPTY 占位",
          runner.build_child_env("", "http://svc/v1").get("EVALSCOPE_API_KEY") == "EMPTY")

    # --- 8. 结果构造与表格 ---------------------------------------------------
    ctx = {
        "task_id": "task-1", "attempt_no": 1, "runner_seq": 2,
        "runner_name": runner.RUNNER_NAME, "runner_version": runner.RUNNER_VERSION,
        "image_ref": "img", "started_at": "2026-12-17T00:00:00+08:00",
        "start_epoch": 100.0, "tool_version": "1.16.0",
    }
    outcomes = [
        {"group": 1, "input_line": 1, "dataset": "arc_agi_2", "dataset_pretty": "ARC-AGI-2",
         "status": "succeeded", "reason": "", "error_code": "", "metrics": metrics,
         "duration_s": 1.0, "execution_summary": {}},
        {"group": 2, "input_line": 2, "dataset": "gsm8k", "dataset_pretty": "GSM8K",
         "status": "failed", "reason": "未产出报告", "error_code": "RUNNER_NONZERO_EXIT",
         "metrics": [], "duration_s": 2.0, "execution_summary": {}},
    ]
    multi_cfgs = [dict(c, group=index, input_line=index, model_name="m",
                       target={"api_url": "http://svc/v1", "model_name": "m"})
                  for index, c in enumerate(cfgs[:2], 1)]
    result = runner.build_result(multi_cfgs, ctx, outcomes, "succeeded", None, [], [])
    check("结果 schema_version=2.0", result["schema_version"] == "2.0")
    check("结果 runner.name/version", result["runner"]["name"] == "evalscope-acc"
          and result["runner"]["version"] == runner.RUNNER_VERSION)
    check("多组 workload 带 group_count/groups",
          result["workload"]["group_count"] == 2 and len(result["workload"]["groups"]) == 2)
    check("多组 groups 状态/计数", result["workload"]["groups"][0]["datasets_succeeded"] == 1
          and result["workload"]["groups"][1]["status"] == "failed")
    check("结果 notes 记录失败组",
          "第 2 组数据集 gsm8k 未出数" in result["notes"])
    check("所有指标 labels 带 group",
          all("group" in m["labels"] for m in result["metrics"]))
    # 同 (name,statistic,labels) 去重
    dup = dict(outcomes[0], group=1)
    dup["metrics"] = [dict(metrics[0], labels=dict(metrics[0]["labels"], group=1))] * 2
    notes: list[str] = []
    deduped = runner.build_result([multi_cfgs[0]], ctx, [dup], "succeeded", None, notes, [])
    check("重复指标被去重并记 notes", len(deduped["metrics"]) == 1 and
          any("重复被丢弃" in n for n in notes))

    out = tmp / "out"
    out.mkdir()
    runner.write_result(out, result)
    runner.write_tables(out, multi_cfgs, outcomes, ctx)
    check("写出 result.json/csv/html/evaluation_summary.csv",
          all((out / name).is_file() for name in (
              "result.json", "result.csv", "result.html", "evaluation_summary.csv")))
    rows = list(csv.reader((out / "result.csv").open(encoding="utf-8")))
    check("result.csv 带 group 列且失败组也有一行",
          rows[0][0] == "group" and any(r[0] == "2" and r[5] == "" for r in rows[1:]))
    check("result.csv 子集行保留 subset 列",
          any(r[7] == "easy" for r in rows[1:]))
    check("result.html 自包含且包含表格",
          "<table" in (out / "result.html").read_text(encoding="utf-8")
          and "ARC-AGI-2" in (out / "result.html").read_text(encoding="utf-8"))
    summary_rows = list(csv.reader((out / "evaluation_summary.csv").open(encoding="utf-8")))
    check("evaluation_summary.csv 兼容列头",
          summary_rows[0] == ["Timestamp", "Model Name", "API URL", "Dataset", "Metric", "Score", "Num Samples"])
    check("evaluation_summary 只含总体行（无 subset）", len(summary_rows) == 3)

    # --- 9. 报告收集与 artifact 列表 ------------------------------------------
    work = tmp / "group-out"
    reports = work / "reports" / "mock"
    reports.mkdir(parents=True)
    (reports / "arc_agi_2.json").write_text(json.dumps(fake_report), encoding="utf-8")
    (work / "logs").mkdir()
    (work / "logs" / "eval.log").write_text("x", encoding="utf-8")
    group_cfg = dict(multi_cfgs[0], datasets=["arc_agi_2", "gsm8k"],
                     active_datasets=["arc_agi_2", "gsm8k"], skipped_datasets=[],
                     group=1, input_line=1, ignore_errors=True)
    g_outcomes, g_notes = runner.collect_group_outcomes(
        group_cfg, work, 0, False, 1.23, work / "logs" / "eval.log")
    check("collect_group_outcomes 成功+缺失各一条",
          g_outcomes[0]["status"] == "succeeded" and g_outcomes[1]["status"] == "failed"
          and g_outcomes[1]["error_code"] == "RESULT_MISSING")
    skipped_cfg = dict(group_cfg, datasets=["arc_agi_2", "cmmmu"],
                       active_datasets=["arc_agi_2"], skipped_datasets=["cmmmu"])
    s_outcomes, s_notes = runner.collect_group_outcomes(
        skipped_cfg, work, 0, False, 1.23, work / "logs" / "eval.log")
    check("collect_group_outcomes 为未开启的多模态数据集记 skipped",
          len(s_outcomes) == 2 and s_outcomes[1]["dataset"] == "cmmmu"
          and s_outcomes[1]["status"] == "skipped" and not s_outcomes[1]["metrics"]
          and "enable_multimodal=false" in s_outcomes[1]["reason"])
    skipped_result = runner.build_result(
        [skipped_cfg], ctx, s_outcomes, "succeeded", None, [], [])
    check("结果 notes 记录已跳过多模态（不记为失败）",
          "已跳过" in skipped_result["notes"] and "未出数" not in skipped_result["notes"])
    (out / "logs").mkdir(exist_ok=True)
    (out / "logs" / "eval.log").write_text("x", encoding="utf-8")
    artifacts = runner.list_artifacts(out)
    check("artifacts 排除根 result.* 但包含原生产物",
          all(a["path"] not in ("result.json", "result.csv", "result.html", "evaluation_summary.csv")
              for a in artifacts)
          and any(a["path"] == "logs/eval.log" for a in artifacts))
    check("artifacts path 是相对 POSIX 路径",
          all(not a["path"].startswith("/") and "\\" not in a["path"] for a in artifacts))

    # --- 10. run_command：进度适配器把 CR 重绘与平台日志分离 ----------------
    relay_out = tmp / "relay-out"
    (relay_out / "logs").mkdir(parents=True)
    (relay_out / "work").mkdir()
    child = relay_out / "child.py"
    child.write_text(
        "import sys, time\n"
        "out = sys.stdout.buffer\n"
        "out.write(b'before\\n'); out.flush()\n"
        "for pct in (0, 50, 100):\n"
        "    out.write(('\\rRunning[eval]: %3d%%|##        | %d/2 [00:00<?, ?it/s]' % (pct, pct * 2 // 100)).encode())\n"
        "    out.flush(); time.sleep(0.03)\n"
        "out.write(b'\\r\\n')\n"
        "out.write(b'after\\n'); out.flush()\n",
        encoding="utf-8",
    )
    old_output_dir = os.environ.get("AG_OUTPUT_DIR")
    old_cancel = runner._CANCEL_REQUESTED
    os.environ["AG_OUTPUT_DIR"] = str(relay_out)
    runner._CANCEL_REQUESTED = False
    captured = io.StringIO()
    try:
        with contextlib.redirect_stdout(captured):
            relay_rc, relay_canceled = runner.run_command(
                [sys.executable, str(child)], dict(os.environ), relay_out / "work",
                relay_out / "logs" / "evalscope.log",
            )
    finally:
        runner._CANCEL_REQUESTED = old_cancel
        if old_output_dir is None:
            os.environ.pop("AG_OUTPUT_DIR", None)
        else:
            os.environ["AG_OUTPUT_DIR"] = old_output_dir
    relay_text = captured.getvalue()
    relay_raw = (relay_out / "logs" / "evalscope.log").read_bytes()
    relay_snapshot = json.loads((relay_out / ".argus-progress.json").read_text(encoding="utf-8"))
    check("run_command 经适配器退出码 0", relay_rc == 0 and not relay_canceled)
    check("run_command stdout 无 CR 且保留普通日志",
          "\r" not in relay_text and "before" in relay_text and "after" in relay_text
          and "Running[eval]: 100%" in relay_text)
    check("run_command 原始日志保留 CR 字节", b"\rRunning[eval]:" in relay_raw
          and b"before" in relay_raw and b"after" in relay_raw)
    check("run_command 写 done 进度快照",
          relay_snapshot["done"] is True and relay_snapshot["percent"] == 100
          and relay_snapshot["label"] == "Running[eval]" and len(relay_snapshot["rows"]) == 1)

print()
if FAILS:
    print(f"FAILED ({len(FAILS)}): " + ", ".join(FAILS))
    sys.exit(1)
print("ALL PASS")
