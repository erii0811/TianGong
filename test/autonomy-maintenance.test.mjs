import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createTiangongStoreController } from '../src/dsh/config/store.mjs';
import { createMaintenance } from '../src/dsh/memory/maintenance.mjs';
import { DAY, scopeLedger } from '../src/dsh/memory/maintenance-store.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { createMemoryReview, sourceRoot } from '../src/dsh/memory/review.mjs';
import { installIdleMaintenance } from '../src/dsh/memory/idle.mjs';
import { explicitIntent } from '../src/dsh/memory/intent.mjs';
import { digest } from '../src/dsh/memory/asset-ledger.mjs';
import { buildSessionMemoryIndexText } from '../src/dsh/memory/injection.mjs';

const preference='记住，本项目使用 pnpm 管理依赖。';
async function fixture(t) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'tg-p4-')));
  const [root,other,home]=['work','else','profile'].map(name=>{
    const dir=join(base,name);mkdirSync(dir);return dir;
  });
  const store=createTiangongStoreController({}, {dshHome:home,memoryOnly:true});
  await store.ready();
  const config={base,root,other,home,store,now:Date.now()+10000};
  const binding={workspaceRoot:root};
  const opts={store,dshHome:home,defaultWorkspaceRoot:root};
  const service=createMemoryService(opts);
  const maintenance=createMaintenance({...opts,now:()=>config.now,pause:async()=>config.pause?.()});
  const review=createMemoryReview({...opts,memoryService:service,maintenance});
  t.after(async()=>{await review.dispose();await store.dispose();rmSync(base,{recursive:true,force:true})});
  const list=async()=> (await service.list({...binding,includeDisabled:true})).items;
  async function auto(input=preference) {
    const intent=explicitIntent(input);
    assert.equal(await review.remember({...binding,...intent,identity:sourceRoot(binding),check:()=>true,
      source:'用户偏好 · '+digest(input)}),'saved');
    return (await list()).find(i=>i.body===intent.body);
  }
  const manual=(title,body,scope='project')=>service.save({...binding,scope,memoryType:'lesson',title,body}).then(x=>x.item);
  const view=async()=> (await review.overview(binding)).maintenance;
  const adjust=(action,version,id,confirmed=true)=>review.maintain({...binding,action,version,id,confirmed});
  const run=(signal=new AbortController().signal)=>maintenance.run(root,signal,()=>true);
  return Object.assign(config,{opts,binding,review,maintenance,list,service,auto,manual,view,adjust,run,
    ledger:(scope='project')=>scopeLedger(home,root,scope).read(),
    index:()=>buildSessionMemoryIndexText({...opts,...binding})});
}

test('P4 未满30天不调整，满30天按需，再满30天归档，两次撤销完整恢复且不重做',async t=>{
  const f=await fixture(t),item=await f.auto();
  const original=readFileSync(item.filePath);
  f.now+=29*DAY;
  await f.run();
  assert.equal((await f.view()).adjustments.length,0);
  const prior=f.ledger();
  f.now+=DAY-1;
  await f.run();
  assert.deepEqual(f.ledger(),prior);
  f.now++;
  await f.run();
  const first=await f.view();
  assert.equal(first.stats.onDemand,1);
  assert.doesNotMatch(f.index(),/pnpm/);
  assert.equal((await f.service.search({...f.binding,query:'pnpm'})).items.length,1);
  assert.equal((await f.service.listActiveForDelivery(f.binding)).length,0);
  f.now+=29*DAY;await f.run();
  assert.equal((await f.view()).stats.archived,0);
  f.now+=DAY;await f.run();
  const archived=await f.view();
  assert.equal(archived.stats.archived,1);
  assert.equal((await f.service.search({...f.binding,query:'pnpm'})).items.length,0);
  assert.equal((await f.service.get({...f.binding,key:item.key})).item.contentHash,item.contentHash);
  const current=archived.adjustments.find(r=>r.canUndo);
  await assert.rejects(f.adjust('undo',first.version,current.id));
  await assert.rejects(f.adjust('undo',archived.version,current.id,false));
  await f.adjust('undo',archived.version,current.id);
  const restored=await f.view();
  assert.equal(restored.stats.onDemand,1);
  await f.adjust('undo',restored.version,first.adjustments[0].id);
  f.now+=60*DAY;await f.run();
  assert.match(f.index(),/pnpm/);
  assert.deepEqual(readFileSync(item.filePath),original);
  assert.equal((await f.view()).adjustments.length,0);
});

