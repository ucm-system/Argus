# Argus v0.18.3

主题：**Runner 更名为 `swe-bench`（0.4.0），参数收敛为默认走 swe-bench-service K8s Pod。**

## 镜像

完整镜像清单（平台 + SWE-bench 内置镜像 + 全部 Runner，含本次 run 实测 index digest）由
release.yml 自动生成，见 GitHub Release v0.18.3 的「镜像清单」段——机器事实，不手改 digest。

Runner 变化：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| `swe-bench-agent` | 0.3.0 → 已移除 | 不再发布（由 `swe-bench` 取代） |
| `swe-bench`（新增名称） | **0.4.0** | `ghcr.io/ucm-system/argus-runner-swe-bench:0.4.0` |

其余 Runner 版本不变。平台镜像 tag 跟随 `0.18.3`（server、web、mock-llm、swe-bench-service、swe-bench-perf-proxy）。

## 主要变更

- Runner 目录/注册名从 `swe-bench-agent` 改为 **`swe-bench`**，镜像改为 `argus-runner-swe-bench:0.4.0`；
  `result.json` 的 `runner.name`/`runner.version` 同步为 `swe-bench` / `0.4.0`。
- 移除 Runner 参数 `environment_class`、`working_dir`：始终通过 `swe-bench-service` 的 K8s Pod 执行 rollout；
  `environment_class=k8s/local/docker` 传入将作为未知参数被拒绝。
- `placeholder` 更新为 `{"limit":0,"step_limit":50}`。
- `AG_SWE_BENCH_SERVICE_URL` 与 `SWE_BENCH_SERVICE_TOKEN` 始终必填（rollout Pod/exec 与评测都需要）。
- 保留 `evaluate`（默认 true）；`evaluate=false` 只跳过评测，rollout 仍走 service。
- Chart NetworkPolicy 的 Runner label 更新为 `argus.io/runner=swe-bench`。
- 文档、镜像清单、chart README、service/wiki 引用同步改名。

## 升级注意

1. **Helm chart 0.18.2 → 0.18.3**；平台镜像 tag 跟随 `0.18.3`，digest 保持为空。
2. **Runner 名称变更**：旧 `swe-bench-agent` 已移除，新名称为 `swe-bench`、版本 `0.4.0`；
   原有 Task 中的 runner 引用需要从 `swe-bench-agent` 改为 `swe-bench`，并移除
   `environment_class` / `working_dir` 参数（示例只保留 `{"limit":0,"step_limit":50}` 即可）。
3. **服务地址/token 始终必填**：即使 `evaluate=false`，rollout 仍通过 service 创建 K8s Pod，
   必须提供 `AG_SWE_BENCH_SERVICE_URL` 与 Task secret `SWE_BENCH_SERVICE_TOKEN`。
4. **NetworkPolicy**：若启用 `sweBenchService.networkPolicy.enabled`，本版只放行
   `argus.io/runner=swe-bench`；请先升级 service/chart 再运行新命名 Runner。
5. **镜像**：同步/推送 `argus-runner-swe-bench:0.4.0`；`argus-runner-swe-bench-agent:0.3.0`
   不再由新版本构建。平台 service/proxy 镜像随 `0.18.3` 重建。
6. **数据库**：无新增迁移。

## 已知限制

- rollout 与评测都依赖 swe-bench-service K8s Pod；本地验证使用 stub service 模拟 rollout Pod exec 与评测，
  未在真实 K8s 集群验证真实 `pods/exec` 和真实模型求解。
- 500 个 SWE-bench 实例镜像仍需单独同步到内网 `registry.example.internal/swebench/`；数据已内置镜像。
- rollout Pod 在 Runner 异常崩溃时可能遗留，服务目前无自动 GC。

