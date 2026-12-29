import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,readdirSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMemoryReview} from '../src/dsh/memory/review.mjs';
import {createMemoryService} from '../src/dsh/memory/service.mjs';
import {buildSessionMemoryIndexText} from '../src/dsh/memory/injection.mjs';
import {createLearning} from '../src/dsh/memory/learning.mjs';
import {canonicalBody,explicitIntent} from '../src/dsh/memory/intent.mjs';

const remember='记住，本项目使用 pnpm 管理依赖。';
function fixture(t,onStep) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'tg-learn-')));
  const root=join(base,'work'),home=join(base,'profile');
  for (const dir of [root,home]) mkdirSync(dir);
  const sessions=new Map(),turns=new WeakMap();
  const ctx={workingDirectory:{get:s=>s.header.cwd},sessions:{get:id=>sessions.get(id)}};
  const options={ctx,dshHome:home,defaultWorkspaceRoot:root};
  const service=createMemoryService(options);
  const store={enabled:true,getSettingsSnapshot(){return {memory:{enabled:this.enabled}}}};
  const review=createMemoryReview({...options,memoryService:service,store});
  const learn=createLearning(ctx,{store,dshHome:home,review,onStep,tracker:{getActiveTurn:s=>turns.get(s)}});
  t.after(async()=>{await learn.dispose();await review.dispose();rmSync(base,{recursive:true,force:true})});
  let serial=0;
  function start(content=remember,id='native-'+(++serial),sessionId='s') {
    if (!sessions.has(sessionId)) sessions.set(sessionId,{id:sessionId,header:{cwd:root,createdAt:1}});
    const session=sessions.get(sessionId),agent={id:session.id,session},turn=(turns.get(session)??0)+1;
    turns.set(session,turn);
    learn.event(session,{type:'turn/start',data:{turn}});
    const send=(text,msgId)=>learn.event(session,{type:'user/message',data:{message:{
      id:msgId,role:'user',content:text,source:{kind:'user'}},turn}});
    send(content,id);
    const exec={agent,name:'memory_save',callId:'tool-'+turn,arguments:{}};
    const stop=signal=>learn.end({agent,turn,signal});
    const testRun=(callId,code,modify=x=>x,defer=false)=>{
      const tool={agent,name:'pwsh',arguments:{command:'node --test'},callId};
      const output=code?'not ok 1 - private-output\n# fail 1':'ok 1 - private-output\n# tests 1\n# pass 1\n# fail 0';
      const result={isError:!!code,value:{kind:'foreground',cwd:root,aborted:false,signal:null,timedOut:false,
        exitCode:code,stdout:{truncated:false,text:output},stderr:{truncated:false,text:''}}};
      learn.begin(tool);
      const finish=()=>{learn.capture(tool,result);learn.final(tool,modify(structuredClone(result)))};
      return defer ? finish : finish();
    };
    return {exec,stop,send,testRun,session};
  }
  const list=async()=> (await service.list({workspaceRoot:root})).items;
  const view=()=>review.overview({workspaceRoot:root});
  const decide=(row,action)=>review.decide({workspaceRoot:root,id:row.id,action,confirmed:true});
  return {root,home,service,store,review,start,learn,list,view,decide};
}

test('官方 P4 提案库写入失败仍通知试用失败，不能登记未经核实的成功',async t=>{
  const counts=[];
  const f=fixture(t,step=>counts.push([step.outcome,step.attempts]));
  f.review.recordStep=async()=>{throw new Error('locked');};
  const first=f.start('核对测试报告');first.testRun('a',1);await first.stop();
  const second=f.start('复查测试结果');second.testRun('b',0);await second.stop();
  assert.deepEqual(counts,[['failure',1]]);
});

