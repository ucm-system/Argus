# aisbench-acc 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 3.1.1（2026-12-25）

- 根据实际下载情况从 README 数据准备说明中移除 `Video-MME`（体积过大未下载，也不再列为推荐数据集）；最终选定数据集由 20 个调整为 19 个。
- 同步移除裸名建议中的 `Video-MME`、`videomme`；版本、镜像 tag、`run.sh` 与 `RUNNER_VERSION` 升到 3.1.1。

## 3.1.0（2026-12-25）

- **不再依赖配置目录挂载**：AISBench 数据集配置由镜像内的 `ais-bench-benchmark` 包提供（`configs/datasets`），`datasets_dir` 参数与即席配置目录预检移除（旧输入若仍带 `datasets_dir` 会被忽略并提示）；Runner 只使用 `datasets_root`（默认 `/mnt/private/dataset`）下的真实数据 `ais_bench/datasets/...`，预检缺目录时给出清晰提示。
- **配置名校验与建议**：启动前根据镜像内置配置校验 `datasets`，写裸数据集目录名或拼错配置名会直接 `VALIDATION_ERROR`，并给出可用配置建议（如 `gsm8k → gsm8k_gen_0_shot_cot_str`）。
- **多模态开关**：新增 `enable_multimodal`（默认 `false`）。选中多模态配置但未开启时只跳过并在结果中记 `skipped`/`notes`；若选中项全为多模态则启动前报 `VALIDATION_ERROR`。`workload` 记录 `active_datasets`、`skipped_datasets`、`enable_multimodal`。
- **收敛到用户选定的 20 个数据集**：`aime2024`、`aime2025`、`aime2026`、`ARC_c`、`ARC_e`、`ceval`、`cmmlu`、`gpqa`、`gsm8k`、`longbench`、`longbenchv2`、`mmlu`、`mmlu_pro`、`needlebench_v2`、`SuperGLUE_BoolQ`、`MMMU_Pro`、`MathVision`、`Video-MME`、`DocVQA`、`textvqa`；`runner.yaml` 只保留少量代表配置示例，完整清单、目录布局、下载/复用命令和子项说明统一放在 README 数据集章节（不再保留 `DATASETS.md`）。
- 版本与镜像 tag 同步升到 3.1.0；`RUNNER_VERSION` 缺省值同步修正。

## 3.0.4（2026-12-17）

- AISBench 子进程统一走共享进度适配器 `argus_progress.py`：在 PTY 中运行、维护 tqdm 当前行，并把进度快照写入 `$AG_OUTPUT_DIR/.argus-progress.json`。平台 stdout 只保留普通日志和最终进度行，不再把每个 `\r` 刷新拆成一行；`acc.log` 仍保留原始字节供排查。
- 修复旧 `readline()` 要等换行才返回、导致 tqdm 进度一整段时间看不到的问题；超时仍可终止整个进程组。
- 在 3.0.3 的数据集路径调整（`/mnt/private/dataset`）之上继续，`version` / `image` tag 升到 3.0.4。

## 3.0.3（2026-12-17）

- 跟随平台 `argus-dataset` 卷的新挂载布局：NFS 导出根 `/private` 挂到容器内 `/mnt/private`，原先 `/data` 下的内容位于卷内 `dataset/` 子目录，即 `/mnt/private/dataset`。
- `DEFAULT_DATASETS_DIR` 与 `runner.yaml` 的 `datasets_dir` 默认值/示例改为 `/mnt/private/dataset/aisbench_configs/datasets`；`infer_datasets_root` 对 `.../aisbench_configs/datasets` 推导出 `/mnt/private/dataset`（旧 `/data` 路径仍按同一规则兼容）。
- `resolve_datasets_root` / `check_datasets_root` 的候选根加入新的默认数据根 `/mnt/private/dataset`，保留旧挂载 `/data` 与 `/benchmark` 作为兼容回退；预检错误提示、README、Dockerfile 注释与测试同步。
- 版本升至 3.0.3；新镜像由下一次 Runner 发布流水线构建。

## 3.0.2（2026-12-17）

