import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  backfillDispatchBriefConversations, getMemoryIndexPath, getMemoryRevision, getProjectMemoryById, listInboxProposals, listMemoryEvents,
  listMemoryRevisions, listRecentMemoryRevisions, openEvolutionDb, pruneEvolutionStore, readMemoryIndex,
  rebuildMemoryIndex, recordMemoryEvents, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import {
  applyMemoryPatch, getMemories, reconcileMemoryFiles, rollbackMemoryRevision, saveMemory, searchMemoryEntries
} from '../src/core/memory-service.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { applyMemoryHealthProposal, evaluateMemoryHealth, runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';

const DAY = 86_400_000;
const START = Date.parse('2026-05-01T00:00:00Z');

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-w2b-health-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const ws = join(root, 'work');
  mkdirSync(ws);
  const ctx = { dataDir, now: START };
  const sql = (fn) => {
    const db = openEvolutionDb(ctx);
    try { return fn(db); } finally { db.close(); }
  };
  const add = (title, extra = {}) => {
    const item = upsertProjectMemory({ title, guidance: '合成数据', workspaceHash: 'unit', ...extra }, ctx);
    assert.ok(item.id > 0);
    return item.id;
  };
  const instant = () => {
    const saved = saveMemory({
      title: '工程依赖', type: 'project', body: '修改依赖前运行校验', why: '检查兼容性',
      howToApply: '依赖变更时', workspaceRoot: ws
    }, ctx);
    assert.equal(saved.ok, true, saved.message);
    return saved.id;
  };
  const event = (memoryId, eventType, conversationId, extra = {}) => {
    const res = recordMemoryEvents([{ memoryId, eventType, conversationId, ts: START + 1, ...extra }], ctx);
    assert.equal(res.inserted, 1);
  };
  const get = (id) => getProjectMemoryById(id, ctx);
  return { ctx, sql, add, instant, event, get };
}

test('送达索引按置顶、类型、健康分和实际使用时间排序，缓存读回保留状态', (t) => {
  const { ctx, sql, add, event } = setup(t);
  const effective = add('有效', { health: 'effective' });
  const used = add('有操作');
  const delivered = add('仅提醒', { lastHitMs: START + 10 });
  const feedback = add('反馈', { memoryType: 'feedback' });
  const pinned = add('置顶', { memoryType: 'reference', pinned: true });
  event(used, 'used', 'session-1');
  event(delivered, 'delivered', 'session-2', { channel: 'context_reminder', ts: START + 10 });
  sql(db => db.prepare('UPDATE project_memories SET rank_score = 1 WHERE id = ?').run(effective));
  rebuildMemoryIndex('unit', { ...ctx, now: START + DAY });
  const rows = readMemoryIndex('unit', ctx).entries;
  assert.deepEqual(rows.map(row => row.id), [pinned, feedback, effective, used, delivered]);
  assert.equal(rows[2].rankScore, 1);
  assert.equal(rows[2].health, 'effective');
  assert.equal(rows[3].lastUsedMs, START + 1);
  assert.equal(rows[4].lastUsedMs, 0);
});

test('线索保留期同时适用于已归因和已审阅，未审阅行保持不变', (t) => {
  const { ctx, sql } = setup(t);
  sql(db => {
    for (const state of [0, 1, 2]) db.prepare(
      "INSERT INTO friction_signals (uid,ts,signal_type,processed) VALUES (?,?,'cmd_fail',?)"
    ).run(String(state), START - 100 * DAY, state);
  });
  assert.equal(pruneEvolutionStore(ctx).deletedSignals, 2);
  assert.deepEqual(sql(db => db.prepare('SELECT uid FROM friction_signals').all().map(r => r.uid)), ['0']);
});