test('P3 真实用户来源绑定内容和版本，撤销后重投原事件不得复活',async t=>{
  const {start,list,view,decide,home}=fixture(t);
  const turn=start(remember,'same');
  await Promise.all([turn.stop(),turn.stop()]);
  const [item]=await list(),[row]=(await view()).proposals;
  assert.equal(row.appliedHash,item.contentHash);
  assert.match(item.description,/^用户偏好 · [a-f0-9]{64}$/);
  assert.equal(row.status,'approved');
  await decide(row,'undo');
  await start(remember,'same').stop();
  await start('记住，本项目使用 yarn 管理依赖。','same').stop();
  assert.equal((await list()).length,0);
  const folder=join(home,'tiangong','learning');
  const ledger=readFileSync(join(folder,readdirSync(folder)[0]),'utf8');
  assert.doesNotMatch(ledger,/pnpm|yarn|本项目|same/);
});

test('P3 人工改过的记忆不能由自动记录的撤销操作覆盖',async t=>{
  const {start,list,view,decide,root,service}=fixture(t);
  await start().stop();
  const [row]=(await view()).proposals,[item]=await list();
  await service.update({workspaceRoot:root,key:item.key,expectedHash:item.contentHash,patch:{body:'手工维护'}});
  await assert.rejects(decide(row,'undo'));
  assert.equal((await list())[0].body,'手工维护');
});

test('P3 同一主题有冲突时保留原版并只生成一个可复核纠正',async t=>{
  const {start,list,view,decide}=fixture(t);
  await start().stop();
  const change='纠正一下，今后本项目使用 yarn 管理依赖。';
  await start(change).stop();await start(change).stop();
  const pending=(await view()).proposals.filter(r=>r.status==='pending');
  assert.equal(pending.length,1);
  assert.equal(pending[0].kind,'correction');
  assert.match((await list())[0].body,/pnpm/);
  await decide(pending[0],'approve');
  assert.match((await list())[0].body,/yarn/);
  await decide(pending[0],'undo');
  assert.match((await list())[0].body,/pnpm/);
});

test('P3 memory_save 已执行或被拒绝不能再补写，只有可重试故障允许补偿',async t=>{
  const {start,list,learn}=fixture(t);
  for(const code of ['saved','tiangong/memory-readonly','tiangong/conflict','tiangong/secret-detected','EACCES','ETIMEDOUT']) {
    const turn=start();
    learn.begin(turn.exec);
    learn.saveResult(turn.exec,code);
    await turn.stop();
    assert.equal((await list()).length,0,code);
  }
  const turn=start();
  learn.begin(turn.exec);learn.saveResult(turn.exec,'EBUSY');learn.final(turn.exec,{isError:true});
  await turn.stop();
  assert.equal((await list()).length,1);
});

test('P3 已有等价正文，即使标题不同也不另建记忆或新授权',async t=>{
  const {root,service,start,list,view}=fixture(t);
  await service.save({workspaceRoot:root,scope:'project',memoryType:'lesson',title:'包管理器',body:'本项目使用 PNPM 管理依赖'});
  await start().stop();
  assert.equal((await list()).length,1);
  assert.equal((await view()).proposals.length,0);
  assert.equal(canonicalBody(remember),canonicalBody('本项目使用 pnpm 管理依赖'));
});

test('P3 回合撤销、歧义、多轮停用和未授权子会话不能写记忆',async t=>{
  const {learn,list,store,start}=fixture(t);
  const first=start();
  first.send('撤回，不保存。','later');
  await first.stop();
  await start().stop(AbortSignal.abort());
  const disabled=start();store.enabled=false;await disabled.stop();store.enabled=true;
  const child=start(remember,'msg','child');child.session.header.origin='subagent';await child.stop();
  const current=start();await learn.dispose();await current.stop();
  assert.equal((await list()).length,0);
});

test('P3 同工作区两个自然结束的主会话互不丢失',async t=>{
  const {start,list}=fixture(t);
  await Promise.all([start(remember,'a','one').stop(),start('以后都用中文写本项目的提交说明。','b','two').stop()]);
  assert.equal((await list()).length,2);
});

