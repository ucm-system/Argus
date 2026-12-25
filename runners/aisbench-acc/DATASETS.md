# AISBench 离线数据集准备指南

本文对应镜像 `ais-bench-benchmark==3.1.20260630` 与当前共享卷布局，目标是把真实数据准备到：

```text
/mnt/private/dataset/ais_bench/datasets/
```

> 注意 AISBench 用的是 **`ais_bench`（下划线）**，其下是 **`datasets`**；你现在的空目录
> `/mnt/private/dataset/aisbench` 不是最终数据路径。建议直接创建/使用
> `/mnt/private/dataset/ais_bench/datasets`，不要把它做成 `aisbench/ais_bench/datasets`。
>
> 最后检查：`AIS_BENCH_DATASETS_CACHE=/mnt/private/dataset`；配置里的相对路径
> `path='ais_bench/datasets/gsm8k'` 会解析到
> `/mnt/private/dataset/ais_bench/datasets/gsm8k`。

## 1. 先看结论

- **镜像里已经包含全部配置，不需要挂载配置目录**：
  - 数据集配置 `ais_bench/benchmark/configs/datasets/**`：268 个 `.py`（其中 4 个是辅助模块，约 264 个可用配置）；
  - 模型配置 `ais_bench/benchmark/configs/models/**`：19 个；
  - 汇总器配置 `ais_bench/benchmark/configs/summarizers/**`：46 个。
- 因此 `aisbench_configs/datasets`、`models`、`summarizers` 这三个配置目录都不需要放在共享卷；
  **共享卷只需要真实数据集文件**。
- 现有 `/mnt/private/dataset/evalscope/` 中，**能直接作为 AISBench 数据复用的很少**：
  1. `LongBench-v2` → 直接链接为 `ais_bench/datasets/LongBench-v2`（内含 `data.json`，完全匹配）；
  2. `aime26` → 直接链接为 `ais_bench/datasets/aime2026`（内含 `aime2026.jsonl`，字段 `problem`/`answer` 匹配）；
  3. `mmlu` → 如果目录里有 `data.tar`，可本地解压出 AISBench 需要的 `dev/val/test/*.csv`（不需要重新下载）；没有则下载 `mmlu.zip`（约 2.4 MB）。
- 其余名字相近的数据集（`gsm8k`、`ceval`、`cmmlu`、`ai2_arc`、`DocVQA`、`MMMU_Pro` 等）**目录格式和 AISBench 要求不一致，不能直接做软链接**，按下面清单下载对应格式即可。文本类压缩包都很小，真正大的是多模态图片/视频/音频。
- `models` 如果你指的是**模型配置模板**：已随镜像带，不需要挂；
  如果指的是**模型权重/tokenizer**：不能随通用 Runner 镜像带，继续按模型挂到 `AG_MODEL_PATH`（API 精度评测实际只需要 tokenizer，不加载权重推理）。
- `summaries` 的正确名称是 **`summarizers`**，配置已在镜像内；运行产生的结果和汇总在 `$AG_OUTPUT_DIR`，不需要挂载。

## 2. 现有 `evalscope/` 目录处理建议

下表按你当前 `/mnt/private/dataset/evalscope/` 的实际目录名逐项说明。除明确写“直接链接”外，都不要把整个 evalscope 目录直接软链过去。

| evalscope 现有目录 | AISBench 对应数据集/目标 | 结论与操作 |
|---|---|---|
| `ai2_arc` | `ARC/ARC-e`、`ARC/ARC-c` | 不能直接链接（HF parquet 布局 vs AISBench JSONL）；下载 `ARC.zip`（约 454 KB） |
| `arc-agi-2` | 无对应配置 | AISBench 无此数据集，忽略 |
| `aime24` | `aime/aime.jsonl` | 不能直接链接（parquet vs jsonl）；下载 `aime.zip`（约 4.7 KB） |
| `aime25` | `aime2025/aime2025.jsonl` | 不能直接链接（文件名/字段与配置期望不同）；下载 `aime2025.zip`（约 4.8 KB） |
| `aime26` | `aime2026/aime2026.jsonl` | **可直接链接**：`ln -s "$EVAL/aime26" "$AIS/aime2026"` |
| `ceval` | `ceval/formal_ceval/{dev,val,test}/*.csv` | 不能直接链接（parquet 布局不同）；下载 `ceval-exam.zip`（约 1.5 MB）解压到 `ceval/formal_ceval` |
| `Chinese-SimpleQA` | 无对应配置 | AISBench 无此数据集，忽略（供 evalscope 使用） |
| `cmath` | 无对应配置 | AISBench 无此数据集，忽略 |
| `cmmlu` | `cmmlu/{dev,test}/*.csv` | 不能直接链接（现有主要是 parquet）；下载 `cmmlu.zip`（约 1.1 MB） |
| `CMMMU` | 无对应配置 | AISBench 无此数据集，忽略 |
| `DocVQA` | `DocVQA/DocVQA_VAL.tsv` | 不能直接链接（parquet 内含图片 vs OpenXLab TSV）；下载 `DocVQA_VAL.tsv` |
| `GeneralFunctionCall-Test` | 无对应配置（AISBench 的 `BFCL` 是另一套数据） | 忽略 |
| `gpqa_diamond` | `gpqa/*.csv` | 不能直接链接（jsonl vs csv）；下载 `gpqa.zip`（约 2.3 MB） |
| `gsm8k` | `gsm8k/{train,test,train_socratic,test_socratic}.jsonl` | 不能直接链接（parquet vs jsonl）；下载 `gsm8k.zip`（约 3.4 MB） |
| `GSM8K-V` | 无对应配置 | AISBench 无此数据集，忽略 |
| `LongBench-v2` | `LongBench-v2/data.json` | **可直接链接**：`ln -s "$EVAL/LongBench-v2" "$AIS/LongBench-v2"` |
| `mmlu` | `mmlu/{dev,val,test}/*.csv` | **本地复用**：存在 `data.tar` 时解压到 `mmlu/`；否则下载 `mmlu.zip`（约 2.4 MB） |
| `MMMU_Pro` | `mmmu_pro/MMMU_Pro_10c.tsv`、`MMMU_Pro_V.tsv` | 不能直接链接（HF parquet vs OpenXLab TSV）；下载两个 TSV |
| `OmniBench` | 无对应配置 | AISBench 无此数据集，忽略 |
| `SEED-Bench-2-Plus` | 无对应配置 | AISBench 无此数据集，忽略 |
| `sharegpt` | `sharegpt/ShareGPT_V3_unfiltered_cleaned_split.json` | 不是同一文件布局；且 AISBench 将 ShareGPT 归为性能专用，ACC 不需要。若跑性能再按第 6 节单文件下载 |
| `SWE-smith-trajectories` | 无对应配置 | 忽略 |
| `trie-workloads` | 无对应配置 | 忽略 |

