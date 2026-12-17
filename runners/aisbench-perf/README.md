# aisbench-perf — AISBench 性能 + UCM 前缀缓存命中率

一个 Runner 覆盖旧平台（Jenkins）**两条流水线**：

| `mode` | 旧平台来源 | 干什么 |
|---|---|---|
| `perf`（默认） | `K8s-AISBench-Test` 的 `TEST_TYPE=perf` | 对输入给的每个数据集跑 `ais_bench --mode perf --summarizer default_perf`，产出 TTFT / TPOT / E2E 与各类吞吐 |
| `prefix` | `K8s-Prefix-AISBench-Test` | 调 `prefix_bench.py`，纯随机 token 前缀数据集 + 两阶段（warmup → full）+ `/metrics` 计数器差分，产出前缀缓存命中率 |

只回答「这套服务在这个负载下性能与命中率是多少」，**不判定达标与否**——阈值交给下游
消费 `metrics` 自己比。

---

## 1. 它不做什么（先划清楚）

- **不部署服务**：被测服务必须已经在线。若要对新权重出数，Task 里先挂 `genet-deploy` / `mock-deploy`。
- **不跑精度测试**：那是 [`aisbench-acc`](../aisbench-acc/README.md)。
- **不做 `--merge-ds`、不推 Mongo**：旧流水线把结果写 Mongo 是平台侧职责，Argus 的产物契约是
  `AG_OUTPUT_DIR` 下的 `result.json`（D-74）。
- **不改镜像里的文件**：旧实现用 `sed -i` 就地改 `vllm_api_stream_chat.py`，平台只读根文件系统下不可行。

---

## 2. 快速开始

### 2.1 最小可用输入（perf 模式）

```json
{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"ignore_eos":true}
```

公共参数（被测地址 / 模型名 / 权重路径）由平台注入，**不写进输入文件**（§5.4.1）。外接模式的
Task 需要给 `AG_MODEL_PATH`：

```yaml
env:
  AG_MODEL_PATH: /models/Qwen3-32B
```

> **`AG_MODEL_PATH` 是硬要求，不是可选项。** `ais_bench` 的 `default_perf` 汇总器要用它
> `load_tokenizer()` 才能把请求/响应换算成 token 数；prefix 模式还要用它按 token 数造前缀数据集。
> 缺了或路径不存在，真跑时会在**压测跑完之后**才报 `UTILS-CFG-002` / `UTILS-FILE-003`——几分钟白烧。
> 本 Runner 在开跑前就拦下，报 `VALIDATION_ERROR` + 退出码 2。

> **数据集名要写配置名。** `datasets` 的元素是 `<datasets_dir>` 下 `**/<名字>.py` 的
> **配置名**（如 `gsm8k_gen_0_shot_cot_str`），不是数据集目录名。写裸名 `gsm8k` 会报
> `UTILS-MATCH-001 match config file failed`。
>
> **默认路径跟随 chart。** `argus-dataset` 卷默认挂在 `/mnt/private`（NFS 导出根 `/private`），
> 原先 `/data` 下的内容位于卷内 `dataset/` 子目录，因此配置目录默认
> `/mnt/private/dataset/aisbench_configs/datasets`，数据根默认为 `/mnt/private/dataset`。
> 旧的 `/data/aisbench_configs/datasets` 与 `/benchmark/ais_bench/datasets` 仍兼容，但只在集群
> 按旧布局挂载时才需要显式指定。

### 2.2 prefix 模式

```json
{"mode":"prefix","rounds":[{"input_len":8192,"output_len":512,"data_num":12,"concurrency":200,"repeat_rate":0.9,"prefix_num":1,"seed":67000}]}
```

`rounds` 每项可覆盖：`input_len` / `output_len` / `data_num` / `concurrency` / `request_rate` /
`prefix_num` / `repeat_rate` / `dp` / `seed` / `test_name`；缺省字段继承 Runner 默认值。
`seed=0` 表示纯随机（不可复现）；`repeat_rate` 可写 `0.5` 或 `"50%"`。

### 2.3 多行 JSONL（每行 = 一个独立实验组）

输入文件里**每个非空行是一条独立记录**（空行和 `#` 开头的注释行跳过；行号仍按原文件
1-based 计）。每条记录独立套用本文件的默认值并独立校验，互不覆盖、不跨行泄漏；所有记录
先全部解析、归一化、校验，任一记录非法就以退出码 2 报 `VALIDATION_ERROR`，错误信息带
**输入行号、组号和字段名**，不会开始执行任何一组。

