import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { scanFileBytes, scanDirectorySecrets, redactDirectorySecrets } from '../src/core/secret-scan.mjs';

function fixture(t, { wal = true, pages = 2, stage = false, pageSize = 4096 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'backups');
  const folder = join(root, stage ? '.relocating' : 'old');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'offline.sqlite3');
  const source = join(dir, 'source.db');
  const secret = 'eyJ' + 'YZ3JaF73'.repeat(4) + '.eyJ' + 'Ukd1a2'.repeat(pages === 2 ? 980 : 1410) + '.Aj22rX5uH23a';
  const normal = '保留未删除的长文本及其索引'.repeat(400);
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA page_size=' + pageSize + '; PRAGMA journal_mode=' + (wal ? 'WAL' : 'DELETE') +
      '; PRAGMA wal_autocheckpoint=0; PRAGMA secure_delete=' + (wal ? 'ON' : 'OFF') +
      '; CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT); CREATE INDEX idx ON notes(v)');
    const put = db.prepare('INSERT INTO notes(v) VALUES (?)');
    put.run(normal);
    put.run(' session ' + secret + ' ');
    db.exec('DELETE FROM notes WHERE id=2');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    copyFileSync(source, file);
    if (wal) copyFileSync(source + '-wal', file + '-wal');
  } finally { db.close(); }
  const snapshot = () => Object.fromEntries(readdirSync(folder).sort().map(n =>
    [n, createHash('sha256').update(readFileSync(join(folder, n))).digest('hex')]));
  return { file, dir, root, snapshot, secret, normal };
}

for (const [wal, pages] of [[true, 2], [true, 3], [false, 2]]) {
  test('W1R6-01 离线' + (wal ? ' WAL ' : '单文件空闲页') + pages + ' 页分段，扫描只读，清洗保留有效内容且幂等', t => {
    const { file, root, snapshot, secret, normal } = fixture(t, { wal, pages });
    const part = wal ? file + '-wal' : file;
    assert.equal(scanFileBytes(part).count, 0);
    assert.equal(readFileSync(part).includes(secret.slice(0, 48)), true);
    const original = snapshot();
    const before = scanDirectorySecrets(root);
    assert.equal(before.ok, true);
    assert.equal(before.clean, false);
    assert.ok(before.total > 0);
    assert.deepEqual(snapshot(), original);
    const result = redactDirectorySecrets(root);
    assert.equal(result.ok, true);
    assert.equal(result.databases[0]?.vacuumed, true);
    assert.equal(scanDirectorySecrets(root).clean, true);
    for (const suffix of ['', '-wal', '-journal']) {
      if (!existsSync(file + suffix)) continue;
      const raw = readFileSync(file + suffix);
      for (const fragment of [secret.slice(0, 48), secret.slice(2100, 2200), secret.slice(-48)]) {
        assert.equal(raw.includes(fragment), false);
      }
    }
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(check.prepare('SELECT v FROM notes INDEXED BY idx').get().v, normal);
      assert.equal(check.prepare('SELECT seq FROM sqlite_sequence').get().seq, 2);
    } finally { check.close(); }
    const clean = snapshot();
    assert.deepEqual(redactDirectorySecrets(root).databases, []);
    assert.deepEqual(snapshot(), clean);
  });
}

test('W1R6-01 暂存区跨页 WAL 保留原件并提示归位', t => {
  const { root, snapshot } = fixture(t, { stage: true });
  const before = snapshot();
  const result = redactDirectorySecrets(root, { readOnlyDir: '.relocating' });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some(f => f.reason === 'relocation_pending'));
  assert.deepEqual(snapshot(), before);
});

for (const kind of ['链接', '使用中', '日志损坏', '帧校验不符', '未恢复的回滚日志']) {
  test('W1R6-01 离线备份' + kind + '时拒绝清洗并保留原件', t => {
    const { file, dir, root, snapshot } = fixture(t);
    let db;
    if (kind === '链接') linkSync(file + '-wal', join(dir, 'linked'));
    if (kind === '日志损坏') writeFileSync(file + '-wal', Buffer.alloc(96, 1));
    if (kind === '帧校验不符') {
      const raw = readFileSync(file + '-wal');
      raw[raw.length - 1] ^= 1;
      writeFileSync(file + '-wal', raw);
    }
    if (kind === '未恢复的回滚日志') writeFileSync(file + '-journal', Buffer.alloc(512, 1));
    if (kind === '使用中') {
      db = new DatabaseSync(file);
      db.exec('BEGIN; SELECT * FROM notes');
    }
    try {
      const before = snapshot();
      assert.equal(redactDirectorySecrets(root).ok, false);
      assert.deepEqual(snapshot(), before);
    } finally { db?.close(); }
  });
}

test('W1R6-01 有效的普通备份无需重写，不能将可能改变隐式行号的整理报为成功', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-plain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'notes.db');
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA secure_delete=OFF; CREATE TABLE notes(v TEXT); INSERT INTO notes VALUES ('保留'), ('原行号')");
    const clean = readFileSync(file);
    assert.equal(scanDirectorySecrets(dir).clean, true);
    assert.deepEqual(redactDirectorySecrets(dir).databases, []);
    assert.deepEqual(readFileSync(file), clean);
    db.exec('DELETE FROM notes WHERE rowid=1');
  } finally { db.close(); }
  const raw = readFileSync(file);
  assert.equal(scanDirectorySecrets(dir).clean, false);
  assert.equal(redactDirectorySecrets(dir).ok, false);
  assert.deepEqual(readFileSync(file), raw);
  const check = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(check.prepare('SELECT rowid FROM notes').get().rowid, 2); }
  finally { check.close(); }
});

test('W1R6-01 有索引的旧表保留隐式行号和外部内容检索映射', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-indexed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'indexed.db');
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA secure_delete=OFF;
      CREATE TABLE records(body TEXT UNIQUE);
      INSERT INTO records(rowid,body) VALUES(1, 'delete'),(99, 'retained');
      DELETE FROM records WHERE rowid=1;
      CREATE VIRTUAL TABLE records_fts USING fts5(body,content='records');
      INSERT INTO records_fts(records_fts) VALUES('rebuild')`);
  } finally { db.close(); }
  assert.equal(scanDirectorySecrets(dir).clean, false);
  assert.equal(redactDirectorySecrets(dir).ok, true);
  assert.equal(scanDirectorySecrets(dir).clean, true);
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(check.prepare('SELECT rowid FROM records').get().rowid, 99);
    const hit = check.prepare("SELECT rowid,body FROM records_fts WHERE records_fts MATCH 'retained'").get();
    assert.equal(hit.rowid, 99);
    assert.equal(hit.body, 'retained');
  } finally { check.close(); }
});

test('W1R6-01 不支持按行号清洗的表保留现场并拒绝完成', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-archive-custom-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'custom.db');
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE items(k TEXT PRIMARY KEY) WITHOUT ROWID; INSERT INTO items VALUES ('normal')");
  } finally { db.close(); }
  const raw = readFileSync(file);
  assert.equal(scanDirectorySecrets(dir).clean, false);
  assert.equal(redactDirectorySecrets(dir).ok, false);
  assert.deepEqual(readFileSync(file), raw);
});