> 结论：**可直接链接的只有 `LongBench-v2`、`aime26 → aime2026`**；`mmlu` 可从已有 `data.tar` 本地解压复用。其余均按 AISBench 格式下载。

## 3. P0：建议内网 Agent 先执行的文本数据集准备

下面脚本只使用小体积文本数据集（除个别压缩包外均 < 15 MB），所有命令都在
`$AIS_DATA` 下执行。先设置变量：

```bash
export AIS_DATA=/mnt/private/dataset/ais_bench/datasets
export EVAL_DATA=/mnt/private/dataset/evalscope
mkdir -p "$AIS_DATA"
cd "$AIS_DATA"
```

### 3.1 直接复用现有 evalscope 数据

```bash
# LongBench-v2：目录结构完全匹配
[ -e "$AIS_DATA/LongBench-v2" ] || ln -s "$EVAL_DATA/LongBench-v2" "$AIS_DATA/LongBench-v2"

# aime26 -> aime2026：目录内已有 aime2026.jsonl
[ -e "$AIS_DATA/aime2026" ] || ln -s "$EVAL_DATA/aime26" "$AIS_DATA/aime2026"

# mmlu：优先利用 evalscope/mmlu 自带的 data.tar（含 dev/val/test CSV）
if [ ! -d "$AIS_DATA/mmlu/dev" ] && [ -f "$EVAL_DATA/mmlu/data.tar" ]; then
  mkdir -p "$AIS_DATA/mmlu"
  tar -xf "$EVAL_DATA/mmlu/data.tar" -C "$AIS_DATA/mmlu" --strip-components=1
fi
```

如果 `$AIS_DATA/mmlu/dev` 最终不存在，用下面的命令下载 `mmlu.zip` 代替：

```bash
curl -fL --retry 3 -o /tmp/mmlu.zip \
  http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/mmlu.zip
unzip -oq /tmp/mmlu.zip -d "$AIS_DATA"
rm -f /tmp/mmlu.zip
```

### 3.2 下载其余 P0 文本数据集