test('阈值按会话去重，观察、有效、漏送与失守并存，排除过期及未来证据', () => {
  const memory = { id: 1, tier: 'T1', createdMs: START - DAY, status: 'active', triggers: [] };
  const now = START + 30 * DAY;
  const rows = [];
  const push = (eventType, conversationId, ts = now - 1) =>
    rows.push({ id: rows.length + 1, eventType, conversationId, ts });
  const evaluate = () => evaluateMemoryHealth(memory, rows, { now });
  push('missed', 'old', START - 1);
  push('missed', 'future', now + 1);
  for (const cid of ['a', 'a', 'b']) push('held', cid);
  assert.equal(evaluate().health, 'observing');
  for (const cid of ['c', 'd']) push('held', cid);
  push('failed', 'e');
  assert.equal(evaluate().health, 'effective');
  assert.equal(evaluate().counts.held, 4);
  push('failed', 'a');
  assert.equal(evaluate().health, 'not_holding');
  push('missed', 'f');
  push('missed', 'f');
  assert.equal(evaluate().conditions.includes('under_delivered'), false);
  push('missed', 'g', START);
  assert.ok(evaluate().conditions.includes('under_delivered'));
  assert.ok(evaluate().conditions.includes('not_holding'));
  assert.equal(evaluate().tier, 'T2');
  assert.equal(evaluateMemoryHealth({ ...memory, tier: 'T3' }, rows, { now }).tier, 'T3');
});

test('漏送升档与补触发器同事务写入，保留老证据、修订来源、记账、检索和撤销', (t) => {
  const { ctx, sql, event, add, get } = setup(t);
  const id = add('命令通用测试', { tier: 'T1', triggers: [{ kind: 'path', value: 'src/**', evidence: { from: 'manual' } }] });
  const initial = get(id);
  for (const cid of ['first', 'second']) {
    event(id, 'missed', cid, { detail: {
      signalId: cid === 'first' ? 21 : 22,
      features: [
        { kind: 'command', value: 'node -e :escaped_quote' }, { kind: 'error_category', value: 'inline_script_syntax' },
        { kind: 'fingerprint', value: '9ed48c720ea93300' }, { kind: 'fingerprint', value: 'bad' },
        { kind: 'command', value: 'mysql -pTestValue937' }, { kind: 'command', value: '*' },
        { kind: 'command', value: 'node -e' }, { kind: 'error_category', value: 'other' }
      ]
    } });
  }
  const opts = { ...ctx, now: START + DAY };
  const run = runMemoryHealthAdjustment(opts);
  assert.equal(run.ok, true);
  assert.equal(run.adjustments.length, 1);
  const [adjustment] = run.adjustments;
  const current = get(id);
  assert.equal(current.health, 'under_delivered');
  assert.equal(current.tier, 'T2');
  assert.deepEqual(current.commands, ['node -e :escaped_quote']);
  assert.deepEqual(current.errorSignatures, ['9ed48c720ea93300']);
  assert.deepEqual(current.errorCategories, ['inline_script_syntax']);
  const trigger = current.triggers.find(t => t.kind === 'command');
  assert.deepEqual(trigger.evidence.signalIds, [21, 22]);
  assert.deepEqual(trigger.evidence.eventIds, [1, 2]);
  assert.deepEqual(current.triggers[0], initial.triggers[0]);
  const rev = getMemoryRevision(adjustment.revisionId, ctx);
  assert.equal(rev.actor, 'auto');
  assert.equal(rev.action, 'health_adjust');
  assert.equal(JSON.stringify(rev).includes('TestValue937'), false);
  assert.deepEqual(rev.before.triggers[0], rev.after.triggers[0]);
  assert.equal(listRecentMemoryRevisions({ ...ctx, kind: 'auto' })[0].revisionId, rev.id);
  const evt = listMemoryEvents(id, ctx)[0];
  assert.equal(evt.eventType, 'health_adjusted');
  assert.equal(evt.detail.revisionId, rev.id);
  assert.equal(evt.detail.actor, 'auto');
  assert.equal(readMemoryIndex('unit', ctx).entries[0].tier, 'T2');
  assert.equal(runMemoryHealthAdjustment(opts).skipped, true);
  assert.equal(runMemoryHealthAdjustment({ ...ctx, now: START + DAY * 2 }).adjustments.length, 0);
  const undo = rollbackMemoryRevision(rev.id, { ...ctx, now: START + 3 * DAY });
  assert.equal(undo.ok, true);
  assert.deepEqual(get(id), initial);
  assert.deepEqual(getMemoryRevision(undo.revisionId, ctx).after.triggers, rev.before.triggers);
  assert.equal(rollbackMemoryRevision(rev.id, opts).code, 'ALREADY_ROLLED_BACK');
  assert.equal(readMemoryIndex('unit', ctx).entries[0].tier, 'T1');
  assert.equal(runMemoryHealthAdjustment({ ...ctx, now: START + 4 * DAY }).adjustments.length, 0);
  assert.equal(sql(db => db.prepare('SELECT COUNT(*) AS n FROM memory_triggers').get().n), 1);
});

