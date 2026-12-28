import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,mkdirSync,writeFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { tmpdir } from 'node:os';
import { createUsageAggregator } from '../src/dsh/usage/aggregator.mjs';
import { createProbeHandler } from '../src/dsh/rpc/probe-rpc.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'tg-hints-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const put=(path,body)=>{mkdirSync(dirname(join(root,path)),{recursive:true});writeFileSync(join(root,path),body);};
  return {root,put};
}

function usage(t,traffic=false) {
  const {root}=fixture(t);
  const nowMs = new Date(2026, 11, 23, 12).getTime();
  const headers=['apple','pear','plum','lime'].map((id,i)=>({
    header:{version:4,id,createdAt:nowMs-(i===3?86400000:0),
      cwd:['/one/common','/two/common','/one/common',undefined][i]},
  }));
  const agg=createUsageAggregator({dshHome:root,ctx:{
    sessionQuery:{listSessions:async()=>headers},
    sessionProjectionCache:{checkpointRowsForHeader({id}){
      const totals={uncachedInputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:{apple:2,pear:8,plum:5,lime:97}[id]};
      if (traffic) Object.assign(totals,id==='lime'?{cacheReadTokens:4,cacheWriteTokens:1}:
        {cacheReadTokens:1,cacheWriteTokens:1,uncachedInputTokens:3});
      return {tokenUsage:{ver:2,seq:1,val:{totals}}};
    }},
  }});
  t.after(()=>agg.dispose());
  return query=>agg.getOverview(query,{nowMs});
}

test('H51 directory scope is applied before ranking, daily totals and heatmap',async t=>{
  const get=usage(t), all=await get({limit:1});
  assert.equal(all.summary.totalTokens,112);
  assert.equal(all.directories.length,3);
  const common=all.directories.filter(d=>d.label==='common');
  assert.equal(common.length,2);
  assert.notEqual(common[0].id,common[1].id);
  const scoped=await get({directoryId:common[0].id});
  assert.equal(scoped.summary.totalTokens,7,'wrong scope total');
  assert.equal(scoped.heatmap.totalTokens,7);
  assert.equal(scoped.sessions.totalInRange,2);
  assert.equal((await get({directoryId:'unassigned'})).summary.totalTokens,97);
  const stale=await get({directoryId:'0'.repeat(64)});
  assert.equal(stale.sessions.items.length,0,'stale directory broadened');
  await assert.rejects(get({directoryId:'../demo'}),/directory/);
});
test('H52 session heat levels use active session counts instead of token volume',async t=>{
  const all=await usage(t)({});
  const [light,hot]=all.heatmap.days.slice(-2);
  assert.equal(all.heatmap.maxSessions,3);
  assert.ok(light.totalTokens>hot.totalTokens);
  assert.equal(light.sessionLevel,2,'wrong daily count level');
  assert.equal(hot.sessionLevel,4);
  assert.equal(all.heatmap.sessionDays,2);
});
test('P09 restrict package operations to the host plugin manager',async()=>{
  let attempts=0;
  const probe=createProbeHandler({pluginManager:{update(){attempts++;},install(){attempts++;}}});
  for (const method of ['probe.update','probe.install','plugin.update','plugin.remove']) {
    const result=await probe(method,{confirmed:true});
    assert.equal(result.ok,false,'accepted host-only operation');
    assert.equal(result.error.code,'tiangong/unknown-method');
  }
  assert.equal(attempts,0);
  assert.equal((await probe('probe.ping',{})).ok,true);
});

