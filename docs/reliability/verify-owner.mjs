// Local consistency check only. No execution of candidate code, signing or Desktop launch.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkExit } from '../../scripts/release-attestation.mjs';
import { evidenceRows } from '../../scripts/check-acceptance.mjs';
import { sha, verifyCandidate } from './verify-candidate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const folder = join(here, 'evidence/owner');
const bytes = name => readFileSync(join(folder, name));
const read = name => JSON.parse(bytes(name + '.json'));
const index = read('index');
assert.deepEqual(Object.keys(index.evidence).sort(), readdirSync(folder).filter(x => x !== 'index.json').sort());
for (const [name, digest] of Object.entries(index.evidence)) {
  assert.match(name, /^[a-z-]+\.json$/);
  assert.equal(sha(bytes(name)), digest, name);
}
assert.deepEqual(index.production, { registered:false, machineSigned:false, signatures:0, consumed:false, released:false });
const inventory = read('candidate');
const { build, artifact, host, client, version } = inventory.candidate;
const { environment, components, approvedMode } = inventory;
const file = process.argv[2] ?? join(root, '.tmp', 'reliability-' + build.slice(0,8), 'erii0811-tiangong-dsh-' + version + '.tgz');
const totals = verifyCandidate(inventory, file, root);
assert.deepEqual(index.candidate, inventory.candidate);
assert.equal(inventory.entrySHA256, null);
assert.ok(!inventory.ownerConfirmed && !inventory.verified && !inventory.release);
const plan = read('deployment');
assert.equal(sha(bytes('deployment.json')), environment);
for (const [key, value] of Object.entries(inventory.candidate)) assert.equal(plan[key], value);
assert.deepEqual(plan.args, ['--disable-gpu-process-for-dx12-info-collection']);
assert.equal(plan.exe, inventory.lab.exe);
assert.equal(plan.asar, inventory.lab.asar);
assert.equal(plan.gpuMode, approvedMode);
const checks = read('checks');
assert.equal(checks.build, build);
assert.equal(checks.cases.length, inventory.tests);
assert.equal(new Set(checks.cases).size, inventory.tests);
const previous = JSON.parse(readFileSync(join(here, 'evidence/checks-round-7.json')));
assert.notEqual(checks.nonce, previous.nonce);
assert.ok(previous.cases.every(id => checks.cases.includes(id)));
assert.equal(checks.cases.length - previous.cases.length, 3);
assert.ok(checks.packageVerified && checks.upstreamVerified === 14 && checks.locales === inventory.locales);
assert.ok(['exitCode','fail','cancelled','skipped','todo'].every(key => checks[key] === 0));

const history = read('interrupted');
assert.equal(history.build, build);
assert.ok(!history.accepted && history.detached && !history.sourceKnown);
assert.equal(history.events.at(-1), 'quit-requested');
assert.deepEqual(history.observed.slice(-3), ['host','client','shutdown']);
assert.ok(read('acl').ok && read('acl').cleaned);
const stage = read('verify-only');
assert.equal(stage.build, build);
assert.equal(stage.environment, environment);
assert.ok(stage.validReadback && stage.badPin && stage.profileDrift && stage.toolDrift && stage.linkDrift
  && stage.detached && !stage.approvedClaim && !stage.activated && !stage.release);
