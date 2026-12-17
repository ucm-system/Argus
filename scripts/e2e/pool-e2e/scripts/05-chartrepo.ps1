# Argus · pool-e2e：把本仓最小 Stack chart 打包并在新集群部署「假 ChartMuseum」（静态 nginx）
#
# 用法（仓库根）：
#   pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/05-chartrepo.ps1
#
# 做什么：
# 1) helm package charts/unified-cache-stack → .data/pool-e2e/chartrepo/*.tgz（name=unified-cache-stack version=3.0.0）
# 2) 生成 ConfigMap/Deployment/Service `genet-chartrepo`（namespace genet），nginx 提供：
#      GET /api/chartrepo/charts/charts            → charts 索引 JSON
#      GET /chartrepo/charts/charts/<name>-<ver>.tgz → chart 包
# 3) apply，rollout restart genet-backend 立刻刷新 chart 缓存，并轮询日志确认 totalChartsInCache>=1
#
# 前置：kind 节点已有 nginx:latest（脚本会尝试 docker save→kind load；若失败请手工导入）。
[CmdletBinding()]
param(
    [string]$Context = 'kind-argus-pool-e2e',
    [string]$Namespace = 'genet',
    [string]$RepoRoot = '',
    [string]$NginxImage = 'nginx:alpine',
    [switch]$SkipLoadImage
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$dataRoot = Get-PoolE2EDataRoot -RepoRoot $RepoRoot
$helm = Resolve-PoolE2ETool -Name 'helm.exe' -RepoRoot $RepoRoot
$kind = Resolve-PoolE2ETool -Name 'kind.exe' -RepoRoot $RepoRoot
Set-PoolE2EHelmHome -DataRoot $dataRoot | Out-Null

$chartDir = Join-Path $RepoRoot 'scripts\e2e\pool-e2e\charts\unified-cache-stack'
$outDir = Join-Path $dataRoot 'chartrepo'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Get-ChildItem $outDir -Filter '*.tgz' -ErrorAction SilentlyContinue | Remove-Item -Force

Write-Host '== 1/3 helm package unified-cache-stack =='
& $helm package $chartDir -d $outDir | Write-Host
$tgz = Get-ChildItem $outDir -Filter 'unified-cache-stack-*.tgz' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $tgz) { throw '没有打包出 unified-cache-stack chart' }
Write-Host "   $($tgz.Name) ($($tgz.Length) B)"

if (-not $SkipLoadImage) {
    $loaded = docker image inspect $NginxImage --format '{{.Id}}' 2>$null
    if (-not $loaded) { throw "本机没有 $NginxImage；先 docker pull 或 -NginxImage 指定已有镜像" }
    & $kind load docker-image $NginxImage --name 'argus-pool-e2e' 2>&1 | Select-Object -Last 1 | Write-Host
}

Write-Host '== 2/3 生成 chartrepo 清单 =='
$chartsJson = "[`n  {`n    `"name`": `"unified-cache-stack`",`n    `"version`": `"3.0.0`",`n    `"urls`": [`"chartrepo/charts/charts/$($tgz.Name)`"]`n  }`n]"
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($tgz.FullName))
$manifest = @"
apiVersion: v1
kind: ConfigMap
metadata:
  name: genet-chartrepo
  namespace: $Namespace
data:
  nginx.conf: |
    server {
      listen 80;
      server_name _;
      root /usr/share/nginx/html;
      location / { }
      location ^~ /api/ { default_type application/json; }
    }
  charts: |
$(($chartsJson -split "`n" | ForEach-Object { "    $_" }) -join "`n")
binaryData:
  $($tgz.Name): "$b64"
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: genet-chartrepo
  namespace: $Namespace
  labels: { app: genet-chartrepo }
spec:
  replicas: 1
  selector:
    matchLabels: { app: genet-chartrepo }
  template:
    metadata:
      labels: { app: genet-chartrepo }
    spec:
      automountServiceAccountToken: false
      tolerations:
        - key: node-role.kubernetes.io/control-plane
          operator: Exists
      nodeSelector:
        node-role.kubernetes.io/control-plane: ""
      containers:
        - name: nginx
          image: $NginxImage
          imagePullPolicy: IfNotPresent
          ports: [{ containerPort: 80, name: http }]
          readinessProbe:
            httpGet: { path: /api/chartrepo/charts/charts, port: http }
            initialDelaySeconds: 2
            periodSeconds: 5
          volumeMounts:
            - { name: conf, mountPath: /etc/nginx/conf.d/default.conf, subPath: nginx.conf }
            - { name: html, mountPath: /usr/share/nginx/html/api/chartrepo/charts/charts, subPath: charts }
            - { name: html, mountPath: /usr/share/nginx/html/chartrepo/charts/charts/$($tgz.Name), subPath: $($tgz.Name) }
          resources:
            requests: { cpu: 10m, memory: 16Mi }
            limits: { cpu: 100m, memory: 64Mi }
      volumes:
        - name: conf
          configMap: { name: genet-chartrepo, items: [{ key: nginx.conf, path: nginx.conf }] }
        - name: html
          configMap:
            name: genet-chartrepo
            items:
              - { key: charts, path: charts }
              - { key: $($tgz.Name), path: $($tgz.Name) }
---
apiVersion: v1
kind: Service
metadata:
  name: genet-chartrepo
  namespace: $Namespace
  labels: { app: genet-chartrepo }
spec:
  type: ClusterIP
  selector: { app: genet-chartrepo }
  ports:
    - name: http
      port: 80
      targetPort: http
"@
$manifestPath = Join-Path $dataRoot 'chartrepo.rendered.yaml'
[IO.File]::WriteAllText($manifestPath, $manifest, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "   → $manifestPath"

Write-Host '== 3/3 apply + 刷新 Genet chart 缓存 =='
& kubectl --context $Context apply -f $manifestPath | Write-Host
& kubectl --context $Context -n $Namespace rollout restart deploy/genet-chartrepo | Write-Host
& kubectl --context $Context -n $Namespace rollout status deploy/genet-chartrepo --timeout=120s | Write-Host
& kubectl --context $Context -n $Namespace rollout restart deploy/genet-backend | Write-Host
& kubectl --context $Context -n $Namespace rollout status deploy/genet-backend --timeout=180s | Write-Host
$ok = $false
for ($i = 0; $i -lt 30; $i++) {
    $log = & kubectl --context $Context -n $Namespace logs deploy/genet-backend --tail=200 2>$null
    if ($log -match 'Chart cache refreshed.*totalChartsInCache":1') { $ok = $true; break }
    Start-Sleep -Seconds 2
}
if ($ok) { Write-Host '   Chart cache refreshed: totalChartsInCache=1' } else { Write-Warning '未在日志中看到 totalChartsInCache=1，检查 chartrepo 可达性与 Genet 日志' }

