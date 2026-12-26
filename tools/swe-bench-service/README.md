# swe-bench-service（PoC）

独立 SWE-bench 评测执行服务。它持有 Kubernetes API 凭据，按实例创建 Job/Pod、把补丁与测试脚本放进实例 Pod、读取日志并用上游 SWE-bench parser 判分。Argus 侧只通过单一 `swe-bench` Runner（内嵌评测阶段）调用它的 HTTP API；Runner 与实例 Pod 都不持有 K8s 凭据。

> 这是可跑通的 PoC，不是生产成品：状态支持 PostgreSQL（`SWEBENCH_DATABASE_URL`，生产推荐）或 SQLite（默认，需本地盘/RWO 块存储，单副本）；bundle 用每实例 ConfigMap（≤900000 字节），暂不支持结构化的多副本选主、对象存储 bundle、Harbor 凭据注入或自动镜像同步。设计背景见 [`docs/research/swe-bench-service-design.md`](../../docs/research/swe-bench-service-design.md)。
>
> **能力边界：** 服务负责 K8s 上的 rollout Pod exec 与评测 Job 调度/判分，不记录 LLM API 的 TTFT/TPOT。解题阶段的 LLM 请求性能观测由 `swe-bench` Runner **内嵌的性能代理**完成（仅监听 Runner 回环，不单独部署）；设计与 EvalScope/ClawPerf 复用判断见 [`docs/research/swe-bench-llm-perf-proxy.md`](../../docs/research/swe-bench-llm-perf-proxy.md)。

## 1. 运行前置

1. 服务与 Agent Runner 镜像默认已内置固定版本的新版 SWE-bench Verified parquet（500 例、约 6.3 MB；需要含 `image`、`eval_script`、`log_parser`、`eval_type`）。仅当需要覆盖时才自行准备同 schema 的 parquet：

   ```bash
   export HF_ENDPOINT=https://hf-mirror.com
   huggingface-cli download SWE-bench/SWE-bench_Verified \
     --repo-type dataset --revision 78f471bf655a3137b2e8a75af1501690ec009ec3 \
     --include 'data/test-00000-of-00001.parquet' --local-dir ./swe-dataset
   # 或直接下载 https://hf-mirror.com/datasets/SWE-bench/SWE-bench_Verified/resolve/<revision>/data/test-00000-of-00001.parquet
   ```

   2026-12-21 验证的大小/指纹：6,304,616 字节，sha256 `030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25`。旧 `princeton-nlp/SWE-bench_Verified` 快照没有 `image`/`eval_script` 字段，本服务会拒绝它。

   **纯离线环境需要的完整镜像清单**（500 个 Verified 实例 + 服务/Runner 交付镜像 + 可选构建基础镜像）见 [`deploy/images/README.md`](deploy/images/README.md)：可直接用 [`verified-images.source.txt`](deploy/images/verified-images.source.txt) / [`verified-images.target.txt`](deploy/images/verified-images.target.txt) 批量同步到内网 Harbor。

2. 把实例镜像放进可达的仓（推荐内网 Harbor），并让服务可访问它：
   - 默认内网镜像前缀是 `registry.example.internal/`：dataset 的 `swebench/<name>:latest` 会变成 `registry.example.internal/swebench/<name>:latest`。也可改用其他 proxy/镜像仓前缀（`SWEBENCH_IMAGE_PREFIX`）。
   - 方案 B：用 `skopeo copy --all docker://docker.1ms.run/swebench/<name>:latest docker://harbor.example.com/swe-bench/swebench/<name>:latest` 或 `crane copy` 导入内网仓（工具/凭据由部署方管理）。
   - 当前只做前缀替换，不解析/改写 dataset 中的 tag；生产如需固定镜像，请在镜像仓侧或 dataset 中钉 digest。

3. 服务需要能创建 Job、Pod、ConfigMap、读取 Pod 日志，并通过 `pods/exec` 在 rollout 实例 Pod 内执行命令（见 [`deploy/rbac.yaml`](deploy/rbac.yaml)）；这些权限均限定在 worker namespace，Runner 本身不持有 K8s 凭据。Worker 镜像的拉取凭据通过 namespace 的 imagePullSecrets 或节点级 mirror 配置提供，**不**注入实例 Pod 环境。

## 2. 本地运行（host 上调用 kind/集群 API）

