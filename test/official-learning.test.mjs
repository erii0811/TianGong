import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {knowledgeTool} from '../src/dsh/knowledge/tool.mjs';
import {createSkillService} from '../src/dsh/skills/service.mjs';
import {checkPublicReference,referenceHistory} from '../src/dsh/context/references.mjs';
import {installContext} from '../src/dsh/context/hooks.mjs';
import {createDefaultSettings} from '../src/dsh/shared/constants.mjs';
import {evolutionFor} from '../src/dsh/memory/evolution.mjs';
import {scopeLedger} from '../src/dsh/memory/maintenance-store.mjs';
import {verifyTransfer} from '../src/dsh/skills/replay.mjs';
import {candidate,familyOf,choose} from '../src/dsh/skills/recipes.mjs';

const repo='example/known',base_sha='a'.repeat(40),head='b'.repeat(40);
const text='/repo-watch check '+repo+'@'+base_sha+'...'+head;
const body={repo,base_commit:{sha:base_sha},head,status:'ahead',ahead_by:1,
  files:[{filename:'src/test.js',status:'added',patch:'NEVER_REPORT'},{filename:'docs/ignore.md',status:'added'}]};
const source={repo,base_sha,tracked_paths:['src/']};
const blocked={code:'tiangong/conflict'};
function fixture(t) {
  const base=mkdtempSync(join(realpathSync(tmpdir()),'tg-official-p4-'));
  const root=join(base,'project'),home=join(base,'home'),dir=join(root,'.tiangong-dsh');
  mkdirSync(dir,{recursive:true});mkdirSync(home);
  const settings=createDefaultSettings(),store={getSettingsSnapshot:()=>settings,ready:async()=>{}};
  const session={id:'current',header:{cwd:root}},agent={id:session.id,session,status:'idle'};
  const hooks=new Map();
  const ctx={agents:{get:id=>id===agent.id?agent:null,list:()=>[agent]},
    on:(name,fn)=>{hooks.set(name,fn);return ()=>hooks.delete(name);}};
  const skills=createSkillService({ctx,store,dshHome:home});
  const service=knowledgeTool(ctx,{store,dshHome:home,skills});
  const file=join(dir,'repo-watch.json');
  const save=(...repos)=>writeFileSync(file,JSON.stringify({schemaVersion:1,repos}));
  const ask=(action,extra={})=>service.tool.execute({action,...extra},{agent});
  const check=(event,request,query=text)=>checkPublicReference(root,query,undefined,request,{event,home});
  const listen=()=>installContext(ctx,{store,dshHome:home,tracker:{getCurrentTurn:()=>1}});
  t.after(async()=>{service.dispose();await skills.dispose();rmSync(base,{recursive:true,force:true});});
  return {home,root,session,agent,ctx,settings,service,store,ask,check,hooks,listen,file,save};
}

test('P4 新入口只读、逐项关闭，不允许伪造地址、采纳、手动试用或派生会话',async t=>{
  const f=fixture(t);
  for (const [action,key] of [['evolve','evolve'],['skill-craft','skillCraft'],['repo-watch','repoWatch']]) {
    const r=await f.ask(action);
    assert.equal(r.total,0);
    for (const extra of [{url:'https://example.invalid'},{confirmed:true},{query:'update'},{trial:true},{level:2}])
      await assert.rejects(f.ask(action,extra));
    f.settings.officialSkills[key]=false;
    await assert.rejects(f.ask(action),blocked);
    f.settings.officialSkills[key]=true;
    f.session.header.parentSessionId='other';
    await assert.rejects(f.ask(action),blocked);
    delete f.session.header.parentSessionId;
  }
  assert.deepEqual(readdirSync(f.home),[]);
  f.settings.memory.enabled=false;
  for (const action of ['evolve','skill-craft']) await assert.rejects(f.ask(action),blocked);
  f.service.dispose();await assert.rejects(f.ask('repo-watch'),blocked);
});

test('P4 项目提炼只统计独立复发，未知不算采纳，不返回原件与全局记录',async t=>{
  const f=fixture(t);
  const feed=evolutionFor(f.home,f.root);
  const observe=(taskRef,runRef,sourceEventRef)=>feed.observe({fingerprint:'private-signal',taskRef,runRef,sourceEventRef,outcome:'failure'});
  await observe('t1','r1','first');await observe('t1','r2','retry');await observe('t2','r1','same-run');
  const first=await f.ask('evolve');
  assert.equal(first.summary.recurrences,0);assert.equal(first.summary.judged,0);
  await observe('t3','independent','third');
  await scopeLedger(f.home,f.root,'project').transact((state,commit)=>{state.reviewed=123;commit();});
  const result=await f.ask('evolve');
  assert.equal(result.summary.reviewedAt,123);assert.equal(result.summary.recurrences,1);
  assert.equal(result.summary.opportunities,3);
  assert.doesNotMatch(JSON.stringify(result),/private-signal|independent|same-run|workspaceRoot/);
});

