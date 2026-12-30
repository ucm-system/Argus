# aisbench-prefix

用 AISBench 压测 OpenAI 兼容推理服务，测量前缀缓存场景下的 **TTFT、TPOT、E2EL、吞吐**，并通过目标服务 `/metrics` 的指标自动识别 vLLM / SGLang 后端，给出 **前缀缓存命中率**。目标服务为 vLLM + UCM 时，同一 `/metrics` 端口上的 `ucm:*` 计数器会自动追加 **UCM 分层命中率**；vLLM-Ascend 接入 MemCache / Mooncake（`AscendStoreConnector`）时，`external` 命中率自动可用，额外把存储侧 metrics 端点列入 `metrics_info` 还可得到 **MemCache / Mooncake 存储层命中率**。

一个输入文件可以包含多个实验组（JSONL 每行一组），每组有自己的负载参数和 `concurrency` 阶梯。结果汇总为 `result.json`、`result.csv` 和 `result.html`。

- 角色：`test`
- 入口：`/runner/run.sh`
- 独占 endpoint：是（压测会打满服务，且命中率受当前 KV cache 内容影响）
- 工具来源与本地改动：见 [`tool/VENDORED.md`](tool/VENDORED.md)

## 内网 Agent 速查

> 先生成合法输入，再看后面的详细说明。输入是 **JSONL**：每行一个完整 JSON 对象 = 一个独立实验组。

每行必填字段（无默认值）：

```text
concurrency  input_len  output_len  data_num  request_rate  repeat_rate  prefix_num  prefix_test
```

最常用的组合模式模板（预热 + 全量测量一次完成）：

```json
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,"run_timeout":1800}
```

按目标选 `dataset_type`：

| 目标 | `dataset_type` | 关键要求 |
|---|---|---|
| 预热 + 正式测量在一次运行内完成 | `prefix_cache` | `prefix_test: true` |
| 只预热（常用来分别预热不同 DP rank） | `prefix_cache_warmup` | 后面再配 `prefix_cache_hit` |
| 只做正式测量并产出 `hit_rate` | `prefix_cache_hit` | `prefix_test: true`；先跑完 warmup |
| 无公共前缀基线 | `normal` | 无命中率 |

Agent 生成输入时的硬约束：

- 先 `prefix_cache_warmup` 后 `prefix_cache_hit`，两次必须打同一个服务实例；两次的 `input_len`、`output_len`、`data_num`、`repeat_rate`、`prefix_num`、`dp`、`seed`、`seed_per_point`、`concurrency` 顺序完全一致，且 `seed > 0`。
- 固定 DP rank：在对应实验组加 `"headers":{"X-data-parallel-rank":"0"}`。header 的粒度是 **JSONL 行（实验组）**，该组所有请求都会带上。
- 命中率自动探测 vLLM / SGLang；PD 分离或 metrics 端口不在被测服务上时，用 `"metrics_info":["http://host:port/metrics"]` 指定。
- `repeat_rate` 支持 `90%`、`90`、`0.9`；`concurrency` 不能为空数组；未知字段会被拒绝；`work_path` / `dataset_path` 必须可写。

## 分离式运行：只预热，再单独压测

需要把「预热」和「正式测量」拆成两次运行时，用下面两个 `dataset_type`：

| `dataset_type` | 实际执行的阶段 |
|---|---|
| `prefix_cache_warmup` | **只发预热阶段**：把公共前缀灌进 KV cache |
| `prefix_cache_hit` | **只发第二阶段**：发送完整数据集，测量性能与命中率 |

两次运行的配置示例：

```json
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache_warmup","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,"run_timeout":1800}
```

```json
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache_hit","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,"run_timeout":1800}
```

执行顺序和配对条件：

1. 先跑 `prefix_cache_warmup`，再跑 `prefix_cache_hit`；两次必须打到**同一个服务实例**。
2. 两次运行的 `input_len`、`output_len`、`data_num`、`repeat_rate`、`prefix_num`、`dp`、`seed`、`seed_per_point` 必须一致，`concurrency` 数组及顺序也必须一致。
3. 两次可以写成两个 runner 条目，也可以写在同一个 JSONL 文件的两行里（先 warmup 行、后 hit 行）。

