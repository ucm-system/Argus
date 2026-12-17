# pool-e2e · 实测结果与证据（2026-12-17）

> **环境状态（2026-12-17 验收后）**：kind 集群 `argus-pool-e2e` 与既有 `argus` 的节点容器、独立/现有 PG 与
> mock 容器、port-forward 均已 `docker stop`（保留容器/卷/数据，未删除集群）。需要复查时按
> [`README.md`](README.md) 重建/恢复并重新 port-forward；本文记录的是停止前实际运行时的集群/API/浏览器结果，
> 不含 API key 等任何密钥；原始脱敏证据在 [`evidence/`](evidence/)。

## 结论

- **多节点池**：独立 kind 集群 `argus-pool-e2e`（1 control-plane + 6 workers，k8s v1.33.1）创建成功；
  自写 Go 假设备插件（deviceplugin v1beta1 gRPC）在 6 个 worker 上注册成功并各广告 8 张假卡：
  3×`huawei.com/Ascend910`、1×`huawei.com/Ascend910C`、1×`huawei.com/Ascend950`、1×`nvidia.com/gpu`（共 48 张）。
  `kubectl get nodes` allocatable 与 `GET /api/v1/pool` 的设备总量一致。
- **Volcano**：Helm chart 1.16.1 安装成功，vc-scheduler / vc-controllers / vc-admission Running；
  `queues.scheduling.volcano.sh` / `podgroups.scheduling.volcano.sh` 等 CRD 就绪；Genet 自动 ensure 了
  `genet-shared` / `genet-exclusive` / `genet-baremetal` 队列，`genet-exclusive` 的 capability 与 guarantee 为
  `{Ascend910:24, Ascend910C:8, Ascend950:8, nvidia.com/gpu:8}`。
- **最新 Genet**：`ucm-system/genet` main `163922b48deb8ad4674f03e6c2cf40729645b620`（2026-12-14）本地构建并
  部署成功（chart `helm/genet` 0.6.17，`genet-backend:pool-e2e`）；OpenAPI 创建 key（ns `argus-svc`，
  poolType `exclusive`，scope `write`），明文只在 `argus` namespace 的 `argus-genet` Secret。
- **当前 Argus**：worktree `e6c4bb65b35de7a13f3ba93b05b6d640650fb4fb` + 未提交改动（server + 全站视觉升级 +
  `/clusters` 精简 + ui-deslop 文案清理后的最新 web + Genet 兼容修复）构建的 `argus-server:dev` 部署成功；迁移到 schema 12，`/readyz` = 200；独立 PG `argus_e2e`。
  **2026-12-17 14:56 最新刷新（ui-deslop）**：按 ui-deslop 规则清理可见 AI 文案/占位后，再次从当前 worktree 重新构建/导入/rollout，
  并重跑真实 UI 检查与截图（见 §5）；此前 14:09 的全站视觉升级 + `/clusters` 精简刷新结果仍成立（API 数值未变）。
- **真实工作负载**：通过最新 Genet OpenAPI（`POST /api/open/helm/uc-packages/stack/releases`）部署 6 个 Helm
  release：**5 个 Running 且 Genet endpoint=ready**（覆盖 4 种卡型），**1 个 Pending/Inqueue**（请求 Ascend950×9，
  单节点与队列 capability 均只有 8）。Pod 由 Volcano 调度到对应假卡 worker，Argus API 与真实 UI 显示正确数据。
- **最新 Genet 适配**：本轮在真实环境发现并复验了 2 个 Argus 兼容问题（内存单位、顶层队列计数不稳定），
  主分支工作树已修复；修复后 `pool` 的 memory physical=92GiB/bytes、`mismatch=false`，`workloads.genet` 如实
  全 0、`workloads.k8s` running=5/inqueue=1。详见下文「最新 Genet 适配发现」。

## 版本 / 镜像 / commit