test('五次情境提醒中超过一半误送才收窄实际误送的模式，撤销恢复完整行', (t) => {
  const { ctx, event, add, get } = setup(t);
  const id = add('收窄', { commands: ['npm run', 'npm test'] });
  const initial = get(id);
  for (let i = 0; i < 5; i++) {
    const detail = { trigger: { kind: 'command', value: i < 3 ? 'npm run' : 'npm test' } };
    event(id, 'delivered', 'c' + i, { channel: 'context_reminder', detail });
  }
  for (let i = 0; i < 2; i++) event(id, 'misdelivered', 'c' + i, { detail: { deliveryId: i + 1 } });
  assert.equal(runMemoryHealthAdjustment({ ...ctx, now: START + DAY }).adjustments.length, 0);
  event(id, 'misdelivered', 'c2', { detail: { deliveryId: 3 } });
  const run = runMemoryHealthAdjustment({ ...ctx, now: START + DAY * 2 });
  assert.equal(get(id).health, 'over_delivered');
  assert.equal(get(id).tier, 'T1');
  assert.deepEqual(get(id).commands, ['npm test']);
  const rev = getMemoryRevision(run.adjustments[0].revisionId, ctx);
  const rollback = rollbackMemoryRevision(rev.id, { ...ctx, now: START + 3 * DAY });
  assert.equal(rollback.ok, true);
  assert.deepEqual(get(id), initial);
  assert.deepEqual(getMemoryRevision(rollback.revisionId, ctx).after.triggers, rev.before.triggers);
});

test('明确纠正优先暂停，失效锚点逐项恢复，置顶不阻断纠正与复核日期', (t) => {
  const { ctx, add, event, get } = setup(t);
  const conflict = add('纠正', { pinned: true });
  const due = add('复核到期', { scope: 'global', pinned: true, reviewDueMs: START + 1 });
  const broken = add('锚点');
  event(conflict, 'corrected', 'c1');
  event(broken, 'anchor_broken', '', { detail: { anchorKey: 'code' } });
  event(broken, 'anchor_broken', '', { detail: { anchorKey: 'fact:one' } });
  event(broken, 'anchor_verified', '', { detail: { anchorKey: 'code' } });
  runMemoryHealthAdjustment({ ...ctx, now: START + DAY });
  assert.equal(get(conflict).tier, 'T0');
  assert.equal(get(conflict).health, 'conflicted');
  assert.equal(get(due).health, 'outdated');
  assert.equal(getMemories({ ids: [due] }, { ...ctx, now: START + DAY }).items[0].health, 'outdated');
  assert.equal(searchMemoryEntries({ query: '复核到期' }, ctx).items[0].health, 'outdated');
  assert.equal(get(broken).health, 'outdated');
  const entries = readMemoryIndex('unit', ctx).entries;
  assert.equal(entries.length, 2);
  assert.ok(entries.every(e => e.health === 'outdated'));
  event(broken, 'anchor_verified', '', { ts: START + DAY + 1, detail: { anchorKey: 'fact:one' } });
  runMemoryHealthAdjustment({ ...ctx, now: START + 2 * DAY });
  assert.equal(get(broken).health, 'observing');
});

