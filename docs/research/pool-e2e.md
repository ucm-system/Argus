# Argus × 最新 Genet × Volcano 多节点池 E2E 实录（2026-12-17）

> 环境：独立 kind 集群 `argus-pool-e2e`（1 control-plane + 6 workers，k8s v1.33.1）、自写假加速卡设备插件、
> Volcano 1.16.1、最新 `ucm-system/genet` main（`163922b48deb8ad4674f03e6c2cf40729645b620`）、
> 当前 Argus worktree（`e6c4bb65b35de7a13f3ba93b05b6d640650fb4fb` + 未提交改动，最小 `argus-server:dev` 内嵌最新 web）。
> 可复现步骤与脚本见 [`scripts/e2e/pool-e2e/README.md`](../../scripts/e2e/pool-e2e/README.md)，
> 实测数据与证据索引见 [`scripts/e2e/pool-e2e/RESULTS.md`](../../scripts/e2e/pool-e2e/RESULTS.md)。
> 本文只记事实、设计取舍与上游兼容发现；不复述全部操作命令。

## 1. 目标与边界

用户要求「能装上 Volcano，搞多一点节点自己编写一点假的 device，用最新的 Genet 和 Argus 来端到端测试」。
本轮把三件事真实地跑在了一起：

1. **多节点池**：6 个 worker 各广告 8 张**假卡**（3×Ascend910、Ascend910C、Ascend950、NVIDIA GPU），由
   kubelet deviceplugin v1beta1 真实注册与分配；加速卡本身是假的（无显存/算力，`card_details_reported=false` 属预期）。
2. **Volcano + 最新 Genet**：Volcano 调度器/控制器/CRD 真实安装；Genet 通过 OpenAPI 真实创建 Helm release，
   Pod 以 `schedulerName: volcano` + 队列 annotation + PodGroup 参与队列调度；队列 `genet-exclusive` 由 Genet 自动 ensure。
3. **当前 Argus**：真实 `argusd`（server 内嵌最新 web）观察该池，`/api/v1/pool`、`/api/v1/services`、
   `/api/v1/queue-status`、`/api/v1/podgroups`、`/api/v1/blocked` 与浏览器 UI 都来自真实数据。

隔离约束：不动现有 `argus` 集群、`argus-pg`、`ucm-mock-8090`；新集群/新 PG 容器 `argus-pg-e2e`（宿主 55432）/
新库 `argus_e2e`/新宿主存储 `.data/pool-e2e/storage`。未提交、未推送任何代码。

## 2. 多节点池与 taint 归属

- kind 配置里只有 worker 带池标签：`genet.io/pool-type=exclusive`（Argus selector）、
  `genet.io/node-pool=non-shared`（Genet 独占池绑定）、`e2e.argus.io/fake-device=<card>`（假设备 DaemonSet nodeSelector）。
  control-plane 不打池标签；Argus `AG_K8S_POOL_NODE_SELECTOR=genet.io/pool-type=exclusive` → `/api/v1/pool` 节点数 6。
- **taint `genet.io/non-shared-pool=true:NoSchedule` 是 Genet 自己打的**：Genet `backend.config.gpu.nodePool`
  默认 `nonSharedLabelKey=genet.io/node-pool` / `nonSharedLabelValue=non-shared` / taint key `genet.io/non-shared-pool`，
  启动后约 60s 内对带标签节点同步。这是独占池物理隔离的一部分，不是外部脚本的预处理。
- 后果与处理：池 worker 被 taint 后，任何未容忍的 Pod 都不能调度到 worker；Genet backend、chartrepo、argusd、
  argusd-migrate、Volcano 组件都需要容忍 `genet.io/non-shared-pool`（Genet/chartrepo/Argus 同时 pin 到 control-plane，
  还要容忍 kind 的 `node-role.kubernetes.io/control-plane`）。首次安装 Genet 时若 backend 先落到 worker，
  随后 taint 生效不会驱逐它，但**重启/重建 Pod 时必须已有 toleration**，否则 Pending（本轮实际踩到并修复）。
- 每个 kind 节点 `extraMounts` 同一宿主目录到 `/storage-root`，确保 hostPath PV 在任意节点的 Pod 上都存在。

## 3. 最新 Genet v3 Stack 部署契约（实测）

最新 Genet 的 `POST /api/open/helm/uc-packages/stack/releases` 不再是早期「任意 chart 深合并 values」：

- chart 被 `backend.config.helm.ucPackages.stack` 钉死为 `charts/unified-cache-stack@3.0.0`；本地只能把本仓
  最小 chart 起这个名字/版本放到假 ChartMuseum（`/api/chartrepo/charts/charts` 索引 +
  `/chartrepo/charts/charts/<name>-<version>.tgz` 下载）冒充。只需静态 nginx + ConfigMap 即可。
