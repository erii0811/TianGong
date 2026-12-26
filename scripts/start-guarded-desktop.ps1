# One-shot operator entry. No URI forwarding, singleton takeover, signalling or process cleanup.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Pin,[switch]$VerifyOnly)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$state='configuration-rejected'
$code=10
$launched=$false
$active=$false
$mutex=$null
$locked=$false
$owner=$null
$environment=$null
function Assert-PlainPath([string]$path,[bool]$directory=$false){
  if($path -cnotmatch '^[A-Za-z]:\\[^":\r\n]+$' -or [IO.Path]::GetFullPath($path) -cne $path){throw 'absolute path'}
  $item=Get-Item -LiteralPath $path -Force
  if($item.PSIsContainer -ne $directory -or $item.FullName -cne $path -or
      ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'unexpected path'}
  $dir=if($directory){$item.Parent}else{$item.Directory}
  while($dir){
    if($dir.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'linked parent'}
    $dir=$dir.Parent
  }
}
function Assert-EntryDigest([string]$path,[string]$digest){
  Assert-PlainPath $path
  if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $digest){throw 'file mismatch'}
}
function Assert-GuardDeployment {
  Assert-EntryDigest $config $Pin
  foreach($name in 'start-guarded-desktop.ps1','release-attestation.mjs','desktop-deployment.mjs'){
    Assert-EntryDigest (Join-Path $PSScriptRoot $name) $policy.files.$name
  }
  Assert-EntryDigest $policy.node $policy.nodeSHA256
  Assert-EntryDigest $policy.shell $policy.shellSHA256
  Assert-PlainPath $root $true
  Assert-PlainPath "$root\user" $true
  Assert-PlainPath "$root\home\profiles\desktop\node_modules\@erii0811" $true
  $manifest="$root\home\profiles\desktop\package.json"
  Assert-EntryDigest $manifest $policy.profileSHA256
  $profileConfig=Get-Content -LiteralPath $manifest -Raw|ConvertFrom-Json
  if($profileConfig.dependencies.'@erii0811/tiangong-dsh'.Replace('\','/') -cne ('link:'+$policy.target.Replace('\','/')) -or
    @($profileConfig.dsh.profile.bundles|Where-Object {$_ -ceq '@erii0811/tiangong-dsh'}).Count -ne 1){throw 'inactive profile'}
  $installed=Get-Item -LiteralPath "$root\home\profiles\desktop\node_modules\@erii0811\tiangong-dsh" -Force
  if($installed.LinkType -ne 'Junction' -or $installed.ResolveLinkTarget($true).FullName -cne $policy.target){
    throw 'wrong target'
  }
  Assert-EntryDigest $policy.plan $policy.environment
  Assert-PlainPath $policy.archive
  Assert-PlainPath $policy.target $true
  Assert-PlainPath $exe
  if((Get-AuthenticodeSignature -LiteralPath $exe).Status -ne 'Valid'){throw 'unsigned'}
  $info=[Diagnostics.ProcessStartInfo]::new($policy.node)
  $info.UseShellExecute=$false
  $info.CreateNoWindow=$true
  $info.RedirectStandardOutput=$true
  $info.Environment.Clear()
  $info.Environment['SystemRoot']=$env:SystemRoot
  $info.Environment['TIANGONG_DEPLOYMENT_SHA256']=$policy.environment
  foreach($arg in @("$PSScriptRoot\desktop-deployment.mjs",'verify',$policy.archive,$policy.desktop,$policy.target,$policy.plan)){
    $info.ArgumentList.Add($arg)
  }
  $proc=[Diagnostics.Process]::Start($info)
  try {
    $output=$proc.StandardOutput.ReadToEndAsync()
    if(!$proc.WaitForExit(30000) -or $proc.ExitCode -ne 0 -or !$output.Wait(1000)){throw 'deployment drift'}
    $verified=$output.Result|ConvertFrom-Json
    if($verified.environment -cne $policy.environment -or $verified.gpuMode -cne 'skip-dx12-info' -or
      $verified.args.Count -ne 1 -or $verified.args[0] -cne $flag){throw 'policy mismatch'}
  } finally {$proc.Dispose()}
}
function Get-DesktopIds {
  Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -Property ProcessId -ErrorAction Stop |
    ForEach-Object {[int]$_.ProcessId}
}
function Assert-Primary($process,$record,[int]$parent,[string]$started){
  if(!$record -or $process.HasExited -or $process.Id -ne $record.ProcessId -or $process.Path -cne $exe -or
    $record.ExecutablePath -cne $exe -or $record.ParentProcessId -ne $parent -or
    $record.SessionId -ne $sessionId -or $record.CommandLine -cne $command -or
    $process.StartTime.ToFileTimeUtc().ToString() -cne $started -or
    [Math]::Abs(($process.StartTime-$record.CreationDate).TotalMilliseconds) -gt 1){throw 'owner mismatch'}
}
function Assert-SingleOwner($process,[int]$parent,[string]$started){
  $rows=@(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction Stop)
  $primary=@($rows|Where-Object ProcessId -eq $process.Id)
  if($primary.Count -ne 1){throw 'missing owner'}
  Assert-Primary $process $primary[0] $parent $started
  # No orphan or unaccounted second main process, even if it has the right switch.
  $tree=@{}
  $tree[$process.Id]=$primary[0].CreationDate
  $hosts=0
  $gpus=0
  $dsh=Join-Path $policy.desktop 'resources\app.asar\dsh'
  $cli=Join-Path $dsh 'node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js'
  $hostPrefix='"'+$exe+'" --expose-internals "'+$cli+'" "'+$dsh+'" '
  $profilePath=Join-Path $root 'home\profiles\desktop'
  foreach($child in ($rows|Sort-Object CreationDate)){
    if($child.ProcessId -eq $process.Id){continue}
    $ancestor=$tree[[int]$child.ParentProcessId]
    if(!$ancestor -or $child.SessionId -ne $sessionId -or $child.ExecutablePath -cne $exe -or
      $child.CreationDate -lt $ancestor -or !$child.CommandLine){throw 'ambiguous owner'}
    $line=$child.CommandLine
    if($child.ParentProcessId -eq $process.Id -and
      ($line.StartsWith($hostPrefix+$profilePath+' ',[StringComparison]::Ordinal) -or
       $line.StartsWith($hostPrefix+'"'+$profilePath+'" ',[StringComparison]::Ordinal))){
      $hosts++
    }elseif($line.StartsWith('"'+$exe+'" --type=',[StringComparison]::Ordinal) -and
      $line -cmatch '^"[^"]+" --type=(gpu-process|utility|renderer|crashpad-handler) '){
      if($Matches[1] -eq 'gpu-process'){
        if($child.ParentProcessId -ne $process.Id -or $line.Contains('--use-gl=disabled') -or
          !$line.Contains("$root\user")){throw 'invalid GPU'}
        $gpus++
      }
    }else{throw 'unrecognized child'}
    $tree[[int]$child.ProcessId]=$child.CreationDate
  }
  if($hosts -ne 1 -or $gpus -ne 1 -or $process.HasExited){throw 'incomplete process tree'}
}
function Start-GuardOwner($info,$name){
  # A passive lifetime witness inherited only by this launch. No resident broker,
  # process injection, kill-on-close job, or trust in the disk marker alone.
  Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class GuardLifetime {
  [DllImport("kernel32.dll",SetLastError=true)]
  public static extern bool SetHandleInformation(SafeWaitHandle handle,uint mask,uint flags);
}
'@
  $created=$false
  $witness=[Threading.EventWaitHandle]::new($false,'ManualReset',$name,[ref]$created)
  try{
    if(!$created -or @(Get-DesktopIds).Count){throw 'competing owner'}
    if(![GuardLifetime]::SetHandleInformation($witness.SafeWaitHandle,1,1)){throw 'missing witness'}
    return [Diagnostics.Process]::Start($info)
  }finally{$witness.Dispose()}
}
function Assert-OwnerLifetime($name){
  $live=[Threading.EventWaitHandle]::OpenExisting($name)
  $live.Dispose()
}
function Request-OwnerWindow($process){
  # Only the validated primary's live top-level window. No second Electron launch.
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GuardWindow {
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h,int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
}
'@
  $process.Refresh()
  $window=$process.MainWindowHandle
  [uint32]$windowPid=0
  if(!$window -or ![GuardWindow]::GetWindowThreadProcessId($window,[ref]$windowPid) -or
    $process.Id -ne $windowPid -or $process.HasExited){return 'unconfirmed'}
  if([GuardWindow]::GetForegroundWindow() -eq $window -and ![GuardWindow]::IsIconic($window)){return 'already-foreground'}
  if([GuardWindow]::IsIconic($window)){$null=[GuardWindow]::ShowWindowAsync($window,9)}
  $null=[GuardWindow]::SetForegroundWindow($window)
  for($i=0;$i -lt 20;$i++){
    if(!$process.HasExited -and [GuardWindow]::GetForegroundWindow() -eq $window -and
      ![GuardWindow]::IsIconic($window)){return 'restored'}
    Start-Sleep -Milliseconds 50
  }
  return 'unconfirmed'
}
try {
  if(!$IsWindows -or $PSVersionTable.PSVersion.Major -lt 7){throw 'unsupported'}
  $config=Join-Path $PSScriptRoot 'deployment-entry.json'
  Assert-EntryDigest $config $Pin
  $policy=Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
  if($policy.format -cne 'tiangong.dsh.guarded.v1' -or $policy.shell -cne [Environment]::ProcessPath -or
    $policy.offlineFixture -isnot [bool]){throw 'invalid configuration'}
  $environment=$policy.environment
  $root=$policy.root
  $exe=Join-Path $policy.desktop 'DeepSeek Harness.exe'
  $sessionId=[Diagnostics.Process]::GetCurrentProcess().SessionId
  $flag='--disable-gpu-process-for-dx12-info-collection'
  $options=$flag+' "--user-data-dir='+$root+'\user"'
  if($policy.offlineFixture){
    if((Split-Path $root -Leaf) -cnotmatch '^tg-electron-[a-zA-Z0-9]{6}$' -or $env:TG_DESKTOP_BOX -cne $root -or
      $env:DSH_HOME -cne "$root\home" -or $env:TEMP -cne $root -or $env:USERPROFILE -cne $root){throw 'wrong fixture'}
    $options+=' --disable-background-networking --proxy-server=http://127.0.0.1:1 "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"'
  }
  $command='"'+$exe+'" '+$options
  $receipt=Join-Path $root 'tiangong-owner.json'
  $lifetime='Local\TianGong.DSH.Desktop.Lifetime.'+$Pin
  $mutex=[Threading.Mutex]::new($false,'Global\TianGong.DSH.Desktop.Launch.v1')
  $state='entry-busy'
  $code=11
  try{$locked=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$locked=$true;throw}
  if(!$locked){throw 'busy'}
  $state='deployment-rejected'
  $code=12
  Assert-GuardDeployment
  if($VerifyOnly){
    $state='verified'
    $code=0
  } elseif(@(Get-DesktopIds).Count){
    $state='unmanaged-or-unknown-owner'
    $code=20
    Assert-PlainPath $receipt
    $proof=Get-Content -LiteralPath $receipt -Raw|ConvertFrom-Json
    if($proof.policy -cne $Pin -or $proof.id -notin @(Get-DesktopIds)){throw 'untrusted owner'}
    Assert-OwnerLifetime $lifetime
    $owner=[Diagnostics.Process]::GetProcessById($proof.id)
    $null=$owner.Handle
    Assert-SingleOwner $owner $proof.parent $proof.started
    $foreground=Request-OwnerWindow $owner
    Assert-SingleOwner $owner $proof.parent $proof.started
    Assert-OwnerLifetime $lifetime
    $active=$foreground -ceq 'restored'
    if($foreground -ceq 'unconfirmed'){$state='activation-unconfirmed';$code=21}else{$state=$foreground;$code=0}
  } else {
    $state='launch-unconfirmed'
    $code=22
    $info=[Diagnostics.ProcessStartInfo]::new($exe,$options)
    $info.WorkingDirectory=$policy.desktop
    $info.UseShellExecute=$false
    foreach($key in @($info.Environment.Keys)){
      if($key -match '^(TIANGONG_|ELECTRON_|NODE_|DSH_|TG_)'){$null=$info.Environment.Remove($key)}
    }
    $info.Environment['DSH_HOME']="$root\home"
    if($policy.offlineFixture){
      $info.Environment['TG_DESKTOP_BOX']=$root
      $info.Environment['TG_ENABLED']='yes'
      $info.Environment['TG_STEPS']='0'
      $info.Environment['DSH_DESKTOP_UPDATE_JOURNAL_DIR']="$root\journal"
    }
    $owner=Start-GuardOwner $info $lifetime
    $launched=$true
    $null=$owner.Handle
    $started=$owner.StartTime.ToFileTimeUtc().ToString()
    # A launcher exiting successfully is never evidence of a successful handoff.
    $watch=[Diagnostics.Stopwatch]::StartNew()
    do {
      if($owner.WaitForExit(200)){throw 'secondary exited'}
      $owner.Refresh()
      if($watch.Elapsed.TotalSeconds -ge 45){throw 'owner timeout'}
    }until($owner.MainWindowHandle -ne 0 -and $watch.Elapsed.TotalSeconds -ge 2)
    Assert-SingleOwner $owner $PID $started
    Assert-GuardDeployment
    Assert-SingleOwner $owner $PID $started
    Assert-OwnerLifetime $lifetime
    $proof=[ordered]@{policy=$Pin;id=$owner.Id;started=$started;parent=$PID}
    $tmp=$receipt+'.'+[guid]::NewGuid().ToString('N')
    $stream=[IO.File]::Open($tmp,'CreateNew','Write','None')
    try{$stream.Write([Text.Encoding]::UTF8.GetBytes(($proof|ConvertTo-Json -Compress)))}finally{$stream.Dispose()}
    [IO.File]::Move($tmp,$receipt,$true)
    $state='started'
    $code=0
  }
} catch {
  # Keep raw paths, command lines, account and process identities out of the public result.
} finally {
  if($owner){$owner.Dispose()}
  if($locked){$mutex.ReleaseMutex()}
  if($mutex){$mutex.Dispose()}
}
[ordered]@{state=$state;launched=$launched;activationObserved=$active;environment=$environment;release=$false}|ConvertTo-Json -Compress
exit $code