### 为什么同 seed 能命中

- 数据集生成由 `seed` 决定：同参数、同 seed 生成的数据集逐字节相同。
- `seed_per_point: true` 时，分离式模式按**组内并发点序号**派生 seed：`seed + 点序号`（从 0 开始）。因此 `[8,16,32]` 在两次运行中分别对应 `9527, 9528, 9529`。
- 每个公共前缀的最前面有一个由 `(seed, prefix 序号)` 决定的随机盐；同 seed、同 prefix 序号得到同一个盐，不同 seed 从第一个字符起就不同。
- 预热阶段发送的前缀文件，就是第二阶段完整数据集每一行的**字面开头**。完整行结构为：

```text
[seed 随机盐 + GSM8K 公共前缀] + [每请求唯一的 3-token 标记] + [GSM8K 后缀]
```

因此同 seed 的预热与命中阶段能对上；不同 seed 即使挑到同一条 GSM8K 题目，也会因为开头随机盐不同而无法互相命中。同 seed 内每个请求前缀后的唯一标记，保证不会命中其他请求的非前缀部分。

> 注意：`seed: 0` 表示纯随机、不可复现，不能用于分离式配对；`seed_per_point: false` 时所有并发点复用 `seed`，也能配对，但后一个点会跑在前一个点已经焐热的缓存上，命中率会偏高。

## 平台提交

### 方式一：两个 runner 条目

```yaml
task:
  name: prefix-cache-split
  service:
    url: http://vllm-demo.argus-mock.svc:8000/v1
    model_name: Qwen3-32B
  precheck: auto
  runners:
    - name: prefix-warmup
      runner: aisbench-prefix
      version: "0.4.0"
      execution: { profile: k8s-npu }
      on_failure: continue
      input: >-
        {"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,
         "request_rate":0,"dataset_type":"prefix_cache_warmup","repeat_rate":"90%",
         "prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,
         "run_timeout":1800}
    - name: prefix-hit
      runner: aisbench-prefix
      version: "0.4.0"
      execution: { profile: k8s-npu }
      on_failure: continue
      input: >-
        {"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,
         "request_rate":0,"dataset_type":"prefix_cache_hit","repeat_rate":"90%",
         "prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,
         "run_timeout":1800}
```

### 方式二：一个 runner，JSONL 两行

```json
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache_warmup","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,"run_timeout":1800}
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache_hit","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,"run_timeout":1800}
```

- `model_path` 是公共参数，通过 `AG_MODEL_PATH` 注入，不写进 `input`；它必须指向能加载 tokenizer 的目录。
- 需要鉴权时，在 Task 的 `secrets` 里提供 `ENDPOINT_API_KEY`。
- 原有的 `dataset_type: "prefix_cache"` 仍然可用：`prefix_test: true` 时在同一个并发点内先预热再全量测量；`prefix_test: false` 时只跑全量且没有命中率。

## 自定义 HTTP header（按实验组 / 按 DP rank）

每个 JSONL 实验组可以带一个 `headers` 对象，附加到该组的所有推理请求（预热、全量都生效）；不写则不加。典型用法是按 DP rank 路由：

```json
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache_warmup","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,"headers":{"X-data-parallel-rank":"0"}}
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache_warmup","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true,"headers":{"X-data-parallel-rank":"1"}}
{"concurrency":[8,16,32],"input_len":2048,"output_len":1024,"data_num":128,"request_rate":0,"dataset_type":"prefix_cache_hit","repeat_rate":"90%","prefix_num":1,"dp":1,"prefix_test":true,"seed":9527,"seed_per_point":true}
```

三条实验组分别：只预热 DP0、只预热 DP1、不带 header 做正式压测（同一 seed 下前缀一致，可以命中前两次预埋）。header 名与值在开跑前校验：必须是合法 HTTP header 名，值不能含 CR/LF/NUL，忽略大小写的同名 header 只允许一个；header 值只通过环境变量传给 ais_bench 进程，不写入 `temp_api.py` 或 `result.json`。

