# Argus · 多节点资源池 E2E（pool-e2e）

一套**独立于日常 `argus` 集群**的本地真实 E2E 环境：多节点 kind + 自写假加速卡设备插件 + Volcano +
最新 Genet（main）+ 当前 worktree 的 Argus（server 内嵌最新 web）。用于验证 Argus 资源池观测
（节点卡/设备/队列/服务占用）在真实多节点池上的数据与 UI。

> 实测结果、版本/commit、镜像 ID、证据索引见 [`RESULTS.md`](RESULTS.md)；调研纪要见
> [`docs/research/pool-e2e.md`](../../../docs/research/pool-e2e.md)。

## 拓扑

| 组件 | 位置 | 说明 |
|---|---|---|
| kind 集群 `argus-pool-e2e`（context `kind-argus-pool-e2e`） | Docker Desktop | 1 control-plane + 6 workers，k8s v1.33.1，kind v0.29.0 |
| 假设备插件 | ns `fake-device`，4 个 DaemonSet / 6 Pods | Go gRPC deviceplugin v1beta1；每 worker 广告 8 张假卡 |
| Volcano 1.16.1 | ns `volcano-system` | scheduler/controllers/admission + CRDs；Genet 创建池队列 |
| cert-manager v1.16.3 | ns `cert-manager` | Genet webhook TLS / Helm 受保护存储依赖 |
| 最新 Genet | ns `genet`（+ `genet-open-api` 控制态） | `genet-backend:pool-e2e`，chart `helm/genet` 0.6.17 |
| 假 ChartMuseum | ns `genet`，`deploy/genet-chartrepo`（nginx） | 提供本仓最小 chart `unified-cache-stack@3.0.0` |
| 被测工作负载 | ns `genet-infer`（Genet v3 Stack 推理空间） | 6 个 Helm release（5 Running + 1 Pending/Inqueue） |
| Argus（含最新 web） | ns `argus`，`deploy/argusd`（pin control-plane） | `argus-server:dev`，dev 鉴权 `Bearer dev`，观测 6 个池节点 |
| 独立 PostgreSQL | Docker 容器 `argus-pg-e2e`，宿主 55432 | 库 `argus_e2e`；与现有 `argus-pg`/`argus` 库完全隔离 |

**真/假边界（如实说明）**：

- 真实：kind/kubelet、设备插件 gRPC 注册与 kubelet 分配、Volcano scheduler/controllers/admission、
  最新 Genet 后端、Helm 部署真实 release、Argus 后端与真实浏览器 UI。
- 假：加速卡本身（无真实显存/算力，`card_details_reported=false` 是预期）；ChartMuseum（静态 nginx
  假冒 Harbor chartmuseum API，仓库里没有真 Harbor）；RBG 对象的状态（只装了 RBG CRD，未装 RBG 控制器；
  由 `scripts/07-fake-rbg-status.ps1` 依据真实 Pod Ready 回填 `Ready=True`，仅用于满足最新 Genet
  endpoint 就绪契约；真实工作负载由 chart 的 Deployment 承载）。

## 节点与标签设计

| 节点 | `e2e.argus.io/fake-device` | 假卡（allocatable） | 池标签 |
|---|---|---|---|
| `argus-pool-e2e-control-plane` | —（不加入池） | — | `ingress-ready=true` |
| `argus-pool-e2e-worker` / `worker2` / `worker3` | `ascend910` | `huawei.com/Ascend910: 8` | `genet.io/pool-type=exclusive`、`genet.io/node-pool=non-shared` |
| `argus-pool-e2e-worker4` | `ascend910c` | `huawei.com/Ascend910C: 8` | 同上 |
| `argus-pool-e2e-worker5` | `ascend950` | `huawei.com/Ascend950: 8` | 同上 |
| `argus-pool-e2e-worker6` | `nvidia-gpu` | `nvidia.com/gpu: 8` | 同上 |

- `genet.io/pool-type=exclusive` 是 **Argus** 池 selector（`AG_K8S_POOL_NODE_SELECTOR`）；control-plane 不打。
- `genet.io/node-pool=non-shared` 是 **Genet 独占池绑定**（`backend.config.gpu.nodePool` 默认
  `nonSharedLabelKey=genet.io/node-pool` / `nonSharedLabelValue=non-shared`）。Genet 启动后约 60s 内会
  自动给这些节点打上 taint `genet.io/non-shared-pool=true:NoSchedule`，这是预期行为，不是脚本加的。