```bash
export PYTHONPATH="$PWD/tools/swe-bench-service:/path/to/pinned/swe-bench-src"
export SWEBENCH_DATASET_PATH=/path/to/test-00000-of-00001.parquet
export SWEBENCH_SERVICE_TOKEN=dev-token
export SWEBENCH_DATA_DIR=$PWD/.local/swebench-service
# 可选：PostgreSQL state（生产推荐；不设则用 $SWEBENCH_DATA_DIR/state.sqlite3）
# export SWEBENCH_DATABASE_URL=postgres://user:pass@pg:5432/swebench?sslmode=require
export SWEBENCH_NAMESPACE=argus-swe
python -m uvicorn swebench_service.app:create_app_from_env --factory \
  --host 127.0.0.1 --port 18080
```

服务默认读取 `~/.kube/config`（或 `SWEBENCH_KUBECONFIG`）。`swebench` 源码需要固定上游 commit `02e7a74ffd0b707aab73d203fe87bdc7c76afc8e`；容器镜像的 [`Dockerfile`](Dockerfile) 已负责安装/解压该固定源到 `/opt/swebench`。

```bash
curl -s http://127.0.0.1:18080/healthz
curl -s http://127.0.0.1:18080/readyz
curl -s -X POST http://127.0.0.1:18080/v1/evaluations \
  -H "Authorization: Bearer $SWEBENCH_SERVICE_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-1' \
  -d '{"evaluation_id":"demo-1","dataset":{"name":"SWE-bench_Verified","revision":"78f471bf655a3137b2e8a75af1501690ec009ec3","split":"test"},"predictions":[{"instance_id":"astropy__astropy-12907","model_name_or_path":"demo","model_patch":"..."}],"max_parallel":4,"timeout_seconds":1800}'
```

运行单测（不访问 Kubernetes，不需要真实 SWE 镜像）：

```bash
PYTHONPATH=tools/swe-bench-service python -m unittest discover -s tools/swe-bench-service/tests -p 'test_*.py' -v
```

真实 PostgreSQL 集成测试（需指向一次性测试库；不设 `SWEBENCH_TEST_DATABASE_URL` 时自动 skip）：

```bash
SWEBENCH_TEST_DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/swebench_test \
  PYTHONPATH=tools/swe-bench-service python -m unittest discover -s tools/swe-bench-service/tests -p 'test_*.py' -v
```

真实/合成数据集集成测试需安装上游 `swebench`（开发机设置 `PYTHONPATH=<SWE-bench clone>`）。

## 3. 在集群中部署

```bash
# 1) 准备命名空间/权限/默认配置
kubectl apply -f deploy/namespace.yaml -f deploy/rbac.yaml -f deploy/configmap.yaml
kubectl -n argus-swe create secret generic swe-bench-service-secret --from-literal=token="$(openssl rand -hex 24)"
# 可选（生产推荐）：PostgreSQL state，在 argus-swe 建 Secret（键名 dsn），并给独立 database/schema
# kubectl -n argus-swe create secret generic swe-bench-service-db --from-literal=dsn='postgres://user:pass@pg:5432/swebench?sslmode=require'
# 然后在 deployment.yaml 的 env 中启用 SWEBENCH_DATABASE_URL secretKeyRef（模板已注释示例）；不启用则用 SQLite
# 2) 准备 state PVC（示例见 deploy/pvc.example.yaml；默认 SQLite 必须是本地盘/RWO 块存储，不要用 NFS；PG 模式仍放日志/报告）；dataset 已内置镜像，无需 dataset PVC
# 3) 构建/推送服务镜像（或使用 release 构建的 ghcr.io/ucm-system/argus-swe-bench-service:0.20.1）
docker build -t swe-bench-service:0.20.1 tools/swe-bench-service
kubectl -n argus-swe apply -f deploy/deployment.yaml -f deploy/service.yaml
```

`deploy/deployment.yaml` 默认镜像 `ghcr.io/ucm-system/argus-swe-bench-service:0.20.1`，生产改为内网镜像 digest；默认 `replicas: 1` + `Recreate`（SQLite 单写者；PG 模式仍建议单副本，尚无多副本选主）。`deploy/networkpolicy.example.yaml` 是需按目标 CNI 调整的参考策略，默认不放入 kustomization。

### 3.1 作为 Argus chart 可选内置组件

