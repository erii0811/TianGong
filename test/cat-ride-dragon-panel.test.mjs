import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { panelFixture, withPanelSidecar } from './helpers/m2-panel.mjs';
import { createCatRideDragonRpc } from '../src/sidecar/cat-ride-dragon-rpc.mjs';
import { countsForRuns, createDragonRunReader } from '../src/sidecar/cat-ride-dragon-runs.mjs';
import { createControlServer } from '../src/sidecar/control-server.mjs';
import { createDragonPanelRpc } from '../src/sidecar/dragon-panel-rpc.mjs';
import { isManagedSidecarEntry, startSidecar } from '../src/sidecar/main.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';
import { isPidAlive } from '../src/core/atomic-fs.mjs';
import { PLUGIN_DISPLAY_NAME, PLUGIN_REPOSITORY, SIDECAR_ID } from '../src/core/plugin-meta.mjs';
import {
  DEPLOY_FILES,
  FORK_ORIGIN,
  FORK_SCHEMA_VERSION,
  PACKAGE_ID,
  releaseBundleFilename,
  releaseChecksumFilename,
  sha256Hex,
} from '../src/core/release-package.mjs';
import { appendEvent } from '../src/core/events.mjs';
import {
  GATEWAY_EFFORT_LABELS,
  UNBOUND_GATEWAY,
  createGatewayCatalogStore,
  gatewayForRoles,
  readGateway,
} from '../src/core/gateway-models.mjs';
import { getSettingsPath, loadSettings, saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { checkDispatchReadiness } from '../packages/cat-ride-dragon/src/doctor.mjs';
import { getLockPath } from '../packages/cat-ride-dragon/src/lock.mjs';
import { buildIndexEntry, setTrustEntry } from '../packages/cat-ride-dragon/src/store.mjs';
import { checkoutGitEnv } from '../packages/cat-ride-dragon/src/worktree.mjs';

const method = 'panel.catRideDragonRuns';
const summary = { summaryOnly: true };
const week = 7 * 24 * 60 * 60 * 1000;
const snapshot = files => files.map(file => readFileSync(file));
const cardFields = ['archived', 'changedFilesCount', 'durationMs', 'maxRounds', 'round', 'status', 'workspaceName'];

test('G4 paging: local 0/1/20/21, disabled history, counts before pagination and unchanged detail fields', async t => {
  const f = panelFixture(t);
  const service = createCatRideDragonRpc(f);
  const get = params => service.dispatch(method, params);
  await assert.rejects(get({ summaryOnly: 'true' }), { code: 'INVALID_PARAMS' });
  for (const n of [0, 1, 20, 21]) {
    const rows = Array.from({ length: n }, (_, i) => f.row(i, {
      wsHash: i % 2 ? 'workspace-b' : 'workspace-a',
      state: i ? 'IN_REVIEW' : 'RUNNING',
      workspaceName: 'D:\\hidden-parent\\示例' + i,
    }));
    f.index(rows.reverse());
    const result = await get({ ...summary, limit: 500 });
    assert.equal(result.runs.length, Math.min(n, 20));
    assert.deepEqual(result.summary, {
      switches: { globalEnabled: true, moduleEnabled: false, stopGuardEnabled: true },
      scope: 'all-local-workspaces', total: n, running: Number(n > 0), pending: Math.max(0, n - 1), complete: true,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 512 * 1024);
    for (const [index, item] of result.runs.entries()) {
      assert.deepEqual(Object.keys(item).sort(), cardFields);
      assert.equal(item.workspaceName, '示例' + index);
    }
  }
  const detail = await get({ status: 'IN_REVIEW', workspaceKey: 'workspace-b', limit: 2 });
  assert.equal(detail.totalAll, 21);
  assert.equal(detail.total, 10);
  assert.equal(detail.runs.length, 2);
  assert.equal(detail.runs[0].runId, 'fixture-run-1');
  assert.match(detail.runs[0].rollbackCommand, /--run fixture-run-1$/);
  assert.ok(detail.runs[0].artifactsDir);
  saveSettings({ enabled: false, modules: { catRideDragon: { enabled: true, stopGuardEnabled: false } } }, f);
  assert.deepEqual((await get(summary)).summary.switches, {
    globalEnabled: false, moduleEnabled: true, stopGuardEnabled: false,
  });
});

test('G4 archive: exact seven-day boundary, explicit archives, duplicate IDs across roots and no writes', async t => {
  const f = panelFixture(t);
  const statuses = ['IN_REVIEW', 'PATCH_READY', 'APPLIED', 'SCOPE_VIOLATION', 'SCOPE_REVERTED', 'FAILED'];
  const rows = statuses.map((state, i) => f.row(i, { state }));
  rows.push(f.row(0, { state: 'APPROVED', updatedAt: new Date(f.now - 1000).toISOString() }));
  rows.push(f.row(0, { state: 'RUNNING', wsHash: 'workspace-b' }));
  rows.push(f.row(7, { updatedAt: new Date(f.now - week).toISOString() }), f.row(8, { archived: true }));
  rows.push(f.row(9, { state: 'REVISION_REQUESTED' }), f.row(10, { state: 'AUDITED' }));
  f.index(rows);
  const files = [f.indexFile, f.state(rows[8])];
  const before = snapshot(files);
  const read = createDragonRunReader(f.runs);
  const [one, two] = await Promise.all([read(), read()]);
  assert.equal(one, two);
  const counts = countsForRuns(one, f.now);
  assert.equal(counts.running, 1);
  assert.equal(counts.pending, 6);
  assert.equal(counts.total, 11);
  assert.equal(countsForRuns(one, f.now - 1).pending, 7);
  const rpc = createCatRideDragonRpc(f);
  const { runs } = await rpc.dispatch(method, summary);
  assert.equal(runs.filter(r => r.archived).length, 2);
  assert.deepEqual(snapshot(files), before);
});

test('G4 saturation: bounded asynchronous fallback joins 237 state files and 200 index records once', async t => {
  const f = panelFixture(t);
  const rows = Array.from({ length: 237 }, (_, i) => f.row(i, {
    state: i < 200 ? 'APPROVED' : i < 230 ? 'APPLIED' : 'RUNNING', wsHash: 'ws-' + i % 4,
  }));
  f.index(rows.slice(0, 200));
  const files = [f.indexFile, ...rows.map(f.state)];
  const before = snapshot(files);
  const rpc = createCatRideDragonRpc(f);
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  t.after(() => clearInterval(timer));
  const result = await rpc.dispatch(method, summary);
  assert.equal(result.summary.complete, true);
  assert.equal(result.summary.total, 237);
  assert.equal(result.summary.pending, 30);
  assert.equal(result.summary.running, 7);
  assert.equal(result.runs.length, 20);
  assert.equal(result.runs[19].workspaceName, '示例19');
  assert.ok(ticks > 0);
  assert.deepEqual(snapshot(files), before);
  assert.deepEqual((await rpc.diagnostics()).byState, { APPROVED: 200, APPLIED: 30, RUNNING: 7 });
  assert.deepEqual(snapshot(files), before);
});

test('G4 partial: missing and corrupt index, unreadable state, size, count and time budgets, explicit refresh', async t => {
  const f = panelFixture(t);
  const rpc = createCatRideDragonRpc(f);
  const get = (refresh = false) => rpc.dispatch(method, { ...summary, refresh });
  const first = f.state(f.row(0));
  assert.equal((await get()).summary.pending, 1);
  f.state(f.row(0, { state: 'RUNNING' }));
  assert.equal((await get(true)).summary.running, 1);
  writeFileSync(f.indexFile, '{not json');
  const badIndex = await get();
  assert.equal(badIndex.summary.complete, false);
  assert.equal(badIndex.summary.running, 1);
  assert.equal(badIndex.summary.pending, null);
  const corrupt = f.state(f.row(1));
  writeFileSync(corrupt, '{');
  f.index([f.row(0, { state: 'unknown' })]);
  const malformed = await get(true);
  assert.equal(malformed.summary.complete, false);
  assert.equal(malformed.summary.running, 1);
  const huge = f.state(f.row(2));
  writeFileSync(huge, 'X'.repeat(256 * 1024 + 1));
  rmSync(f.indexFile);
  const mismatch = f.state(f.row(3));
  writeFileSync(mismatch, JSON.stringify(f.row(4)));
  const linked = join(f.runs, 'workspace-a', 'linked');
  mkdirSync(linked);
  const linkedSource = join(f.root, 'unrelated.json');
  writeFileSync(linkedSource, JSON.stringify(f.row(5, { runId: 'linked' })));
  linkSync(linkedSource, join(linked, 'state.json'));
  const paths = [first, corrupt, huge, mismatch];
  const before = snapshot(paths);
  const partial = await get(true);
  assert.equal(partial.summary.complete, false);
  assert.equal(partial.summary.total, 1);
  assert.equal(partial.summary.running, 1);
  for (const scanLimits of [{ maxRuns: 0 }, { timeoutMs: 0 }]) {
    const limited = createCatRideDragonRpc({ ...f, scanLimits });
    const res = await limited.dispatch(method, summary);
    assert.equal(res.summary.complete, false);
    assert.equal(res.summary.total, null);
    assert.equal(res.summary.pending, null);
    assert.equal((await limited.diagnostics()).complete, false);
  }
  writeFileSync(first, 'bad');
  assert.equal((await get(true)).summary.running, null);
  writeFileSync(first, before[0]);
  assert.deepEqual(snapshot(paths), before);
});

test('G4 privacy: isolated Sidecar POST /rpc, safe diagnostics in memory and on disk, settings and policy sources', async t => {
  const f = panelFixture(t);
  const marker = 'PRIVATE_FIXTURE_8192';
  const config = { enabled: true, syncBlueprint: true, defaultWorkspaceMode: 'worktree',
    defaultModel: marker, codexPath: 'D:\\local\\' + marker + '.exe', extraDenyReadGlobs: [marker] };
  const rows = [
    f.row(0, { state: 'FAILED', reason: 'process_failed', cleanupStatus: 'pending', cleanupReason: 'worktree_cleanup_failed' }),
    f.row(1, { state: 'APPROVED', workspaceMode: 'in-place' }),
    f.row(2, { state: 'FAILED', reason: marker, workspaceMode: 'patch-only' }),
    f.row(3, { state: 'RUNNING', workspaceMode: marker }),
    f.row(4, { state: 'ESCALATED', cleanupStatus: 'retained', reason: marker }),
  ].map(r => ({ ...r, runId: r.runId + marker, conversationId: marker, threadId: marker,
    workspaceName: 'D:\\' + marker + '\\短名称', summary: marker, contract: { goal: marker }, command: marker,
    patch: marker, deliveryRef: marker, artifactsDir: marker, blueprint: { attemptId: marker } }));
  f.index(rows);
  const file = f.state(rows[0]);
  writeFileSync(join(dirname(file), 'events.jsonl'), marker);
  writeFileSync(join(dirname(file), 'contract.json'), marker);
  writeFileSync(join(f.dataDir, 'events.jsonl'), JSON.stringify({ ts: Date.now(), rule: 'dragon_pending_guard',
    conversationId: marker, action: 'deny', target: marker, reason: marker, extra: { authorization: marker } }) + '\n');
  const before = snapshot([f.indexFile, file]);
  await withPanelSidecar(f, async (rpc, workspaceRoot) => {
    const saved = await rpc('panel.saveSettings', { patch: { modules: { catRideDragon: config } } });
    assert.equal(saved.settings.modules.catRideDragon.syncBlueprint, true);
    assert.equal(saved.settings.modules.catRideDragon.defaultWorkspaceMode, 'worktree');
    const policy = await rpc('policy.getEffective', { workspaceRoot });
    for (const key of ['defaultWorkspaceMode', 'syncBlueprint']) {
      const item = policy.entries.find(e => e.key === 'catRideDragon.' + key);
      assert.equal(item?.value, config[key], key);
      assert.equal(item.source, 'global');
    }
    const view = await rpc(method, summary);
    assert.equal(view.summary.switches.moduleEnabled, true);
    assert.ok(!JSON.stringify(view).includes(marker));
    const result = await rpc('panel.exportDiagnostics');
    const disk = readFileSync(result.filePath, 'utf8');
    assert.deepEqual(JSON.parse(disk), result.diagnostics);
    for (const value of [marker, 'fixture-run-', 'workspace-a', '短名称', 'catdragon rollback', 'plugin-data']) {
      assert.ok(!disk.includes(value), 'forbidden diagnostic content');
    }
    const diag = result.diagnostics.modules.catRideDragon;
    assert.deepEqual(diag.runs, {
      complete: true, total: 5, pending: 2, running: 1, cleanupPending: 2,
      byState: { FAILED: 2, APPROVED: 1, RUNNING: 1, ESCALATED: 1 },
      byMode: { worktree: 2, 'in-place': 1, 'patch-only': 1, other: 1 },
      errors: { process_failed: 1, worktree_cleanup_failed: 1, other: 1 },
    });
    assert.equal(result.diagnostics.settingsSummary.modules.catRideDragon.extraDenyReadGlobsCount, 1);
    assert.equal(result.diagnostics.sidecar.dataDir, '<LOCAL_PATH>');
    assert.ok(!Object.hasOwn(result.diagnostics.recentEvents.find(e => e.rule === 'dragon_pending_guard'), 'target'));
    const reset = await rpc('panel.resetSettings');
    assert.equal(reset.settings.modules.catRideDragon.syncBlueprint, false);
    const restored = await rpc('panel.importSettings', { confirmOverwrite: true, settings: saved.settings });
    assert.equal(restored.settings.modules.catRideDragon.defaultWorkspaceMode, 'worktree');
    assert.equal(restored.settings.modules.catRideDragon.syncBlueprint, true);
    assert.deepEqual(snapshot([f.indexFile, file]), before);
    writeFileSync(f.indexFile, '{');
    const partial = await rpc('panel.exportDiagnostics');
    assert.equal(partial.diagnostics.modules.catRideDragon.runs.complete, false);
    assert.equal(partial.diagnostics.modules.catRideDragon.runs.total, 1);
    assert.ok(!readFileSync(partial.filePath, 'utf8').includes(marker));
  });
});

test('G4 cache: concurrent readers share a scan, index replacement and state-only edits invalidate results', async t => {
  const f = panelFixture(t);
  f.index([f.row(0)]);
  const read = createDragonRunReader(f.runs);
  const [one, two] = await Promise.all([read(), read()]);
  assert.equal(one, two);
  assert.equal(one.entries[0].state, 'IN_REVIEW');
  const [old, forced, coalesced] = await Promise.all([read(), read(true), read(true)]);
  assert.notEqual(old, forced);
  assert.equal(coalesced, forced);
  f.index([f.row(0, { state: 'FAILED' })]);
  assert.equal((await read()).entries[0].state, 'FAILED');
  rmSync(f.indexFile);
  f.state(f.row(0, { state: 'APPROVED' }));
  const scanned = await read();
  assert.equal(scanned.entries[0].state, 'APPROVED');
  f.state(f.row(0, { state: 'APPLIED' }));
  assert.equal((await read(true)).entries[0].state, 'APPLIED');
  f.state(f.row(0, { state: 'ROLLED_BACK' }));
  await new Promise(resolve => setTimeout(resolve, 1050));
  assert.equal((await read()).entries[0].state, 'ROLLED_BACK');
});

test('M3 panel projects role and review enums only, even for malicious or state-only records', async t => {
  const f = panelFixture(t);
  const marker = 'PRIVATE_ROLE_MARKER';
  const rows = [
    f.row(0, { state: 'RUNNING', executor: 'gemini', nextExecutor: 'gpt', reviewer: 'gpt',
      handoffRule: { after: 2, from: 'gemini', to: 'gpt', sameIssue: true, detail: marker }, failureStreak: 2,
      reviewWarning: 'external_review_disabled', openIssueCount: 2 }),
    f.row(1, { executor: 'gpt', reviewer: 'dual', reviewStatus: { gemini: 'passed', gpt: 'pending' },
      lastHandoff: { round: 1, from: 'gemini', to: 'gpt', automatic: true, revisionDigest: marker },
      reason: 'independent_review_pending' }),
    f.row(2, { state: 'SNAPSHOTTED', executor: 'gemini', reason: 'waiting_for_gemini' }),
    f.row(3, { executor: marker, reviewer: marker, nextExecutor: marker, reason: marker, reviewWarning: marker,
      handoffRule: { after: 4, from: 'gpt', to: 'gemini', sameIssue: true }, failureStreak: -1, openIssueCount: marker }),
  ].map(row => ({ ...row, workspaceName: 'D:\\' + marker + '\\示例', prompt: marker, threadId: marker,
    rounds: [{ memberId: marker, report: marker }], reviewStatus: { gpt: marker, payload: marker, ...row.reviewStatus } }));
  const projected = rows.map(row => buildIndexEntry(row));
  assert.deepEqual(projected[1].reviewStatus, { gemini: 'passed', gpt: 'pending' });
  assert.equal(projected[3].executor, undefined);
  f.index(projected);
  const rpc = createCatRideDragonRpc(f);
  const check = async () => {
    const result = await rpc.dispatch(method, { ...summary, refresh: true });
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ROLE_MARKER|threadId|memberId|payload|prompt|[A-Z]:\\/);
    assert.deepEqual(result.runs.map(r => [r.executor, r.nextExecutor, r.reviewer]), [
      ['gemini','gpt','gpt'], ['gpt',undefined,'dual'], ['gemini',undefined,undefined], [undefined,undefined,undefined],
    ]);
    assert.deepEqual(result.runs[0].handoffRule, { after: 2, from: 'gemini', to: 'gpt', sameIssue: true });
    assert.equal(result.runs[0].failureStreak, 2);
    assert.equal(result.runs[0].openIssueCount, 2);
    assert.equal(result.runs[0].reviewWarning, 'external_review_disabled');
    assert.equal(result.summary.openIssues, 2);
    assert.deepEqual(result.runs[1].lastHandoff, { round: 1, from: 'gemini', to: 'gpt', automatic: true });
    assert.deepEqual(result.runs[1].reviewStatus, { gemini: 'passed', gpt: 'pending' });
    assert.equal(result.runs[1].waitReason, 'independent_review_pending');
    assert.equal(result.runs[2].waitReason, 'waiting_for_gemini');
    assert.deepEqual(Object.keys(result.runs[3]).sort(), cardFields);
    assert.deepEqual((await rpc.diagnostics()).byExecutor, { gemini: 2, gpt: 1 });
    assert.deepEqual((await rpc.diagnostics()).pendingReviews, { gpt: 1 });
    assert.equal((await rpc.diagnostics()).openIssues, 2);
  };
  await check();
  rmSync(f.indexFile);
  const files = rows.map(f.state);
  const original = snapshot(files);
  await check();
  assert.deepEqual(snapshot(files), original);
});

test('M3 Doctor leaves the writer and trust untouched and separates CLI availability from dispatch', async t => {
  const f = panelFixture(t);
  const workspace = join(f.root, 'repo');
  mkdirSync(workspace);
  const wsHash = workspaceHash(workspace);
  const { dataDir } = f;
  const policy = { ...f.settings.modules.catRideDragon };
  const report = { ok: true, git: { ok: true }, windowsSandbox: 'elevated' };
  let locked = false;
  let currentModel = 'gemini-test';
  const run = (roles = {}) => checkDispatchReadiness({ workspace, dataDir, policy, globalEnabled: true, report, ...roles }, {
    platform: 'win32', gitBin: 'git', workspaceKey: workspaceHash, isCoordinatorWriteLocked: () => locked,
    resolveGeminiModel: () => currentModel,
    checkLowQuota: async () => ({ blocked: false })
  });
  assert.equal((await run()).dispatchReason, 'disabled');
  policy.enabled = true;
  assert.equal((await run()).dispatchReason, 'workspace_untrusted');
  setTrustEntry(dataDir, { wsHash, trusted: true });
  locked = true;
  assert.equal((await run()).dispatchReason, 'coordinator_write_locked');
  locked = false;
  const lock = getLockPath(dataDir, wsHash);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, 'corrupt');
  assert.equal((await run()).dispatchReason, 'lock_conflict');
  assert.equal(readFileSync(lock, 'utf8'), 'corrupt');
  rmSync(lock);
  assert.deepEqual(await run(), { dispatchReady: true, dispatchReason: 'ready' });
  assert.equal((await run({ executor: 'gpt' })).dispatchReason, 'role_switch_disabled');
  assert.equal((await run({ reviewer: '__proto__' })).dispatchReason, 'invalid_roles');
  report.ok = false;
  assert.equal((await run()).dispatchReason, 'cli_unavailable');
  report.ok = true;
  policy.defaultSandbox = 'read-only';
  assert.equal((await run()).dispatchReason, 'read_only');
  policy.defaultWorkspaceMode = 'patch-only';
  assert.equal((await run()).dispatchReady, true);
  policy.defaultExecutor = 'gemini';
  assert.equal((await run()).dispatchReason, 'role_switch_disabled');
  policy.roleSwitchEnabled = true;
  assert.equal((await run()).dispatchReason, 'worktree_required');
  assert.equal((await run({ reviewer: 'dual' })).dispatchReason, 'worktree_required');
  policy.defaultWorkspaceMode = 'worktree';
  policy.defaultSandbox = 'workspace-write';
  const git = (...args) => execFileSync('git', args, { cwd: workspace, env: checkoutGitEnv(), windowsHide: true });
  git('init', '-q');
  assert.equal((await run()).dispatchReason, 'worktree_unavailable');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  const indexLock = join(workspace, '.git', 'index.lock');
  writeFileSync(indexLock, '');
  assert.equal((await run()).dispatchReason, 'lock_conflict');
  rmSync(indexLock);
  assert.equal((await run()).reviewWarning, 'external_review_disabled');
  const before = structuredClone(policy);
  assert.equal((await run({ executor: 'gpt', reviewer: 'dual' })).reviewWarning, 'external_review_disabled');
  assert.equal((await run({ executor: 'gpt' })).reviewWarning, undefined);
  assert.deepEqual(policy, before);
  policy.externalReviewEnabled = true;
  assert.deepEqual(await run(), { dispatchReady: true, dispatchReason: 'ready' });
  policy.defaultWorkspaceMode = 'in-place';
  policy.defaultExecutor = 'gpt';
  report.ok = false;
  assert.equal((await run({ executor: 'gemini' })).reviewWarning, 'review_cli_unavailable');
  currentModel = 'gemini-';
  assert.equal((await run({ executor: 'gemini' })).dispatchReason, 'gemini_model_unavailable');
  currentModel = 'gemini-test';
  assert.deepEqual(await run({ executor: 'gemini', reviewer: 'gemini' }), { dispatchReady: true, dispatchReason: 'ready' });
  assert.equal((await run()).dispatchReason, 'cli_unavailable');
  writeFileSync(join(dirname(lock), 'worktree-owner.json'), '{}');
  assert.equal((await run()).dispatchReason, 'worktree_pending');
  setTrustEntry(dataDir, { wsHash, trusted: false });
  assert.equal((await run()).dispatchReason, 'workspace_untrusted');
});

