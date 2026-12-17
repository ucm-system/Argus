# Argus · pool-e2e 脚本共用函数（dot-source 使用，不单独执行）
# 约定：仓库根由调用脚本的 $PSScriptRoot 上溯探测（找 deploy/k8s 或 .git）。
# 外部工具（kind/helm）按：显式参数 > 仓库根 .tools > 任意祖先目录 .tools > PATH 的顺序探测。

function Get-PoolE2ERepoRoot {
    param([string]$Start)
    $dir = (Resolve-Path -LiteralPath $Start).Path
    for ($i = 0; $i -lt 8 -and $dir; $i++) {
        if ((Test-Path -LiteralPath (Join-Path $dir 'deploy\k8s')) -or (Test-Path -LiteralPath (Join-Path $dir '.git'))) { return $dir }
        $parent = Split-Path -Parent $dir
        if ($parent -eq $dir) { break }
        $dir = $parent
    }
    throw "无法从 $Start 向上找到仓库根（deploy\k8s 或 .git）"
}

function Resolve-PoolE2ETool {
    param([string]$Name, [string]$RepoRoot, [string]$Explicit = '')
    $found = $Explicit
    if (-not $found) {
        $dir = $RepoRoot
        for ($i = 0; $i -lt 8 -and $dir; $i++) {
            $candidate = Join-Path $dir ".tools\$Name"
            if (Test-Path -LiteralPath $candidate) { $found = $candidate; break }
            $parent = Split-Path -Parent $dir
            if ($parent -eq $dir) { break }
            $dir = $parent
        }
    }
    if (-not $found) { return $Name }   # 退回 PATH
    # 某些执行沙箱会给仓库 .tools 下的二进制打 Low 完整性标签；kind 以 Low 完整性运行时
    # 连不上 Docker Desktop 的 named pipe（docker ps: permission denied）。复制到 .data 下的
    # 运行目录并显式设为 Medium（失败则保持原路径，不阻断为普通环境准备的脚本）。
    $base = Split-Path -Leaf $found
    if ($base -notmatch '\.exe$') { return $found }
    $binDir = Join-Path (Get-PoolE2EDataRoot -RepoRoot $RepoRoot) 'bin'
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $copy = Join-Path $binDir $base
    try {
        $needCopy = $true
        if (Test-Path -LiteralPath $copy) {
            $srcHash = (Get-FileHash -LiteralPath $found -Algorithm SHA256).Hash
            $dstHash = (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash
            $needCopy = ($srcHash -ne $dstHash)
        }
        if ($needCopy) { Copy-Item -LiteralPath $found -Destination $copy -Force }
        if (Get-Command icacls.exe -ErrorAction SilentlyContinue) {
            & icacls.exe $copy /setintegritylevel Medium *> $null
        }
        return $copy
    } catch {
        return $found
    }
}

function Get-PoolE2EDataRoot {
    param([string]$RepoRoot)
    $root = Join-Path $RepoRoot '.data\pool-e2e'
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    return $root
}

# helm 在部分 Windows 环境写 %APPDATA%\helm 会 Access denied：统一用仓库 .data 下的私有配置/缓存。
function Set-PoolE2EHelmHome {
    param([string]$DataRoot)
    $helmRoot = Join-Path $DataRoot 'helm'
    New-Item -ItemType Directory -Force -Path $helmRoot | Out-Null
    $env:HELM_REPOSITORY_CONFIG = Join-Path $helmRoot 'repositories.yaml'
    $env:HELM_REPOSITORY_CACHE = Join-Path $helmRoot 'cache'
    $env:HELM_REGISTRY_CONFIG = Join-Path $helmRoot 'registry.json'
    if (-not (Test-Path -LiteralPath $env:HELM_REPOSITORY_CONFIG)) {
        Set-Content -LiteralPath $env:HELM_REPOSITORY_CONFIG -Encoding ascii -Value @('apiVersion: ""', 'generated: "0001-01-01T00:00:00Z"', 'repositories: []')
    }
    return $helmRoot
}