test('P4 六种流程额外留出集，空答、恒真、前缀误命中均不能通过',()=>{
  for (const cmd of ['node --test','node --test one.js','npm test','cargo test','pytest','go test ./...']) {
    const family=familyOf(cmd);
    const item=candidate({bindings:[],versions:[]},{family,level:1,proof:[]});
    assert.deepEqual(verifyTransfer(family,q=>choose(item,q)),{positive:2,negative:6,hits:2,errors:0,passed:true});
    for (const selector of [()=>'',()=>item.body,q=>q.includes('复核')?item.body:choose(item,q)])
      assert.equal(verifyTransfer(family,selector).passed,false);
  }
});

test('P4 来源比较只接受唯一登记与两端固定版本，错误来源、响应漂移、撤权和重复回执不交付',async t=>{
  const f=fixture(t);
  let calls=0;
  const reply=async()=>{calls++;return Response.json(body);};
  f.save(source,source);await f.check('dup',reply);f.save(source);
  for (const cmd of [text.replace(head,'main'),text.replace(repo,'other/known'),text.replace(base_sha,head),'请 '+text,text+'\nmore'])
    await f.check('denied',reply,cmd);
  assert.equal(calls,0);
  for (const patch of [{repo:'other/known'},{head:base_sha},{base_commit:{sha:head}},{html_url:'https://example.invalid/'},
    {commits:[{sha:base_sha}]}])
    assert.doesNotMatch(await f.check(JSON.stringify(patch),async()=>Response.json({...body,...patch})),/命中 1/);
  assert.equal(await f.check('revoked',async()=>{f.save();return Response.json(body);}), '');
  f.save(source);
  assert.deepEqual(referenceHistory(f.root,f.home),[]);
  const original=readFileSync(f.file,'utf8');
  assert.match(await f.check('ok',reply),/命中 1/);
  assert.equal(await f.check('ok',reply),'');
  assert.equal(calls,1);
  const report=await f.ask('repo-watch');
  assert.equal(report.total,1);assert.equal(report.items[0].kind,'public');
  assert.equal(report.items[0].head,head.slice(0,12));
  assert.doesNotMatch(JSON.stringify(report),/NEVER_REPORT|test.js|ignore.md/);
  assert.equal(readFileSync(f.file,'utf8'),original);
  f.save({...source,tracked_paths:['docs/']});
  assert.equal((await f.ask('repo-watch')).total,0);
});

test('P4 请求丢失、重复投递或中途撤销时不重复联网，未决记录不当作已比较',async t=>{
  const f=fixture(t);
  f.save(source);
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  let calls=0;
  const request=async()=>{calls++;started.resolve();await gate.promise;throw new Error('lost');};
  const first=f.check('same',request);
  await started.promise;
  try {
    assert.equal(await f.check('same',request),'');
    assert.deepEqual(referenceHistory(f.root,f.home),[]);
  } finally {gate.resolve();}
  await first;
  assert.equal(await f.check('same',request),'');
  assert.equal(calls,1);
  const data={...body,commits:[{sha:head}]};
  delete data.head;delete data.repo;
  assert.match(await f.check('next',async()=>Response.json(data)),/命中 1/);
  const history=referenceHistory(f.root,f.home);
  assert.equal(history.length,1);
  assert.equal(history[0].kind,'public');
});

test('P4 联网须核原始用户，伪造来源、合成消息、开关关闭和工作区漂移均不请求',async t=>{
  const f=fixture(t);f.save(source);
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json(body);});
  t.after(f.listen());
  const send=async(id,patch={},edit=()=>{})=>{
    const message={id,role:'user',source:{kind:'user'},content:text,...patch};
    return f.hooks.get('agent/pre-step')({agent:f.agent,messages:[message]},async()=>{
      edit(message);return {kind:'enter',messages:[message]};
    });
  };
  await send('synthetic',{synthetic:true});
  await send('tool',{source:{kind:'user',toolCallId:'forged'}});
  await send('mutated',{},m=>{m.synthetic=true;});
  await send('quoted',{content:'> '+text});
  await send('changed',{},()=>{f.session.header.cwd=f.home;});
  f.session.header.cwd=f.root;
  f.settings.officialSkills.repoWatch=false;await send('off');
  assert.equal(calls,0);
  f.settings.officialSkills.repoWatch=true;
  await send('real');await send('real');
  assert.equal(calls,1);
  assert.equal((await f.ask('repo-watch')).total,1);
});