test('H53 request is explicit, pinned and path exclusions take priority',async t=>{
  const {root,put}=fixture(t);
  const {checkPublicReference,publicComparison}=await import('../src/dsh/context/references.mjs');
  const repo='test-org/project',base_sha='a'.repeat(40),head='b'.repeat(40);
  const cmd='/repo-watch check '+repo+'@'+base_sha+'...'+head;
  const body={base_commit:{sha:base_sha},head,repo,status:'ahead',ahead_by:2,files:[
    {filename:'docs/external.md',previous_filename:'src/example.mjs',status:'renamed'},
    {filename:'src/control.mjs',status:'modified'},
    {filename:'src/ignore/sample.mjs',status:'added'},
  ]};
  put('.tiangong-dsh/repo-watch.json',JSON.stringify({schemaVersion:1,repos:[
    {repo,base_sha,tracked_paths:['src/'],exclude_paths:['src/ignore/']},
  ]}));
  let calls=0;
  const request=async(url,options)=>{
    calls++;
    assert.equal(url,'https://api.github.com/repos/'+repo+'/compare/'+base_sha+'...'+head);
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    return Response.json(body);
  };
  for (const input of ['example '+cmd,'> '+cmd,'    '+cmd,'\t'+cmd,cmd+'\nother',cmd.replace(repo,'../test'),cmd+'?secret']) {
    assert.equal(publicComparison(input),undefined);
  }
  assert.match(await checkPublicReference(root,cmd.replace(base_sha,'c'.repeat(40)),null,request),/未联网/);
  assert.equal(calls,0);
  const answer=await checkPublicReference(root,cmd,null,request);
  assert.match(answer,/命中 2 个文件/,'wrong matched files');
  assert.match(answer,/改名 1/);
  assert.doesNotMatch(answer,/control.mjs|external.md/);
  assert.equal(calls,1);
  put('.tiangong-dsh/repo-watch-diff.json',JSON.stringify(body));
  assert.match(await checkPublicReference(root,cmd.replace('check','local'),null,request),/未联网.*命中 2/);
  assert.equal(calls,1,'offline comparison made a request');
  assert.match(await checkPublicReference(root,cmd,null,async()=>new Response('denied',{status:403})),/未完成/);
  assert.match(await checkPublicReference(root,cmd,null,async()=>Response.json({...body,base_commit:{sha:head}})),/未完成/);
  assert.match(await checkPublicReference(root,cmd,null,async()=>new Response(' '.repeat(2097153))),/未完成/);
});

test('H57 first-step snapshot can follow an explicit local comparison, other messages cannot',async t=>{
  const {root,put}=fixture(t);
  const {installContext}=await import('../src/dsh/context/hooks.mjs');
  const repo='test-org/project',base_sha='a'.repeat(40),head='b'.repeat(40);
  const cmd='/repo-watch local '+repo+'@'+base_sha+'...'+head;
  put('.tiangong-dsh/repo-watch.json',JSON.stringify({schemaVersion:1,repos:[{repo,base_sha}]}));
  put('.tiangong-dsh/repo-watch-diff.json',JSON.stringify({repo,base_commit:{sha:base_sha},head,
    status:'ahead',ahead_by:1,files:[{filename:'src/app.js',status:'added'}]}));
  const hooks=new Map(),ctx={on(key,fn){hooks.set(key,fn);return ()=>hooks.delete(key);}};
  put('tiangong/personal/watch.md','## LocalWatch\n<!-- tg: keywords=project; mode=content -->\nLocalWatchBody');
  let enabled=false, revoke=false;
  t.after(installContext(ctx,{dshHome:root,store:{getSettingsSnapshot:()=>{
    const snapshot={memory:{enabled}};
    if (revoke) queueMicrotask(()=>{enabled=false;});
    return snapshot;
  }},tracker:{getCurrentTurn:()=>1}}));
  const snapshot={role:'user',source:{kind:'runtime-context',form:'snapshot'}};
  async function pre(suffix,input=cmd,mutate=false) {
    const session={id:'watch',header:{cwd:root}};
    const human={id:'id',role:'user',source:{kind:'user'},content:cmd};
    const request={session,messages:[{...human,content:input}]};
    return JSON.stringify(await hooks.get('agent/pre-step')(request,async()=>{
      if (mutate) request.messages[0].content=cmd;
      return {kind:'enter',messages:[human,...[suffix].flat()]};
    }));
  }
  assert.doesNotMatch(await pre(snapshot,'changed',true),/本地比较文件/);
  assert.match(await pre(snapshot),/本地比较文件.*命中 1/,'missed snapshot comparison');
  const instructions={role:'user',source:{kind:'agent-instructions',form:'instructions'}};
  const catalog={role:'user',source:{kind:'skill-catalog',form:'catalog'}};
  assert.match(await pre([snapshot,instructions,catalog]),/本地比较文件.*命中 1/);
  assert.doesNotMatch(await pre([instructions,catalog],'changed'),/本地比较文件/);
  assert.doesNotMatch(await pre({...catalog,source:{kind:'skill-catalog',form:'notice'}}),/本地比较文件/);
  assert.doesNotMatch(await pre({...snapshot,source:{kind:'other',form:'notice'}}),/本地比较文件/);
  assert.doesNotMatch(await pre(snapshot,'other'),/本地比较文件/);
  enabled=true;
  assert.match(await pre(snapshot),/LocalWatchBody/);
  revoke=true;
  assert.doesNotMatch(await pre(snapshot),/LocalWatchBody/);
});

