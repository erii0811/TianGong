# Windows entry inventory only. No user-data reads, saves, process launches or registry writes.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Desktop,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$LinkPin)
$ErrorActionPreference='Stop'
if(!$IsWindows -or $PSVersionTable.PSVersion.Major -lt 7){throw 'Windows PowerShell 7 required'}
$exe=Get-Item -LiteralPath (Join-Path $Desktop 'DeepSeek Harness.exe')
if($exe.LinkType -or (Get-AuthenticodeSignature -LiteralPath $exe.FullName).Status -ne 'Valid'){throw 'Invalid signed Desktop'}
$flag='--disable-gpu-process-for-dx12-info-collection'
$pattern='DeepSeek[ -]?Harness|TianGong|天工|^DSH\b'
$com=New-Object -ComObject WScript.Shell
function Get-TiangongShellLinks([string]$directory,[bool]$nested) {
  foreach($item in Get-ChildItem -LiteralPath $directory -Force){
    if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){continue}
    if($item.PSIsContainer){
      if($nested){Get-TiangongShellLinks $item.FullName $true}
      continue
    }
    if($item.Extension -ine '.lnk' -or $item.BaseName -notmatch $pattern){continue}
    $same=(Get-FileHash -LiteralPath $item.FullName).Hash.ToLowerInvariant() -ceq $LinkPin
    $link=$com.CreateShortcut($item.FullName)
    [ordered]@{target=($link.TargetPath -ieq $exe.FullName);arguments=($link.Arguments -ceq $flag);
      workingDirectory=($link.WorkingDirectory -ieq $exe.DirectoryName);pinned=$same}
  }
}
$folders=[ordered]@{}
foreach($name in @('DesktopDirectory','CommonDesktopDirectory','Programs','CommonPrograms','Startup','CommonStartup')){
  $folder=[Environment]::GetFolderPath([Environment+SpecialFolder]$name,[Environment+SpecialFolderOption]::DoNotVerify)
  if(!$folder -or !$folder.StartsWith($env:SystemDrive+'\',[StringComparison]::OrdinalIgnoreCase) -or
    !(Test-Path -LiteralPath $folder -PathType Container) -or (Get-Item -LiteralPath $folder -Force).LinkType){
    $folders[$name]=[ordered]@{examined=$false};continue
  }
  $folders[$name]=[ordered]@{examined=$true;links=@(Get-TiangongShellLinks $folder ($name -in 'Programs','CommonPrograms'))}
}
$run=[ordered]@{}
foreach($root in @('HKCU','HKLM')){
  $key=$root+':\Software\Microsoft\Windows\CurrentVersion\Run'
  $run[$root]=if(Test-Path -LiteralPath $key){
    @((Get-Item -LiteralPath $key).GetValueNames() | Where-Object {$_ -match $pattern}).Count
  }else{$null}
}
$protocol='Registry::HKEY_CLASSES_ROOT\dsh\shell\open\command'
$command=if(Test-Path -LiteralPath $protocol){(Get-Item -LiteralPath $protocol).GetValue('')}
[ordered]@{scope='local-named-entries-only';folders=$folders;runNamed=$run;
  protocol=[ordered]@{registered=[bool]$command;directDefault=($command -ieq ('"'+$exe.FullName+'" "%1"'));
    directManaged=($command -ieq ('"'+$exe.FullName+'" '+$flag+' "%1"'))}
  exe=(Get-FileHash -LiteralPath $exe.FullName).Hash.ToLowerInvariant()
  exhaustive=$false;activated=$false;release=$false}|ConvertTo-Json -Depth 8 -Compress