每行都可以写 `mode=perf` 或 `mode=prefix`（省略默认 `perf`），不同行可以混合两种模式，
各自独立执行。CLI `--mode` 会覆盖所有组的模式（并按覆盖后的模式校验条件必填）。

```json
{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"batch_size":8,"max_out_len":128}
{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"batch_size":32,"max_out_len":256}
```

多组时每组产物隔离：perf 在 `perf_out/g<N>/`，prefix 在 `prefix_out/g<N>/`（前缀工具
自己的 CSV/JSONL 也在该组目录），日志在 `logs/g<N>/`；prefix 显式给的 `work_path` 会落到
`<work_path>/g<N>/`。**单记录输入仍沿用原来的路径**（兼容既有脚本与文档）。

组间失败互不中止：某组失败/超时/无指标记入 `notes` 并继续其余组；至少一组出数则整体
`status: succeeded`（失败组写 notes），全部组都没有指标/失败才 `failed`，错误码按
`RUNNER_TIMEOUT` > `RUNNER_NONZERO_EXIT` > `RUNNER_ERROR` > `RESULT_MISSING` 选取。

---

## 3. 参数

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `mode` | string | `perf` | 单条记录的 `perf` 或 `prefix`；JSONL 每行可各选一种，`--mode` 覆盖所有组 |
| **perf 模式** | | | |
| `datasets` | array | — | **perf 必填**。ais_bench 数据集**配置名**（如 `gsm8k_gen_0_shot_cot_str`；裸名 `gsm8k` 会 `UTILS-MATCH-001`），对应 `<datasets_dir>/**/<名字>.py` |
| `datasets_dir` | string | `/mnt/private/dataset/aisbench_configs/datasets` | 数据集配置目录（chart 的 `argus-dataset` 卷挂在 `/mnt/private`，原 `/data` 内容位于卷内 `dataset/` 子目录；`/data/...`、`/benchmark/...` 是旧挂载兼容路径） |
| `max_out_len` | int | `1024` | 最大输出 tokens |
| `batch_size` | int | `64` | 客户端并发批大小 |
| `num_prompts` | int | `0` | `--num-prompts`，0 = 不传（跑完整数据集） |
| `num_warmups` | int | `0` | `--num-warmups`；**负数 = 完全不传该开关**（旧版 ais_bench 不认它） |
| `request_rate` | number | `0` | req/s，0 = 不留间隔 |
| `temperature` | number | `0.01` | 采样温度 |
| `ignore_eos` | bool | `false` | **性能测试建议 `true`**：否则早出 EOS，实际输出长度远小于 `max_out_len`，吞吐口径不可比 |
| `summarizer` | string | `default_perf` | `default_perf` 或 `stable_stage` |
| **prefix 模式** | | | |
| `rounds` | array | — | **prefix 必填**。每项覆盖该轮可调字段 |
| `npu_num` | int | `1` | 用于单卡吞吐换算 |
| `pods` | array | `[]` | 要抓 `/metrics` 的 `"ip:port"`；空 = 从 `AG_SERVED_URL` 推导。PD 分离时要显式给各 DP 域 |
| **共用** | | | |
| `work_path` | string | `""` | 可写工作目录；空 = `$AG_OUTPUT_DIR/prefix_out/work`；多组时按组落到 `[<work_path>]/g<N>/` |
| `run_timeout` | int | `0` | 超时秒数，0 = 不限；超时按进程组终止 |
| `aisbench_cmd` | string | `ais_bench` | ais_bench 命令（按 shell 解析）；离线冒烟指向桩 |
| `aisbench_extra_args` | string | `""` | 追加到 ais_bench 末尾的原始参数 |
| `no_stream` | bool | `false` | `true` 时不实时打屏（仍完整落盘 `logs/`） |

### 为什么 `datasets` / `rounds` 都是 `required: false`

平台只按 `runner.yaml` 声明的 `required` 做**提交期**校验（类型 + 存在性），而这两个字段是
**跨字段条件必填**：`datasets` 只在 `mode=perf` 时必要，`rounds` 只在 `mode=prefix` 时必要。
平台表达不了这个约束（§5.4：跨字段语义归 Runner），所以两项都声明为可选，由 Runner 在 mode
分支里校验并以退出码 2 + `VALIDATION_ERROR` 报出。若强行标 `required: true`，所有 prefix 提交
都会被平台在提交期拒掉。

