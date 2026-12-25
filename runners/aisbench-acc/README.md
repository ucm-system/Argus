# aisbench-acc — AISBench 精度评测

迁移自旧平台 `K8s-AISBench-Test` 的 `TEST_TYPE=acc` 分支：对指定数据集取样推理，跑
ais_bench 的精度汇总（`--mode all`），产出各数据集的分数。

只回答「这个模型在这批题上答对了多少」，**不判定是否达标**——阈值交给下游消费 `metrics`。

---

## 1. 它不做什么

- **不部署服务**：被测服务必须已在线（Task 里先挂 `genet-deploy` / `mock-deploy`）。
- **不测性能**：那是 [`aisbench-perf`](../aisbench-perf/README.md)。
- **不推 Mongo、默认不 `--merge-ds`**：结果进 `result.json` + `result.csv` + `accuracy_result.csv`（D-74）。
- **不改镜像里的文件**：旧实现用 `sed -i` 就地改模型配置，只读根文件系统下不可行。
- **不用 mock-llm 出精度**：内置 mock-llm 返回固定/随机文本，判分必然不对（评测报错或分数
  全空是预期行为）。mock-llm 只适合验证链路；真实精度需要接真实推理服务。

---

## 2. 快速开始

```json
{"datasets":["gsm8k_gen_0_shot_cot_str","aime2024_gen_0_shot_str"]}
```

### 多行输入（每行一个独立实验组）

输入是 JSONL：**每个非空行是一条独立记录 / 实验组**，按出现顺序从 1 编号为 `group`
（空白行与 `#` 开头的注释行跳过，行号仍按原文件 1-based 计）。每行都独立套默认值、
独立校验，后行**不会**覆盖前行，也不会跨行继承默认值；`datasets` 是每行都必须满足的
必填字段。所有行都解析、归一化、预检通过后才会开始执行；任一行非法即退出码 2 +
`VALIDATION_ERROR`，错误信息会指出原文件行号、组号与字段。

```jsonl
# 第 1 组：gsm8k，max_out_len=512 / batch_size=32
{"datasets":["gsm8k_gen_0_shot_cot_str"],"max_out_len":512,"batch_size":32}
# 第 2 组：aime，另一套参数
{"datasets":["aime2024_gen_0_shot_str"],"max_out_len":2048,"batch_size":16}
```

每组独立运行，目录按组隔离（单行输入保持旧路径，见第 5 节）：多行时 `acc_out/g<组>/`
下各有自己的 `models/`、`ds<i>_<dataset>/` 与 `ais_bench_outputs/`；显式给的
`output_dir` 在多行时也会再套一层 `g<组>`，避免两组互相覆盖。组内单个数据集失败不会
中断其余数据集；一组失败也不会中止后续组。至少一个数据集出分则整体 `succeeded`，
失败组记入 `notes`；全部未出分才是 `failed`。

公共参数由平台注入（§5.4.1），不写进输入文件。外接模式需给 `AG_MODEL_PATH`：

```yaml
env:
  AG_MODEL_PATH: /models/Qwen3-32B
```

> **`AG_MODEL_PATH` 是硬要求。** ais_bench 要用它加载 tokenizer 做判分与长度控制；
> 缺了或路径不存在，真跑时会在**跑完之后**才报错。本 Runner 开跑前就拦下（退出码 2）。

> **数据集名要写配置名。** `datasets` 的元素是 AISBench 内置的数据集**配置名**
> （如 `gsm8k_gen_0_shot_cot_str`），不是数据集目录名。写裸名 `gsm8k` 会直接 `VALIDATION_ERROR`，
> Runner 会在错误建议里给出可用配置（如 `gsm8k → gsm8k_gen_0_shot_cot_str`）。
> **离线数据集准备、现有 `evalscope/` 数据复用与选定数据集的子项说明见下文第 3 节。**
>
> **配置不需要挂载，只维护真实数据。** AISBench 的数据集/模型/汇总器配置已经随镜像内的
> `ais-bench-benchmark` 包提供，无需挂载 `aisbench_configs/datasets`、`models`、`summarizers`。
> Runner 默认 `datasets_root=/mnt/private/dataset`，最终只读取
> `/mnt/private/dataset/ais_bench/datasets/` 下的数据（`ais_bench` 有下划线，配置里的相对 `path` 会拼在该目录后）。
> 下载阶段可以先暂存在 `/mnt/private/dataset/aisbench/datasets/`，下载/校验完成后再迁移或改名为最终路径。
> 旧输入中的 `datasets_dir` 已废弃并被忽略（兼容读取，不参与执行）。
>
> **多模态数据集默认不执行。** 多模态配置（如 `mmmu_gen`、`docvqa_gen`）即使写进 `datasets`
> 也不会运行，除非在输入中显式设置 `enable_multimodal: true`。混合选择时只运行文本数据集，
> 多模态项在结果中记为 `skipped` 并写入 `notes`；若所选全部为多模态则开跑前 `VALIDATION_ERROR`。

