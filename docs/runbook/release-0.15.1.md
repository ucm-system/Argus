# Argus v0.15.1

这一版是 **0.15.0 复测问题修复**：#346 / #348 / #373 / #377 / #378 / #380。
包含 Ingress 413 JSON 错误体、镜像仓库分类、Pod 等待细阶段、genet-deploy 403 归因、
API 分页/队列/集群契约与非法查询参数校验。无新增数据库迁移。

## 镜像

完整镜像清单（平台 + 全部 Runner，含实测 index digest）由 release.yml 自动生成，见 GitHub Release
v0.15.1 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（1 个，镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| genet-deploy | 1.0.21 → **1.0.22** | `ghcr.io/ucm-system/argus-runner-genet-deploy:1.0.22` |

其余 10 个 Runner 版本不变，镜像随本版 tag 按各自 `runner.yaml.version` 构建。

## 1. Ingress 413 返回统一 JSON（#346）

- `values.yaml` 默认 `ingress.annotations` 增加
  `nginx.ingress.kubernetes.io/proxy-body-size: "0"`：关闭 nginx 在应用之前的 HTML 413，
  让超过 1 MiB 的请求进入 argusd，由应用返回统一 JSON 413 `VALIDATION_ERROR`；
- 同步修正 design 文档中的 `proxy-body-size: 8m` / 说明；
- 已有集群如果自定义 values 里写了 `proxy-body-size: "1m"`，仍会先被 nginx 拦截，升级时需改为 `"0"`
  或高于应用 1 MiB 限制的值。

## 2. 镜像标签接口分类（#348）

- 镜像名语法错误：400；
- 项目不存在、仓库不存在、无权限、认证失败分别归类；空 artifacts 时探测仓库详情，
  不再把不存在的仓库返回成 `available: true, tags: []`；
- 401/403 不再一律提示检查 `AG_HARBOR_USERNAME / AG_HARBOR_PASSWORD`；
- Harbor 对非管理员隐藏“项目不存在/无权访问”区别时，返回 `not_found` 并说明“不存在或无权访问”，
  不误报为凭据问题。

## 3. Pod 等待细阶段（#373）

- 等待卡 / 部署摘要 / 执行信息 / 日志空态统一细分：Pending、拉镜像/准备容器、
  容器启动失败、Running 但未就绪；旧快照仍走粗粒度兜底；
- 后端采集器 pods.json 与 `/deploy`、`/deploy/logs` 新增 Pod `phase` /
  `waiting_reason` / `waiting_message`、容器 `ready` / `state` / `waiting_reason` / `waiting_message`；
- genet-deploy 1.0.22 在 `deploy-state.json` 的 `pods[]` 写入 `phase`；
- 原始 phase / waiting 原因 / message 进入折叠诊断；`ContainerCreating` 无详细 message 时使用中性
  「正在准备容器」，Running 未就绪只说可能加载模型或等待就绪检查，不断言具体原因。

## 4. genet-deploy 403 归因（#377）

- 401 以及响应体明确指向 API Key/令牌/凭据的 403 → `genet_auth_failed`（退出码 2）；
- 非鉴权 403（资源池策略/配额/节点/队列等，如 `fullPool policy has no effective nodes`）→
  `DEPLOY_FAILED / genet_rejected`（退出码 1），保留 Genet 原文，提示检查队列、节点、资源池策略/配额，
  不再提示检查 API Key；
- POST、预检/记录查询 GET、轮询 GET 共用同一判定。

## 5. API 契约与查询校验（#378 / #380）

- offset 分页（`page`）返回 `next_cursor: null`；cursor 分页保持游标；
- `waiting.runners` 为空时返回 `[]` 而不是 `null`；
- `/api/v1/clusters` 严格校验 `limit`（1..200，默认 50）/ `cursor` / 未知参数，
  支持游标分页；Web `listClusters` 已跟随分页；
- 任务列表 / facets 等 query 字符串严格解码：非法 UTF-8、NUL、控制字符返回 400
  `VALIDATION_ERROR`，不再落 500；正常 Unicode 过滤保持可用。

## 升级注意

1. **Helm chart 0.15.0 → 0.15.1**；`server` 与 `mockLlm` 的 `tag` 跟随 `0.15.1`，`digest` 保持为空（按 tag 部署）。
2. **Runner**：仅 genet-deploy 从 1.0.21 升到 **1.0.22**（镜像随本版重建）；其余 Runner 版本不变。
   平台与 genet-deploy 建议同时升级。
3. **Ingress**：升级时检查 values 的 `ingress.annotations`；如仍为 `proxy-body-size: "1m"`，请改为 `"0"`，
   否则 >1MiB 请求仍会被 nginx 以 HTML 413 拒绝。
4. **API 行为变化**：`/api/v1/clusters` 无参数默认 limit=50 并使用 `next_cursor` 翻页；传入未知参数或非法
   cursor 返回 400；非法 UTF-8 / NUL / 控制字符过滤参数返回 400；offset 分页的 `next_cursor` 为 `null`；
   `waiting.runners` 空值为 `[]`；`/deploy`、`/deploy/logs` 的 Pod/容器新增等待细阶段字段（只增不改）。
5. **数据库**：本版无新增迁移。