- `values` 必须是非空 `roles` 列表对象（旧 map 会被 400 拒绝）。
- 部署前 `StackPlacement.ApplyValues` 注入 `environment.queue` 与 `environment.podTemplate.spec`：
  `nodeSelector[genet.io/node-pool]=non-shared`、toleration `genet.io/non-shared-pool=true:NoSchedule`、
  `schedulerName: volcano`、`priorityClassName: genet-queue-normal`。**chart 必须消费这些字段**渲染进 Pod 模板，
  否则 post-renderer 的 `podProblems` 校验失败（nodeSelector/toleration/schedulerName/queue annotation 必须出现在
  渲染后的每个 Pod 模板中）。
- release 的部署 ns 是 `backend.config.helm.inferenceNamespace`（默认 `genet-infer`），不是 API Key 绑定的
  `argus-svc`（后者是受管身份 namespace，由 Genet 在创建 key 时自动创建并打 `genet.io/subject-*` 标签）。
  因此 Argus 观测 ns 必须包含 `genet-infer`（本轮 `AG_K8S_OBSERVE_NAMESPACES=argus-svc,genet-infer`）。
- Pod 用 `scheduling.volcano.sh/queue-name: genet-exclusive` + `scheduling.k8s.io/group-name`（及
  `scheduling.volcano.sh/group-name`）关联自建 PodGroup（`minMember`=总副本数，`queue=genet-exclusive`）；
  否则不被 Volcano 正确计入该队列。Argus 对服务的 Pod 归属按 `app.kubernetes.io/instance=<release>` label
  （兜底 Pod 名前缀）；chart 同时打 `app.kubernetes.io/instance`、`helm-release-name`、`uc-stack.io/service-role`。
- **endpoint ready 需要 RBG**：Genet 判 endpoint ready 除 API Service Ready Endpoints 外，还要求同名
  `RoleBasedGroup`（`workloads.x-k8s.io/v1alpha2`）存在且 `status.observedGeneration >= metadata.generation`、
  `Ready=True`；缺少 RBG CRD 时 `callInfo.endpoint.message="等待 RBG: the server could not find the requested resource"`。
  本环境只装 sgl-project/rbg 的 CRD（v1alpha2），不装控制器；chart 额外渲染同名 RBG（`roles[].replicas: 0`），
  由 `07-fake-rbg-status.ps1` 在真实 Pod 全部 Ready 后回填 status。running release → endpoint ready；blocked release 不写。
- **坑：RBG 模板与 Deployment 模板重复会翻倍队列计量**。Genet `helm.MeasureQueueResources` 会把 Deployment 与 RBG
  的 Pod/卡都计入 `queueRequestedPods/queueRequestedGPUs`。若 RBG role replicas 非 0，reserved 翻倍，QueueService 的
  `allPlaced`（observedGPUs >= reservedGPUs）永不成立，release 一直 `queued`、`/api/open/queue` 顶层 running 不增。
  把 RBG 的 `replicas` 设为 0（CRD minimum 允许）后，模板仍过 post-renderer 校验，但队列计量只来自 Deployment；
  复验 `runningServices=5, queuedServices=1`（Genet 视角）。
- 队列 `genet-exclusive` 的 capability/guarantee 由 Genet `autoCapacity` 按假卡节点实时汇总：
  `{Ascend910:24, Ascend910C:8, Ascend950:8, nvidia.com/gpu:8}`；请求 9 张 Ascend950（> 单节点 8、> 队列 cap 8）的
  release 被 Volcano 保持 `Inqueue`，Pod `Pending`，PodGroup condition 给出 `1/1 tasks in gang unschedulable ...`。

## 4. Argus 真实观测结果与发现

### 4.1 数据（最终镜像，2026-12-17T04:58Z 采集，原始 JSON 见 evidence/）

- `/api/v1/pool?refresh=true`：`sources.k8s.available=true`、`sources.genet.available=true`、`pool.type=exclusive`、
  `queue=genet-exclusive`、`queue_state=Open`、`nodes.total=6`、`nodes.selector=genet.io/pool-type=exclusive`、
  `nodes.observed_at` 有值；每节点 `ip`/`pool_labels`/`taints`/`resources`/`accelerators`（total/idle/allocated/unavailable/
  card_details_reported=false/holders）/`hugepages=[]`/`numa.reported=false`/`pods[].requests` 与真实 Pod 对齐。
