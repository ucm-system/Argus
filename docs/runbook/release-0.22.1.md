# v0.22.1 发布说明

## 主题

修复 **v0.22.0** 四个 AISBench Runner 升级 Python 3.12 后由 `mmengine 0.10.7` 引发的 `LazyObject` 配置加载崩溃（#2），并为 `aisbench-perf` 内置 `gsm8k/test.jsonl` 兜底数据集。

## 主要变更

1. **规避 Python 3.12 + `mmengine 0.10.7` `LazyObject` 崩溃（#2 / #3）**：
   - 移除 `aisbench-acc`、`aisbench-prefix`、`aisbench-sla` 三个模型配置模板中的顶层 `import os`，统一改为 `__import__("os").environ.get("ENDPOINT_API_KEY", "")`。
   - 四个 `aisbench-*` Dockerfile 构建期自检新增 `mmengine.config.Config.fromfile()` 加载验证。
2. **`aisbench-perf` 内置 `gsm8k` 兜底数据集（#2 / #3）**：
   - 内置 `/runner/data/gsm8k/test.jsonl`（1,319 条）。
   - `_has_payload()` 对 `gsm8k` 显式校验 `test.jsonl` 为可读真实文件（排除悬空软链接），共享盘不可用或链接损坏时自动回退至内置数据集。

## Runner 版本变化

| Runner | 版本变化 | `image` tag | 说明 |
|---|---|---|---|
| `aisbench-acc` | `3.2.0` → **`3.2.1`** | `ghcr.io/ucm-system/argus-runner-aisbench-acc:3.2.1` | 修复 Python 3.12 `mmengine` `LazyObject` 崩溃 + 构建期自检 |
| `aisbench-perf` | `3.1.0` → **`3.1.1`** | `ghcr.io/ucm-system/argus-runner-aisbench-perf:3.1.1` | 内置 `gsm8k/test.jsonl` 兜底 + 坏软链检测 + 构建期自检 |
| `aisbench-prefix` | `0.4.1` → **`0.4.2`** | `ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.4.2` | 修复 Python 3.12 `mmengine` `LazyObject` 崩溃 + 构建期自检 |
| `aisbench-sla` | `0.9.0` → **`0.9.1`** | `ghcr.io/ucm-system/argus-runner-aisbench-sla:0.9.1` | 修复 Python 3.12 `mmengine` `LazyObject` 崩溃 + 构建期自检 |

> 完整平台与 Runner 镜像清单（含实测 index digest）由 `.github/workflows/release.yml` 自动写入 GitHub Release。

## 升级注意

- 无数据库迁移或 RBAC 变更。
- 若启用 `sweBenchService.enabled: true` 且使用内网镜像仓，继续在私有 `values-<env>.yaml` 中显式配置 `sweBenchService.imagePrefix`（末尾保留 `/`）。
