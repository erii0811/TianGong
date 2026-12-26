# Test fixture helpers. Whitelist complete Windows argument vectors, never substrings.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FixtureCommand {
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h,int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string line,out int count);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr ptr);
  public static string[] Split(string line) {
    int n;
    IntPtr p=CommandLineToArgvW(line,out n);
    if(p==IntPtr.Zero) throw new ArgumentException("Unparseable command");
    try {
      var args=new string[n];
      for(int i=0;i<n;i++) args[i]=Marshal.PtrToStringUni(Marshal.ReadIntPtr(p,i*IntPtr.Size));
      return args;
    } finally { LocalFree(p); }
  }
}
'@
function Wait-FixtureIdentity($child,$start,[int]$parent,[string[]]$expected){
  if(!$child){throw 'No process handle'}
  $null=$child.Handle
  $timer=[Diagnostics.Stopwatch]::StartNew()
  do {
    if($child.HasExited){throw 'Primary exited early'}
    $child.Refresh()
    $record=Get-CimInstance Win32_Process -Filter "ProcessId=$($child.Id)" -ErrorAction Stop
    if($child.Path -and $child.Path -cne $expected[0]){throw 'Primary image mismatch'}
    if($record -and ($record.ProcessId -ne $child.Id -or $record.ParentProcessId -ne $parent)){throw 'Primary parent mismatch'}
    if($record -and $record.ExecutablePath -and $record.ExecutablePath -cne $expected[0]){throw 'Primary path mismatch'}
    if($record -and $record.CommandLine){
      $actual=[FixtureCommand]::Split($record.CommandLine)
      if($actual.Count -ne $expected.Count){throw 'Unexpected argument count'}
      for($i=0;$i -lt $expected.Count;$i++){
        if($actual[$i] -cne $expected[$i]){throw "Unexpected argument at $i"}
      }
    }
    if($child.Path -and $record.ExecutablePath -and $record.CommandLine -and $record.CreationDate -and $child.StartTime){
      if($child.StartTime -lt $start -or [Math]::Abs(($child.StartTime-$record.CreationDate).TotalMilliseconds) -gt 1){
        throw 'Primary start time mismatch'
      }
      if($child.HasExited){throw 'Primary lost'}
      return $record
    }
    Start-Sleep -Milliseconds 80
  }while($timer.Elapsed.TotalSeconds -lt 3)
  throw 'Primary metadata timeout'
}
function Get-FixtureGpu($child,$exe,$box){
  $rows=@(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe' AND ParentProcessId=$($child.Id)"|Where-Object {
    $_.CommandLine -and '--type=gpu-process' -cin [FixtureCommand]::Split($_.CommandLine)
  })
  if($rows.Count -ne 1 -or $rows[0].ExecutablePath -cne $exe -or $rows[0].CreationDate -lt $child.StartTime -or
     $rows[0].CommandLine.Contains('--use-gl=disabled') -or !$rows[0].CommandLine.Contains("$box\user")){throw 'Invalid GPU'}
  $gpu=[Diagnostics.Process]::GetProcessById($rows[0].ProcessId)
  $null=$gpu.Handle
  if($gpu.Path -cne $exe -or [Math]::Abs(($gpu.StartTime-$rows[0].CreationDate).TotalMilliseconds) -gt 1){throw 'GPU mismatch'}
  return $gpu
}
function Wait-FixtureIdle([int[]]$original){
  $timer=[Diagnostics.Stopwatch]::StartNew()
  do{
    $other=@(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -Property ProcessId -ErrorAction Stop |
      Where-Object {$_.ProcessId -notin $original})
    if(!$other.Count){return}
    Start-Sleep -Milliseconds 150
  }while($timer.Elapsed.TotalSeconds -lt 8)
  throw 'Unexpected Desktop instance'
}