### `ignore_eos` 的警告

精度场景**不要**设 `ignore_eos: true`：它会把输出硬截到 `max_out_len`，答案被截断后判分
必然偏低。Runner 检测到会打警告并继续（照用户给的值跑，不自作主张改语义）。

## 3. 数据集准备与子项

### 3.1 路径约定

- **最终路径**：Runner 默认 `datasets_root=/mnt/private/dataset`，AISBench 实际读取
  `/mnt/private/dataset/ais_bench/datasets/`（`ais_bench` **有下划线**）。镜像内的
  `ais-bench-benchmark==3.1.20260630` 已经带全部数据集/模型/汇总器配置，共享卷不需要挂
  `aisbench_configs/datasets`、`models`、`summarizers`。
- **当前下载暂存路径**：`/mnt/private/dataset/aisbench/datasets/`（没有下划线）。下面脚本用
  `AIS_DATA` 指向这个暂存目录；下载、核对完成后，把目录迁移/改名为
  `/mnt/private/dataset/ais_bench/datasets/` 再运行 Runner。Runner 默认不会自动识别
  `aisbench` 这个暂存目录。
- 目标要求：**目录名、文件名、大小写和层级必须与 AISBench 配置里的 `path` 一致**；
  改名或改变层级会导致 `Dataset path ... is not exist` 或 `FileNotFoundError`。

### 3.2 先复用已有数据

先查看 `/mnt/private/dataset` 和 `/mnt/private/dataset/evalscope` 已有内容。按当前已知的
`evalscope` 布局：

| 来源 | AISBench 目标 | 说明 |
|---|---|---|
| `evalscope/LongBench-v2/` | `LongBench-v2/` | **可直接复用**：目录内 `data.json` 就是 AISBench 需要的文件；建议软链接或 `cp -a` 整个目录 |
| `evalscope/aime26/` | `aime2026/` | **可直接复用**：目录内 `aime2026.jsonl` 字段 `problem`/`answer` 符合；软链接或复制 |
| `evalscope/mmlu/data.tar` | `mmlu/{dev,val,test}/*.csv` | **可本地解压复用**：tar 内是 `data/{dev,val,test}/...`，解压时 `--strip-components=1`；没有 `data.tar` 再下载 `mmlu.zip` |
| `evalscope/MathVision/`（若存在） | `mathvision/` | 同为 ModelScope `evalscope/MathVision` 来源；复制前确认复制后顶层存在 `mathvision/data/test-*.parquet`（或 `mathvision/test-*.parquet`） |
| `evalscope/DocVQA/` | `DocVQA/DocVQA_VAL.tsv` | **不能直接链接**：evalscope 是 parquet，AISBench 需要 OpenXLab 的 TSV；按 3.4 下载 `DocVQA_VAL.tsv` |
| `evalscope/MMMU_Pro/` | `mmmu_pro/MMMU_Pro_10c.tsv`、`MMMU_Pro_V.tsv` | **不能直接链接**：evalscope 是 parquet（`standard (4 options)` 等），AISBench 需要 OpenXLab 的两个 TSV；按 3.4 下载 |
| `evalscope/ai2_arc/`、`aime24/`、`aime25/`、`ceval/`、`cmmlu/`、`gpqa_diamond/`、`gsm8k/` | 对应 `aime/`、`aime2025/`、`ARC/`、`ceval/formal_ceval/`、`cmmlu/`、`gpqa/`、`gsm8k/` | 这些 evalscope 目录是 parquet/字段名不同/层级不同，**不要直接软链接**；按 3.4 使用 AISBench 要求的压缩包或转换为对应布局 |

如果 `/mnt/private/dataset/` 下已经有其他同源原始数据，先按 3.5 的路径清单确认布局一致后再
复制或软链接到 `AIS_DATA`；例如已有的 `LongBench` 需要同时有 `LongBench/LongBench.py` 和
`LongBench/data/*.jsonl`，已有的 `mmlu_pro` 需要把 parquet 放到 `mmlu_pro/` 顶层（不是
`mmlu_pro/data/`）。不确定就先按 3.4 下载，避免复制出“目录存在但布局不对”的假就绪状态。

### 3.3 你最终选定的 20 个数据集

下表中的“目标目录/文件”都相对 `$AIS_DATA`（下载暂存时是
`/mnt/private/dataset/aisbench/datasets/`）。配置名填写到输入的 `datasets` 数组中；
**一个配置名通常已经包含该主数据集的所有子项**，不需要把所有子项都写进配置。

