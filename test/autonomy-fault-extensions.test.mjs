import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTiangongStoreController } from '../src/dsh/config/store.mjs';
import { digest } from '../src/dsh/memory/asset-ledger.mjs';
import { createLearning } from '../src/dsh/memory/learning.mjs';
import { createMaintenance } from '../src/dsh/memory/maintenance.mjs';
import { DAY, fileIdentity, scopeLedger } from '../src/dsh/memory/maintenance-store.mjs';
import { createMemoryReview } from '../src/dsh/memory/review.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { MEMORY_ERROR_CODES as ERR } from '../src/dsh/memory/types.mjs';
import { catalog } from '../src/dsh/skills/recipes.mjs';
import { createSkillService } from '../src/dsh/skills/service.mjs';

function sandbox() {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'tg-p7-')));
  const [root,other,dshHome]=['one','two','home'].map(name=>{
    const path=join(base,name);
    mkdirSync(path);
    return path;
  });
  return {base,root,other,dshHome,cleanup:()=>rmSync(base,{recursive:true,force:true,maxRetries:3})};
}

const preference='记住，本项目使用 pnpm 管理依赖。';
async function memory(t) {
  const {base,root,other,dshHome,cleanup}=sandbox();
  const session={id:'main',header:{cwd:root,createdAt:1}},agent={id:session.id,session};
  const ctx={sessions:{get:id=>id===session.id?session:undefined},workingDirectory:{get:s=>s.header.cwd}};
  const store=createTiangongStoreController({}, {dshHome,memoryOnly:true});
  await store.ready();
  const opts={ctx,dshHome,store,defaultWorkspaceRoot:()=>session.header.cwd};
  const service=createMemoryService(opts);
  const clock={now:Date.now()+10000};
  const maintenance=createMaintenance({...opts,now:()=>clock.now,pause:async()=>clock.pause?.()});
  const review=createMemoryReview({...opts,memoryService:service,maintenance});
  let turn=0;
  const learn=createLearning(ctx,{store,dshHome,review,tracker:{getActiveTurn:()=>turn}});
  t.after(async()=>{
    try {await learn.dispose();await review.dispose();await store.dispose();}
    finally {cleanup();}
  });
  function start(content=preference,id='message-'+(turn+1)) {
    ++turn;
    learn.event(session,{type:'turn/start',data:{turn}});
    learn.event(session,{type:'user/message',data:{turn,message:{id,content,role:'user',source:{kind:'user'}}}});
    return {agent,turn};
  }
  function move(cwd) {
    session.header.cwd=cwd;
    learn.event(session,{type:'workspace-root/change',data:{cwd}});
  }
  const list=async(workspaceRoot=root)=>(await service.list({workspaceRoot,includeDisabled:true})).items;
  const ledger=()=>scopeLedger(dshHome,root,'project').read();
  const run=()=>maintenance.run(root,new AbortController().signal,()=>true);
  const view=()=>review.overview({workspaceRoot:root});
  const undo=id=>review.decide({workspaceRoot:root,id,confirmed:true,action:'undo'});
  return {base,root,other,dshHome,learn,review,start,move,list,clock,ledger,run,view,undo};
}

test('P7 换根后晚到的旧 memory_save 终态不阻断新项目补记，当前轮真实拒绝仍生效',async t=>{
  const f=await memory(t);
  const first=f.start();
  const old={agent:first.agent,name:'memory_save',callId:'old'};
  f.learn.begin(old);
  f.move(f.other);
  const second=f.start('记住，本项目使用 yarn 管理依赖。');
  f.learn.saveResult(old,'EBUSY');
  f.learn.final(old,{isError:true});
  await f.learn.end(first);
  await f.learn.end(second);
  assert.deepEqual(await f.list(),[]);
  const [item]=await f.list(f.other);
  assert.equal(item?.body,'本项目使用 yarn 管理依赖。');
  assert.equal(item.scope,'project');
  assert.match(readFileSync(item.filePath,'utf8'),/yarn/);
  f.move(f.root);
  const denied=f.start();
  f.learn.final({...old,callId:'denied'},{isError:true,error:{info:{name:'ApprovalError'}}});
  await f.learn.end(denied);
  assert.deepEqual(await f.list(),[]);
  await f.learn.end(f.start());
  assert.equal((await f.list())[0].body,'本项目使用 pnpm 管理依赖。');
});

