# Argus · 多节点池 E2E：创建独立 kind 集群（默认 1 control-plane + 6 workers，kind 配置为模板渲染）
#
# 用法（仓库根）：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/00-cluster.ps1
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/00-cluster.ps1 -Recreate   # 仅重建本 E2E 集群
#
# 约束：只操作 -Name 指定的集群（默认 argus-pool-e2e），绝不碰现有 argus 集群。
# kind/helm 二进制按 common.ps1 的探测顺序查找（仓库 .tools 或祖先目录 .tools 或 PATH）。
[CmdletBinding()]
param(
    [string]$Name = 'argus-pool-e2e',
    [string]$RepoRoot = '',
    [string]$StoragePath = '',
    [string]$KindBin = '',
    [switch]$Recreate
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$KindBin = Resolve-PoolE2ETool -Name 'kind.exe' -RepoRoot $RepoRoot -Explicit $KindBin
$dataRoot = Get-PoolE2EDataRoot -RepoRoot $RepoRoot
if (-not $StoragePath) { $StoragePath = Join-Path $dataRoot 'storage' }
New-Item -ItemType Directory -Force -Path $StoragePath | Out-Null
$rendered = Join-Path $dataRoot 'kind-config.yaml'
$template = Join-Path $PSScriptRoot '..\kind-config.template.yaml'
$storageForYaml = ($StoragePath -replace '\\', '/')
(Get-Content -LiteralPath $template -Raw).Replace('__STORAGE_HOST_PATH__', $storageForYaml) |
    Set-Content -LiteralPath $rendered -Encoding utf8
Write-Host "==> kind config: $rendered"
Write-Host "==> host storage: $StoragePath (-> /storage-root on every node)"

if ($Recreate) {
    & $KindBin delete cluster --name $Name
}
$clusters = & $KindBin get clusters 2>$null
if ($clusters -contains $Name) {
    Write-Host "==> kind 集群 $Name 已存在，跳过创建"
} else {
    & $KindBin create cluster --config $rendered --wait 180s
    if ($LASTEXITCODE -ne 0) { throw "kind create cluster 失败（exit $LASTEXITCODE）" }
}
& kubectl --context "kind-$Name" wait --for=condition=Ready nodes --all --timeout=240s
& kubectl --context "kind-$Name" get nodes -o wide