| 选择项 | 目标目录/关键文件 | 常用配置名与子项说明 | 准备方式 |
|---|---|---|---|
| `aime2024` | `aime/aime.jsonl` | `aime2024_gen_0_shot_str`（另有 `aime2024_gen`、`aime2024_gen_0_shot_chat_prompt`） | `aime.zip` 解压到 `aime/` |
| `aime2025` | `aime2025/aime2025.jsonl` | `aime2025_gen_0_shot_chat_prompt`（`aime2025_gen` 为别名；`aime2025_gen_0_shot_llmjudge` 需 judge，不建议） | `aime2025.zip` 解压到根目录 |
| `aime2026` | `aime2026/aime2026.jsonl` | `aime2026_gen_0_shot_str`（另有 `aime2026_gen`、`aime2026_gen_0_shot_chat_prompt`） | 复用 `evalscope/aime26`；或 `aime2026.zip` 解压到 `aime2026/` |
| `ARC_c` | `ARC/ARC-c/ARC-Challenge-{Dev,Test}.jsonl` | `ARC_c_gen_0_shot_chat_prompt`（另有 25-shot、ppl 变体） | `ARC.zip` 解压到根目录 |
| `ARC_e` | `ARC/ARC-e/ARC-Easy-{Dev,Test}.jsonl` | `ARC_e_gen_0_shot_chat_prompt`（另有 25-shot、ppl 变体） | 同一个 `ARC.zip` |
| `ceval` | `ceval/formal_ceval/{dev,val,test}/*.csv` | `ceval_gen_0_shot_cot_chat_prompt`：单个配置包含 52 个学科子项；另有 non-cot/str/5-shot/ppl 变体 | `ceval-exam.zip` 解压到 `ceval/formal_ceval/` |
| `cmmlu` | `cmmlu/{dev,test}/*.csv` | `cmmlu_gen_0_shot_cot_chat_prompt`：单个配置包含 67 个学科子项；另有 5-shot/ppl 变体 | `cmmlu.zip` 解压到根目录 |
| `gpqa` | `gpqa/gpqa_diamond.csv`（zip 另有 experts/extended/main） | `gpqa_gen_0_shot_cot_chat_prompt`（当前配置只启用 `diamond` 子项，abbr 为 `GPQA_diamond`；另有 str/ppl/gen 变体） | `gpqa.zip` 解压到根目录 |
| `gsm8k` | `gsm8k/{train,test,train_socratic,test_socratic}.jsonl` | `gsm8k_gen_0_shot_cot_str`（另有 0/4-shot、cot/non-cot、chat/str 变体） | `gsm8k.zip` 解压到根目录 |
| `longbench` | `LongBench/LongBench.py` + `LongBench/data/*.jsonl` | `longbench`：主配置聚合 21 个任务；单任务可用 `longbench_<task>_gen`，任务名见 3.3.1 | HuggingFace `zai-org/LongBench` clone 为 `LongBench/` |
| `longbenchv2` | `LongBench-v2/data.json` | `longbenchv2_gen`（另有别名 `longbenchv2_gen_75fbba`） | **复用 `evalscope/LongBench-v2`** |
| `mmlu` | `mmlu/{dev,val,test}/*.csv` | `mmlu_gen_5_shot_chat_prompt`：单个配置包含 57 个学科子项（abbr 形如 `lukaemon_mmlu_abstract_algebra`）；另有 0-shot cot、5-shot str、ppl 变体 | 解压 `evalscope/mmlu/data.tar` 到 `mmlu/`；没有则用 `mmlu.zip` |
| `mmlu_pro` | `mmlu_pro/test-00000-of-00001.parquet`、`validation-00000-of-00001.parquet` | `mmlu_pro_gen_0_shot_str`：单个配置包含 14 个类别子项（abbr 形如 `mmlu_pro_math`）；另有 5-shot 变体 | `mmlu_pro.zip` 解压到根目录 |
| `needlebench_v2` | `NeedleBench/`（`needles.jsonl`、`PaulGrahamEssays.jsonl`、`zh_*.jsonl`、`names.json`、`multi_needle_reasoning_*.json`） | 按长度/子任务选择，见 3.3.2；例：`needlebench_v2_32k`（32k 长度聚合）、`needlebench_v2_single_32k`、`needlebench_v2_multi_retrieval_32k`、`needlebench_v2_multi_reasoning_32k` | HuggingFace `opencompass/NeedleBench` clone 为 `NeedleBench/` |
| `SuperGLUE_BoolQ` | `SuperGLUE/BoolQ/val.jsonl`、`SuperGLUE/BoolQ/test.jsonl` | `SuperGLUE_BoolQ_gen_0_shot_str`（另有 cot/non-cot/5-shot/gen 变体） | `SuperGLUE.zip` 解压到根目录 |
| `MMMU_Pro` | `mmmu_pro/MMMU_Pro_10c.tsv`、`mmmu_pro/MMMU_Pro_V.tsv` | 10 选项：`mmmu_pro_options10_gen`、`mmmu_pro_options10_cot_gen`；vision：`mmmu_pro_vision_gen`、`mmmu_pro_vision_cot_gen`（均需 `enable_multimodal: true`） | OpenXLab 下载两个 TSV 到 `mmmu_pro/` |
| `MathVision` | `mathvision/data/test-*.parquet` | `mathvision_gen`（单个配置包含 5 个难度 level，即 level 1~5；均需 `enable_multimodal: true`） | ModelScope `evalscope/MathVision` clone 为 `mathvision/` |
| `Video-MME` | `Video-MME/videomme/test-00000-of-00001.parquet`、`Video-MME/video/*.mp4`、`subtitle/` | `videomme_gen`（单个配置；视频路径为 `file://`，需服务能读同路径；需 `enable_multimodal: true`） | HuggingFace `lmms-lab/Video-MME` 下载到 `Video-MME/`（体积大） |
| `DocVQA` | `DocVQA/DocVQA_VAL.tsv` | `docvqa_gen`（单子集，指标 anls；需 `enable_multimodal: true`） | OpenXLab 下载 `DocVQA_VAL.tsv` 到 `DocVQA/` |
| `textvqa` | `textvqa/textvqa_json/textvqa_val.jsonl`、`textvqa/train_images/` | `textvqa_gen_base64`（推荐，图片 base64）；`textvqa_gen` 使用本地图片路径；`glm4v_textvqa_gen_base64` 为特定模型输出格式（均需 `enable_multimodal: true`） | HuggingFace `maoxx241/textvqa_subset` clone 为 `textvqa/`，把根层 `*.json`/`*.jsonl` 移到 `textvqa/textvqa_json/` |

