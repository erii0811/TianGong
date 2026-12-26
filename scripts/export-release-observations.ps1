# Operator-side converter for a pinned Windows runner. Keep the raw logs outside
# the package. This helper cannot sign, change a policy or authorize a release.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Checks','Desktop')][string]$Kind,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Nonce,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Build,
  [Parameter(Mandatory)][string]$Log,
  [Parameter(Mandatory)][int]$ExitCode,
  [Parameter(Mandatory)][string]$OutputFile
)
$ErrorActionPreference='Stop'
if ($ExitCode -ne 0 -or $PSVersionTable.PSVersion.Major -lt 7) {throw 'Runner failed'}
function Get-TiangongDigest([string]$Value) {
  [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Value))).ToLowerInvariant()
}
$logFile=Get-Item -LiteralPath $Log -Force
if($logFile.LinkType -or $logFile.Length -gt 16777216){throw 'Invalid log'}
$lines=[IO.File]::ReadAllLines($logFile.FullName)
if($Kind -eq 'Desktop'){
  if($lines.Count -ne 6){throw 'Expected complete launcher and independent observer'}
  $rows=@($lines|ForEach-Object{ConvertFrom-Json -InputObject $_ -AsHashtable})
  if($rows[0].signature -cne $Build -or $rows[4].signature -cne $Build -or
      $rows[4].challenge -cne $Nonce -or $rows[5].challenge -cne $Nonce -or
      $rows[5].noAssist -ne $true -or $rows[5].unattendedClean -ne $true){throw 'Wrong Desktop run'}
  $hash=(Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'verify-desktop-exit.ps1')).Hash.ToLowerInvariant()
  $record=[ordered]@{signature=$Build;wrapperSHA256=$hash;attempts=@($rows[1],$rows[2],$rows[3]);launcher=$rows[4];verdict=$rows[5];exitCode=$ExitCode}
}else{
  $stack=[Collections.Generic.Stack[string]]::new()
  $cases=[Collections.Generic.List[string]]::new()
  $counts=@{}
  $upstream=0
  $locales=0
  $matrix=0
  foreach($line in $lines){
    if($line -cmatch '^\s*▶ (.+)$'){$stack.Push($Matches[1]);continue}
    if($line -cmatch '^\s*✔ (.+) \([0-9.]+ms\)$'){
      $title=$Matches[1]
      if($stack.Count -gt 0 -and $stack.Peek() -ceq $title){$null=$stack.Pop();continue}
      $names=$stack.ToArray()
      [array]::Reverse($names)
      $cases.Add((Get-TiangongDigest ((@($names)+@($title)) -join '/')))
    }
    if($line -cmatch '^ℹ (pass|fail|tests|cancelled|skipped|todo) ([0-9]+)$'){
      if($counts.ContainsKey($Matches[1])){throw 'Multiple check runs'}
      $counts[$Matches[1]]=[int]$Matches[2]
    }
    if($line -ceq "[matrix] $Build"){$matrix++}
    if($line -ceq '[verify:upstream] OK: 14 verbatim upstream files verified.'){$upstream++}
    if($line -cmatch '^\[verify:package\] OK: @erii0811/tiangong-dsh@.* ([0-9]+) aligned locale keys, .* clean\.$'){
      if($locales){throw 'Multiple package checks'}
      $locales=[int]$Matches[1]
    }
  }
  if($stack.Count -or $matrix -ne 1 -or $upstream -ne 1 -or $locales -le 0 -or $counts.Count -ne 6 -or
    $counts.tests -ne $cases.Count -or $counts.pass -ne $cases.Count -or $counts.fail -or $counts.cancelled -or
    $counts.skipped -or $counts.todo -or ($cases|Sort-Object -Unique).Count -ne $cases.Count){throw 'Incomplete or ambiguous test evidence'}
  $record=[ordered]@{nonce=$Nonce;build=$Build;exitCode=$ExitCode;cases=$cases;fail=$counts.fail;cancelled=$counts.cancelled;
    skipped=$counts.skipped;todo=$counts.todo;upstreamVerified=14;packageVerified=$true;locales=$locales}
}
$data=[Text.Encoding]::UTF8.GetBytes(($record|ConvertTo-Json -Depth 24 -Compress))
$f=[IO.File]::Open($OutputFile,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
try{$f.Write($data,0,$data.Length);$f.Flush($true)}finally{$f.Dispose()}
[ordered]@{kind=$Kind;digest=(Get-FileHash -LiteralPath $OutputFile).Hash.ToLowerInvariant();signed=$false;release=$false}|ConvertTo-Json -Compress
