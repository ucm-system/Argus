# evalscope-acc 变更记录

本文件保留 Runner 的历史版本说明与验证记录。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.1（2026-12-17）

- EvalScope 子进程统一走共享进度适配器 `argus_progress.py`：PTY 下 EvalScope 的 `TqdmLogging`（外层 `Running[eval]` + 内层数据集进度条）由终端行模型维护成 `$AG_OUTPUT_DIR/.argus-progress.json` 当前帧（选最内层进度条作为主百分比），stdout 只保留普通日志与最终进度行，不再把每次 `\r` 重绘拆成行；`logs/evalscope*.log` 仍保留原始字节供排查。
- 取消/超时仍终止整个进程树（POSIX 进程组 / Windows `taskkill /T`）；`version` / `image` tag 同步升到 1.0.1。

## 1.0.0（2026-12-17）

- 新增纯离线、依赖自包含的 `evalscope-acc` 精度评测 Runner，固定 EvalScope 1.16.0；支持 OpenAI 兼容服务（`--eval-type openai_api`），公共参数来自 `AG_SERVED_URL` / `AG_SERVED_MODEL_NAME`，凭据走 `ENDPOINT_API_KEY` → `EVALSCOPE_API_KEY` 环境变量，不进 argv。
- 已收纳并本地验证 13 个数据集：`aime24`、`aime25`、`aime26`、`arc`（挂载目录 `ai2_arc`）、`arc_agi_2`（`arc-agi-2`）、`ceval`、`cmath`、`cmmlu`、`general_fc`（`GeneralFunctionCall-Test`）、`gpqa_diamond`、`gsm8k`、`longbench_v2`（`LongBench-v2`）、`mmlu`。`Chinese-SimpleQA` 因判分强依赖 LLM-as-judge、旧流水线未配置 judge，明确排除；`mmlu_pro` 未预下载，未纳入。
- 数据集路径默认 `/mnt/private/dataset/evalscope`；在 `/tmp` 构造 symlink 视图屏蔽 `dataset_infos.json`，避免 EvalScope/datasets 删除源数据集元数据，源挂载可只读；`general_fc` 使用目录内 `test.jsonl` 作为 `dataset_id`。
- 多行 JSONL 每行一个独立实验组（各自套默认值/校验、独立 `evalscope_out/g<组>/` 与日志、指标 `labels.group`）；失败组记入 notes，至少一个数据集出数则整体 `succeeded`。
- 结果归一化：`result.json` schema 2.0（总体 + 多子集指标；`arc_agi_2` 同名 accuracy 以 `labels.aggregation` 区分）、`result.csv`、`result.html`、兼容旧列的 `evaluation_summary.csv`，并完整保留 EvalScope 原生 reports/predictions/reviews/configs。
- Runner 镜像自包含 EvalScope 与全部依赖（Python 3.11 基础镜像），运行期强制离线；新增单元测试、stub 冒烟、真实 EvalScope 模拟服务逐数据集验证脚本。
