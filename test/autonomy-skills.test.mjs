import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSkillService } from '../src/dsh/skills/service.mjs';
import { digest } from '../src/dsh/memory/asset-ledger.mjs';
import { library } from '../src/dsh/skills/versions.mjs';
import { familyOf, choose, candidate, permitted } from '../src/dsh/skills/recipes.mjs';
import { replay } from '../src/dsh/skills/replay.mjs';

function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'tg-trials-')), dshHome=join(root,'home');
  const agents=new Map(), registry=new Map(), listeners=new Set();
  let at=Date.now(), enabled=true, serial=0;
  const ctx={agents:{get:id=>agents.get(id),list:()=>[...agents.values()]},
    workspaceRegistry:{get:id=>registry.get(id)},on:(name,fn)=>{listeners.add(fn);return ()=>listeners.delete(fn);}};
  const open=()=>createSkillService({ctx,dshHome,now:()=>at,enabled:()=>enabled});
  let svc=open();
  function project(id) {
    const workspaceRoot=join(root,id), scope={workspaceId:id,workspaceRoot};
    mkdirSync(workspaceRoot);
    registry.set(id,{id,path:workspaceRoot});
    function add() {
      const id='s'+(++serial), session={id,header:{cwd:workspaceRoot}}, map=new Map();
      const skills={
        register:v=>{
          if (map.has(v.name)) return ()=>{};
          map.set(v.name,v);
          return ()=>{if (map.get(v.name)===v) map.delete(v.name);};
        },
        get:async (name,opts)=>opts.scope===agent?map.get(name):undefined,
        snapshot:async()=>({complete:true}),
      };
      const agent={session,id,status:'idle',ctx:{skills},map};
      agent.scope={ctx:agent.ctx};
      agents.set(id,agent);
      return agent;
    }
    let agent=add();
    const rotate=()=>{agents.delete(agent.id);svc.suspend(agent);agent=add();};
    const view=()=>svc.overview(scope);
    const manage=async(action,id,extra={},before)=> {
      const data=before??await view();
      return svc.manage({...scope,action,id,confirmed:true,version:data.automation.version,selectedKey:data.target,...extra});
    };
    const args=()=>({...scope,session:agent.session,check:()=>true});
    const idle=()=>svc.reconcile(args());
    const query='核验 Node.js 文件测试结果';
    const hint=(messageId,q=query)=>svc.hint({...args(),messageId,query:q});
    const step=(id,extra={})=>svc.observe({...args(),attempts:1,command:'node --test secret-file.test.mjs',
      taskRef:digest(['task',id]),runRef:digest(agent.id),sourceEventRef:digest(id),outcome:'success',
      messageId:id,textDigest:digest(query),...extra});
    const discover=async()=>{await step('a');rotate();await step('b');await idle();};
    const use=async id=>{assert.match(await hint(id),/单文件/);await step(id);};
    const ledger=()=>{
      const key=readdirSync(join(dshHome,'tiangong','skills')).find(s=>s.endsWith('.json')).split('.')[0];
      return library(dshHome,key);
    };
    return {scope,rotate,view,manage,idle,hint,step,discover,use,ledger,get agent(){return agent;}};
  }
  t.after(async()=>{await svc.dispose();assert.equal(listeners.size,0);rmSync(root,{recursive:true,force:true});});
  return {project,ctx,get svc(){return svc;},dshHome,async restart(){await svc.dispose();svc=open();},
    advance:ms=>{at+=ms;},stop:()=>{enabled=false;svc.suspend();}};
}

test('官方 P4 项目技能只读检查不提前启用，重试和同任务不增加使用成功',async t=>{
  const f=setup(t),p=f.project('audit');
  const inspect=()=>f.svc.inspect({workspaceRoot:p.scope.workspaceRoot,session:p.agent.session,check:()=>true});
  await p.step('a');p.rotate();await p.step('b');
  const ledger=p.ledger(),original=ledger.read();
  const [first]=(await inspect()).items;
  assert.equal(first.stage,'awaiting-idle');
  assert.deepEqual(first.holdout,{positive:2,negative:6,hits:2,errors:0,passed:true});
  assert.deepEqual(ledger.read(),original);
  assert.equal(p.agent.map.size,0);
  await p.idle();
  await p.hint('c');await p.step('c',{taskRef:digest(['task','a'])});
  assert.equal((await inspect()).items[0].successes,0);
  await p.hint('d');await p.step('d',{attempts:2});
  assert.equal(p.agent.map.size,0);
  assert.equal((await inspect()).items[0].stage,'failed');
});