test('P7 维护计划已生成时用户撤销补记，过期租约与原事件重投均不能恢复原文',async t=>{
  const f=await memory(t);
  await f.learn.end(f.start(preference,'first'));
  const [item]=await f.list(), [source]=(await f.view()).proposals;
  assert.equal(source.appliedHash,item.contentHash);
  assert.deepEqual([...f.review.approvedForDelivery(f.root,[item])],[item.key]);
  f.clock.now+=31*DAY;
  let pauses=0;
  f.clock.pause=async()=>{if (++pauses===2) await f.undo(source.id);};
  await assert.rejects(f.run(),{code:ERR.CONFLICT});
  const interrupted=f.ledger();
  assert.equal(interrupted.rows.length,0);
  assert.equal((await f.view()).proposals[0].status,'undone');
  assert.equal(existsSync(item.filePath),false);
  f.clock.pause=null;
  f.clock.now=interrupted.job.until;
  await f.learn.end(f.start(preference,'first'));
  await f.run();
  assert.deepEqual(await f.list(),[]);
  assert.equal(f.ledger().job,null);
  assert.deepEqual(f.ledger().rows,[]);
  await assert.rejects(f.undo(source.id),{code:ERR.CONFLICT});
});

test('P7 维护提交前原路径被替换为新项目，旧租约不能发布，新补记只在新根生效',async t=>{
  const f=await memory(t);
  await f.learn.end(f.start());
  const [original]=await f.list();
  const bytes=readFileSync(original.filePath);
  const old=scopeLedger(f.dshHome,f.root,'project');
  f.clock.now+=31*DAY;
  let pauses=0,lease;
  const retired=join(f.base,'retired');
  f.clock.pause=()=>{
    if (++pauses!==2) return;
    lease=old.read();
    renameSync(f.root,retired);
    mkdirSync(f.root);
  };
  await assert.rejects(f.run(),{code:ERR.CONFLICT});
  assert.equal(lease.job.attempt,1);
  assert.deepEqual(old.read(),lease);
  assert.equal(f.ledger().job,null);
  assert.deepEqual(await f.list(),[]);
  f.clock.pause=null;
  await f.learn.end(f.start('记住，本项目使用 vitest 运行测试。'));
  const [current]=await f.list();
  assert.equal(current.body,'本项目使用 vitest 运行测试。');
  f.clock.now+=31*DAY;
  await f.run();
  assert.deepEqual(f.ledger().rows.map(row=>row.ref),[digest(current.key)]);
  assert.deepEqual(old.read(),lease);
  const [retained]=await f.list(retired);
  assert.deepEqual(readFileSync(retained.filePath),bytes);
});

test('P7 维护扫描后进程退出，同字节换件不能沿用旧授权，恢复只调整未替换的补记',async t=>{
  const f=await memory(t);
  await f.learn.end(f.start());
  await f.learn.end(f.start('记住，本项目使用 Prettier 统一格式化。'));
  const items=await f.list();
  assert.equal(items.length,2);
  const replaced=items.find(i=>i.body.includes('pnpm')), kept=items.find(i=>i.body.includes('Prettier'));
  const original=readFileSync(replaced.filePath), identity=fileIdentity(replaced);
  const preserved=readFileSync(kept.filePath);
  const source=(await f.view()).proposals.find(p=>p.key===replaced.key);
  assert.equal(f.review.approvedForDelivery(f.root,items).size,2);
  f.clock.now+=31*DAY;
  const script=[
    "import { createMaintenance } from './src/dsh/memory/maintenance.mjs';",
    "const [root,dshHome,at]=process.argv.slice(1);",
    "let visits=0;",
    "const m=createMaintenance({store:{},dshHome,now:()=>Number(at),pause:()=>{if (++visits===2) process.exit(73)}});",
    "await m.run(root,new AbortController().signal,()=>true);",
  ].join('\n');
  const exit=spawnSync(process.execPath,['--input-type=module','-e',script,f.root,f.dshHome,String(f.clock.now)],{
    cwd:new URL('../',import.meta.url),windowsHide:true,timeout:10000,encoding:'utf8',
    env:{...process.env,HOME:f.base,USERPROFILE:f.base,DSH_HOME:f.dshHome},
  });
  assert.equal(exit.status,73,exit.stderr);
  const interrupted=f.ledger();
  assert.equal(interrupted.job.attempt,1);
  assert.deepEqual(interrupted.rows,[]);
  renameSync(replaced.filePath,join(f.base,'original.md'));
  writeFileSync(replaced.filePath,original,{flag:'wx'});
  assert.notEqual(fileIdentity(replaced),identity);
  assert.deepEqual([...f.review.approvedForDelivery(f.root,await f.list())],[kept.key]);
  await assert.rejects(f.undo(source.id),{code:ERR.CONFLICT});
  await f.run();
  assert.deepEqual(f.ledger(),interrupted);
  f.clock.now=interrupted.job.until;
  await f.run();
  await f.run();
  const final=f.ledger();
  assert.equal(final.job,null);
  assert.deepEqual(final.rows.map(r=>[r.ref,r.current,r.job]),[[digest(kept.key),'demand',interrupted.job.id]]);
  assert.deepEqual(readFileSync(replaced.filePath),original);
  assert.deepEqual(readFileSync(kept.filePath),preserved);
});