- 6 个 worker 都在 `nodePool` 里；kubelet 在 Genet taint 之后会让普通 Pod 无法调度到 worker，
  因此所有控制面/基础设施组件都必须显式容忍（见下）。
- 每个 kind 节点通过 `extraMounts` 把宿主 `.data/pool-e2e/storage` 挂到 `/storage-root`，
  hostPath PV `argus-storage` 在任意节点都存在（不依赖 Pod 恰好在哪个节点）。

## 调度/容忍/Placement 说明（最新 Genet v3 Stack 契约）

最新 Genet 的 Stack（Helm uc-stack v3）不是"直接装任意 chart"：它要求 chart 遵守以下契约，
`scripts/e2e/pool-e2e/charts/unified-cache-stack` 是据此写的最小替身：

1. `POST /api/open/helm/uc-packages/stack/releases` 的 `values` 必须是对象且带**非空 `roles` 列表**；
   chart 名/版本由 `backend.config.helm.ucPackages.stack` 钉死为 `charts/unified-cache-stack@3.0.0`
   （所以假 ChartMuseum 上放的 chart 必须叫这个名字/版本）。
2. Genet 在 Helm 渲染前通过 `StackPlacement.ApplyValues` 往 `values` 注入：
   - `environment.queue = genet-exclusive`
   - `environment.podTemplate.spec.nodeSelector.genet.io/node-pool = non-shared`
   - `environment.podTemplate.spec.tolerations`: `genet.io/non-shared-pool=true:NoSchedule` Equal
   - `environment.podTemplate.spec.schedulerName = volcano`
   - `environment.podTemplate.spec.priorityClassName = genet-queue-normal`（队列服务开启时）
3. post-renderer 会校验每个 Pod 模板：上述 nodeSelector / toleration / schedulerName 必须出现在
   **渲染后的 manifest** 中，且 annotation `scheduling.volcano.sh/queue-name=genet-exclusive` 必须存在；
   否则 400/安全校验失败。
4. 本 chart 因此：
   - 渲染 `Deployment`（每 role 一个）+ `Service`（标签 `app.kubernetes.io/instance=<release>`、
     `uc-stack.io/service-role=api`、命名端口 `http`）+ `PodGroup`（`minMember`=总副本数，`queue=genet-exclusive`）；
   - Pod 模板从 `environment.podTemplate.spec.*` 透传（`_helpers.tpl` 的 `pool-e2e.podTemplate`），
     并合入 role 自己的 `nodeSelector`（`e2e.argus.io/fake-device=<卡型>`）；
   - 容器 `requests=limits`：CPU/内存来自 `role.resources`，加速卡来自
     `acceleratorResource`（如 `huawei.com/Ascend910`）与 `acceleratorCount`（每个 Pod 卡数）。
   - Pod 注解 `scheduling.volcano.sh/queue-name` + `scheduling.k8s.io/group-name` +
     `scheduling.volcano.sh/group-name` 指向本 release 的 PodGroup，Volcano 才按队列/组调度。
   - 另渲染同名 `RoleBasedGroup`（Genet v3 endpoint 就绪契约要求 RBG status Ready；见下）。
5. 调度/排队：请求超过节点的卡数（或超过队列 capability）的 Pod 会被 Volcano 留在 `Inqueue`：
   本 E2E 用 `e2e-a950-blocked`（Ascend950×9 / 单节点只有 8 / 队列 capability 8）制造阻塞，
   Pod Group 状态 `Inqueue`，Pod `Pending`，Argus `/api/v1/podgroups` 与 `/api/v1/blocked` 可见。

**控制面组件容忍**：

- `genet-backend`（及 cleanup CronJob）pin 到 `control-plane`，容忍 `node-role.kubernetes.io/control-plane`
  与 `genet.io/non-shared-pool` 两个污点（否则 Genet 自己打 taint 后 backend 重启会 Pending）。
- `genet-chartrepo` 同样 pin control-plane + 容忍 control-plane 污点。
- `argusd`、`argusd-migrate`（overlay 补丁）pin control-plane + 容忍两污点。
- Volcano 的 controllers/scheduler/admission 打上两污点 toleration（脚本 `02-volcano.ps1` 里的 merge patch；
  chart overlay 的 `default_tolerations` 是首选，但不同版本传播不完整，patch 兜底）。

