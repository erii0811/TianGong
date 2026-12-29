import { workspaceIdentity } from '../src/dsh/engineering/claims.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTiangongStore } from '../src/dsh/config/store.mjs';
import { validateScopes as plan } from '../src/dsh/engineering/scopes.mjs';
import { evaluate, snapshot } from '../src/dsh/engineering/evidence.mjs';
import { inspectProject } from '../src/dsh/engineering/inspection.mjs';
import { observe } from '../src/dsh/engineering/observers.mjs';
import { schedule } from '../src/dsh/engineering/schedule.mjs';
import { createEngineeringService as createNativeService } from '../src/dsh/engineering/service.mjs';
// 用固定范围独立回归取证与协作。公开入口的 Git 候选另由 autonomy-gates 测试。
const createEngineeringService = (ctx, options) => createNativeService(ctx, options, (_, input) => input);
import { installMemoryPromptSection } from '../src/dsh/memory/injection.mjs';
import { resolveMemoryMetaKey } from '../src/dsh/memory/paths.mjs';
import { evaluateKeywordTriggers, evaluatePathTriggers } from '../src/dsh/memory/reminders.mjs';
import { createMemoryReview } from '../src/dsh/memory/review.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { MEMORY_ERROR_CODES as ERR } from '../src/dsh/memory/types.mjs';

// Each test owns a profile and two sibling projects. Exercise the public service
// unless we need to control time or inspect a specific pure policy decision.
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-evo-a-'));
  const root = join(base, 'one');
  const other = join(base, 'two');
  const dshHome = join(base, 'profile');
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  for (const dir of [root, other, dshHome]) mkdirSync(dir);
  const write = (name, body) => writeFileSync(join(root, name), body);
  write('main.js', 'export default 1');
  write('theme.css', 'p {}');
  write('entry.test.mjs', "import {test} from 'node:test'; test('render', () => {});");
  return { root, other, dshHome, write, cleanup };
}

const command = 'node --test entry.test.mjs';
const task = { id: 'main', title: 'Render', acceptance: 'Preview opens', command, files: ['main.js'], dependsOn: [] };
const theme = { ...task, id: 'theme', files: ['theme.css'] };
const scopeFixture = { revision: 0, title: 'Preview', tasks: [task] };

function engineering(t) {
  const h = fixture(t);
  const hooks = new Map();
  const agent = { id: 'local', session: { id: 'local', header: { cwd: h.root } } };
  const ctx = {
    on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); },
    agents: { list: () => [agent] },
    workingDirectory: { get: session => session.header.cwd },
  };
  function open(root = h.root) {
    const service = createEngineeringService(ctx, { defaultWorkspaceRoot: root, dshHome: h.dshHome });
    h.cleanup.push(() => service.dispose());
    return service;
  }
  // A synthetic foreground result tests the Host's evidence policy without
  // actually issuing a shell command or connecting to Desktop.
  async function begin({ truncated = false, exitCode = 0, during } = {}) {
    const exec = { name: 'pwsh', agent, arguments: { command } };
    const value = await hooks.get('tools/execute')(exec, async () => {
      during?.();
      return { isError: false, value: {
        kind: 'foreground', exitCode, timedOut: false, aborted: false, cwd: h.root,
        stdout: { text: 'ok 1 - render\n# tests 1\n# pass 1\n# fail 0\n', truncated },
        stderr: { text: '', truncated: false },
      } };
    });
    return () => hooks.get('tools/result')(exec, value);
  }
  return { ...h, open, begin };
}

test('A01 edited scope revision survives reopening', async t => {
  const h = engineering(t);
  const service = h.open();
  const saved = await service.prepare(scopeFixture);
  await service.prepare({ ...scopeFixture, revision: saved.revision, title: 'Edited' });
  await service.dispose();
  const next = await h.open().overview();
  assert.deepEqual([next.title, next.revision], ['Edited', 2], 'edited plan lost its revision');
});