const query='核验 Node.js 文件测试结果';
const skillName='tiangong-check-node-file';

// 两个独立服务实例各自串行处理请求，只共享隔离配置中的真实授权文件。
// 仅模拟 DSH 的会话作用域、目录查询和同名注册行为。
function skills(t) {
  const {root,other,dshHome,cleanup}=sandbox();
  const services=new Set(),listeners=new Set();
  t.after(async()=>{
    try {
      for (const service of services) await service.dispose();
      assert.equal(listeners.size,0);
    } finally {cleanup();}
  });
  function project(workspaceRoot,workspaceId) {
    const scope={workspaceRoot,workspaceId};
    let agent,serial=0;
    const ctx={
      agents:{list:()=>[agent],get:id=>agent.id===id?agent:undefined},
      workspaceRegistry:{get:id=>id===workspaceId?{id,path:workspaceRoot}:undefined},
      on(name,fn){assert.equal(name,'session/event');listeners.add(fn);return ()=>listeners.delete(fn);},
    };
    const open=()=>{
      const service=createSkillService({ctx,dshHome});
      services.add(service);
      return service;
    };
    let service=open();
    function rotate() {
      if (agent) service.suspend(agent);
      const id=workspaceId+'-'+(++serial), registry=new Map();
      const local={registry,id,status:'idle',session:{id,header:{cwd:workspaceRoot}}};
      local.ctx={skills:{
        get:async(name,options)=>options.scope===local?registry.get(name):undefined,
        snapshot:async()=>({complete:true}),
        register(item){
          if (registry.has(item.name)) return ()=>{};
          registry.set(item.name,item);
          return ()=>{if (registry.get(item.name)===item) registry.delete(item.name);};
        },
      }};
      local.scope={ctx:local.ctx};
      agent=local;
    }
    rotate();
    const args=()=>({...scope,session:agent.session,check:()=>true});
    const view=()=>service.overview(scope);
    async function manage(action,id,prior) {
      const data=prior??await view();
      return service.manage({...scope,action,id,confirmed:true,version:data.automation.version,selectedKey:data.target});
    }
    const idle=()=>service.reconcile(args());
    const hint=(messageId,accept)=>service.hint({...args(),messageId,query,accept});
    const step=messageId=>service.observe({...args(),messageId,command:'node --test sample.test.mjs',
      attempts:1,outcome:'success',sourceEventRef:digest([agent.id,messageId]),runRef:digest(agent.id),
      taskRef:digest([workspaceId,messageId]),textDigest:digest(query)});
    async function stable() {
      await step('one');rotate();await step('two');await idle();
      assert.match(await hint('three'),/单文件/);
      await step('three');
      const [v]=(await view()).versions;
      assert.equal(v.auto.stage,'stable');
      assert.equal(agent.registry.get(skillName).metadata.version,v.id);
      return v;
    }
    async function restart() {
      await service.dispose();
      services.delete(service);
      service=open();
    }
    return {view,manage,idle,hint,step,stable,rotate,restart,scope,refresh:()=>service.refresh(),
      get agent(){return agent;},get service(){return service;}};
  }
  const owner=project(root,'owner'),receiver=project(other,'receiver');
  const grants=()=>catalog(dshHome).read().rows;
  return {owner,receiver,grants};
}

