# AISBench 经典数据集准备指南

对应镜像 `ais-bench-benchmark==3.1.20260630`。最终数据目录：

```text
/mnt/private/dataset/ais_bench/datasets/
```

> AISBench 目录名是 **`ais_bench`（下划线）**，其下是 **`datasets`**；
> `/mnt/private/dataset/aisbench` 不是最终数据路径。
> Runner 默认 `datasets_root=/mnt/private/dataset`，会设置
> `AIS_BENCH_DATASETS_CACHE=/mnt/private/dataset`；
> 配置里的 `path='ais_bench/datasets/gsm8k'` 即解析到
> `/mnt/private/dataset/ais_bench/datasets/gsm8k`。

## 1. 先看结论

- 镜像 **已经内置全部配置**，不需要挂载 `aisbench_configs/datasets`、`models`、`summarizers`；
  共享卷只维护真实数据集文件。
- 现有 `/mnt/private/dataset/evalscope/` 中，本经典清单真正能直接复用的只有：
  - `LongBench-v2` → 直接软链接为 `ais_bench/datasets/LongBench-v2`；
  - `mmlu` → 如果存在 `data.tar`，本地解压出 `dev/val/test/*.csv` 即可（不需要重新下载）。
- `aime26` 也可以直接链接为 `ais_bench/datasets/aime2026`（可选，不在下面的最小经典清单中）。
- 其余名字重合的数据集（`gsm8k`、`ceval`、`cmmlu`、`ai2_arc`、`DocVQA`、`MMMU_Pro` 等）
  **格式和 AISBench 要求不一致，不能直接软链接**，按下面清单按 AISBench 格式下载。
- `models` 指**模型配置模板**时已随镜像带；指**模型权重/tokenizer**时不能随通用镜像带，
  继续按模型挂到 `AG_MODEL_PATH`。`summarizers` 配置已内置；运行产物写到 `$AG_OUTPUT_DIR`。

## 2. 经典数据集清单（按类型各选代表）

| 类型 | 推荐配置名（`datasets` 值） | 最终数据位置与准备方式 |
|---|---|---|
| 数学 | `gsm8k_gen_0_shot_cot_str` | 下载 `gsm8k.zip`（3.4 MB）解压到 `gsm8k/` |
| 数学（竞赛） | `aime2024_gen_0_shot_str` | 下载 `aime.zip`（4.7 KB）解压到 `aime/`（zip 根是 `aime.jsonl`） |
| 数学（硬题） | `math500_gen_0_shot_cot_chat_prompt` | 下载 `math.zip`（4.4 MB）解压到 `math/`（需要 `test_prm800k_500.jsonl`） |
| 英文知识 | `mmlu_gen_5_shot_chat_prompt` | 复用 `evalscope/mmlu/data.tar` 解压到 `mmlu/`；或下载 `mmlu.zip`（2.4 MB） |
| 英文知识（专业版） | `mmlu_pro_gen_0_shot_str` | 下载 `mmlu_pro.zip`（3.6 MB）解压到 `mmlu_pro/` |
| 中文知识 | `ceval_gen_0_shot_cot_chat_prompt` | 下载 `ceval-exam.zip`（1.5 MB），解压到 `ceval/formal_ceval/` |
| 中文知识 | `cmmlu_gen_0_shot_cot_chat_prompt` | 下载 `cmmlu.zip`（1.1 MB）解压到 `cmmlu/` |
| 科学难题 | `gpqa_gen_0_shot_cot_chat_prompt` | 下载 `gpqa.zip`（2.3 MB）解压到 `gpqa/` |
| 复杂推理 | `bbh_gen_3_shot_cot_chat` | 下载 `BBH.zip`（330 KB）解压到 `BBH/` |
| 英文常识 | `hellaswag_gen_0_shot_chat_prompt` | 下载 `hellaswag.zip`（2.8 MB）解压到 `hellaswag/` |
| 阅读理解 | `race_high_gen_5_shot_cot_chat` | 下载 `race.zip`（2.7 MB）解压到 `race/` |
| 代码生成 | `humaneval_gen_0_shot` | 下载 `humaneval.zip`（46 KB）解压到 `humaneval/` |
| 代码生成 | `mbpp_passk_gen_3_shot_chat_prompt` | 下载 `mbpp.zip`（188 KB）解压到 `mbpp/` |
| 指令遵循 | `ifeval_0_shot_gen_str` | 下载 `ifeval.zip`（47 KB）解压到 `ifeval/` |
| 长文本 | `longbenchv2_gen` | **直接链接** `evalscope/LongBench-v2` → `ais_bench/datasets/LongBench-v2`（含 `data.json`） |
| 多模态-图像（学科） | `mmmu_gen` | clone `AI-ModelScope/MMMU` 为 `mmmu/` |
| 多模态-图像（学科） | `mmmu_pro_options10_gen` | 下载 `MMMU_Pro_10c.tsv`、`MMMU_Pro_V.tsv` 到 `mmmu_pro/` |
| 多模态-图像（文档） | `docvqa_gen` | 下载 `DocVQA_VAL.tsv` 到 `DocVQA/` |
| 多模态-图像（文本场景） | `textvqa_gen_base64` | clone `maoxx241/textvqa_subset` 为 `textvqa/`，整理到 `textvqa/textvqa_json/` |
| 多模态-图像（数学） | `mathvision_gen` | clone `evalscope/MathVision` 为 `mathvision/` |
| 多模态-视频 | `videobench_gen_base64` | clone `maoxx241/videobench_subset` 为 `videobench/` |
| 多模态-音频 | `vocalsound_gen_base64` | clone `maoxx241/audio_vocalsound_16k_subset` 为 `vocalsound/`，合并 `subset1~5` |

