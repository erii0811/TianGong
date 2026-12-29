import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {knowledgeTool} from '../src/dsh/knowledge/tool.mjs';
import {createEngineeringService} from '../src/dsh/engineering/service.mjs';
import {blindBrief,priority,rememberReview} from '../src/dsh/engineering/assurance.mjs';
import {workspaceIdentity} from '../src/dsh/engineering/claims.mjs';
import {evaluate} from '../src/dsh/engineering/evidence.mjs';
import {indexScope,indexVersion} from '../src/dsh/engineering/index-scope.mjs';
import {digest} from '../src/dsh/engineering/ledger.mjs';

function setup(t) {
  const lab=mkdtempSync(join(realpathSync(tmpdir()),'tg-assurance-')),root=join(lab,'workspace'),home=join(lab,'home');
  for(const path of [home,root])mkdirSync(path);
  t.after(()=>rmSync(lab,{recursive:true,force:true,maxRetries:3}));
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','commit.gpgsign=false',
    '-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','user.name=fixture',
    '-c','user.email=fixture@example.invalid',...args],{cwd:root,windowsHide:true,stdio:'pipe',
    env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k))),
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',HOME:home,USERPROFILE:home}});
  const put=(name,text)=>writeFileSync(join(root,name),text);
  git('init','--quiet');
  put('a.js','const permission = true; // NEVER_SHOW\n');
  put('b.js','export const label = 1;\n');
  put('fixture.test.mjs','export const fixture = true;\n');
  git('add','--','a.js','b.js','fixture.test.mjs');
  git('commit','-qm','fixture');
  put('a.js','export const value=1;\n');
  put('b.js',"export const attr = 'aria-label';\n");
  const stage=()=>git('add','--','a.js','b.js');
  stage();
  const command='node --test fixture.test.mjs',workspaceId='fixture';
  const target={command,workspaceId,workspaceRoot:root,confirmed:true};
  const session={id:'main',header:{cwd:root}},agent={id:'main',session};
  const ctx={agents:{get:()=>agent},workspaceRegistry:{get:id=>({id,path:root})}};
  const settings={review:true,testCraft:true,uiCraft:true};
  const store={backend:'memory',ready:async()=>{},getSettingsSnapshot:()=>({officialSkills:settings})};
  const engineering=createEngineeringService(ctx,{store,dshHome:home,defaultWorkspaceRoot:root});
  const tool=knowledgeTool(ctx,{engineering,store,dshHome:home});
  t.after(async()=>{tool.dispose();await engineering.dispose();});
  const call=(action,args={})=>tool.tool.execute({action,...args},{agent});
  function sample() {
    const {index,tasks}=indexScope(root,{confirmed:true,command});
    const task=tasks[0];
    task.indexVersion=indexVersion(index);
    const data={binding:workspaceIdentity(root,workspaceId),reviewScope:{registry:workspaceId,head:index.head},
      tasks,runs:[],accepted:{}};
    return {task,data,state:evaluate(root,data)};
  }
  return {ctx,settings,target,engineering,put,call,session,stage,sample};
}

test('P5 移除鉴权和新增界面行为按真实增删行归类。三项只读共用候选，拒绝传入回执、越权和跨工作区',async t=>{
  const h=setup(t);
  assert.equal((await h.call('review')).summary.reason,'prepare-required');
  await h.engineering.prepare({...h.target,revision:0});
  const review=await h.call('review');
  assert.deepEqual(review.summary.angles,['correctness','access','ui']);
  assert.equal(review.summary.hunks,2);
  assert.ok(!JSON.stringify(review).includes('NEVER_SHOW'));
  assert.equal(review.summary.review,false);
  const plan=await h.call('test-craft'),ui=await h.call('ui-craft');
  assert.deepEqual(plan.summary.layers.map(r=>r.layer),['unit','integration','end-to-end']);
  assert.equal(plan.summary.test,false);
  assert.equal(ui.summary.uiVerified,false);
  assert.deepEqual(ui.summary.required,['keyboard','accessibility','responsive']);
  assert.equal(ui.summary.candidate,plan.summary.candidate);
  assert.equal(review.summary.candidate,plan.summary.candidate);
  assert.equal((await h.call('review',{limit:1})).partial,true);
  await assert.rejects(h.call('review',{review:true}));
  h.settings.uiCraft=false;
  await assert.rejects(h.call('ui-craft'));
  h.session.header.parentSessionId='another';
  await assert.rejects(h.call('review'));
  delete h.session.header.parentSessionId;
  h.ctx.workspaceRegistry.get=()=>undefined;
  await assert.rejects(h.call('test-craft'));
});

test('P5 复核按同一基线跨候选编号排序，测试、HEAD、审批期限变化退回全量，旧证据不转移',t=>{
  const h=setup(t);
  const {data,task,state}=h.sample();
  const original=state.proofs.get(task.id);
  assert.ok(original);
  const review={candidate:original,valid:true,at:Date.now(),expiresAt:Date.now()+10000};
  rememberReview(data,task,state,{workspace:data.binding,review});
  h.put('b.js',"export const attr = 'aria-labelledby';\n");
  h.stage();
  const next=h.sample();
  assert.notEqual(task.id,next.task.id);
  assert.notEqual(original,next.state.proofs.get(next.task.id));
  const rank=base=>priority({...next.data,reviewBase:base},next.task,next.state);
  assert.deepEqual(rank(data.reviewBase),['b.js']);
  assert.deepEqual(rank({...data.reviewBase,expiresAt:Date.now()}),task.files);
  assert.deepEqual(rank(undefined),task.files);
  assert.equal(next.state.tasks[0].canVerify,false);
  const other=structuredClone(next.data);
  other.reviewScope.head=digest('other');
  assert.deepEqual(priority({...other,reviewBase:data.reviewBase},next.task,next.state),task.files);
  h.put('fixture.test.mjs','export const fixture = false;\n');
  const retest=h.sample();
  assert.deepEqual(priority({...retest.data,reviewBase:data.reviewBase},retest.task,retest.state),task.files);
});

test('P5 未暂存漂移、重新暂存和动态依赖均须提示，提示中不含作者意见、历史审查或测试状态',async t=>{
  const h=setup(t);
  const {task}=h.sample();
  const brief=blindBrief({...task,title:'作者赞成',acceptance:'测试通过',summary:'审查无误'},
    {questions:['核对边界']},['b.js']);
  assert.doesNotMatch(brief,/作者赞成|测试通过|审查无误/);
  assert.match(brief,/a\.js/);
  const old=await h.engineering.prepare({...h.target,revision:0});
  h.put('a.js','export function load(id){return import(id)}\n');
  assert.equal((await h.call('review')).summary.reason,'stale');
  h.stage();
  assert.equal((await h.call('test-craft')).summary.reason,'stale');
  await h.engineering.prepare({...h.target,revision:old.revision});
  const updated=await h.call('review');
  assert.ok(updated.partial && updated.summary.dynamicInputs && updated.items.every(f=>f.priority));
});
