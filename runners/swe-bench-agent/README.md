# swe-bench-agent

单一 Argus Runner，**在同一个容器和同一次执行内完成 SWE-bench 解题（rollout）与官方测试判分（evaluation）**，并在同一份 `result.json` / `result.html` 中同时给出 LLM 性能指标和 SWE-bench 质量指标。不再有独立的 `swe-bench-eval` Runner，也不需要跨 Runner 传递 `predictions.jsonl`。

## 1. 执行流程

```text
Argus Runner Job (swe-bench-agent, 1 个 Runner)
  1) mini-swe-agent 2.4.6 在 SWE-bench 实例上解题（Runner 内无 Docker、无 K8s 凭据）
       └─ 调 swe-bench-service rollout-sessions API 创建每实例 K8s Pod（实例镜像）
       └─ 每条 bash 工具调用经 service `POST /v1/rollout-sessions/{id}/exec`（K8s pods/exec）在该 Pod 的 /testbed 执行
       └─ StreamingLitellmModel（stream=true）→ AG_SERVED_URL → swe-bench-perf-proxy → 模型网关/LLM
       └─ 记录 llm_ttft/llm_tpot/llm_e2e/tokens 等性能指标
  2) 写出 AG_OUTPUT_DIR/predictions.jsonl
  3) 同一 Runner 自动调用 swe-bench-service（HTTP）
       └─ 服务在 Kubernetes 中为每实例创建 Job/Pod
       └─ 拉取实例镜像、运行官方 SWE-bench 测试、判分
       └─ 回写 resolved/unresolved/infra_failure/empty_patch 等质量结果
  4) 写出统一的 result.json、result.html、raw/ 产物后退出
```

`evaluate` 默认 `true`。如果只需要解题/性能、不跑官方判分，可在参数里设置 `"evaluate": false`，此时不需要配置 `swe-bench-service`。`swe-bench-agent` 仍负责读取代理的 `/v1/summaries`、`/v1/requests`；若未指向 perf proxy 则仍可解题/评测，只是没有 `llm_*` 指标。

## 2. 参数

输入为单条 JSONL 对象：

```json
{
  "dataset_path": "/runner/data/swe-bench-verified.parquet",
  "split": "test",
  "limit": 1,
  "environment_class": "k8s",
  "image_prefix": "registry.example.internal/",
  "step_limit": 50,
  "evaluate": true,
  "max_parallel": 4,
  "eval_timeout_seconds": 1800
}
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `dataset_path` | `/runner/data/swe-bench-verified.parquet` | 默认使用镜像内置 500 例 Verified parquet（约 6.3 MB）；可覆盖为 JSONL/JSON/parquet/目录 |
| `split` | `test` | 目录/数据集 split；JSONL/单 parquet 忽略 |
| `instance_ids` | 省略 | 只运行并评测这些实例；必须存在于 dataset |
| `limit` | `0` | 最多运行前 N 个实例（0=全部） |
| `environment_class` | `k8s` | `k8s`（默认，生产）：由 swe-bench-service 创建每实例 Pod，并经服务 exec 执行命令；`local` 仅用于本地 mock/冒烟，会在 Runner 容器内执行模型生成的 shell 命令；不再支持 `docker`（Runner 不需要 Docker） |
| `working_dir` | `""` | local 环境工作目录；空则 `AG_OUTPUT_DIR/local-workdir` |
| `step_limit` | `50` | 单实例最大模型调用步数（1..1000） |
| `request_timeout_seconds` | `600` | 单次模型 HTTP 请求超时（1..7200） |
| `max_tokens` | `0` | 传给模型的 max_tokens，0=不传 |
| `temperature` | `0.0` | 模型 temperature（0..2） |
| `include_usage` | `true` | 是否请求 `stream_options.include_usage=true`；`false` 时依赖代理 tokenizer 回退 |
| `image_prefix` | `registry.example.internal/` | 传给 swe-bench-service rollout API 的实例镜像仓库前缀；把 `swebench/sweb.eval...:latest` 重写为 `registry.example.internal/swebench/sweb.eval...:latest`；空字符串=使用服务默认 |
| `evaluate` | `true` | 是否在同一 Runner 内调用 swe-bench-service 做官方测试/判分 |
| `dataset` | `SWE-bench_Verified` | 提交给服务的 dataset 名 |
| `dataset_revision` | `78f471bf655a3137b2e8a75af1501690ec009ec3` | 数据集快照 revision，需与服务端一致 |
| `max_parallel` | `4` | 服务端并发评测实例 Pod 上限（1..128） |
| `eval_timeout_seconds` | `1800` | 单实例测试超时（1..86400） |
| `poll_interval_seconds` | `5` | 轮询服务状态间隔（1..60） |
| `eval_request_timeout_seconds` | `30` | 单次调用 swe-bench-service 的 HTTP 超时（3..600） |
| `download_logs` | `true` | 是否下载逐实例测试日志到 `raw/logs/` |

## 3. 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `AG_SERVED_URL` | 是 | OpenAI 兼容模型入口；要采集 LLM 性能时指向 `swe-bench-perf-proxy`，如 `http://swe-bench-perf-proxy.argus.svc:8080/v1` |
| `AG_SERVED_MODEL_NAME` | 是 | 模型名，例如 `Qwen3-32B` |
| `AG_MODEL_PATH` | 是 | Runner 校验/记录的 tokenizer 或模型目录；性能代理自身仍需配置 `PERF_PROXY_TOKENIZER_PATH` 才算 tokenizer 回退 |
| `ENDPOINT_API_KEY` | 否 secret | 模型/代理 Authorization；只从环境读取，不写入 argv/日志/轨迹 |
| `SWE_BENCH_PERF_PROXY_TOKEN` | 否 secret | 性能代理 `X-Swe-Proxy-Token`（模型请求、`/v1/summaries`、`/v1/requests`） |
| `SWE_BENCH_PERF_SUMMARY_URL` | 否 | 覆盖代理汇总 URL；默认从 `AG_SERVED_URL` origin 推导 `/v1/summaries` |
| `AG_SWE_BENCH_SERVICE_URL` | `environment_class=k8s` 或 `evaluate=true` 时必填 | swe-bench-service 基地址，例如 `http://swe-bench-service.argus-swe.svc:8080` |
| `SWE_BENCH_SERVICE_TOKEN` | `environment_class=k8s` 或 `evaluate=true` 时必填 secret | 调用 swe-bench-service 的 Bearer token（rollout Pod、exec、评测） |

