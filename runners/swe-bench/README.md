# swe-bench

单一 Argus Runner，在一次执行内完成 **SWE-bench 解题（rollout）+ 官方测试判分（evaluation）+ LLM 性能观测**。Runner 内没有 Docker，也不持有 K8s 凭据；rollout 与评测都通过 `swe-bench-service` 在每实例 K8s Pod/Job 中执行。**LLM API 性能代理内置在 Runner 进程内（仅监听 `127.0.0.1`），不单独部署。**

## 1. 执行流程

```text
Argus Runner Job (swe-bench, 1 个 Runner)
  1) Runner 启动内置性能代理（127.0.0.1 随机端口，upstream=AG_SERVED_URL）
  2) mini-swe-agent 2.4.6 解题
       └─ 调 swe-bench-service /v1/rollout-sessions 创建每实例 K8s Pod（实例镜像，/testbed）
       └─ 每条 bash 工具调用经 service POST /v1/rollout-sessions/{id}/exec（pods/exec）执行
       └─ StreamingLitellmModel（stream=true）→ Runner 内置代理 → AG_SERVED_URL 上游模型网关
       └─ 内置代理记录 llm_ttft/llm_tpot/llm_e2e/tokens 并写 raw/perf-proxy/requests.jsonl
  3) 写出 predictions.jsonl；从内置代理读取汇总，写入 raw/llm-summary.json、raw/llm-requests.jsonl，停止内置代理
  4) 同一 Runner 自动调用 swe-bench-service 评测
       └─ 服务为每实例创建 K8s Job/Pod 运行官方 SWE-bench 测试并判分
       └─ Runner 轮询进度（pending→running→terminal），并按实例/attempt 消费日志流
       └─ 测试日志实时写入 raw/logs-live/<instance>.try-<attempt>.log 并在 Runner 日志打印（默认转发前 200 行）
       └─ 完成后下载最终 raw/results.json、raw/instances.jsonl、raw/logs/<instance>.log
  5) 输出统一 result.json、result.html、raw/ 后退出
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
| `max_parallel` | `4` | 评测阶段并发实例 Job/Pod 上限（1..500，默认 4）；当 `rollout_parallel=0`（默认）时也作为 rollout 阶段并发（因此默认 4 个实例同时解题，rollout 结束后评测也按 4 并发）。受 service 的 `SWEBENCH_MAX_PARALLEL_LIMIT`（默认 500）与全局 `SWEBENCH_MAX_CONCURRENT_PODS`（Chart 默认 500）约束。 |
| `rollout_parallel` | `0` | Rollout（模型解题）阶段并发实例数（1..500；0=跟随 `max_parallel`）。每个实例独立 rollout Pod/session/轨迹/性能记录；可单独设 `"rollout_parallel": 8` 与 `"max_parallel": 8`（或不同值）。 |
| `eval_timeout_seconds` | `1800` | 单实例测试超时（1..86400） |
| `poll_interval_seconds` | `5` | 轮询服务状态/实例进度间隔（1..60） |
| `eval_request_timeout_seconds` | `30` | 单次调用 swe-bench-service 的 HTTP 超时（3..600） |
| `download_logs` | `true` | 是否实时/最终收集逐实例测试日志到 `raw/logs-live/` 与 `raw/logs/` |

已移除 `environment_class` / `working_dir`：始终使用 `swe-bench-service` 的 K8s Pod；不再支持 `docker` 或 `local` 执行环境。K8s rollout Pod 使用实例镜像和 `/testbed` 工作目录。

## 3. 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `AG_SERVED_URL` | 是 | **真实模型入口**（OpenAI 兼容，如 `https://model-gateway/v1` 或 `https://model-gateway`）；Runner 内置性能代理会去掉上游基址末尾的 `/v1` 再做转发，两种写法都兼容。不再需要单独的 perf-proxy 部署/地址 |
| `AG_SERVED_MODEL_NAME` | 是 | 模型名，例如 `deepseek-v4-flash` |
| `AG_MODEL_PATH` | 是 | 本地 tokenizer 或模型目录；Runner 内置代理在 `include_usage=false`/usage 缺失时用它做 token 计数（需要有 `tokenizer.json` 或指向该文件） |
| `ENDPOINT_API_KEY` | 否 secret | 上游模型网关 Authorization；litellm 发给内置代理，代理原样转发到上游，不写日志/轨迹 |
| `AG_SWE_BENCH_SERVICE_URL` | 管理员维护默认 | **用户无需填写**。Chart 启用 `sweBenchService` 时控制面自动注入 `http://swe-bench-service.<sweBenchService.namespace>.svc:8080`（`sweBenchService.runnerURL` 可覆盖）；也可由管理员配置 `AG_RUNNER_ENV_DEFAULTS_JSON`。runner.yaml 有默认地址兜底；Task/runner 级 env 仍可覆盖 |
| `SWE_BENCH_SERVICE_TOKEN` | 管理员维护 secret | **用户无需填写**。管理员在 Runner namespace 创建 Secret 并用 `POST /api/v1/admin/secrets` 登记 `name=SWE_BENCH_SERVICE_TOKEN`（`namespace=<Runner namespace>`、`secret_name`/`key`，平台不接收/不保存值）；提交时平台自动绑定，用户在 `task.secrets` 的显式值仍可覆盖。管理员漏登记时提交报 `SECRET_REQUIRED` |

