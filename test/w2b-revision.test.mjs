import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import { applyInboxProposalDecision, auditMemoryAnchors } from '../src/core/evolution-engine.mjs';
import {
  createInboxProposal, getMemoryRevision, getProjectMemoryById, listInboxProposals, listMemoryEvents,
  listMemoryRevisions, listRecentMemoryRevisions, openEvolutionDb, readMemoryIndex, recordMemoryEvents, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { applyMemoryHealthProposal, runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import {
  applyMemoryForget, applyMemoryPatch, materializeMemoryFile, rollbackMemoryRevision, saveMemory
} from '../src/core/memory-service.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-revision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'work');
  mkdirSync(workspaceRoot);
  const ws = workspaceHash(workspaceRoot);
  const at = day => ({ dataDir: join(root, 'data'), now: Date.UTC(2026, 0, 1) + day * 86_400_000 });
  const sql = fn => {
    const db = openEvolutionDb(at(0));
    try { return fn(db); } finally { db.close(); }
  };
  const save = (day, change = {}) => {
    const result = saveMemory({
      title: '依赖变更', body: '修改前先运行校验', type: 'project', why: '检查兼容性',
      howToApply: '更新依赖时', workspaceRoot, ...change
    }, { ...at(day), conversationId: 'session-' + day });
    assert.equal(result.ok, true, result.message);
    return result;
  };
  const daily = day => {
    const result = runMemoryHealthAdjustment(at(day));
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(result.deferred, []);
    return result;
  };
  const get = id => getProjectMemoryById(id, at(0));
  const index = () => readMemoryIndex(ws, at(0)).entries;
  return { at, sql, save, daily, get, index, workspaceRoot, ws };
}

function shifted(t) {
  const env = fixture(t);
  const { at, get, workspaceRoot, ws } = env;
  const anchor = { file: 'module.mjs', line: 1, snippet: 'export const value = 1' };
  const { id } = upsertProjectMemory({
    workspaceHash: ws, title: '代码位置', guidance: '最初的说明', codeAnchors: [anchor], scope: 'project_private'
  }, at(0));
  const move = line => {
    writeFileSync(join(workspaceRoot, anchor.file), '// moved\n'.repeat(line - 1) + anchor.snippet);
    const result = auditMemoryAnchors({ ...at(line), workspaceRoot, force: true });
    assert.equal(result.updatedLines, 1);
    assert.equal(get(id).codeAnchors[0].line, line);
    return listRecentMemoryRevisions({ ...at(line), kind: 'auto' })[0].revisionId;
  };
  return { ...env, id, anchor, move, first: move(2) };
}

test('撤销锚点校正只恢复锚点，保留后续手改、置顶、触发器与正文原件，反向撤销同样不访问文件', t => {
  const { at, id, get, anchor, first, workspaceRoot } = shifted(t);
  const edit = applyMemoryPatch(id, {
    body: '面板修订的正文', pinned: true, triggers: [{ kind: 'keyword', value: '打包' }]
  }, { actor: 'panel' }, at(3));
  assert.equal(edit.ok, true);
  const before = get(id);
  const bytes = readFileSync(before.filePath);
  const spy = spyFsPaths([before.filePath, workspaceRoot]);
  try {
    const undo = rollbackMemoryRevision(first, at(4));
    assert.equal(undo.ok, true);
    assert.deepEqual(get(id), { ...before, codeAnchors: [anchor] });
    const rev = getMemoryRevision(undo.revisionId, at(4));
    assert.equal(getMemoryRevision(first, at(4)).action, 'anchor_adjust');
    assert.equal(rev.action, 'anchor_rollback');
    assert.equal(rev.evidence.rollbackOf, first);
    assert.equal(rev.before.body, '面板修订的正文');
    assert.deepEqual(rev.after, { ...rev.before, codeAnchors: [anchor] });
    const [event] = listMemoryEvents(id, at(4));
    assert.equal(event.channel, 'rollback');
    assert.equal(event.detail.rollbackOf, first);
    assert.equal(event.detail.revisionId, rev.id);
    assert.equal(rollbackMemoryRevision(first, at(4)).code, 'ALREADY_ROLLED_BACK');
    assert.equal(rollbackMemoryRevision(undo.revisionId, at(5)).ok, true);
    assert.deepEqual(get(id), before);
  } finally { spy.restore(); }
  assert.deepEqual(spy.calls, []);
  assert.deepEqual(readFileSync(before.filePath), bytes);
});

test('两次锚点校正按逆序撤销，拒绝覆盖较新锚点，全程不生成正文文件', t => {
  const { at, id, get, anchor, first, move } = shifted(t);
  const second = move(3);
  const latest = get(id);
  assert.equal(rollbackMemoryRevision(first, at(4)).code, 'CONFLICT');
  assert.equal(getMemoryRevision(first, at(4)).rolledBackMs, null);
  assert.deepEqual(get(id), latest);
  assert.equal(rollbackMemoryRevision(second, at(5)).ok, true);
  assert.equal(get(id).codeAnchors[0].line, 2);
  assert.equal(rollbackMemoryRevision(first, at(6)).ok, true);
  assert.deepEqual(get(id), { ...latest, codeAnchors: [anchor] });
  assert.equal(get(id).filePath, '');
});

test('旧自动 update 锚点修订也只撤销锚点，账本写入失败时不写标记或改动其他字段', t => {
  const { at, id, get, sql, first, anchor } = shifted(t);
  sql(db => {
    db.prepare("UPDATE memory_revisions SET action='update' WHERE id=?").run(first);
    db.exec(`CREATE TRIGGER deny_rollback BEFORE INSERT ON memory_events
      WHEN NEW.channel='rollback' BEGIN SELECT RAISE(ABORT,'blocked'); END;`);
  });
  const before = get(id);
  assert.equal(rollbackMemoryRevision(first, at(4)).ok, false);
  assert.equal(getMemoryRevision(first, at(4)).rolledBackMs, null);
  assert.deepEqual(get(id), before);
  sql(db => db.exec('DROP TRIGGER deny_rollback'));
  assert.equal(rollbackMemoryRevision(first, at(5)).ok, true);
  assert.deepEqual(get(id), { ...before, codeAnchors: [anchor] });
});

for (const [name, initial, change, tier] of [
  ['相同内容', {}, {}, 'T1'],
  ['新内容与既有触发器', { triggers: { keywords: ['依赖'] } }, { body: '新的校验步骤' }, 'T2'],
  ['新加触发器', {}, { triggers: { keywords: ['依赖'] } }, 'T2'],
  ['清空触发器', { triggers: { keywords: ['依赖'] } }, { triggers: { keywords: [] } }, 'T1']
]) test('自动归档后同名重记恢复送达和两个完整的 30 天窗口，' + name, t => {
  const { at, save, get, daily, index } = fixture(t);
  const { id } = save(0, initial);
  const original = get(id);
  daily(30);
  const [archive] = daily(60).adjustments;
  assert.equal(get(id).status, 'archived');
  assert.equal(existsSync(original.filePath), false);
  const saved = save(61, change);
  assert.equal(saved.id, id);
  const active = get(id);
  assert.equal(active.status, 'active');
  assert.equal(active.health, 'observing');
  assert.equal(active.tier, tier);
  assert.equal(active.governance, original.governance);
  assert.deepEqual(active.sourceEvidence, original.sourceEvidence);
  assert.equal(active.createdMs, original.createdMs);
  assert.equal(active.guidance, change.body || original.guidance);
  assert.ok(readFileSync(active.filePath, 'utf8').includes(active.guidance));
  assert.deepEqual(index().map(m => [m.id, m.tier, m.health]), [[id, tier, 'observing']]);
  assert.equal(rollbackMemoryRevision(archive.revisionId, at(61)).code, 'CONFLICT');
  daily(62);
  daily(90);
  assert.deepEqual(get(id), active);
  assert.equal(index()[0].id, id);
  daily(91);
  assert.equal(get(id).tier, 'T0');
  assert.equal(get(id).status, 'active');
  assert.deepEqual(index(), []);
  daily(120);
  assert.equal(get(id).status, 'active');
  daily(121);
  assert.equal(get(id).status, 'archived');
  assert.equal(rollbackMemoryRevision(archive.revisionId, at(122)).code, 'CONFLICT');
  assert.equal(getMemoryRevision(archive.revisionId, at(122)).rolledBackMs, null);
});

test('撤销同名重记准确还原归档和原正文，再撤销归档及降档可恢复原送达', t => {
  const { at, save, get, daily, index } = fixture(t);
  const { id } = save(0);
  const original = get(id);
  const [idle] = daily(30).adjustments;
  const [archive] = daily(60).adjustments;
  const saved = save(61, { body: '提交前需要跑全量', triggers: { keywords: ['提交'] } });
  assert.equal(get(id).health, 'observing');
  const undo = rollbackMemoryRevision(saved.revisionId, at(62));
  assert.equal(undo.ok, true);
  assert.equal(get(id).status, 'archived');
  assert.equal(get(id).tier, 'T0');
  assert.equal(get(id).health, 'archived');
  assert.equal(get(id).guidance, original.guidance);
  assert.equal(existsSync(saved.filePath), false);
  assert.deepEqual(index(), []);
  assert.equal(rollbackMemoryRevision(archive.revisionId, at(63)).ok, true);
  assert.equal(rollbackMemoryRevision(idle.revisionId, at(64)).ok, true);
  assert.equal(get(id).tier, original.tier);
  assert.deepEqual(get(id).triggers, original.triggers);
  assert.equal(index()[0].id, id);
});

test('同名重记保留手工 T0 与冲突暂停，不得复用自动降档前的档位', t => {
  const { at, save, get, daily, index } = fixture(t);
  const { id } = save(0);
  assert.equal(applyMemoryPatch(id, { tier: 'T0' }, { actor: 'panel' }, at(1)).ok, true);
  daily(31);
  daily(61);
  assert.equal(get(id).status, 'archived');
  save(62);
  assert.equal(get(id).health, 'observing');
  assert.equal(get(id).tier, 'T0');
  daily(63);
  assert.equal(get(id).status, 'active');
  assert.deepEqual(index(), []);
  assert.equal(recordMemoryEvents([{ memoryId: id, eventType: 'corrected' }], at(64)).inserted, 1);
  daily(65);
  assert.equal(get(id).health, 'conflicted');
  save(66);
  assert.equal(get(id).health, 'conflicted');
  assert.equal(get(id).tier, 'T0');
  assert.deepEqual(index(), []);
  assert.equal(applyMemoryPatch(id, { status: 'archived' }, { actor: 'panel' }, at(67)).ok, true);
  save(68);
  daily(69);
  assert.equal(get(id).health, 'conflicted');
  assert.equal(get(id).tier, 'T0');
  assert.deepEqual(index(), []);
});

test('同名重记撤销遇后续正文修订应报冲突，保留新版本与撤销机会', t => {
  const { at, save, get, daily } = fixture(t);
  const { id } = save(0);
  daily(30);
  daily(60);
  const saved = save(61);
  const edit = applyMemoryPatch(id, { body: '修订后的内容' }, { actor: 'panel' }, at(62));
  assert.equal(edit.ok, true);
  const latest = get(id);
  assert.equal(rollbackMemoryRevision(saved.revisionId, at(63)).code, 'CONFLICT');
  assert.equal(getMemoryRevision(saved.revisionId, at(63)).rolledBackMs, null);
  assert.deepEqual(get(id), latest);
  assert.ok(readFileSync(latest.filePath, 'utf8').includes(latest.guidance));
});

test('撤销同名重记后再次重记，仍能找回闲置前档位', t => {
  const { at, save, get, daily, index } = fixture(t);
  const { id } = save(0);
  daily(30);
  daily(60);
  const saved = save(61);
  assert.equal(rollbackMemoryRevision(saved.revisionId, at(62)).ok, true);
  assert.equal(get(id).status, 'archived');
  assert.equal(save(63).id, id);
  daily(64);
  assert.equal(get(id).tier, 'T1');
  assert.equal(get(id).health, 'observing');
  assert.equal(index()[0].id, id);
});

test('撤销自动归档再反向撤销，随后同名重记仍恢复原档位和观察期', t => {
  const { at, save, get, daily, index } = fixture(t);
  const { id } = save(0);
  daily(30);
  const [archive] = daily(60).adjustments;
  const undo = rollbackMemoryRevision(archive.revisionId, at(61));
  assert.equal(undo.ok, true);
  assert.equal(rollbackMemoryRevision(undo.revisionId, at(62)).ok, true);
  assert.equal(get(id).status, 'archived');
  assert.equal(save(63).id, id);
  daily(64);
  assert.equal(get(id).tier, 'T1');
  assert.equal(get(id).health, 'observing');
  assert.equal(index()[0].id, id);
});

test('重记为无需定期复核的类型，不沿用归档项目已到期的旧复核日期', t => {
  const { save, get, daily } = fixture(t);
  const { id } = save(0);
  daily(30);
  daily(60);
  assert.equal(save(100, { type: 'feedback' }).id, id);
  daily(101);
  assert.equal(get(id).reviewDueMs, null);
  assert.equal(get(id).health, 'observing');
});

test('经审批降档与归档的项目记忆重记后仍按审批治理', t => {
  const { at, ws, save, get, daily } = fixture(t);
  const { id } = upsertProjectMemory({
    workspaceHash: ws, scope: 'project_private', title: '依赖变更', guidance: '已采纳建议',
    governance: 'approved', sourceEvidence: { source: 'proposal' }
  }, at(0));
  const approve = day => {
    const [proposal] = daily(day).proposals;
    assert.equal(applyMemoryHealthProposal(proposal.draftPayload, { ...at(day), proposalId: proposal.id }).ok, true);
  };
  approve(30);
  approve(60);
  assert.equal(get(id).status, 'archived');
  assert.equal(save(61).id, id);
  assert.equal(get(id).governance, 'approved');
  assert.equal(get(id).sourceEvidence.source, 'proposal');
  assert.equal(get(id).tier, 'T1');
  assert.equal(daily(91).proposals[0].draftPayload.action, 'downgrade');
  assert.equal(get(id).tier, 'T1');
});

function restoreArchived(route, { at, workspaceRoot, get }, id, extra = {}) {
  const { title, workspaceHash, scope, guidance, why, howToApply, memoryType } = get(id);
  if (route === '恢复生效') return applyMemoryPatch(id, { status: 'active' }, { actor: 'panel', source: 'panel' }, at(61));
  const draft = { guidance, why, howToApply, memoryType, ...extra };
  if (route === '面板新增') return materializeMemoryFile(null, {
    actor: 'panel', workspaceRoot, upsert: { scope, workspaceHash, title, status: 'active', ...draft }
  }, at(61));
  const proposal = createInboxProposal({
    targetKind: 'memory_private', title, workspaceHash, draftPayload: { ...draft, guidance: '已批准的新正文' }
  }, at(61));
  return applyInboxProposalDecision({ ...at(61), proposalId: proposal.id, decision: 'approved' });
}

for (const route of ['恢复生效', '面板新增', '同名审批']) {
  test(route + '后按原编号恢复送达并按治理方式开始新观察期', t => {
    const env = fixture(t);
    const { at, save, daily, get, index } = env;
    const { id } = save(0);
    const original = get(id);
    daily(30);
    const [archive] = daily(60).adjustments;
    const result = restoreArchived(route, env, id);
    assert.equal(result.ok, true, result.error || result.message);
    const restored = get(id);
    assert.equal(restored.status, 'active');
    assert.equal(restored.health, 'observing');
    assert.equal(restored.tier, 'T1');
    assert.equal(restored.governance, route === '同名审批' ? 'approved' : original.governance);
    assert.equal(restored.guidance, route === '同名审批' ? '已批准的新正文' : original.guidance);
    assert.equal(restored.createdMs, original.createdMs);
    assert.equal(restored.sourceEvidence.conversationId, original.sourceEvidence.conversationId);
    assert.equal(restored.sourceEvidence.proposalId, result.proposalId);
    assert.equal(listMemoryRevisions(id, at(61))[0].evidence.reactivatedArchiveId, archive.revisionId);
    assert.deepEqual(index().map(m => m.id), [id]);
    daily(62);
    daily(90);
    assert.deepEqual(get(id), restored);
    assert.ok(readFileSync(restored.filePath, 'utf8').includes(restored.guidance));
    const phase = daily(91);
    if (route === '同名审批') {
      assert.equal(phase.proposals[0].draftPayload.action, 'downgrade');
      assert.equal(get(id).tier, 'T1');
    } else {
      assert.equal(get(id).tier, 'T0');
      assert.equal(get(id).status, 'active');
      daily(121);
      assert.equal(get(id).status, 'archived');
    }
  });

  test(route + '后撤销再重做，档位、锚点、来源和审批治理随原修订恢复', t => {
    const env = fixture(t);
    const { at, get, save, daily, index } = env;
    const { id } = save(0, { triggers: { keywords: ['运行'] } });
    daily(30);
    daily(60);
    const archived = get(id);
    const result = restoreArchived(route, env, id, {
      codeAnchors: [{ file: 'sample.mjs', line: 1, snippet: 'const n = 1' }], keywords: ['依赖']
    });
    assert.equal(result.ok, true);
    const [rev] = listMemoryRevisions(id, at(61));
    const active = get(id);
    assert.equal(active.tier, 'T2');
    const undo = rollbackMemoryRevision(rev.id, at(62));
    assert.equal(undo.ok, true, undo.message);
    assert.deepEqual(get(id), { ...archived, updatedMs: at(62).now });
    assert.equal(existsSync(active.filePath), false);
    assert.deepEqual(index(), []);
    assert.equal(rollbackMemoryRevision(undo.revisionId, at(63)).ok, true);
    const after = get(id);
    assert.deepEqual(after, { ...active, updatedMs: at(63).now, contentHash: after.contentHash });
    assert.ok(readFileSync(after.filePath, 'utf8').includes(active.guidance));
    assert.equal(index()[0].tier, 'T2');
    daily(64);
    assert.equal(get(id).status, 'active');
  });
}

test('批准带情境触发器的同名提案，保留此前手工设置的 T0', t => {
  const env = fixture(t);
  const { at, get, save, daily, index } = env;
  const { id } = save(0);
  assert.equal(applyMemoryPatch(id, { tier: 'T0' }, { actor: 'panel' }, at(1)).ok, true);
  daily(31);
  daily(61);
  assert.equal(get(id).status, 'archived');
  const result = restoreArchived('同名审批', env, id, { triggers: [{ kind: 'keyword', value: '新依赖' }] });
  assert.equal(result.ok, true);
  daily(62);
  assert.equal(get(id).status, 'active');
  assert.equal(get(id).tier, 'T0');
  assert.equal(get(id).health, 'observing');
  assert.deepEqual(index(), []);
});

function prepareApproval(action, env) {
  const { at, get, save } = env;
  const { id } = save(0);
  const before = get(id), bytes = readFileSync(before.filePath);
  const body = '待审的新内容';
  const proposal = createInboxProposal({
    targetKind: action === 'memory_private' ? action : 'memory_update',
    workspaceHash: before.workspaceHash, title: before.title,
    draftPayload: action === 'memory_private' ? { guidance: body } :
      { action, memoryId: id, reason: '修订约定', patch: { body } }
  }, at(1));
  assert.ok(proposal.id > 0);
  return { id, before, bytes, proposal, body };
}

for (const action of ['memory_private', 'update', 'forget']) {
  test('驳回先提交时，迟到的 ' + action + ' 批准不得改变正文、账本、索引或终态', t => {
    const env = fixture(t);
    const { at, get, index, workspaceRoot } = env;
    const { id, before, bytes, proposal, body } = prepareApproval(action, env);
    assert.equal(applyInboxProposalDecision({ ...at(2), proposalId: proposal.id, decision: 'rejected' }).ok, true);
    const inbox = listInboxProposals(at(2));
    const revisions = listMemoryRevisions(id, at(2)), events = listMemoryEvents(id, at(2)), entries = index();
    const options = { approvalId: proposal.id, source: 'approval', actor: 'approval' };
    const result = action === 'memory_private'
      ? materializeMemoryFile(null, {
          proposalId: proposal.id, workspaceRoot, upsert: {
            title: before.title, scope: before.scope, workspaceHash: before.workspaceHash, guidance: body, status: 'active'
          }
        }, at(3))
      : action === 'update' ? applyMemoryPatch(id, { body }, options, at(3)) : applyMemoryForget(id, options, at(3));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CONFLICT');
    assert.deepEqual(listInboxProposals(at(3)), inbox);
    assert.deepEqual(get(id), before);
    assert.deepEqual(readFileSync(before.filePath), bytes);
    assert.deepEqual(listMemoryRevisions(id, at(3)), revisions);
    assert.deepEqual(listMemoryEvents(id, at(3)), events);
    assert.deepEqual(index(), entries);
  });

  test(action + ' 批准写入受阻时整体回滚，障碍解除后只提交一次', t => {
    const env = fixture(t);
    const { at, get, sql } = env;
    const { id, before, bytes, proposal, body } = prepareApproval(action, env);
    const approve = day => applyInboxProposalDecision({ ...at(day), proposalId: proposal.id, decision: 'approved' });
    sql(db => db.exec(`CREATE TRIGGER deny_approval BEFORE UPDATE OF status ON evolution_inbox
      WHEN NEW.status='approved' BEGIN SELECT RAISE(IGNORE); END;`));
    assert.equal(approve(2).ok, false);
    assert.equal(listInboxProposals(at(2))[0].status, 'pending');
    assert.deepEqual(get(id), before);
    assert.deepEqual(readFileSync(before.filePath), bytes);
    assert.equal(listMemoryRevisions(id, at(2)).length, 1);
    assert.equal(listMemoryEvents(id, at(2)).length, 1);
    sql(db => db.exec('DROP TRIGGER deny_approval'));
    assert.equal(approve(3).ok, true);
    assert.equal(approve(4).skipped, true);
    const [decided] = listInboxProposals(at(4));
    assert.equal(decided.status, 'approved');
    assert.equal(decided.decidedMs, at(3).now);
    assert.equal(listMemoryRevisions(id, at(4)).length, 2);
    assert.equal(listMemoryEvents(id, at(4)).length, 2);
    if (action === 'forget') {
      assert.equal(get(id), null);
      assert.equal(existsSync(before.filePath), false);
    } else {
      assert.equal(get(id).guidance, body);
      assert.ok(readFileSync(before.filePath, 'utf8').includes(body));
    }
  });
}
