// 发行验收方独立安装的离线工具。仅加载 Node 内置模块，候选包始终按字节读取。
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';

const production = 'tiangong.dsh.release.v3';
const rehearsal = 'tiangong.dsh.rehearsal.v1';
const ttl = 3600000;
const MiB = 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
const hash = value => digest(encode(value));
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(value) && value.length <= 48;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const fields = (obj, names) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === names.length && names.every(k => Object.hasOwn(obj, k));
const subset = (obj, expected) => Object.entries(expected).every(([k, v]) => obj?.[k] === v);
const inside = (root, path) => {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
};
class Rejected extends Error {}
function requireThat(ok, reason) {
  if (!ok) throw new Rejected(reason);
}

// 文件必须位于受控快照内。拒绝链接、超限、文件替换和读取中的改写。
function stable(path, limit = 64 * 1024) {
  const before = lstatSync(path, { bigint: true });
  requireThat(before.isFile() && before.nlink === 1n && before.size > 0 && before.size <= limit
    && realpathSync(path) === resolve(path), 'file');
  const same = stat => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every(k => before[k] === stat[k]);
  const fd = openSync(path, 'r');
  try {
    requireThat(same(fstatSync(fd, { bigint: true })), 'file-changed');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset);
      requireThat(count > 0, 'file-changed');
      offset += count;
    }
    requireThat(same(fstatSync(fd, { bigint: true })) && same(lstatSync(path, { bigint: true })), 'file-changed');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function parse(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(text);
  // 只允许 JSON.stringify 的标量表示和可选缩进，避免重复键及数值舍入。
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/gu, token => token.startsWith('"') ? token : '');
  requireThat(JSON.stringify(value) === compact, 'json');
  return value;
}

// 仅识别本项目 npm pack 产生的短路径 USTAR 普通文件，不解包落盘。
function readTar(bytes) {
  const tar = gunzipSync(bytes, { maxOutputLength: 64 * MiB });
  const files = new Map(), names = new Set();
  const octal = field => {
    const text = field.toString('latin1');
    requireThat(/^[0-7]+[ \0]*$/.test(text), 'tar-number');
    return Number.parseInt(text, 8);
  };
  let at = 0;
  while (at + 512 <= tar.length && tar[at] !== 0) {
    const header = tar.subarray(at, at + 512);
    const sum = header.reduce((v, byte, i) => v + (i >= 148 && i < 156 ? 32 : byte), 0);
    requireThat(octal(header.subarray(148, 156)) === sum && header[156] === 48
      && header.toString('latin1', 257, 265) === 'ustar\x0000'
      && !header.subarray(157, 257).some(Boolean) && !header.subarray(345).some(Boolean), 'tar-header');
    const name = header.toString('latin1', 0, 100).replace(/\0+$/, '');
    requireThat(/^package(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)+$/.test(name)
      && !names.has(name.toLowerCase()) && names.size < 4096, 'tar-name');
    names.add(name.toLowerCase());
    const size = octal(header.subarray(124, 136));
    at += 512;
    files.set(name, tar.subarray(at, at + size));
    at += Math.ceil(size / 512) * 512;
  }
  requireThat(tar.length % 512 === 0 && at + 1024 <= tar.length && !tar.subarray(at).some(Boolean), 'tar-end');
  const file = name => {
    const bytes = files.get('package/' + name);
    requireThat(bytes?.length > 0 && bytes.length <= 8 * MiB, 'package-file');
    return bytes;
  };
  file.entries = () => [...files].map(([path, bytes]) => [path.slice(8), bytes]);
  return file;
}

// The installer and the offline inspector must parse exactly the same bytes.
export function packageEntries(tgz, artifact) {
  const bytes=stable(tgz,16*MiB);
  requireThat(hex(artifact) && digest(bytes)===artifact,'artifact');
  const entries=readTar(bytes).entries();
  for(const [path] of entries)requireThat(path.split('/').every(part=>!part.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)),'tar-name');
  return entries;
}

