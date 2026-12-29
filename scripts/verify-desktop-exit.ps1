# PowerShell 7, disposable Windows lab only. Observe abnormal primary exit independently
# of the launcher. Never treat a recovered GPU orphan as an unattended clean exit.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Desktop,
  [switch]$IsolatedInstance,
  [switch]$Soak,
  [switch]$Cold20,
  [switch]$NoAssist,
  [ValidatePattern('^[a-f0-9]{64}$')][string]$Challenge,
  [ValidateSet('default','skip-dx12-info')][string]$GpuMode='default',
  [ValidateSet('absent','disabled','enabled')][string]$Control
)
$ErrorActionPreference = 'Stop'
function Get-TiangongExitMilliseconds($Process, [datetime]$Origin) {
  # An exit code can be visible before Windows signals the handle and finalizes
  # the process times. Never read ExitTime early or substitute the poll time.
  if (!$Process.WaitForExit(0)) { return $null }
  $end=$Process.ExitTime
  if ($end -lt $Process.StartTime -or $end -lt $Origin) { throw 'Invalid process exit timestamp' }
  $elapsed=($end-$Origin).TotalMilliseconds
  if ($elapsed -gt [int]::MaxValue) { throw 'Process lifetime outside measurement range' }
  return [int]$elapsed
}
if (!$IsWindows -or $PSVersionTable.PSVersion.Major -lt 7) { throw 'Windows PowerShell 7 required' }
$plugin = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$lab = Split-Path -Parent $plugin
$tempRoot = (Resolve-Path -LiteralPath $env:TEMP).Path
if ($plugin -cne (Join-Path $lab 'plugin') -or (Test-Path -LiteralPath "$plugin\.git") -or
    $tempRoot -cne (Join-Path $lab 'tmp') -or (Get-Item -LiteralPath $tempRoot).LinkType) { throw 'Disposable lab required' }
