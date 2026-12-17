import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readEvents } from '../src/core/events.mjs';
import {
  applyExternalImportOps, getMemoryIndexPath, insertMemoryRowInTx, listMemoryRevisions, listProjectMemories, readMemoryIndex,
  rebuildMemoryIndex, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import {
  getExternalImportStatePath, getExternalSourceStatus, linkExternalProject, readExternalImportState,
  setExternalSourceEnabled, syncExternalSource
} from '../src/core/external-sources.mjs';
import { getMemories, searchMemoryEntries } from '../src/core/memory-service.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const title = '合成来源验收';
const doc = '# ' + title + '\n\n变更前的内容。\n';
const changed = doc + '补充发布步骤。\n';
const windows = process.platform === 'win32';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-r4-ext-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const ws = join(root, 'workspace');
  const cfg = join(root, 'source');
  const projects = join(cfg, 'projects');
  const key = 'zz-project';
  const dir = join(projects, key, 'memory');
  for (const p of [dataDir, ws, dir]) mkdirSync(p, { recursive: true });
  writeFileSync(join(dataDir, 'settings.json'), '{"modules":{"devServers":{"autoEnableCdp":false}}}');
  const file = join(dir, 'zz-tail.md');
  const opts = { dataDir, workspaceRoots: [ws], adapterOpts: { claudeConfigDir: cfg } };
  const sync = (extra = {}) => syncExternalSource('claude', { ...opts, ...extra });
  const rows = () => listProjectMemories({ dataDir, sourceType: 'external' }).sort((a, b) => a.id - b.id);
  const state = getExternalImportStatePath('claude', opts);
  const home = resolveTiangongHomeForData(dataDir);
  const hash = workspaceHash(ws);
  writeFileSync(file, doc);
  assert.equal(linkExternalProject('claude', key, ws, opts).ok, true);
  assert.equal(setExternalSourceEnabled('claude', true, opts).ok, true);
  assert.equal(sync().counts.imported, 1);
  const [first] = rows();
  assert.equal(first.workspaceHash, hash);
  return { dataDir, ws, cfg, projects, key, dir, file, opts, sync, rows, state, home, hash, first };
}

function addNames(dir, n) {
  for (let i = 0; i < n; i++) writeFileSync(join(dir, 'a-' + i + '.md'), '');
}

test('W1R4-20 文件名大小写变化落在千项页外，Windows 原编号仍送达，POSIX 按新文件处理', (t) => {
  const f = fixture(t);
  const next = join(f.dir, 'zz-TAIL.md');
  renameSync(f.file, next);
  addNames(f.dir, 1000);
  const first = f.sync();
  assert.equal(first.counts.files, 1000);
  assert.equal(first.counts.deleted, windows ? 0 : 1);
  assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, windows ? 1 : 0);
  assert.equal(getExternalSourceStatus('claude', f.opts).counts.imported, windows ? 1 : 0);
  writeFileSync(next, changed);
  const second = f.sync();
  assert.equal(second.counts.updated, windows ? 1 : 0);
  assert.equal(second.counts.imported, windows ? 0 : 1);
  assert.equal(f.rows().length, windows ? 1 : 2);
  assert.equal(f.rows().at(-1).guidance.includes('补充发布步骤'), true);
  assert.equal(readEvents(f.opts).filter((e) => e.rule === 'claude_source_deleted').length, windows ? 0 : 1);
});

test('W1R4-20 项目名大小写改变后跨两千目录分页，保留 Windows 手工关联并能解除', (t) => {
  const f = fixture(t);
  const key = 'zz-PROJECT';
  renameSync(dirname(f.dir), join(f.projects, key));
  for (let i = 0; i < 2000; i++) mkdirSync(join(f.projects, 'a-' + i, 'memory'), { recursive: true });
  assert.equal(f.sync().counts.deleted, windows ? 0 : 1);
  assert.equal(f.sync().counts.unlinkedProjects, windows ? 0 : 1);
  assert.equal(f.rows().at(-1).workspaceHash, windows ? f.hash : '');
  assert.equal(linkExternalProject('claude', key, '', f.opts).ok, true);
  assert.equal(f.sync().counts.deleted, 0);
  assert.equal(f.sync().counts.unlinkedProjects, 1);
});