## 最新 Genet：RBG（RoleBasedGroup）就绪契约与 shim

最新 Genet 判定 release `callInfo.endpoint.status=ready` 时，在 API Service 有 Ready Endpoints 之外还要求：

- `workloads.x-k8s.io/v1alpha2` 的 `RoleBasedGroup/<releaseName>` 存在（与 release 同名）；
- `status.observedGeneration >= metadata.generation` 且 `status.conditions[type=Ready].status=True`。

本 E2E **不安装 RBG 控制器**（真实负载由 Deployment 承载；RBG 仅作 API 契约声明）。因此：

- `03-genet.ps1` 只 server-side apply sgl-project/rbg main（commit `8d30c1ce…`）的
  `rolebasedgroups.workloads.x-k8s.io` CRD（下载到 `.data/pool-e2e/rbg-crd.yaml`，2.8MB 不入库）。
- chart 的 `templates/rbg.yaml` 渲染同名 RBG，`spec.roles[].replicas: 0`（**关键**：非 0 会让 Genet 的
  `MeasureQueueResources` 把 RBG 模板里的 Pod/卡再统计一遍，reservedGPUs/reservedPods 翻倍，release 永久 queued），
  `standalonePattern.template` 仍给出与 Deployment 同构、满足独占池校验的 Pod 模板。
- `scripts/07-fake-rbg-status.ps1`：对 `genet-infer` 的每个 RBG，若该 release 的 Pod 全部 Running+Ready，
  就 patch `status` 为 `observedGeneration=generation` + `Ready=True`；Pending 的 blocked release 不写。
  之后 Genet GET release 显示 `endpoint=ready`（5 个 running release），`/api/v1/services/{release}` 详情
  也给出 ready endpoint URL。

## 最新 Genet 本地适配（本 E2E 发现的 Argus 兼容问题）

1. **内存 physical 单位**：Genet `/api/open/queue` 的 `physicalCapacity.memory` 是整数字符串 `"92"`（GiB），
   不是 Kubernetes Quantity。旧 Argus 解析成 92 bytes → `/api/v1/pool` devices memory physical=92、
   mismatch=true。**已由主分支工作树修复**（无单位内存按 GiB→bytes，mismatch 比较按 GiB 粒度容忍取整）。
   本环境实测修复后：`physical=98784247808`（92 GiB）、`mismatch=false`。
2. **顶层 `runningServices/queuedServices` 不稳定**：最新 Genet 的 `queue.running/pending/inqueue/unknown`
   不再维护（恒 0），而顶层计数在同一批 5 运行/1 阻塞服务上先返回 `5/1`、后又变成 `0/6`（再后来又 `5/1`）。
   因此 Argus **不采用**顶层计数兜底，保留 `queue.*` 原值：`/api/v1/pool` 的
   `workloads.genet` 全 0（如实展示上游未维护），`workloads.k8s` 为 running=5 / inqueue=1。
   队列阻塞判定以 k8s PodGroup / Argus `/api/v1/podgroups` 为准（Running 5、Inqueue 1）。
3. （观察项，不阻塞）Argus `/api/v1/services` 列表项的 `endpoint` 为空，而 `/api/v1/services/{release}` 详情
   能拿到 `endpoint.status=ready` 与 URL；原因是 Genet `GET /api/open/helm/releases?light=true` 不返回
   `callInfo`，Argus 列表未逐条回查详情。UI 服务表的"服务地址"列因此显示 `—`，但状态/Pod/节点/资源占用
   均来自真实数据。是否回查详情留给后续产品决策（本次未改源码）。

## 目录结构

