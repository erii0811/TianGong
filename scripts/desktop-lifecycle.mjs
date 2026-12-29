// Real packaged Windows Electron. Launch only from a disposable copy.
// Never attach to another instance. All settings, the fixed 'desktop' profile and userData are new.
import {execFileSync,spawn} from 'node:child_process';
import {existsSync,realpathSync,readFileSync,readdirSync,mkdirSync,mkdtempSync,writeFileSync,symlinkSync,unlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {fingerprint} from './check-acceptance.mjs';
import {checkDeployment,dx12Switch} from './desktop-deployment.mjs';
import {expectedOfficial} from './release-attestation.mjs';

const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const lab=dirname(root);
assert.ok(process.platform==='win32' && !existsSync(join(root,'.git')) && root===join(lab,'plugin'));
assert.equal(realpathSync(tmpdir()),join(lab,'tmp'));
const exe=realpathSync(join(process.argv[2],'DeepSeek Harness.exe'));
const query=(tool,args)=>execFileSync(join(process.env.SystemRoot,'System32',tool+'.exe'),args,
  {encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});
const pids=()=>query('tasklist',['/FI','IMAGENAME eq DeepSeek Harness.exe','/NH','/FO','CSV'])
  .split(/\r?\n/).flatMap(line=>{
    const id=/^"DeepSeek Harness\.exe","(\d+)"/i.exec(line)?.[1];
    if(!id && /DeepSeek Harness\.exe/i.test(line))throw Error('ambiguous process list');
    return id?[Number(id)]:[];
  });
// Record only PIDs. Do not inspect another profile, attach to or signal a pre-existing instance.
const background=new Set(pids());
const idle=()=>pids().every(pid=>background.has(pid));
const protocol=()=>query('reg',['query','HKCU\\Software\\Classes\\dsh','/s']);
const before=protocol();
const association=query('reg',['query','HKCU\\Software\\Classes\\dsh\\shell\\open\\command','/ve']);
assert.deepEqual(association.split(/\r?\n/).flatMap(line=>{
  const value=/^\s+.*?\s+REG_SZ\s+(.+)$/.exec(line);
  return value?[value[1]]:[];
}),['"'+exe+'" "%1"']);
assert.ok(before.includes('URL:dsh') && before.includes('URL Protocol'));
assert.ok(!background.size || process.argv.includes('--isolated-instance'),'Close other Desktop instances first');
const box=realpathSync(mkdtempSync(join(tmpdir(),'tg-electron-')));
const dsh=join(box,'home'),user=join(box,'user'),profile=join(dsh,'profiles','desktop');
const extra=join(box,'observer'),name='@erii0811/tiangong-dsh',probe='@fixture/tg-desktop';
const arm=process.argv.find(arg=>arg.startsWith('--control='))?.slice(10);
assert.ok(arm===undefined || ['absent','disabled','enabled'].includes(arm));
const installed=arm!=='absent', active=installed && arm!=='disabled';
const gpuMode=process.argv.find(arg=>arg.startsWith('--gpu-mode='))?.slice(11)??'default';
assert.ok(['default','skip-dx12-info'].includes(gpuMode));
const hold=arm||process.argv.includes('--soak')?135000:0;
const challenge=process.argv.find(x=>x.startsWith('--challenge='))?.slice(12);
const guarded=process.argv.includes('--guarded-entry-test');
const entries=guarded || process.argv.includes('--entry-test');
const cold=process.argv.includes('--cold-20');
if(cold)assert.ok(!entries && !arm && !challenge && !process.argv.includes('--soak') && gpuMode==='skip-dx12-info');
const negative=process.argv.includes('--unmanaged-owner-test');
if(guarded)assert.ok(!negative && !background.size && !process.argv.includes('--isolated-instance'));
if(negative)assert.ok(entries && !background.size && !process.argv.includes('--isolated-instance'));
if(entries)assert.ok(challenge && !process.argv.includes('--soak') && !arm);
const signature=fingerprint();
const verifyCandidate=()=>checkDeployment(process.env.TIANGONG_RELEASE_ARCHIVE,dirname(exe),
  process.env.TIANGONG_RELEASE_TARGET,process.env.TIANGONG_RELEASE_PLAN,process.env.TIANGONG_DEPLOYMENT_SHA256);
const deployment=challenge?verifyCandidate():null;
if(challenge){
  assert.ok(/^[a-f0-9]{64}$/.test(challenge) && !arm && (entries || process.argv.includes('--soak')));
  assert.equal(signature,deployment.build);
  assert.equal(gpuMode,deployment.gpuMode);
}
const source=deployment?realpathSync(process.env.TIANGONG_RELEASE_TARGET):root;
const write=(path,item)=>writeFileSync(path,typeof item==='string'?item:JSON.stringify(item),{flag:'wx'});
for(const dir of [extra,user,join(box,'roam'),join(box,'local'),join(profile,'node_modules','@erii0811'),join(profile,'node_modules','@fixture')])
  mkdirSync(dir,{recursive:true});
write(join(profile,'package.json'),{name:'dsh-profile-desktop',private:true,
  dependencies:{...installed?{[name]:'link:'+source.replaceAll('\\','/')}:{},[probe]:'link:'+extra.replaceAll('\\','/')},
  dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-desktop-host',probe,...active?[name]:[]]}}});
write(join(profile,'cordis.yml'),'[]\n');
write(join(profile,'cordis.patch.yml'),'[]\n');
if(installed)symlinkSync(source,join(profile,'node_modules',name),'junction');
symlinkSync(extra,join(profile,'node_modules',probe),'junction');
write(join(extra,'package.json'),{name:probe,version:'0.0.1',type:'module',main:'./index.js',
  exports:{'.':'./index.js','./package.json':'./package.json','./client':'./client.js'},
  dsh:{bundle:{patch:'./cordis.patch.yml'},client:{platform:'web',inject:[
    '@deepseek-ai/dsh-api-remotes','@deepseek-ai/dsh-client-connection','@deepseek-ai/dsh-client-ui-slots']}}});
write(join(extra,'cordis.patch.yml'),'- insert:\n    - id: tg-desktop-fixture\n      name: '+JSON.stringify(probe)+'\n');
await build({entryPoints:[join(root,'scripts','probe-desktop-host.mjs')],bundle:true,platform:'node',format:'esm',outfile:join(extra,'index.js')});
await build({entryPoints:[join(root,'scripts','probe-desktop.mjs')],bundle:true,platform:'browser',format:'cjs',outfile:join(extra,'client.js'),
  banner:{js:'window.__ModuleLoader__.load({id:'+JSON.stringify(probe)+',factory:(require)=>{var module={exports:{}};var exports=module.exports;'},
  footer:{js:'return module.exports;}});'}});
const safe=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(Path|ComSpec|SystemRoot|windir|SystemDrive|ProgramFiles(?:\(x86\))?|PATHEXT|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
const env={...safe,HOME:box,USERPROFILE:box,DSH_HOME:dsh,TEMP:box,TMP:box,TMPDIR:box,APPDATA:join(box,'roam'),
  LOCALAPPDATA:join(box,'local'),DSH_DESKTOP_UPDATE_JOURNAL_DIR:join(box,'journal'),
  TG_DESKTOP_BOX:box,HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'localhost,127.0.0.1'};
const output=join(box,'observations.jsonl');
const rows=()=>existsSync(output)?readFileSync(output,'utf8').trim().split('\n').map(x=>JSON.parse(x)):[];
console.log(JSON.stringify({fixture:box.slice(dirname(box).length+1),signature,preexisting:background.size,arm,hold,gpuMode}));
async function attempt(enabled,steps) {
  if(deployment){
    assert.deepEqual(verifyCandidate(),deployment);
    assert.equal(realpathSync(join(profile,'node_modules',name)),source);
  }
  assert.ok(idle() && protocol()===before && realpathSync(user)===user && realpathSync(profile)===profile);
  const index=rows().length;
  const started=performance.now();
  const child=spawn(exe,['--user-data-dir='+user,'--disable-background-networking','--proxy-server=http://127.0.0.1:1',
    ...gpuMode==='skip-dx12-info'?[dx12Switch]:[],
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
    {cwd:box,windowsHide:true,stdio:['ignore','ignore','pipe'],env:{...env,TG_ENABLED:enabled?'yes':'no',TG_STEPS:String(steps)}});
  const diagnostics=[];
  child.stderr.on('data',chunk=>{
    const message=chunk.toString();
    for (const token of ['gpu_process_host','gpu_init','GPU process exited','GpuWatchdog','ContextResult','device lost','ANGLE Display','DXGI_ERROR','D3D11','SharedImage','WebGL','GPU process launch failed']) {
      if (diagnostics.length<64 && message.toLowerCase().includes(token.toLowerCase())) diagnostics.push([Math.round(performance.now()-started),token]);
    }
  });
  const exit=once(child,'exit');
  let finished=false,killMs,primaryKilled=false;
  try {
    assert.ok(child.pid && !background.has(child.pid) && child.spawnargs.includes('--user-data-dir='+user));
    for(let n=0;n<180+steps*60 && child.exitCode===null;n++) {
      await sleep(250);
      const obs=rows().slice(index);
      if(['done','failed','unstable','restart','rejected'].includes(obs.at(-1)?.step)){
        if(!index && obs.at(-1).step==='done')await sleep(Math.max(0,hold-(performance.now()-started)));
        // Both the uniquely seeded Host and the newly launched primary process must be alive.
        finished=obs[0]?.step==='host' && pids().includes(child.pid);
        break;
      }
    }
  } finally {
    // Intentional abrupt exit only via the new child handle, with no PID lookup or other process targeting.
    killMs=Math.round(performance.now()-started);
    if(child.exitCode===null && !child.signalCode && !background.has(child.pid))primaryKilled=child.kill();
    await exit;
    for(let i=0;i<60 && !idle();i++)await sleep(250);
  }
  const observations=rows().slice(index);
  const isolated=['desktop','logs','Local Storage','Network'].every(path=>existsSync(join(user,path)));
  const manifest=JSON.parse(readFileSync(join(profile,'package.json'),'utf8'));
  const present=!!manifest.dependencies?.[name] && existsSync(join(profile,'node_modules',name));
  const selected=manifest.dsh.profile.bundles.includes(name);
  const journal=readdirSync(env.DSH_DESKTOP_UPDATE_JOURNAL_DIR).filter(f=>f.endsWith('.jsonl')).flatMap(f=>
    readFileSync(join(env.DSH_DESKTOP_UPDATE_JOURNAL_DIR,f),'utf8').trim().split('\n').map(JSON.parse))
    .filter(entry=>entry.pid===child.pid && ['started','workspace-ready','quit-requested','workspace-failed'].includes(entry.event))
    .map(entry=>entry.event);
  console.log(JSON.stringify({enabled,finished,observations,isolated,idle:idle(),protocolSame:protocol()===before,
    arm,gpuMode,killMs,diagnostics,present,selected,primaryKilled,journal}));
  if(!index)assert.ok(killMs>=hold-5);
  assert.ok(primaryKilled && !observations.some(x=>x.step==='shutdown'));
  assert.deepEqual(journal,['started','workspace-ready']);
  if(arm){
    assert.equal(!!manifest.dependencies?.[name],installed);
    assert.equal(existsSync(join(profile,'node_modules',name)),installed);
    assert.equal(selected,active);
    assert.ok(killMs>=hold-5 && killMs<hold+2500);
  }
  assert.ok(idle() && finished && protocol()===before && isolated);
  let drains=0;
  for(const row of observations)if(['mounted','disposed'].includes(row.step)){
    if(row.step==='disposed' && (enabled || drains>0)) drains++;
    assert.equal(row.count,row.step==='mounted'?10:0);
    assert.equal(row.tools,row.count);
    assert.equal(row.knowledge,row.step==='mounted');
    assert.deepEqual(row.official,row.step==='mounted'?expectedOfficial:[]);
    assert.equal(row.projection,row.step==='mounted');
    if(row.step==='mounted')assert.deepEqual(row.themes,['light','dark']);
    assert.equal(row.panelErrors,0);
    assert.equal(row.errors,0);
    assert.equal(row.drains,drains);
    if(enabled || row.step==='mounted')assert.equal(row.style,Number(row.step==='mounted'));
  }
  const last=observations.at(-1).step;
  assert.ok(['done','restart'].includes(last));
  return {last,observations};
}
const cycles=process.argv.includes('--soak')?20:1;
const steps=result=>result.observations.map(o=>o.step);
if(entries) {
  assert.ok(idle() && protocol()===before);
  const args=['-NoProfile','-NonInteractive','-File',join(root,'scripts',guarded?'test-guarded-entry.ps1':'test-desktop-entries.ps1'),
    '-Desktop',dirname(exe),...guarded?[]:['-EntryFolder',process.env.TIANGONG_ENTRY_FOLDER,'-LinkPin',process.env.TIANGONG_ENTRY_SHA256],
    '-NodePath',process.execPath,'-Archive',process.env.TIANGONG_RELEASE_ARCHIVE,'-PackageRoot',source,
    '-Plan',process.env.TIANGONG_RELEASE_PLAN,'-PlanPin',deployment.environment,
    ...negative?['-UnmanagedOwnerTest']:[]];
  const shell=realpathSync(process.env.TIANGONG_LAB_PWSH);
  assert.ok(shell.toLowerCase().endsWith('\\pwsh.exe'));
  assert.equal(createHash('sha256').update(readFileSync(shell)).digest('hex'),process.env.TIANGONG_LAB_PWSH_SHA256);
  const report=JSON.parse(execFileSync(shell,args,{env:{...env,TG_ENABLED:'yes',TG_STEPS:'0'},cwd:box,
    windowsHide:true,timeout:320000,encoding:'utf8'}));
  assert.ok(idle() && protocol()===before && report.complete && report.secondLaunchSingleOwner);
  if(guarded){
    assert.deepEqual(report.routes.map(r=>[r.route,r.observedFlag,r.secondExit]),[
      ['unmanaged-owner',false,20],['direct-with-flag',true,20],['guarded',true,0],
      ['guarded-restart',true,20]]);
    assert.ok(report.tamperRejected && report.busyRejected && report.activationObserved && report.minimizedFirst
      && report.copiedMetadataRejected && !report.production && !report.release);
  }else{
    assert.deepEqual(report.repeat,{exitCode:0,ownerRechecked:true,ownerArgsUnchanged:true,
      ownerManaged:!negative,activationObserved:false});
    assert.deepEqual(report.routes.map(r=>r.route),negative?['unmanaged-owner']:
      ['managed','managed-restart','startup-copy','updated-argument']);
    assert.ok(report.routes.every(r=>r.observedFlag===!negative && r.deploymentVerified && r.journalAfterExit));
  }
  assert.deepEqual(rows().map(row=>row.step),Array(report.routes.length).fill(['host','client','mounted','done']).flat());
  for(const row of rows().filter(o=>o.step==='mounted')){
    assert.deepEqual(row.themes,['light','dark']);
    assert.ok(row.count===10 && row.tools===10 && row.projection===true && !row.errors && !row.panelErrors && row.style===1);
    assert.equal(row.knowledge,true);
    assert.deepEqual(row.official,expectedOfficial);
  }
  console.log(JSON.stringify({challenge,signature,entryTest:report,observations:rows()}));
} else if(arm) {
  assert.deepEqual(steps(await attempt(active,0)),['host','client',active?'mounted':'disposed','done']);
}else if(cold) {
  for(let i=0;i<20;i++){
    const sample=await attempt(true,2);
    assert.deepEqual(steps(sample),['host','client','mounted','disposed','mounted','done']);
  }
}else{
const first=await attempt(true,2*cycles);
assert.deepEqual(steps(first),['host','client','mounted',...Array(cycles).fill(['disposed','mounted']).flat(),'done']);
assert.deepEqual(steps(await attempt(true,1)),['host','client','mounted','disposed','done']);
assert.deepEqual(steps(await attempt(false,1)),['host','client','disposed','mounted','done']);
}
assert.equal(signature,fingerprint());
if(deployment)assert.deepEqual(verifyCandidate(),deployment);
assert.ok(idle() && realpathSync(box)===box && dirname(box)===join(lab,'tmp') && realpathSync(profile)===profile);
for(const [id,target] of [[probe,extra],...installed?[[name,source]]:[]]){
  const link=join(profile,'node_modules',id);
  assert.equal(realpathSync(link),target);
  unlinkSync(link);
}
rmSync(box,{recursive:true,maxRetries:4});
assert.ok(!existsSync(box));
console.log(JSON.stringify({signature,cycles:arm||entries||cold?0:cycles,coldCycles:cold?20:0,arm,gpuMode:negative?'default':gpuMode,desktop:true,crashRestart:!arm&&!entries,disabledRestart:!arm&&!entries&&!cold,clean:true,
  challenge,artifact:deployment?.artifact,host:deployment?.host,client:deployment?.client,environment:deployment?.environment,
  preexisting:background.size,remaining:pids().length}));