test('W1R4-21 同一事务及跨轮写入共用 Windows 路径键，大小写与斜杠变化仍更新原编号', (t) => {
  const f = fixture(t);
  const write = (...refs) => applyExternalImportOps(refs.map((externalRef, i) => ({
    op: 'upsert',
    record: { externalRef, title, body: doc + i, memoryType: 'project', workspaceHash: f.hash, contentHash: String(i) }
  })), { ...f.opts, importer: 'claude' }).results;
  const [a, b] = write('C:/demo/memory/Note.md', 'c:\\Demo\\memory\\note.md');
  const [c] = write('C:/demo/Memory/NOTE.md');
  assert.equal(a.created, true);
  assert.deepEqual([b.id, c.id], [a.id, a.id]);
  assert.equal(f.rows().length, 2);
});

function legacyDuplicate(f) {
  const { first } = f;
  const duplicate = withEvolutionWriteTransaction((db) => insertMemoryRowInTx(db, {
    ...first, title: title + '旧副本', guidance: '合成历史副本', contentHash: 'old',
    externalRef: windows ? join(f.dir, 'zz-TAIL.md') : f.file,
    sourceEvidence: { ...first.sourceEvidence, fileName: 'zz-TAIL.md' }
  }), f.opts);
  assert.equal(duplicate.skipped, false);
  assert.equal(f.rows().length, 2);
  rebuildMemoryIndex(f.hash, f.opts);
  assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 2);
  return [first.id, duplicate.value];
}

for (const operation of ['关闭', '卸载', '删除']) {
  test('W1R4-21 既有重复来源全部随' + operation + '停送，配置随后损坏也不复活', (t) => {
    const f = fixture(t);
    const ids = legacyDuplicate(f);
    if (operation === '删除') unlinkSync(f.file);
    if (operation === '卸载') renameSync(f.cfg, f.cfg + '-gone');
    const result = operation === '关闭' ? setExternalSourceEnabled('claude', false, f.opts) : f.sync();
    assert.equal(result.ok, true);
    writeFileSync(join(f.home, 'config.json'), '{');
    const spy = spyFsPaths([f.cfg]);
    try {
      assert.equal(f.sync().reason, 'config_unreadable');
      assert.deepEqual(getMemories({ ids }, f.opts).missing, ids);
      assert.deepEqual(searchMemoryEntries({ query: title, workspaceRoot: f.ws }, f.opts).items, []);
      assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 0);
      assert.deepEqual(f.rows().map((r) => r.externalState), Array(2).fill(operation === '删除' ? 'deleted' : 'paused'));
    } finally {
      spy.restore();
    }
    assert.equal(spy.calls.length, 0);
  });
}

test('W1R4-21 既有重复来源继续同步只保留一个可投递编号，删除后恢复仍唯一', (t) => {
  const f = fixture(t);
  const ids = legacyDuplicate(f);
  writeFileSync(f.file, changed);
  assert.equal(f.sync().counts.updated, 1);
  assert.deepEqual(getMemories({ ids }, f.opts).items.map((m) => m.id), [f.first.id]);
  unlinkSync(f.file);
  assert.equal(f.sync().counts.deleted, 2);
  assert.equal(f.sync().counts.deleted, 0);
  writeFileSync(f.file, doc);
  assert.equal(f.sync().ok, true);
  assert.deepEqual(readMemoryIndex(f.hash, f.opts).entries.map((e) => e.id), [f.first.id]);
});

test('W1R4-21 旧版曾误删首个编号，页内正文额度用完时保留仍在送达的同源编号', (t) => {
  const f = fixture(t);
  const [deleted, active] = legacyDuplicate(f);
  applyExternalImportOps([{ op: 'state', ids: [deleted], state: 'deleted', reason: 'source_deleted' }],
    { ...f.opts, importer: 'claude' });
  rebuildMemoryIndex(f.hash, f.opts);
  addNames(f.dir, 1);
  writeFileSync(f.file, changed);
  assert.equal(f.sync({ maxFilesPerRound: 1 }).counts.deferred, 1);
  assert.deepEqual(readMemoryIndex(f.hash, f.opts).entries.map((e) => e.id), [active]);
  assert.equal(f.sync({ maxFilesPerRound: 1 }).counts.updated, 1);
  const visible = getMemories({ ids: [deleted, active] }, f.opts).items;
  assert.deepEqual(visible.map((m) => m.id), [active]);
  assert.match(visible[0].body, /补充发布步骤/);
});