| 项 | 值 | 证据 |
|---|---|---|
| date | 2026-12-17（UTC 04:58 初次采集；14:09 全站视觉升级/精简刷新；**14:57 ui-deslop 最终刷新采集**；本地 +08:00） | `evidence/versions.txt` |
| Argus commit | `e6c4bb65b35de7a13f3ba93b05b6d640650fb4fb`（v0.15.1）；worktree dirty（70 个改动/新增，含未提交的全站视觉升级、`/clusters` 精简、ui-deslop 文案清理、Genet 兼容修复；未提交/未推送） | `evidence/versions.txt` |
| Argus 镜像（最终，ui-deslop） | `argus-server:dev`（当前 worktree，前端内嵌；**14:51 ui-deslop 后重建**），docker 镜像 ID `4c1313c1fa75…` / 98MB（RepoDigest `argus-server@sha256:4c1313c1fa755b2be7b42b58de0c7ecf5f3cbfcb4358c944c3c18cabdc68a410`）；运行中 argusd 的 `imageID=sha256:e5e985f2dcb8b7b41b5856e56d539efcc6ef3779648194e2c5055ab2b9cda9ee` | `evidence/versions.txt`、`evidence/argus-pods.txt` |
| Argus pod | `argusd-c7f9d6b4f-f9qdt`（1/1 Running，pin control-plane） | `evidence/argus-pods.txt` |
| Genet commit | `163922b48deb8ad4674f03e6c2cf40729645b620`（ucm-system/genet main，2026-12-14，`feat: 支持整机概览双指与滚轮缩放…`） | `evidence/versions.txt` |
| Genet 镜像 | `genet-backend:pool-e2e`（从该 commit 源码构建：golang:1.25-alpine → alpine:3.20；含新增的 `pvc-cleanup` 二进制；manifest list `sha256:5869751c150e…`，运行 pod `imageID=sha256:c0b6a724c36b6e5a57d578e5190ba599f2660ea1cb1dc0b391451b6e20d2738b`） | `evidence/versions.txt`、`genet-build.log`（.data） |
| Genet chart | `helm/genet` version 0.1.0 / appVersion 0.6.17 | `.data/genet-pool-e2e/helm/genet/Chart.yaml` |
| RBG CRD | `rolebasedgroups.workloads.x-k8s.io`（v1alpha2，sgl-project/rbg main `8d30c1cebeec264617b4de1eb7eab519536fb045`；只装 CRD，无控制器） | `evidence/volcano-crds.txt` 之外见 `kubectl get crd rolebasedgroups…` |
| kind / kubectl / helm | kind v0.29.0 (go1.24.2 windows/amd64) / kubectl client v1.36.1 / helm v3.16.4+g7877b45 | `evidence/versions.txt` |
| Volcano / cert-manager | chart 1.16.1 / v1.16.3 | `evidence/volcano-pods.txt`、`.data/pool-e2e/certmanager-install.log` |
| 其它镜像 | `argus-fake-device-plugin:dev`（docker ID `6db9852a26f1…`，29.4MB）；`e2e-nginx:1.0`（docker ID `14013b409162…`，102MB） | `evidence/versions.txt` |

## 1) 多节点 kind + 假设备

集群：kind `argus-pool-e2e`（context `kind-argus-pool-e2e`），k8s v1.33.1，1 control-plane + 6 workers；
每个节点 `extraMounts` 同一宿主 `.data/pool-e2e/storage` → `/storage-root`。完整节点表见
`evidence/nodes-wide.txt`、标签见 `evidence/nodes-labels.txt`、taints 见 `evidence/nodes-taints.txt`。

allocatable（`kubectl get nodes -o custom-columns=...`，`evidence/nodes-allocatable-fake-devices.txt`）：

| 节点 | Ascend910 | Ascend910C | Ascend950 | nvidia.com/gpu | CPU | Memory |
|---|---|---|---|---|---|---|
| argus-pool-e2e-control-plane | — | — | — | — | 28 | 16179252Ki |
| argus-pool-e2e-worker | **8** | — | — | — | 28 | 16179252Ki |
| argus-pool-e2e-worker2 | **8** | — | — | — | 28 | 16179252Ki |
| argus-pool-e2e-worker3 | **8** | — | — | — | 28 | 16179252Ki |
| argus-pool-e2e-worker4 | — | **8** | — | — | 28 | 16179252Ki |
| argus-pool-e2e-worker5 | — | — | **8** | — | 28 | 16179252Ki |
| argus-pool-e2e-worker6 | — | — | — | **8** | 28 | 16179252Ki |

- 假设备插件 6 个 Pod 全部 1/1 Running（`evidence/fake-device-pods.txt`），注册日志
  （`evidence/fake-device-registration-logs.txt`）：每个卡型都输出
  `registered <resource> with kubelet (endpoint=..., devices=8)`。
- 注册期间遇到并修复的两个坑：socket 文件名里资源含 `/` 导致 bind 失败；`unix://` 前缀 + 自定义 dialer 导致
  拨 kubelet 超时。修正后完整实现见 `fake-device-plugin/main.go`。
- Genet 启动后自动把 6 个 worker 打上 `genet.io/non-shared-pool=true:NoSchedule`（`evidence/nodes-taints.txt`）；
  control-plane 仅保留 kind 默认 `node-role.kubernetes.io/control-plane:NoSchedule`，不计入池（`pool.nodes.total=6`）。