test('M3 Doctor never assumes the first workspace or publishes a stale selection', async t => {
  const f = panelFixture(t);
  let targets = ['one', 'two'].map(name => {
    const workspaceRoot = join(f.root, name);
    mkdirSync(workspaceRoot);
    return { workspaceRoot, workspaceHash: workspaceHash(workspaceRoot) };
  });
  const first = targets[0];
  const second = targets[1];
  const selected = { workspaceKey: second.workspaceHash };
  const calls = [];
  let removeTarget = false;
  let reason = 'ready';
  f.index(targets.map((ws, i) => f.row(i, { wsHash: ws.workspaceHash, openIssueCount: i + 1, reviewStatus: {
    [i ? 'gpt' : 'gemini']: 'pending'
  } })));
  const rpc = createCatRideDragonRpc({ ...f,
    collectKnownWorkspaces: () => targets,
    runDoctorAsync: async ({ workspaceRoot, executor, reviewer }) => {
      calls.push(workspaceRoot);
      if (removeTarget) targets = [first];
      return { ok: true, enabled: true, trusted: true, dispatchReady: reason === 'ready', dispatchReason: reason,
        reviewWarning: executor === 'gemini' && reviewer === 'dual' ? 'review_cli_unavailable' : 'PRIVATE_REASON' };
    },
  });
  const probe = params => rpc.dispatch('panel.catRideDragonDoctor', params);
  const unknown = await probe({});
  assert.equal(unknown.ok, true);
  assert.equal(unknown.dispatchReady, null);
  assert.equal(unknown.dispatchReason, 'workspace_unknown');
  assert.equal(unknown.openIssues, undefined);
  assert.deepEqual(unknown.workspaces.map(w => w.name), ['one', 'two']);
  assert.ok(!JSON.stringify(unknown).includes('tg-G4'));
  assert.equal((await probe({ workspaceRoot: f.dataDir })).dispatchReady, null);
  assert.deepEqual(calls, ['', '']);
  const ready = await probe(selected);
  assert.equal(ready.dispatchReady, true);
  assert.equal(calls.at(-1), second.workspaceRoot);
  assert.deepEqual(ready.pendingReviews, { gpt: 1 });
  assert.equal(ready.openIssues, 2);
  assert.equal(ready.reviewWarning, undefined);
  assert.equal((await probe({ ...selected, executor: 'gemini', reviewer: 'dual' })).reviewWarning, 'review_cli_unavailable');
  await assert.rejects(probe({ ...selected, executor: '--workspace' }), /攻坚方无效/);
  await assert.rejects(probe({ ...selected, reviewer: ['dual'] }), /复核方无效/);
  reason = 'PRIVATE_REASON';
  assert.doesNotMatch(JSON.stringify(await probe(selected)), /PRIVATE_REASON/);
  reason = 'lock_conflict';
  assert.equal((await probe(selected)).dispatchReady, false);
  reason = 'ready';
  removeTarget = true;
  assert.equal((await probe(selected)).dispatchReady, null);
  assert.equal((await probe(selected)).workspaceKey, '');
  assert.equal(calls.at(-1), '');
});

function createUpdaterSandbox(t, prefix = 'dr-r3-updater-') {
  const baseRoot = (() => {
    try {
      return realpathSync.native(tmpdir());
    } catch {
      return tmpdir();
    }
  })();
  const base = mkdtempSync(join(baseRoot, prefix));
  const cleanups = [];
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch { /* ignore */ }
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
    assert.ok(!existsSync(base), 'R3 temp sandbox must be removed after resource teardown');
  });
  return {
    base,
    defer(fn) {
      cleanups.push(fn);
    },
  };
}

async function waitForCondition(predicate, timeoutMs = 2500, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

function seedInstalledPlugin(pluginRoot, version = '0.4.1') {
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(
    join(pluginRoot, 'plugin.json'),
    `${JSON.stringify({
      name: PACKAGE_ID,
      displayName: PLUGIN_DISPLAY_NAME,
      version,
      repository: `https://github.com/${PLUGIN_REPOSITORY}`,
      homepage: `https://github.com/${PLUGIN_REPOSITORY}`,
    }, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    join(pluginRoot, 'CHANGELOG.md'),
    `# 更新日志\n\n## v${version}（2026-12-20）\n\n当前版本摘要。\n\n### 修复\n- 既有基线版本\n`,
    'utf8',
  );
}

function createSyntheticReleaseFixture(targetVersion = '0.5.0', {
  repository = PLUGIN_REPOSITORY,
  notes = `### 新增\n- 龙骑士 v${targetVersion} 离线热更新验收包`,
} = {}) {
  const manifest = {
    name: PACKAGE_ID,
    displayName: PLUGIN_DISPLAY_NAME,
    version: targetVersion,
    repository: `https://github.com/${repository}`,
    homepage: `https://github.com/${repository}`,
  };
  const files = {};
  for (const rel of DEPLOY_FILES) {
    let buf;
    if (rel === 'plugin.json') {
      buf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    } else if (rel === 'hooks.json') {
      buf = Buffer.from('{"hooks":{}}\n', 'utf8');
    } else if (rel === 'sidecars/dragon-bridge/sidecar.json') {
      buf = Buffer.from(`{"id":"${SIDECAR_ID}","version":"${targetVersion}"}\n`, 'utf8');
    } else if (rel === 'CHANGELOG.md') {
      buf = Buffer.from(
        `# 更新日志\n\n## v${targetVersion}（2026-12-23）\n\n龙骑士 v${targetVersion} 更新摘要。\n\n${notes}\n\n## v0.4.1（2026-12-20）\n\n既有基线版本。\n`,
        'utf8',
      );
    } else {
      buf = Buffer.from(`// dragon-rider ${rel} v${targetVersion}\n`, 'utf8');
    }
    files[rel] = {
      encoding: 'base64',
      size: buf.length,
      sha256: sha256Hex(buf),
      content: buf.toString('base64'),
    };
  }
  const bundle = {
    schemaVersion: 1,
    id: PACKAGE_ID,
    displayName: PLUGIN_DISPLAY_NAME,
    forkOrigin: FORK_ORIGIN,
    forkSchemaVersion: FORK_SCHEMA_VERSION,
    repository,
    version: targetVersion,
    createdAt: '2026-12-23T00:00:00.000Z',
    files,
  };
  const gzBytes = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'));
  const shaHex = sha256Hex(gzBytes);
  const bundleName = releaseBundleFilename(targetVersion);
  const checksumName = releaseChecksumFilename(targetVersion);
  const checksumText = `${shaHex}  ${bundleName}\n`;
  return { bundle, gzBytes, shaHex, bundleName, checksumName, checksumText, notes };
}

function makeMockHttpResponse({ status = 200, body = '', headers = {}, url = '' } = {}) {
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return buf.toString('utf8');
    },
    async json() {
      return JSON.parse(buf.toString('utf8'));
    },
  };
}

function createOfflineReleaseFetch(release, {
  repository = PLUGIN_REPOSITORY,
  targetVersion = '0.5.0',
  calls = [],
  allowLoopback = false,
  apiStatus = 200,
} = {}) {
  const apiUrl = `https://api.github.com/repos/${repository}/releases/latest`;
  const tag = `v${targetVersion}`;
  const downloadBase = `https://github.com/${repository}/releases/download/${tag}/`;
  const bundleUrl = downloadBase + release.bundleName;
  const checksumUrl = downloadBase + release.checksumName;

  return async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    calls.push({ url, method: init?.method || 'GET' });
    if (allowLoopback && /^http:\/\/127\.0\.0\.1:\d+\//.test(url)) {
      return globalThis.fetch(url, init);
    }
    if (url === apiUrl) {
      if (apiStatus !== 200) {
        return makeMockHttpResponse({ status: apiStatus, body: { message: 'rate limit' }, url });
      }
      return makeMockHttpResponse({
        status: 200,
        url,
        headers: { 'content-type': 'application/json' },
        body: {
          tag_name: tag,
          draft: false,
          prerelease: false,
          published_at: '2026-12-23T01:00:00Z',
          body: release.notes,
          assets: [
            { name: release.bundleName, state: 'uploaded', browser_download_url: bundleUrl },
            { name: release.checksumName, state: 'uploaded', browser_download_url: checksumUrl },
          ],
        },
      });
    }
    if (url === `https://github.com/${repository}/releases/latest`) {
      return makeMockHttpResponse({ status: 500, body: 'unavailable', url });
    }
    if (url === checksumUrl) {
      return makeMockHttpResponse({ status: 200, body: release.checksumText, url });
    }
    if (url === bundleUrl) {
      return makeMockHttpResponse({ status: 200, body: release.gzBytes, url });
    }
    throw new Error(`Unexpected offline fetch URL: ${url}`);
  };
}

