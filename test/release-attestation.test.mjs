import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { inspectRelease, releaseAuthority } from '../scripts/release-attestation.mjs';
import { inventory, checkDeployment } from '../scripts/desktop-deployment.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
if (process.platform === 'win32') test('Windows 运维脚本均可由 PowerShell 7 解析，不执行脚本', () => {
  const cwd = fileURLToPath(new URL('../scripts/',import.meta.url));
  execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command',`
    $ErrorActionPreference='Stop'
    if ($PSVersionTable.PSVersion.Major -lt 7) {throw 'PowerShell 7 required'}
    $files=@(Get-ChildItem -File -Filter '*.ps1')
    if (!$files.Count) {throw 'Missing operator tools'}
    foreach ($f in $files) {
      $errors=$null
      $null=[System.Management.Automation.Language.Parser]::ParseFile($f.FullName,[ref]$null,[ref]$errors)
      if ($errors.Count) {throw $f.Name}
    }
  `],{cwd,windowsHide:true});
});
if (process.platform === 'win32') test('Windows 退出观察须等句柄就绪，拒绝空白和倒退时间，保留实际 GPU 延迟', () => {
  const cwd = fileURLToPath(new URL('../scripts/',import.meta.url));
  execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command',`
    $ErrorActionPreference='Stop'
    $file=(Get-Item -LiteralPath './verify-desktop-exit.ps1').FullName
    $ast=[System.Management.Automation.Language.Parser]::ParseFile($file,[ref]$null,[ref]$null)
    $func=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
      $n.Name -eq 'Get-TiangongExitMilliseconds'},$true)
    . ([scriptblock]::Create($func.Extent.Text))
    $origin=[datetime]::UtcNow
    $sample=[pscustomobject]@{StartTime=$origin.AddMilliseconds(90);Ready=$false;End=[datetime]::FromFileTimeUtc(0)}
    Add-Member -InputObject $sample -MemberType ScriptMethod -Name WaitForExit -Value {
      param($timeout) if($timeout -ne 0){throw 'Blocking poll'}; return $this.Ready
    }
    Add-Member -InputObject $sample -MemberType ScriptProperty -Name ExitTime -Value {
      if(!$this.Ready){throw 'Premature exit time read'}; return $this.End
    }
    if($null -ne (Get-TiangongExitMilliseconds $sample $origin)){throw 'Expected pending'}
    $sample.Ready=$true
    foreach($time in @($sample.End,$origin.AddMilliseconds(89))){
      $sample.End=$time
      try {Get-TiangongExitMilliseconds $sample $origin;throw 'Expected rejection'}
      catch {if($_.Exception.Message -ne 'Invalid process exit timestamp'){throw}}
    }
    $sample.End=$origin.AddMilliseconds(150031)
    if((Get-TiangongExitMilliseconds $sample $origin) -ne 150031){throw 'Incorrect measurement'}
  `],{cwd,windowsHide:true});
});
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const manifest = { name: '@erii0811/tiangong-dsh', version: '0.0.0-test', main: './lib/index.js',
  exports: { '.': './lib/index.js', './client': './lib/client.js' } };

// 合成 npm 结构，入口若被执行就会抛错。测试不启动 DSH，不使用仓库的正式产物或任何现存密钥。
const host = 'throw Error("unexpected execution")';
function archive(extra = []) {
  const chunks = [];
  for (const [name, data, type = '0'] of [
    ['package.json', JSON.stringify(manifest)], ['lib/index.js', host], ['lib/client.js', 'client'], ...extra,
  ]) {
    const header = Buffer.alloc(512);
    const bytes = Buffer.from(data);
    header.write('package/' + name);
    header.write(bytes.length.toString(8).padStart(11, '0'), 124);
    header.fill(32, 148, 156);
    header.write(type, 156);
    header.write('ustar\x0000', 257);
    header.write(header.reduce((sum, n) => sum + n, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

import { exitObservation } from './fixtures/exit-observation.mjs';

function keyFor(name) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pin = { principal: sha(name), publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
  return { pin, sign: bytes => sign(null, bytes, privateKey) };
}

function setup(t, gpuMode = 'skip-dx12-info', beforeAudit) {
  const root = mkdtempSync(join(tmpdir(), 'tg-release-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const control = join(root, 'control'), inbox = join(root, 'inbox'), dir = join(inbox, 'records');
  mkdirSync(control);
  for (const role of ['controller','issuer','approver']) mkdirSync(join(control,role));
  mkdirSync(dir, { recursive: true });
  const tgz = join(inbox, 'test.tgz'), proof = join(inbox, 'proof.json');
  writeFileSync(tgz, archive());
  const issuer = keyFor('issuer'), approver = keyFor('approver');
  const audit = keyFor('audit');
  const exe=sha('exe'), asar=sha('asar'), args=['--disable-gpu-process-for-dx12-info-collection'];
  const plan={profile:'tiangong.dsh.deployment.v1',...inspectRelease(tgz), build:sha('build'),
    exe,asar,platform:'win32',arch:'x64',gpuMode,args};
  write(join(dir,'deployment.json'),plan);
  const policy = { profile: 'tiangong.dsh.release.v3', scope: 'desktop', ...inspectRelease(tgz),
    build: sha('build'), dsh: '0.3.0-rc.1', suite: sha('suite'), environment: sha(JSON.stringify(plan)),
    audit:audit.pin, runner:sha('runner'), controller:sha('controller'), entrySHA256:sha('link'),
    casesSHA256:sha(JSON.stringify(Array.from({length:450},(_,i)=>sha('case'+i)).sort())),
    builder: sha('builder'), reviewer: sha('reviewer'), tester: sha('tester'),
    wrapperSHA256: sha('test-wrapper'), gpuMode, tests: 450, locales: 867,
    issuer: issuer.pin, approver: approver.pin, notBefore: Date.now() - 600000, expiresAt: Date.now() + 7200000 };
  const policyFile = join(control, 'policy.json');
  write(policyFile, policy);
  const pin = sha(readFileSync(policyFile));
  const authority = {...releaseAuthority(control,pin), ...releaseAuthority(control,pin,'issuer'), ...releaseAuthority(control,pin,'approver')};
  // Create a real challenge at an earlier simulated test clock. The production
  // authority has no caller-supplied clock and permits no backdated evidence.
  function earlier(){
    const clock=Date.now;
    Date.now=()=>clock()-500000;
    try{return authority.challenge(tgz);}finally{Date.now=clock;}
  }
  const request=earlier();
  const file = name => join(dir, name + '.json');
  const rows = {};
  const init=()=>{
    const {subject,nonce,issuedAt:startedAt}=request;
    const desktop=exitObservation(policy.build,gpuMode,policy.wrapperSHA256);
    desktop.verdict.challenge=nonce;
    Object.assign(desktop.launcher,subject,{challenge:nonce});
    desktop.verdict.timeline.forEach((phase,i)=>Object.assign(phase,{startUtcMs:startedAt+100+i*151000,code:1}));
    desktop.attempts.forEach((a,i)=>{
      a.selected=i!==1;
      for(const o of a.observations)if(o.step==='mounted')Object.assign(o,{themes:['light','dark'],panelErrors:0});
    });
    const outcome={closed:true,childReads:1};
    const recovered={state:'committed',creates:1,resumes:1,oldAttempts:2,forbiddenWrites:0,childReads:1,outcome};
    const facts=[recovered,{effect:'uncertain',state:'issued',creates:1,resumes:0,oldAttempts:2,forbiddenWrites:0},
      structuredClone(recovered),structuredClone(recovered),
      {commits:0,spent:true,repeatedApprovals:0}];
    const faults={signature:subject.build,hostBuild:subject.host,runtime:{dsh:subject.dsh},ok:true,stable:true,nonce,
      artifact:subject.artifact,client:subject.client,environment:subject.environment,
      rows:['control','B08','B08-flush','B09','B04'].map((boundary,i)=>({boundary,status:'PASS',cleaned:true,interrupted:i!==0,...facts[i]}))};
    const checks={nonce,build:subject.build,exitCode:0,cases:Array.from({length:450},(_,i)=>sha('case'+i)),fail:0,cancelled:0,skipped:0,todo:0,
      upstreamVerified:14,packageVerified:true,locales:867};
    beforeAudit?.({desktop,faults,checks});
    const endedAt=startedAt+480000;
    const fingerprint=role=>sha(Buffer.from(role.pin.publicKey,'base64'));
    const events=rows=>rows.map((row,i)=>({...row,time:startedAt+100+i,receipt:sha(JSON.stringify(row))}));
    const launch={exe,asar,entrySHA256:policy.entrySHA256,args,workspaceReady:true,nativeGpu:true};
    const statement={profile:policy.profile,purpose:'windows-audit',request:sha(JSON.stringify(request)),
      principal:audit.pin.principal,issuer:fingerprint(audit),at:endedAt,nonce,policy:request.policy,subject,startedAt,endedAt,
      measurements:sha(JSON.stringify([desktop,checks,faults])),
      denied:events([
        {actor:policy.runner,action:'write-control',target:policy.controller,result:'denied',reason:'acl-denied'},
        {actor:policy.runner,action:'use-key',target:fingerprint(issuer),result:'denied',reason:'key-policy-denied'},
        {actor:issuer.pin.principal,action:'use-key',target:fingerprint(approver),result:'denied',reason:'key-policy-denied'},
        {actor:approver.pin.principal,action:'consume',target:policy.controller,result:'denied',reason:'controller-policy-denied'},
      ]),
      controls:events([
        {actor:policy.controller,action:'write-control',target:policy.controller,result:'allowed'},
        {actor:issuer.pin.principal,action:'use-key',target:fingerprint(issuer),result:'allowed'},
        {actor:approver.pin.principal,action:'use-key',target:fingerprint(approver),result:'allowed'},
        {actor:policy.controller,action:'consume',target:policy.controller,result:'allowed'},
      ]),
      routes:events([
        {route:'managed',...launch,owner:sha('first')},
        {route:'second-instance',...launch,owner:sha('first'),singleOwner:true,ownerManaged:true,activationObserved:true},
        {route:'restart',...launch,owner:sha('restart'),newProcess:true},
        {route:'windows-logon',...launch,automatic:true,firstProcess:true},
        {route:'installer-relaunch',...launch,priorAsar:sha('prior'),installerVerified:true,firstProcess:true},
      ]),
      alternatives:events([{route:'desktop',state:'managed',...launch},
        ...['start-menu','protocol','crash-recovery'].map(route=>({route,state:'blocked',enforced:true}))]),
    };
    const permissions={statement,signature:audit.sign(Buffer.from(JSON.stringify(statement))).toString('base64')};
    write(file('observations'),{nonce,subject,startedAt,endedAt,desktop,checks,faults,permissions});
    authority.prepare(tgz,dir,request);
    for(const name of ['entry','restart','failure','cleanup','renderer','slots','theme','checks','permissions']) rows[name]=JSON.parse(readFileSync(file(name)));
  };
  init();
  const refresh = () => {
    Object.assign(request,earlier());
    for(const name of Object.keys(rows))rmSync(file(name),{force:true});
    init();
  };
  const attest = (signBytes = issuer.sign) => authority.attest(tgz, request, nonce => {
    assert.equal(nonce, request.nonce);
    return dir;
  }, signBytes);
  const approve = (report, signBytes = approver.sign) => authority.approve(tgz, dir, report, signBytes);
  const verify = bundle => authority.verify(tgz, dir, bundle);
  const cli = (...args) => new Promise(resolve => {
    const script = fileURLToPath(new URL('../scripts/release-attestation.mjs', import.meta.url));
    execFile(process.execPath, [script, ...args], { windowsHide: true, env: {
      ...process.env, TIANGONG_RELEASE_CONTROL: control, TIANGONG_RELEASE_POLICY_SHA256: pin,
    } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  return { control, pin, policy, policyFile, issuer, approver, audit, tgz, proof, dir, file, rows, request, authority,
    attest, approve, verify, cli, refresh };
}

test('P7 有审计签名也要独立核对用例名单、真实收工状态与恢复结果',t=>{
  for(const change of [
    x=>x.checks.cases[1]=sha('unregistered-case'),
    x=>x.faults.rows[2].outcome.childReads=0,
    x=>x.faults.rows[1].forbiddenWrites=1,
    x=>{for(const i of [0,2,3])x.faults.rows[i].outcome.closed='false';},
    x=>x.desktop.attempts[0].observations[3].official.push('tg-resume'),
  ]) assert.throws(()=>setup(t,'skip-dx12-info',change),/checks|failure|cleanup-state/);
});

test('生产记录要求独立原始观测、完整三次强停、主题与时间一致，禁止重标旧证据',async t=>{
  const h=setup(t);
  const file=h.file('observations');
  for(const mutate of [
    x=>x.nonce=sha('old'), x=>x.desktop.launcher.challenge=sha('old'),
    x=>x.desktop.launcher.artifact=sha('replace'), x=>x.desktop.verdict.challenge=sha('old'),
    x=>x.desktop.verdict.timeline[1].startUtcMs=x.startedAt,
    x=>x.desktop.verdict.timeline[0].code=0,x=>x.endedAt=x.startedAt+1,
    x=>x.desktop.attempts[0].observations[2].themes.pop(),
    x=>x.desktop.attempts[0].observations[2].panelErrors=1,
    x=>x.checks.cases.fill(sha('duplicate')),x=>x.permissions.statement.denied.pop(),
    x=>x.faults.rows[3].forbiddenWrites=1,x=>x.faults.rows[4].commits=1,
  ]){
    const data=JSON.parse(readFileSync(file));
    mutate(data);
    write(file,data);
    let signed=false;
    await assert.rejects(h.attest(()=>{signed=true;}));
    assert.equal(signed,false);
    h.refresh();
  }
  const bundle=await h.approve(await h.attest());
  const original=readFileSync(file);
  writeFileSync(file,Buffer.concat([original,Buffer.from('\n')]));
  assert.throws(()=>h.verify(bundle),/statement/);
  unlinkSync(file);
  assert.throws(()=>h.authority.consume(h.tgz,h.dir,bundle));
});

test('生产角色能力隔离，演练与旧策略不能发起生产验收', t=>{
  const h=setup(t);
  for(const role of ['issuer','approver']){
    const service=releaseAuthority(h.control,h.pin,role);
    for(const action of ['consume','challenge','revoke'])assert.equal(service[action],undefined);
  }
  assert.equal(releaseAuthority(h.control,h.pin).attest,undefined);
  for(const profile of ['tiangong.dsh.release.v1','tiangong.dsh.release.v2','tiangong.dsh.rehearsal.v1']){
    write(h.policyFile,{...h.policy,profile});
    assert.throws(()=>releaseAuthority(h.control,sha(readFileSync(h.policyFile))).challenge(h.tgz),/policy/);
  }
});

test('仅在新目录预部署，复验宿主、真实包、额外文件和启动策略，不执行来件',t=>{
  const h=setup(t);
  const desktop=join(h.dir,'desktop'),target=join(h.dir,'package'),plan=join(h.dir,'plan.json');
  mkdirSync(join(desktop,'resources'),{recursive:true});
  const exe=join(desktop,'DeepSeek Harness.exe'),app=join(desktop,'resources','app.asar');
  writeFileSync(exe,'fixture');writeFileSync(app,'fixture');
  const p=inventory(h.tgz,desktop,h.policy.build);
  write(plan,p);
  const pin=sha(readFileSync(plan));
  const run=stage=>checkDeployment(h.tgz,desktop,target,plan,pin,stage);
  assert.deepEqual(run(true).args,['--disable-gpu-process-for-dx12-info-collection']);
  assert.throws(()=>run(true));
  assert.equal(run().release,false);
  write(plan,{...p,args:['--disable-gpu']});
  assert.throws(()=>run(),/plan/);
  assert.throws(()=>checkDeployment(h.tgz,desktop,target,plan,sha(readFileSync(plan))),/drift/);
  write(plan,p);
  writeFileSync(app,'other');assert.throws(()=>run(),/drift/);writeFileSync(app,'fixture');
  writeFileSync(join(target,'extra'),'x');assert.throws(()=>run(),/extra/);unlinkSync(join(target,'extra'));
  writeFileSync(join(target,'lib','index.js'),'x');assert.throws(()=>run(),/mismatch/);
});

test('发行验收独立复核和离线验签可重复，两个进程竞争消费只有一次成功且没有发布权', async t => {
  const h = setup(t);
  assert.deepEqual(JSON.parse((await h.cli('inspect', h.tgz)).stdout), {
    artifact: sha(readFileSync(h.tgz)), host: sha(host), client: sha('client'), version: manifest.version,
  });
  const report = await h.attest();
  const bundle = await h.approve(report);
  write(h.proof, bundle);
  assert.equal(h.verify(bundle).consumed, false);
  assert.equal(h.verify(bundle).release, false);
  const args = [h.tgz, h.dir, h.proof];
  assert.equal(JSON.parse((await h.cli('verify', ...args)).stdout).verified, true);
  const both = await Promise.all([h.cli('consume', ...args), h.cli('consume', ...args)]);
  assert.deepEqual(both.map(x => x.code).sort(), [0, 1]);
  const result = JSON.parse(both.find(x => x.code === 0).stdout);
  assert.ok(result.consumed && !result.release);
  assert.throws(() => h.verify(bundle), /closed/);
  assert.throws(() => h.authority.revoke(h.request.nonce), /closed/);
});

test('策略须独立钉住，拒绝角色或公钥复用、任务级范围、过期、环境漂移及私钥参数', async t => {
  const h = setup(t);
  assert.throws(() => releaseAuthority(h.control, sha('wrong')).challenge(h.tgz), /policy-pin/);
  for (const edit of [
    p => p.audit.publicKey = p.issuer.publicKey, p => p.audit.principal = p.tester,
    p => p.runner = p.controller, p => p.controller = p.approver.principal, p => delete p.entrySHA256,
    p => p.issuer.principal = p.builder, p => p.tester = p.reviewer,
    p => p.approver.publicKey = p.issuer.publicKey, p => p.scope = 'host',
    p => p.profile = 'tiangong.dsh.live.v1', p => p.expiresAt = Date.now() - 1,
    p => p.notBefore = Date.now() + 60000, p => p.privateKey = 'denied',
    p => p.host = sha('wrong'), p => p.version = '1.0.0', p => delete p.gpuMode, p => p.gpuMode = 'disable-gpu',
  ]) {
    const changed = structuredClone(h.policy);
    edit(changed);
    write(h.policyFile, changed);
    assert.throws(() => releaseAuthority(h.control, sha(readFileSync(h.policyFile))).challenge(h.tgz));
  }
  write(h.policyFile, { ...h.policy, environment: sha('other') });
  await assert.rejects(h.attest(), /policy-pin/);
  const result = await h.cli('challenge', h.tgz, '--private-key', 'denied');
  assert.equal(result.code, 1);
  assert.ok(!result.stderr.includes('denied'));
});

test('签发前逐项拒绝缺失、失败、重复来源、串用其他候选或环境和虚报自动检查', async t => {
  const h = setup(t);
  let signed = false;
  const reject = async () => {
    await assert.rejects(h.attest(() => { signed = true; }));
    h.refresh();
  };
  for (const [name, row] of Object.entries(h.rows)) {
    unlinkSync(h.file(name));
    await reject();
    write(h.file(name), { ...row, passed: false });
    await reject();
    write(h.file(name), row);
  }
  for (const key of [...Object.keys(h.request.subject), 'nonce']) {
    write(h.file('entry'), { ...h.rows.entry, [key]: sha('other') });
    await reject();
  }
  write(h.file('entry'), h.rows.entry);
  for (const [name, edit] of [
    ['theme', { raw: sha('slots') }], ['theme', { light: false }], ['permissions', { keyIsolated: false }],
    ['checks', { skipped: 1 }], ['checks', { tests: 1, pass: 1 }], ['checks', { locales: 1 }],
    ['checks', { pass: 10 }], ['checks', { packageVerified: false }],
  ]) {
    const row = h.rows[name];
    write(h.file(name), { ...row, observation: { ...row.observation, ...edit } });
    await reject();
    write(h.file(name), row);
  }
  assert.equal(signed, false);
});

test('独立退出要求桌面长测、两种状态恢复、三次原生主进程强停和逐次 GPU 自行退出', async t => {
  const h = setup(t);
  for (const edit of [
    r => r.signature = sha('old'), r => r.wrapperSHA256 = sha('other'),
    r => r.launcher.signature = sha('old'), r => r.launcher.cycles = 19,
    r => r.launcher.disabledRestart = false, r => r.attempts[2].enabled = true,
    r => r.attempts[0].observations[3].style = 1, r => r.attempts[0].observations.pop(),
    r => r.attempts[0].observations[3].official.push('tg-pause'),
    r => r.attempts[0].observations[3].knowledge = true,
    r => r.attempts[0].observations[4].official[0]='tg-pause',
    r => r.attempts[0].observations[4].panelErrors=1,
    r => delete r.attempts[0].observations[4].themes,
    r => r.verdict.noAssist = false, r => r.attempts[0].journal.push('quit-requested'),
    r => r.attempts[0].gpuMode = 'default', r => r.attempts[1].primaryKilled = false,
    r => r.verdict.timeline[0].gpus[0].glDisabled = true, r => r.verdict.timeline[0].exitMs = 100000,
    r => r.verdict.gpuAssists = 1, r => r.verdict.unattendedClean = false, r => r.exitCode = 2,
    r => delete r.verdict.observedGpu, r => r.verdict.observedGpu = 0, r => r.verdict.observedPrimaries = 2,
    r => r.verdict.nativeGpu = false, r => delete r.verdict.primaryOnly, r => r.verdict.timeline[1].gpus.pop(),
    r => r.verdict.timeline[0].gpus[0].assisted = true, r => r.verdict.timeline[0].gpus[0].endMs = 155001,
  ]) {
    const row = structuredClone(h.rows.cleanup);
    edit(row.observation);
    write(h.file('cleanup'), row);
    await assert.rejects(h.attest(), /cleanup/);
    h.refresh();
  }
});

test('发行策略仅接受关闭 DX12 采集，拒绝默认参数或遗漏策略', async t => {
  assert.throws(()=>setup(t,'default'),/windows-policy/);
  const h=setup(t);
  for(const mode of [undefined,'default']){
    const row=structuredClone(h.rows.cleanup);
    row.observation.verdict.gpuMode=mode;
    write(h.file('cleanup'),row);
    await assert.rejects(h.attest(), /cleanup/);
    h.refresh();
  }
});

test('入口和拒绝记录即使通过机器签名也须逐项核对真实动作、权限与候选', async t => {
  const h=setup(t);
  const file=h.file('observations');
  for(const [edit,reason] of [
    [s=>s.denied[1].actor=s.denied[2].actor,/permissions/],
    [s=>s.denied[0].result='allowed',/permissions/],
    [s=>s.denied.pop(),/permissions/],
    [s=>s.denied[2].target=sha('other'),/permissions/],
    [s=>delete s.denied[0].reason,/permissions/],
    [s=>s.denied[1].reason='network-error',/permissions/],
    [s=>s.denied[2].reason='missing-key',/permissions/],
    [s=>s.denied[3].reason='acl-denied',/permissions/],
    [s=>delete s.controls,/permission-controls/],
    [s=>s.controls.pop(),/permission-controls/],
    [s=>s.controls[0].actor=s.denied[0].actor,/permission-controls/],
    [s=>s.controls[1].target=s.controls[2].target,/permission-controls/],
    [s=>s.controls[2].result='denied',/permission-controls/],
    [s=>s.controls[3].action='write-control',/permission-controls/],
    [s=>s.controls[0].receipt=s.denied[0].receipt,/permission-controls/],
    [s=>s.controls[2].time=s.startedAt-1,/permission-controls/],
    [s=>s.alternatives[1].receipt=s.controls[0].receipt,/alternatives/],
    [s=>s.routes[0].receipt=s.denied[2].receipt,/routes/],
    [s=>s.routes[2].time=s.routes[0].time,/route-clock/],
    [s=>s.routes[0].entrySHA256=sha('other'),/routes/],
    [s=>s.routes[1].singleOwner=false,/routes/],
    [s=>delete s.routes[0].owner,/owner/],
    [s=>s.routes[1].owner=sha('other'),/routes/],
    [s=>s.routes[1].ownerManaged=false,/routes/],
    [s=>delete s.routes[1].activationObserved,/routes/],
    [s=>s.routes[1].activationObserved=false,/routes/],
    [s=>s.routes[2].owner=s.routes[0].owner,/owner/],
    [s=>delete s.routes[3].firstProcess,/routes/],
    [s=>s.routes[4].firstProcess=false,/routes/],
    [s=>s.routes[3].route='startup-copy',/routes/],
    [s=>s.routes[4].route='updated-argument',/routes/],
    [s=>s.routes[4].priorAsar=s.routes[4].asar,/update/],
    [s=>s.routes[4].time=s.endedAt+1,/routes/],
    [s=>s.routes[3].args=['--disable-gpu'],/routes/],
    [s=>s.alternatives[2].enforced=false,/alternatives/],
    [s=>s.alternatives.pop(),/alternatives/],
    [s=>s.at=s.endedAt-1,/audit-clock/],
    [s=>s.measurements=sha('other'),/statement/],
    [s=>s.request=sha('other'),/statement/],
  ]){
    const source=JSON.parse(readFileSync(file));
    edit(source.permissions.statement);
    source.permissions.signature=h.audit.sign(Buffer.from(JSON.stringify(source.permissions.statement))).toString('base64');
    write(file,source);
    await assert.rejects(h.attest(()=>assert.fail('提前签发')),reason);
    h.refresh();
  }
});

test('双签后重新核对机器回执中的合法对照及 Host 实际部署，失败不消费', async t=>{
  const h=setup(t);
  const bundle=await h.approve(await h.attest());
  const file=h.file('observations');
  const original=readFileSync(file);
  for(const [edit,reason] of [
    [s=>s.permissions.statement.controls[3].actor=h.policy.runner,/permission-controls/],
    [s=>s.permissions.statement.routes[1].ownerManaged=false,/routes/],
    [s=>s.faults.artifact=sha('other'),/failure/],
    [s=>delete s.faults.client,/failure/],
    [s=>s.faults.environment=sha('wrong-plan'),/failure/],
  ]){
    const source=JSON.parse(original);
    edit(source);
    const {permissions,desktop,checks,faults}=source;
    permissions.statement.measurements=sha(JSON.stringify([desktop,checks,faults]));
    permissions.signature=h.audit.sign(Buffer.from(JSON.stringify(permissions.statement))).toString('base64');
    write(file,source);
    assert.throws(()=>h.verify(bundle),reason);
    assert.throws(()=>h.authority.consume(h.tgz,h.dir,bundle),reason);
  }
  writeFileSync(file,original);
  assert.equal(h.verify(bundle).consumed,false);
});

test('写入消费终态采用同一次时间采样，到期或回拨不占用消费记录', async t=>{
  const h=setup(t);
  const bundle=await h.approve(await h.attest());
  const at=bundle.approval.statement.at;
  // Count validate() reads so only the final ledger timestamp crosses the boundary.
  const clock=t.mock.method(Date,'now',()=>at);
  h.verify(bundle);
  const reads=clock.mock.callCount();
  for(const late of [h.request.expiresAt,at-1]){
    clock.mock.resetCalls();
    clock.mock.mockImplementationOnce(()=>late,reads);
    assert.throws(()=>h.authority.consume(h.tgz,h.dir,bundle),/clock/);
    assert.throws(()=>readFileSync(join(h.control,'controller',h.request.nonce+'.closed.json')),{code:'ENOENT'});
  }
});

test('签发之前拒绝自签审计，复核与消费必须重新校验部署清单原件', async t=>{
  const h=setup(t);
  const source=JSON.parse(readFileSync(h.file('observations')));
  source.permissions.signature=h.issuer.sign(Buffer.from(JSON.stringify(source.permissions.statement))).toString('base64');
  write(h.file('observations'),source);
  await assert.rejects(h.attest(),/signature/);
  h.refresh();
  const report=await h.attest();
  const plan=readFileSync(h.file('deployment'));
  writeFileSync(h.file('deployment'),Buffer.concat([plan,Buffer.from([10])]));
  await assert.rejects(h.approve(report),/deployment/);
  writeFileSync(h.file('deployment'),plan);
  const bundle=await h.approve(report);
  unlinkSync(h.file('deployment'));
  assert.throws(()=>h.authority.consume(h.tgz,h.dir,bundle));
});

test('签发和复核分开且各限一次，签名无效或替换观测不得通过', async t => {
  const h = setup(t);
  const report = await h.attest();
  await assert.rejects(h.authority.attest(h.tgz, h.request, () => assert.fail('重放不能重跑套件')), /already-inspection/);
  const bundle = await h.approve(report);
  for (const [owner,stage] of [['controller','request'],['issuer','inspection'],['approver','acceptance']]){
    const name=h.request.nonce+'.'+stage+'.json';
    assert.ok(readFileSync(join(h.control,owner,name)).length);
    assert.throws(()=>readFileSync(join(h.control,name)),{code:'ENOENT'});
  }
  await assert.rejects(h.approve(report), /already-acceptance/);
  for (const edit of [
    b => b.request.policy = sha('wrong'), b => b.request.nonce = sha('other'),
    b => b.approval.signature = b.inspection.signature, b => b.approval.statement.at += 10000,
    b => b.inspection.statement.checks.pop(), b => b.inspection.statement.issuer = h.policy.builder,
    b => b.publicKey = h.policy.issuer.publicKey, b => b.request.expiresAt++, b => delete b.approval,
  ]) {
    const altered = structuredClone(bundle);
    edit(altered);
    assert.throws(() => h.verify(altered));
  }
  const theme = h.rows.theme;
  theme.observation.raw = sha('other');
  write(h.file('theme'), theme);
  assert.throws(() => h.verify(bundle), /statement/);
});

test('签名服务用错密钥时拒绝，签名期间替换制品或撤销也须失败', async t => {
  const a = setup(t);
  await assert.rejects(a.attest(a.approver.sign), /signature/);
  const b = setup(t);
  await assert.rejects(b.approve(await b.attest(), b.issuer.sign), /signature/);
  const c = setup(t);
  await assert.rejects(c.attest(bytes => {
    writeFileSync(c.tgz, archive([['extra', 'new']]));
    return c.issuer.sign(bytes);
  }), /artifact/);
  const d = setup(t);
  await assert.rejects(d.approve(await d.attest(), bytes => {
    d.authority.revoke(d.request.nonce);
    return d.approver.sign(bytes);
  }), /closed/);
});

test('挑战须在外部登记，撤销跨进程生效且不能靠复制旧包恢复', async t => {
  const h = setup(t);
  const bundle = await h.approve(await h.attest());
  const second = h.authority.challenge(h.tgz);
  assert.notEqual(h.request.nonce, second.nonce);
  assert.throws(() => h.verify({ ...bundle, request: second }));
  write(h.proof, bundle);
  assert.equal((await h.cli('revoke', h.request.nonce)).code, 0);
  assert.throws(() => h.verify(bundle), /closed/);
  assert.throws(() => h.authority.consume(h.tgz, h.dir, bundle), /closed/);
  const other = setup(t);
  assert.throws(() => other.authority.verify(h.tgz, h.dir, bundle));
});

test('有效期不超过一小时，时钟倒退、到期及签名等待期间过期均停止', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const a = setup(t), b = setup(t);
  const bundle = await a.approve(await a.attest());
  assert.equal(a.request.expiresAt, now + 3100000);
  t.mock.timers.setTime(now - 500001);
  assert.throws(() => a.verify(bundle), /challenge/);
  t.mock.timers.setTime(now);
  await assert.rejects(b.attest(bytes => {
    t.mock.timers.tick(3600000);
    return b.issuer.sign(bytes);
  }), /challenge/);
  assert.throws(() => a.authority.consume(a.tgz, a.dir, bundle), /challenge/);
});

test('拒绝包内跳转路径、链接、大小写冲突、重复 JSON 键和硬链接回执', async t => {
  const h = setup(t);
  const bytes = readFileSync(h.tgz);
  for (const extra of [['../path', 'x'], ['lib/Index.js', 'x'], ['alias', 'x', '2']]) {
    writeFileSync(h.tgz, archive([extra]));
    assert.throws(() => inspectRelease(h.tgz), /tar/);
  }
  writeFileSync(h.tgz, bytes);
  const path = h.file('entry');
  writeFileSync(path, '{"passed":false,' + JSON.stringify(h.rows.entry).slice(1));
  await assert.rejects(h.attest(), /json/);
  h.refresh();
  linkSync(path, path + '.link');
  await assert.rejects(h.attest(), /file/);
});