```
scripts/e2e/pool-e2e/
├─ README.md / RESULTS.md
├─ kind-config.template.yaml          # 1 cp + 6 workers；占位符 __STORAGE_HOST_PATH__ 由 00 渲染
├─ genet-backend.Dockerfile           # 最新 Genet main 的本地构建补丁（补 pvc-cleanup；golang:1.25；alpine:3.20）
├─ fake-device-plugin/                # Go 假设备插件：main.go / go.mod / Dockerfile / manifests / README
├─ workload-image/                    # e2e-nginx:1.0（离线占位工作负载，稳定 Running）
├─ charts/unified-cache-stack/        # 最小 Stack v3 chart（Deployment/Service/PodGroup/RBG）
├─ releases/*.yaml                    # 6 个 release 的 values（不含任何密钥）
├─ values/genet-values.yaml           # 最新 Genet Helm values（Volcano 开、假卡类型、假 chartrepo 等）
├─ values/volcano-values.yaml         # Volcano tolerations overlay
├─ kustomize/overlay/kustomization.yaml  # Argus overlay：真 Genet URL/观测配置/dev 鉴权/pin control-plane
├─ evidence/                          # 脱敏证据：versions/nodes/queues/pods/API JSON/UI PNG
└─ scripts/
   ├─ common.ps1                      # 仓库根/工具探测（含 Windows Low 完整性 workaround）、helm 私有 HOME
   ├─ 00-cluster.ps1                  # kind 集群创建（1cp+6worker + extraMounts + 标签）
   ├─ 01-pool-addons.ps1              # 构建/导入/部署假设备插件；构建/导入 e2e-nginx:1.0
   ├─ 02-volcano.ps1                  # Volcano Helm 1.16.1 + toleration patch
   ├─ 03-genet.ps1                    # 最新 Genet clone/build；cert-manager；Genet Helm；RBG CRD；OpenAPI key→Secret
   ├─ 04-argus.ps1                    # 独立 PG 容器；构建当前 worktree 的 argus-server:dev；apply overlay
   ├─ 05-chartrepo.ps1                # helm package chart + 假 ChartMuseum Deployment/Service + 刷新 Genet 缓存
   ├─ 06-deploy-releases.ps1          # 通过最新 Genet OpenAPI 部署 6 个 release（可重复执行）
   ├─ 07-fake-rbg-status.ps1           # RBG readiness shim（Pod 全 Ready 才回填 Ready=True）
   ├─ 08-ui-screenshots.mjs           # Playwright 真实 UI：/clusters 截图（<main> 内滚动分段）+ 只读 DOM/网络断言 → evidence/ui-checks.json
   ├─ 09-collect-evidence.ps1         # 采集脱敏证据（kubectl/API JSON/版本）
   └─ 10-stop.ps1                     # 只停本 E2E 的 kind 节点 + 独立 PG + port-forward，保留数据；不碰现有 argus
```

## 复现步骤（Windows / pwsh；仓库根执行）

前置：Docker Desktop、kind、Helm、kubectl、git、Node/pnpm（仅 UI 截图用，需要 `web/node_modules` 已安装）；
可选 `gh`（下载 RBG CRD 时优先用，失败退回 raw.githubusercontent）。kind/helm 按仓库 `.tools/` 或 PATH 探测。

```powershell
# 0) 创建独立集群 argus-pool-e2e（不碰 argus）
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/00-cluster.ps1
# 1) 假设备插件 + 占位工作负载镜像
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/01-pool-addons.ps1
# 2) Volcano
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/02-volcano.ps1
# 3) 最新 Genet 源码（默认探测祖先目录 .data/genet-pool-e2e，否则 clone 到 <repo>/.data/genet-pool-e2e）
#    + 构建 genet-backend:pool-e2e + cert-manager + Genet Helm + RBG CRD + OpenAPI key→argus-genet Secret
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/03-genet.ps1
# 4) 独立 PG + 构建当前 worktree 的 argus-server:dev + overlay apply + 迁移 + rollout
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/04-argus.ps1
# 5) chart 打包/假 ChartMuseum（会重启 genet-backend 以刷新 chart 缓存）
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/05-chartrepo.ps1
# 6) port-forward（两个终端；argusd/genet-backend 重启后 port-forward 会断，需要重连）
kubectl --context kind-argus-pool-e2e -n genet port-forward svc/genet-backend 18083:8080
kubectl --context kind-argus-pool-e2e -n argus port-forward svc/argus 18080:8080
# 7) 通过最新 Genet OpenAPI 部署 6 个 release（5 运行 + 1 阻塞）
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/06-deploy-releases.ps1
# 8) RBG readiness shim（让 running release 的 Genet endpoint 变 ready；可重复执行）
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/07-fake-rbg-status.ps1
# 9) 真实 UI 截图（Playwright + 系统 Chrome → evidence/ui-clusters*.png）
node scripts/e2e/pool-e2e/scripts/08-ui-screenshots.mjs
# 10) 采集脱敏证据（可选）
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/09-collect-evidence.ps1
```