test('A02 duplicate task identifiers are rejected', t => {
  const { root } = fixture(t);
  const tasks = [task, { ...theme, id: task.id }];
  assert.throws(() => plan(root, { ...scopeFixture, tasks }), { code: 'tiangong/invalid-argument' },
    'duplicate task identifier was accepted');
  assert.throws(() => plan(root, { ...scopeFixture, tasks: [{ ...task, dependsOn: ['main'] }] }),
    { code: 'tiangong/invalid-dependency' });
});

async function accepted(h) {
  const service = h.open();
  await service.prepare({ ...scopeFixture, tasks: [{ ...task, files: ['main.js', 'theme.css'] }, theme] });
  (await h.begin())();
  const { receipts: [receipt] } = await service.overview();
  await service.verify({ revision: 1, taskId: task.id, receiptId: receipt.id });
  await service.verify({ revision: 2, taskId: theme.id, receiptId: receipt.id });
  return service;
}

test('A03 changed source expires only its own acceptance', async t => {
  const h = engineering(t);
  const service = await accepted(h);
  h.write('main.js', 'export default 2');
  const { tasks } = await service.overview();
  assert.deepEqual(tasks.map(item => item.status), ['stale', 'verified'], 'source change retained old verification');
});

test('A04 confirmation must name the current receipt', async t => {
  const h = engineering(t);
  const service = h.open();
  await service.prepare(scopeFixture);
  (await h.begin())();
  const view = await service.overview();
  assert.equal(view.tasks[0].canVerify, true);
  assert.equal(view.tasks[0].status, 'ready');
  await assert.rejects(service.verify({ revision: 1, taskId: task.id }),
    { code: 'tiangong/conflict' }, 'accepted without a receipt identifier');
});

test('A05 delayed save cannot replace newer ledger state', async t => {
  const service = engineering(t).open();
  await service.prepare(scopeFixture);
  await assert.rejects(service.prepare({ ...scopeFixture, title: 'Late draft' }),
    { code: 'tiangong/conflict' }, 'stale plan overwrote a new revision');
  assert.equal((await service.overview()).title, scopeFixture.title);
});

test('A06 revision comparison distinguishes changed and reused files', async t => {
  const h = engineering(t);
  const service = await accepted(h);
  h.write('theme.css', 'p { margin: 0 }');
  const { tasks: [row] } = await service.overview();
  assert.deepEqual([row.changedFiles, row.reusedFiles], [['theme.css'], ['main.js']],
    'changed file was classified as reusable');
});

test('A07 missing input prevents evidence while independent tasks remain usable', t => {
  const { root } = fixture(t);
  const missing = { ...theme, files: ['missing.css'] };
  const { proofs } = snapshot(root, [task, missing]);
  assert.ok(proofs.get(task.id));
  assert.equal(proofs.get(theme.id), '', 'missing file produced a usable snapshot');
});

test('A08 content changes between invocation and result prevent sealing', async t => {
  const h = engineering(t);
  const service = h.open();
  await service.prepare(scopeFixture);
  const finalize = await h.begin({ during: () => h.write('main.js', 'export default 2') });
  finalize();
  assert.deepEqual((await service.overview()).receipts, [], 'sealed a receipt across a mid-run edit');
  (await h.begin())();
  assert.equal((await service.overview()).receipts[0].passed, 1);
});

test('A09 truncated output invalidates an otherwise successful summary', async t => {
  const h = engineering(t);
  const service = h.open();
  await service.prepare(scopeFixture);
  (await h.begin({ truncated: true }))();
  assert.equal((await service.overview()).tasks[0].canVerify, false, 'truncated output opened acceptance');
});

