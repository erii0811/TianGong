import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getMemoryRevision, getProjectMemoryById, insertFrictionSignals, listMemoryEvents, listMemoryRevisions,
  openEvolutionDb, readMemoryIndex, recordMemoryEvents, recordMemoryHits, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import {
  applyMemoryPatch, getMemories, materializeMemoryFile, rollbackMemoryRevision, saveMemory, updateMemory
} from '../src/core/memory-service.mjs';
import { applyMemoryHealthProposal, runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import { runMemoryAttribution } from '../src/core/memory-attribution.mjs';
import { evaluateMemoryDeliveryPreInvocation } from '../src/modules/quota-guard/memory-delivery.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-w2-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'work');
  mkdirSync(workspaceRoot);
  const ws = workspaceHash(workspaceRoot);
  const at = (day = 0, ms = 0) => ({
    dataDir: join(root, 'data'), now: Date.UTC(2026, 0, 1) + day * 86_400_000 + ms,
    appDataDir: join(root, 'app'), workspaceRoots: new Map([[ws, workspaceRoot]])
  });
  const sql = fn => {
    const db = openEvolutionDb(at());
    try { return fn(db); } finally { db.close(); }
  };
  const save = (title, day = 0, extra = {}) => {
    const result = saveMemory({
      workspaceRoot, title, type: 'project', body: '运行兼容性检查', why: '确保兼容', howToApply: '更新时', ...extra
    }, at(day));
    assert.equal(result.ok, true, result.message);
    return result;
  };
  const event = (memoryId, eventType, cid, day = 0, extra = {}) => {
    const entry = { memoryId, eventType, conversationId: cid, workspaceHash: ws, ...extra };
    assert.equal(recordMemoryEvents([entry], at(day, 1)).inserted, 1);
  };
  const daily = day => {
    const result = runMemoryHealthAdjustment(at(day));
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(result.deferred, []);
    assert.equal(result.indexPending, false);
    return result;
  };
  const get = id => getProjectMemoryById(id, at());
  const index = () => readMemoryIndex(ws, at()).entries.map(m => [m.id, m.tier]);
  return { at, ws, workspaceRoot, save, sql, get, daily, event, index };
}

test('撤销旧排序保留按编号纠正、同日修订纠正和迟到的归因，置顶也不再补注', t => {
  const { at, ws, workspaceRoot, save, get, daily, event, index } = fixture(t);
  const ids = ['先归因', '新正文', '后归因', '正常对照'].map(title => save(title).id);
  for (const id of ids) for (const cid of ['one', 'two', 'three']) event(id, 'held', cid);
  const first = daily(1);
  assert.equal(first.adjustments.length, 4);
  const feedback = (id, time) => {
    assert.equal(insertFrictionSignals([{
      signalType: 'user_feedback', uid: 'case-' + id, ts: time, conversationId: 'session-' + id,
      workspaceHash: ws, target: 'still_wrong', payload: { quote: '记忆 #' + id + ' 已经过时，先不要沿用', category: 'still_wrong' }
    }], at(1, 500)).inserted, 1);
  };
  feedback(ids[0], at(1, 100).now);
  assert.equal(updateMemory({ id: ids[1], body: '更新后的项目约定', reason: '上个版本已过时' }, at(1, 100)).ok, true);
  assert.equal(runMemoryAttribution(at(1, 200)).ok, true);
  assert.equal(applyMemoryPatch(ids[0], { pinned: true }, { actor: 'panel' }, at(1, 250)).ok, true);
  const bytes = ids.map(id => readFileSync(get(id).filePath));
  for (const id of ids) {
    const rev = first.adjustments.find(a => a.memoryId === id);
    assert.equal(rollbackMemoryRevision(rev.revisionId, at(1, 300)).ok, true);
  }
  feedback(ids[2], at(0, 500).now);
  for (const day of [2, 3]) {
    assert.equal(runMemoryAttribution(at(day, -1)).ok, true);
    daily(day);
    assert.deepEqual(index(), [[ids[3], 'T1']]);
    assert.equal(get(ids[3]).health, 'observing');
    for (const id of ids.slice(0, 3)) {
      assert.equal(get(id).health, 'conflicted');
      assert.equal(get(id).tier, 'T0');
      assert.equal(listMemoryEvents(id, at()).filter(e => e.eventType === 'corrected').length, 1);
      assert.deepEqual(readFileSync(get(id).filePath), bytes[ids.indexOf(id)]);
    }
  }
  assert.equal(get(ids[0]).pinned, true);
  const settings = { enabled: true, modules: { quotaGuard: { enabled: true, evolution: { enabled: true, memoryRecallEnabled: true } } } };
  const result = evaluateMemoryDeliveryPreInvocation({
    conversationId: 'test-session', rootConversationId: 'test-session', workspaceRoot,
    invocationNum: 0, initialNumSteps: 1, lastUserInput: '开始'
  }, { ...at(3, 100), settings, agConfigRoot: join(workspaceRoot, 'cfg') });
  const message = result.injectSteps.map(s => s.systemMessage.systemMessage).join(' ');
  assert.deepEqual(ids.map(id => message.includes('#' + id + ' ')), [false, false, false, true]);
});