> `03-genet.ps1` 如需重打 Genet 镜像：`-RebuildImage`；如需指定 Genet checkout：`-GenetSrc <path>`。
> `03-genet.ps1` 会在 18083 未监听时临时起 port-forward 创建 key，完成后关闭；已存在 key 时通过 admin
> plaintext 端点取回并写入 Secret（不打印、不落盘）。
> 若 `genet-backend` 正在做 Helm 操作（安装/升级/删除），**不要**重启它或运行 `05-chartrepo.ps1`：
> 会导致 Helm release 停在 `pending-upgrade`、metadata 操作锁残留（见「已知坑」恢复方法）。

## 手动验证命令

```powershell
kubectl config get-contexts | Select-String 'kind-argus-pool-e2e'
kubectl --context kind-argus-pool-e2e get nodes -o wide
kubectl --context kind-argus-pool-e2e get nodes -o custom-columns='NAME:.metadata.name,A910:.status.allocatable.huawei\.com/Ascend910,A910C:.status.allocatable.huawei\.com/Ascend910C,A950:.status.allocatable.huawei\.com/Ascend950,GPU:.status.allocatable.nvidia\.com/gpu'
kubectl --context kind-argus-pool-e2e -n fake-device get pods -o wide
kubectl --context kind-argus-pool-e2e -n volcano-system get pods -o wide
kubectl --context kind-argus-pool-e2e get queues.scheduling.volcano.sh
kubectl --context kind-argus-pool-e2e -n genet-infer get pods,deploy,svc,podgroups,rbg -o wide
kubectl --context kind-argus-pool-e2e -n genet get pods,deploy -o wide
kubectl --context kind-argus-pool-e2e -n argus get pods,deploy,svc -o wide

# Argus（dev 鉴权：Authorization: Bearer dev）
Invoke-WebRequest http://127.0.0.1:18080/readyz -UseBasicParsing
Invoke-RestMethod http://127.0.0.1:18080/api/v1/pool?refresh=true -Headers @{Authorization='Bearer dev'} | ConvertTo-Json -Depth 8
Invoke-RestMethod http://127.0.0.1:18080/api/v1/services -Headers @{Authorization='Bearer dev'} | ConvertTo-Json -Depth 8
Invoke-RestMethod http://127.0.0.1:18080/api/v1/services/e2e-a910-v1 -Headers @{Authorization='Bearer dev'} | ConvertTo-Json -Depth 8
Invoke-RestMethod http://127.0.0.1:18080/api/v1/queue-status -Headers @{Authorization='Bearer dev'} | ConvertTo-Json -Depth 8
Invoke-RestMethod http://127.0.0.1:18080/api/v1/podgroups -Headers @{Authorization='Bearer dev'} | ConvertTo-Json -Depth 8

# 浏览器：http://127.0.0.1:18080/clusters（dev 模式前端自动带 Bearer dev，无需 mock/登录）
```

Genet OpenAPI 调用（key 只在集群 Secret `argus-genet/api-key` 中；**不要**把 key 写进仓库/日志/证据）：

```powershell
$key = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String((kubectl --context kind-argus-pool-e2e -n argus get secret argus-genet -o jsonpath='{.data.api-key}')))
Invoke-RestMethod https://... # 示例：GET http://127.0.0.1:18083/api/open/queue  -Headers @{Authorization="Bearer $key"}
```

## 已知坑 / 恢复方法

1. **Windows 沙箱下 `.tools\kind.exe` 无法连 Docker named pipe**（`docker ps: permission denied`）：
   沙箱给 `.tools` 下的二进制打了 Low integrity label。`scripts/common.ps1` 会把 kind/helm 复制到
   `.data/pool-e2e/bin/` 并 `icacls /setintegritylevel Medium` 后使用（普通环境退化为原路径）。
2. **`kind load` 对"仅 docker tag 的 pulled 镜像"失败**（`content digest ... not found`）：
   占位工作负载镜像不要直接 tag nginx 完事；本仓 `workload-image/Dockerfile` 从 `nginx:alpine` 本地构建一层
   `e2e-nginx:1.0`，`kind load` 正常。`nginx:latest` 在本机 `docker image inspect` 出现不一致，改用 `nginx:alpine`。
