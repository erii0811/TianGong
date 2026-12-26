// node scripts/rehearse-signing.mjs <candidate.tgz> <exit.json> [candidate.json]
// 仅回放签认协议。历史退出观测早于挑战，其余八项均为合成数据，不产生发行凭据。
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseCheckedJson } from '../src/upstream/checked-json.mjs';
import { checkExit, inspectRelease, releaseAuthority } from './release-attestation.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const randomId = () => randomBytes(32).toString('hex');
const suite = sha('tiangong.offline-rehearsal.synthetic.v1:' + sha(readFileSync(import.meta.filename)));
const write = (file, bytes) => writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
const readJson = file => {
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024 && realpathSync(file) === resolve(file));
  const bytes = readFileSync(file);
  return { value: parseCheckedJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), digest: sha(bytes) };
};

function readExit(file) {
  const { value: record, digest } = readJson(file);
  const wrapperSHA256 = sha(readFileSync(new URL('./verify-desktop-exit.ps1', import.meta.url)));
  const gpuMode = record.verdict.gpuMode;
  const build = record.signature;
  checkExit(record, { subject: { build }, wrapperSHA256, gpuMode });
  assert.equal(record.launcher.cycles, 20);
  return { record, digest, build, wrapperSHA256, gpuMode };
}

function replay(dir, request, cleanup) {
  mkdirSync(dir);
  const synthetic = {
    entry: { desktop: true, isolated: true, installed: true },
    restart: { enabled: true, disabled: true },
    failure: { injected: true, recovered: true, noReplay: true },
    renderer: { rendered: true, noErrors: true },
    slots: { registered: true, disposed: true },
    theme: { light: true, dark: true },
    permissions: { managedPolicy: true, runnerIsolated: true, keyIsolated: true },
  };
  for (const [name, observation] of Object.entries(synthetic)) {
    observation.raw = sha(JSON.stringify({ suite, name, observation }));
  }
  const checks = { tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0,
    upstreamVerified: 14, locales: 1, packageVerified: true };
  for (const [name, observation] of Object.entries({ ...synthetic, checks, cleanup })) {
    write(join(dir, name + '.json'), JSON.stringify({ ...request.subject, nonce: request.nonce, passed: true, observation }));
  }
  return dir;
}

// 每个子进程只持有一把临时密钥和自己的登记目录。IPC 只交接公钥、请求与签名回执。
function signer(role) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const identity = { principal: randomId(), publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
  const signBytes = bytes => sign(null, bytes, privateKey);
  process.on('message', async ({ control, pin, dir, tgz, exitFile, exitSHA256, input }) => {
    try {
      const { value: policy, digest } = readJson(join(control, 'policy.json'));
      assert.equal(pin, digest);
      assert.deepEqual(policy[role], identity);
      assert.equal(policy.suite, suite);
      const exit = readExit(exitFile);
      assert.equal(exit.digest, exitSHA256);
      const gate = releaseAuthority(control, pin, 'rehearsal');
      if (role === 'issuer') {
        const report = await gate.attest(tgz, input, nonce => {
          assert.equal(nonce, input.nonce);
          return replay(dir, input, exit.record);
        }, signBytes);
        process.send({ result: report });
      } else {
        assert.deepEqual(readJson(join(dir, 'cleanup.json')).value.observation, exit.record);
        process.send({ result: await gate.approve(tgz, dir, input, signBytes) });
      }
    } catch {
      process.send({ failed: true });
    }
  });
  process.send({ result: identity });
}

function startSigner(root, role) {
  const control = join(root, role);
  mkdirSync(control);
  const child = fork(import.meta.filename, [role], {
    cwd: control, execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  const closed = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  function receive() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, 15000);
      closed.then(() => { clearTimeout(timer); reject(new Error('signer-exited')); });
      child.once('message', msg => {
        clearTimeout(timer);
        if (msg.result) resolve(msg.result);
        else reject(new Error('signer-rejected'));
      });
    });
  }
  return {
    control, identity: receive(), pid: child.pid,
    sign(args, input) {
      const pending = receive();
      child.send({ control, ...args, input });
      return pending;
    },
    async stop() {
      if (child.connected) child.disconnect();
      await closed;
    },
  };
}