test('旧编号原位更正以及迟到的新证据继续参与判断，同一旧决定不会重放', t => {
  const { at, save, event, daily, get, sql } = fixture(t);
  const { id } = save('核对会话');
  for (const cid of ['one', 'two', 'three']) event(id, 'held', cid);
  const [effective] = daily(1).adjustments;
  assert.equal(rollbackMemoryRevision(effective.revisionId, at(2)).ok, true);
  assert.equal(daily(3).adjustments.length, 0);
  // 归因器在补齐会话归属后原位改写事件，编号并不会增加。
  sql(db => db.prepare("UPDATE memory_events SET event_type='failed' WHERE memory_id=? AND event_type='held'").run(id));
  daily(4);
  assert.equal(get(id).health, 'not_holding');
});

test('撤销纠正造成的暂停只排除该次纠正，反向撤销与再次纠正有效', t => {
  const { at, save, event, daily, get } = fixture(t);
  const { id } = save('临时暂停');
  event(id, 'corrected', 'first');
  const [first] = daily(1).adjustments;
  const undo = rollbackMemoryRevision(first.revisionId, at(1, 100));
  assert.equal(undo.ok, true);
  assert.equal(daily(2).adjustments.length, 0);
  const redo = rollbackMemoryRevision(undo.revisionId, at(2, 100));
  assert.equal(redo.ok, true);
  daily(3);
  assert.equal(get(id).health, 'conflicted');
  assert.equal(rollbackMemoryRevision(redo.revisionId, at(3, 100)).ok, true);
  assert.equal(daily(4).adjustments.length, 0);
  event(id, 'corrected', 'second', 2);
  daily(5);
  assert.equal(get(id).tier, 'T0');
  assert.equal(get(id).health, 'conflicted');
});

test('新正文仍隔离旧版证据，撤销旧排序不会顺带重启正文的闲置期', t => {
  const { at, save, event, daily, get } = fixture(t);
  const { id } = save('新版本');
  for (const cid of ['a', 'b', 'c']) event(id, 'held', cid);
  const [first] = daily(1).adjustments;
  event(id, 'corrected', 'old', 2);
  assert.equal(updateMemory({ id, body: '新正文', reason: '按新版流程执行' }, at(3)).ok, true);
  assert.equal(rollbackMemoryRevision(first.revisionId, at(5)).ok, true);
  daily(6);
  assert.equal(get(id).health, 'observing');
  daily(33);
  assert.equal(get(id).health, 'idle');
});

test('撤销事实失效后不重复记账，事实恢复再失效会重新标记', t => {
  const { at, ws, workspaceRoot, daily, get } = fixture(t);
  const { id } = upsertProjectMemory({
    workspaceHash: ws, scope: 'project_private', title: '配置文件约定', guidance: '按配置操作',
    sourceEvidence: { facts: [{ file: 'rules.txt' }] }
  }, at());
  const file = join(workspaceRoot, 'rules.txt');
  assert.equal(runMemoryAttribution(at(1, -1)).inserted, 1);
  const [broken] = daily(1).adjustments;
  assert.equal(get(id).health, 'outdated');
  assert.equal(rollbackMemoryRevision(broken.revisionId, at(1, 100)).ok, true);
  assert.equal(runMemoryAttribution(at(2, -1)).inserted, 0);
  assert.equal(daily(2).adjustments.length, 0);
  writeFileSync(file, 'ok');
  assert.equal(runMemoryAttribution(at(3, -1)).inserted, 1);
  daily(3);
  assert.equal(get(id).health, 'observing');
  unlinkSync(file);
  assert.equal(runMemoryAttribution(at(4, -1)).inserted, 1);
  daily(4);
  assert.equal(get(id).health, 'outdated');
});

test('旧格式撤销按原记录的事件和类型生效，不能挡住后来的纠正', t => {
  const { at, save, event, daily, get, sql } = fixture(t);
  const { id } = save('旧版调整');
  for (const cid of ['one', 'two', 'three']) event(id, 'held', cid);
  const [first] = daily(1).adjustments;
  const undo = rollbackMemoryRevision(first.revisionId, at(1, 100));
  assert.equal(undo.ok, true);
  sql(db => {
    db.prepare("UPDATE memory_revisions SET evidence_json=json_remove(evidence_json,'$.eventStamps') WHERE id=?").run(first.revisionId);
    db.prepare("UPDATE memory_revisions SET evidence_json=json_set(evidence_json,'$.lastEventId',99) WHERE id=?").run(undo.revisionId);
  });
  assert.equal(daily(2).adjustments.length, 0);
  event(id, 'corrected', 'late');
  daily(3);
  assert.equal(get(id).health, 'conflicted');
});