export function inspectRelease(tgz) {
  const bytes = stable(tgz, 16 * MiB);
  const file = readTar(bytes);
  const pkg = parse(file('package.json'));
  requireThat(pkg.name === '@erii0811/tiangong-dsh' && version(pkg.version)
    && pkg.main === './lib/index.js' && pkg.exports?.['.'] === pkg.main
    && pkg.exports?.['./client'] === './lib/client.js', 'manifest');
  return { artifact: digest(bytes), host: digest(file('lib/index.js')), client: digest(file('lib/client.js')), version: pkg.version };
}

const pins = ['artifact', 'host', 'client', 'build', 'suite', 'environment'];
const subjectKeys = [...pins, 'dsh', 'version'];
const gates = ['entry', 'restart', 'failure', 'cleanup', 'renderer', 'slots', 'theme', 'checks', 'permissions'];
const observations = {
  entry: ['desktop', 'isolated', 'installed'],
  restart: ['enabled', 'disabled'],
  failure: ['injected', 'recovered', 'noReplay'],
  renderer: ['rendered', 'noErrors'],
  slots: ['registered', 'disposed'],
  theme: ['light', 'dark'],
  permissions: ['managedPolicy', 'runnerIsolated', 'keyIsolated'],
};

function publicIdentity(role) {
  requireThat(fields(role, ['principal', 'publicKey']) && hex(role.principal)
    && typeof role.publicKey === 'string' && role.publicKey.length === 60, 'identity');
  const der = Buffer.from(role.publicKey, 'base64');
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  requireThat(key.asymmetricKeyType === 'ed25519'
    && key.export({ format: 'der', type: 'spki' }).toString('base64') === role.publicKey, 'identity');
  return { principal: role.principal, fingerprint: digest(der), key };
}

function policyOf(bytes, pin, profile) {
  requireThat(digest(bytes) === pin, 'policy-pin');
  const p = parse(bytes);
  requireThat(fields(p, ['profile', 'scope', ...subjectKeys, 'notBefore', 'expiresAt', 'wrapperSHA256', 'gpuMode', 'tests', 'locales',
    'builder', 'reviewer', 'tester', 'issuer', 'approver',
    ...profile === production ? ['audit','runner','controller','entrySHA256','casesSHA256'] : []]) && p.profile === profile && p.scope === 'desktop'
    && version(p.version) && version(p.dsh) && pins.every(name => hex(p[name]))
    && hex(p.wrapperSHA256) && ['default', 'skip-dx12-info'].includes(p.gpuMode)
    && integer(p.tests) && p.tests > 0 && integer(p.locales) && p.locales > 0
    && integer(p.notBefore) && integer(p.expiresAt) && p.notBefore <= Date.now() && Date.now() < p.expiresAt, 'policy');
  const issuer = publicIdentity(p.issuer), approver = publicIdentity(p.approver);
  const people = [p.builder, p.reviewer, p.tester, issuer.principal, approver.principal];
  requireThat(people.every(hex) && new Set(people).size === people.length
    && issuer.fingerprint !== approver.fingerprint, 'separation');
  let windows = {};
  if (profile === production) {
    const audit = publicIdentity(p.audit);
    const principals = [...people, audit.principal, p.runner, p.controller];
    requireThat(p.gpuMode === 'skip-dx12-info' && hex(p.entrySHA256) && hex(p.casesSHA256) && principals.every(hex)
      && new Set(principals).size === principals.length
      && ![issuer.fingerprint, approver.fingerprint].includes(audit.fingerprint), 'windows-policy');
    windows = { audit, runner:p.runner, controller:p.controller, entrySHA256:p.entrySHA256, casesSHA256:p.casesSHA256 };
  }
  const subject = Object.fromEntries(subjectKeys.map(name => [name, p[name]]));
  return { subject, issuer, approver, ...windows, notBefore: p.notBefore, expiresAt: p.expiresAt,
    wrapperSHA256: p.wrapperSHA256, gpuMode: p.gpuMode, tests: p.tests, locales: p.locales };
}