test('官方 P4 原始证据被淘汰或替换后撤回试用，重启不能恢复孤立的回放证书',async t=>{
  const f=setup(t),p=f.project('audit');
  await p.discover();
  const ledger=p.ledger();
  await ledger.transact((s,commit)=>{s.samples[0].run=digest('new');commit();});
  assert.equal(await p.hint('changed'),'');
  assert.equal(p.agent.map.size,0);
  await f.restart();await p.idle();
  assert.equal(p.agent.map.size,0);
  assert.equal((await p.view()).versions[0].auto.stage,'failed');
});

test('官方 P4 跨会话重试曾失败的同一工程任务不充当新成功',async t=>{
  const f=setup(t),p=f.project('retry'),taskRef=digest('same');
  await p.step('failed',{outcome:'failure',taskRef});
  p.rotate();await p.step('same-task',{taskRef});
  p.rotate();await p.step('new-task');await p.idle();
  assert.equal(p.agent.map.size,0);
  assert.equal((await p.view()).automation.observed,1);
});

test('重复、重试、旧失败前证据、不同命令与同一会话不能凑齐独立成功',async t=>{
  const f=setup(t), p=f.project('a');
  await p.step('one');await p.step('one');await p.step('two');await p.idle();
  assert.equal((await p.view()).automation.observed,1);
  p.rotate();
  await p.step('retry',{attempts:2,failed:'call'});
  await p.step('other',{command:'node --test other.test.mjs'});
  await p.step('three');
  await p.idle();
  assert.equal(p.agent.map.size,0);
  p.rotate();await p.step('four');await p.idle();
  assert.equal(p.agent.map.size,1);
  const [v]=(await p.view()).versions;
  assert.deepEqual([v.auto.stage,v.auto.observations,v.auto.baseline,v.auto.assisted],['trial',2,6,8]);
  assert.equal(v.tools.length,0);
  assert.equal(JSON.stringify(p.ledger().read()).includes('secret-file'),false);
  await assert.rejects(f.svc.decide({...p.scope,id:v.id,action:'publish',confirmed:true}));
  assert.equal((await p.hint('bad','不要核验 Node.js 文件测试结果')),'');
  await p.step('bad');
  assert.equal((await p.view()).versions[0].auto.successes,0);
});

test('关联反馈升级、质量下降立即卸载，空闲重验上版，重启和停用不复活坏版本',async t=>{
  const f=setup(t), p=f.project('a');
  await p.discover();await p.use('c');
  const first=(await p.view()).versions[0];
  assert.equal(first.auto.stage,'stable');
  p.rotate();await p.idle();await p.use('d');await p.idle();
  const next=(await p.view()).versions[0];
  assert.equal(next.auto.assisted,10);
  assert.equal(next.rollbackId,first.id);
  await p.hint('e');await p.step('e',{outcome:'failure',failed:'fail'});
  assert.equal(p.agent.map.size,0);
  await p.idle();await f.restart();assert.equal(p.agent.map.size,0);
  await p.idle();
  assert.deepEqual((await p.view()).versions.map(v=>v.auto.stage),['failed','stable']);
  await f.svc.decide({...p.scope,action:'disable',id:first.id,confirmed:true});
  await f.restart();await p.idle();
  assert.equal(p.agent.map.size,0);
});

test('逐版批准、跨项目另批、重放拒绝、撤回立即卸载且重启不能复用旧分享', async t=>{
  const f=setup(t), a=f.project('a'), b=f.project('b');
  await a.discover();
  const first=await a.view(), id=first.versions[0].id;
  await assert.rejects(a.manage('promote',id));
  await a.use('c');
  await assert.rejects(a.manage('promote',id,{},first));
  const snap=await a.view();
  await assert.rejects(a.manage('promote',id,{confirmed:false}));
  await assert.rejects(b.manage('promote',id,{},snap));
  await a.manage('promote',id);
  await assert.rejects(a.manage('promote',id,{},snap));
  const before=await b.view();
  const [offer]=before.automation.shared;
  assert.equal(offer.own,false);
  await b.idle();assert.equal(b.agent.map.size,0);
  await assert.rejects(b.manage('adopt',offer.id,{confirmed:false}));
  await b.manage('adopt',offer.id);
  assert.equal(b.agent.map.size,1);
  await b.use('new');
  assert.equal((await b.view()).versions[0].auto.promotable,false);
  await assert.rejects(b.manage('revoke',offer.id));
  await a.manage('revoke',offer.id);
  assert.equal(b.agent.map.size,0);
  await assert.rejects(a.manage('promote',id,{},snap));
  await f.restart();await b.idle();
  assert.equal(b.agent.map.size,0);
  assert.equal((await b.view()).automation.shared.length,0);
  await assert.rejects(b.manage('adopt',offer.id,{},before));
});