## 2) Volcano

- 组件（`evidence/volcano-pods.txt`）：`volcano-admission` 1/1、`volcano-controllers` 1/1、`volcano-scheduler` 1/1
  Running（另有 `volcano-admission-init` Completed）；CRD 列表见 `evidence/volcano-crds.txt`
  （`podgroups`、`queues`、`jobs`、`jobflows` 等）。
- 队列（`evidence/volcano-queues.txt`，Genet 自动 ensure）：
  - `genet-exclusive`：weight 4, state Open, capability=`map[huawei.com/Ascend910:24 huawei.com/Ascend910C:8 huawei.com/Ascend950:8 nvidia.com/gpu:8]`，
    guarantee 同能力（由 autoCapacity 根据 6 个假卡 worker 实时汇总）。
  - `genet-shared`（weight 5）、`genet-baremetal`（weight 1）、`default`/`root`。
- PodGroup（`evidence/volcano-podgroups.txt`）：`e2e-a910-v1-pg`、`e2e-a910-v2-pg`、`e2e-a910c-v1-pg`、
  `e2e-a950-v1-pg`、`e2e-gpu-v1-pg` → `Running`；`e2e-a950-blocked-pg` → `Inqueue`
  （describe 原文：`1/1 tasks in gang unschedulable: pod group is not ready, 1 Pending, 1 minAvailable; Pending: 1 Unschedulable`，
  见 `evidence/podgroup-blocked-describe.txt`）。
- 调度链路验证：每个重建/升级出来的 Pod 都带 `schedulerName: volcano`、`scheduling.volcano.sh/queue-name: genet-exclusive`
  和 `scheduling.*/group-name: <release>-pg`（manifest 见 `evidence/genet-infer-resources.txt` 对应的 Deployment/PodGroup），
  因此是 Volcano 而非 kube-scheduler 完成放置。

## 3) 最新 Genet + 部署的 releases

Genet ns `genet`：`genet-backend` 1/1 Running（pin control-plane），`genet-chartrepo` 1/1 Running（nginx，假 ChartMuseum）。
Helm release `genet` rev 2（upgrade 后）；chart 缓存日志 `Chart cache refreshed {refreshedProjects:1, failedProjects:[], totalChartsInCache:1}`。
OpenAPI key：list 中仅 `argus-e2e`（id `ak_1797482442012943815_4133c00261f1`，namespace `argus-svc`，poolType `exclusive`，
scope `write`；keyPreview 不在此记录）；明文只在 Secret `argus/argus-genet` 的 `api-key` 键（51 字节，`gk_` 前缀），
未出现在任何仓库文件、证据或日志里。`argus-svc` namespace 由 Genet 首次创建并带
`genet.io/managed=true`、`genet.io/subject-type=apikey`、`genet.io/subject-id=ak_…` 标签。

Release 列表（`evidence/genet-releases.json`、`evidence/genet-infer-resources.txt`）：

| release | values（`releases/<name>.yaml`） | Pod 节点 | Pod 状态 | Helm status/rev | Genet endpoint |
|---|---|---|---|---|---|
| `e2e-a910-v1` | Ascend910 ×3/卡 ×2 副本 = 6 卡 | worker2、worker3 | 2/2 Running | deployed rev3 | **ready**（`http://e2e-a910-v1-api.genet-infer.svc.cluster.local:18080`） |
| `e2e-a910-v2` | Ascend910 ×4/卡 ×1 副本 = 4 卡 | worker | 1/1 Running | deployed rev3 | **ready** |
| `e2e-a910c-v1` | Ascend910C ×4/卡 ×1 副本 = 4 卡 | worker4 | 1/1 Running | deployed rev3 | **ready** |
| `e2e-a950-v1` | Ascend950 ×4/卡 ×1 副本 = 4 卡 | worker5 | 1/1 Running | deployed rev3 | **ready** |
| `e2e-gpu-v1` | nvidia.com/gpu ×2/卡 ×2 副本 = 4 卡 | worker6（2 Pod） | 2/2 Running | deployed rev3 | **ready** |
| `e2e-a950-blocked` | Ascend950 ×9/卡 ×1 副本 = 9 卡（> 单节点 8、> 队列 capability 8） | —（未调度） | 0/1 Pending | deployed rev1 | pending（`Inqueue` PodGroup） |

