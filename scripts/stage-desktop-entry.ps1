# Windows managed deployment. Only stage a new shortcut in an existing operator
# staging folder. Does not activate it, register a protocol, or launch Desktop.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Archive,
  [Parameter(Mandatory)][string]$Desktop,
  [Parameter(Mandatory)][string]$PackageRoot,
  [Parameter(Mandatory)][string]$Plan,
  [Parameter(Mandatory)][string]$EntryFolder,
  [string]$LinkPin=$env:TIANGONG_ENTRY_SHA256,
  [switch]$Create
)
$ErrorActionPreference='Stop'
if (!$IsWindows -or $PSVersionTable.PSVersion.Major -lt 7) {throw 'PowerShell 7 on Windows required'}
if ($env:TIANGONG_DEPLOYMENT_SHA256 -cnotmatch '^[a-f0-9]{64}$') {throw 'Missing external pin'}
$node=(Get-Command node.exe -CommandType Application|Select-Object -First 1).Source
$json=& $node (Join-Path $PSScriptRoot 'desktop-deployment.mjs') verify $Archive $Desktop $PackageRoot $Plan
if ($LASTEXITCODE -ne 0) {throw 'Deployment verification failed'}
$verified=$json|ConvertFrom-Json
$flag='--disable-gpu-process-for-dx12-info-collection'
if ($verified.environment -cne $env:TIANGONG_DEPLOYMENT_SHA256 -or $verified.gpuMode -cne 'skip-dx12-info' -or
    $verified.args.Count -ne 1 -or $verified.args[0] -cne $flag) {throw 'Unexpected arguments'}
$folder=Get-Item -LiteralPath $EntryFolder -Force
if (!$folder.PSIsContainer -or $folder.LinkType) {throw 'A plain staging directory is required'}
for($parent=$folder.Parent;$parent;$parent=$parent.Parent){
  if($parent.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked staging parent'}
}
if(!$Create -and $LinkPin -cnotmatch '^[a-f0-9]{64}$'){throw 'Missing external shortcut pin'}
$path=Join-Path $folder.FullName 'TianGong-DSH.lnk'
$exe=Get-Item -LiteralPath (Join-Path $Desktop 'DeepSeek Harness.exe')
if($Create){
  if((Get-ChildItem -LiteralPath $folder.FullName -Force | Measure-Object).Count -ne 0){throw 'Empty staging directory required'}
} elseif(!(Test-Path -LiteralPath $path -PathType Leaf) -or (Get-Item -LiteralPath $path -Force).LinkType){throw 'Missing or linked shortcut'}
$shell=New-Object -ComObject WScript.Shell
if($Create){
  $entry=$shell.CreateShortcut($path)
  $entry.TargetPath=$exe.FullName
  $entry.WorkingDirectory=$exe.DirectoryName
  $entry.Arguments=$flag
  $entry.Description='DeepSeek Harness'
  $entry.Save()
}
function Get-TiangongLinkDigest {
  $item=Get-Item -LiteralPath $path -Force
  if($item.LinkType -or $item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked shortcut'}
  (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
}
$digest=Get-TiangongLinkDigest
if(!$Create -and $digest -cne $LinkPin){throw 'Shortcut bytes changed'}
$check=$shell.CreateShortcut($path)
if($check.TargetPath -ine $exe.FullName -or $check.WorkingDirectory -ine $exe.DirectoryName -or $check.Arguments -cne $flag){
  throw 'Managed shortcut drift'
}
if((Get-TiangongLinkDigest) -cne $digest){throw 'Shortcut changed while reading'}
[ordered]@{shortcut=$true;created=[bool]$Create;gpuMode=$verified.gpuMode;environment=$verified.environment;
  digest=$digest;pinned=(!$Create);activated=$false;release=$false}|ConvertTo-Json -Compress
