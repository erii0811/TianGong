import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {checkExit,checkLocalExit} from '../scripts/release-attestation.mjs';
import {exitObservation} from './fixtures/exit-observation.mjs';
import {stressRequired,checkUpgrade,preflight} from '../scripts/check-release.mjs';
import {fingerprint} from '../scripts/check-acceptance.mjs';
import {resolve} from 'node:path';

test('普通预验严格区分 RC、正式版、完整压力模式和企业协议', async()=>{
  const root=resolve(import.meta.dirname,'..');
  assert.equal(fingerprint(root),fingerprint(root+'/'));
  assert.equal(stressRequired('0.3.0-rc.2','standard'),false);
  assert.equal(stressRequired('0.3.0-rc.2','full'),true);
  assert.equal(stressRequired('0.3.0','standard'),true);
  for(const version of ['0.3.0-alpha.1','0.3.0-rc.X',''])assert.throws(()=>stressRequired(version,'standard'));
  assert.throws(()=>stressRequired('0.3.0-rc.2','enterprise'));
  await assert.rejects(preflight(['enterprise']));
  await assert.rejects(preflight(['open','bad','missing']));
});

test('短测和冷启动回执均不能替代企业长测，缺失一轮或辅助清理必须拒绝',()=>{
  const policy={subject:{build:'b'.repeat(64)},gpuMode:'skip-dx12-info',wrapperSHA256:'f'.repeat(64)};
  const base=exitObservation(policy.subject.build,policy.gpuMode,policy.wrapperSHA256);
  const smoke=structuredClone(base);
  smoke.launcher.cycles=1;
  smoke.attempts[0].observations.splice(5,38);
  smoke.attempts[0].killMs=smoke.verdict.timeline[0].exitMs=20000;
  smoke.verdict.timeline[0].gpus[0].endMs=20001;
  checkLocalExit(smoke,policy,'smoke');
  assert.throws(()=>checkExit(smoke,policy));
  const cold=structuredClone(smoke);
  Object.assign(cold.launcher,{cycles:0,coldCycles:20,disabledRestart:false});
  cold.attempts=Array.from({length:20},()=>structuredClone(smoke.attempts[0]));
  cold.verdict.timeline=cold.attempts.map((_,i)=>({...structuredClone(smoke.verdict.timeline[0]),primary:i+1}));
  cold.verdict.observedPrimaries=cold.verdict.observedGpu=20;
  checkLocalExit(cold,policy,'cold');
  assert.throws(()=>checkExit(cold,policy));
  cold.verdict.timeline[19].gpus[0].assisted=true;
  assert.throws(()=>checkLocalExit(cold,policy,'cold'));
  cold.verdict.timeline[19].gpus[0].assisted=false;
  cold.attempts.pop();
  assert.throws(()=>checkLocalExit(cold,policy,'cold'));
});

test('升级回执复核旧版、候选、回退数据和卸载状态，拒绝跨包套用',()=>{
  const report=JSON.parse(readFileSync(new URL('../docs/autonomy/official-skills-p7-evidence.json',import.meta.url)));
  const r=report.rollout,plan=report.build.plan,installed=structuredClone(r.episodes[1].before);
  checkUpgrade(r,plan,installed);
  for(const mutate of [
    x=>x.episodes[1].after.artifact='0'.repeat(64), x=>x.episodes[3].records=1,
    x=>x.episodes[6].rpc=true,x=>x.episodes.pop(),x=>x.pauseDisabledPreserved=false,
    x=>x.remaining++,x=>x.signature='a'.repeat(64),
  ]){
    const bad=structuredClone(r);mutate(bad);
    assert.throws(()=>checkUpgrade(bad,plan,installed));
  }
});
