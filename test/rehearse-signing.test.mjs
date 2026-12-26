import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { inspectRelease } from '../scripts/release-attestation.mjs';
import { exitObservation } from './fixtures/exit-observation.mjs';

const script = fileURLToPath(new URL('../scripts/rehearse-signing.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const wrapper = sha(readFileSync(new URL('../scripts/verify-desktop-exit.ps1', import.meta.url)));

// 构造三个短文件的 USTAR，任何执行候选入口的行为都会导致演练失败。
function archive() {
  const entry = 'throw new Error("candidate must not run")';
  const manifest = { name: '@erii0811/tiangong-dsh', version: '0.0.0-test', main: './lib/index.js',
    exports: { '.': './lib/index.js', './client': './lib/client.js' } };
  const files = { 'package.json': JSON.stringify(manifest), 'lib/index.js': entry, 'lib/client.js': entry };
  const tar = Buffer.alloc(4096);
  Object.entries(files).forEach(([name, text], i) => {
    const offset = i * 1024;
    const header = tar.subarray(offset, offset + 512);
    header.write('package/' + name);
    header.write(text.length.toString(8).padStart(11, '0'), 124);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write('ustar\x0000', 257);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    tar.write(text, offset + 512);
  });
  return gzipSync(tar);
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-rehearsal-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, 'scratch');
  mkdirSync(temp);
  const tgz = join(root, 'fixture.tgz'), exit = join(root, 'exit.json'), inventory = join(root, 'inventory.json');
  writeFileSync(tgz, archive());
  const build = sha('test-build');
  const record = exitObservation(build, 'skip-dx12-info', wrapper);
  const candidate = { ...inspectRelease(tgz), build };
  writeFileSync(exit, JSON.stringify(record));
  writeFileSync(inventory, JSON.stringify({ candidate, components: { 'verify-desktop-exit.ps1': wrapper } }));
  function run(...more) {
    const result = spawnSync(process.execPath, [script, tgz, exit, ...more], {
      encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: { TMP: temp, TEMP: temp, TMPDIR: temp, TIANGONG_RELEASE_CONTROL: join(root, 'never-created') },
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(temp), []);
    assert.deepEqual(readdirSync(root).sort(), ['exit.json', 'fixture.tgz', 'inventory.json', 'scratch']);
    return result;
  }
  return { run, candidate, record, tgz, exit, inventory };
}

test('独立进程回放双签、一次消费和另一次撤销，销毁临时账本且只返回脱敏摘要', t => {
  const h = setup(t);
  const exitSHA256 = sha(readFileSync(h.exit));
  const result = h.run(h.inventory);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    rehearsalOnly: true, release: false, mode: 'offline-protocol-replay', processes: 3,
    artifact: h.candidate.artifact, host: h.candidate.host, client: h.candidate.client,
    exitSHA256, inventoryMatched: true, cycles: 20, gpuMode: 'skip-dx12-info',
    cleanup: 'historical-replay', syntheticGates: ['entry', 'restart', 'failure', 'renderer', 'slots', 'theme', 'checks', 'permissions'],
    doubleSignatureVerified: true, productionRejected: true,
    artifactSwapRejected: true, signatureChangeRejected: true, evidenceChangeRejected: true,
    consumedOnce: true, replayRejected: true, revokedConsumptionRejected: true,
  });
  assert.equal(sha(readFileSync(h.tgz)), h.candidate.artifact);
  assert.equal(sha(readFileSync(h.exit)), exitSHA256);
  const noInventory = h.run();
  assert.equal(noInventory.status, 0, noInventory.stderr);
  assert.equal(JSON.parse(noInventory.stdout).inventoryMatched, false);
});

test('拒绝换包、辅助退出、错误观察器摘要、重复键和多余参数，错误不回显输入', t => {
  const h = setup(t);
  function reject(...args) {
    const result = h.run(h.inventory, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { rehearsalOnly: true, release: false, reason: 'rehearsal-rejected' });
  }
  reject('do-not-echo');
  const archive = readFileSync(h.tgz);
  archive[4] ^= 1;
  writeFileSync(h.tgz, archive);
  reject();
  archive[4] ^= 1;
  writeFileSync(h.tgz, archive);
  for (const change of [
    r => r.verdict.noAssist = false, r => r.verdict.timeline[0].gpus[0].assisted = true,
    r => r.wrapperSHA256 = sha('untrusted'), r => r.launcher.cycles = 19,
    r => { r.signature = r.launcher.signature = sha('another-build'); },
  ]) {
    const record = structuredClone(h.record);
    change(record);
    writeFileSync(h.exit, JSON.stringify(record));
    reject();
  }
  writeFileSync(h.exit, '{"exitCode":1,' + JSON.stringify(h.record).slice(1));
  reject();
});
