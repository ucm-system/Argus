# CHANGELOG — swe-bench

## 0.5.7

- 配套平台 v0.19.7：Runner 代码无行为变化，版本/镜像 tag 随补丁发布同步。service 修复 #431：`KubernetesJobBackend` 改为线程本地 K8s client（CoreV1Api/BatchV1Api 不跨线程共享），websocket exec 结束后丢弃 client；修复并发 rollout 后 `Handshake status 200 OK` 导致评测 ConfigMap 创建失败与 rollout Pod DELETE/GC 失败。

## 0.5.6

- #429：真正的 rollout 并发。`run_instances` 使用线程池并发运行多个独立实例 rollout session；新增 `rollout_parallel` 参数（1..500；0=跟随 `max_parallel`，默认即 4 并发）；每个实例独立 model/env/agent、rollout Pod/session、轨迹和性能记录；预测/失败按输入顺序汇总，单实例失败不影响其他实例；日志加锁保证并发下逐行完整。Host E2E 新增 3 实例 `rollout_parallel=3` 回归，断言同时至少 2 个在途模型请求（串行只可能 1）。
- `max_parallel` 语义明确为评测阶段并发；`rollout_parallel=0` 时也决定 rollout 并发（向后兼容用户以 `max_parallel:8` 期望 8 并发的用法）；`result.workload` 与报告显示 `rollout_parallel / max_parallel`。
- 平台 Runner 默认超时 4h → **7 天**（168h），最大 24h → **30 天**（720h）；Manifest `runners[].timeout_seconds` 范围 1..2592000，新增 DB migration 0021；Chart `config.taskTimeout/taskTimeoutMax` 环境变量名修正为 `AG_RUNNER_TIMEOUT/AG_RUNNER_TIMEOUT_MAX`。
- 修正 Runner `logs/runner.log` 路径（之前误写到 `logs/logs/runner.log`），并发日志按完整行写入。

## 0.5.5

- #426：`result.html` 主要区块改为独立 `<details>/<summary>`：实例（N）、SWE-bench 质量评测（N 个实例）、LLM API 性能（N 个请求）、逐请求明细（N 条）、负载口径与运行信息、说明；大列表（>20 行）默认折叠，小报告默认展开，KPI 保留顶部；无 JS/CSS 无外部依赖。新增 `test_report.py`（120 实例/130 请求回归）。
- #427：平台在服务端 `result.html` 响应中把相对 `href`（如 `raw/agent/*.traj.json`、`raw/llm-requests.jsonl`）改写为 `/artifact-links/<HMAC 短时 token>` 绝对链接；sandbox iframe 点击可直接打开/下载对应单个产物，无需额外 Bearer。Runner 生成的原始报告仍保持相对链接/自包含。
- 平台 v0.19.5 同时修复 #419 readiness 在 SQLite 短暂 busy 时返回 503（改为 200 + `db=busy` 最佳努力）与 #425残留 rollout Pod GC（TTL + 启动补偿清理）；详见平台 release-0.19.5 runbook。

## 0.5.4

- 配套平台 v0.19.4：Runner 版本/镜像 tag 同步；`max_parallel` 校验上限从 128 提升到 **500**，默认仍为 **4**；高并发评测请显式设置 `max_parallel`。service 侧修复 #423 ConfigMap RBAC `list`、#419 探针/SQLite 锁，并将全局 Pod 上限/并发请求上限默认值提升到 500（见平台 release-0.19.4 runbook）。
- 管理员默认配置 `AG_RUNNER_ENV_DEFAULTS_JSON` 与 token 默认凭据绑定保持不变；用户创建 Task 仍无需填写 service URL/token。

## 0.5.3

- #415 管理员维护默认值：`AG_SWE_BENCH_SERVICE_URL` 不再要求 Task 填写；Chart 启用 `sweBenchService` 时通过控制面 `AG_RUNNER_ENV_DEFAULTS_JSON` 自动注入 `http://swe-bench-service.<sweBenchService.namespace>.svc:8080`（可用 `sweBenchService.runnerURL` 覆盖），runner.yaml 提供默认兜底。Task/runner 级 env 仍可覆盖（运维排障），但普通用户创建 Task 不用填。
- `SWE_BENCH_SERVICE_TOKEN` 仍由管理员在 Runner namespace 准备 Secret 并登记 `name=SWE_BENCH_SERVICE_TOKEN` 的凭据引用；提交时平台自动绑定，用户不传 `task.secrets`/env。管理员未登记时提交阶段仍明确报 `SECRET_REQUIRED`。
- 平台 `AG_RUNNER_ENV_DEFAULTS_JSON` 管理员默认配置对所有 Runner 角色生效，优先级：Task/runner env > 上游 exports > 管理员默认 > runner.yaml env default；新增 Go 回归测试。

