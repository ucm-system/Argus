# Argus v0.20.1

主题：**修复 #441 `swe-bench-service` liveness 反复超时重启（事件循环零 SQLite + 独立 liveness + 可选 PostgreSQL state）；修复 #440 `genet-clean` 删错 release 名导致 Helm release 泄漏并新增集群概览管理员「取消部署」；新增 `encode-cache` 多模态 encode cache 性能测试 Runner。**

## 镜像

- 平台/Chart **0.20.1**；`argus-server:0.20.1`、`argus-web:0.20.1`、`argus-mock-llm:0.20.1`、`argus-swe-bench-service:0.20.1` 随本次 tag 构建（平台镜像另带 `:sha-<12>`）。
- Runner 版本变化：

  | Runner | version / image tag（旧 → 新） | 主要变化 |
  |---|---|---|
  | `genet-clean` | `1.0.8` → `1.0.9`（`ghcr.io/ucm-system/argus-runner-genet-clean:1.0.9`） | 优先采用平台注入的权威 release 名；兜底对齐 `genet-deploy` 带提交者片段，修复 deploy 被跳过后删错名字导致 Helm release 泄漏（#440） |
  | `encode-cache` | 新增 `0.4.0`（`ghcr.io/ucm-system/argus-runner-encode-cache:0.4.0`） | 多模态 encode cache 性能测试 Runner（图片 / 音频 / 文档图片 / 合成视频；warm/cold 对比 TTFT 与吞吐） |

- 其它 Runner 版本不变：`agentx` 1.0.25、`aisbench-acc` 3.1.1、`aisbench-perf` 3.0.4、`aisbench-prefix` 0.3.5、`aisbench-sla` 0.8.7、`endpoint-probe` 1.0.9、`evalscope-acc` 1.1.0、`exist-deploy` 1.0.9、`genet-deploy` 1.0.24、`mock-deploy` 1.2.11、`sleep` 1.0.2、`swe-bench` 0.5.7。
- 完整镜像清单（平台四件 + 全部 Runner，逐行实测 index digest）以 GitHub Release v0.20.1 的「镜像清单」段为准，digest 不手改。

## 主要变更

### swe-bench-service 0.20.1（#441）

- **根因**：`logs/stream` 在 async 路由入口同步调用 `validate_log_stream_target()` → `sqlite3.connect()`，直接跑在 uvicorn 事件循环线程上；同时 `SWEBENCH_DATA_DIR` 里的 `state.sqlite3` 放在 NFS 上，一次 open 就可能卡进 `nfs_iocounter_wait`（`D` 状态，不受 SQLite `busy_timeout` 约束），事件循环被拖住后 `/healthz` 也超时，kubelet 最终 SIGKILL 整个服务。
- **事件循环零 SQLite**：`stream_logs` 的入口校验改为 `await asyncio.to_thread(...)`；复核其余 async 路由（`healthz` 无 IO、`readyz` 已在线程池、其余为 sync `def`）。
- **SQLite/PostgreSQL 长期连接池**：`Store` 维护最多 16 条空闲连接复用，按调用方 timeout 重置 `busy_timeout` / 语句超时；异常连接丢弃，`Store.close()` 释放池内连接。
- **PostgreSQL state（可选，生产推荐）**：新增 `SWEBENCH_DATABASE_URL`（`psycopg2-binary==2.9.9`），启动时幂等建表/索引；默认仍为 SQLite。Chart 新增 `sweBenchService.database.existingSecret`/`key`，将 Secret 注入 `SWEBENCH_DATABASE_URL`；NetworkPolicy 增加 PG 5432 出口配置；`/readyz` 增加 `database` 字段（`sqlite` / `postgresql`）。
- **NFS 状态盘告警**：探测 `SWEBENCH_DATA_DIR` 文件系统类型；NFS/网络存储时启动日志 WARNING，并在 `/readyz` 返回 `state_filesystem` / `warnings`；values、README 与 PVC 示例明确 state PVC 必须是低延迟本地盘或 RWO 块存储、不要用 NFS。
- **liveness 独立线程/端口**：新增 `LivenessServer`（stdlib `ThreadingHTTPServer`），监听 `SWEBENCH_HEALTH_PORT`（默认 8081），独立于事件循环 / SQLite / NFS；Chart 与独立 manifest 的 liveness 探针改指向 `health` 8081；主端口 8080 的 `/healthz` 保留兼容。

### genet-clean 1.0.9 与集群概览「取消部署」（#440）

- **平台注入**：`AG_DEPLOY_RELEASE_NAME` 对 `role=deploy` 与 `role=clean` 都注入（冻结自 `tasks.deploy`），clean 与 deploy 使用同一个 release 名锚点。
- **genet-clean 1.0.9**：releaseName 优先级改为 `AG_DEPLOY_REF` > deploy-state 副本 > `AG_DEPLOY_RELEASE_NAME` > 确定性兜底；兜底对齐 `genet-deploy`，提交者非空时追加 `-<slug/工号>` 片段（`AG_TASK_USER_SLUG` 优先，回落 `AG_TASK_USER_LABEL`，清洗并截 16）。修复 deploy 被跳过 / 取消 / 阻塞时 clean 删错 `arg-<hash>`、DELETE 404 被当幂等成功导致 Helm release 永久泄漏的问题。
- **集群概览管理员「取消部署」**：服务详情抽屉底部对 `owned_by=argus` 且带 `task_id` 的服务（仅管理员可见）显示「取消部署」；确认后复用 `POST /tasks/{task_id}/clean`（`force=true`）重放 service-clean，不新增 API 契约。外部服务不显示入口；Task 非终态时返回 `task_running` 并提示先在 Task 详情取消 Task。历史泄漏的 release 也可通过此入口清理。