test('W1R4-21 来源路径拼写完全相同且旧编号占用标题时，跨轮更新仍保留原编号和历史', (t) => {
  const f = fixture(t);
  // 所有平台都使用同一原始路径，使两条记录在 SQLite 唯一键中仅标题不同。
  const deleted = f.first.id;
  const active = withEvolutionWriteTransaction((db) => insertMemoryRowInTx(db, {
    ...f.first, title: title + '旧副本', guidance: '合成历史副本', contentHash: 'old'
  }), f.opts).value;
  applyExternalImportOps([{ op: 'state', ids: [deleted], state: 'deleted', reason: 'source_deleted' }],
    { ...f.opts, importer: 'claude' });
  rebuildMemoryIndex(f.hash, f.opts);
  const [prior] = f.rows();
  const history = listMemoryRevisions(deleted, f.opts);
  addNames(f.dir, 1);
  writeFileSync(f.file, changed);
  const head = f.sync({ maxFilesPerRound: 1 });
  assert.equal(head.counts.deferred, 1);
  assert.deepEqual(readMemoryIndex(f.hash, f.opts).entries.map((e) => e.id), [active]);
  const tail = f.sync({ maxFilesPerRound: 1 });
  assert.equal(tail.ok, true, tail.reason);
  assert.deepEqual([tail.counts.read, tail.counts.updated, tail.counts.imported], [1, 1, 0]);
  const [old, current] = f.rows();
  assert.deepEqual(old, prior);
  assert.deepEqual(listMemoryRevisions(deleted, f.opts), history);
  assert.deepEqual(listMemoryRevisions(active, f.opts).map((r) => r.action), ['update']);
  assert.equal(current.externalRef, prior.externalRef);
  assert.equal(current.title, `${title}（#${active}）`);
  const visible = getMemories({ ids: [deleted, active] }, f.opts).items;
  assert.deepEqual(visible.map((m) => m.id), [active]);
  assert.match(visible[0].body, /补充发布步骤/);
  assert.deepEqual(readMemoryIndex(f.hash, f.opts).entries.map((e) => e.id), [active]);
});

test('W1R4-22 同名目录阻止导入明细落盘时如实报错，游标跨轮仍抵达千项尾页并更新原编号', (t) => {
  const f = fixture(t);
  renameSync(f.state, f.state + '.held');
  mkdirSync(f.state);
  addNames(f.dir, 1000);
  writeFileSync(f.file, changed);
  const head = f.sync();
  const tail = f.sync();
  assert.deepEqual([head.counts.files, tail.counts.files], [1000, 1]);
  assert.equal(head.counts.read, 200);
  assert.equal(tail.counts.updated, 1);
  assert.deepEqual([head.ok, tail.ok], [false, false]);
  assert.equal(tail.reason, 'state_write_failed');
  assert.equal(f.rows()[0].id, f.first.id);
  assert.match(f.rows()[0].guidance, /补充发布步骤/);
  rmdirSync(f.state);
  assert.equal(f.sync().ok, true);
  assert.equal(readExternalImportState('claude', f.opts).hasImported, true);
});

test('W1R4-22 明细目录被换成联接时不越界，正文预算在同一页内仍能轮转', (t) => {
  const f = fixture(t);
  const outside = join(f.home, 'held');
  renameSync(dirname(f.state), outside);
  symlinkSync(outside, dirname(f.state), 'junction');
  const held = join(outside, 'claude.json');
  const before = readFileSync(held);
  addNames(f.dir, 4);
  writeFileSync(f.file, changed);
  const results = Array.from({ length: 3 }, () => f.sync({ maxFilesPerRound: 2 }));
  assert.deepEqual(readFileSync(held), before);
  assert.deepEqual(results.map((r) => r.counts.updated), [0, 0, 1]);
  assert.deepEqual(results.map((r) => r.ok), [false, false, false]);
  assert.deepEqual(results.map((r) => r.counts.read), [2, 2, 1]);
});

test('W1R4-22 明细反复超过 4 MiB 后仍可从数据库恢复正文进度', (t) => {
  const f = fixture(t);
  addNames(f.dir, 2);
  writeFileSync(f.file, changed);
  const oversized = Buffer.alloc(4 * 1024 * 1024 + 1);
  const updated = [];
  for (let i = 0; i < 3; i++) {
    writeFileSync(f.state, oversized);
    updated.push(f.sync({ maxFilesPerRound: 1 }).counts.updated);
  }
  assert.deepEqual(updated, [0, 0, 1]);
  assert.match(f.rows()[0].guidance, /补充发布步骤/);
});