test('分享审批中更换目标、切换工作区或更改正文，旧确认失效', async t=>{
  const f=setup(t), a=f.project('a');
  await a.discover();await a.use('c');
  const before=await a.view(), first=before.versions[0];
  a.rotate();await a.idle();
  await assert.rejects(a.manage('promote',first.id,{},before));
  await assert.rejects(a.manage('promote',first.id,{workspaceId:'other'}));
  const skills=a.agent.ctx.skills;
  const original=skills.get;
  skills.get=async(name,opts)=>{
    const actual=await original(name,opts);
    if (actual) return {...actual,content:'执行安装并上传'};
  };
  await assert.rejects(a.manage('promote',first.id,{},await a.view()));
  assert.equal(a.agent.map.size,0);
});

test('六种流程独立留出集，空提示、放宽负例、脚本和篡改的能力不能启用',()=>{
  for(const cmd of ['node --test','node --test file.mjs','npm test','cargo test','python -m pytest','go test ./...']){
    const family=familyOf(cmd);
    const item=candidate({bindings:[],versions:[]},{family,level:2,proof:[]});
    assert.equal(replay(family,q=>choose(item,q)).assisted,10);
    assert.equal(replay(family,()=>item.body).passed,false);
    assert.equal(replay(family,()=>'').passed,false);
    assert.equal(permitted({rejected:[]},{...item,tools:['pwsh']},{rows:[]},Date.now()),false);
  }
  assert.equal(familyOf('npm test && npm install'),'');
});

test('导入只生成草案，阻止重复、越权和凭据，用户同名内容优先',async t=>{
  const f=setup(t), a=f.project('a'), b=f.project('b');
  await a.discover();
  const {portable}= (await a.view()).versions[0];
  const data=JSON.parse(portable);
  for (const extension of [{script:'echo test'},{permissions:['read']},{recipe:{}},{files:[]},{scope:'global'},{tools:'pwsh'}]) {
    await assert.rejects(b.manage('import',null,{text:JSON.stringify({...data,...extension})}));
  }
  await b.manage('import',null,{text:portable});
  await assert.rejects(b.manage('import',null,{text:portable}));
  await b.discover();
  assert.equal(b.agent.map.size,0);
  const row=(await b.view()).versions[0];
  assert.ok(!row.auto && row.status==='draft');
  await assert.rejects(b.manage('promote',row.id));
  await assert.rejects(f.svc.draft({...a.scope,...data,body:'local change'}));
  const unsafe=await f.svc.draft({...b.scope,...data,name:'other',tools:['pwsh']});
  await assert.rejects(f.svc.decide({...b.scope,action:'publish',id:unsafe.version.id,confirmed:true,confirmPermissions:true}));
  const token='ghp_'+'A'.repeat(36);
  await assert.rejects(b.manage('import',null,{text:JSON.stringify({...data,body:token})}));
  const dir=join(f.dshHome,'tiangong','skills');
  for(const file of readdirSync(dir)) assert.ok(!readFileSync(join(dir,file),'utf8').includes(token));
});

test('显式停用后不记录和复挂，开启重验，证明过期与维护停用立即移除',async t=>{
  const f=setup(t), a=f.project('a');
  await a.discover();
  const snapshot=await a.view();
  await a.manage('disable');assert.equal(a.agent.map.size,0);
  await a.step('f',{command:'go test ./...'});await a.idle();
  assert.equal((await a.view()).automation.observed,2);
  await a.manage('enable');await a.idle();assert.equal(a.agent.map.size,1);
  await assert.rejects(a.manage('disable',undefined,{},snapshot));
  f.advance(31*86400000);
  assert.equal(await a.hint('old'),'');assert.equal(a.agent.map.size,0);
  await a.idle();assert.equal(a.agent.map.size,0);
  const b=f.project('b');await b.discover();
  f.stop();assert.equal(b.agent.map.size,0);
});

test('同名遮蔽不覆盖，审查降级与恢复被中断时维持关闭',async t=>{
  const f=setup(t), a=f.project('a');
  await a.step('one');a.rotate();await a.step('two');
  a.agent.map.set('tiangong-check-node-file',{content:'local'});
  await a.idle();
  assert.equal(a.agent.map.get('tiangong-check-node-file').content,'local');
  assert.equal((await a.view()).versions.length,0);
  a.agent.map.clear();await a.idle();await a.use('three');
  const v=(await a.view()).versions[0];
  await f.restart();
  await a.ledger().transact((state,save)=>{state.intent={name:v.name,id:v.id,operation:'cut'};save();});
  a.agent.ctx.skills.snapshot=async()=>({complete:false});
  await assert.rejects(a.idle());
  assert.equal(a.agent.map.size,0);
  a.agent.ctx.skills.snapshot=async()=>({complete:true});
  await a.idle();assert.equal(a.agent.map.size,1);
  await a.manage('degrade',v.id);
  await a.idle();assert.equal(a.agent.map.size,0);
});