$installation = (Resolve-Path -LiteralPath $Desktop).Path
$exe = (Get-Item -LiteralPath (Join-Path $installation 'DeepSeek Harness.exe')).FullName
$nonce = [guid]::NewGuid().ToString('N')
$log = Join-Path $tempRoot "exit-$nonce.jsonl"
$arguments = @('scripts/desktop-lifecycle.mjs', ('"'+$installation+'"'))
if ($Soak) { $arguments += '--soak' }
if ($Cold20) {
  if ($Soak -or $Control -or $Challenge -or !$NoAssist -or $GpuMode -cne 'skip-dx12-info') {throw 'Invalid cold run'}
  $arguments += '--cold-20'
}
if ($Challenge) {
  if (!$Soak -or !$NoAssist -or $GpuMode -cne 'skip-dx12-info') {throw 'Managed soak requires no assistance and approved GPU mode'}
  $arguments += "--challenge=$Challenge"
}
$arguments += "--gpu-mode=$GpuMode"
if ($Control) {
  if ($Soak) {throw 'Static controls cannot include toggles'}
  $arguments += "--control=$Control"
}
if ($IsolatedInstance) { $arguments += '--isolated-instance' }
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$runner = Start-Process -FilePath $node -ArgumentList $arguments -PassThru -WindowStyle Hidden -WorkingDirectory $plugin -RedirectStandardOutput $log -RedirectStandardError "$log.stderr"
$primaries = @{}
$byMain = @{}
$box = $null
$assists = 0
$observed = 0
$timeline = [System.Collections.Generic.List[object]]::new()
$open = @{}
$nativeGpu = $true
$primaryOnly = $true
$late = 0
while ($true) {
  Start-Sleep -Milliseconds 500
  # Always take a final sample of the handles we already hold after the launcher exits.
  $finished=$runner.WaitForExit(0)
  if (!$box) {
    $head = Get-Content -LiteralPath $log -First 1
    if (!$head -or !$head.EndsWith('}')) {
      if ($finished) { break }
      continue
    }
    $fixture = ($head | ConvertFrom-Json).fixture
    if ($fixture -cnotmatch '^tg-electron-[a-zA-Z0-9]{6}$') { throw 'Unexpected test output' }
    $box = Join-Path $tempRoot $fixture
    if ((Get-Item -LiteralPath $box).LinkType -or (Get-Item -LiteralPath "$box\user").LinkType) { throw 'Unexpected link' }
    $quoted = '--user-data-dir="' + (Join-Path $box 'user') + '"'
    $wrapped = '"--user-data-dir=' + (Join-Path $box 'user') + '"'
    $plain = '--user-data-dir=' + (Join-Path $box 'user')
  }
  $children = if (!$finished) { Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe' AND ParentProcessId=$($runner.Id)" }
  foreach ($child in $children) {
    # CIM can return a partial record when the observed process is exiting.
    # Never infer a match from an empty command line or an absent birth time.
    if (!$child.CreationDate -or [string]::IsNullOrWhiteSpace($child.CommandLine)) { continue }
    if ($primaries.ContainsKey($child.ProcessId) -or $child.ExecutablePath -cne $exe -or
        $child.CreationDate -lt $runner.StartTime -or $child.CommandLine.Contains('--type=')) { continue }
    $argsLine = ' ' + $child.CommandLine + ' '
    if (!($argsLine.Contains(" $quoted ") -or $argsLine.Contains(" $wrapped ") -or $argsLine.Contains(" $plain "))) { continue }
    $proc = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
    if (!$proc -or $proc.Path -cne $exe -or [math]::Abs(($proc.StartTime-$child.CreationDate).TotalSeconds) -gt 0.01) { continue }
    $null = $proc.Handle
    $dxFlag=' --disable-gpu-process-for-dx12-info-collection '
    if ($argsLine.Contains($dxFlag) -ne ($GpuMode -ceq 'skip-dx12-info')) {$nativeGpu=$false}
    $argsLine=$argsLine.Replace($dxFlag,' ')
    if ($argsLine -match '--(disable-gpu|use-gl|use-angle|in-process-gpu|disable-software-rasterizer|disable-accelerated|disable-features|no-sandbox)') { $nativeGpu=$false }
    $primaries[$child.ProcessId] = $proc
    $observed++
    $timeline.Add([ordered]@{primary=$observed;startUtcMs=([DateTimeOffset]$proc.StartTime).ToUnixTimeMilliseconds();gpus=[System.Collections.Generic.List[object]]::new();exitMs=$null;code=$null})
    $byMain[$child.ProcessId]=$timeline[$observed-1]
  }
  foreach ($id in @($primaries.Keys)) {
    $main = $primaries[$id]
    $phase = $byMain[$id]
    $exitMs=Get-TiangongExitMilliseconds $main $main.StartTime
    if ($null -eq $exitMs -and !$finished) {
      $gpuRows = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe' AND ParentProcessId=$id"
      foreach ($row in $gpuRows) {
        if (!$row.CreationDate -or [string]::IsNullOrWhiteSpace($row.CommandLine)) { continue }
        if ($row.ExecutablePath -cne $exe -or $row.CreationDate -lt $main.StartTime -or !$row.CommandLine.Contains(' --type=gpu-process ')) {continue}
        $argsLine=' '+$row.CommandLine+' '
        if (!($argsLine.Contains(" $quoted ") -or $argsLine.Contains(" $wrapped ") -or $argsLine.Contains(" $plain "))) {continue}
        $key="$id-$($row.ProcessId)-$($row.CreationDate.Ticks)"
        if (!$open.ContainsKey($key)) {
          $handle=Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
          if (!$handle -or $handle.Path -cne $exe -or [math]::Abs(($handle.StartTime-$row.CreationDate).TotalSeconds) -gt 0.01) {continue}
          $null=$handle.Handle
          $sample=[ordered]@{bornMs=[int]($handle.StartTime-$main.StartTime).TotalMilliseconds;cpuMs=0;endMs=$null;exitCode=$null;assisted=$false}
          $sample.glDisabled=$argsLine.Contains(' --use-gl=disabled ')
          $sample.adapterArgs=$argsLine.Contains(' --gpu-vendor-id=') -and $argsLine.Contains(' --gpu-device-id=')
          $sample.secondary=$sample.glDisabled -and $sample.adapterArgs
          $phase.gpus.Add($sample)
          $open[$key]=@{handle=$handle;sample=$sample;owner=$id}
        }
      }
    }
    foreach ($key in @($open.Keys)) {
      $item=$open[$key]
      if ($item.owner -ne $id) {continue}
      $gpuProc=$item.handle
      $endMs=Get-TiangongExitMilliseconds $gpuProc $main.StartTime
      if ($null -ne $endMs) {
        $item.sample.endMs=$endMs
        $item.sample.exitCode=$gpuProc.ExitCode
        $gpuProc.Dispose()
        $open.Remove($key)
      } else {
        $item.sample.cpuMs=[int]$gpuProc.TotalProcessorTime.TotalMilliseconds
      }
    }
    if ($null -eq $exitMs) {continue}
    $phase.exitMs=$exitMs
    $phase.code=$main.ExitCode
    if ($phase.gpus.Count -eq 0) {$nativeGpu=$false}
    $live=@($open.Values | Where-Object owner -EQ $id)
    if (!$live.Count) { $main.Dispose();$primaries.Remove($id);continue }
    if ($finished -or $NoAssist -or ((Get-Date)-$main.ExitTime).TotalSeconds -lt 10) {continue}
    # Process handles, exact paths, creation times and the private userData bind this one orphan.
    $candidates = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe' AND ParentProcessId=$id"
    foreach ($row in $candidates) {
      if (!$row.CreationDate -or [string]::IsNullOrWhiteSpace($row.CommandLine)) { continue }
      if ($row.ExecutablePath -cne $exe -or $row.CreationDate -lt $main.StartTime -or
          $row.CreationDate -gt $main.ExitTime -or !$row.CommandLine.Contains(' --type=gpu-process ')) { continue }
      $argsLine = ' ' + $row.CommandLine + ' '
      if (!($argsLine.Contains(" $quoted ") -or $argsLine.Contains(" $wrapped ") -or $argsLine.Contains(" $plain "))) { continue }
      $key="$id-$($row.ProcessId)-$($row.CreationDate.Ticks)"
      if (!$open.ContainsKey($key)) {continue}
      $gpu = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
      if (!$gpu) { continue }
      try {
        $null = $gpu.Handle
        if ($gpu.HasExited -or $gpu.Path -cne $exe -or [math]::Abs(($gpu.StartTime-$row.CreationDate).TotalSeconds) -gt 0.01) { continue }
        if (!(Test-Path -LiteralPath "$box\observations.jsonl")) { continue }
        $assists++
        $open[$key].sample.assisted=$true
        $gpu.Kill()
        if (!$gpu.WaitForExit(5000)) { throw 'GPU cleanup incomplete' }
        $open[$key].sample.endMs=Get-TiangongExitMilliseconds $gpu $main.StartTime
        $open[$key].handle.Dispose()
        $open.Remove($key)
      } finally { $gpu.Dispose() }
    }
    $main.Dispose()
    $primaries.Remove($id)
  }
  if ($finished) {break}
}
$runner.WaitForExit()
$exitCode = $runner.ExitCode
$runner.Dispose()
foreach ($main in $primaries.Values) { $main.Dispose() }
$lines = Get-Content -LiteralPath $log
$lines
$kills=@($lines|ForEach-Object{$_|ConvertFrom-Json}|Where-Object primaryKilled -EQ $true)
$primaryOnly=($kills.Count -eq $observed) -and ($observed -gt 0)
$count=0
foreach ($phase in $timeline) {
  $count+=$phase.gpus.Count
  if (!@($phase.gpus | Where-Object { !$_.glDisabled -and $_.endMs -ge $phase.exitMs }).Count -or !$phase.exitMs) {$nativeGpu=$false}
  if ($null -eq $phase.code -or $phase.code -eq 0) {$primaryOnly=$false}
  foreach ($g in $phase.gpus) {
    if ($GpuMode -ceq 'skip-dx12-info' -and $g.glDisabled) {$nativeGpu=$false}
    if (!$g.endMs -or $g.endMs-$phase.exitMs -gt 5000) {$late++}
  }
}
foreach ($entry in $open.Values) {$entry.handle.Dispose()}
$expected=if($Control){1}elseif($Cold20){20}else{3}
$ok = $exitCode -eq 0 -and $observed -eq $expected -and $assists -eq 0 -and $nativeGpu -and $primaryOnly -and !$late -and !$open.Count -and (!$Soak -or $NoAssist)
[ordered]@{challenge=$Challenge; gpuMode=$GpuMode; noAssist=[bool]$NoAssist; observedPrimaries=$observed; observedGpu=$count; nativeGpu=$nativeGpu; primaryOnly=$primaryOnly; late=$late; gpuAssists=$assists; launcherExit=$exitCode; unattendedClean=$ok; timeline=$timeline} | ConvertTo-Json -Depth 8 -Compress
if (!$ok) { exit 2 }
exit 0