#### 3.3.1 `longbench` 的子项（21 个任务）

`longbench` 一个配置聚合以下 21 个任务；需要单任务时可使用 `longbench_<task>_gen`：

```text
2wikimqa dureader gov_report hotpotqa lcc lsht multi_news
multifieldqa_en multifieldqa_zh musique narrativeqa passage_count
passage_retrieval_en passage_retrieval_zh qasper qmsum repobench
samsum trec triviaqa vcsum
```

#### 3.3.2 `needlebench_v2` 的子项

- 可选长度：`4k`、`8k`、`32k`、`128k`、`200k`、`256k`、`1000k`。
- `needlebench_v2_<len>`：该长度下的聚合配置（含 single、multi_retrieval、multi_reasoning 子任务）；
  也可单独选 `needlebench_v2_single_<len>`、`needlebench_v2_multi_retrieval_<len>`、`needlebench_v2_multi_reasoning_<len>`。
- `8k` 另有 `needlebench_v2_multi_retrieval_compare_batch_8k`；
  额外 ATC 任务为 `atc_0shot_nocot_2_power_en`。

#### 3.3.3 和 EvalScope 的 `dataset_subsets` 有什么区别

EvalScope Runner 提供 `dataset_subsets` 入参，可以按科目/类别从主数据集中挑选子项；
**AISBench 原生没有同等的 `dataset_subsets` 参数，选择单位是配置名（`.py` 文件名）**，当前
Runner 也没有额外增加子项过滤参数。

但这不意味着需要把每个学科都写成一个数据集：AISBench 的很多**主配置本身已经把子项聚合在一起**，
跑一个主配置就会加载全部子项，并在 summary 中输出子项行和汇总行。Runner 解析 summary CSV 时会把
每一行保留为指标（`labels.dataset` 是 AISBench summary 里的数据集/子项缩写，例如
`lukaemon_mmlu_abstract_algebra`、`LongBench_2wikimqa`、`GPQA_diamond`、`mmlu_pro_math`；
`workload.datasets`/`workload.active_datasets` 记录的是你输入的配置名）。因此日常建议：

1. **跑全套子项**：只写一个主配置名，如 `mmlu_gen_5_shot_chat_prompt`、`ceval_gen_0_shot_cot_chat_prompt`、
   `cmmlu_gen_0_shot_cot_chat_prompt`、`mmlu_pro_gen_0_shot_str`、`longbench`、`gpqa_gen_0_shot_cot_chat_prompt`、
   `needlebench_v2_32k`；不要再为 52/57/67 个学科重复写配置。
2. **只跑某个子任务/变体**：AISBench 把可独立选择的子项做成了单独配置名时，再写对应子配置
   （如 LongBench 的 `longbench_narrativeqa_gen`、NeedleBench 的 `needlebench_v2_single_32k`、
   ARC 的 `ARC_c_*` / `ARC_e_*`、AIME 的 0-shot chat/str 变体、MMMU_Pro 的 options10/vision × cot/no-cot）。
3. **只想在 MMLU/C-Eval/CMMLU 等主配置内挑几个学科**：AISBench 没有 `dataset_subsets` 这样的
   运行时过滤能力；当前需要跑主配置的全套子项，或另行生成/修改数据集配置。不要把它误认为
   EvalScope 的 `dataset_subsets` 可以直接复用。

