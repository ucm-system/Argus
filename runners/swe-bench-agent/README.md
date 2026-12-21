# swe-bench-agent

SWE-bench **解题/rollout 阶段**的 Argus Runner。它用 [mini-swe-agent](https://mini-swe-agent.com/) 在 SWE-bench 实例上运行 agent，把所有模型请求经可选的 `swe-bench-perf-proxy` 发出，结束时读取代理的逐请求明细与汇总，把 TTFT/TPOT 等 LLM 性能指标写进 Argus `result.json`。

它与 [`swe-bench-eval`](../swe-bench-eval/README.md) 分工：

| Runner | 阶段 | 是否调用 LLM | 输出 |
|---|---|---|---|
| `swe-bench-agent` | 解题 / rollout | **是**，经性能代理 | `predictions.jsonl`、轨迹、LLM 性能指标 |
| `swe-bench-eval` | 补丁评测 | 否 | resolved/completed 等质量指标 |

可以先用本 Runner 生成 `predictions.jsonl`，再把该文件路径作为 `swe-bench-eval` 的 `predictions_path`（例如共享存储上的路径）。

## 1. 调用链

```text
Argus Runner Job (swe-bench-agent)
  └─ mini-swe-agent 2.4.6 (default agent + 本地 repo 环境)
       └─ StreamingLitellmModel (stream=true)
            └─ OPENAI-compatible 请求 + X-Swe-* 关联头
                 ▼
          swe-bench-perf-proxy
                 ▼
          模型网关 / PD 分离 router
                 ▼
              LLM 实例
```

公共参数（§5.4.1）：

- `AG_SERVED_URL`：**指向 `swe-bench-perf-proxy` 的 OpenAI base URL**，如 `http://swe-bench-perf-proxy.argus.svc:8080/v1`。
- `AG_SERVED_MODEL_NAME`：模型名，例如 `Qwen3-32B`。Runner 会以 `openai/<模型名>` 传给 litellm。
- `AG_MODEL_PATH`：可用 tokenizer/模型目录（本 Runner 用于校验和记录；性能代理自身需要独立配置 `PERF_PROXY_TOKENIZER_PATH`）。

Runner 在每个模型请求里带内部关联头（代理消费后不会转发给上游模型）：

```text
X-Swe-Task-Id: <AG_TASK_ID>
X-Swe-Attempt-No: <AG_ATTEMPT>
X-Swe-Runner-Seq: <AG_RUNNER_SEQ>
X-Swe-Instance-Id: <instance_id>
X-Swe-Agent-Run-Id: <task:attempt:seq:instance_id>
```

如果代理开启 `PERF_PROXY_AUTH_TOKEN`，给 Runner 配 Task secret `SWE_BENCH_PERF_PROXY_TOKEN`，Runner 会把同一个值作为 `X-Swe-Proxy-Token` 用于模型请求、`/v1/summaries`、`/v1/requests`。

## 2. 参数

输入为单个 JSONL 对象（`input_cardinality: single`），例如：

```json
{"split":"test","limit":1,"environment_class":"docker","step_limit":50,"image_prefix":"registry.example.internal/","temperature":0.0,"include_usage":true}
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `dataset_path` | 内置 `/runner/data/swe-bench-verified.parquet` | 可选；默认使用镜像内置的 500 例 Verified parquet（约 6.3 MB）。也可指定 JSONL/JSON 文件（每条含 `instance_id`、`problem_statement`），或 parquet 文件/目录（由 `datasets.load_dataset` 加载） |
| `image_prefix` | `registry.example.internal/` | docker 环境实例镜像仓库前缀：把 dataset 的 `swebench/sweb.eval...:latest` 重写为 `registry.example.internal/swebench/sweb.eval...:latest`；空字符串=不改写 |
| `split` | `test` | 目录/数据集 split；JSONL/单 parquet 文件忽略 |
| `instance_ids` | 省略 | 只运行指定实例；不在数据中的 ID 报 `VALIDATION_ERROR` |
| `limit` | `0` | 最多运行前 N 个实例；0=全部 |
| `environment_class` | `docker` | `docker` 或 `local`。**`local` 仅用于本地 mock/冒烟**：会在 Runner 本机执行模型生成的 shell 命令，不要在不可信模型/生产使用 |
| `working_dir` | `""` | `local` 环境的工作目录；空则用 `AG_OUTPUT_DIR/local-workdir` |
| `step_limit` | `50` | 单实例 mini-swe-agent 最大模型调用步数（1..1000） |
| `request_timeout_seconds` | `600` | 单次模型 HTTP 请求超时 |
| `max_tokens` | `0` | 传给模型的 `max_tokens`，0=不传 |
| `temperature` | `0.0` | 模型 temperature（0..2） |
| `include_usage` | `true` | 是否给 OpenAI 请求带 `stream_options.include_usage=true`；`false` 时若代理配置了 tokenizer，会用本地 tokenizer 回退计数 |

环境变量：
- `ENDPOINT_API_KEY`（可选 secret）：模型/上游 Authorization；Runner 只从环境读取，不写入 argv/日志/轨迹。
- `SWE_BENCH_PERF_PROXY_TOKEN`（可选 secret）：性能代理的 `X-Swe-Proxy-Token`。
- `SWE_BENCH_PERF_SUMMARY_URL`（可选）：覆盖汇总 URL；默认从 `AG_SERVED_URL` 的 origin 推导 `http(s)://host:port/v1/summaries`（`/v1/requests` 同理）。
- `image_prefix` 默认 `registry.example.internal/`；`environment_class=docker` 时在传给 mini-swe-agent 前改写实例 `image_name`。内网 500 个实例镜像不包含在 Runner 镜像里，需按 [`tools/swe-bench-service/deploy/images`](../../tools/swe-bench-service/deploy/images/README.md) 同步到该仓库。

## 3. 产物与指标

写入 `AG_OUTPUT_DIR`（默认 `/workspace/output`）：

- `result.json`：Argus schema 2.0。`workload` 含数据集、模型、环境、实例完成/提交数；`metrics` 含 LLM 性能指标。
- `result.html`：自包含人看报告（无 JS/CDN/外部字体）：KPI 速览、指标分位表（P50/P90/P95/P99/Avg/Min/Max/N）、实例表、逐请求明细（折叠）、口径/说明；由 `result.json`、raw 代理数据与轨迹生成。生成失败不会影响 `result.json`。
- `predictions.jsonl`：每行官方预测对象 `{instance_id, model_name_or_path, model_patch}`，可直接交给 `swe-bench-eval`。
- `raw/agent/<instance>.traj.json`：mini-swe-agent 轨迹（含消息、工具调用；代理 token 会从 raw 中脱敏）。
- `raw/llm-summary.json`：性能代理 `/v1/summaries` 返回。
- `raw/llm-requests.jsonl`：性能代理 `/v1/requests` 返回的逐请求明细（不落 prompt/response 正文）。
- `logs/runner.log`。

`result.json.metrics` 在代理汇总可用时写入（`labels` 含 `model`、`source=perf_proxy`）：

| 指标名 | 单位 | 统计量 | 来源 |
|---|---|---|---|
| `llm_ttft` / `llm_ttft_visible` / `llm_ttft_content` / `llm_ttft_reasoning` | ms | p50/p90/p95/p99/mean/min/max | 代理 `ttft_*_ms` |
| `llm_tpot` / `llm_decode` / `llm_e2e` / `llm_inter_chunk_avg` | ms | 同上 | 代理对应字段 |
| `llm_output_tps` | tokens/s | 同上 | 代理 `output_tps` |
| `llm_requests` / `llm_errors` | requests | count | 代理请求数/错误数 |
| `llm_error_rate` | ratio | mean | 错误率 |
| `llm_input_tokens` / `llm_output_tokens` / `llm_cached_tokens` / `llm_reasoning_tokens` | tokens | sum | 代理 usage（或 tokenizer 回退） |

比较 TTFT/TPOT 时注意：`llm_ttft` 是首个 token-bearing 输出（包括 tool_calls），不是只统计可见 content；代理的 `ttft_visible_ms`、`ttft_reasoning_ms` 分开记录。非流式请求、缺失 usage 且未配置 tokenizer 时，相应 TTFT/TPOT 为 `null`，Runner 不造数。若 `AG_SERVED_URL` 直接指向普通模型服务而不是 perf proxy，解题仍可完成，但没有 `llm_*` 指标，`notes` 会标注汇总不可用。

## 4. 本地 mock 验证

容器化 E2E（推荐，Runner/proxy/mock 全部在容器中运行）使用真实 `swe-bench-agent:local` 与 `swe-bench-perf-proxy:local` 镜像、私有 Docker 网络、mock LLM 容器和本地 tokenizer 挂载；宿主只做 Docker 编排/读数，Runner 容器内的 mini-swe-agent 来自镜像，不依赖宿主 Python 包。命令：

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench-agent/tests/container_e2e.py \
  --tokenizer "$SWE_BENCH_TEST_TOKENIZER" \
  --output-dir output/swe-bench-agent-container-e2e
```

若镜像尚未构建，加 `--build`（可配合 `--base-image`/`--pip-index-url` 使用本地缓存的基础镜像与内网 PyPI 镜像；见 `container_e2e.py --help`）。容器 E2E 还支持 `--keep` 保留容器/网络用于排障。

宿主侧单测仍保留（不访问 Docker/K8s；需要宿主 Python 有 `mini-swe-agent==2.4.6`、`datasets`、`uvicorn`，加载本地 `tools/swe-bench-perf-proxy` 源码）：

- 标准库 mock OpenAI SSE 服务：返回流式 tool_calls（先创建 mock `patch.txt`，再提交），**不返回 usage**；
- 真实 `tools/swe-bench-perf-proxy`：配置本地 tokenizer，验证 usage 缺失回退；
- 真实 mini-swe-agent：`environment_class=local`，在临时目录执行 mock tool calls；
- Runner 子进程：带代理 token、task/attempt/runner/instance 关联头与 `AG_MODEL_PATH`。

命令：

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench-agent/tests/test_runner.py -v
```

本机 2026-12-21 实际运行（使用本地 `tokenizer.json` 模型目录）通过，验证了：

- **容器 E2E**：Runner 容器内实际 `mini-swe-agent 2.4.6`、mock LLM 容器、真实 perf-proxy 容器（只读挂载本地 tokenizer）链路；1 个实例 submitted、2 个 streaming tool-call 请求、两条 `token_count_source=tokenizer`，生成 `result.html`（约 10 KB，自包含）。实际命令与结果见文末“容器化验证记录”。
- 2 次流式模型请求经真实代理转发到 mock 上游；
- `raw/llm-requests.jsonl` 中两条记录带 `task_id`、`instance_id`、`attempt_no=1`、`runner_seq=1`，`token_count_source=tokenizer`；
- 产出 `predictions.jsonl` 且 mock patch 符合预期；
- `result.json` 含 `llm_ttft`、`llm_tpot`、`llm_e2e`、`llm_requests` 等指标；
- 代理鉴权 token 未出现在轨迹、日志、汇总或 `result.json` 中；内部 `X-Swe-*` 头未转发给上游。

## 5. 构建镜像

```bash
docker build -f runners/swe-bench-agent/build/Dockerfile \
  -t harbor.internal/ucm-system/argus-runner-swe-bench-agent:0.1.0 runners/swe-bench-agent
```

镜像包含 `mini-swe-agent==2.4.6`（会安装 litellm/datasets 等依赖）、流式适配器 `streaming_model.py`、`report.py`，以及内置的 `data/swe-bench-verified.parquet`（500 例，约 6.3 MB）。本地已实际 build 出 `swe-bench-agent:local`（使用本地缓存的 Python 3.11 基础镜像，通过 `BASE_IMAGE`/`PIP_INDEX_URL`/`INSTALL_OS_PACKAGES=false` build args 避开 Docker Hub 拉取）；默认生产构建仍 FROM `python:3.11-slim-bookworm`。离线环境请把该镜像加入同步清单（见 [`tools/swe-bench-service/deploy/images`](../../tools/swe-bench-service/deploy/images/README.md)）。

## 6. 重要限制

- **SWE-bench 真实环境**：`environment_class=docker` 需要在 Runner 进程可见的 Docker/Singularity 环境（mini-swe-agent `docker` 环境）；Argus 标准 Runner Pod 没有 Docker socket/特权，生产接入需要提供远程环境（如 swerex）或受控的 Docker 运行时。本次本地验证使用 `local` 环境 + mock 模型，**不等于真实 SWE-bench 解题/得分验证**。
- 当前 Runner 通过 `AG_SERVED_URL` 的 origin 推导代理汇总地址。若服务挂在 Ingress 子路径或自定义 base path，请设置 `SWE_BENCH_PERF_SUMMARY_URL`。若代理开启鉴权，必须同时提供 `SWE_BENCH_PERF_PROXY_TOKEN`。
- `AG_MODEL_PATH` 由 Runner 校验存在并记录，但**实际 tokenizer 回退发生在代理**，必须在代理部署配置 `PERF_PROXY_TOKENIZER_PATH`（见代理 README）；两者应指向同一个 tokenizer。Runner 不替代理下载/同步 tokenizer。
- mini-swe-agent 2.4.6 没有原生流式模型调用；本 Runner 用 `streaming_model.StreamingLitellmModel` 适配 litellm SSE 并重建 ModelResponse。真实模型网关需支持 OpenAI 兼容的流式 tool calls；不支持流式时指标可能只有 E2E/usage，TTFT/TPOT 为 null。
- 默认 `include_usage=true`；OpenAI 兼容后端如果不支持 `stream_options`，可设 `include_usage=false` 并依赖代理 tokenizer 回退，或按上游兼容性调整。
- 真实工具调用/多轮轨迹的 token 用量若没有 usage，由代理对 content/reasoning/tool_call name+arguments 拼接文本进行 tokenizer 计数；它不一定是服务端精确 usage（尤其是隐藏 reasoning/特殊模板），记录中会标记 `token_count_source=tokenizer`。
- 已在本地完成完全容器化 E2E（mock LLM 容器 + perf-proxy 容器 + swe-bench-agent 容器 + 真实 tokenizer 挂载），但**未在 Argus 集群**中跑真实 Runner Job，也没有真实模型网关/真实 SWE-bench Docker 环境验证。

## 7. 容器化验证记录（2026-12-21）

本机构建：

```bash
docker build -f tools/swe-bench-perf-proxy/Dockerfile -t swe-bench-perf-proxy:local \
  --build-arg BASE_IMAGE=<本地缓存的 Python 3.11 镜像或 python:3.11-slim-bookworm> \
  --build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple \
  --build-arg INSTALL_OS_PACKAGES=false tools/swe-bench-perf-proxy
docker build -f runners/swe-bench-agent/build/Dockerfile -t swe-bench-agent:local \
  --build-arg BASE_IMAGE=<本地缓存的 Python 3.11 镜像或 python:3.11-slim-bookworm> \
  --build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple \
  --build-arg INSTALL_OS_PACKAGES=false runners/swe-bench-agent
```

实际运行（全部组件容器内；仅 tokenizer 从宿主只读挂载）：

```bash
python runners/swe-bench-agent/tests/container_e2e.py \
  --tokenizer /path/to/tokenizer_or_model_dir \
  --output-dir output/swe-bench-agent-container-e2e
```

结果（2026-12-21，本机 Docker Desktop）：

- 三个容器全部启动成功：mock LLM、真实 `swe-bench-perf-proxy:local`、真实 `swe-bench-agent:local`；无宿主 Python 包参与 Runner/proxy 运行。
- Runner 容器内 `mini-swe-agent 2.4.6` 完成 2 次流式 tool-call 请求并 `Submitted` 1 个实例；`predictions.jsonl` 含 mock diff。
- `raw/llm-requests.jsonl` 两条记录：`stream=true`、`token_count_source=tokenizer`、`output_tokens` 分别 59/31（mock 无 usage，来自挂载到 proxy 的本地 tokenizer）。
- `result.json`：`status=succeeded`，`llm_ttft` P50=8.0055ms / P95=12.33059ms，`llm_tpot` P50=1.5356ms / P95=1.97627ms，`llm_e2e` P50=68.71725ms；共 2 个请求、14 个 `llm_*` 指标名。
- `result.html` 约 10 KB，包含实例 `demo__task-1`、KPI、分位表与逐请求明细；无外部脚本/样式/字体引用。
- 代理鉴权 token 未出现在 result/trajectory/日志中；内部 `X-Swe-*` 头未转发到 mock 上游。
- 输出保留在 `output/swe-bench-agent-container-e2e/`（已被 .gitignore 忽略），可直接打开 `result.html`。
