# swe-bench

单一 Argus Runner，在一次执行内完成 **SWE-bench 解题（rollout）+ 官方测试判分（evaluation）+ LLM 性能观测**。Runner 内没有 Docker，也不持有 K8s 凭据；rollout 与评测都通过 `swe-bench-service` 在每实例 K8s Pod/Job 中执行。产物：同一份 `result.json` / `result.html` 同时包含性能指标与质量指标。

## 1. 执行流程

```text
Argus Runner Job (swe-bench, 1 个 Runner)
  1) mini-swe-agent 2.4.6 解题
       └─ 调 swe-bench-service /v1/rollout-sessions 创建每实例 K8s Pod（实例镜像，/testbed）
       └─ 每条 bash 工具调用经 service POST /v1/rollout-sessions/{id}/exec（pods/exec）执行
       └─ StreamingLitellmModel（stream=true）→ AG_SERVED_URL → swe-bench-perf-proxy → 模型
       └─ 记录 llm_ttft/llm_tpot/llm_e2e/tokens 等性能指标
  2) 写出 AG_OUTPUT_DIR/predictions.jsonl
  3) 同一 Runner 自动调用 swe-bench-service 评测
       └─ 服务为每实例创建 K8s Job/Pod 运行官方 SWE-bench 测试并判分
       └─ resolved_rate/completed_rate/infra_failure_rate/empty_patch_rate 等质量结果
  4) 输出统一 result.json、result.html、raw/ 后退出
```

`evaluate` 默认 `true`；设 `false` 时只解题/看性能指标（仍然通过 service 创建 rollout Pod）。`swe-bench-service` 是 rollout 与评测的必需依赖：需配置 `AG_SWE_BENCH_SERVICE_URL`、`SWE_BENCH_SERVICE_TOKEN`。Runner 不直接访问 K8s API。

## 2. 参数（单行 JSONL）

填入示例：

```json
{"limit":0,"step_limit":50}
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `dataset_path` | `/runner/data/swe-bench-verified.parquet` | 默认使用镜像内置 500 例 Verified parquet（约 6.3 MB）；可覆盖为 JSONL/JSON/parquet/目录 |
| `split` | `test` | 目录/数据集 split；JSONL/单 parquet 忽略 |
| `instance_ids` | 省略 | 只运行并评测这些实例 |
| `limit` | `0` | 最多运行前 N 个实例（0=全部） |
| `step_limit` | `50` | 单实例 mini-swe-agent 最大模型调用步数（1..1000） |
| `request_timeout_seconds` | `600` | 单次模型 HTTP 请求超时（1..7200） |
| `max_tokens` | `0` | 传给模型的 max_tokens，0=不传 |
| `temperature` | `0.0` | 模型 temperature（0..2） |
| `include_usage` | `true` | 是否请求 `stream_options.include_usage=true`；`false` 时依赖代理 tokenizer 回退 |
| `image_prefix` | `registry.example.internal/` | 传给 swe-bench-service rollout API 的实例镜像仓前缀；空字符串=使用服务默认 |
| `evaluate` | `true` | 是否在同一 Runner 内调用 swe-bench-service 做官方测试/判分 |
| `dataset` | `SWE-bench_Verified` | 提交给服务的 dataset 名 |
| `dataset_revision` | `78f471bf655a3137b2e8a75af1501690ec009ec3` | 数据集快照 revision，需与服务端一致 |
| `max_parallel` | `4` | 服务端并发评测实例 Pod 上限（1..128） |
| `eval_timeout_seconds` | `1800` | 单实例测试超时（1..86400） |
| `poll_interval_seconds` | `5` | 轮询服务状态间隔（1..60） |
| `eval_request_timeout_seconds` | `30` | 单次调用 swe-bench-service 的 HTTP 超时（3..600） |
| `download_logs` | `true` | 是否下载逐实例测试日志到 `raw/logs/` |

已移除 `environment_class` / `working_dir`：始终使用 `swe-bench-service` 的 K8s Pod；不再支持 `docker` 或 `local` 执行环境。K8s rollout Pod 使用实例镜像和 `/testbed` 工作目录。

## 3. 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `AG_SERVED_URL` | 是 | OpenAI 兼容模型入口；要采集 LLM 性能时指向 `swe-bench-perf-proxy`，如 `http://swe-bench-perf-proxy.argus.svc:8080/v1` |
| `AG_SERVED_MODEL_NAME` | 是 | 模型名，例如 `Qwen3-32B` |
| `AG_MODEL_PATH` | 是 | Runner 校验/记录的 tokenizer 或模型目录；代理自身仍需 `PERF_PROXY_TOKENIZER_PATH` 才算 tokenizer 回退 |
| `ENDPOINT_API_KEY` | 否 secret | 模型/代理 Authorization；只从环境读取 |
| `SWE_BENCH_PERF_PROXY_TOKEN` | 否 secret | 性能代理 `X-Swe-Proxy-Token`（模型请求、`/v1/summaries`、`/v1/requests`） |
| `SWE_BENCH_PERF_SUMMARY_URL` | 否 | 覆盖代理汇总 URL；默认从 `AG_SERVED_URL` origin 推导 `/v1/summaries` |
| `AG_SWE_BENCH_SERVICE_URL` | **是** | swe-bench-service 基地址，例如 `http://swe-bench-service.argus-swe.svc:8080`（rollout Pod 与评测都需要） |
| `SWE_BENCH_SERVICE_TOKEN` | **是 secret** | 调用 swe-bench-service 的 Bearer token（rollout Pod、exec、评测） |