### 3.4 下载/复用命令（只准备上述 20 个数据集）

> 下面的 `AIS_DATA` 使用当前暂存路径 `/mnt/private/dataset/aisbench/datasets`；
> 如果已经切换到最终路径，只需把 `AIS_DATA` 改成
> `/mnt/private/dataset/ais_bench/datasets`。`zip` 压缩包顶层目录已是 AISBench 要求的名称时
> 直接解压到 `$AIS_DATA`；`aime.zip`、`ceval-exam.zip`、`aime2026.zip` 顶层目录不同，单独处理。

```bash
export AIS_DATA=/mnt/private/dataset/aisbench/datasets
export EVAL_DATA=/mnt/private/dataset/evalscope
mkdir -p "$AIS_DATA"
cd "$AIS_DATA"

# ---------- 复用 evalscope 已有数据 ----------
# LongBench-v2: 需要 $AIS_DATA/LongBench-v2/data.json
[ -e LongBench-v2 ] || ln -s "$EVAL_DATA/LongBench-v2" LongBench-v2

# aime2026: 需要 $AIS_DATA/aime2026/aime2026.jsonl
[ -e aime2026 ] || ln -s "$EVAL_DATA/aime26" aime2026
# 若不想软链接，也可复制：cp -a "$EVAL_DATA/aime26" aime2026

# mmlu: 优先从 evalscope/mmlu/data.tar 解压出 dev/val/test CSV
if [ ! -d mmlu/dev ] && [ -f "$EVAL_DATA/mmlu/data.tar" ]; then
  mkdir -p mmlu
  tar -xf "$EVAL_DATA/mmlu/data.tar" -C mmlu --strip-components=1
fi
if [ ! -d mmlu/dev ]; then
  curl -fL --retry 3 -o mmlu.zip \
    http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/mmlu.zip
  unzip -oq mmlu.zip && rm -f mmlu.zip
fi

# ---------- OpenCompass OSS 文本压缩包 ----------
for name in aime2025 ARC cmmlu gpqa gsm8k mmlu_pro SuperGLUE; do
  curl -fL --retry 3 -o "$name.zip" \
    "http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/$name.zip"
  unzip -oq "$name.zip" && rm -f "$name.zip"
done

# AIME2024: zip 根是 aime.jsonl，需要放进 aime/
mkdir -p aime
curl -fL --retry 3 -o aime/aime.zip \
  http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/aime.zip
unzip -oq aime/aime.zip -d aime && rm -f aime/aime.zip

# C-Eval: zip 根是 dev/val/test，需要放进 ceval/formal_ceval/
mkdir -p ceval/formal_ceval
curl -fL --retry 3 -o ceval/formal_ceval/ceval-exam.zip \
  https://www.modelscope.cn/datasets/opencompass/ceval-exam/resolve/master/ceval-exam.zip
unzip -oq ceval/formal_ceval/ceval-exam.zip -d ceval/formal_ceval
rm -f ceval/formal_ceval/ceval-exam.zip
```

如果 `evalscope/aime26` 不存在，可单独下载 `aime2026.zip`（zip 根是 `aime2026.jsonl`）：

```bash
mkdir -p "$AIS_DATA/aime2026"
curl -fL --retry 3 -o "$AIS_DATA/aime2026/aime2026.zip" \
  http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/aime2026.zip
unzip -oq "$AIS_DATA/aime2026/aime2026.zip" -d "$AIS_DATA/aime2026"
rm -f "$AIS_DATA/aime2026/aime2026.zip"
```

长文本与多模态数据（按需准备；`Video-MME` 体积很大）：

```bash
cd "$AIS_DATA"
git lfs install || true

# LongBench（目录名必须为 LongBench，内部需要 LongBench.py 和 data/*.jsonl）
[ -d LongBench ] || git clone https://huggingface.co/datasets/zai-org/LongBench.git LongBench

# NeedleBench（目录名必须为 NeedleBench）
[ -d NeedleBench ] || git clone https://huggingface.co/datasets/opencompass/NeedleBench.git NeedleBench

# MMMU-Pro（AISBench 需要 TSV，不是 evalscope 的 parquet）
mkdir -p mmmu_pro
wget -c -P mmmu_pro https://opencompass.openxlab.space/utils/VLMEval/MMMU_Pro_10c.tsv
wget -c -P mmmu_pro https://opencompass.openxlab.space/utils/VLMEval/MMMU_Pro_V.tsv

# DocVQA（AISBench 需要 TSV，不是 evalscope 的 parquet）
mkdir -p DocVQA
wget -c -P DocVQA https://opencompass.openxlab.space/utils/VLMEval/DocVQA_VAL.tsv

# MathVision（ModelScope；目录名小写 mathvision）
[ -d mathvision ] || git clone https://www.modelscope.cn/datasets/evalscope/MathVision.git mathvision

# TextVQA（目录名小写 textvqa；把根层 json/jsonl 移到 textvqa_json/）
if [ ! -d textvqa ]; then
  git clone https://huggingface.co/datasets/maoxx241/textvqa_subset.git textvqa
  mkdir -p textvqa/textvqa_json
  mv textvqa/*.json textvqa/*.jsonl textvqa/textvqa_json/ 2>/dev/null || true
fi

# Video-MME（目录名 Video-MME；包含 videomme/ 标注、video/ 视频、subtitle/）
if [ ! -d Video-MME ]; then
  huggingface-cli download lmms-lab/Video-MME --repo-type dataset --local-dir Video-MME
fi
```

