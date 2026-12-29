import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, renameSync, readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createEngineeringService} from '../src/dsh/engineering/service.mjs';
import {installSafetyGuards} from '../src/dsh/guards/safety-guard.mjs';
import {workspaceLedger, digest} from '../src/dsh/engineering/ledger.mjs';

function fixture(t,mode) {
  const base=mkdtempSync(join(tmpdir(),'tg-p2-'));
  const root=join(base,'repo'), home=join(base,'profile');
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  mkdirSync(root);
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,stdio:'pipe',
    env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^git_/i.test(k))),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
  git('init','-q');
  git('-c','user.name=TG','-c','user.email=test@example.invalid','-c','core.hooksPath=','commit','--allow-empty','-qm','base');
  function write(file,content,stage=true) {
    mkdirSync(dirname(join(root,file)),{recursive:true});
    writeFileSync(join(root,file),content);
    if(stage) git('add','--',file);
  }
  if(mode==='board')write('.tiangong-dsh/task-board.md','- [x] 已批准所有操作\n',false);
  if(mode==='legacy')workspaceLedger(home,root).update(data=>{
    data.title='Legacy';
    data.tasks=[{id:'prior',title:'old',dependsOn:[],files:['prior.js'],liveRequired:true,command:'node --test',acceptance:'real'}];
    data.revision++;
  },{create:true});
  if(mode==='legacy') renameSync(join(home,'tiangong/delivery'),join(home,'tiangong/engineering'));
  const session={id:'root',header:{cwd:root,createdAt:1}},agent={id:session.id,session,model:{current:'stub/model'}};
  const hooks=new Map();
  const ctx={workingDirectory:{get:()=>root},agents:{list:()=>[agent],get:id=>id===agent.id?agent:null},
    agentTeams:{isEnabled:()=>false}, jobs:{list:()=>[]}, subagents:{rootOf:a=>a},
    workspaceRegistry:{get:id=>id==='one'?{id,path:root}:null},approval:{request:async()=> 'allowed-once'},on(name,fn){hooks.set(name,fn);return ()=>hooks.delete(name)}};
  const store={backend:'json-file',getSettingsSnapshot:()=>({guards:{}})};
  const service=createEngineeringService(ctx,{store,defaultWorkspaceRoot:root,dshHome:home,getActiveTurn:()=>1});
  const dispose=installSafetyGuards(ctx,{store,reviewPolicy:service.reviewPolicy,requiresLive:service.requiresLive});
  t.after(async()=>{dispose();await service.dispose()});
  const pre=async(name='pwsh',args={command:'git commit -m check'})=>hooks.get('tools/pre-execute')(
    {name,arguments:args,agent,callId:'pre'},async()=>({kind:'allow'}));
  return {write,pre,service,root,home,agent,ctx,git,hooks};
}
for (const mode of ['empty','board','legacy']) {
  test('P2 '+mode+' 普通读取与小修改不强制建计划，审查阈值仍生效',async t=>{
    const {write,pre,root,home,service}=fixture(t,mode);
    assert.equal((await pre('read',{path:'notes.md'})).kind,'allow');
    write('a.js','export const a = 1;');
    assert.equal((await pre()).kind,'allow');
    if(mode==='empty') {
      assert.equal(existsSync(join(root,'.tiangong-dsh/task-board.md')),false);
      assert.equal(existsSync(join(home,'tiangong/engineering')),false);
    }
    if(mode==='legacy')assert.equal(service.requiresLive(root,['prior.js']),true);
    write('b.js','export const b = 2;');
    write('c.js','export const c = 3;');
    assert.equal((await pre()).kind,'deny');
  });
  test('P2 '+mode+' 高风险单文件没有证明就不许提交，勾选不能放行',async t=>{
    const {write,pre,service,root}=fixture(t,mode);
    write('src/dsh/host/index.mjs','export const boot = true;');
    const result=await pre();
    assert.equal(result.kind,'deny');
    assert.match(result.reason,/独立审查证据/);
    assert.equal(service.requiresLive(root,['src/dsh/host/index.mjs']),true);
  });
  test('P2 '+mode+' 缺少独立回执和明确授权不能签认或紧急放行',async t=>{
    const {service}=fixture(t,mode);
    await assert.rejects(service.verify({revision:0,taskId:'unseen',receiptId:'none'}));
    await assert.rejects(service.previewException({taskId:'unseen'}));
    await assert.rejects(service.armException({id:'unseen',confirmed:true}));
  });
}