test('H54 skill audit detects unresolved local links and ignores fenced samples',async t=>{
  const {root,put}=fixture(t);
  const {skillAudit}=await import('../src/dsh/context/advice.mjs');
  const header='---\nname: demo\ndescription: shared description\n---\n';
  put('skills/a/SKILL.md',header+'[ok](ref.md#id) [bad](missing.md)\n~~~lang\n[bad](fake.md)\n~~~\n');
  put('skills/a/ref.md','## id');
  put('skills/b/SKILL.md',header.replace('demo','sibling')+'[web](https://example.org)\n');
  const result=skillAudit(root);
  assert.match(result,/本地文件链接不可用 1 处/,'lost missing local link');
  assert.match(result,/触发说明重复/);
  assert.doesNotMatch(result,/missing\.md|fake\.md|example\.org/);
});

test('H55 adjacent days compare cache rates only with measured input',async t=>{
  const days=(await usage(t,true)({})).heatmap.days;
  assert.equal(days.at(-2).changeFromYesterday,null);
  assert.equal(days.at(-1).hitRate,0.2);
  assert.ok(Math.abs(days.at(-1).changeFromYesterday+0.6)<1e-9,'wrong hit rate delta');
  assert.equal((await usage(t)({})).heatmap.days.at(-1).hitRate,null);
});

test('H56 declared foreground verification rejects injected environment and mismatched result cwd',async t=>{
  const {root,put}=fixture(t);
  const {installContext}=await import('../src/dsh/context/hooks.mjs');
  const session={id:'cwd',header:{cwd:root}},events=new Map();
  const ctx={on(name,fn){events.set(name,fn);return ()=>events.delete(name);}};
  let promotions=0;
  const tracker={getCurrentTurn:()=>1,getTurnActivity:()=>({writeSeq:1,writeAnchor:'a'}),recordVerification(){promotions++;}};
  t.after(installContext(ctx,{store:{},tracker}));
  const command='npm run check:live';
  put('docs/test-tiers.json',JSON.stringify({tiers:{t3:{entryPoints:[command]}}}));
  async function attempt(cwd,args={}) {
    const exec={session,name:'pwsh',arguments:{command,...args}};
    const result={isError:false,value:{kind:'foreground',exitCode:0,cwd,timedOut:false,aborted:false,
      stdout:{text:'success',truncated:false},stderr:{text:'',truncated:false}}};
    await events.get('tools/execute')(exec,async()=>result);
    await events.get('tools/post-execute')(exec,result,async()=>({kind:'accept'}));
    events.get('tools/result')(exec,result);
  }
  await attempt(dirname(root));
  assert.equal(promotions,0,'wrong directory promoted');
  await attempt(root,{env:{MODE:'fake'}});
  assert.equal(promotions,0);
  await attempt(root);
  assert.equal(promotions,1);
});

function legacyOverview(t, rows) {
  const {root}=fixture(t);
  const nowMs=new Date(2026,11,23,12).getTime();
  const agg=createUsageAggregator({dshHome:root,ctx:{
    sessionQuery:{listSessions:async()=>[{header:{version:4,id:'legacy',createdAt:nowMs,cwd:'/initial/project'}}]},
    sessionProjectionCache:{checkpointRowsForHeader:()=>rows},
  }});
  t.after(()=>agg.dispose());
  return query=>agg.getOverview({range:'7d',...query},{nowMs});
}

test('R10 旧版多模型补齐档位后可按实际组合筛选',async t=>{
  const get=legacyOverview(t,{
    modelSelection:{ver:3,seq:1,val:{lastUsed:{model:'A',reasoningEffort:'high'}}},
    tiangongUsage:{ver:1,seq:1,val:{totals:{uncachedInputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:15},stepCount:2,
      byModel:{A:{outputTokens:10,steps:1},B:{outputTokens:5,steps:1}},
      byDay:{'2026-12-23':{outputTokens:15,steps:2}}}},
  });
  const all=await get({});
  assert.equal(all.summary.totalTokens,15);
  assert.equal((await get({model:'B',reasoningEffort:'unspecified'})).sessions.items.length,1);
  assert.equal((await get({model:'B',reasoningEffort:'high'})).sessions.items.length,0);
  assert.equal(all.reasoningEfforts.find(e=>e.effort==='high')?.totalTokens,10);
});

test('R10 目录标签始终来自起始目录，未知推理步数在分组中守恒',async t=>{
  const get=legacyOverview(t,{
    workingDirectory:{ver:3,seq:2,val:'/other/later'},
    sessionStats:{ver:1,seq:1,val:{steps:2}},
    tokenUsage:{ver:2,seq:1,val:{totals:{uncachedInputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:5}}},
  });
  const all=await get({});
  assert.equal(all.summary.unknownReasoningSteps,2);
  assert.equal(all.models[0].unknownReasoningSteps,2);
  assert.equal(all.reasoningEfforts[0].unknownReasoningSteps,2);
  assert.equal(all.directories[0].label,'project');
});
