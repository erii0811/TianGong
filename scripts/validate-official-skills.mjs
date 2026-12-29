// Run with node scripts/validate-official-skills.mjs <Desktop folder> <extracted package> [baseline].
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

const desktop = realpathSync(process.argv[2]), pkg = realpathSync(process.argv[3]);
const mode = process.argv[4] ?? 'candidate';
assert.ok(['candidate','baseline','knowledge','freshness','cycle','assurance','continuity'].includes(mode));
const home = mkdtempSync(join(realpathSync(tmpdir()),'tg-official-'));
const root = join(home,'repo'), extra = join(home,'probe'), dsh = join(home,'.dsh');
const profile = join(dsh,'profiles','tgskills'), id = randomUUID();
const write = (file,data) => writeFileSync(file,typeof data === 'string' ? data : JSON.stringify(data),{flag:'wx'});
for (const path of [root,extra,profile,join(dsh,'storages')]) mkdirSync(path,{recursive:true});
if (mode==='assurance') {
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
    '-c','core.autocrlf=false','-c','user.name=fixture','-c','user.email=fixture@example.invalid',...args],
    {cwd:root,windowsHide:true,stdio:'pipe',env:{...Object.fromEntries(Object.entries(process.env)
      .filter(([name])=>!/^GIT_/i.test(name))),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',HOME:home,USERPROFILE:home}});
  git('init','--quiet');
  git('commit','--allow-empty','-qm','fixture');
  write(join(root,'panel.js'),"export const label = 'aria-label'; // auth permission NEVER_SHOW\n");
  write(join(root,'cycle.test.mjs'),"import {test} from 'node:test';test('fixture',()=>{});\n");
  git('add','--','panel.js');
}
if (mode==='cycle') {
  write(join(root,'cycle.test.mjs'),"import {test} from 'node:test';import {existsSync,writeFileSync} from 'node:fs';"+
    "test('cycle',()=>{if(existsSync('trigger-failure')&&!existsSync('recovered')){"+
    "writeFileSync('recovered','1',{flag:'wx'});throw Error('expected fixture failure')}});\n");
  const dir=join(root,'.tiangong-dsh'),repo='example/fixture',base_sha='a'.repeat(40);
  mkdirSync(dir);
  write(join(dir,'repo-watch.json'),{schemaVersion:1,repos:[{repo,base_sha,tracked_paths:['src/']}]});
  write(join(dir,'repo-watch-diff.json'),{repo,base_commit:{sha:base_sha},head:'b'.repeat(40),status:'ahead',
    ahead_by:1,files:[{filename:'src/sample.js',status:'added'}]});
}
if (mode==='knowledge' || mode==='freshness') {
  for (const dir of ['docs','src','test']) mkdirSync(join(root,dir));
  write(join(root,'docs','billing.md'),'# 支付\n## 退款幂等\n同一请求只入账一次。详见 src/refund.ts 和 applyRefund。\n\n```sh\nnode NEVER_SHOW\n```\n');
  write(join(root,'docs','secret.md'),'# 退款幂等\nNEVER_SHOW');
  if (mode==='freshness') write(join(root,'docs','manual.md'),'重试次数：两次');
  write(join(root,'src','refund.ts'),'export function applyRefund(id) {}');
  write(join(root,'test','refund.test.ts'),"import {applyRefund} from '../src/refund';\ntest('refund',()=>applyRefund(1))");
}
write(join(home,'fixture-id'),id);
write(join(extra,'package.json'),{name:'tg-skills-probe',type:'module',version:'0.0.0'});
copyFileSync(new URL('./probe-official-skills.mjs',import.meta.url),join(extra,'index.mjs'));
write(join(home,'probe.yml'),'- insert:\n    - id: tg-skills-probe\n      name: '+JSON.stringify(join(extra,'index.mjs').replaceAll('\\','/'))+'\n');
write(join(profile,'package.json'),{name:'dsh-profile-tgskills',private:true,
  dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']}}});
for (const file of ['cordis.yml','cordis.patch.yml']) write(join(profile,file),'[]\n');
const now = new Date().toISOString(), key = 'workspace-'+id;
write(join(dsh,'storages','workspace.json'),{unit:{name:'workspace',version:2},
  global:{initialized:true,workspaceIds:[key],archivedSessionIds:[],pinnedSessionIds:[]},
  tables:{workspaces:{[key]:{path:root,title:'fixture',sessionIds:[],createdAt:now,updatedAt:now}}}});
const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(SystemRoot|windir|ComSpec|Path|PATHEXT|SYSTEMDRIVE|NUMBER_OF_PROCESSORS)$/i.test(key)));
Object.assign(env,{HOME:home,USERPROFILE:home,DSH_HOME:dsh,APPDATA:home,LOCALAPPDATA:home,TMP:home,TEMP:home,
  TG_PROBE_ID:id,TG_TEST_PACKAGE:pkg,TG_MODE:mode,ELECTRON_RUN_AS_NODE:'1',HTTP_PROXY:'http://127.0.0.1:1',
  HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'localhost,127.0.0.1'});
const cli = join(desktop,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const proc = spawn(join(desktop,'DeepSeek Harness.exe'),['--expose-internals',cli,'--profile','tgskills',
  '--patch',join(home,'probe.yml'),'--host','127.0.0.1','--port','0','--no-open'],
  {cwd:root,windowsHide:true,env,stdio:['ignore','pipe','pipe']});
const exited = once(proc,'exit');
let buffer = '', url;
for (const stream of [proc.stdout,proc.stderr]) stream.on('data',b=>{
  buffer = stripVTControlCharacters(buffer+b).slice(-5000);
  const match = buffer.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+(?=\s)/);
  if (match) url = new URL(match[0]);
});
async function rpc(area,method,payload) {
  assert.ok(url);
  const login = await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(4000)});
  const cookie = login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  assert.ok(cookie);
  const rpcId = randomUUID(), path = 'tiangong-dsh/'+area;
  const res = await fetch(url.origin+'/api/'+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),
    headers:{origin:url.origin,cookie,'Content-Type':'application/json'},
    body:JSON.stringify({type:'client-request',method:path,rpcId,payload:{method,payload}})});
  const data = await res.json();
  assert.ok(data.rpcId===rpcId);
  return data.result;
}
async function toggle(on) {
  const officialSkills=mode==='continuity'?{pause:on,resume:on,handoff:on}:mode==='assurance'?{review:on,testCraft:on,uiCraft:on}:mode==='cycle'?{evolve:on,skillCraft:on,repoWatch:on}:
    mode==='freshness'?{kbSync:on,kbAudit:on}:{[mode==='knowledge'?'kbInit':'testCraft']:on};
  assert.ok((await rpc('settings','settings.update',{officialSkills})).ok);
}
async function exerciseReview() {
  const target={workspaceId:key,workspaceRoot:root};
  const inspect=async()=>{
    const result=await rpc('engineering','knowledge.audit',target);
    assert.ok(result.ok,result.error?.code);
    return result.value.items.find(i=>i.kind==='conflict');
  };
  const decide=({ticket,action})=>rpc('engineering','knowledge.decide',{...target,ticket,action,confirmed:true});
  const item=await inspect();
  assert.equal(item.action,'review');
  assert.ok((await decide(item)).ok);
  assert.equal((await decide(item)).error.code,'tiangong/conflict');
  const next=await inspect();
  assert.equal(next.action,'undo');
  assert.ok((await decide(next)).ok);
  assert.equal((await inspect()).action,'review');
  assert.equal(readFileSync(join(root,'docs','manual.md'),'utf8'),'重试次数：两次');
}
try {
  const result = join(home,'result.json');
  const transitions=[];
  for (let i=0;i<(mode==='cycle'?2050:800) && proc.exitCode === null && !existsSync(result);i++) {
    for (const step of ['prepare','review','disabled','enabled','control']) {
      if (!existsSync(join(home,step+'.request')) || existsSync(join(home,step+'.go'))) continue;
      if (step==='prepare' && mode==='assurance') {
        const r=await rpc('engineering','engineering.prepare',{workspaceId:key,workspaceRoot:root,confirmed:true,
          revision:0,command:'node --test --test-isolation=none cycle.test.mjs'});
        assert.ok(r.ok,r.error?.code);
      } else if (step==='control' && mode==='continuity') {
        const coordinate=async input=>{
          const result=await rpc('engineering','engineering.coordinate',{workspaceId:key,workspaceRoot:root,...input});
          assert.ok(result.ok,result.error?.code);
          return result.value;
        };
        let view=await coordinate({action:'preview'});
        const original=view.lead;
        assert.ok(original && view.revision===0 && !view.records.length);
        for (const action of ['freeze','restore','freeze','transfer']) {
          const flow=view.orchestration;
          if (action==='restore') assert.equal(flow.control.canRestore,true);
          if (action==='transfer') assert.equal(flow.transfer.enabled,true);
          view=await coordinate({action,lead:original,revision:view.revision,epoch:view.epoch,confirmed:true,
            enableTeam:true,generation:flow.generation,checkpoint:flow.checkpoint?.id,requestId:randomUUID()});
          assert.equal(view.orchestration.phase,action==='freeze'?'paused':'running');
          transitions.push({action,phase:view.orchestration.phase,generation:view.orchestration.generation,
            checkpoint:!!view.orchestration.checkpoint,ownerChanged:view.orchestration.owner!==original});
        }
        assert.equal(view.orchestration.generation,3);
        assert.equal(view.orchestration.transfer.state,'committed');
        assert.ok(view.lead && view.lead!==original && view.lead===view.orchestration.owner);
      } else if (step==='review') await exerciseReview();
      else await toggle(step === 'enabled');
      write(join(home,step+'.go'),'');
    }
    await wait(60);
  }
  assert.ok(existsSync(result),'Host probe did not return');
  const r = JSON.parse(readFileSync(result,'utf8'));
  if (mode==='continuity') r.transitions=transitions;
  console.log(JSON.stringify(r));
  assert.ok(!r.error && r.jobs && !r.idleCalls && r.unmounted === 0 && r.final === 0);
  const { irrelevant, auto, manual, forged, disabled } = r.phases;
  assert.ok(irrelevant.turn.length === 1 && !irrelevant.turn[0].body);
  if (mode==='continuity') {
    assert.deepEqual(transitions.map(x=>x.generation),[1,2,2,3]);
    assert.deepEqual(transitions.map(x=>x.ownerChanged),[false,false,false,true]);
    assert.deepEqual(transitions.map(x=>x.checkpoint),[true,false,true,false]);
    assert.ok(r.catalog.length===12 && r.remounted===12 && !r.toolResidual && r.disabled===9 && r.enabled===12);
    assert.ok(r.rejected && r.fenced && r.tools.filter(t=>t.name==='skill' && t.body && t.success && t.matched).length===3);
    for (const name of ['pause','resume','handoff']) {
      assert.deepEqual(r.phases[name].results,[true,true]);
      assert.deepEqual(r.phases[name].missing,[]);
    }
  } else if (mode==='assurance') {
    assert.ok(r.catalog.length===12 && r.remounted===12 && !r.toolResidual && r.disabled===9 && r.enabled===12);
    for (const name of ['review','test-craft','ui-craft']) {
      assert.deepEqual(r.phases[name].results,[true,true]);
      assert.deepEqual(r.phases[name].missing,[]);
    }
    assert.ok(r.tools.filter(t=>t.name==='skill' && t.matched && t.body).length===3);
    assert.ok(r.stale && r.rejected && r.current);
  } else if (mode==='cycle') {
    assert.ok(r.catalog.length===12 && r.remounted===12 && !r.toolResidual);
    assert.ok(r.idle.mounted && !r.idle.model && !r.idle.global && !r.idle.calls && r.withdrawn);
    assert.ok(!r.phases.control.notice && r.phases.retry.notice);
    assert.deepEqual(r.phases.control.results,[true]);
    assert.deepEqual(r.phases.independent.results,[true]);
    assert.equal(r.disabled,9);
    assert.equal(r.enabled,12);
    const tests=r.tools.filter(t=>t.name==='pwsh');
    assert.deepEqual(tests.map(t=>t.exitCode),[0,0,0,0,1,0]);
    assert.ok(tests.every((t,i)=>t.complete && t.matched && (i===4?t.failedTests:t.passedTests)));
    assert.ok(r.phases.use1.notice && r.phases.use2.notice);
    for (const step of [r.restored,r.upgrade,r.rollback]) assert.ok(step.matched && !step.extraCalls);
    assert.equal(r.tools.filter(t=>t.name==='skill' && t.body && t.success && t.matched).length,3);
    for (const name of ['evolve','skill-craft','repo-watch']) {
      assert.deepEqual(r.phases[name].results,[true,true]);
      assert.deepEqual(r.phases[name].missing,[]);
    }
  } else if (mode === 'freshness') {
    assert.ok(r.mounted===1 && r.syncMounted===1 && r.remounted===1 && r.syncFinal===0 && !r.toolResidual);
    assert.ok(r.disabled===0 && r.disabledSync===0 && r.enabled===1 && r.enabledSync===1 && r.disabledAfterReload===0);
    assert.ok(r.memorySaved && r.review && auto.verified && r.phases.lookup.verified && manual.manual===1 && !forged.manual);
    assert.deepEqual(r.tools.map(row=>row.name),['memory_save','skill','project_knowledge','skill','project_knowledge']);
    assert.ok(r.tools.every(row=>row.success));
  } else if (mode === 'knowledge') {
    assert.ok(r.mounted===1 && r.remounted===1 && r.disabled===0 && r.enabled===1 && r.disabledAfterReload===0);
    assert.ok(r.memorySaved && !r.toolResidual && !disabled.turn[0].catalog && !forged.manual);
    assert.ok(auto.turn.length===3 && !auto.turn[0].body && auto.turn[1].body && auto.verified && manual.manual===1);
    assert.ok(r.phases.lookup.verified && r.phases.lookup.turn.length===2);
    assert.deepEqual(r.tools.map(row=>row.name),['memory_save','skill','project_knowledge','project_knowledge']);
    assert.ok(r.tools.every(row=>row.success));
  } else if (mode === 'candidate') {
    assert.ok(r.mounted === 1 && r.remounted === 1 && r.disabled === 0 && r.enabled === 1);
    assert.ok(r.shadow && r.restored && auto.provider === 'tiangong-official');
    assert.equal(r.disabledAfterReload,0);
    assert.equal(r.disposedJobs,0);
    const inventory = { local:'running', hidden:'absent', afterCancel:'stopping', settled:0 };
    if (r.unownedError) assert.equal(r.unownedError,'JOB_CONTROLLER_UNAVAILABLE');
    else Object.assign(inventory,{shared:'running',scoped:'absent'});
    assert.deepEqual(r.inventory,inventory);
    assert.ok(irrelevant.turn[0].catalog && auto.summaryOnly && auto.turn.length === 2 && auto.turn[0].catalog &&
      !auto.turn[0].body && auto.turn[1].body && auto.receipts === 1);
    assert.ok(manual.manual === 1 && manual.turn[0].body && !forged.manual && !forged.turn[0].body);
    assert.ok(!disabled.provider && !disabled.turn[0].catalog && !disabled.turn[0].body);
    assert.deepEqual(r.tools,[{phase:'auto',name:'skill',matched:true,success:true,body:true}]);
  } else assert.ok(!r.mounted && !r.remounted && !r.tools.length && !auto.turn[0].catalog);
} finally {
  if (proc.exitCode === null) proc.kill();
  await exited;
  if (realpathSync(home) === home && readFileSync(join(home,'fixture-id'),'utf8') === id)
    rmSync(home,{recursive:true,force:true,maxRetries:4,retryDelay:200});
}
