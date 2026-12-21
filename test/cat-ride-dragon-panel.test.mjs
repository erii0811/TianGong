import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { panelFixture, withPanelSidecar } from './helpers/m2-panel.mjs';
import { createCatRideDragonRpc } from '../src/sidecar/cat-ride-dragon-rpc.mjs';
import { countsForRuns, createDragonRunReader } from '../src/sidecar/cat-ride-dragon-runs.mjs';
import { saveSettings } from '../src/core/settings.mjs';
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