- 资源合计：Ascend910 10/24、Ascend910C 4/8、Ascend950 4/8、nvidia.com/gpu 4/8；Pod 共 7 个（6 个 Running + 1 个 Pending）。
- 5 个 running release 的 RBG（`evidence/rbg-status.txt`）`GENERATION=2, OBSERVED=2, READY=True`（由
  `scripts/07-fake-rbg-status.ps1` 在真实 Pod Ready 后回填）；blocked release 的 RBG 不写 Ready。
- 最新的 Genet v3 Stack 契约细节、placement/toleration、RBG shim 以及 chart 实现见 [`README.md`](README.md)。
- 说明：`e2e-a950-blocked` 在尝试升级到 RBG-enabled chart 时，因 Helm upgrade 对无法就绪的 release 挂起 +
  期间 `genet-backend` 重启导致 `pending-upgrade`；按 README「已知坑 5」恢复为 `deployed rev=1`（原始 chart 版本，
  Pod 仍 Pending、PodGroup 仍 Inqueue）。5 个 running release 均已升级到 rev3（`RBG replicas:0` 修复后 endpoint ready）。

## 4) 当前 Argus 实测 API（真实后端 + 真实数据）

完整 JSON 在 `evidence/pool.json`、`services.json`、`queue-status.json`、`podgroups.json`、`blocked.json`。

### `GET /api/v1/pool?refresh=true`（Bearer dev）

- `generated_at=2026-12-17T04:58:46.371730115Z`；`sources.k8s.available=true`，`sources.genet.available=true`（均 stale=false）。
- `pool.type=exclusive`、`queue=genet-exclusive`、`queue_state=Open`、`scheduler=volcano`、`queue_present=true`、`devices_known=true`；
  `pool.nodes.total=6`、`pool.nodes.selector="genet.io/pool-type=exclusive"`、`pool.nodes.observed_at=2026-12-17T04:58:46.351277591Z`。
- `pool.workloads`：
  - `genet`: `{running:0, pending:0, inqueue:0, unknown:0, completed:0}`（**如实反映最新 Genet queue.status 未维护**；见「适配发现 2」）。
  - `k8s`: `{running:5, pending:0, inqueue:1, unknown:0, completed:0}`。
- `pool.allocated`：`{cpu:"700m", memory:"896Mi", pods:"7"}`；节点上 7 个 Pod 的 requests 与真实 Pod 对齐。
- `pool.devices`（6 类）：

| type | physical | quota | allocated | schedulable | mismatch |
|---|---|---|---|---|---|
| cpu | 168000 (millicores) | -1 | 700 | 165080 | false |
| memory | **98784247808** (92 GiB) | -1 | 939524096 (896 MiB) | 97058611200 | **false** |
| huawei.com/Ascend910 | 24 | 24 | 10 | 14 | false |
| huawei.com/Ascend910C | 8 | 8 | 4 | 4 | false |
| huawei.com/Ascend950 | 8 | 8 | 4 | 0 | false |
| nvidia.com/gpu | 8 | 8 | 4 | 4 | false |

- `pool.nodes.items[]`（6 个池节点，每节点 `ip`/`pool_labels`/`taints`/`resources`/`accelerators`/`hugepages`/`numa`/`pods`）：
  - `ip`：worker=172.18.0.3、worker2=172.18.0.9、worker3=172.18.0.2、worker4=172.18.0.4、worker5=172.18.0.7、worker6=172.18.0.8。
  - `pool_labels`：`{"genet.io/node-pool":"non-shared","genet.io/pool-type":"exclusive"}`；taint `genet.io/non-shared-pool=true:NoSchedule`。
  - 每节点唯一卡型 `total=8`：worker `allocated=4 idle=4`（持有者 `e2e-a910-v2` 请求 4）、worker2 `allocated=3 idle=5`
    （`e2e-a910-v1` 请求 3）、worker3 `allocated=3 idle=5`（`e2e-a910-v1` 3）、worker4 `Ascend910C allocated=4 idle=4`、
    worker5 `Ascend950 allocated=4 idle=4`、worker6 `gpu allocated=4 idle=4`（2 个 `e2e-gpu-v1` Pod 各 2）。
  - 每节点 `accelerators[].holders[]` 列出 Pod/namespace/service/requested；`card_details_reported=false`（无卡级 exporter 上报）、
    `hugepages=[]`、`numa={reported:false, zones:[]}`（当前无采集源，API 如实为空/未上报）。
  - 每节点 `pods[]` 的 `requests` 与真实 Pod 一致：例如 worker 上 `e2e-a910-v2-api-7d569777bd-7zt4x` requests `{cpu:100, memory:134217728, huawei.com/Ascend910:4}`，
    `${namespace: genet-infer, release: e2e-a910-v2, phase: Running, ready: true}`；worker6 有两个 `e2e-gpu-v1` Pod 各 2 卡。
  - 节点 `resources[]` 中 CPU total 28000m、memory 16567554048 bytes、accel total 8。