test('R3 panel_update_rpcs: getState, saveSettings upstream guard, update RPCs, suppressed pre-restart broadcast & diagnostics', async t => {
  const { base, defer } = createUpdaterSandbox(t, 'dr-r3-rpc-');
  const dataDir = join(base, 'data');
  const pluginRoot = join(base, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  seedInstalledPlugin(pluginRoot, '0.4.1');

  const release = createSyntheticReleaseFixture('0.5.0');
  const fetchCalls = [];
  const fetchImpl = createOfflineReleaseFetch(release, { calls: fetchCalls, targetVersion: '0.5.0' });
  const writtenStates = [];
  const restartEvents = [];

  const panelRpc = createDragonPanelRpc({
    dataDir,
    pluginRoot,
    version: '0.4.1',
    fetchImpl,
    isBusyFn: async () => false,
    onUpdateStateWritten: (st) => {
      writtenStates.push({ ...st });
    },
    onRequestSelfRestart: async (info) => {
      restartEvents.push({
        at: Date.now(),
        lockExists: existsSync(join(dataDir, 'update.lock')),
        fromVersion: info.fromVersion,
        toVersion: info.toVersion,
      });
      return { restarted: true };
    },
  });

  // 1. panel.getState exposes updateState
  const stateRes = await panelRpc.dispatch('panel.getState', {});
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.updateState.forkOrigin, FORK_ORIGIN);
  assert.equal(stateRes.updateState.currentVersion, '0.4.1');
  assert.equal(stateRes.updateState.status, 'idle');

  // 2. panel.saveSettings validates autoUpdate & blocks jlxzl/TianGong variants
  for (const invalidAutoUpdate of [null, [], 'bad', 123]) {
    await assert.rejects(
      panelRpc.dispatch('panel.saveSettings', { autoUpdate: invalidAutoUpdate }),
      { code: 'INVALID_PARAMS' },
    );
  }
  for (const badRepo of [
    '',
    '   ',
    'invalid-slug',
    'owner/repo?token=1',
    'jlxzl/TianGong',
    'JLXZL/tiangong',
    'https://github.com/jlxzl/TianGong',
    'https://github.com/jlxzl/TianGong.git',
    'git+https://www.github.com/jlxzl/TianGong/',
  ]) {
    await assert.rejects(
      panelRpc.dispatch('panel.saveSettings', { patch: { autoUpdate: { repository: badRepo } } }),
      { code: 'INVALID_PARAMS' },
    );
  }
  assert.equal(loadSettings({ dataDir }).autoUpdate.repository, PLUGIN_REPOSITORY);
  for (const upstreamVariant of [
    'https://api.github.com/repos/jlxzl/TianGong',
    'github:jlxzl/TianGong',
    'git@github.com:jlxzl/TianGong.git',
  ]) {
    await assert.rejects(
      panelRpc.dispatch('panel.saveSettings', { patch: { autoUpdate: { repository: upstreamVariant } } }),
      (err) => err?.code === 'INVALID_PARAMS' && /禁止将上游原版天工仓库/.test(String(err?.message || '')),
    );
  }
  await assert.rejects(
    panelRpc.dispatch('panel.importSettings', {
      confirmOverwrite: true,
      settings: { autoUpdate: { repository: 'jlxzl/TianGong' } },
    }),
    { code: 'INVALID_PARAMS' },
  );
  assert.equal(loadSettings({ dataDir }).autoUpdate.repository, PLUGIN_REPOSITORY);

  const saved = await panelRpc.dispatch('panel.saveSettings', {
    settings: {
      autoUpdate: {
        autoCheckOnStart: true,
        autoInstallOnIdle: true,
        checkIntervalHours: 12,
        repository: 'erii0811/TianGong',
      },
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.settings.autoUpdate.autoInstallOnIdle, true);
  assert.equal(saved.settings.autoUpdate.checkIntervalHours, 12);
  assert.equal(saved.settings.autoUpdate.repository, 'erii0811/TianGong');

  // 3. panel.checkUpdate fetches and broadcasts updateState
  writtenStates.length = 0;
  const checkRes = await panelRpc.dispatch('panel.checkUpdate', { force: true });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.updateState.status, 'available');
  assert.equal(checkRes.updateState.latestVersion, '0.5.0');
  assert.equal(checkRes.updateState.canInstall, true);
  assert.ok(writtenStates.some((s) => s.status === 'available' && s.latestVersion === '0.5.0'));

  // 4. panel.applyUpdate defers self-restart (350ms) and suppresses pre-restart completed broadcast
  writtenStates.length = 0;
  const applyStartedAt = Date.now();
  const applyRes = await panelRpc.dispatch('panel.applyUpdate', { force: false });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.applied, true);
  assert.equal(applyRes.willSelfRestart, true);
  assert.equal(applyRes.updateState.status, 'completed');
  assert.equal(applyRes.updateState.currentVersion, '0.5.0');
  assert.equal(applyRes.updateState.needsManualRefresh, false);
  assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');
  assert.equal(restartEvents.length, 0, 'self-restart must be deferred by deferRestartMs');
  assert.ok(writtenStates.some((s) => s.status === 'installing'));
  assert.ok(!writtenStates.some((s) => s.status === 'completed'), 'pre-restart completed must not broadcast');

  const restarted = await waitForCondition(() => restartEvents.length === 1, 2000);
  assert.equal(restarted, true, 'deferred onRequestSelfRestart should fire');
  assert.ok(restartEvents[0].at - applyStartedAt >= 250, 'deferRestartMs should delay self-restart');
  assert.equal(restartEvents[0].lockExists, false, 'update.lock must be released before self-restart');
  assert.equal(restartEvents[0].fromVersion, '0.4.1');
  assert.equal(restartEvents[0].toVersion, '0.5.0');
  assert.ok(!writtenStates.some((s) => s.status === 'completed'), 'completed with needsManualRefresh=false stays suppressed');

  // 5. panel.getReleaseNotes returns structured release notes & pending highlight
  const notesRes = await panelRpc.dispatch('panel.getReleaseNotes', { limit: 5 });
  assert.equal(notesRes.ok, true);
  assert.equal(notesRes.currentVersion, '0.4.1');
  assert.equal(notesRes.pendingReleaseNotes?.toVersion, '0.5.0');
  assert.ok(notesRes.entries.some((e) => e.version === '0.5.0'));
  assert.ok(notesRes.highlightVersions.includes('0.5.0'));
  assert.match(notesRes.releaseUrl, /^https:\/\/github\.com\/erii0811\/TianGong\//);

  // 6. panel.ackUpdateNotes clears pendingReleaseNotes and broadcasts update_state_changed
  writtenStates.length = 0;
  const ackRes = await panelRpc.dispatch('panel.ackUpdateNotes', { version: '0.5.0' });
  assert.equal(ackRes.ok, true);
  assert.equal(ackRes.updateState.lastSeenReleaseNotesVersion, '0.5.0');
  assert.equal(ackRes.updateState.pendingReleaseNotes, null);
  assert.equal(writtenStates.length, 1);
  assert.equal(writtenStates[0].pendingReleaseNotes, null);

  // 7. panel.exportDiagnostics includes strict redacted autoUpdate summary
  const diagRes = await panelRpc.dispatch('panel.exportDiagnostics', {});
  assert.equal(diagRes.ok, true);
  assert.deepEqual(Object.keys(diagRes.diagnostics.autoUpdate).sort(), [
    'autoCheckOnStart',
    'autoInstallOnIdle',
    'canInstall',
    'checkIntervalHours',
    'currentVersion',
    'lastCheckedAt',
    'lastUpdatedAt',
    'latestVersion',
    'status',
  ]);
  assert.equal(diagRes.diagnostics.autoUpdate.autoInstallOnIdle, true);
  assert.equal(diagRes.diagnostics.autoUpdate.checkIntervalHours, 12);
  const diagText = readFileSync(diagRes.filePath, 'utf8');
  assert.ok(!diagText.includes(pluginRoot));
  assert.ok(!diagText.includes(dataDir));
  assert.ok(!diagText.includes('erii0811/TianGong'));

  // 8. startSidecar broadcasts update_state_changed to CDP bridge & deduplicates via fingerprint
  const broadcasts = [];
  const configDir = join(base, 'config');
  const workspace = join(base, 'ws');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const sidecarDataDir = join(base, 'sidecar-data');
  const sidecarPluginRoot = join(base, 'sidecar-plugin');
  mkdirSync(sidecarDataDir, { recursive: true });
  seedInstalledPlugin(sidecarPluginRoot, '0.4.1');
  const sidecar = await startSidecar({
    dataDir: sidecarDataDir,
    pluginRoot: sidecarPluginRoot,
    configDir,
    workspaceRoots: [workspace],
    version: '0.4.1',
    registerSignals: false,
    watchSettings: true,
    enableCdp: true,
    enableAutoUpdate: false,
    activationPollMs: 60_000,
    updaterFetchImpl: fetchImpl,
    bridgeFactory: () => ({
      start() {},
      stop() {},
      getStatus: () => ({ connected: true, attachedTargets: 1, cdpPort: null }),
      broadcast(event, payload) {
        broadcasts.push({ event, payload });
      },
    }),
  });
  defer(() => sidecar.shutdown());

  const rpcCheck = await sidecar.rpc.dispatch('panel.checkUpdate', { force: true });
  assert.equal(rpcCheck.ok, true);
  assert.equal(rpcCheck.updateState.status, 'available');
  const updateEvents = broadcasts.filter((b) => b.event === 'update_state_changed');
  assert.equal(updateEvents.length, 1);
  assert.equal(updateEvents[0].payload.updateState.status, 'available');

  // Wait past watcher 120ms debounce: identical state on disk must be deduplicated
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(broadcasts.filter((b) => b.event === 'update_state_changed').length, 1);

  // 9. Regression (S3 #1): failed self-restart fallback (needsManualRefresh=true) under watchSettings=true
  //    must broadcast completed ONCE and never regress currentVersion from 0.5.0 back to 0.4.1
  const failRestartBroadcasts = [];
  const failDataDir = join(base, 'sidecar-fail-restart-data');
  const failPluginRoot = join(base, 'sidecar-fail-restart-plugin');
  mkdirSync(failDataDir, { recursive: true });
  seedInstalledPlugin(failPluginRoot, '0.4.1');
  let failRestartCalled = false;
  const sidecarFailRestart = await startSidecar({
    dataDir: failDataDir,
    pluginRoot: failPluginRoot,
    configDir,
    workspaceRoots: [workspace],
    version: '0.4.1',
    registerSignals: false,
    watchSettings: true,
    enableCdp: true,
    enableAutoUpdate: false,
    activationPollMs: 60_000,
    updaterFetchImpl: fetchImpl,
    updaterIsBusyFn: async () => false,
    onRequestSelfRestart: async () => {
      failRestartCalled = true;
      return { restarted: false };
    },
    bridgeFactory: () => ({
      start() {},
      stop() {},
      getStatus: () => ({ connected: true, attachedTargets: 1, cdpPort: null }),
      broadcast(event, payload) {
        failRestartBroadcasts.push({ event, payload });
      },
    }),
  });
  defer(() => sidecarFailRestart.shutdown());

  const failApplyRes = await sidecarFailRestart.rpc.dispatch('panel.applyUpdate', { force: false });
  assert.equal(failApplyRes.ok, true);
  assert.equal(failApplyRes.applied, true);
  const failFallbackDone = await waitForCondition(
    () => failRestartCalled && failRestartBroadcasts.some((b) => b.event === 'update_state_changed' && b.payload?.updateState?.status === 'completed'),
    2500,
  );
  assert.equal(failFallbackDone, true, 'fallback needsManualRefresh=true must broadcast completed');
  // Wait past 120ms watch(dataDir) debounce to confirm zero duplicate/regressed broadcast
  await new Promise((r) => setTimeout(r, 260));
  const failCompletedEvents = failRestartBroadcasts.filter(
    (b) => b.event === 'update_state_changed' && b.payload?.updateState?.status === 'completed',
  );
  assert.equal(failCompletedEvents.length, 1, 'watch(dataDir) must deduplicate completed state without duplicate broadcast');
  assert.equal(failCompletedEvents[0].payload.updateState.currentVersion, '0.5.0', 'currentVersion must not regress to 0.4.1');
  assert.equal(failCompletedEvents[0].payload.updateState.needsManualRefresh, true);

  // Regression (S3 #82): under needsManualRefresh=true, getState/exportDiagnostics/ackUpdateNotes
  // must preserve completed disk currentVersion ('0.5.0') in RPC responses and on disk
  const failStateRes = await sidecarFailRestart.rpc.dispatch('panel.getState', {});
  assert.equal(failStateRes.updateState.status, 'completed');
  assert.equal(failStateRes.updateState.currentVersion, '0.5.0');
  assert.equal(failStateRes.updateState.needsManualRefresh, true);

  const failDiagRes = await sidecarFailRestart.rpc.dispatch('panel.exportDiagnostics', {});
  assert.equal(failDiagRes.diagnostics.autoUpdate.status, 'completed');
  assert.equal(failDiagRes.diagnostics.autoUpdate.currentVersion, '0.5.0');

  const failAckRes = await sidecarFailRestart.rpc.dispatch('panel.ackUpdateNotes', { version: '0.5.0' });
  assert.equal(failAckRes.ok, true);
  assert.equal(failAckRes.updateState.currentVersion, '0.5.0');
  assert.equal(failAckRes.updateState.pendingReleaseNotes, null);
  const failDiskState = JSON.parse(readFileSync(join(failDataDir, 'update-state.json'), 'utf8'));
  assert.equal(failDiskState.currentVersion, '0.5.0', 'disk update-state.json must keep 0.5.0 after ackUpdateNotes');
  assert.equal(failDiskState.pendingReleaseNotes, null);
  const latestFailBroadcast = failRestartBroadcasts.filter((b) => b.event === 'update_state_changed').at(-1);
  assert.equal(latestFailBroadcast?.payload?.updateState?.currentVersion, '0.5.0');

  // 10. Regression (S3 #2): custom onRequestSelfRestart returning { restarted: true } under watchSettings=true
  //     must never bypass suppression to broadcast completed to the old bridge across the 120ms watcher window
  const customRestartBroadcasts = [];
  const customDataDir = join(base, 'sidecar-custom-restart-data');
  const customPluginRoot = join(base, 'sidecar-custom-restart-plugin');
  mkdirSync(customDataDir, { recursive: true });
  seedInstalledPlugin(customPluginRoot, '0.4.1');
  let customRestartCalled = false;
  const sidecarCustomRestart = await startSidecar({
    dataDir: customDataDir,
    pluginRoot: customPluginRoot,
    configDir,
    workspaceRoots: [workspace],
    version: '0.4.1',
    registerSignals: false,
    watchSettings: true,
    enableCdp: true,
    enableAutoUpdate: false,
    activationPollMs: 60_000,
    updaterFetchImpl: fetchImpl,
    updaterIsBusyFn: async () => false,
    onRequestSelfRestart: async () => {
      customRestartCalled = true;
      return { restarted: true };
    },
    bridgeFactory: () => ({
      start() {},
      stop() {},
      getStatus: () => ({ connected: true, attachedTargets: 1, cdpPort: null }),
      broadcast(event, payload) {
        customRestartBroadcasts.push({ event, payload });
      },
    }),
  });
  defer(() => sidecarCustomRestart.shutdown());

  const customApplyRes = await sidecarCustomRestart.rpc.dispatch('panel.applyUpdate', { force: false });
  assert.equal(customApplyRes.ok, true);
  assert.equal(customApplyRes.applied, true);
  assert.equal(customApplyRes.willSelfRestart, true);
  const customRestartDone = await waitForCondition(() => customRestartCalled, 2500);
  assert.equal(customRestartDone, true);
  await new Promise((r) => setTimeout(r, 260));
  const customCompletedEvents = customRestartBroadcasts.filter(
    (b) => b.event === 'update_state_changed' && b.payload?.updateState?.status === 'completed',
  );
  assert.equal(customCompletedEvents.length, 0, 'custom onRequestSelfRestart must not bypass completed broadcast suppression');
});

test('R3 passive_poller_gated: TianGong active keeps background updater silent, switching active enables polling and shutdown cleans up', async t => {
  const { base, defer } = createUpdaterSandbox(t, 'dr-r3-poller-');
  const configDir = join(base, 'config');
  const dataDir = join(base, 'data');
  const pluginRoot = join(base, 'plugin');
  const workspace = join(base, 'ws');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  seedInstalledPlugin(pluginRoot, '0.4.1');

  // Install TianGong and keep it enabled (dragon-rider must stay passive)
  const tgDir = join(configDir, 'plugins', 'tiangong');
  mkdirSync(tgDir, { recursive: true });
  writeFileSync(join(tgDir, 'plugin.json'), JSON.stringify({ name: 'tiangong' }));
  const configFile = join(configDir, 'config.json');
  const setTianGongEnabled = (enabled) => {
    writeFileSync(configFile, JSON.stringify({ plugins: { tiangong: { enabled } } }));
  };
  setTianGongEnabled(true);

  saveSettings({
    enabled: true,
    autoUpdate: {
      autoCheckOnStart: true,
      autoInstallOnIdle: false,
      checkIntervalHours: 1,
      repository: PLUGIN_REPOSITORY,
    },
  }, { dataDir });

  const release = createSyntheticReleaseFixture('0.5.0');
  const fetchCalls = [];
  const fetchImpl = createOfflineReleaseFetch(release, { calls: fetchCalls, targetVersion: '0.5.0' });
  const broadcasts = [];

  const sidecar = await startSidecar({
    dataDir,
    pluginRoot,
    configDir,
    workspaceRoots: [workspace],
    version: '0.4.1',
    registerSignals: false,
    watchSettings: true,
    enableCdp: true,
    enableAutoUpdate: true,
    activationPollMs: 60_000,
    updaterStartupDelayMs: 25,
    updaterPollIntervalMs: 40,
    updaterFetchImpl: fetchImpl,
    bridgeFactory: () => ({
      start() {},
      stop() {},
      getStatus: () => ({ connected: false, attachedTargets: 0, cdpPort: null }),
      broadcast(event, payload) {
        broadcasts.push({ event, payload });
      },
    }),
  });
  defer(() => sidecar.shutdown());

  // While TianGong is enabled: passive mode, 0 network requests, RPC returns 409
  assert.equal(sidecar.currentMode().active, false);
  assert.equal(sidecar.currentMode().reason, 'tiangong_enabled');
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(fetchCalls.length, 0, 'passive mode must make zero updater network requests');

  const passiveHttp = await fetch(`http://127.0.0.1:${sidecar.port}/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sidecar.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'panel.checkUpdate', params: { force: true } }),
  });
  assert.equal(passiveHttp.status, 409);

  // Switch TianGong to disabled -> dragon-rider becomes active and poller triggers check
  setTianGongEnabled(false);
  assert.equal(sidecar.currentMode().active, true);
  const polled = await waitForCondition(() => fetchCalls.length >= 1, 2000);
  assert.equal(polled, true, 'background updater should poll once dragon-rider becomes active');
  const broadcasted = await waitForCondition(
    () => broadcasts.some((b) => b.event === 'update_state_changed' && b.payload?.updateState?.status === 'available'),
    2000,
  );
  assert.equal(broadcasted, true);

  // Shutdown stops poller cleanly and removes runtime file without exiting process
  const runtimeFile = sidecar.runtimeFilePath;
  assert.equal(existsSync(runtimeFile), true);
  await sidecar.shutdown();
  assert.equal(existsSync(runtimeFile), false);
  const callsAtShutdown = fetchCalls.length;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fetchCalls.length, callsAtShutdown, 'poller must not fire after shutdown');

  // Verify self-restart in active sidecar runs shutdown() cleanly without calling process.exit in tests
  const dataDir2 = join(base, 'data-restart');
  const pluginRoot2 = join(base, 'plugin-restart');
  mkdirSync(dataDir2, { recursive: true });
  seedInstalledPlugin(pluginRoot2, '0.4.1');
  let selfRestartObserved = false;
  const sidecar2 = await startSidecar({
    dataDir: dataDir2,
    pluginRoot: pluginRoot2,
    configDir,
    workspaceRoots: [workspace],
    version: '0.4.1',
    registerSignals: false,
    watchSettings: false,
    enableCdp: false,
    enableAutoUpdate: false,
    updaterFetchImpl: fetchImpl,
    updaterIsBusyFn: async () => false,
    onSelfRestart: () => {
      selfRestartObserved = true;
    },
  });
  defer(() => sidecar2.shutdown());
  const rt2 = sidecar2.runtimeFilePath;
  const applied = await sidecar2.rpc.dispatch('panel.applyUpdate', { force: false });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.willSelfRestart, true);
  const didRestart = await waitForCondition(() => selfRestartObserved && !existsSync(rt2), 2000);
  assert.equal(didRestart, true, 'triggerSelfRestart should invoke shutdown cleanly without exiting test process');

  // Regression (S3 #3): concurrent shutdown() calls share single-flight promise and wait for bridge.stop() + runtime unlink
  const dataDir3 = join(base, 'data-shutdown-race');
  const pluginRoot3 = join(base, 'plugin-shutdown-race');
  mkdirSync(dataDir3, { recursive: true });
  seedInstalledPlugin(pluginRoot3, '0.4.1');
  let allowImmediateStop = false;
  let releaseBridgeStop = null;
  let bridgeStopCalls = 0;
  let bridgeStopFinished = false;
  const sidecar3 = await startSidecar({
    dataDir: dataDir3,
    pluginRoot: pluginRoot3,
    configDir,
    workspaceRoots: [workspace],
    version: '0.4.1',
    registerSignals: false,
    watchSettings: false,
    enableCdp: true,
    enableAutoUpdate: false,
    activationPollMs: 60_000,
    bridgeFactory: () => ({
      start() {},
      getStatus: () => ({ connected: true, attachedTargets: 1, cdpPort: null }),
      broadcast() {},
      stop() {
        bridgeStopCalls += 1;
        if (allowImmediateStop) {
          bridgeStopFinished = true;
          return Promise.resolve();
        }
        return new Promise((resolveStop) => {
          releaseBridgeStop = () => {
            bridgeStopFinished = true;
            resolveStop();
          };
        });
      },
    }),
  });
  defer(() => {
    allowImmediateStop = true;
    releaseBridgeStop?.();
    return sidecar3.shutdown();
  });
  const rt3 = sidecar3.runtimeFilePath;
  assert.equal(existsSync(rt3), true);

  let firstResolved = false;
  let secondResolved = false;
  const p1 = sidecar3.shutdown().then(() => { firstResolved = true; });
  const p2 = sidecar3.shutdown().then(() => { secondResolved = true; });

  const stopEntered = await waitForCondition(() => typeof releaseBridgeStop === 'function', 1000);
  assert.equal(stopEntered, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(firstResolved, false, 'first shutdown() must wait for pending bridge.stop()');
  assert.equal(secondResolved, false, 'concurrent shutdown() must wait on shared single-flight promise');
  assert.equal(bridgeStopCalls, 1, 'bridge.stop() must only be invoked once');
  assert.equal(existsSync(rt3), true, 'runtime file should remain until bridge/controlServer cleanup completes');

  releaseBridgeStop();
  await Promise.all([p1, p2]);
  assert.equal(bridgeStopFinished, true);
  assert.equal(firstResolved, true);
  assert.equal(secondResolved, true);
  assert.equal(existsSync(rt3), false, 'runtime file must be unlinked before concurrent shutdown() resolves');

  // Regression (S3 #279): isManagedSidecarEntry matches direct dist/src entries and same-root wrapper only
  const fakeRootA = join(base, 'managed-root-a');
  const fakeRootB = join(base, 'managed-root-b');
  const distSelfA = join(fakeRootA, 'dist', 'sidecar.mjs');
  const srcSelfA = join(fakeRootA, 'src', 'sidecar', 'main.mjs');
  const wrapperA = join(fakeRootA, 'sidecars', 'dragon-bridge', 'main.mjs');
  const wrapperB = join(fakeRootB, 'sidecars', 'dragon-bridge', 'main.mjs');
  assert.equal(isManagedSidecarEntry(distSelfA, distSelfA), true);
  assert.equal(isManagedSidecarEntry(wrapperA, distSelfA), true);
  assert.equal(isManagedSidecarEntry(wrapperA, srcSelfA), true);
  assert.equal(isManagedSidecarEntry(wrapperB, distSelfA), false);
  assert.equal(isManagedSidecarEntry(wrapperB, srcSelfA), false);
  assert.equal(isManagedSidecarEntry(fileURLToPath(import.meta.url), srcSelfA), false);
  assert.equal(isManagedSidecarEntry('', distSelfA), false);

  // Real child-process regression: wrapper entry (<tmpRoot>/sidecars/dragon-bridge/main.mjs) importing
  // built <tmpRoot>/dist/sidecar.mjs must default exitOnSelfRestart=true, exit(0) despite a lingering
  // ref handle, persist restarted=true & needsManualRefresh=false, and clear runtime/*.json
  const builtSidecarPath = fileURLToPath(new URL('../dist/sidecar.mjs', import.meta.url));
  assert.equal(existsSync(builtSidecarPath), true, 'dist/sidecar.mjs must exist before running wrapped child test');
  const wrappedRoot = join(base, 'wrapped-plugin');
  const wrappedDataDir = join(base, 'wrapped-data');
  const wrappedFixturePath = join(base, 'wrapped-release.json');
  mkdirSync(join(wrappedRoot, 'dist'), { recursive: true });
  mkdirSync(join(wrappedRoot, 'sidecars', 'dragon-bridge'), { recursive: true });
  mkdirSync(wrappedDataDir, { recursive: true });
  seedInstalledPlugin(wrappedRoot, '0.4.1');
  copyFileSync(builtSidecarPath, join(wrappedRoot, 'dist', 'sidecar.mjs'));
  writeFileSync(
    wrappedFixturePath,
    JSON.stringify({
      repository: PLUGIN_REPOSITORY,
      targetVersion: '0.5.0',
      bundleName: release.bundleName,
      checksumName: release.checksumName,
      checksumText: release.checksumText,
      notes: release.notes,
      gzBase64: release.gzBytes.toString('base64'),
    }),
    'utf8',
  );
  const wrapperEntryPath = join(wrappedRoot, 'sidecars', 'dragon-bridge', 'main.mjs');
  writeFileSync(
    wrapperEntryPath,
    [
      "import { readFileSync } from 'node:fs';",
      "import { isManagedSidecarEntry, startSidecar } from '../../dist/sidecar.mjs';",
      '',
      'const lingeringRefHandle = setInterval(() => {}, 60_000);',
      'const fixture = JSON.parse(readFileSync(process.env.DR_TEST_FIXTURE, "utf8"));',
      'const gzBytes = Buffer.from(fixture.gzBase64, "base64");',
      'const tag = `v${fixture.targetVersion}`;',
      'const apiUrl = `https://api.github.com/repos/${fixture.repository}/releases/latest`;',
      'const downloadBase = `https://github.com/${fixture.repository}/releases/download/${tag}/`;',
      'const bundleUrl = downloadBase + fixture.bundleName;',
      'const checksumUrl = downloadBase + fixture.checksumName;',
      'function mkResp(status, body, url, headers = {}) {',
      '  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");',
      '  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));',
      '  return {',
      '    status, ok: status >= 200 && status < 300, url,',
      '    headers: { get: (n) => map.get(String(n).toLowerCase()) ?? null },',
      '    async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },',
      '    async text() { return buf.toString("utf8"); },',
      '    async json() { return JSON.parse(buf.toString("utf8")); },',
      '  };',
      '}',
      'const updaterFetchImpl = async (rawUrl) => {',
      '  const url = String(rawUrl);',
      '  if (url === apiUrl) {',
      '    return mkResp(200, {',
      '      tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-23T01:00:00Z", body: fixture.notes,',
      '      assets: [',
      '        { name: fixture.bundleName, state: "uploaded", browser_download_url: bundleUrl },',
      '        { name: fixture.checksumName, state: "uploaded", browser_download_url: checksumUrl },',
      '      ],',
      '    }, url, { "content-type": "application/json" });',
      '  }',
      '  if (url === checksumUrl) return mkResp(200, fixture.checksumText, url);',
      '  if (url === bundleUrl) return mkResp(200, gzBytes, url);',
      '  throw new Error(`Unexpected child offline fetch: ${url}`);',
      '};',
      'const handle = await startSidecar({',
      '  dataDir: process.env.DR_TEST_DATA_DIR,',
      '  pluginRoot: process.env.DR_TEST_PLUGIN_ROOT,',
      '  configDir: process.env.DR_TEST_CONFIG_DIR,',
      '  workspaceRoots: [process.env.DR_TEST_WORKSPACE],',
      '  version: "0.4.1",',
      '  registerSignals: false,',
      '  watchSettings: false,',
      '  enableCdp: false,',
      '  enableAutoUpdate: false,',
      '  updaterFetchImpl,',
      '  updaterIsBusyFn: async () => false,',
      '});',
      'process.stdout.write(`READY ${JSON.stringify({ port: handle.port, token: handle.token, managed: isManagedSidecarEntry(), hasRef: Boolean(lingeringRefHandle) })}\\n`);',
    ].join('\n'),
    'utf8',
  );

  const child = spawn(process.execPath, [wrapperEntryPath], {
    env: {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      DR_TEST_DATA_DIR: wrappedDataDir,
      DR_TEST_PLUGIN_ROOT: wrappedRoot,
      DR_TEST_CONFIG_DIR: configDir,
      DR_TEST_WORKSPACE: workspace,
      DR_TEST_FIXTURE: wrappedFixturePath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let childStdout = '';
  let childStderr = '';
  let childClosed = false;
  let resolveChildClose = null;
  const childClosePromise = new Promise((resolveClose) => {
    resolveChildClose = resolveClose;
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { childStdout += chunk; });
  child.stderr.on('data', (chunk) => { childStderr += chunk; });
  child.once('close', (code, signal) => {
    childClosed = true;
    resolveChildClose({ code, signal });
  });
  defer(async () => {
    if (!childClosed) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([childClosePromise, new Promise((r) => setTimeout(r, 1500))]);
    }
  });

  const gotReady = await waitForCondition(
    () => /^READY \{.*\}\r?\n/m.test(childStdout) || childClosed,
    5000,
  );
  assert.equal(gotReady, true, `wrapped sidecar child did not become ready: ${childStderr}`);
  const readyMatch = childStdout.match(/^READY (\{.*\})\r?\n/m);
  assert.ok(readyMatch, `missing READY banner from wrapped sidecar child: stdout=${childStdout} stderr=${childStderr}`);
  const readyInfo = JSON.parse(readyMatch[1]);
  assert.equal(readyInfo.managed, true, 'wrapper entry must resolve isManagedSidecarEntry() === true');
  assert.equal(readyInfo.hasRef, true);
  assert.equal(
    readdirSync(join(wrappedDataDir, 'runtime')).filter((n) => n.endsWith('.json')).length,
    1,
    'wrapper import must not double-start sidecar',
  );

  const wrappedApplyResp = await fetch(`http://127.0.0.1:${readyInfo.port}/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${readyInfo.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'panel.applyUpdate', params: { force: false } }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(wrappedApplyResp.status, 200);
  const wrappedApplyJson = await wrappedApplyResp.json();
  assert.equal(wrappedApplyJson.ok, true);
  assert.equal(wrappedApplyJson.result.applied, true);
  assert.equal(wrappedApplyJson.result.willSelfRestart, true);

  let exitTimeout = null;
  let exitResult;
  try {
    exitResult = await Promise.race([
      childClosePromise,
      new Promise((_, reject) => {
        exitTimeout = setTimeout(
          () => reject(new Error(`wrapped sidecar did not self-exit within 5s (stderr=${childStderr})`)),
          5000,
        );
      }),
    ]);
  } finally {
    if (exitTimeout) clearTimeout(exitTimeout);
  }
  assert.equal(exitResult.code, 0, `wrapped sidecar must exit with code 0 (stderr=${childStderr})`);
  assert.equal(exitResult.signal, null);

  const wrappedState = JSON.parse(readFileSync(join(wrappedDataDir, 'update-state.json'), 'utf8'));
  assert.equal(wrappedState.status, 'completed');
  assert.equal(wrappedState.currentVersion, '0.5.0');
  assert.equal(wrappedState.restarted, true);
  assert.equal(wrappedState.needsManualRefresh, false);
  assert.equal(JSON.parse(readFileSync(join(wrappedRoot, 'plugin.json'), 'utf8')).version, '0.5.0');
  assert.deepEqual(
    readdirSync(join(wrappedDataDir, 'runtime')).filter((n) => n.endsWith('.json')),
    [],
    'runtime/*.json must be cleared before wrapped sidecar exits',
  );
});

test('R3 cli_update_commands: catdragon update status/check/install/notes offline flow, upstream block and graceful sidecar stop', async t => {
  const { base, defer } = createUpdaterSandbox(t, 'dr-r3-cli-');
  const dataDir = join(base, 'data');
  const pluginRoot = join(base, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  seedInstalledPlugin(pluginRoot, '0.4.1');

  const release = createSyntheticReleaseFixture('0.5.0');
  const fetchCalls = [];
  const fetchImpl = createOfflineReleaseFetch(release, {
    calls: fetchCalls,
    targetVersion: '0.5.0',
    allowLoopback: true,
  });

  const invokeCli = async (args, extraOpts = {}) => {
    let out = '';
    const code = await runCatDragonCli(args, {
      dataDir,
      pluginRoot,
      fetchImpl,
      isBusyFn: async () => false,
      stdout: (chunk) => { out += chunk; },
      ...extraOpts,
    });
    return { code, raw: out, json: args.includes('--json') ? JSON.parse(out) : null };
  };

  // 1. Works in passive/disabled mode as a maintenance command
  saveSettings({ enabled: false }, { dataDir });
  const passiveStatus = await invokeCli(['update', '--json']);
  assert.equal(passiveStatus.code, 0);
  assert.equal(passiveStatus.json.ok, true);
  assert.equal(passiveStatus.json.action, 'status');
  assert.equal(passiveStatus.json.currentVersion, '0.4.1');
  assert.equal(passiveStatus.json.updateState.status, 'idle');

  saveSettings({ enabled: true }, { dataDir });

  // Plain text status formatting
  const textStatus = await invokeCli(['update', 'status']);
  assert.equal(textStatus.code, 0);
  assert.match(textStatus.raw, /\[catdragon update status\] ok=true exit=0/);

  // 2. Upstream repo block & invalid config return exit code 2 with zero fetch
  const blockedCheck = await invokeCli(['update', 'check', '--repo', 'jlxzl/TianGong', '--json']);
  assert.equal(blockedCheck.code, 2);
  assert.equal(blockedCheck.json.ok, false);
  assert.equal(blockedCheck.json.status, 'fork-source-blocked');
  assert.equal(fetchCalls.length, 0);

  const invalidRepoCheck = await invokeCli(['update', 'check', '--repo', 'bad-slug', '--json']);
  assert.equal(invalidRepoCheck.code, 2);
  assert.equal(invalidRepoCheck.json.ok, false);
  assert.equal(invalidRepoCheck.json.status, 'invalid-config');

  const unknownAction = await invokeCli(['update', 'bogus', '--json']);
  assert.equal(unknownAction.code, 2);
  assert.equal(unknownAction.json.ok, false);

  // 3. Online check against offline mock returns available (exit 0)
  const okCheck = await invokeCli(['update', 'check', '--force', '--json']);
  assert.equal(okCheck.code, 0);
  assert.equal(okCheck.json.ok, true);
  assert.equal(okCheck.json.status, 'available');
  assert.equal(okCheck.json.latestVersion, '0.5.0');
  assert.equal(okCheck.json.canInstall, true);

  // Rate-limited check returns exit code 1
  const rateLimitedFetch = createOfflineReleaseFetch(release, { apiStatus: 403, targetVersion: '0.5.0' });
  const rateLimited = await invokeCli(['update', 'check', '--force', '--json'], { fetchImpl: rateLimitedFetch });
  assert.equal(rateLimited.code, 1);
  assert.equal(rateLimited.json.ok, false);
  assert.equal(rateLimited.json.status, 'rate-limited');

  // 4. update notes reads local CHANGELOG
  const initialNotes = await invokeCli(['update', 'notes', '--limit', '5', '--json']);
  assert.equal(initialNotes.code, 0);
  assert.equal(initialNotes.json.ok, true);
  assert.equal(initialNotes.json.currentVersion, '0.4.1');
  assert.ok(initialNotes.json.entries.some((e) => e.version === '0.4.1'));

  // 5. update install blocks upstream repo with exit code 2
  const blockedInstall = await invokeCli(['update', 'install', '--repo', 'jlxzl/TianGong', '--json']);
  assert.equal(blockedInstall.code, 2);
  assert.equal(blockedInstall.json.ok, false);
  assert.equal(blockedInstall.json.applied, false);
  assert.equal(blockedInstall.json.status, 'fork-source-blocked');

  // 6. Real hot-update install to temp pluginRoot + graceful stop of local loopback Sidecar after lock release
  let sidecarStopReceived = false;
  let lockExistsDuringStop = true;
  const fakeToken = randomBytes(24).toString('hex');
  const controlServer = createControlServer({
    token: fakeToken,
    version: '0.4.1',
    onStopRequest: () => {
      sidecarStopReceived = true;
      lockExistsDuringStop = existsSync(join(dataDir, 'update.lock'));
      return controlServer.stop();
    },
  });
  const serverInfo = await controlServer.start(0);
  defer(() => controlServer.stop().catch(() => {}));

  let otherAlivePid = process.ppid;
  if (!Number.isInteger(otherAlivePid) || otherAlivePid <= 0 || otherAlivePid === process.pid || !isPidAlive(otherAlivePid)) {
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    otherAlivePid = sleeper.pid;
    defer(() => {
      try { sleeper.kill(); } catch { /* ignore */ }
    });
  }

  const runtimeDir = join(dataDir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    join(runtimeDir, `${otherAlivePid}-oldsidecar.json`),
    `${JSON.stringify({
      id: SIDECAR_ID,
      version: '0.4.1',
      pid: otherAlivePid,
      host: '127.0.0.1',
      port: serverInfo.port,
      token: fakeToken,
      startedAt: Date.now(),
    }, null, 2)}\n`,
    'utf8',
  );

  const installed = await invokeCli([
    'update', 'install',
    '--plugin-root', pluginRoot,
    '--data-dir', dataDir,
    '--json',
  ]);
  assert.equal(installed.code, 0);
  assert.equal(installed.json.ok, true);
  assert.equal(installed.json.applied, true);
  assert.equal(installed.json.status, 'completed');
  assert.equal(installed.json.currentVersion, '0.5.0');
  assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');
  assert.equal(existsSync(join(dataDir, 'update.lock')), false);
  const stopped = await waitForCondition(() => sidecarStopReceived, 2000);
  assert.equal(stopped, true, 'CLI update install should gracefully stop running dragon-rider-bridge sidecar');
  assert.equal(lockExistsDuringStop, false, 'update.lock must be released before stopping sidecar');

  // Verify notes after update reflects v0.5.0
  const postNotes = await invokeCli(['update', 'notes', '--limit', '5', '--json']);
  assert.equal(postNotes.code, 0);
  assert.equal(postNotes.json.currentVersion, '0.5.0');
  assert.equal(postNotes.json.pendingReleaseNotes?.toVersion, '0.5.0');
  assert.ok(postNotes.json.entries.some((e) => e.version === '0.5.0'));

  // 7. Active update.lock conflict returns exit code 4 (NEEDS_HUMAN)
  const lockPath = join(dataDir, 'update.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'lock-test', at: Date.now() }), 'utf8');
  try {
    const lockedRes = await invokeCli(['update', 'install', '--json']);
    assert.equal(lockedRes.code, 4);
    assert.equal(lockedRes.json.ok, false);
    assert.equal(lockedRes.json.applied, false);
  } finally {
    rmSync(lockPath, { force: true });
  }
});

function createGatewayPanelSandbox(t, prefix = 'dr-s4-gw-') {
  const { base, defer } = createUpdaterSandbox(t, prefix);
  const home = join(base, 'home');
  const dataDir = join(base, 'plugin-data');
  const adminDir = join(base, 'admin');
  const configDir = join(base, 'host-config');
  const workspace = join(base, 'ws');
  const legacyPath = join(home, '.antigravity', 'settings.json');
  const modernPath = join(home, '.gemini', 'config', 'config.json');
  const adminSettingsPath = join(adminDir, 'admin_settings.json');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(adminDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const writeJson = (filePath, doc) => {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, typeof doc === 'string' ? doc : `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  };

  const gatewayOptions = (extra = {}) => ({
    home,
    env: {},
    platform: 'linux',
    adminSettingsPath,
    hostVersion: '2.35.0',
    ...extra,
  });

  return {
    base,
    defer,
    home,
    dataDir,
    adminDir,
    configDir,
    workspace,
    legacyPath,
    modernPath,
    adminSettingsPath,
    writeJson,
    gatewayOptions,
  };
}

async function startGatewayLoopbackMock(defer, handler) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  defer(() => new Promise((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections?.();
  }));
  const addr = server.address();
  return {
    port: addr.port,
    listUrl: `http://127.0.0.1:${addr.port}/v1/models?format=antigravity`,
  };
}

test('S4 gateway_getState_and_redaction: exposes full sanitized gateway state without credentials and preserves dual routing', async t => {
  const sb = createGatewayPanelSandbox(t, 'dr-s4-getstate-');
  const secretKeyA = ['sk', '1234567890abcdefghijklmnop123456'].join('-');
  const secretKeyB = ['sk', '9876543210zyxwvutsrqponmlk987654'].join('-');
  const catalogStore = createGatewayCatalogStore();

  saveSettings({
    modules: {
      quotaGuard: {
        modelRouting: {
          roles: { l1Core: 'gemini-4-carbon-high', monitor: 'gemini-4-hydrogen-low' },
          workflowModel: 'gemini-4-neon-high',
        },
        gatewayRouting: {
          roles: { l1Core: 'Cloud/Core:High', codeReviewer: 'cloud/shared:max', monitor: 'cloud/unbound:low' },
          researchSubagentModel: 'cloud/default:none',
          workflowModel: '',
        },
      },
    },
  }, { dataDir: sb.dataDir, gateway: null });

  sb.writeJson(sb.modernPath, {
    gateway: {
      enabled: true,
      url: 'http://user:topsecret@127.0.0.1:9000/v1',
      apiKey: secretKeyA,
    },
    models: {
      defaultModelId: 'cloud/default:none',
      tiers: {
        pro: ['Cloud/Core:High'],
        flash: ['cloud/shared:max'],
        flashLite: ['cloud/shared:max'],
      },
    },
  });

  const nativeCatalog = [{ id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] }];
  let hostVer = '2.35.0';
  const panelRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore,
    getCatalog: async () => nativeCatalog,
    gatewayOptions: () => sb.gatewayOptions({
      hostVersion: hostVer,
      env: { AGY_LLM_GATEWAY_API_KEY: secretKeyB },
    }),
  });

  // 1. Confirmed gateway state exposes all 21 gateway fields, zero credentials, dual routing & pausedRoles
  const state = await panelRpc.dispatch('panel.getState', {});
  assert.equal(state.ok, true);
  assert.equal(state.gateway.mode, 'gateway');
  assert.equal(state.gateway.active, true);
  assert.equal(state.gateway.sourceStatus, 'confirmed');
  assert.equal(state.gateway.providerStatus, 'gateway_enabled');
  assert.equal(state.gateway.diagnostic, '');
  assert.equal(state.gateway.diagnosticCode, '');
  assert.match(state.gateway.configVersion, /^[a-f0-9]{16}$/);
  assert.equal(state.gateway.restartRecommended, false);
  assert.deepEqual(state.gateway.tiers, {
    pro: 'Cloud/Core:High',
    flash: 'cloud/shared:max',
    flash_lite: 'cloud/shared:max',
  });
  assert.equal(state.gateway.tierDetails.pro.valid, true);
  assert.equal(state.gateway.tierDetails.pro.modelId, 'Cloud/Core:High');
  assert.deepEqual(state.gateway.bound, ['Cloud/Core:High', 'cloud/shared:max']);
  assert.deepEqual(state.gateway.ambiguous, [{ modelId: 'cloud/shared:max', tiers: ['flash', 'flash_lite'] }]);
  assert.equal(state.gateway.desktopStatus, 'unknown');
  assert.equal(state.gateway.desktopIds, null);
  assert.ok(Array.isArray(state.gateway.models) && state.gateway.models.length >= 2);
  assert.deepEqual(state.gateway.effortLabels, GATEWAY_EFFORT_LABELS);
  assert.equal(state.gateway.stale, false);
  assert.equal(state.gateway.failed, false);
  assert.equal(state.gateway.fetchedAt, 0);
  assert.equal(state.gateway.defaultModelId, 'cloud/default:none');

  const pausedByRole = new Map(state.gateway.pausedRoles.map((item) => [item.role, item]));
  assert.equal(pausedByRole.has('l1Core'), false, 'uniquely bound l1Core must not be paused');
  assert.equal(pausedByRole.has('workflowModel'), false, 'explicit empty workflowModel must not be paused');
  assert.deepEqual(pausedByRole.get('codeReviewer'), {
    role: 'codeReviewer',
    modelId: 'cloud/shared:max',
    status: 'ambiguous',
    reason: 'ambiguous',
    tiers: ['flash', 'flash_lite'],
  });
  assert.deepEqual(pausedByRole.get('monitor'), {
    role: 'monitor',
    modelId: 'cloud/unbound:low',
    status: 'unbound',
    reason: 'unbound',
    tiers: [],
  });
  assert.deepEqual(pausedByRole.get('researchSubagentModel'), {
    role: 'researchSubagentModel',
    modelId: 'cloud/default:none',
    status: 'unbound',
    reason: 'unbound',
    tiers: [],
  });
  for (const unselectedRole of ['lightReviewer', 'visualReviewer', 'l2Worker', 'fixer']) {
    assert.deepEqual(pausedByRole.get(unselectedRole), {
      role: unselectedRole,
      modelId: '',
      status: 'unselected',
      reason: 'unselected',
      tiers: [],
    });
  }

  // Dual routing preserved in settings without overwriting native with derived tiers
  assert.equal(state.settings.modules.quotaGuard.modelRouting.gateway, true);
  assert.equal(state.settings.modules.quotaGuard.modelRouting.roles.l1Core, 'pro');
  assert.equal(state.settings.modules.quotaGuard.modelRouting.roles.codeReviewer, UNBOUND_GATEWAY);
  assert.equal(state.settings.modules.quotaGuard.modelRouting.workflowModel, '');
  assert.equal(state.settings.modules.quotaGuard.nativeRouting.roles.l1Core, 'gemini-4-carbon-high');
  assert.equal(state.settings.modules.quotaGuard.nativeRouting.workflowModel, 'gemini-4-neon-high');
  assert.equal(state.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Core:High');
  assert.equal(state.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');

  // Strict zero credential leakage in panel.getState payload
  const serialized = JSON.stringify(state);
  assert.equal(serialized.includes(secretKeyA), false);
  assert.equal(serialized.includes(secretKeyB), false);
  assert.equal(serialized.includes('apiKey'), false);
  assert.equal(serialized.includes('topsecret'), false);

  // 2. Unconfirmed dual-file conflict degrades cleanly to native mode with diagnosticCode
  hostVer = '';
  sb.writeJson(sb.legacyPath, { gateway: { enabled: true }, models: { tiers: { pro: ['cloud/other:high'] } } });
  const conflictState = await panelRpc.dispatch('panel.getState', {});
  assert.equal(conflictState.gateway.mode, 'native');
  assert.equal(conflictState.gateway.active, false);
  assert.equal(conflictState.gateway.sourceStatus, 'unconfirmed');
  assert.equal(conflictState.gateway.providerStatus, 'unconfirmed');
  assert.equal(conflictState.gateway.diagnosticCode, 'dual_file_conflict');
  assert.ok(conflictState.gateway.diagnostic.length > 0);
  assert.deepEqual(conflictState.gateway.pausedRoles, []);
  assert.match(conflictState.gateway.configVersion, /^[a-f0-9]{16}$/);
  assert.deepEqual(conflictState.modelCatalog, nativeCatalog);

  // 3. Disabled (native) state returns native catalog & untouched native + gateway settings
  hostVer = '2.35.0';
  sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
  const nativeState = await panelRpc.dispatch('panel.getState', {});
  assert.equal(nativeState.gateway.mode, 'native');
  assert.equal(nativeState.gateway.active, false);
  assert.equal(nativeState.gateway.sourceStatus, 'disabled');
  assert.equal(nativeState.gateway.providerStatus, 'none');
  assert.deepEqual(nativeState.gateway.pausedRoles, []);
  assert.equal(nativeState.settings.modules.quotaGuard.modelRouting.gateway, undefined);
  assert.equal(nativeState.settings.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
  assert.equal(nativeState.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Core:High');
  assert.equal(nativeState.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
  assert.deepEqual(nativeState.modelCatalog, nativeCatalog);
});

test('S4 gateway_refreshModelCatalog_and_nonblocking: distinguishes desktop missing vs failure, retains stale on CLI error, never blocks other RPCs', async t => {
  const sb = createGatewayPanelSandbox(t, 'dr-s4-refresh-');
  const catalogStore = createGatewayCatalogStore();

  let desktopMode = 'ok';
  const srv = await startGatewayLoopbackMock(sb.defer, (_req, res) => {
    if (desktopMode === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Desktop knows cloud/core:high, explicitly omits cloud/extra:low
      res.end(JSON.stringify({ list: [{ modelId: 'cloud/core:high' }] }));
    } else {
      res.writeHead(302, { Location: 'http://127.0.0.1:9999/redirect-fail' });
      res.end();
    }
  });

  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: {
      listSource: srv.listUrl,
      tiers: { pro: ['cloud/core:high'], flash: ['cloud/extra:low'] },
    },
  });

  let cliMode = 'slow_ok';
  let releaseSlowCli = null;
  const slowCliGate = new Promise((resolveGate) => { releaseSlowCli = resolveGate; });
  const execMagpie = async (args) => {
    if (cliMode === 'slow_ok') {
      await slowCliGate;
    }
    if (cliMode === 'fail') {
      throw new Error('magpie cli timeout');
    }
    if (args[0] === 'antigravity') return '  Antigravity  magpie/1.5.0  connected\n';
    return '  cloud/core  Core  low/high\n  cloud/extra  Extra  low\n';
  };

  const nativeModels = [{ id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'high'] }];
  const panelRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore,
    getCatalog: async () => nativeModels,
    gatewayOptions: () => sb.gatewayOptions({ execMagpie }),
  });

  // 1. Slow panel.refreshModelCatalog must NOT block concurrent panel.getState
  const refreshPromise = panelRpc.dispatch('panel.refreshModelCatalog', {});
  let refreshSettled = false;
  refreshPromise.then(() => { refreshSettled = true; }, () => { refreshSettled = true; });
  const concurrentState = await panelRpc.dispatch('panel.getState', {});
  assert.equal(concurrentState.ok, true);
  assert.equal(refreshSettled, false, 'panel.getState must resolve while panel.refreshModelCatalog is still in-flight');

  releaseSlowCli();
  const resOk = await refreshPromise;
  assert.equal(resOk.ok, true);
  assert.equal(resOk.mode, 'gateway');
  assert.match(resOk.configVersion, /^[a-f0-9]{16}$/);
  assert.ok(resOk.fetchedAt > 0);
  assert.equal(resOk.gateway.providerStatus, 'magpie_confirmed');
  assert.equal(resOk.gateway.desktopStatus, 'known');
  assert.deepEqual(resOk.gateway.desktopIds, ['cloud/core:high']);
  assert.equal(resOk.gateway.desktopIds.includes('cloud/extra:low'), false, 'desktop missing item stays distinguishable');
  assert.deepEqual(resOk.catalog.models.map((m) => m.id), ['cloud/core', 'cloud/extra']);
  assert.equal(resOk.gateway.stale, false);
  assert.equal(resOk.gateway.failed, false);

  // 2. CLI failure under SAME configVersion retains previous models & desktopIds with stale=true, failed=true
  cliMode = 'fail';
  const resStale = await panelRpc.dispatch('panel.refreshModelCatalog', { force: true });
  assert.equal(resStale.ok, true);
  assert.equal(resStale.mode, 'gateway');
  assert.equal(resStale.configVersion, resOk.configVersion);
  assert.equal(resStale.gateway.stale, true);
  assert.equal(resStale.gateway.failed, true);
  assert.equal(resStale.gateway.providerStatus, 'magpie_confirmed');
  assert.deepEqual(resStale.gateway.models.map((m) => m.id), ['cloud/core', 'cloud/extra']);
  assert.equal(resStale.gateway.desktopStatus, 'known');
  assert.deepEqual(resStale.gateway.desktopIds, ['cloud/core:high']);
  assert.equal(resStale.fetchedAt, resOk.fetchedAt);

  // 3. Desktop read failure (redirect) yields desktopStatus='unknown', desktopIds=null (distinct from known missing!)
  cliMode = 'ok';
  desktopMode = 'redirect';
  const resDesktopFail = await panelRpc.dispatch('panel.refreshModelCatalog', { force: true });
  assert.equal(resDesktopFail.ok, true);
  assert.equal(resDesktopFail.gateway.providerStatus, 'magpie_confirmed');
  assert.equal(resDesktopFail.gateway.desktopStatus, 'unknown');
  assert.equal(resDesktopFail.gateway.desktopIds, null);
  assert.equal(resDesktopFail.gateway.stale, false);
  assert.equal(resDesktopFail.gateway.failed, false);

  // 4. CLI failure under NEW configVersion does NOT reuse stale V1 catalog
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: { listSource: srv.listUrl, tiers: { pro: ['cloud/v2:max'] } },
  });
  cliMode = 'fail';
  const resV2Fail = await panelRpc.dispatch('panel.refreshModelCatalog', { force: true });
  assert.equal(resV2Fail.ok, true);
  assert.notEqual(resV2Fail.configVersion, resOk.configVersion);
  assert.equal(resV2Fail.gateway.stale, false);
  assert.equal(resV2Fail.gateway.failed, true);
  assert.equal(resV2Fail.gateway.providerStatus, 'gateway_enabled');
  assert.deepEqual(resV2Fail.gateway.models.map((m) => m.id), ['cloud/v2']);
  assert.equal(resV2Fail.fetchedAt, 0);

  // 5. Native mode refresh safely refreshes host catalog
  sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
  const resNative = await panelRpc.dispatch('panel.refreshModelCatalog', {});
  assert.equal(resNative.ok, true);
  assert.equal(resNative.mode, 'native');
  assert.equal(resNative.gateway.active, false);
  assert.equal(resNative.catalog.mode, 'native');
  assert.equal(resNative.catalog.source, 'host');
  assert.deepEqual(resNative.catalog.models, nativeModels);
  assert.ok(resNative.fetchedAt > 0);

  // 6. Native empty catalog falls back to source: 'builtin' with fetchedAt: 0
  const emptyNativeRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore: createGatewayCatalogStore(),
    getCatalog: async () => [],
    gatewayOptions: () => sb.gatewayOptions(),
  });
  const resBuiltin = await emptyNativeRpc.dispatch('panel.refreshModelCatalog', {});
  assert.equal(resBuiltin.ok, true);
  assert.equal(resBuiltin.mode, 'native');
  assert.equal(resBuiltin.catalog.source, 'builtin');
  assert.ok(resBuiltin.catalog.models.length > 0);
  assert.deepEqual(resBuiltin.modelCatalog, []);
  assert.equal(resBuiltin.fetchedAt, 0);

  // 7. Mid-refresh V1 -> V2 switch preserves concurrent deduplication (force: false coalesces with in-flight V2)
  const dedupStore = createGatewayCatalogStore();
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: { listSource: srv.listUrl, tiers: { pro: ['cloud/dedup-v1:high'] } },
  });
  let releaseV1 = null;
  const v1Gate = new Promise((r) => { releaseV1 = r; });
  let releaseV2 = null;
  const v2Gate = new Promise((r) => { releaseV2 = r; });
  let v1Entered = false;
  let v2Entered = false;
  let v2AntigravityCalls = 0;
  let phase = 'v1';
  const dedupRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore: dedupStore,
    gatewayOptions: () => sb.gatewayOptions({
      execMagpie: async (args) => {
        if (phase === 'v1') {
          if (args[0] === 'antigravity') v1Entered = true;
          await v1Gate;
          return args[0] === 'antigravity' ? 'Antigravity magpie/1.5.0\n' : '  cloud/dedup-v1  V1  high\n';
        }
        if (args[0] === 'antigravity') {
          v2AntigravityCalls += 1;
          v2Entered = true;
        }
        await v2Gate;
        return args[0] === 'antigravity' ? 'Antigravity magpie/1.6.0\n' : '  cloud/dedup-v2  V2  max\n';
      },
    }),
  });
  const reqA = dedupRpc.dispatch('panel.refreshModelCatalog', { force: false });
  assert.equal(await waitForCondition(() => v1Entered, 1500), true);
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: { listSource: srv.listUrl, tiers: { pro: ['cloud/dedup-v2:max'] } },
  });
  phase = 'v2';
  const reqB = dedupRpc.dispatch('panel.refreshModelCatalog', { force: false });
  assert.equal(await waitForCondition(() => v2Entered, 1500), true);
  releaseV1();
  await new Promise((r) => setTimeout(r, 40));
  releaseV2();
  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.equal(v2AntigravityCalls, 1, 'secondary V1->V2 refresh with force=false must coalesce with in-flight V2 refresh');
  assert.equal(resA.configVersion, resB.configVersion);
  assert.deepEqual(resA.catalog.models.map((m) => m.id), ['cloud/dedup-v2']);
  assert.deepEqual(resB.catalog.models.map((m) => m.id), ['cloud/dedup-v2']);

  // 8. Mid-refresh gateway -> native switch refreshes native host catalog cleanly
  desktopMode = 'ok';
  let releaseGwToNative = null;
  const gwToNativeGate = new Promise((r) => { releaseGwToNative = r; });
  let gwToNativeEntered = false;
  let nativeCallsAfterSwitch = 0;
  const switchRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore: createGatewayCatalogStore(),
    getCatalog: async () => {
      nativeCallsAfterSwitch += 1;
      return nativeModels;
    },
    gatewayOptions: () => sb.gatewayOptions({
      execMagpie: async (args) => {
        if (args[0] === 'antigravity') gwToNativeEntered = true;
        await gwToNativeGate;
        return args[0] === 'antigravity' ? 'Antigravity magpie/1.6.0\n' : '  cloud/dedup-v2  V2  max\n';
      },
    }),
  });
  const gwToNativeReq = switchRpc.dispatch('panel.refreshModelCatalog', {});
  assert.equal(await waitForCondition(() => gwToNativeEntered, 1500), true);
  sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
  releaseGwToNative();
  const gwToNativeRes = await gwToNativeReq;
  assert.equal(gwToNativeRes.ok, true);
  assert.equal(gwToNativeRes.mode, 'native');
  assert.equal(gwToNativeRes.gateway.active, false);
  assert.equal(nativeCallsAfterSwitch, 1);
  assert.equal(gwToNativeRes.catalog.source, 'host');
  assert.deepEqual(gwToNativeRes.catalog.models, nativeModels);

  // 9. Mid-refresh native -> gateway switch runs gateway catalog refresh cleanly
  let releaseNativeToGw = null;
  const nativeToGwGate = new Promise((r) => { releaseNativeToGw = r; });
  let nativeEntered = false;
  const switchBackRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore: createGatewayCatalogStore(),
    getCatalog: async () => {
      nativeEntered = true;
      await nativeToGwGate;
      return nativeModels;
    },
    gatewayOptions: () => sb.gatewayOptions({
      execMagpie: async (args) => (
        args[0] === 'antigravity'
          ? 'Antigravity magpie/1.7.0\n'
          : '  cloud/back-gw  BackGW  high\n'
      ),
    }),
  });
  const nativeToGwReq = switchBackRpc.dispatch('panel.refreshModelCatalog', {});
  assert.equal(await waitForCondition(() => nativeEntered, 1500), true);
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: { listSource: srv.listUrl, tiers: { pro: ['cloud/back-gw:high'] } },
  });
  releaseNativeToGw();
  const nativeToGwRes = await nativeToGwReq;
  assert.equal(nativeToGwRes.ok, true);
  assert.equal(nativeToGwRes.mode, 'gateway');
  assert.equal(nativeToGwRes.gateway.active, true);
  assert.equal(nativeToGwRes.gateway.providerStatus, 'magpie_confirmed');
  assert.deepEqual(nativeToGwRes.catalog.models.map((m) => m.id), ['cloud/back-gw']);
});