test('P4 人工、明确批准、置顶、外观伪装的来源和近期命中受保护',async t=>{
  const f=await fixture(t);
  const pinned=await f.auto();
  await f.service.pin({...f.binding,key:pinned.key});
  const hit=await f.auto('记住，本项目使用 Prettier 统一格式化。');
  await f.manual('手工规则','本项目使用 vitest。');
  const {proposal}=await f.review.propose({...f.binding,kind:'experience',scope:'project',title:'项目约定 · 提交说明',
    body:'用中文写本项目的提交说明。',source:'手工复核',reason:'用户确认'});
  await f.review.decide({...f.binding,id:proposal.id,action:'approve',confirmed:true});
  await f.service.save({...f.binding,scope:'project',title:'项目约定 · 回复语言',memoryType:'lesson',body:'本项目使用中文回答。',
    description:'用户偏好 · '+digest('forged')});
  f.now+=90*DAY;
  await f.service.recordHits([hit.key],{...f.binding,nowMs:f.now-DAY});
  await f.run();
  assert.equal((await f.view()).adjustments.length,0);
  assert.equal((await f.list()).length,5);
});

test('P4 同范围相同正文只折叠自动副本，主项失效立即恢复，两个原件不改写',async t=>{
  const f=await fixture(t),auto=await f.auto();
  const kept=await f.manual('人工来源',auto.body);
  const original=readFileSync(auto.filePath);
  await f.run();
  const state=await f.view();
  assert.equal(state.stats.duplicate,1);
  assert.equal(state.adjustments[0].reason,'duplicate');
  assert.equal(state.adjustments[0].title,auto.title);
  assert.equal((await f.list()).length,2);
  assert.equal((await f.service.search({...f.binding,query:'pnpm'})).items.length,1);
  assert.deepEqual(readFileSync(auto.filePath),original);
  await f.service.update({...f.binding,key:kept.key,expectedHash:kept.contentHash,patch:{body:'其他内容'}});
  assert.match(f.index(),/pnpm/);
  assert.equal((await f.view()).adjustments[0].canUndo,false);
  await assert.rejects(f.adjust('undo',state.version,state.adjustments[0].id));
});

test('P4 冲突只提示，项目与全局正文相同不跨范围合并',async t=>{
  const f=await fixture(t);
  const item=await f.auto();
  await f.manual('global copy',item.body,'global');
  await f.manual('手工约定','本项目使用 yarn 管理依赖。');
  f.now+=31*DAY;await f.run();
  const state=await f.view();
  assert.equal(state.stats.conflict,2);
  assert.equal(state.stats.duplicate,0);
  assert.equal(state.adjustments.length,0);
  assert.equal((await f.list()).length,3);
});

test('P4 相同字节重新保存、人工修改、置顶和使用均使旧降权失效，过期撤销拒绝',async t=>{
  for (const action of ['edit','resave','pin','get']) {
    const f=await fixture(t),item=await f.auto();
    f.now+=31*DAY;await f.run();
    const state=await f.view(),row=state.adjustments[0];
    if (action==='edit') await f.service.update({...f.binding,key:item.key,expectedHash:item.contentHash,patch:{body:'编辑后内容'}});
    if (action==='resave') writeFileSync(item.filePath,readFileSync(item.filePath));
    if (action==='pin') await f.service.pin({...f.binding,key:item.key});
    if (action==='get') await f.service.recordHits([item.key],{...f.binding,nowMs:f.now+1});
    assert.equal((await f.view()).stats.onDemand,0,action);
    await assert.rejects(f.adjust('undo',state.version,row.id));
    assert.equal((await f.service.listActiveForDelivery(f.binding)).length,1);
  }
});

test('P4 关闭后不落后台写，手动撤销可以在关闭时恢复；旧开关不能重复提交',async t=>{
  const f=await fixture(t);await f.auto();
  f.now+=31*DAY;await f.run();
  const first=await f.view();
  await f.adjust('disable',first.version);
  const disabled=await f.view(),saved=f.ledger();
  assert.equal(disabled.enabled,false);
  f.now+=90*DAY;await f.run();
  assert.deepEqual(f.ledger(),saved);
  await assert.rejects(f.adjust('enable',first.version));
  await f.adjust('undo',disabled.version,disabled.adjustments[0].id);
  assert.match(f.index(),/pnpm/);
});