模型请求带内部关联头（代理消费后不转发给上游）：`X-Swe-Task-Id`、`X-Swe-Attempt-No`、`X-Swe-Runner-Seq`、`X-Swe-Instance-Id`、`X-Swe-Agent-Run-Id`，可选 `X-Swe-Proxy-Token`。评测请求使用幂等 `evaluation_id = <task_id>:<attempt_no>:<runner_seq>` 调用服务；取消时 Runner 会调用服务 `DELETE /v1/evaluations/{id}` 清理实例 Pod。

## 4. 产物与指标

全部产物写入同一个 `AG_OUTPUT_DIR`：

- `result.json`：Argus schema 2.0；`metrics` **同时**包含：
  - LLM 性能：`llm_ttft`、`llm_ttft_visible`、`llm_ttft_content`、`llm_ttft_reasoning`、`llm_tpot`、`llm_e2e`、`llm_decode`、`llm_output_tps`、`llm_inter_chunk_avg`（P50/P90/P95/P99/mean/min/max）、`llm_requests`、`llm_errors`、`llm_error_rate`、`llm_input_tokens`、`llm_output_tokens`、`llm_cached_tokens`、`llm_reasoning_tokens`
  - SWE-bench 质量：`resolved_rate`、`completed_rate`、`infra_failure_rate`、`empty_patch_rate`、`instance_duration`（p50/p95）、`queue_wait`（p50/p95）
  - `workload` 同时包含 rollout 实例统计和 `evaluation_id`、`total_instances`、`resolved_instances`、`completed_instances`、`infra_failure_instances`、`empty_patch_instances` 等评测统计；`metadata` 包含 `evaluation_id`、服务地址、agent 版本等
- `result.html`：自包含报告（无 JS/CDN/外部字体）：解题实例、SWE-bench 质量评测（resolve 率、逐实例 outcome/failure_reason/测试耗时/排队）、LLM 性能分位表、逐请求明细、运行信息；生成失败不影响 `result.json`
- `predictions.jsonl`：官方预测 schema，每行 `{instance_id, model_name_or_path, model_patch}`；评测输入直接来自这份文件，不跨 Runner 传递
- `raw/results.json`：swe-bench-service 的官方汇总报告；`raw/instances.jsonl`：逐实例评测明细；`raw/logs/<instance>.log`：测试日志（默认）
- `raw/agent/<instance>.traj.json`、`raw/llm-summary.json`、`raw/llm-requests.jsonl`、`logs/runner.log`

状态语义：