test('S4 gateway_saveSettings_validation_optimistic_lock_and_roundtrip: enforces mode/version checks, allows unbound IDs with pausedRoles, blocks invalid inputs', async t => {
  const sb = createGatewayPanelSandbox(t, 'dr-s4-save-');
  const catalogStore = createGatewayCatalogStore();
  const nativeCatalog = [
    { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ];

  // Seed custom native routing while gateway is disabled
  sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
  const panelRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore,
    getCatalog: async () => nativeCatalog,
    gatewayOptions: () => sb.gatewayOptions(),
  });

  const initNativeState = await panelRpc.dispatch('panel.getState', {});
  const savedNative = await panelRpc.dispatch('panel.saveSettings', {
    expectedMode: 'native',
    expectedConfigVersion: initNativeState.gateway.configVersion,
    patch: {
      modules: {
        quotaGuard: {
          modelRouting: {
            roles: { l1Core: 'gemini-4-carbon-high', monitor: 'gemini-4-hydrogen-low' },
            workflowModel: 'gemini-4-neon-high',
          },
        },
      },
    },
  });
  assert.equal(savedNative.ok, true);
  assert.equal(savedNative.mode, 'native');

  // Enable gateway with pro bound and flash/flashLite ambiguous
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: {
      tiers: {
        pro: ['Cloud/Core:High'],
        flash: ['cloud/shared:low'],
        flashLite: ['cloud/shared:low'],
      },
    },
  });
  const gwState1 = await panelRpc.dispatch('panel.getState', {});
  assert.equal(gwState1.gateway.mode, 'gateway');

  // 1. Save valid unbound + ambiguous + bound full IDs and explicit empty workflowModel: ''
  const savedGw = await panelRpc.dispatch('panel.saveSettings', {
    expectedMode: 'gateway',
    expectedConfigVersion: gwState1.gateway.configVersion,
    patch: {
      modules: {
        quotaGuard: {
          gatewayRouting: {
            roles: {
              l1Core: 'cloud/fast:max',
              codeReviewer: 'cloud/shared:low',
              monitor: 'Cloud/Core:High',
            },
            researchSubagentModel: 'cloud/fast:none',
            workflowModel: '',
          },
          modelRouting: {
            enforceMonitorModel: false,
          },
        },
      },
    },
  });
  assert.equal(savedGw.ok, true);
  assert.equal(savedGw.mode, 'gateway');
  assert.equal(savedGw.configVersion, gwState1.gateway.configVersion);
  assert.equal(savedGw.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/fast:max');
  assert.equal(savedGw.settings.modules.quotaGuard.gatewayRouting.roles.codeReviewer, 'cloud/shared:low');
  assert.equal(savedGw.settings.modules.quotaGuard.gatewayRouting.roles.monitor, 'Cloud/Core:High');
  assert.equal(savedGw.settings.modules.quotaGuard.gatewayRouting.researchSubagentModel, 'cloud/fast:none');
  assert.equal(savedGw.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
  assert.equal(savedGw.settings.modules.quotaGuard.modelRouting.workflowModel, '');
  assert.equal(savedGw.settings.modules.quotaGuard.modelRouting.enforceMonitorModel, false);

  const pausedMap = new Map(savedGw.gateway.pausedRoles.map((r) => [r.role, r]));
  assert.deepEqual(pausedMap.get('l1Core'), {
    role: 'l1Core',
    modelId: 'cloud/fast:max',
    status: 'unbound',
    reason: 'unbound',
    tiers: [],
  });
  assert.deepEqual(pausedMap.get('codeReviewer'), {
    role: 'codeReviewer',
    modelId: 'cloud/shared:low',
    status: 'ambiguous',
    reason: 'ambiguous',
    tiers: ['flash', 'flash_lite'],
  });
  assert.deepEqual(pausedMap.get('researchSubagentModel'), {
    role: 'researchSubagentModel',
    modelId: 'cloud/fast:none',
    status: 'unbound',
    reason: 'unbound',
    tiers: [],
  });
  assert.equal(pausedMap.has('monitor'), false);
  assert.equal(pausedMap.has('workflowModel'), false);

  // Verify raw disk JSON has zero derived tiers and untouched native modelRouting
  const settingsFile = getSettingsPath(sb.dataDir);
  const diskAfterGwSave = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal(diskAfterGwSave.modules.quotaGuard.modelRouting.gateway, undefined);
  assert.equal(diskAfterGwSave.modules.quotaGuard.nativeRouting, undefined);
  assert.equal(diskAfterGwSave.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
  assert.equal(diskAfterGwSave.modules.quotaGuard.modelRouting.workflowModel, 'gemini-4-neon-high');
  assert.equal(diskAfterGwSave.modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/fast:max');
  assert.equal(diskAfterGwSave.modules.quotaGuard.gatewayRouting.workflowModel, '');

  // 2. Reject invalid gateway IDs, display names, credentials, derived tier writeback & conflicting dual routing
  const diskSnapshot1 = readFileSync(settingsFile, 'utf8');
  const invalidPatches = [
    { gatewayRouting: { roles: { l1Core: 'Cloud Fast (Max)' } } },
    { gatewayRouting: { roles: { l1Core: 'pro' } } },
    { gatewayRouting: { roles: { l1Core: 'gemini-4-neon-xhigh' } } },
    { gatewayRouting: { roles: { l1Core: `cloud/${['sk', '1234567890abcdefghijklmnop'].join('-')}` } } },
    { gatewayRouting: { roles: { l1Core: 'https://evil.example/v1/model' } } },
    { gatewayRouting: { roles: { unknownRole: 'cloud/fast:max' } } },
    { gatewayRouting: { forgedTiers: { pro: 'cloud/fast:max' } } },
    { gatewayRouting: { researchSubagentModel: `Bearer ${['sk', '1234567890abcdefghijklmnop'].join('-')}` } },
    { gatewayRouting: { workflowModel: 'Cloud Workflow (High)' } },
    { modelRouting: { roles: { l1Core: 'pro' } } },
    { modelRouting: { roles: { l1Core: UNBOUND_GATEWAY } } },
    { modelRouting: { roles: { l1Core: 'cloud/fast:max' } } },
    {
      gatewayRouting: { roles: { l1Core: 'cloud/a:high' } },
      modules: { quotaGuard: { gatewayRouting: { roles: { l1Core: 'cloud/b:high' } } } },
    },
    {
      modelRouting: { enforceMonitorModel: true },
      modules: { quotaGuard: { modelRouting: { enforceMonitorModel: false } } },
    },
    {
      modules: {
        quotaGuard: {
          gatewayRouting: { roles: { l1Core: 'cloud/a:high' } },
          modelRouting: { gateway: true, roles: { l1Core: 'cloud/b:high' } },
        },
      },
    },
  ];
  for (const badPatch of invalidPatches) {
    await assert.rejects(
      panelRpc.dispatch('panel.saveSettings', {
        expectedMode: 'gateway',
        expectedConfigVersion: gwState1.gateway.configVersion,
        patch: badPatch,
      }),
      { code: 'INVALID_PARAMS' },
      `must reject invalid patch: ${JSON.stringify(badPatch)}`,
    );
  }
  assert.equal(readFileSync(settingsFile, 'utf8'), diskSnapshot1, 'invalid saves must leave disk unchanged');

  // 3. Optimistic lock: expectedMode & expectedConfigVersion mismatches reject (409) without touching disk
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: 'native',
      patch: { modules: { catRideDragon: { maxRounds: 9 } } },
    }),
    (err) => err?.code === 'GATEWAY_MODE_MISMATCH' && err?.status === 409,
  );
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      patch: { expectedMode: 'native', modules: { catRideDragon: { maxRounds: 9 } } },
    }),
    (err) => err?.code === 'GATEWAY_MODE_MISMATCH' && err?.status === 409,
  );
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: 'gateway',
      expectedConfigVersion: '0000000000000000',
      patch: { modules: { catRideDragon: { maxRounds: 9 } } },
    }),
    (err) => err?.code === 'GATEWAY_CONFIG_STALE' && err?.status === 409,
  );
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      patch: {
        expectedMode: 'gateway',
        expectedConfigVersion: '0000000000000000',
        modules: { catRideDragon: { maxRounds: 9 } },
      },
    }),
    (err) => err?.code === 'GATEWAY_CONFIG_STALE' && err?.status === 409,
  );
  // Regression (#32/#34): outer empty string / null placeholder must NEVER swallow inner optimistic lock metadata
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: '',
      patch: { expectedMode: 'native', modules: { catRideDragon: { maxRounds: 9 } } },
    }),
    (err) => err?.code === 'GATEWAY_MODE_MISMATCH' && err?.status === 409,
  );
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: null,
      patch: { expectedMode: 'native', modules: { catRideDragon: { maxRounds: 9 } } },
    }),
    (err) => err?.code === 'GATEWAY_MODE_MISMATCH' && err?.status === 409,
  );
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedConfigVersion: null,
      patch: { expectedConfigVersion: '0000000000000000', modules: { catRideDragon: { maxRounds: 9 } } },
    }),
    (err) => err?.code === 'GATEWAY_CONFIG_STALE' && err?.status === 409,
  );
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedConfigVersion: '',
      patch: { expectedConfigVersion: '0000000000000000', modules: { catRideDragon: { maxRounds: 9 } } },
    }),
    (err) => err?.code === 'GATEWAY_CONFIG_STALE' && err?.status === 409,
  );
  assert.equal(readFileSync(settingsFile, 'utf8'), diskSnapshot1);

  // Changing host gateway tier on disk invalidates previous expectedConfigVersion
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: { tiers: { pro: ['Cloud/CoreV2:High'] } },
  });
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: 'gateway',
      expectedConfigVersion: gwState1.gateway.configVersion,
      patch: { gatewayRouting: { roles: { l1Core: 'Cloud/CoreV2:High' } } },
    }),
    (err) => err?.code === 'GATEWAY_CONFIG_STALE' && err?.status === 409,
  );
  assert.equal(readFileSync(settingsFile, 'utf8'), diskSnapshot1);

  // 4. Repeated gateway roundtrip saves keep native routing untouched & workflowModel: ''
  for (let i = 0; i < 3; i += 1) {
    const cur = await panelRpc.dispatch('panel.getState', {});
    const round = await panelRpc.dispatch('panel.saveSettings', {
      expectedMode: cur.gateway.mode,
      expectedConfigVersion: cur.gateway.configVersion,
      settings: cur.settings,
    });
    assert.equal(round.ok, true);
    assert.equal(round.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
    assert.equal(round.settings.modules.quotaGuard.modelRouting.workflowModel, '');
  }
  const diskAfterRoundtrips = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal(diskAfterRoundtrips.modules.quotaGuard.modelRouting.gateway, undefined);
  assert.equal(diskAfterRoundtrips.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
  assert.equal(diskAfterRoundtrips.modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/fast:max');
  assert.equal(diskAfterRoundtrips.modules.quotaGuard.gatewayRouting.workflowModel, '');

  // 5. Switch back to native: expectedMode='gateway' rejected, strict native checkRouting enforced, workflowModel: '' kept
  sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
  const diskBeforeNative = readFileSync(settingsFile, 'utf8');
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: 'gateway',
      patch: { gatewayRouting: { roles: { l1Core: 'Cloud/CoreV2:High' } } },
    }),
    (err) => err?.code === 'GATEWAY_MODE_MISMATCH' && err?.status === 409,
  );
  assert.equal(readFileSync(settingsFile, 'utf8'), diskBeforeNative);

  const nativeState2 = await panelRpc.dispatch('panel.getState', {});
  assert.equal(nativeState2.gateway.mode, 'native');
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: 'native',
      expectedConfigVersion: nativeState2.gateway.configVersion,
      patch: { modelRouting: { roles: { l1Core: 'gemini-4-carbon-xhigh' } } },
    }),
    { code: 'INVALID_PARAMS' },
  );
  await assert.rejects(
    panelRpc.dispatch('panel.saveSettings', {
      expectedMode: 'native',
      expectedConfigVersion: nativeState2.gateway.configVersion,
      patch: { modelRouting: { gateway: true, roles: { l1Core: 'pro' } } },
    }),
    { code: 'INVALID_PARAMS' },
  );
  const nativeSavedEmptyWf = await panelRpc.dispatch('panel.saveSettings', {
    expectedMode: 'native',
    expectedConfigVersion: nativeState2.gateway.configVersion,
    patch: { modelRouting: { workflowModel: '' } },
  });
  assert.equal(nativeSavedEmptyWf.ok, true);
  assert.equal(nativeSavedEmptyWf.settings.modules.quotaGuard.modelRouting.workflowModel, '');
  assert.equal(nativeSavedEmptyWf.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/fast:max');
  assert.equal(nativeSavedEmptyWf.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
});

