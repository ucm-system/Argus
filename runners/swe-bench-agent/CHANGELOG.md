# CHANGELOG — swe-bench-agent

## 0.1.0

- 首个 rollout Runner：用 mini-swe-agent 2.4.6 运行 SWE-bench 实例，产出 `predictions.jsonl`，供 `swe-bench-eval` 后续评测。
- 模型调用经 `swe-bench-perf-proxy`（streaming 适配 `StreamingLitellmModel`），带 task/attempt/runner/instance 上下文头；Runner 读取代理 summaries/requests，把 TTFT/TPOT/E2E/token 指标写入 `result.json`。
- 支持 `dataset_path`、`split`、`instance_ids`、`limit`、`environment_class`、`working_dir`、`step_limit`、`request_timeout_seconds`、`max_tokens`、`temperature`、`include_usage`。
- 本地验证：mock OpenAI SSE 服务 + 真实 perf proxy + 本地 tokenizer（usage 缺失回退）+ mini-swe-agent local 环境。