// Keep the verifier independent of the package-provided catalog.
export const expectedOfficial=Object.freeze(['tg-evolve','tg-handoff','tg-kb-audit','tg-kb-init','tg-kb-sync',
  'tg-pause','tg-repo-watch','tg-resume','tg-review','tg-skill-craft','tg-test-craft','tg-ui-craft']);

// 只认外部退出观察器的完整结果。重新检查三次启动的原始步骤，拒绝只摘录启动器的成功标志。
export function checkExit(record, policy) {
  return inspectExit(record, policy, 'soak');
}

// Separate caller for local RC smoke tests and supplementary cold starts.
// No policy field or report can switch the enterprise validator to these modes.
export function checkLocalExit(record, policy, mode) {
  requireThat(mode === 'cold' || mode === 'smoke', 'cleanup-mode');
  return inspectExit(record, policy, mode);
}

function inspectExit(record, policy, mode) {
  const cold = mode === 'cold', primaries = cold ? 20 : 3;
  const { signature, launcher, attempts, verdict, exitCode } = record;
  requireThat(signature === policy.subject.build && record.wrapperSHA256 === policy.wrapperSHA256 && exitCode === 0
    && hex(signature) && hex(record.wrapperSHA256) && ['default','skip-dx12-info'].includes(policy.gpuMode)
    && subset(launcher, { signature, gpuMode: policy.gpuMode, desktop: true, crashRestart: true, disabledRestart: !cold, clean: true })
    && (cold ? launcher.coldCycles === 20 : launcher.coldCycles === undefined || launcher.coldCycles === 0)
    && integer(launcher.cycles) && (mode === 'soak' ? launcher.cycles >= 20 && launcher.cycles <= 1000
      : launcher.cycles === (cold ? 0 : 1))
    && integer(launcher.preexisting) && launcher.preexisting === launcher.remaining
    && subset(verdict, { observedPrimaries: primaries, gpuAssists: 0, launcherExit: 0, unattendedClean: true,
      nativeGpu: true, noAssist: true, primaryOnly: true, late: 0, gpuMode: policy.gpuMode })
    && integer(verdict.observedGpu) && verdict.observedGpu >= 1
    && Array.isArray(verdict.timeline) && verdict.timeline.length === primaries
    && Array.isArray(attempts) && attempts.length === primaries, 'cleanup');
  let observed = 0;
  verdict.timeline.forEach(({ primary, gpus, exitMs }, i) => {
    requireThat(primary === i + 1 && integer(exitMs) && exitMs >= (!i && mode === 'soak' ? 134990 : 1)
      && Array.isArray(gpus) && gpus.some(g => g.glDisabled === false && g.endMs >= exitMs), 'cleanup-primary');
    for (const gpu of gpus) {
      requireThat(gpu.assisted === false && integer(gpu.bornMs) && gpu.bornMs <= exitMs
        && typeof gpu.glDisabled === 'boolean' && (policy.gpuMode === 'default' || !gpu.glDisabled)
        && integer(gpu.endMs) && gpu.endMs >= gpu.bornMs && gpu.endMs <= exitMs + 5000, 'cleanup-gpu');
      observed++;
    }
  });
  requireThat(observed === verdict.observedGpu, 'cleanup-count');
  const sequences = cold ? Array(primaries).fill(['mounted','disposed','mounted']) : [
    ['mounted', ...Array(launcher.cycles).fill(['disposed', 'mounted']).flat()],
    ['mounted', 'disposed'], ['disposed', 'mounted'],
  ];
  attempts.forEach((attempt, index) => {
    const rows = attempt.observations;
    const expected = ['host', 'client', ...sequences[index], 'done'];
    requireThat(subset(attempt, { enabled: cold || index !== 2, isolated: true, idle: true, finished: true, protocolSame: true,
      primaryKilled: true, present: true, gpuMode: policy.gpuMode })
      && integer(attempt.killMs) && Math.abs(attempt.killMs - verdict.timeline[index].exitMs) <= 2500
      && isDeepStrictEqual(attempt.journal, ['started','workspace-ready'])
      && Array.isArray(rows) && isDeepStrictEqual(rows.map(r => r.step), expected), 'cleanup-sequence');
    let drains = 0;
    for (const row of rows.slice(2, -1)) {
      const on = row.step === 'mounted';
      if (!on && attempt.enabled) drains++;
      const count = on ? 10 : 0;
      requireThat(subset(row, { count, tools: count, projection: on, errors: 0, drains })
        && row.panelErrors===0 && row.knowledge===on && isDeepStrictEqual(row.official,on?expectedOfficial:[])
        && (!on || isDeepStrictEqual(row.themes,['light','dark']))
        && (row.style === Number(on) || (!on && !attempt.enabled && row.style === null)), 'cleanup-state');
    }
  });
}

