# Operator staging only. No Shell folder, protocol or autorun registration.
[CmdletBinding(DefaultParameterSetName='Verify')]
param(
  [Parameter(Mandatory)][string]$EntryFolder,
  [Parameter(Mandatory,ParameterSetName='Create')][switch]$Create,
  [Parameter(Mandatory,ParameterSetName='Create')][string]$Desktop,
  [Parameter(Mandatory,ParameterSetName='Create')][string]$Archive,
  [Parameter(Mandatory,ParameterSetName='Create')][string]$Plan,
  [Parameter(Mandatory,ParameterSetName='Create')][string]$PlanPin,
  [Parameter(Mandatory,ParameterSetName='Create')][string]$PackageRoot,
  [Parameter(Mandatory,ParameterSetName='Create')][string]$ProfileRoot,
  [Parameter(Mandatory,ParameterSetName='Create')][string]$NodePath,
  [Parameter(ParameterSetName='Create')][switch]$OfflineFixture,
  [Parameter(Mandatory,ParameterSetName='Verify')][string]$LinkPin
)
$ErrorActionPreference='Stop'
if(!$IsWindows -or $PSVersionTable.PSVersion.Major -lt 7){throw 'Windows PowerShell 7 required'}
function Get-EntryDigest($path){(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()}
$folder=(Get-Item -LiteralPath $EntryFolder -Force)
for($dir=$folder;$dir;$dir=$dir.Parent){
  if($dir -isnot [IO.DirectoryInfo] -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Plain staging folder required'}
}
$base=$folder.FullName
$link=Join-Path $base 'TianGong-Guarded.lnk'
$launcher=Join-Path $base 'start-guarded-desktop.ps1'
$config=Join-Path $base 'deployment-entry.json'
$pwsh=[Environment]::ProcessPath
if((Split-Path $pwsh -Leaf) -ine 'pwsh.exe'){throw 'Run from pwsh.exe'}
$shell=New-Object -ComObject WScript.Shell
if($Create){
  if(@(Get-ChildItem -LiteralPath $base -Force).Count -or $PlanPin -cnotmatch '^[a-f0-9]{64}$' -or
    (Get-EntryDigest $Plan) -cne $PlanPin){throw 'Empty directory and pinned plan required'}
  $files=[ordered]@{}
  foreach($name in 'start-guarded-desktop.ps1','release-attestation.mjs','desktop-deployment.mjs'){
    $from=Join-Path $PSScriptRoot $name
    $files[$name]=Get-EntryDigest $from
    [IO.File]::Copy($from,(Join-Path $base $name),$false)
  }
  $settings=[ordered]@{format='tiangong.dsh.guarded.v1'; desktop=$Desktop; archive=$Archive; plan=$Plan
    environment=$PlanPin; target=$PackageRoot; root=$ProfileRoot; offlineFixture=[bool]$OfflineFixture
    profileSHA256=(Get-EntryDigest "$ProfileRoot\home\profiles\desktop\package.json")
    node=$NodePath; nodeSHA256=(Get-EntryDigest $NodePath); shell=$pwsh; shellSHA256=(Get-EntryDigest $pwsh)
    files=$files}
  $stream=[IO.File]::Open($config,'CreateNew','Write','None')
  try{$stream.Write([Text.Encoding]::UTF8.GetBytes(($settings|ConvertTo-Json -Compress)))}finally{$stream.Dispose()}
} elseif($LinkPin -cnotmatch '^[a-f0-9]{64}$' -or (Get-EntryDigest $link) -cne $LinkPin){throw 'Shortcut not approved'}
$pin=Get-EntryDigest $config
$arguments='-NoProfile -NonInteractive -File "'+$launcher+'" -Pin '+$pin
if($Create){
  $entry=$shell.CreateShortcut($link)
  $entry.TargetPath=$pwsh
  $entry.WorkingDirectory=$base
  $entry.Arguments=$arguments
  $entry.Description='DeepSeek Harness (TianGong)'
  $entry.Save()
}
$digest=Get-EntryDigest $link
$entry=$shell.CreateShortcut($link)
if((Get-Item -LiteralPath $link -Force).LinkType -or $entry.TargetPath -ine $pwsh -or
    $entry.WorkingDirectory -ine $base -or $entry.Arguments -cne $arguments){throw 'Guarded shortcut drift'}
# Never execute a staged program before comparing it with the trusted tools.
foreach($name in 'start-guarded-desktop.ps1','release-attestation.mjs','desktop-deployment.mjs'){
  if((Get-EntryDigest (Join-Path $PSScriptRoot $name)) -cne (Get-EntryDigest (Join-Path $base $name))){throw 'Tool drift'}
}
$check=& $pwsh -NoProfile -NonInteractive -File $launcher -Pin $pin -VerifyOnly
if($LASTEXITCODE -ne 0 -or ($check|ConvertFrom-Json).state -cne 'verified' -or
  (!$Create -and $digest -cne $LinkPin) -or (Get-EntryDigest $link) -cne $digest -or
  (Get-EntryDigest $config) -cne $pin){throw "Guard verification failed ($LASTEXITCODE)"}
[ordered]@{entrySHA256=$digest;settingsSHA256=$pin;environment=($check|ConvertFrom-Json).environment
  created=[bool]$Create;activated=$false;release=$false}|ConvertTo-Json -Compress