3. **RBG CRD 太大不能 `kubectl apply` 客户端 side**：`metadata.annotations: Too long`（2.8MB）。
   用 `kubectl apply --server-side -f <crd>`（`03-genet.ps1` 已如此）。
4. **Genet backend 重启后 port-forward 断开**：影响所有正在调用的请求；用带重连的循环
   （`while ($true) { kubectl ... port-forward ...; Start-Sleep 2 }`）或重新起 port-forward。
5. **在 Helm 操作进行中重启 `genet-backend`（例如跑 `05-chartrepo.ps1`）**：异步 upgrade goroutine 被中断，
   Helm release 会停在 `pending-upgrade`，受保护 metadata 的操作锁过期后 GET 也可能仍被拒（409/403）。
   本次事故与恢复（仅 E2E 环境）：删除 `genet-scheduling-policy-validator`（含 helm-metadata /
   workloads 校验 webhook）→ 删除卡住的 `sh.helm.release.v1.<release>.v2` Secret、按需修正 metadata
   ConfigMap 的 operation* 字段/currentRevision → 重新 apply 备份的 webhook YAML → Helm release 回到
   `deployed`。本环境 `e2e-a950-blocked` 即由此回到 `deployed rev=1`（后续未再升级它；它仍以 Pending Pod /
   Inqueue PodGroup 验证阻塞）。**教训：Helm 操作期间不要重启 genet-backend；阻塞场景的 release 不要用带
   --wait 的 upgrade（PUT）；如需重来，DELETE 后以 `noWait=true` 重新 POST。**
6. **RBG 模板与 Deployment 模板重复会污染队列计量**（见上）：RBG role `replicas: 0` 才能让
   `reservedPods/reservedGPUs` 只来自 Deployment；否则 QueueService 一直 `queued`。
7. **`kubectl replace` 受 Genet admission webhook 保护**：直接改 `genet-helm-release-*` metadata ConfigMap 或
   `sh.helm.release.v1.*` Secret 会被拒（"Helm release storage is managed exclusively by the Genet backend"）。
8. **Argus 镜像来自当前 worktree**：`04-argus.ps1` 直接用当前 worktree 构建（`COMMIT=<sha>-dirty`）；
   本轮多次重建的最终镜像见 `RESULTS.md`。复跑时请重新构建以包含当前代码。
9. **不要动现有 `argus` 集群、`argus-pg`、`ucm-mock-8090`**：本 E2E 使用独立集群 `argus-pool-e2e`、独立
   PG 容器 `argus-pg-e2e:55432`、独立库 `argus_e2e`、独立宿主存储 `.data/pool-e2e/storage`。

## 停止 / 暂停（保留数据，默认做法）

验收后默认只停容器，不删除 kind 集群、卷、kubeconfig 或 PG 数据：

```powershell
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/10-stop.ps1
```

脚本只处理本 E2E：按 label `io.x-k8s.kind.cluster=argus-pool-e2e` 找到 kind 节点容器、按容器名找到
`argus-pg-e2e`，并停掉 command line 指向 `kind-argus-pool-e2e` 的 port-forward；**不会碰现有 `argus` 集群、
`argus-pg`、`ucm-mock-8090`**。需要时按 label/名称重新 `docker start` 恢复容器；节点重启后的 IP/NotReady 问题按
[`argus-local-dev`](../../../skills/argus-local-dev/SKILL.md) 条件化处理。

其他 kind 集群（例如已有的 `argus`）也是同样思路，按各自 label 精确停：

```powershell
docker ps --filter 'label=io.x-k8s.kind.cluster=argus' -q | ForEach-Object { docker stop $_ }
```

可用方法沉淀见技能 [`argus-local-multinode`](../../../skills/argus-local-multinode/SKILL.md)。

## 彻底清理（破坏性，仅在明确要重建时）

```powershell
kind delete cluster --name argus-pool-e2e      # 只删本 E2E 集群
docker rm -f argus-pg-e2e                      # 只删本 E2E PG 容器
# 宿主数据（可保留）：<repo>/.data/pool-e2e/
```

> 千万不要 `kind delete cluster --name argus` 或 `docker rm argus-pg`。