不再需要 `SWE_BENCH_PERF_PROXY_TOKEN` / `SWE_BENCH_PERF_SUMMARY_URL`（内置代理只监听回环、无独立鉴权；trace/汇总只在本 Runner 内读取）。模型请求带内部关联头 `X-Swe-Task-Id`/`X-Swe-Attempt-No`/`X-Swe-Runner-Seq`/`X-Swe-Instance-Id`/`X-Swe-Agent-Run-Id`，内置代理消费后不转发给上游。评测使用幂等 `evaluation_id = <task_id>:<attempt_no>:<runner_seq>`；rollout Pod 以 `rollout_id = <task_id>:<attempt_no>:<runner_seq>:<instance_id>` 创建。Runner 取消/失败/完成时会删除 rollout Pod 并取消未完成评测。

普通用户创建 Task 时不需要感知/填写这两个值；这是管理员一次性维护的部署配置。若管理员漏登记 token 凭据引用，提交阶段会明确报 `SECRET_REQUIRED`（不会等 deploy/precheck 跑完才失败）。

## 4. 产物与进度

全部写入同一个 `AG_OUTPUT_DIR`：

- `result.json`（Argus schema 2.0；`runner.name=swe-bench`，版本 `0.5.6`；`workload.perf_proxy=embedded`）
  - `workload`：rollout 实例统计、`evaluation_id`、`total_instances`、`resolved_instances`、`completed_instances`、`infra_failure_instances`、`empty_patch_instances` 等
  - `metrics`：LLM 性能（`llm_ttft*`、`llm_tpot`、`llm_e2e`、`llm_decode`、`llm_output_tps`、`llm_inter_chunk_avg`、`llm_requests`、`llm_errors`、`llm_error_rate`、`llm_*_tokens`）与质量（`resolved_rate`、`completed_rate`、`infra_failure_rate`、`empty_patch_rate`、`instance_duration`、`queue_wait`）
- `result.html`：自包含报告（无 JS/CDN/外部字体）：解题实例、SWE-bench 质量评测 KPI 与逐实例结果、LLM 性能分位表、逐请求明细、运行信息
- `predictions.jsonl`、`raw/agent/*.traj.json`
- `raw/perf-proxy/requests.jsonl`（内置代理逐请求原始 trace）、`raw/llm-summary.json`、`raw/llm-requests.jsonl`
- 评测产物：`raw/results.json`（官方风格聚合报告）、`raw/instances.jsonl`（逐实例状态/结果/attempts/耗时）、`raw/logs/<instance>.log`（最终测试日志）、`raw/logs-live/<instance>.try-<attempt>.log`（实时流日志，按实例与 attempt 隔离）、`logs/runner.log`
- 进度：Runner stdout/`logs/runner.log` 会输出 `评测进度 <instance>: pending -> running -> terminal attempts=N outcome=...`；实时流中的测试输出去掉前缀后打印为 `评测日志 [<instance>] <line>`（每实例最多转发 200 行，完整日志在 `raw/logs-live/`）

