# Run only from desktop-lifecycle.mjs in its disposable, disconnected profile.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Desktop,[Parameter(Mandatory)][string]$NodePath,
  [Parameter(Mandatory)][string]$Archive,[Parameter(Mandatory)][string]$PackageRoot,
  [Parameter(Mandatory)][string]$Plan,[Parameter(Mandatory)][string]$PlanPin)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'desktop-fixture.ps1')
$box=$env:TG_DESKTOP_BOX
$lab=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if(!$IsWindows -or !$box -or $box -cne (Get-Location).Path -or $box -cne $env:TEMP -or
    (Split-Path $box -Parent) -cne (Join-Path $lab 'tmp') -or (Split-Path $box -Leaf) -cnotmatch '^tg-electron-[a-zA-Z0-9]{6}$' -or
    $env:DSH_HOME -cne "$box\home" -or $env:USERPROFILE -cne $box -or $env:APPDATA -cne "$box\roam" -or
    $env:LOCALAPPDATA -cne "$box\local" -or $env:TG_STEPS -ne '0' -or (Test-Path "$lab\plugin\.git")){
  throw 'Only the isolated entry fixture is allowed'
}
$folder=(New-Item -ItemType Directory -Path "$box\guard").FullName
$stage=Join-Path $PSScriptRoot 'stage-guarded-entry.ps1'
$link=Join-Path $folder 'TianGong-Guarded.lnk'
$exe=Join-Path $Desktop 'DeepSeek Harness.exe'
$flag='--disable-gpu-process-for-dx12-info-collection'
$options=@(('"--user-data-dir='+$box+'\user"'),'--disable-background-networking','--proxy-server=http://127.0.0.1:1',
    '"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"')