test('A10 receipt lifetime includes exactly one day', t => {
  const { root } = fixture(t);
  const at = 1000;
  const run = { id: 'run', at, workspace: workspaceIdentity(root), passed: 1, command, proofs: Object.fromEntries(snapshot(root, [task]).proofs) };
  const data = { tasks: [task], accepted: {}, runs: [run] };
  const canVerify = elapsed => evaluate(root, data, at + elapsed).tasks[0].canVerify;
  assert.equal(canVerify(86_400_000), true);
  assert.equal(canVerify(86_400_001), false, 'receipt outlived its 24 hour window');
});

test('A11 lockfile changes invalidate a previously accepted result', async t => {
  const h = engineering(t);
  h.write('package-lock.json', '{"version":"1"}');
  const service = await accepted(h);
  h.write('package-lock.json', '{"version":"2"}');
  assert.equal((await service.overview()).tasks[0].status, 'stale', 'changed dependency lock retained acceptance');
});

test('A12 late success cannot supersede a newer failure', async t => {
  const h = engineering(t);
  const service = h.open();
  await service.prepare(scopeFixture);
  const late = await h.begin();
  (await h.begin({ exitCode: 1 }))();
  late();
  assert.deepEqual((await service.overview()).receipts, [], 'older run displaced the failed attempt');
});

test('A13 restart loads only the selected workspace', async t => {
  const h = engineering(t);
  const service = h.open();
  await service.prepare(scopeFixture);
  await service.dispose();
  const other = h.open(h.other);
  assert.equal((await other.overview()).revision, 0, 'second project inherited first project ledger');
  await other.dispose();
  assert.equal((await h.open().overview()).title, scopeFixture.title);
});

test('A14 team lead must belong to the local workspace', t => {
  const { root, other } = fixture(t);
  const agent = (id, cwd) => ({ id, session: { id, header: { cwd } } });
  const local = agent('local', root);
  const remoteLead = agent('other', other);
  const ctx = {
    agents: { list: () => [local, agent('visitor', root)] },
    workingDirectory: { get: session => session.header.cwd },
    subagents: { rootOf: child => child === local ? local : remoteLead },
    agentTeams: { listTasks: lead => [{ id: '1', subject: lead.id, status: 'pending' }] },
  };
  assert.deepEqual(observe(ctx, root).teams.map(row => row.name), ['local'], 'foreign lead leaked a team task');
});

test('A15 file ownership overlap excludes ordered dependencies', t => {
  const { root } = fixture(t);
  const parallel = { ...task, id: 'parallel' };
  const child = { ...task, id: 'child', dependsOn: [task.id, parallel.id] };
  const { tasks } = evaluate(root, { tasks: [task, parallel, child], runs: [], accepted: {} });
  assert.deepEqual(tasks.map(row => row.sharedWith), [['parallel'], ['main'], []], 'ordered reuse reported as overlap');
});

const route = { id: 'native', contextWindow: 8192, efforts: ['medium'] };
const ready = { ...task, status: 'ready' };

test('A18 unavailable model cannot be restored by manual override', () => {
  const model = { ...route, available: false };
  const options = { models: [model], requested: [task.id], overrides: { main: { model: model.id } } };
  const [item] = schedule([ready], options).items;
  assert.equal(item.reason, 'model-unavailable', 'manual selection revived an offline route');
});

test('A19 paused checkpoint cannot restore after task inputs drift', async t => {
  const { freeze, initial, recover, seal } = await import('../src/dsh/engineering/orchestration.mjs');
  const { root, write } = fixture(t);
  const state = initial();
  const facts = { native: 'team-v1', route: 'local', unknownJobs: false };
  const data = { ...scopeFixture, coordination: state, accepted: {}, runs: [] };
  freeze(state, root, 'owner', 'freeze');
  seal(data, root, state.freezeId, facts);
  assert.equal(state.phase, 'paused');
  write('main.js', 'export default 2');
  assert.throws(() => recover(state, data, root, 'restore', facts),
    { code: 'tiangong/conflict' }, 'drifted checkpoint restored without review');
  assert.equal(state.phase, 'paused');
});

