# evalscope-acc 变更记录

本文件保留 Runner 的历史版本说明与验证记录。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.1.0（2026-12-25）

- 新增 6 个多模态数据集（逐一用 EvalScope 1.16.0 本地离线加载/推理/判分验证）：`cmmmu`（`lmms-lab/CMMMU`）、`mmmu_pro`（`evalscope/MMMU_Pro`）、`gsm8k_v`（`evalscope/GSM8K-V`）、`omni_bench`（`m-a-p/OmniBench`）、`seed_bench_2_plus`（`evalscope/SEED-Bench-2-Plus`）、`docvqa`（`lmms-lab/DocVQA`）。同时支持它们的数据仓库/目录别名。
- 新增 **`enable_multimodal`**（默认 `false`）：未显式设为 `true` 时，即使 `datasets` 选了多模态数据集也不会执行；混合选择时仅运行文本数据集，多模态项在结果中记为 `skipped` 并在 `notes` 说明；若所选全为多模态则开跑前报 `VALIDATION_ERROR`。
- 新增 **`dataset_subsets`**（按数据集选择 EvalScope `subset_list` 子项，支持数组或逗号分隔字符串，未选择的数据集报预检错误）与 **`dataset_extra_params`**（传递数据集专属 `extra_params`，如 MMMU-Pro 的 `dataset_format`、OmniBench 的 `use_image`/`use_audio`）。
- 新增可配参数：`seed`、`repeats`、`temperature`、`top_p`、`max_tokens`、`request_timeout`、`retries`、`stream`、`collect_perf`，统一映射到 EvalScope 的 `--seed`/`--repeats`/`--generation-config`/`--no-collect-perf`；`workload`/`workload.groups` 记录这些参数用于复现。
- 修正只读数据集视图：`/tmp` 视图递归创建真实目录并仅对文件做符号链接，兼容 `standard (4 options)` 等多层/带空格目录，避免 `datasets` 不进入符号链接目录导致找不到数据文件；继续屏蔽各层 `dataset_infos.json`，不修改源数据。
- 文档重写数据集章节，区分「纯文本默认启用」与「多模态可选、需开关」，补全别名、样本数、子集、参数与示例；runner 版本、镜像 tag 与 `AG_RUNNER_VERSION` 同步升到 `1.1.0`。
- 新增单元/stub 冒烟/离线真实验证覆盖多模态开关、子集、额外参数、生成参数与跳过语义。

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