test('当场记下须两次真实满 30 天，置顶、硬档、无来源的 auto 和已审批均受保护', t => {
  const { ctx, add, get, instant } = setup(t);
  const id = instant();
  const before = get(id);
  const file = readFileSync(before.filePath);
  const pinned = add('置顶', { pinned: true });
  const hard = add('硬档', { tier: 'T4' });
  const uncertain = add('缺创建事实', { governance: 'auto', sourceEvidence: { source: 'memory_save' } });
  const approved = add('审批', { governance: 'approved' });
  const run = d => runMemoryHealthAdjustment({ ...ctx, now: START + d * DAY });
  assert.equal(run(29).adjustments.length, 0);
  const first = run(30);
  assert.equal(first.ok, true);
  assert.equal(first.indexPending, false);
  assert.equal(get(id).tier, 'T0');
  assert.equal(get(id).health, 'idle');
  assert.deepEqual(readFileSync(before.filePath), file);
  assert.equal(get(pinned).health, 'observing');
  assert.equal(get(hard).tier, 'T4');
  assert.equal(get(uncertain).tier, 'T1');
  assert.deepEqual(first.proposals.map(p => p.memoryId), [uncertain, approved]);
  assert.equal(run(59).proposals.length, 0);
  assert.equal(get(id).status, 'active');
  const second = run(60);
  assert.equal(second.indexPending, false);
  assert.equal(get(id).status, 'archived');
  assert.equal(get(id).health, 'archived');
  assert.equal(get(id).filePath, '');
  assert.equal(existsSync(before.filePath), false);
  assert.equal(get(approved).status, 'active');
  assert.equal(get(uncertain).status, 'active');
  assert.equal(listInboxProposals(ctx).length, 2);
  const archive = second.adjustments.find(a => a.memoryId === id);
  const undoAt = { ...ctx, now: START + 61 * DAY };
  assert.equal(rollbackMemoryRevision(archive.revisionId, undoAt).ok, true);
  assert.equal(get(id).tier, 'T0');
  assert.equal(get(id).status, 'active');
  assert.deepEqual(readFileSync(before.filePath), file);
  const idle = first.adjustments.find(a => a.memoryId === id);
  assert.equal(rollbackMemoryRevision(idle.revisionId, undoAt).ok, true);
  assert.deepEqual(get(id), before);
  assert.equal(readMemoryIndex(before.workspaceHash, ctx).entries[0].id, id);
  run(62);
  assert.equal(get(id).tier, before.tier);
});

test('归档前保留手改原件及链接，撤销归档遇同路径手工新文件另存恢复', t => {
  const { ctx, get, instant } = setup(t);
  const id = instant();
  const file = get(id).filePath;
  const original = readFileSync(file);
  runMemoryHealthAdjustment({ ...ctx, now: START + DAY * 30 });
  writeFileSync(file, '另一个文件');
  const skipped = runMemoryHealthAdjustment({ ...ctx, now: START + DAY * 60 });
  assert.equal(skipped.deferred[0].reason, 'file_changed');
  assert.equal(get(id).status, 'active');
  assert.equal(readFileSync(file, 'utf8'), '另一个文件');
  writeFileSync(file, original);
  const linked = join(ctx.dataDir, 'linked.md');
  linkSync(file, linked);
  const blocked = runMemoryHealthAdjustment({ ...ctx, now: START + DAY * 61 });
  assert.equal(blocked.deferred[0].reason, 'file_changed');
  assert.equal(get(id).status, 'active');
  assert.deepEqual(readFileSync(linked), original);
  unlinkSync(linked);
  const archive = runMemoryHealthAdjustment({ ...ctx, now: START + DAY * 62 });
  assert.equal(get(id).status, 'archived');
  writeFileSync(file, '仍需保留');
  const undo = rollbackMemoryRevision(archive.adjustments[0].revisionId, { ...ctx, now: START + DAY * 63 });
  assert.equal(undo.ok, true);
  assert.equal(undo.relocatedFrom, file);
  assert.equal(readFileSync(file, 'utf8'), '仍需保留');
  assert.deepEqual(readFileSync(get(id).filePath), original);
});

