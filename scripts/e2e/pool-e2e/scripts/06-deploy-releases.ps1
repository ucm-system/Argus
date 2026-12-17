# Argus · pool-e2e：通过最新 Genet OpenAPI 部署真实 release（Helm uc-stack v3）
#
# 用法（需先 port-forward genet-backend 到 -ApiBase，且 argus namespace 的 argus-genet Secret 已写入 key）：
#   kubectl --context kind-argus-pool-e2e -n genet port-forward svc/genet-backend 18083:8080
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/04-deploy-releases.ps1
#
# - 每个 release 的 values 在 scripts/e2e/pool-e2e/releases/<name>.yaml（不含任何密钥）
# - POST /api/open/helm/uc-packages/stack/releases（Bearer = argus-genet/api-key，从集群 Secret 读取，不打印）
# - 已存在（GET 200）的同名 release 跳过，可重复执行
# - 部署后轮询 GET /api/open/helm/releases/<name> 直到 Helm status=deployed（blocked 场景 Pods 仍 Pending 属预期）
[CmdletBinding()]
param(
    [string]$Context = 'kind-argus-pool-e2e',
    [string]$Namespace = 'argus',
    [string]$ApiBase = 'http://127.0.0.1:18083',
    [int]$WaitSeconds = 120,
    [string]$RepoRoot = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$key = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String((& kubectl --context $Context -n $Namespace get secret argus-genet -o jsonpath='{.data.api-key}')))
if (-not $key) { throw 'argus-genet Secret 中没有 api-key' }
$headers = @{ Authorization = "Bearer $key" }
$releaseDir = Join-Path $RepoRoot 'scripts\e2e\pool-e2e\releases'
$names = @('e2e-a910-v1','e2e-a910-v2','e2e-a910c-v1','e2e-a950-v1','e2e-gpu-v1','e2e-a950-blocked')
foreach ($name in $names) {
    $values = Get-Content -LiteralPath (Join-Path $releaseDir "$name.yaml") -Raw
    $existing = $null
    try { $existing = Invoke-RestMethod -Uri "$ApiBase/api/open/helm/releases/$name" -Headers $headers -TimeoutSec 20 } catch { $existing = $null }
    if ($existing) {
        Write-Host "[skip] $name 已存在 status=$($existing.status)"
    } else {
        $body = @{ releaseName = $name; values = $values; noWait = $true; timeoutSec = 180 } | ConvertTo-Json -Depth 4
        try {
            $r = Invoke-RestMethod -Uri "$ApiBase/api/open/helm/uc-packages/stack/releases" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 60
            Write-Host "[post] $name -> $($r.status) (accepted)"
        } catch {
            $detail = if ($_.ErrorDetails) { $_.ErrorDetails.Message } else { $_.Exception.Message }
            Write-Host "[post] $name FAILED: $($detail.Substring(0, [Math]::Min(1200, $detail.Length)))"
            continue
        }
    }
    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    $last = ''
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        try { $g = Invoke-RestMethod -Uri "$ApiBase/api/open/helm/releases/$name" -Headers $headers -TimeoutSec 20 } catch { $last = "GET failed: $($_.Exception.Message)"; continue }
        $phases = ($g.pods | ForEach-Object { "$($_.phase)" }) -join ','
        $last = "status=$($g.status) endpoint=$($g.callInfo.endpoint.status) pods=$($g.pods.Count) [$phases]"
        if ($g.status -eq 'deployed' -and ($name -eq 'e2e-a950-blocked' -or $g.callInfo.endpoint.status -eq 'ready' -or $phases -match 'Running')) { break }
        if ($g.status -in @('failed','superseded')) { break }
    }
    Write-Host "[done] $name $last"
}
$key = $null