async function rehearse([candidate, exitPath, inventory, ...extra]) {
  assert.ok(candidate && exitPath && !extra.length);
  const expected = inspectRelease(candidate);
  const exitFile = resolve(exitPath);
  const { record, digest: exitSHA256, build, wrapperSHA256, gpuMode } = readExit(exitFile);
  if (inventory !== undefined) {
    const { value } = readJson(inventory);
    assert.deepEqual(value.candidate, { ...expected, build });
    assert.equal(value.components['verify-desktop-exit.ps1'], wrapperSHA256);
  }

  const root = mkdtempSync(join(realpathSync(tmpdir()), 'tg-offline-signing-'));
  const workers = [];
  try {
    const control = join(root, 'controller'), inbox = join(root, 'inbox'), tgz = join(inbox, 'candidate.tgz');
    mkdirSync(control);
    mkdirSync(inbox);
    const bytes = readFileSync(candidate);
    assert.equal(sha(bytes), expected.artifact);
    write(tgz, bytes);
    for (const role of ['issuer', 'approver']) workers.push(startSigner(root, role));
    const [issuer, approver] = workers;
    const identities = await Promise.all(workers.map(w => w.identity));
    assert.equal(new Set([process.pid, issuer.pid, approver.pid]).size, 3);
    const policy = JSON.stringify({
      profile: 'tiangong.dsh.rehearsal.v1', scope: 'desktop', ...expected, build, wrapperSHA256, gpuMode,
      dsh: '0.0.0-rehearsal', suite, environment: randomId(), tests: 1, locales: 1,
      builder: randomId(), reviewer: randomId(), tester: randomId(), issuer: identities[0], approver: identities[1],
      notBefore: Date.now(), expiresAt: Date.now() + 120000,
    });
    const pin = sha(policy);
    for (const dir of [control, issuer.control, approver.control]) write(join(dir, 'policy.json'), policy);
    const gate = releaseAuthority(control, pin, 'rehearsal');
    async function round() {
      const request = gate.challenge(tgz);
      assert.equal(request.profile, 'tiangong.dsh.rehearsal.v1');
      const file = request.nonce + '.request.json';
      const registered = readFileSync(join(control, file));
      for (const worker of workers) write(join(worker.control, file), registered);
      const dir = join(root, request.nonce);
      const params = { pin, dir, tgz, exitFile, exitSHA256 };
      const report = await issuer.sign(params, request);
      const bundle = await approver.sign(params, report);
      const result = gate.verify(tgz, dir, bundle);
      assert.ok(result.verified && !result.consumed && result.release === false);
      return { dir, bundle };
    }

    const { dir, bundle } = await round();
    // 即使交给同目录、同 pin 的生产入口，演练凭据也必须被拒。
    assert.throws(() => releaseAuthority(control, pin).verify(tgz, dir, bundle));
    // 改动 gzip 时间戳，保持包内入口完全相同，验证控制端会拒绝替换后的制品。
    bytes[4] ^= 1;
    const changed = join(inbox, 'repacked.tgz');
    write(changed, bytes);
    assert.throws(() => gate.verify(changed, dir, bundle), { message: 'artifact' });
    const altered = structuredClone(bundle);
    altered.approval.signature = altered.inspection.signature;
    assert.throws(() => gate.verify(tgz, dir, altered), { message: 'signature' });
    const theme = join(dir, 'theme.json');
    const original = readFileSync(theme);
    writeFileSync(theme, Buffer.concat([original, Buffer.from('\n')]));
    assert.throws(() => gate.verify(tgz, dir, bundle), { message: 'statement' });
    writeFileSync(theme, original);
    const consumed = gate.consume(tgz, dir, bundle);
    assert.ok(consumed.consumed && consumed.release === false);
    assert.throws(() => gate.consume(tgz, dir, bundle), { message: 'closed' });
    const second = await round();
    assert.notEqual(bundle.request.nonce, second.bundle.request.nonce);
    assert.ok(gate.revoke(second.bundle.request.nonce).revoked);
    assert.throws(() => gate.consume(tgz, second.dir, second.bundle), { message: 'closed' });
    return {
      rehearsalOnly: true, release: false, mode: 'offline-protocol-replay', processes: 3,
      artifact: expected.artifact, host: expected.host, client: expected.client,
      exitSHA256, inventoryMatched: inventory !== undefined, cycles: record.launcher.cycles, gpuMode,
      cleanup: 'historical-replay', syntheticGates: ['entry', 'restart', 'failure', 'renderer', 'slots', 'theme', 'checks', 'permissions'],
      doubleSignatureVerified: true, productionRejected: true,
      artifactSwapRejected: true, signatureChangeRejected: true, evidenceChangeRejected: true,
      consumedOnce: true, replayRejected: true, revokedConsumptionRejected: true,
    };
  } finally {
    await Promise.all(workers.map(worker => worker.stop()));
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (import.meta.main) {
  if (process.send && ['issuer', 'approver'].includes(process.argv[2])) {
    signer(process.argv[2]);
  } else {
    try {
      console.log(JSON.stringify(await rehearse(process.argv.slice(2))));
    } catch {
      console.error(JSON.stringify({ rehearsalOnly: true, release: false, reason: 'rehearsal-rejected' }));
      process.exitCode = 1;
    }
  }
}
