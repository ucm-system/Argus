# v0.22.4 发布说明

## 主题

修复 SWE-bench rollout Pod 无外网但未提示离线导致模型循环执行 `pip download` 卡死与取消任务后 Pod 残留的问题（#13），并将 `swe-bench` 预置多档提示词升级为内置静态工程手册文件。

## 主要变更

1. **修复 SWE-bench 离线环境卡死与 Pod 残留（#13）**：
   - **离线规则全档位注入**：新增内置 [offline_rules.md](../../runners/swe-bench/prompts/offline_rules.md)，所有 `prompt_profile`（含 `default`）均明确告知容器无外网、依赖已预装、禁止 `pip install`/`pip download`/`conda install`/`git fetch` 及重复执行超时命令。
   - **Rollout Pod 注入离线环境变量**：`swe-bench-service` 为 rollout Pod 注入 `PIP_NO_INDEX=1`、`PIP_DISABLE_PIP_VERSION_CHECK=1`、`PIP_TIMEOUT=3`、`PIP_RETRIES=0`、`UV_OFFLINE=1`，误调 `pip` 立即快速失败而非卡满 30s 超时。
   - **无进展/超时熔断 + 单实例时间预算**：`K8sServiceEnvironment` 在命令超时或重复失败时追加离线纠偏提示；连续 5 次无进展或超过 `instance_timeout_seconds`（新增参数，默认 `1800` 秒，`0`=不限）时自动中止该实例。
   - **Task 取消立即清理 Rollout Pod**：`swe-bench` Runner 维护活跃 rollout 环境注册表并在收到 `SIGTERM` 时立即并发调用 `DELETE /v1/rollout-sessions/{id}`，不再等待 TTL GC。
2. **静态预置多档提示词文件（`swe-bench@0.5.9`）**：
   - 将 `5k` / `10k` / `20k` / `30k` 提示词从运行时动态拼接改为仓库内置静态工程手册文件（`runners/swe-bench/prompts/{5k,10k,20k,30k}.md`），内容覆盖离线排障与主流 Python 仓库内幕，无重复噪音且可直接在仓库审阅。

## Runner 版本变化

| Runner | 版本变化 | `image` tag | 说明 |
|---|---|---|---|
| `swe-bench` | `0.5.8` → **`0.5.9`** | `ghcr.io/ucm-system/argus-runner-swe-bench:0.5.9` | 静态内置多档提示词（`prompts/*.md`）、全档位离线规则注入、连续超时/无进展熔断、`instance_timeout_seconds` 与取消立即删 Pod（#13） |

> 完整平台与 Runner 镜像清单（含实测 index digest）由 `.github/workflows/release.yml` 自动写入 GitHub Release。

## 升级注意

- 无数据库迁移或 RBAC 变更。
- 需同步升级 `argus-swe-bench-service:0.22.4` 与 `argus-runner-swe-bench:0.5.9`，使 rollout Pod 离线环境变量与 Runner 侧熔断/清理机制同时生效。
- `instance_timeout_seconds` 默认 `1800` 秒（30 分钟），如需更长单实例耗时可显式调大或设为 `0`（不限）。
