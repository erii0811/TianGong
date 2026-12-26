// Offline consistency check. Never launches DSH, registers a challenge or grants release authority.
import assert from 'node:assert/strict';
import { sha, verifyCandidate } from './verify-candidate.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkExit } from '../../scripts/release-attestation.mjs';
import { evidenceRows } from '../../scripts/check-acceptance.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const bytes = name => readFileSync(join(here, 'evidence', name));
const read = name => JSON.parse(bytes(name + '-round-7.json'));
const index = JSON.parse(bytes('index-round-8.json'));
const inventory = read('candidate');
const { build, ...pkg } = inventory.candidate;
const { environment, entrySHA256, components, approvedMode } = inventory;
assert.equal(index.decision, 'deferred');
assert.equal(index.production.challengeRegistered, false);
assert.equal(index.production.consumed, false);
assert.equal(index.production.signatures, 0);
assert.equal(index.production.permissionsSigned, false);
assert.equal(index.release, false);
assert.deepEqual(Object.keys(index.evidence).sort(),
  readdirSync(join(here, 'evidence')).filter(name => name.endsWith('-round-7.json')).sort());
assert.deepEqual(index.candidate, inventory.candidate);
assert.equal(inventory.release, false);
for (const [name, digest] of Object.entries(index.evidence)) {
  assert.match(name, /^[a-z-]+-round-7\.json$/);
  assert.equal(sha(bytes(name)), digest, name);
}
for (const [name, digest] of Object.entries(read('pilots').archivedPilotHashes)) {
  assert.match(name, /^[a-z-]+-round-7\.json$/);
  assert.equal(sha(bytes('pilot-7cfb2561/' + name)), digest, name);
}
// The original scripts and tests were archived alongside the package before
// the guarded-entry follow-up. Never substitute new tools for this evidence.
const folder = join(root, '.tmp', 'reliability-' + build.slice(0, 8));
const file = process.argv[2] ?? join(folder, 'erii0811-tiangong-dsh-' + pkg.version + '.tgz');
const tools = resolve(process.argv[3] ?? join(dirname(file), 'inputs'));
const totals = verifyCandidate(inventory, file, root, tools);
const plan = read('deployment');
assert.equal(sha(bytes('deployment-round-7.json')), environment);
for (const [key, value] of Object.entries(inventory.candidate)) assert.equal(plan[key], value);
assert.deepEqual(plan.args, ['--disable-gpu-process-for-dx12-info-collection']);
assert.equal(plan.exe, inventory.lab.exe);
assert.equal(plan.asar, inventory.lab.asar);
const checks = read('checks');
assert.equal(checks.build, build);
assert.equal(checks.cases.length, inventory.tests);
assert.equal(new Set(checks.cases).size, inventory.tests);
assert.ok(JSON.parse(bytes('checks-round-6.json')).cases.every(id => checks.cases.includes(id)));
assert.ok(checks.packageVerified && checks.upstreamVerified === 14 && checks.locales === inventory.locales);
assert.ok(['exitCode','fail','cancelled','skipped','todo'].every(key => checks[key] === 0));
const windows = read('windows-entries');
assert.ok(windows.inventorySameAfter && windows.acl.ok && windows.acl.cleaned);
assert.equal(windows.failedFirstAttempt.accepted, false);
assert.equal(windows.failedFirstAttempt.recovery.processesAfter, 0);
for (const [record, managed] of [[windows.positive, true], [windows.negative, false]]) {
  const { entryTest, launcher, challenge } = record;
  assert.equal(challenge, checks.nonce);
  assert.equal(launcher.signature, build);
  assert.equal(launcher.challenge, checks.nonce);
  assert.deepEqual([launcher.artifact,launcher.host,launcher.client], [pkg.artifact,pkg.host,pkg.client]);
  assert.ok(launcher.clean && launcher.preexisting === launcher.remaining && launcher.environment === environment);
  assert.equal(entryTest.entrySHA256, entrySHA256);
  assert.ok(!entryTest.logonObserved && !entryTest.realUpdaterObserved && !entryTest.production);
  assert.ok(entryTest.secondLaunchSingleOwner && entryTest.repeat.exitCode === 0 && entryTest.repeat.ownerRechecked
    && entryTest.repeat.ownerArgsUnchanged && !entryTest.repeat.activationObserved);
  assert.equal(entryTest.repeat.ownerManaged, managed);
  assert.deepEqual(entryTest.routes.map(r => r.route), managed
    ? ['managed','managed-restart','startup-copy','updated-argument'] : ['unmanaged-owner']);
  assert.ok(entryTest.routes.every(r => r.observedFlag === managed && r.shortcutVerified && r.workspaceReady
    && r.profileIsolated && r.deploymentVerified && r.journalAfterExit && r.gpuDelayMs >= 0 && r.gpuDelayMs <= 5000));
}
const desktop = read('desktop-exit');
checkExit(desktop, { subject: { build }, wrapperSHA256: components['verify-desktop-exit.ps1'], gpuMode: approvedMode });
assert.equal(desktop.launcher.challenge, checks.nonce);
assert.equal(desktop.verdict.challenge, checks.nonce);
assert.equal(desktop.launcher.cycles, 20);
for (const phase of desktop.attempts) {
  for (const row of phase.observations.filter(o => o.step === 'mounted')) {
    assert.equal(row.panelErrors, 0);
    assert.deepEqual(row.themes, ['light','dark']);
  }
}
const native = read('native-faults');
for (const item of [desktop.launcher, native]) {
  assert.equal(item.artifact, pkg.artifact);
  assert.equal(item.client, pkg.client);
  assert.equal(item.environment, environment);
  assert.equal(item.signature, build);
}
assert.equal(native.hostBuild, pkg.host);
assert.equal(desktop.launcher.host, pkg.host);
assert.equal(native.nonce, checks.nonce);
assert.deepEqual(native.rows.map(r => r.boundary), ['control','B08','B08-flush','B09','B04']);
assert.ok(native.ok && native.stable && native.rows.every(r => r.status === 'PASS' && r.cleaned));
const faults = read('faults');
assert.ok(faults.ok && faults.stable && faults.signature === build);
assert.equal(faults.rows.length, 60);
assert.equal(new Set(faults.rows.map(row => row.caseId)).size, 60);
assert.ok(faults.rows.every(row => row.status === 'PASS'));
const report = read('summary');
assert.equal(report.matrix.signature, build);
assert.equal(report.matrix.rows, evidenceRows().size);
assert.equal(report.matrix.rows, 106);
assert.equal(report.matrix.linkedTests, 200);
assert.equal(report.matrix.passed, inventory.tests);
assert.deepEqual(report.matrix.counts, {契约:48, 实录:4, 实机:20, 替代:26, 受限:5, 可选:3});
assert.deepEqual(report.ui.map(x => x.restored), [false,true]);
assert.ok(report.ui.every(x => x.browser.tabs === 7 && !x.browser.errors.length && x.browser.indexHit));
assert.ok(report.storage.storageDomain && report.storage.cycles === 20 && report.storage.restarts === 3);
assert.deepEqual(report.storage.stages.map(row => row.host), [read('channels').github.asset.host, pkg.host,
  read('channels').github.asset.host, pkg.host]);
assert.ok(report.storage.stages.every(row => row.unchanged && row.pinned));
const rehearsal = read('rehearsal');
assert.equal(rehearsal.exitSHA256, sha(bytes('desktop-exit-round-7.json')));
assert.equal(rehearsal.artifact, pkg.artifact);
assert.ok(rehearsal.rehearsalOnly && rehearsal.productionRejected && rehearsal.replayRejected && !rehearsal.release);
console.log(JSON.stringify({ build, ...totals, tests: inventory.tests,
  rows: report.matrix.rows, archiveConsistent: true, productionVerified: false, release: false }));