```bash
cd "$AIS_DATA"

# GSM8K
curl -fL --retry 3 -o gsm8k.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/gsm8k.zip
unzip -oq gsm8k.zip && rm -f gsm8k.zip

# C-Eval（zip 根是 dev/val/test，需要放到 ceval/formal_ceval/ 下）
mkdir -p ceval/formal_ceval
curl -fL --retry 3 -o ceval/formal_ceval/ceval-exam.zip \
  https://www.modelscope.cn/datasets/opencompass/ceval-exam/resolve/master/ceval-exam.zip
unzip -oq ceval/formal_ceval/ceval-exam.zip -d ceval/formal_ceval
rm -f ceval/formal_ceval/ceval-exam.zip

# CMMLU
curl -fL --retry 3 -o cmmlu.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/cmmlu.zip
unzip -oq cmmlu.zip && rm -f cmmlu.zip

# AIME2024（zip 根是 aime.jsonl，需要放到 aime/ 下）
mkdir -p aime
curl -fL --retry 3 -o aime/aime.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/aime.zip
unzip -oq aime/aime.zip -d aime && rm -f aime/aime.zip

# AIME2025（zip 根已经是 aime2025/）
curl -fL --retry 3 -o aime2025.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/aime2025.zip
unzip -oq aime2025.zip && rm -f aime2025.zip

# AIME2026：如果不想用上面的 aime26 软链接，也可以单独下载
# mkdir -p aime2026
# curl -fL --retry 3 -o aime2026/aime2026.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/aime2026.zip
# unzip -oq aime2026/aime2026.zip -d aime2026 && rm -f aime2026/aime2026.zip

# ARC（ARC/ARC-e、ARC/ARC-c）
curl -fL --retry 3 -o ARC.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/ARC.zip
unzip -oq ARC.zip && rm -f ARC.zip

# GPQA
curl -fL --retry 3 -o gpqa.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/gpqa.zip
unzip -oq gpqa.zip && rm -f gpqa.zip

# MMLU-Pro（含 test/validation parquet）
curl -fL --retry 3 -o mmlu_pro.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/mmlu_pro.zip
unzip -oq mmlu_pro.zip && rm -f mmlu_pro.zip

# BBH
curl -fL --retry 3 -o BBH.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/BBH.zip
unzip -oq BBH.zip && rm -f BBH.zip

# DROP
curl -fL --retry 3 -o drop_simple_eval.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/drop_simple_eval.zip
unzip -oq drop_simple_eval.zip && rm -f drop_simple_eval.zip

# MATH
curl -fL --retry 3 -o math.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/math.zip
unzip -oq math.zip && rm -f math.zip

# HumanEval / HumanEval-X / MBPP
curl -fL --retry 3 -o humaneval.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/humaneval.zip
unzip -oq humaneval.zip && rm -f humaneval.zip
curl -fL --retry 3 -o humanevalx.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/humanevalx.zip
unzip -oq humanevalx.zip && rm -f humanevalx.zip
curl -fL --retry 3 -o mbpp.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/mbpp.zip
unzip -oq mbpp.zip && rm -f mbpp.zip

# IFEval
curl -fL --retry 3 -o ifeval.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/ifeval.zip
unzip -oq ifeval.zip && rm -f ifeval.zip

# HellaSwag / LAMBADA / RACE / TriviaQA / WinoGrande
for name in hellaswag lambada race triviaqa winogrande; do
  curl -fL --retry 3 -o "$name.zip" "http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/$name.zip"
  unzip -oq "$name.zip" && rm -f "$name.zip"
done

# PIQA（生成式配置期望 physicaliqa-train-dev/）
curl -fL --retry 3 -o physicaliqa-train-dev.zip \
  https://storage.googleapis.com/ai2-mosaic/public/physicaliqa/physicaliqa-train-dev.zip
unzip -oq physicaliqa-train-dev.zip && rm -f physicaliqa-train-dev.zip

# SuperGLUE（含 SuperGLUE/BoolQ/val.jsonl）
curl -fL --retry 3 -o SuperGLUE.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/SuperGLUE.zip
unzip -oq SuperGLUE.zip && rm -f SuperGLUE.zip

# FewCLUE（一次解压得到 FewCLUE/bustm、chid、cluewsc、csl、eprstmt、tnews）
curl -fL --retry 3 -o FewCLUE.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/FewCLUE.zip
unzip -oq FewCLUE.zip && rm -f FewCLUE.zip
```

### 3.3 准备后快速核对

```bash
AIS_DATA=/mnt/private/dataset/ais_bench/datasets
for p in \
  gsm8k/test.jsonl \
  mmlu/dev/abstract_algebra_dev.csv \
  ceval/formal_ceval/dev/accountant_dev.csv \
  cmmlu/dev/agronomy.csv \
  aime/aime.jsonl \
  aime2025/aime2025.jsonl \
  aime2026/aime2026.jsonl \
  ARC/ARC-e/ARC-Easy-Test.jsonl \
  gpqa/gpqa_diamond.csv \
  mmlu_pro/test-00000-of-00001.parquet \
  LongBench-v2/data.json; do
  test -e "$AIS_DATA/$p" && echo "OK   $p" || echo "MISS $p"
done
```

## 4. P1：其他文本数据集（按需下载）

| AISBench 配置目录 | 最终数据路径（相对 `ais_bench/datasets`） | 下载方式 |
|---|---|---|
| `agieval` | `agieval/` | 下载 `OpenCompassData-core-20240207.zip`，把 `data/AGIEval/data/v1/*` 复制到 `agieval/` |
| `lcsts` | `LCSTS/` | 同上 core zip，复制 `data/LCSTS/*` 到 `LCSTS/` |
| `siqa` | `siqa/` | 同上 core zip，复制 `data/siqa/*` 到 `siqa/` |
| `Xsum` | `Xsum/` | 同上 core zip，复制 `data/Xsum/*` 到 `Xsum/` |
| `dapo_math` | `dapo-math-17k/dapo-math-17k.parquet` | `git clone https://huggingface.co/datasets/BytedTsinghua-SIA/DAPO-Math-17k.git`；重命名目录为 `dapo-math-17k`，将 `data/dapo-math-17k.parquet` 移至目录根 |
| `mgsm` | `mgsm/mgsm_<lang>.tsv` | `git lfs install && git clone https://huggingface.co/datasets/juletxara/mgsm` |
| `livecodebench` | `code_generation_lite/` | `git lfs install && git clone https://huggingface.co/datasets/livecodebench/code_generation_lite`（保留仓库自带 `code_generation_lite.py`） |
| `longbench` | `LongBench/` | `git lfs install && git clone https://huggingface.co/datasets/zai-org/LongBench` |
| `leval` | `LEval/LEval/...` | `git lfs install && git clone https://huggingface.co/datasets/L4NLP/LEval` |
| `needlebench_v2` | `NeedleBench/` | `git lfs install && git clone https://huggingface.co/datasets/opencompass/NeedleBench NeedleBench` |
| `sharegpt` | `sharegpt/ShareGPT_V3_unfiltered_cleaned_split.json` | 仅性能使用；单文件下载见第 6 节 |
| `mtbench`、`synthetic` | — | 性能/合成专用，**ACC 不需要准备** |