---

## 4. 产出

```
$AG_OUTPUT_DIR/
├── result.json                    # 契约产物（附录 A schema 2.0）
├── result.csv                     # 全组/全模式指标长表（带 group 列，结果页可直接预览）
├── aisbench_result.csv            # perf: 一行 = 组 × 数据集 × 指标(statistic)，带 group 列
├── prefix_bench_result.csv        # prefix: 一行 = 组 × 轮次 × 阶段，带 group 列
├── prefix_bench_result.jsonl      # prefix: 每行带 group 字段（轮次维度仍是 round）
├── logs/
│   ├── perf_ds01_<dataset>.log    # 单组：每个数据集的完整 ais_bench 输出
│   ├── prefix.log                 # 单组：prefix 工具完整输出
│   └── g<N>/...                   # 多组：每组的上述日志，互不覆盖
├── perf_out/
│   ├── models/model_config.py     # 单组：本次生成的模型配置（留档可审计）
│   ├── ds01_<dataset>/            # 单组：每个数据集 models/ + ais_bench 工作目录
│   └── g<N>/...                   # 多组：每组的 models/ 与 ds*/ 各自隔离
├── prefix_out/
│   ├── datasets/                  # 单组：生成的前缀/完整数据集 jsonl
│   ├── work/                      # 单组：ais_bench 工作树（模型配置、数据集软链）
│   ├── ais_bench_outputs/         # 单组：ais_bench 原始 results
│   └── g<N>/                      # 多组：每组 datasets/、work/、ais_bench_outputs/
│                                  #       与 prefix_bench_result.csv/jsonl
└── .cwd/                          # prefix 工具的 cwd（它把 temp_api.py 写在这里）
```

### result.csv（结果页直接预览）

输出根目录的 `result.csv` 把**所有组、所有模式**的指标汇总成人类可读长表（与
`result.json.metrics` 是同一份已去重指标）。列：
`group, input_line, mode, dataset, round, point, phase, metric, statistic, value, unit, sample_size, status`。
perf 行填 `dataset`，prefix 行填组内 `round`/`point`/`phase`；`group` 是输入记录组号
（1-based 整数，单组也是 1）。

`aisbench_result.csv` 与 `prefix_bench_result.csv` 保留原有列与内容，并在首列新增
`group`（`prefix_bench_result.jsonl` 每行新增 `group` 字段）。产物清单
（`artifacts`）会排除根目录的 `result.json` / `result.csv` / `result.html`，避免平台
重复索引；`perf_out/g<N>/…`、`prefix_out/g<N>/…` 等各组原始产物仍会登记（300 条上限、
相对路径、只收普通文件）。

### 日志怎么看

平台采集**容器的 stdout/stderr** 落成 `logs/stdout.log`（§5.3）；Runner 的进度日志打
stderr、ais_bench / prefix 工具的输出打 stdout，两者都会进那个文件：

| 渠道 | 内容 | 实时？ |
|---|---|---|
| 容器 stdout/stderr | 进度行（`[aisbench-perf] ...`）+ 子进程逐行输出 | **是**，压测跑着就能看见 |
| `logs/perf_ds*.log`、`logs/prefix.log` | 各数据集/前缀工具的完整输出 + 命令行回显 | 随产出落盘 |

- 子进程输出**按块读取、到一块就 flush**，不会等整轮压测跑完才刷出来；
- `no_stream=true` 可关掉回显（只落盘），单轮日志上万行时用；
- 换行已归一化（`\r\n` → `\n`），本地 Windows 冒烟看日志不会每行多一个空行；
- 子进程起不来时返回 126/127 并写进日志，不抛 traceback。

### 指标口径（§5.9）

指标名 snake_case，维度进 `labels`，同 `(name, statistic)` 下 `labels` 组合唯一。

**perf**：`ttft` / `tpot` / `e2e_latency` / `inter_token_latency`（单位 `ms`，statistic
`mean`/`p50`/`p90`/`p95`/`p99`/`min`/`max`）、`output_throughput` / `input_throughput` /
`total_throughput` / `prefill_throughput`（`tok/s`）、`request_throughput`（`req/s`）、
`benchmark_duration`（`s`）、`request_count` / `input_tokens` / `output_tokens`（`count`）。
全部带 `labels.dataset` 与 `labels.group`（输入记录组号，1-based 整数；单组也带）。

