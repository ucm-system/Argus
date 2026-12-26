# encode-cache

用多模态数据集（**图片 / 文档图片 / 音频 / 视频**）测量 OpenAI 兼容推理服务（当前主要面向 **vLLM**）的 **encode cache（多模态编码缓存）** 是否命中，以及命中带来的 TTFT / 吞吐提升。

请求发送、SSE 计时与标准汇总复用 **EvalScope perf 1.16.0**（`Arguments` + `OpenaiPlugin` + `AioHttpClient` + `BenchmarkData` + `MetricsAccumulator`，与 ClawPerf 相同的嵌入用法），Runner 自身负责 warm/cold 配对和派生加速指标。

- 角色：`test`，`on_failure: continue`
- 入口：`/runner/run.sh`
- 独占 endpoint：是（TTFT/QPS 与缓存命中状态会被其他并发请求污染）
- 输入：JSONL，每行一个独立实验组；默认 `dataset=cmmmu`、`mode=latency`、`samples=16`
- 产物：`result.json`（schema 2.0）、`result.csv`、`result.html`、`logs/runner.log`、`raw/requests.jsonl`、`raw/evalscope_metrics.json`

## 为什么现有做法测不到 encode cache

多模态数据集第二轮如果发送**同样的媒体和同样的 prompt**，整段 token 前缀与第一轮一致，会先命中 KV / prefix cache；引擎可能直接复用 KV 块，根本不会重新进入 encode 阶段。此时测到的加速是 KV cache 的加速，不是 encode cache。

本 Runner 把两个缓存的命中条件拆开：

| | KV / prefix cache | encode cache |
|---|---|---|
| key | 首 token 起的完整 token 前缀 | 媒体内容（图片按原始字节；音频/视频按解码后的波形/帧与元数据） |
| 强制 miss | 每次请求在媒体**之前**插入唯一随机 nonce | 换成从未发送过的新媒体 |
| 命中 | 前缀相同（本 Runner 不依赖） | 同一份媒体内容再次出现 |

## 测试方法

每次请求都在第一段文本里写入一个全局唯一的随机 nonce，并放在所有媒体内容之前，例如：

```json
{
  "messages": [{
    "role": "user",
    "content": [
      {"type": "text", "text": "Nonce <uuid>\n<数据集题目与选项>"},
      {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}},
      {"type": "input_audio", "input_audio": {"data": "<base64 wav>", "format": "wav"}},
      {"type": "video_url", "video_url": {"url": "data:video/jpeg;base64,<f1>,<f2>,..."}}
    ]
  }],
  "stream": true,
  "max_tokens": 1,
  "temperature": 0
}
```

nonce 落在第一个 KV block 内，换 nonce 就能保证 prefix cache 从首块开始 miss。之后分两种请求对比：

- **warm**：发送已 prime 过的同一份媒体内容 + 新 nonce → KV miss，encode cache 预期 **hit**；
- **cold**：发送同规格、内容被轻微改动、从未发送过的冷对照媒体 + 新 nonce → KV miss，encode 预期 **miss**。

冷对照由目标媒体在本地派生，保证编码成本一致：

| 模态 | vLLM content part | 冷对照生成 |
|---|---|---|
| 图片 / 文档图片 | `image_url`（data URI） | Pillow 改像素，保持分辨率与格式重新编码（改字节/像素） |
| 音频 | `input_audio`（PCM16 WAV base64，`format: "wav"`） | 源音频（mp3 等）用 PyAV 解码并统一成 PCM16 WAV；修改少量 PCM16 采样点后重新写 WAV，保持采样率/声道/时长一致 |
| 视频 | `video_url`（vLLM `data:video/jpeg;base64,<frame1>,<frame2>,...` 帧序列） | 保持 JPEG 帧数、分辨率不变，修改少数帧像素后重编码；多帧一次发送，不需要 ffmpeg |

多图/图+音频样本会逐项生成对应的冷对照，保持媒体数量、顺序和各自规格一致。目标媒体和冷对照媒体都用 `data:` URI / base64 随请求发送，不依赖外部 URL，避免网络下载时间差异。