### `GET /api/v1/services`（列表）与 `GET /api/v1/services/e2e-a910-v1`（详情）

- 列表 `summary={total:6, ready:6, blocked:1, unknown:0}`；6 个 release 按 `app.kubernetes.io/instance=<release>` 与
  K8s Pod 匹配，每项 `pods[].node/phase/ready` 正确（见 `evidence/services.json`）。`e2e-a950-blocked` 的 Pod 未调度，被
  诊断出阻塞（`blocked` 非空，attribution=`podgroup`）。
- 列表项的 `endpoint.status/url` 为空；**详情** `GET /api/v1/services/e2e-a910-v1` 返回
  `endpoint.status=ready, url=http://e2e-a910-v1-api.genet-infer.svc.cluster.local:18080`，以及 PodGroup Running。
  （观察项：列表用 Genet `light=true` 概要不含 callInfo；见 README「适配发现 3」。）
- `owned_by` 均为 `external`（这些 release 不是 Argus Task 创建，符合预期）。

### `GET /api/v1/queue-status`

- `volcano.available=true`；queues 5 条（`cluster-01/default`、`genet-baremetal`、`genet-exclusive`、`genet-shared`、`root`），
  全部 `state=Open`；`cluster-01/genet-exclusive` 的 `capability={Ascend910:"24", Ascend910C:"8", Ascend950:"8", nvidia.com/gpu:"8"}`。
  `pending_jobs=0`（Volcano Queue.status 该版本不维护排队作业数；队列等待的真实来源见 PodGroups）。
- `slots={active:0, available:20, concurrency_max:20, endpoints:[]}`。

### `GET /api/v1/podgroups` 与 `/api/v1/blocked`

- `podgroups.summary={running:5, inqueue:1, pending:0, unknown:0}`；6 项均为 `queue=genet-exclusive`：
  - 5 个 Running（reason `tasks in gang are ready to be scheduled`）；
  - `e2e-a950-blocked-pg` phase `Inqueue`，reason `1/1 tasks in gang unschedulable: pod group is not ready, 1 Pending, 1 minAvailable; Pending: 1 Unschedulable`（sources `k8s`+`genet` 合并）。
- `blocked.json` 记录 2 条阻塞（含未分类一条）。`/clusters` 精简后不再展示独立阻塞卡；阻塞原因下沉到服务抽屉/Task 详情
  （服务卡 `e2e-a950-blocked` 仍内联显示「未分类」阻塞环节与 Volcano 原文）。

## 5) 真实 UI（Playwright + 系统 Chrome，真实后端 18080）—— 2026-12-17 14:56 最终 ui-deslop 刷新

**前置刷新**：按 ui-deslop 规则清理前端可见的 AI 文案/占位/解释句后（同一 worktree `e6c4bb65…` + 未提交改动，dirty=70；
`AGENTS.md` 新增 ui-deslop 流程，不涉及运行镜像/后端逻辑），再次
`docker build -f deploy/docker/server.Dockerfile -t argus-server:dev`（`COMMIT=e6c4bb65…-dirty`）→ kind load 到 `argus-pool-e2e` →
`rollout restart deploy/argusd`（沿用原独立 PG/overlay/18080；迁移 Job 未重跑，schema 12）。
运行中 argusd：`argusd-c7f9d6b4f-f9qdt`，`imageID=sha256:e5e985f2dcb8b7b41b5856e56d539efcc6ef3779648194e2c5055ab2b9cda9ee`；
`argus-server:dev` docker 镜像 ID `4c1313c1fa75…` / 98MB（RepoDigest `argus-server@sha256:4c1313c1fa755b2be7b42b58de0c7ecf5f3cbfcb4358c944c3c18cabdc68a410`）。
14:57 复验 API 与之前一致：memory physical=98784247808 / `mismatch=false`；`workloads.genet` 全 0 / `workloads.k8s` running=5、inqueue=1；
`pool.nodes.total=6`；`services` summary total 6 / ready 6 / blocked 1；`podgroups` running=5 / inqueue=1。

