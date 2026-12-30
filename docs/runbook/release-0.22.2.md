# v0.22.2 发布说明

## 主题

全面升级桌面端前端工作台与 100 MB 超大日志体验（#8），并补齐 `aisbench-perf` 与 `aisbench-acc` 的 `gsm8k` 完整内置兜底数据集及坏软链防护（#7 / #9）。

## 主要变更

1. **前端桌面质感、组件库统一与工作台体验升级（#8）**：
   - 修复云端背景模式下 9 处浮层（`Dialog` / `Drawer` / `CommandMenu` / `FacetFilter` / `Combobox` / `ParamHelp` / `StackFieldTree` / `Sheet` 等）透底文字不清的问题，统一改为高不透明度 `bg-popover` + `backdrop-filter: blur(20px)`；默认外观调整为「无背景 + 开启看板娘」。
   - `UserMenu` 升级为 Radix `DropdownMenu` + 统一 `Switch`，日志阅读设置升级为 Radix `Popover` 并新增跳顶/跳底与「跟随站点主题」；全站所有展开视图（日志、文件预览、YAML/JSONL、`SKILL.md`）统一为真全屏展开。
   - 统一代码框（YAML/JSONL）、文件预览（JSON 支持树形/原文切换）、Skill 库（目录文件树、`SKILL.md` 分屏/全屏编辑、本地多文件上传）与部署 YAML 库（导入/拖拽 `.yaml`、一键格式化、Radix `Combobox` 联想与全屏查看）。
2. **100 MB 超大日志后端 `tail_bytes` 支持 + 前端虚拟滚动（#8）**：
   - `/api/v1/tasks/{task_id}/runners/{seq}/logs` 与 attempt 级日志端点新增 `tail_bytes` 查询参数及 `X-Log-Start` / `X-Log-Size` 响应头。
   - 前端接入轻量虚拟滚动 `useVirtualRows` 与筛选防抖，大日志自动跳读末尾 512 KiB，支持「加载更早日志」、一键下载原始 `.log` 与运行中滑窗保尾。
3. **AISBench Runner 修复（#6 / #7 / #9）**：
   - `aisbench-perf` 与 `aisbench-acc` 均内置完整 `gsm8k` 兜底数据（`test.jsonl` + `train.jsonl`），`_has_payload()` 同时校验两文件为可读真实文件，共享盘存在悬空软链时自动回退至内置兜底。
   - `aisbench-sla` 同步升级至 `0.9.2`（对齐 Python 3.12 `mmengine` 凭据断言）。

## Runner 版本变化

| Runner | 版本变化 | `image` tag | 说明 |
|---|---|---|---|
| `aisbench-acc` | `3.2.1` → **`3.2.2`** | `ghcr.io/ucm-system/argus-runner-aisbench-acc:3.2.2` | 内置完整 `gsm8k`（`test.jsonl` + `train.jsonl`）兜底与坏软链回退（#7） |
| `aisbench-perf` | `3.1.1` → **`3.1.2`** | `ghcr.io/ucm-system/argus-runner-aisbench-perf:3.1.2` | 补齐内置 `gsm8k/train.jsonl` 并同时校验 `test.jsonl` 与 `train.jsonl`（#7） |
| `aisbench-sla` | `0.9.1` → **`0.9.2`** | `ghcr.io/ucm-system/argus-runner-aisbench-sla:0.9.2` | 对齐 Python 3.12 `__import__('os')` 凭据断言（#6） |

> 完整平台与 Runner 镜像清单（含实测 index digest）由 `.github/workflows/release.yml` 自动写入 GitHub Release。

## 升级注意

- 无数据库迁移或 RBAC 变更。
- 升级后前端默认外观为「无背景 + 开启看板娘」，已有本地 `localStorage` 偏好的用户保持原设置不变。
- 若启用 `sweBenchService.enabled: true` 且使用内网镜像仓，继续在私有 `values-<env>.yaml` 中显式配置 `sweBenchService.imagePrefix`（末尾保留 `/`）。