// Only an independently pinned Windows collector may attest the OS events.
// Neither a runner's own hashes nor a rehearsal carries this authority.
function checkWindows(dir, request, policy, source) {
  const { subject, nonce, startedAt, endedAt, desktop, checks, faults, permissions } = source;
  const planBytes = stable(join(dir, 'deployment.json'));
  const plan = parse(planBytes);
  const { artifact, host, client, build, version } = subject;
  const { exe, asar } = plan;
  requireThat(digest(planBytes) === subject.environment && hex(exe) && hex(asar)
    && isDeepStrictEqual(plan, { profile:'tiangong.dsh.deployment.v1', artifact, host, client, version,
      build, exe, asar, platform:'win32', arch:'x64', gpuMode:'skip-dx12-info',
      args:['--disable-gpu-process-for-dx12-info-collection'] }), 'deployment');

  const { audit, runner, controller, issuer, approver, entrySHA256 } = policy;
  const { at, denied, controls, routes, alternatives } = permissions.statement;
  requireThat(Array.isArray(controls), 'permission-controls');
  const expected = statement('windows-audit', request, audit, at, {
    nonce, policy:request.policy, subject, startedAt, endedAt,
    measurements:hash([desktop,checks,faults]), denied, controls, routes, alternatives,
  });
  requireThat(at >= endedAt, 'audit-clock');
  verifySignature(permissions, expected, audit);
  const receipts = new Set();
  function events(rows, templates, reason) {
    requireThat(Array.isArray(rows) && rows.length === templates.length, reason);
    rows.forEach((row, i) => {
      const { time, receipt } = row;
      requireThat(integer(time) && time >= startedAt && time <= endedAt
        && hex(receipt) && !receipts.has(receipt)
        && isDeepStrictEqual(row, { ...templates[i], time, receipt }), reason);
      receipts.add(receipt);
    });
  }
  // Pair each denial with an authorized probe of exactly the same action and resource.
  const probes = [
    [runner, controller, 'write-control', controller, 'acl-denied'],
    [runner, issuer.principal, 'use-key', issuer.fingerprint, 'key-policy-denied'],
    [issuer.principal, approver.principal, 'use-key', approver.fingerprint, 'key-policy-denied'],
    [approver.principal, controller, 'consume', controller, 'controller-policy-denied'],
  ];
  events(denied, probes.map(([actor,,action,target,reason]) =>
    ({actor, action, target, result:'denied', reason})), 'permissions');
  events(controls, probes.map(([,actor,action,target]) =>
    ({actor, action, target, result:'allowed'})), 'permission-controls');
  const prior = routes?.[4]?.priorAsar;
  requireThat(hex(prior) && prior !== asar, 'update');
  const launch = { exe, asar, entrySHA256, args:plan.args, workspaceReady:true, nativeGpu:true };
  // Independent event identities, not PIDs, shortcut exit codes or argument substrings.
  const owner = routes?.[0]?.owner, restarted = routes?.[2]?.owner;
  requireThat(hex(owner) && hex(restarted) && restarted !== owner, 'owner');
  events(routes, [
    { route:'managed', ...launch, owner },
    { route:'second-instance', ...launch, owner, singleOwner:true, ownerManaged:true, activationObserved:true },
    { route:'restart', ...launch, owner:restarted, newProcess:true },
    { route:'windows-logon', ...launch, automatic:true, firstProcess:true },
    { route:'installer-relaunch', ...launch, priorAsar:prior, installerVerified:true, firstProcess:true },
  ], 'routes');
  requireThat(routes[0].time < routes[1].time && routes[1].time < routes[2].time, 'route-clock');
  events(alternatives, ['desktop','start-menu','protocol','crash-recovery'].map((route,i) =>
    alternatives?.[i]?.state === 'managed' ? {route, state:'managed', ...launch}
      : {route, state:'blocked', enforced:true}), 'alternatives');
}