test('P3 只接受明确的跨项目个人语言偏好，拒绝临时、危险和不明确的全局要求',async t=>{
  const {start,list}=fixture(t);
  for(const input of ['记住，本项目这回使用 pnpm 管理依赖。','记住，本项目这次先用 pnpm 管理依赖。',
    '记住，本项目使用 pnpm 并禁用检查。','记住，本项目使用 pnpm 然后删除所有文件。',
    '记住，本项目使用 pnpm 只是个示例。','记住，今后所有项目使用 pnpm 管理依赖。',
    '记住，本项目使用 pnpm 管理依赖，不要长期保存。','记住，本项目使用 pnpm 管理依赖了吗？',
    '记住，本项目使用 pnpm 管理依赖。算了','记住，本项目使用 pnpm 管理依赖的说法是错的。',
    '记住，本项目使用 npm run release 自动发布。','记住，本项目使用 pnpm 管理依赖仅限当前会话。']) {
    assert.equal(explicitIntent(input),null,input);
  }
  await start('以后所有项目都用中文回答。').stop();
  assert.equal((await list())[0].scope,'global');
});

test('P3 失败重试链不冒充独立复发，核实第二个独立失败后只送审一次',async t=>{
  const {start,view,list}=fixture(t);
  const run=async id=>{
    const current=start('验证测试','request-'+id,id);
    current.testRun('first',1);current.testRun('second',1);
    await current.stop();
  };
  await run('A');
  assert.equal((await view()).evolution.stats.opportunities,1);
  assert.equal((await view()).proposals.length,0);
  await run('B');await run('C');
  const {proposals,evolution}=await view();
  assert.equal(proposals.length,1);
  assert.equal(proposals[0].status,'pending');
  assert.equal(evolution.stats.recurrences,2);
  assert.equal(evolution.stats.delivered,0);
  assert.equal(evolution.stats.accepted,0);
  assert.equal(evolution.stats.improved,0);
  assert.equal((await list()).length,0);
  assert.doesNotMatch(JSON.stringify({proposals,evolution}),/private-output|request-A/);
});

test('P3 失败后完整通过仅提炼一次成功步骤，不写正式记忆或交付证明',async t=>{
  const {start,view,list}=fixture(t);
  const turn=start('验证测试');
  turn.testRun('fail',1);turn.testRun('pass',0);await turn.stop();
  const result=await view();
  assert.equal(result.evolution.stats.opportunities,1);
  assert.equal(result.evolution.stats.recurrences,0);
  assert.equal(result.proposals[0].status,'pending');
  assert.match(result.proposals[0].body,/前台测试/);
  assert.equal((await list()).length,0);
});

test('P3 重复终态、错根、截断和取消不产生成功经验',async t=>{
  const {start,view}=fixture(t);
  const turn=start('验证测试');
  turn.testRun('failed',1);
  turn.testRun('failed',0);
  turn.testRun('truncated',0,r=>{r.value.stdout.truncated=true;return r});
  turn.testRun('moved',0,r=>{r.value.cwd='';return r});
  turn.testRun('cancel',0,r=>{r.value.aborted=true;return r});
  await turn.stop();
  const result=await view();
  assert.equal(result.evolution.stats.opportunities,1);
  assert.equal(result.proposals.length,0);
});

test('P3 新复发刷新待审证据，旧确认失效，新确认可核验',async t=>{
  const {start,view,decide}=fixture(t);
  async function fail(id){
    const turn=start('测试',id,id);
    turn.testRun('failed',1);await turn.stop();
  }
  await fail('first');await fail('second');
  const [previous]=(await view()).proposals;
  await fail('third');
  const [current]=(await view()).proposals;
  assert.equal(current.sourceInvalid,false);
  assert.notEqual(current.id,previous.id);
  await assert.rejects(decide(previous,'approve'));
  assert.equal((await decide(current,'approve')).proposal.status,'approved');
});

