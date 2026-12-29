// Disposable Windows lab only. Native offline CLI package installation followed by real Desktop launches.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {execFileSync,spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {fingerprint} from '../../scripts/check-acceptance.mjs';
import {archive,inspect,readBack,versions,build as pin} from './p9-pack.mjs';
import {inventory,dx12Switch} from '../../scripts/desktop-deployment.mjs';
const root=fs.realpathSync(join(import.meta.dirname,'../..')),lab=dirname(root);
assert.ok(process.platform==='win32' && root===join(lab,'plugin') && !fs.existsSync(join(root,'.git')));
assert.equal(fs.realpathSync(tmpdir()),join(lab,'tmp'));
const exe=fs.realpathSync(join(process.argv[2],'DeepSeek Harness.exe'));
const cli=join(dirname(exe),'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const sha=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const signature=fingerprint();
assert.equal(signature,pin);
const bundle=fs.realpathSync(join(lab,'bundle'));
const arm=process.argv[3];
assert.ok(['rc','old','alpha'].includes(arm));
const packages={};
for(const key of [arm,'candidate'])packages[key]=inspect(archive(bundle,key),key);
const current=()=>inventory(archive(bundle,'candidate'),dirname(exe),signature);
const frozen=JSON.parse(fs.readFileSync(join(lab,'reports','deployment.json'),'utf8'));
assert.deepEqual(current(),frozen);
const steps=[
  ['seed',arm,true,1],['upgrade','candidate',true,2],['restart','candidate',false,2],
  ['rollback',arm,false,2],['rollback-restart',arm,false,2],['reupgrade','candidate',false,2],
  ['removed',null,false,null]
].map(([stage,key,add,records])=>({stage,key,add,records,version:versions[key]??null}));
const sys=(program,args)=>execFileSync(join(process.env.SystemRoot,'System32',program+'.exe'),args,{windowsHide:true,encoding:'utf8'});
const idle=()=>!/DeepSeek Harness\.exe/i.test(sys('tasklist',['/FI','IMAGENAME eq DeepSeek Harness.exe','/NH','/FO','CSV']));
const protocol=()=>sys('reg',['query','HKCU\\Software\\Classes\\dsh','/s']);
const prior=protocol();
assert.ok(idle() && prior.includes('"'+exe+'" "%1"') && prior.includes('URL:dsh'));
const box=fs.realpathSync(fs.mkdtempSync(join(lab,'tmp','tg-install-')));
const home=join(box,'home'),profile=join(home,'profiles','desktop'),user=join(box,'user'),extra=join(box,'package');
const pkg='@erii0811/tiangong-dsh',probe='@fixture/tg-desktop',installed=join(profile,'node_modules',pkg);
const write=(f,s)=>fs.writeFileSync(f,typeof s==='string'?s:JSON.stringify(s),{flag:'wx'});
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const output=join(box,'observations.jsonl');
const rows=()=>fs.existsSync(output)?fs.readFileSync(output,'utf8').trim().split(/\r?\n/).map(JSON.parse):[];
for(const d of [extra,user,profile,join(box,'local'),join(box,'roam')])fs.mkdirSync(d,{recursive:true});
const manifest=join(profile,'package.json');
write(manifest,{name:'dsh-profile-desktop',private:true,dependencies:{},
  dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-desktop-host']}}});
for(const f of ['cordis.patch.yml','cordis.yml'])write(join(profile,f),'[]\n');
write(join(extra,'package.json'),{name:probe,version:'0.0.1',type:'module',main:'./index.js',
  exports:{'.':'./index.js','./package.json':'./package.json','./client':'./client.js'},
  dsh:{bundle:{patch:'./cordis.patch.yml'},client:{platform:'web',inject:[
    '@deepseek-ai/dsh-api-remotes','@deepseek-ai/dsh-client-connection','@deepseek-ai/dsh-client-ui-slots']}}});
write(join(extra,'cordis.patch.yml'),'- insert:\n    - id: tg-desktop-fixture\n      name: '+JSON.stringify(probe)+'\n');
await build({entryPoints:[join(root,'scripts','probe-desktop-host.mjs')],bundle:true,platform:'node',format:'esm',outfile:join(extra,'index.js')});
await build({entryPoints:[join(import.meta.dirname,'p9-client.mjs')],bundle:true,platform:'browser',format:'cjs',outfile:join(extra,'client.js'),
  define:{P9_STAGES:JSON.stringify(steps)},
  banner:{js:'window.__ModuleLoader__.load({id:'+JSON.stringify(probe)+',factory:(require)=>{var module={exports:{}};var exports=module.exports;'},
  footer:{js:'return module.exports;}});'}});
const fixture=join(box,'fixture.tgz');
sys('tar',['-czf',fixture,'-C',box,'package']);
const safe=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(Path|ComSpec|SystemRoot|windir|SystemDrive|ProgramFiles(?:\(x86\))?|PATHEXT|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
const env={...safe,HOME:box,USERPROFILE:box,DSH_HOME:home,TEMP:box,TMP:box,TMPDIR:box,APPDATA:join(box,'roam'),
 LOCALAPPDATA:join(box,'local'),DSH_DESKTOP_UPDATE_JOURNAL_DIR:join(box,'journal'),TG_DESKTOP_BOX:box,
 HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'localhost,127.0.0.1'};
function install(action,arg){
  assert.ok(idle() && fs.realpathSync(profile)===profile && protocol()===prior);
  execFileSync(exe,[cli,'plugin','--profile','desktop',action,arg,...action==='add'?['--offline','--ignore-scripts']:[]],
    {cwd:box,windowsHide:true,timeout:45000,stdio:'pipe',env:{...env,ELECTRON_RUN_AS_NODE:'1',npm_config_offline:'true',npm_config_ignore_scripts:'true'}});
  assert.ok(read(manifest).dsh.profile.bundles.includes(probe));
}
const episodes=[];
install('add',fixture);
for(const [i,{stage,key,records}] of steps.entries()){
  const enabled=key!==null;
  const verify=()=>{
    const config=read(manifest);
    assert.ok(idle() && protocol()===prior && fs.realpathSync(profile)===profile && fs.realpathSync(user)===user);
    assert.equal(!!config.dependencies?.[pkg],enabled);
    assert.equal(config.dsh.profile.bundles.filter(x=>x===pkg).length,Number(enabled));
    assert.equal(fs.existsSync(installed),enabled);
    if(!enabled)return null;
    assert.equal(config.dependencies[pkg].replaceAll('\\','/'),'file:'+archive(bundle,key).replaceAll('\\','/'));
    assert.deepEqual(inspect(archive(bundle,key),key),packages[key]);
    // DSH's pnpm creates one package junction. Constrain that target to this profile's virtual store.
    const real=fs.realpathSync(installed);
    const virtual=join(profile,'node_modules','.pnpm');
    if(real!==installed){
      assert.equal(fs.realpathSync(virtual),virtual);
      assert.ok(real.startsWith(virtual+'\\') && real.endsWith(join('node_modules',pkg)));
    }
    return readBack(real,packages[key],box);
  };
  assert.deepEqual(current(),frozen);
  if(enabled && !stage.includes('restart')){
    assert.deepEqual(inspect(archive(bundle,key),key),packages[key]);
    install('add',archive(bundle,key));
  }else if(!enabled)install('remove',pkg);
  const info=verify(),start=rows().length;
  const child=spawn(exe,['--user-data-dir='+user,'--disable-background-networking','--proxy-server=http://127.0.0.1:1',
    dx12Switch,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
    {cwd:box,windowsHide:true,stdio:'ignore',env:{...env,TG_ENABLED:enabled?'yes':'no',TG_STEPS:String(i)}});
  const exit=once(child,'exit');
  let obs,at;
  try{
    for(let i=0;i<180 && child.exitCode===null;i++){
      await delay(250);
      obs=rows().slice(start);
      if(['done','failed','rejected','unstable'].includes(obs.at(-1)?.step))break;
    }
    assert.deepEqual(obs?.map(x=>x.step),['host','client','done'],stage+' '+JSON.stringify(obs));
    assert.equal(obs.at(-1).count,enabled?10:0);
  } finally {
    at=performance.now();
    const stopped=child.exitCode===null && child.kill();
    await exit;
    while(!idle() && performance.now()-at<10000)await delay(150);
    assert.ok(stopped && idle(),'Unexpected exit or residual process');
  }
  const elapsed=Math.round(performance.now()-at);
  const events=fs.readdirSync(env.DSH_DESKTOP_UPDATE_JOURNAL_DIR).filter(f=>f.endsWith('.jsonl')).flatMap(f=>
    fs.readFileSync(join(env.DSH_DESKTOP_UPDATE_JOURNAL_DIR,f),'utf8').trim().split('\n').map(JSON.parse))
    .filter(row=>row.pid===child.pid && ['started','workspace-ready','workspace-failed','quit-requested'].includes(row.event)).map(row=>row.event);
  assert.deepEqual(events,['started','workspace-ready']);
  const after=verify();
  assert.deepEqual(after,info);
  episodes.push({stage,key,before:info,after,events,records,slots:obs.at(-1).count,rpc:enabled,
    action:'stop-primary',idleObservedMs:elapsed,protocolSame:true});
}
assert.deepEqual(current(),frozen);
assert.equal(fingerprint(),signature);
assert.ok(idle() && dirname(box)===join(lab,'tmp') && fs.realpathSync(box)===box);
fs.rmSync(box,{recursive:true,maxRetries:5});
assert.ok(!fs.existsSync(box));
console.log(JSON.stringify({arm,signature,episodes,clean:true,desktop:sha(exe),asar:frozen.asar,release:false},null,2));
