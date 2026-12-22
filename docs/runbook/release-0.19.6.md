# Argus v0.19.6

主题：**#429 真正的 rollout 并发（rollout_parallel / 默认跟随 max_parallel）；Runner 默认超时 7 天、最大 30 天。**

## 镜像

- 平台/Chart **0.19.6**；`swe-bench-service:0.19.6`；Runner `swe-bench` **0.5.6**（`ghcr.io/ucm-system/argus-runner-swe-bench:0.5.6`）。
- 完整镜像清单以 GitHub Release v0.19.6 的「镜像清单」段为准，digest 不手改。

## 修复内容

### #429 rollout 真正并发
- 根因：`runners/swe-bench/run_swe_bench_agent.py` 的 `_run_instances` 用 `for` 串行执行每个实例 rollout；`max_parallel` 只传给后续 `evaluation.run_evaluation`。因此 500 实例任务在 rollout 阶段只会有 1 个 `swe-rollout-*` Pod，`max_parallel:8` 未生效。
- 实现：
  - `_run_instances` 改为 `ThreadPoolExecutor(max_workers=rollout_parallel)`，每个实例独立 `rollout_id`/K8s rollout Pod/session、独立 mini-swe-agent `model`/`env`/`agent`、独立轨迹文件；性能代理已有 TraceStore 锁，按 `X-Swe-Instance-Id` 隔离记录。
  - 新增参数 `rollout_parallel`（1..500；0=跟随 `max_parallel`，默认 0）。默认 `max_parallel=4` 时 rollout 也 4 并发；用户输入 `{"max_parallel":8}` 会得到 rollout 8 + 评测 8；也可显式 `"rollout_parallel":8,"max_parallel":8` 或不同值。
  - `predictions`/`failed` 按输入顺序汇总；单实例异常捕获并记录，不中断其他实例；取消时取消未开始 future 并等待运行中实例清理 rollout 环境。
  - 日志加 `LOG_LOCK` 保证并发下每行完整；修正 `logs/runner.log` 路径（之前写到 `logs/logs/runner.log`）。
  - `result.workload` 与报告“负载口径与运行信息”增加 `rollout_parallel / max_parallel`。
- 测试：
  - Host E2E 新增 `test_parallel_rollout_sessions_are_really_concurrent`：3 个合成实例、`rollout_parallel=3`、mock 模型延迟 0.15s；断言 mock 同时在途请求 `max_active >= 2`（串行实现只能为 1）、3 个实例完成/提交、3 个轨迹文件、预测 3 条且含 patch、日志含 `Rollout 阶段 ... 并发=3`。
  - `test_parallel_defaults.py` 断言默认 rollout_parallel=4、`max_parallel:8` 时 rollout_parallel=8、显式 `rollout_parallel:3` 生效、501 拒绝。

### 超时：默认 4 小时不足，支持多天任务
- 平台默认 Runner 超时 4h → **7 天（168h）**；上限 24h → **30 天（720h）**：
  - `server/internal/config/config.go` 默认值、`orchestrator.Config` 兜底、`Assembler` 默认/上限；
  - 新增 `server/migrations/0021_runner_timeout_multi_day.sql`：`task_runners.timeout_seconds` CHECK 上限 86400 → **2592000**（30 天）；无数据迁移，只放宽约束；
  - `server/api/openapi.yaml`（及 `web/public/openapi.yaml` 同步副本）`timeout_seconds` maximum 86400 → 2592000，错误详情 `platform_max_seconds` 说明更新；
  - Chart `config.taskTimeout: 168h`、`config.taskTimeoutMax: 720h`；**修正 ConfigMap 环境变量名** `AG_TASK_TIMEOUT/AG_TASK_TIMEOUT_MAX` → `AG_RUNNER_TIMEOUT/AG_RUNNER_TIMEOUT_MAX`（此前 Chart 值未被 argusd 读取，实际一直用代码默认 4h/24h）；
  - Manifest `runners[].timeout_seconds` 现在允许 1..2592000；也可继续用 `AG_RUNNER_TIMEOUT` / `AG_RUNNER_TIMEOUT_MAX` 调整。
- 相关设计文档/测试同步更新；`config_test` 期望 7d/30d。
- 估算提示：500 实例、单实例 ~70 分钟，`rollout_parallel=8` 理论约 73 小时；默认 4 并发约 146 小时，因此 7 天默认可覆盖默认并发批量任务，但需配合节点容量与并发参数。

## 验证

- Runner `test_runner.py`：2 tests OK（含并行 rollout host E2E；原单实例 host E2E 也通过）
- `test_parallel_defaults.py`：3 tests OK；`test_report.py` 2 OK；`test_streaming_model.py` 1 OK；proxy 16 OK；embedded proxy 2 OK；evaluation retry 1 OK
- service 30 tests OK（2 skipped）
- Go：config/orchestrator/store/api/argusd 目标测试 + 全量 CI；migration 0021 在 CI 真 PG 执行
- runnerlint 13；image tag 0.5.6；Helm lint/render（确认 `AG_RUNNER_TIMEOUT=168h`、`AG_RUNNER_TIMEOUT_MAX=720h`）；`git diff --check`
- 真实内网 K8s 尚未复测：上线后用多实例任务确认同时出现多个 `swe-rollout-*` Pod、日志显示 `Rollout 阶段 ... 并发=N`、Runner 不再在 4h 被终止。

## 升级注意

- 平台/Chart 0.19.5 → **0.19.6**；Runner 0.5.5 → **0.5.6**；service 0.19.6（同 0.19.5 代码重新发布）。
- 数据库迁移：0021 放宽 `task_runners.timeout_seconds` 上限到 30 天，必须执行（Helm pre-upgrade hook/正常 migrate）；只放宽 CHECK，无数据变更。
- 已有 Task 冻结的 timeout 不会自动变大（历史行保留）；新建 Task 默认 7 天，或在 Manifest 显式设 `runners[].timeout_seconds`（≤2592000）。
- 并发默认：`rollout_parallel=0` 跟随 `max_parallel`（默认 4）；`{"max_parallel":8}` 现在 rollout 也 8 并发；rollout Pod 数量不再由 service 的 `maxConcurrentPods` 限制（该限制针对评测 Job），请按节点容量设置并发/拆批。
- 管理员默认 env/token 配置、v0.19.5 的报告折叠/签名链接/readiness/rollout GC 修复全部保留。

