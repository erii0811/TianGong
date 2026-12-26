import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cwd=fileURLToPath(new URL('../scripts/',import.meta.url));
function check(body){
  execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command',String.raw`
    $ErrorActionPreference='Stop'
    $ast=[Management.Automation.Language.Parser]::ParseFile((Get-Item ./start-guarded-desktop.ps1).FullName,[ref]$null,[ref]$null)
    foreach($f in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$true)){
      . ([scriptblock]::Create($f.Extent.Text))
    }
    function Assert-Refused([scriptblock]$action,[string]$reason){
      try{& $action;throw 'Expected rejection'}catch{if($_.Exception.Message -ne $reason){throw}}
    }
    ${body}
  `],{cwd,windowsHide:true});
}
if(process.platform==='win32'){
  test('单实例检查拒绝残留主进程、额外 GPU 和未知子进程',()=>check(String.raw`
    $policy=@{desktop='C:\App'}
    $exe='C:\App\DeepSeek Harness.exe'
    $root='C:\fixture'
    $command='"'+$exe+'" --disable-gpu-process-for-dx12-info-collection "--user-data-dir=C:\fixture\user"'
    $sessionId=3
    $date=Get-Date
    $stamp=$date.ToFileTimeUtc().ToString()
    $child=[pscustomobject]@{Id=7;Path=$exe;StartTime=$date;HasExited=$false}
    function New-FixtureRow($number,$parent,$line){
      [pscustomobject]@{ProcessId=$number;ParentProcessId=$parent;ExecutablePath=$exe;
        CreationDate=$date.AddMilliseconds($number-7);SessionId=3;CommandLine=$line}
    }
    $gpu='"'+$exe+'" --type=gpu-process --user-data-dir=C:\fixture\user'
    $hostLine='"'+$exe+'" --expose-internals "C:\App\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js" "C:\App\resources\app.asar\dsh" C:\fixture\home\profiles\desktop fixture'
    $rows=@((New-FixtureRow 7 5 $command),(New-FixtureRow 8 7 $gpu),(New-FixtureRow 9 7 $hostLine))
    $extra=$null
    function Get-CimInstance {$rows;if($extra){$extra}}
    Assert-SingleOwner $child 5 $stamp
    $extra=New-FixtureRow 10 7 ($gpu+' --use-gl=disabled')
    Assert-Refused {Assert-SingleOwner $child 5 $stamp} 'invalid GPU'
    $extra=New-FixtureRow 10 7 $gpu
    Assert-Refused {Assert-SingleOwner $child 5 $stamp} 'incomplete process tree'
    $extra=New-FixtureRow 10 7 $command
    Assert-Refused {Assert-SingleOwner $child 5 $stamp} 'unrecognized child'
    $extra=New-FixtureRow 10 6 $command
    Assert-Refused {Assert-SingleOwner $child 5 $stamp} 'ambiguous owner'
  `));
  test('受管入口拒绝伪造参数、进程复用、主进程提前退出与不明来源的二次启动',()=>check(String.raw`
    $exe='C:\Desktop\DeepSeek Harness.exe'
    $command='"'+$exe+'" --disable-gpu-process-for-dx12-info-collection "--user-data-dir=C:\fixture\user"'
    $sessionId=3
    $date=Get-Date
    $stamp=$date.ToFileTimeUtc().ToString()
    $child=[pscustomobject]@{Id=7;Path=$exe;StartTime=$date;HasExited=$false}
    $row=[pscustomobject]@{ProcessId=7;ParentProcessId=5;ExecutablePath=$exe;CreationDate=$date;SessionId=3;CommandLine=$command}
    Assert-Primary $child $row 5 $stamp
    foreach($bad in @($command.Replace('collection','collection=false'),$command.Replace('user"','user2"'),
      ($command+' --disable-gpu'),($command+' --disable-gpu-process-for-dx12-info-collection'),
      ($command+' --no-sandbox'),($command+' --type=renderer'),'', $null)){
      $row.CommandLine=$bad
      Assert-Refused {Assert-Primary $child $row 5 $stamp} 'owner mismatch'
    }
    $row.CommandLine=$command
    Assert-Refused {Assert-Primary $child $row 6 $stamp} 'owner mismatch'
    Assert-Refused {Assert-Primary $child $row 5 '123'} 'owner mismatch'
    $row.SessionId=9
    Assert-Refused {Assert-Primary $child $row 5 $stamp} 'owner mismatch'
    $row.SessionId=3
    $row.ExecutablePath='D:\unexpected.exe'
    Assert-Refused {Assert-Primary $child $row 5 $stamp} 'owner mismatch'
    $row.ExecutablePath=$exe
    $child.HasExited=$true
    Assert-Refused {Assert-Primary $child $row 5 $stamp} 'owner mismatch'
  `));
  test('隔离启动等待元数据，仅接受与原句柄、父进程及完整参数一致的实例',()=>check(String.raw`
    . ./desktop-fixture.ps1
    $start=Get-Date
    $expected=@('C:\App\DeepSeek Harness.exe','--user-data-dir=C:\temp box\user','--updated')
    $child=[pscustomobject]@{Id=7;Handle=1;Path=$expected[0];StartTime=$start;HasExited=$false}
    $child|Add-Member -MemberType ScriptMethod -Name Refresh -Value {}
    $row=[pscustomobject]@{ProcessId=7;ParentProcessId=5;ExecutablePath=$child.Path;CreationDate=$start;
       CommandLine='"C:\App\DeepSeek Harness.exe" "--user-data-dir=C:\temp box\user" --updated'}
    $script:n=0
    function Get-CimInstance {if(++$script:n -gt 1){return $row}}
    if((Wait-FixtureIdentity $child $start 5 $expected).ProcessId -ne 7 -or $script:n -ne 2){throw 'No retry'}
    $row.CommandLine=$row.CommandLine.Replace('user"','user-next"')
    Assert-Refused {Wait-FixtureIdentity $child $start 5 $expected} 'Unexpected argument at 1'
    $row.CommandLine+=' --updated'
    Assert-Refused {Wait-FixtureIdentity $child $start 5 $expected} 'Unexpected argument count'
    $child.HasExited=$true
    Assert-Refused {Wait-FixtureIdentity $child $start 5 $expected} 'Primary exited early'
  `));
}
