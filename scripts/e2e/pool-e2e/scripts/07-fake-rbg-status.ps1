# Argus · pool-e2e：RBG readiness shim
#
# 背景：最新 Genet（Stack v3）判定 release endpoint ready 的条件之一是
#   RoleBasedGroup/<release> 的 status.observedGeneration >= metadata.generation 且 Ready=True。
# 本 E2E 不安装 RBG 控制器（真实工作负载由 chart 的 Deployment 承载，RBG 仅作 API 契约声明）。
# 因此由本脚本模拟最小 RBG 状态回填：对 genet-infer 里每个 release 的 RBG，
# 若该 release 的 Pod 全部 Running 且 Ready，则写 status.observedGeneration + Ready=True。
# 若 Pod 未就绪（如 e2e-a950-blocked 的 Pending），保持 RBG 无 Ready 条件（endpoint 仍 pending，符合预期）。
#
# 用法：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/07-fake-rbg-status.ps1
# 可重复执行（每次重新按当前 Pod 状态刷新 lastTransitionTime / 条件）。
[CmdletBinding()]
param(
    [string]$Context = 'kind-argus-pool-e2e',
    [string]$Namespace = 'genet-infer'
)
$ErrorActionPreference = 'Stop'
$rbgs = & kubectl --context $Context -n $Namespace get rolebasedgroups.workloads.x-k8s.io -o json | ConvertFrom-Json
if (-not $rbgs.items) { Write-Host 'no RBG objects found'; return }
foreach ($rbg in $rbgs.items) {
    $name = $rbg.metadata.name
    $gen = [int64]$rbg.metadata.generation
    $pods = & kubectl --context $Context -n $Namespace get pods -l "app.kubernetes.io/instance=$name" -o json | ConvertFrom-Json
    $total = @($pods.items).Count
    $ready = 0
    foreach ($p in $pods.items) {
        $conds = @($p.status.conditions)
        $isReady = ($p.status.phase -eq 'Running') -and (($conds | Where-Object { $_.type -eq 'Ready' -and $_.status -eq 'True' }).Count -gt 0)
        if ($isReady) { $ready++ }
    }
    if ($total -eq 0 -or $ready -lt $total) {
        Write-Host "[wait] $name pods ready=$ready/$total (RBG status untouched)"
        continue
    }
    $now = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $status = @{
        observedGeneration = $gen
        conditions = @(
            @{
                type = 'Ready'
                status = 'True'
                reason = 'E2EPodsReady'
                message = 'Argus pool-e2e: all Deployment pods Ready; RBG status filled by fake readiness shim (no RBG controller installed)'
                lastTransitionTime = $now
            }
        )
    }
    $json = @{ status = $status } | ConvertTo-Json -Depth 6 -Compress
    & kubectl --context $Context -n $Namespace patch rolebasedgroups.workloads.x-k8s.io $name --subresource=status --type=merge -p $json | Out-Null
    Write-Host "[patched] $name observedGeneration=$gen Ready=True pods=$ready/$total"
}