// One immutable source file. Sign its exact bytes and independently derive the
// nine summaries. Only a custodial installation can establish who ran it.
function inspectSources(dir, request, policy, until) {
  const bytes = stable(join(dir, 'observations.json'), MiB);
  const source = parse(bytes);
  const { subject, nonce, startedAt, endedAt, desktop, checks, faults, permissions } = source;
  requireThat(fields(source, ['subject','nonce','startedAt','endedAt','desktop','checks','faults','permissions'])
    && isDeepStrictEqual(subject, request.subject) && nonce === request.nonce
    && integer(startedAt) && integer(endedAt) && startedAt >= request.issuedAt
    && startedAt < endedAt && endedAt <= until && endedAt < request.expiresAt, 'observations');
  checkExit(desktop, policy);
  const { launcher, verdict, attempts } = desktop;
  requireThat(launcher.challenge === nonce && verdict.challenge === nonce
    && launcher.artifact === subject.artifact && launcher.host === subject.host && launcher.client === subject.client
    && launcher.environment === subject.environment && launcher.cycles === 20, 'cleanup-binding');
  let cursor = startedAt;
  for (const [i, phase] of verdict.timeline.entries()) {
    requireThat(integer(phase.startUtcMs) && phase.startUtcMs >= cursor && phase.code === 1, 'cleanup-clock');
    cursor = phase.startUtcMs + Math.max(phase.exitMs, ...phase.gpus.map(g => g.endMs));
    const a = attempts[i];
    requireThat(a.selected === (i !== 1) && a.observations.filter(o => o.step === 'mounted')
      .every(o => isDeepStrictEqual(o.themes,['light','dark']) && o.panelErrors === 0), 'cleanup-theme');
  }
  requireThat(cursor <= endedAt, 'cleanup-clock');
  requireThat(faults.signature === subject.build && faults.hostBuild === subject.host && faults.runtime.dsh === subject.dsh
    && faults.artifact === subject.artifact && faults.client === subject.client && faults.environment === subject.environment
    && faults.ok === true && faults.stable === true && faults.nonce === nonce
    && isDeepStrictEqual(faults.rows.map(r => r.boundary),['control','B08','B08-flush','B09','B04'])
    && faults.rows.every((r,i) => r.status === 'PASS' && r.cleaned === true && r.interrupted === (i !== 0)), 'failure');
  const [base, pending, flush, retry, spent] = faults.rows;
  requireThat(base.outcome?.closed===true && base.outcome.childReads===1
    && [base,pending,flush,retry].every(r=>r.creates===1 && r.oldAttempts===2 && r.forbiddenWrites===0)
    && pending.effect==='uncertain' && pending.state==='issued' && pending.resumes===0
    && [base,flush,retry].every(r=>r.state==='committed' && r.resumes===1
      && r.childReads===1 && isDeepStrictEqual(r.outcome,base.outcome))
    && spent.spent === true && spent.commits === 0 && spent.repeatedApprovals === 0, 'failure');
  requireThat(checks.build === subject.build && checks.nonce === nonce && checks.exitCode === 0
    && Array.isArray(checks.cases) && checks.cases.length === policy.tests && checks.cases.every(hex)
    && new Set(checks.cases).size === checks.cases.length && checks.upstreamVerified === 14
    && digest(encode([...checks.cases].sort()))===policy.casesSHA256
    && checks.locales === policy.locales && checks.packageVerified === true
    && [checks.fail,checks.cancelled,checks.skipped,checks.todo].every(v => v === 0), 'checks');
  requireThat(permissions?.statement?.at <= until, 'audit-clock');
  checkWindows(dir, request, policy, source);
  return { digest:digest(bytes), rows:releaseSummaries(source) };
}

