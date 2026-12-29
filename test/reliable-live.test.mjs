import {test} from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync, linkSync } from 'node:fs';
import { createLiveVerifier } from '../src/dsh/engineering/live-proof.mjs';
import { digest } from '../src/dsh/engineering/ledger.mjs';
import { evidenceVersion,liveDependencies } from '../src/dsh/engineering/claims.mjs';
import { exitObservation } from './fixtures/exit-observation.mjs';
import { issueLive } from '../scripts/issue-live.mjs';

function setup(t,scope='host') {
  const home=mkdtempSync(join(tmpdir(),'tg-live-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'tiangong','live');
  mkdirSync(dir,{recursive:true});
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const task={id:'sample',files:['src/dsh/'+scope+'/index.js']};
  const workspace=digest('workspace');
  const data={binding:workspace,runs:[],coordination:{records:[],generation:1,owner:digest('owner').slice(0,16),principal:digest('lead')}};
  const config={workspace,task:digest(task.id),suite:digest('suite'),scope,version:'0.3.0-rc.1',
    environment:digest('lab'),artifact:digest('tgz'),gpuMode:scope==='desktop'?'default':null,
    principal:digest('custodian'),publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')};
  const build={host:digest('host'),client:digest('client')};
  const verifier=(pin=config)=>createLiveVerifier(home,pin,()=>({...build}));
  const service=verifier();
  const valid={valid:true,at:Date.now(),expiresAt:Date.now()+86400000};
  const claim={workspace,candidate:digest('candidate'),sources:evidenceVersion(data,task),
    test:{...valid,actor:digest('tester'),call:25,result:27},review:{...valid,actor:digest('reviewer'),refs:[1,2]}};
  const check=(v=service,prev=claim.live,create=true)=>v.inspect(data,task,claim,prev,create);
  const pending=check();
  assert.equal(pending.reason,'pending');
  const {request}=pending;
  claim.live=pending;
  const policy={...config,...build,candidate:claim.candidate,build:digest('runner'),wrapperSHA256:digest('wrapper')};
  const path=join(dir,request.nonce+'.json');
  const write=envelope=>writeFileSync(path,JSON.stringify(envelope));
  const observe=nonce=>{
    const checks=Object.fromEntries(['entry','restart','failure','cleanup','renderer','slots','theme','keyboard','accessibility','responsive']
      .map(name=>[name,{passed:true,evidence:digest(name)}]));
    const exit=exitObservation(policy.build,policy.gpuMode,policy.wrapperSHA256);
    checks.cleanup.evidence=digest(JSON.stringify(exit));
    return {...policy,nonce,exit,run:digest(nonce+'run'),checks};
  };
  const issue=(run=observe,key=privateKey,expected=policy)=>issueLive(request,expected,run,bytes=>sign(null,bytes,key));
  return {request,claim,task,data,config,verifier,build,service,check,issue,policy,path,write,observe,
    current:()=>service.current(data,task,claim)};
}

test('实机证明需独立签名，重启可复核，撤销文件、换包、硬链接失效',async t=>{
  const h=setup(t);
  h.write(await h.issue());
  h.claim.live=h.check();
  assert.ok(h.current() && h.check(h.verifier()).valid);
  const path=h.path+'.other';
  linkSync(h.path,path);
  assert.equal(h.current(),false);
  unlinkSync(path);
  h.build.host=digest('other');
  assert.equal(h.check().reason,'build');
  assert.equal(h.current(),false);
  h.build.host=digest('host');
  unlinkSync(h.path);
  assert.equal(h.current(),false);
});
test('多任务分别固定签发人，重复配置或撤销上游证明时阻断下游验收',async t=>{
  const h=setup(t);
  assert.equal(h.check(h.verifier([h.config,h.config])).reason,'scope');
  const service=h.verifier([h.config,{...h.config,task:digest('other')}]);
  const middle={id:'middle',files:['middle.js'],dependsOn:[h.task.id]};
  const last={id:'last',files:['end.js'],dependsOn:['middle']};
  const data={...h.data,tasks:[h.task,middle,last],runs:[],claims:{},coordination:{...h.data.coordination,records:[]}};
  const proofs=new Map([[h.task.id,h.claim.candidate]]);
  const valid=()=>liveDependencies(data,last,proofs,service.current);
  assert.equal(valid(),false);
  h.write(await h.issue());
  data.claims[h.task.id]={...h.claim,live:h.check(service),accepted:true,eligible:true,policy:1,at:Date.now(),expiresAt:Date.now()+5000};
  assert.ok(valid());
  const prior=evidenceVersion(data,last);
  data.claims[h.task.id].contract=digest('new-review');
  assert.notEqual(evidenceVersion(data,last),prior);
  const updated=evidenceVersion(data,last);
  data.claims[h.task.id].live.ref=digest('renewed');
  assert.notEqual(evidenceVersion(data,last),updated);
  assert.equal(valid(),false);
  unlinkSync(h.path);
  assert.equal(valid(),false);
  proofs.set(h.task.id,digest('new'));
  assert.equal(liveDependencies(data,last,proofs,()=>true),false);
});
test('v2 缺少环境、候选包、清理独立记录或复用不同启动策略时拒发',async t=>{
  const h=setup(t,'desktop');
  for(const key of ['artifact','environment','gpuMode']){
    assert.equal(h.check(h.verifier({...h.config,[key]:null})).reason,'unconfigured');
    await assert.rejects(h.issue(undefined,undefined,{...h.policy,[key]:digest('wrong')}));
  }
  for(const mutate of [e=>e.verdict.gpuAssists++,e=>e.verdict.gpuMode='skip-dx12-info',e=>e.exitCode=2,
    e=>e.verdict.timeline[1].gpus[0].assisted=true,e=>e.launcher.cycles=19,e=>e.attempts[0].primaryKilled=false]){
    await assert.rejects(h.issue(nonce=>{
      const r=h.observe(nonce);mutate(r.exit);
      r.checks.cleanup.evidence=digest(JSON.stringify(r.exit));return r;
    }));
  }
});
test('冒充签发人、错工作区、跨任务或 Host 代签桌面均不签发挑战',t=>{
  const h=setup(t);
  for(const principal of [digest('owner'),digest('lead'),h.claim.review.actor,h.claim.test.actor])
    assert.equal(h.check(h.verifier({...h.config,principal})).reason,'separation');
  for(const name of ['task','workspace'])
    assert.equal(h.check(h.verifier({...h.config,[name]:digest('else')})).reason,'scope');
  assert.equal(h.check(h.verifier({})).reason,'unconfigured');
  h.task.files=['src/dsh/client/new.js'];
  assert.equal(h.check().reason,'scope');
});
test('签发端拒绝错误候选、失败或缺项、重复证据和不匹配的私钥',async t=>{
  const h=setup(t,'desktop');
  await assert.rejects(h.issue(undefined,generateKeyPairSync('ed25519').privateKey));
  await assert.rejects(h.issue(undefined,undefined,{...h.policy,candidate:digest('other')}));
  for(const mutate of [x=>x.candidate=digest('another'),x=>delete x.checks.slots,
    x=>delete x.checks.keyboard,x=>delete x.checks.accessibility,x=>x.checks.responsive.passed=false,
    x=>x.checks.theme.passed=false,x=>x.checks.failure=x.checks.restart]) {
    await assert.rejects(h.issue(nonce=>{const result=h.observe(nonce);mutate(result);return result;}));
  }
  h.write(await h.issue());
  assert.equal(h.check().checks.length,10);
});
test('签名、时钟、请求、覆盖、格式任意改变均拒绝，坏文件不授予资格',async t=>{
  const h=setup(t);
  const original=await h.issue();
  for(const [reason,mutate] of [
    ['signature',e=>e.statement.run=digest('forged')],
    ['binding',e=>e.statement.start=h.request.issuedAt-1],
    ['binding',e=>e.statement.end=h.request.expiresAt],
    ['binding',e=>e.statement.request=digest('other')],
    ['coverage',e=>e.statement.checks.pop()],
    ['coverage',e=>e.statement.checks[0][1]='skip'],
    ['invalid',e=>e.publicKey=h.config.publicKey]
  ]) {
    const e=structuredClone(original);
    mutate(e);
    h.write(e);
    assert.equal(h.check().reason,reason);
  }
  writeFileSync(h.path,'{');
  assert.equal(h.check().valid,false);
  writeFileSync(h.path,'x'.repeat(16400));
  assert.equal(h.check().valid,false);
});
test('审查、执行、代次、候选或信任范围变化使证明失效，旧回执不能复制到新随机请求',async t=>{
  const h=setup(t);
  const envelope=await h.issue();
  h.write(envelope);
  h.claim.live=h.check();
  assert.ok(h.current());
  for(const [object,name,value] of [[h.claim.review,'refs',[3]],[h.claim.test,'call',19],
    [h.claim,'candidate',digest('next')],[h.data.coordination,'generation',2],[h.claim,'sources',digest('next')]]) {
    const old=object[name];
    object[name]=value;
    assert.equal(h.current(),false);
    const next=h.check();
    assert.notEqual(next.request.nonce,h.request.nonce);
    writeFileSync(h.path.replace(h.request.nonce,next.request.nonce),JSON.stringify(envelope));
    assert.equal(h.check(h.service,next).reason,'binding');
    object[name]=old;
  }
  assert.equal(h.check(h.verifier({...h.config,suite:digest('next')})).reason,'pending');
  t.mock.timers.enable({apis:['Date'],now:h.request.expiresAt});
  assert.equal(h.current(),false);
  assert.notEqual(h.check().request.nonce,h.request.nonce);
  await assert.rejects(h.issue());
});