Argus chart 已支持 `sweBenchService.enabled`（默认 `false`）：模板 [`deploy/charts/argus/templates/swe-bench-service.yaml`](../../deploy/charts/argus/templates/swe-bench-service.yaml) 渲染专用 worker namespace（可选 `createNamespace`）、ServiceAccount、namespace 级 Role/RoleBinding、ConfigMap、Deployment、Service，以及可选的默认拒绝 NetworkPolicy。它和上述独立 manifests 功能对应，但由 chart 统一配置镜像、数据集/state PVC、token Secret、`SWEBENCH_*` 参数、worker 资源配置/节点池/RuntimeClass；**不是** `argusd` 进程的一部分，也不复用 `argusd` 的 ServiceAccount。示例与必填项见 [`deploy/charts/argus/README.md`](../../deploy/charts/argus/README.md) §4.1。

注意：

- `sweBenchService.namespace` 必须独立于 Argus release namespace；chart 在 `createNamespace=true` 时创建 Namespace 并加 `helm.sh/resource-policy: keep`，已有 namespace 请设为 `false` 并预创建。
- state PVC 与 API token Secret 由部署方预置；dataset 默认使用镜像内置 parquet，`sweBenchService.dataset.existingClaim` 非空时才挂载自定义数据集 PVC。chart 不创建 PVC、不写明文 token。**state PVC 必须是低延迟本地盘或 RWO 块存储，不要用 NFS**（SQLite 模式）：SQLite state 在 NFS 上会卡进 `nfs_iocounter_wait`（D 状态），拖死请求线程与事件循环（#441）；服务启动时若检测到 `SWEBENCH_DATA_DIR` 位于 NFS/网络文件系统，会在日志打 WARNING 并在 `/readyz` 返回 `state_filesystem` + `warnings`。
- **PostgreSQL state（生产推荐，#441）**：管理员在 worker namespace 预置 Secret（如 `swe-bench-service-db`，键 `dsn`，值为 PostgreSQL DSN），配置 `sweBenchService.database.existingSecret`/`key` 后 chart 注入 `SWEBENCH_DATABASE_URL`；DSN 含口令只走 Secret。服务启动时幂等创建 `evaluations`/`instances` 表与索引，连接池最多保留 16 条空闲连接，`/readyz` 的 `database` 字段显示 `postgresql`。请使用独立 database/schema（避免与其他服务表名冲突）。即使启用 PG，日志/报告仍写 `state.dataDir`（state PVC 保留）；`networkPolicy.enabled=true` 且配置 PG Secret 时，chart 自动放行 `networkPolicy.databasePort`（默认 5432）/`networkPolicy.databaseCIDR`。
- 实例 Pod 的镜像拉取由 kubelet 在 worker 节点执行，离线环境要先把 500 个实例镜像和 2 个交付镜像（service、Runner）同步到内网 Harbor；worker 可用 `worker.nodeSelector` / `worker.tolerations` / `worker.runtimeClass` 与 `worker.ephemeralStorage*` 控制调度/资源。
- 当前服务只记录评测执行；LLM API 的 TTFT/TPOT 由 `swe-bench` Runner 内嵌的性能代理（[`perf_proxy` 源码](../../tools/swe-bench-perf-proxy/README.md)）记录，不单独部署；Runner 将 `AG_SERVED_URL` 指向真实模型网关。
- 使用单一 Runner [`swe-bench`](../../runners/swe-bench/README.md)（mini-swe-agent + perf proxy + 内嵌评测）：在同一 Runner 内先解题产出 `predictions.jsonl`，随后自动调用 `swe-bench-service` 完成官方测试/判分，性能与质量指标写入同一份 `result.json`。

### 内网镜像前缀示例（默认）

```yaml
# configmap.yaml 中
SWEBENCH_IMAGE_PREFIX: "registry.example.internal/"
```

dataset 中的
`swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest`
会被渲染为
`registry.example.internal/swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest`。

这是**字面前缀**：Harbor 侧需要保持 `<prefix>/swebench/<原镜像名>:<tag>` 的仓库路径（proxy cache 或导入时如此建仓）。如果内网仓路径不同，请在同步镜像时重命名到该路径，或直接改 dataset 的 `image` 字段。tag/digest 原样保留，服务不会发起 Docker Hub API 调用。

## 4. 可调参数