test('已审批记忆的两阶段提案从批准时间起算，拒绝草稿篡改、重复审批、旧版和新活动', t => {
  const { ctx, add, event, get } = setup(t);
  const [id, edit, used, pin] = ['审批', '修改', '使用', '置顶'].map(title => add(title));
  const run = d => runMemoryHealthAdjustment({ ...ctx, now: START + d * DAY });
  const first = run(90);
  assert.equal(first.proposals.length, 4);
  assert.equal(first.proposals[0].draftPayload.action, 'downgrade');
  assert.equal(get(id).tier, 'T1');
  const approve = (proposal, draft = proposal.draftPayload, day = 93) =>
    applyMemoryHealthProposal(draft, { ...ctx, now: START + DAY * day, proposalId: proposal.id });
  assert.equal(approve(first.proposals[0], { ...first.proposals[0].draftPayload, action: 'archive' }).ok, false);
  assert.equal(approve(first.proposals[0]).ok, true);
  assert.equal(approve(first.proposals[0]).ok, false);
  assert.equal(get(id).tier, 'T0');
  assert.equal(get(id).status, 'active');
  const decided = listInboxProposals({ ...ctx, status: 'approved' });
  assert.equal(decided.length, 1);
  assert.equal(decided[0].decidedMs, START + DAY * 93);
  const changeAt = { ...ctx, now: START + DAY * 92 };
  assert.equal(applyMemoryPatch(edit, { body: '新的内容' }, { actor: 'panel' }, changeAt).ok, true);
  assert.equal(applyMemoryPatch(pin, { pinned: true }, { actor: 'panel' }, changeAt).ok, true);
  event(used, 'used', 'new', { ts: START + 92 * DAY });
  for (const proposal of first.proposals.slice(1)) assert.equal(approve(proposal).ok, false);
  assert.equal(run(122).proposals.some(p => p.memoryId === id), false);
  const archive = run(123).proposals.find(p => p.memoryId === id);
  assert.equal(archive.draftPayload.action, 'archive');
  assert.equal(get(id).status, 'active');
  assert.equal(approve(archive, archive.draftPayload, 124).ok, true);
  assert.equal(get(id).status, 'archived');
  assert.equal(listMemoryRevisions(id, ctx)[0].actor, 'approval');
});

test('迟到使用重置归档等待，开局补注与误送不会算作使用', t => {
  const { ctx, instant, event, get, add } = setup(t);
  const id = instant();
  const other = add('仅开局');
  event(other, 'delivered', 'note', { channel: 'session_start', ts: START + DAY * 29 });
  const run = d => runMemoryHealthAdjustment({ ...ctx, now: START + d * DAY });
  assert.equal(run(30).proposals[0].memoryId, other);
  event(id, 'used', 'recent', { ts: START + DAY * 57 });
  run(60);
  assert.equal(get(id).status, 'active');
  assert.equal(get(id).health, 'observing');
  run(86);
  assert.equal(get(id).status, 'active');
  run(87);
  assert.equal(get(id).status, 'archived');
});

