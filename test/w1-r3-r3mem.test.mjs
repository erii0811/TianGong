/** W1R3-11 手工改名与删除的边界。仅在临时天工目录和项目目录运行。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listMemoryRevisions, listProjectMemories, openEvolutionDb, readMemoryIndex } from '../src/core/evolution-store.mjs';
import { forgetMemory, reconcileMemoryFiles, rollbackMemoryRevision, saveMemory } from '../src/core/memory-service.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-rename-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const ctx = { dataDir: join(base, 'data') };
  mkdirSync(ctx.dataDir);
  const sync = () => {
    const result = reconcileMemoryFiles(ctx);
    assert.equal(result.ok, true, result.error);
    return result;
  };
  const save = (title, project = 'one') => {
    const workspaceRoot = join(base, project);
    mkdirSync(workspaceRoot, { recursive: true });
    const saved = saveMemory({
      type: 'project', title, workspaceRoot, body: '文档正文', why: '便于核查', howToApply: '生成文档时',
      triggers: { keywords: ['导出文档'], commands: ['npm run docs'] }
    }, ctx);
    assert.equal(saved.ok, true, saved.message);
    const { id, filePath: path } = saved;
    const row = () => listProjectMemories({ ...ctx, ids: [id] })[0];
    const revisions = () => listMemoryRevisions(id, ctx);
    const triggers = () => {
      const db = openEvolutionDb({ ...ctx, readOnly: true });
      try {
        return db.prepare('SELECT * FROM memory_triggers WHERE memory_id = ? ORDER BY id').all(id);
      } finally {
        db.close();
      }
    };
    const initial = triggers();
    assert.equal(initial.length, 2);
    const workspaceHash = row().workspaceHash;
    const intact = (expectedPath) => {
      assert.equal(row()?.filePath, expectedPath);
      assert.equal(row().workspaceHash, workspaceHash);
      assert.deepEqual(triggers(), initial);
      const delivered = readMemoryIndex(workspaceHash, ctx).entries.find((item) => item.id === id);
      assert.equal(delivered?.filePath, expectedPath);
      assert.deepEqual(delivered.keywords, ['导出文档']);
      assert.deepEqual(delivered.commands, ['npm run docs']);
    };
    const renamed = join(dirname(path), 'moved-' + id + '.md');
    return { id, path, renamed, row, revisions, intact, bytes: readFileSync(path) };
  };
  return { ctx, sync, save };
}

for (const [name, damage] of [
  ['非法 UTF-8', (bytes) => Buffer.concat([bytes, Buffer.from([0xff])])],
  ['超过 256 KiB', (bytes) => Buffer.concat([bytes, Buffer.alloc(256 * 1024, 65)])],
  ['空文件', () => Buffer.alloc(0)],
  ['尚未写完的文件头', () => Buffer.from('---\nid: 1\nname: 约定\n')],
  ['标题和正文完整但编号损坏', (bytes) => Buffer.from(bytes.toString().replace('id: 1', 'id: ?'))],
  ['文件头存在两个编号', (bytes) => Buffer.from(bytes.toString().replace('id: 1', 'id: 42\nid: 1'))],
  ['文件头可读但正文未写完', (bytes) => Buffer.from(bytes.toString().split('文档正文')[0])]
]) {
  test('W1R3-11 改名后' + name + '，恢复后沿用原编号、修订与触发器', (t) => {
    const { save, sync } = setup(t);
    const m = save('导出约定');
    const before = m.revisions();
    renameSync(m.path, m.renamed);
    const damaged = damage(m.bytes);
    writeFileSync(m.renamed, damaged);
    for (let i = 0; i < 2; i += 1) {
      const result = sync();
      assert.deepEqual([result.removed, result.relinked, result.added], [0, 0, 0]);
      assert.ok(result.skipped > 0);
      assert.deepEqual(readFileSync(m.renamed), damaged);
      m.intact(m.path);
    }
    writeFileSync(m.renamed, m.bytes);
    assert.equal(sync().relinked, 1);
    m.intact(m.renamed);
    assert.deepEqual(m.revisions(), before);
    assert.equal(sync().relinked, 0);
  });
}

for (const [name, method, target] of [
  ['文件被占用', 'readFileSync', (p) => p],
  ['文件状态不可读', 'lstatSync', (p) => p],
  ['项目目录不可列举', 'readdirSync', dirname],
  ['项目根不可列举', 'readdirSync', (p) => dirname(dirname(p))]
]) {
  test('W1R3-11 改名后' + name + '，放行并保留原行等待重试', (t) => {
    const { save, sync } = setup(t);
    const m = save('文档指引');
    renameSync(m.path, m.renamed);
    const spy = spyFsPaths([target(m.renamed)], {
      throwFor: (fn) => fn === method ? Object.assign(new Error('暂时占用'), { code: 'EBUSY' }) : null
    });
    try {
      assert.equal(sync().removed, 0);
    } finally {
      spy.restore();
    }
    m.intact(m.path);
    assert.equal(sync().relinked, 1);
    m.intact(m.renamed);
  });
}

test('W1R3-11 同时改名分次恢复，未识别文件只延缓本目录删除，手工删除可撤销', (t) => {
  const { ctx, save, sync } = setup(t);
  const a = save('文档甲');
  const b = save('文档乙');
  const c = save('文档丙');
  const gone = save('同项目确实删除');
  const other = save('另一项目确实删除', 'two');
  for (const m of [a, b, c]) renameSync(m.path, m.renamed);
  writeFileSync(a.renamed, Buffer.from([0xff]));
  writeFileSync(b.renamed, '');
  writeFileSync(c.renamed, '\uFEFF' + c.bytes.toString().replace('文档正文', '手改正文'));
  unlinkSync(gone.path);
  unlinkSync(other.path);
  const first = sync();
  assert.deepEqual([first.removed, first.relinked, first.updated, first.encodingBlocked], [1, 1, 1, 1]);
  a.intact(a.path);
  b.intact(b.path);
  c.intact(c.renamed);
  assert.equal(c.row().guidance, '手改正文');
  assert.equal(c.revisions()[0].actor, 'file');
  gone.intact(gone.path);
  assert.equal(other.row(), undefined);
  writeFileSync(b.renamed, b.bytes);
  assert.equal(sync().relinked, 1);
  b.intact(b.renamed);
  gone.intact(gone.path);
  writeFileSync(a.renamed, a.bytes);
  const last = sync();
  assert.deepEqual([last.relinked, last.removed, last.added], [1, 1, 0]);
  a.intact(a.renamed);
  for (const m of [gone, other]) {
    assert.equal(m.row(), undefined);
    const rev = m.revisions()[0];
    assert.deepEqual([rev.action, rev.actor], ['forget', 'file']);
    assert.equal(rollbackMemoryRevision(rev.id, ctx).ok, true);
    m.intact(m.path);
    assert.ok(existsSync(m.path));
  }
  assert.equal(sync().removed, 0);
});

test('W1R3-11 原件缺失且同目录两个文件声明同一编号时不任取其一，不把另一份误收为新增', (t) => {
  const { ctx, save, sync } = setup(t);
  const m = save('约定');
  const copy = join(dirname(m.path), 'copy.md');
  renameSync(m.path, m.renamed);
  const changed = m.bytes.toString().replace('约定', '另一份约定').replace('文档正文', '另一份正文');
  writeFileSync(copy, changed);
  const result = sync();
  assert.deepEqual([result.relinked, result.added, result.removed], [0, 0, 0]);
  m.intact(m.path);
  assert.equal(listProjectMemories(ctx).length, 1);
  assert.equal(readFileSync(copy, 'utf8'), changed);
  assert.deepEqual(readFileSync(m.renamed), m.bytes);
  unlinkSync(copy);
  assert.equal(sync().relinked, 1);
  m.intact(m.renamed);
  // 已有原件时，用户由副本另写的普通新记忆仍可收录。
  writeFileSync(copy, changed);
  assert.equal(sync().added, 1);
  assert.equal(listProjectMemories(ctx).find((row) => row.filePath === copy).guidance, '另一份正文');
  m.intact(m.renamed);
});

test('W1R3-11 另一项目的同号文件不能接管缺失路径，移回原目录后恢复', (t) => {
  const { ctx, save, sync } = setup(t);
  const a = save('文档甲');
  const b = save('文档乙', 'two');
  const foreign = join(dirname(b.path), 'foreign.md');
  renameSync(a.path, foreign);
  const first = sync();
  assert.deepEqual([first.relinked, first.removed, first.added], [0, 0, 0]);
  assert.equal(listProjectMemories(ctx).length, 2);
  a.intact(a.path);
  b.intact(b.path);
  assert.deepEqual(readFileSync(foreign), a.bytes);
  renameSync(foreign, a.renamed);
  assert.equal(sync().relinked, 1);
  a.intact(a.renamed);
});

test('W1R3-11 撤销删除后另存的文件被改名，原路径的待删旧版本不能抢占编号', (t) => {
  const { save, sync, ctx } = setup(t);
  const m = save('文档约定');
  const spy = spyFsPaths([m.path], {
    throwFor: (fn) => fn === 'unlinkSync' ? Object.assign(new Error('暂时占用'), { code: 'EBUSY' }) : null
  });
  try {
    const removed = forgetMemory({ id: m.id, reason: '删除旧约定' }, ctx);
    assert.equal(removed.ok, true);
    assert.ok(existsSync(m.path));
    writeFileSync(m.path, '# 占用原路径');
    assert.equal(rollbackMemoryRevision(removed.revisionId, ctx).ok, true);
    const restored = m.row().filePath;
    assert.notEqual(restored, m.path);
    writeFileSync(m.path, m.bytes);
    renameSync(restored, m.renamed);
    writeFileSync(m.renamed, '');
    assert.equal(sync().relinked, 0);
    m.intact(restored);
  } finally {
    spy.restore();
  }
  writeFileSync(m.renamed, m.bytes);
  const next = sync();
  assert.deepEqual([next.retriedDeletes, next.relinked, next.removed], [1, 1, 0]);
  m.intact(m.renamed);
});

for (const [name, link] of [['硬链接', linkSync], ['符号链接', symlinkSync]]) {
  test('W1R3-11 改名文件变成自管' + name + '时不误删，解除后正常恢复', (t) => {
    const { save, sync } = setup(t);
    const m = save('文档约定');
    const twin = join(dirname(m.path), 'twin.txt');
    renameSync(m.path, twin);
    link(twin, m.renamed);
    assert.equal(sync().removed, 0);
    m.intact(m.path);
    assert.deepEqual(readFileSync(twin), m.bytes);
    unlinkSync(m.renamed);
    renameSync(twin, m.renamed);
    assert.equal(sync().relinked, 1);
    m.intact(m.renamed);
  });
}

test('W1R3-11 目录列出原件后发生改名，不能把这一轮的新旧读数拼成删除', (t) => {
  const { save, sync } = setup(t);
  const m = save('文档约定');
  const extra = join(dirname(m.path), 'extra.md');
  writeFileSync(extra, '# 手工补充\n\n其他说明');
  // 第一次读取走对账前的凭据清洗，第二次读取在枚举所有文件之后、处理缺失记录之前。
  let reads = 0;
  const spy = spyFsPaths([extra], {
    throwFor(fn) {
      if (fn === 'readFileSync' && ++reads === 2) renameSync(m.path, m.renamed);
    }
  });
  try {
    assert.equal(sync().removed, 0);
  } finally {
    spy.restore();
  }
  assert.ok(existsSync(m.renamed));
  m.intact(m.path);
  assert.equal(sync().relinked, 1);
  m.intact(m.renamed);
});
