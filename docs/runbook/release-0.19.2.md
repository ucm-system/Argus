# Argus v0.19.2

主题：**关闭 litellm Provider List 日志噪声；确认并测试 SWE-bench 并发评测能力。**

## 镜像

完整镜像清单由 release.yml 自动生成，见 GitHub Release v0.19.2 的「镜像清单」段，digest 不手改。

- 平台镜像（server、web、mock-llm、swe-bench-service）tag 跟随 `0.19.2`。
- Runner `swe-bench` **0.5.2**：`ghcr.io/ucm-system/argus-runner-swe-bench:0.5.2`。
- 仍不构建独立的 `swe-bench-perf-proxy` 镜像。

## 修复/调研结果

### 1. `Provider List: https://docs.litellm.ai/docs/providers` 反复打印
- 根因：litellm 的 provider 解析 fallback 在 `suppress_debug_info=False` 时直接用 `print()` 输出 ANSI 横幅（`litellm_core_utils/get_llm_provider_logic.py`），与 Runner 业务日志混杂。
- 修复：`runners/swe-bench/streaming_model.py` 导入 litellm 后设置 `litellm.suppress_debug_info = True`，禁用该调试横幅；异常/重试/真实错误信息不受影响，也不会抑制模型行为。
- 新增 `runners/swe-bench/tests/test_streaming_model.py`：强制触发无前缀 model 的 provider miss，断言 stdout 不含 `Provider List:`；Runner host E2E 同时断言 stdout/stderr 不含该横幅。

### 2. SWE-bench 并发评测调研
- 上游 SWE-bench harness **支持多实例并行评测**：`swebench/harness/run_evaluation.py` 的 `run_instances(predictions, instances, max_workers, ...)` 通过 `run_threadpool(run_instance, payloads, max_workers)` 并行运行实例；CLI `--max_workers` 默认 4（帮助文本建议不超过 75% CPU 核数）；每个实例是独立 test spec/容器，无跨实例共享状态。代码来源：镜像内固定 SWE-bench 归档（`02e7a74ffd0b707aab73d203fe87bdc7c76afc8e`）。
- 本仓库 service **已经支持并发评测**：每个实例一个独立 K8s Job/Pod（job/configmap 名称含 evaluation/instance/attempt 哈希），`SweBenchCore.tick` 按 `min(evaluation.max_parallel, SWEBENCH_MAX_CONCURRENT_PODS - running_global)` 调度；`swe-bench` Runner 默认 `max_parallel=4` 并传给 service；Chart 默认 `defaultMaxParallel=4`、`maxParallelLimit=32`、`maxConcurrentPods=8`。无需修改 service 并发模型。
- 可能看起来“没并发”的原因：
  1. 输入里显式设了 `"max_parallel": 1`（或只跑 `limit:1` 一个实例）；
  2. 节点/CPU/内存调度排队，或全局 `maxConcurrentPods` 已被其他 Task 占用；
  3. **Rollout（mini-swe-agent 解题）阶段在单 Runner 内按实例串行**；只有待 predictions 产出后，评测阶段才并行。多个 Task 可以并发运行多个 Runner。
- 调优：输入 JSON 加 `"max_parallel": 8`（上限 128，但需 ≤ service `SWEBENCH_MAX_PARALLEL_LIMIT`），并在 Chart 提高 `sweBenchService.maxConcurrentPods`（全局）与 `maxParallelLimit`；同时确保 worker 节点有足够 CPU/内存。
- 新增 service 回归测试 `test_parallel_evaluation_jobs_and_queue_advance`：`max_parallel=2`、3 个实例时首次 tick 同时创建 2 个不同 Job，完成一个后下一 tick 补位第三个，同时运行数保持 ≤2，最终 3/3 resolved。服务单测 23 个通过（2 skipped）。

## 验证

- `python runners/swe-bench/tests/test_streaming_model.py`：OK
- `python runners/swe-bench/tests/test_runner.py`：OK（含无 `Provider List` 断言）
- 服务单测：23 tests OK（2 skipped）
- Runner/平台其他回归沿用：proxy 16 OK、embedded proxy 2 OK、evaluation retry 1 OK；Go CI 全量通过；runnerlint 13、image tag 0.5.2、Helm lint/render、`git diff --check`

## 升级注意

- 平台/Chart 0.19.1 → `0.19.2`；Runner `swe-bench` 0.5.1 → **0.5.2**（`argus-runner-swe-bench:0.5.2`）。
- 本次仅 Runner 代码（streaming_model 日志抑制）变化；service 0.19.2 重新发布同代码（与 0.19.1 一致），仍需先升级 service 到 ≥0.19.1（推荐 0.19.2）再升级 Runner 到 0.5.2。
- 并发评测无需新配置即可用默认 `max_parallel=4`；若需更高并发，按上文调 `max_parallel` 与 `sweBenchService.maxConcurrentPods`，注意集群容量。
- 数据库无迁移；500 个实例镜像仍需内网同步；真实内网全量验收由运维环境完成。

