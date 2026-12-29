/**
 * B01–B04. The caller owns the Git repo, the execution counter and the handles
 * it terminates. Only Cordis, Team, approval and native event storage are fakes.
 * No model, user profile, external repo, source patch or timer-based crash.
 */
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { workspaceLedger } from '../../src/dsh/engineering/ledger.mjs';
import { createEngineeringService as createNativeService } from '../../src/dsh/engineering/service.mjs';
// 用固定范围独立回归取证与协作。公开入口的 Git 候选另由 autonomy-gates 测试。
const createEngineeringService = (ctx, options) => createNativeService(ctx, options, (_, input) => input);

const file = 'src/value.mjs';
const entry = 'value.test.mjs';
const source = 'const value = 7;\nexport default value;\n';
const suite = "import test from 'node:test'; import assert from 'node:assert/strict';\n"
  + "import value from './src/value.mjs'; test('value is seven', () => assert.equal(value,7));\n";
const task = { id:'value', title:'Check value', acceptance:'Value equals seven', dependsOn:[],
  command:'node --test ' + entry, files:[file] };
const scope = { workspaceId:'sandbox', taskId:task.id };
const sha = data => createHash('sha256').update(data).digest('hex');
const hash = obj => sha(JSON.stringify(obj));
const load = path => JSON.parse(readFileSync(path,'utf8'));
const save = (path,value) => writeFileSync(path,JSON.stringify(value));
const event = (seq,type,fields) => ({seq,type,data:{turn:1,step:1,...fields}});
const body = text => [{type:'text',text}];
const call = (name,callId,args) => event(0,'tool/call',{name,callId,arguments:JSON.stringify(args)});
const output = (callId,content,meta) => event(1,'tool/result',{message:{source:{callId},isError:false,content},meta});
const rejection = 'tiangong/conflict';

function reviewEvents(root,prompt) {
  const path = join(root,file);
  const lines = readFileSync(path,'utf8').trimEnd().split('\n').map((text,i)=>({number:i+1,text}));
  const text = lines.map(line=>line.number+': '+line.text).join('\n');
  return [event(0,'user/message',{source:{kind:'agent-message',form:'relay',senderSessionId:'lead'},
    content:[...body('Agent lead sent a message: '),...body(prompt)]}),
    call('read','read1',{file_path:file}),
    output('read1',body('<path>'+path+'</path>\n<type>file</type>\n<content>\n'+text+'\n</content>'),
      {path,offset:1,totalLines:lines.length,lines}),
    event(2,'assistant/message',{message:{content:body('TG_REVIEW_PASS')}}),
    event(3,'turn/end',{reason:{kind:'completed'}})].map((e,seq)=>({...e,seq}));
}