for (const phase of ['采纳','提醒','技能概览','目录刷新']) {
  test('P7 另一服务实例在'+phase+'回读期间撤回共享，旧批准失效且必须重新采纳',async t=>{
    const {owner,receiver,grants}=skills(t);
    const source=await owner.stable();
    await owner.manage('promote',source.id);
    const original=await receiver.view();
    const [grant]=original.automation.shared;
    assert.deepEqual(grants().map(row=>row.id),[grant.id]);
    const {registry,ctx}=receiver.agent;
    if (phase!=='采纳') {
      await receiver.manage('adopt',grant.id,original);
      await receiver.refresh();
      const [trial]=(await receiver.view()).versions;
      assert.equal(trial.status,'active');
      assert.equal(trial.auto.stage,'trial');
      assert.equal(registry.size,1);
      assert.match(await receiver.hint('control'),/单文件/);
    }
    let injected=0;
    const snapshot=ctx.skills.snapshot;
    ctx.skills.snapshot=async()=>{
      ctx.skills.snapshot=snapshot;
      assert.equal(registry.get(skillName).content,source.body);
      await owner.manage('revoke',grant.id);
      ++injected;
      return {complete:true};
    };
    if (phase==='采纳') {
      await assert.rejects(receiver.manage('adopt',grant.id,original),{code:ERR.CONFLICT});
    } else if (phase==='提醒') {
      let accepted=0;
      assert.equal(await receiver.hint('withdrawn',()=>{++accepted;return true;}),'');
      assert.equal(accepted,0);
      assert.equal(registry.size,0);
      await receiver.step('withdrawn');
    } else if (phase==='技能概览') {
      const data=await receiver.view();
      assert.deepEqual(data.automation.shared,[]);
      assert.equal(data.versions[0].status,'inactive');
      assert.equal(data.versions[0].mountedIn,null);
      assert.equal(data.versions[0].auto.promotable,false);
    } else {
      await receiver.refresh();
    }
    assert.equal(injected,1);
    assert.deepEqual(grants(),[]);
    assert.equal(registry.size,0);
    assert.equal(owner.agent.registry.get(skillName).metadata.version,source.id);
    await receiver.restart();
    await receiver.idle();
    const recovered=await receiver.view();
    assert.deepEqual(recovered.automation.shared,[]);
    if (phase==='采纳') assert.deepEqual(recovered.versions,[]);
    assert.equal(recovered.versions.some(v=>v.status==='active'||v.auto?.successes>0),false);
    assert.equal(registry.size,0);
    await assert.rejects(receiver.manage('adopt',grant.id,original),{code:ERR.CONFLICT});
    await owner.manage('promote',source.id);
    const [fresh]=grants();
    assert.notEqual(fresh.id,grant.id);
    await receiver.idle();
    assert.equal(registry.size,0);
    await receiver.manage('adopt',fresh.id);
    const [active]=(await receiver.view()).versions;
    assert.equal(active.auto.stage,'trial');
    assert.equal(active.auto.promotable,false);
    assert.equal(registry.get(skillName).metadata.version,active.id);
    assert.match(await receiver.hint('new'),/单文件/);
  });
}

test('P7 人工同名改稿阻止退化回滚，重启保留改稿，移走后只重验上个稳定版本',async t=>{
  const {owner}=skills(t);
  const stable=await owner.stable();
  owner.rotate();
  await owner.idle();
  assert.match(await owner.hint('four'),/单文件/);
  await owner.step('four');
  await owner.idle();
  const before=await owner.view(), [trial]=before.versions;
  const {registry}=owner.agent;
  assert.equal(trial.rollbackId,stable.id);
  assert.equal(trial.auto.stage,'trial');
  assert.equal(registry.get(skillName).metadata.version,trial.id);
  const local={name:skillName,content:'人工改稿，保留项目特有检查项。'};
  registry.set(skillName,local);
  await assert.rejects(owner.manage('degrade',trial.id,before),{code:ERR.CONFLICT});
  assert.equal(registry.get(skillName),local);
  assert.equal(await owner.hint('blocked'),'');
  await owner.restart();
  await assert.rejects(owner.idle(),{code:ERR.CONFLICT});
  const blocked=await owner.view();
  assert.equal(blocked.versions.some(v=>v.status==='active'),false);
  assert.equal(blocked.versions.find(v=>v.id===trial.id).auto.stage,'failed');
  assert.equal(registry.get(skillName),local);
  registry.delete(skillName);
  await owner.idle();
  const active=(await owner.view()).versions.filter(v=>v.status==='active');
  assert.deepEqual(active.map(v=>v.id),[stable.id]);
  assert.equal(registry.get(skillName).metadata.version,stable.id);
  assert.equal(registry.get(skillName).content,stable.body);
});

