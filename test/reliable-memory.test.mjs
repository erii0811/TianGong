import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMemoryReview } from '../src/dsh/memory/review.mjs';
import { installMemoryReminders } from '../src/dsh/memory/reminders.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { MEMORY_ERROR_CODES as ERR } from '../src/dsh/memory/types.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-evolution-'));
  const dshHome = join(root, 'home');
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.dispose()));
    rmSync(root, { recursive: true, force: true });
  });
  return function project(name, checkSource) {
    const workspaceRoot = join(root, name);
    mkdirSync(workspaceRoot, { recursive: true });
    const common = { dshHome, defaultWorkspaceRoot: workspaceRoot };
    const memoryService = createMemoryService(common);
    const review = createMemoryReview({ ...common, checkSource, memoryService });
    services.push(review);
    const input = { workspaceRoot, fingerprint: 'fixture-fingerprint' };
    const observe = (taskRef, value = {}) => review.observe({ ...input, taskRef, sourceEventRef: 'event-' + taskRef,
      outcome: 'failure', ...value });
    const evolve = (scope = 'project', body = 'Always check the result') =>
      review.evolve({ ...input, scope, title: 'Recheck results', body });
    const decide = (id, action) => review.decide({ workspaceRoot, id, action, confirmed: true });
    return { dshHome, workspaceRoot, review, memoryService, observe, input, evolve, decide,
      share: action => review.share({ ...input, action, confirmed: true }) };
  };
}

test('F15 一次测试覆盖两项时只算一次失败，不能据此生成复发提案',async t=>{
  const {review,observe,evolve}=setup(t)('grouped');
  await observe('first',{runRef:'one-command'});
  await observe('second',{runRef:'one-command'});
  const {stats,groups}=(await review.overview()).evolution;
  assert.equal(stats.opportunities,2);
  assert.equal(groups[0].eligible,false);
  assert.equal(stats.recurrences,0);
  await assert.rejects(evolve(),{code:ERR.CONFLICT});
});

