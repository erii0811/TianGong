import assert from 'node:assert/strict';
import { writeFileSync,mkdirSync,mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCoordination } from '../src/dsh/engineering/coordination.mjs';
import { installEvidence } from '../src/dsh/engineering/observers.mjs';
import { createLearning } from '../src/dsh/memory/learning.mjs';
import { knowledgeTool } from '../src/dsh/knowledge/tool.mjs';
import { createEngineeringService } from '../src/dsh/engineering/service.mjs';
import { digest,workspaceLedger } from '../src/dsh/engineering/ledger.mjs';
import { needsLive } from '../src/dsh/engineering/claims.mjs';
import { entity,initial,freeze,seal } from '../src/dsh/engineering/orchestration.mjs';

function system(t) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'tg-handoff-')));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const root=join(home,'project');
  mkdirSync(root);
  const disk=workspaceLedger(home,root);
  disk.update(data=>{
    data.coordination=initial();
    data.binding=entity(root,'ws');
  },{create:true});
  const agent=id=>({id,status:'idle',session:{id,header:{cwd:root,createdAt:19}},
    model:{current:()=>({model:'offline',provider:'fixture',reasoningEffort:'low'})}});
  const original=agent('original'), registry=new Map([[original.id,original]]);
  const team=new Set([original]);
  const waiting=Promise.withResolvers();
  const ctx={
    on(){return ()=>{};},tools:{get:()=>undefined},agentPresets:{mount(){}},
    jobs:{list:()=>[]},agentTeams:{listTasks:()=>[],isEnabled:a=>team.has(a),setEnabled:a=>team.add(a)},
    sessionPersistence:{stat:id=>registry.get(id)?.session,flush(){}},
    subagents:{capacityOf:()=>({running:0,limit:2}),rootOf:a=>a},
    agents:{list:()=>[...registry.values()],get:id=>registry.get(id),resume:()=>assert.fail(),
      async create(options) {
        const next=agent(options.sessionId);
        next.ctx={tools:{restrict:({allow})=>assert.deepEqual(allow,[])}};
        const {commit}=await options.setup(next.ctx,next);
        commit();
        registry.set(next.id,next);
        waiting.resolve(next);
        return {agent:next,dispose(){registry.delete(next.id);}};
      }},
  };
  const service=createCoordination(ctx,{ledgerFor:()=>disk,durable:()=>true,writable:()=>true});
  t.after(()=>service.dispose());
  const state=()=>disk.read().coordination;
  const send=(action,params={})=>{
    const s=state();
    return service.coordinate(root,disk,{action,confirmed:true,revision:0,workspaceId:'ws',lead:digest(original.id).slice(0,16),
      epoch:s.epoch,generation:s.generation,requestId:action+'-'+s.epoch,checkpoint:s.checkpoint?.id,enableTeam:true,...params});
  };
  return {service,ctx,disk,root,home,send,state,original,waiting,registry};
}
const conflict={code:'tiangong/conflict'};

test('P6 三项技能只读、无隐含授权，独立开关，原会话换代后旧回合失效',async t=>{
  const {ctx,disk,original,root,home,service,send}=system(t);
  const officialSkills={pause:true,resume:true,handoff:true};
  const store={ready:async()=>{},getSettingsSnapshot:()=>({officialSkills})};
  const instance=knowledgeTool(ctx,{store,engineering:service,dshHome:join(home,'profile')});
  t.after(()=>instance.dispose());
  const call=(action,extra={})=>instance.tool.execute({action,...extra},{agent:original});
  const before=disk.read();
  for(const action of Object.keys(officialSkills)) {
    const report=await call(action);
    assert.deepEqual(JSON.parse(JSON.stringify(report)),report);
    assert.equal(report.summary.executed,false);
    assert.equal(report.summary.confirmationRequired,true);
    assert.equal(report.summary.action,action);
    assert.ok(!JSON.stringify(report).includes(root) && !JSON.stringify(report).includes(original.id));
    for (const param of [{confirmed:true},{lead:'selected'},{enableTeam:true},{target:'new'}])
      await assert.rejects(call(action,param));
    officialSkills[action]=false;
    await assert.rejects(call(action));
    officialSkills[action]=true;
  }
  assert.deepEqual(disk.read(),before);
  const current=service.fence(original.session,root);
  assert.equal(current(),true);
  await send('freeze');
  assert.equal(current(),false);
  const ready=await call('handoff');
  assert.equal(ready.summary.canTransfer,true);
  assert.equal(ready.summary.next,'transfer');
  assert.equal((await call('resume')).summary.next,'restore');
  ctx.jobs.list=()=>[{id:'job',owner:original.id,status:'stopping'}];
  assert.equal((await call('resume')).summary.canRestore,false);
  ctx.jobs.list=()=>[];
  await send('restore');
  assert.equal(current(),false);
  assert.equal(service.fence(original.session,root)(),true);
  await send('freeze');
  await send('transfer');
  await assert.rejects(call('pause'));
});

