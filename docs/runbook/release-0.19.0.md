# Argus v0.19.0

主题：**性能代理内嵌进 `swe-bench` Runner，评测进度/测试日志可实时看到并收集，多实例/多评测隔离。**

## 镜像

完整镜像清单由 release.yml 自动生成，见 GitHub Release v0.19.0 的「镜像清单」段，digest 不手改。

- 平台镜像（server、web、mock-llm、swe-bench-service）tag 跟随 `0.19.0`。
- Runner `swe-bench` 升级到 **0.5.0**：`ghcr.io/ucm-system/argus-runner-swe-bench:0.5.0`。
- **不再构建/部署独立的 `swe-bench-perf-proxy` 镜像**；chart 中 `sweBenchPerfProxy` 配置和模板已移除。旧的独立代理资源在升级前可由运维删除。

## 主要变更

### 1. 性能代理归属 Runner

- 新增 `runners/swe-bench/embedded_proxy.py`：在 Runner 进程内以 `127.0.0.1` 随机空闲端口启动 `perf_proxy`（uvicorn 线程）；每个 Runner 只拥有自己的代理实例/trace/汇总，不跨 Runner 共享，也不作为独立 Service 暴露。
- `AG_SERVED_URL` 现在直接指向真实模型网关（OpenAI 兼容入口）；Runner 内部把 litellm `api_base` 指向本机代理，代理转发到 `AG_SERVED_URL`。上游鉴权仍由 `ENDPOINT_API_KEY` 通过 `Authorization` 转发。
- `AG_MODEL_PATH` 同时作为内嵌代理的可选 tokenizer 回退路径（usage 缺失时计数）。
- Runner 镜像构建上下文改为**仓库根目录**，把 `tools/swe-bench-perf-proxy/perf_proxy` 打入 `/runner/perf_proxy`；Runner 依赖增加 `fastapi`/`httpx`/`uvicorn`/`tokenizers`。
- 移除 Runner 环境变量 `SWE_BENCH_PERF_PROXY_TOKEN`、`SWE_BENCH_PERF_SUMMARY_URL`；不再需要单独 perf-proxy 的 upstreamURL/routes/tokenizer PVC/Service。
- `result.json.workload.perf_proxy="embedded"`；原始请求 trace 在 `raw/perf-proxy/requests.jsonl`，汇总在 `raw/llm-summary.json`、逐请求在 `raw/llm-requests.jsonl`。

### 2. 评测进度与日志流

- `swe-bench-service` 新增 `GET /v1/evaluations/{id}/instances/{instance_id}/logs/stream?follow=true&attempt=N`（Bearer 鉴权，`application/x-ndjson`）：
  - 事件：`meta`（evaluation/instance/attempt/state/pod）→ 增量 `log`（`text`、`reset`）→ `heartbeat` → `done`（outcome/failure_reason/reason）；
  - 运行中直接读取对应 K8s Job Pod 日志（非终态也可读）；终态读取该 attempt 的持久化日志；
  - 每个流有独立 offset/缓冲；只按路径中 `(evaluation_id, instance_id)` 当前/指定 attempt 的 job_name 读取 Pod 日志；
  - 指定旧 attempt 重试后流以 `reason=attempt_changed` 结束，不拼接新旧 attempt 日志。
- Runner `evaluation.py` 增加 `stream_logs` 客户端与后台日志消费线程：
  - 轮询时读取 `/instances`，把每个实例 `pending→running→terminal`、attempt、outcome、failure_reason 变化打印到 stdout/`logs/runner.log`；
  - 对每个 running 实例按 `(instance, attempt)` 消费日志流，写 `raw/logs-live/<instance>.try-<attempt>.log`；并向 Runner 日志转发测试输出（每实例最多 200 行）；
  - 评测终态后仍下载最终 `raw/logs/<instance>.log`、`raw/results.json`、`raw/instances.jsonl`，所有 live/final 日志都是 artifacts。
