# CHANGELOG — swe-bench-agent

## 0.2.0

- 合并原 `swe-bench-eval` 到本 Runner：默认 `evaluate=true`，在解题产出 `predictions.jsonl` 后自动调用 `swe-bench-service`（K8s 实例 Job）完成官方测试/判分，不再需要第二个 Runner 或跨 Runner 传递文件。
- `result.json` 同时输出 LLM 性能指标（`llm_ttft`/`llm_tpot`/`llm_e2e`/tokens 等）与质量指标（`resolved_rate`/`completed_rate`/`infra_failure_rate`/`empty_patch_rate`/`instance_duration`/`queue_wait`）。
- `raw/` 同时包含 rollout 轨迹、perf proxy 汇总/明细、`results.json`、`instances.jsonl`、`logs/`。
- `result.html` 增加 SWE-bench 质量评测 KPI/逐实例结果段。
- 新增参数：`evaluate`、`dataset`、`dataset_revision`、`max_parallel`、`eval_timeout_seconds`、`poll_interval_seconds`、`eval_request_timeout_seconds`、`download_logs`；新增 env：`AG_SWE_BENCH_SERVICE_URL`、`SWE_BENCH_SERVICE_TOKEN`（`evaluate=true` 时必填）。
- `runner.yaml.version` / 镜像 tag：`0.2.0`。

## 0.1.0

- 首个 rollout Runner：mini-swe-agent 2.4.6 解题，经 swe-bench-perf-proxy 记录性能，产出 `predictions.jsonl`、`result.json`、`result.html`。