test('P6 已恢复并返回的任务不再被其历史暂停记录阻断接管',async t=>{
  const {disk,send,state}=system(t);
  disk.update(d=>{d.coordination.records=[{id:'one',child:'a',end:'paused'}];});
  const paused=await send('freeze');
  assert.ok(paused.orchestration.control.blockers.includes('pausedTasks'));
  await assert.rejects(send('transfer'),conflict);
  await send('restore');
  disk.update(d=>{d.coordination.records.unshift({id:'one',child:'b',end:'returned'});});
  const next=await send('freeze');
  assert.ok(next.orchestration.transfer.enabled);
  await send('transfer');
  assert.equal(state().transfer.state,'committed');
});

test('P6 原生创建期间重绑工作区，禁止提交新主，旧主保持冻结',async t=>{
  const {ctx,send,state,root,home}=system(t);
  let path=root;
  ctx.workspaceRegistry={get:id=>({id,path})};
  const create=ctx.agents.create;
  ctx.agents.create=async options=>{const h=await create(options);path=home;return h;};
  await send('freeze');
  await assert.rejects(send('transfer'));
  assert.equal(state().generation,1);
  assert.equal(state().phase,'transferring');
  assert.notEqual(state().transfer.state,'committed');
});

test('P6 恢复必须等作业清空、主会话空闲并使用原断点',async t=>{
  const {ctx,original,send,state}=system(t);
  ctx.jobs.list=()=>[{owner:original.id,id:'job',status:'running'}];
  await send('freeze');
  assert.equal(state().phase,'paused');
  await assert.rejects(send('restore'),conflict);
  ctx.jobs.list=()=>[];
  original.status='running';
  await assert.rejects(send('restore'),conflict);
  original.status='idle';
  await assert.rejects(send('restore',{checkpoint:'stale'}),conflict);
  await send('restore');
  assert.equal(state().phase,'running');
});

test('P6 已交接的原主会话不可通过自动学习或延迟测试回执写入',async t=>{
  const {ctx,disk,original,root,home,service,send}=system(t);
  const hooks=new Map(),command='node --test job-inventory.mjs';
  writeFileSync(join(root,'job-inventory.mjs'),'// test');
  disk.update(d=>{d.tasks=[{id:'one',title:'inventory',files:['job-inventory.mjs'],dependsOn:[],acceptance:'ok',command}];});
  t.after(installEvidence({...ctx,on:(key,fn)=>{hooks.set(key,fn);return ()=>hooks.delete(key);}},
    {ledgerFor:()=>disk,coordination:service,writable:()=>true}));
  const exec={agent:original,name:'pwsh',callId:'late',arguments:{command}};
  const output={isError:false,value:{kind:'foreground',exitCode:0,aborted:false,timedOut:false,cwd:root,
    stdout:{truncated:false,text:'ok 1 - item\n# tests 1\n# pass 1\n# fail 0\n'},stderr:{truncated:false,text:''}}};
  await hooks.get('tools/pre-execute')(exec,()=>{});
  await hooks.get('tools/execute')(exec,()=>output);
  assert.ok(disk.read().runs[0].startedAt);
  await send('freeze');
  await send('transfer');
  hooks.get('tools/result')(exec,output);
  assert.equal(disk.read().runs[0].actor,undefined);
  let saves=0;
  const learning=createLearning(ctx,{dshHome:home,store:{getSettingsSnapshot:()=>({memory:{enabled:true}})},
    tracker:{getActiveTurn:()=>1},review:{remember(){saves++;return 'saved';}},
    fence:(...args)=>service.fence(...args)});
  t.after(()=>learning.dispose());
  learning.event(original.session,{type:'turn/start',data:{turn:1}});
  learning.event(original.session,{type:'user/message',data:{turn:1,message:{
    id:'old',role:'user',source:{kind:'user'},content:'请记住本项目使用pnpm'}}});
  await learning.end({agent:original,turn:1});
  assert.equal(saves,0);
});

test('P6 已退休的子会话切换目录、缺少 agent 的旧主调用均拒绝',async t=>{
  const {ctx,home,service,disk,original,send}=system(t);
  await send('freeze');
  await send('transfer');
  disk.update(d=>{d.coordination.retired=['retired'];});
  ctx.workingDirectory={get:()=>home};
  const session={id:'retired',header:{...original.session.header,origin:'subagent'}};
  for(const exec of [{agent:{id:session.id,session}},{session:original.session},{sessionId:original.id}])
    await assert.rejects(service.execute({...exec,name:'edit'},()=>1),conflict);
});

