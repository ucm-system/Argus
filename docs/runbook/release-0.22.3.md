# v0.22.3 发布说明

## 主题

修复 `swe-bench-service` 全空补丁评测提交后缺少 `report_json` 导致 Runner 收到 HTTP 409 误报 `EXECUTOR_UNAVAILABLE` 的问题（#11），全面增强 `swe-bench` 长上下文缓存压测与监控能力（固定 5 档提示词、`usage` + 服务端 `/metrics` 双轨命中率与请求长度/轮次统计），并统一升级 Runner 的 `result.html` 报告体验。

## 主要变更

1. **修复 `swe-bench-service` 全空补丁评测 409 缺陷（#11）**：
   - `submit()` 在 `has_pending == False`（全为 `empty_patch` 或 `missing_prediction`）时不再提前将 `phase` 置为 `succeeded`，统一交由 `_finalize_evaluation()` 生成 `report_json` 并落盘终态；`_finalize_evaluation()` 改为仅在 `succeeded` 且已有 `report_json` 时跳过。
   - Runner 侧区分 HTTP 409 与 5xx 错误分类，避免状态冲突误报为 `EXECUTOR_UNAVAILABLE`。
2. **`swe-bench` 多档提示词与双轨缓存性能监控**：
   - 新增固定 5 档 `prompt_profile`（`default` / `5k` / `10k` / `20k` / `30k`）与 `prompt_seed`，使用本地 tokenizer 精准扩展共享系统提示词尾部，用于长上下文缓存压测。
   - 内置 `perf_proxy` 新增逐请求与汇总级的 `cache_hit_rate`（基于 `usage.cached_tokens`）、`input_tokens` / `output_tokens` / `total_tokens` / `cached_tokens` 分布（Avg / P50 / P90 / P95 / P99 / Min / Max / Sum）、按轮次（`X-Swe-Turn`）趋势与实测/峰值并发、QPS/吞吐统计，并补齐 `input_tokens` 本地 tokenizer 回退计数。
   - 新增可选参数 `metrics_info`（省略时自动探测 `AG_SERVED_URL` 同端口 `/metrics`），在 rollout 前后抓快照做差分，自动识别 vLLM / SGLang / UCM / MemCache / Mooncake 命中率并写入 `result.json` 与 `raw/server-cache-metrics.json`。
3. **升级 Runner `result.html` 报告**：
   - `swe-bench` 报告重点突出缓存命中率（Usage + 服务端 HBM/Ext/UCM/Store）、请求长度与轮次趋势（内联 SVG 图表）、实例与逐请求明细（含 Turn、Input/Cached tokens 与命中率）。
   - `aisbench-prefix` 与 `aisbench-sla` 报告突出核心指标主 KPI 卡片，所有自包含报告统一支持暗色模式与窄屏适配。

## Runner 版本变化

| Runner | 版本变化 | `image` tag | 说明 |
|---|---|---|---|
| `swe-bench` | `0.5.7` → **`0.5.8`** | `ghcr.io/ucm-system/argus-runner-swe-bench:0.5.8` | 固定 5 档提示词（`default`/`5k`/`10k`/`20k`/`30k`）、双轨缓存命中率与长度/轮次监控、新版 `result.html` 与 409 处理 |
| `aisbench-prefix` | `0.4.2` → **`0.4.3`** | `ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.4.3` | `result.html` 突出核心缓存命中率/吞吐/TTFT 卡片，适配暗色模式与窄屏 |
| `aisbench-sla` | `0.9.2` → **`0.9.3`** | `ghcr.io/ucm-system/argus-runner-aisbench-sla:0.9.3` | `result.html` 突出 SLA 核心结论 KPI 卡片，适配暗色模式与窄屏 |

> 完整平台与 Runner 镜像清单（含实测 index digest）由 `.github/workflows/release.yml` 自动写入 GitHub Release。

## 升级注意

- 无数据库迁移或 RBAC 变更。
- `swe-bench` 新增的 `prompt_profile`（默认 `default`）、`prompt_seed`（默认 `0`）与 `metrics_info`（默认自动探测 `AG_SERVED_URL` 同端口 `/metrics`，失败静默降级）均完全向后兼容，存量任务参数无需修改。
- 需同步升级 `swe-bench-service` 镜像至 `0.22.3` 以使 #11 修复生效。
