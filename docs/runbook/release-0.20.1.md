# Argus v0.20.1

主题：**修复 #441：`swe-bench-service` liveness 反复超时重启（`logs/stream` 在事件循环上同步连 SQLite，state 库在 NFS 上卡进 `nfs_iocounter_wait`）；同时支持可选的 PostgreSQL state（`SWEBENCH_DATABASE_URL`，生产推荐）。**

## 镜像

- 平台/Chart **0.20.1**；`swe-bench-service:0.20.1`；Runner 版本与 0.20.0 相同（`swe-bench` 0.5.7）。
- 完整镜像清单以 GitHub Release v0.20.1 的「镜像清单」段为准，digest 不手改。

## 根因

两条叠加（#441）：

1. `GET /v1/evaluations/{id}/instances/{inst}/logs/stream` 在 async 路由入口同步调用 `core.validate_log_stream_target()` → `store.get_evaluation/get_instance` → `sqlite3.connect()`，直接跑在 uvicorn 事件循环线程上；#419 只把生成器内部的状态查询/日志读取移进 `log_executor`，漏掉了这一行前置校验。
2. `SWEBENCH_DATA_DIR` 里的 `state.sqlite3` 放在 NFS（`swe-bench-state` PVC）上，每个 `Store` 方法都新建连接；NFS 上一次 open 就可能卡进 `nfs_iocounter_wait`（`D` 状态，不受 SQLite `busy_timeout` 约束），事件循环被拖住后连不碰 IO 的 `/healthz` 也超时，kubelet 最终 SIGKILL 整个服务。

## 修复

- **事件循环零 SQLite**（`tools/swe-bench-service/swebench_service/app.py`）：`stream_logs` 的 `validate_log_stream_target` 改为 `await asyncio.to_thread(...)`；其余 async 路由复核（`healthz` 无 IO，`readyz` 已在独立线程池，其它路由均为 FastAPI sync `def`）。
- **SQLite 长期连接复用**（`swebench_service/store.py`）：`Store` 维护最多 16 条空闲连接池，按调用方 `timeout` 重置 `busy_timeout`；正常归还的连接不再每次 `sqlite3.connect()`，异常/损坏连接丢弃。`Store.close()` 释放池内连接。
- **NFS 状态盘告警**（`swebench_service/health.py` + `app.py`）：通过 `/proc/mounts` 探测 `SWEBENCH_DATA_DIR` 文件系统；NFS/网络存储时启动日志打 WARNING，并在 `/readyz` 返回 `state_filesystem` 与 `warnings`。
- **liveness 独立线程/端口**（`swebench_service/health.py` + `app.py`）：新增 `LivenessServer`（stdlib `ThreadingHTTPServer`），监听 `SWEBENCH_HEALTH_PORT`（默认 8081），独立线程处理 `GET /healthz`，不经过 event loop、不碰 SQLite/NFS；主端口 8080 的 `/healthz` 保留兼容。`Settings` 校验禁止健康端口与主端口 8080 冲突（0 表示禁用独立端口）。
- **Chart / manifest / 文档**：Chart 与 `tools/swe-bench-service/deploy/deployment.yaml` 增加 `health` 8081 端口，liveness 探针改指向 `health`；ConfigMap 增加 `SWEBENCH_HEALTH_PORT: "8081"`；values/README/pvc 示例明确 `state.existingClaim` 必须是低延迟本地盘或 RWO 块存储，不要用 NFS。
- **PostgreSQL state（可选，生产推荐）**：`Store` 同时支持 SQLite（默认）与 PostgreSQL（`SWEBENCH_DATABASE_URL`，psycopg2，启动时幂等建表/索引，连接池最多 16 条空闲连接）；`/readyz` 增加 `database` 字段（`sqlite`/`postgresql`），NFS 告警在 PG 模式下只提示日志/报告 IO。Chart 新增 `sweBenchService.database.existingSecret`/`key`，将 Secret 注入 `SWEBENCH_DATABASE_URL`；`networkPolicy.enabled=true` 且配置 PG Secret 时自动放行 `networkPolicy.databasePort`（默认 5432）/`databaseCIDR`。Docker 镜像 requirements 增加 `psycopg2-binary==2.9.9`。

