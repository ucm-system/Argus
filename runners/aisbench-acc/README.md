# aisbench-acc — AISBench 精度评测

迁移自旧平台 `K8s-AISBench-Test` 的 `TEST_TYPE=acc` 分支：对指定数据集取样推理，跑
ais_bench 的精度汇总（`--mode all`），产出各数据集的分数。

只回答「这个模型在这批题上答对了多少」，**不判定是否达标**——阈值交给下游消费 `metrics`。

---

## 1. 它不做什么

- **不部署服务**：被测服务必须已在线（Task 里先挂 `genet-deploy` / `mock-deploy`）。
- **不测性能**：那是 [`aisbench-perf`](../aisbench-perf/README.md)。
- **不推 Mongo、不 `--merge-ds`**：结果进 `result.json` + `result.csv` + `accuracy_result.csv`（D-74）。
- **不改镜像里的文件**：旧实现用 `sed -i` 就地改模型配置，只读根文件系统下不可行。
- **不用 mock-llm 出精度**：内置 mock-llm 返回固定/随机文本，判分必然不对（评测报错或分数
  全空是预期行为）。mock-llm 只适合验证链路；真实精度需要接真实推理服务。

---

## 2. 快速开始

```json
{"datasets":["gsm8k_gen_0_shot_cot_str","aime2024_gen_0_shot"]}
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
{"datasets":["aime2024_gen_0_shot"],"max_out_len":2048,"batch_size":16}
```

每组独立运行，目录按组隔离（单行输入保持旧路径，见第 4 节）：多行时 `acc_out/g<组>/`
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

> **数据集名要写配置名。** `datasets` 的元素是 `<datasets_dir>` 下 `**/<名字>.py` 的
> **配置名**（如 `gsm8k_gen_0_shot_cot_str`），不是数据集目录名。写裸名 `gsm8k` 会报
> `UTILS-MATCH-001 match config file failed`。
> **离线数据集准备、现有 `evalscope/` 数据复用与全部可选配置分类见 [DATASETS.md](DATASETS.md)。**
>
> **默认路径跟随 chart。** `argus-dataset` 卷默认挂在 `/mnt/private`（NFS 导出根 `/private`），
> 原先 `/data` 下的内容位于卷内 `dataset/` 子目录，因此配置目录默认
> `/mnt/private/dataset/aisbench_configs/datasets`，数据根默认为 `/mnt/private/dataset`。
> 旧的 `/data/aisbench_configs/datasets` 与 `/benchmark/ais_bench/datasets` 仍兼容，但只在集群
> 按旧布局挂载时才需要显式指定。

### `ignore_eos` 的警告

精度场景**不要**设 `ignore_eos: true`：它会把输出硬截到 `max_out_len`，答案被截断后判分
必然偏低。Runner 检测到会打警告并继续（照用户给的值跑，不自作主张改语义）。

---

## 3. 参数

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `datasets` | array | **必填** | ais_bench 数据集**配置名**列表（如 `gsm8k_gen_0_shot_cot_str`；裸名 `gsm8k` 会 `UTILS-MATCH-001`），逐个评测 |
| `datasets_dir` | string | `/mnt/private/dataset/aisbench_configs/datasets` | 数据集配置目录（chart 的 `argus-dataset` 卷挂在 `/mnt/private`，原 `/data` 内容位于卷内 `dataset/` 子目录；`/data/...`、`/benchmark/...` 是旧挂载兼容路径） |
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

## 4. 产出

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
`batch_size` / `request_rate` / `summarizer` / `target`）；多组时额外带
`group_count` 与 `groups`（每组的 `group`、`input_line`、`datasets`、`max_out_len`、
`batch_size`、`request_rate`、`summarizer`、`temperature`、`ignore_eos`、`status`、
数据集计数等摘要），顶层原有键保留为第 1 组的摘要。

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

## 5. 相对旧流水线的修正

| # | 旧行为 | 后果 | 现在 |
|---|---|---|---|
| 1 | `ais_bench … \| tee log` 取 tee 的退出码 | ais_bench 崩了仍返回 0，Task 记 succeeded + 零结论 | 独立进程组执行，退出码归 ais_bench（§5.8） |
| 2 | 全量 JSONL 直接入 Mongo，平台侧看不到 `result.json` | 不符合 D-74 | `result.json` + `accuracy_result.csv` |
| 3 | `sed -i` 改镜像内模型配置 | 只读根文件系统直接失败；并行会串台 | 每数据集生成独立配置 + `--config-dir`，留档 |
| 4 | `--work-dir` 指向共享目录 | 产物落在共享目录、解析却扫数据集目录 → **永远解析不到分数** | `--work-dir` = 该数据集自己的目录 |
| 5 | 凭据写进模型配置文件 | 明文密钥落盘 | 配置里只写 `os.environ.get("ENDPOINT_API_KEY")` |
| 6 | 任一数据集失败即整轮红 | 已出的分数作废 | `on_failure: continue`，失败进 `notes` |

---

## 6. 本地开发

### 6.1 离线冒烟（假 ais_bench，不需要联网）

```bash
bash runners/aisbench-acc/tests/smoke.sh        # KEEP_TMP=1 保留沙箱
```

9 组用例：静态契约 / 正常出数 / ais_bench 非零退出 / 退出 0 但无产物 / 4 类参数错误 /
多数据集 / 多行 JSONL 独立组（值、参数与 CSV 按组对应）/ 多行 JSONL 逐行校验（原始行号）/
部分组失败不中止后续组。共 32 项断言。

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

## 7. 退出码与状态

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

## 8. 排障

| 现象 | 原因 / 处理 |
|---|---|
| `VALIDATION_ERROR: 数据集配置目录不存在` | 共享挂载没到 `/mnt/private`，或 `datasets_dir` 不对。chart 默认配置在 `/mnt/private/dataset/aisbench_configs/datasets`；`/benchmark` 是镜像内空目录，不是默认值 |
| `UTILS-MATCH-001 match config file failed` | `datasets` 里写的是数据集目录名（如 `gsm8k`），必须写配置名（如 `gsm8k_gen_0_shot_cot_str`） |
| 警告「没有同名 *.py」 | 数据集名与文件名不 1:1（有的配置一个 py 注册多个 dataset），或写成了裸名；不拦截，日志会提示可能的完整配置名 |
| 警告「datasets_root=... 下没有 ais_bench/datasets」 | 配置目录与数据目录不同父，自动推导的根不对；显式给 `datasets_root`（默认布局是 `/mnt/private/dataset`） |
| `RUNNER_NONZERO_EXIT` + 零分数 | 看 `logs/acc.log` 里该数据集的完整输出 |
| 分数明显偏低 | 检查是否误设 `ignore_eos: true` |
| `UTILS-CFG-002` / `UTILS-FILE-003` | `AG_MODEL_PATH` 下没有可用 tokenizer（本 Runner 已提前拦） |
