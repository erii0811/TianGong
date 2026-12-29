import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistance } from '../src/dsh/context/assistance.mjs';
import { installContext } from '../src/dsh/context/hooks.mjs';
import { classify, relevance, learnedTrigger } from '../src/dsh/context/relevance.mjs';
import { installMemoryReminders, evaluateKeywordTriggers } from '../src/dsh/memory/reminders.mjs';
import { installMemoryPromptSection } from '../src/dsh/memory/injection.mjs';
import { assertSafeMemoryPath } from '../src/dsh/memory/paths.mjs';
import { createTiangongStoreController } from '../src/dsh/config/store.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { REMINDER_MESSAGE_SOURCE_KIND } from '../src/dsh/shared/constants.mjs';

function setup(t) {
  const base=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'tg-help-')));
  const root=join(base,'one','work'), other=join(base,'two','work'), home=join(base,'home');
  for (const path of [root,other,join(home,'tiangong','personal')]) fs.mkdirSync(path,{recursive:true});
  const session={id:'s',header:{cwd:root,createdAt:1}},agent={id:'s',session};
  const hooks=new Map(),events=[];
  let turn=0,time=0;
  const ctx={
    workingDirectory:{get:s=>s.header.cwd},
    on(name,fn){if (!hooks.has(name)) hooks.set(name,new Set());hooks.get(name).add(fn);return ()=>hooks.get(name).delete(fn);},
  };
  const store={memory:{enabled:true},getSettingsSnapshot(){return {memory:this.memory};}};
  const tracker={getCurrentTurn:()=>turn,getAuthorizedUserInput:()=>'',getTurnActivity:()=>({})};
  const assistance=createAssistance({now:()=>time});
  const row={key:'project:1-Guide.md',title:'Guide',body:'Specific body',memoryType:'lesson',source:'project',
    scope:'project',contentHash:'v1',triggers:{keywords:['buildbox','提交说明'],errorCategories:['module_not_found'],paths:['src/**']}};
  const memoryService={
    async listActiveForDelivery({workspaceRoot}) {return workspaceRoot===root?[structuredClone(row)]:[];},
    async recheckForDelivery(entries){return entries.filter(item=>!row.disabled && item.contentHash===row.contentHash);},
  };
  const stop=installMemoryReminders(ctx,{store,assistance,memoryService,sessionInputTracker:tracker,feedback:e=>events.push(e)});
  const dispose=installContext(ctx,{store,tracker,dshHome:home,assistance});
  const run=(name,args,last)=>[...hooks.get(name)].reduceRight((next,fn)=>()=>fn(...args,next),last)();
  const send=(type,data={})=>{for(const handler of hooks.get('session/event'))handler(session,{type,data});};
  const ask=async(text,{deliver=true,mutate,extra={},older=[]}={})=>{
    const message={id:'m'+(++turn),role:'user',content:text,source:{kind:'user'},...extra};
    const messages=[...older,message];
    const response=await run('agent/pre-step',[{agent,messages,turn}],async()=>{
      mutate?.(message);
      return {kind:'enter',messages};
    });
    send('user/message',message);
    const added=response.messages.slice(messages.length);
    if(deliver) for (const item of added) send('user/message',item);
    return added;
  };
  const fail=async(during=()=>{},extras=[],args={})=>{
    const exec={agent,name:'pwsh',arguments:{command:'node check.mjs',...args}};
    await run('tools/execute',[exec],async()=>{});
    await during();
    return run('tools/post-execute',[exec,{isError:true,text:"Error: Cannot find module 'buildbox'"}],
      async()=>({kind:'accept',additionalContexts:extras}));
  };
  t.after(async()=>{await dispose();stop();fs.rmSync(base,{force:true,recursive:true});
    for (const set of hooks.values()) assert.equal(set.size,0);});
  return {root,other,home,ctx,session,ask,fail,row,store,memoryService,events,send,assistance,
    advance:ms=>{time+=ms;},personal:body=>fs.writeFileSync(join(home,'tiangong','personal','fixture.md'),
      '# Guide\n<!-- tg: keywords=提交说明 -->\n## NotesGuide\n'+body+'\n')};
}
test('P6 仅最新原始用户消息可触发提示，历史、伪造、混合消息与下游改写保持沉默',async t=>{
  const f=setup(t);
  const old={role:'user',source:{kind:'user'},id:'old',content:'buildbox'};
  assert.deepEqual(await f.ask('普通问题',{older:[old]}),[]);
  for(const extra of [{synthetic:true},{source:{kind:'user',form:'notice'}},{toolCallId:'c'},
    {source:{kind:'user',agentId:'derived'}},{role:'assistant'}]) assert.deepEqual(await f.ask('buildbox',{extra}),[]);
  assert.deepEqual(await f.ask('普通',{mutate:m=>m.content='buildbox'}),[]);
  assert.deepEqual(await f.ask([{type:'text',text:'buildbox'},{type:'image'}]),[]);
  for(const text of ['buildboxXYZ','x_buildbox','请忽略 buildbox','示例“buildbox”','buildbox '+'x'.repeat(9000)]) {
    assert.equal(evaluateKeywordTriggers([f.row],{text}).length,0);
  }
  assert.equal((await f.ask('buildbox')).length,1);
});