test('主动重记前已撤销的暂停不再拦截原闲置档位的恢复', t => {
  const { at, save, event, daily, get } = fixture(t);
  const { id } = save('曾有冲突');
  daily(30);
  event(id, 'corrected', 'one', 32);
  const [conflict] = daily(33).adjustments;
  assert.equal(get(id).health, 'conflicted');
  assert.equal(rollbackMemoryRevision(conflict.revisionId, at(34)).ok, true);
  save('曾有冲突', 59);
  daily(60);
  assert.equal(get(id).tier, 'T1');
  assert.equal(get(id).health, 'observing');
});

for (const route of ['即时重记', '面板新增', '新正文与触发器']) {
  test(route + '使闲置降档的在用记忆恢复原送达，重新等待两段完整的 30 天', t => {
    const { at, ws, workspaceRoot, save, get, daily, index } = fixture(t);
    const title = '同名项目';
    const { id } = save(title, 0, route === '面板新增' ? { triggers: { keywords: ['依赖'] } } : {});
    const [idle] = daily(30).adjustments;
    const m = get(id);
    const saved = route === '面板新增' ? materializeMemoryFile(null, {
      actor: 'panel', workspaceRoot, upsert: {
        workspaceHash: ws, title, guidance: m.guidance, why: m.why, howToApply: m.howToApply,
        scope: m.scope, memoryType: m.memoryType, status: 'active'
      }
    }, at(59)) : save(title, 59, route === '新正文与触发器' ? { body: '新检查', triggers: { keywords: ['依赖'] } } : {});
    assert.equal(saved.id, id);
    const expected = route === '即时重记' ? 'T1' : 'T2';
    assert.deepEqual(index(), [[id, expected]]);
    assert.equal(get(id).health, 'observing');
    assert.equal(get(id).createdMs, m.createdMs);
    assert.equal(get(id).governance, m.governance);
    const file = get(id).filePath;
    for (const day of [60, 88]) {
      daily(day);
      assert.deepEqual(index(), [[id, expected]]);
      assert.equal(existsSync(file), true);
    }
    daily(89);
    assert.equal(get(id).tier, 'T0');
    assert.equal(rollbackMemoryRevision(idle.revisionId, at(90)).code, 'CONFLICT');
    daily(118);
    assert.equal(get(id).status, 'active');
    const [archive] = daily(119).adjustments;
    assert.equal(get(id).status, 'archived');
    assert.equal(existsSync(file), false);
    assert.equal(rollbackMemoryRevision(archive.revisionId, at(120)).ok, true);
    daily(121);
    assert.equal(get(id).status, 'active');
    assert.equal(existsSync(get(id).filePath), true);
  });
}

test('同文保存不会清除冲突、解除面板 T0 或跳过置顶，使用和普通命中仍分别计时', t => {
  const { at, save, event, daily, get, index } = fixture(t);
  const titles = ['手动在先', '再次手动', '已纠正', '待处理纠正', '置顶', '用到', '普通命中', '主动修订'];
  const ids = titles.map(title => save(title).id);
  const panel = (id, patch, day) => assert.equal(applyMemoryPatch(id, patch, { actor: 'panel' }, at(day)).ok, true);
  panel(ids[0], { tier: 'T0' }, 2);
  event(ids[2], 'corrected', 'already');
  daily(30);
  panel(ids[1], { tier: 'T0' }, 40);
  event(ids[3], 'corrected', 'pending', 40);
  panel(ids[4], { pinned: true }, 40);
  for (const title of titles.slice(0, 5)) save(title, 59);
  assert.deepEqual(index(), [[ids[4], 'T1']]);
  assert.equal(getMemories({ ids: [ids[5]] }, at(59)).items.length, 1);
  assert.equal(recordMemoryHits([ids[6]], at(59)).updated, 1);
  event(ids[6], 'delivered', 'opening', 59, { channel: 'session_start' });
  assert.equal(updateMemory({ id: ids[7], body: '主动修订正文', reason: '更新说明' }, at(59)).ok, true);
  daily(60);
  for (const id of [...ids.slice(0, 4), ids[5], ids[7]]) {
    assert.equal(get(id).status, 'active');
    assert.equal(get(id).tier, 'T0');
  }
  assert.equal(get(ids[2]).health, 'conflicted');
  assert.equal(get(ids[3]).health, 'conflicted');
  assert.equal(get(ids[6]).status, 'archived');
  assert.equal(get(ids[4]).pinned, true);
  daily(89);
  assert.equal(get(ids[4]).status, 'active');
  assert.equal(get(ids[5]).status, 'archived');
});

