// Local, read-only preflight for a maintainer. Never approves, signs or publishes.
// Enterprise verification remains in the independently deployed release-attestation CLI.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {parseLosslessJson} from '../src/upstream/checked-json.mjs';
import {distribution} from '../src/dsh/update/storage.mjs';
import {fingerprint,checkTests,evidenceRows} from './check-acceptance.mjs';
import {checkReport} from './fault-contract.mjs';
import {checkVolumes} from './check-p7.mjs';
import {checkExit,checkLocalExit,inspectRelease} from './release-attestation.mjs';
import {dx12Switch} from './desktop-deployment.mjs';

const root=resolve(import.meta.dirname,'..');
const sha=data=>createHash('sha256').update(data).digest('hex');
const json=bytes=>parseLosslessJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const hex=/^[0-9a-f]{64}$/;
const prior='95c795905f8621d24ef143557de4e9e735e8bfc0cb304d47c2d831915ba5d434';
const pin=json(readFileSync(new URL('./release-suite.json',import.meta.url)));

export function stressRequired(version, level) {
  assert.match(version,/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
  assert.ok(['standard','full'].includes(level));
  return level==='full'||!version.includes('-rc.');
}

export function checkSuite(log,build) {
  const summary=checkTests(log,evidenceRows());
  assert.deepEqual([...log.matchAll(/^\[verified-build\] (.+)$/gm)].map(m=>m[1]),[build]);
  const suites=new Set([...log.matchAll(/^\s*▶ (.+)$/gm)].map(m=>m[1]));
  const cases=[...log.matchAll(/^\s*✔ (.+?) \([\d.]+ms\)$/gm)].map(m=>m[1])
    .filter(name=>!suites.has(name)).map(sha).sort();
  assert.equal(summary.passed,pin.tests);
  assert.equal(new Set(cases).size,pin.tests);
  assert.equal(sha(JSON.stringify(cases)),pin.casesSHA256,'suite membership');
  return summary;
}

async function behaviors(report,build) {
  const dir=join(root,'scripts/behaviors');
  const specs=[];
  for(const name of readdirSync(dir).filter(f=>f.endsWith('.mjs')).sort()){
    specs.push(...(await import('./behaviors/'+name)).default);
  }
  assert.equal(report.signature,build);
  assert.equal(report.passed,217);
  assert.equal(report.cases.length,217);
  assert.deepEqual(report.cases.map(c=>c.id),specs.map(s=>s.id));
  for(const [i,s] of specs.entries()){
    const row=report.cases[i];
    assert.equal(row.contract,sha(JSON.stringify(s)));
    assert.equal(row.source,sha(readFileSync(join(root,s.file))));
    assert.equal(row.sample,sha(readFileSync(join(root,s.test))));
    assert.deepEqual([row.normal,row.detected,row.restored],[true,true,true]);
    assert.match(row.name,new RegExp(s.match));
  }
}

export function checkUpgrade(r,plan,installed){
  assert.deepEqual([r.signature,r.desktop,r.asar,r.clean,r.pauseDisabledPreserved,r.release],
    [plan.build,plan.exe,plan.asar,true,true,false]);
  assert.ok(Number.isSafeInteger(r.preexisting)&&r.preexisting>=0&&r.remaining===r.preexisting);
  assert.deepEqual(r.episodes.map(e=>e.stage),
    ['seed','upgrade','restart','rollback','rollback-restart','reupgrade','removed']);
  const baseline={artifact:prior,version:'0.2.0-rc.3',files:133,
    tree:'1d66158f8c2956def3861c3f9764940f0201ea8b72caab9c5571647a9cc1d8c7'};
  for(const [i,e] of r.episodes.entries()){
    const expected=[baseline,installed,installed,baseline,baseline,installed,null][i];
    assert.deepEqual(e.before,expected);
    assert.deepEqual(e.after,expected);
    assert.deepEqual(e.events,['started','workspace-ready']);
    assert.deepEqual([e.records,e.slots,e.rpc,e.protocolSame,e.action],
      [!expected?null:i?2:1,expected?10:0,!!expected,true,'stop-primary']);
  }
}

function desktop(bytes,plan,environment,mode) {
  const rows=bytes.toString('utf8').trim().split(/\r?\n/).map(line=>parseLosslessJson(line));
  const header=rows.shift(),verdict=rows.pop(),launcher=rows.pop();
  const wrapperSHA256=sha(readFileSync(join(root,'scripts/verify-desktop-exit.ps1')));
  const policy={subject:plan,wrapperSHA256,gpuMode:'skip-dx12-info'};
  const record={signature:header.signature,attempts:rows,launcher,verdict,exitCode:verdict.launcherExit,wrapperSHA256};
  assert.equal(header.preexisting,launcher.preexisting);
  if(mode==='soak'){
    checkExit(record,policy);
    assert.match(launcher.challenge,hex);
    assert.equal(verdict.challenge,launcher.challenge);
    assert.equal(launcher.environment,environment);
    for(const key of ['host','client','artifact'])assert.equal(launcher[key],plan[key]);
  }else checkLocalExit(record,policy,mode);
  for(const t of verdict.timeline)assert.ok(Number.isInteger(t.code)&&t.code!==0);
  return {mode,primaries:rows.length,cycles:launcher.cycles,cold:launcher.coldCycles,
    gpuMaxMs:Math.max(...verdict.timeline.flatMap(t=>t.gpus.map(g=>g.endMs-t.exitMs)))};
}

export async function preflight([scope,archive,pinned,other,rebuilt,reports,level='standard',...extra]){
  assert.ok(scope==='open'&&!extra.length);
  assert.match(pinned,hex);
  const planHash={},read=name=>{
    const path=resolve(reports,name),stat=lstatSync(path);
    assert.ok(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<16*1024*1024&&realpathSync(path)===path);
    const data=readFileSync(path);
    planHash[name]=sha(data);
    return data;
  };
  const build=fingerprint(),copy=realpathSync(other),file=resolve(archive);
  assert.notEqual(realpathSync(root).toLowerCase(),copy.toLowerCase());
  assert.notEqual(dirname(realpathSync(file)).toLowerCase(),dirname(realpathSync(rebuilt)).toLowerCase());
  assert.equal(fingerprint(copy),build,'rebuild input');
  assert.ok(readFileSync(join(root,'package-lock.json')).equals(readFileSync(join(copy,'package-lock.json'))),'lockfile');
  const meta=inspectRelease(file);
  assert.equal(meta.artifact,pinned);
  assert.deepEqual(inspectRelease(resolve(rebuilt)),meta);
  assert.equal(basename(file),'erii0811-tiangong-dsh-'+meta.version+'.tgz');
  const {entries}=distribution(file,pinned);
  const files=[];
  for(const [path,data] of entries){
    for(const dir of [root,copy])assert.ok(readFileSync(join(dir,path)).equals(data),'build/package mismatch');
    files.push({path,bytes:data.length,sha256:sha(data)});
  }
  files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  const installed={artifact:pinned,version:meta.version,files:files.length,tree:sha(JSON.stringify(files))};
  const plan=json(read('deployment.json'));
  assert.match(plan.exe,hex);
  assert.match(plan.asar,hex);
  assert.deepEqual(plan,{profile:'tiangong.dsh.deployment.v1',...meta,build,exe:plan.exe,asar:plan.asar,
    platform:'win32',arch:'x64',gpuMode:'skip-dx12-info',args:[dx12Switch]});
  const summary=checkSuite(read('check.log').toString('utf8').replaceAll('\r\n','\n'),build);
  await behaviors(json(read('behaviors.json')),build);
  const faults=json(read('faults.json'));
  checkReport(faults);
  const volumes=json(read('volumes.json'));
  assert.equal(volumes.signature,build);
  const physical=checkVolumes(volumes);
  checkUpgrade(json(read('upgrade.json')),plan,installed);
  const full=stressRequired(meta.version,level);
  const modes=full?['soak','cold']:['smoke'];
  const observations=modes.map(mode=>desktop(read(mode+'.jsonl'),plan,planHash['deployment.json'],mode));
  assert.equal(fingerprint(),build);
  assert.equal(fingerprint(copy),build);
  for(const path of [file,resolve(rebuilt)])assert.equal(inspectRelease(path).artifact,pinned);
  return {scope:'open',level:full?'full':'standard',...meta,build,files:files.length,summary,
    casesSHA256:pin.casesSHA256,behaviors:217,faults:faults.summary,crossVolume:18,physical,
    upgradeStages:7,observations,inputs:planHash,readyForReview:true,
    enterpriseVerified:false,updateVerified:false,release:false};
}

if(import.meta.main){
  try{console.log(JSON.stringify(await preflight(process.argv.slice(2)),null,2));}
  catch(error){
    console.error(JSON.stringify({scope:'open',readyForReview:false,release:false,
      reason:error.code==='ENOENT'?'missing material':'preflight rejected'}));
    process.exitCode=1;
  }
}