assert.equal(read('inventory').exe, plan.exe);
assert.deepEqual(read('inventory'), read('inventory-after'));
for (const name of ['guard','positive','negative']) {
  const { entryTest:t, launcher, observations, challenge, signature } = read(name);
  assert.equal(signature, build);
  assert.equal(challenge, checks.nonce);
  assert.equal(launcher.challenge, challenge);
  assert.deepEqual([launcher.artifact, launcher.host, launcher.client, launcher.signature, launcher.environment],
    [artifact, host, client, build, environment]);
  assert.ok(launcher.clean && launcher.preexisting === 0 && launcher.remaining === 0);
  assert.ok(t.complete && t.secondLaunchSingleOwner && !t.production && !t.release);
  assert.deepEqual(observations.map(o => o.step), t.routes.flatMap(() => ['host','client','mounted','done']));
  for (const row of observations.filter(o => o.step === 'mounted')) {
    assert.deepEqual(row.themes, ['light','dark']);
    assert.ok(!row.errors && !row.panelErrors && row.count === 10 && row.tools === 10 && row.style === 1 && row.projection);
  }
  for (const r of t.routes) assert.ok(r.journalAfterExit && r.workspaceReady && r.gpuDelayMs >= 0 && r.gpuDelayMs <= 5000);
  if (name === 'guard') {
    assert.match(t.entrySHA256, /^[a-f0-9]{64}$/);
    assert.match(t.settingsSHA256, /^[a-f0-9]{64}$/);
    assert.notEqual(t.entrySHA256, inventory.controlEntrySHA256);
    assert.deepEqual(t.routes.map(r => [r.route, r.observedFlag, r.secondExit]), [
      ['unmanaged-owner',false,20], ['direct-with-flag',true,20], ['guarded',true,0], ['guarded-restart',true,20],
    ]);
    assert.ok(t.minimizedFirst && t.activationObserved && t.busyRejected && t.tamperRejected && t.copiedMetadataRejected);
    assert.ok(t.routes.every(r => r.ownerRechecked && r.ownerArgsUnchanged && r.nativeGpu));
  } else {
    assert.equal(t.entrySHA256, inventory.controlEntrySHA256);
    assert.deepEqual(t.routes.map(r => r.route), name === 'negative' ? ['unmanaged-owner']
      : ['managed','managed-restart','startup-copy','updated-argument']);
    assert.ok(!t.logonObserved && !t.realUpdaterObserved);
    assert.ok(t.routes.every(r => r.observedFlag === (name === 'positive') && r.shortcutVerified && r.deploymentVerified && r.profileIsolated));
    assert.deepEqual(t.repeat, {exitCode:0,ownerRechecked:true,ownerArgsUnchanged:true,
      ownerManaged:name === 'positive',activationObserved:false});
  }
}
const desktop = read('desktop');
checkExit(desktop, {subject:{build}, wrapperSHA256:components['verify-desktop-exit.ps1'], gpuMode:approvedMode});
assert.equal(desktop.launcher.challenge, checks.nonce);
assert.equal(desktop.verdict.challenge, checks.nonce);
assert.equal(desktop.launcher.cycles, 20);
assert.equal(desktop.launcher.host, host);
for (const attempt of desktop.attempts) {
  for (const row of attempt.observations.filter(o => o.step === 'mounted')) {
    assert.deepEqual(row.themes, ['light','dark']);
    assert.equal(row.panelErrors, 0);
  }
}
const first = read('native-first');
assert.ok(!first.ok && first.stable && first.signature === build && first.nonce === checks.nonce);
assert.deepEqual(first.rows.filter(r => r.status === 'FAIL').map(r => [r.boundary,r.stage]), [['B08-flush','startup']]);
const launch = desktop.launcher;
assert.deepEqual([launch.artifact,launch.client,launch.environment,launch.signature], [artifact,client,environment,build]);
for (const run of [read('native'), read('native-repeat')]) {
  assert.deepEqual([run.hostBuild,run.client,run.artifact,run.environment,run.signature,run.nonce],
    [host,client,artifact,environment,build,checks.nonce]);
  assert.ok(run.ok && run.stable && run.rows.every(r => r.status === 'PASS' && r.cleaned));
  assert.deepEqual(run.rows.map(r => r.boundary), ['control','B08','B08-flush','B09','B04']);
  const [control, pending, flush, retry, spent] = run.rows;
  assert.equal(pending.effect, 'uncertain');
  assert.equal(flush.state, 'committed');
  assert.deepEqual(flush.outcome, control.outcome);
  assert.deepEqual(retry.outcome, control.outcome);
  assert.deepEqual([retry.creates,retry.resumes,retry.oldAttempts,retry.forbiddenWrites], [1,1,2,0]);
  assert.ok(spent.spent && spent.commits === 0 && spent.repeatedApprovals === 0);
}
const faults = read('faults');
assert.ok(faults.ok && faults.stable && faults.signature === build);
assert.equal(faults.rows.length, 60);
assert.equal(new Set(faults.rows.map(row => row.caseId)).size, 60);
assert.ok(faults.rows.every(row => row.status === 'PASS'));
const matrix = read('matrix');
assert.equal(matrix.rows, evidenceRows().size);
assert.equal(matrix.rows, 106);
assert.equal(matrix.signature, build);
assert.equal(matrix.passed, inventory.tests);
const ui = read('ui');
assert.ok(ui.freshProfile && ui.rows.length === 2);
assert.deepEqual(ui.rows.map(r => r.restored), [false,true]);
assert.deepEqual(ui.rows.map(r => r.revision), matrix.revisions);
assert.ok(ui.rows.every(r => r.build === build && r.rootResumed && r.identityMatched && r.fallback === 1010
  && r.tokens === 15150 && r.browser.tabs === 7 && !r.browser.errors.length && r.browser.indexHit));
assert.deepEqual(matrix.counts, {契约:48,实录:4,实机:20,替代:26,受限:5,可选:3});
const rehearsal = read('rehearsal');
assert.equal(rehearsal.exitSHA256, sha(bytes('desktop.json')));
assert.equal(rehearsal.artifact, artifact);
assert.ok(rehearsal.inventoryMatched && rehearsal.productionRejected && rehearsal.replayRejected && !rehearsal.release);
console.log(JSON.stringify({ build, ...totals, tests:inventory.tests, rows:matrix.rows, guardedLab:true,
  productionVerified:false, release:false }));
