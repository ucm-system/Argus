# Argus · pool-e2e：采集脱敏验收证据到 scripts/e2e/pool-e2e/evidence/
#
# 前置：新集群已部署完成；宿主机已 port-forward：
#   kubectl --context kind-argus-pool-e2e -n argus port-forward svc/argus 18080:8080
#   kubectl --context kind-argus-pool-e2e -n genet port-forward svc/genet-backend 18083:8080
# 用法：pwsh -NoProfile -File scripts/e2e/pool-e2e/scripts/09-collect-evidence.ps1
# 约束：Genet OpenAPI key 只在内存中用于请求，不写入任何证据文件；输出全部脱敏。
[CmdletBinding()]
param(
    [string]$Context = 'kind-argus-pool-e2e',
    [string]$ArgusBase = 'http://127.0.0.1:18080',
    [string]$GenetBase = 'http://127.0.0.1:18083',
    [string]$RepoRoot = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $RepoRoot) { $RepoRoot = Get-PoolE2ERepoRoot -Start (Join-Path $PSScriptRoot '..') }
$ev = Join-Path $RepoRoot 'scripts\e2e\pool-e2e\evidence'
New-Item -ItemType Directory -Force -Path $ev | Out-Null
function Save-Cmd([string]$File, [scriptblock]$Block) {
    $out = & $Block 2>&1 | Out-String
    [IO.File]::WriteAllText((Join-Path $ev $File), $out, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "saved $File"
}
function Save-Json([string]$File, $Object) {
    $Object | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath (Join-Path $ev $File) -Encoding utf8
    Write-Host "saved $File"
}
$kind = Resolve-PoolE2ETool -Name 'kind.exe' -RepoRoot $RepoRoot
$helm = Resolve-PoolE2ETool -Name 'helm.exe' -RepoRoot $RepoRoot
$dataRoot = Get-PoolE2EDataRoot -RepoRoot $RepoRoot
Set-PoolE2EHelmHome -DataRoot $dataRoot | Out-Null

Write-Host '== versions =='
$versions = @()
$versions += "date_utc=$(Get-Date -Format o)"
$versions += "argus_commit=$(git -C $RepoRoot rev-parse HEAD)"
$versions += "argus_dirty_files=$((git -C $RepoRoot status --porcelain | Measure-Object).Count) (worktree includes in-progress SPA + Genet compatibility changes; no commit made)"
$versions += "genet_commit=163922b48deb8ad4674f03e6c2cf40729645b620 (ucm-system/genet main, 2026-12-14)"
$versions += "kind=$(& $kind version | Out-String)"
$versions += "kubectl=$((& kubectl version --client 2>&1 | Select-Object -First 1) -join '')"
$versions += "helm=$(& $helm version --short 2>&1)"
$versions += "volcano_chart=1.16.1"
$versions += "cert_manager=v1.16.3"
$versions += "rbg_crd=sgl-project/rbg main workloads.x-k8s.io_rolebasedgroups.yaml (v1alpha2; only CRD installed, no RBG controller)"
$versions += ''
$versions += '=== docker images (host) ==='
$versions += (docker images --format '{{.Repository}}:{{.Tag}} {{.ID}} {{.Size}}' | Where-Object { $_ -match 'argus-server:dev|genet-backend:pool-e2e|argus-fake-device-plugin:dev|e2e-nginx:1.0' })
$versions += ''
$versions += '=== running pod images ==='
$versions += (& kubectl --context $Context -n argus get pod -l app.kubernetes.io/name=argusd -o jsonpath='{.items[0].spec.containers[0].image}{" "}{.items[0].status.containerStatuses[0].imageID}' 2>&1) + '  (argusd)'
$versions += (& kubectl --context $Context -n genet get pod -l app=genet-backend -o jsonpath='{.items[0].spec.containers[0].image}{" "}{.items[0].status.containerStatuses[0].imageID}' 2>&1) + '  (genet-backend)'
[IO.File]::WriteAllText((Join-Path $ev 'versions.txt'), ($versions -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host 'saved versions.txt'

Write-Host '== cluster / devices / volcano =='
Save-Cmd 'nodes-wide.txt' { & kubectl --context $Context get nodes -o wide }
Save-Cmd 'nodes-labels.txt' { & kubectl --context $Context get nodes --show-labels }
Save-Cmd 'nodes-allocatable-fake-devices.txt' { & kubectl --context $Context get nodes -o 'custom-columns=NAME:.metadata.name,A910:.status.allocatable.huawei\.com/Ascend910,A910C:.status.allocatable.huawei\.com/Ascend910C,A950:.status.allocatable.huawei\.com/Ascend950,NVIDIAGPU:.status.allocatable.nvidia\.com/gpu,CPU:.status.allocatable.cpu,MEMORY:.status.allocatable.memory' }
Save-Cmd 'nodes-taints.txt' { & kubectl --context $Context get nodes -o 'custom-columns=NAME:.metadata.name,TAINTS:.spec.taints[*].key' }
Save-Cmd 'fake-device-pods.txt' { & kubectl --context $Context -n fake-device get pods -o wide }
Save-Cmd 'fake-device-registration-logs.txt' { & kubectl --context $Context -n fake-device logs ds/fake-device-ascend910 --tail=4 --prefix; & kubectl --context $Context -n fake-device logs ds/fake-device-nvidia-gpu --tail=4 --prefix }
Save-Cmd 'volcano-pods.txt' { & kubectl --context $Context -n volcano-system get pods -o wide }
Save-Cmd 'volcano-crds.txt' { & kubectl --context $Context get crd | Select-String 'volcano' }
Save-Cmd 'volcano-queues.txt' { & kubectl --context $Context get queues.scheduling.volcano.sh -o 'custom-columns=NAME:.metadata.name,WEIGHT:.spec.weight,STATE:.status.state,CAPABILITY:.spec.capability,GUARANTEE:.spec.guarantee' }
Save-Cmd 'volcano-podgroups.txt' { & kubectl --context $Context -n genet-infer get podgroups.scheduling.volcano.sh -o 'custom-columns=NAME:.metadata.name,PHASE:.status.phase,QUEUE:.spec.queue,MIN:.spec.minMember,RUNNING:.status.running' }
Save-Cmd 'podgroup-blocked-describe.txt' { & kubectl --context $Context -n genet-infer describe podgroup e2e-a950-blocked-pg }

Write-Host '== genet / argus =='
Save-Cmd 'genet-pods.txt' { & kubectl --context $Context -n genet get pods,deploy -o wide }
Save-Cmd 'argus-pods.txt' { & kubectl --context $Context -n argus get pods,deploy,svc -o wide }
Save-Cmd 'argus-config-effective.txt' { & kubectl --context $Context -n argus get cm argus-config -o jsonpath='{.data}' | ConvertFrom-Json | ConvertTo-Json }
Save-Cmd 'genet-infer-resources.txt' { & kubectl --context $Context -n genet-infer get pods,deploy,svc,endpoints,podgroups,rbg -o wide }
Save-Cmd 'rbg-status.txt' { & kubectl --context $Context -n genet-infer get rbg -o 'custom-columns=NAME:.metadata.name,GENERATION:.metadata.generation,OBSERVED:.status.observedGeneration,READY:.status.conditions[?(@.type=="Ready")].status' }

Write-Host '== Argus APIs (dev auth Bearer dev) =='
$hDev = @{ Authorization = 'Bearer dev' }
foreach ($ep in @(@('pool.json', '/api/v1/pool?refresh=true'), @('services.json', '/api/v1/services'), @('queue-status.json', '/api/v1/queue-status'), @('podgroups.json', '/api/v1/podgroups'), @('blocked.json', '/api/v1/blocked'))) {
    try {
        $r = Invoke-RestMethod -Uri ($ArgusBase + $ep[1]) -Headers $hDev -TimeoutSec 40
        Save-Json $ep[0] $r
    } catch { Write-Warning "GET $($ep[1]) failed: $($_.Exception.Message)" }
}

Write-Host '== Genet OpenAPI (key read from argus-genet Secret, never written to evidence) =='
$key = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String((& kubectl --context $Context -n argus get secret argus-genet -o jsonpath='{.data.api-key}')))
$hGenet = @{ Authorization = "Bearer $key" }
try {
    $rels = Invoke-RestMethod -Uri "$GenetBase/api/open/helm/releases?light=true" -Headers $hGenet -TimeoutSec 30
    $summary = @()
    foreach ($item in $rels.items) {
        $g = Invoke-RestMethod -Uri "$GenetBase/api/open/helm/releases/$($item.name)" -Headers $hGenet -TimeoutSec 30
        $summary += [ordered]@{
            name = $g.name; namespace = $g.namespace; status = $g.status; revision = $g.revision; updatedAt = $g.updatedAt; description = $g.description
            chart = $g.chart; chartVersion = $g.chartVersion
            callInfo = [ordered]@{ endpoint = [ordered]@{ status = $g.callInfo.endpoint.status; url = $g.callInfo.endpoint.url; message = $g.callInfo.endpoint.message } }
            pods = @($g.pods | ForEach-Object { [ordered]@{ name = $_.name; phase = $_.phase; ready = $_.ready; nodeName = $_.nodeName } })
        }
    }
    Save-Json 'genet-releases.json' $summary
} catch { Write-Warning "Genet releases collect failed: $($_.Exception.Message)" }
try {
    $q = Invoke-RestMethod -Uri "$GenetBase/api/open/queue" -Headers $hGenet -TimeoutSec 20
    Save-Json 'genet-queue.json' $q
} catch { Write-Warning "Genet queue collect failed: $($_.Exception.Message)" }
$key = $null
Write-Host 'done.'