// The worker hooks actual tools/execute and tools/result. The parent runs the
// isolated commit so its count and result survive termination of this worker.
async function worker({action,stop,input}) {
  const root = join(process.cwd(),'repo');
  const home = join(process.cwd(),'profile');
  const ledger = workspaceLedger(home,root);
  const lead = {id:'lead',session:{id:'lead',header:{cwd:root,createdAt:1}},model:{current:()=>({provider:'offline',model:'small'})}};
  const hooks = new Map();
  const on = (key,fn) => { hooks.set(key,fn); return ()=>hooks.delete(key); };
  const ask = async message => {
    const reply=once(process,'message');
    process.send(message);
    const [answer]=await reply;
    assert.equal(answer,'continue');
  };
  const pause = async point => { if (stop===point) await ask({point}); };
  const trace = kind => appendFileSync('effects',kind+'\n');
  const ctx = {
    on,tools:{guard:fn=>on('guard',fn)},
    agents:{get:id=>id===lead.id?lead:null,list:()=>[lead]},
    workspaceRegistry:{get:id=>id===scope.workspaceId?{id,path:root}:null},
    llm:{resolveModelInfo:async(provider,id)=>({provider,id,context:{contextWindow:16384},reasoning:{efforts:['low','medium']}})},
    subagents:{
      rootOf:()=>lead,capacityOf:()=>({running:0,limit:1}),resolveMaxDepth:()=>1,
      getProvider:()=>({continuable:true,inheritsParentContext:false}),
      async startActivation({childId,prompt}) {
        trace('review');
        save('activation',{childId,prompt:prompt[0].text});
        save('review-events',reviewEvents(root,prompt[0].text));
        return {childId,result:Promise.resolve({stopReason:'completed',output:body('TG_REVIEW_PASS')}),dispose(){}};
      },
    },
    agentTeams:{
      isEnabled:()=>true,listTasks:()=>existsSync('team')?[load('team')]:[],
      async createTask(_,req) {
        trace('create');
        const row={...req,id:'local-task',revision:1,status:'pending'};
        save('team',row);
        return row;
      },
      async updateTask(_,req) {
        trace('assign');
        const row={...load('team'),ownerId:req.owner,status:'in_progress',revision:req.expectedRevision+1};
        save('team',row);
        return row;
      },
    },
    sessionPersistence:{async open(id,access) {
      assert.equal(access,'read');
      const testing=id===lead.id;
      assert.ok(testing || id===load('activation').childId);
      return {id,header:{cwd:root},inheritedEventCount:0,
        async read(start,limit) {
          const path=testing?'test-events':'review-events';
          const events=existsSync(path)?load(path):[];
          return {events:events.slice(start,start+limit)};
        },
        async close(){ if(testing) await pause('readback'); }};
    }},
    approval:{async request() { trace('approval'); await pause('approval'); return 'allowed-once'; }},
  };
  const service=createEngineeringService(ctx,{dshHome:home,getActiveTurn:()=>1});
  const read=()=>ledger.read();
  const current=()=>({...scope,revision:read().revision});
  async function preview() {
    const p=await service.coordinate({...scope,role:'review'});
    return {...scope,revision:p.revision,epoch:p.epoch,lead:p.lead,model:p.routes[0],role:'review',
      action:'dispatch',confirmed:true,binding:p.selection.items[0].binding,requestId:'review-value'};
  }
  async function dispatch(req) {
    await pause('submit');
    await service.coordinate(req);
    await tick();
    await pause('submitted');
  }
  async function testRun(callId) {
    const reviewAt=read().coordination.records[0].at;
    if (Date.now()<=reviewAt) await delay(2);
    const exec={name:'pwsh',agent:lead,callId,arguments:{command:task.command}};
    const result=await hooks.get('tools/execute')(exec,async()=>{
      trace('test');
      const text=execFileSync(process.execPath,['--test',entry],{
        cwd:root,encoding:'utf8',windowsHide:true,timeout:15000,stdio:['ignore','pipe','pipe']});
      return {isError:false,content:body(text),value:{kind:'foreground',cwd:root,exitCode:0,timedOut:false,
        aborted:false,signal:null,stdout:{text,truncated:false},stderr:{text:'',truncated:false}}};
    });
    hooks.get('tools/result')(exec,result);
    // Synthetic transport outbox. sessionPersistence cannot read this file.
    save('outbox',[call(exec.name,callId,exec.arguments),output(callId,result.content)]);
    const receiptId=read().runs[0].id;
    await service.verify({...current(),receiptId});
  }
  async function publish() {
    await pause('publish');
    const outbox=load('outbox');
    if(!existsSync('test-events') || load('test-events')[0].data.callId!==outbox[0].data.callId) {
      save('test-events',outbox);
      trace('publish');
    } else assert.deepEqual(load('test-events'),outbox);
    await pause('published');
    await service.audit(current());
  }
  async function exception(replay) {
    const exec={agent:lead,name:'pwsh',callId:'local-op',arguments:{command:'git commit -m "value"'}};
    const request={exec,cwd:root,selection:{paths:[]}};
    const challenge=replay?input:await service.previewException({...current(),lead:sha(lead.id).slice(0,16)});
    if (!replay) save('challenge',challenge);
    const arm=()=>service.armException({...scope,...challenge,confirmed:true});
    if(replay) {
      await assert.rejects(arm(),{code:rejection});
      assert.equal(service.reviewPolicy(request).nativeApprovalPending,undefined);
      return;
    }
    await arm();
    assert.equal(service.reviewPolicy(request).nativeApprovalPending,true);
    assert.equal(service.reviewPolicy({...request,exec:{...exec}}).nativeApprovalPending,undefined);
    const result=await hooks.get('tools/execute')(exec,async()=>{
      await pause('spent');
      await ask({commit:true});
      if(stop==='lost-result') return null;
      return {isError:false,value:{kind:'foreground',exitCode:0,timedOut:false,aborted:false,signal:null}};
    });
    if(result) hooks.get('tools/result')(exec,result);
  }
  try {
    if(action.startsWith('prepare')) {
      await service.prepare({...scope,revision:0,title:'Checks',tasks:[task]});
      const req=await preview();
      save('request',req);
      if(action==='prepareB01') return;
      await dispatch(req);
      if(action==='prepareB04') return;
      await testRun('first');
      if(action==='prepareB02' && stop) {
        await service.audit(current());
        await publish();
      } else if(action==='prepareB03') {
        await publish();
        save('accept',{...current(),accept:true,confirmed:true,contract:read().claims.value.contract});
      }
    } else if(action==='dispatch') await dispatch(input);
    else if(action==='fresh') await dispatch({...await preview(),requestId:'current-value'});
    else if(action==='gap') await service.audit(current());
    else if(action==='publish') await publish();
    else if(action==='audit') await service.audit(input);
    else if(action==='accept') {
      await service.audit(input);
      await pause('accepted');
    } else if(action==='replace') {
      await testRun('newer');
      await pause('renewed');
      await publish();
      if(input.accept) await service.audit({...current(),accept:true,confirmed:true,contract:read().claims.value.contract});
    } else if(action==='exception' || action==='replay') await exception(action==='replay');
    else if(action==='view') {
      const t=(await service.overview(scope)).tasks[0];
      return {accepted:t.delivery?.accepted,eligible:t.delivery?.eligible,stale:t.delivery?.stale,verified:t.status==='verified'};
    } else assert.fail('action');
  } finally { await service.dispose(); }
}