### encode-cache 0.4.0（新增 Runner）

- 用多模态数据集（图片 / 音频 / 文档图片 / 合成视频）测量 OpenAI 兼容推理服务（主要面向 vLLM）的 encode cache 是否命中，以及命中带来的 TTFT 与吞吐提升；请求发送与单请求计时复用 EvalScope perf 1.16.0，Runner 负责 warm/cold 配对与 `ttft_speedup` 等派生统计。
- 每次请求在媒体内容前插入新的随机 nonce 强制 KV/prefix cache 从首 token 就 miss，对比已预热媒体与同规格内容略改的冷对照媒体；支持 CMMMU / MMMU-Pro / DocVQA / OmniBench（图片+音频）/ 合成视频，vLLM 的 `image_url` / `input_audio` / `video_url` 格式；支持 latency / throughput 两种模式、JSONL 多实验组、`concurrency` 阶梯、自定义 `headers` 与 `ENDPOINT_API_KEY`。

## 验证

- #441：service 单测默认 `44 tests OK`（4 skipped）；真实 `postgres:16` 容器下 `44 tests OK`（2 skipped），覆盖 Store 并发读写与 `/v1` 评测全链路；Helm lint/template 渲染 `health` 8081、`SWEBENCH_DATABASE_URL` secretKeyRef 与 PG 5432 出口。
- #440 / 管理员取消部署：Go `go build` / `go vet` / `go test ./internal/orchestrator/` 通过；`runners/genet-clean/tests/run_tests.sh` `PASS=46 FAIL=0`；runnerlint 与 `scripts/check-runner-image-tag.sh` 通过；Web `typecheck` / `build` / `check:copy` 通过；Playwright `pool-undeploy.spec.ts` + `roles.spec.ts` 7 passed、`pool.spec.ts` 13 passed；契约工具 `--mode spec` 18/18 通过。
- encode-cache 0.4.0：`test_runner.py` 单元回归与离线 mock 端到端 `smoke.sh` 通过（CMMMU、MMMU-Pro 多图、DocVQA、OmniBench 音频、合成视频、throughput、多组 JSONL、预检失败、不可达与凭据零泄漏）；runnerlint 与 image tag 检查通过。
- 本次三个代码 PR（#442 / #443 / #444）CI 必需门禁全部通过；release PR 上已运行 Helm lint / 渲染（生产示例与 kind values）。

## 升级注意

- 升级 Chart 到 **0.20.1**，使用 `argus-server` / `argus-web` / `argus-mock-llm` / `argus-swe-bench-service` 的 `0.20.1` 镜像；digest 默认留空、按 tag 部署，需要钉 digest 时从 GitHub Release v0.20.1 镜像清单取值。
- `genet-clean` 1.0.9 随本次 tag 构建；部署后 clean 会优先使用平台冻结的 release 名，无需手工配置。历史上因旧版删错名字残留的 Helm release，可由管理员在集群概览对应服务详情抽屉点「取消部署」重放清理（或调用 `POST /tasks/{task_id}/clean` 且 `force=true`）。
- 新增 `encode-cache` 0.4.0 镜像；使用前需确认被测服务支持对应 vLLM 多模态 content part 与 mm cache 配置（如 `--mm-processor-cache-gb`），建议先用小 `samples` 验证 warm TTFT 明显低于 cold。
- `swe-bench-service` 0.20.1：
  - **state PVC 必须是低延迟本地盘或 RWO 块存储**（local-path / Ceph RBD / 云盘），不要用 NFS；已有 NFS state 的部署请先停服务把 `state.sqlite3`（及 `logs/`、`reports/`）迁移到新 PVC。升级后确认日志无 `network filesystem ... nfs` 告警、`/readyz` 不再带 `warnings`。
  - 自定义 manifest 若仍把 liveness 指向 8080 端口，功能兼容但仍依赖事件循环；建议同步改为 `health` 8081（或通过 `SWEBENCH_HEALTH_PORT` 自定义端口并同步探针）。
  - PostgreSQL 模式（推荐生产）：在 `argus-swe` 创建 Secret（如 `swe-bench-service-db`，键 `dsn`），设置 `sweBenchService.database.existingSecret`；请使用独立 database/schema。state PVC 仍用于 `logs/`、`reports/`。不配置则继续 SQLite（state PVC 必须本地盘/RWO 块存储）。
  - 真实内网 K8s 复测待做：升级后并发 4 个 `logs/stream`，`/healthz` p99 应保持毫秒级、Pod `restartCount` 不再增长；建议直接迁移 `swe-bench-state` 或启用 PostgreSQL state。
- 本版无数据库迁移；其余 API、数据模型与 Runner 行为无变化。平台镜像不含 `:latest`；按 tag 部署时，发布 tag 指向合入后的 main 提交。