- 解题/评测流程成功完成即 `status=succeeded`；补丁 unresolved 或 `infra_failure` 是质量结果，不是 Runner 执行失败（`result.json` notes 会提示错误数量，指标由下游判断）。
- `evaluate=true` 时，参数/输入错误（如 predictions 为空、环境变量缺失、服务 4xx）→ `VALIDATION_ERROR` exit 2；服务不可用 → `EXECUTOR_UNAVAILABLE` exit 1；取消 → `CANCELED` exit 143，并尽量保留已产出的 rollout/LLM 指标。
- `evaluate=false` → 只解题并输出 `predictions.jsonl` 与 `llm_*`；notes 标注未执行质量评测。

## 5. 本地验证

### 5.1 宿主端到端（含 stub swe-bench-service）

需要宿主 Python 有 `mini-swe-agent==2.4.6`、`datasets`、`uvicorn`，并准备本地 tokenizer：

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench-agent/tests/test_runner.py -v
```

该测试同时启动：

- stdlib mock OpenAI SSE 模型（2 个流式 tool-call 请求，不返回 usage）；
- 真实 `tools/swe-bench-perf-proxy` 源码（挂载本地 tokenizer，验证 usage 缺失回退）；
- `tests/stub_service.py`（内存 swe-bench-service）：提供 rollout-session 创建/exec/删除（在本地临时目录执行命令，模拟每实例 Pod）以及评测；stub 将 mock patch 判为 resolved；
- Runner 子进程（`environment_class=k8s`，默认；`evaluate=true`）：验证无 Docker 情况下，Rollout 命令经 service exec 执行、模型经 perf proxy、同一份 `result.json` 同时含 `llm_*` 和 `resolved_rate` 等质量指标，且产出 `raw/results.json`、`raw/instances.jsonl`、`raw/logs/` 与含质量评测段的 `result.html`。

### 5.2 容器化端到端

`tests/container_e2e.py` 使用真实镜像启动 mock LLM 容器 + 真实 perf-proxy 容器（挂载本地 tokenizer）+ 真实 `swe-bench-agent:local` 容器；当前容器脚本设置 `environment_class=local`、`evaluate=false`（只验证本地 mock rollout/性能代理/报告路径）。K8s rollout + 集成评测路径由宿主 E2E + stub service 覆盖。

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench-agent/tests/container_e2e.py \
  --tokenizer "$SWE_BENCH_TEST_TOKENIZER" \
  --output-dir output/swe-bench-agent-container-e2e
```

若镜像未构建，加 `--build`，可配合 `--base-image`/`--pip-index-url` 使用本地缓存基础镜像和内网 PyPI。容器内验证过 `datasets` 能加载内置 parquet（500 rows、6,304,616 字节）。

## 6. 构建镜像

```bash
docker build -f runners/swe-bench-agent/build/Dockerfile \
  -t ghcr.io/ucm-system/argus-runner-swe-bench-agent:0.3.0 runners/swe-bench-agent
```

镜像内包含 `mini-swe-agent==2.4.6`、`streaming_model.py`、`evaluation.py`、`service_env.py`、`report.py` 与内置 `data/swe-bench-verified.parquet`。`runner.yaml.version`/镜像 tag 为 `0.3.0`。离线镜像清单见 [`tools/swe-bench-service/deploy/images/README.md`](../../tools/swe-bench-service/deploy/images/README.md)。

## 7. 重要限制

- **K8s rollout 与评测都依赖 swe-bench-service 与 Kubernetes worker**：Runner 无 Docker、无 K8s 凭据；service 使用 namespace 内 `pods` create/get/list/delete 与 `pods/exec` create/get 权限，创建每实例 rollout Pod 并 exec 执行命令，评测阶段创建每实例 Job/Pod。需要同步把 service Role/RBAC 更新到含 `pods/exec` 的版本（chart 0.18.2+ 已包含）；需要 500 个实例镜像和相应 RBAC/资源。本次本地验证使用 stub service，未在真实集群跑过真实 Pod exec/官方判分。
- 本地容器 E2E 当前只覆盖 rollout + perf proxy + result.html；集成评测路径由宿主 `test_runner.py` + stub service 覆盖。
- 代理版 `swe-bench-agent` 仍把 500 个实例镜像视为外部镜像（约 621 GiB 压缩体积），不内置镜像；默认 `image_prefix` 为 `registry.example.internal/`，需将该仓库同步到内网。
- 代理 tokenizer 回退使用 `PERF_PROXY_TOKENIZER_PATH` 配置在 perf proxy 侧；`AG_MODEL_PATH` 仅在 Runner 侧校验/记录。
- 真实模型网关/PD router、真实 SWE-bench Docker 环境、真实集群 E2E 及内网镜像推送尚未验证。
