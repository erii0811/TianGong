// Offline cross-check of raw lab records. No authority to attest or release.
// node docs/autonomy/official-p7-check.mjs <old.log> <check.log> <desktop report folder> <candidate.tgz> (run from cold-test build)
import {expectedOfficial, checkExit, packageEntries} from '../../scripts/release-attestation.mjs';
import {fingerprint} from '../../scripts/check-acceptance.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const sha=value=>createHash('sha256').update(value).digest('hex');
const labels=(path,n)=>{
  const bytes=readFileSync(path),log=bytes.toString('utf8').replaceAll('\r\n','\n');
  const suites=new Set([...log.matchAll(/^\s*▶ (.+)$/gm)].map(m=>m[1]));
  const cases=[...log.matchAll(/^\s*✔ (.+?) \([\d.]+ms\)$/gm)].map(m=>m[1]).filter(s=>!suites.has(s));
  assert.equal(cases.length,n);
  assert.equal(new Set(cases).size,n);
  for(const key of ['pass','tests','fail','skipped','todo','cancelled']){
    const hits=[...log.matchAll(new RegExp('^ℹ '+key+' (\\d+)$','gm'))];
    assert.deepEqual(hits.map(m=>Number(m[1])),[key==='pass'||key==='tests'?n:0]);
  }
  assert.match(log,/\[verify:package\] OK:/);
  assert.match(log,/\[verify:upstream\] OK: 14 /);
  const digests=cases.map(sha).sort();
  assert.equal(new Set(digests).size,n);
  return {logSHA256:sha(bytes),n,casesSHA256:sha(JSON.stringify(digests)),cases};
};
const [before,after]=process.argv.slice(2);
const base=labels(before,860), rc=labels(after,925);
const removed=base.cases.filter(s=>!rc.cases.includes(s)),added=rc.cases.filter(s=>!base.cases.includes(s));
assert.deepEqual(removed,[]);
assert.equal(added.length,65);
assert.equal(rc.casesSHA256,'0cf5d436c77fe2ea3d66563f908876455e94cb4717690b5cd938ae6662ee33b9');
const dir=process.argv[4],read=name=>readFileSync(join(dir,name));
const environment=sha(read('deployment.json')),plan=JSON.parse(read('deployment.json'));
assert.equal(environment,'dc8febf90a5dfc79c0cdf034290a04a467031a28bc01d73f7d5a0fb84571157a');
// Cold trials load the frozen build directly. Only the soak mounts the verified deployment.
assert.equal(fingerprint(),plan.build);
const entries=packageEntries(process.argv[5],plan.artifact);
assert.equal(entries.length,157);
for(const [name,bytes] of entries)assert.ok(readFileSync(new URL('../../'+name,import.meta.url)).equals(bytes),name);
const wrapperSHA256=sha(readFileSync(new URL('../../scripts/verify-desktop-exit.ps1',import.meta.url)));
function verify(name,cold){
  const bytes=read(name+'.jsonl'),rows=bytes.toString('utf8').trim().split(/\r?\n/).map(JSON.parse);
  const header=rows.shift(),verdict=rows.pop(),launcher=rows.pop(),n=cold?20:3;
  const {build:signature,gpuMode}=plan;
  assert.equal(header.signature,signature);
  assert.equal(launcher.signature,signature);
  assert.equal(launcher.gpuMode,gpuMode);
  if(cold){
    assert.ok(!launcher.challenge && !launcher.artifact && !launcher.environment);
  }else{
    assert.equal(launcher.environment,environment);
    for(const field of ['artifact','host','client'])assert.equal(launcher[field],plan[field]);
  }
  assert.equal(launcher.preexisting,header.preexisting);
  assert.equal(launcher.remaining,header.preexisting);
  assert.deepEqual([launcher.desktop,launcher.clean,launcher.cycles,launcher.coldCycles],[true,true,cold?0:20,cold?20:0]);
  assert.deepEqual([verdict.gpuMode,verdict.noAssist,verdict.primaryOnly,verdict.nativeGpu,verdict.unattendedClean,
    verdict.launcherExit,verdict.gpuAssists,verdict.late],[gpuMode,true,true,true,true,0,0,0]);
  assert.deepEqual([rows.length,verdict.timeline.length,verdict.observedPrimaries],[n,n,n]);
  if(!cold){
    assert.match(launcher.challenge,/^[a-f0-9]{64}$/);
    assert.equal(launcher.challenge,verdict.challenge);
    const record={signature,launcher,attempts:rows,verdict,exitCode:0,wrapperSHA256};
    checkExit(record,{subject:{build:signature},wrapperSHA256,gpuMode});
    assert.deepEqual(JSON.parse(read('exit.json')),record);
  }
  let mounted=0,disposed=0;
  const runs=rows.map((r,i)=>{
    const t=verdict.timeline[i];
    assert.ok(r.idle && r.finished && r.isolated && r.primaryKilled && r.protocolSame && r.present);
    assert.deepEqual(r.journal,['started','workspace-ready']);
    assert.equal(r.gpuMode,gpuMode);
    assert.ok(Math.abs(r.killMs-t.exitMs)<=2500 && t.code>0 && t.primary===i+1);
    if(cold){
      assert.equal(r.enabled,true);
      assert.deepEqual(r.observations.map(x=>x.step),['host','client','mounted','disposed','mounted','done']);
    }
    let drains=0;
    for(const event of r.observations.slice(2,-1)){
      const on=event.step==='mounted',count=on?10:0;
      if(on)mounted++;else{disposed++;if(r.enabled)drains++;}
      assert.deepEqual([event.count,event.tools,event.knowledge,event.official,event.projection,event.errors,
        event.panelErrors,event.drains],[count,count,on,on?expectedOfficial:[],on,0,0,drains]);
      if(on)assert.deepEqual(event.themes,['light','dark']);
      assert.ok(event.style===Number(on)||(!on&&!r.enabled&&event.style===null));
    }
    const lag=t.gpus.map(g=>{
      assert.ok(g.assisted===false && g.glDisabled===false && g.bornMs>=0 && g.bornMs<=t.exitMs
        && g.endMs>=g.bornMs && g.endMs-t.exitMs<=5000);
      return g.endMs-t.exitMs;
    });
    assert.ok(lag.some(v=>v>=0));
    return {primary:t.primary,killMs:r.killMs,exitMs:t.exitMs,gpuLagMs:lag,
      states:r.observations.slice(2,-1).map(x=>x.step==='mounted'?'M':'D').join('')};
  });
  const times=runs.flatMap(r=>r.gpuLagMs);
  assert.equal(times.length,verdict.observedGpu);
  return {source:cold?'frozen build':'verified deployment',sha256:sha(bytes),mounted,disposed,preexisting:launcher.preexisting,remaining:launcher.remaining,
    nativeGpuCount:times.length,maxLagMs:Math.max(...times),noAssist:true,late:0,runs};
}
delete base.cases;
delete rc.cases;
console.log(JSON.stringify({base,rc,added,removed,environment,wrapperSHA256,
  soak:verify('soak',false),cold:verify('cold',true),production:false,release:false},null,2));