## 验证

- service 单测：默认 44 tests OK（4 skipped，含 2 个真实数据集 skip 与 2 个 PG 集成 skip）；设置 `SWEBENCH_TEST_DATABASE_URL` 指向真实 PostgreSQL 后 44 tests OK（2 skipped）。新增/扩展回归：并发 `logs/stream` 校验不在事件循环线程且 `/healthz` 延迟保持毫秒级；Store 顺序操作复用连接池；PostgreSQL placeholder 翻译、fake 驱动 roundtrip、真实 PG 并发读写与 `/v1` 完整评测生命周期/报告/日志流（postgres:16 容器实测）；独立 liveness 端口；NFS 文件系统探测与 `/readyz` 告警/后端字段；Chart/manifest 探针与 PG Secret 端口。
- 真实 PG 环境装配：`SWEBENCH_DATABASE_URL` 经 `create_app_from_env()` 启动后 `/readyz` 返回 `database: postgresql`、`instances: 500`，自动建出 `evaluations`/`instances` 表与索引。
- Helm lint（`values-production.example.yaml`）0 failed；`helm template` 启用 `sweBenchService` 渲染出 `health` 8081 / `livenessProbe port: health` / `SWEBENCH_HEALTH_PORT: "8081"` / `swe-bench-service:0.20.1`；配置 `database.existingSecret` 时渲染 `SWEBENCH_DATABASE_URL` secretKeyRef 与 PG 5432 出口。
- `scripts/check-runner-image-tag.sh` 全部 OK（Runner 版本无变化）。

## 升级注意

- 升级 Chart 到 **0.20.1**，使用 `swe-bench-service:0.20.1`；Runner 无需升级。
- **state PVC 必须是低延迟本地盘或 RWO 块存储**（local-path / Ceph RBD / 云盘），不要用 NFS。已有 NFS state 的部署请先停服务把 `state.sqlite3`（及 `logs/`、`reports/`）迁移到新 PVC；升级后可用 `kubectl -n argus-swe get pod -l app.kubernetes.io/name=swe-bench-service` 与 service 日志确认没有 `network filesystem ... nfs` 告警、`/readyz` 不再带 `warnings`。
- 自定义 manifest 若仍把 liveness 指向 8080 端口，功能兼容但仍依赖事件循环；建议同步改为 `health` 8081（或通过 `SWEBENCH_HEALTH_PORT` 自定义端口并同步探针）。
- 主端口 8080 的 `/healthz`、`/readyz`、`/metrics` 与全部 `/v1` API 行为不变；`/readyz` 新增 `database`（`sqlite`/`postgresql`）与可选字段 `state_filesystem`（非网络存储也可能返回）、`warnings`（仅网络存储）。
- PostgreSQL 模式（推荐生产）：在 `argus-swe` 创建 Secret `swe-bench-service-db`（键 `dsn`，值为 `postgres://...`），设置 `sweBenchService.database.existingSecret`（可配 `database.key`），请使用独立 database/schema；state PVC 仍用于 `logs/`、`reports/`（建议本地盘/块存储）。不配置则继续 SQLite（state PVC 必须本地盘/RWO 块存储）。真实 PostgreSQL roundtrip 已在本地 postgres:16 容器验证（Store 并发读写 + `/v1` 评测创建/完成/报告/日志流）；上线后仍建议用实际 DSN 做一次 `POST /v1/evaluations` + 查询回归。
- 真实内网 K8s 复测待做：升级后并发 4 个 `logs/stream`，`/healthz` p99 应保持毫秒级、Pod `restartCount` 不再增长；建议直接迁移 `swe-bench-state` 或启用 PostgreSQL state。