test('账本失败整批回滚和节流重试，索引被占用当天可补偿，撤销标记失败无副作用', t => {
  const { ctx, sql, add, event, get } = setup(t);
  const id = add('原子');
  event(id, 'corrected', 'error');
  sql(db => db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON memory_events
    WHEN new.event_type = 'health_adjusted' BEGIN SELECT RAISE(ABORT, 'blocked'); END;`));
  const opts = { ...ctx, now: START + DAY };
  assert.equal(runMemoryHealthAdjustment(opts).ok, false);
  assert.equal(get(id).tier, 'T1');
  assert.equal(listMemoryRevisions(id, ctx).length, 0);
  sql(db => db.exec('DROP TRIGGER refuse'));
  const index = getMemoryIndexPath('unit', ctx.dataDir);
  mkdirSync(index, { recursive: true });
  const result = runMemoryHealthAdjustment(opts);
  assert.equal(result.ok, true);
  assert.equal(result.indexPending, true);
  assert.equal(get(id).tier, 'T0');
  rmSync(index, { recursive: true });
  assert.equal(runMemoryHealthAdjustment(opts).indexPending, false);
  assert.deepEqual(readMemoryIndex('unit', ctx).entries, []);
  assert.equal(listMemoryRevisions(id, ctx).length, 1);
  const rev = result.adjustments[0].revisionId;
  sql(db => db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON memory_revisions
    WHEN new.action = 'health_rollback' BEGIN SELECT RAISE(ABORT, 'blocked'); END;`));
  assert.equal(rollbackMemoryRevision(rev, opts).ok, false);
  assert.equal(getMemoryRevision(rev, ctx).rolledBackMs, null);
  assert.equal(get(id).tier, 'T0');
  sql(db => db.exec('DROP TRIGGER refuse'));
  assert.equal(rollbackMemoryRevision(rev, opts).ok, true);
  assert.equal(get(id).tier, 'T1');
});

test('同名 worker 分两轮派工，补到的同批记忆沿用原归属，新批不能重复认领旧编号', t => {
  const { ctx, add, event } = setup(t);
  const a = add('一'), b = add('二');
  const dispatch = (id, ts) => event(id, 'delivered', '', {
    ts, parentConversationId: 'parent', channel: 'dispatch_brief', isSubsession: true, detail: { workerName: 'repeat' }
  });
  const opts = {
    ...ctx, now: START + DAY,
    resolveChildren: () => ['child-1', 'child-2'].map(conversationId => ({ conversationId, agentName: 'repeat' }))
  };
  dispatch(a, START + 1);
  assert.equal(backfillDispatchBriefConversations(opts).updated, 1);
  dispatch(b, START + 1);
  assert.equal(backfillDispatchBriefConversations(opts).updated, 1);
  dispatch(a, START + 2);
  assert.equal(backfillDispatchBriefConversations(opts).updated, 1);
  assert.deepEqual(listMemoryEvents(a, ctx).map(e => e.conversationId), ['child-2', 'child-1']);
  assert.equal(listMemoryEvents(b, ctx)[0].conversationId, 'child-1');
});

test('技术栈的最后一条被暂停后撤销，所有原工作区索引恢复且不跨到其他项目', t => {
  const { ctx, add, event } = setup(t);
  const id = add('栈', { scope: 'stack', stackTag: 'demo' });
  for (const key of ['one', 'two']) rebuildMemoryIndex(key, { ...ctx, stackTags: ['demo'] });
  rebuildMemoryIndex('other', ctx);
  event(id, 'corrected', 'case');
  const opts = { ...ctx, now: START + DAY };
  const { adjustments } = runMemoryHealthAdjustment(opts);
  assert.equal(readMemoryIndex('one', ctx).entries.length, 0);
  assert.equal(rollbackMemoryRevision(adjustments[0].revisionId, opts).ok, true);
  for (const key of ['one', 'two']) assert.deepEqual(readMemoryIndex(key, ctx).entries.map(e => e.id), [id]);
  assert.equal(readMemoryIndex('other', ctx).entries.length, 0);
});