脚本 `scripts/e2e/pool-e2e/scripts/08-ui-screenshots.mjs` 打开 `http://127.0.0.1:18080/clusters`（dev 鉴权自动 `Authorization: Bearer dev`，
未用 mock、未登录、未改 web 源码），1600×1200；除截图外还做只读 DOM/网络断言，结果写入 `evidence/ui-checks.json`（**passed=true**）。
因主滚动在 `<main>` 内，按滚动位置分段截图：ui-deslop 后 `<main>` scrollHeight=2028 / clientHeight=1144，最大 scrollTop=884，
最终为 `ui-clusters.png`（= top）与 `ui-clusters-scroll-884.png` 两张视口图（旧的 900/1117 分段图已随布局变化清除）。

- **网络**：页面加载调用均为真实 API 且 **200**：`/api/v1/meta`、`/me`、`/users`、`/pool`、`/clusters?limit=200`、`/services`、
  `/queue-status`；无 request failure、无 console error。精简后页面不再请求 `/podgroups`、`/blocked`（队列/阻塞不再在本页渲染）。
- **结构（`ui-checks.json` 断言全部通过）**：
  - 页面只有「资源池」大卡 + 「集群」卡；顺序为 **资源池 → 池节点 → 服务 → 集群卡**（`pool-panel` 在 `cluster-panel` 之前，
    `pool-nodes` 在 `pool-services` 之前、`pool-services` 在 `cluster-panel` 之前）；**没有** 设备水位、调度队列、Volcano 队列、
    总体水位、资源状态、独立阻塞卡。
  - **池节点**：6 张节点卡（`pool-node-card-*` 仅 `argus-pool-e2e-worker`、`worker2`…`worker6`，无 control-plane），
    1600px 视口 `pool-node-grid` 计算样式为 **4 列**（`grid-template-columns` 4 段；卡片约 299×**221**px，4+2 排列）——
    ui-deslop 后节点卡更紧凑（原约 299×321px）。卡片只显示「独占池」等可读标签，**不显示 `non-shared-pool` 污点/`genet.io/node-pool` 内部标签**。
  - **ui-deslop 文案清理（本次新增断言，全部通过）**：
    - 页面可见文本**不含**「待上报」「未上报」「卡级明细」「剩余 CPU」「剩余内存」「仅显示独占池节点」「利用率环取」，
      也不含「大页」「NUMA」「未匹配到池节点 Pod」，以及旧总览/内部词「设备水位」「调度队列」「Volcano」「总体水位」「资源状态」
      「genet-exclusive」「non-shared-pool」「genet.io/node-pool」「共享池」；`forbiddenPresent=[]`。
    - 6 张节点卡**都**显示 `CPU`、`内存` 与加速卡短名（Ascend910 / Ascend910C / Ascend950 / gpu；`nodeCardsWithShortNames=6`），
      卡片文本**不含** `huawei.com/` 或 `nvidia.com/` 长资源名（`nodeCardsWithLongResourceName=0`；详细资源名仅保留在 title 属性里，
      innerText 检查自然排除 title）。CPU/内存读数改为「CPU 27.9 核 已用 0.1 核 / 28 核」「内存 15.3 GiB 已用 128 MiB / 15.4 GiB」这样的一行短标签。
    - 本环境大页为空、NUMA `reported=false`：卡片**不渲染空的大页/NUMA 块**（`pool-node-hugepages-*` 与 `pool-node-numa-*` 数量均为 0，
      页面文本无「大页」「NUMA」）；持有者仍显示 Pod 名 + `×N`，但不再有「（按 Pod 请求汇总）」等解释。
    - 每卡仍显示 IP、加速卡 8 格卡块（空闲/已占用/不可用）与持有者 Pod 请求卡数；不再显示卡级明细/快照时间/无数据占位。
  - **服务**：6 张服务卡（`pool-service-row`），顺序 `e2e-gpu-v1`、`e2e-a950-v1`、`e2e-a910c-v1`、`e2e-a910-v2`、`e2e-a910-v1`、
    `e2e-a950-blocked`；每卡有 CPU/内存资源条、假卡「卡块」（`pool-service-acc-blocks` 共 5 个有资源占用的服务）、
    节点标签（6 个 worker 节点名均出现）、Pod 就绪数（2/2、1/1…）。`e2e-a950-blocked` 卡显示阻塞徽标 `pool-blocked-badge`（仅 1 个）
    + 阻塞环节「未分类」+ 原因原文 `1/1 tasks in gang unschedulable: pod group is not ready, 1 Pending, 1 minAvailable; Pending: 1 Unschedulable`
    + `Pod 0/1`；ui-deslop 后未匹配 Pod 的服务**不再渲染空用量块或「未匹配到池节点 Pod」占位**（`pool-service-usage-e2e-a950-blocked` 不存在）。
    服务 endpoint 状态位在列表 API endpoint 缺失时显示 `—`（不再写「服务地址待上报」）。
  - **集群卡**（`cluster-panel`）：含集群列表（`cluster-01` / `https://kubernetes.default.svc` / 默认集群 / 连通性 / 最近检查）、
    「平台并发」（活跃 0 / 并发上限 20 / 剩余名额 20 / 服务占用 0；结论「当前没有排队 · 已使用 0/20 个平台并发名额」）、
    「排队中的 Runner 共 0 个 / 暂无排队」；**不含** Volcano 调度队列表/`genet-exclusive`。
  - 顶部保留全站全局搜索框（Ctrl K），无旧总览 hero。
