import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getEvolutionDbPath, openEvolutionDb, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';
import {
  redactCell, redactDirectorySecrets, redactTextFile, scanDatabaseFile, scanDirectorySecrets, scanFileBytes, scanTextFile
} from '../src/core/secret-scan.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';

const synthetic = 'ghp_' + 'T7t8'.repeat(9);
function fresh(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-storage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

test('扫描预算用尽、目录读取失败和损坏的库均不得当作零命中', (t) => {
  const root = fresh(t);
  const file = put(join(root, 'sub', 'a.txt'), 'ab ' + synthetic);
  assert.equal(scanFileBytes(file, { maxBytes: 3 }).ok, false);
  assert.equal(scanFileBytes(file, { maxBytes: 3 + synthetic.length }).count, 1);
  assert.equal(scanTextFile(file, { maxBytes: 3 }).ok, false);
  assert.equal(scanTextFile(join(root, 'absent')).ok, false);
  assert.equal(scanDirectorySecrets(file).ok, false);
  assert.equal(scanDirectorySecrets(root, { maxDepth: 0 }).ok, false);
  assert.equal(scanDirectorySecrets(root, { maxDepth: 1, maxFiles: 1 }).total, 1);
  put(join(root, 'b.txt'), '正常');
  assert.equal(scanDirectorySecrets(root, { maxFiles: 1 }).ok, false);
  assert.equal(redactDirectorySecrets(root, { maxFiles: 1 }).ok, false);
  put(join(root, 'invalid.db'), 'invalid');
  assert.equal(scanDirectorySecrets(root).ok, false);
  assert.equal(redactDirectorySecrets(root).ok, false);
});

test('扫描深层文本、隐藏文件和无固定后缀文本，孤立日志保留并报告未完成', (t) => {
  const root = fresh(t);
  const deep = join(root, ...Array(11).fill('part'));
  for (const name of ['.env', 'config.conf', 'plain']) put(join(deep, name), 'value=' + synthetic);
  const journal = put(join(root, 'copy.db-journal'), synthetic);
  const before = scanDirectorySecrets(root);
  assert.equal(before.total, 4);
  assert.equal(before.ok, false);
  const res = redactDirectorySecrets(root);
  assert.equal(res.ok, false);
  assert.equal(res.redacted, 3);
  assert.equal(readFileSync(journal, 'utf8'), synthetic);
  assert.equal(scanDirectorySecrets(root).total, 1);
});

test('超过旧 16 MiB 上限的 JSON 仍检查尾部，写回后复扫', (t) => {
  const root = fresh(t);
  const file = put(join(root, 'large.json'), ' '.repeat(16 * 1024 * 1024) + JSON.stringify({ note: synthetic }));
  assert.equal(scanTextFile(file).count, 1);
  assert.equal(redactTextFile(file).changed, true);
  assert.equal(scanTextFile(file).count, 0);
});

test('文件硬链接、目录联接及数据库伴随文件链接均拒写，外部数据不变', (t) => {
  const dir = fresh(t);
  const root = join(dir, 'backups');
  const outside = put(join(dir, 'elsewhere', 'raw.md'), synthetic);
  mkdirSync(root);
  linkSync(outside, join(root, 'hard.md'));
  symlinkSync(dirname(outside), join(root, 'jump'), process.platform === 'win32' ? 'junction' : 'dir');
  const main = join(root, 'backup.db');
  const db = new DatabaseSync(main);
  db.exec('CREATE TABLE notes (note TEXT)');
  db.close();
  linkSync(outside, main + '-wal');
  assert.equal(scanDatabaseFile(main).ok, false);
  assert.equal(scanDirectorySecrets(root).ok, false);
  assert.equal(redactDirectorySecrets(root).ok, false);
  assert.equal(redactTextFile(join(root, 'jump', 'raw.md')).error, true);
  assert.equal(readFileSync(outside, 'utf8'), synthetic);
});

test('非 UTF-8 以及混入二进制的文本不替换原件，残留可见', (t) => {
  const root = fresh(t);
  for (const data of [Buffer.from('\uFEFF' + synthetic, 'utf16le'), Buffer.from('\0' + synthetic)]) {
    const file = put(join(root, 'manual.txt'), data);
    const scan = scanTextFile(file);
    assert.ok(scan.count || scan.ok === false);
    assert.equal(redactTextFile(file).error, true);
    assert.deepEqual(readFileSync(file), data);
  }
});

test('不改写重复键、数值失真、超深或损坏的 JSON，JSONL 任一行失败保留整篇', (t) => {
  const root = fresh(t);
  const depth = 12000;
  for (const value of ['"key":1,"\\u006bey":2', '"key":9007199254740993', '"key":1e500', '"key":0.1234567890123456789123',
    '"key":' + '['.repeat(depth) + '0' + ']'.repeat(depth)]) {
    const text = '{"note":"' + synthetic + '",' + value + '}';
    const file = put(join(root, 'source.json'), text);
    assert.equal(redactCell(text).failed, true);
    assert.equal(redactTextFile(file).error, true);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  for (const ext of ['json', 'jsonl']) {
    const text = '{"key":"' + synthetic + '"}\r\n{"broken":';
    const file = put(join(root, 'invalid.' + ext), text);
    assert.equal(redactTextFile(file).error, true);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
});

test('库中含凭据的文件定位字段和修订快照不改成占位路径', (t) => {
  const root = fresh(t);
  const main = join(root, 'example.db');
  const db = new DatabaseSync(main);
  db.exec('CREATE TABLE project_memories (id INTEGER PRIMARY KEY, file_path TEXT); CREATE TABLE memory_revisions (snapshot_json TEXT)');
  const path = 'local/' + synthetic + '.md';
  db.prepare('INSERT INTO project_memories VALUES (1, ?)').run(path);
  db.prepare('INSERT INTO memory_revisions VALUES (?)').run(JSON.stringify({ filePath: path }));
  db.close();
  assert.equal(redactDirectorySecrets(root).ok, false);
  const check = new DatabaseSync(main, { readOnly: true });
  try {
    assert.equal(check.prepare('SELECT file_path FROM project_memories').get().file_path, path);
    assert.equal(JSON.parse(check.prepare('SELECT snapshot_json FROM memory_revisions').get().snapshot_json).filePath, path);
  } finally { check.close(); }
});

test('仅全文索引活行含凭据时主库与备份均清洗，保留可搜索正文，删除无主的索引行', (t) => {
  const dataDir = fresh(t);
  const m = upsertProjectMemory({ scope: 'global', title: '正常标题', guidance: '保留检索文本' }, { dataDir });
  const db = openEvolutionDb({ dataDir });
  try {
    db.prepare('UPDATE memories_fts SET extra=? WHERE rowid=?').run(synthetic, m.id);
    db.prepare('INSERT INTO memories_fts(rowid, title, body, extra) VALUES(99123, ?, ?, ?)').run('孤立', synthetic, '');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
  const main = getEvolutionDbPath(dataDir);
  const backup = join(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), 'old', 'evolution.db');
  mkdirSync(dirname(backup), { recursive: true });
  copyFileSync(main, backup);
  assert.ok(scanAllSecrets({ dataDir }).database.total >= 2);
  assert.equal(redactAllSecrets({ dataDir }).ok, true);
  for (const file of [main, backup]) {
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(check.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH '保留检索'").get().rowid, m.id);
      assert.equal(check.prepare('SELECT rowid FROM memories_fts WHERE rowid=99123').get(), undefined);
    } finally { check.close(); }
    for (const part of [file, file + '-wal', file + '-journal']) {
      if (existsSync(part)) assert.equal(readFileSync(part).includes(synthetic), false);
    }
  }
  assert.equal(scanAllSecrets({ dataDir }).clean, true);
});