> `OpenCompassData-core-20240207.zip` 官方地址：
> `https://github.com/open-compass/opencompass/releases/download/0.2.2.rc1/OpenCompassData-core-20240207.zip`。
> 单独的小包（`FewCLUE.zip`、`lambada.zip`、`race.zip`、`triviaqa.zip`、`winogrande.zip`、`SuperGLUE.zip` 等）已在上面的 P0 脚本中优先使用，不必为了它们下载 core 包。

## 5. P2：多模态数据集（需要视觉/视频/音频模型服务支持）

> AISBench 的多模态数据不能直接复用现有 `evalscope/` 下同名或近名的 ModelScope 目录：
> `DocVQA`、`MMMU_Pro` 在 evalscope 中是 parquet/原始图片格式，AISBench 需要的是 OpenXLab TSV；
> `CMMMU`、`GSM8K-V`、`OmniBench`、`SEED-Bench-2-Plus` 在 AISBench 中根本没有对应配置，不用为 AISBench 重复下载。
> 下面按 AISBench 配置目录列出需要单独获取的数据。

| AISBench 配置目录 | 最终数据路径（相对 `ais_bench/datasets`） | 下载方式 |
|---|---|---|
| `docvqa` | `DocVQA/DocVQA_VAL.tsv` | `mkdir -p DocVQA && wget -P DocVQA https://opencompass.openxlab.space/utils/VLMEval/DocVQA_VAL.tsv` |
| `infovqa` | `InfoVQA/InfoVQA_VAL.tsv` | `mkdir -p InfoVQA && wget -P InfoVQA https://opencompass.openxlab.space/utils/VLMEval/InfoVQA_VAL.tsv` |
| `mmmu_pro` | `mmmu_pro/MMMU_Pro_10c.tsv`、`mmmu_pro/MMMU_Pro_V.tsv` | `mkdir -p mmmu_pro && wget -P mmmu_pro https://opencompass.openxlab.space/utils/VLMEval/MMMU_Pro_10c.tsv https://opencompass.openxlab.space/utils/VLMEval/MMMU_Pro_V.tsv` |
| `mmstar` | `mmstar/MMStar.tsv` | `mkdir -p mmstar && wget -O mmstar/MMStar.tsv https://www.modelscope.cn/datasets/evalscope/MMStar/resolve/master/MMStar.tsv` |
| `mmmu` | `mmmu/<学科>/validation-*.parquet` | `git lfs install && git clone https://www.modelscope.cn/datasets/AI-ModelScope/MMMU.git mmmu` |
| `mathvision` | `mathvision/data/test-*.parquet`（图片会落盘到 `mathvision/MathVision_images/`） | `git lfs install && git clone https://www.modelscope.cn/datasets/evalscope/MathVision.git mathvision` |
| `realworldqa` | `RealworldQA/data/test-*.parquet` | `git lfs install && git clone https://huggingface.co/datasets/xai-community/realworldqa RealworldQA` |
| `textvqa` | `textvqa/textvqa_json/textvqa_val.jsonl` + `train_images/` | clone `https://huggingface.co/datasets/maoxx241/textvqa_subset` 为 `textvqa`，把 `textvqa/*.json`/`*.jsonl` 移到 `textvqa/textvqa_json/` |
| `videobench` | `videobench/*_QA_new.json` + `videobench/answer/ANSWER.json` | `git lfs install && git clone https://huggingface.co/datasets/maoxx241/videobench_subset videobench` |
| `videomme` | `Video-MME/videomme/test-00000-of-00001.parquet` + `Video-MME/video/` + `subtitle/` | `git lfs install && git clone https://huggingface.co/datasets/lmms-lab/Video-MME Video-MME`（体积很大，建议 `huggingface-cli download lmms-lab/Video-MME --repo-type dataset --local-dir Video-MME`） |
| `vocalsound` | `vocalsound/*.wav` | clone `https://huggingface.co/datasets/maoxx241/audio_vocalsound_16k_subset` 为 `vocalsound`，把 `subset1`~`subset5` 内文件移到 `vocalsound/` 根 |
| `refcoco` | `RefCOCO/data/*.parquet` | `huggingface-cli download lmms-lab/RefCOCO --repo-type dataset --local-dir RefCOCO` |
| `refcoco_plus` | `RefCOCOplus/data/*.parquet` | `huggingface-cli download lmms-lab/RefCOCOplus --repo-type dataset --local-dir RefCOCOplus` |
| `refcocog` | `RefCOCOg/data/*.parquet` | `huggingface-cli download lmms-lab/RefCOCOg --repo-type dataset --local-dir RefCOCOg` |
| `ocrbench_v2` | `ocrbench_v2/OCRBench_v2.tsv` | `mkdir -p ocrbench_v2 && wget -O ocrbench_v2/OCRBench_v2.tsv 'https://huggingface.co/datasets/QYWH/ocrbench_v2/resolve/main/OCRBench_v2.tsv?download=true'` |
| `omnidocbench` | `OmniDocBench/OmniDocBench.json` + `OmniDocBench/images/` | 按 README：`GIT_LFS_SKIP_SMUDGE=1 git clone https://huggingface.co/datasets/opendatalab/OmniDocBench`，进入目录 `git checkout 91fe284bbfacfa687959ae3eb00846ca852aa907 && git lfs pull` |
| `hle` | `hle/data/test-00000-of-00001.parquet` | HF `cais/hle`（需额外 judge 配置，见第 6 节；不建议直接作为 ACC 首批） |
| `gedit` | `GEdit-Bench/` | 需要图像编辑模型 + LLM judge；当前 ACC Runner 不支持，暂不下载 |
| `mm_custom` | `mm_custom/mm_custom.jsonl` | 自定义样本，按配置字段自行准备；无官方下载 |
| `custom` | `custom/mcq.jsonl`、`custom/qa.jsonl` | 自定义样本，自行准备；无官方下载 |