test('同一触发器跨修订继续保留原始来源、行号和启用时间', t => {
  const { ctx, add, event } = setup(t);
  const id = add('启用时间');
  for (const cid of ['c1', 'c2']) event(id, 'missed', cid, {
    detail: { features: [{ kind: 'error_category', value: 'inline_script_syntax' }] }
  });
  const { adjustments } = runMemoryHealthAdjustment({ ...ctx, now: START + DAY });
  const first = getMemoryRevision(adjustments[0].revisionId, ctx).after.triggers[0];
  const patch = applyMemoryPatch(id, {
    triggerKinds: ['path'], triggers: [{ kind: 'path', value: 'src/*' }]
  }, { actor: 'model' }, { ...ctx, now: START + 2 * DAY });
  assert.equal(patch.ok, true);
  const updated = getMemoryRevision(patch.revisionId, ctx);
  assert.deepEqual(updated.after.triggers.find(t => t.kind === 'error_category'), first);
  assert.equal(updated.after.triggers.find(t => t.kind === 'path').createdMs, START + 2 * DAY);
});

test('审批状态写入失败不改变记忆、提案、修订或索引，随后可重试', t => {
  const { ctx, add, get, sql } = setup(t);
  const id = add('审批失败');
  const opts = { ...ctx, now: START + DAY * 30 };
  const { proposals } = runMemoryHealthAdjustment(opts);
  const initial = get(id);
  const index = readMemoryIndex('unit', ctx);
  const revisions = listMemoryRevisions(id, ctx);
  const approve = () => applyMemoryHealthProposal(proposals[0].draftPayload, { ...opts, proposalId: proposals[0].id });
  sql(db => db.exec(`CREATE TRIGGER block_decision BEFORE UPDATE ON evolution_inbox
    WHEN new.status = 'approved' BEGIN SELECT RAISE(ABORT, 'blocked'); END;`));
  assert.equal(approve().ok, false);
  assert.deepEqual(get(id), initial);
  assert.deepEqual(readMemoryIndex('unit', ctx), index);
  assert.deepEqual(listMemoryRevisions(id, ctx), revisions);
  assert.equal(listInboxProposals(ctx)[0].status, 'pending');
  sql(db => db.exec('DROP TRIGGER block_decision'));
  assert.equal(approve().ok, true);
  assert.equal(get(id).tier, 'T0');
});

test('自动调整后的正文编辑、命中次数与后来置顶不应被送达层撤销覆盖', t => {
  const { ctx, sql, instant, event, get } = setup(t);
  const id = instant();
  for (const cid of ['1', '2', '3']) event(id, 'held', cid);
  const [adjustment] = runMemoryHealthAdjustment({ ...ctx, now: START + DAY }).adjustments;
  assert.equal(get(id).rankScore, 1);
  const after = { ...ctx, now: START + DAY * 2 };
  assert.equal(applyMemoryPatch(id, { body: '用户手工更改', pinned: true }, { actor: 'panel' }, after).ok, true);
  sql(db => db.prepare('UPDATE project_memories SET hit_count=7 WHERE id=?').run(id));
  const beforeUndo = get(id);
  const bytes = readFileSync(beforeUndo.filePath);
  assert.equal(rollbackMemoryRevision(adjustment.revisionId, after).ok, true);
  assert.deepEqual(get(id), { ...beforeUndo, rankScore: 0, health: 'observing' });
  assert.deepEqual(readFileSync(beforeUndo.filePath), bytes);
});