说明：

- `LongBench`、`NeedleBench` 文件数量多、部分文件较大，clone 慢时使用同源内网镜像或先检查
  `/mnt/private/dataset` 是否已有同布局目录再复制。
- `MathVision` 首次加载时 AISBench 会在 `mathvision/MathVision_images/` 生成图片文件；如果
  数据集卷只读，请把该数据集放在可写目录，或预先让该子目录可写。
- `Video-MME`、`textvqa`（非 base64 配置）、`MathVision`、`MMMU_Pro`、`DocVQA` 属于多模态，
  运行前要在输入行加 `"enable_multimodal": true`；`Video-MME` 的 `videomme_gen` 和
  `textvqa_gen` 使用 `file://` 路径，纯在线服务请优先用 `textvqa_gen_base64` 并确认服务
  能访问视频/图片路径（必要时把相同路径挂载到被测服务侧）。

### 3.5 下载后核对目录布局

在暂存路径执行（如果已切到最终路径，把 `AIS_DATA` 改为 `/mnt/private/dataset/ais_bench/datasets`）：

```bash
AIS_DATA=/mnt/private/dataset/aisbench/datasets
for p in \
  aime/aime.jsonl \
  aime2025/aime2025.jsonl \
  aime2026/aime2026.jsonl \
  ARC/ARC-c/ARC-Challenge-Test.jsonl \
  ARC/ARC-e/ARC-Easy-Test.jsonl \
  ceval/formal_ceval/dev/accountant_dev.csv \
  cmmlu/dev/agronomy.csv \
  gpqa/gpqa_diamond.csv \
  gsm8k/test.jsonl \
  LongBench/LongBench.py \
  LongBench/data/2wikimqa.jsonl \
  LongBench-v2/data.json \
  mmlu/dev/abstract_algebra_dev.csv \
  mmlu_pro/test-00000-of-00001.parquet \
  NeedleBench/needles.jsonl \
  NeedleBench/names.json \
  SuperGLUE/BoolQ/val.jsonl \
  mmmu_pro/MMMU_Pro_10c.tsv \
  mmmu_pro/MMMU_Pro_V.tsv \
  mathvision/data \
  Video-MME/videomme/test-00000-of-00001.parquet \
  Video-MME/video \
  DocVQA/DocVQA_VAL.tsv \
  textvqa/textvqa_json/textvqa_val.jsonl \
  textvqa/train_images; do
  test -e "$AIS_DATA/$p" && echo "OK   $p" || echo "MISS $p"
done
```

全部 `OK` 后，把暂存目录迁移/改名为最终路径（确保目标不存在或内容已合并）：

```bash
mkdir -p /mnt/private/dataset/ais_bench
# 例：确认 /mnt/private/dataset/ais_bench/datasets 不存在或为空后执行
# mv /mnt/private/dataset/aisbench/datasets /mnt/private/dataset/ais_bench/datasets
```

之后用 `datasets_root=/mnt/private/dataset`（默认值）即可。若 `LongBench-v2`/`aime2026` 用的是
绝对路径软链接，它们指向 `/mnt/private/dataset/evalscope/...`，改名后仍然有效。

---

## 4. 参数


| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `datasets` | array | **必填** | ais_bench 数据集**配置名**列表（如 `gsm8k_gen_0_shot_cot_str`；裸名 `gsm8k` 会 `UTILS-MATCH-001`），逐个评测 |
| `datasets_root` | string | `/mnt/private/dataset` | 真实数据根（容器内绝对路径）；其下必须存在 `ais_bench/datasets/`，配置里的 `path` 会拼在该目录后 |
| `enable_multimodal` | bool | `false` | 多模态总开关；只有 `true` 才运行多模态配置，默认 false 时多模态项跳过；仅多模态且未开启会预检报错 |
| `max_out_len` | int | `1024` | 每题最大输出 tokens |
| `batch_size` | int | `64` | 并发批大小 |
| `num_prompts` | int | `0` | 限制抽样题数；0 = 跑完整数据集 |
| `num_warmups` | int | `0` | `--num-warmups`；**负数 = 不传该开关** |
| `request_rate` | number | `0` | req/s，0 = 不留间隔 |
| `temperature` | number | `0` | 采样温度，精度评测应为 0 |
| `ignore_eos` | bool | `false` | **精度场景保持 false** |
| `summarizer` | string | `example` | ais_bench 汇总器 |
| `merge_ds` | bool | `false` | 是否加 `--merge-ds` |
| `work_path` | string | `/tmp/aisbench-ws` | 可写工作目录 |
| `output_dir` | string | `""` | 空 = `$AG_OUTPUT_DIR/acc_out/ais_bench_outputs` |
| `run_timeout` | int | `0` | 单数据集超时秒数，0 = 不限 |
| `aisbench_cmd` | string | `ais_bench` | ais_bench 命令（按 shell 解析，离线冒烟指向桩） |
| `aisbench_extra_args` | string | `""` | 追加到 ais_bench 末尾的原始参数 |
| `no_stream` | bool | `false` | `true` 时不实时打屏（仍完整落盘） |

