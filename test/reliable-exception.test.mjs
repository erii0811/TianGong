import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createExceptions } from '../src/dsh/engineering/exception.mjs';
import { digest, workspaceLedger } from '../src/dsh/engineering/ledger.mjs';
import { staged } from '../src/dsh/engineering/delivery.mjs';
import { handoffInventory } from '../src/dsh/guards/repo-hygiene.mjs';
import { readStable } from '../src/dsh/engineering/ledger.mjs';
import { workspaceIdentity } from '../src/dsh/engineering/claims.mjs';

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'tg-exception-'));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const root=join(home,'repo');
  mkdirSync(join(root,'src'),{recursive:true});
  const ledger=workspaceLedger(home,root);
  const file='src/sample.js', taskId='code',workspaceId='local';
  writeFileSync(join(root,file),'test\n');
  writeFileSync(join(root,'file.test.mjs'),'test\n');
  const agent={id:'lead',session:{id:'lead',header:{cwd:root}}};
  const lead=digest('lead').slice(0,16);
  const scope={workspaceId,taskId,lead,revision:1};
  const ctx={agents:{get:id=>id===agent.id?agent:null},approval:{request:async()=> 'allowed-once'},
    workspaceRegistry:{get:id=>id===workspaceId?{id,path:root}:null}};
  const exec={agent,callId:'call1',name:'pwsh',arguments:{command:'git commit -m "urgent"'}};
  const input={exec,cwd:root,selection:{paths:[]}};
  ledger.update(d=>{
    d.tasks=[{id:taskId,files:[file],dependsOn:[],command:'node --test file.test.mjs'}];
    d.revision=1;
    d.binding=workspaceIdentity(root,workspaceId);
    d.coordination={records:[],epoch:1,generation:2,owner:lead,principal:digest(JSON.stringify([agent.id,null]))};
  },{create:true});
  const snapshot=()=>({head:'first',items:[[file,digest('test\n')]]});
  ctx.turn=0;
  const service=createExceptions(ctx,()=>ledger,()=>true,snapshot,()=>ctx.turn);
  const arm=()=>{
    const challenge=service.preview(root,scope);
    service.arm(root,{...challenge,workspaceId,confirmed:true});
    return challenge;
  };
  return {home,root,scope,ctx,agent,input,exec,ledger,arm,service};
}

test('F05 only one pending operation can obtain native approval and a spent ledger entry',async t=>{
  const h=fixture(t);
  const first=h.arm();
  assert.throws(()=>h.service.arm(h.root,{...first,workspaceId:'local',confirmed:true}));
  assert.equal(h.service.reserve(h.input),true);
  assert.equal(h.service.reserve({...h.input,exec:{...h.exec,callId:'2'}}),false);
  await h.service.consume(h.exec);
  await assert.rejects(h.service.consume(h.exec));
  const data=h.ledger.read();
  assert.equal(data.exception.state,'spent');
  assert.equal(data.exception.turn,0);
  assert.equal(data.exceptionAudit.length,1);
  assert.equal(JSON.stringify(data.exceptionAudit).includes('git commit'),false);
  assert.deepEqual(data.accepted,{});
});

test('F05 actor, operation, generation and backend changes revoke pending privilege',async t=>{
  for (const mutation of ['actor','turn','end','operation','generation','fault','abort','disabled']) {
    const h=fixture(t);
    h.arm();
    assert.ok(h.service.reserve(h.input));
    h.ctx.approval.request=async()=>{
      if(mutation==='actor')h.agent.session.id='other';
      if(mutation==='turn')h.ctx.turn++;
      if(mutation==='end')delete h.ctx.turn;
      if(mutation==='operation')h.exec.arguments.command='git commit -m "different"';
      if(mutation==='generation')h.ledger.update(d=>d.coordination.generation++);
      if(mutation==='fault')throw Error('disconnected');
      if(mutation==='abort')h.service.dispose();
      return mutation==='disabled'?'unavailable':'allowed-once';
    };
    await assert.rejects(h.service.consume(h.exec));
    assert.notEqual(h.ledger.read().exception.state,'spent');
    assert.equal(h.service.reserve(h.input),false);
  }
});

test('F05 rejects cross-root replay, switched index or changed files, including under a real git index', t=>{
  const h=fixture(t);
  h.arm();
  assert.equal(h.service.reserve({...h.input,cwd:h.home}),false);
  writeFileSync(join(h.root,'src/sample.js'),'changed');
  assert.equal(h.service.reserve(h.input),false);
  const git=(...args)=>execFileSync('git',args,{cwd:h.root,stdio:'pipe',windowsHide:true,env:{
    ...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'test',
    GIT_AUTHOR_EMAIL:'test@example.invalid',GIT_COMMITTER_NAME:'test',GIT_COMMITTER_EMAIL:'test@example.invalid'}});
  git('init','--quiet');
  git('-c','core.hooksPath=','-c','commit.gpgsign=false','commit','--allow-empty','-m','fixture');
  git('add','src/sample.js');
  const a=staged(h.root);
  assert.deepEqual(a.items,[['src/sample.js',digest('changed')]]);
  writeFileSync(join(h.root,'src/sample.js'),'other');
  assert.deepEqual(staged(h.root),a);
  const inventory=()=>handoffInventory(h.root,new Set(['src/sample.js']),readStable);
  assert.deepEqual(inventory(),{kind:'scoped',staged:1,untracked:1,conflicts:0,changed:1,checked:1});
  git('add','src/sample.js');
  assert.notDeepEqual(staged(h.root),a);
  assert.equal(inventory().changed,0);
});

test('P7 B04 停止、沙箱失败及矛盾终态均保留未决，不能重领',async t=>{
  for(const fields of [{stopped:true},{sandbox:{denied:true}},{sandbox:{runnerFailed:true}},
    {exitCode:1},{exitCode:-1},{timedOut:true},{aborted:true},{signal:'SIGTERM'},{isError:true},{isError:undefined},
    {outer:{stopped:true}},{outer:{sandbox:{denied:true}}},{outer:{aborted:true}},{outer:{exitCode:1}},
    {cancelled:true},{ok:false},{error:'stopped'},{failed:true},{status:'cancelled'},
    {exitCode:1,isError:true,outer:{sandbox:{denied:true}}},{exitCode:1,isError:true,ok:true},
    {exitCode:1,isError:true,status:'cancelled'},{exitCode:1,isError:true,outer:{exitCode:0}},
    {exitCode:1,isError:true,failed:false},{exitCode:1,isError:true,outer:{failed:false}},
    {ok:0},{status:['success']},{outer:{isError:0}},{outer:{success:'true'}},{failed:0},
    {exitCode:1,isError:true,outer:{ok:0}},{exitCode:1,isError:true,status:['failed']},
    {sandbox:{denied:0}},{outer:{timedOut:0}},{sandbox:'denied'},{outer:{cancelled:''}}]) {
    const h=fixture(t);
    h.arm();
    assert.ok(h.service.reserve(h.input));
    await h.service.consume(h.exec);
    const {isError,outer,...changes}=fields;
    h.service.finalize(h.exec,{isError:'isError' in fields?isError:false,...outer,
      value:{kind:'foreground',aborted:false,timedOut:false,signal:null,exitCode:0,...changes}});
    assert.equal(h.ledger.read().exception.effect,'uncertain',JSON.stringify(fields));
    assert.throws(h.arm,{code:'tiangong/conflict'});
    h.service.dispose();
  }
});