> 说明：AISBench 3.1.20260630 的 `BaseAPIModel` 本身没有自定义 header 构造参数（只有 `Content-Type` 与 `Authorization`）。Runner 通过 `tool/argus_api_model.py` 的包装类在模型构建后把 header 合并进 `self.headers`，无需修改 AISBench 上游代码；`aisbench_extra_args` 不能替代这个功能。

## 数据集形态与 seed

| `dataset_type` | 执行阶段 | 说明 |
|---|---|---|
| `prefix_cache`（默认） | 预热 + 全量（`prefix_test: false` 时只全量） | 原有组合模式 |
| `prefix_cache_warmup` | 仅预热 | 发送前缀数据集；并发取 `prefix_num`（`dp=1`）或 `dp`，`request_rate` 固定 0，`output_len=1` |
| `prefix_cache_hit` | 仅全量 | 发送完整数据集；使用 `concurrency`、`output_len`、`request_rate` |
| `normal` | 全量 | 无公共前缀，作为「无命中」基线 |

数据集由 GSM8K 题库按 `seed` 确定性挑选、截断或重复填充到目标 token 长度。默认题库是 `tool/GSM8K-10k.jsonl`（10,000 行：1,319 条原始 GSM8K + 8,681 条 GSM8K 风格合成题；可用 `AGP_GSM8K_FILE` 指向 1,319 行的原始 `GSM8K.jsonl`）。支持变长负载：`length_mean`/`length_std` 成对给出高斯分布，或 `length_min`/`length_max` 成对给出均匀分布。`prefix_num` 大于当前题库行数时也不会失败：题库各行先各用一次，之后复用行并用不同的 seed 盐保证每个前缀互不相同。

- `seed` 默认 0 = 纯随机，每次生成的数据都不同。
- `seed > 0` 且 `seed_per_point: false`：同参数可复现，所有并发点复用同一份数据集。
- `seed > 0` 且 `seed_per_point: true`（默认）：
  - `prefix_cache_warmup` / `prefix_cache_hit`：每个点用 `seed + 组内点序号`；
  - 其它形态：每个点用 `seed + 全局点序号`（多组之间不重号）。
- 指定 `dataset`（现成数据集）时跳过生成，`seed_per_point` 自动按 `false` 处理。

## 输入参数

输入为 JSONL，每行是一个独立实验组。以下负载参数每行**必填、无默认值**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `concurrency` | 整数数组 | 并发阶梯，如 `[8,16,32]`；组内重复值去重，跨组允许重复 |
| `input_len` | 正整数 | 每条请求的输入 token 数（使用现成 `dataset` 时仅作记录） |
| `output_len` | 正整数 | 每条请求生成的 token 数；纯 prefill 常取 1 |
| `data_num` | 正整数 | 请求条数；建议 `>= 4 × 最大并发` 以压满并发 |
| `request_rate` | 非负数 | 每秒请求数，0 = 不限速 |
| `repeat_rate` | 字符串/数字 | 前缀占比，支持 `90%`、`90`、`0.9`；超界或非法值在开跑前拒绝 |
| `prefix_num` | 正整数 | 公共前缀种类数；1 = 所有请求共用一条前缀。默认题库 10,000 行；还可大于题库行数：用完自动复用行，前缀按 seed 盐保持互不相同 |
| `prefix_test` | 布尔 | 是否采集 `/metrics` 命中率快照；`prefix_cache_hit` 要产出 `hit_rate` 也需设为 `true` |