**prefix**：`prefix_cache_hit_rate`（`ratio`）、`external_prefix_cache_hit_rate`（`ratio`），
带 `labels.cache`；每 DP 一条额外带 `labels.dp_id`；性能类指标按
`labels.round`（组内轮次，如 `"1"`）与 `labels.point = "r<轮>p<阶段>"` 区分 warmup/full
与不同轮次；`labels.group` 是**输入记录组号**（整数），不是轮次号——同一 runner 内
`(name, statistic, labels)` 唯一，跨组同名指标不会被去重吞掉。

---

## 5. 相对旧流水线的修正

| # | 旧行为 | 后果 | 现在 |
|---|---|---|---|
| 1 | `ais_bench … \| tee log` 取 tee 的退出码；`prefix_bench.py` 失败只 warn 后 `exit 0` | ais_bench 崩了平台仍记 succeeded，`result.json` 是一排 `-1` | `bash -o pipefail` + 逐轮汇总退出码；失败必然反映到 Runner 退出码（§5.8） |
| 2 | 任一数据集失败即整轮红 | 前面已出的数据作废 | `on_failure: continue`，逐个跑，失败进 `notes`，其余照出 |
| 3 | 命中率「`/metrics` 抓不到」与「queries=0」都返回 `0.0` | 「命中率 0%」凭空出现 | 返回 `None` → 指标**整条不出**，原因进 `notes`（§5.9 / D-74） |
| 4 | 性能缺值写成 `-1` | `-1` 是合法浮点数，污染均值 | `None` → 不出指标 |
| 5 | `tee aisbench.log` 追加 + 解析读整个文件 | 第 2 轮 warmup 读到第 1 轮 full 的数字 | 每次执行前截断 |
| 6 | `sed -i` 改镜像内模型配置 | 只读根文件系统下直接失败 | 运行期生成临时配置 + `--config-dir`，留档在产物里 |
| 7 | `E2EL` 行名归一化只留字母 | `E2EL` → `EEL`，端到端延迟**静默丢失** | 保留字母+数字（`normalize_row_label`，有回归测试） |
| 8 | 多行 JSONL 合并成一份配置、后行覆盖前行 | 多组实验只剩最后一组参数，目录/日志/模型配置跨组碰撞 | 每行 = 一个独立实验组，逐条套默认值/校验；多组产物隔离到 `g<N>`，metrics 带 `labels.group`，`result.csv` 聚合 |

`tool/` 里 vendored 工具的 8 条本地改动见 [`tool/VENDORED.md`](tool/VENDORED.md)。

---

## 6. 本地开发

### 6.1 单测（不需要 ais_bench、不联网）

```bash
python3 -m unittest discover -s runners/aisbench-perf/tests -p 'test_*.py'
```

覆盖：缺值不出指标、`-1` 哨兵、命中率不可用不是 0%、labels 组合唯一、记录组 `group` 与
组内轮次 `round` 不冲突、多行记录逐条独立归一化（含行号/组号/字段报错、注释与空行跳过、
`--mode` 覆盖）、mode 条件必填、`E2EL` 解析、`AG_SERVED_URL` 归一化（含主机名用回环地址
占位）、数据集目录预检。

### 6.2 离线冒烟（假 ais_bench + 假服务）

```bash
bash runners/aisbench-perf/tests/smoke.sh          # KEEP_TMP=1 保留沙箱排障
```

10 组用例：perf 正常出数 / ais_bench 非零退出 / 退出 0 但无指标 / 4 类参数错误 /
prefix 带 `/metrics` / prefix 无 `/metrics` / 超时杀进程组 / 多行 perf 两组 /
多行 prefix 两组 / perf+prefix 混合多组。

本地开发机没装 `transformers` 时，冒烟会自动把同仓 `aisbench-prefix/tests/fakepkgs`
（逐字符假 tokenizer，仅测试用）加入 `PYTHONPATH`，让 prefix 用例也能离线跑通；镜像里
有真 `transformers` 时不会使用它。

冒烟的 `PYTHON` 会被同时用于「直接执行」和「拼进 `aisbench_cmd` 由 shlex 拆开执行」，
两者都要求 POSIX 路径；Windows/MSYS 下脚本会自动用 `cygpath` 转换。

### 6.3 手动跑一次

