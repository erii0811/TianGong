# Same-identity Windows ACL smoke test. Only a fresh, disposable sample is touched.
# Run with pwsh.exe -NoProfile -File scripts/test-windows-isolation.ps1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-SampleAccessDenied([scriptblock] $Operation) {
    try {
        $null = & $Operation
        return $false
    } catch {
        $cause = $_.Exception.GetBaseException()
        # Only E_ACCESSDENIED counts. A missing file or sharing violation fails the test.
        if ($cause -is [UnauthorizedAccessException] -and $cause.HResult -eq 0x80070005) {
            return $true
        }
        throw
    }
}

$result = [ordered]@{
    ok = $false
    scope = 'windows-acl-temporary-sample'
    limitation = 'The same identity can change the sample ACL. Production isolation is unverified.'
    baselineReadWrite = $false
    readDenied = $false
    writeDenied = $false
    contentUnchanged = $false
    restoredReadWrite = $false
    cleaned = $false
    failedStage = $null
}
$directory = $null
$sampleCreated = $false
$stage = 'platform'
try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Requires Windows' }
    $stage = 'temporary-directory'
    $temp = [IO.Path]::GetTempPath()
    if ($temp -notmatch '^[A-Za-z]:\\' -or
        [IO.DriveInfo]::new([IO.Path]::GetPathRoot($temp)).DriveType -ne 'Fixed') {
        throw 'Requires a local temporary directory'
    }
    for ($parent = [IO.DirectoryInfo]::new($temp); $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Name -eq '.tiangong' -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unsupported temporary path'
        }
    }
    $name = 'tiangong-acl-' + [Guid]::NewGuid().ToString('N')
    $directory = New-Item -ItemType Directory -Path ([IO.Path]::Combine($temp, $name))
    $sample = [IO.Path]::Combine($directory.FullName, 'sample.txt')
    $stream = [IO.File]::Open($sample, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    $sampleCreated = $true
    $stream.Dispose()

    $stage = 'baseline'
    [IO.File]::AppendAllText($sample, 'before')
    $result.baselineReadWrite = [IO.File]::ReadAllText($sample) -ceq 'before'
    if (-not $result.baselineReadWrite) { throw 'Baseline failed' }

    $stage = 'apply-acl'
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $rule = [Security.AccessControl.FileSystemAccessRule]::new(
            $identity.User, 'ReadData, WriteData, AppendData', 'Deny')
    } finally {
        $identity.Dispose()
    }
    $acl = Get-Acl -LiteralPath $sample
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $sample -AclObject $acl
    try {
        $stage = 'denied-operations'
        $result.readDenied = Test-SampleAccessDenied { [IO.File]::ReadAllText($sample) }
        $result.writeDenied = Test-SampleAccessDenied { [IO.File]::AppendAllText($sample, 'blocked') }
    } finally {
        try {
            $acl.RemoveAccessRuleSpecific($rule)
            Set-Acl -LiteralPath $sample -AclObject $acl
        } catch {
            $stage = 'restore-acl'
            throw
        }
    }
    if (-not ($result.readDenied -and $result.writeDenied)) { throw 'Unexpected access' }

    $stage = 'restored-control'
    $result.contentUnchanged = [IO.File]::ReadAllText($sample) -ceq 'before'
    [IO.File]::AppendAllText($sample, '-after')
    $result.restoredReadWrite = [IO.File]::ReadAllText($sample) -ceq 'before-after'
    if (-not ($result.contentUnchanged -and $result.restoredReadWrite)) { throw 'Control failed' }
} catch {
    # Never print exception text, paths, account identifiers, ACLs or sample data.
    $result.failedStage = $stage
} finally {
    try {
        if ($sampleCreated) { [IO.File]::Delete($sample) }
        if ($null -ne $directory) { [IO.Directory]::Delete($directory.FullName, $false) }
        $result.cleaned = $true
    } catch {
        $result.failedStage = 'cleanup'
    }
}
$result.ok = $null -eq $result.failedStage -and $result.cleaned
$result | ConvertTo-Json -Compress
if (-not $result.ok) { exit 1 }