多模态数据还有两个注意点：
1. 大部分 `*_gen.py` 配置用 `file://` 把本地图片/视频路径传给服务端，要求**被测服务所在进程能读同一路径**；
   纯在线 API 服务优先选择带 `base64` 后缀的配置（`textvqa_gen_base64`、`realworldqa_gen_base64`、
   `videobench_gen_base64`、`vocalsound_gen_base64`、`refcoco*_gen_base64` 等）。
2. 当前 `aisbench-acc` 镜像只安装了 `ais-bench-benchmark == 3.1.20260630` + 基础依赖；
   `ocrbench_v2`、`omnidocbench` 还需要额外 Python 依赖包，**先补镜像依赖再使用**，否则装完数据仍会在运行时报 ImportError。

## 6. 特殊 / 不建议用于 ACC 的配置

| 配置目录 | 原因 / 处理 |
|---|---|
| `BFCL` | 数据在 `bfcl-eval` 依赖包中，不在 `ais_bench/datasets`；并需要 `vllm_api_function_call_chat` 模型配置，而当前 ACC Runner 固定 `vllm_api_stream_chat`。先跳过 |
| `hle`、`gedit` | 需要 LLM-as-judge / 图像编辑模型；当前 Runner 未注入 judge 配置，先跳过 |
| `mm_custom`、`custom` | 自定义样例文件，需要按自己业务准备 |
| `mooncake_trace` | 需要 trace 文件，配置中 `path=''`；非标准精度评测 |
| `sharegpt` | AISBench 标记为性能专用 (`ONLY_PERF_DATASETS`)；ACC 不需要。若性能测试需要，单文件下载：`curl -fL -o sharegpt/ShareGPT_V3_unfiltered_cleaned_split.json https://huggingface.co/datasets/anon8231489123/ShareGPT_Vicuna_unfiltered/resolve/main/ShareGPT_V3_unfiltered_cleaned_split.json` |
| `mtbench` | 性能专用 (`ONLY_PERF_DATASETS`)；若需要，`question.jsonl` 来自 `HuggingFaceH4/mt_bench_prompts` |
| `synthetic` | 随机合成性能数据，无外部文件，ACC 不选 |
| `demo` | 复用 `gsm8k` 数据，先准备 P0 的 `gsm8k` 即可 |
| `piqa_ppl_*` | 需要 `ais_bench/datasets/piqa` 另一种布局；优先选 `piqa_gen_*`（用 P0 的 `physicaliqa-train-dev`） |
| `*_llmjudge` 配置（如 `aime2025_gen_0_shot_llmjudge`） | 需要额外裁判模型；当前 Runner 默认未配置 judge，优先选普通 `gen` 配置 |

## 7. 当前 Runner 需要的环境变量/路径提醒

- `datasets_dir`（旧语义：AISBench 配置目录）当前 Runner 仍会预检
  `/mnt/private/dataset/aisbench_configs/datasets` 是否存在含 `*.py`；如果之后要彻底不再挂配置目录，需要先改 Runner
  （镜像已自带配置，可改为只使用内置配置）。本次数据集准备阶段可以暂时保留这个旧挂载目录。
- `datasets_root` 默认是 `/mnt/private/dataset`，Runner 会把 `AIS_BENCH_DATASETS_CACHE` 设为这个路径；
  数据按本文放在 `/mnt/private/dataset/ais_bench/datasets/` 即可直接命中。
- `AG_MODEL_PATH` 仍然需要，指向模型/tokenizer 目录（独立于数据集卷）。
- 如果共享卷直接只挂 `ais_bench/datasets` 到容器内同路径 `/mnt/private/dataset/ais_bench/datasets:ro`，
  其余默认值不需要改。

## 8. 可用配置分类总览（自动生成）

> 这里列出镜像内置的全部顶层数据集目录；4 个纯辅助模块（`bbh_free_form_sets_lib_prompt.py`、
> `bbh_multiple_choice_sets_lib_prompt.py`、`bbh_subset_settings.py`、`mmlu_pro_categories.py`）不是可评测配置，已排除。
> 每行的配置名可直接作为 `datasets` 数组元素（省略 `.py`）。

