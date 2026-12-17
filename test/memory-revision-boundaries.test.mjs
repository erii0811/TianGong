/**
 * 天工（TianGong）记忆修订与回滚边界回归测试
 * - 删除记忆时文件被占用：记入待删清单，对账补删，不以新编号复活；清单丢了也按修订历史识别；取代时删不掉的旧文件同样处理
 * - 撤销删除后写回同一路径的文件不被待删清单删掉；手工删文件后又放回来的仍按手工新增处理
 * - 撤销删除按原编号恢复时，创建时间、治理方式、命中、健康、置信度、排序分、来源证据、代码锚点原样写回
 * - 「已撤销」标记与恢复写入在同一个事务里：标记失败时整体不生效，重复撤销被拒；记忆已不在时不标记
 * - W1R2-11：待删清单按原始字节比对，删除后被改过（含带 BOM 另存、超出解析上限）或读不出的文件不删；带 BOM 的手工修改照常对账
 * - W1R2-25：撤销删除时触发器行逐列原样写回（编号、证据来源、创建时间）；撤销修订恢复的触发器带回原证据来源
 * - W1R2-27：同名记忆已占唯一键时撤销删除、撤销修订、改标题都返回可读的冲突提示，不写任何数据；对账遇到重名不中断
 * - 全部为合成数据，使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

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

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const eacces = () => Object.assign(new Error('EACCES: simulated'), { code: 'EACCES' });

function forgetWhileBusy(env, s) {
  const spy = spyFsPaths([s.filePath], { throwFor: (fn) => (fn === 'unlinkSync' ? busy() : null) });
  try {
    assert.equal(forgetMemory({ id: s.id, reason: '用户要求删除' }, env.ctx).ok, true);
  } finally {
    spy.restore();
  }
  assert.ok(existsSync(s.filePath), '文件被占用没删掉');
}

const memoryByTitle = (env, title) => listProjectMemories({ dataDir: env.dataDir }).find((m) => m.title === title) || null;

test('W1R2-11 待删清单按原始字节比对：删除后被改过并以带 BOM 保存、改得超出解析上限、记入清单时读不出、重试时读不出的文件都不删', () => {
  const env = setup('tg-rev-rawhash-');
  const home = resolveTiangongHomeForData(env.dataDir);

  // 1. 删除后被用户改过、以带 BOM 的 UTF-8 保存：不删，移出清单，按手工新增入库（与不带 BOM 的对照组一致）
  const a = saveMemory({ type: 'project', title: '删后带BOM改写', body: '原正文甲', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  forgetWhileBusy(env, a);
  const edited = Buffer.concat([BOM, Buffer.from(readFileSync(a.filePath, 'utf8').replace('原正文甲', '用户后来改写的重要内容'), 'utf8')]);
  writeFileSync(a.filePath, edited);
  const rec1 = reconcileMemoryFiles(env.ctx);
  assert.equal(rec1.retriedDeletes, 0, '不删用户改过的文件');
  assert.equal(rec1.purgedLeftovers, 0);
  assert.ok(readFileSync(a.filePath).equals(edited), '用户改写的字节原样保留');
  assert.equal(readPending(home).includes(basename(a.filePath)), false, '移出待删清单');
  assert.equal(memoryByTitle(env, '删后带BOM改写')?.guidance, '用户后来改写的重要内容', '按手工新增入库');

  // 2. 删除后被改得超出解析上限（256KB）：不删；解析不了也不入库
  const b = saveMemory({ type: 'project', title: '删后改大', body: '原正文乙', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  forgetWhileBusy(env, b);
  const big = `${readFileSync(b.filePath, 'utf8')}\n${'用户追加的大段笔记。'.repeat(30000)}\n`;
  writeFileSync(b.filePath, big, 'utf8');
  const rec2 = reconcileMemoryFiles(env.ctx);
  assert.equal(rec2.retriedDeletes, 0);
  assert.equal(readFileSync(b.filePath, 'utf8'), big, '超出上限的用户文件不删');
  assert.equal(readPending(home).includes(basename(b.filePath)), false);

  // 3. 删除前已读不出时，连库行一起保留。旧版删除后留下的空哈希清单仍须能安全重试。
  const c = saveMemory({ type: 'project', title: '删时读不出', body: '原正文丙', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  const beforeDelete = spyFsPaths([c.filePath], { throwFor: (fn) => (fn === 'readFileSync' ? eacces() : null) });
  try {
    assert.equal(forgetMemory({ id: c.id, reason: '用户要求删除' }, env.ctx).code, 'FILE_BUSY');
  } finally {
    beforeDelete.restore();
  }
  assert.equal(memoryByTitle(env, '删时读不出')?.id, c.id);
  assert.ok(existsSync(c.filePath));
  assert.equal(readPending(home).includes(basename(c.filePath)), false);
  forgetWhileBusy(env, c);
  const legacy = JSON.parse(readPending(home));
  const entry = legacy.items.find((item) => item.memoryId === c.id);
  assert.ok(entry.contentHash);
  entry.contentHash = '';
  writeFileSync(join(home, 'state', 'pending-memory-file-deletes.json'), JSON.stringify(legacy, null, 2));
  assert.match(readPending(home), /"contentHash": ""/, '记入清单时没有哈希');
  writeFileSync(c.filePath, readFileSync(c.filePath, 'utf8').replace('原正文丙', '用户改过的丙'), 'utf8');
  const rec3 = reconcileMemoryFiles(env.ctx);
  assert.equal(rec3.retriedDeletes, 0);
  assert.ok(existsSync(c.filePath));
  assert.equal(memoryByTitle(env, '删时读不出')?.guidance, '用户改过的丙');

  // 4. 重试时读不出：不删、移出清单；读得出之后内容仍是天工写过的版本，按修订历史补删，不以新编号复活
  const d = saveMemory({ type: 'project', title: '重试时读不出', body: '原正文丁', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  forgetWhileBusy(env, d);
  const unreadable = spyFsPaths([d.filePath], { throwFor: (fn) => (fn === 'readFileSync' ? eacces() : null) });
  let rec4;
  try {
    rec4 = reconcileMemoryFiles(env.ctx);
  } finally {
    unreadable.restore();
  }
  assert.equal(rec4.retriedDeletes, 0, '读不出时不删');
  assert.ok(existsSync(d.filePath));
  assert.equal(readPending(home).includes(basename(d.filePath)), false);
  const rec5 = reconcileMemoryFiles(env.ctx);
  assert.equal(rec5.added, 0, '不以新编号复活');
  assert.equal(existsSync(d.filePath), false, '内容没被改过：按修订历史补删');
  assert.equal(memoryByTitle(env, '重试时读不出'), null);
});

test('W1R2-11 同类：待删清单被别的进程锁着、本轮没能核对内容时，对账不删清单里的文件，也不当成手工新增', () => {
  const env = setup('tg-rev-locked-');
  const home = resolveTiangongHomeForData(env.dataDir);
  const s = saveMemory({ type: 'project', title: '锁着时被改过', body: '原正文', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  forgetWhileBusy(env, s);
  writeFileSync(s.filePath, readFileSync(s.filePath, 'utf8').replace('原正文', '用户改过的正文'), 'utf8');
  const lockPath = join(home, 'state', 'pending-memory-file-deletes.json.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'other-process', at: Date.now() }));
  let rec;
  try {
    rec = reconcileMemoryFiles(env.ctx);
  } finally {
    rmSync(lockPath, { force: true });
  }
  assert.equal(rec.ok, true);
  assert.ok(existsSync(s.filePath), '没核对内容时不删');
  assert.equal(rec.added, 0, '仍在清单里：本轮不当成手工新增');
  // 锁释放后：核对出被改过，移出清单，按手工新增入库
  const rec2 = reconcileMemoryFiles(env.ctx);
  assert.equal(rec2.retriedDeletes, 0);
  assert.ok(existsSync(s.filePath));
  assert.equal(memoryByTitle(env, '锁着时被改过')?.guidance, '用户改过的正文');
});

test('W1R2-11 同类：手工以带 BOM 的 UTF-8 保存的记忆文件照常对账同步，之后被天工改写时用户的修改不丢；只是另存为带 BOM、内容没变时不记修订', () => {
  const env = setup('tg-rev-bomlive-');
  const s = saveMemory({ type: 'project', title: '带BOM编辑', body: '原正文', why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);
  const revisionsBefore = listMemoryRevisions(s.id, { dataDir: env.dataDir }).length;
  // 只另存为带 BOM：只同步内容哈希，不记修订
  writeFileSync(s.filePath, Buffer.concat([BOM, readFileSync(s.filePath)]));
  const r1 = reconcileMemoryFiles(env.ctx);
  assert.equal(r1.updated, 0);
  assert.equal(listMemoryRevisions(s.id, { dataDir: env.dataDir }).length, revisionsBefore, '内容没变不记修订');
  // 带 BOM 改正文：对账按文件内容修订（此前带 BOM 的文件被静默跳过）
  const editedText = readFileSync(s.filePath, 'utf8').replace(/^\uFEFF/, '').replace('原正文', '用户用记事本改过的正文');
  writeFileSync(s.filePath, Buffer.concat([BOM, Buffer.from(editedText, 'utf8')]));
  const r2 = reconcileMemoryFiles(env.ctx);
  assert.equal(r2.updated, 1);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [s.id] })[0].guidance, '用户用记事本改过的正文');
  // 之后模型修订这条记忆：在用户改过的内容上修订，文件按 UTF-8 无 BOM 重写，用户的修改不丢
  const u = updateMemory({ id: s.id, why: '补充的原因', reason: '补充原因' }, env.ctx);
  assert.equal(u.ok, true);
  const buf = readFileSync(s.filePath);
  assert.notDeepEqual([...buf.subarray(0, 3)], [...BOM]);
  assert.match(buf.toString('utf8'), /用户用记事本改过的正文/);
  assert.match(buf.toString('utf8'), /补充的原因/);
});

test('W1R2-25 撤销删除按原编号恢复：触发器行逐列原样写回（行编号、类别、取值、证据来源、创建时间）；撤销修订恢复的触发器带回原证据来源', () => {
  const env = setup('tg-rev-triggers-');
  const s = saveMemory({
    type: 'project', title: '接口约定', body: '统一返回 ok/data', why: '前端统一处理', howToApply: '新增接口时', workspaceRoot: env.ws,
    triggers: { keywords: ['接口', '返回值'], commands: ['npm run api'] }
  }, { ...env.ctx, conversationId: 'conv-abc', now: 1700000000000 });
  assert.equal(s.ok, true);
  const db = openEvolutionDb({ dataDir: env.dataDir });
  // 各行的证据来源与创建时间各不相同（模拟不同时间、不同来源补上的触发器）
  const ids = db.prepare('SELECT id FROM memory_triggers WHERE memory_id = ? ORDER BY id').all(s.id).map((r) => r.id);
  assert.equal(ids.length, 3);
  ids.forEach((id, i) => {
    db.prepare('UPDATE memory_triggers SET evidence_json = ?, created_ms = ? WHERE id = ?')
      .run(JSON.stringify({ from: i === 0 ? 'memory_save' : 'fingerprint_signal', conversationId: `conv-${i}`, categories: i === 2 ? ['pwsh_parser_error'] : [] }), 1700000000000 + i * 1000, id);
  });
  const pre = db.prepare('SELECT * FROM memory_triggers WHERE memory_id = ? ORDER BY id').all(s.id).map((r) => ({ ...r }));
  db.close();
  const f = forgetMemory({ id: s.id, reason: '测试删除' }, env.ctx);
  assert.equal(f.ok, true);
  const rb = rollbackMemoryRevision(f.revisionId, env.ctx);
  assert.equal(rb.ok, true);
  const db2 = openEvolutionDb({ dataDir: env.dataDir });
  const post = db2.prepare('SELECT * FROM memory_triggers WHERE memory_id = ? ORDER BY id').all(s.id).map((r) => ({ ...r }));
  db2.close();
  assert.deepEqual(post, pre, '触发器行逐列一致（行编号、类别、取值、证据来源、创建时间）');

  // 撤销修订：修订换掉了关键词，撤销后恢复的关键词带回原来的证据来源（不是空对象）
  const u = updateMemory({ id: s.id, triggers: { keywords: ['新关键词'] }, reason: '换关键词' }, env.ctx);
  assert.equal(u.ok, true);
  assert.equal(rollbackMemoryRevision(u.revisionId, env.ctx).ok, true);
  const db3 = openEvolutionDb({ dataDir: env.dataDir });
  const rows = db3.prepare('SELECT kind, value, evidence_json FROM memory_triggers WHERE memory_id = ?').all(s.id);
  db3.close();
  const evidenceOf = new Map(rows.map((r) => [r.value, r.evidence_json]));
  for (const v of ['接口', '返回值', 'npm run api']) {
    assert.equal(evidenceOf.get(v), pre.find((r) => r.value === v).evidence_json, `${v} 的证据来源原样恢复`);
  }
  assert.equal(evidenceOf.has('新关键词'), false);
});

test('W1R2-27 同名记忆已占唯一键：撤销删除、撤销修订与改标题都返回可读的冲突提示（哪条记忆占用、怎么处理），不写任何数据；对账遇到重名不中断', () => {
  const env = setup('tg-rev-conflict-');
  const noSqlite = (msg) => assert.doesNotMatch(String(msg || ''), /UNIQUE|constraint|SQLITE/i, '不带 SQLite 原文');
  const mem = (title, body) => saveMemory({ type: 'project', title, body, why: '测试原因', howToApply: '测试条件', workspaceRoot: env.ws }, env.ctx);

  // 1. 撤销删除：删掉之后又写了一条同名记忆
  const s = mem('会撞名的记忆', '原来的记忆');
  const f = forgetMemory({ id: s.id, reason: '删除' }, env.ctx);
  const n = mem('会撞名的记忆', '新写的同名记忆');
  assert.notEqual(n.id, s.id);
  const rb1 = rollbackMemoryRevision(f.revisionId, env.ctx);
  assert.equal(rb1.ok, false);
  assert.equal(rb1.code, 'CONFLICT');
  assert.equal(rb1.conflictMemoryId, n.id);
  assert.match(rb1.message, new RegExp(`#${n.id}「会撞名的记忆」`), '说明哪条记忆占用');
  assert.match(rb1.message, /改名或删除/, '说明怎么处理');
  noSqlite(rb1.message);
  assert.equal(getMemoryRevision(f.revisionId, { dataDir: env.dataDir }).rolledBackMs, null, '不标记已撤销');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [s.id] }).length, 0, '不恢复');
  assert.match(readFileSync(n.filePath, 'utf8'), /新写的同名记忆/, '新记忆的文件完好');
  // 腾出名字后再撤销：按原编号恢复
  assert.equal(forgetMemory({ id: n.id, reason: '腾出名字' }, env.ctx).ok, true);
  const rb2 = rollbackMemoryRevision(f.revisionId, env.ctx);
  assert.equal(rb2.ok, true);
  assert.equal(rb2.memoryId, s.id);

  // 2. 撤销修订：改名前的标题已被另一条新记忆占用
  const a = mem('甲方约定', '甲方正文');
  const u = updateMemory({ id: a.id, title: '乙方约定', reason: '改名' }, env.ctx);
  assert.equal(u.ok, true);
  const b = mem('甲方约定', '另一条甲方约定');
  const rb3 = rollbackMemoryRevision(u.revisionId, env.ctx);
  assert.equal(rb3.ok, false);
  assert.equal(rb3.code, 'CONFLICT');
  assert.equal(rb3.conflictMemoryId, b.id);
  noSqlite(rb3.message);
  assert.equal(getMemoryRevision(u.revisionId, { dataDir: env.dataDir }).rolledBackMs, null, '不标记已撤销');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [a.id] })[0].title, '乙方约定', '内容不变');

  // 3. memory_update 把标题改成另一条记忆的标题
  const u2 = updateMemory({ id: a.id, title: '甲方约定', reason: '改回原名' }, env.ctx);
  assert.equal(u2.ok, false);
  assert.equal(u2.code, 'CONFLICT');
  assert.equal(u2.conflictMemoryId, b.id);
  noSqlite(u2.message);

  // 4. 手工把记忆文件的标题改成同作用域另一条的标题：这一条本轮不回写，对账不中断，同一轮的手工新增照常入库
  writeFileSync(a.filePath, readFileSync(a.filePath, 'utf8').replace('name: 乙方约定', 'name: 甲方约定'), 'utf8');
  writeFileSync(join(dirname(a.filePath), 'hand-made.md'), '---\nname: 手工新增的记忆\ntype: project\n---\n\n手工写的正文\n', 'utf8');
  const rec = reconcileMemoryFiles(env.ctx);
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.titleConflicts, 1);
  assert.equal(rec.added, 1, '同一轮的手工新增照常入库');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [a.id] })[0].title, '乙方约定');
  assert.ok(memoryByTitle(env, '手工新增的记忆'));
});
