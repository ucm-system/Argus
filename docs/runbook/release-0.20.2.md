# Argus v0.20.2

主题：**修复 #446 clean 重放（`POST /tasks/{id}/clean` 与集群概览管理员「取消部署」）在真实 executor 上必然失败：`service-clean-replay` 按 maxSeq+1 查冻结快照取不到 runner entry，Job 被拒 `command is empty`。**

## 镜像

- 平台/Chart **0.20.2**；`argus-server:0.20.2`、`argus-web:0.20.2`、`argus-mock-llm:0.20.2`、`argus-swe-bench-service:0.20.2` 随本次 tag 构建（平台镜像另带 `:sha-<12>`）。
- Runner 版本与 0.20.1 相同：`genet-clean` 1.0.9、`encode-cache` 0.4.0（两者镜像随本次 tag 一起构建，供首次从旧版本升级的部署使用），其余 Runner 版本不变（`swe-bench` 0.5.7、`genet-deploy` 1.0.24、`aisbench-acc` 3.1.1 等）。
- 完整镜像清单（平台四件 + 全部 Runner）以 GitHub Release v0.20.2 的「镜像清单」段为准，digest 不手改。

## 主要变更

### 修复 clean 泄漏重放无法创建 Job（#446 / PR #447）

- **根因**：`ReplayClean` 追加的 `service-clean-replay` 执行记录 `seq = maxSeq+1`，不在提交期冻结的 `tasks.resolved.runners[]` 中；`buildJobSpec` / `renderRunnerEnv` 按 seq 查 `runnerDefOf` 找不到 runner 定义，导致 JobSpec `Command` 为空，真实 executor 拒绝（`invalid job spec: command (runner entry) is empty`），重放行立即 `failed / EXECUTOR_UNAVAILABLE`。
- **修复**：`runnerDefFor(t, rr)` 先按 seq 精确命中；`role=clean` 的重放行回退到 `tasks.resolved` 中原 clean 行（优先同 Runner，其次同角色），带回冻结的 `Entry` / `Resources` / `Mounts` / `InputFormat` / `EnvDefaults`；仍只读冻结快照，不回查注册表。
- **回归测试**：新增单测覆盖回退与 `renderRunnerEnv`；新增真 PG + 真编排 + 校验 `Command` 的 executor 集成用例，验证终态 Task 调 `POST /tasks/{id}/clean {"force":true}` 后重放行成功创建 Job 并进入 `running`。
- 集群概览管理员「取消部署」、`argus clean --task` 与 MCP `argus_clean_task` 随之恢复可用；历史泄漏的 Helm release 可通过服务详情抽屉「取消部署」重放清理（Task 需已终态）。

## 验证

- `go build ./...`、`go vet ./...`、`go test ./internal/orchestrator/ -count=1` 通过。
- 临时 `postgres:16-alpine` + `AG_TEST_DATABASE_URL` 下 `go test ./internal/api/ -run 'TestIT_CleanReplay' -count=1` 通过（含新增重放 JobSpec 用例与既有冲突用例）。
- PR #447 全部 CI 必需门禁通过；release PR 已运行 Helm lint / 渲染（生产示例与 kind values）。

## 升级注意

- 升级 Chart 到 **0.20.2**，使用 `argus-server` / `argus-web` / `argus-mock-llm` / `argus-swe-bench-service` 的 `0.20.2` 镜像；digest 默认留空、按 tag 部署，需要钉 digest 时从 GitHub Release v0.20.2 镜像清单取值。
- 0.20.1 引入的集群概览管理员「取消部署」与 `POST /tasks/{id}/clean` / `argus clean --task` 在 0.20.2 才可用；已经部署 0.20.1 的环境请升级平台镜像后再重试 #446 中的回归任务（`t-20261226-EXZB`、`t-20261226-7Z5N`）。
- 本版无数据库迁移、无 API 变化；0.20.1 的 `swe-bench-service` 0.20.1 修复（事件循环零 SQLite、独立 liveness 8081、可选 PostgreSQL state）与 `genet-clean` 1.0.9 / `encode-cache` 0.4.0 继续包含。
- 平台镜像不含 `:latest`；按 tag 部署时，发布 tag 指向合入后的 main 提交。