- **截图**（`evidence/`，均 1600×1200）：
  - `ui-clusters.png`（= `ui-clusters-top.png`）：资源池卡头部（Genet正常/集群正常、更新于 14:56:01）+ 池节点区（独占池 6/6 就绪、
    卡片/矩阵切换、搜索/就绪筛选/排序、显示 6/6 个节点）+ **4 列 6 张 ui-deslop 紧凑节点卡**（4+2；worker~worker6 的 IP、
    CPU/内存单行、Ascend910/Ascend910C/Ascend950/gpu 短名 + 8 格卡块 + 持有者 Pod×N；无 `huawei.com/` 长名、无大页/NUMA 块、
    无待上报/卡级明细/快照/解释文字）+ 底部露出「服务 共 6 个 · 就绪 6 · 阻塞 1」及服务卡开头。
  - `ui-clusters-scroll-884.png`（主滚动到底）：6 张服务卡全貌——`e2e-gpu-v1`（gpu ×4 卡，worker6，2 Pod·2 就绪·1 节点）、
    `e2e-a950-v1`（Ascend950 ×4，worker5）、`e2e-a910c-v1`（Ascend910C ×4，worker4）、`e2e-a910-v2`（Ascend910 ×4，worker）、
    `e2e-a910-v1`（Ascend910 ×6，worker2+worker3，2 Pod·2 就绪·2 节点）、`e2e-a950-blocked`（阻塞徽标+Volcano 原文+`Pod 0/1`，
    无空用量块/未匹配占位）；以及集群卡全貌（cluster-01 表、平台并发 0/20/20/0、排队中的 Runner 共 0 个/暂无排队）。
  - `ui-clusters.txt`：整页可见文本（约 3.3KB；ui-deslop 后由约 5.0KB 缩减）；`ui-checks.json`：DOM/网络断言结果（passed=true、forbiddenPresent=[]、requiredMissing=[]）。
- 页面数值与真实 API（`evidence/pool.json`、`services.json`、`queue-status.json`）一致；服务卡状态位 `—` 对应列表 API 的 endpoint 为空
  （见适配发现 3），不是 mock 占位。`/clusters` 不再展示设备水位/队列/独立阻塞；这些能力的后端 API（`/api/v1/pool`、`/queue-status`、
  `/podgroups`、`/blocked`）仍由 §4 的独立调用验证通过。

## 最新 Genet 适配发现（E2E 复验）

1. **内存 physical 单位（已修复并复验）**
   - 现象（修复前）：最新 Genet `/api/open/queue` → `physicalCapacity.memory = "92"`（整数 GiB 字符串）；
     Argus 旧解析按 bytes 处理 → `/api/v1/pool` devices `memory physical=92`、`mismatch=true`。
   - 修复（主工作树，`server/internal/genet/resources.go` 等）：无单位内存按 GiB→bytes；mismatch 与 K8s allocatable 比较
     时按 GiB 粒度容忍 Genet 向下取整。
   - 复验（最终镜像）：`physical=98784247808` bytes（=92 GiB），`schedulable=97058611200`，`mismatch=false`（`evidence/pool.json`）。
2. **顶层 `runningServices/queuedServices` 不稳定（未采用；如实展示 `queue.*`）**
   - 现象：最新 Genet `queue.running/pending/inqueue/unknown` 恒 0（Volcano Queue.status 不维护旧计数）；
     而顶层 `runningServices/queuedServices` 在同一批 5 运行 + 1 阻塞 release 上多次变化：既观察到 `5/1`，也观察到 `0/6`；
     `genet-queue.json` 采集时为 `runningServices=5, queuedServices=1`，而 `queue.*` 全 0。
   - 决定：Argus **不采用**不稳定顶层计数兜底（已撤销），保留 `queue.*` 原值；`/api/v1/pool` 的 `workloads.genet`
     如实全 0，`workloads.k8s` 使用 K8s 实况 `running=5/inqueue=1`；队列/阻塞以 `/api/v1/podgroups`（Running 5 / Inqueue 1）
     与 `/api/v1/blocked` 为准。
   - 复验（最终镜像）：`evidence/pool.json` 中 `workloads.genet = {0,0,0,0,0}`、`workloads.k8s = {running:5, inqueue:1, ...}`；
     `/clusters` 精简后不再展示队列面板（queue-status 仅用于集群卡的平台并发/排队 Runner），该现象改由 API 与
     `/api/v1/podgroups`（Running 5 / Inqueue 1）验证。
