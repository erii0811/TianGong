param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\dragon-rider'),
    [string]$DataDir = (Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\dragon-rider'),
    [switch]$PurgeData
)

$ErrorActionPreference = 'Stop'

$leaf = Split-Path -Leaf $TargetDir
if ($leaf -ne 'dragon-rider') {
    throw "安全拦截：卸载目标末段目录名必须为 dragon-rider，当前为 $leaf"
}

if (Test-Path -LiteralPath $TargetDir -PathType Container) {
    $targetItem = Get-Item -LiteralPath $TargetDir -Force
    if (($targetItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "安全拦截：拒绝删除符号链接/联接点目录：$TargetDir"
    }
    $manifestPath = Join-Path $TargetDir 'plugin.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "安全拦截：目标目录缺少 plugin.json，拒绝删除：$TargetDir"
    }
    $rawManifest = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8) -replace '^\uFEFF', ''
    $manifest = $rawManifest | ConvertFrom-Json
    if ($manifest.name -cne 'dragon-rider') {
        throw "安全拦截：目标目录 plugin.json.name 不是 dragon-rider（当前为 $($manifest.name)）"
    }
}

# 停止运行中的 dragon-rider-bridge Sidecar（严格校验整型端口与非符号链接）
try {
    $runtimeDir = Join-Path $DataDir 'runtime'
    if (Test-Path -LiteralPath $runtimeDir -PathType Container) {
        foreach ($rtFile in (Get-ChildItem -LiteralPath $runtimeDir -Filter '*.json' -File -ErrorAction SilentlyContinue)) {
            try {
                if (($rtFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
                $rec = ([System.IO.File]::ReadAllText($rtFile.FullName, [System.Text.Encoding]::UTF8) -replace '^\uFEFF', '') | ConvertFrom-Json
                if ($rec.id -cne 'dragon-rider-bridge') { continue }
                $recPort = 0
                if (-not ($rec.port -is [int] -or $rec.port -is [long])) { continue }
                if (-not [int]::TryParse([string]$rec.port, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recPort) -or $recPort -lt 1 -or $recPort -gt 65535) { continue }
                if (-not ($rec.token -is [string]) -or $rec.token -cnotmatch '\A[a-f0-9]{48}\z') { continue }
                $headers = @{ 'Authorization' = "Bearer $($rec.token)"; 'Content-Type' = 'application/json' }
                Invoke-RestMethod -Uri "http://127.0.0.1:$recPort/runtime/stop" -Method Post -Headers $headers -Body '{}' -TimeoutSec 3 -UseBasicParsing | Out-Null
            } catch { }
        }
    }
} catch { }

if (Test-Path -LiteralPath $TargetDir -PathType Container) {
    Remove-Item -Recurse -Force -LiteralPath $TargetDir
    Write-Host "[龙骑士] 已移除插件目录：$TargetDir"
} else {
    Write-Host "[龙骑士] 插件目录不存在，跳过：$TargetDir"
}

if ($PurgeData -and (Split-Path -Leaf $DataDir) -eq 'dragon-rider' -and (Test-Path -LiteralPath $DataDir -PathType Container)) {
    $dataItem = Get-Item -LiteralPath $DataDir -Force
    if (($dataItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "安全拦截：拒绝删除符号链接/联接点数据目录：$DataDir"
    }
    Remove-Item -Recurse -Force -LiteralPath $DataDir
    Write-Host "[龙骑士] 已清理独立数据目录：$DataDir"
}

Write-Host '[龙骑士] 卸载完成（未触碰原版天工目录与数据）。'
