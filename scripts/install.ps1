param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\dragon-rider'),
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not $SkipBuild -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'package.json') -PathType Leaf)) {
    Write-Host '[龙骑士] 正在执行构建...'
    Push-Location $RepoRoot
    try {
        npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build 失败，退出码：$LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

$files = @(
    @('README.md', 'README.md'),
    @('CHANGELOG.md', 'CHANGELOG.md'),
    @('LICENSE', 'LICENSE'),
    @('NOTICE-FORK.md', 'NOTICE-FORK.md'),
    @('assets\logo.svg', 'assets\logo.svg'),
    @('skills\ride-dragon\SKILL.md', 'skills\ride-dragon\SKILL.md'),
    @('dist\hook-dispatch.mjs', 'dist\hook-dispatch.mjs'),
    @('dist\sidecar.mjs', 'dist\sidecar.mjs'),
    @('dist\catdragon-cli.mjs', 'dist\catdragon-cli.mjs'),
    @('sidecars\dragon-bridge\main.mjs', 'sidecars\dragon-bridge\main.mjs'),
    @('sidecars\dragon-bridge\sidecar.json', 'sidecars\dragon-bridge\sidecar.json'),
    @('hooks.json', 'hooks.json'),
    @('plugin.json', 'plugin.json')
)

foreach ($pair in $files) {
    $src = Join-Path $RepoRoot $pair[0]
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
        throw "缺少部署文件：$src"
    }
}

Write-Host "[龙骑士] 正在部署至 $TargetDir（与原版天工目录完全隔离）..."
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'assets') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'dist') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\ride-dragon') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'sidecars\dragon-bridge') | Out-Null

# Only retire the previous standalone package's exact static rule, never a user's custom rule.
$oldRule = Join-Path $TargetDir 'rules\AGENTS.md'
if (Test-Path -LiteralPath $oldRule -PathType Leaf) {
    if ((Get-FileHash -LiteralPath $oldRule -Algorithm SHA256).Hash -eq '5485FF099A217044CFFD3E9A7E937EEC257B37C1DC9AC6BB5F8CF126733DFEBC' -and
        -not (Get-Item -LiteralPath (Split-Path $oldRule)).LinkType -and -not (Get-Item -LiteralPath $oldRule).LinkType) {
        Remove-Item -LiteralPath $oldRule
    } else { Write-Warning '检测到自定义常驻规则，已保留。待命时宿主仍可能加载该文件。' }
}
foreach ($pair in $files) {
    $src = Join-Path $RepoRoot $pair[0]
    $dst = Join-Path $TargetDir $pair[1]
    Copy-Item -Force -LiteralPath $src -Destination $dst
}

# 优雅停止运行中的旧版龙骑士 Sidecar（严格校验非符号链接、整型端口 1..65535、48位十六进制 Token，绝不触碰天工 Sidecar）
$stopped = 0
try {
    $pluginDataDir = if (-not [string]::IsNullOrWhiteSpace($env:PLUGIN_DATA)) { $env:PLUGIN_DATA.Trim() } else { Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\dragon-rider' }
    $runtimeDir = Join-Path $pluginDataDir 'runtime'
    if (Test-Path -LiteralPath $runtimeDir -PathType Container) {
        $rtFiles = Get-ChildItem -LiteralPath $runtimeDir -Filter '*.json' -File -ErrorAction SilentlyContinue
        foreach ($rtFile in $rtFiles) {
            try {
                if (($rtFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
                $rawText = [System.IO.File]::ReadAllText($rtFile.FullName, [System.Text.Encoding]::UTF8) -replace '^\uFEFF', ''
                if ([string]::IsNullOrWhiteSpace($rawText)) { continue }
                $rec = $rawText | ConvertFrom-Json
                if ($rec.id -cne 'dragon-rider-bridge') { continue }
                $recPid = 0
                $recPort = 0
                if (-not ($rec.pid -is [int] -or $rec.pid -is [long])) { continue }
                if (-not [int]::TryParse([string]$rec.pid, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recPid) -or $recPid -le 0) { continue }
                if (-not ($rec.port -is [int] -or $rec.port -is [long])) { continue }
                if (-not [int]::TryParse([string]$rec.port, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recPort) -or $recPort -lt 1 -or $recPort -gt 65535) { continue }
                if (-not ($rec.token -is [string]) -or $rec.token -cnotmatch '\A[a-f0-9]{48}\z') { continue }
                $proc = Get-Process -Id $recPid -ErrorAction SilentlyContinue
                if ($null -eq $proc) { continue }
                $headers = @{ 'Authorization' = "Bearer $($rec.token)"; 'Content-Type' = 'application/json' }
                Invoke-RestMethod -Uri "http://127.0.0.1:$recPort/runtime/stop" -Method Post -Headers $headers -Body '{}' -TimeoutSec 3 -UseBasicParsing | Out-Null
                $stopped += 1
            } catch {
                # Fail-Open
            }
        }
    }
} catch {
    # Fail-Open
}

if ($stopped -gt 0) {
    Write-Host '[龙骑士] 已通知旧版 dragon-rider-bridge Sidecar 优雅退出，新版将由 Antigravity 自动拉起。'
}
Write-Host '[龙骑士] 部署完成。请前往 Antigravity Plugins 页面确认启用「龙骑士」。'