可选参数：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `dataset_type` | `prefix_cache` | 见上节 |
| `seed` | `0` | 随机种子；0 = 纯随机，>0 可复现 |
| `seed_per_point` | `true` | 每个并发点派生独立 seed，避免点与点之间缓存污染 |
| `dp` | `1` | 数据并行域数量；影响预热并发与前缀文件行数 |
| `dataset` | — | 现成 gsm8k 格式数据集路径（每行 `{"question": ...}`）；给了就跳过生成 |
| `dataset_path` | `<output>/prefix_out/datasets` | 生成数据集的落盘根目录 |
| `work_path` | `/tmp/prefix-ws` | ais_bench 影子源码根，必须可写；不要指向只读的 `/benchmark` |
| `summarizer` | `default_perf` | `default_perf` 或 `stable_stage` |
| `metrics_info` | — | 命中率采集端点数组（完整 URL 或 `host:port`）；PD 分离时填各 P 节点；要拆分 MemCache / Mooncake 存储层命中率时，把它们的 MetaService / master `/metrics` 也列入 |
| `pods` | — | 旧写法，`host:port` 数组；与 `metrics_info` 同时给时以 `metrics_info` 为准 |
| `headers` | `{}` | 该实验组所有推理请求的附加 HTTP header（JSON 对象），如 `{"X-data-parallel-rank":"0"}` |
| `test_type` | `stream` | `stream` 或 `text` |
| `enable_think` | `false` | 给请求附带 `enable_thinking: true` |
| `test_accuracy` | `false` | 改跑精度（精度分数不进入本 Runner 的 `result.json`） |
| `repeat` | `1` | 同一命令重复轮数 |
| `npu_num` | `1` | 卡数，用于计算单卡吞吐 |
| `length_mean` / `length_std` | — | 变长负载的高斯分布参数，必须成对给出 |
| `length_min` / `length_max` | — | 变长负载的均匀分布参数，必须成对给出 |
| `num_warmups` | `"0"` | 透传 `--num-warmups`；留空表示不传该参数 |
| `aisbench_cmd` | `ais_bench` | 替换 ais_bench 命令（离线自检可用桩命令） |
| `aisbench_extra_args` | `""` | 追加到 ais_bench 命令末尾的原始参数串 |
| `run_timeout` | `0` | 单次 ais_bench 调用超时秒数，0 = 不限；超时按进程组终止 |
| `keep_pick_state` | `false` | 是否保留 GSM8K 挑题记录；默认清理，保证同 seed 可复现 |
| `no_stream` | `false` | 不实时打屏，日志仍完整写入 `logs/prefix.log` |

环境变量 `ENDPOINT_API_KEY` 用于目标服务 Bearer 鉴权。凭据只走环境变量，不会进入参数文件、命令行或落盘配置。

## 命中率采集

命中率采集会**自动识别目标服务 `/metrics` 的后端**，不需要额外配置：

| 后端 | 使用的指标 | 计算方式 |
|---|---|---|
| vLLM | `vllm:prefix_cache_queries_total` / `vllm:prefix_cache_hits_total`（及 `external_prefix_cache_*`） | 测试前后快照差分 |
| SGLang（有计数器） | `sglang:prompt_tokens_total` / `sglang:cached_tokens_total` | 前后快照差分；多个 `cache_source` / `is_streaming` label 序列自动求和 |
| SGLang（老版本仅 gauge） | `sglang:cache_hit_rate` | 取测量后快照值；它是最近一次 prefill 批次的命中率，不是区间加权值，`notes` 会明确说明 |

计数器后端的命中率计算：

```text
hit_rate = (after hits - before hits) / (after queries - before queries)
```

- 默认抓取被测服务地址的 `host:port/metrics`。
- **PD 分离**部署下各 P 节点 metrics 端口/路径通常不同，用 `metrics_info` 显式指定，例如：

```json
{"metrics_info":["http://10.3.4.1:8090/metrics","http://10.3.4.2:8091/metrics"]}
```

- 每个端点各自计算，同时给出所有端点的合计；`result.json` 中合计值不带 `endpoint` 标签，逐端点值带 `labels.endpoint`。
- 识别到的后端写在 `result.json` 的 `workload.metrics_backend`（`vllm` / `sglang` / `sglang_gauge` / `mixed`），来源说明在 `notes`。
- 指标缺失或快照不完整时不写 `hit_rate`，在 `notes` 说明；`external_prefix_cache_*`（外部缓存）多数 vLLM 部署没有，SGLang 也没有该外部计数器，缺失时不会伪造成 0。
- `phase=prefix` 是预热阶段的统计（仅作证据）；`phase=full` 是第二阶段测量结果。`result.json` 的 `hit_rate` 只取 `phase=full`，因此只运行预热的 `prefix_cache_warmup` 任务不会产出 `hit_rate`，命中率请看配对的 `prefix_cache_hit` 任务。

### UCM 分层命中率（与 vLLM 同端口，自动采集）