test('P4 全局有自身的周节奏，项目按滚动 24 小时去重；撤回共享立即撤销聚合资格',async t=>{
  const f=await fixture(t);
  await f.auto();await f.auto('以后所有项目都用中文回答。');
  await f.run();
  const first=f.ledger('global');
  f.now+=DAY;await f.run();
  assert.equal(f.ledger().lastRun,f.now);
  assert.deepEqual(f.ledger('global'),first);
  const fingerprint=digest('isolated');
  const grant=async root=>{
    const target={workspaceRoot:root};
    const service=createMemoryService({...f.opts,defaultWorkspaceRoot:root});
    const review=createMemoryReview({...f.opts,memoryService:service,defaultWorkspaceRoot:root});
    for(const id of ['a','b']) await review.observe({...target,fingerprint,taskRef:id,sourceEventRef:id,outcome:'failure'});
    await review.share({...target,fingerprint,confirmed:true,action:'grant'});
    return review;
  };
  const a=await grant(f.root);await f.run();
  assert.deepEqual(f.ledger('global'),first);
  const b=await grant(f.other);await f.run();
  const shared=f.ledger('global');
  assert.notEqual(shared.signal,first.signal);
  await b.share({workspaceRoot:f.other,fingerprint,confirmed:true,action:'revoke'});
  await f.run();
  assert.equal(f.ledger('global').signal,first.signal);
  assert.equal((await f.review.overview(f.binding)).evolution.groups[0].globalEligible,false);
  await a.dispose();await b.dispose();
  f.now+=7*DAY;await f.run();
  assert.equal(f.ledger('global').lastRun,f.now);
  assert.doesNotMatch(JSON.stringify(f.ledger('global')),/pnpm|本项目|work|中文/);
});

test('P4 同时唤醒只取得一份租约，中途取消不写结果，租约过期同一任务恢复',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  let resume;
  const ready=Promise.withResolvers();
  f.pause=()=>new Promise(resolve=>{resume=resolve;ready.resolve()});
  const abort=new AbortController();
  const running=f.run(abort.signal);
  await ready.promise;
  const interrupted=f.ledger();
  assert.equal(interrupted.job.attempt,1);
  await f.run();
  assert.deepEqual(f.ledger(),interrupted);
  abort.abort();resume();await assert.rejects(running);
  assert.deepEqual(f.ledger(),interrupted);
  f.pause=null;
  f.now+=59999;await f.run();assert.deepEqual(f.ledger(),interrupted);
  f.now++;
  await f.run();
  assert.equal(f.ledger().rows.length,1);
  assert.equal(f.ledger().rows[0].job,interrupted.job.id);
  assert.equal(f.ledger().job,null);
});

test('P4 崩溃遗留的旧执行者失效，过期租约不能覆盖新结果',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  const first=Promise.withResolvers(),release=Promise.withResolvers();
  f.pause=()=>{first.resolve();return release.promise};
  const old=f.run();
  await first.promise;
  const job=f.ledger().job;
  f.now+=60001;
  await createMaintenance({...f.opts,now:()=>f.now}).run(f.root,new AbortController().signal,()=>true);
  const recovered=f.ledger();
  assert.equal(recovered.rows[0].job,job.id);
  assert.equal(recovered.job,null);
  release.resolve();await assert.rejects(old);
  assert.deepEqual(f.ledger(),recovered);
});

test('P4 超额中断，不发布部分变更，重试三次后本周期停止',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  const capped=createMaintenance({...f.opts,now:()=>f.now,budget:{bytes:1}});
  const run=()=>capped.run(f.root,new AbortController().signal,()=>true);
  for(let attempt=1;attempt<=3;attempt++){
    await assert.rejects(run());
    const {rows,job,lastRun}=f.ledger();
    assert.equal(rows.length,0);
    assert.equal(lastRun,0);
    assert.equal(job.attempt,attempt);
    assert.equal(job.until-f.now,60000*2**(attempt-1));
    f.now=job.until;
  }
  const exhausted=f.ledger();
  await f.run();
  assert.deepEqual(f.ledger(),exhausted);
  assert.match(f.index(),/pnpm/);
  f.now+=DAY;await f.run();
  assert.equal((await f.view()).stats.onDemand,1);
});