- 多行 JSONL 改为**每行一个独立实验组**：逐行独立套默认值、独立校验（`datasets` 每行必填），后行不再覆盖前行、也不跨行继承默认值；空白行与 `#` 注释行跳过，错误按原文件 1-based 行号 + 组号 + 字段报出（退出码 2 + `VALIDATION_ERROR`）。所有记录全部校验预检通过后才开始执行。
- 每组独立运行：多行时产物隔离到 `acc_out/g<组>/`（含 `models/`、`ds<i>_<dataset>/`、`ais_bench_outputs/`），显式 `output_dir` 也按组套一层 `g<组>`；单行保持既有 `acc_out/ds<i>_...` 等路径。一组运行失败不中止后续组；至少一组出数则 `succeeded` 并在 `notes` 记录失败组，全部无出数才 `failed`。
- 结果聚合：所有组 metrics 汇总，`labels` 增加 1-based 整数 `group`（单组也加），保证 `(name, statistic, labels)` 唯一；`workload` 多组时增加 `group_count` 与 `groups` 摘要，单组保持既有键。
- 新增输出根目录 `result.csv`（平台结果页直接预览，带 `group` 列与 `group,dataset,status,metric,value,unit,sample_size,reason,duration_s` 各列）；`accuracy_result.csv` 同步加 `group` 列并与之一致；`_list_artifacts` 白名单登记两者且不重复、多组产物短名带组号。
- `tests/stub_aisbench.py` 支持按数据集指定分数/失败；`tests/smoke.sh` 增加多行 JSONL 独立组、逐行校验（原始行号）与部分组失败不中止后续组的回归。
- `runner.yaml` 的 `description` 补充多行语义、组号与产物说明；`version` 与 `image` tag 从 3.0.1 升到 3.0.2，`run.sh` 的 `AG_RUNNER_VERSION` 缺省值与驱动兜底版本同步。

## 3.0.1（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 3.0.0 升到 3.0.1；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 3.0.0）

用 AISBench（ais_bench）对一个已在线的 OpenAI 兼容服务做**精度评测**：逐个数据集跑
generate/ppl，解析各场景得分，产出跨数据集可比的精度结果。迁移自旧平台
（Jenkins `K8s-AISBench-Test` + `TEST_TYPE=acc`），按 Argus 的 Runner 契约重写，
**不复用**仓库里已有的 aisbench-prefix / aisbench-sla 实现。

一次 Task 跑哪些数据集由输入文件给（`datasets` 数组，元素是 ais_bench 数据集配置名，
如 `gsm8k_gen_0_shot_cot_str`），逐个串行执行、每个数据集单独一份 ais_bench 输出目录。
与旧平台一致的口径：
  - 数据集配置目录由**容器挂载**提供，默认 `/data/aisbench_configs/datasets`
    （chart 的统一共享挂载把 dataset 卷挂到 `/data`；对应旧流水线
    `aisbench_configs/datasets/**/*.py` 那一份内容）。`/benchmark/ais_bench/datasets`
    是旧平台兼容路径（镜像内默认是空目录），需要时用 `datasets_dir` 显式覆盖；
  - 数据集名必须是**配置名**（`<datasets_dir>` 下 `**/<名字>.py`），不是数据集目录名：
    `gsm8k` 会报 `UTILS-MATCH-001 match config file failed`，正确写法是
    `gsm8k_gen_0_shot_cot_str`（`<数据集>_<变体>_<shot>_<cot>`）；
  - 被测地址、模型名、权重路径是公共参数（§5.4.1），由平台以
    AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH 注入，**不进输入文件**；
  - ais_bench 的模型配置**不改镜像里的文件**（旧实现用 sed 就地改，只读根文件系统下不可行）：
    每个数据集在 `$AG_OUTPUT_DIR/acc_out/ds_<i>/` 下生成一份临时模型配置，用
    `--config-dir` 交给 ais_bench，跑完作为产物留档可审计。

本 Runner 只回答「这套服务在各数据集上的精度分数是多少」，**不判定达标与否**——阈值由
下游消费 `metrics`（`unit=score`，`labels.dataset` 区分场景）自行比较。

**不要用内置 mock-llm 出精度**：它返回固定/随机文本，判分必然不对（OpenICLEval 会失败或
分数全空），这是预期行为，不是 Runner 坏了。mock-llm 只适合验证链路（能起、能跑、能出
summary 文件）；真实精度需要接真实推理服务。

相对旧实现的四处修正：
 1. **数据集配置缺失提前报错**：ais_bench 找不到配置会在跑完模型加载后才失败，白烧一次
    权重加载；现在预检配置目录并直接 `VALIDATION_ERROR`（退出码 2）。
 2. **单数据集失败不吞整轮**：旧流水线任一数据集失败即整轮红、前面已得分的场景全部作废；
    现在按 `on_failure: continue` 逐个跑，失败的数据集记进 `notes`，其余分数照常产出。
 3. **分数从结构化产物解析**：旧实现靠人看日志；现在读 ais_bench 的 `results/*.json` /
    汇总 CSV，解析不到的项写 `null` 并说明原因，**不编数**（不用默认哨兵值）。
 4. **不做 Merge/Mongo 推送**：旧平台的 `--merge-ds` 与 Mongo 写入是平台侧职责；
    Argus 的产物契约是 `AG_OUTPUT_DIR` 三选一（D-74），Runner 不向外写任何东西。
