# Argus v0.18.2

这一版的主题是 **修复 SWE-bench rollout 误用 Docker 的问题：rollout 与评测都在 K8s Pod 中执行**。
上一版 v0.18.1 的默认 `environment_class=docker` 会在 Runner 容器里调用 `docker run`
（Runner 无 Docker CLI/daemon，报 `FileNotFoundError: 'docker'`），且只覆盖了评测阶段；
v0.18.1 的发布草稿未发布，由本版取代。

## 镜像

完整镜像清单（平台 + SWE-bench 内置镜像 + 全部 Runner，含本次 run 实测 index digest）由
release.yml 自动生成，见 GitHub Release v0.18.2 的「镜像清单」段——机器事实，不手改 digest。

本版 Runner 版本变化：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| swe-bench-agent | 0.2.0 → **0.3.0** | `ghcr.io/ucm-system/argus-runner-swe-bench-agent:0.3.0` |

其余 12 个 Runner 版本不变。平台镜像（tag 跟随 `0.18.2`）：`argus-server`、`argus-web`、
`argus-mock-llm`、`argus-swe-bench-service`、`argus-swe-bench-perf-proxy`。

## 主要变更

- **K8s Pod rollout**：`swe-bench-agent` 默认 `environment_class=k8s`，移除真正的 Docker 执行路径。
  Runner 不持有 K8s 凭据、不需要 Docker CLI/daemon；它调用 `swe-bench-service` 新增的
  `/v1/rollout-sessions` API 创建每实例 rollout Pod（实例预构建镜像，`/testbed` 工作目录）。
- **remote exec**：mini-swe-agent 的每条 bash 工具调用经服务
  `POST /v1/rollout-sessions/{id}/exec` 执行，服务通过 namespace 级 `pods/exec` 在实例 Pod 内运行命令；
  完成/失败/取消时调用 DELETE 清理 rollout Pod。Runner 仍只调用服务 HTTP API。
- `swe-bench-service` 新增 rollout Pod 创建/状态/exec/删除接口；RBAC 增加 namespace 内
  `pods` create 与 `pods/exec` create/get；独立 RBAC 与 Argus chart 模板同步。
- 评测仍在同一 Runner 内完成（`evaluate=true` 默认），不跨 Runner 传递 predictions；`local` 仍仅用于本地 mock/冒烟。
- 新增 `service_env.py`（mini-swe-agent 的 K8s 远程环境），镜像同步打包；`runner.yaml` 版本/镜像 tag 升到 `0.3.0`。

## 升级注意

1. **Helm chart 0.18.1 → 0.18.2**；server、mockLlm、sweBenchService、sweBenchPerfProxy 镜像 tag 跟随
   `0.18.2`，digest 保持为空。
2. **发布顺序**：先升级 `swe-bench-service`（新 `/v1/rollout-sessions` 接口与 RBAC `pods/exec`），
   再升级名为 `swe-bench-agent` 的 Runner 镜像到 **0.3.0**；否则新 Runner 无法创建 K8s rollout Pod。
3. **Runner 参数**：`environment_class` 默认/推荐 `k8s`，`docker` 已移除；`local` 仅用于 mock/冒烟。
   `AG_SWE_BENCH_SERVICE_URL` 与 Task secret `SWE_BENCH_SERVICE_TOKEN` 在 `k8s` rollout 或 `evaluate=true` 时必填。
4. **RBAC**：`swe-bench-service` Role 增加 `pods` create 与 `pods/exec` create/get（仅限 worker namespace）；
   独立部署需重新 apply `tools/swe-bench-service/deploy/rbac.yaml`；Chart 升级会更新 Role。
5. **镜像**：本版需同步/推送 `argus-swe-bench-service:0.18.2`、`argus-swe-bench-perf-proxy:0.18.2` 与
   `argus-runner-swe-bench-agent:0.3.0`；500 个实例镜像与数据不变。
6. **数据库**：无新增迁移。
7. **已知限制**：本地验证使用 stub 服务模拟 rollout Pod exec 与评测，未在真实 K8s 集群跑真实 Pod exec/真实模型求解；
   plan/rollout Pod 在 Runner 异常崩溃时可能遗留，服务尚无 rollout Pod 自动 GC（DELETE 正常清理）。