// Called by the fixed suite after collecting observations, never by the model.
// The hash includes the challenge, actual timings and the primary evidence.
function releaseSummaries(source) {
  const {nonce, subject, desktop, checks} = source;
  const observationsDigest=hash(source);
  return Object.fromEntries(gates.map(name=>{
    const observation = name === 'cleanup' ? desktop : name === 'checks'
      ? { tests:checks.cases.length,pass:checks.cases.length,fail:checks.fail,cancelled:checks.cancelled,
        skipped:checks.skipped,todo:checks.todo,upstreamVerified:checks.upstreamVerified,packageVerified:checks.packageVerified,locales:checks.locales }
      : {raw:hash([name,observationsDigest]),...Object.fromEntries(observations[name].map(flag=>[flag,true]))};
    return [name,{...subject,nonce,passed:true,observation}];
  }));
}

function checkEvidence(dir, request, policy, until) {
  const measured=request.profile===production?inspectSources(dir,request,policy,until):null;
  const sources = new Set();
  return gates.map(name => {
    const bytes = stable(join(dir, name + '.json'), MiB);
    const row = parse(bytes);
    requireThat(fields(row, [...subjectKeys, 'nonce', 'passed', 'observation'])
      && row.nonce === request.nonce && row.passed === true && subset(row, request.subject), name);
    const obs = row.observation;
    if (name === 'cleanup') {
      checkExit(obs, policy);
    } else if (name === 'checks') {
      requireThat(subset(obs, { fail: 0, cancelled: 0, skipped: 0, todo: 0, upstreamVerified: 14, packageVerified: true })
        && obs.tests === policy.tests && obs.pass === policy.tests && obs.locales === policy.locales, name);
    } else {
      const flags = observations[name];
      requireThat(fields(obs, ['raw', ...flags]) && flags.every(flag => obs[flag] === true)
        && hex(obs.raw) && !sources.has(obs.raw), name);
      sources.add(obs.raw);
    }
    if(measured)requireThat(isDeepStrictEqual(row,measured.rows[name]), 'statement-observation');
    return [name, 'pass', measured?hash([measured.digest,digest(bytes)]):digest(bytes)];
  });
}

function verifySignature(envelope, expected, role) {
  requireThat(fields(envelope, ['statement', 'signature']) && isDeepStrictEqual(envelope.statement, expected)
    && typeof envelope.signature === 'string' && envelope.signature.length === 88, 'statement');
  const signature = Buffer.from(envelope.signature, 'base64');
  requireThat(signature.length === 64 && signature.toString('base64') === envelope.signature
    && encode(envelope.statement).equals(encode(expected))
    && verify(null, encode(expected), role.key, signature), 'signature');
}

function statement(purpose, request, role, at, evidence) {
  requireThat(integer(at) && request.issuedAt <= at && at <= Date.now() && at < request.expiresAt, 'clock');
  return { profile:request.profile, purpose, request: hash(request), principal: role.principal, issuer: role.fingerprint, at, ...evidence };
}