| AISBench 数据集目录 | 分类 / 模态 | 可用配置名（`datasets` 值，不含 `.py`） |
|---|---|---|
| `agieval` | 纯文本 / 综合考试 | `agieval_gen_0_shot_chat_prompt` |
| `aime2024` | 纯文本 / 数学 | `aime2024_gen`, `aime2024_gen_0_shot_chat_prompt`, `aime2024_gen_0_shot_str` |
| `aime2025` | 纯文本 / 数学 | `aime2025_gen`, `aime2025_gen_0_shot_chat_prompt`, `aime2025_gen_0_shot_llmjudge` |
| `aime2026` | 纯文本 / 数学 | `aime2026_gen`, `aime2026_gen_0_shot_chat_prompt`, `aime2026_gen_0_shot_str` |
| `ARC_c` | 纯文本 / 推理/科学常识 | `ARC_c_gen_0_shot_chat_prompt`, `ARC_c_gen_25_shot_chat_prompt`, `ARC_c_ppl_0_shot_str` |
| `ARC_e` | 纯文本 / 推理/科学常识 | `ARC_e_gen_0_shot_chat_prompt`, `ARC_e_gen_25_shot_chat_prompt`, `ARC_e_ppl_0_shot_str` |
| `bbh` | 纯文本 / 推理 | `bbh_gen`, `bbh_gen_3_shot_cot_chat` |
| `BFCL` | 纯文本 / 工具调用/函数调用 / 当前 ACC 暂不推荐 | `BFCL_gen_all`, `BFCL_gen_ids`, `BFCL_gen_irrelevance`, `BFCL_gen_java`, `BFCL_gen_javascript`, `BFCL_gen_live`, `BFCL_gen_live_irrelevance`, `BFCL_gen_live_multiple`, `BFCL_gen_live_parallel`, `BFCL_gen_live_parallel_multiple`, `BFCL_gen_live_relevance`, `BFCL_gen_live_simple`, `BFCL_gen_multi_turn`, `BFCL_gen_multi_turn_base`, `BFCL_gen_multi_turn_long_context`, `BFCL_gen_multi_turn_miss_func`, `BFCL_gen_multi_turn_miss_param`, `BFCL_gen_multiple`, `BFCL_gen_non_live`, `BFCL_gen_parallel`, `BFCL_gen_parallel_multiple`, `BFCL_gen_simple`, `BFCL_gen_single_turn` |
| `ceval` | 纯文本 / 中文知识 | `ceval_gen`, `ceval_gen_0_shot_cot_chat_prompt`, `ceval_gen_0_shot_noncot_chat_prompt`, `ceval_gen_0_shot_str`, `ceval_gen_0_shot_str_perf`, `ceval_gen_5_shot_str`, `ceval_ppl_0_shot_str` |
| `cmmlu` | 纯文本 / 中文知识 | `cmmlu_gen_0_shot_cot_chat_prompt`, `cmmlu_gen_5_shot_cot_chat_prompt`, `cmmlu_ppl_0_shot_cot_chat_prompt` |
| `custom` | 纯文本 / 自定义文本 | `custom_mcq_gen`, `custom_qa_gen` |
| `dapo_math` | 纯文本 / 数学 | `dapo_math_gen`, `dapo_math_gen_0_shot_cot_str`, `dapo_math_gen_0_shot_str` |
| `demo` | 纯文本 / 示例（gsm8k 子集） | `demo_gsm8k_gen_0_shot_cot_str_perf`, `demo_gsm8k_gen_4_shot_cot_chat_prompt` |
| `docvqa` | 多模态-图像 / 文档问答 | `docvqa_gen` |
| `drop` | 纯文本 / 阅读理解 | `drop_gen_0_shot_str`, `drop_gen_3_shot_str` |
| `FewCLUE_bustm` | 纯文本 / 中文语义匹配 | `FewCLUE_bustm_ppl_0_shot_chat` |
| `FewCLUE_chid` | 纯文本 / 中文完形填空 | `FewCLUE_chid_ppl_0_shot_str` |
| `FewCLUE_cluewsc` | 纯文本 / 中文指代消解 | `FewCLUE_cluewsc_ppl_0_shot_chat` |
| `FewCLUE_csl` | 纯文本 / 中文关键词识别 | `FewCLUE_csl_ppl_0_shot_str` |
| `FewCLUE_eprstmt` | 纯文本 / 中文情感分类 | `FewCLUE_eprstmt_ppl_0_shot_chat` |
| `FewCLUE_tnews` | 纯文本 / 中文新闻分类 | `FewCLUE_tnews_ppl_0_shot_chat` |
| `gedit` | 多模态-图像编辑 / LLM judge / 当前 ACC 暂不推荐 | `gedit_gen_0_shot_llmjudge` |
| `gpqa` | 纯文本 / 科学知识 | `gpqa_gen`, `gpqa_gen_0_shot_cot_chat_prompt`, `gpqa_gen_0_shot_str`, `gpqa_ppl_0_shot_str` |
| `gsm8k` | 纯文本 / 数学 | `gsm8k_gen`, `gsm8k_gen_0_shot_cot_chat_prompt`, `gsm8k_gen_0_shot_cot_str`, `gsm8k_gen_0_shot_cot_str_perf`, `gsm8k_gen_0_shot_noncot_chat_prompt`, `gsm8k_gen_4_shot_cot_chat_prompt`, `gsm8k_gen_4_shot_cot_str` |
| `hellaswag` | 纯文本 / 常识推理 | `hellaswag_gen_0_shot_chat_prompt`, `hellaswag_gen_10_shot_chat_prompt`, `hellaswag_ppl_0_shot_chat_prompt` |
| `hle` | 多模态-图像 / LLM judge / 当前 ACC 暂不推荐 | `hle_llmjudge` |
| `humaneval` | 纯文本 / 代码生成 | `humaneval_gen_0_shot`, `humaneval_gen_0_shot_perf` |
| `humanevalx` | 纯文本 / 多语言代码 | `humanevalx_gen_0_shot` |
| `ifeval` | 纯文本 / 指令遵循 | `ifeval_0_shot_gen_str` |
| `infovqa` | 多模态-图像 / 问答 | `infovqa_gen` |
| `lambada` | 纯文本 / 语言建模/完形填空 | `lambada_gen`, `lambada_gen_0_shot_chat`, `lambada_gen_0_shot_str` |
| `lcsts` | 纯文本 / 中文摘要 | `lcsts_gen`, `lcsts_gen_0_shot_chat`, `lcsts_gen_0_shot_str` |
| `leval` | 纯文本 / 长文本理解 | `leval_code_u_gen`, `leval_coursera_gen`, `leval_financial_qa_gen`, `leval_gov_report_summ_gen`, `leval_gsm100_gen`, `leval_legal_contract_qa_gen`, `leval_meeting_summ_gen`, `leval_multidoc_qa_gen`, `leval_narrative_qa_gen`, `leval_natural_question_gen`, `leval_news_summ_gen`, `leval_paper_assistant_gen`, `leval_patent_summ_gen`, `leval_quality_gen`, `leval_review_summ_gen`, `leval_scientific_qa_gen`, `leval_sci_fi_gen`, `leval_topic_retrieval_gen`, `leval_tpo_gen`, `leval_tv_show_summ_gen` |
| `livecodebench` | 纯文本 / 代码生成 | `livecodebench_0_shot_chat_v4_v5`, `livecodebench_0_shot_chat_v4_v5_v6`, `livecodebench_0_shot_chat_v6`, `livecodebench_code_generate_lite_gen_0_shot_chat` |
| `longbench` | 纯文本 / 长文本理解 | `longbench`, `longbench_2wikimqa_gen`, `longbench_2wikimqa_gen_6b3efc`, `longbench_dureader_gen`, `longbench_dureader_gen_c6c7e4`, `longbench_gov_report_gen`, `longbench_gov_report_gen_54c5b0`, `longbench_hotpotqa_gen`, `longbench_hotpotqa_gen_6b3efc`, `longbench_lcc_gen`, `longbench_lcc_gen_6ba507`, `longbench_lsht_gen`, `longbench_lsht_gen_e8a339`, `longbench_multi_news_gen`, `longbench_multi_news_gen_6f9da9`, `longbench_multifieldqa_en_gen`, `longbench_multifieldqa_en_gen_d3838e`, `longbench_multifieldqa_zh_gen`, `longbench_multifieldqa_zh_gen_e9a7ef`, `longbench_musique_gen`, `longbench_musique_gen_6b3efc`, `longbench_narrativeqa_gen`, `longbench_narrativeqa_gen_a68305`, `longbench_passage_count_gen`, `longbench_passage_count_gen_dcdaab`, `longbench_passage_retrieval_en_gen`, `longbench_passage_retrieval_en_gen_734db5`, `longbench_passage_retrieval_zh_gen`, `longbench_passage_retrieval_zh_gen_01cca2`, `longbench_qasper_gen`, `longbench_qasper_gen_6b3efc`, `longbench_qmsum_gen`, `longbench_qmsum_gen_d33331`, `longbench_repobench_gen`, `longbench_repobench_gen_6df953`, `longbench_samsum_gen`, `longbench_samsum_gen_f4416d`, `longbench_trec_gen`, `longbench_trec_gen_824187`, `longbench_triviaqa_gen`, `longbench_triviaqa_gen_d30cb9`, `longbench_vcsum_gen`, `longbench_vcsum_gen_f7a8ac` |
| `longbenchv2` | 纯文本 / 长文本理解 | `longbenchv2_gen`, `longbenchv2_gen_75fbba` |
| `math` | 纯文本 / 数学 | `math500_gen_0_shot_cot_chat_prompt`, `math_prm800k_500_0shot_cot_gen`, `math_prm800k_500_5shot_cot_gen` |
| `mathvision` | 多模态-图像 / 数学 | `mathvision_gen` |
| `mbpp` | 纯文本 / 代码生成 | `mbpp_passk_gen_3_shot_chat_prompt`, `sanitized_mbpp_passk_gen_3_shot_chat_prompt` |
| `mgsm` | 纯文本 / 多语言数学 | `mgsm_gen_0_shot_cot_chat_prompt`, `mgsm_gen_8_shot_cot_chat_prompt` |
| `mm_custom` | 多模态-自定义 | `mm_custom_gen` |
| `mmlu` | 纯文本 / 英文知识 | `mmlu_gen`, `mmlu_gen_0_shot_cot_chat_prompt`, `mmlu_gen_5_shot_chat_prompt`, `mmlu_gen_5_shot_str`, `mmlu_ppl_0_shot_str` |
| `mmlu_pro` | 纯文本 / 英文知识 | `mmlu_pro_gen_0_shot_str`, `mmlu_pro_gen_5_shot_str` |
| `mmmu` | 多模态-图像 / 学科 | `mmmu_gen` |
| `mmmu_pro` | 多模态-图像 / 学科 | `mmmu_pro_options10_cot_gen`, `mmmu_pro_options10_gen`, `mmmu_pro_vision_cot_gen`, `mmmu_pro_vision_gen` |
| `mmstar` | 多模态-图像 / 学科 | `mmstar_gen`, `mmstar_gen_cot` |
| `mooncake_trace` | 纯文本 / trace 重放（特殊） | `mooncake_trace_gen` |
| `mtbench` | 纯文本 / 多轮对话（性能专用） / 不建议 ACC | `mtbench_gen` |
| `needlebench_v2` | 纯文本 / 长文本/检索 | `atc_0shot_nocot_2_power_en`, `needlebench_v2_1000k`, `needlebench_v2_multi_reasoning_1000k`, `needlebench_v2_multi_retrieval_1000k`, `needlebench_v2_single_1000k`, `needlebench_v2_128k`, `needlebench_v2_multi_reasoning_128k`, `needlebench_v2_multi_retrieval_128k`, `needlebench_v2_single_128k`, `needlebench_v2_200k`, `needlebench_v2_multi_reasoning_200k`, `needlebench_v2_multi_retrieval_200k`, `needlebench_v2_single_200k`, `needlebench_v2_256k`, `needlebench_v2_multi_reasoning_256k`, `needlebench_v2_multi_retrieval_256k`, `needlebench_v2_single_256k`, `needlebench_v2_32k`, `needlebench_v2_multi_reasoning_32k`, `needlebench_v2_multi_retrieval_32k`, `needlebench_v2_single_32k`, `needlebench_v2_4k`, `needlebench_v2_multi_reasoning_4k`, `needlebench_v2_multi_retrieval_4k`, `needlebench_v2_single_4k`, `needlebench_v2_8k`, `needlebench_v2_multi_reasoning_8k`, `needlebench_v2_multi_retrieval_8k`, `needlebench_v2_multi_retrieval_compare_batch_8k`, `needlebench_v2_single_8k` |
| `ocrbench_v2` | 多模态-图像 / OCR | `ocrbench_v2_gen_0_shot_chat` |
| `omnidocbench` | 多模态-图像 / 文档解析 | `omnidocbench_gen` |
| `piqa` | 纯文本 / 常识推理 | `piqa_gen_0_shot_chat_prompt`, `piqa_gen_0_shot_str`, `piqa_ppl_0_shot_str` |
| `race` | 纯文本 / 阅读理解 | `race_gen`, `race_high_gen_5_shot_chat`, `race_high_gen_5_shot_cot_chat`, `race_middle_gen_5_shot_chat`, `race_middle_gen_5_shot_cot_chat`, `race_ppl_0_shot_chat` |
| `realworldqa` | 多模态-图像 / 问答 | `realworldqa_gen`, `realworldqa_gen_base64` |
| `refcoco` | 多模态-图像 / 定位 | `refcoco_gen`, `refcoco_gen_base64` |
| `refcoco_plus` | 多模态-图像 / 定位 | `refcoco_plus_gen`, `refcoco_plus_gen_base64` |
| `refcocog` | 多模态-图像 / 定位 | `refcocog_gen`, `refcocog_gen_base64` |
| `sharegpt` | 纯文本 / 多轮对话（性能专用） / 不建议 ACC | `sharegpt_gen` |
| `siqa` | 纯文本 / 常识推理 | `siqa_gen`, `siqa_gen_0_shot_chat`, `siqa_ppl_0_shot_chat` |
| `SuperGLUE_BoolQ` | 纯文本 / 英文阅读理解 | `SuperGLUE_BoolQ_gen`, `SuperGLUE_BoolQ_gen_0_shot_cot_str`, `SuperGLUE_BoolQ_gen_0_shot_noncot_str`, `SuperGLUE_BoolQ_gen_0_shot_str`, `SuperGLUE_BoolQ_gen_0_shot_str_perf`, `SuperGLUE_BoolQ_gen_5_shot_str` |
| `synthetic` | 纯文本 / 随机合成（性能专用） / 不建议 ACC | `synthetic_gen`, `synthetic_gen_string`, `synthetic_gen_tokenid` |
| `textvqa` | 多模态-图像 / 文本问答 | `glm4v_textvqa_gen_base64`, `textvqa_gen`, `textvqa_gen_base64` |
| `triviaqa` | 纯文本 / 知识问答 | `triviaqa_gen_5_shot_chat_prompt` |
| `videobench` | 多模态-视频 / 问答 | `videobench_gen`, `videobench_gen_base64` |
| `videomme` | 多模态-视频 / 问答 | `videomme_gen` |
| `vocalsound` | 多模态-音频 / 分类 | `vocalsound_gen`, `vocalsound_gen_base64` |
| `winogrande` | 纯文本 / 指代消解 | `winogrande_gen_0_shot_chat_prompt`, `winogrande_gen_5_shot_chat_prompt` |
| `Xsum` | 纯文本 / 英文摘要 | `Xsum_gen`, `Xsum_gen_0_shot_chat`, `Xsum_gen_0_shot_str` |