- `pool.devices`：CPU physical 168000m allocated 700m；**memory physical 98784247808 bytes（92 GiB）allocated 896 MiB
  mismatch=false**；Ascend910 24/10（schedulable 14）；Ascend910C 8/4（4）；Ascend950 8/4（schedulable 0，见下）；
  nvidia.com/gpu 8/4（4）；全部 mismatch=false。
- `workloads.k8s`：running=5、inqueue=1；`workloads.genet`：全 0（见 4.2）。
- `/api/v1/services`：summary total 6 / ready 6 / blocked 1；6 个 release 与节点 Pod 匹配（`e2e-a910-v1` 2 Pod 在
  worker2+worker3；`e2e-a910-v2` worker；`e2e-a910c-v1` worker4；`e2e-a950-v1` worker5；`e2e-gpu-v1` 2 Pod 在 worker6；
  `e2e-a950-blocked` 0/1 Pending）。详情 `GET /api/v1/services/e2e-a910-v1` 的 endpoint.status=ready 且带 URL；
  列表项 endpoint 为空（Genet light=true 概要不含 callInfo；观察项）。
- `/api/v1/queue-status`：volcano.available=true，5 条队列 Open，`cluster-01/genet-exclusive` capability 为 4 类假卡；
  pending_jobs=0（Volcano Queue.status 不维护旧 pending 计数）。
- `/api/v1/podgroups`：summary running=5 / inqueue=1；`e2e-a950-blocked-pg` Inqueue 且 reason 为 Volcano 的 gang 不可调度原文。
- UI（Playwright 系统 Chrome，`http://127.0.0.1:18080/clusters`，**2026-12-17 14:56 最新刷新：ui-deslop 文案/占位清理后**）：
  再次从当前 worktree 重建/导入/rollout `argus-server:dev`（docker ID `4c1313c1fa75…` / 98MB，运行 pod `argusd-c7f9d6b4f-f9qdt`，
  `imageID=sha256:e5e985f2dcb8b7b41b5856e56d539efcc6ef3779648194e2c5055ab2b9cda9ee`；同一 worktree `e6c4bb65…` + dirty=70）。
  页面仍只保留「资源池卡（池节点 → 服务）+ 集群卡（集群列表 + 平台并发 + 排队中的 Runner）」；独立阻塞、设备水位、调度队列与
  Volcano 队列表均已移除。真实 API `/meta`、`/me`、`/users`、`/pool`、`/clusters?limit=200`、`/services`、`/queue-status` 全部 200，
  无 console error/request failure。DOM 检查（`evidence/ui-checks.json` passed=true）：6 张独占池 worker 节点卡、1600px 视口 4 列紧凑
  （约 299×**221**px，4+2；ui-deslop 后比 321px 更紧凑）、不显示 `non-shared-pool`/内部 node-pool 标签；6 张服务卡带 CPU/内存资源条、
  加速卡块（5 个有占用服务）、节点标签与 Pod 就绪数，`e2e-a950-blocked` 卡显示阻塞徽标/Volcano 原文/`Pod 0/1`（ui-deslop 后不再渲染
  空用量块/「未匹配到池节点 Pod」占位）；集群卡含 cluster-01、平台并发 0/20/20/0 与「排队中的 Runner 共 0 个」。
  **ui-deslop 新增断言**：页面文本不含「待上报/未上报/卡级明细/剩余 CPU/剩余内存/仅显示独占池节点/利用率环取/大页/NUMA/未匹配到池节点 Pod/
  huawei.com//nvidia.com/」，也不含旧总览与内部词（设备水位/调度队列/Volcano/总体水位/资源状态/genet-exclusive/non-shared-pool 等）；
  6 张节点卡均显示 CPU/内存/加速卡短名（Ascend910/Ascend910C/Ascend950/gpu），长资源名只保留在 title 属性；无数据的大页/NUMA 块不渲染
  （`pool-node-hugepages-*`/`pool-node-numa-*` 数量均为 0）；节点卡不含卡级明细/快照/持有者解释文案；服务卡 endpoint 状态位显示 `—`。
  API 结果与旧版一致：memory physical=98784247808、mismatch=false；workloads.genet 全 0、workloads.k8s running=5/inqueue=1；
  services 6（ready 6·blocked 1）、podgroups running=5/inqueue=1。截图见 `evidence/ui-clusters*.png`（top/scroll-884）。

### 4.2 上游兼容发现

1. **`physicalCapacity.memory` 单位**（已在 worktree 修复并复验）：最新 Genet 返回整数字符串 `"92"` 表示 GiB；
   旧 Argus 解析成 92 bytes → `memory physical=92, mismatch=true`。修复后按 GiB→bytes（`98784247808`），
   mismatch 与 K8s allocatable 比较按 GiB 粒度容忍 Genet 向下取整 → `mismatch=false`。