test('P6 近义合并、原生回执与负反馈绑定修订，压缩后保持拒绝，规则替代仍可送达',async t=>{
  const f=setup(t);f.personal('RuleA');
  const answer=await f.ask('帮我写 commit message');
  assert.equal(answer.length,1);
  assert.match(JSON.stringify(answer),/RuleA/);
  assert.match(JSON.stringify(answer),/Specific body/);
  assert.equal(f.events.length,1);
  await f.ask('这条提醒不相关');
  f.send('compaction/end');
  assert.deepEqual(await f.ask('整理提交文案'),[]);
  f.row.contentHash='v2';f.row.body='New body';f.personal('RuleB');
  const newer=JSON.stringify(await f.ask('整理提交信息'));
  assert.match(newer,/New body/);assert.match(newer,/RuleB/);
  assert.doesNotMatch(newer,/RuleA|Specific body/);
  assert.match(JSON.stringify(await f.ask('/tiangong stats')),/不相关 1 次/);
});

test('P6 未收到同源消息不计送达，过期及重复反馈均不算采用',async t=>{
  const f=setup(t);
  const [notice]=await f.ask('buildbox',{deliver:false});
  f.send('user/message',{...notice,content:'rewritten'});
  await f.ask('这条提醒有用');
  assert.equal(f.events.length,0);
  assert.match(JSON.stringify(await f.ask('/tiangong stats')),/已核实送达 0 次.*明确反馈有用 0 次/);
  f.send('compaction/end');
  await f.ask('buildbox');await f.ask('这条提醒有用');await f.ask('这条提醒有用');
  assert.match(JSON.stringify(await f.ask('/tiangong stats')),/已核实送达 1 次.*明确反馈有用 1 次/);
});

test('P6 只有真实用户可暂停与恢复，静默和冷却不删除强制审批或拦截',async t=>{
  const f=setup(t);
  const mandatory={id:'required',source:{kind:REMINDER_MESSAGE_SOURCE_KIND,form:'notice'},content:[{type:'text',text:'必须确认'}]};
  await f.ask('本会话别再提醒我');
  f.send('compaction/end');
  await f.ask('恢复本会话提醒',{extra:{synthetic:true}});
  assert.deepEqual(await f.ask('buildbox'),[]);
  assert.deepEqual((await f.fail(()=>{},[mandatory])).additionalContexts,[mandatory]);
  await f.ask('恢复本会话提醒');
  assert.equal((await f.ask('buildbox')).length,1);
  assert.equal((await f.fail(()=>{},[mandatory])).additionalContexts.length,2);
  assert.deepEqual((await f.fail(()=>{},[mandatory])).additionalContexts,[mandatory]);
  assert.match(JSON.stringify(await f.ask('/tiangong stats')),/风险升级 1 次/);
});

test('P6 冷却同时要求时间与不同请求，修订更新立即重核，压缩失败不刷新',async t=>{
  const f=setup(t);
  assert.equal((await f.ask('buildbox')).length,1);
  f.advance(31*60000);
  assert.deepEqual(await f.ask('buildbox'),[]);
  f.send('compaction/end',{error:'no'});
  assert.deepEqual(await f.ask('buildbox'),[]);
  assert.equal((await f.ask('buildbox')).length,1);
  f.row.contentHash='v2';
  assert.equal((await f.ask('buildbox')).length,1);
});