注：服务只导出实例测试日志与结构化报告；不会把测试容器内任意其他文件系统改动复制出来。评测容器仍是不可信负载，无 SA token。

并发说明（v0.5.6 起）：**Rollout 与评测都按实例并发。** Rollout 阶段由 `rollout_parallel` 控制线程池并发（0=跟随 `max_parallel`；默认 `max_parallel=4` 即 4 个实例同时解题）；每个实例使用独立 `rollout_id`/rollout Pod、独立 mini-swe-agent model/env/agent 与轨迹文件，性能代理按 `X-Swe-Instance-Id` 隔离记录，预测/失败按输入顺序汇总，单实例异常不中断其他实例。Rollout 全部完成后，同一 Runner 将 predictions 提交给 service 评测，评测并发由 `max_parallel` 控制（默认 4，同样一次 tick 创建 4 个独立实例 Job）。官方 SWE-bench harness 本身也支持多实例并行（`run_instances(..., max_workers)` 使用线程池，CLI 默认 4）。若多个 Task 同时运行，共享 service 全局 `SWEBENCH_MAX_CONCURRENT_PODS`（Chart 默认 500），且 rollout Pod 数量受节点资源/服务 pod 配额影响。若仍只看到一个实例在跑，请确认输入 `"max_parallel":1`/`"rollout_parallel":1`、任务只有 `limit:1`、或 worker 节点可调度资源不足；真实 K8s 可检查 `argus-swe` namespace 同时存在的 `swe-rollout-*` Pod 数量与调度事件。高并发性能测试可设 `"max_parallel": 64, "rollout_parallel": 64`，上限 500。

超时说明：平台 Runner 默认超时已调整为 **7 天**（`AG_RUNNER_TIMEOUT` / Chart `config.taskTimeout`，默认 `168h`），配置上限 **30 天**（`AG_RUNNER_TIMEOUT_MAX` / `config.taskTimeoutMax`，默认 `720h`）；可在 Manifest 的 `runners[].timeout_seconds` 显式覆盖（1..2592000 秒）。500 实例批量任务建议同时设置合理 `rollout_parallel`/`max_parallel` 或拆批，以控制总耗时和资源占用。

## 5. 日志流与并发隔离（swe-bench-service）

- `GET /v1/evaluations/{evaluation_id}/instances/{instance_id}/logs/stream?follow=true&attempt=N`（Bearer 鉴权）返回 `application/x-ndjson` 事件流：`{"type":"meta",...}` → 增量 `{"type":"log","text":...}` → `{"type":"heartbeat"}` → `{"type":"done","outcome":...}`。
- 每个流只读取 `(evaluation_id, instance_id)` 对应的当前/指定 attempt 的 K8s Job Pod 日志（或该 attempt 的最终持久化日志）；每个流有独立的 offset/缓冲，不共享全局日志缓冲。
- 多个实例并行或同一实例重试时不会串流：事件带 `attempt`；指定 `attempt` 的旧流在新 attempt 开始后以 `reason=attempt_changed` 结束；Runner 为每个 attempt 写独立 `try-<attempt>.log` 文件。
- 多个 evaluation 同时运行时也隔离：状态键为 `(evaluation_id, instance_id)`，Job/Pod 名称与标签都含 evaluation/instance/attempt 哈希；流只按路径中的 evaluation_id + instance_id + attempt 定位。
- 最终 `raw/logs/<instance>.log` 仍由 `GET /v1/evaluations/{id}/instances/{iid}/logs` 在终态下载；旧客户端/报告不受影响。

