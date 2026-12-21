# CHANGELOG — swe-bench

## 0.4.0

- Runner 更名为 `swe-bench`（原 `swe-bench`），镜像 `argus-runner-swe-bench:0.4.0`。
- 移除 `environment_class` 与 `working_dir` 参数；始终通过 `swe-bench-service` 在每实例 K8s Pod 中执行 rollout（默认行为，无 Docker/local 分支）。
- `placeholder` 更新为 `{"limit":0,"step_limit":50}`。
- `AG_SWE_BENCH_SERVICE_URL` / `SWE_BENCH_SERVICE_TOKEN` 始终必填；`evaluate=false` 仍走 service 做 rollout。
- 修复 `result.json` 的 `runner.version` 与 `runner.yaml.version` 同步。

## 0.3.0

- rollout 改用 `swe-bench-service` 的 `/v1/rollout-sessions` API 与 K8s Pod exec，移除 Docker 依赖；新增 `service_env.py`、服务 rollout API/RBAC `pods/exec`。

## 0.2.0

- 合并原 `swe-bench-eval`：默认 `evaluate=true`；同一 `result.json`/`result.html` 输出 LLM 性能与 SWE-bench 质量指标；新增质量评测参数/env。

## 0.1.0

- 首个 rollout Runner：mini-swe-agent 2.4.6 解题，经 perf proxy 记录性能，产出 predictions/result/result.html。