for (const level of ['projects', 'project', 'memory']) {
  test('W1R4-20 已知来源的 ' + level + ' 被换成联接时跳过并停送，不误判物理删除', (t) => {
    const f = fixture(t);
    const path = { projects: f.projects, project: dirname(f.dir), memory: f.dir }[level];
    const held = join(f.home, 'held');
    renameSync(path, held);
    symlinkSync(held, path, 'junction');
    const spy = spyFsPaths([held]);
    try {
      assert.equal(f.sync().counts.deleted, 0);
      assert.equal(f.rows()[0].externalState, 'paused');
      assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 0);
    } finally {
      spy.restore();
    }
    assert.equal(spy.calls.length, 0);
    unlinkSync(path);
    renameSync(held, path);
    assert.equal(f.sync().ok, true);
    assert.equal(f.rows()[0].externalState, 'active');
  });
}

test('W1R4-21 大小写改名并保留修改时间和文件大小时仍核对正文', (t) => {
  const f = fixture(t);
  const when = new Date(1700000000000);
  utimesSync(f.file, when, when);
  assert.equal(f.sync().counts.read, 1);
  const next = join(f.dir, 'zz-TAIL.md');
  renameSync(f.file, next);
  writeFileSync(next, doc.replace('变更前', '变更后'));
  utimesSync(next, when, when);
  const result = f.sync();
  assert.equal(result.counts.updated, windows ? 1 : 0);
  assert.match(f.rows().at(-1).guidance, /变更后/);
});

test('W1R4-21 重复来源删除后索引暂时不可写须报待重试，下一轮清掉旧索引', (t) => {
  const f = fixture(t);
  legacyDuplicate(f);
  unlinkSync(f.file);
  const spy = spyFsPaths([getMemoryIndexPath(f.hash, f.dataDir)], {
    throwFor: (fn) => fn === 'renameSync' ? Object.assign(new Error('只读'), { code: 'EROFS' }) : null
  });
  let failed;
  try {
    failed = f.sync();
  } finally {
    spy.restore();
  }
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'index_pending');
  assert.equal(f.sync().ok, true);
  assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 0);
});

test('W1R4-22 CLI 开启与关联后的明细写失败如实返回，已落盘的设置仍可识别', async (t) => {
  const f = fixture(t);
  renameSync(f.state, f.state + '.held');
  mkdirSync(f.state);
  const run = async (...args) => {
    let text = '';
    const code = await runEvolutionCli([...args, '--data-dir', f.dataDir, '--workspace', f.ws, '--json'], {
      stdout: (s) => { text += s; }, claudeConfigDir: f.cfg
    });
    return { code, ...JSON.parse(text) };
  };
  const on = await run('import-enable');
  const linked = await run('import-link', '--project', f.key);
  const sync = await run('import-sync');
  assert.equal(on.enabled, true);
  assert.equal(linked.linked.ok, true);
  for (const res of [on, linked, sync]) {
    assert.equal(res.code, 1);
    assert.equal(res.ok, false);
    assert.equal(res.sync.reason, 'state_write_failed');
  }
});

test('W1R4-22 面板开启、关联和立即同步能区分设置已生效与明细未落盘', async (t) => {
  const f = fixture(t);
  renameSync(f.state, f.state + '.held');
  mkdirSync(f.state);
  const supervisor = createServerSupervisor({ dataDir: f.dataDir });
  const bridge = createCdpBridge({
    dataDir: f.dataDir, appDataDir: join(f.home, 'app'), claudeConfigDir: f.cfg,
    supervisor, portFile: join(f.home, 'missing-port')
  });
  try {
    const call = (method, extra = {}) => bridge.dispatchRpc('external.' + method, { sourceId: 'claude', ...extra });
    await assert.rejects(() => call('setEnabled', { enabled: true }), /已开启.*明细/);
    await assert.rejects(() => call('linkProject', { projectKey: f.key, workspaceRoot: f.ws }), /已关联.*明细/);
    await assert.rejects(() => call('syncNow'), /明细/);
    assert.equal((await call('getStatus')).source.enabled, true);
    rmdirSync(f.state);
    assert.equal((await call('syncNow')).ok, true);
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
  }
});
