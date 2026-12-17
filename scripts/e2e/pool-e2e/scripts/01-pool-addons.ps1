# Argus · pool-e2e：构建并部署假设备插件 + 占位工作负载镜像
#
# 用法（仓库根，先跑 00-cluster.ps1）：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/01-pool-addons.ps1
#
# 做什么：
# 1) docker build 假设备插件（fake-device-plugin/，Go + deviceplugin v1beta1 gRPC）
# 2) kind load 到 argus-pool-e2e（该集群所有节点都持有镜像）
# 3) apply fake-device-plugin/manifests（4 个 DaemonSet：ascend910×3 worker、ascend910c、ascend950、nvidia-gpu）
#    每个插件向 kubelet.sock 注册并广告 8 张健康设备；socket 目录 hostPath /var/lib/kubelet/device-plugins
# 4) docker build e2e-nginx:1.0（占位工作负载）并 kind load
# 5) 等 DaemonSet ready 并打印各节点 allocatable 假卡（确认 8/节点）
[CmdletBinding()]
param(
    [string]$ClusterName = 'argus-pool-e2e',
    [string]$RepoRoot = '',
    [switch]$SkipWorkloadImage
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$Context = "kind-$ClusterName"
$dataRoot = Get-PoolE2EDataRoot -RepoRoot $RepoRoot
$kind = Resolve-PoolE2ETool -Name 'kind.exe' -RepoRoot $RepoRoot
$base = Join-Path $RepoRoot 'scripts\e2e\pool-e2e'

Write-Host '== 1/4 build fake device plugin image =='
& docker build -t argus-fake-device-plugin:dev (Join-Path $base 'fake-device-plugin')
if ($LASTEXITCODE -ne 0) { throw 'fake-device-plugin docker build failed' }

Write-Host '== 2/4 kind load fake plugin image =='
& $kind load docker-image argus-fake-device-plugin:dev --name $ClusterName
if ($LASTEXITCODE -ne 0) { throw 'kind load fake-device-plugin failed' }

Write-Host '== 3/4 apply fake device DaemonSets =='
& kubectl --context $Context apply -f (Join-Path $base 'fake-device-plugin\manifests\fake-device-plugin.yaml')
if ($LASTEXITCODE -ne 0) { throw 'apply fake-device-plugin manifests failed' }
foreach ($ds in 'fake-device-ascend910','fake-device-ascend910c','fake-device-ascend950','fake-device-nvidia-gpu') {
    & kubectl --context $Context -n fake-device rollout status "ds/$ds" --timeout=180s
    if ($LASTEXITCODE -ne 0) { throw "daemonset $ds not ready" }
}

if (-not $SkipWorkloadImage) {
    Write-Host '== 4/4 build + load e2e-nginx:1.0 workload image =='
    & docker build -t e2e-nginx:1.0 (Join-Path $base 'workload-image')
    if ($LASTEXITCODE -ne 0) { throw 'e2e-nginx build failed' }
    & $kind load docker-image e2e-nginx:1.0 --name $ClusterName
    if ($LASTEXITCODE -ne 0) { throw 'kind load e2e-nginx failed' }
}

# 等 kubelet 把扩展资源写进 Node.Status.Allocatable（设备插件注册/ListAndWatch 后通常几秒）
for ($i = 0; $i -lt 30; $i++) {
    $rows = & kubectl --context $Context get nodes -o 'custom-columns=NAME:.metadata.name,A910:.status.allocatable.huawei\.com/Ascend910,A910C:.status.allocatable.huawei\.com/Ascend910C,A950:.status.allocatable.huawei\.com/Ascend950,NVIDIAGPU:.status.allocatable.nvidia\.com/gpu'
    if (($rows -join "`n") -match 'worker\s+8' -and ($rows -join "`n") -match 'nvidia.com/gpu|NVIDIAGPU' -and (($rows | Select-String '\s8\s').Count -ge 6)) { break }
    Start-Sleep -Seconds 2
}
Write-Host '== allocatable fake devices =='
& kubectl --context $Context get nodes -o 'custom-columns=NAME:.metadata.name,A910:.status.allocatable.huawei\.com/Ascend910,A910C:.status.allocatable.huawei\.com/Ascend910C,A950:.status.allocatable.huawei\.com/Ascend950,NVIDIAGPU:.status.allocatable.nvidia\.com/gpu'
Write-Host '== fake device plugin pods =='
& kubectl --context $Context -n fake-device get pods -o wide