目标服务是 vLLM + UCM 且同一 `/metrics` 端口导出 `ucm:*` 计数器时，**不需要新增参数**，Runner 会自动采集并输出两组口径（与 UCM 官方 Grafana vllm dashboard 一致，指标定义见 [UCM Metrics Reference · Hit Rate](https://ucm.readthedocs.io/en/latest/user-guide/observability/metrics-reference/#21-hit-rate)）：

| 口径 | 使用的指标（前后快照差分） | `hit_rate` 的 `labels.scope` |
|---|---|---|
| Connector 查询 token 构成（Prefix Cache Query Breakdown） | `ucm:total_prefix_query_tokens_total`、`ucm:gpu_hbm_hit_tokens_total`、`ucm:ucm_hit_tokens_total` | `ucm_hbm`：GPU/HBM 命中占比；`ucm`：UCM 命中 token 占 Connector 查询 token（分母包含 HBM 已覆盖部分）；`miss`：未命中占比，`1 − ucm_hbm − ucm`（不小于 0） |
| 分层命中率（KV Cache Hit Rate Breakdown） | vLLM `prefix_cache_*` / `external_prefix_cache_*`，加 UCM `cache_load_shards_total`、`cache_load_wait_shards_total` 与 YuanRong 来源计数器 | `hbm`、`external`（沿用原有值）；`total = hbm + external × (1 − hbm)`；`cache` 与 `posix` 按 Cache 等待分片占比拆分 external 贡献（YuanRong 计数器齐全时 Posix 改走 YuanRong 的 Posix 回退占比）；`yuanrong_dram` / `yuanrong_ssd` 按 YuanRong 加载成功与 DRAM/SSD 来源占比拆分 external 贡献 |

- 新 scope 全部写成 `result.json` 里的 `hit_rate` 指标（`unit=percent`），按测量区间做快照差分，`labels` 与原命中率一致（`point` / `group` / `concurrency` / `phase=full`，逐端点另有 `endpoint`）。
- `result.csv` 追加 `hit_rate_ucm_hbm` / `hit_rate_ucm` / `hit_rate_miss` / `hit_rate_total` / `hit_rate_cache` / `hit_rate_posix` / `hit_rate_yuanrong_dram` / `hit_rate_yuanrong_ssd` 列；`result.html` 新增「UCM 分层命中率」章节，两张表分别对应上表两组口径。
- 缺失的计数器或没有增量的层**不上报**（CSV 留空、HTML 显示 `—`、`result.json` 不出现该 scope），不会伪造成 0%；YuanRong 需要 6 个来源计数器齐全才估算。`ALL_PODS` 聚合只在所有有效端点都提供同一组计数器时汇总，逐端点仍各自上报。
- Connector 的 `ucm` 是 UCM 对全部查询前缀的**命中贡献**，不表示请求完全命中或延迟降幅；`total` 是分层视图的合成值。两个口径的分子分母来自不同指标族（与 UCM 两张 Grafana 面板相同），不要求逐位相等。
- 未部署 UCM（`/metrics` 没有 `ucm:*`）时不会出现这些 scope，原有 vLLM / SGLang 结果不变。

### MemCache / Mooncake 存储层命中率（vLLM-Ascend）

vLLM-Ascend 的 `AscendStoreConnector` 支持 `backend=memcache|mooncake`（以及 `yuanrong`）。这类连接的**外部 KV 复用**会通过标准 vLLM Connector 统计进入目标服务的 `/metrics`：`vllm:external_prefix_cache_queries_total` / `vllm:external_prefix_cache_hits_total`，因此原有 `hit_rate{scope="external"}` 已能给出 **token 级**外部命中率（HBM 本地命中仍由 `hit_rate{scope="hbm"}` 给出）。MemCache / Mooncake 自身另有 **Get key/调用级**的存储侧命中计数器，可以进一步拆分内存层与 SSD 层：

| 存储 | metrics 端点（加入 `metrics_info`，与 vLLM 端点并列） | 使用的计数器（前后快照差分） |
|---|---|---|
| MemCache | MetaService `http://<meta_ip>:<metrics_port>/metrics` | 内存层 `memcache_get_hits_dram_total`（指标定义是 HBM/DRAM 内存层）；SSD 层 `memcache_get_hits_ssd_total`；分母 `memcache_get_requests_total`（Get 调用/key 级，BatchGet 子项也计入） |
| Mooncake | master `http://<master_ip>:<admin_port>/metrics`（admin `metrics_port`，默认 9003） | 内存层 `mem_cache_hit_nums_`；SSD 层 `file_cache_hit_nums_`；分母 `total_get_nums_`（GetReplicaList 调用级，Batch 按 key 逐项计）。实际导出名带尾下划线，同时兼容去尾下划线/`_total` 变体 |

```json
{"metrics_info":["http://vllm:8000/metrics","http://memcache-meta:8000/metrics","http://mooncake-master:9003/metrics"]}
```

- 输出到 `result.json` 的**独立指标** `store_hit_rate`（`unit=percent`、`statistic=mean`；`labels.store=memcache|mooncake`，`labels.tier=memory|ssd|total|miss`，以及 `concurrency` / `phase` / `point` / `group`）。`total` = 内存 + SSD；`miss` = `max(1 − 内存 − SSD, 0)`；只有同一个 store 的 `memory` 与 `ssd` 两个命中计数器都可信时才上报 `total` / `miss`（缺一个不拿已有的那个当全部）。
- 这是 **Get key/调用级的存储侧观测**，不是 token 级命中率，**不能与 `hit_rate` 相加或直接比较**（Mooncake 源码也明确这些是 Store-observed cache reuse 指标，不是端到端请求/token 命中率）。`hit_rate{scope="external"}` 才是与 token 口径一致的 Connector 外部命中率。
- MemCache 开启 per-rank 指标时，总数与 `{rank="N"}` 明细同时存在（明细已含在总数内）；Runner 有聚合序列时只用聚合序列，没有时才按 rank 求和，不会双倍计数。
- 独立 store metrics 端点会被识别为存储指标来源，**不会**被当成 vLLM POD 写进 `hit_rate` 的 `endpoint` 维度；如果 store 指标与 vLLM 指标在同一个 `/metrics` 端口导出也能识别。多个同类端点会按 store 汇总增量，请每个 store 的计数器只列一次，避免重复相加。
- 未在 `metrics_info` 提供 store 端点、端点不可达或没有对应计数器时，不会出现 `store_hit_rate`（CSV 留空、HTML 不显示有数据的列或整个章节），不会记成 0%。
- `result.csv` 追加 `store_hit_rate_{memcache,mooncake}_{memory,ssd,total,miss}` 列；`result.html` 在有数据时新增「存储层命中率（MemCache / Mooncake）」章节。

指标来源：[MemCache RESTful API · GET /metrics](https://ascend-memcache.readthedocs.io/zh-cn/latest/memcache_restful_api/#5get-metrics)、[Mooncake Observability](https://github.com/kvcache-ai/Mooncake/blob/main/docs/source/getting_started/observability.md)（Mooncake 计数器名以源码 `master_metric_manager.cpp` 与官方 dashboard 为准）。

## 产物

```text
/workspace/output/
├── result.json                    # 平台长表（schema 2.0）
├── result.csv                     # 聚合宽表：一行 = 组 × 并发点 × 阶段
├── result.html                    # 自包含对比报告（无外部资源）
├── logs/prefix.log                # Runner 时间线 + 工具/ais_bench 输出
└── prefix_out/
    ├── datasets/g<组>/c<并发>/    # 生成的数据集（前缀文件 + 完整数据集）
    └── points/g<组>-c<并发>/
        ├── events.jsonl           # 结构化 sidecar 事件
        ├── aisbench.log
        ├── aisbench_result.csv    # 该点的上游原始结果表
        ├── temp_api.py            # 该点的模型配置（不含明文凭据）
        └── work/                  # ais_bench --work-dir 输出
```

`result.json` 的指标名只描述指标本身，统计量、单位、维度分别放在 `statistic`、`unit`、`labels` 中：

| 指标 | 单位 | 统计量 | 主要 labels |
|---|---|---|---|
| `ttft` | ms | mean / p90 | concurrency, phase, point, group |
| `tpot` | ms | mean / p90 | 同上 |
| `e2el` | ms | mean / p90 | 同上 |
| `output_throughput` | tokens_per_s | mean | concurrency, phase, scope=total\|per_device |
| `total_token_throughput` | tokens_per_s | mean | 同上 |
| `input_token_throughput` / `prefill_token_throughput` | tokens_per_s | mean | concurrency, phase |
| `request_throughput` | req_per_s | mean | 同上 |
| `measured_concurrency` / `target_concurrency` | count | mean / count | 同上 |
| `requests_total` | count | count | 同上 |
| `hit_rate` | percent | mean | concurrency, phase, scope=hbm\|external\|ucm_hbm\|ucm\|miss\|total\|cache\|posix\|yuanrong_dram\|yuanrong_ssd；逐端点另有 endpoint |
| `store_hit_rate` | percent | mean | concurrency, phase, store=memcache\|mooncake, tier=memory\|ssd\|total\|miss（独立存储层指标，非 token 级） |

工具解析不到的指标（哨兵值 99999/9999）不会写入 `result.json`，而是在 `notes` 的「未写入的指标」里说明。`result.csv` 中这些值留空；`result.html` 中显示为 `—`。

## 资源与注意事项

- **内存**：ais_bench 会在进程内 tokenize 整个数据集。按 `memory ≥ 1.5Gi + max(input_len × data_num) × 150B` 预留，长上下文（如 128k）需要更大内存。`shm` 计入容器内存限额，内存不足时调 `memory` 而不是调 `shm`。
- `work_path` 与 `dataset_path` 必须在可写位置（如 `/tmp` 或 `/workspace/output` 下）。
- 默认题库 `GSM8K-10k.jsonl` 有 10,000 行（原始 1,319 + 合成 8,681）；`prefix_num` 不受这个行数限制（题库用完后自动复用行 + seed 盐去重）。只有题库为空/不可读，或 `prefix_len` 短到无法生成足够多的唯一前缀时才会报数据集生成失败。
- `request_rate` 非 0 时实际并发受「速率 × 时延」限制，`measured_concurrency` 会低于目标并发。
- 分离式运行时，两次任务之间如有其他流量或缓存被驱逐，命中率会下降；本 Runner 的 `endpoint_exclusive: true` 用于避免并行压测污染。
- `test_accuracy: true` 的精度分数不会进入 `result.json`；需要精度评测请使用 `aisbench-acc`。
- `runner.image_ref` 为 `unknown` 是平台当前不注入镜像环境变量导致的预期行为。

## 本地运行与离线测试

本地运行（镜像需先构建并推送；`run-local.sh` 只 run 不 build）：

```bash
IMAGE=ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.4.0 \
URL=http://host.docker.internal:8000/v1 \
MODEL=Qwen3-32B MODEL_PATH=/models/Qwen3-32B \
./run-local.sh
```

业务参数写入 `.local/params.jsonl`（JSONL 每行一个实验组），公共参数通过 CLI / 环境变量给出。

离线单元测试（不需要 Docker / 真 ais_bench / 权重）：

```bash
python runners/aisbench-prefix/tests/test_prefix_env.py
python runners/aisbench-prefix/tests/test_repeat_rate.py
python runners/aisbench-prefix/tests/test_dataset_determinism.py
python runners/aisbench-prefix/tests/test_summarize.py
python runners/aisbench-prefix/tests/test_metrics_endpoint.py
python runners/aisbench-prefix/tests/test_ucm_layers.py
python runners/aisbench-prefix/tests/test_store_layers.py
```

离线全链路冒烟（需要 `python3`、`pandas`、`requests`；不需要网络或真实模型）：

```bash
bash runners/aisbench-prefix/tests/smoke.sh
```

冒烟覆盖成功路径、多组输入、`metrics_info` 多端点、UCM 分层命中率、MemCache / Mooncake 存储层命中率、分离式 `warmup`/`hit` 模式、seed 可复现与跨 seed 隔离、参数错误、超时、失败不被吞掉、凭据零泄漏和结果结构校验。

## 变更记录

版本变化见 [`CHANGELOG.md`](CHANGELOG.md)。