> 注意 vLLM 的哈希口径：图片按**原始编码字节**（`MediaWithBytes`）参与 hash；音频/视频按**解码后的数组/帧和元数据**参与 hash。所以音频冷对照必须改采样点、视频冷对照必须改帧像素，不能只改容器 metadata。

### latency 模式

对目标池里的每个样本依次执行（每个配对都使用全新的 nonce）：

1. **prime**（不计时）：带目标媒体发一次请求，把媒体放入 encode cache；
2. **warm probe**（计时）：同一份媒体 + 新 nonce，记录 TTFT；
3. **cold control**（计时）：同规格冷对照媒体 + 新 nonce，记录 TTFT。

`rounds > 1` 时重复多轮；每轮 cold 都生成新的冷对照，warm 与 prime 都用新 nonce。

### throughput 模式

对每个并发点 `concurrency`：

1. 先并发发送 `requests` 条 **cold** 请求，每条使用一份全新的冷对照媒体（源样本在目标池里轮询）；
2. 串行 prime 目标媒体池（不计时，失败重试一次后剔除该项）；
3. 再并发发送 `requests` 条 **warm** 请求：循环使用已预热的媒体池，但每次请求仍带新 nonce 强制 KV miss。

比较两阶段的 `request_throughput`（req/s）与 TTFT 分布。

### 请求发送与统计：EvalScope perf（ClawPerf 同款）