test('P4 扫描后内容被改写、维护关闭、权限丢失或根切换，提交前中止',async t=>{
  for (const action of ['external','disable','readOnly','root']) {
    const f=await fixture(t);const item=await f.auto();f.now+=31*DAY;
    let n=0,before,allowed=true;
    const store=Object.create(f.store);
    Object.defineProperty(store,'readOnly',{get:()=>!allowed});
    let rootOk=true;
    const m=createMaintenance({...f.opts,store,now:()=>f.now,pause:async()=>{
      if (++n!==2) return;
      before=f.ledger();
      if(action==='external') await f.service.update({...f.binding,key:item.key,expectedHash:item.contentHash,patch:{body:'手动修改'}});
      if(action==='disable') await f.adjust('disable',(await f.view()).version);
      if(action==='readOnly') allowed=false;
      if(action==='root') rootOk=false;
    }});
    await assert.rejects(m.run(f.root,new AbortController().signal,()=>rootOk));
    assert.equal(f.ledger().rows.length,0);
    if (action!=='external') assert.deepEqual(f.ledger(),before);
  }
});

function scheduler(f) {
  const session={id:'main',header:{cwd:f.root}};
  const main={id:session.id,session,status:'idle',inbox:{nextStep:[],nextTurn:[]}};
  const list=[main],listeners=new Map(),timers=new Set();
  let creates=0,streams=0;
  const ctx={
    agents:{list:()=>list,create(){creates++;throw Error('forbidden')}},
    llm:{stream(){streams++;throw Error('forbidden')}},
    workingDirectory:{get:s=>s.header.cwd},
    on(name,fn){listeners.set(name,fn);return ()=>listeners.delete(name)},
  };
  const dispose=installIdleMaintenance(ctx,{store:f.store,maintenance:f.maintenance,
    setTimer(fn,ms){const record={fn,ms};timers.add(record);return record},
    clearTimer(timer){timers.delete(timer)}});
  const fire=async()=>{
    const [timer]=timers;assert.equal(timers.size,1);timers.delete(timer);await timer.fn();
  };
  const emit=(name='agent/status')=>listeners.get(name)?.({agent:main,status:main.status});
  return {ctx,main,list,dispose,fire,emit,timers,listeners,counts:()=>[creates,streams]};
}

test('P4 原生 Agent 状态、收件箱和工作区齐全才执行，不请求模型或新增 Agent，停用后零定时器',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  const s=scheduler(f);
  s.main.status='running';await s.fire();
  s.main.status='idle';s.main.inbox.nextStep.push({});s.emit();await s.fire();
  s.main.inbox.nextStep.pop();
  s.list.push({status:'running'});s.emit();await s.fire();s.list.pop();
  const inbox=s.main.inbox;delete s.main.inbox;s.emit();await s.fire();
  s.main.inbox=inbox;
  s.main.session.header.origin='subagent';s.emit();await s.fire();
  delete s.main.session.header.origin;
  assert.equal(f.ledger().lastRun,0);
  assert.equal(s.timers.size,0);
  s.emit();s.emit();await s.fire();
  assert.equal(f.ledger().rows.length,1);
  assert.deepEqual(s.counts(),[0,0]);
  await s.dispose();
  assert.equal(s.timers.size+s.listeners.size,0);
});

test('P4 前台恢复和插件卸载均中断在途扫描，不调用原主会话 cancel',async t=>{
  for (const action of ['foreground','dispose']) {
    const f=await fixture(t);await f.auto();f.now+=31*DAY;
    const s=scheduler(f);
    const reserved=Promise.withResolvers(),release=Promise.withResolvers();
    let cancelled=0;
    s.main.cancel=()=>cancelled++;
    f.pause=()=>{reserved.resolve();return release.promise};
    const work=s.fire();await reserved.promise;
    const state=f.ledger();
    if(action==='dispose') s.dispose();
    else {s.main.status='running';s.emit('agent/inbox/inserted');}
    release.resolve();await work;
    assert.deepEqual(f.ledger(),state);
    assert.equal(cancelled,0);
    await s.dispose();
    assert.equal(s.timers.size+s.listeners.size,0);
  }
});

test('P4 相同全局授权下切换工作区不重复消耗周窗口',async t=>{
  const f=await fixture(t);await f.auto('以后所有项目都用中文回答。');
  const fingerprint=digest('shared');
  for(const root of [f.root,f.other]){
    const review=createMemoryReview({...f.opts,defaultWorkspaceRoot:root,memoryService:f.service});
    for(const id of ['1','2'])await review.observe({workspaceRoot:root,sourceEventRef:id,taskRef:id,fingerprint,outcome:'failure'});
    await review.share({workspaceRoot:root,fingerprint,action:'grant',confirmed:true});await review.dispose();
  }
  await f.run();
  const old=f.ledger('global');
  const third=join(f.base,'third');mkdirSync(third);
  for (const root of [f.other,third,f.root]) {
    f.now++;
    await f.maintenance.run(root,new AbortController().signal,()=>true);
    assert.deepEqual(f.ledger('global'),old);
  }
});