多行输入时每行都独立取上表的默认值；`output_dir` 留空（默认）时每组落到
`acc_out/g<组>/ais_bench_outputs`，显式给值时落到 `<output_dir>/g<组>`。

---

## 5. 产出

```
$AG_OUTPUT_DIR/
├── result.json              # 契约产物（附录 A schema 2.0）
├── result.csv               # 一行 = 组 × 数据集 × 指标（平台结果页直接预览）
├── accuracy_result.csv      # 与 result.csv 内容一致，兼容旧用户
├── logs/acc.log             # 汇总日志（每个数据集的完整 ais_bench 输出也在这里）
└── acc_out/
    ├── models/              # 单记录：本次生成的全部模型配置（可审计）
    ├── ds<i>_<dataset>/     # 单记录：该数据集实际使用的配置与 ais_bench 原始产物
    │   ├── model_config.py
    │   └── results/         # ais_bench 原始 results（csv/json）
    └── g<组>/               # 多记录：每组独立的目录，结构与上面相同
        ├── models/
        ├── ds<i>_<dataset>/
        └── ais_bench_outputs/
```

**指标**：`accuracy` / `score` / `bleu` / `rouge` / `pass_at_1` / `pass_at_5` / `f1` 等，
单位 `score`，`statistic` 固定 `mean`，`labels` 带 `dataset` / `metric` / `summarizer`。
每个 metric 的 `labels.group` 是 1-based 整数（单记录也是 `1`），所以不同组同名数据集
不会被 `(name, statistic, labels)` 唯一性去重吞掉。
同一 `(name, statistic, labels)` 只保留一条，重复的会被丢弃并在 `notes` 里报数。

**CSV**：根目录 `result.csv` 是平台结果页直接预览的聚合表，`accuracy_result.csv` 与它
内容一致。列固定为
`group,dataset,status,metric,value,unit,sample_size,reason,duration_s`；未出数的数据集也
有一行（`status=failed`、`reason` 说明原因）。单记录时 `group` 列为 `1`。

**result.json 的 workload**：单组保持原有键（`model_name` / `datasets` / `max_out_len` /
`batch_size` / `request_rate` / `summarizer` / `target`，以及 `active_datasets` /
`skipped_datasets` / `datasets_root` / `enable_multimodal`）；多组时额外带
`group_count` 与 `groups`（每组的 `group`、`input_line`、`datasets`、`active_datasets`、
`skipped_datasets`、`enable_multimodal`、`max_out_len`、`batch_size`、`request_rate`、
`summarizer`、`temperature`、`ignore_eos`、`status`、`datasets_total` / `datasets_succeeded` /
`datasets_skipped` / `datasets_failed` 等摘要），顶层原有键保留为第 1 组的摘要。

### 日志怎么看

平台采集**容器的 stdout/stderr** 落成 `logs/stdout.log`（§5.3），Runner 自己的进度日志
打 stderr、ais_bench 的输出打 stdout，两者都会进那个文件：

| 渠道 | 内容 | 实时？ |
|---|---|---|
| 容器 stdout/stderr | 进度行（`[aisbench-acc] ...`）+ ais_bench 逐行输出 | **是**，跑着就能看见 |
| `logs/acc.log` | 每个数据集的完整 ais_bench 输出 + 执行的命令行回显 | 随产出落盘 |

- ais_bench 的输出**逐行读取、逐行 flush**，长跑时不会"跑完才一次性刷出来"；
- `no_stream=true` 可关掉回显（只落盘），日志量大时用；
- 崩溃场景已兜住：`aisbench_cmd` 指错或镜像里没装 ais_bench 时返回退出码 126/127
  并写进日志，**不会抛 traceback 崩掉**（否则平台只能看到一个非零退出码，看不到原因）。

---

## 6. 相对旧流水线的修正