Runner 不直接跑 `evalscope perf` CLI（CLI 没有“同媒体异前缀 + 冷对照”数据集和 warm/cold 配对），而是像 [ClawPerf](https://github.com/ucm-system/ClawPerf) 一样内嵌 EvalScope perf 的能力：

- **发请求**：用 `evalscope.perf.arguments.Arguments` + `OpenaiPlugin.build_request(messages)` 构造请求（自动带 `stream_options.include_usage`），由 `evalscope.perf.core.http_client.AioHttpClient`（aiohttp 连接池、SSE 流式解析、超时、headers）发送；
- **单请求计时**：每个响应返回 `BenchmarkData`：`first_chunk_latency` 为 TTFT（秒）、`query_latency` 为 E2E（秒），并带 `inter_chunk_latency` / `usage` token 数；Runner 换算成毫秒写入 `raw/requests.jsonl` 与 TTFT 指标；
- **标准汇总**：warm / cold 各自的 `BenchmarkData` 再喂给 `MetricsAccumulator`，产出 EvalScope 原生字段（`Avg TTFT (ms)`、`Avg Latency (s)`、`Req Throughput (req/s)`、TPOT、ITL、token 吞吐等），写入 `raw/evalscope_metrics.json`，并转成 `result.json` 的 `evalscope_*` 指标；
- **warm/cold 派生统计**：P50/P95、`ttft_reduction`、`ttft_speedup`、`throughput_gain_percent` 仍由 Runner 基于 EvalScope 单请求计时计算（`MetricsAccumulator` 只提供平均值/QPS，不提供 warm/cold 拆分和加速比）。

token 相关汇总（Avg Input/Output Tokens、token 吞吐、TPOT/ITL）依赖服务端在流式响应里返回 `usage` 块（`stream_options.include_usage`）；服务端不返回 usage 时 Runner 不会把成功请求误判为失败，只是 token 类字段为 0/缺失。P50/P95 使用 Runner 的线性插值算法，EvalScope 原始汇总原样保存在 `raw/evalscope_metrics.json`，并标在 `result.json` 的 `workload.outcomes[].points[].evalscope`。

## 数据集与模态

默认根目录为 `dataset_base_path`（默认 `/mnt/private/dataset/evalscope`）。Runner 只读数据集，不写入源目录，也不联网下载。

| `dataset` | 模态（默认 `modalities`） | 目录候选 / 说明 | 字段适配 |
|---|---|---|---|
| `cmmmu`（默认） | `image` | 根目录下 `CMMMU` / `cmmmu` / `lmms-lab/CMMMU`；900 条验证样本 | `question`、`option1..N`、`image_1..N`、`id`；单图 862 条、另有多图 2~5 张 |
| `mmmu_pro` | `image` | `MMMU_Pro` / `mmmu_pro` / `evalscope/MMMU_Pro` 等，配合 `dataset_format` 选 `standard (4 options)`（默认）/ `standard (10 options)` / `vision` | `options` 为 Python list 字符串、`image_1..7`、`id` |
| `docvqa` | `image`（文档图片） | `DocVQA` / `docvqa` / `lmms-lab/DocVQA` | `questionId`、`question`、`image`（文档页图片走 `image_url`） |
| `omni_bench` | 默认 `image+audio`，可用 `modalities` 选 `["image"]` / `["audio"]` | `OmniBench` / `omni_bench` / `m-a-p/OmniBench` | `index`、`question`、`options`（list）、`image`、`audio`；mp3 等音频会转成 PCM16 WAV |
| `video` | `video` | Runner 合成的 JPEG 帧序列视频，不需要挂载数据集 | 参数 `video_frames`（默认 8）、`video_width`/`video_height`（默认 224）、`video_fps`（默认 1.0） |

说明：

- 图片数据集的 `dataset_base_path` 可以指向目录，也可以直接指向单个 `.parquet` / `.arrow` 文件。
- `dataset_format` 只用于 `mmmu_pro`，其它数据集填写会被拒绝；MMMU-Pro 目录缺少请求的格式时开跑前以 `VALIDATION_ERROR` 拒绝并列出可用格式。
- `image_count` 表示**每种所选模态**每个样本包含的媒体项数量（默认 1）；图片数据集筛选图片数，OmniBench 的 image/audio 各 1，`video` 只能为 1。
- `video` 生成的是 vLLM 原生支持的 JPEG 帧序列（`data:video/jpeg;base64,<frame1>,<frame2>,...`），无需 ffmpeg/视频文件；也可以按需接真实视频数据集，但需要额外的视频解码/编码依赖。

### vLLM 侧注意事项

- 音频/视频模型部署需要 vLLM 对应后端：音频依赖 soundfile / PyAV 等（`vllm[audio]` 一类），视频依赖部署的 video loader；`--limit-mm-per-prompt` 要允许对应模态数量（例如 `audio=1`、`video=1`）。
- vLLM 多模态 processor cache 由 `--mm-processor-cache-gb`（默认 4 GiB，设 `0` 关闭）与 `--mm-processor-cache-type lru|shm` 控制；encoder cache / EC connector 视部署配置而定。
- 若目标服务把 prompt / nonce 也算进 encode cache key，warm 与 cold 会一样慢；先小样本验证 warm TTFT 明显低于 cold。
- 视频帧序列可配合请求级 `media_io_kwargs` 传递 `fps` / `total_num_frames` / `duration`；当前 Runner 只发送帧序列本身，warm/cold 的帧数与元数据保持一致（如部署有特殊采样参数，可后续加 request extra kwargs）。

## 参数

输入是 JSONL：每个非空行是一条独立实验组（空白行与 `#` 注释行跳过，行号按文件 1-based，组号从 1 开始）；每行独立套默认值并独立校验。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `dataset` | string | `cmmmu` | `cmmmu` / `mmmu_pro` / `docvqa` / `omni_bench` / `video`；支持 `lmms-lab/CMMMU`、`evalscope/MMMU_Pro`、`lmms-lab/DocVQA`、`m-a-p/OmniBench` 等别名 |
| `dataset_base_path` | string | `/mnt/private/dataset/evalscope` | 数据集根目录或单个数据文件路径（容器内路径）；`video` 忽略 |
| `dataset_format` | string | 空（`mmmu_pro` 缺省 `standard (4 options)`） | 仅 `mmmu_pro`：`standard (4 options)` / `standard (10 options)` / `vision` |
| `modalities` | array | 数据集默认 | 要发送的模态子集：`image` / `audio` / `video`；如 OmniBench 用 `["audio"]` 只测音频 |
| `mode` | string | `latency` | `latency` 或 `throughput` |
| `concurrency` | array | `[1]` | `latency` 必须为 `[1]`；`throughput` 可填阶梯，如 `[1,2,4]`，组内去重 |
| `samples` | integer | `16` | 目标样本数（同时决定 latency 每轮的 warm/cold 配对数） |
| `rounds` | integer | `1` | latency 测量轮数（throughput 不使用） |
| `requests` | integer | `64` | throughput 每个并发点每个阶段（warm/cold 各）的请求数，必须 ≥ 最大并发 |
| `image_count` | integer | `1` | 每种所选模态每个样本的媒体项数量；CMMMU 1~5、MMMU-Pro 1~7、OmniBench 各自 1、video 必须 1 |
| `video_frames` | integer | `8` | 仅 `dataset=video`：JPEG 帧数 >= 1 |
| `video_width` / `video_height` | integer | `224` / `224` | 仅 `dataset=video`：帧宽/高 >= 16 |
| `video_fps` | number | `1.0` | 仅 `dataset=video`：帧率 > 0 |
| `output_len` | integer | `1` | `max_tokens`；默认 1 只测首 token 延迟 |
| `seed` | integer | `42` | 选样/合成视频的随机种子；nonce 始终随机、不复用 |
| `request_timeout` | number | `120` | 单条请求超时（秒），必须 > 0 |
| `headers` | object | `{}` | 附加到该组所有推理请求的自定义 HTTP header（如按 DP rank 路由） |
| `extra_info` | string | `""` | 原样记录在 `result.json.workload` 中，不参与测量 |

公共参数由平台注入，不写进输入文件：

- `AG_SERVED_URL`：OpenAI 兼容 base URL（`.../v1`）；独立运行可用 `--url` 覆盖
- `AG_SERVED_MODEL_NAME`：模型名；独立运行可用 `--model_name` 覆盖（都不给时尝试 `GET /models` 取第一个）
- `ENDPOINT_API_KEY`（可选 secret）：Bearer token，只经环境变量注入，不写日志/产物/参数文件

## 示例

### CMMMU latency

```json
{"dataset":"cmmmu","mode":"latency","concurrency":[1],"samples":16,"rounds":1,"image_count":1,"output_len":1,"seed":42}
```

### MMMU-Pro latency

```json
{"dataset":"mmmu_pro","dataset_format":"standard (4 options)","mode":"latency","concurrency":[1],"samples":16,"rounds":1,"image_count":1,"output_len":1,"seed":42}
```

### 文档图片（DocVQA）

```json
{"dataset":"docvqa","mode":"latency","concurrency":[1],"samples":16,"rounds":1,"output_len":1,"seed":42}
```

### OmniBench 音频 encode cache（只发音频）

```json
{"dataset":"omni_bench","modalities":["audio"],"mode":"latency","concurrency":[1],"samples":8,"rounds":1,"output_len":1,"seed":42}
```

### OmniBench 图片+音频同时测

```json
{"dataset":"omni_bench","modalities":["image","audio"],"mode":"latency","concurrency":[1],"samples":4,"rounds":1,"output_len":1,"seed":42}
```

### 视频（合成 JPEG 帧序列）

```json
{"dataset":"video","mode":"latency","concurrency":[1],"samples":8,"rounds":1,"video_frames":8,"video_width":224,"video_height":224,"video_fps":1.0,"output_len":1,"seed":42}
```

### throughput（并发阶梯）

```json
{"mode":"throughput","concurrency":[1,2,4],"samples":16,"requests":64,"image_count":1,"output_len":1,"seed":42}
```

### 多组对比（JSONL 多行，可混合数据集与模态）

```json
{"dataset":"cmmmu","mode":"latency","samples":16,"rounds":1,"seed":42,"extra_info":"cmmmu-image"}
{"dataset":"docvqa","mode":"latency","samples":8,"rounds":1,"seed":42,"extra_info":"docvqa-image"}
{"dataset":"omni_bench","modalities":["audio"],"mode":"latency","samples":8,"rounds":1,"seed":42,"extra_info":"omni-audio"}
{"dataset":"video","mode":"latency","samples":8,"video_frames":8,"seed":42,"extra_info":"video"}
```

### 平台提交片段

```yaml
task:
  name: encode-cache-smoke
  service:
    url: http://vllm-demo.argus-mock.svc:8000/v1
    model_name: Qwen2.5-VL-7B-Instruct
  precheck: auto
  runners:
    - name: encode-cache
      runner: encode-cache
      version: "0.4.0"
      execution: { profile: k8s-npu }
      on_failure: continue
      input: >-
        {"dataset":"omni_bench","modalities":["audio"],"mode":"latency","concurrency":[1],"samples":8,"rounds":1,"output_len":1,"seed":42}
```

按 DP rank 路由时在实验组里加：

```json
{"headers":{"X-data-parallel-rank":"0"},"samples":8}
```

## 指标口径

所有指标都带 `labels.group`（1-based，单组也带）、`labels.concurrency` 与 `labels.mode`；TTFT 指标另带 `labels.cache`（`warm` / `cold`）。

| 指标名 | 单位 | statistic | 含义 |
|---|---|---|---|
| `ttft` | ms | `p50` / `p95` | 首 token 延迟；`labels.cache=warm` 为 encode 命中，`cold` 为 encode 未命中 |
| `ttft_reduction` | ms | `p50` | `cold_p50 - warm_p50` |
| `ttft_speedup` | ratio | `p50` | `cold_p50 / warm_p50`（>1 表示 encode 命中更快） |
| `ttft_reduction_percent` | percent | `p50` | `(cold_p50 - warm_p50) / cold_p50 × 100` |
| `request_throughput` | req_per_s | `mean` | throughput 模式每个阶段的成功请求数 ÷ 阶段墙钟时间 |
| `throughput_gain_percent` | percent | `mean` | `(warm_qps - cold_qps) / cold_qps × 100` |
| `evalscope_ttft_avg` | ms | `mean` | EvalScope `MetricsAccumulator` 的平均 TTFT（warm/cold 分别统计） |
| `evalscope_e2e_avg` | ms | `mean` | EvalScope `Avg Latency` 换算成毫秒 |
| `evalscope_tpot_avg` / `evalscope_itl_avg` | ms | `mean` | EvalScope 平均 TPOT / ITL（有可用 token/流式数据时） |
| `evalscope_request_throughput` | req_per_s | `mean` | EvalScope `Req Throughput` |
| `evalscope_output_throughput` / `evalscope_total_throughput` | tokens_per_s | `mean` | EvalScope token 吞吐（服务端返回 usage 时） |
| `evalscope_total_requests` / `evalscope_success_requests` | count | `count` | EvalScope 请求计数 |

`raw/requests.jsonl` 逐条记录每次测量请求：`group` / `mode` / `concurrency` / `round` / `kind`（warm/cold）/ `sample_id` / `media_kinds` / `media_sha256`（目标或冷对照媒体的 hash 列表）/ `ok` / `http_status` / `ttft_ms` / `e2e_ms` / `error`。可以用它确认：同一目标的 warm hash 跨轮不变、cold hash 每次唯一且不与 warm 相同、nonce 不重复（nonce 本身不落盘，KV miss 由“每次请求随机生成、绝不复用”保证）。

## 产物

```text
$AG_OUTPUT_DIR/
├── result.json            # Argus schema 2.0（指标 + workload + error + artifacts）
├── result.csv             # 每个组 × 并发点一行（含 dataset / dataset_format / modalities 列；缺失值留空，不造 0）
├── result.html            # 自包含汇总表，可直接在浏览器打开
├── logs/runner.log        # Runner 日志
├── raw/requests.jsonl     # 逐条测量请求（TTFT / E2E / 媒体 hash / 错误）
└── raw/evalscope_metrics.json  # EvalScope MetricsAccumulator 原始汇总（按组 × 并发 × warm/cold）
```

退出码：`0` 至少一个实验组成功；`1` 全部实验组失败（连接级失败归 `ENDPOINT_UNREACHABLE`，其余归 `RUNNER_NONZERO_EXIT`）；`2` 参数 / 输入 / 数据集预检失败（`VALIDATION_ERROR`）。

## 本地构建与测试

镜像构建（发布由 CI `runner.yml` 执行，tag 取 `runner.yaml.version`）：

```bash
docker build -f runners/encode-cache/build/Dockerfile \
  -t ghcr.io/ucm-system/argus-runner-encode-cache:0.4.0 runners/encode-cache
```

离线冒烟（不联网、不需要真实推理服务；需要 Python 3.11+ 与镜像同款的 `requests` / `Pillow` / `pyarrow` / `av` / `evalscope[perf]==1.16.0`）：

```bash
bash runners/encode-cache/tests/smoke.sh
```

冒烟脚本用 `tests/mock_endpoint.py` 模拟 KV cache 与 encode cache，验证：

- latency 模式 warm TTFT 明显低于 cold、`ttft_speedup > 1.5`；
- mock 侧所有请求 `kv_hit=false`、nonce 全部唯一（证明新 nonce 真的打断了 KV cache）；
- warm 请求 `encode_hit=true`、cold 请求 `encode_hit=false`；
- CMMMU 图片、MMMU-Pro 多图、DocVQA 文档图片、OmniBench 音频（`input_audio`）、合成视频（`video_url` JPEG 帧序列）端到端成功；raw 的 `media_kinds` / `media_sha256` 与 mock 侧各模态 `encode_hit` 正确；
- 图+音频组合冷对照同时替换两类媒体；
- throughput 模式 warm QPS > cold QPS；
- 多组 JSONL 的 `labels.group` 1/2 隔离、`result.csv` / raw 包含两组；
- 预检失败 exit 2 + `VALIDATION_ERROR`（含 MMMU-Pro 格式缺失、模态不支持、视频参数误用），服务不可达 exit 1 + `ENDPOINT_UNREACHABLE`；
- `result.json` 产出 `evalscope_*` 指标，`raw/evalscope_metrics.json` 包含 g1/c1 的 warm/cold 原始汇总；
- `ENDPOINT_API_KEY` 不出现在任何产物/日志中。

本地真实服务联调：

```bash
# 先构建镜像（见上），再编辑 runners/encode-cache/.local/params.jsonl
IMAGE=ghcr.io/ucm-system/argus-runner-encode-cache:0.4.0 \
URL=http://host.docker.internal:8000/v1 \
MODEL=Qwen2.5-VL-7B-Instruct \
DATASET_BASE=/path/to/evalscope \
  ./runners/encode-cache/run-local.sh
```

## 注意事项

- **encode cache 的 key 必须只跟媒体内容有关**：如果目标引擎把 prompt / nonce 也放进 encode cache key，此方法会测不到命中（warm 与 cold 一样慢）。开跑前建议先用小 `samples` 验证 warm TTFT 明显低于 cold；若没有下降，检查引擎的缓存 key 定义或是否启用了 encode cache（vLLM 关注 `--mm-processor-cache-gb` 等配置）。
- **vLLM 哈希口径**：图片按原始字节 hash；音频/视频按解码后的波形/帧与元数据 hash，所以冷对照必须真正改采样点或帧像素。
- **缓存容量**：target 媒体池 `samples` 不要超过引擎的 encode cache 容量（默认 16 个小样本通常没问题）；容量不足时部分 warm 请求会 evict，加速比被低估。OmniBench 的图片/音频体积较大时适当减小 `samples`。
- **输出长度**：默认 `output_len=1`，只看 TTFT；调大后 TTFT 仍可反映 prefill/encode 加速，但 E2E 会包含 decode。
- **多副本/DP**：encode cache 若按 DP rank/worker 独立，需要用 `headers`（如 `X-data-parallel-rank`）把同一媒体的 prime 与 probe 固定到同一 rank。
- **不要用真实数据集或 mock 的精度输出做正确性断言**：本 Runner 只输出性能与命中效果指标，不评答案正确性。