> 多模态先确认被测服务支持相应输入。`*_gen.py` 中很多使用 `file://` 本地路径，纯在线 API
> 服务优先用表里的 `base64` 配置；`mmmu_gen`、`mmmu_pro_options10_gen`、`docvqa_gen`、
> `mathvision_gen` 当前配置使用 `file://` 或由 AISBench 处理图片，需保证服务能访问同一路径。

## 3. 一键准备脚本（只准备上面经典清单）

### 3.1 文本部分（都是很小的压缩包）

```bash
export AIS_DATA=/mnt/private/dataset/ais_bench/datasets
export EVAL_DATA=/mnt/private/dataset/evalscope
mkdir -p "$AIS_DATA"
cd "$AIS_DATA"

# 直接复用 evalscope：LongBench-v2
[ -e "$AIS_DATA/LongBench-v2" ] || ln -s "$EVAL_DATA/LongBench-v2" "$AIS_DATA/LongBench-v2"

# 直接复用 evalscope：MMLU（若 data.tar 不存在则用下一个命令下载）
if [ ! -d "$AIS_DATA/mmlu/dev" ] && [ -f "$EVAL_DATA/mmlu/data.tar" ]; then
  mkdir -p "$AIS_DATA/mmlu"
  tar -xf "$EVAL_DATA/mmlu/data.tar" -C "$AIS_DATA/mmlu" --strip-components=1
fi
if [ ! -d "$AIS_DATA/mmlu/dev" ]; then
  curl -fL --retry 3 -o mmlu.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/mmlu.zip
  unzip -oq mmlu.zip && rm -f mmlu.zip
fi

# GSM8K / MATH / MMLU-Pro / GPQA / BBH / HellaSwag / RACE / HumanEval / MBPP / IFEval
for name in gsm8k math mmlu_pro gpqa; do
  curl -fL --retry 3 -o "$name.zip" "http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/$name.zip"
  unzip -oq "$name.zip" && rm -f "$name.zip"
done
for name in BBH hellaswag race humaneval mbpp ifeval; do
  curl -fL --retry 3 -o "$name.zip" "http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/$name.zip"
  unzip -oq "$name.zip" && rm -f "$name.zip"
done

# C-Eval：zip 根是 dev/val/test，需要放到 ceval/formal_ceval/
mkdir -p ceval/formal_ceval
curl -fL --retry 3 -o ceval/formal_ceval/ceval-exam.zip \
  https://www.modelscope.cn/datasets/opencompass/ceval-exam/resolve/master/ceval-exam.zip
unzip -oq ceval/formal_ceval/ceval-exam.zip -d ceval/formal_ceval
rm -f ceval/formal_ceval/ceval-exam.zip

# CMMLU
curl -fL --retry 3 -o cmmlu.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/cmmlu.zip
unzip -oq cmmlu.zip && rm -f cmmlu.zip

# AIME2024：zip 根是 aime.jsonl，需要放到 aime/
mkdir -p aime
curl -fL --retry 3 -o aime/aime.zip http://opencompass.oss-cn-shanghai.aliyuncs.com/datasets/data/aime.zip
unzip -oq aime/aime.zip -d aime && rm -f aime/aime.zip
```

说明：`gsm8k.zip`、`math.zip`、`mmlu_pro.zip`、`gpqa.zip`、`BBH.zip`、`hellaswag.zip`、
`race.zip`、`humaneval.zip`、`mbpp.zip`、`ifeval.zip`、`cmmlu.zip` 解压后顶层目录名就与
配置里的 `path` 对应，直接解压到 `$AIS_DATA` 即可。

### 3.2 多模态部分（按需执行，体积较大）