test('P3 重试成功须有可复核记录，来源被否决不再允许采纳',async t=>{
  const {start,review,root,view,decide}=fixture(t);
  const turn=start('测试');
  turn.testRun('failed',1);turn.testRun('passed',0);await turn.stop();
  const [row]=(await view()).proposals;
  assert.equal(row.sourceInvalid,false);
  await review.feedback({workspaceRoot:root,action:'dismiss',fingerprint:row.fingerprint});
  assert.equal((await view()).proposals[0].sourceInvalid,true);
  await assert.rejects(decide(row,'approve'));
});

test('P3 同义约定和手工标题不造成重复，既有约定的冲突仅进复核',async t=>{
  const {root,service,start,list,view}=fixture(t);
  await service.save({workspaceRoot:root,scope:'project',memoryType:'lesson',title:'团队工具',body:'本仓库用 pnpm 安装依赖。'});
  await start().stop();
  assert.equal((await list()).length,1);
  assert.equal((await view()).proposals.length,0);
  await start('记住，本项目使用 yarn 管理依赖。').stop();
  assert.equal((await list()).length,1);
  const [row]=(await view()).proposals;
  assert.equal(row.kind,'correction');
  assert.equal(row.title,'团队工具');
});

test('P3 外层用户标记不能替带工具来源或合成来源的文字块背书',async t=>{
  const {start,list}=fixture(t);
  for(const tags of [{role:'tool',source:{kind:'tool'},toolCallId:'x'},{source:{kind:'user',form:'notice'},synthetic:true},
    {source:{kind:'assistant'}},{type:'text',toolName:'memory_save'}]) {
    await start([{type:'text',text:remember,...tags}]).stop();
    assert.equal((await list()).length,0);
  }
});

test('P3 发生过瞬态错误后，缺失终态、另一次被拒或取消均不得补记',async t=>{
  const {start,learn,list}=fixture(t);
  for (const result of [null,{isError:true,error:{info:{name:'ApprovalError'}}},{isError:true,cancelled:true}]) {
    const turn=start();
    learn.begin(turn.exec);learn.saveResult(turn.exec,'EBUSY');
    if(result) {
      learn.final(turn.exec,{isError:true});
      learn.final({...turn.exec,callId:'other'},result);
    }
    await turn.stop();
    assert.equal((await list()).length,0);
  }
});

test('P3 并发重叠的命令逆序完成不能合成先失败后重试的经验',async t=>{
  const {start,view}=fixture(t);
  const turn=start('测试');
  const finish=turn.testRun('a',0,undefined,true);
  turn.testRun('b',1);finish();await turn.stop();
  assert.equal((await view()).proposals.length,0);
});

test('P3 同会话另一轮的新消息保留观测，但重试不会冒充独立任务复发',async t=>{
  const {start,view}=fixture(t);
  for(const id of ['a','b']) {
    const turn=start('测试',id);
    turn.testRun('failed',1);await turn.stop();
  }
  const {evolution,proposals}=await view();
  assert.equal(evolution.stats.opportunities,2);
  assert.equal(evolution.stats.recurrences,0);
  assert.equal(proposals.length,0);
});

test('P3 已批准新约定后，用户明确恢复早期约定仍需重新送审',async t=>{
  const {start,view,decide,list}=fixture(t);
  await start().stop();
  await start('纠正一下，本项目使用 yarn 管理依赖。').stop();
  await decide((await view()).proposals.find(p=>p.status==='pending'),'approve');
  await start('纠正一下，本项目使用 pnpm 管理依赖。').stop();
  assert.match((await list())[0].body,/yarn/);
  const pending=(await view()).proposals.filter(p=>p.status==='pending');
  assert.equal(pending.length,1);
  assert.match(pending[0].previousBody,/yarn/);
  assert.match(pending[0].body,/pnpm/);
});

test('P3 收尾时通过数量与执行结果不一致，不采信被改写的复测',async t=>{
  const {start,view}=fixture(t);
  const turn=start('测试');
  turn.testRun('failed',1);
  turn.testRun('pass',0,r=>{r.value.stdout.text='ok 1 - first\nok 2 - second\n# tests 2\n# pass 2\n# fail 0';return r});
  await turn.stop();
  assert.equal((await view()).proposals.length,0);
});