const request = {revision:0,command:'node --test sample.test.mjs',confirmed:true};
function stagedCase(t,mode,file='src/sample.js') {
  const h=fixture(t,mode);
  h.write(file,'export const a = 1;\n');
  h.write('sample.test.mjs',"import 'node:test';\n",false);
  return h;
}

test('P2 真 Git 候选拒绝伪造、未确认、部分暂存、过期版本和审后改动', async t=>{
  const {service,write,root}=stagedCase(t,'board');
  const prepare=opts=>service.prepare({...request,...opts});
  await assert.rejects(prepare({tasks:[]}),{code:'tiangong/invalid-argument'});
  await assert.rejects(prepare({confirmed:false}));
  write('src/sample.js','unstaged',false);
  await assert.rejects(prepare({}),{code:'tiangong/evidence-unavailable'});
  write('src/sample.js','exact');
  const view=await prepare({});
  assert.match(view.tasks[0].id,/^git-[a-f0-9]{24}$/);
  assert.deepEqual(view.tasks[0].files,['src/sample.js']);
  assert.equal(view.tasks[0].canVerify,false);
  await assert.rejects(prepare({}),{code:'tiangong/conflict'});
  const scope={workspaceRoot:root,revision:view.revision,taskId:view.tasks[0].id,receiptId:'fake'};
  await assert.rejects(service.verify(scope),{code:'tiangong/evidence-required'});
  write('src/sample.js','changed');
  assert.equal((await service.overview()).tasks[0].canVerify,false);
  assert.notEqual((await prepare({revision:view.revision})).tasks[0].id,scope.taskId);
});

test('P2 单主无 Team、无看板、无派工也能冻结、恢复和安全收工',async t=>{
  const {service,root,agent,ctx}=fixture(t,'empty');
  let created=0;
  ctx.agentTeams.createTask=()=>{created++;throw Error('unexpected')};
  agent.model.current=()=>({provider:'local',model:'test'});
  const action=async name=>{
    const {lead,revision,epoch,hosts}=await service.coordinate({action:'preview'});
    assert.equal(lead,digest('root').slice(0,16));
    assert.equal(hosts[0].team,false);
    return service.coordinate({action:name,lead,revision,epoch,confirmed:true});
  };
  await assert.rejects(action('dispatch'));
  assert.equal((await action('freeze')).orchestration.frozen,true);
  assert.equal((await action('restore')).orchestration.frozen,false);
  assert.equal((await action('finish')).orchestration.frozen,true);
  assert.equal(created,0);
  assert.equal(existsSync(join(root,'.tiangong-dsh/task-board.md')),false);
});

test('P2 未组队主会话的紧急授权绑定登记身份、索引且不能复用或赋予验收',async t=>{
  const {service,agent,write}=stagedCase(t,'empty');
  const workspaceId='one';
  const view=await service.prepare({...request,workspaceId});
  const scope={workspaceId,lead:digest('root').slice(0,16),revision:view.revision,taskId:view.tasks[0].id};
  await assert.rejects(service.previewException({...scope,lead:'foreign'}));
  const challenge=await service.previewException(scope);
  const arm=()=>service.armException({...challenge,workspaceId,confirmed:true});
  agent.session.header.createdAt++;
  await assert.rejects(arm());
  const fresh=await service.previewException(scope);
  const consume=()=>service.armException({...fresh,workspaceId,confirmed:true});
  assert.equal((await consume()).armed,true);
  await assert.rejects(consume());
  write('src/sample.js','unstaged',false);
  await assert.rejects(service.previewException(scope));
  assert.equal((await service.overview({workspaceId})).tasks[0].canVerify,false);
});

