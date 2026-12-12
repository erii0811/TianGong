/**
 * 天工（TianGong）记忆修订与回滚边界回归测试
 * - 删除记忆时文件被占用：记入待删清单，对账补删，不以新编号复活；清单丢了也按修订历史识别；取代时删不掉的旧文件同样处理
 * - 撤销删除后写回同一路径的文件不被待删清单删掉；手工删文件后又放回来的仍按手工新增处理
 * - 撤销删除按原编号恢复时，创建时间、治理方式、命中、健康、置信度、排序分、来源证据、代码锚点原样写回
 * - 「已撤销」标记与恢复写入在同一个事务里：标记失败时整体不生效，重复撤销被拒；记忆已不在时不标记
 * - 全部为合成数据，使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { getMemoryRevision, listMemoryRevisions, listProjectMemories, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { forgetMemory, reconcileMemoryFiles, rollbackMemoryRevision, saveMemory, updateMemory } from '../src/core/memory-service.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const tempDirs = [];
function setup(prefix) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(base);
  const dataDir = join(base, 'plugin-data');
  const ws = join(base, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  return { base, dataDir, ws, ctx: { dataDir } };
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const busy = () => Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
const readPending = (home) => {
  const p = join(home, 'state', 'pending-memory-file-deletes.json');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};

test('删除记忆时文件被占用：记入待删清单，对账补删而不以新编号复活；待删清单丢了也按修订历史识别', () => {
  const env = setup('tg-rev-del-');
  const s = saveMemory({ type: 'project', title: '要删除的记忆', body: '这条应被删除', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  assert.equal(s.ok, true);
  const spy = spyFsPaths([s.filePath], { throwFor: (fn) => (fn === 'unlinkSync' ? busy() : null) });
  let f;
  try {
    f = forgetMemory({ id: s.id, reason: '用户要求删除' }, env.ctx);
  } finally {
    spy.restore();
  }
  assert.equal(f.ok, true);
  assert.ok(existsSync(s.filePath), '文件被占用没删掉');
  const home = resolveTiangongHomeForData(env.dataDir);
  assert.ok(existsSync(join(home, 'state', 'pending-memory-file-deletes.json')), '记入待删清单');

  const rec = reconcileMemoryFiles(env.ctx);
  assert.equal(rec.added, 0, '不当成手工新增');
  assert.equal(existsSync(s.filePath), false, '对账重试删除');
  assert.equal(listProjectMemories({ dataDir: env.dataDir }).filter((m) => m.title === '要删除的记忆').length, 0);

  // 待删清单丢失（如写清单时也失败）：按文件头编号对应的修订历史（已删除）补删
  const s2 = saveMemory({ type: 'project', title: '第二条', body: '同样会被删', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  const spy2 = spyFsPaths([s2.filePath, join(home, 'state')], { throwFor: (fn, p) => (fn === 'unlinkSync' && p === s2.filePath ? busy() : (p.includes('pending-memory-file-deletes') ? busy() : null)) });
  try {
    assert.equal(forgetMemory({ id: s2.id, reason: '用户要求删除' }, env.ctx).ok, true);
  } finally {
    spy2.restore();
  }
  assert.ok(existsSync(s2.filePath));
  const rec2 = reconcileMemoryFiles(env.ctx);
  assert.equal(rec2.added, 0);
  assert.equal(existsSync(s2.filePath), false);
});

test('取代旧记忆时旧文件删不掉：对账补删，不以新编号复活；待删清单也写不进时按修订历史识别', () => {
  const env = setup('tg-rev-sup-');
  const a = saveMemory({ type: 'project', title: '旧约定', body: '接口返回 code', why: '旧原因', howToApply: '旧条件', workspaceRoot: env.ws }, env.ctx);
  const spy = spyFsPaths([a.filePath], { throwFor: (fn) => (fn === 'unlinkSync' ? busy() : null) });
  let b;
  try {
    b = saveMemory({ type: 'project', title: '新约定', body: '接口统一返回 ok/data', why: '新原因', howToApply: '新条件', workspaceRoot: env.ws, supersedes: [a.id] }, env.ctx);
  } finally {
    spy.restore();
  }
  assert.deepEqual(b.superseded, [a.id]);
  assert.ok(existsSync(a.filePath));
  const rec = reconcileMemoryFiles(env.ctx);
  assert.equal(rec.added, 0);
  assert.equal(existsSync(a.filePath), false);
  const active = listProjectMemories({ dataDir: env.dataDir }).filter((m) => m.status === 'active').map((m) => m.title);
  assert.deepEqual(active, ['新约定']);

  // 旧文件删不掉、待删清单也写不进：被取代的记忆已归档，文件与修订快照里天工写过的版本一致，补删
  const c = saveMemory({ type: 'project', title: '再旧的约定', body: '接口返回 status', why: '旧原因', howToApply: '旧条件', workspaceRoot: env.ws }, env.ctx);
  const home = resolveTiangongHomeForData(env.dataDir);
  const spy2 = spyFsPaths([c.filePath, join(home, 'state')], { throwFor: (fn, p) => (fn === 'unlinkSync' && p === c.filePath ? busy() : (p.includes('pending-memory-file-deletes') ? busy() : null)) });
  try {
    assert.deepEqual(saveMemory({ type: 'project', title: '最新约定', body: '接口返回 result', why: '新原因', howToApply: '新条件', workspaceRoot: env.ws, supersedes: [c.id] }, env.ctx).superseded, [c.id]);
  } finally {
    spy2.restore();
  }
  assert.ok(existsSync(c.filePath));
  const rec2 = reconcileMemoryFiles(env.ctx);
  assert.equal(rec2.added, 0, '不以新编号复活');
  assert.equal(existsSync(c.filePath), false);
  assert.equal(listProjectMemories({ dataDir: env.dataDir }).filter((m) => m.title === '再旧的约定' && m.status === 'active').length, 0);
});

test('撤销删除时旧文件还在待删清单里：恢复后写回同一路径，对账只把它移出清单，不删恢复的记忆', () => {
  const env = setup('tg-rev-requeue-');
  const s = saveMemory({ type: 'project', title: '会被恢复', body: '恢复后继续生效', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  const spy = spyFsPaths([s.filePath], { throwFor: (fn) => (fn === 'unlinkSync' ? busy() : null) });
  let f;
  try {
    f = forgetMemory({ id: s.id, reason: '先删掉' }, env.ctx);
  } finally {
    spy.restore();
  }
  assert.equal(f.ok, true);
  const rb = rollbackMemoryRevision(f.revisionId, env.ctx);
  assert.equal(rb.ok, true);
  const restored = listProjectMemories({ dataDir: env.dataDir, ids: [s.id] })[0];
  assert.equal(restored.filePath, s.filePath, '按原编号恢复写回同一路径');

  const rec = reconcileMemoryFiles(env.ctx);
  assert.equal(rec.removed, 0);
  assert.equal(existsSync(s.filePath), true, '恢复的记忆文件不被待删清单删掉');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [s.id] })[0]?.status, 'active');
  const home = resolveTiangongHomeForData(env.dataDir);
  assert.equal(readPending(home).includes(basename(s.filePath)), false, '移出待删清单');
  assert.equal(reconcileMemoryFiles(env.ctx).removed, 0);
  assert.equal(existsSync(s.filePath), true);
});

test('手工删掉文件触发的删除：文件放回来时仍按手工新增处理，不当成没删掉的旧文件误删', () => {
  const env = setup('tg-rev-userrestore-');
  const s = saveMemory({ type: 'project', title: '用户放回', body: '用户从回收站放回的记忆', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  const text = readFileSync(s.filePath, 'utf8');
  rmSync(s.filePath);
  assert.equal(reconcileMemoryFiles(env.ctx).removed, 1);
  writeFileSync(s.filePath, text, 'utf8');
  const rec = reconcileMemoryFiles(env.ctx);
  assert.equal(rec.added, 1);
  assert.equal(rec.purgedLeftovers || 0, 0);
  assert.equal(existsSync(s.filePath), true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir }).filter((m) => m.title === '用户放回').length, 1);
});

test('删除时没删掉的文件之后被用户改过：移出待删清单，按手工新增处理，不删用户改过的内容', () => {
  const env = setup('tg-rev-edited-');
  const s = saveMemory({ type: 'project', title: '删后又改', body: '原正文', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  const spy = spyFsPaths([s.filePath], { throwFor: (fn) => (fn === 'unlinkSync' ? busy() : null) });
  try {
    assert.equal(forgetMemory({ id: s.id, reason: '用户要求删除' }, env.ctx).ok, true);
  } finally {
    spy.restore();
  }
  writeFileSync(s.filePath, readFileSync(s.filePath, 'utf8').replace('原正文', '用户在编辑器里改过的正文'), 'utf8');
  const rec = reconcileMemoryFiles(env.ctx);
  assert.equal(rec.purgedLeftovers || 0, 0);
  assert.equal(existsSync(s.filePath), true, '不删用户改过的内容');
  const home = resolveTiangongHomeForData(env.dataDir);
  assert.equal(readPending(home).includes(basename(s.filePath)), false);
  assert.equal(listProjectMemories({ dataDir: env.dataDir }).find((m) => m.title === '删后又改')?.guidance, '用户在编辑器里改过的正文');
});

test('撤销删除按原编号恢复：创建时间、治理方式、命中、健康、置信度、排序分与来源证据原样写回；旧快照缺字段时按经审批入库处理', () => {
  const env = setup('tg-rev-restore-');
  const s = saveMemory({ type: 'project', title: '接口约定', body: '统一返回 ok/data', why: '前端统一处理', howToApply: '新增接口时', workspaceRoot: env.ws }, { ...env.ctx, conversationId: 'conv-abc', now: 1700000000000 });
  const db = openEvolutionDb({ dataDir: env.dataDir });
  db.prepare("UPDATE project_memories SET hit_count = 7, last_hit_ms = 1700000500000, governance = 'approved', health = 'effective', confidence = 0.9, rank_score = 3, code_anchors_json = '[\"src/api.mjs\"]' WHERE id = ?").run(s.id);
  const cols = 'created_ms, governance, hit_count, last_hit_ms, health, confidence, rank_score, source_evidence_json, code_anchors_json, tier, review_due_ms';
  const pre = db.prepare(`SELECT ${cols} FROM project_memories WHERE id = ?`).get(s.id);
  db.close();
  const f = forgetMemory({ id: s.id, reason: '测试删除' }, env.ctx);
  const rb = rollbackMemoryRevision(f.revisionId, env.ctx);
  assert.equal(rb.ok, true);
  assert.equal(rb.memoryId, s.id);
  const db2 = openEvolutionDb({ dataDir: env.dataDir });
  const post = db2.prepare(`SELECT ${cols} FROM project_memories WHERE id = ?`).get(s.id);
  db2.close();
  assert.deepEqual({ ...post }, { ...pre }, '恢复前后字段一致');

  // 旧版本写下的快照没有这些字段：治理方式按经审批入库处理（不当成当场自动记下）
  const f2 = forgetMemory({ id: s.id, reason: '再删一次' }, env.ctx);
  const db3 = openEvolutionDb({ dataDir: env.dataDir });
  const rev = getMemoryRevision(f2.revisionId, { dataDir: env.dataDir });
  const legacySnap = { ...rev.before };
  for (const k of ['governance', 'createdMs', 'hitCount', 'lastHitMs', 'health', 'confidence', 'rankScore', 'sourceEvidence', 'codeAnchors']) delete legacySnap[k];
  db3.prepare('UPDATE memory_revisions SET before_json = ? WHERE id = ?').run(JSON.stringify(legacySnap), f2.revisionId);
  db3.close();
  assert.equal(rollbackMemoryRevision(f2.revisionId, env.ctx).ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [s.id] })[0].governance, 'approved');
});

test('「已撤销」标记与恢复写入同事务：标记失败时恢复整体不生效；已撤销的修订不能再撤销', () => {
  const env = setup('tg-rev-atomic-');
  const s = saveMemory({ type: 'project', title: '原子撤销', body: '正文', why: '原因说明', howToApply: '适用条件', workspaceRoot: env.ws }, env.ctx);
  const f = forgetMemory({ id: s.id, reason: '测试删除' }, env.ctx);
  const db = openEvolutionDb({ dataDir: env.dataDir });
  db.exec("CREATE TRIGGER block_mark BEFORE UPDATE OF rolled_back_ms ON memory_revisions BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
  db.close();
  const failed = rollbackMemoryRevision(f.revisionId, env.ctx);
  assert.equal(failed.ok, false);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [s.id] }).length, 0, '标记失败时不恢复');
  assert.equal(listMemoryRevisions(s.id, { dataDir: env.dataDir }).find((r) => r.id === f.revisionId).rolledBackMs, null);

  // 撤销新建（删除）与撤销修订（恢复为修订前快照）同样：标记失败时记忆不删、内容不变
  const created = saveMemory({ type: 'project', title: '撤销新建', body: '新建正文', why: '原因说明', howToApply: '适用条件', workspaceRoot: env.ws }, env.ctx);
  assert.equal(rollbackMemoryRevision(created.revisionId, env.ctx).ok, false);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [created.id] }).length, 1, '标记失败时不删');
  const u = updateMemory({ id: created.id, body: '修订后的正文', reason: '测试修订' }, env.ctx);
  assert.equal(u.ok, true);
  assert.equal(rollbackMemoryRevision(u.revisionId, env.ctx).ok, false);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [created.id] })[0].guidance, '修订后的正文', '标记失败时不改');
  assert.equal(getMemoryRevision(u.revisionId, { dataDir: env.dataDir }).rolledBackMs, null);

  const db2 = openEvolutionDb({ dataDir: env.dataDir });
  db2.exec('DROP TRIGGER block_mark;');
  db2.close();
  assert.equal(rollbackMemoryRevision(f.revisionId, env.ctx).ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [s.id] }).length, 1);
  assert.equal(rollbackMemoryRevision(f.revisionId, env.ctx).code, 'ALREADY_ROLLED_BACK');
  assert.equal(rollbackMemoryRevision(u.revisionId, env.ctx).ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [created.id] })[0].guidance, '新建正文');
  assert.equal(rollbackMemoryRevision(u.revisionId, env.ctx).code, 'ALREADY_ROLLED_BACK');
});

test('撤销修订时记忆已被删除：返回找不到，不把修订标成已撤销', () => {
  const env = setup('tg-rev-gone-');
  const s = saveMemory({ type: 'project', title: '会被删除', body: '原正文', why: '原因说明', howToApply: '适用条件', workspaceRoot: env.ws }, env.ctx);
  const u = updateMemory({ id: s.id, body: '新正文', reason: '测试修订' }, env.ctx);
  assert.equal(forgetMemory({ id: s.id, reason: '删掉' }, env.ctx).ok, true);
  const rb = rollbackMemoryRevision(u.revisionId, env.ctx);
  assert.equal(rb.ok, false);
  assert.equal(rb.code, 'NOT_FOUND');
  assert.equal(getMemoryRevision(u.revisionId, { dataDir: env.dataDir }).rolledBackMs, null);
});