function sandbox(base,facts) {
  const root=join(base,'repo'),home=join(base,'profile');
  mkdirSync(join(root,'src'),{recursive:true});
  mkdirSync(home);
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SystemRoot|ComSpec|WINDIR|SystemDrive|LANG)$/i.test(k)));
  Object.assign(env,{HOME:base,USERPROFILE:base,TEMP:base,TMP:base,TMPDIR:base,DSH_HOME:home,
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'no-config'),GIT_TERMINAL_PROMPT:'0',
    GIT_AUTHOR_NAME:'Fixture',GIT_COMMITTER_NAME:'Fixture',GIT_AUTHOR_EMAIL:'test@example.invalid',GIT_COMMITTER_EMAIL:'test@example.invalid'});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=','-c','core.autocrlf=false','-c','commit.gpgsign=false',...args],
    {cwd:root,env,windowsHide:true,encoding:'utf8',timeout:10000,stdio:['ignore','pipe','pipe']});
  const json=name=>load(join(base,name));
  const count=name=>existsSync(join(base,'effects'))?
    readFileSync(join(base,'effects'),'utf8').split('\n').filter(row=>row===name).length:0;
  const ledger=workspaceLedger(home,root);
  const read=()=>ledger.read();
  const stage=text=>{writeFileSync(join(root,file),text);git('add','--',file);};
  git('init','-q');
  writeFileSync(join(root,entry),suite);
  git('add','--',entry);
  git('commit','-qm','fixture');
  facts.actions=0;
  async function child(action,{input,stop,rival,expected,drop}={}) {
    const proc=fork(import.meta.filename,['--proof-worker'],{
      cwd:base,env,windowsHide:true,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],timeout:30000});
    const exited=once(proc,'exit');
    const done=exited.then(()=>({exit:true}));
    const first=once(proc,'message');
    proc.send({action,input,stop});
    let wait=first;
    try {
      for(;;) {
        const reply=await Promise.race([wait,done]);
        assert.ok(!reply.exit,'worker exited');
        const [msg]=reply;
        if (msg.point) {
          assert.equal(msg.point,stop);
          facts.barrier=true;
          if (!rival) {
            assert.equal(proc.kill('SIGKILL'),true);
            const [code,signal]=await exited;
            assert.ok(signal==='SIGKILL'||code===1);
            facts.killed=true;
            return;
          }
          await rival();
        } else if(msg.commit) {
          facts.actions++;
          // Count even failed dispatches. A second commit must never be attempted.
          assert.equal(read().exception.state,'spent');
          git('commit','-qm','value');
        } else {
          const [code]=await exited;
          assert.equal(code,0);
          if (msg.error!==expected) throw Error('worker '+action+' '+(msg.error??'unexpected-success')+' '+(msg.line??0));
          if(stop && stop!=='lost-result') assert.ok(facts.barrier);
          if(drop) { facts.lost=true; return; }
          return msg.value;
        }
        wait=once(proc,'message');
        proc.send('continue');
      }
    } finally {
      if(proc.exitCode===null && proc.signalCode===null) proc.kill('SIGKILL');
      await exited;
    }
  }
  return {root,stage,git,read,json,count,child};
}