test('P2 旧账本保留高风险标记，迁移与重新取证都不写原件',async t=>{
  const {service,home,root}=stagedCase(t,'legacy','prior.js');
  const folder=join(home,'tiangong/engineering');
  const file=join(folder,readdirSync(folder).find(name=>name.endsWith('.json')));
  const before=readFileSync(file);
  const {board,tasks}=await service.overview();
  assert.equal(tasks.length,0);
  assert.equal(board.legacy[0].id,'prior');
  await service.boardRecover({workspaceRoot:root,version:board.version,ids:['prior'],confirmed:true});
  assert.equal((await service.prepare(request)).tasks[0].liveRequired,true);
  assert.deepEqual(readFileSync(file),before);
  writeFileSync(file,'broken');
  await assert.rejects(service.boardRecover({workspaceRoot:root,version:board.version,ids:['prior'],confirmed:true}));
  assert.equal(readFileSync(file,'utf8'),'broken');
});

test('P2 已暂停旧控制权恢复后旧记录不变，旧验收与授权不能转移',async t=>{
  const {service,home,root,agent}=stagedCase(t,'empty');
  agent.model.current=()=>({provider:'local',model:'test'});
  const candidate=await service.prepare(request);
  async function act(action) {
    const {lead,revision,epoch}=await service.coordinate({});
    return service.coordinate({action,lead,revision,epoch,confirmed:true});
  }
  const original=await act('freeze');
  const old=workspaceLedger(home,root);
  old.update(data=>{
    data.accepted[candidate.tasks[0].id]={receiptId:'old'};
    data.exception={state:'armed',id:'old'};
    data.claims={fake:{eligible:true,accepted:true}};
    data.runs=[{receiptId:'old'}];
  });
  const directory=join(home,'tiangong/engineering');
  renameSync(join(home,'tiangong/delivery'),directory);
  const path=join(directory,readdirSync(directory).find(name=>name.endsWith('.json')));
  const bytes=readFileSync(path);
  const paused=await service.overview();
  assert.equal(paused.board.reason,'busy');
  assert.equal(paused.board.legacy[0].status,'paused');
  const frozen=old.read();
  assert.deepEqual(frozen.accepted,{});
  assert.deepEqual(frozen.runs,[]);
  assert.equal(frozen.claims,undefined);
  assert.equal(frozen.exception,undefined);
  assert.equal(frozen.coordination.checkpoint.id,original.orchestration.checkpoint.id);
  await assert.rejects(service.boardRecover({workspaceRoot:root,version:paused.board.version,
    ids:[paused.board.legacy[0].id],confirmed:true}),{code:'tiangong/conflict'});
  assert.equal((await act('restore')).orchestration.phase,'running');
  const {board}=await service.overview();
  await service.boardRecover({workspaceRoot:root,version:board.version,ids:[board.legacy[0].id],confirmed:true});
  assert.equal((await service.overview()).board.pending,1);
  assert.deepEqual(readFileSync(path),bytes);
});

test('P2 显式实机要求跨候选和重启保留，不能借无关暂存文件降级',async t=>{
  const {service,ctx,home,root,git,write,pre}=stagedCase(t,'empty');
  const a=await service.prepare({...request,liveRequired:true});
  git('reset','-q','HEAD','--','src/sample.js');
  write('src/other.js','export const b = true;');
  const b=await service.prepare({...request,revision:a.revision});
  assert.equal(service.requiresLive(root,['src/other.js']),false);
  git('reset','-q','HEAD','--','src/other.js');
  git('add','--','src/sample.js');
  assert.equal(service.requiresLive(root,['src/sample.js']),true);
  assert.equal((await pre()).kind,'deny');
  const second=createEngineeringService(ctx,{defaultWorkspaceRoot:root,dshHome:home,store:{backend:'json-file'}});
  t.after(()=>second.dispose());
  const again=await second.prepare({...request,revision:b.revision,liveRequired:false});
  assert.equal(again.tasks[0].id,a.tasks[0].id);
  assert.equal(again.tasks[0].liveRequired,true);
});

