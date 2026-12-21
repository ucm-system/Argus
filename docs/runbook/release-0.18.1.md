# Argus v0.18.1

这一版的主题是 **把 SWE-bench 解题与评测合并为单一 `swe-bench-agent` Runner（0.2.0）**。
同一 Runner 在 rollout 产出 `predictions.jsonl` 后自动调用 `swe-bench-service` 完成官方测试与判分，
不再需要独立 `swe-bench-eval` Runner 或跨 Runner 传递文件；同一份 `result.json` / `result.html`
同时呈现 LLM 性能指标与 SWE-bench 质量指标。

## 镜像

完整镜像清单（平台 + 新增 SWE-bench 内置镜像 + 全部 Runner，含本次 run 实测 index digest）由
release.yml 自动生成，见 GitHub Release v0.18.1 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| swe-bench-agent | 0.1.0 → **0.2.0** | `ghcr.io/ucm-system/argus-runner-swe-bench-agent:0.2.0` |
| swe-bench-eval（已移除） | 0.1.0 → — | 不再构建/发布 |

其余 12 个 Runner（agentx、aisbench-acc、aisbench-perf、aisbench-prefix、aisbench-sla、endpoint-probe、
evalscope-acc、exist-deploy、genet-clean、genet-deploy、mock-deploy、sleep）版本不变，镜像随本版 tag 按各自
`runner.yaml.version` 构建。

平台镜像（tag 跟随 `0.18.1`）：`argus-server`、`argus-web`、`argus-mock-llm`、
`argus-swe-bench-service`、`argus-swe-bench-perf-proxy`。

## 主要变更

- `swe-bench-agent` 0.2.0 内部新增评测阶段：默认 `evaluate=true`，rollout 产出 `predictions.jsonl` 后
  直接提交 `swe-bench-service`，轮询 K8s 实例 Job、拉取官方报告/实例明细/日志，并在同一 Runner 内合并结果。
- `result.json.metrics` 同时包含 `llm_ttft`/`llm_tpot`/`llm_e2e`/tokens 等 LLM 性能指标和
  `resolved_rate`/`completed_rate`/`infra_failure_rate`/`empty_patch_rate`/`instance_duration`/`queue_wait` 等质量指标；
  `raw/` 同时包含 rollout 轨迹、代理明细、`results.json`、`instances.jsonl`、`logs/`。
- `result.html` 新增 SWE-bench 质量评测 KPI 与逐实例结果段。
- 新增参数：`evaluate`、`dataset`、`dataset_revision`、`max_parallel`、`eval_timeout_seconds`、
  `poll_interval_seconds`、`eval_request_timeout_seconds`、`download_logs`；
  新增 env：`AG_SWE_BENCH_SERVICE_URL`、`SWE_BENCH_SERVICE_TOKEN`（`evaluate=true` 时必填）。
- 删除独立 `swe-bench-eval` Runner；Chart NetworkPolicy 只放行 `argus.io/runner=swe-bench-agent` 访问
  `swe-bench-service`；离线镜像清单收敛为 3 个交付镜像（service、单一 agent Runner、perf-proxy）。
- 数据集仍内置在 service 与 agent Runner 镜像；默认内网实例镜像前缀 `registry.example.internal/` 不变。

## 升级注意

1. **Helm chart 0.18.0 → 0.18.1**；server、mockLlm、sweBenchService、sweBenchPerfProxy 的镜像 tag 跟随
   `0.18.1`，`digest` 保持为空（按 tag 部署）。
2. **Breaking：`swe-bench-eval` Runner 已删除**。原来使用 `swe-bench-eval` 的任务改为提交
   `swe-bench-agent`，默认 `evaluate=true` 会在同一 Runner 内完成评测；仅需 rollout 时设
   `"evaluate": false`。不再需要 `predictions_path` 参数或跨 Runner 共享 predictions 文件。
3. **评测环境变量迁移**：`evaluate=true` 时给 `swe-bench-agent` 配置
   `AG_SWE_BENCH_SERVICE_URL` 与 Task secret `SWE_BENCH_SERVICE_TOKEN`；同时仍需要模型侧
   `AG_SERVED_URL`、`AG_SERVED_MODEL_NAME`、`AG_MODEL_PATH`。`AG_SERVED_URL` 要采集 LLM 性能时指向
   `sweBenchPerfProxy`。
4. **Runner 版本**：`swe-bench-agent` 0.1.0 → **0.2.0**；`swe-bench-eval` 不再发布；其余 Runner 不变。
   本版会构建 `ghcr.io/ucm-system/argus-runner-swe-bench-agent:0.2.0`，请同步更新内网镜像中的该镜像。
5. **NetworkPolicy**：若启用 `sweBenchService.networkPolicy.enabled`，本版只允许 label
   `argus.io/runner=swe-bench-agent` 的 Runner Pod 访问服务；旧的 `swe-bench-eval` label 不再放行。
6. **数据库**：本版没有新增数据库迁移；已有 Tasks/历史结果保持不变。历史 v0.18.0 的 `swe-bench-eval`
   任务如需重跑，请按第 2 条迁移到 `swe-bench-agent`。