```bash
AG_OUTPUT_DIR=/tmp/out \
AG_SERVED_URL=http://10.0.0.5:8000 \
AG_SERVED_MODEL_NAME=Qwen3-1.7B \
AG_MODEL_PATH=/models/Qwen3-1.7B \
bash runners/aisbench-perf/run.sh --params-file /path/to/params.jsonl
```

独立运行时也可以用 CLI 覆盖公共参数：`--url` / `--model_name` / `--model_path`（§5.10）。

### 6.4 构建镜像

镜像由 CI 构建（`.github/workflows/runner.yml`），**任何人都不在本地 build 后推送**。
本地想验证构建：

```bash
docker build -f runners/aisbench-perf/build/Dockerfile -t aisbench-perf:dev runners/aisbench-perf
```

Dockerfile 里 `ARG AIS_BENCH_VERSION` / `ARG TORCH_VERSION` 已钉死；构建期不 clone 任何仓库。

---

## 7. 退出码与状态

| 退出码 | 场景 |
|---|---|
| `0` | 正常完成且有指标 |
| `1` | 业务失败：ais_bench 非零退出 / 超时 / 跑完但没解析到任何指标 |
| `2` | 参数或输入错误：缺 `AG_SERVED_URL`/`AG_SERVED_MODEL_NAME`/`AG_MODEL_PATH`、`AG_MODEL_PATH` 不存在、`datasets` 或 `rounds` 为空、数据集配置缺失、`work_path` 不可写 |

`result.json` 的 `status` 与退出码一致；失败时带 `error.code`（`VALIDATION_ERROR` /
`RESULT_MISSING` / `RUNNER_TIMEOUT` / `RUNNER_NONZERO_EXIT` / `RUNNER_ERROR`）。

**多组输入**：某组失败/超时/无指标记入 `notes` 并继续其余组；**至少一组出数** →
`status: succeeded`（失败组仍写 notes）。**全部组都没有指标/失败** → `failed`，错误码
按 `RUNNER_TIMEOUT` > `RUNNER_NONZERO_EXIT` > `RUNNER_ERROR` > `RESULT_MISSING` 选取。
单组时同理：**部分数据集失败但仍有指标** → `succeeded`，失败清单写进 `notes`；
**跑完但一个指标都没有** → `failed` + `RESULT_MISSING`（D-74）。

---

## 8. 排障

| 现象 | 原因 / 处理 |
|---|---|
| `VALIDATION_ERROR: 数据集配置目录不存在` | 共享挂载没到 `/mnt/private`，或 `datasets_dir` 不对。chart 默认配置在 `/mnt/private/dataset/aisbench_configs/datasets`；`/benchmark` 是镜像内空目录，不是默认值 |
| `VALIDATION_ERROR: 以下数据集配置不存在` | 报错里会列出目录下实际可用的数据集名；裸名（`gsm8k`）要换成配置名（`gsm8k_gen_0_shot_cot_str`） |
| `UTILS-MATCH-001 match config file failed` | `datasets` 里写的是数据集目录名，必须写配置名 |
| 警告「datasets_root=... 下没有 ais_bench/datasets」 | 配置目录与数据目录不同父，自动推导的根不对；显式给 `datasets_root`（默认布局是 `/mnt/private/dataset`） |
| `UTILS-CFG-002` / `UTILS-FILE-003` | `AG_MODEL_PATH` 下没有可用的 tokenizer（本 Runner 已提前拦） |
| `host_ip` 校验失败 | 主机名不是合法 IP；Runner 已自动用 `127.0.0.1` 占位并走 `--url` |
| 命中率显示 `N/A` | 服务没有 `/metrics` 或没有 `prefix_cache_*` 计数器；`logs/prefix.log` 里有 `[hit-rate] 命中率未采集：<reason>` |
| 指标里没有 `e2e_latency` | ais_bench 输出里没有 `E2EL` 行（可能是失败运行）；看 `logs/perf_ds*.log` |
| prefix 报 `FileNotFoundError: temp_api.py` | 镜像里 `/runner` 只读；`run.sh` 已 `cd` 到 `$AG_OUTPUT_DIR/.cwd`，若自定义了入口需保持该行为 |
| `VALIDATION_ERROR: 输入第 N 行（第 M 组）` | 该 JSONL 记录自身参数非法（如 `batch_size` 非正、`datasets`/`rounds` 为空）；按行号/组号定位，所有记录都校验通过才会开始执行 |