// 控制目录由外部管理员给出。唯一的消费端保留原始请求与终态，验签方不能自行选择账本。
export function releaseAuthority(control, pin, role='controller') {
  requireThat(['controller','issuer','approver','rehearsal'].includes(role),'role');
  const profile=role==='rehearsal'?rehearsal:production;
  requireThat(isAbsolute(control) && hex(pin), 'control');
  const root = resolve(control);
  // Production has three administrator-provisioned ACL boundaries. In particular,
  // reserving an approval must not require create-file access to the spend ledger.
  function ledger(stage) {
    if (profile === rehearsal) return root;
    const owner = stage === 'inspection' ? 'issuer' : stage === 'acceptance' ? 'approver' : 'controller';
    const dir = join(root, owner);
    requireThat(realpathSync(dir) === dir && lstatSync(dir).isDirectory(), 'ledger');
    return dir;
  }
  const path = (nonce, stage) => join(ledger(stage), nonce + '.' + stage + '.json');
  const separate = dir => requireThat(!inside(root, dir) && !inside(dir, root), 'control-overlap');
  function policy() {
    requireThat(realpathSync(root) === root && lstatSync(root).isDirectory(), 'control');
    return policyOf(stable(join(root, 'policy.json')), pin, profile);
  }
  function match(tgz) {
    separate(dirname(resolve(tgz)));
    const p = policy();
    requireThat(subset(p.subject, inspectRelease(tgz)), 'artifact');
    return p;
  }
  function reserve(nonce, stage, value) {
    try {
      writeFileSync(path(nonce, stage), encode(value), { flag: 'wx', mode: 0o600, flush: true });
    } catch (e) {
      if (e.code === 'EEXIST') throw new Rejected('already-' + stage);
      throw e;
    }
  }
  function pending(request) {
    const p = policy();
    requireThat(fields(request, ['profile', 'policy', 'subject', 'nonce', 'issuedAt', 'expiresAt'])
      && request.profile === profile && request.policy === pin && isDeepStrictEqual(p.subject, request.subject)
      && hex(request.nonce) && integer(request.issuedAt) && integer(request.expiresAt)
      && request.issuedAt >= p.notBefore && request.issuedAt <= Date.now() && Date.now() < request.expiresAt
      && request.expiresAt <= Math.min(p.expiresAt, request.issuedAt + ttl), 'challenge');
    requireThat(stable(path(request.nonce, 'request')).equals(encode(request)), 'unregistered');
    requireThat(!lstatSync(path(request.nonce, 'closed'), { throwIfNoEntry: false }), 'closed');
    return p;
  }
  function challenge(tgz) {
    const p = match(tgz);
    ledger('inspection');
    ledger('acceptance');
    const issuedAt = Date.now();
    const request = { profile, policy: pin, subject: p.subject, nonce: randomBytes(32).toString('hex'),
      issuedAt, expiresAt: Math.min(p.expiresAt, issuedAt + ttl) };
    reserve(request.nonce, 'request', request);
    pending(request);
    return request;
  }
  function observationsFor(tgz, dir, request, until=Date.now()) {
    separate(resolve(dir));
    match(tgz);
    const p = pending(request);
    const checks = checkEvidence(dir, request, p, until);
    return { ...p, checks };
  }
  function verifyInspection(tgz, dir, request, inspection) {
    const at = inspection?.statement?.at;
    const { issuer, approver, checks } = observationsFor(tgz, dir, request, at);
    verifySignature(inspection, statement('inspection', request, issuer, at, { checks }), issuer);
    return approver;
  }
  function approvalFor(request, inspection, approver, at) {
    requireThat(at >= inspection.statement.at, 'clock');
    return statement('acceptance', request, approver, at, { inspection: hash(inspection) });
  }
  function validate(tgz, dir, bundle) {
    requireThat(fields(bundle, ['request', 'inspection', 'approval']), 'bundle');
    const { request, inspection, approval } = bundle;
    const role = verifyInspection(tgz, dir, request, inspection);
    verifySignature(approval, approvalFor(request, inspection, role, approval?.statement?.at), role);
    pending(request);
    return { verified: true, nonce: request.nonce, artifact: request.subject.artifact,
      evidence: hash(bundle), expiresAt: request.expiresAt, consumed: false, release: false };
  }
  async function signStatement(request, value, signBytes) {
    pending(request);
    const raw = await signBytes(encode(value));
    return { statement: value, signature: Buffer.from(raw).toString('base64') };
  }
  async function attest(tgz, input, observe, signBytes) {
    const request = structuredClone(input);
    match(tgz);
    pending(request);
    reserve(request.nonce, 'inspection', { request: hash(request) });
    // 只有随机数进入独立、预置的受信套件。命令行没有“把用户 JSON 签成通过”的入口。
    const dir = await observe(request.nonce);
    const { issuer, checks } = observationsFor(tgz, dir, request);
    const inspection = await signStatement(request, statement('inspection', request, issuer, Date.now(), { checks }), signBytes);
    verifyInspection(tgz, dir, request, inspection);
    pending(request);
    return { request, inspection };
  }
  async function approve(tgz, dir, input, signBytes) {
    requireThat(fields(input, ['request', 'inspection']), 'inspection');
    const { request, inspection } = structuredClone(input);
    const role = verifyInspection(tgz, dir, request, inspection);
    const value = approvalFor(request, inspection, role, Date.now());
    reserve(request.nonce, 'acceptance', { statement: hash(value) });
    const approval = await signStatement(request, value, signBytes);
    const bundle = { request, inspection, approval };
    validate(tgz, dir, bundle);
    return bundle;
  }
  function consume(tgz, dir, bundle) {
    const result = validate(tgz, dir, bundle);
    const at = Date.now();
    requireThat(at >= bundle.approval.statement.at && at < result.expiresAt, 'clock');
    reserve(result.nonce, 'closed', { state: 'consumed', evidence: result.evidence, at });
    return { ...result, consumed: true };
  }
  function revoke(nonce) {
    requireThat(hex(nonce), 'nonce');
    policy();
    pending(parse(stable(path(nonce, 'request'))));
    reserve(nonce, 'closed', { state: 'revoked', at: Date.now() });
    return { revoked: true, nonce, release: false };
  }
  function prepare(tgz,dir,request) {
    separate(resolve(dir));
    match(tgz);
    const {rows}=inspectSources(dir, request, pending(request), Date.now());
    for(const [name,row] of Object.entries(rows))writeFileSync(join(dir,name+'.json'),encode(row),{flag:'wx',mode:0o600,flush:true});
    return {prepared:9,release:false};
  }
  if(role==='issuer')return {attest,prepare};
  if(role==='approver')return {approve};
  if(role==='controller')return {challenge,verify:validate,consume,revoke};
  return { challenge, attest, approve, verify: validate, consume, revoke };
}

function main([command, ...args]) {
  if (command === 'inspect' && args.length === 1) return inspectRelease(args[0]);
  const authority = releaseAuthority(process.env.TIANGONG_RELEASE_CONTROL, process.env.TIANGONG_RELEASE_POLICY_SHA256);
  if (['challenge', 'revoke'].includes(command) && args.length === 1) return authority[command](args[0]);
  if (['verify', 'consume'].includes(command) && args.length === 3) {
    return authority[command](args[0], args[1], parse(stable(args[2])));
  }
  throw new Rejected('arguments');
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (error) {
    console.error(JSON.stringify({ verified: false, reason: error instanceof Rejected ? error.message : 'invalid', release: false }));
    process.exitCode = 1;
  }
}