3. **（观察，不阻塞）Genet `light=true` release 列表无 callInfo**：Argus `/api/v1/services` 列表的 `endpoint` 为空，
   详情正确；ui-deslop 后服务卡状态位显示 `—`（不再写「服务地址待上报」）。状态/Pod/节点/资源占用均正常。是否列表回查详情留给后续产品决策。

## 证据索引（`evidence/`）

| 文件 | 内容 |
|---|---|
| `versions.txt` | 采集时间、commit、工具版本、镜像 ID/运行 pod imageID |
| `nodes-wide.txt` / `nodes-labels.txt` / `nodes-taints.txt` / `nodes-allocatable-fake-devices.txt` | 7 节点、标签、Genet taint、假卡 allocatable |
| `fake-device-pods.txt` / `fake-device-registration-logs.txt` | 6 个假设备插件 Pod 与 kubelet 注册日志（devices=8） |
| `volcano-pods.txt` / `volcano-crds.txt` / `volcano-queues.txt` / `volcano-podgroups.txt` / `podgroup-blocked-describe.txt` | Volcano 组件、CRD、队列 capability/guarantee、PodGroup Running/Inqueue 与阻塞原文 |
| `genet-pods.txt` / `argus-pods.txt` / `argus-config-effective.txt` | Genet/Argus 运行状态与生效 ConfigMap（无密钥） |
| `genet-infer-resources.txt` / `rbg-status.txt` | 6 个 release 的 Pods/Deploy/Svc/Endpoints/PodGroup/RBG 状态 |
| `genet-releases.json` / `genet-queue.json` | 最新 Genet OpenAPI 的 release 摘要（state/rev/endpoint/pods）与队列原始响应（已脱敏） |
| `pool.json` / `services.json` / `queue-status.json` / `podgroups.json` / `blocked.json` | Argus 真实 API 原始响应 |
| `ui-clusters.png`、`ui-clusters-top.png`、`ui-clusters-scroll-884.png`、`ui-clusters.txt`、`ui-checks.json` | 最终（ui-deslop 清理后）真实 UI 截图、整页文本与 DOM/网络断言（passed=true；含 ui-deslop 禁用语/短名/空块断言） |

> 说明：`.data/pool-e2e/` 下有构建日志、渲染 manifest、临时 kind 配置等运行产物（gitignored，不入库）；
> `genet-releases.json`/`pool.json` 等 API 响应不含 API key；全量证据已扫描 `gk_…`/`api-key=`/`password=`/DSN 均无命中。

## 遗留 / 未解决（如实列出）

- 端到端链路中 **RBG 控制器未安装**，RBG status 为 fake readiness shim（`replicas:0` 的契约声明对象）；因此
  「RBG 真正拉起 Pod」不在本 E2E 验证范围（真实 Pod 由 Deployment 承载）。如需验证真实 RBG，可后续安装
  sgl-project/rbg 控制器并改为 RBG-native chart。
- `e2e-a950-blocked` 的 Helm release 为 `deployed rev=1`（旧 chart revision、无 RBG）；它仍正确表现为 Pending Pod +
  Inqueue PodGroup。其受保护 metadata 的 `currentRevision=2` 与 Helm 当前 revision=1 可能不一致（卡住的 upgrade 恢复遗留），
  对它做 DELETE/upgrade 可能报 integrity 错误；本 E2E 不需要再操作它。5 个 running release 正常为 rev3。
- Argus `/api/v1/services` 列表 endpoint 为空（见适配发现 3），服务卡状态位显示 `—`；详情 API 与 Genet release 均 ready。
- `pool.devices` 中 Ascend950 `schedulable=0`：因 blocked Pod 请求 9 卡超过节点/队列能力，Argus 的「可调度余量」计算
  扣减后为 0；节点级 `idle=4`、`allocated=4`、`unavailable=0` 仍准确。属观测口径结果，不是数据错误。
- 本环境保留了运行中的新集群、容器与 port-forward；未触碰现有 `argus` 集群、`argus-pg`、`ucm-mock-8090`。
