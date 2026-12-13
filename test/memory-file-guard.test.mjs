/**
 * 手工修改与天工改写之间的数据保护。只操作临时天工目录。
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { createInboxProposal, listInboxProposals, listMemoryRevisions, listProjectMemories, openEvolutionDb } from '../src/core/evolution-store.mjs';
import {
  applyMemoryPatch, forgetMemory, getMemories, materializeMemoryFile, reconcileMemoryFiles,
  redactMemoryFileSecrets, rollbackMemoryRevision, saveMemory, updateMemory
} from '../src/core/memory-service.mjs';
import { readMemoryFileForModel } from '../src/core/memory-files.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const edit = '用户补充的未同步段落';
const gbk = Buffer.from('2320b2e2cad40a0ab2e2cad4', 'hex');
const busy = () => Object.assign(new Error('文件占用'), { code: 'EBUSY' });

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-file-guard-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const ctx = { dataDir: join(base, 'data') };
  const ws = join(base, 'project');
  mkdirSync(ws);
  mkdirSync(ctx.dataDir);
  const input = { type: 'project', title: '接口约定', body: '原始内容', why: '测试原因', howToApply: '测试时', workspaceRoot: ws };
  const s = saveMemory(input, ctx);
  assert.equal(s.ok, true, s.message);
  const { id, filePath: file } = s;
  const home = resolveTiangongHomeForData(ctx.dataDir);
  const row = () => listProjectMemories({ ...ctx, ids: [id] })[0];
  const revs = () => listMemoryRevisions(id, ctx);
  const modify = () => updateMemory({ id, howToApply: '调用接口时', reason: '补充适用条件' }, ctx);
  const forget = () => forgetMemory({ id, reason: '删除旧约定' }, ctx);
  const approve = () => {
    const p = createInboxProposal({
      workspaceHash: row().workspaceHash, targetKind: 'memory_private', title: input.title,
      rationale: '审批修订', draftPayload: { category: 'cmd_pattern', guidance: '批准后的内容' }
    }, ctx);
    return { result: applyInboxProposalDecision({ ...ctx, proposalId: p.id, decision: 'approved', workspaceRoot: ws }), proposalId: p.id };
  };
  const handEdit = () => {
    const bytes = Buffer.from(readFileSync(file, 'utf8').replace(input.body, edit));
    writeFileSync(file, bytes);
    return bytes;
  };
  const backups = () => readdirSync(join(home, 'backups'), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name)));
  return { base, home, ctx, ws, input, id, file, row, revs, modify, forget, approve, handEdit, backups };
}

for (const op of ['修订', '置顶', '调档', '同名保存', '审批', '补写文件', '删除', '取代', '归档']) {
  test('SB-01 手改未对账先补记修订，可撤销：' + op, (t) => {
    const { input, id, ctx, file, handEdit, revs, row, modify, approve, forget, backups } = setup(t);
    const bytes = handEdit();
    const call = {
      修订: modify,
      置顶: () => applyMemoryPatch(id, { pinned: true }, { actor: 'panel' }, ctx),
      调档: () => applyMemoryPatch(id, { tier: 'T2' }, { actor: 'panel' }, ctx),
      同名保存: () => saveMemory({ ...input, body: '新正文' }, ctx),
      审批: () => approve().result,
      补写文件: () => materializeMemoryFile(id, { actor: 'panel' }, ctx),
      删除: forget,
      取代: () => saveMemory({ ...input, title: '接替的新约定', supersedes: [id] }, ctx),
      归档: () => applyMemoryPatch(id, { status: 'archived' }, { actor: 'panel' }, ctx)
    };
    const result = call[op]();
    assert.equal(result.ok, true, JSON.stringify(result));
    const [latest, merged] = revs();
    assert.equal(merged.actor, 'file');
    assert.equal(merged.before.body, input.body);
    assert.equal(merged.after.body, edit);
    assert.equal(latest.before.body, edit);
    assert.equal(backups().filter((buf) => buf.equals(bytes)).length, 1);
    if (['置顶', '调档', '修订', '补写文件'].includes(op)) assert.ok(readFileSync(file, 'utf8').includes(edit));
    if (op === '同名保存') assert.equal(row().guidance, '新正文');
    if (op === '审批') assert.equal(row().guidance, '批准后的内容');
    assert.equal(rollbackMemoryRevision(latest.id, ctx).ok, true);
    assert.equal(row().guidance, edit);
    assert.ok(readFileSync(row().filePath, 'utf8').includes(edit));
    assert.equal(rollbackMemoryRevision(merged.id, ctx).ok, true);
    assert.equal(row().guidance, input.body);
  });
}

test('SB-01 手改撞名或丢失标题时阻止覆盖，保留原字节，同版本不重复备份', (t) => {
  const { input, ctx, file, modify, backups, revs } = setup(t);
  saveMemory({ ...input, title: '占用标题' }, ctx);
  const collision = readFileSync(file, 'utf8').replace(input.title, '占用标题');
  for (const next of [collision, '缺少标题的手写内容']) {
    writeFileSync(file, next);
    assert.equal(modify().code, 'CONFLICT');
    assert.equal(modify().code, 'CONFLICT');
    assert.equal(readFileSync(file, 'utf8'), next);
    assert.equal(backups().filter((b) => b.toString() === next).length, 1);
  }
  assert.equal(revs().length, 1);
});

test('SB-01 读手改被占用或备份被占用，不覆盖，不记失败的修订', (t) => {
  const { file, home, handEdit, modify, revs } = setup(t);
  const original = handEdit();
  for (const [path, fn] of [[file, 'readFileSync'], [join(home, 'backups'), 'writeFileSync']]) {
    const spy = spyFsPaths([path], { throwFor: (name) => name === fn ? busy() : null });
    try {
      assert.equal(modify().code, 'FILE_BUSY');
    } finally {
      spy.restore();
    }
    assert.deepEqual(readFileSync(file), original);
    assert.equal(revs().length, 1);
  }
});

test('SB-01 核对后编辑器再次保存，重命名前核对哈希，未提交的事务不改库', (t) => {
  const { file, modify, row, handEdit, revs } = setup(t);
  const second = Buffer.from(handEdit().toString().replace(edit, '编辑器又改了一次'));
  const spy = spyFsPaths([dirname(file)], { throwFor: (fn, path) => {
    if (fn === 'writeFileSync' && path.startsWith(file + '.') && path.endsWith('.tmp')) {
      writeFileSync(file, second);
    }
    return null;
  } });
  try {
    assert.equal(modify().code, 'CONFLICT');
  } finally {
    spy.restore();
  }
  assert.deepEqual(readFileSync(file), second);
  assert.equal(row().guidance, '原始内容');
  assert.equal(revs().length, 1);
});

test('SB-01 写修订失败不留下未提交的文件修改', (t) => {
  const { file, ctx, modify, revs } = setup(t);
  const before = readFileSync(file);
  const db = openEvolutionDb(ctx);
  db.exec("CREATE TRIGGER rev_fail BEFORE INSERT ON memory_revisions BEGIN SELECT RAISE(ABORT, '模拟写库失败'); END");
  db.close();
  assert.equal(modify().ok, false);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(revs().length, 1);
});

test('SB-01 手工加进来的凭据既不进入修订原文，也不复制到备份目录', (t) => {
  const { file, modify, revs, backups } = setup(t);
  const marker = 'Mz9qQ7h3v8N6';
  writeFileSync(file, readFileSync(file, 'utf8').replace('原始内容', '连接参数 DB_PASS=' + marker));
  assert.equal(modify().ok, true);
  assert.ok(!JSON.stringify(revs()).includes(marker));
  assert.ok(!readFileSync(file, 'utf8').includes(marker));
  assert.ok(backups().length > 0);
  assert.ok(backups().every((b) => !b.includes(marker)));
});

for (const [name, buf] of [
  ['GBK', gbk],
  ['UTF-16 LE', Buffer.from('\uFEFF# 标题\n正文', 'utf16le')],
  ['无 BOM 的 UTF-16', Buffer.from('# Test\n\n内容', 'utf16le')],
  ['含非法字节的 UTF-8 BOM', Buffer.from('efbbbf2320540a0aff', 'hex')],
  ['Big5', Buffer.from('2320b4fab8d50a0ab4fab8d5', 'hex')]
]) {
  test('SB-02 非 UTF-8 手改留原字节，暂停送达与改写，用户处理后恢复：' + name, (t) => {
    const { ctx, home, input, id, file, row, revs, backups, modify, forget } = setup(t);
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, buf);
    assert.equal(reconcileMemoryFiles(ctx).encodingBlocked, 1);
    assert.equal(readMemoryFileForModel(file), null);
    assert.equal(getMemories({ id }, ctx).items[0].body, input.body);
    assert.equal(modify().code, 'ENCODING_BLOCKED');
    assert.equal(applyMemoryPatch(id, { pinned: true }, { actor: 'panel' }, ctx).code, 'ENCODING_BLOCKED');
    assert.equal(forget().code, 'ENCODING_BLOCKED');
    assert.equal(rollbackMemoryRevision(revs()[0].id, ctx).code, 'ENCODING_BLOCKED');
    assert.equal(saveMemory({ ...input, title: '要取代旧约定', supersedes: [id] }, ctx).code, 'ENCODING_BLOCKED');
    assert.equal(listProjectMemories(ctx).length, 1);
    assert.equal(row().guidance, input.body);
    assert.equal(revs().length, 1);
    assert.deepEqual(readFileSync(file), buf);
    assert.equal(backups().filter((b) => b.equals(buf)).length, 1);
    const blocked = () => JSON.parse(readFileSync(join(home, 'state', 'memory-encoding-blocked.json'), 'utf8')).items;
    assert.equal(blocked()[0].memoryId, id);
    assert.deepEqual(readFileSync(blocked()[0].backupPath), buf);
    writeFileSync(file, good.replace(input.body, edit));
    assert.equal(reconcileMemoryFiles(ctx).updated, 1);
    assert.deepEqual(blocked(), []);
    assert.equal(revs()[0].actor, 'file');
    assert.equal(row().guidance, edit);
    assert.equal(modify().ok, true);
  });
}

test('SB-02 审批遇到非 UTF-8 原文件，提案仍待批，不先提交库内覆盖', (t) => {
  const { ctx, file, approve, row, revs } = setup(t);
  writeFileSync(file, gbk);
  const { result, proposalId } = approve();
  assert.equal(result.ok, false);
  assert.equal(listInboxProposals({ ...ctx, status: 'pending' }).find((p) => p.id === proposalId)?.status, 'pending');
  assert.equal(row().guidance, '原始内容');
  assert.equal(revs().length, 1);
  assert.deepEqual(readFileSync(file), gbk);
});

test('SB-02 手工新增非 UTF-8 文件不入库，用户改为 UTF-8 后再收录', (t) => {
  const { ctx, file, backups } = setup(t);
  const extra = join(dirname(file), 'extra.md');
  writeFileSync(extra, gbk);
  const result = reconcileMemoryFiles(ctx);
  assert.equal(result.encodingBlocked, 1);
  assert.equal(result.added, 0);
  assert.equal(backups().filter((b) => b.equals(gbk)).length, 1);
  writeFileSync(extra, '# 新记忆\n\n正文。');
  assert.equal(reconcileMemoryFiles(ctx).added, 1);
});

test('SB-02 非 UTF-8 中疑似凭据不复制明文，不允许覆盖原件', (t) => {
  const { ctx, file, home, modify } = setup(t);
  const marker = 'nN3r9jV5yy9X';
  const bytes = Buffer.concat([gbk, Buffer.from('\nDB_PASS=' + marker)]);
  writeFileSync(file, bytes);
  assert.equal(reconcileMemoryFiles(ctx).encodingBlocked, 1);
  assert.equal(modify().code, 'ENCODING_BLOCKED');
  assert.deepEqual(readFileSync(file), bytes);
  const item = JSON.parse(readFileSync(join(home, 'state', 'memory-encoding-blocked.json'), 'utf8')).items[0];
  assert.equal(item.backupPath, '');
  assert.ok(!JSON.stringify(item).includes(marker));
});

for (const pending of [false, true]) {
  test('SB-03 撤销删除另选空路径，不覆盖已被收录的手工文件：' + (pending ? '待删后改写' : '删除后重建'), (t) => {
    const { ctx, file, id, forget, row } = setup(t);
    const spy = pending ? spyFsPaths([file], { throwFor: (fn) => fn === 'unlinkSync' ? busy() : null }) : null;
    let removed;
    try {
      removed = forget();
    } finally {
      spy?.restore();
    }
    const user = '# 另一个标题\n\n这份内容不能被覆盖';
    writeFileSync(file, user);
    assert.equal(reconcileMemoryFiles(ctx).added, 1);
    const result = rollbackMemoryRevision(removed.revisionId, ctx);
    assert.equal(result.ok, true);
    assert.equal(readFileSync(file, 'utf8'), user);
    assert.equal(result.relocatedFrom, file);
    assert.notEqual(row().filePath, file);
    assert.equal(listProjectMemories(ctx).find((m) => m.id !== id).filePath, file);
    assert.equal(reconcileMemoryFiles(ctx).titleConflicts, 0);
  });
}

for (const level of ['项目', '项目根', '记忆根']) {
  test('SB-04 ' + level + '目录联接被视作自管，不改写、清洗或删除目标', (t) => {
    const { ctx, file, base, home, input, modify, forget, row } = setup(t);
    const dir = level === '项目' ? dirname(file) : join(home, 'memory', ...(level === '项目根' ? ['projects'] : []));
    const moved = join(base, 'sync');
    renameSync(dir, moved);
    symlinkSync(moved, dir, 'junction');
    const user = readFileSync(file, 'utf8').replace(input.body, 'DB_PASS=V13bn6r8Zty9');
    writeFileSync(file, user);
    assert.equal(modify().code, 'FILE_LINKED');
    assert.equal(forget().code, 'FILE_LINKED');
    assert.equal(saveMemory({ ...input, title: '额外记忆' }, ctx).ok, false);
    assert.equal(redactMemoryFileSecrets(ctx).files, 0);
    assert.equal(reconcileMemoryFiles(ctx).updated, 0);
    assert.equal(readFileSync(file, 'utf8'), user);
    assert.equal(row().guidance, input.body);
    assert.equal(readdirSync(dirname(file)).filter((p) => p.endsWith('.md')).length, 2);
  });
}

for (const kind of ['符号链接', '硬链接']) {
  const link = kind === '符号链接' ? (source, dest) => symlinkSync(source, dest, 'file') : linkSync;
  test('SB-11 记忆文件为' + kind + '时，修订与删除不拆链接', (t) => {
    const { base, file, modify, forget, ctx } = setup(t);
    const copy = join(base, basename(file));
    renameSync(file, copy);
    link(copy, file);
    assert.equal(modify().code, 'FILE_LINKED');
    assert.equal(forget().code, 'FILE_LINKED');
    assert.equal(reconcileMemoryFiles(ctx).removed, 0);
    assert.ok(lstatSync(file).isSymbolicLink() || lstatSync(file).nlink > 1);
    assert.equal(readFileSync(file, 'utf8'), readFileSync(copy, 'utf8'));
  });

  test('SB-11 config.json 为' + kind + '时，更新不拆链接', (t) => {
    const { base, home } = setup(t);
    const target = join(home, 'config.json');
    const copy = join(base, 'config-user.json');
    writeFileSync(copy, '{}');
    if (existsSync(target)) unlinkSync(target);
    link(copy, target);
    const res = updateTiangongConfig({ projectId: 'demo' }, home);
    assert.equal(res.ok, false);
    assert.match(res.message, /链接/);
    assert.ok(lstatSync(target).isSymbolicLink() || lstatSync(target).nlink > 1);
    assert.equal(readFileSync(copy, 'utf8'), '{}');
  });
}
