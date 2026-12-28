import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, linkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { parseBoard, taskBoard, projectEntries, verifyPaths, declaredCommand, principles } from '../src/dsh/context/inputs.mjs';
import { installContext, commandHints, scopedVerification } from '../src/dsh/context/hooks.mjs';
import { installVerification } from '../src/dsh/guards/verification.mjs';
import { sections, ruleContext, withPersonalSearch } from '../src/dsh/context/personal.mjs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'tg-case-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  function put(name,value) {
    const path=join(root,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,value);
    return path;
  }
  const tiers=(...entryPoints)=>put('docs/test-tiers.json',JSON.stringify({tiers:{t3:{entryPoints}}}));
  const hooks=new Map(),logs=[],settings={memory:{},guards:{}};
  const ctx={on(key,fn){hooks.set(key,fn);return ()=>hooks.delete(key);}};
  const input=createSessionInputTracker({});
  const tracker={...input,promotions:0,recordVerification(...args){
    tracker.promotions++;
    return input.recordVerification(...args);
  }};
  const session={id:'evo',header:{cwd:root}};
  const agent={session};
  tracker.noteTurnStart(session,1);
  const dispose=installContext(ctx,{store:{getSettingsSnapshot:()=>settings},dshHome:root,tracker,
    audit:{record:entry=>logs.push(entry),isRuleSilenced:()=>false}});
  t.after(dispose);
  const pre=async()=>{
    const messages=[{id:'test',role:'user',content:'help',source:{kind:'user'}}];
    const decision=await hooks.get('agent/pre-step')({agent,messages},async()=>({kind:'enter',messages}));
    return {...decision,messages:decision.messages.slice(1)};
  };
  const write=()=>tracker.recordSubstantiveWrite(session,{path:'src/app.js',changedLines:8});
  async function run(change=()=>{},patch={},command='npm run check:live') {
    const exec={agent,name:'pwsh',arguments:{command}};
    const result={isError:false,value:{kind:'foreground',exitCode:0,aborted:false,timedOut:false,
      stdout:{text:'checked',truncated:false},stderr:{text:'',truncated:false},...patch}};
    await hooks.get('tools/execute')(exec,async()=>result);
    change();
    await hooks.get('tools/post-execute')(exec,result,async()=>({kind:'accept'}));
    hooks.get('tools/result')(exec,result);
    return tracker.getTurnActivity(session).verification;
  }
  return {root,agent,session,put,tiers,hooks,logs,settings,pre,write,run,dispose,tracker};
}
test('C01 mixed fences do not create tasks',()=>{
  assert.deepEqual(parseBoard('```md\n~~~\n- [ ] hidden\n```\n1. [X] done\n+ [ ] next'),
    {done:1,pending:1,items:['next']},'fenced task leaked');
});
test('C02 native board precedes legacy sources',t=>{
  const {put,root}=fixture(t);
  put('.tiangong/execution-board.md','- [ ] older');
  put('.tiangong/task-board.md','- [ ] prior');
  put('.tiangong-dsh/task-board.md','- [ ] current');
  assert.equal(taskBoard(root).items[0],'current','wrong board precedence');
});
test('C03 bounded board stays accurate',()=>{
  const result=parseBoard('- [ ] sample\n'.repeat(9));
  assert.equal(result.pending,9);
  assert.equal(result.items.length,6,'sample cap drift');
});
test('C04 unsafe boards are ignored',t=>{
  const {put,root}=fixture(t);
  const file=put('outside.md','- [ ] not a board');
  mkdirSync(join(root,'.tiangong-dsh'));
  linkSync(file,join(root,'.tiangong-dsh/task-board.md'));
  assert.equal(taskBoard(root),null);
  put('.tiangong/task-board.md','- [ ] '+'a'.repeat(65536));
  assert.equal(taskBoard(root),null,'oversized file accepted');
});
test('C05 only real compaction restores task hints once',async t=>{
  const {hooks,put,session,pre}=fixture(t);
  put('.tiangong-dsh/task-board.md','- [ ] decompress');
  assert.equal((await pre()).messages.length,0);
  hooks.get('session/event')(session,{type:'compaction/end'});
  assert.match(JSON.stringify(await pre()),/decompress/,'missing compaction notice');
  assert.equal((await pre()).messages.length,0);
});
test('C06 remote roots cannot expose personal rules or board',async t=>{
  const {hooks,put,session,pre}=fixture(t);
  put('tiangong/personal/rules.md','## Preview\nSensitive details');
  session.header.host='remote';
  hooks.get('session/event')(session,{type:'compaction/end'});
  assert.equal((await pre()).messages.length,0,'remote context exposed');
});
test('C07 turn closure is idempotent',async t=>{
  const {agent,write,put,hooks,logs}=fixture(t);
  put('.tiangong/task-board.md','- [ ] not closed');
  write();
  for(let i=0;i<2;i++) await hooks.get('agent/turn-stopping')({agent,turn:1});
  assert.equal(logs.length,1,'duplicate closure');
});
test('C08 review uses available design and security files',t=>{
  const {root,put}=fixture(t);
  put('docs/DESIGN.md','design'); put('SECURITY.md','policy');
  const hint=commandHints(root,'/review fast');
  assert.match(hint,/单人快速复核/);
  assert.match(hint,/docs\/DESIGN.md、SECURITY.md/,'missing review references');
  assert.doesNotMatch(hint,/PRODUCT.md/);
});
test('C09 repo nested verify skill discovery',t=>{
  const {root,put}=fixture(t);
  put('apps/cli/.claude/skills/verify/SKILL.md','verify');
  put('node_modules/foo/verify/SKILL.md','ignore');
  assert.deepEqual(verifyPaths(root),['apps/cli/.claude/skills/verify/SKILL.md'],'nested verify missing');
});
test('C38 review takes the first safe reference in each group',t=>{
  const {root,put}=fixture(t);
  for (const path of ['PRODUCT.md','SECURITY.md','docs/PRODUCT.md','docs/SECURITY.md','docs/DESIGN.md','DESIGN.md']) put(path,'ref');
  assert.deepEqual(principles(root),['docs/PRODUCT.md','DESIGN.md','docs/SECURITY.md'],'missed docs priority');
  const overrides=['.tiangong/PRODUCT.md','.tiangong/design-system.md','.tiangong/SECURITY.md'];
  for (const path of overrides) put(path,'override');
  assert.deepEqual(principles(root),overrides);
});
test('C39 verification follows both changed packages before their shared ancestors',t=>{
  const {root,put}=fixture(t);
  const refs=['apps/web/.agents/skills/verify/SKILL.md','apps/api/skills/verify/SKILL.md','apps/.claude/skills/verify/SKILL.md'];
  for(const path of [...refs,'skills/verify/SKILL.md','other/.tiangong/skills/verify/SKILL.md']) put(path,'ref');
  const files=['apps/web/src/view.js',join(root,'apps/api/src/server.js'),'../other/escape.js'];
  assert.deepEqual(verifyPaths(root,files),refs,'wrong nearest skills');
  assert.deepEqual(verifyPaths(root,['../escape.js']),['skills/verify/SKILL.md']);
  assert.doesNotMatch(commandHints(root,'/verify',files),/other\//);
});
test('C40 verification hints remember only accepted writes in the same session turn',t=>{
  const {tracker,agent,session,root}=fixture(t);
  const scoped=scopedVerification({},tracker);
  const exec={name:'write',agent,arguments:{file_path:'pkg/a.js',content:'let a=1;'}};
  scoped.observeSuccessfulTool(exec,{isError:true});
  assert.deepEqual(scoped.recent(session,root),[]);
  assert.equal(scoped.observeSuccessfulTool(exec,{isError:false}),true);
  assert.deepEqual(scoped.recent(session,root),['pkg/a.js']);
  assert.deepEqual(scoped.recent({...session},root),[]);
  assert.deepEqual(scoped.recent(session,root+'-other'),[]);
  tracker.noteTurnStart(session,2);
  assert.deepEqual(scoped.recent(session,root),[],'old write paths survived');
});
test('C10 t3 excludes build, unit, serve, temp and empty commands',t=>{
  const {root,tiers}=fixture(t);
  tiers('npm run build && npm.cmd run check:live','npm test','npm run dev','node tmp/smoke.mjs',
    'dotnet test --filter Category=Live','npm run check:live --help','');
  assert.deepEqual(projectEntries(root),['npm run check:live','dotnet test --filter Category=Live'],'invalid t3 classification');
});
test('C11 duplicate config keys do not authorize an entry',t=>{
  const {put,root}=fixture(t);
  put('docs/test-tiers.json','{"tiers":{},"tiers":{"t3":{"entryPoints":["npm run check:live"]}}}');
  assert.deepEqual(projectEntries(root),[],'ambiguous t3');
});
test('C12 foreground direct t3 updates only turn reminder',async t=>{
  const {write,tiers,run}=fixture(t);
  tiers('npm run check:live');write();
  assert.equal(await run(),'live','valid t3 ignored');
});
test('C13 stale or unsuccessful runs cannot promote',async t=>{
  const {write,tiers,run,tracker}=fixture(t);
  tiers('npm run check:live');write();
  assert.equal(await run(write),'none','old anchor promoted');
  assert.equal(tracker.promotions,0,'old anchor promoted');
  for(const patch of [{exitCode:1},{timedOut:true},{aborted:true},{kind:'background'},{sandbox:{denied:true}},
      {stdout:{text:'1 failed'}},{status:'running'}]) assert.equal(await run(undefined,patch),'none');
  assert.equal(await run(()=>tiers('npm run other:live')),'none','changed policy accepted');
});
test('C14 wrong workspace t3 rejected',t=>{
  const {root,tiers}=fixture(t);
  tiers('npm run check:live');
  const cmd={name:'pwsh',arguments:{command:'npm run check:live',workdir:'../other'}};
  assert.equal(declaredCommand(root,cmd),'','foreign workspace promoted');
});
const personal='# Guide\n<!-- tg: hosts=dsh; keywords=SQL -->\n## Database\nUse transactions.\n## Ops\n<!-- tg: mode=pointer -->\ninternal-only';
test('C15 metadata immediately below H1 is inherited',()=>{
  assert.equal(sections('guide.md',personal.replace('dsh','codex')).length,0,'foreign host included');
});
test('C16 environment pointer never emits body',()=>{
  const index=sections('guide.md',personal);
  const result=ruleContext(index,'SQL',true);
  assert.equal(index.find(item=>item.title==='Ops').body,'','pointer exposed in index');
  assert.match(result,/guide\.md:5-7/);
  assert.doesNotMatch(result,/internal-only/,'pointer exposed');
});
test('C17 directory only shows compact titles before trigger',()=>{
  const index=sections('guide.md',personal);
  assert.doesNotMatch(ruleContext(index,'mysql',true),/transactions/,'partial word triggered');
  assert.match(ruleContext(index,'SQL',false),/transactions/,'acronym missed');
});
test('C18 search exposes read-only line references with isolation',async t=>{
  const {root,put}=fixture(t);
  put('tiangong/personal/guide.md',personal);
  const service=withPersonalSearch({async search(){return {items:[],total:0};}},root,{});
  const result=await service.search({query:'SQL',scope:'all',limit:2});
  assert.equal(result.items.length,2);
  assert.ok(result.items.every(it=>it.readOnly),'personal results writable');
  assert.equal((await service.search({query:'SQL',scope:'project'})).total,0);
  assert.doesNotMatch(JSON.stringify(result),/internal-only/);
});
test('C19 secrets excluded even from the title index',async t=>{
  const {put,pre}=fixture(t);
  put('tiangong/personal/guide.md','## PrivateData\napi_key = sk-'+'abcdef013579'.repeat(4));
  assert.equal((await pre()).messages.length,0,'secret file exposed');
});
test('C20 dispose unregisters all context hooks',t=>{
  const {hooks,dispose}=fixture(t);
  assert.equal(hooks.size,6);dispose();dispose();
  assert.equal(hooks.size,0,'registered callback survived');
});

test('C21 pointer aliases lock the index, prompt and tool',async t=>{
  const {put,root}=fixture(t);
  for (const [file,header] of [
    ['guide.md','<!-- tg-meta: mode=pointer -->'], ['quoted.md','---\nmode: "pointer"\n---'],
    ['ops.md',''],['notes/tips.md',''],['section.md','---\nsensitive: "true"\n---'],
  ]) put('tiangong/personal/'+file,header+'\n## Database\nInternalHostName');
  const result=await withPersonalSearch({async search(){return {items:[],total:0};}},root,{}).search({query:'Database',limit:10});
  assert.equal(result.total,5);
  assert.doesNotMatch(JSON.stringify(result),/InternalHostName/,'sensitive alias leaked');
  assert.doesNotMatch(ruleContext(sections('guide.md','<!-- tg-meta: mode=pointer -->\n## Database\nInternalHostName'),'Database',true),/InternalHostName/);
});
test('C22 foreign hosts in YAML sequences are excluded',()=>{
  for (const hosts of ['[codex]', '\n  - "codex"', '[claude-code]']) {
    assert.equal(sections('guide.md','---\nhosts: '+hosts+'\n---\n## Database\nInternalHostName').length,0,'foreign metadata leaked');
  }
});
test('C23 no positive result on HTTP failure or empty output',async t=>{
  const {run,write,tiers}=fixture(t);
  write();tiers('npm run check:live');
  for (const text of ['HTTP/1.1 500 Internal Server Error','HTTP 404','', 'No tests found']) {
    assert.equal(await run(undefined,{stdout:{text,truncated:false}}),'none','failed endpoint counted');
  }
});
test('C24 project declarations reject foreign or no-op invocations',t=>{
  const {root,tiers}=fixture(t);
  const ok='node dist/verification-cli.mjs test-plan --workspace . --compact';
  tiers('npm --prefix /other run check:live','node /external/smoke.mjs','npm run check:live --if-present',ok);
  assert.deepEqual(projectEntries(root),[ok],'unbounded invocation listed');
});
test('C25 built-in browser results must belong to the same root',async t=>{
  const {agent,write,tracker,session}=fixture(t);
  const handlers = new Map();
  const ctx={on(key,fn){handlers.set(key,fn);return ()=>handlers.delete(key);}};
  t.after(installVerification(ctx,{store:{},sessionInputTracker:scopedVerification(ctx,tracker)}));
  write();
  for (const workdir of ['../other','.']) {
    const exec={agent,name:'pwsh',arguments:{command:'npx playwright test',workdir}};
    await handlers.get('tools/execute')(exec,async()=>{});
    const raw={isError:false,value:{kind:'foreground',exitCode:0,aborted:false,timedOut:false,
      stdout:{text:'1 passed (1s)',truncated:false},stderr:{text:'',truncated:false}}};
    await handlers.get('tools/post-execute')(exec,raw,async()=>({kind:'accept'}));
    handlers.get('tools/result')(exec,raw);
    assert.equal(tracker.getTurnActivity(session).verification,workdir==='.'?'live':'none','foreign browser result');
  }
});

test('C26 user input precedes user/message in real DSH step order',async t=>{
  const {agent,hooks,tracker,session}=fixture(t);
  const user={role:'user',id:'new',source:{kind:'user'},content:[{type:'text',text:'/review fast'}]};
  const enter=()=>hooks.get('agent/pre-step')({agent},async()=>({kind:'continue',messages:[user]}));
  const reply=await enter();
  assert.match(JSON.stringify(reply),/单人快速复核/,'first request ignored');
  assert.equal(tracker.getAuthorizedUserInput(session),'');
  assert.equal((await enter()).messages.length,1);
});

test('C27 plugin input must not activate a hint',async t=>{
  const {agent,hooks}=fixture(t);
  const plugin={role:'user',source:{kind:'other-plugin'},content:'/review fast'};
  const result=await hooks.get('agent/pre-step')({agent},async()=>({kind:'continue',messages:[plugin]}));
  assert.equal(result.messages.length,1,'synthetic instruction used');
});

test('C28 failed compaction cannot restore a board',async t=>{
  const {session,pre,hooks,put}=fixture(t);
  put('.tiangong-dsh/task-board.md','- [ ] unfinished');
  hooks.get('session/event')(session,{type:'compaction/end',data:{error:'interrupted'}});
  assert.equal((await pre()).messages.length,0,'failed compaction restored');
});
test('C29 failed cleanup rejects after remaining handlers are removed',async()=>{
  const released=[];
  const stop=installContext({on(name){return ()=>{
    if (name==='agent/pre-step') throw new Error('test cleanup');
    released.push(name);
  };}},{});
  await assert.rejects(stop(),/Incomplete project context cleanup/,'lost disposal error');
  assert.equal(released.length,5);
});
test('C30 confidentiality notice applies across headings',()=>{
  for(const prefix of ['# Guide\n不要外传','勿外传','\n'.repeat(30)+'不要外传']) {
    const index=sections('guide.md',prefix+'\n## Database\nInternalHostName');
    assert.equal(index.at(-1).body,'','file sensitivity ignored');
  }
});
test('C31 reject build and foreign workspace arguments',t=>{
  const {root,tiers}=fixture(t);
  tiers('node scripts/live.mjs --workspace=../other','node dist/build-cli.mjs build','node scripts/live.mjs --dir=tmp/other');
  assert.deepEqual(projectEntries(root),[],'unsafe CLI classified');
});
test('C32 declared playwright cannot promote missing test reports',async t=>{
  const {write,run,tiers}=fixture(t);
  const cmd='npx playwright test';
  tiers(cmd);write();
  assert.equal(await run(undefined,{},cmd),'none','browser output not verified');
  assert.equal(await run(undefined,{stdout:{text:'1 flaky',truncated:false}},cmd),'none');
});
test('C33 downstream removed messages stay empty after compaction',async t=>{
  const {put,agent,session,hooks}=fixture(t);
  put('.tiangong-dsh/task-board.md','- [ ] blocked');
  hooks.get('session/event')(session,{type:'compaction/end'});
  const decision={kind:'enter',messages:[]};
  const actual=await hooks.get('agent/pre-step')({agent,step:1,messages:[{role:'user'}]},async()=>decision);
  assert.equal(actual,decision,'revived empty request');
});
test('C34 conflicting HTTP status wins over browser success text',async t=>{
  const {agent,write,tracker,session}=fixture(t);
  const listeners=new Map();
  const ctx={on(name,fn) {
    if (!listeners.has(name)) listeners.set(name,new Set());
    const set=listeners.get(name);
    set.add(fn);
    return ()=>set.delete(fn);
  }};
  const scoped=scopedVerification(ctx,tracker);
  const independent=scopedVerification(ctx,{recordVerification:()=>true});
  const rejected={agent,name:'pwsh',arguments:{command:'npx playwright test'}};
  independent.inspectResult(rejected,{isError:false,value:{kind:'foreground',exitCode:0,aborted:false,timedOut:false,
    stdout:{text:'HTTP/1.1 500\n1 passed (1s)',truncated:false},stderr:{text:'',truncated:false}}});
  assert.equal(independent.recordVerification(rejected,'live'),false,'ambiguous browser pass');
  t.after(installContext(ctx,{store:{},tracker:scoped}));
  t.after(installVerification(ctx,{store:{},sessionInputTracker:scoped}));
  write();
  for (const status of [500,200]) {
    const exec={agent,name:'pwsh',arguments:{command:'npx playwright test'}};
    for (const start of listeners.get('tools/execute')) await start(exec,async()=>{});
    const raw={isError:false,value:{
      kind:'foreground',exitCode:0,aborted:false,timedOut:false,
      stdout:{text:'HTTP/1.1 '+status+'\n1 passed (1s)',truncated:false},stderr:{text:'',truncated:false}}};
    for (const post of listeners.get('tools/post-execute')) await post(exec,raw,async()=>({kind:'accept'}));
    for (const observe of listeners.get('tools/result')) observe(exec,raw);
    assert.equal(tracker.getTurnActivity(session).verification,status===500?'none':'live','ambiguous browser pass');
  }
});
test('C35 skill audit identifies duplicates without returning bodies',t=>{
  const {root,put}=fixture(t);
  const text='---\nname: sample\ndescription: sample\n---\nopaque content';
  put('skills/first/SKILL.md',text);
  put('skills/second/SKILL.md',text);
  const answer=commandHints(root,'/skill-craft audit');
  assert.match(answer,/正文重复/,'duplicate skill body missed');
  assert.match(answer,/同名/);
  assert.doesNotMatch(answer,/opaque content/);
});
test('C36 test plan respects path domains and budgets',t=>{
  const {root,put}=fixture(t);
  put('docs/test-tiers.json',JSON.stringify({tiers:{t0:{command:'npm test',budgetMs:5000},
    t1:{domains:[{paths:['src/**'],command:'npm run related'}]},
    t2:{web:{paths:['web/**'],command:'npm run web'}}}}));
  const answer=commandHints(root,'/test-craft src/main.js');
  assert.match(answer,/npm run related/,'matched domain omitted');
  assert.doesNotMatch(answer,/npm run web/);
  assert.match(answer,/5000 ms/);
});
test('C37 repo-watch reads pinned local references only',t=>{
  const {root,put}=fixture(t);
  const repos=[{repo:'example/main',base_sha:'a'.repeat(40),tracked_paths:['src/','../other']},
    {repo:'example/unpinned',base_sha:'main'}];
  put('.tiangong/repo-watch.json',JSON.stringify({schemaVersion:1,repos}));
  const answer=commandHints(root,'/repo-watch');
  assert.match(answer,/example\/main/);
  assert.doesNotMatch(answer,/unpinned|other/,'untrusted baseline displayed');
});