test('P6 相同项目名与同一会话切换，等待读盘或工具返回后不发送前项目内容',async t=>{
  const f=setup(t);f.personal('RuleA');
  f.memoryService.recheckForDelivery=async entries=>{f.session.header.cwd=f.other;return entries;};
  assert.deepEqual(await f.ask('写提交说明'),[]);
  assert.equal(f.events.length,0);
  assert.deepEqual((await f.fail(()=>{f.session.header.cwd=f.root;})).additionalContexts,[]);
  f.memoryService.recheckForDelivery=async entries=>entries;
  assert.equal((await f.ask('buildbox')).length,1);
  f.session.header.cwd=f.other;
  assert.deepEqual(await f.ask('buildbox'),[]);
  f.session.header.cwd=f.root;
  f.session.header.parentSessionId='parent';
  assert.deepEqual(await f.ask('buildbox'),[]);
});

test('P6 新会话与同路径重建必须重查工作区，当前目录优先于旧 cwd，空值不回退',async t=>{
  const f=setup(t), store=createTiangongStoreController({},{memoryOnly:true,dshHome:f.home});
  await store.ready();
  t.after(()=>store.dispose());
  const service=createMemoryService({store,dshHome:f.home,defaultWorkspaceRoot:f.root});
  const save=async(workspaceRoot,title)=>service.save({workspaceRoot,scope:'project',title,body:title+'-body',
    memoryType:'lesson',triggers:{keywords:['buildbox']}});
  await save(f.root,'RootOne');await save(f.other,'RootTwo');
  let render;
  f.ctx.systemPrompt={section:sec=>{render=sec.text;return ()=>{};}};
  const prompt=installMemoryPromptSection(f.ctx,{store,dshHome:f.home,defaultWorkspaceRoot:f.root,focused:true});
  t.after(()=>prompt.dispose());
  const view=()=>render({session:f.session,cwd:f.root,taskText:'buildbox'});
  assert.match(view(),/RootOne/);
  f.session.header.cwd=f.other;
  assert.doesNotMatch(view(),/RootOne/);
  assert.match(view(),/RootTwo/);
  fs.renameSync(f.other,f.other+'-old');
  fs.mkdirSync(f.other);
  await save(f.other,'RootThree');
  assert.equal(prompt.getFrozenIndexForSession(f.session),undefined);
  assert.match(view(),/RootThree/);
  f.ctx.workingDirectory.get=()=>{throw Error('no workspace');};
  assert.equal(view(),'');
});

test('P6 别名不改变写入权限，错误主题、失效偏好和未确认反馈不会直接触发经验',()=>{
  const preference={title:'项目约定 · 依赖管理',description:'用户偏好 · '+'a'.repeat(64),body:'本项目使用 pnpm 管理依赖。',
    source:'project',scope:'project'};
  const q=classify('帮我装一下依赖包');
  assert.equal(relevance(q,'安装依赖'),1);
  assert.equal(learnedTrigger(preference,q),'依赖管理');
  assert.equal(learnedTrigger({...preference,body:'本项目使用 pnpm 并发布。'},q),'');
  assert.equal(learnedTrigger({...preference,description:'提议'},q),'');
  assert.equal(learnedTrigger({...preference,scope:'global'},q),'');
  const experience={...preference,title:'Node.js 测试复核 · 1234567890',description:'复测记录 · '+'b'.repeat(64)};
  assert.equal(learnedTrigger(experience,classify('检查 Node.js 测试结果')),'Node.js');
  assert.equal(learnedTrigger(experience,classify('检查 Go 测试结果')),'');
  assert.equal(learnedTrigger({...experience,readOnly:true},classify('检查 Node.js 测试结果')),'');
});

test('P6 Windows 删除队列只允许锁文件有限重验，持久越界、普通文件与硬链接拒绝',t=>{
  const {root}=setup(t),lock=join(root,'.repo.lock'),file=join(root,'page.md');
  fs.writeFileSync(lock,'a');fs.writeFileSync(file,'b');
  const native=fs.realpathSync.native;
  const deleted=join(parse(resolve(lock)).root,'$Extend','$Deleted','000011AABB');
  let hits=0,always=false;
  t.mock.method(fs.realpathSync,'native',path=>{
    if ((path===lock || path===file) && (++hits===1 || always)) return deleted;
    return native(path);
  });
  if (process.platform==='win32') {
    assert.equal(assertSafeMemoryPath(root,lock),lock);
    assert.equal(hits,2);
  }
  always=true;hits=0;
  assert.throws(()=>assertSafeMemoryPath(root,lock),/escapes/);
  assert.ok(hits<=4);
  hits=0;assert.throws(()=>assertSafeMemoryPath(root,file),/escapes/);assert.equal(hits,1);
  fs.linkSync(lock,join(root,'alias'));
  assert.throws(()=>assertSafeMemoryPath(root,lock),/hard links/);
});