模型请求带内部关联头（代理消费后不转发给上游）：`X-Swe-Task-Id`、`X-Swe-Attempt-No`、`X-Swe-Runner-Seq`、`X-Swe-Instance-Id`、`X-Swe-Agent-Run-Id`，可选 `X-Swe-Proxy-Token`。评测使用幂等 `evaluation_id = <task_id>:<attempt_no>:<runner_seq>`；rollout Pod 以 `rollout_id = <task_id>:<attempt_no>:<runner_seq>:<instance_id>` 创建。Runner 取消/失败/完成时会删除 rollout Pod 并取消未完成评测。

## 4. 产物与指标

全部写入同一个 `AG_OUTPUT_DIR`：

- `result.json`（Argus schema 2.0；`runner.name=swe-bench`，版本 `0.4.0`）：
  - `workload`：rollout 实例统计、`evaluation_id`、`total_instances`、`resolved_instances`、`completed_instances`、`infra_failure_instances`、`empty_patch_instances` 等
  - `metrics`：LLM 性能（`llm_ttft*`、`llm_tpot`、`llm_e2e`、`llm_decode`、`llm_output_tps`、`llm_inter_chunk_avg`、`llm_requests`、`llm_errors`、`llm_error_rate`、`llm_*_tokens`）与质量（`resolved_rate`、`completed_rate`、`infra_failure_rate`、`empty_patch_rate`、`instance_duration`、`queue_wait`）
- `result.html`：自包含报告（无 JS/CDN/外部字体）：解题实例、SWE-bench 质量评测 KPI 与逐实例结果、LLM 性能分位表、逐请求明细、运行信息；生成失败不影响 `result.json`
- `predictions.jsonl`、`raw/agent/*.traj.json`、`raw/llm-summary.json`、`raw/llm-requests.jsonl`
- `raw/results.json`、`raw/instances.jsonl`、`raw/logs/<instance>.log`、`logs/runner.log`

状态语义：解题/评测流程成功完成即 `status=succeeded`；unresolved / infra_failure 是质量结果，不是 Runner 执行失败；参数/服务 4xx → `VALIDATION_ERROR` exit 2；服务不可用 → `EXECUTOR_UNAVAILABLE` exit 1；取消 → `CANCELED` exit 143。

## 5. 本地验证

### 5.1 宿主端到端（K8s 远程环境 + 评测 stub）

需要宿主 Python 有 `mini-swe-agent==2.4.6`、`datasets`、`uvicorn`，并准备本地 tokenizer：

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench/tests/test_runner.py -v
```

同时启动：

- stdlib mock OpenAI SSE 模型（2 个流式 tool-call 请求，不返回 usage）；
- 真实 `tools/swe-bench-perf-proxy` 源码（挂载本地 tokenizer，验证 usage 缺失回退）；
- `tests/stub_service.py`（内存 swe-bench-service）：提供 rollout-session 创建/exec/删除（在本地临时目录执行命令，模拟每实例 Pod）与评测；stub 将 mock patch 判为 resolved；
- Runner 子进程：不传 `environment_class`，默认调用 service；断言无 Docker 情况下 rollout 经 service exec、模型经 perf proxy、同一份 `result.json` 同时含 `llm_*` 与 `resolved_rate` 等质量指标，并产出 `raw/results.json`、`raw/instances.jsonl`、`raw/logs/` 与含质量评测段的 `result.html`。

### 5.2 容器化端到端

`tests/container_e2e.py` 启动 mock LLM 容器、真实 perf-proxy 容器、stub swe-bench-service 容器和真实 `swe-bench:local` 容器；Runner 通过 stub service 创建/exec rollout Pod 并在最后评测，全程无 Docker-in-Runner、无真实 K8s。

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench/tests/container_e2e.py \
  --tokenizer "$SWE_BENCH_TEST_TOKENIZER" \
  --output-dir output/swe-bench-container-e2e
```

若镜像未构建，加 `--build`，可配合 `--base-image`/`--pip-index-url` 使用本地缓存基础镜像/内网 PyPI。容器内 `datasets` 加载内置 parquet 验证过 500 rows、6,304,616 字节。

## 6. 构建镜像

```bash
docker build -f runners/swe-bench/build/Dockerfile \
  -t ghcr.io/ucm-system/argus-runner-swe-bench:0.4.0 runners/swe-bench
```

镜像内包含 `mini-swe-agent==2.4.6`、`streaming_model.py`、`evaluation.py`、`service_env.py`、`report.py` 与内置 `data/swe-bench-verified.parquet`。`runner.yaml.version`/镜像 tag 为 `0.4.0`。离线镜像清单见 [`tools/swe-bench-service/deploy/images/README.md`](../../tools/swe-bench-service/deploy/images/README.md)。

## 7. 重要限制

- K8s rollout 与评测都依赖 `swe-bench-service` 和 Kubernetes worker：服务需具备 worker namespace 内 `pods` create/get/list/delete 与 `pods/exec` create/get 权限（chart 0.18.2+ 已包含）；Runner 无 K8s 凭据、无 Docker。
- 本次本地验证使用 stub service 模拟 Pod exec 与评测，未在真实 K8s 集群执行真实 `pods/exec`、真实模型/真实 SWE-bench 官方判分；`pods/exec` 与真实 rollout Pod 生命周期需在目标集群做一次端到端验收。
- 500 个实例镜像（约 621 GiB 压缩体积）不内置；默认 `image_prefix`/service 默认前缀为 `registry.example.internal/`，需同步到内网。
- 性能代理 tokenizer 回退使用 `PERF_PROXY_TOKENIZER_PATH` 配置在 perf proxy；`AG_MODEL_PATH` 仅在 Runner 侧校验/记录。
- rollout Pod 在 Runner 异常崩溃时可能遗留；正常完成/失败/取消会 DELETE 清理，服务目前无自动 GC。