async function exercise(boundary,variant,base,facts) {
  const {root,stage,git,read,json,count,child}=sandbox(base,facts);
  const race=variant===4, lost=variant===3;
  stage(boundary==='B01' && race?source.replace('7','6'):source);
  const cut=boundary==='B02'?[undefined,'publish','published'][variant]:undefined;
  await child('prepare'+boundary,{stop:cut});
  async function replace(accept) {
    const prior=read().runs[0].id;
    await child('replace',{input:{accept},stop:'renewed',rival:async()=>{
      assert.notEqual(read().runs[0].id,prior);
      assert.deepEqual(await child('view'),{eligible:false,accepted:false,stale:true,verified:true});
      facts.priorInvalidated=true;
    }});
  }
  if(boundary==='B01') {
    const input=json('request');
    if(race) {
      await child('dispatch',{input,stop:'submit',expected:rejection,rival:async()=>{
        stage(source);
        // Same revision and epoch. A changed candidate alone invalidates the preview.
        await child('dispatch',{input,expected:rejection});
        assert.equal(count('create'),0);
        assert.equal(read().coordination,undefined);
        facts.driftBlocked=true;
        await child('fresh');
      }});
    } else {
      if(variant===1||variant===2) {
        await child('dispatch',{input,stop:variant===1?'submit':'submitted'});
        assert.equal(read().coordination?.records.length??0,variant===1?0:1);
      }
      if(lost) await child('dispatch',{input,drop:true});
      await child('dispatch',{input});
    }
  } else if(boundary==='B02') {
    assert.equal(count('test'),1);
    assert.equal(read().runs[0].passed,1);
    if(!cut) await child('gap');
    const missing=read().claims.value;
    facts.missingBlocked=!missing.eligible && !missing.test.valid && missing.test.reason==='incomplete-log';
    assert.ok(facts.missingBlocked);
    assert.equal(count('publish'),variant===2?1:0);
    if(lost) await child('publish',{drop:true});
    await child('publish');
    if(race) await child('audit',{input:{...scope,revision:read().revision},stop:'readback',expected:rejection,
      rival:()=>replace(false)});
  } else if(boundary==='B03') {
    const input=json('accept');
    assert.equal(read().claims.value.accepted,false);
    if(race) {
      await child('accept',{input,stop:'readback',expected:rejection,rival:()=>replace(true)});
      assert.notEqual(read().claims.value.contract,input.contract);
    } else {
      if(variant===1 || variant===2) {
        await child('accept',{input,stop:variant===1?'readback':'accepted'});
        assert.equal(read().claims.value.accepted,variant===2);
      }
      if(lost) await child('accept',{input,drop:true});
      await child('accept',{input,expected:variant===2||lost?rejection:undefined});
    }
  } else {
    if(race) {
      await child('exception',{stop:'approval',expected:rejection,rival:async()=>{
        // Try the exact old challenge on a second host before asking for a new one.
        await child('replay',{input:json('challenge')});
        assert.equal(count('approval'),1);
        assert.equal(facts.actions,0);
        facts.replayBlocked=true;
        await child('exception');
      }});
    } else {
      await child('exception',{stop:[undefined,'approval','spent','lost-result'][variant],drop:lost});
      if(variant>0) await child('replay',{input:json('challenge')});
    }
    const data=read(), grant=data.exception;
    facts.spent=grant.state==='spent';
    facts.uncertain=grant.effect==='uncertain';
    facts.approvals=count('approval');
    facts.commits=Number(git('rev-list','--count','HEAD').trim())-1;
    const expected=variant===1||variant===2?0:1;
    assert.equal(facts.actions,expected);
    assert.equal(facts.commits,expected);
    assert.equal(facts.approvals,race?2:1);
    assert.equal(data.exceptionAudit?.length??0,variant===1?0:1);
    assert.deepEqual(data.accepted,{});
    assert.deepEqual(data.claims??{},{});
    if(variant===1) {
      assert.equal(grant.state,'armed');
    } else {
      assert.ok(facts.spent);
      assert.equal(grant.effect,variant===2||lost?'uncertain':'observed-success');
      assert.equal(grant.lookup,'session-tool-result');
      assert.equal(grant.call,sha('local-op'));
      assert.equal(grant.turn,1);
      assert.equal(grant.actor,data.coordination.principal);
      assert.equal(grant.generation,data.coordination.generation);
      assert.equal(grant.operation,hash(['lead','pwsh','local-op',{command:'git commit -m "value"'}]));
      assert.deepEqual(data.exceptionAudit[0],grant);
      assert.ok(!JSON.stringify(data.exceptionAudit).includes('git commit'));
    }
    if(expected) assert.equal(git('show','HEAD:'+file),source);
  }

  // Independent oracle for this tiny project: no dependencies, no manifests.
  const data=read(),s=data.coordination,r=s.records[0];
  const proof=hash([task,[sha(source),sha(suite)],[null,null,null,null],[],[]]);
  const activation=json('activation'),team=json('team');
  facts.reviews=count('review');
  facts.tests=count('test');
  facts.staged=git('diff','--cached','--name-only','-z').split('\0').filter(Boolean).length;
  assert.equal(facts.staged,facts.actions?0:1);
  assert.equal(git('show',':'+file),source);
  assert.equal(readFileSync(join(root,file),'utf8'),source);
  assert.equal(readFileSync(join(root,entry),'utf8'),suite);
  assert.deepEqual([count('create'),count('assign'),facts.reviews,s.records.length],[1,1,1,1]);
  assert.equal(team.ownerId,activation.childId);
  assert.equal(r.child,activation.childId);
  assert.equal(r.native,team.id);
  assert.equal(r.end,'returned');
  assert.equal(r.role,'review');
  assert.equal(r.proof,proof);
  assert.equal(r.returnProof,proof);
  assert.equal(s.snapshot.files[sha(file)],sha(source));
  assert.equal(s.snapshot.files[sha(entry)],sha(suite));
  assert.equal(s.spent,r.reserve);
  assert.equal(r.committed,r.reserve);
  assert.deepEqual(r.files,[file]);
  assert.deepEqual(team.writeScopes,[file]);
  assert.ok(activation.prompt.includes('允许文件 '+JSON.stringify([file])));
  assert.equal(r.brief,sha(activation.prompt));
  assert.ok(!activation.prompt.includes('需重新测试'));
  assert.equal(Object.keys(s.intents).length,1);
  assert.deepEqual(Object.values(s.intents)[0].children,[r.child]);
  if(boundary==='B02'||boundary==='B03') {
    const accepted=boundary==='B03';
    const claim=data.claims.value,run=data.runs[0],events=json('test-events');
    facts.accepted=claim.accepted;
    assert.deepEqual(json('review-events'),reviewEvents(root,activation.prompt));
    assert.equal(facts.tests,race?2:1);
    assert.equal(count('publish'),facts.tests);
    assert.equal(run.callId,race?'newer':'first');
    assert.equal(events[0].data.callId,run.callId);
    assert.equal(events[1].data.message.source.callId,run.callId);
    assert.equal(run.outputDigest,hash(events[1].data.message.content));
    assert.equal(run.passed,1);
    assert.equal(data.accepted.value.receiptId,run.id);
    assert.equal(data.accepted.value.proof,proof);
    assert.equal(claim.candidate,proof);
    assert.equal(claim.sources,hash([data.binding,s.generation,s.principal,r.child,r.start,r.at,r.end,r.returnProof,r.brief,
      run.id,run.at,run.outputDigest]));
    assert.equal(claim.review.actor,sha(r.child));
    assert.equal(claim.review.files[0].covered,2);
    assert.equal(claim.test.actor,sha('lead'));
    assert.equal(claim.test.result,1);
    assert.equal(claim.review.valid,true);
    assert.equal(claim.test.valid,true);
    assert.equal(claim.eligible,true);
    assert.equal(claim.release,false);
    assert.equal(data.revision,2+Number(accepted)+Number(race));
    assert.equal(claim.accepted,accepted);
    assert.deepEqual(await child('view'),{eligible:true,accepted,stale:false,verified:true});
  } else assert.equal(facts.tests,0);
}

