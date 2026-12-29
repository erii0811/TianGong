import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../src/dsh/engineering/ledger.mjs';
import { snapshot } from '../src/dsh/engineering/evidence.mjs';
import { inspectReview, inspectTest, workspaceIdentity, gate } from '../src/dsh/engineering/claims.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'tg-attest-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'source.js'),'one\ntwo\n');
  writeFileSync(join(root,'x.test.mjs'),'test');
  const task = {id:'a',files:['source.js'],command:'node --test x.test.mjs',dependsOn:[]};
  const proof = snapshot(root,[task]).proofs.get('a');
  const record = {id:'a',child:'reviewer',role:'review',lead:digest('lead').slice(0,16),native:'n1',started:true,
    start:Date.now()-100,at:Date.now(),proof,returnProof:proof,end:'returned',report:'TG_REVIEW_PASS',generation:1};
  const events = [
    ['tool/call',{name:'read',callId:'1',arguments:JSON.stringify({file_path:'source.js'})}],
    ['tool/result',{message:{source:{callId:'1'},isError:false,content:[{type:'text',text:
      '<path>'+join(root,'source.js')+'</path>\n<type>file</type>\n<content>\n1: one\n2: two\n\n(End of file - total 2 lines)\n</content>'}]},
      meta:{path:join(root,'source.js'),offset:1,totalLines:2,lines:[{number:1,text:'one'},{number:2,text:'two'}]}}],
    ['assistant/message',{message:{content:[{type:'text',text:'TG_REVIEW_PASS'}]}}],
    ['turn/end',{reason:{kind:'completed'}}],
  ].map(([type,data],seq)=>({seq,type,data:{turn:1,step:1,...data}}));
  record.brief=digest('按声明文件复核');
  const prompt={seq:0,type:'user/message',data:{source:{kind:'agent-message',form:'relay',senderSessionId:'lead'},
    content:[{type:'text',text:'Agent lead sent a message: '},{type:'text',text:'按声明文件复核'}]}};
  let closes=0;
  const history={inheritedEventCount:0};
  const ctx={sessionPersistence:{open:async(id,access)=>{
    assert.equal(access,'read');
    return {id,header:{cwd:root},...history,read:async()=>({events:[{...prompt,seq:history.inheritedEventCount},...events.map(e=>({...e,seq:e.seq+1}))]}),close:async()=>{closes++}};
  }}};
  const inspect=()=>inspectReview(ctx,root,task,proof,record);
  return {ctx,history,root,record,events,inspect,closes:()=>closes,proof,task};
}

test('F03/F06 复查只认独立子项持久化的完整实际送达与结论',async t=>{
  const h=fixture(t);
  const ok=await h.inspect();
  assert.equal(ok.valid,true);
  assert.equal(ok.files[0].covered,2);
  assert.ok(!JSON.stringify(ok).includes('two'));
  h.events[1].data.message.content[0].text='1: one';
  assert.equal((await h.inspect()).valid,false);
  h.events.splice(0,2);
  assert.equal((await h.inspect()).valid,false);
  assert.equal(h.closes(),3);
});

test('F04/F06 更换候选、写入者冒充审查者、复用超时结论均无效',async t=>{
  const h=fixture(t);
  h.record.role='implement';
  assert.equal((await h.inspect()).valid,false);
  h.record.role='review';
  h.record.at-=86400001;
  assert.equal((await h.inspect()).valid,false);
  h.record.at=Date.now();
  writeFileSync(join(h.root,'source.js'),'one\nchanged\n');
  assert.equal((await h.inspect()).valid,false);
});

test('F07 默认拒绝缺少会话调用、重复终态与调用后篡改内容的本地测试记录',async t=>{
  const {ctx,root,events,task,proof}=fixture(t);
  const run={at:Date.now(),command:task.command,proofs:{a:proof},passed:1,actor:'tester',callId:'1',tool:'pwsh'};
  const check=()=>inspectTest(ctx,root,task,proof,run);
  assert.equal((await check()).valid,false);
  Object.assign(events[0].data,{name:'pwsh',arguments:JSON.stringify({command:task.command})});
  const body=[{type:'text',text:'# pass 1'}];
  run.outputDigest=digest(JSON.stringify(body));
  events[1].data.message.content=body;
  assert.equal((await check()).valid,true);
  events.push(events[1]);
  assert.equal((await check()).valid,false);
  events.pop();
  body[0].text='other';
  assert.equal((await check()).valid,false);
});

test('F11 目录重建与注册代次不能沿用原身份', t=>{
  const {root}=fixture(t);
  const original = workspaceIdentity(root,'a');
  assert.notEqual(original,workspaceIdentity(root,'b'));
  const dir=join(root,'new');
  mkdirSync(dir);
  assert.notEqual(original,workspaceIdentity(dir,'a'));
});

test('F06/F07 替换执行代次或同命令的测试后，旧核验凭据不能重用',async()=>{
  const {evidenceVersion}=await import('../src/dsh/engineering/delivery.mjs');
  const task={id:'a',command:'npm test'};
  const data={binding:'a',coordination:{generation:1,records:[{generation:1,id:'a',child:'child'}]},
    runs:[{command:task.command,id:'first'}]};
  const original=evidenceVersion(data,task);
  data.revision=2;
  assert.equal(evidenceVersion(data,task),original);
  data.coordination.generation++;
  assert.notEqual(evidenceVersion(data,task),original);
  data.coordination.generation--;
  data.runs[0].id='second';
  assert.notEqual(evidenceVersion(data,task),original);
});

test('F03/F07 业务验收、放行与发布无法由局部回执替代',()=>{
  const claims={test:{valid:true},review:{valid:true},local:true,blocked:false};
  assert.equal(gate({...claims,blocked:true}).eligible,false);
  assert.equal(gate({...claims,review:null,exceptionUsed:true}).eligible,false);
  assert.equal(gate({...claims,liveRequired:true}).eligible,false);
  assert.equal(gate(claims).eligible,true);
  assert.equal(gate(claims).release,false);
});
test('盲审拒绝继承历史、附加消息、旧回合终态和替换后的指派',async t=>{
  const h=fixture(t);
  h.history.inheritedEventCount=8;
  h.events.forEach(e=>e.seq+=8);
  assert.equal((await h.inspect()).valid,false);
  h.history.inheritedEventCount=0;
  h.events.forEach(e=>e.seq-=8);
  const msg=text=>({type:'user/message',data:{message:{content:[{type:'text',text}]}}});
  const push=e=>{h.events.unshift(e);h.events.forEach((v,i)=>v.seq=i);};
  push({type:'user/message',data:{source:{kind:'runtime-context',form:'snapshot'},content:[{type:'text',text:'<system-reminder>host'}]}});
  h.record.brief=digest('按声明文件复核');
  assert.equal((await h.inspect()).valid,true);
  h.record.brief=digest('不同指派');
  assert.equal((await h.inspect()).valid,false);
  h.record.brief=digest('按声明文件复核');
  push(msg('作者已经测过'));
  assert.equal((await h.inspect()).valid,false);
  h.events.shift();
  h.events.push({type:'turn/start',seq:6,data:{turn:2}});
  assert.equal((await h.inspect()).valid,false);
});