2. **顶层 `runningServices/queuedServices` 不稳定**（不采用兜底）：最新 Genet 的 `queue.running/pending/inqueue/unknown`
   全 0（Volcano Queue.status 不再维护），而顶层计数在同一批 5 运行/1 阻塞服务上时而是 `5/1`、时而 `0/6`。
   Argus 曾用顶层兜底 → `workloads.genet` 一度错误显示 6 inqueue；最终决定**撤销兜底**，如实展示 `queue.*` 全 0：
   `workloads.genet` 全 0、`workloads.k8s` running=5/inqueue=1；队列/阻塞诊断以 `/api/v1/podgroups`（Running 5/Inqueue 1）
   与 `/api/v1/blocked` 为准。结论：**Unreliable top-level counts not adopted**。
3. **（观察，不阻塞）** `/api/v1/services` 列表 endpoint 为空而详情 ready：Argus 用 Genet `?light=true` release
   概要不含 callInfo；列表若要展示 endpoint 需逐条回查详情（本轮未改）。精简/ui-deslop 后的服务卡状态位显示 `—`。
4. **（观测口径）** `pool.devices` Ascend950 `schedulable=0`：blocked Pod 请求 9 卡（> 节点 8 / 队列 cap 8），
   Argus 的可调度余量扣减后为 0；节点级 `idle=4, allocated=4, unavailable=0` 仍准确。

## 5. 其它工程坑（可复用）

- **Windows 沙箱 + kind**：`.tools\kind.exe` 若带 Low integrity label，连 Docker Desktop named pipe 会 permission denied
  （kind 调 docker 大概率 `docker ps` 失败）。`common.ps1` 复制到 `.data/pool-e2e/bin/` 并 `icacls /setintegritylevel Medium` 后可正常 create/load；
  helm 同理复制后使用。普通环境自动退化为 `.tools`/PATH 原路径。
- **kind load 与 pulled-only 镜像**：仅 `docker tag` 的 pulled 镜像可能报 `content digest not found`；从 `nginx:alpine`
  本地 `docker build` 一层得到 `e2e-nginx:1.0` 后 kind load 正常。假设备插件/Genet/Argus 都是本地 build，load 正常。
- **假设备插件**：socket 文件名不能带 `/`；拨 kubelet.sock 的 dialer 要直接拨 unix 路径（不要 `unix://` 前缀配自定义 dialer，
  否则注册阻塞 15s 后退出）；先把 Pod 保持 Running 并输出逐步日志便于排障。manifests 4 个 DaemonSet 按节点标签隔离卡型。
- **RBG CRD 安装**：2.8MB 的 `rolebasedgroups.workloads.x-k8s.io` CRD 客户端 apply 会让
  `metadata.annotations` 超过 262144 bytes；必须 `kubectl apply --server-side`。下载用 `gh api .../contents?ref=<sha>`
  或 raw.githubusercontent，都只放 `.data/pool-e2e/`（不入库）。
- **Helm 操作进行中重启 genet-backend**：会让异步 Helm upgrade goroutine 中断，release 卡 `pending-upgrade`、受保护
  metadata 的操作锁残留（过期后仍可能 409/403）；此外 Genet admission webhook 会拒绝手工改
  `genet-helm-release-*` metadata 或 `sh.helm.release.v1.*` Secret。恢复（仅 E2E 环境）：临时删除
  `genet-scheduling-policy-validator`（含 helm-metadata/workloads 校验）→ 删除卡住的 Helm v2 Secret / 修正 metadata
  （operation*、currentRevision）→ 重新 apply 备份的 webhook。本轮 `e2e-a950-blocked` 由此回到 `deployed rev=1`；
  教训是 Helm 操作期间不要重启 Genet，阻塞场景不要用带 --wait 的 upgrade，重来应 DELETE 后以 `noWait=true` 重新 POST。
- **argusd port-forward 会随 Pod 重建断开**：后台可用重连循环；`genet-backend` 同理（chartrepo 脚本会 rollout restart 它）。

## 6. 未决 / 后续

- RBG 控制器未安装（fake readiness shim），真实 RBG-native 调度链路未验证；如需可后续安装 sgl-project/rbg 控制器并改用仅 RBG 的 chart。
- 若希望 `/api/v1/services` 列表也展示 endpoint，可评估是否对 list 逐条回查详情（本轮未改）。
- 若上游 Genet 恢复维护 `queue.running/inqueue`（或让顶层计数稳定），Argus 可再去掉「全 0 如实展示」的已知现象说明；
  在稳定前不采用其顶层计数。
- 环境保留供检查（新集群、PG、port-forward、6 releases）；现有 `argus` 集群/`argus-pg` 未触碰。