test('A20 upstream edits invalidate downstream review slices', t => {
  const { root, write } = fixture(t);
  const tasks = [task, { ...theme, dependsOn: [task.id] }];
  const before = inspectProject(root, tasks);
  write('main.js', 'export default 3');
  const after = inspectProject(root, tasks, before.snapshot);
  assert.deepEqual(after.items[1].invalidatedBy, [task.id], 'review dropped the changed prerequisite');
  assert.deepEqual(after.items[1].reviewFiles, ['theme.css', 'entry.test.mjs']);
  assert.equal(after.reviewFiles.filter(name => name === 'entry.test.mjs').length, 1);
});

test('A21 parallel overhead can erase a positive saving', () => {
  const history = [{ id: task.id, model: route.id, role: 'implement', effort: 'medium',
    success: true, soloMs: 300, elapsedMs: 240, avoidedReworkMs: 10, overheadMs: 80 }];
  const [item] = schedule([ready], { mode: 'auto', models: [route], history }).items;
  assert.deepEqual([item.netGainMs, item.selected], [-10, false], 'omitted overhead changed dispatch economics');
});

test('A22 handoff summary stays bounded even for long paths', t => {
  const { root, write } = fixture(t);
  const files = Array.from({ length: 20 }, (_, i) => 'render-' + i + '-' + 'a'.repeat(60) + '.js');
  for (const name of files) write(name, 'export default 1');
  const { items: [row] } = inspectProject(root, [{ ...task, files }]);
  assert.equal(row.complete, true);
  assert.ok(row.summary.length <= 1024, 'handoff exceeded summary limit');
  assert.match(row.summary, /…$/);
  assert.doesNotMatch(row.summary, /export default/);
});

async function memories(t, h = fixture(t), checkSource) {
  const { root, dshHome, cleanup } = h;
  const store = await openTiangongStore(null, { dshHome, memoryOnly: true });
  cleanup.push(() => store.close());
  const options = { store, dshHome, defaultWorkspaceRoot: root };
  const memoryService = createMemoryService(options);
  function openReview() {
    const review = createMemoryReview({ ...options, memoryService, checkSource });
    cleanup.push(() => review.dispose());
    return review;
  }
  const review = openReview();
  const draft = { workspaceRoot: root, kind: 'experience', title: 'Preview checks',
    body: 'Inspect the preview before publishing.', scope: 'project' };
  const save = async overrides => (await memoryService.save({
    scope: draft.scope, title: draft.title, body: draft.body, memoryType: 'lesson', ...overrides,
  })).item;
  const decide = (id, action) => review.decide({ workspaceRoot: root, id, action, confirmed: true });
  return { ...h, options, store, memoryService, review, openReview, draft, save, decide };
}

test('M01 same-title global and project rules stay separate', async t => {
  const { memoryService, save } = await memories(t);
  const project = await save();
  const global = await save({ scope: 'global', body: 'Check the global preview.' });
  const search = async scope => (await memoryService.search({ scope, query: 'preview' })).items.map(item => item.key);
  assert.deepEqual(await search('global'), [global.key], 'global search included a project result');
  assert.deepEqual(await search('project'), [project.key]);
  await memoryService.forget({ key: project.key });
  assert.deepEqual(await search('all'), [global.key]);
});

test('M02 stale hash cannot overwrite another edit', async t => {
  const { memoryService, save } = await memories(t);
  const { key, contentHash } = await save();
  const update = body => memoryService.update({ key, expectedHash: contentHash, patch: { body } });
  await update('Approved text');
  await assert.rejects(update('Stale draft'), { code: ERR.CONFLICT }, 'obsolete hash overwrote the current body');
  assert.equal((await memoryService.get({ key })).item.body, 'Approved text');
});

