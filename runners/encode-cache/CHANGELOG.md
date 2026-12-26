# encode-cache 变更记录

本文件保留 Runner 的历史版本说明与验证记录。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 0.4.0（2026-12-26）

- 支持 **vLLM 多模态内容类型**：图片 `image_url`、音频 `input_audio`（PCM16 WAV base64 + `format: wav`）、视频 `video_url`（vLLM 原生 `data:video/jpeg;base64,<frame1>,<frame2>,...` 帧序列）。
- 新增数据集：`docvqa`（文档图片，走现有图片链路）、`omni_bench`（图片+音频；新增 `modalities` 参数可选 `image` / `audio` / 两者，默认图+音）、`video`（Runner 合成 JPEG 帧视频，参数 `video_frames` / `video_width` / `video_height` / `video_fps`，不需要外部视频数据集）。
- 冷对照泛化：音频用 PyAV 把 mp3 等统一解成 PCM16 WAV，保持采样率/声道/时长不变只改少量 PCM 采样点；视频保持帧数/分辨率不变只改少数帧像素后重编码；图片保持原逻辑。全部保证 warm/cold 编码成本一致且媒体 hash 变化（对齐 vLLM 图片按字节、音视频按解码内容的 hash 口径）。
- `result.json` workload / `result.csv` / `result.html` 增加 `modalities` 记录；`raw/requests.jsonl` 增加 `media_kinds`；mock 服务支持解析音频/视频 payload 并统计 encode hit。
- 镜像固定新增 `av==18.1.1`（PyAV，用于 mp3→WAV）；版本与镜像 tag 同步升到 0.4.0。
- 测试新增 DocVQA / OmniBench（音频单模态与图+音组合）/ 合成视频的单元回归与端到端冒烟，并用本机缓存的真实 DocVQA、OmniBench 数据验证加载、选样、mp3→WAV 冷对照与 mock 端到端。

## 0.3.0（2026-12-26）

- 请求发送与统计改为复用 **EvalScope perf 1.16.0**（与 ClawPerf 相同的嵌入方式）：用 `Arguments` + `OpenaiPlugin.build_request()` 构造请求，`AioHttpClient.post()` 负责 aiohttp 连接池、SSE 解析、超时与 headers，`BenchmarkData.first_chunk_latency` / `query_latency` 提供 TTFT / E2E；不再手写 HTTP/SSE 解析。
- 每个并发点的 warm / cold 请求分别喂给 EvalScope `MetricsAccumulator`，把标准汇总（`Avg TTFT (ms)`、`Avg Latency (s)`、`Req Throughput (req/s)`、TPOT/ITL、token 吞吐、请求计数）写入 `raw/evalscope_metrics.json`，并在 `result.json` 产出 `evalscope_*` 标签化指标；原有 `ttft` P50/P95、`ttft_reduction`、`ttft_speedup`、`throughput_gain_percent` 保留（由 EvalScope 单请求计时计算）。
- 并发吞吐模式改为 asyncio + Semaphore 调度（与 ClawPerf 一致的 async 请求路径）；mock 服务补充流式 `usage` 块以验证 token 统计；兼容 EvalScope 1.8 与 1.16 的汇总字段名差异。
- 镜像固定 `evalscope[perf]==1.16.0`；`runner.yaml` / `run.sh` / `run-local.sh` 版本与镜像 tag 同步升到 0.3.0。

## 0.2.0（2026-12-26）

- 新增 **MMMU-Pro** 数据集支持：`dataset=mmmu_pro`（兼容 `mmmu-pro`、`evalscope/MMMU_Pro`、`AI-ModelScope/MMMU_Pro` 等别名）；新增 `dataset_format` 参数，支持 `standard (4 options)`（默认）、`standard (10 options)`、`vision` 及其简写；数据集目录下自动按格式子目录选择文件，格式缺失时开跑前以 `VALIDATION_ERROR` 拒绝并列出可用格式。
- 适配 MMMU-Pro schema：`options` 列的 Python list 字符串解析、`image_1..image_7` 多图列（最多 7 张），与 CMMMU 的 `option1..optionN` 保持兼容；`result.json` 的 workload / metadata 与 `result.csv` / `result.html` 记录每组的 `dataset` 与 `dataset_format`，支持同一 Task 内混合 CMMMU 与 MMMU-Pro 实验组。
- 测试补充 MMMU-Pro fixture（options 字符串、单图/双图）与端到端冒烟（多图样本 latency、格式缺失预检失败）；已用本机缓存的真实 MMMU-Pro `standard (4 options)` 数据（865 条样本；807 条单图、33 条 2 图、13 条 4 图、8 条 5 图、4 条 3 图）验证加载、选样、冷对照生成与 mock 端到端。
- `runner.yaml` / `run.sh` / `run-local.sh` 版本与镜像 tag 同步升到 0.2.0。

## 0.1.0（2026-12-26）

- 新增 `encode-cache` 多模态 encode cache 性能测试 Runner：选 CMMMU 图片作为媒体，采用「每次请求在图片前插入全新随机 nonce」强制 KV/prefix cache miss，并用同分辨率/同格式/不同字节与像素的扰动孪生图作为 cold 对照，隔离 encode cache 命中效果。
- 支持 `mode=latency`（prime → warm probe → cold control 配对测 TTFT P50/P95、`ttft_reduction`、`ttft_speedup`、`ttft_reduction_percent`）与 `mode=throughput`（预热图片池后并发循环请求，对比 warm/cold 的 `request_throughput` 与 `throughput_gain_percent`）。
- 支持 JSONL 多实验组（独立参数、独立选样、`labels.group` 区分）、`concurrency` 阶梯、`image_count` 多图请求、`headers` 按 DP rank 路由、`ENDPOINT_API_KEY` 环境变量鉴权（不落日志/产物）。
- 数据集加载：解析 CMMMU 的 parquet/arrow（`image_1..image_N` 的 `struct<bytes, path>`），默认路径 `/mnt/private/dataset/evalscope` 下自动发现 `CMMMU` / `cmmmu` / `lmms-lab/CMMMU`，也可直接给数据文件路径；只读数据集。
- 产物：`result.json`（schema 2.0）、`result.csv`、`result.html`、`logs/runner.log`、`raw/requests.jsonl`；预检失败 exit 2 + `VALIDATION_ERROR`，全部实验失败 exit 1（连接级失败 `ENDPOINT_UNREACHABLE`）。
- 测试：`tests/test_runner.py` 单元回归 + `tests/smoke.sh` 离线端到端（mock OpenAI 服务模拟 KV cache 与 encode cache）。