- **并发不串**：同一 evaluation 的不同实例、不同 evaluation、同一实例不同 attempt 均有独立的 job/pod 名称（含 evaluation/instance/attempt 哈希）、独立 Store 行和独立流 offset/文件；并发流互不共享可变日志缓冲。测试覆盖不同实例隔离与 stale attempt 拒绝。
- 注意：服务导出的是实例测试日志与结构化报告；不会复制测试容器内任意其他文件系统改动。测试容器仍无 SA token；Runner 仍不持有 K8s 凭据。

### 3. 版本/文档

- Chart 0.19.0；service 镜像 0.19.0；Runner 0.5.0；不再发布独立的 perf-proxy 镜像。
- 文档更新：Runner README/CHANGELOG、service README API 表、chart README/values/helpers 移除独立代理、镜像清单（2 个交付镜像：service + Runner）与 `release-0.19.0`。

## 验证

- `python -m unittest discover -s tools/swe-bench-service/tests -p 'test_*.py'`：21 tests 通过（2 skipped），含日志流 API 事件/鉴权/404、实例隔离/attempt 隔离测试。
- `SWE_BENCH_TEST_TOKENIZER=... python runners/swe-bench/tests/test_runner.py -v`：通过（内嵌真实 perf proxy + 真实 tokenizer + stub service 实时日志流 + 质量评测）。
- `python tools/swe-bench-perf-proxy/tests/test_proxy.py`：通过。
- 真实本地 kind + 真实 `swe-bench-service` + 真实 `swe-bench` Runner 容器 + 真实模型网关 `deepseek-v4-flash`（非 mock）跑 3 个合成 SWE-bench-schema 任务：真实 K8s Pod/exec、3/3 resolved；Runner stdout 实时打印实例进度与 `评测日志 [iid] ...` 测试输出；`raw/logs-live/*.try-1.log` 与最终 `raw/logs/*.log` 均收集；`raw/perf-proxy/requests.jsonl` 由内嵌代理产生。

## 升级注意

- **先升级 `swe-bench-service` 到 `0.19.0`**（新日志流接口；同时必须 ≥0.18.4 的真实 K8s reconcile 修复），再把 `swe-bench` Runner 升级到 **0.5.0**。
- Helm chart 0.18.4 → 0.19.0；`sweBenchPerfProxy` 值/模板已移除；如果旧 values 里还有 `sweBenchPerfProxy:` 段，Helm 会忽略未知 values 或按 release values 处理，但不再渲染独立代理资源。删除旧 `swe-bench-perf-proxy` Deployment/Service/PVC 前请确认没有其他 Task 直接引用它。
- Runner 输入参数不变（示例仍为 `{"limit":0,"step_limit":50}`），Task 的 runner 名仍为 `swe-bench`。
- Task env：
  - `AG_SERVED_URL` 改为真实模型网关（不再填独立 perf-proxy 地址）；
  - 删除 `SWE_BENCH_PERF_PROXY_TOKEN` / `SWE_BENCH_PERF_SUMMARY_URL`；
  - `AG_MODEL_PATH` 需指向带 `tokenizer.json` 的本地 tokenizer/模型目录（供内嵌代理回退）；
  - `AG_SWE_BENCH_SERVICE_URL` + secret `SWE_BENCH_SERVICE_TOKEN` 仍必填。
- 镜像：同步/推送 `argus-swe-bench-service:0.19.0` 与 `argus-runner-swe-bench:0.5.0`；不再需要 `argus-swe-bench-perf-proxy`。500 个实例镜像与数据不变；Runner 构建上下文改为仓库根目录。
- 数据库无新增迁移。

## 已知限制

- 真实内网 K8s/真实 SWE-bench Verified 500 题尚未验收；本地真实模型验证使用 3 个合成任务与本地 kind 集群。
- 实时日志转发到 Runner 日志每实例最多 200 行（完整内容写入 `raw/logs-live/`）；日志流按轮询拉取 Pod 已有日志并做增量，非 WebSocket。
- rollout Pod 异常崩溃仍可能遗留；正常完成/失败/取消会 DELETE 清理。