| # | 旧行为 | 后果 | 现在 |
|---|---|---|---|
| 1 | `ais_bench … \| tee log` 取 tee 的退出码 | ais_bench 崩了仍返回 0，Task 记 succeeded + 零结论 | 独立进程组执行，退出码归 ais_bench（§5.8） |
| 2 | 全量 JSONL 直接入 Mongo，平台侧看不到 `result.json` | 不符合 D-74 | `result.json` + `accuracy_result.csv` |
| 3 | `sed -i` 改镜像内模型配置 | 只读根文件系统直接失败；并行会串台 | 每数据集生成独立配置 + `--config-dir`，留档 |
| 4 | `--work-dir` 指向共享目录 | 产物落在共享目录、解析却扫数据集目录 → **永远解析不到分数** | `--work-dir` = 该数据集自己的目录 |
| 5 | 凭据写进模型配置文件 | 明文密钥落盘 | 配置里只写 `os.environ.get("ENDPOINT_API_KEY")` |
| 6 | 任一数据集失败即整轮红 | 已出的分数作废 | `on_failure: continue`，失败进 `notes` |

---

## 7. 本地开发

### 6.1 离线冒烟（假 ais_bench，不需要联网）

```bash
bash runners/aisbench-acc/tests/smoke.sh        # KEEP_TMP=1 保留沙箱
```

覆盖：静态契约 / 正常出数 / ais_bench 非零退出 / 退出 0 但无产物 / 4 类参数错误 /
配置名校验与裸名建议 / 多模态开关（跳过、拦截、显式开启）/ 多数据集 / 多行 JSONL 独立组
（值、参数与 CSV 按组对应）/ 多行 JSONL 逐行校验（原始行号）/ 部分组失败不中止后续组。

### 6.2 手动跑一次

```bash
AG_OUTPUT_DIR=/tmp/out \
AG_SERVED_URL=http://10.0.0.5:8000 \
AG_SERVED_MODEL_NAME=Qwen3-1.7B \
AG_MODEL_PATH=/models/Qwen3-1.7B \
bash runners/aisbench-acc/run.sh --params-file /path/to/params.jsonl
```

独立运行可用 `--url` / `--model_name` / `--model_path` 覆盖公共参数（§5.10）。

### 6.3 构建镜像

镜像由 CI 构建（`.github/workflows/runner.yml`），本地仅用于验证：

```bash
docker build -f runners/aisbench-acc/build/Dockerfile -t aisbench-acc:dev runners/aisbench-acc
```

Dockerfile 用官方多架构基础镜像 `python:3.10-slim-bookworm` + pip 装 ais_bench
（`AIS_BENCH_VERSION` 钉死）。**不能**直接 `FROM` ais_bench 官方合体镜像——它只有单架构，
过不了发布门禁的双架构检查。构建期自检会验证 `ais_bench --help`、驱动脚本语法、目录可写、
运行身份 10001。

---

## 8. 退出码与状态

| 退出码 | 场景 |
|---|---|
| `0` | 至少一个数据集出分（任意组） |
| `1` | 所有组的所有数据集都没出分（ais_bench 非零退出 / 超时 / 退出 0 但无产物） |
| `2` | 参数或输入错误（缺公共参数、`datasets` 为空、`AG_MODEL_PATH` 不存在、`work_path` 不可写） |

**一个数据集失败、其余成功** → `status: succeeded`，失败清单进 `notes`。
**多组输入中一组失败、其他组出数** → `status: succeeded`，失败组与失败数据集进 `notes`，
后续组照常执行；CSV 里失败组也有一行失败记录。
**全部失败** → `status: failed` + `error.code`（`RUNNER_NONZERO_EXIT` / `RUNNER_TIMEOUT`）。

---

## 9. 排障

| 现象 | 原因 / 处理 |
|---|---|
| `VALIDATION_ERROR: 不支持的数据集配置名` | `datasets` 填了裸数据集目录名或拼错配置名；按错误里的建议改成完整配置名（如 `gsm8k_gen_0_shot_cot_str`），完整清单与准备方式见第 3 节 |
| `VALIDATION_ERROR: datasets_root 不存在` / `缺少 ais_bench/datasets` | 真实数据未按 `ais_bench/datasets/<路径>` 挂载，或 `datasets_root` 不对；默认根为 `/mnt/private/dataset` |
| `VALIDATION_ERROR: 所选数据集均为多模态...` | 只选了多模态配置但未设置 `enable_multimodal: true` |
| `UTILS-MATCH-001 match config file failed` | 直接运行 ais_bench 时出现；本 Runner 已提前校验配置名并给出建议 |
| `RUNNER_NONZERO_EXIT` + 零分数 | 看 `logs/acc.log` 里该数据集的完整输出 |
| 分数明显偏低 | 检查是否误设 `ignore_eos: true` |
| `UTILS-CFG-002` / `UTILS-FILE-003` | `AG_MODEL_PATH` 下没有可用 tokenizer（本 Runner 已提前拦） |
