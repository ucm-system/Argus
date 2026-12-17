# Argus · pool-e2e：停止本 E2E 环境但保留集群/数据
#
# 用法（仓库根）：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/10-stop.ps1
#
# 只停本 E2E 的 kind 节点容器、独立 PG 和该 context 的 port-forward；
# 不删除容器/卷/kubeconfig，也不碰现有 argus / argus-pg / ucm-mock-8090。
# 需要重新运行前，按 README 重新启动容器或重建环境。
[CmdletBinding()]
param(
    [string]$Name = 'argus-pool-e2e',
    [string]$PgContainer = 'argus-pg-e2e'
)
$ErrorActionPreference = 'Stop'

# 先停本 context 的 port-forward（按命令行精确匹配，避免误杀其它集群的端口转发）。
$contextPattern = 'kind-' + [regex]::Escape($Name)
$forwarders = @(Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq 'kubectl.exe' -and
    $_.CommandLine -match 'port-forward' -and
    $_.CommandLine -match $contextPattern
})
foreach ($proc in $forwarders) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "stopped port-forward pid=$($proc.ProcessId)"
}

$ids = @()
$kindIds = @(docker ps -q --filter "label=io.x-k8s.kind.cluster=$Name")
$ids += $kindIds
$pgId = @(docker ps -q --filter "name=^/$([regex]::Escape($PgContainer))$")
$ids += $pgId

if ($ids.Count -eq 0) {
    Write-Host "==> no running container for kind cluster '$Name' or '$PgContainer' (already stopped)"
    exit 0
}

docker stop --time 20 @ids | Out-Null
Write-Host "==> stopped $($ids.Count) container(s): $(($ids | Select-Object -Unique) -join ', ')"
Write-Host "==> containers/data kept. Restart when needed; use 'kind delete cluster --name $Name' only for explicit rebuild."
