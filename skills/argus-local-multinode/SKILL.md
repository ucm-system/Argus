---
name: argus-local-multinode
description: 本地多节点 kind + 假 GPU/NPU 设备插件 + Volcano/Genet 的真实 E2E 复现方法：异构假卡、独占池标签/taint、PodGroup 阻塞、资源池 UI/API 验收与安全启停。
---

# 本地多节点资源池 E2E

适用于单节点/mock 覆盖不到的场景：多节点池、异构加速卡、Genet 独占池、Volcano 调度、服务资源占用、节点卡 UI。
可复制的参考实现是 [`scripts/e2e/pool-e2e/`](../../scripts/e2e/pool-e2e/README.md)（kind 模板、假设备插件、最小 chart、脚本与脱敏证据）；
实测结论与上游兼容发现见 [`RESULTS.md`](../../scripts/e2e/pool-e2e/RESULTS.md) 和
[`docs/research/pool-e2e.md`](../../docs/research/pool-e2e.md)。本文是可复用方法，不复制全部命令。

## 先隔离环境

- 新建独立的 kind 集群（参考实现为 `argus-pool-e2e`）、独立 context、独立 namespace；不要复用本地已有的 `argus` 集群。
- 独立 PostgreSQL 容器/库/宿主端口（参考实现 `argus-pg-e2e`、库 `argus_e2e`、宿主 55432），与日常 `argus-pg` 的 `argus` 库隔离。
- 每个 kind 节点把同一宿主目录 `extraMounts` 到相同容器路径（参考实现 `/storage-root`），hostPath PV 才能不挑节点。
- 镜像、worktree、证据都按本次运行记录；不要把个人绝对路径、私钥或 API key 写进仓库。Genet key 只放集群 Secret，证据只留脱敏输出。

## 搭出多节点与假设备

1. **kind 多节点**：`scripts/e2e/pool-e2e/scripts/00-cluster.ps1` 默认 1 control-plane + 6 workers；worker 按卡型打标签
   `e2e.argus.io/fake-device=<card>`，只给 worker 打池标签 `genet.io/pool-type=exclusive`（Argus selector）与
   `genet.io/node-pool=non-shared`（Genet 独占池绑定），control-plane 不加池标签。
2. **真设备注册**：Go gRPC `deviceplugin/v1beta1` DaemonSet，按节点 selector 每节点广告固定张数（参考实现每 worker 8 张）：
   3 个 worker `huawei.com/Ascend910`，其余各 1 个 `Ascend910C` / `Ascend950` / `nvidia.com/gpu`。
   以 `kubectl get nodes` 的 `status.allocatable` 验证注册，不能只看到 Pod Running 就算成功。
3. **容忍**：Genet 自己会给 `genet.io/node-pool=non-shared` 节点加
   `genet.io/non-shared-pool=true:NoSchedule`（这是独占池内部标记，**不是**共享池；Genet-deploy 自带 toleration）。
   所有控制面组件（Genet backend/chartrepo、Argus/argusd-migrate、Volcano 组件）必须容忍 control-plane 与
   non-shared-pool 两个 taint；可同时 pin 到 control-plane。缺少容忍时 Pod 重启后会 Pending。

## 调度栈与假工作负载

- **Volcano**：安装 chart 后检查 scheduler/controllers/admission 与 CRD 就绪；用 merge patch 补 default tolerations
  （不同 chart 版本传播不完整）。Genet ensure 的 `genet-exclusive` 队列是实际使用的队列。
- **Genet**：从需要的 main commit 本地构建（参考实现带 `pvc-cleanup` 补丁），安装 chart 与 cert-manager；
  RBG CRD 2.8MB 用 `kubectl apply --server-side`。OpenAPI key 只存集群 Secret。
- **Stack v3 chart 契约**：chart 必须消费 Genet 注入的 `environment.queue` 和 `environment.podTemplate.spec`
  （`nodeSelector`、toleration、`schedulerName: volcano`、priorityClassName），最终每个 Pod 模板都带
  queue annotation；post-render 会逐 Pod 校验，否则发布 400。
  chart 渲染 `Deployment`（每 role 一个）+ `Service`（含 Genet 约定的端口/标签）+ 同一 release 的 `PodGroup`。
- **没有真实 Harbor 时**：用 nginx + ConfigMap 起最小 ChartMuseum，chart 固定为 Genet 配置要求的
  `charts/unified-cache-stack@3.0.0`；做完必须重启 genet-backend 以刷新 chart 缓存，但**绝不要在 Helm 操作进行中重启它**。
