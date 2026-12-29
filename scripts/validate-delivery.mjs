/** Windows, disposable profile, scripted response through the native approval service. */
import { spawn,execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, existsSync, copyFileSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID,createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { fingerprint } from './check-acceptance.mjs';
import { workspaceLedger } from '../src/dsh/engineering/ledger.mjs';

const plugin=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const lab=dirname(plugin);
assert.equal(join(lab,'plugin'),plugin);
assert.ok(!existsSync(join(plugin,'.git')) && realpathSync(tmpdir())===join(lab,'tmp'));
const home=mkdtempSync(join(tmpdir(),'tg-proof-')),root=join(home,'repo'),dsh=join(home,'.dsh');
const profile=join(dsh,'profiles','tgstage8'),extra=join(home,'extra');
const desktop=process.argv[2],id=randomUUID(),workspaceId='workspace-'+randomUUID();
const previous=process.argv[3] && realpathSync(process.argv[3]);
const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
const env={...clean,HOME:home,USERPROFILE:home,DSH_HOME:dsh,APPDATA:home,LOCALAPPDATA:home,TG_PROBE_ID:id,
  TG_PROBE_CORE:pathToFileURL(join(plugin,'src','dsh','engineering')+'/').href,
  GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Offline',GIT_AUTHOR_EMAIL:'offline@example.invalid',
  GIT_COMMITTER_NAME:'Offline',GIT_COMMITTER_EMAIL:'offline@example.invalid',GIT_TERMINAL_PROMPT:'0'};
assert.ok(!Object.keys(env).some(k=>/^GIT_(?:DIR|WORK_TREE|INDEX|CONFIG_(?:COUNT|KEY|VALUE)|COMMON_DIR|OBJECT|ALTERNATE)/i.test(k)));
const write=(file,data)=>writeFileSync(file,typeof data==='string'?data:JSON.stringify(data),{flag:'wx'});
const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,env,stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trim();
const scope={workspaceId,workspaceRoot:root};
const key=s=>createHash('sha256').update(s).digest('hex').slice(0,16);
const original=key('session-'+id);
const signature=fingerprint();
for(const path of [root,extra,join(root,'src'),join(profile,'node_modules','@erii0811'),join(dsh,'storages')]) mkdirSync(path,{recursive:true});
write(join(home,'fixture-id'),id);
const name='@erii0811/tiangong-dsh';
symlinkSync(plugin,join(profile,'node_modules',name),'junction');
write(join(profile,'package.json'),{name:'dsh-profile-tgstage8',private:true,dependencies:{[name]:'link:'+plugin.replaceAll('\\','/')},
  dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',...previous?[]:[name]]}}});
write(join(profile,'cordis.yml'),'[]\n');
write(join(profile,'cordis.patch.yml'),previous?'[]\n':'- id: tiangong-dsh\n  config:\n    defaultWorkspaceRoot: '+JSON.stringify(root.replaceAll('\\','/'))+'\n');
const now=new Date().toISOString();
write(join(dsh,'storages','workspace.json'),{unit:{name:'workspace',version:2},
  global:{initialized:true,workspaceIds:[workspaceId],archivedSessionIds:[],pinnedSessionIds:[]},
  tables:{workspaces:{[workspaceId]:{path:root,title:'fixture',sessionIds:[],createdAt:now,updatedAt:now}}}});
write(join(extra,'package.json'),{name:'tg-proof',type:'module',version:'0.0.0'});
copyFileSync(join(plugin,'scripts','probe-delivery.mjs'),join(extra,'index.mjs'));
write(join(home,'probe.yml'),'- insert:\n    - id: tg-round-two\n      name: '+JSON.stringify(join(extra,'index.mjs').replaceAll('\\','/'))+'\n');
git('init','--quiet');
git('config','core.hooksPath','/dev/null');
git('config','core.autocrlf','false');
git('config','commit.gpgsign','false');
write(join(root,'fixture.test.mjs'),"import {test} from 'node:test';test('fixture',()=>{});\n");
git('add','fixture.test.mjs');
git('commit','-m','initial');
const stage=n=>{
  writeFileSync(join(root,'src','example.js'),Array.from({length:75},(_,i)=>'export const n'+i+'='+n+';\n').join(''));
  git('add','src/example.js');
};
stage(1);
const cli=join(desktop,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const output=record=>console.log(JSON.stringify(record));
async function host(run,resume=false){
  const proc=spawn(join(desktop,'DeepSeek Harness.exe'),['--expose-internals',cli,'--profile','tgstage8','--patch',join(home,'probe.yml'),
    '--host','127.0.0.1','--port','0','--no-open'],{cwd:root,windowsHide:true,env:{...env,ELECTRON_RUN_AS_NODE:'1',TG_PROBE_RESUME:resume?'1':'0'},stdio:['ignore','pipe','pipe']});
  const exited=once(proc,'exit');
  const timeout=setTimeout(()=>proc.kill(),100000);
  try{
    const url=await new Promise((ok,fail)=>{
      let buffer='';
      const onData=b=>{
        buffer=stripVTControlCharacters(buffer+b).slice(-5000);
        const match=buffer.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+(?=\s)/);
        if(match)ok(new URL(match[0]));
      };
      proc.stdout.on('data',onData);proc.stderr.on('data',onData);
      proc.once('exit',()=>fail(Error('host unavailable')));
    });
    const login=await fetch(url,{redirect:'manual'});
    const cookie=login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
    assert.ok(cookie);
    const rpc=async(method,payload={},expectError=false,channel='engineering')=>{
      const rpcId=randomUUID(),path='tiangong-dsh/'+channel;
      const r=await fetch(url.origin+'/api/'+path,{method:'POST',headers:{origin:url.origin,cookie,'Content-Type':'application/json'},
        body:JSON.stringify({type:'client-request',method:path,rpcId,payload:{method:channel+'.'+method,payload:{...scope,...payload}}}),
        redirect:'error',signal:AbortSignal.timeout(18000)});
      if(expectError==='absent'){assert.ok([404,405].includes(r.status));return;}
      const body=await r.json();
      assert.equal(body.rpcId,rpcId);
      if(!body.result.ok && !expectError)output({method,code:body.result.error?.code});
      assert.equal(body.result.ok,!expectError);
      return body.result.value;
    };
    async function step(action){
      const file=join(home,action+'.reply');
      write(join(home,action+'.go'),'');
      for(let i=0;i<300;i++){
        if(existsSync(file)){const value=JSON.parse(readFileSync(file,'utf8'));output({action,...value});assert.ok(!value.error);return value;}
        await wait(60);
      }
      throw Error('timeout '+action);
    }
    await run(rpc,step);
  }finally{
    clearTimeout(timeout);
    if(proc.exitCode===null && !proc.signalCode)proc.kill();
    await exited;
  }
}
const control=(rpc,view,action,lead=original,extra={})=>rpc('coordinate',{action,confirmed:true,epoch:view.epoch,
  generation:view.orchestration.generation,revision:view.revision,lead,requestId:randomUUID(),...extra});
if(previous){
  assert.notEqual(previous,plugin);
  assert.equal(JSON.parse(readFileSync(join(previous,'package.json'),'utf8')).name,name);
  const title='storage-cycle';
  let originalHash;
  for(let i=0;i<4;i++){
    const entry=join(i%2?plugin:previous,'lib','index.js');
    env.TG_CYCLE_ENTRY=pathToFileURL(entry).href;
    env.TG_CYCLE_STEP=String(i);
    await host(async(rpc,step)=>{
      const memory=(method,payload)=>rpc(method,payload,false,'memory');
      const list=async()=>(await memory('list')).items;
      await rpc('get',{},'absent','settings');
      await step('mount'+i);
      const settings=await rpc('get',{},false,'settings');
      assert.equal(settings.storageBackend,'storageDomain');
      if(!i){
        const {item}=await memory('save',{scope:'project',memoryType:'lesson',title,body:'storage-probe'});
        await memory('pin',{key:item.key,pinned:true});
        originalHash=item.contentHash;
      }
      const items=await list();
      assert.equal(items.length,1);
      assert.ok(items[0].pinned && items[0].title===title && items[0].contentHash===originalHash);
      await step('dispose'+i);
      await rpc('get',{},'absent','settings');
      output({stage:i,backend:settings.storageBackend,pinned:true,unchanged:true,
        host:createHash('sha256').update(readFileSync(entry)).digest('hex')});
      if(i===3){
        for(let n=4;n<24;n++){
          await step('mount'+n);
          assert.equal((await list())[0].contentHash,originalHash);
          await step('dispose'+n);
          await rpc('list',{},'absent','memory');
        }
      }
    });
  }
  assert.equal(signature,fingerprint());
  output({signature,cycles:20,storageDomain:true,restarts:3});
  process.exit(0);
}
let target,checkpoint,reviewId;
await host(async(rpc,step)=>{
  const capabilities=await step('start');
  assert.ok(capabilities.persisted && capabilities.commit && !capabilities.published && capabilities.masked && capabilities.denied &&
    capabilities.duplicate && capabilities.same && capabilities.idle && capabilities.approval);
  const plan = await rpc('prepare', { revision:0, confirmed:true, command:'node --test fixture.test.mjs' });
  let view=await rpc('coordinate',{lead:original});
  assert.equal(view.lead,original);
  view=await control(rpc,view,'freeze');
  view=await control(rpc,view,'restore');
  assert.ok((await step('baseline')).wrote);
  for(const action of ['reject','permit','reuse']){
    if(action!=='reuse'){
      const preview=await rpc('previewException',{taskId:plan.tasks[0].id,lead:original,revision:plan.revision});
      await rpc('armException',{confirmed:true,id:preview.id,candidate:preview.candidate});
      await rpc('armException',{confirmed:true,id:preview.id,candidate:preview.candidate},true);
    }else stage(2);
    const reply=await step(action);
    const count=Number(git('rev-list','--count','HEAD'))-1;
    output({commits:count});
    assert.equal(reply.asked,action==='reuse'?0:1);
    assert.equal(reply.decisions,reply.asked);
    assert.equal(reply.decision,action==='reuse'?undefined:action==='reject'?'rejected':'allowed-once');
    assert.equal(reply.success,action==='permit');
    assert.equal(count,action==='reject'?0:1);
  }
  // 新提交改变 HEAD。后继必须使用新暂存区的证明范围。
  const review=await rpc('prepare',{revision:plan.revision,confirmed:true,command:'node --test fixture.test.mjs'});
  reviewId=review.tasks[0].id;
  assert.notEqual(reviewId,plan.tasks[0].id);
  const disk=workspaceLedger(dsh,root);
  const {exceptionAudit:audit}=disk.read();
  assert.deepEqual(audit.map(x=>[x.state,x.effect]),[['spent','observed-success'],['denied','not-run']]);
  assert.ok(!JSON.stringify(audit).includes('offline fixture'));
  const receipt=await step('receipt');
  assert.equal(receipt.valid,true);
  // Fault injection into this disposable signed fixture only. Remove the
  // observer's result while preserving the real native approval and event log.
  disk.update(data=>{
    const row=data.exceptionAudit[0];
    row.effect='uncertain';
    delete row.observedAt;
    data.exception={...row};
  });
  view=await rpc('coordinate',{lead:original});
  view=await control(rpc,view,'freeze');
  assert.equal(view.orchestration.phase,'reconciling');
  view=await control(rpc,view,'reconcileOperations');
  assert.equal(disk.read().exceptionAudit[0].ref.result,receipt.result);
  assert.equal(Number(git('rev-list','--count','HEAD'))-1,1);
  output({phase:view.orchestration.phase,enabled:view.orchestration.transfer.enabled});
  assert.equal(view.orchestration.transfer.enabled,true);
  checkpoint=view.orchestration.checkpoint.id;
  const transfer={action:'transfer',confirmed:true,enableTeam:true,lead:original,checkpoint,revision:view.revision,
    epoch:view.epoch,generation:view.orchestration.generation,requestId:randomUUID()};
  const result=await rpc('coordinate',transfer);
  target=result.lead;
  assert.ok(target&&target!==original);
  assert.equal(result.orchestration.transfer.state,'committed');
  assert.equal(result.orchestration.generation,transfer.generation+1);
  const replay=await rpc('coordinate',transfer);
  assert.equal(replay.lead,target);
  assert.equal(replay.hosts.length,2);
  await rpc('coordinate',{...transfer,requestId:randomUUID()},true);
  assert.deepEqual(await step('old'),{denied:true,unchanged:true});
  const next=await control(rpc,replay,'checkpoint',target,{limit:1});
  assert.equal(next.limit,1);
  output({transfer:true,generation:next.orchestration.generation,duplicates:0,masked:true});
});
await host(async(rpc,step)=>{
  assert.ok((await step('restart')).restored);
  assert.deepEqual(await step('stale'),{denied:true,unchanged:true});
  const prior=await rpc('coordinate',{});
  assert.equal(prior.orchestration.owner,target);
  const current=await control(rpc,prior,'reconcileTransfer',target,{checkpoint,enableTeam:true});
  assert.equal(current.lead,target);
  await step('child');
  let batch=await control(rpc,current,'dispatch',target,{model:'tg-probe/offline',effort:'low',role:'review',taskId:reviewId});
  for(let i=0;batch.records[0]?.status==='running' && i<120;i++){
    await wait(80);
    batch=await rpc('coordinate',{lead:target});
  }
  output({child:batch.records[0]?.status,failure:batch.records[0]?.failure});
  assert.equal(batch.records[0]?.status,'returned');
  assert.equal((await step('readback')).reads,1);
  const closed=await control(rpc,batch,'finish',target);
  assert.equal(closed.orchestration.phase,'closed');
  output({reconnected:true,closed:true});
},true);
await host(async rpc=>{
  const prior=await rpc('coordinate',{});
  assert.equal(prior.orchestration.phase,'closed');
  const view=await control(rpc,prior,'reconcileTransfer',target,{checkpoint,enableTeam:true});
  assert.equal(view.orchestration.phase,'closed');
  const ready=await control(rpc,view,'reopen',target);
  assert.equal(ready.orchestration.generation,prior.orchestration.generation+1);
  output({closedRestart:true,reopened:true});
},true);
assert.equal(fingerprint(),signature);
output({signature,nativeApproval:true,answerer:'scripted',human:false});
