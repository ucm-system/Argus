# Argus · pool-e2e：在新集群安装 Volcano（scheduler/controllers/admission + CRDs）
#
# 用法（仓库根，先跑 00-cluster.ps1）：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/02-volcano.ps1
#
# 版本：Volcano Helm chart 1.16.1（volcano-sh repo，app v1.16.1；k8s 1.33 实测可用）。
# 说明：
# - 安装后 Genet 会给独占池 worker 打 genet.io/non-shared-pool:NoSchedule 污点，所以这里在
#   helm 值 overlay（values/volcano-values.yaml 的 default_tolerations）之外，再对 3 个 Deployment
#   做一次 toleration merge patch（某些 chart 版本并不把 default_tolerations 传播到所有组件；
#   首次安装时污点尚不存在，但 Pod 重建后需要容忍，否则 Pending）。
# - Volcano 的 scheduler 是默认队列调度器；Genet 池队列 genet-exclusive 由 Genet 后端自动 ensure。
[CmdletBinding()]
param(
    [string]$Context = 'kind-argus-pool-e2e',
    [string]$Namespace = 'volcano-system',
    [string]$Version = '1.16.1',
    [string]$RepoRoot = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$dataRoot = Get-PoolE2EDataRoot -RepoRoot $RepoRoot
$helm = Resolve-PoolE2ETool -Name 'helm.exe' -RepoRoot $RepoRoot
Set-PoolE2EHelmHome -DataRoot $dataRoot | Out-Null

& $helm repo add volcano-sh https://volcano-sh.github.io/helm-charts 2>&1 | Select-Object -Last 1
& $helm repo update 2>&1 | Select-Object -Last 1
$values = Join-Path $RepoRoot 'scripts\e2e\pool-e2e\values\volcano-values.yaml'
$existing = & $helm list -n $Namespace -q 2>$null
if ($existing -contains 'volcano') {
    $upgradeArgs = @('upgrade','volcano','volcano-sh/volcano','-n',$Namespace,'-f',$values,'--reuse-values','--wait','--timeout','6m')
} else {
    $upgradeArgs = @('install','volcano','volcano-sh/volcano','-n',$Namespace,'--create-namespace','--version',$Version,'-f',$values,'--wait','--timeout','6m')
}
& $helm @upgradeArgs
if ($LASTEXITCODE -ne 0) { throw "helm volcano install/upgrade failed (exit $LASTEXITCODE)" }

# 确保 3 个组件都容忍独占池/控制面污点（merge patch 幂等）
$patch = '{"spec":{"template":{"spec":{"tolerations":[{"key":"genet.io/non-shared-pool","operator":"Exists","effect":"NoSchedule"},{"key":"node-role.kubernetes.io/control-plane","operator":"Exists","effect":"NoSchedule"}]}}}}'
foreach ($d in 'volcano-controllers','volcano-scheduler','volcano-admission') {
    & kubectl --context $Context -n $Namespace patch deploy $d --type=merge -p $patch | Out-Null
    & kubectl --context $Context -n $Namespace rollout status "deploy/$d" --timeout=180s
    if ($LASTEXITCODE -ne 0) { throw "deploy/$d not ready after patch" }
}
Write-Host '== volcano pods =='
& kubectl --context $Context -n $Namespace get pods -o wide
Write-Host '== volcano CRDs =='
& kubectl --context $Context get crd | Select-String 'volcano'
Write-Host '== queues (default queue exists before Genet creates genet-* queues) =='
& kubectl --context $Context get queues.scheduling.volcano.sh