- **RBG readiness**：最新 Genet 的 endpoint ready 还要求同名 `RoleBasedGroup` Ready。没有安装 RBG 控制器时，
  只能由脚本按“该 release 的 Pod 全部 Running+Ready”回填 status（明确标记为 shim）；RBG 模板的 role
  `replicas` 必须为 0，否则 Queue 把 Pod/卡重复计量、release 永久 queued。
- **制造阻塞**：请求超过单节点或队列 capability（参考实现 Ascend950×9 > 单节点 8）。观察 PodGroup Inqueue / Pod Pending；
  不要用带 `--wait` 的 upgrade 处理阻塞 release，重来用 DELETE 后 `noWait=true` POST。

## 接上真实 Argus 并验真

- 从当前 worktree 构建 `argus-server:dev`（内嵌最新 web），kind load 到目标集群 → apply overlay → rollout restart →
  用运行 Pod 的 `imageID` 与宿主镜像核对，不能只看 rollout 成功。PG 用独立容器；迁移后 `/readyz` 必须 200。
- Argus 观测配置：`AG_K8S_POOL_NODE_SELECTOR=genet.io/pool-type=exclusive`；观测 namespace 要包含 Genet 的推理空间
  （参考实现 `genet-infer`），不能只填 API key 的受管 namespace。
- 先比 API：`/api/v1/pool` 的节点数、卡总量/空闲/已用、requests、`physicalCapacity`/`mismatch` 与 `kubectl` / 队列原始数据
  对照；再比服务、PodGroup、阻塞。监控 UI 的数字必须来自同一份真实快照。
- 浏览器：port-forward 到 Argus（参考实现 18080），用真实 Chrome 跑只读 DOM/网络断言与截图；检查无 console error、
  无失败请求、无横向溢出，以及独占池过滤、内部 taint 不展示、服务资源可视化、阻塞下沉等产品语义。
- `/api/v1/pool` 的已知上游现象（Genet queue 计数恒 0、顶层 runningServices/queuedServices 不稳定）按
  `RESULTS.md` 记载处理：不要用不稳定字段兜底；以 K8s PodGroup 与 queue.* 原值分别展示。

## 启停与清理

**默认只停容器，保留集群/数据**（port-forward 先停；不要默认 `kind delete`）：

```powershell
# 参考实现 pool-e2e 的 kind 节点 + 独立 PG + 本环境的 port-forward
pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/10-stop.ps1

# 其他 kind 集群（如已有的 argus）按 label 找到并停止
docker ps --filter 'label=io.x-k8s.kind.cluster=argus' -q | ForEach-Object { docker stop $_ }
```

- `docker stop` 不删除节点容器、卷或 kubeconfig；之后可在需要时重启。重启后节点 IP 变化/NotReady 的修复按
  [`argus-local-dev`](../argus-local-dev/SKILL.md) 条件化处理，不要直接改正常节点。
- 只有明确要重建时才破坏性删除：`kind delete cluster --name <name>`、`docker rm -f <pg-container>`；宿主存储
  `.data/pool-e2e/` 可保留。
- 停环境后用 `docker ps` 确认无目标容器在运行，再确认没有残留的本环境 `kubectl port-forward`。

## 常见坑（实测，复用前先看）

- Windows 沙箱给 `.tools/kind.exe` 打 Low 完整性标签，直接运行可能连 Docker named pipe 失败；`common.ps1` 会复制到
  `.data/pool-e2e/bin` 并设 Medium。普通环境不复制也能用。
- `kind load` 对只做过 `docker tag` 的 pulled 镜像可能报 digest 找不到；用仓库 Dockerfile 实际构建一层。
- `kubectl apply` 大 CRD 可能报 metadata annotations too long；改用 `--server-side`。
- Helm 操作期间重启 genet-backend 会留下 `pending-upgrade`/metadata 操作锁；先按 `RESULTS.md` 的恢复路径处理，
  不要直接 `kubectl replace` Genet 管理的 release 存储（会被 admission webhook 拒绝）。
- Genet endpoint ready 不是“Pod Running 就完事”：还需要 RBG Ready；本 E2E 的 shim 只用于复现 Genet 契约，
  不代表 RBG 控制器或真实推理就绪探针。
- 清理脚本/命令必须按 label、context、session/pid 精确定位；不要停别人的集群、`argus-pg`、`ucm-mock-8090`
  或与本任务无关的 port-forward。