test('P7 回滚挂载中失去旧版工具权限，恢复已发布的用户改稿且不保留旧版注册',async t=>{
  const {owner}=skills(t);
  const {scope,agent,service}=owner;
  const {registry,ctx}=agent;
  const name='tiangong-manual';
  let allowed=true;
  ctx.tools={get:(tool,target)=>allowed && tool==='read' && target===agent?{name:tool}:undefined};
  const draft=async(body,extra)=>(await service.draft({...scope,name:'manual',license:'MIT',body,...extra})).version;
  const decide=(id,action)=>service.decide({...scope,id,action,confirmed:true,confirmPermissions:true});
  const base=await draft('查阅检查记录。',{tools:['read']});
  await decide(base.id,'publish');
  const local=await draft('只复核已提供的记录。',{mode:'local',baseId:base.id,tools:[]});
  await decide(local.id,'publish');
  const registered=registry.get(name);
  assert.equal(registered.content,local.body);
  const snapshot=ctx.skills.snapshot;
  ctx.skills.snapshot=async()=>{
    if (registry.get(name)?.metadata.version===base.id) {
      allowed=false;
      ctx.skills.snapshot=snapshot;
    }
    return {complete:true};
  };
  await assert.rejects(decide(local.id,'rollback'),{code:ERR.CONFLICT});
  assert.equal(allowed,false);
  assert.equal(registry.size,1);
  assert.equal(registry.get(name).content,local.body);
  assert.equal(registry.get(name).metadata.version,local.id);
  assert.notEqual(registry.get(name).metadata.registration,registered.metadata.registration);
  const current=await owner.view();
  assert.equal(current.interrupted,false);
  assert.deepEqual(current.versions.filter(v=>v.status==='active').map(v=>[v.id,v.tools]),[[local.id,[]]]);
  await assert.rejects(decide(local.id,'rollback'),{code:ERR.CONFLICT});
  allowed=true;
  await decide(local.id,'rollback');
  assert.equal(registry.get(name).metadata.version,base.id);
  assert.equal((await owner.view()).versions.find(v=>v.id===local.id).body,local.body);
});

test('P7 换根前被拒的保存工具终态不能跨回合阻止补记',async t=>{
  const {installEvidence}=await import('../src/dsh/engineering/observers.mjs');
  const f=await memory(t);
  const hooks=new Map();
  const cleanup=installEvidence({on:(name,fn)=>{hooks.set(name,fn);return ()=>hooks.delete(name);}},
    {learning:f.learn,coordination:{prepare:(_exec,next)=>next()}});
  t.after(cleanup);
  const old={agent:f.start().agent,name:'memory_save',callId:'late'};
  assert.equal(await hooks.get('tools/pre-execute')(old,()=>false),false);
  f.move(f.other);
  const now=f.start('记住，本项目使用 yarn 管理依赖。');
  f.learn.final(old,{isError:true,error:{info:{name:'ApprovalError'}}});
  await f.learn.end(now);
  assert.equal((await f.list(f.other))[0]?.body,'本项目使用 yarn 管理依赖。');
  assert.deepEqual(await f.list(),[]);
});

test('P7 手动技能失去工具权限时概览及刷新撤销挂载',async t=>{
  for (const method of ['view','refresh']) {
    const {owner}=skills(t);
    const {scope,agent,service}=owner;
    let allowed=true;
    agent.ctx.tools={get:(tool,target)=>allowed && tool==='read' && target===agent?{name:tool}:undefined};
    const {version}=await service.draft({...scope,name:'manual',license:'MIT',body:'查阅检查记录。',tools:['read']});
    await service.decide({...scope,id:version.id,action:'publish',confirmed:true,confirmPermissions:true});
    assert.equal(agent.registry.size,1);
    assert.equal((await owner.view()).versions[0].status,'active');
    allowed=false;
    await owner[method]();
    assert.equal(agent.registry.size,0);
    assert.equal((await owner.view()).versions[0].status,'inactive');
  }
});
