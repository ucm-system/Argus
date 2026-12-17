# Argus · pool-e2e：独立 PostgreSQL + 构建当前 worktree 的 argus-server:dev + 部署控制面
#
# 用法（仓库根；先跑 03-genet.ps1 生成 argus-genet Secret；先/后跑 05-chartrepo.ps1 均可）：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/04-argus.ps1
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/04-argus.ps1 -SkipBuild   # 复用已有 argus-server:dev
#
# 做什么：
# 1) 独立 PG 容器 argus-pg-e2e（postgres:16-alpine，宿主端口 55432，库 argus_e2e）——不碰现有 argus-pg/argus 库
# 2) docker build 当前 worktree 的 server + embedded web（deploy/docker/server.Dockerfile，含未提交改动），kind load
# 3) Secret argus-db（DSN 指向 host.docker.internal:55432）——DSN 含本地 dev 口令，不进仓库
# 4) kubectl apply -k scripts/e2e/pool-e2e/kustomize/overlay（引用仓库通用清单 + pool-e2e 补丁）
# 5) 等迁移 Job 完成、argusd rollout 成功
[CmdletBinding()]
param(
    [string]$Context = 'kind-argus-pool-e2e',
    [string]$RepoRoot = '',
    [int]$PgPort = 55432,
    [string]$DbName = 'argus_e2e',
    [string]$PgContainer = 'argus-pg-e2e',
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$dataRoot = Get-PoolE2EDataRoot -RepoRoot $RepoRoot
$kind = Resolve-PoolE2ETool -Name 'kind.exe' -RepoRoot $RepoRoot

# ---- 1) PG 容器 -------------------------------------------------------
$existing = & docker ps -a --format '{{.Names}}' | Where-Object { $_ -eq $PgContainer }
if ($existing) {
    $running = & docker ps --format '{{.Names}}' | Where-Object { $_ -eq $PgContainer }
    if (-not $running) { & docker start $PgContainer | Out-Null }
} else {
    & docker run -d --name $PgContainer -e POSTGRES_USER=argus -e POSTGRES_PASSWORD=argus -e POSTGRES_DB=$DbName -p "${PgPort}:5432" postgres:16-alpine | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'docker run postgres failed' }
}
for ($i = 0; $i -lt 40; $i++) { & docker exec $PgContainer pg_isready -U argus -d $DbName *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 1 }
if ($LASTEXITCODE -ne 0) { throw 'argus-pg-e2e not ready' }
Write-Host "== PG ready: $PgContainer port=$PgPort db=$DbName"

# ---- 2) 构建并导入 Argus 镜像 ----------------------------------------
if (-not $SkipBuild) {
    $sha = (& git -C $RepoRoot rev-parse HEAD).Trim()
    Write-Host "== docker build argus-server:dev (worktree @ $sha, includes uncommitted server+web changes)"
    & docker build -f (Join-Path $RepoRoot 'deploy\docker\server.Dockerfile') -t argus-server:dev --build-arg VERSION=pool-e2e --build-arg COMMIT="$sha-dirty" $RepoRoot
    if ($LASTEXITCODE -ne 0) { throw 'argus-server build failed' }
}
& $kind load docker-image argus-server:dev --name ($Context -replace '^kind-','') | Select-Object -Last 1

# ---- 3) Secrets -------------------------------------------------------
$dsn = "postgres://argus:argus@host.docker.internal:${PgPort}/${DbName}?sslmode=disable"
& kubectl --context $Context -n argus create secret generic argus-db --from-literal="dsn=$dsn" --dry-run=client -o yaml | & kubectl --context $Context apply -f - | Out-Null
$hasGenet = & kubectl --context $Context -n argus get secret argus-genet -o name 2>$null
if (-not $hasGenet) { throw 'argus-genet Secret 不存在：先运行 03-genet.ps1 写入 Genet OpenAPI key' }

# ---- 4) apply overlay + 迁移 + rollout --------------------------------
& kubectl --context $Context apply -k (Join-Path $RepoRoot 'scripts\e2e\pool-e2e\kustomize\overlay')
if ($LASTEXITCODE -ne 0) { throw 'apply overlay failed' }
& kubectl --context $Context -n argus wait --for=condition=complete job/argusd-migrate --timeout=180s
if ($LASTEXITCODE -ne 0) { throw 'argusd-migrate job did not complete' }
& kubectl --context $Context -n argus rollout status deploy/argusd --timeout=180s
if ($LASTEXITCODE -ne 0) { throw 'argusd rollout failed' }
& kubectl --context $Context -n argus get pods -o wide
Write-Host 'Next: port-forward svc/argus 18080:8080 and verify /readyz, then 06-deploy-releases.ps1 / 07-fake-rbg-status.ps1 / 08-ui-screenshots.mjs / 09-collect-evidence.ps1'