### 4.1 环境变量（服务）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SWEBENCH_DATASET_PATH` | `/data/swe-bench-verified.parquet` | dataset parquet 路径（镜像内置；也可挂载自定义数据集覆盖） |
| `SWEBENCH_DATASET_NAME` | `SWE-bench_Verified` | API 必须请求同名数据集 |
| `SWEBENCH_DATASET_REVISION` | `78f471bf…` | API 必须请求同 revision |
| `SWEBENCH_SERVICE_TOKEN` | 无（必填） | Bearer token；空值启动失败 |
| `SWEBENCH_NAMESPACE` | `argus-swe` | 服务与实例 Job/Pod 所在 namespace |
| `SWEBENCH_KUBECONFIG` | 空 | host 运行时的 kubeconfig 路径；集群内留空使用 in-cluster |
| `SWEBENCH_DATA_DIR` | `/var/lib/swebench-service` | SQLite（SQLite 模式）、日志、报告写入目录（需可写；SQLite 模式必须低延迟本地盘/RWO 块存储，不要用 NFS；PG 模式仍放日志/报告） |
| `SWEBENCH_HEALTH_PORT` | `8081` | 独立 liveness `/healthz` 监听端口（独立线程，不经过 event loop/SQLite/NFS；`0`=禁用，仅保留主端口 8080 的 `/healthz`；不能为 8080） |
| `SWEBENCH_DATABASE_URL` | 空 | 可选 PostgreSQL DSN（`postgres://...`/`postgresql://...` 或 libpq 参数串）；设置后使用 PostgreSQL state（生产推荐，需 `psycopg2-binary`，镜像已包含）并自动建表/索引；空 = SQLite `$SWEBENCH_DATA_DIR/state.sqlite3`。请在 PG 中使用独立 database/schema；DSN 只通过 Secret 注入，不写入 ConfigMap/日志 |

### 4.2 镜像与实例 Pod

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SWEBENCH_IMAGE_PREFIX` | `registry.example.internal/` | 字面追加到 dataset `image` 前；空字符串=不改写 |
| `SWEBENCH_IMAGE_PULL_POLICY` | `IfNotPresent` | `Always` / `IfNotPresent` / `Never` |
| `SWEBENCH_IMAGE_PULL_SECRETS` | 空 | 逗号分隔 imagePullSecrets 名称 |
| `SWEBENCH_WORKER_CPU_REQUEST` / `SWEBENCH_WORKER_CPU_LIMIT` | `500m` / `2` | 实例容器 CPU requests/limits |
| `SWEBENCH_WORKER_MEMORY_REQUEST` / `SWEBENCH_WORKER_MEMORY_LIMIT` | `1Gi` / `4Gi` | 实例容器内存 requests/limits |
| `SWEBENCH_WORKER_EPHEMERAL_STORAGE_REQUEST` / `SWEBENCH_WORKER_EPHEMERAL_STORAGE_LIMIT` | `5Gi` / `20Gi` | 实例容器可写层临时存储配额 |
| `SWEBENCH_WORKER_NODE_SELECTOR` | `{}` | JSON 对象，如 `{"kubernetes.io/hostname":"node-a"}` |
| `SWEBENCH_WORKER_TOLERATIONS_JSON` | 空 | JSON 数组，实例 Pod tolerations |
| `SWEBENCH_WORKER_RUNTIME_CLASS` | 空 | 如 `gvisor`/`kata`；需集群已安装 RuntimeClass |
| `SWEBENCH_WORKER_SECCOMP_PROFILE` | `RuntimeDefault` | `RuntimeDefault` / `Unconfined` / `Localhost` |

### 4.3 并发、超时、重试与 GC

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SWEBENCH_MAX_CONCURRENT_PODS` | `500` | 服务全局同时运行的实例 Pod 上限（1..512；高性能集群默认 500，按节点容量/配额调整） |
| `SWEBENCH_DEFAULT_MAX_PARALLEL` | `4` | 请求未给 `max_parallel` 时的值 |
| `SWEBENCH_MAX_PARALLEL_LIMIT` | `500` | 请求 `max_parallel` 的硬上限（1..1024；与全局上限默认都为 500） |
| `SWEBENCH_DEFAULT_TIMEOUT_SECONDS` | `1800` | 请求未给 `timeout_seconds` 时的单实例测试超时 |
| `SWEBENCH_MAX_TIMEOUT_SECONDS` | `7200` | 请求 timeout 硬上限 |
| `SWEBENCH_TIMEOUT_GRACE_SECONDS` | `120` | Job activeDeadline 相对测试超时的收尾缓冲；Pod 内部用 GNU `timeout` 执行测试超时 |
| `SWEBENCH_MAX_INSTANCE_RETRIES` | `1` | 仅对基础设施失败（OOM/Evicted/镜像拉取/调度/Worker 丢失/Job 创建失败）自动重试的次数；补丁应用失败、测试失败不重试 |
| `SWEBENCH_JOB_NOT_FOUND_GRACE_SECONDS` | `30` | running 记录对应 Job 找不到时，等待多久再判为 pod_missing |
| `SWEBENCH_RECONCILE_INTERVAL_SECONDS` | `2` | 后台对账/调度周期 |
| `SWEBENCH_GC_INTERVAL_SECONDS` | `60` | 清理 DB 不再跟踪的托管 Job 的周期 |