const details={
  B01:['冻结清单与索引逐字相符，审查一次','派单前强停，重启后派单一次','派单完成后强停，同键恢复同一审查','丢应答重发，仅一条审查记录','候选变化，迟到请求未产生第二次派单'],
  B02:['原生日志缺失时阻断，落盘后回读有效','日志写前强停，缺口明确，补证后恢复','日志写后强停，重启回读，同一测试一次','丢应答补读，无重复测试','旧回读迟到被拒，证据指向新尝试'],
  B03:['两种独立来源，业务接受一次','签发前强停，重启后接受一次','签发后强停，旧版本拒绝，重读已接受','丢应答后重复接受被拒，版本只增一次','新尝试替换旧合同，旧接受无法覆盖'],
  B04:['消耗一次，真实夹具提交一次，结果已记','消费前强停，旧挑战重启后失效','消费后强停，动作零次，已消费未决','动作后丢结果，未决保留，重送无新动作','两个审批乱序结束，旧挑战失效，动作一次'],
};
export async function run() {
  const rows=[];
  for(const boundary of Object.keys(details)) {
    for(const [variant,detail] of details[boundary].entries()) {
      const kind=variant===4 || boundary==='B04' && variant===1?'reject':
        boundary==='B04' && (variant===2||variant===3)?'uncertain':'recover';
      const facts={};
      const row={boundary,variant,status:'PASS',kind,detail,facts};
      const base=realpathSync(mkdtempSync(join(tmpdir(),'tg-proof-')));
      try { await exercise(boundary,variant,base,facts); }
      catch(error) {
        row.status='FAIL';
        const line=error.stack?.match(/proofcases\.mjs:(\d+)/)?.[1]??0;
        row.detail='核验失败 L'+line+' '+(/^worker [a-zA-Z0-9]+ [a-zA-Z0-9-\/]+ \d+$/.test(error.message)?error.message:'');
      } finally {
        try { rmSync(base,{recursive:true,force:true,maxRetries:3}); facts.cleaned=!existsSync(base); }
        catch { facts.cleaned=false; }
        if(!facts.cleaned) {row.status='FAIL';row.detail='隔离目录清理失败';}
      }
      if(variant && rows.find(r=>r.boundary===boundary && r.variant===0).status!=='PASS' && row.status==='PASS') {
        row.status='BLOCKED';row.detail='正常对照失败';
      }
      rows.push(row);
    }
  }
  return rows;
}

if(import.meta.main) {
  if(process.send && process.argv[2]==='--proof-worker') {
    const [options]=await once(process,'message');
    try { process.send({value:await worker(options)}); }
    catch(error) {
      const code=/^tiangong\/[a-z-]+$/.test(error.code)?error.code:'error';
      process.send({error:code,line:Number(error.stack?.match(/proofcases\.mjs:(\d+)/)?.[1]??0)});
    }
    process.disconnect();
  } else {
    const rows=await run();
    console.log(JSON.stringify(rows));
    if(rows.some(row=>row.status!=='PASS')) process.exitCode=1;
  }
}
