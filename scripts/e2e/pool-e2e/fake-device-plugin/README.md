# fake-device-plugin（Argus pool-e2e）

自己写的**假加速卡设备插件**：在没有真实 NPU/GPU 的 kind 集群里向 kubelet 注册 Kubernetes
extended resource，并广告固定数量的健康假设备。只用于 Argus 多节点资源池 E2E，不是厂商驱动。

## 行为

- gRPC 服务实现 kubelet `deviceplugin/v1beta1`：
  `GetDevicePluginOptions` / `ListAndWatch` / `Allocate` / `GetPreferredAllocation` / `PreStartContainer`。
- 启动后：
  1. 在 `/var/lib/kubelet/device-plugins/<type>-<resource>.sock` 监听（hostPath 挂载的 kubelet 设备插件目录）；
  2. 拨 `kubelet.sock` 调 `Registration.Register`（`Version=v1beta1`，`ResourceName` 由参数给定）；
  3. `ListAndWatch` 立即上报 N 个 `Healthy` 设备（默认 8），之后每 5s 重发；
  4. `Allocate` 对每个 ContainerRequest 返回空的 `ContainerAllocateResponse`（不挂 `/dev`、不注入 env/mounts）。
  5. 启动时若 kubelet 暂时不可达，每 3s 重试注册，不退出。
- `--resource`：扩展资源名，如 `huawei.com/Ascend910`、`huawei.com/Ascend910C`、
  `huawei.com/Ascend950`、`nvidia.com/gpu`；`--device-type`：设备 ID 前缀；`--count`：每节点卡数（8）。
- 每个节点**只能运行一种卡型**的插件（多个插件广告同名资源会被 kubelet 拒绝），所以 manifests 里
  按节点标签 `e2e.argus.io/fake-device` 起了 4 个 DaemonSet：
  - `fake-device-ascend910` → worker×3（`genet.io/pool-type=exclusive` 且 `e2e.argus.io/fake-device=ascend910`）
  - `fake-device-ascend910c` → worker4
  - `fake-device-ascend950` → worker5
  - `fake-device-nvidia-gpu` → worker6

## 构建 / 部署 / 验证

```powershell
# 构建镜像（构建上下文 = 本目录）
docker build -t argus-fake-device-plugin:dev scripts/e2e/pool-e2e/fake-device-plugin
# 导入新集群所有节点（需要 Medium 完整性，见 ../scripts/common.ps1 的说明）
& .tools/kind.exe load docker-image argus-fake-device-plugin:dev --name argus-pool-e2e
# 部署（namespace fake-device；插件以 root 运行、只读根文件系统、非 privileged、不挂 SA token）
kubectl --context kind-argus-pool-e2e apply -f scripts/e2e/pool-e2e/fake-device-plugin/manifests/fake-device-plugin.yaml
kubectl --context kind-argus-pool-e2e -n fake-device rollout status ds/fake-device-ascend910 --timeout=120s

# 验证：每个 worker 对应该卡型 allocatable=8
kubectl --context kind-argus-pool-e2e get nodes -o custom-columns='NAME:.metadata.name,A910:.status.allocatable.huawei\.com/Ascend910,A910C:.status.allocatable.huawei\.com/Ascend910C,A950:.status.allocatable.huawei\.com/Ascend950,GPU:.status.allocatable.nvidia\.com/gpu'
# 插件注册日志（应看到 "registered huawei.com/Ascend910 with kubelet ... devices=8"）
kubectl --context kind-argus-pool-e2e -n fake-device logs ds/fake-device-ascend910 --tail=6 --prefix
```

也可以直接用 `scripts/e2e/pool-e2e/scripts/01-pool-addons.ps1` 一次完成构建、导入、部署和验证。

## 坑

- socket 文件名不能包含资源名里的 `/`（否则 `bind: no such file or directory`）；代码把 resource 中的 `/`
  替换成 `_` 后再拼 socket 文件名。
- kubelet 注册 socket 的 target 必须直接传路径（`grpc.DialContext(ctx, kubeletSocket, WithContextDialer(...))`），
  用 `unix://` 前缀再配自定义 dialer 会导致注册阻塞。当前实现已按可用方式修正，并加了逐步日志与重试。
- kubelet 重启后会重新扫描 socket 目录，可能需要 `kubectl -n fake-device rollout restart ds/<name>` 重新注册。
- 插件 Pod 的 `hostPath` 目录是 `/var/lib/kubelet/device-plugins`（`Directory`），不需要 privileged；
  若你的集群 kubelet 目录不同，改 manifests 里的 `volumeMounts/volumes` 与 `const devicePluginDir`。
- 本地 `go build` 会在本目录生成 `fake-device-plugin.exe`，已加 `.gitignore`（不入库）。
- 假设备**没有真实显存/算力**，不计入任何真实 GPU 监控；`card_details_reported` 为 false 属预期
  （卡级明细需要 exporter/真实驱动上报）。

## 文件

| 文件 | 作用 |
|---|---|
| `main.go` | gRPC 设备插件实现（v1beta1） |
| `go.mod` / `go.sum` | `k8s.io/kubelet v0.33.1` + `google.golang.org/grpc v1.72.1` |
| `Dockerfile` | golang:1.25-alpine 构建 → alpine:3.20 运行（默认 GOPROXY=https://goproxy.cn,direct） |
| `manifests/fake-device-plugin.yaml` | namespace `fake-device` + 4 个 DaemonSet（每节点一种卡型，各 8 卡） |
| `.gitignore` | 忽略本地构建产物 |