test('两个隔离写者同刻运行，事务只提交一次，重启前后均需间隔一整天', async t => {
  const { ctx, add, event } = setup(t);
  const id = add('并发');
  event(id, 'corrected', 'conflict');
  const opts = { ...ctx, now: START + DAY };
  const module = new URL('../src/core/memory-health.mjs', import.meta.url).href;
  const code = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { runMemoryHealthAdjustment } = await import(workerData.module);
    parentPort.postMessage(runMemoryHealthAdjustment(workerData.opts));
  `;
  const run = () => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
      workerData: { opts, module }, execArgv: []
    });
    worker.once('error', reject);
    worker.once('message', resolve);
    worker.once('exit', code => { if (code) reject(new Error('写者退出失败')); });
  });
  const results = await Promise.all([run(), run()]);
  assert.equal(results.filter(r => r.ok && !r.skipped).length, 1);
  assert.equal(results.filter(r => r.reason === 'daily_limit').length, 1);
  assert.equal(listMemoryRevisions(id, ctx).length, 1);
  assert.equal(runMemoryHealthAdjustment({ ...ctx, now: START + 2 * DAY - 1 }).reason, 'daily_limit');
  assert.equal(runMemoryHealthAdjustment({ ...ctx, now: START + 2 * DAY }).skipped, false);
});

test('单条不完整账本不能触发自动归档或妨碍其他记忆，已撤销的纠正不再暂停', t => {
  const { ctx, sql, instant, add, event, get } = setup(t);
  const broken = instant();
  const other = add('独立');
  const undone = add('撤回');
  const change = applyMemoryPatch(undone, { body: '待修订' }, { reason: '已过时' }, { ...ctx, now: START + 1 });
  assert.equal(change.ok, true);
  assert.equal(rollbackMemoryRevision(change.revisionId, { ...ctx, now: START + 2 }).ok, true);
  event(undone, 'corrected', '', { detail: { revisionId: change.revisionId } });
  event(other, 'corrected', 'trusted');
  sql(db => db.prepare("UPDATE memory_events SET detail_json='{' WHERE memory_id=?").run(broken));
  const result = runMemoryHealthAdjustment({ ...ctx, now: START + DAY * 30 });
  assert.equal(result.ok, true);
  assert.equal(result.deferred[0].memoryId, broken);
  assert.equal(get(broken).tier, 'T1');
  assert.equal(get(other).tier, 'T0');
  assert.equal(get(undone).tier, 'T1');
});

test('遗漏证据按批准时间切分，不能用批准前的事实降级或误学', t => {
  const { ctx, sql, add, event, get } = setup(t);
  const pid = sql(db => db.prepare(`
    INSERT INTO evolution_inbox(created_ms, target_kind, title, rationale, draft_payload_json, dedupe_key, status, decided_ms)
    VALUES(?, 'memory_private', '候选', '示例', '{}', 'key', 'approved', ?)
  `).run(START, START + 40 * DAY).lastInsertRowid);
  const id = add('迟到批准', { sourceEvidence: { proposalId: Number(pid) } });
  for (const cid of ['a', 'b']) event(id, 'missed', cid, { ts: START + 35 * DAY });
  const result = runMemoryHealthAdjustment({ ...ctx, now: START + 45 * DAY });
  assert.equal(result.ok, true);
  assert.equal(result.proposals.length, 0);
  assert.equal(get(id).health, 'observing');
});

test('已对账的附加文件头也须保留，备份失败时不归档，恢复后按原始字节备份', t => {
  const { ctx, instant, get } = setup(t);
  const id = instant();
  const file = get(id).filePath;
  const content = readFileSync(file, 'utf8').replace('---\n', '---\ncustom: handwritten\n');
  writeFileSync(file, content);
  assert.equal(reconcileMemoryFiles({ ...ctx, now: START + 1 }).ok, true);
  const run = d => runMemoryHealthAdjustment({ ...ctx, now: START + DAY * d });
  run(30);
  assert.equal(get(id).tier, 'T0');
  const home = resolveTiangongHomeForData(ctx.dataDir);
  const state = join(home, 'state', 'memory-file-backups.json');
  mkdirSync(state, { recursive: true });
  const failed = run(60);
  assert.equal(failed.deferred[0]?.memoryId, id);
  assert.equal(get(id).status, 'active');
  assert.equal(readFileSync(file, 'utf8'), content);
  rmSync(state, { recursive: true });
  run(61);
  assert.equal(get(id).status, 'archived');
  const [entry] = JSON.parse(readFileSync(state, 'utf8')).items;
  assert.equal(readFileSync(entry.path, 'utf8'), content);
  assert.equal(entry.sourceHash, entry.digest);
});
