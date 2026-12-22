# Argus v0.19.7

主题：**修复 #431：swe-bench-service 并发 rollout 后 K8s Python client 共享状态导致的 `Handshake status 200 OK` / ConfigMap 创建失败 / rollout Pod DELETE 400 / GC 持续失败。**

## 镜像

- 平台/Chart **0.19.7**；`swe-bench-service:0.19.7`；Runner `swe-bench` **0.5.7**（`ghcr.io/ucm-system/argus-runner-swe-bench:0.5.7`，行为同 0.5.6，仅版本同步）。
- 完整镜像清单以 GitHub Release v0.19.7 的「镜像清单」段为准，digest 不手改。

## 根因

- `KubernetesJobBackend` 在进程内缓存并共享同一组 `CoreV1Api` / `BatchV1Api`（及底层 ApiClient 连接池）。
- v0.19.6 起 rollout 真正并发：多个实例同时通过 FastAPI 线程池调用 `pods/exec` websocket stream；与此同时 reconciler/其他请求线程在同一共享 client 上执行 ConfigMap create、Pod list/delete 等 REST 调用。
- kubernetes Python client 的 websocket/stream 状态与 ApiClient 不适合这样跨线程共享；出现 `(0) Reason: Handshake status 200 OK ...`，进而：
  - 评测 ConfigMap 创建失败 → `job_create_failed` → `infra_failure`；
  - `DELETE /v1/rollout-sessions/{id}` 返回 400 `ROLLOUT_DELETE_FAILED`；
  - `reap_stale()` 列出 rollout Pod 失败，GC 无法回收；
  - 只有重启 service（重建 client）后恢复。

## 修复

- `tools/swe-bench-service/swebench_service/k8s_executor.py`：
  - `KubernetesJobBackend` 改为 `threading.local()` 每线程独立 `CoreV1Api`/`BatchV1Api`（各自独立 ApiClient）；配置加载只在 `_init_lock` 下执行一次。
  - `exec_rollout_command` 的 `finally` 中丢弃当前线程的 client（`_discard_local_apis()`），避免 websocket 状态污染该线程后续 REST 调用；并发 exec 线程之间不再共享任何 K8s client。
  - ConfigMap upsert、Job create、Job/Pod 读取、日志读取、托管 Job/rollout Pod 列出、rollout Pod 创建/读取/删除等异常路径也会丢弃当前线程 client，下次调用自动重建，避免一次错误后持续坏连接。
- 新增单测 `KubernetesClientIsolationTests.test_api_clients_are_thread_local_and_reset_after_websocket_exec`：4 个线程各自拿到不同的 CoreV1Api/BatchV1Api；同线程复用同一对；`_discard_local_apis()` 后强制创建新 client。service 单测 31 tests OK（2 skipped）。
- 保留 v0.19.5 #425 rollout GC、#419 readiness 修复与 v0.19.6 的 rollout 并发/7 天超时。

## 验证

- service：31 tests OK（2 skipped；新增线程本地 K8s client 回归）
- Runner：`test_runner.py` 2 OK（含 rollout_parallel=3 host E2E）、`test_parallel_defaults.py` 3 OK、`test_report.py` 2 OK、`test_streaming_model.py` 1 OK；proxy 16 OK；embedded proxy 2 OK；evaluation retry 1 OK
- Go：相关包测试通过（本版无 Go 行为变化）；CI 全量
- runnerlint 13；image tag 0.5.7；Helm lint/render；`git diff --check`
- 真实内网 K8s 尚未复测：上线后用 4 并发 rollout（如 `t-20261222-Z3ZG` 同类任务）验证：有 patch 的实例评测全部成功、无 `job_create_failed`/`Handshake status 200 OK`、DELETE rollout 返回 200、`reap_stale` 不再报错。

## 升级注意

- 先升级 `swe-bench-service` 到 **0.19.7**，再升级 Runner 到 **0.5.7**；Chart 升级到 `0.19.7`。
- 无需数据库迁移；管理员默认 env/token、并发默认值 500/500、7 天默认/30 天上限超时、rollout_parallel 语义保持不变。
- 该问题只在 service 进程内客户端状态，重启 service 可临时绕过；升级 0.19.7 后不再需要重启规避。
- 若仍有 `Handshake status 200 OK`，请采集 service Pod 日志/任务 ID 与实例记录，确认是否仍有其他跨线程共享 client 的调用路径。

