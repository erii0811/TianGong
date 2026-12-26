# Test-only launcher. No shell folders or logon settings are changed.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Desktop,[Parameter(Mandatory)][string]$EntryFolder,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$LinkPin,
  [Parameter(Mandatory)][string]$NodePath,[Parameter(Mandatory)][string]$Archive,
  [Parameter(Mandatory)][string]$PackageRoot,[Parameter(Mandatory)][string]$Plan,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$PlanPin,
  [switch]$UnmanagedOwnerTest)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'desktop-fixture.ps1')
$existing=@(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -Property ProcessId | ForEach-Object {$_.ProcessId})
if($UnmanagedOwnerTest -and $existing.Count){throw 'Negative control needs an idle machine'}
$box=$env:TG_DESKTOP_BOX
$lab=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if(!$IsWindows -or !$box -or $box -cne (Get-Location).Path -or $box -cne $env:TEMP -or
    (Split-Path $box -Parent) -cne (Join-Path $lab 'tmp') -or (Split-Path $box -Leaf) -cnotmatch '^tg-electron-[a-zA-Z0-9]{6}$' -or
    $env:DSH_HOME -cne "$box\home" -or $env:USERPROFILE -cne $box -or $env:APPDATA -cne "$box\roam" -or
    $env:LOCALAPPDATA -cne "$box\local" -or $env:TG_STEPS -ne '0' -or (Test-Path "$lab\plugin\.git")){
  throw 'Only the isolated entry fixture is allowed'
}
foreach($path in @($box,"$box\user","$box\home",$EntryFolder)){
  if((Get-Item -LiteralPath $path -Force).LinkType){throw 'Linked fixture'}
}
$exe=(Get-Item -LiteralPath (Join-Path $Desktop 'DeepSeek Harness.exe')).FullName
$flag='--disable-gpu-process-for-dx12-info-collection'
$link=Join-Path $EntryFolder 'TianGong-DSH.lnk'
$com=New-Object -ComObject WScript.Shell
function Assert-TiangongDeployment {
  $installed=Get-Item -LiteralPath "$box\home\profiles\desktop\node_modules\@erii0811\tiangong-dsh"
  if($installed.LinkType -ne 'Junction' -or $installed.ResolveLinkTarget($true).FullName -cne $PackageRoot){
    throw 'Unexpected installed package'
  }
  # Do not pass operator configuration through the Desktop process environment.
  $verify=[System.Diagnostics.ProcessStartInfo]::new($NodePath)
  $verify.UseShellExecute=$false
  $verify.CreateNoWindow=$true
  $verify.RedirectStandardOutput=$true
  $verify.Environment['TIANGONG_DEPLOYMENT_SHA256']=$PlanPin
  foreach($arg in @((Join-Path $PSScriptRoot 'desktop-deployment.mjs'),'verify',$Archive,$Desktop,$PackageRoot,$Plan)){
    $verify.ArgumentList.Add($arg)
  }
  $process=[System.Diagnostics.Process]::Start($verify)
  try {
    $json=$process.StandardOutput.ReadToEnd()
    $process.WaitForExit()
    if($process.ExitCode -ne 0 -or ($json|ConvertFrom-Json).environment -cne $PlanPin){throw 'Deployment drift'}
  } finally {$process.Dispose()}
}
function Assert-TiangongLink([string]$file) {
  if((Get-Item -LiteralPath $file -Force).LinkType -or
    (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant() -cne $LinkPin){throw 'Shortcut bytes changed'}
  $entry=$com.CreateShortcut($file)
  if($entry.TargetPath -ine $exe -or $entry.WorkingDirectory -ine $Desktop -or $entry.Arguments -cne $flag -or
     (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant() -cne $LinkPin){
    throw 'Shortcut policy mismatch'
  }
}
Assert-TiangongLink $link
$startup=New-Item -ItemType Directory -Path (Join-Path $box 'simulated-Startup')
$login=Join-Path $startup.FullName 'TianGong-DSH.lnk'
[IO.File]::Copy($link,$login,$false)
$probe="$box\observations.jsonl"
function Read-TiangongRows {
  if(Test-Path -LiteralPath $probe){
    foreach($line in Get-Content -LiteralPath $probe){
      if($line.EndsWith('}')){ConvertFrom-Json -InputObject $line}
    }
  }
}
$result=[Collections.Generic.List[object]]::new()
$second=$false
$routes=if($UnmanagedOwnerTest){'unmanaged-owner'}else{@('managed','managed-restart','startup-copy','updated-argument')}
foreach($route in $routes){
  $shortcut=if($route -eq 'startup-copy'){$login}else{$link}
  Assert-TiangongDeployment
  Assert-TiangongLink $shortcut
  $argsList=@(('"--user-data-dir='+$box+'\user"'),'--disable-background-networking','--proxy-server=http://127.0.0.1:1',
    '"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"')
  $updated=$route -eq 'updated-argument'
  if($updated){$argsList+='--updated'}
  $count=@(Read-TiangongRows).Count
  Wait-FixtureIdle $existing
  $start=Get-Date
  # Negative control only. Use a new, local fixture owner, never an existing user process.
  $launch=if($UnmanagedOwnerTest){$exe}else{$shortcut}
  $child=Start-Process -FilePath $launch -ArgumentList $argsList -PassThru -WindowStyle Hidden
  $owned=$false
  $gpu=$null
  try {
    $expected=@($exe)
    if(!$UnmanagedOwnerTest){$expected+=$flag}
    $expected+=@($argsList|ForEach-Object {$_.Trim('"')})
    $rec=Wait-FixtureIdentity $child $start $PID $expected
    $owned=$true
    $flagCount=[int](!$UnmanagedOwnerTest)
    $limit=(Get-Date).AddSeconds(58)
    do {
      Start-Sleep -Milliseconds 300
      $events=@(Read-TiangongRows|Select-Object -Skip $count)
    }until($events.Count -ge 4 -or $child.HasExited -or (Get-Date) -ge $limit)
    if($child.HasExited -or ($events.step -join ',') -cne 'host,client,mounted,done'){throw "Workspace not ready ($route) exited=$($child.HasExited) status=$($events.step -join ',')"}
    $gpu=Get-FixtureGpu $child $exe $box
    if($route -in 'managed','unmanaged-owner'){
      Assert-TiangongDeployment
      Assert-TiangongLink $link
      $next=Start-Process -FilePath $link -ArgumentList $argsList -PassThru -WindowStyle Hidden
      try {
        if(!$next -or $next.Id -eq $child.Id -or !$next.WaitForExit(18000) -or $next.ExitCode -ne 0 -or
          $child.HasExited){throw 'Second launch did not exit normally with original owner alive'}
        $after=Get-CimInstance Win32_Process -Filter "ProcessId=$($child.Id)"
        if(!$after -or $after.CreationDate -ne $rec.CreationDate -or $after.ParentProcessId -ne $PID -or
          $after.ExecutablePath -cne $exe -or $after.CommandLine -cne $rec.CommandLine -or $child.HasExited){
          throw 'Original owner or launch policy changed'
        }
        Assert-TiangongLink $link
        $repeat=[ordered]@{exitCode=$next.ExitCode;ownerRechecked=$true;ownerArgsUnchanged=$true;
          ownerManaged=($flagCount -eq 1);activationObserved=$false}
        $second=@(Read-TiangongRows).Count -eq 4
        if(!$second){throw 'Duplicate plugin registration'}
      } finally {if($next){$next.Dispose()}}
    }
  } finally {
    # Only this original, freshly launched, path- and fixture-verified process handle.
    if($owned -and !$child.HasExited){$child.Kill();if(!$child.WaitForExit(10000)){throw 'Termination failed'}}
  }
  if(!$gpu.WaitForExit(5000)){throw 'Unassisted exit failed'}
  $delay=[int]($gpu.ExitTime-$child.ExitTime).TotalMilliseconds
  if($delay -lt 0 -or $delay -gt 5000){throw 'GPU timing outside observation window'}
  $journal=@(Get-ChildItem "$box\journal" -Filter '*.jsonl'|Get-Content|ForEach-Object {$_|ConvertFrom-Json}|
    Where-Object {$_.pid -eq $child.Id -and $_.event -in 'started','workspace-ready','quit-requested','workspace-failed'}|
    ForEach-Object {$_.event})
  if(($journal -join ',') -cne 'started,workspace-ready'){throw 'Journal mismatch'}
  $result.Add([ordered]@{route=$route;launchUtcMs=([DateTimeOffset]$child.StartTime).ToUnixTimeMilliseconds();
    deploymentVerified=$true;journalAfterExit=$true;
    exitUtcMs=([DateTimeOffset]$child.ExitTime).ToUnixTimeMilliseconds();gpuDelayMs=$delay;updatedParameter=$updated;
    shortcutVerified=$true;observedFlag=($flagCount -eq 1);workspaceReady=$true;profileIsolated=$true})
  $gpu.Dispose();$child.Dispose()
  Wait-FixtureIdle $existing
}
[ordered]@{routes=$result;entrySHA256=$LinkPin;secondLaunchSingleOwner=$second;repeat=$repeat;logonObserved=$false;
  realUpdaterObserved=$false;complete=$true;production=$false;release=$false}|ConvertTo-Json -Depth 6 -Compress