$receipt=Join-Path $box 'tiangong-owner.json'
$settings=& $stage -EntryFolder $folder -Create -Desktop $Desktop -Archive $Archive -Plan $Plan -PlanPin $PlanPin -PackageRoot $PackageRoot -ProfileRoot $box -NodePath $NodePath -OfflineFixture | ConvertFrom-Json
$pin=$settings.entrySHA256
$null=& $stage -EntryFolder $folder -LinkPin $pin
function Invoke-FixtureLink {
  if((Get-FileHash -LiteralPath $link).Hash.ToLowerInvariant() -cne $pin){throw 'Shortcut changed'}
  $p=Start-Process -FilePath $link -PassThru -WindowStyle Hidden
  try{
    if(!$p -or !$p.WaitForExit(65000)){throw 'Guard timeout'}
    return [pscustomobject]@{parent=$p.Id;code=$p.ExitCode}
  }finally{if($p){$p.Dispose()}}
}
function Get-FixtureSteps {
  if(Test-Path -LiteralPath "$box\observations.jsonl"){
    foreach($row in Get-Content -LiteralPath "$box\observations.jsonl"){
      if($row.EndsWith('}')){($row|ConvertFrom-Json).step}
    }
  }
}
Wait-FixtureIdle @()
$mutex=[Threading.Mutex]::new($false,'Global\TianGong.DSH.Desktop.Launch.v1')
if(!$mutex.WaitOne(0)){throw 'Live entry in use'}
try{if((Invoke-FixtureLink).code -ne 11){throw 'Concurrent launch not refused'}}
finally{$mutex.ReleaseMutex();$mutex.Dispose()}
$config=Join-Path $folder 'deployment-entry.json'
$original=[IO.File]::ReadAllBytes($config)
[IO.File]::AppendAllText($config,' ')
try{if((Invoke-FixtureLink).code -ne 10){throw 'Configuration drift not refused'}}
finally{[IO.File]::WriteAllBytes($config,$original)}
$routes=@()
$activation=$false
foreach($route in 'unmanaged-owner','direct-with-flag','guarded','guarded-restart'){
  Wait-FixtureIdle @()
  $direct=$route -in 'unmanaged-owner','direct-with-flag'
  if($direct){$null=& $stage -EntryFolder $folder -LinkPin $pin}
  $managed=$route -ne 'unmanaged-owner'
  $expected=@($exe)
  if($managed){$expected+=$flag}
  $expected+=@($options|ForEach-Object {$_.Trim('"')})
  $count=@(Get-FixtureSteps).Count
  $start=Get-Date
  $owned=$false
  $child=$null
  $gpu=$null
  try{
    if($direct){
      $parent=$PID
      $params=if($managed){@($flag)+$options}else{$options}
      $child=Start-Process -FilePath $exe -ArgumentList $params -WindowStyle Hidden -PassThru
    }else{
      $launch=Invoke-FixtureLink
      $parent=$launch.parent
      if($launch.code -ne 0){
        # A post-launch rejection can leave our isolated primary running. Reconstruct
        # ownership from the held launcher identity and the full fixture vector only.
        $left=@(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe' AND ParentProcessId=$parent")
        if($left.Count -eq 1){
          $child=[Diagnostics.Process]::GetProcessById($left[0].ProcessId)
          $null=Wait-FixtureIdentity $child $start $parent $expected
          $owned=$true
        }
        throw "Guard failed $route ($($launch.code))"
      }
      $proof=Get-Content -LiteralPath $receipt -Raw|ConvertFrom-Json
      if($proof.parent -ne $parent -or $proof.policy -cne $settings.settingsSHA256){throw 'Marker mismatch'}
      $child=[Diagnostics.Process]::GetProcessById($proof.id)
    }
    $rec=Wait-FixtureIdentity $child $start $parent $expected
    $owned=$true
    $limit=(Get-Date).AddSeconds(55)
    do {
      Start-Sleep -Milliseconds 250
      $steps=@(Get-FixtureSteps|Select-Object -Skip $count)
    }until($steps.Count -ge 4 -or $child.HasExited -or (Get-Date) -ge $limit)
    if($child.HasExited -or ($steps -join ',') -cne 'host,client,mounted,done'){throw 'Workspace not ready'}
    $gpu=Get-FixtureGpu $child $exe $box
    if($route -eq 'direct-with-flag'){
      # Even a matching copy of all public metadata must not be enough.
      $fake=@{policy=$settings.settingsSHA256;id=$child.Id;started=$child.StartTime.ToFileTimeUtc().ToString();parent=$PID}
      [IO.File]::WriteAllText($receipt,($fake|ConvertTo-Json -Compress))
    }
    if($route -eq 'guarded'){
      $child.Refresh()
      $window=$child.MainWindowHandle
      if(!$window -or $child.HasExited){throw 'Missing primary window'}
      $null=[FixtureCommand]::ShowWindowAsync($window,6)
      for($i=0;$i -lt 40 -and ![FixtureCommand]::IsIconic($window);$i++){Start-Sleep -Milliseconds 50}
      if(![FixtureCommand]::IsIconic($window)){throw 'Window was not minimized'}
    }
    if($route -eq 'guarded-restart'){
      $proof.started='0'
      [IO.File]::WriteAllText($receipt,($proof|ConvertTo-Json -Compress))
    }
    $second=Invoke-FixtureLink
    if($route -eq 'guarded'){
      $child.Refresh()
      $activation=$second.code -eq 0 -and $child.MainWindowHandle -eq $window -and
        ![FixtureCommand]::IsIconic($window) -and [FixtureCommand]::GetForegroundWindow() -eq $window
      if(!$activation){throw "Activation not witnessed ($($second.code))"}
    }elseif($second.code -ne 20){throw "Unknown owner not rejected ($($second.code))"}
    $after=Wait-FixtureIdentity $child $start $parent $expected
    if($after.CreationDate -ne $rec.CreationDate -or $rec.CommandLine -cne $after.CommandLine -or
      $child.HasExited -or $gpu.HasExited -or @(Get-FixtureSteps).Count -ne ($count+4)){throw 'Owner changed'}
  } finally {
    # Only the held, newly created and independently fixture-verified primary.
    if($owned -and !$child.HasExited){$child.Kill();if(!$child.WaitForExit(10000)){throw 'Fixture stop failed'}}
  }
  if(!$gpu.WaitForExit(5000)){throw 'GPU exit timeout'}
  $delay=[int]($gpu.ExitTime-$child.ExitTime).TotalMilliseconds
  if($delay -lt 0 -or $delay -gt 5000){throw 'GPU delay outside range'}
  $journal=@(Get-ChildItem "$box\journal" -Filter '*.jsonl'|Get-Content|ForEach-Object {$_|ConvertFrom-Json}|
    Where-Object {$_.pid -eq $child.Id -and $_.event -in 'started','workspace-ready','quit-requested','workspace-failed'}|
    ForEach-Object {$_.event})
  if(($journal -join ',') -cne 'started,workspace-ready'){throw 'Journal mismatch'}
  $routes+=[ordered]@{route=$route;observedFlag=$managed;ownerRechecked=$true;ownerArgsUnchanged=$true
    workspaceReady=$true;nativeGpu=$true;gpuDelayMs=$delay;secondExit=$second.code;journalAfterExit=$true}
  $gpu.Dispose();$child.Dispose()
  Wait-FixtureIdle @()
}
$null=& $stage -EntryFolder $folder -LinkPin $pin
[ordered]@{routes=$routes;entrySHA256=$pin;settingsSHA256=$settings.settingsSHA256;secondLaunchSingleOwner=$true
  busyRejected=$true;tamperRejected=$true;activationObserved=$activation;minimizedFirst=$true;copiedMetadataRejected=$true
  complete=$true;production=$false;release=$false}|
  ConvertTo-Json -Depth 6 -Compress
