# evalscope-acc：EvalScope 精度评测

用 [EvalScope](https://github.com/modelscope/evalscope)（固定 **1.16.0**）对已在线的
OpenAI 兼容服务做精度评测：逐个数据集加载本地数据、跑推理、判分，最后把 EvalScope 的原生
报告归一化成 Argus 的 `result.json`（schema 2.0）、`result.csv`、`result.html`。

- 角色 `test`，`on_failure: continue`：单个数据集/样本失败不终止整个 Task。
- 纯离线、依赖自包含：EvalScope 与全部运行期依赖都装在镜像里；运行期强制
  `HF_HUB_OFFLINE=1` / `HF_DATASETS_OFFLINE=1` / `TRANSFORMERS_OFFLINE=1` / `MODELSCOPE_OFFLINE=1`，
  不下载模型、分词器或数据集。
- 只报告指标，不判定是否达标；是否通过由下游根据 `metrics` 自行判断。
- 不部署服务：被测服务必须已在线（Task 里先挂 `genet-deploy` / `mock-deploy`）。
- 不推旧 Jenkins 的 Mongo 库，也不写数据集目录；产物只写 `$AG_OUTPUT_DIR`。
- 不用 `mock-llm` 当真精度：mock 只适合验证链路；真实分数需要真实推理服务。

## 1. 已收纳的数据集

数据集根目录默认 `/mnt/private/dataset/evalscope`（来自 `argus-dataset` 共享卷，挂在
`/mnt/private`）。以下数据集都已在本地用 `evalscope==1.16.0` + 模拟 OpenAI 服务逐个验证；
“样本数 / 子集数”是 EvalScope 1.16.0 从本地目录实际加载出的数量：

| 输入名（canonical） | 挂载卷目录名（兼容） | 样本数 | 子集数 | 备注 |
|---|---|---:|---:|---|
| `aime24` | `aime24` | 30 | 1 | parquet |
| `aime25` | `aime25` | 30 | 1 | jsonl |
| `aime26` | `aime26` | 30 | 1 | jsonl |
| `arc` | `arc` / `ai2_arc` | 3548 | 2 | ARC-Easy / ARC-Challenge |
| `arc_agi_2` | `arc_agi_2` / `arc-agi-2` | 173 | 1 | 需要输出 JSON 网格 |
| `ceval` | `ceval` | 1346 | 52 | 中文选择题 |
| `cmath` | `cmath` | 1098 | 6 | Grade 1~6 |
| `cmmlu` | `cmmlu` | 11582 | 67 | 中文多任务 |
| `general_fc` | `general_fc` / `GeneralFunctionCall-Test` | 2000 | 1 | 读取目录内 `test.jsonl` 作为 `dataset_id` |
| `gpqa_diamond` | `gpqa_diamond` | 198 | 1 | jsonl |
| `gsm8k` | `gsm8k` | 1319 | 1 | main |
| `longbench_v2` | `longbench_v2` / `LongBench-v2` | 503 | 3 | short / medium / long |
| `mmlu` | `mmlu` | 14042 | 57 | 英文多任务 |

输入里既可以用 canonical 名，也可以用挂载目录里的仓库名（`ai2_arc`、`arc-agi-2`、
`GeneralFunctionCall-Test`、`LongBench-v2`），Runner 会归一为对应 benchmark；大小写不敏感。
未知名字或不在白名单里的数据集会在开跑前以 `VALIDATION_ERROR`（退出码 2）拒绝。

**未纳入**：

- `Chinese-SimpleQA`：EvalScope 1.16.0 的该基准使用 `ScoringPolicy.JUDGE_ONLY`，判分必须再调用
  LLM-as-judge；旧 Jenkins 流水线没有配置 judge，无法保证纯离线、确定性的自包含判分，因此暂不纳入。
- `mmlu_pro`：旧 Jenkins 默认值里出现过，但 `/mnt/private/dataset/evalscope` 下没有这个目录，
  未纳入已验证集合。

## 2. 参数

输入是 JSONL：**每个非空行是一条独立实验组**（空白行与 `#` 注释行跳过，行号按原文件 1-based）；
每行独立套默认值、独立校验，任一行非法在开跑前以退出码 2 + `VALIDATION_ERROR` 拒绝并带行号/组号。

```jsonl
# 第 1 组：smoke，每个子集只跑 1 条
{"datasets":["gsm8k"],"batch_size":8,"limit":1}
# 第 2 组：多数据集，独立参数
{"datasets":["ceval","mmlu"],"batch_size":16,"ignore_errors":true}
```

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `datasets` | array | **必填** | 数据集名数组；支持上表 canonical 名或目录别名，重复项去重 |
| `dataset_base_path` | string | `/mnt/private/dataset/evalscope` | 本地数据集根目录（容器内绝对路径）；目录不存在会在预检拒绝 |
| `batch_size` | integer | `8` | EvalScope `--eval-batch-size`，必须 > 0 |
| `limit` | integer | `0` | 每个子集最多评测多少条（`--limit`）；0 = 全量，>0 适合冒烟/快速验证 |
| `ignore_errors` | boolean | `true` | 传 `--ignore-errors`；单条请求失败继续其余样本，失败数写进 `notes` |
| `extra_info` | string | `""` | 额外标识，原样写进 `result.json` 的 `workload` / `metadata`，不参与评测 |
| `evalscope_cmd` | string | `evalscope` | 仅高级/测试用途：自定义 EvalScope CLI 命令（按 shell 解析），默认用镜像内自带的 `evalscope` |

公共参数由平台注入（§5.4.1），**不写进输入文件**：

- `AG_SERVED_URL` → `--api-url`（支持 base `/v1` 或完整 `/v1/chat/completions`，EvalScope 会归一化）
- `AG_SERVED_MODEL_NAME` → `--model`
- `ENDPOINT_API_KEY`（可选 secret）→ 通过环境变量 `EVALSCOPE_API_KEY` 传给 EvalScope；**不进 argv**，
  不写日志/产物；未提供时用 `EMPTY` 占位（无鉴权）。
- `AG_MODEL_PATH` 不需要：`openai_api` 评测由被测服务自己分词/推理，EvalScope 不加载模型权重。

独立运行可用 `--url` / `--model_name` 覆盖公共参数（优先级高于环境变量）。

## 3. 产出

```text
$AG_OUTPUT_DIR/
├── result.json                 # Argus schema 2.0（metrics 含 accuracy / tool_call_f1 等）
├── result.csv                  # 一行 = 组 × 数据集 × 指标（总体 + 子集）
├── result.html                 # 自包含汇总表（浏览器直接打开）
├── evaluation_summary.csv      # 兼容旧 Jenkins 的列：Timestamp,Model Name,API URL,Dataset,Metric,Score,Num Samples
├── logs/
│   ├── runner.log              # Runner 自身日志
│   └── evalscope.log           # EvalScope 完整输出（多组时 evalscope-g<组>.log）
└── evalscope_out/              # EvalScope 原生 workdir（完全保留）
    ├── reports/
    │   ├── report.html         # EvalScope 原生 HTML 报告
    │   └── <model>/<dataset>.json
    ├── predictions/<model>/<dataset>_<subset>.jsonl
    ├── reviews/…
    ├── configs/task_config.yaml
    └── logs/eval_log.log
```

多组输入时每组产物隔离在 `evalscope_out/g<组>/`，日志为 `logs/evalscope-g<组>.log`；单组保持
`evalscope_out/` 与 `logs/evalscope.log`。任一数据集出数则整体 `succeeded`，失败数据集进 `notes`；
全部数据集无报告/无指标才是 `failed`。

`result.json.metrics[]` 的约定：

- `name`：EvalScope `identity.name` 归一成 snake_case（如 `accuracy`、`tool_call_f1`、`count_*`）。
- `statistic` / `unit`：普通分数 `mean` / `score`；`count_*` 指标 `count` / `count`。
- `labels.dataset`：canonical 数据集名；`labels.group`：组号（单组也带，从 1 开始）；
  `labels.metric`：EvalScope 原始指标名；`labels.aggregation`：EvalScope 聚合方式
  （`arc_agi_2` 的 `mean` 与 `pass_hat_k` 靠这个区分，避免同名撞键）；
  子集行另有 `labels.subset` / `category`；`dimensions` 非空时序列化成 JSON 标量放 `labels.dimensions`。
- 单子集数据集只出总体行；多子集数据集（MMLU、C-Eval、C-MMLU、CMATH、LongBench-v2、ARC）额外展开子集行。

## 4. 离线与只读数据集

- 镜像固定 `evalscope==1.16.0`（要求 Python >= 3.11，基础镜像 `python:3.11-slim-bookworm`），
  所有 Python 依赖构建期安装；运行期 `ENTRYPOINT` 只执行 `/runner/run.sh`。
- 运行期强制四个离线环境变量；`/tmp` 与 `$AG_OUTPUT_DIR` 是唯一可写位置。
- EvalScope/datasets 对本地数据集会**删除源目录里的 `dataset_infos.json`**。Runner 不直接把源目录传给它，
  而是在 `/tmp` 构造只含符号链接的临时视图（跳过 `dataset_infos.json`、`.git`、`.cache`），再把视图作为
  `--dataset-args` 的 `dataset_id`；源挂载可以只读，源文件不会被修改。
- `general_fc` 的适配器只认本地文件加载器，Runner 传入 `<目录>/test.jsonl`（或 `default_test.jsonl` /
  `default.jsonl`）文件路径。

## 5. 与旧 Jenkins 流水线的对应

| Jenkins 参数/阶段 | Argus Runner |
|---|---|
| `MODEL_NAME` / `API_URL` / `API_KEY` | 平台注入 `AG_SERVED_MODEL_NAME` / `AG_SERVED_URL` / secret `ENDPOINT_API_KEY` |
| `DATASETS` | `datasets`（支持多选、别名、去重） |
| `DATASET_BASE_PATH` | `dataset_base_path`（默认 `/mnt/private/dataset/evalscope`） |
| `BATCH_SIZE` | `batch_size`（默认 8） |
| `LIMIT` | `limit`（默认 0 = 全部） |
| `IGNORE_ERRORS` | `ignore_errors`（默认 true） |
| `EXTRA_INFO` | `extra_info`（存进 `workload` / `metadata`，不推库） |
| `OUTPUT_DIR` 下 `dataset_args.json` / `evaluation_summary.csv` / `report.html` | `evalscope_out/configs`、根目录 `evaluation_summary.csv`、`result.html` + 原生 `evalscope_out/reports` |
| `Save to DB` / 保留最近 20 个构建 | 不迁移：Argus 负责持久化产物；输出目录在 Task 产物卷，不往共享数据集目录写 output/，因此没有旧结果清理问题 |

## 6. 本地验证

### 6.1 离线冒烟（stub，不需要真实 evalscope）

```bash
bash runners/evalscope-acc/tests/smoke.sh
```

覆盖参数校验、多记录 JSONL、组间隔离/失败继续、凭据不落盘、结果表输出。等价单元回归：

```bash
python3 runners/evalscope-acc/tests/test_runner.py
```

### 6.2 真实 EvalScope 逐数据集离线验证

镜像构建后，用 `--network none --read-only` 运行验证脚本；脚本在容器 loopback 启动模拟 OpenAI 服务，
对每个已收纳数据集执行真实 Runner（`limit=1` 会覆盖该数据集的所有子集），并断言：
Runner 退出码 0、`status=succeeded`、有指标、EvalScope 原生报告存在、
`execution_summary.errored == 0` / `incomplete == false`、凭据不出现在产物/日志里：

```bash
docker build -f runners/evalscope-acc/build/Dockerfile -t argus-runner-evalscope-acc:dev runners/evalscope-acc
docker run --rm --network none --read-only \
  --tmpfs /tmp \
  -v "$PWD/runners/evalscope-acc/tests:/runner-tests:ro" \
  -v /mnt/private/dataset/evalscope:/mnt/private/dataset/evalscope:ro \
  -v /tmp/evalscope-validation:/validation:rw \
  -e EVALSCOPE_RUNNER_DIR=/runner \
  --entrypoint python3 \
  argus-runner-evalscope-acc:dev \
  /runner-tests/validate_datasets.py \
    --dataset-base /mnt/private/dataset/evalscope \
    --output /validation
```

本机验证记录与结果见 `tests/validation-summary.json`（每个数据集的 requested/succeeded/errored、指标数、
子集数、原生报告路径）。纳入的 13 个数据集全部通过；`Chinese-SimpleQA` 按要求不纳入。

## 7. 构建

```bash
docker build -f runners/evalscope-acc/build/Dockerfile -t ghcr.io/ucm-system/argus-runner-evalscope-acc:1.0.0 runners/evalscope-acc
```

镜像内已含 EvalScope 1.16.0 及全部依赖；构建期以 UID 10001 自检 import、`evalscope --version`、
驱动语法与 `/runner/run.sh` 可执行。CI 会在 `runners/**` 变化时按 `runner.yaml.version`
自动构建/推送（不需要额外注册列表）；版本内容变更必须同步升 `version` 与 `image` tag。