### 4.4 限制与开发

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SWEBENCH_BUNDLE_MAX_BYTES` | `900000` | entry.sh+eval.sh+patch.diff 合计 UTF-8 字节上限（ConfigMap 1MiB 上限内） |
| `SWEBENCH_MAX_PATCH_BYTES` | `8388608` | 单条 `model_patch` 上限；超过时请求 400/`PATCH_TOO_LARGE` |
| `SWEBENCH_BACKGROUND_WORKER` | `true` | 是否启动后台对账线程；测试/仅调 API 时可关闭 |
| `SWEBENCH_HARNESS_PATH` | 空 | 开发用：把上游 SWE-bench 源码目录加入 `sys.path`；镜像已安装则无需设置 |

## 5. HTTP API（`/v1`；除 health/metrics 外都要 Bearer token）

| 方法与路径 | 说明 |
|---|---|
| `GET /healthz`、`GET /readyz` | 存活/就绪（就绪检查状态库可达）。主端口 8080 保留 `/healthz` 兼容；Chart 与独立 manifest 的 liveness 探针指向独立线程端口 8081（`SWEBENCH_HEALTH_PORT`，不经过 event loop、不碰 SQLite/NFS，#441）；`/readyz` 附带 `database`（`sqlite`/`postgresql`）与 `state_filesystem`，NFS/网络存储时带 `warnings` |
| `GET /metrics` | Prometheus 文本：`swebench_evaluations_total`、`swebench_instances_total`、`swebench_instances_in_flight`、`swebench_jobs_created_total`、`swebench_jobs_cleaned_total`、`swebench_reconcile_errors_total`、`swebench_service_requests_total` 等 |
| `POST /v1/evaluations` | 创建/幂等返回评测。`Idempotency-Key` 若给出必须等于 body `evaluation_id`。返回 202 及当前视图 |
| `GET /v1/evaluations/{id}` | 阶段、计数、时间戳；`phase ∈ queued/running/succeeded/failed/canceled` |
| `GET /v1/evaluations/{id}/instances` | 实例摘要：`outcome`、`failure_reason`、`attempts`、耗时、`has_log/has_report` |
| `GET /v1/evaluations/{id}/report` | 终态成功后返回官方风格聚合报告；未完成 409 |
| `GET /v1/evaluations/{id}/instances/{instance_id}/logs` | 实例日志文本；不存在 404 |
| `GET /v1/evaluations/{id}/instances/{instance_id}/logs/stream?follow=true&attempt=N` | 实时日志 NDJSON 事件流：`meta`（attempt/state/pod）→ 增量 `log` → `heartbeat` → `done`（outcome/failure_reason/reason）。按 `(evaluation_id, instance_id, attempt)` 隔离，重试时旧 attempt 流以 `attempt_changed` 结束；需 Bearer。异步流的状态查询、日志读取全部在独立 4 线程池中执行、等待用 `asyncio.sleep`；入口的 `validate_log_stream_target` 校验也通过 `asyncio.to_thread` 离到 worker 线程（#441）；`/readyz` 走独立 2 线程探针池 + 3s 有界等待（SQLite busy_timeout 1s）；若检查遇 SQLite 短暂 busy/超时则返回 **200 + `db=busy`**（最佳努力，避免评测写锁期间探针 503 抖动，#419），仅真实故障返回 503；`/healthz` 不依赖数据库。**SQLite WAL 只在 Store 初始化时设置一次**，不再每个连接执行 `PRAGMA journal_mode=WAL`（该 PRAGMA 会与 reconciler 写锁竞争并阻塞 event loop，导致真实 K8s 探针超时；#419）；Store 维护最多 16 条长期 SQLite 连接复用（空闲池，并发超出时临时新建），不再每请求 `sqlite3.connect`，避免 NFS 上反复 open 卡进 `nfs_iocounter_wait`（#441）。Chart 探针超时 5s、failureThreshold 6；并发日志流回归同时断言 `/healthz` 延迟保持毫秒级 |

**残留 rollout Pod GC（#425）**：后台 worker 启动时及每个 GC 周期（`SWEBENCH_GC_INTERVAL_SECONDS`，默认 60s）按标签 `app.kubernetes.io/managed-by=swe-bench-service,swebench.io/role=rollout` 列出 Pod；本进程活跃且最近有操作的 session 保留，超过 stale TTL（`max(1800s, SWEBENCH_MAX_TIMEOUT_SECONDS + 300s)`，默认约 2h5m）的会话/未知 Pod 删除；DELETE 失败/服务重启后也会重试补偿。需 Role 具备 pods list/delete（现有权限已包含）。

**K8s client 并发隔离（#431）**：`KubernetesJobBackend` 不再进程级共享 `CoreV1Api`/`BatchV1Api`；每个服务线程使用自己的 Kubernetes client，`pods/exec` websocket 流结束后（以及 ConfigMap/Job/Pod/日志等 REST 调用出错时）丢弃该线程的 client，下一次调用重建。避免并发 rollout exec 与后续 ConfigMap create / Pod delete / GC list 交错导致 `Handshake status 200 OK`、`job_create_failed`、`ROLLOUT_DELETE_FAILED` 或 `reap_stale` 持续失败。
| `DELETE /v1/evaluations/{id}` | 幂等取消，删除托管 Job/ConfigMap，保留报告/日志文件 |
| `POST /v1/rollout-sessions` | 创建/幂等返回每实例 rollout Pod（`{rollout_id, instance_id, image_prefix?}`）；202，返回 pod_name/phase |
| `GET /v1/rollout-sessions/{id}` | 查询 rollout Pod 状态（pending/running/failed/succeeded） |
| `POST /v1/rollout-sessions/{id}/exec` | 通过 K8s `pods/exec` 在 rollout Pod `/testbed` 执行一条命令（`{command, cwd?, timeout_seconds?}`），返回 stdout/stderr/returncode |
| `DELETE /v1/rollout-sessions/{id}` | 删除 rollout Pod（Runner 在实例完成/失败/取消时调用） |

请求体只接受 `evaluation_id`、`dataset`、`predictions`、`instance_ids`、`max_parallel`、`timeout_seconds`；**不接受用户传入 PodSpec、镜像、command、挂载或 serviceAccount**。服务在创建 Job 前把 ConfigMap（`entry.sh`/`eval.sh`/`patch.diff`）挂到实例 Pod `/swe`，主容器 `/bin/bash /swe/entry.sh` 自己应用补丁并执行 `eval.sh`，不调用 `pods/exec`；受信任服务侧再调用上游 `get_eval_report`/`classify_logs` 判分。

## 6. 已验证的 PoC 结果（2026-12-21）

- 用合成但同 schema 的 Verified dataset + 本地合成镜像在 kind 上走通完整链路：Runner -> HTTP 服务 -> K8s API -> 每实例 Job/Pod（重写成 `harbor.local/poc/swebench/...` 前缀）-> ConfigMap bundle -> 实例执行 -> 服务用**真实上游 parser**判分 -> Runner 产出。
- 3 个实例结果：gold 补丁 `resolved`、错误补丁 `unresolved`、空补丁 `empty_patch`；实例日志含 `K8S_SA_TOKEN_PRESENT=no`；取消一个 running 评测后 `jobs/pods` 为空。
- RBAC 检查：服务 SA 对 `argus-swe` 的 `jobs/pods/pods/log/configmaps` 以及 `pods/exec` 有权限；对 `secrets` 以及其它 namespace 的 Job/Pod 创建均为 `no`。`pods/exec` 只用于 rollout Pod 的工具命令执行，Runner 不直接访问 K8s API。
- 真实 SWE-bench 镜像未在本次 kind PoC 中跑完：公网镜像站匿名拉取仍会被限流；需要内网 Harbor/认证代理后替换 `SWEBENCH_IMAGE_PREFIX` 再做真实 gold 对拍。

## 7. 已知限制

- ConfigMap 单实例 bundle ≤ 900KB；真实大补丁/多模资产应改为服务与实例共享 RWX 卷（或对象存储），不要把这版当生产终态。
- SQLite 单写者、单副本；生产应迁移到外部 PostgreSQL/高可用部署，并增加租约或单活约束。
- 仅支持已验证的文本 SWE-bench 实例（`image_assets` 非空的 Multimodal 实例会明确报错）；
- 评测容器保持 SWE-bench 官方需要的 root/可写根语义，需部署在专用 namespace/节点池并配 NetworkPolicy/RuntimeClass；不要放进 `argus` 控制面 namespace。