test('P4 另一工作区先空闲，不得吃掉全局自动偏好的维护机会',async t=>{
  const f=await fixture(t);await f.auto('以后所有项目都用中文回答。');
  const other=()=>f.maintenance.run(f.other,new AbortController().signal,()=>true);
  f.now+=31*DAY;await other();await f.run();
  assert.equal((await f.view()).stats.onDemand,1);
  f.now+=31*DAY;await other();
  assert.equal((await f.view()).stats.archived,1);
});

test('P4 计划完成后新增的冲突原件阻止提交',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  let n=0;
  f.pause=async()=>{if(++n===2) await f.manual('新手工规则','本项目使用 yarn 管理依赖。')};
  await assert.rejects(f.run());
  assert.equal(f.ledger().rows.length,0);
});

test('P4 跨标题的文本格式 LF 与 CRLF 冲突不降权',async t=>{
  const f=await fixture(t);await f.auto('记住，本项目使用 LF。');
  await f.manual('平台规范','本项目使用 CRLF。');
  f.now+=31*DAY;await f.run();
  assert.equal((await f.view()).stats.conflict,2);
  assert.equal(f.ledger().rows.length,0);
});

test('P4 手工副本带不同适用条件时不能隐藏原约定',async t=>{
  const f=await fixture(t),item=await f.auto();
  await f.service.save({...f.binding,scope:'project',memoryType:'lesson',title:'旧版配置',description:'仅限旧版本',body:item.body});
  await f.run();
  assert.equal((await f.view()).adjustments.length,0);
  assert.match(f.index(),/pnpm/);
});

test('P4 新来源重新确认偏好恢复正常送达，同源重投不延长闲置，正文版本不变',async t=>{
  const f=await fixture(t),item=await f.auto();
  const repeat=text=>f.review.remember({...f.binding,...explicitIntent(preference),identity:sourceRoot(f.binding),
    source:'用户偏好 · '+digest(text),check:()=>true});
  f.now+=31*DAY;await f.run();
  await repeat(preference);
  assert.doesNotMatch(f.index(),/pnpm/);
  await repeat('new-source');
  assert.match(f.index(),/pnpm/);
  const [active]=await f.list();
  assert.equal(active.contentHash,item.contentHash);
  assert.equal(active.hitCount,1);
  await repeat('new-source');
  assert.equal((await f.list()).length,1);
});

test('P4 90 天到期只提示，不升级参考或项目记忆的写权限',async t=>{
  const f=await fixture(t);
  for(const memoryType of ['project','reference']){
    await f.service.save({...f.binding,scope:'project',memoryType,title:memoryType,body:memoryType+' 指引'});
  }
  f.now+=89*DAY;await f.run();
  assert.equal((await f.view()).stats.stale,0);
  f.now+=DAY;await f.run();
  const m=await f.view();
  assert.equal(m.stats.stale,2);
  assert.equal(m.adjustments.length,0);
  assert.equal((await f.list()).length,2);
});

test('P4 读取损坏记录时恢复正常送达，拒绝覆盖损坏原件',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;await f.run();
  const dir=join(f.home,'tiangong','maintenance');
  const name=readdirSync(dir).find(n=>/^[a-f0-9]{64}\.json$/.test(n));
  const file=join(dir,name),corrupt='{"version":1,"state":{}}';
  writeFileSync(file,corrupt);
  assert.match(f.index(),/pnpm/);
  f.now+=DAY;await assert.rejects(f.run());
  assert.equal(readFileSync(file,'utf8'),corrupt);
  assert.equal((await f.view()).version,null);
});

test('P4 多个前台工具即使没有开放回合也必须全退出才开始空闲计时',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  const s=scheduler(f);
  const a=f.maintenance.foreground(),b=f.maintenance.foreground();
  s.emit();a();s.emit();
  assert.equal(s.timers.size,0);
  assert.equal(f.ledger().lastRun,0);
  b();await s.fire();
  assert.equal(f.ledger().lastRun,f.now);
  await s.dispose();
});