## 0.5.2

- 关闭 litellm 的 provider 解析调试横幅：`litellm.suppress_debug_info = True`，Runner 日志不再反复打印 `Provider List: https://docs.litellm.ai/docs/providers`（不影响异常/重试/正常请求）。
- 明确并发评测口径：官方 SWE-bench `run_instances(..., max_workers)` 用线程池并行实例；Runner 将 `max_parallel`（默认 4）传给 service，service 为每个实例创建独立 K8s Job，受 `swe-bench-service` 的 `SWEBENCH_MAX_PARALLEL_LIMIT` 与全局 `SWEBENCH_MAX_CONCURRENT_PODS`（Chart 默认 8）约束。新增 service 并行调度回归测试（`max_parallel=2` 同时起 2 个 Job、完成一个补位第三个）。
- 说明：Rollout（模型解题）阶段仍按 Runner 内实例串行执行；评测阶段默认并行 4。可调 `max_parallel` 与 Chart `sweBenchService.maxConcurrentPods`。

## 0.5.1

- 修复内嵌性能代理对 `AG_SERVED_URL` 末尾 `/v1` 的重复拼接：upstream base 统一规范化，`/v1` 与根地址都兼容（#416）。
- 修复流式请求已收到 `finish_reason`/`[DONE]` 后客户端正常关闭被记为 `client_disconnected` 的问题；`llm_errors`/`llm_error_rate` 只统计真实失败（#418）。
- `AG_SWE_BENCH_SERVICE_URL`、`SWE_BENCH_SERVICE_TOKEN` 在 runner.yaml 声明为必填：缺失/未登记默认凭据在提交时返回 `ENV_MISSING`/`SECRET_REQUIRED`，并给出默认 Chart URL 与凭据登记方式提示（#415）。
- 评测轮询遇到 `swe-bench-service` 临时不可用时继续重试而不是立即失败（默认最多 60~600s，随 eval_timeout_seconds 调整）；服务恢复后记录恢复日志（#419）。

## 0.5.0

- 性能代理改为 **Runner 内嵌**（`embedded_proxy.py` + `perf_proxy` 包，仅监听 `127.0.0.1`）；`AG_SERVED_URL` 直接指向真实模型网关，不再单独部署 `swe-bench-perf-proxy`，移除 `SWE_BENCH_PERF_PROXY_TOKEN`/`SWE_BENCH_PERF_SUMMARY_URL`。
- Runner 镜像构建上下文改为仓库根目录，以打入共享 `perf_proxy` 包；镜像 tag `0.5.0`；`result.json.runner.version=0.5.0`，`workload.perf_proxy=embedded`。
- 评测进度可见：Runner 记录 `pending→running→terminal`、attempt、outcome、failure_reason 变化。
- 测试日志实时收集：消费 service NDJSON 日志流，写入 `raw/logs-live/<instance>.try-<attempt>.log` 并在 Runner 日志转发（每实例前 200 行）。
- 评测参数默认不变；`download_logs=false` 时不同步实时日志；最终日志仍下载到 `raw/logs/`。

## 0.4.0

- Runner 更名为 `swe-bench`（原 `swe-bench`），镜像 `argus-runner-swe-bench:0.4.0`。
- 移除 `environment_class` 与 `working_dir` 参数；始终通过 `swe-bench-service` 在每实例 K8s Pod 中执行 rollout（默认行为，无 Docker/local 分支）。
- `placeholder` 更新为 `{"limit":0,"step_limit":50}`。
- `AG_SWE_BENCH_SERVICE_URL` / `SWE_BENCH_SERVICE_TOKEN` 始终必填；`evaluate=false` 仍走 service 做 rollout。
- 修复 `result.json` 的 `runner.version` 与 `runner.yaml.version` 同步。

## 0.3.0

- rollout 改用 `swe-bench-service` 的 `/v1/rollout-sessions` API 与 K8s Pod exec，移除 Docker 依赖；新增 `service_env.py`、服务 rollout API/RBAC `pods/exec`。

## 0.2.0

- 合并原 `swe-bench-eval`：默认 `evaluate=true`；同一 `result.json`/`result.html` 输出 LLM 性能与 SWE-bench 质量指标；新增质量评测参数/env。

## 0.1.0

- 首个 rollout Runner：mini-swe-agent 2.4.6 解题，经 perf proxy 记录性能，产出 predictions/result/result.html。