test('M03 configured legacy folder stays invisible until enabled and remains read-only', async t => {
  const { memoryService, other, store, save } = await memories(t);
  const dir = join(other, 'memory', 'global');
  mkdirSync(dir, { recursive: true });
  const legacy = join(dir, 'shared.md');
  const original = readFileSync((await save()).filePath, 'utf8');
  writeFileSync(legacy, original);
  const list = async () => (await memoryService.list({ source: 'legacy' })).items;
  await store.updateSettings({ memory: { legacyTiangongPath: other, mountLegacyTiangong: false } });
  assert.deepEqual(await list(), [], 'disabled legacy folder appeared in results');
  await store.updateSettings({ memory: { mountLegacyTiangong: true } });
  const [item] = await list();
  assert.equal(item.readOnly, true);
  await assert.rejects(memoryService.forget({ key: item.key }), { code: ERR.READ_ONLY });
  assert.equal(readFileSync(legacy, 'utf8'), original);
});

test('M04 frozen session index survives a new memory', async t => {
  const { save, cleanup, options, root } = await memories(t);
  let render;
  const ctx = { systemPrompt: { section(section) { render = section.text; } } };
  const section = installMemoryPromptSection(ctx, options);
  cleanup.push(section.dispose);
  const session = { id: 'session', header: { cwd: root } };
  await save();
  const original = render({ session });
  assert.match(original, /Preview checks/);
  await save({ title: 'New guidance' });
  assert.equal(render({ session }), original, 'session prefix changed after an unrelated save');
  assert.match(render({ session: { ...session, id: 'next' } }), /New guidance/);
});

test('M05 notice text cannot impersonate a user keyword trigger', () => {
  const entries = [{ key: 'project:guide.md', triggers: { keywords: ['publish'] } }];
  const evaluate = form => evaluateKeywordTriggers(entries, {
    messages: [{ source: { kind: 'user', form }, content: 'Publish preview' }],
  });
  assert.equal(evaluate('text').length, 1);
  assert.equal(evaluate('notice').length, 0, 'synthetic notice triggered a keyword reminder');
});

test('M06 read-only path filter is lifted by a write in the same turn', t => {
  const { root } = fixture(t);
  const entries = [{ key: 'project:guide.md', howToApply: '在修改代码时遵循', triggers: { paths: ['src/**'] } }];
  const matches = hasWriteToolInTurn => evaluatePathTriggers(entries, {
    workspaceRoot: root, arguments: { filePath: join(root, 'src', 'main.js') },
    latestUserInput: '为什么 src/main.js 需要这个方法？', hasWriteToolInTurn,
  });
  assert.equal(matches(false).length, 0);
  assert.equal(matches(true).length, 1, 'write did not restore the path reminder');
});

test('M07 two separate hits retain their count and latest timestamp', async t => {
  const { memoryService, review, root, save } = await memories(t);
  const { key } = await save();
  const now = Date.now();
  for (const nowMs of [now - 1000, now]) await memoryService.recordHits([key, key], { workspaceRoot: root, nowMs });
  const { attribution: [row] } = await review.overview();
  assert.deepEqual([row.key, row.hitCount, row.lastHitMs], [key, 2, now], 'attribution lost the earlier hit');
});

test('M08 distinct titles with identical active bodies require duplicate review', async t => {
  const { review, save, memoryService } = await memories(t);
  await save();
  const other = await save({ title: 'Preflight guide', scope: 'global' });
  assert.equal((await review.overview()).stats.duplicate, 2, 'matching bodies escaped duplicate review');
  await memoryService.setDisabled({ key: other.key, disabled: true });
  assert.equal((await review.overview()).stats.duplicate, 0);
});

test('M09 invalidated engineering evidence blocks memory approval', async t => {
  const h = engineering(t);
  const service = await accepted(h);
  const { review, draft, decide, memoryService } = await memories(t, h, service.checkSource);
  const { tasks: [source] } = await service.overview();
  const { proposal } = await review.propose({ ...draft, taskId: source.id, source: source.receiptId });
  assert.equal(proposal.source, source.id + ' · ' + source.receiptId);
  h.write('main.js', 'export default 4');
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT },
    'approval reused invalidated engineering evidence');
  assert.equal((await memoryService.list()).items.length, 0);
});

