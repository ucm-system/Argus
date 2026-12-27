# Argus v0.20.3

主题：**修复 #449 clean 重放仍失败：`service-clean-replay` 的 `input_ref` 与 executor 推导的 `artifactName` 路径不一致（`invalid storage path`），以及同一 Task 重复重放撞 `task_runners_name_uq` 返回 500。**

## 镜像

- 平台/Chart **0.20.3**；`argus-server:0.20.3`、`argus-web:0.20.3`、`argus-mock-llm:0.20.3`、`argus-swe-bench-service:0.20.3` 随本次 tag 构建（平台镜像另带 `:sha-<12>`）。
- Runner 版本与 0.20.2 相同：`genet-clean` 1.0.9、`encode-cache` 0.4.0（镜像随本次 tag 一并构建），其余 Runner 版本不变。
- 完整镜像清单（平台四件 + 全部 Runner）以 GitHub Release v0.20.3 的「镜像清单」段为准，digest 不手改。

## 主要变更

### 修复 clean 重放 invalid storage path 与重复重放 500（#449 / PR #450）

- **input_ref 对齐**：`ReplayClean` 不再沿用原 clean 的 `InputRef`（`input/genet-clean-8ab97b/`），而是通过 `replayInputRef` 生成与 executor 推导一致的路径：attempt=1 可读布局用 `input/<新重放名>/`，旧布局/后续 attempt 用 `attempts/<n>/input/<seq>/`。
- **重复重放唯一名**：同一 attempt 首次重放为 `service-clean-replay`，后续为 `service-clean-replay-2`、`-3`…，避免撞 `task_runners` 的 `UNIQUE (task_id, attempt_no, name)`；进行中的重放仍返回 409 `clean_replay_in_progress`，并发唯一约束冲突也映射为 409 而非 500。
- **兼容存量失败 replay 行**：重放行识别改为 `role=clean` + `service-clean-replay(-N)` 前缀，0.20.1/0.20.2 遗留失败 replay 行的 Task 可直接再次重放（新行 `service-clean-replay-2`）。
- `server/internal/store/admin.go` 暴露 `IsUniqueViolation` 供冲突映射；同步更新 openapi / design 文档中重放执行名说明（`service-clean-replay-2/-3…`）。

## 验证

- `go build ./...`、`go vet ./...`、`go test ./internal/orchestrator/ -run 'TestCleanReplay|TestRunnerDefFor' -count=1` 通过。
- 临时 `postgres:16-alpine` + `AG_TEST_DATABASE_URL` 下 `go test ./internal/api/ -run 'TestIT_CleanReplay' -count=1 -v` 通过：IT 使用真实 `executor.RenderWithWarnings` 校验 JobSpec，覆盖两次重放（`service-clean-replay` 与 `service-clean-replay-2`）均 202 且进入 `running`，以及既有冲突用例。
- PR #450 全部 CI 必需门禁通过；release PR 已运行 Helm lint / 渲染（生产示例与 kind values）。

## 升级注意

- 升级 Chart 到 **0.20.3**，使用 `argus-server` / `argus-web` / `argus-mock-llm` / `argus-swe-bench-service` 的 `0.20.3` 镜像；digest 默认留空、按 tag 部署，需要钉 digest 时从 GitHub Release v0.20.3 镜像清单取值。
- 0.20.2 的 #446 修复（重放行回退原 clean 冻结定义）继续包含；本版补齐 input_ref/artifactName 对齐与重复重放唯一名。升级后请重试 `t-20261226-MRXD`、`t-20261226-EXZB`、`t-20261226-7Z5N` 的「取消部署」/ clean 重放。
- 本版无数据库迁移、无 API 变化；Runner 版本与 0.20.2 相同；平台镜像不含 `:latest`。
