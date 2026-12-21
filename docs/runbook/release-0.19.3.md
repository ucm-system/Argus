# Argus v0.19.3

主题：**#415 改为管理员维护默认值：用户创建 swe-bench Task 不再感知/填写 `AG_SWE_BENCH_SERVICE_URL` 与 `SWE_BENCH_SERVICE_TOKEN`。**

## 镜像

完整镜像清单由 release.yml 自动生成，见 GitHub Release v0.19.3 的「镜像清单」段，digest 不手改。

- 平台镜像（server、web、mock-llm、swe-bench-service）tag 跟随 `0.19.3`。
- Runner `swe-bench` **0.5.3**：`ghcr.io/ucm-system/argus-runner-swe-bench:0.5.3`。
- 仍不构建独立的 `swe-bench-perf-proxy` 镜像。

## 变更

### 管理员维护而非 Task 作者填写
- `runners/swe-bench/runner.yaml`：`AG_SWE_BENCH_SERVICE_URL` 改为 `required: false`，并声明默认值 `http://swe-bench-service.argus-swe.svc:8080`；描述明确“管理员维护，用户不用填写”。
- 新增控制面配置 `AG_RUNNER_ENV_DEFAULTS_JSON`（JSON string map，非敏感管理员默认 env 兜底）：
  - `server/internal/config/config.go` 加载并校验（必须是 JSON object/string 值/合法 env 名）；
  - `orchestrator.Config.RunnerEnvDefaults` 经 `cmd/argusd` 接线；`renderRunnerEnv` 对所有 Runner 角色生效；
  - 优先级（先到者胜）：Runner 行级 env > Task env > 上游 exports > 管理员默认 `RunnerEnvDefaults` > `runner.yaml` env_defaults；平台元信息/强制 env 仍按原逻辑。
- Chart `configmap.yaml`：当 `sweBenchService.enabled=true` 时自动生成：
  `AG_RUNNER_ENV_DEFAULTS_JSON={"AG_SWE_BENCH_SERVICE_URL":"http://swe-bench-service.<sweBenchService.namespace>.svc:8080"}`
  可用 `sweBenchService.runnerURL` 覆盖。**管理员只维护部署配置；Task 作者无需填写 URL**（Chart 未启用 sweBenchService 时 runner.yaml 默认兜底）。
- Token 仍走后端已有“已登记凭据引用默认绑定”：管理员一次性在 **Runner 所在 namespace** 创建与 service token 同值的 Secret，并登记 `POST /api/v1/admin/secrets`：`{"name":"SWE_BENCH_SERVICE_TOKEN","namespace":"<Runner namespace>","secret_name":"<Secret名>","key":"<key>"}`（平台只保存引用，不接收/保存 Secret 值；Chart 仍引用 worker namespace 的 service 侧 Secret）。之后普通用户创建 Task **不需要填写 env/secrets**，提交时平台自动绑定 token；管理员漏登记时提交阶段仍报 `SECRET_REQUIRED`（管理员配置问题，不应让普通用户补填）。
- 移除 v0.19.1 中“Task 作者必须提供 URL/token”的表述/测试：Go 回归测试改为验证无 Task env/secrets 时，管理员默认 URL 注入 test 角色、已登记 token 自动绑定并提交通过；Task 显式 env 仍可覆盖（运维排障）。
- 保留 v0.19.2 的 litellm Provider List 抑制、并发评测回归等全部修复。

## 管理员一次性配置示例

```bash
# 1) worker namespace 的 service token Secret（service 侧，已有值按实际替换；此处不展示真实值）
kubectl -n argus-swe create secret generic swe-bench-service-secret --from-literal=token='<TOKEN>'

# 2) Runner 所在 namespace（如 argus）的同值副本
kubectl -n argus create secret generic swe-bench-runner-token --from-literal=token='<TOKEN>'

# 3) 在平台登记凭据引用（不带 Secret 值；只登记 namespace/secret_name/key）
curl -X POST "$ARGUS_API/api/v1/admin/secrets" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"SWE_BENCH_SERVICE_TOKEN","namespace":"argus","secret_name":"swe-bench-runner-token","key":"token"}'
```

Chart 开启 `sweBenchService` 时 URL 自动注入（默认 namespace `argus-swe`）；自定义服务地址可用 values `sweBenchService.runnerURL` 或平台管理员配置 `AG_RUNNER_ENV_DEFAULTS_JSON` 覆盖。普通用户 Task 只需：

```yaml
task:
  deploy: { runner: exist-deploy, input: '...' }
  runners:
    - runner: swe-bench
      version: 0.5.3
      input: '{"limit":1,"step_limit":50}'
```

## 验证

- Go：`go test ./internal/orchestrator -run 'TestAssembleSweBenchRequiredEnvAtSubmit|TestRenderRunnerEnvAdminAndRunnerDefaultsForTestRole'`、`go test ./internal/config ./cmd/argusd` 通过；全量 CI 同口径。
- Chart：`helm lint` / 渲染通过；启用 `sweBenchService` 时 render 出 `AG_RUNNER_ENV_DEFAULTS_JSON`。
- Runner host E2E / provider 抑制 / 并发评测回归继续通过（沿用 v0.19.2 测试）。

## 升级注意

- 平台/Chart 0.19.2 → `0.19.3`；Runner `swe-bench` 0.5.2 → **0.5.3**（`argus-runner-swe-bench:0.5.3`）；service `0.19.3`（同 0.19.1/0.19.2 并发修复代码，重新发布）。
- **管理员需完成一次 token 默认凭据登记**（Runner namespace 的 Secret 副本 + `POST /api/v1/admin/secrets`）；完成后用户创建 Task 不再需要填 `AG_SWE_BENCH_SERVICE_URL`/`SWE_BENCH_SERVICE_TOKEN`。
- 如管理员未登记，提交会报 `SECRET_REQUIRED`，按上文管理员步骤处理；Task 作者不需要也不应提供。
- 数据库无迁移；500 个实例镜像仍需内网同步。真实内网环境上线后建议用一个仅填 runner input 的 Task 验证默认 URL 注入与 token 默认绑定。