test('M10 correction binds to the version actually selected', async t => {
  const { save, review, memoryService, root } = await memories(t);
  const { key, contentHash } = await save();
  await memoryService.update({ key, patch: { body: 'Concurrent change' } });
  const draft = { workspaceRoot: root, kind: 'correction', key, expectedHash: contentHash, body: 'Draft correction' };
  await assert.rejects(review.propose(draft), { code: ERR.CONFLICT }, 'stale correction was silently rebased');
  assert.equal((await review.overview()).stats.pending, 0);
});

test('M11 draft requires affirmative approval before creating the file', async t => {
  const { review, root, draft, decide, memoryService } = await memories(t);
  const { proposal } = await review.propose(draft);
  await assert.rejects(review.decide({ workspaceRoot: root, id: proposal.id, action: 'approve' }),
    { code: ERR.VALIDATION }, 'missing confirmation still approved the draft');
  await decide(proposal.id, 'reject');
  assert.equal((await memoryService.list()).items.length, 0);
});

test('M12 interrupted approval remains visible after reopening', async t => {
  const { review, memoryService, draft, openReview, decide } = await memories(t);
  const { proposal } = await review.propose(draft);
  const save = memoryService.save;
  memoryService.save = async (...args) => {
    await save(...args);
    throw Object.assign(new Error('fixture write interrupted'), { code: 'ENOSPC' });
  };
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  const reopened = await openReview().overview();
  assert.equal(reopened.proposals[0].interrupted, true, 'unfinished approval appeared settled after reopening');
  assert.equal(reopened.stats.total, 1);
  assert.equal(reopened.proposals[0].status, 'pending');
});

test('M13 one failed run across two tasks is not a recurring failure', async t => {
  const { review, root } = await memories(t);
  const record = (taskRef, runRef) => review.observe({ workspaceRoot: root, fingerprint: 'preview',
    sourceEventRef: 'event-' + taskRef, taskRef, runRef, outcome: 'failure' });
  await record('first', 'same');
  await record('second', 'same');
  const result = await review.overview();
  assert.equal(result.evolution.groups[0].eligible, false, 'one run generated a recurring-failure candidate');
  await record('third', 'new');
  assert.equal((await review.overview()).evolution.groups[0].eligible, true);
  assert.equal((await review.overview()).stats.total, 0);
});

test('M14 each requested overview reflects newly saved memories', async t => {
  const { review, save, dshHome } = await memories(t);
  assert.equal((await review.overview()).stats.total, 0);
  assert.equal(existsSync(join(dshHome, 'tiangong', 'reviews')), false);
  await save();
  assert.equal((await review.overview()).stats.total, 1, 'on-demand review returned a stale snapshot');
});

test('M15 rejection survives reopening and cannot be approved later', async t => {
  const { review, draft, openReview, decide } = await memories(t);
  const { proposal } = await review.propose(draft);
  await decide(proposal.id, 'reject');
  const { proposals: [row] } = await openReview().overview();
  assert.equal(row.status, 'rejected', 'rejected proposal returned to the pending queue');
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
});

test('M16 only linked worktrees share the main repository metadata key', t => {
  const { root, other } = fixture(t);
  const key = 'project:preview.md';
  const linked = join(root, '.git', 'worktrees', 'feature');
  mkdirSync(linked, { recursive: true });
  const original = resolveMemoryMetaKey(key, root);
  assert.match(original, /^project:[0-9a-f]{16}:preview\.md$/);
  assert.notEqual(resolveMemoryMetaKey(key, other), original);
  writeFileSync(join(other, '.git'), 'gitdir: ' + linked + '\n');
  writeFileSync(join(linked, 'commondir'), '../..\n');
  assert.equal(resolveMemoryMetaKey(key, other), original, 'linked worktree lost the main repository key');
});