test('P6 种子会话或带父会话标识的根不能认领控制权',async t=>{
  const {original,send}=system(t);
  original.session.header.isSeeded=true;
  await assert.rejects(send('freeze'),{code:'tiangong/host-unavailable'});
  delete original.session.header.isSeeded;
  original.session.header.parentSessionId='elsewhere';
  await assert.rejects(send('freeze'),{code:'tiangong/host-unavailable'});
  delete original.session.header.parentSessionId;
  delete original.session.header.createdAt;
  await assert.rejects(send('freeze'),{code:'tiangong/host-unavailable'});
});

for (const kind of ['running','stopping','failed-query','unknown']) test('F13 接力前作业盘点阻断 '+kind,async t=>{
  const {ctx,send,registry,state,original}=system(t);
  await send('freeze');
  ctx.jobs.list=()=>{
    if(kind==='failed-query') throw Error('unavailable');
    return [{id:'job',owner:original.id,status:kind}];
  };
  await assert.rejects(send('transfer'),conflict);
  assert.equal(registry.size,1);
  assert.equal(state().phase,'paused');
});

test('F12 原根等待审批时发生冻结和恢复，旧调用不能借用新代',async t=>{
  const {service,send,original,state}=system(t);
  await send('freeze');
  await send('restore');
  const old={agent:original,name:'edit',callId:'old',arguments:{}};
  await service.prepare(old,()=>{});
  await send('freeze');
  await send('restore');
  await assert.rejects(service.execute(old,()=>assert.fail()),conflict);
  const fresh={...old,callId:'new'};
  await service.prepare(fresh,()=>{});
  assert.equal(await service.execute(fresh,()=>17),17);
  assert.deepEqual(state().rootLeases,[]);
});

test('F13 已发创建未见确认的收工不允许封存为已完成',t=>{
  const {disk,root}=system(t);
  for (const state of ['issued','awaitingAck','acknowledged']) {
    const data=disk.read(), s=data.coordination;
    s.phase='transferring';
    s.transfer={state,id:'pending'};
    freeze(s,root,'original','finish');
    seal(data,root,s.freezeId,{native:'board',route:'route',jobs:[]});
    assert.equal(s.phase,'pending');
    assert.deepEqual(s.report.unknown,['pending']);
    assert.equal(s.report.inventoryComplete,false);
  }
});

test('F13 目标创建后持久化不返回，卸载取消等待并释放受限句柄',{timeout:2500},async t=>{
  const {ctx,send,service,registry,state}=system(t);
  const started=Promise.withResolvers();
  ctx.sessionPersistence.flush=()=>{started.resolve();return new Promise(()=>{});};
  await send('freeze');
  const rejected=assert.rejects(send('transfer'));
  await started.promise;
  await service.dispose();
  await rejected;
  assert.equal(registry.size,1);
  assert.equal(state().phase,'transferring');
});

test('F13 创建期间收工，迟到句柄清理，不能换代',{timeout:2500},async t=>{
  const {ctx,send,waiting,state,registry}=system(t);
  const create=ctx.agents.create,wait=Promise.withResolvers();
  ctx.agents.create=async options=>{const h=await create(options);await wait.promise;return h;};
  await send('freeze');
  const rejected=assert.rejects(send('transfer'));
  await waiting.promise;
  const result=await send('finish');
  assert.equal(result.orchestration.phase,'pending');
  wait.resolve();
  await rejected;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(registry.size,1);
  assert.equal(state().generation,1);
  assert.equal(state().transfer.state,'cancelled');
  assert.ok(state().transfer.retiredAt);
  assert.equal((await send('finish')).orchestration.phase,'closed');
});

test('F05 原生执行端安装失败时不得提供审批预检或激活入口',async t=>{
  const {ctx,root,home}=system(t);
  ctx.on=name=>{if (name==='tools/result') throw Error('unsupported');return ()=>{};};
  const service=createEngineeringService(ctx,{dshHome:home,defaultWorkspaceRoot:root,store:{backend:'json-file'}});
  t.after(()=>service.dispose());
  assert.deepEqual(service.reviewPolicy({}),{approved:false});
  for(const method of ['previewException','armException']) await assert.rejects(service[method]({}),{code:'tiangong/host-unavailable'});
  assert.ok(needsLive({files:['locale/zh-CN.json']}));
  for(const area of ['engineering','memory','skills','guards','client','host','rpc','knowledge'])
    assert.ok(needsLive({files:['src/dsh/'+area+'/target.mjs']}));
  assert.equal(needsLive({files:['src/plain.js']}),false);
});