test('S4 gateway_importSettings_forged_binding_ignored_and_reset: strips forged gateway bindings and preserves dual isolation', async t => {
  const sb = createGatewayPanelSandbox(t, 'dr-s4-import-');
  const catalogStore = createGatewayCatalogStore();
  sb.writeJson(sb.modernPath, { gateway: { enabled: false } });

  const panelRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore,
    gatewayOptions: () => sb.gatewayOptions(),
  });

  const forgedPayload = {
    enabled: true,
    modules: {
      quotaGuard: {
        nativeRouting: {
          roles: { l1Core: 'gemini-4-carbon-high' },
          workflowModel: '',
        },
        modelRouting: {
          gateway: true,
          gatewayConfigVersion: 'aaaaaaaaaaaaaaaa',
          roles: { l1Core: 'pro', monitor: 'flash' },
          researchSubagentModel: 'flash_lite',
          workflowModel: UNBOUND_GATEWAY,
        },
        gatewayState: {
          sourceStatus: 'confirmed',
          enabled: true,
          tiers: { pro: 'evil/hijack:max' },
        },
        gatewayRouting: {
          roles: {
            l1Core: 'Cloud/Core:High',
            monitor: 'pro',
            fixer: `cloud/${['sk', '1234567890abcdefghijklmnop'].join('-')}`,
          },
          researchSubagentModel: 'cloud/fast:none',
          workflowModel: '',
        },
      },
    },
  };

  const imported = await panelRpc.dispatch('panel.importSettings', {
    confirmOverwrite: true,
    settings: forgedPayload,
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.mode, 'native');
  assert.equal(imported.gateway.active, false);
  assert.equal(imported.settings.modules.quotaGuard.modelRouting.gateway, undefined);
  assert.equal(imported.settings.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
  assert.equal(imported.settings.modules.quotaGuard.modelRouting.workflowModel, '');
  assert.equal(imported.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Core:High');
  assert.equal(imported.settings.modules.quotaGuard.gatewayRouting.roles.monitor, '');
  assert.equal(imported.settings.modules.quotaGuard.gatewayRouting.roles.fixer, '');
  assert.equal(imported.settings.modules.quotaGuard.gatewayRouting.researchSubagentModel, 'cloud/fast:none');
  assert.equal(imported.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
  assert.equal(gatewayForRoles(imported.settings.modules.quotaGuard.modelRouting.roles), undefined);

  const rawDisk = readFileSync(getSettingsPath(sb.dataDir), 'utf8');
  assert.equal(rawDisk.includes('gatewayState'), false);
  assert.equal(rawDisk.includes('evil/hijack:max'), false);
  assert.equal(rawDisk.includes('sk-1234567890'), false);
  assert.equal(rawDisk.includes('"gateway": true'), false);

  const resetRes = await panelRpc.dispatch('panel.resetSettings', {});
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.settings.modules.quotaGuard.modelRouting.workflowModel, '');
  assert.equal(resetRes.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
  assert.equal(resetRes.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, '');

  // Active gateway mode import must also ignore forged gatewayState/derived tiers and bind ONLY to real host config
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: { tiers: { pro: ['Cloud/RealHost:High'] } },
  });
  const forgedActiveImport = {
    enabled: true,
    modules: {
      quotaGuard: {
        nativeRouting: {
          roles: { l1Core: 'gemini-4-carbon-high' },
          workflowModel: '',
        },
        modelRouting: {
          gateway: true,
          gatewayConfigVersion: 'bbbbbbbbbbbbbbbb',
          roles: { l1Core: 'flash', monitor: 'pro' },
          researchSubagentModel: 'flash_lite',
          workflowModel: UNBOUND_GATEWAY,
        },
        gatewayState: {
          sourceStatus: 'confirmed',
          enabled: true,
          tiers: { pro: 'evil/hijack:max', flash: 'Cloud/RealHost:High' },
        },
        gatewayRouting: {
          roles: {
            l1Core: 'Cloud/RealHost:High',
            monitor: 'pro',
            fixer: `cloud/${['sk', '1234567890abcdefghijklmnop'].join('-')}`,
          },
          researchSubagentModel: 'cloud/unbound:none',
          workflowModel: '',
        },
      },
    },
  };
  const importedActive = await panelRpc.dispatch('panel.importSettings', {
    confirmOverwrite: true,
    settings: forgedActiveImport,
  });
  assert.equal(importedActive.ok, true);
  assert.equal(importedActive.mode, 'gateway');
  assert.equal(importedActive.gateway.active, true);
  assert.equal(importedActive.gateway.tiers.pro, 'Cloud/RealHost:High');
  assert.equal(importedActive.settings.modules.quotaGuard.modelRouting.roles.l1Core, 'pro');
  assert.equal(importedActive.settings.modules.quotaGuard.modelRouting.roles.monitor, UNBOUND_GATEWAY);
  assert.equal(importedActive.settings.modules.quotaGuard.modelRouting.workflowModel, '');
  assert.equal(importedActive.settings.modules.quotaGuard.nativeRouting.roles.l1Core, 'gemini-4-carbon-high');
  assert.equal(importedActive.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/RealHost:High');
  assert.equal(importedActive.settings.modules.quotaGuard.gatewayRouting.roles.monitor, '');
  assert.equal(importedActive.settings.modules.quotaGuard.gatewayRouting.roles.fixer, '');
  assert.equal(importedActive.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
  const trustedAfterImport = gatewayForRoles(importedActive.settings.modules.quotaGuard.modelRouting.roles);
  assert.equal(trustedAfterImport?.tiers?.pro, 'Cloud/RealHost:High');
  const rawDiskActive = readFileSync(getSettingsPath(sb.dataDir), 'utf8');
  assert.equal(rawDiskActive.includes('gatewayState'), false);
  assert.equal(rawDiskActive.includes('evil/hijack:max'), false);
  assert.equal(rawDiskActive.includes('sk-1234567890'), false);
  assert.equal(rawDiskActive.includes('"gateway": true'), false);
  assert.equal(JSON.parse(rawDiskActive).modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
});

test('S4 gateway_exportDiagnostics_allowlist_and_zero_leak: projects S1 swarmFields and redacted gateway summary with 0600 file mode', async t => {
  const sb = createGatewayPanelSandbox(t, 'dr-s4-diag-');
  const catalogStore = createGatewayCatalogStore();
  const secretKeyA = ['sk', '1234567890abcdefghijklmnop123456'].join('-');
  const secretKeyB = ['sk', '9876543210zyxwvutsrqponmlk987654'].join('-');
  const hostSecret = 'HOST_CONFIG_SECRET_999';

  sb.writeJson(sb.modernPath, {
    gateway: {
      enabled: true,
      url: 'http://user:pw@127.0.0.1:9123/secret-endpoint',
      apiKey: secretKeyA,
    },
    hostExtraSecret: hostSecret,
    models: {
      listSource: 'http://127.0.0.1:9123/v1/models?format=antigravity',
      tiers: {
        pro: ['Cloud/Core:High'],
        flash: ['cloud/fast:low', 'cloud/extra:low'],
      },
    },
  });

  const gwOpts = sb.gatewayOptions({ env: { AGY_LLM_GATEWAY_API_KEY: secretKeyB } });
  const liveGw = readGateway(gwOpts);

  saveSettings({
    modules: {
      quotaGuard: {
        gatewayRouting: {
          roles: { l1Core: 'Cloud/Core:High', monitor: 'cloud/unbound:max' },
          workflowModel: '',
        },
      },
    },
  }, { dataDir: sb.dataDir, gatewayOptions: gwOpts });

  appendEvent({
    event: 'SwarmReceipt',
    rule: 'gateway_receipt',
    action: 'verified',
    conversationId: 'raw-conv-secret-uuid-1234',
    target: 'SECRET_REQUEST_BODY_PAYLOAD',
    reason: 'SECRET_USER_PROMPT_BODY',
    trace: '0123456789abcdef',
    role: 'l1Core',
    requestedModel: 'inherit',
    routedModel: 'pro',
    actualModel: 'pro',
    mode: 'gateway',
    tier: 'inherit',
    finalTier: 'pro',
    callerModel: 'Cloud/Core:High',
    roleSelection: 'Cloud/Core:High',
    expectedModel: 'Cloud/Core:High',
    observedModel: 'Cloud/Core:High',
    receiptStatus: 'verified',
    gatewayConfigVersion: liveGw.configVersion,
  }, { dataDir: sb.dataDir });

  appendEvent({
    event: 'SwarmRoute',
    rule: 'gateway_route',
    action: 'deny',
    conversationId: 'raw-conv-secret-uuid-5678',
    callerModel: `Bearer ${secretKeyA}`,
    observedModel: 'https://evil.example/secret-path',
    expectedModel: 'C:\\Users\\alice\\secret.txt',
    mode: 'gateway',
    receiptStatus: 'unverifiable',
    unverifiableReason: 'tier_unbound',
  }, { dataDir: sb.dataDir });

  const panelRpc = createDragonPanelRpc({
    dataDir: sb.dataDir,
    catalogStore,
    gatewayOptions: gwOpts,
  });

  const diagRes = await panelRpc.dispatch('panel.exportDiagnostics', {});
  assert.equal(diagRes.ok, true);
  const diskRaw = readFileSync(diagRes.filePath, 'utf8');
  assert.deepEqual(JSON.parse(diskRaw), diagRes.diagnostics);

  const gwDiag = diagRes.diagnostics.gateway;
  assert.equal(gwDiag.mode, 'gateway');
  assert.equal(gwDiag.active, true);
  assert.equal(gwDiag.sourceStatus, 'confirmed');
  assert.equal(gwDiag.providerStatus, 'gateway_enabled');
  assert.equal(gwDiag.configVersion, liveGw.configVersion);
  assert.equal(gwDiag.diagnosticCode, '');
  assert.deepEqual(gwDiag.tiers.pro, {
    bound: true,
    modelId: 'Cloud/Core:High',
    reason: '',
    source: 'user',
  });
  assert.deepEqual(gwDiag.tiers.flash, {
    bound: false,
    modelId: '',
    reason: 'multiple_elements',
    source: 'user',
  });
  assert.ok(gwDiag.pausedRoles.some((p) => p.role === 'monitor' && p.reason === 'unbound'));

  const receiptEv = diagRes.diagnostics.recentEvents.find((e) => e.event === 'SwarmReceipt');
  assert.equal(receiptEv.mode, 'gateway');
  assert.equal(receiptEv.tier, 'inherit');
  assert.equal(receiptEv.finalTier, 'pro');
  assert.equal(receiptEv.callerModel, 'Cloud/Core:High');
  assert.equal(receiptEv.expectedModel, 'Cloud/Core:High');
  assert.equal(receiptEv.observedModel, 'Cloud/Core:High');
  assert.equal(receiptEv.receiptStatus, 'verified');
  assert.equal(receiptEv.gatewayConfigVersion, liveGw.configVersion);
  assert.equal(Object.hasOwn(receiptEv, 'conversationId'), false);
  assert.equal(Object.hasOwn(receiptEv, 'target'), false);
  assert.equal(Object.hasOwn(receiptEv, 'reason'), false);

  const poisonedEv = diagRes.diagnostics.recentEvents.find((e) => e.event === 'SwarmRoute');
  assert.equal(poisonedEv.callerModel, undefined);
  assert.equal(poisonedEv.observedModel, undefined);
  assert.equal(poisonedEv.expectedModel, undefined);
  assert.equal(poisonedEv.unverifiableReason, 'tier_unbound');

  for (const forbidden of [
    secretKeyA,
    secretKeyB,
    'apiKey',
    hostSecret,
    'raw-conv-secret-uuid',
    'SECRET_REQUEST_BODY_PAYLOAD',
    'SECRET_USER_PROMPT_BODY',
    'secret-endpoint',
    '9123/v1/models',
    'alice\\secret.txt',
    sb.modernPath,
  ]) {
    assert.equal(diskRaw.includes(forbidden), false, `diagnostics must never leak: ${forbidden}`);
  }

  const fileStat = statSync(diagRes.filePath);
  assert.equal(fileStat.isFile(), true);
  if (process.platform !== 'win32') {
    assert.equal(fileStat.mode & 0o777, 0o600);
  }
});

test('S4 sidecar_passive_prewarm_gating_nonblocking_and_restartRecommended: gates prewarm behind activation and tracks runningConfigVersion without modifying host config', async t => {
  const sb = createGatewayPanelSandbox(t, 'dr-s4-sidecar-');

  // Install TianGong plugin in host configDir so dragon-rider starts passive
  const tgDir = join(sb.configDir, 'plugins', 'tiangong');
  mkdirSync(tgDir, { recursive: true });
  writeFileSync(join(tgDir, 'plugin.json'), JSON.stringify({ name: 'tiangong' }));
  const setTianGongEnabled = (enabled) => {
    writeFileSync(join(sb.configDir, 'config.json'), JSON.stringify({ plugins: { tiangong: { enabled } } }));
  };
  setTianGongEnabled(true);

  let desktopHits = 0;
  const srv = await startGatewayLoopbackMock(sb.defer, (_req, res) => {
    desktopHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ list: [{ modelId: 'Cloud/Core:High' }] }));
  });

  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: {
      listSource: srv.listUrl,
      tiers: { pro: ['Cloud/Core:High'] },
    },
  });

  let cliCalls = 0;
  const passiveExecMagpie = async (args) => {
    if (args[0] === 'antigravity') {
      cliCalls += 1;
      return 'Antigravity magpie/1.5.0\n';
    }
    return '  Cloud/Core  Core  high\n';
  };

  // Part A: Passive mode must NEVER trigger gateway prewarm, settings.json watch gateway reads, or allow panel.refreshModelCatalog
  let passiveGatewayOptionReads = 0;
  const passiveSidecar = await startSidecar({
    dataDir: sb.dataDir,
    pluginRoot: join(sb.base, 'plugin'),
    configDir: sb.configDir,
    workspaceRoots: [sb.workspace],
    registerSignals: false,
    watchSettings: true,
    enableCdp: true,
    enableAutoUpdate: false,
    activationPollMs: 60_000,
    gatewayOptions: () => {
      passiveGatewayOptionReads += 1;
      return sb.gatewayOptions({ execMagpie: passiveExecMagpie });
    },
    bridgeFactory: () => ({
      start() {},
      stop() {},
      getStatus: () => ({ connected: false, attachedTargets: 0, cdpPort: null }),
      broadcast() {},
    }),
  });
  sb.defer(() => passiveSidecar.shutdown());

  assert.equal(passiveSidecar.currentMode().active, false);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(cliCalls, 0, 'passive sidecar must not invoke magpie CLI');
  assert.equal(desktopHits, 0, 'passive sidecar must not fetch listSource');
  assert.equal(passiveGatewayOptionReads, 0, 'passive sidecar startup must not read gateway config');

  // External settings.json edit while passive must trigger zero gateway config reads after watcher debounce
  saveSettings({ modules: { catRideDragon: { maxRounds: 4 } } }, { dataDir: sb.dataDir, gateway: null });
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(passiveGatewayOptionReads, 0, 'passive settings.json watcher must not read gateway config');
  assert.equal(cliCalls, 0);
  assert.equal(desktopHits, 0);

  // Passive mode panel.refreshModelCatalog over HTTP /rpc returns 409 PASSIVE
  const passiveRefreshResp = await fetch(`http://127.0.0.1:${passiveSidecar.port}/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${passiveSidecar.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'panel.refreshModelCatalog', params: {} }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(passiveRefreshResp.status, 409);
  const passiveRefreshJson = await passiveRefreshResp.json();
  assert.equal(passiveRefreshJson.ok, false);
  assert.equal(passiveRefreshJson.code, 'PASSIVE');
  assert.equal(passiveGatewayOptionReads, 0, 'rejected PASSIVE refresh RPC must not read gateway config');

  setTianGongEnabled(false);
  await passiveSidecar.reconcile();
  const warmed = await waitForCondition(() => cliCalls >= 1 && desktopHits >= 1, 2000);
  assert.equal(warmed, true, 'becoming active should asynchronously prewarm gateway catalog');
  const activeState = await passiveSidecar.rpc.dispatch('panel.getState', {});
  assert.equal(activeState.gateway.providerStatus, 'magpie_confirmed');
  assert.equal(activeState.gateway.desktopStatus, 'known');
  await passiveSidecar.shutdown();

  // Part B: Active startup prewarm does not block startSidecar() and tracks runningConfigVersion -> restartRecommended
  const dataDir2 = join(sb.base, 'plugin-data-2');
  mkdirSync(dataDir2, { recursive: true });
  let releasePrewarm = null;
  let prewarmFinished = false;
  const prewarmGate = new Promise((resolveGate) => { releasePrewarm = resolveGate; });
  const slowExecMagpie = async (args) => {
    await prewarmGate;
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.6.0\n';
    prewarmFinished = true;
    return '  Cloud/Core  Core  high\n';
  };

  const activeSidecar = await startSidecar({
    dataDir: dataDir2,
    pluginRoot: join(sb.base, 'plugin'),
    configDir: sb.configDir,
    workspaceRoots: [sb.workspace],
    registerSignals: false,
    watchSettings: false,
    enableCdp: false,
    enableAutoUpdate: false,
    gatewayOptions: () => sb.gatewayOptions({ execMagpie: slowExecMagpie }),
  });
  sb.defer(() => activeSidecar.shutdown());

  // startSidecar returned immediately without awaiting slow execMagpie
  assert.equal(prewarmFinished, false, 'startSidecar must not block on gateway catalog prewarm');
  const initialConfigVersion = activeSidecar.getRunningConfigVersion();
  assert.match(initialConfigVersion, /^[a-f0-9]{16}$/);

  releasePrewarm();
  const prewarmDone = await waitForCondition(async () => {
    const st = await activeSidecar.rpc.dispatch('panel.getState', {});
    return st.gateway.providerStatus === 'magpie_confirmed';
  }, 2000);
  assert.equal(prewarmDone, true);

  const stBeforeEdit = await activeSidecar.rpc.dispatch('panel.getState', {});
  assert.equal(stBeforeEdit.gateway.configVersion, initialConfigVersion);
  assert.equal(stBeforeEdit.gateway.restartRecommended, false);

  // Externally edit host gateway config on disk -> restartRecommended becomes true; Sidecar never modifies host file
  sb.writeJson(sb.modernPath, {
    gateway: { enabled: true },
    models: {
      listSource: srv.listUrl,
      tiers: { pro: ['Cloud/CoreV2:Max'] },
    },
  });
  const hostBytesAfterExternalEdit = readFileSync(sb.modernPath, 'utf8');

  const httpStateResp = await fetch(`http://127.0.0.1:${activeSidecar.port}/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${activeSidecar.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'panel.getState', params: {} }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(httpStateResp.status, 200);
  const httpStateJson = await httpStateResp.json();
  assert.equal(httpStateJson.ok, true);
  assert.notEqual(httpStateJson.result.gateway.configVersion, initialConfigVersion);
  assert.equal(httpStateJson.result.gateway.restartRecommended, true);

  // Stale expectedConfigVersion over HTTP /rpc returns structured 409 GATEWAY_CONFIG_STALE
  const staleHttpResp = await fetch(`http://127.0.0.1:${activeSidecar.port}/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${activeSidecar.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'panel.saveSettings',
      params: {
        expectedMode: 'gateway',
        expectedConfigVersion: initialConfigVersion,
        patch: { gatewayRouting: { roles: { l1Core: 'Cloud/CoreV2:Max' } } },
      },
    }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(staleHttpResp.status, 409);
  const staleHttpJson = await staleHttpResp.json();
  assert.equal(staleHttpJson.ok, false);
  assert.equal(staleHttpJson.code, 'GATEWAY_CONFIG_STALE');

  // Mode mismatch over HTTP /rpc returns structured 409 GATEWAY_MODE_MISMATCH
  const mismatchHttpResp = await fetch(`http://127.0.0.1:${activeSidecar.port}/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${activeSidecar.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'panel.saveSettings',
      params: {
        expectedMode: 'native',
        patch: { modules: { catRideDragon: { maxRounds: 8 } } },
      },
    }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(mismatchHttpResp.status, 409);
  const mismatchHttpJson = await mismatchHttpResp.json();
  assert.equal(mismatchHttpJson.ok, false);
  assert.equal(mismatchHttpJson.code, 'GATEWAY_MODE_MISMATCH');
  assert.equal(existsSync(getSettingsPath(dataDir2)), false, 'rejected 409 HTTP saves must not create or write settings.json');
  assert.equal(readFileSync(sb.modernPath, 'utf8'), hostBytesAfterExternalEdit, 'sidecar must never modify host config file');
});
