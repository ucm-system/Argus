# Argus v0.19.4

主题：**修复 #423 真实 K8s ConfigMap RBAC 403；重新修复 #419 探针超时（SQLite WAL PRAGMA 锁 + 探针/日志流隔离）。**

## 镜像

- 平台/Chart **0.19.4**；`swe-bench-service:0.19.4`；Runner `swe-bench` **0.5.4**（`argus-runner-swe-bench:0.5.4`，行为同 0.5.3，仅版本同步）。
- 完整镜像清单以 GitHub Release v0.19.4 的「镜像清单」段为准，digest 不手改。

## 修复内容

### #423 `swe-bench-workload-manager` Role 缺 `configmaps list`
- `deploy/charts/argus/templates/swe-bench-service.yaml`：Role 的 `configmaps` verbs 改为 `["create", "get", "list", "update", "delete"]`；真实 K8s 上创建评测 ConfigMap 不再因 `cannot list configmaps` 403 导致 `job_create_failed` / `infra_failure`。
- 新增 service 单测 `test_swe_bench_service_role_grants_configmap_list`：读取 Chart 模板，断言 configmaps 规则同时包含 create/get/list/update/delete。

### #419 reopen：真实 K8s 上 `/healthz`、`/readyz` 仍 context deadline exceeded
- **根因**：`Store._connect()` 每次打开 SQLite 连接都执行 `PRAGMA journal_mode=WAL`。该 PRAGMA 需要锁，在 reconciler 后台 `tick()` 持有写事务时会等待（`sqlite3.connect(timeout=30)`），而 0.19.1–0.19.3 的 `/readyz` 以及 async 日志流每轮 `store.get_*` 都在 uvicorn event loop 上同步调用 Store；event loop 一被卡住，`/healthz` 与 `/readyz` 均无法响应，K8s 5s 探针就 `context deadline exceeded`。异步路由本身不阻塞，但 SQLite 调用仍阻塞了事件循环。
- **Store 修复**：`Store.__init__` 一次性执行 `PRAGMA journal_mode=WAL`；`_connect(timeout=...)` 只设置 `busy_timeout` 和 `synchronous=NORMAL`，不再每连接改 journal mode。`list_evaluations(timeout=...)` 支持为就绪检查使用更短 busy timeout。
- **探针隔离**：`/readyz` 改在**独立 2 线程 ready_executor**执行 SQLite 检查，SQLite busy timeout 1s + `asyncio.wait_for(..., 3s)` 有界等待；超时返回 503（HTTP 快速响应，不再拖到 K8s probe timeout）。`/healthz` 仍纯异步、不访问数据库。
- **日志流彻底 offload**：`stream_instance_logs_async` 的状态快照（`get_evaluation`/`get_instance`）、日志读取（running 的 K8s `read_logs` 以及 terminal/log_path 文件读取）全部通过专用 log_executor / `asyncio.to_thread` 执行；event loop 不再直接调用 SQLite、K8s API 或读文件。
- **资源默认值**：Chart `sweBenchService.resources` 默认 requests 提升到 `500m CPU / 512Mi`，limits 提升到 `2 CPU / 2Gi`，降低并发日志流/探针的 CPU 节流风险；可按集群容量覆盖。探针 `timeoutSeconds: 5`、`failureThreshold: 6` 保留。
- **回归测试**：
  - `test_ready_read_succeeds_while_another_connection_holds_write_lock`：另一个连接持有 `BEGIN IMMEDIATE` 写锁时，`Store.list_evaluations(timeout=0.2)` 仍快速返回。
  - `AppApiTests.test_readyz_remains_responsive_under_database_writer_lock`：writer 锁存在时 `/readyz` 与 `/healthz` 仍在 1.5s 内返回 200。
  - 既有 `AsyncLogStreamTests.test_async_log_streams_do_not_block_event_loop`：慢日志读取并发时事件循环 heartbeat 持续运行。
- Runner 在服务临时不可用时的宽限重试（#419，0.19.1 已加）保持不变；本次不再依赖 Runner 重试掩盖服务自身探针超时。

### 高并发默认值调整（用户要求）
- 默认 **Runner `max_parallel=4` 保持不变**；service 每 tick 按 `running < max_parallel` 循环创建独立实例 Job，默认会真实同时创建 4 个 Job（不是串行）。新增 `test_default_max_parallel_omitted_starts_four_concurrent_jobs`：payload 不传 `max_parallel` 时使用默认 4，一次 tick 同时创建 4 个不同 job_name 的实例 Job。
- `SWEBENCH_MAX_PARALLEL_LIMIT` / Chart `sweBenchService.maxParallelLimit`：32 → **500**（service config.py 默认值、Chart values、standalone configmap 同步）；Runner 参数校验 `max_parallel` 上限 128 → **500**，并新增 `test_parallel_defaults.py` 验证默认 4、最大 500、501/0 拒绝。
- 全局 `SWEBENCH_MAX_CONCURRENT_PODS` / Chart `sweBenchService.maxConcurrentPods`：8 → **500**；所有并发评测共享该上限，默认足够 500 个实例 Pod 同时运行（受集群节点/CPU/内存/存储配额约束）。
- 诊断提示：若真实 K8s 中仍只看到一个实例在跑，先区分阶段——**Rollout（模型解题）在单 Runner 内按实例串行**，评测阶段才并行；评测阶段默认 4 会同时创建 4 个 Job，请检查输入是否显式 `"max_parallel":1`、`limit:1`、service 全局 Pod 配额是否被旧任务占用、以及实例 Pod 是否因 worker requests（500m/1Gi，临时存储 5Gi）处于 Pending。0.19.3 之前全局上限 8/32 会限制多任务并发，0.19.4 已放开到 500。

## 验证

- 服务单测：26 tests OK（2 个真实数据集测试 skipped；新增 RBAC、Store writer lock、readyz 锁内响应 3 个回归）。
- 服务单测：27 tests OK（2 skipped，新增默认 4 并发 Job 回归/并行队列测试/RBAC/readyz/Store 锁）；Runner `test_parallel_defaults.py` 2 tests OK；Runner host E2E / streaming_model / embedded proxy / evaluation retry 通过；runnerlint 13；image tag 0.5.4；Helm lint/render（含启用 sweBenchService 验证 Role verbs、resources 与 `SWEBENCH_MAX_CONCURRENT_PODS=500`/`SWEBENCH_MAX_PARALLEL_LIMIT=500`/`SWEBENCH_DEFAULT_MAX_PARALLEL=4`）；`git diff --check`；CI 全量。
- 无数据库 schema 迁移；SQLite WAL 模式不变，只是改成初始化时设置一次。

## 升级注意

- 先升级 `swe-bench-service` 到 **0.19.4**（含 #423 RBAC 与 #419 SQLite/探针修复），再升级 Runner 到 **0.5.4**（仅版本同步，行为同 0.5.3）；Chart 版本 `0.19.4`。
- 若此前对 Role 做过手工 hotfix（kubectl 添加 list），Helm 升级会以 chart 模板为准恢复为包含 `create/get/list/update/delete` 的规则（幂等）。
- 管理员默认 env/token 配置（v0.19.3 起的 `AG_RUNNER_ENV_DEFAULTS_JSON` + `SWE_BENCH_SERVICE_TOKEN` 默认凭据登记）保持一致；用户创建 Task 仍无需填写 service URL/token。
- 真实内网上线后建议用单任务（仅 runner input）与多并发任务各验证一次：`/readyz`、`/healthz` 无 timeout；评测 ConfigMap 创建成功、无 `job_create_failed` 403；若仍有异常请采集 service Pod events/日志与任务 ID。