## 6. 本地验证

### 6.1 宿主端到端（内嵌代理 + 评测 stub）

需要宿主 Python 有 `mini-swe-agent==2.4.6`、`fastapi`、`uvicorn`、`httpx`、`tokenizers`、`datasets`，并准备本地 tokenizer：

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench/tests/test_runner.py -v
```

启动 mock OpenAI SSE 模型（无 usage）+ `tests/stub_service.py`（内存 service：rollout-session 创建/exec/删除、评测进度和 NDJSON 日志流）；Runner 子进程使用真实内置性能代理（真实 tokenizer 回退）和远端环境；断言 rollout/评测/实时日志/proxy trace/result.html 齐全。

### 6.2 容器化端到端

`tests/container_e2e.py` 启动 mock LLM 容器、stub swe-bench-service 容器和真实 `swe-bench:local` 容器（内置性能代理）；Runner 通过 stub service 创建/exec rollout Pod 并在最后评测，全程无单独 perf-proxy 容器、无 Docker-in-Runner：

```bash
SWE_BENCH_TEST_TOKENIZER=/path/to/tokenizer_or_model_dir \
  python runners/swe-bench/tests/container_e2e.py \
  --tokenizer "$SWE_BENCH_TEST_TOKENIZER" \
  --output-dir output/swe-bench-container-e2e
```

若镜像未构建，加 `--build`，可配合 `--base-image`/`--pip-index-url` 使用本地缓存基础镜像/内网 PyPI。

### 6.3 真实 K8s + 真实模型验证

在本地 kind 集群部署真实 `swe-bench-service`（worker namespace + RBAC pods/exec），Runner 容器以 `AG_SERVED_URL=<真实模型网关>/v1` 运行、内置代理直连上游；用真实模型（如 `deepseek-v4-flash`）跑合成 SWE-bench-schema 任务验证：真实 Pod/exec、真实 service 评测、实时进度/日志流、内嵌代理 `llm_*` 指标。合成任务仅验证链路，不代表真实 Verified 500 题分数。

## 7. 构建镜像

Runner 镜像把共享的 `tools/swe-bench-perf-proxy/perf_proxy` 包打入 `/runner/perf_proxy`，因此**构建上下文是仓库根目录**（不是 `runners/swe-bench`）：

```bash
docker build -f runners/swe-bench/build/Dockerfile \
  -t ghcr.io/ucm-system/argus-runner-swe-bench:0.5.6 .
```

镜像内包含 `mini-swe-agent==2.4.6`、`fastapi`/`uvicorn`、`perf_proxy`、`embedded_proxy.py`、`streaming_model.py`、`evaluation.py`、`service_env.py`、`report.py` 与内置 `data/swe-bench-verified.parquet`。`runner.yaml.version`/镜像 tag 为 `0.5.6`。离线镜像清单见 [`tools/swe-bench-service/deploy/images/README.md`](../../tools/swe-bench-service/deploy/images/README.md)。

## 8. 重要限制

- K8s rollout 与评测都依赖 `swe-bench-service` 和 Kubernetes worker：服务需具备 worker namespace 内 `pods` create/get/list/delete 与 `pods/exec` create/get 权限（chart 0.18.2+ 已包含）；Runner 无 K8s 凭据、无 Docker。
- 本次本地验证使用 stub 服务模拟 Pod exec 与评测，另在本地 kind 集群用真实 service + 真实模型跑过合成任务；未在真实内网 K8s/真实 SWE-bench Verified 500 题上验收；真实 500 个实例镜像（约 621 GiB 压缩体积）需单独同步到内网。
- 500 个实例镜像不内置；默认 `image_prefix`/service 默认前缀为 `registry.example.internal/`。
- rollout Pod 在 Runner 异常崩溃时可能遗留；正常完成/失败/取消会 DELETE 清理，swe-bench-service 0.19.5+ 也会按 stale TTL 自动 GC 并做启动补偿清理（见 #425）。