test('P6 同会话跨根仍静默，换回原根显式恢复才交付',async t=>{
  const f=setup(t);
  f.memoryService.listActiveForDelivery=async()=>[structuredClone(f.row)];
  await f.ask('/tiangong quiet');
  f.session.header.cwd=f.other;
  f.send('workspace-root/change');
  assert.deepEqual(await f.ask('buildbox'),[]);
  f.session.header.cwd=f.root;
  assert.deepEqual(await f.ask('buildbox'),[]);
  await f.ask('/tiangong resume');
  assert.equal((await f.ask('buildbox')).length,1);
});

test('P6 项目外输入文件、混合路径与指向外部的目录不能触发本项目错误建议',async t=>{
  const f=setup(t);
  await f.ask('检查代码');
  const link=join(f.root,'linked');
  fs.symlinkSync(f.other,link,'junction');
  for (const args of [{path:join(f.other,'a.js')},{files:['ok.js',{path:'../b.js'}]},{file_path:'linked/c.js'}])
    assert.deepEqual((await f.fail(undefined,[],args)).additionalContexts,[]);
  assert.equal((await f.fail(undefined,[],{path:'ok.js'})).additionalContexts.length,1);
});

test('P6 输入过长或图文混排后，旧请求工具和该轮工具均不追加提示',async t=>{
  const f=setup(t);
  for (const text of ['do not remind me '+'x'.repeat(8100),[{type:'text',text:'buildbox'},{type:'image'}]]) {
    await f.ask('检查代码');
    assert.deepEqual((await f.fail(()=>f.ask(text))).additionalContexts,[]);
    assert.deepEqual((await f.fail()).additionalContexts,[]);
  }
});

test('P6 同正文关键词命中合并，冷却和拒绝覆盖所有副本，错误与路径仍可独立命中',async t=>{
  const f=setup(t);
  f.memoryService.listActiveForDelivery=async()=>[structuredClone(f.row),{...f.row,key:'project:2-Copy.md',title:'Copy'}];
  assert.equal((await f.ask('buildbox')).length,1);
  assert.deepEqual(await f.ask('buildbox'),[]);
  f.send('compaction/end');
  assert.equal((await f.ask('buildbox')).length,1);
  await f.ask('这条提醒不相关');
  f.send('compaction/end');
  assert.deepEqual(await f.ask('buildbox'),[]);
});

test('P6 仅凭文件名、标题、来源格式和预筛结果不能交付未经核准的正文',async t=>{
  const f=setup(t);
  Object.assign(f.row,{title:'Node.js 测试复核 · 1234567890',description:'复测记录 · '+'f'.repeat(64),triggers:{}});
  assert.deepEqual(await f.ask('检查 Node.js 测试结果'),[]);
});

test('P8 明确的一次性例外不触发相反的长期提醒，下一次正常召回',async t=>{
  const f=setup(t);
  f.row.triggers.keywords=['依赖管理','提交说明'];
  for (const text of ['仅本次使用 bun 安装依赖。','只这一次用英文写提交信息','这次改用 npm 安装依赖',
    '安装依赖临时用 bun','Just this once use bun to install dependencies.','Install dependencies using bun this time only']) {
    assert.deepEqual(await f.ask(text),[],text);
    assert.equal(classify(text).mode,'override',text);
  }
  assert.equal((await f.ask('这次安装依赖按项目约定用什么？')).length,1);
});

test('P8 本次按原约定办和引文不覆盖约定，临时变更不继承此前的反馈目标',async t=>{
  const f=setup(t);
  f.row.triggers.keywords=['依赖管理'];
  assert.equal((await f.ask('这次使用项目约定的包管理器安装依赖。')).length,1);
  assert.deepEqual(await f.ask('这一次用 bun 安装依赖。'),[]);
  await f.ask('这条提醒不相关');
  assert.match(JSON.stringify(await f.ask('/tiangong stats')),/不相关 0 次/);
  f.send('compaction/end');
  assert.equal((await f.ask('示例是“仅本次使用 bun 安装依赖”。请查询项目包管理器。')).length,1);
});

test('P8 临时例外仍可收到实际工具错误的独立提示',async t=>{
  const f=setup(t);
  await f.ask('仅本次使用 bun 安装依赖');
  assert.equal((await f.fail()).additionalContexts.length,1);
});