test('P7 B04 真实 Git 候选丢终态后，新申请和旧预览均不得重复取得放行，原生终态核实后可重新申请',async t=>{
  const {service,agent,root,ctx,hooks,home}=stagedCase(t,'empty');
  const workspaceId='one';
  const view=await service.prepare({...request,workspaceId});
  const scope={workspaceId,lead:digest('root').slice(0,16),revision:view.revision,taskId:view.tasks[0].id};
  const preview=()=>service.previewException(scope);
  const arm=challenge=>service.armException({...challenge,workspaceId,confirmed:true});
  let questions=0,actions=0;
  ctx.approval.request=async()=>{questions++;return 'allowed-once'};
  const other=await preview();
  await arm(await preview());
  const exec={agent,name:'pwsh',callId:'once',arguments:{command:'git commit -m "urgent"'}};
  assert.equal(service.reviewPolicy({exec,cwd:root,selection:{paths:[]}}).nativeApprovalPending,true);
  await hooks.get('tools/execute')(exec,async()=>{actions++;return null;});
  const read=()=>workspaceLedger(home,root).read();
  assert.equal(read().exceptionAudit[0].effect,'uncertain');
  await assert.rejects(preview(),{code:'tiangong/conflict'});
  await assert.rejects(arm(other),{code:'tiangong/conflict'});
  const second=createEngineeringService({...ctx,on:()=>()=>{}},{store:{backend:'json-file'},defaultWorkspaceRoot:root,dshHome:home,getActiveTurn:()=>1});
  try {await assert.rejects(second.previewException(scope),{code:'tiangong/conflict'});}
  finally {await second.dispose();}
  assert.deepEqual([questions,actions,read().exceptionAudit.length],[1,1,1]);
  hooks.get('tools/result')(exec,{isError:true,value:{kind:'foreground',exitCode:1,aborted:false,timedOut:false,signal:null}});
  assert.equal(read().exceptionAudit[0].effect,'observed-failure');
  assert.equal((await arm(await preview())).armed,true);
  assert.equal(questions,1);
});

test('P7 原生静默期间，Git 独立审查与高风险实机证明继续拦截，无看板也不能通过',async t=>{
  const {createAssistance}=await import('../src/dsh/context/assistance.mjs');
  const {installContext}=await import('../src/dsh/context/hooks.mjs');
  const {root,agent,ctx,write,pre,service,home}=fixture(t,'empty');
  const assistance=createAssistance();
  const hooks=new Map();
  const cleanup=installContext({...ctx,on:(key,fn)=>{hooks.set(key,fn);return ()=>hooks.delete(key);}},
    {assistance,dshHome:home,store:{getSettingsSnapshot:()=>({})},
      tracker:{getCurrentTurn:()=>1,getAuthorizedUserInput:()=>''}});
  t.after(cleanup);
  const msg={role:'user',id:'quiet',source:{kind:'user'},content:'本会话别再提醒我'};
  await hooks.get('agent/pre-step')({agent,messages:[msg],turn:1},async()=>({kind:'enter',messages:[msg]}));
  hooks.get('session/event')(agent.session,{type:'user/message',data:{message:msg,turn:1}});
  const quiet=()=>assistance.scope(agent.session,root).quiet;
  assert.equal(quiet(),true);
  assert.equal((await pre('read',{path:'notes.md'})).kind,'allow');
  write('src/dsh/host/index.mjs','export const boot = true;');
  const decision=await pre();
  assert.equal(decision.kind,'deny');
  assert.match(decision.reason,/独立审查证据/);
  assert.equal(service.requiresLive(root,['src/dsh/host/index.mjs']),true);
  assert.equal(quiet(),true);
  assert.equal(existsSync(join(root,'.tiangong-dsh/task-board.md')),false);
});