test('F15 重试链去重，采纳且有实证才计改善，观察表不含正文或原始标识', async t => {
  const { dshHome, review, observe, evolve, decide, memoryService } = setup(t)('private-repo');
  const initial = await review.overview();
  assert.equal(initial.evolution.stats.opportunities, 0);
  assert.deepEqual(readdirSync(join(dshHome, '..')), ['private-repo']);
  await observe('private-task', { exposure: true, body: 'private-material' });
  assert.equal((await observe('private-task', { sourceEventRef: 'retry', outcome: 'success' })).duplicate, true);
  await assert.rejects(evolve(), { code: ERR.CONFLICT });
  await observe('other-task', { outcome: 'recurrence' });
  await observe('adopted', { exposure: true, use: 'accepted', outcome: 'success' });
  await observe('uncertain', { exposure: true, use: 'accepted', outcome: 'unknown' });
  const { stats, groups } = (await review.overview()).evolution;
  assert.equal(stats.opportunities, 4);
  assert.equal(stats.delivered, 3);
  assert.equal(stats.accepted, 2);
  assert.equal(stats.improved, 1);
  assert.equal(stats.recurrences, 1);
  assert.equal(stats.unknown, 2);
  assert.equal(stats.trend, null);
  assert.equal(groups[0].eligible, true);
  const dir = join(dshHome, 'tiangong', 'observations');
  assert.doesNotMatch(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'), /private-|fixture-fingerprint/);
  const { proposal } = await evolve();
  await assert.rejects(evolve(), { code: ERR.CONFLICT });
  assert.equal((await memoryService.list()).items.length, 0);
  await decide(proposal.id, 'approve');
  await decide(proposal.id, 'undo');
  assert.equal((await memoryService.list()).items.length, 0);
  await assert.rejects(evolve(), { code: ERR.CONFLICT });
});

test('F15 独立记忆版本不能混合计数，用户纠错可提案，负反馈阻止后续批准', async t => {
  const { review, input, observe, evolve, decide } = setup(t)('project');
  await observe('one', { memoryVersion: 'a' });
  await observe('two', { memoryVersion: 'b' });
  await assert.rejects(evolve(), { code: ERR.CONFLICT });
  await review.feedback({ ...input, action: 'correct' });
  const { proposal } = await evolve();
  await review.feedback({ ...input, action: 'dismiss' });
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  assert.equal((await review.overview()).proposals[0].sourceInvalid, true);
});

test('全局提炼必须有两个不同项目逐项授权，撤回后待审提案失效', async t => {
  const project = setup(t);
  const a = project('private-first');
  const b = project('private-second');
  for (const p of [a, b]) {
    await p.observe('one');
    await p.observe('two');
  }
  await a.share('grant');
  await a.share('grant');
  await assert.rejects(a.evolve('global'), { code: ERR.CONFLICT });
  await b.share('grant');
  await assert.rejects(a.evolve('global', 'See /Users/example/file'), { code: ERR.VALIDATION });
  const { proposal } = await a.evolve('global');
  await b.share('revoke');
  await assert.rejects(a.decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  await a.decide(proposal.id, 'reject');
  await b.share('grant');
  const accepted = (await b.evolve('global')).proposal;
  await b.decide(accepted.id, 'approve');
  await a.share('revoke');
  assert.equal((await b.review.overview()).proposals[0].sourceInvalid, true);
  await b.decide(accepted.id, 'undo');
});

test('F16 任务验收在审批前或实际写入前失效时均不得落盘，撤销不受后来失效影响', async t => {
  let calls = 0;
  let failAt = 2;
  const { workspaceRoot, review, decide, memoryService } = setup(t)('project', (root, taskId, receipt) => {
    assert.equal(taskId, 'T1');
    assert.equal(receipt, 'receipt-1');
    if (++calls === failAt) throw new Error('invalidated');
  });
  const { proposal } = await review.propose({ workspaceRoot, taskId: 'T1', source: 'receipt-1',
    scope: 'project', kind: 'experience', title: 'Verified', body: 'A useful lesson' });
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  failAt = 4;
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  assert.equal((await memoryService.list()).items.length, 0);
  await decide(proposal.id, 'approve');
  failAt = calls + 1;
  await decide(proposal.id, 'undo');
  assert.equal((await memoryService.list()).items.length, 0);
});

test('F16 纠错审批拒绝同字节替换和后来新增的固定状态', async t => {
  const { workspaceRoot, review, memoryService, decide } = setup(t)('project');
  const { item } = await memoryService.save({ workspaceRoot, title: 'Guide', scope: 'project', body: 'old', memoryType: 'lesson' });
  const draft = { workspaceRoot, kind: 'correction', key: item.key, body: 'new', expectedHash: item.contentHash };
  const { proposal } = await review.propose(draft);
  writeFileSync(item.filePath + '.copy', readFileSync(item.filePath));
  renameSync(item.filePath + '.copy', item.filePath);
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  await decide(proposal.id, 'reject');
  const pending = (await review.propose(draft)).proposal;
  await memoryService.pin({ workspaceRoot, key: item.key });
  await assert.rejects(decide(pending.id, 'approve'), { code: ERR.CONFLICT });
});

test('B11 写后中断只允许核对已记录的文件身份和后像，不自动重放', async t => {
  const project = setup(t);
  const a = project('project');
  await a.observe('one');
  await a.observe('two');
  const { proposal } = await a.evolve();
  const save = a.memoryService.save;
  a.memoryService.save = async (...args) => {
    await save(...args);
    throw new Error('interrupted');
  };
  await assert.rejects(a.decide(proposal.id, 'approve'));
  const b = project('project');
  const state = await b.review.overview();
  assert.equal(state.proposals[0].canReconcile, true);
  assert.equal(state.proposals[0].interrupted, true);
  await assert.rejects(b.decide(proposal.id, 'approve'));
  assert.equal((await b.decide(proposal.id, 'reconcile')).proposal.status, 'approved');
  assert.equal((await b.memoryService.list()).items.length, 1);
  const forget = b.memoryService.forget;
  b.memoryService.forget = async (...args) => {
    await forget(...args);
    throw new Error('interrupted');
  };
  await assert.rejects(b.decide(proposal.id, 'undo'));
  const c = project('project');
  assert.equal((await c.decide(proposal.id, 'reconcile')).proposal.status, 'undone');
  assert.equal((await c.memoryService.list()).items.length, 0);
});

test('真实提醒须核对原生会话、消息 ID、内容和项目，重复投递不虚增采纳', async t => {
  const { workspaceRoot, memoryService, review } = setup(t)('reminder');
  await memoryService.save({ workspaceRoot, title: 'Release', body: 'Check tests', scope: 'project',
    memoryType: 'lesson', triggers: { keywords: ['release'] } });
  const hooks = new Map();
  const dispose = installMemoryReminders({
    on(name, hook) { hooks.set(name, hook); return () => hooks.delete(name); },
  }, { memoryService, feedback: row => review.observe(row) });
  const send = async id => {
    const session = { id, header: { cwd: workspaceRoot } };
    const decision = await hooks.get('agent/pre-step')({ session, turn: 1 }, () => ({
      kind: 'continue', messages: [{ source: { kind: 'user' }, content: 'release' }],
    }));
    assert.equal(decision.messages.length, 2);
    return { session, event: { type: 'user/message', data: decision.messages[1] } };
  };
  const deliver = hooks.get('session/event');
  const changed = await send('first');
  deliver(changed.session, { type: 'user/message', data: { ...changed.event.data, content: [] } });
  const { session, event } = await send('second');
  deliver(changed.session, event);
  assert.equal((await review.overview()).evolution.stats.delivered, 0);
  deliver(session, event);
  deliver(session, event);
  const { stats } = (await review.overview()).evolution;
  assert.equal(stats.delivered, 1);
  assert.equal(stats.unknown, 1);
  assert.equal(stats.improved, 0);
  dispose();
  assert.equal(hooks.size, 0);
});