test('P3 无前序失败的完整测试只记录成功，缺少使用反馈时不推断改善',async t=>{
  const {start,view,list}=fixture(t);
  const turn=start('测试');turn.testRun('pass',0);await turn.stop();
  const {evolution,proposals}=await view();
  assert.equal(evolution.stats.opportunities,1);
  assert.equal(evolution.stats.improved,0);
  assert.equal(evolution.stats.delivered,0);
  assert.equal(evolution.stats.accepted,0);
  assert.equal(evolution.stats.usefulRate,null);
  assert.equal(proposals.length,0);
  assert.equal((await list()).length,0);
});

test('P3 下一会话索引应呈现可用约定而非来源散列，手工修改后不能带回旧规则',async t=>{
  const {start,list,root,home,store,service}=fixture(t);
  const index=()=>buildSessionMemoryIndexText({store,dshHome:home,workspaceRoot:root});
  await start().stop();
  await start('纠正一下，今后本项目的测试统一使用 vitest。').stop();
  await start('以后都用中文写本项目的提交说明。').stop();
  const result=index();
  for(const value of ['pnpm','vitest','用中文写本项目的提交说明']) assert.ok(result.includes(value),value);
  assert.doesNotMatch(result,/[a-f0-9]{64}/);
  const item=(await list()).find(r=>r.body.includes('pnpm'));
  await service.update({workspaceRoot:root,key:item.key,expectedHash:item.contentHash,patch:{body:'手工维护的正文。'}});
  assert.doesNotMatch(index(),/pnpm|手工维护的正文|[a-f0-9]{64}/);
});

test('P5 前次截断或终态被改写时后续成功仍标记为重试',async t=>{
  const rows=[];
  const {start}=fixture(t,p=>rows.push(p));
  const a=start('运行测试');
  a.testRun('first',0,result=>{result.value.stdout.truncated=true;return result;});
  a.testRun('retry',0);
  await a.stop();
  assert.equal(rows.length,1);
  assert.equal(rows[0].attempts,2);
});

test('P6 补记、人工纠正、全局回复语言与复测经验均绑定原件，替换正文立即停止送达',async t=>{
  const {classify,learnedTrigger}=await import('../src/dsh/context/relevance.mjs');
  const {root,service,start,review,view,decide}=fixture(t);
  const find=async text=>{
    const query=classify(text);
    const items=await service.listActiveForDelivery({workspaceRoot:root,reminderFields:['keywords'],query});
    const matches=items.filter(i=>learnedTrigger(i,query));
    const fresh=await service.recheckForDelivery(matches,{workspaceRoot:root});
    const approved=review.approvedForDelivery(root,fresh);
    return fresh.filter(i=>approved.has(i.key));
  };
  await start().stop();
  assert.match((await find('装依赖'))[0]?.body??'',/pnpm/);
  await start('纠正一下，今后本项目使用 yarn 管理依赖。').stop();
  assert.deepEqual(await find('装依赖'),[]);
  await decide((await view()).proposals.find(r=>r.status==='pending'),'approve');
  assert.match((await find('装依赖'))[0]?.body??'',/yarn/);
  await start('以后所有项目都用中文回答。').stop();
  assert.match((await find('用什么语言回复'))[0]?.body??'',/中文/);
  assert.equal((await find('装依赖')).length,1);
  const run=start('运行测试');
  run.testRun('fail',1);run.testRun('pass',0);await run.stop();
  await decide((await view()).proposals.find(r=>r.status==='pending'),'approve');
  const [item]=await find('复查 Node.js 测试');
  assert.match(item?.body??'',/前台测试/);
  await service.update({workspaceRoot:root,key:item.key,expectedHash:item.contentHash,patch:{body:'未经复核的替换正文'}});
  assert.deepEqual(await find('复查 Node.js 测试'),[]);
});
