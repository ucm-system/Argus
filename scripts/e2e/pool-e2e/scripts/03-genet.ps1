# Argus · pool-e2e：最新 Genet + cert-manager + RBG CRD（仅 CRD）+ OpenAPI Key
#
# 用法（仓库根，先跑 00/01/02）：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/03-genet.ps1
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/03-genet.ps1 -GenetSrc D:\path\to\genet -RebuildImage
#
# 做什么：
# 1) 最新 Genet main 源码：-GenetSrc 指定，或用已存在的 <祖先>/.data/genet-pool-e2e，否则 git clone --depth 1 到 <仓库>/.data/genet-pool-e2e
# 2) docker build genet-backend:pool-e2e（genet-backend.Dockerfile 适配本地可达基础镜像/新增 pvc-cleanup），kind load
# 3) cert-manager v1.16.3（jetstack helm repo）→ 提供 webhook TLS / Helm 受保护存储依赖
# 4) helm upgrade --install genet（helm/genet，-f values/genet-values.yaml；Volcano 队列/假卡类型/helm 假 ChartMuseum 配置见该文件）
# 5) RBG CRD（sgl-project/rbg main 的 workloads.x-k8s.io_rolebasedgroups.yaml，v1alpha2）server-side apply；
#    只装 CRD，不装 RBG 控制器（真实负载由 E2E chart 的 Deployment 承载；RBG status 由 07-fake-rbg-status.ps1 回填）
# 6) 种空的 genet-openapi-keys Secret（绕过上游静态 key/空 records 创建 bug），用 admin API 创建
#    argus-e2e key（namespace=argus-svc, poolType=exclusive, scope=write），只写入 argus namespace 的
#    argus-genet Secret（api-key）。key 明文不打印、不落盘。
[CmdletBinding()]
param(
    [string]$Context = 'kind-argus-pool-e2e',
    [string]$GenetSrc = '',
    [string]$RepoRoot = '',
    [switch]$RebuildImage,
    [string]$GenetApiBase = 'http://127.0.0.1:18083'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$dataRoot = Get-PoolE2EDataRoot -RepoRoot $RepoRoot
$kind = Resolve-PoolE2ETool -Name 'kind.exe' -RepoRoot $RepoRoot
$helm = Resolve-PoolE2ETool -Name 'helm.exe' -RepoRoot $RepoRoot
Set-PoolE2EHelmHome -DataRoot $dataRoot | Out-Null

# ---- 1) Genet 源码目录 ------------------------------------------------
if (-not $GenetSrc) {
    $dir = $RepoRoot
    for ($i = 0; $i -lt 8 -and $dir; $i++) {
        foreach ($cand in @((Join-Path $dir '.data\genet-pool-e2e'), (Join-Path $dir '.data\genet'))) {
            if (Test-Path -LiteralPath (Join-Path $cand 'backend\go.mod')) { $GenetSrc = $cand; break }
        }
        if ($GenetSrc) { break }
        $parent = Split-Path -Parent $dir
        if ($parent -eq $dir) { break }
        $dir = $parent
    }
}
if (-not $GenetSrc) {
    $GenetSrc = Join-Path $RepoRoot '.data\genet-pool-e2e'
    if (-not (Test-Path -LiteralPath (Join-Path $GenetSrc 'backend\go.mod'))) {
        Write-Host "== clone latest ucm-system/genet main -> $GenetSrc"
        & git clone --depth 1 --branch main https://github.com/ucm-system/genet.git $GenetSrc
        if ($LASTEXITCODE -ne 0) { throw 'git clone genet failed' }
    }
}
$genetCommit = (& git -C $GenetSrc rev-parse HEAD).Trim()
Write-Host "== Genet source: $GenetSrc @ $genetCommit"

# ---- 2) 构建 + 导入 Genet backend 镜像 -------------------------------
$imgId = & docker image inspect genet-backend:pool-e2e --format '{{.Id}}' 2>$null
if ($RebuildImage -or -not $imgId) {
    Write-Host '== docker build genet-backend:pool-e2e'
    & docker build -f (Join-Path $PSScriptRoot '..\genet-backend.Dockerfile') -t genet-backend:pool-e2e $GenetSrc
    if ($LASTEXITCODE -ne 0) { throw 'genet-backend build failed' }
}
& $kind load docker-image genet-backend:pool-e2e --name ($Context -replace '^kind-','') | Select-Object -Last 1

# ---- 3) cert-manager --------------------------------------------------
Write-Host '== cert-manager v1.16.3'
& $helm repo add jetstack https://charts.jetstack.io 2>&1 | Select-Object -Last 1
& $helm repo update 2>&1 | Select-Object -Last 1
& $helm upgrade --install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --version v1.16.3 --set crds.enabled=true --wait --timeout 5m
if ($LASTEXITCODE -ne 0) { throw 'cert-manager install failed' }

# ---- 4) namespaces + Genet helm install ------------------------------
foreach ($ns in 'genet','genet-open-api','argus') {
    & kubectl --context $Context create namespace $ns --dry-run=client -o yaml | & kubectl --context $Context apply -f - | Out-Null
}
Write-Host '== helm upgrade --install genet'
& $helm upgrade --install genet (Join-Path $GenetSrc 'helm\genet') -n genet -f (Join-Path $RepoRoot 'scripts\e2e\pool-e2e\values\genet-values.yaml') --wait --timeout 6m
if ($LASTEXITCODE -ne 0) { throw 'genet helm install failed' }
& kubectl --context $Context -n genet rollout status deploy/genet-backend --timeout=180s

# ---- 5) RBG CRD（只 CRD，不装控制器）--------------------------------
$rbgRef = '8d30c1cebeec264617b4de1eb7eab519536fb045'
$rbgCrd = Join-Path $dataRoot 'rbg-crd.yaml'
if (-not (Test-Path -LiteralPath $rbgCrd)) {
    Write-Host "== download RBG CRD (sgl-project/rbg@$rbgRef)"
    $gh = Get-Command gh -ErrorAction SilentlyContinue
    $raw = $null
    if ($gh) {
        $raw = & gh api "repos/sgl-project/rbg/contents/config/crd/bases/workloads.x-k8s.io_rolebasedgroups.yaml?ref=$rbgRef" -H 'Accept: application/vnd.github.raw' 2>$null
    }
    if (-not $raw -or ($raw -join "`n").Length -lt 1000) {
        $url = "https://raw.githubusercontent.com/sgl-project/rbg/$rbgRef/config/crd/bases/workloads.x-k8s.io_rolebasedgroups.yaml"
        Invoke-WebRequest -Uri $url -OutFile $rbgCrd -UseBasicParsing
    } else {
        [IO.File]::WriteAllText($rbgCrd, ($raw -join "`n"), (New-Object System.Text.UTF8Encoding($false)))
    }
}
& kubectl --context $Context apply --server-side -f $rbgCrd | Select-Object -Last 1

# ---- 6) OpenAPI keys Secret + 创建 key（明文只进 argus-genet Secret）---
& kubectl --context $Context -n genet-open-api create secret generic genet-openapi-keys --from-literal=records.json='[]' --dry-run=client -o yaml | & kubectl --context $Context apply -f - | Out-Null
& kubectl --context $Context -n genet-open-api label secret genet-openapi-keys "genet.io/managed=true" "genet.io/type=openapi-keys" --overwrite | Out-Null

function Test-GenetHealth { try { return (Invoke-WebRequest -Uri "$GenetApiBase/health" -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200 } catch { return $false } }
$pf = $null
if (-not (Test-GenetHealth)) {
    $kubectlExe = (Get-Command kubectl).Source
    $pf = Start-Process -FilePath $kubectlExe -ArgumentList @('--context',$Context,'-n','genet','port-forward','svc/genet-backend','18083:8080','--address','127.0.0.1') -PassThru -WindowStyle Hidden
    for ($i = 0; $i -lt 30; $i++) { if (Test-GenetHealth) { break }; Start-Sleep -Seconds 1 }
    if (-not (Test-GenetHealth)) { throw "genet-backend 端口转发 $GenetApiBase 不可达" }
}
try {
    $list = $null
    try { $list = Invoke-RestMethod -Uri "$GenetApiBase/api/admin/apikeys?user=dev-user" -TimeoutSec 20 } catch { $list = $null }
    $items = @()
    if ($list) { if ($list.items) { $items = @($list.items) } elseif ($list.PSObject.Properties.Name -contains 'data') { $items = @($list.data) } else { $items = @($list) } }
    $k = $items | Where-Object { $_.name -eq 'argus-e2e' } | Select-Object -First 1
    $plain = $null
    if (-not $k) {
        $body = @{ name = 'argus-e2e'; namespace = 'argus-svc'; scope = 'write'; poolType = 'exclusive' } | ConvertTo-Json
        $resp = Invoke-RestMethod -Uri "$GenetApiBase/api/admin/apikeys?user=dev-user" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 30
        $k = if ($resp.item) { $resp.item } else { $resp }
        $plain = $resp.plaintextKey
        Write-Host "created api key id=$($k.id) preview=$($k.keyPreview) namespace=$($k.namespace) poolType=$($k.poolType) scope=$($k.scope)"
    } else {
        # 已存在：明文仅通过 admin plaintext 端点取（需要加密存储的 key；不落盘不打印）
        $pt = Invoke-RestMethod -Uri "$GenetApiBase/api/admin/apikeys/$($k.id)/plaintext?user=dev-user" -TimeoutSec 20
        $plain = if ($pt.plaintextKey) { $pt.plaintextKey } else { $pt.apiKey }
        Write-Host "api key argus-e2e already exists id=$($k.id) preview=$($k.keyPreview)"
    }
    if (-not $plain) { throw '未取得 API key 明文（plaintext endpoint 无返回）' }
    # Windows 下 /dev/stdin 不可用：用 --from-literal（key 只在进程参数/内存中，不打印/不落盘）
    & kubectl --context $Context -n argus create secret generic argus-genet --from-literal="api-key=$plain" --dry-run=client -o yaml | & kubectl --context $Context apply -f - | Out-Null
    $plain = $null
    Write-Host 'argus-genet Secret written (api-key not shown)'
} finally {
    if ($pf) { try { Stop-Process -Id $pf.Id -Force -ErrorAction SilentlyContinue } catch {} }
}

Write-Host '== genet pods / queues =='
& kubectl --context $Context -n genet get pods -o wide
& kubectl --context $Context get queues.scheduling.volcano.sh
Write-Host 'Next: 05-chartrepo.ps1 (needs by Genet to fetch chart) then 04-argus.ps1.'