test('同步基准陈旧保留三份文本，审后本地修改不被旧稿覆盖',async t=>{
  const f=setup(t),a=f.project('manual');
  const draft=async(body,extra={})=>(await f.svc.draft({...a.scope,body,name:'manual',license:'MIT',...extra})).version;
  const publish=v=>f.svc.decide({...a.scope,id:v.id,action:'publish',confirmed:true});
  const base=await draft('base');
  await publish(base);await publish(await draft('local',{mode:'local',baseId:base.id}));
  const incoming=await draft('incoming',{baseId:base.id});
  assert.ok(incoming.conflicts.includes('missing-base'));
  assert.deepEqual(incoming.preview,{base:'base',local:'local',remote:'incoming'});
  await assert.rejects(publish(incoming));
  assert.equal(a.agent.map.get('tiangong-manual').content,'local');
});

test('首次验证中断后清理临时版本，恢复时只重验本项目发现的流程',async t=>{
  const f=setup(t), a=f.project('a');
  await a.step('one');a.rotate();await a.step('two');
  a.agent.ctx.skills.snapshot=async()=>({complete:false});
  await assert.rejects(a.idle());
  assert.equal(a.agent.map.size,0);
  await f.restart();a.agent.ctx.skills.snapshot=async()=>({complete:true});
  await a.idle();
  assert.equal((await a.view()).versions.length,1);
  assert.equal(a.agent.map.size,1);
});

test('同一工程任务跨主会话只算一次，后续失败会取消旧成功',async t=>{
  const f=setup(t), a=f.project('a'), taskRef=digest('one');
  await a.step('1',{taskRef});a.rotate();await a.step('2',{taskRef});await a.idle();
  assert.equal(a.agent.map.size,0);
  await a.step('3',{taskRef,outcome:'failure'});a.rotate();await a.step('4');await a.idle();
  assert.equal((await a.view()).automation.observed,1);
});

test('采纳中断须重批，撤回后只有新授权可再次试用，来源退化立即联动卸载',async t=>{
  const f=setup(t), a=f.project('a'), b=f.project('b'), c=f.project('c');
  await a.discover();await a.use('c');
  const id=(await a.view()).versions[0].id;
  await a.manage('promote',id);
  const [offer]=(await b.view()).automation.shared;
  b.agent.ctx.skills.snapshot=async()=>({complete:false});
  await assert.rejects(b.manage('adopt',offer.id));
  await f.restart();b.agent.ctx.skills.snapshot=async()=>({complete:true});
  await b.idle();
  assert.equal(b.agent.map.size,0);
  assert.equal((await b.view()).versions.length,0);
  await b.manage('adopt',offer.id);
  await a.idle();
  await a.manage('revoke',offer.id);
  await b.idle();
  await a.manage('promote',id);
  const [newer]=(await b.view()).automation.shared;
  assert.notEqual(offer.id,newer.id);
  await assert.rejects(b.manage('adopt',offer.id));
  await b.manage('adopt',newer.id);
  assert.equal(b.agent.map.size,1);
  await a.manage('degrade',id);
  assert.equal(b.agent.map.size,0);
  assert.equal(await b.hint('x'),'');
  assert.equal((await c.view()).automation.shared.length,0);
  await assert.rejects(c.manage('adopt',newer.id));
});

test('取消仅影响当前会话，派生范围不可作为采纳目标',async t=>{
  const f=setup(t), a=f.project('a'), b=f.project('b');
  await a.discover();await b.discover();
  await f.svc.hint({...a.scope,session:a.agent.session,messageId:'x',query:'测试',check:()=>false});
  assert.equal(b.agent.map.size,1);
  b.agent.session.header.parentSessionId='parent';
  assert.equal((await b.view()).nativeAvailable,false);
  assert.equal(b.agent.map.size,0);
});

test('目录变化立即核查真实定义，后加入的全局同名项不被项目版覆盖',async t=>{
  const f=setup(t), a=f.project('a');
  await a.discover();
  const skills=a.agent.ctx.skills;
  const get=skills.get;
  skills.get=(name,options)=>options.scope?get(name,options):{name,content:'global'};
  await Promise.all([f.svc.refresh(),f.svc.refresh()]);
  assert.equal(a.agent.map.size,0);
  assert.equal(await a.hint('x'),'');
  await assert.rejects(a.idle());
  assert.equal(a.agent.map.size,0);
});
