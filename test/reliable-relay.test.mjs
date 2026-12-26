import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCoordination } from '../src/dsh/engineering/coordination.mjs';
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
  for(const area of ['engineering','memory','skills','guards','client','host','rpc'])
    assert.ok(needsLive({files:['src/dsh/'+area+'/target.mjs']}));
  assert.equal(needsLive({files:['src/plain.js']}),false);
});
