# Argus v0.18.4

主题：**修复真实 K8s 集群中评测任务不推进的问题。** v0.18.3 的 service 在真实集群里
读取 Job 状态时调用 `read_namespaced_job_status`，但 Role 只有 `jobs` 的 get 权限、没有
`jobs/status` 子资源权限，导致 reconcile 持续报错（`reconcile_errors` 增长，评测永远停在
running）。本版改为读取主资源 `read_namespaced_job`（包含 `.status`），不需要新增 RBAC。

## 镜像

完整镜像清单由 release.yml 自动生成，见 GitHub Release v0.18.4 的「镜像清单」段，digest 不手改。

- 平台镜像（server、web、mock-llm、swe-bench-service、swe-bench-perf-proxy）tag 跟随 `0.18.4`。
- Runner `swe-bench` 仍为 **0.4.0**（`argus-runner-swe-bench:0.4.0` 镜像内容不变）。

## 主要变更

- `KubernetesJobBackend.get_job_status`：`read_namespaced_job_status` → `read_namespaced_job`，
  修复真实集群 RBAC 下评测实例永远 running、reconcile_errors 持续增长的问题；新增单测
  `JobStatusReadTests.test_get_job_status_reads_main_job_resource` 锁定该行为。
- 平台版本/Chart 0.18.3 → 0.18.4；service/proxy 镜像与部署清单同步。

## 真实本地验证（记录）

在本地 kind 集群 + 真实 `swe-bench-service:local`（0.18.4 修复后）+ 真实
`swe-bench-perf-proxy:local` + `swe-bench:local` Runner 上，使用配置的 OpenAI 兼容
网关（`deepseek-v4-flash`，真实模型请求、非 mock）运行 3 个合成 SWE-bench-schema 任务：

- 实例镜像在真实 K8s Pod 中启动，rollout 的每条 bash 命令经真实 `pods/exec` 执行；
- rollout 成功提交 3/3，共 17 次模型请求（proxy 记录的 `llm_requests=17`）；
- 官方风格评测由 service 在真实 K8s Job 中逐个创建/运行/判分，3/3 resolved
  （`resolved_rate=1.0`、`completed_rate=1.0`、`infra_failure_rate=0.0`、`empty_patch_rate=0.0`）；
- 同一份 `result.json` 同时产出 LLM 性能指标与质量指标，`result.html` 与 raw 产物齐全；
- 修复前在同一环境观察到 `reconcile_errors_total` 持续增长、评测停在 running，确认根因。

说明：合成任务只验证真实链路（真实模型 API、真实 K8s Pod/exec、真实 service 判分流程），
不代表真实 SWE-bench Verified 500 题分数；真实 500 个实例镜像仍需同步到内网。

## 升级注意

- **必须升级 `swe-bench-service` 到 `0.18.4`**（含本修复）；v0.18.3 的 service 在真实 K8s
  集群上评测会卡住。Runner `swe-bench` 仍为 0.4.0，无需改 Task 参数。
- 若启用 `sweBenchService.networkPolicy.enabled`，仍只放行 `argus.io/runner=swe-bench`。
- RBAC 无需新增权限（仍为 `jobs` get/list/create/delete、`pods` create/get/list/delete、
  `pods/exec` create/get 等）；固定风格仍然不允许 `secrets` 和其他 namespace。
- 数据库无新增迁移；镜像 digest 保持为空，由内网同步/钉死。