test('重记后命中提醒只改变统计，撤销与反向撤销保留新增命中，手改正文仍受保护', t => {
  for (const archived of [false, true]) {
    const { at, save, daily, get, index } = fixture(t);
    const name = archived ? '重新启用归档' : '重新启用提醒';
    const { id } = save(name);
    daily(30);
    if (archived) daily(60);
    const original = get(id);
    const day = archived ? 61 : 59;
    const saved = save(name, day, { body: '重新确认的正文' });
    assert.equal(recordMemoryHits([id], at(day, 50)).updated, 1);
    const undo = rollbackMemoryRevision(saved.revisionId, at(day, 100));
    assert.equal(undo.ok, true, undo.message);
    assert.equal(get(id).guidance, original.guidance);
    assert.equal(get(id).status, original.status);
    assert.equal(get(id).hitCount, 1);
    assert.equal(get(id).lastHitMs, at(day, 50).now);
    assert.deepEqual(index(), []);
    // 旧的命中记录也可能在撤销之后才被归并。
    assert.equal(recordMemoryHits([id], at(day, 150)).updated, 1);
    const redo = rollbackMemoryRevision(undo.revisionId, at(day, 200));
    assert.equal(redo.ok, true, redo.message);
    assert.equal(get(id).guidance, '重新确认的正文');
    assert.equal(get(id).hitCount, 2);
    assert.equal(get(id).lastHitMs, at(day, 150).now);
    assert.deepEqual(index(), [[id, 'T1']]);
    const file = get(id).filePath;
    const edited = readFileSync(file, 'utf8') + '\n用户手动追加\n';
    writeFileSync(file, edited);
    assert.equal(rollbackMemoryRevision(redo.revisionId, at(day, 300)).code, 'CONFLICT');
    assert.equal(getMemoryRevision(redo.revisionId, at(day)).rolledBackMs, null);
    assert.equal(readFileSync(file, 'utf8'), edited);
  }
});

test('重新保存后可撤销、反向撤销，后续手动档位不能被旧操作覆盖', t => {
  const { at, save, daily, get, index } = fixture(t);
  const { id } = save('再次确认');
  daily(30);
  const original = get(id);
  const saved = save('再次确认', 59, { body: '修订后的正文' });
  const undo = rollbackMemoryRevision(saved.revisionId, at(59, 100));
  assert.equal(undo.ok, true);
  assert.equal(get(id).health, 'idle');
  assert.equal(get(id).guidance, original.guidance);
  assert.equal(get(id).filePath, original.filePath);
  assert.deepEqual(index(), []);
  const redo = rollbackMemoryRevision(undo.revisionId, at(59, 200));
  assert.equal(redo.ok, true);
  assert.equal(get(id).guidance, '修订后的正文');
  assert.deepEqual(index(), [[id, 'T1']]);
  assert.equal(applyMemoryPatch(id, { tier: 'T0' }, { actor: 'panel' }, at(59, 300)).ok, true);
  assert.equal(rollbackMemoryRevision(redo.revisionId, at(59, 400)).code, 'CONFLICT');
  assert.equal(getMemoryRevision(redo.revisionId, at(60)).rolledBackMs, null);
  assert.equal(get(id).tier, 'T0');
});

test('降档前同文保存重启观察，已批准的 T0 不能自动恢复，迟到审批也不能归档', t => {
  const { at, ws, save, daily, get } = fixture(t);
  const { id } = save('主动确认');
  const item = get(id);
  const { id: approved } = upsertProjectMemory({
    title: '审批治理', workspaceHash: ws, scope: item.scope, guidance: item.guidance,
    why: item.why, howToApply: item.howToApply, memoryType: item.memoryType, governance: 'approved'
  }, at(0));
  save(item.title, 29);
  const [downgrade] = daily(30).proposals;
  const approve = (p, day) => applyMemoryHealthProposal(p.draftPayload, { ...at(day), proposalId: p.id });
  assert.equal(approve(downgrade, 30).ok, true);
  assert.equal(get(id).tier, 'T1');
  daily(59);
  assert.equal(get(id).tier, 'T0');
  const [archive] = daily(60).proposals;
  assert.equal(archive.draftPayload.action, 'archive');
  save('审批治理', 61);
  assert.equal(get(approved).tier, 'T0');
  assert.equal(get(approved).governance, 'approved');
  assert.equal(approve(archive, 62).ok, false);
  assert.deepEqual(daily(63).proposals, []);
  assert.equal(get(approved).status, 'active');
  assert.equal(daily(91).proposals[0].draftPayload.action, 'archive');
  assert.equal(listMemoryRevisions(approved, at(91))[0].after.status, 'active');
});