test('P4 身份切换和旧工作区令牌不能跨项目撤销或更改开关',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;await f.run();
  const {version,adjustments:[row]}=await f.view();
  const other=createMemoryReview({...f.opts,defaultWorkspaceRoot:f.other,memoryService:f.service,maintenance:f.maintenance});
  for (const action of ['undo','disable']) {
    await assert.rejects(other.maintain({action,version,id:row.id,confirmed:true,workspaceRoot:f.other}));
  }
  assert.equal((await f.view()).enabled,true);
  assert.equal((await f.view()).stats.onDemand,1);
  await other.dispose();
});

test('P4 本地时间预算为零或不具备 Agent 服务时不发起操作',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  const zero=createMaintenance({...f.opts,budget:{ms:0}});
  await assert.rejects(zero.run(f.root,new AbortController().signal,()=>true));
  assert.equal(f.ledger().job,null);
  const dispose=installIdleMaintenance({get:()=>undefined,on:()=>()=>{}},{store:f.store,maintenance:f.maintenance,
    setTimer:()=>assert.fail('no agents')});
  assert.equal((await f.view()).available,false);
  await dispose();
  assert.equal(f.ledger().lastRun,0);
});

test('P4 明确关闭后在途任务不写入，重启仍关闭，重新开启只能使用当前版本',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  const s=scheduler(f),original=await f.view();
  await f.adjust('disable',original.version);
  assert.equal(createMaintenance(f.opts).enabled(),false);
  const closed=await f.view();
  await f.run();
  assert.equal(f.ledger().lastRun,0);
  await f.adjust('enable',closed.version);
  assert.equal(createMaintenance(f.opts).enabled(),true);
  await assert.rejects(f.adjust('disable',original.version));
  await s.fire();
  assert.equal(f.ledger().rows.length,1);
  await s.dispose();
});

test('P4 独立进程在认领后立即退出，重复启动只在租约过期后发布一次',async t=>{
  const f=await fixture(t);const item=await f.auto();f.now+=31*DAY;
  const script=[
    "import {createMaintenance} from './src/dsh/memory/maintenance.mjs';",
    "const [root,home,now]=process.argv.slice(1);",
    "const m=createMaintenance({store:{},dshHome:home,now:()=>Number(now),pause:()=>process.exit(73)});",
    "await m.run(root,new AbortController().signal,()=>true);",
  ].join('\n');
  function launch(){
    return spawnSync(process.execPath,['--input-type=module','-e',script,f.root,f.home,String(f.now)],
      {windowsHide:true,timeout:10000,encoding:'utf8',env:{...process.env,HOME:f.base,USERPROFILE:f.base,DSH_HOME:f.home}});
  }
  assert.equal(launch().status,73);
  const state=f.ledger();
  assert.equal(state.job.attempt,1);
  assert.equal(launch().status,0);
  assert.deepEqual(f.ledger(),state);
  f.now=state.job.until;await f.run();await f.run();
  assert.equal(f.ledger().rows.length,1);
  assert.equal(f.ledger().rows[0].job,state.job.id);
  assert.equal((await f.list())[0].contentHash,item.contentHash);
});

test('P4 外部天工目录既不能充当维护配置根，也不能经工作区参与整理',async t=>{
  const f=await fixture(t);
  const legacy=join(f.base,'.tiangong'),old=join(legacy,'memory');
  mkdirSync(old,{recursive:true});
  writeFileSync(join(old,'keep.md'),'keep');
  const next=createMaintenance({...f.opts,dshHome:legacy});
  await assert.rejects(next.run(f.root,new AbortController().signal,()=>true));
  const s=scheduler(f);s.main.session.header.cwd=legacy;
  await s.fire();await s.dispose();
  assert.deepEqual(readdirSync(legacy),['memory']);
  assert.deepEqual(readdirSync(old),['keep.md']);
  assert.equal(readFileSync(join(old,'keep.md'),'utf8'),'keep');
});

test('P4 同一时间片两个执行者竞争，不双写、不跨工作区泄漏使用记录',async t=>{
  const f=await fixture(t);await f.auto();f.now+=31*DAY;
  await Promise.all([f.run(),f.run()]);
  const saved=f.ledger();
  assert.equal(saved.rows.length,1);
  await f.run();
  assert.deepEqual(f.ledger(),saved);
  assert.equal((await f.service.list({workspaceRoot:f.other})).items.length,0);
  assert.doesNotMatch(JSON.stringify(saved),/pnpm|本项目|用户偏好|工作区|\.md/);
});