```bash
cd "$AIS_DATA"

# MMMU（ModelScope）
git lfs install
git clone https://www.modelscope.cn/datasets/AI-ModelScope/MMMU.git mmmu

# MathVision（ModelScope）
git clone https://www.modelscope.cn/datasets/evalscope/MathVision.git mathvision

# MMMU-Pro（AISBench 需要 OpenXLab 的 TSV，不使用 evalscope/MMMU_Pro 的 parquet）
mkdir -p mmmu_pro
wget -P mmmu_pro https://opencompass.openxlab.space/utils/VLMEval/MMMU_Pro_10c.tsv
wget -P mmmu_pro https://opencompass.openxlab.space/utils/VLMEval/MMMU_Pro_V.tsv

# DocVQA（AISBench 需要 TSV，不使用 evalscope/DocVQA 的 parquet）
mkdir -p DocVQA
wget -P DocVQA https://opencompass.openxlab.space/utils/VLMEval/DocVQA_VAL.tsv

# TextVQA（HuggingFace）
git clone https://huggingface.co/datasets/maoxx241/textvqa_subset textvqa
mkdir -p textvqa/textvqa_json
mv textvqa/*.json textvqa/*.jsonl textvqa/textvqa_json/ 2>/dev/null || true

# VideoBench（HuggingFace）
git clone https://huggingface.co/datasets/maoxx241/videobench_subset videobench

# VocalSound（HuggingFace；合并 subset1~5）
git clone https://huggingface.co/datasets/maoxx241/audio_vocalsound_16k_subset vocalsound
for d in vocalsound/subset*; do [ -d "$d" ] && mv "$d"/* vocalsound/; done
```

## 4. 准备完成后核对

```bash
AIS_DATA=/mnt/private/dataset/ais_bench/datasets
for p in \
  gsm8k/test.jsonl \
  aime/aime.jsonl \
  math/test_prm800k_500.jsonl \
  mmlu/dev/abstract_algebra_dev.csv \
  mmlu_pro/test-00000-of-00001.parquet \
  ceval/formal_ceval/dev/accountant_dev.csv \
  cmmlu/dev/agronomy.csv \
  gpqa/gpqa_diamond.csv \
  BBH/data \
  hellaswag/hellaswag.jsonl \
  race/test/high.jsonl \
  humaneval/human-eval-v2-20210705.jsonl \
  mbpp/mbpp.jsonl \
  ifeval/input_data.jsonl \
  LongBench-v2/data.json \
  mmmu/Accounting \
  mmmu_pro/MMMU_Pro_10c.tsv \
  DocVQA/DocVQA_VAL.tsv \
  textvqa/textvqa_json/textvqa_val.jsonl \
  mathvision/data \
  videobench/answer/ANSWER.json \
  vocalsound; do
  test -e "$AIS_DATA/$p" && echo "OK   $p" || echo "MISS $p"
done
```

## 5. 暂不纳入经典清单

| 配置/目录 | 原因 |
|---|---|
| `BFCL` | 数据在 `bfcl-eval` 依赖包中，且需要 `vllm_api_function_call_chat` 模型配置；当前 ACC Runner 固定 `vllm_api_stream_chat` |
| `hle`、`gedit` | 需要额外的 LLM-as-judge / 图像编辑模型，当前 Runner 未配置 judge |
| `sharegpt`、`mtbench`、`synthetic` | AISBench 标记为性能专用（`ONLY_PERF_DATASETS`），ACC 不选 |
| `mm_custom`、`custom`、`mooncake_trace` | 自定义样本 / trace，需自行准备 |
| `ocrbench_v2`、`omnidocbench` | 需额外 Python 依赖包，当前镜像未安装；暂不作为首批 |
| `agieval`、`lcsts`、`siqa`、`Xsum`、`dapo_math`、`mgsm`、`livecodebench`、`longbench`、`leval`、`needlebench_v2`、`infovqa`、`mmstar`、`realworldqa`、`refcoco*`、`videomme`、`hle`、`ocrbench_v2`、`omnidocbench` | 为控制日常评测范围，本 Runner 首批不默认推荐；需要时按对应配置 README 获取 |

> `aime26` 可直接链接为 `aime2026`：`[ -e "$AIS_DATA/aime2026" ] || ln -s "$EVAL_DATA/aime26" "$AIS_DATA/aime2026"`；
> 如以后需要，可加入经典集合以外按需评测。

## 6. 当前 Runner 路径提醒

- AISBench 数据集/模型/汇总器配置已随镜像内置，**不再需要**挂载 `aisbench_configs/datasets`；
  旧输入里的 `datasets_dir` 字段会被忽略并提示。
- Runner 只预检 `datasets_root`（默认 `/mnt/private/dataset`）及其下的 `ais_bench/datasets/`；
  数据按本文放到 `/mnt/private/dataset/ais_bench/datasets/` 即可。
- 多模态配置默认不执行，需在输入中设置 `enable_multimodal: true`；详见 README。
- `AG_MODEL_PATH` 仍需指向模型/tokenizer 目录，独立于数据集卷。
