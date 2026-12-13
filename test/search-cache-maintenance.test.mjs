import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CREDENTIAL_RULES, SECRET_PATTERNS } from '../src/core/privacy-redact.mjs';
import { ensureSearchFtsDb } from '../src/core/session-search-fts.mjs';
import { redactSearchCacheEntry } from '../src/core/search-cache-maintenance.mjs';

// 全部命令、凭据和会话均为合成夹具。
const sample = 'DeMo' + 'Only22SpoT98';
const command = '示例 redis-cli -a ' + sample + ' ping safehold';
const masked = '示例 redis-cli -a [secret] ping safehold';
const sha = value => createHash('sha256').update(value).digest('hex');

function withDb(path, fn) {
  const db = new DatabaseSync(path);
  try { return fn(db); } finally { db.close(); }
}

function fixture(t, value = command) {
  const root = mkdtempSync(join(tmpdir(), 'tg-search-maintenance-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dataDir = join(root, 'data');
  const { dbPath, ftsAvailable } = ensureSearchFtsDb({ dataDir });
  assert.ok(ftsAvailable);
  withDb(dbPath, db => {
    db.prepare('INSERT INTO search_files(source,path,updated_ms) VALUES (?,?,?)').run('ag', 'unchanged.jsonl', 42);
    const add = db.prepare('INSERT INTO search_docs(source,conversation_id,turn_index,title,body,cmd_or_err,indexed_ms) VALUES (?,?,?,?,?,?,?)');
    add.run('ag', 'fixture', 1, 'demo', 'redis-cli -a OtherField66 ping', value, 17);
    add.run('ag', 'fixture', 2, 'control', 'unchanged', 'redis-cli -a KeepOtherRow77 ping', 23);
  });
  return { root, dbPath, args: { dataDir, id: 1, expectedSha256: sha(value) } };
}

function matches(db, term) {
  return db.prepare('SELECT count(*) AS n FROM docs_fts WHERE docs_fts MATCH ?').get(term).n;
}

function snapshot(path) {
  return withDb(path, db => ['search_docs', 'search_files', 'schema_meta', 'sqlite_sequence'].map(
    table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()
  ));
}

function refused(args, reason, changed = 0) {
  assert.deepEqual(redactSearchCacheEntry(args), { ok: false, verified: false, changed, reason });
}

function assertOriginal(path) {
  withDb(path, db => {
    assert.equal(db.prepare('SELECT cmd_or_err FROM search_docs WHERE id=1').get().cmd_or_err, command);
    assert.equal(matches(db, sample), 1);
  });
}

test('定向清洗只替换指定命令的匹配片段，重建真实索引并清掉旧字节，其他字段和文件原样保留', t => {
  const { args, dbPath } = fixture(t, command + '\r\n' + command);
  const pending = join(args.dataDir, 'pending-signals.jsonl');
  writeFileSync(pending, command);
  const expected = snapshot(dbPath);
  expected[0][0].cmd_or_err = masked + '\r\n' + masked;
  assert.ok(readFileSync(dbPath).includes(sample));
  assert.deepEqual(redactSearchCacheEntry(args), { ok: true, changed: 1, verified: true });
  assert.deepEqual(snapshot(dbPath), expected);
  assert.deepEqual(readdirSync(args.dataDir).sort(), ['db', 'pending-signals.jsonl']);
  assert.equal(readFileSync(pending, 'utf8'), command);
  withDb(dbPath, db => {
    assert.equal(matches(db, sample), 0);
    assert.equal(matches(db, 'safehold'), 1);
    assert.equal(matches(db, 'KeepOtherRow77'), 1);
    assert.equal(matches(db, 'OtherField66'), 1);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    db.exec("INSERT INTO docs_fts(docs_fts, rank) VALUES ('integrity-check', 1)");
  });
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(dbPath + suffix)) assert.equal(readFileSync(dbPath + suffix).includes(sample), false);
  }
});

test('缺少明确目录、行号、完整摘要或目标变化时拒绝，不回退环境目录、不创建库', t => {
  const { args, dbPath, root } = fixture(t);
  for (const patch of [
    { dataDir: undefined }, { dataDir: ' ' }, { dataDir: '.' }, { id: 0 }, { id: true },
    { id: '1' }, { id: 1.2 }, { id: 2 ** 53 }, { expectedSha256: undefined }, { expectedSha256: '0'.repeat(63) }
  ]) refused({ ...args, ...patch }, 'invalid_args');
  const absent = join(root, 'absent');
  refused({ ...args, dataDir: absent }, 'unsafe_path');
  assert.equal(existsSync(absent), false);
  for (const patch of [{ id: 2 }, { id: 3 }, { expectedSha256: sha('outdated') }]) {
    refused({ ...args, ...patch }, 'target_mismatch');
  }
  assertOriginal(dbPath);
});

test('无命中、控制符规范化或索引规则额外修改其他片段时拒绝', t => {
  for (const value of ['safehold', '\u202e' + command, command + ' conversation://01234567']) {
    const { args, dbPath } = fixture(t, value);
    const before = snapshot(dbPath);
    refused(args, 'unsafe_redaction');
    assert.deepEqual(snapshot(dbPath), before);
  }
});

test('命令列含零字节、损坏 UTF-8 或 BLOB 时拒绝有损解码', t => {
  for (const bytes of [Buffer.from(command + '\0end'), Buffer.concat([Buffer.from(command), Buffer.of(0xff)]), Buffer.from(command)]) {
    const { args, dbPath } = fixture(t);
    withDb(dbPath, db => db.prepare(bytes.length === Buffer.byteLength(command)
      ? 'UPDATE search_docs SET cmd_or_err=? WHERE id=1'
      : 'UPDATE search_docs SET cmd_or_err=CAST(? AS TEXT) WHERE id=1').run(bytes));
    refused({ ...args, expectedSha256: sha(bytes) }, 'unsafe_redaction');
    withDb(dbPath, db => assert.deepEqual(
      Buffer.from(db.prepare('SELECT CAST(cmd_or_err AS BLOB) AS v FROM search_docs WHERE id=1').get().v), bytes));
  }
});

test('识别失败不把整段占位当成成功，不回显异常', t => {
  const { args, dbPath } = fixture(t);
  const rule = CREDENTIAL_RULES.find(r => r.id === 'secret_assignment');
  t.mock.method(rule, 'find', () => { throw new Error(command); });
  refused(args, 'unsafe_redaction');
  assertOriginal(dbPath);
});

test('整格为令牌时，区分索引规则出错的整段占位和正常命中', t => {
  const token = 'ghp_' + 'Ab3Cd4Ef'.repeat(5);
  const { args, dbPath } = fixture(t, token);
  SECRET_PATTERNS.push({ get re() { throw new Error('测试规则错误'); } });
  try { refused(args, 'unsafe_redaction'); } finally { SECRET_PATTERNS.pop(); }
  assert.equal(snapshot(dbPath)[0][0].cmd_or_err, token);
  assert.deepEqual(redactSearchCacheEntry(args), { ok: true, changed: 1, verified: true });
  assert.equal(snapshot(dbPath)[0][0].cmd_or_err, '[secret]');
});

test('有 WAL 读占用或写事务时在改动前拒绝，占用解除后可成功', t => {
  const { args, dbPath } = fixture(t);
  withDb(dbPath, db => {
    for (const sql of ['BEGIN; SELECT * FROM search_docs', 'BEGIN IMMEDIATE']) {
      db.exec(sql);
      refused(args, 'busy');
      assertOriginal(dbPath);
      db.exec('ROLLBACK');
    }
  });
  assert.deepEqual(redactSearchCacheEntry(args), { ok: true, changed: 1, verified: true });
});

test('目录联接、主库或任一旁路日志硬链接均拒绝，不触及链接目标', t => {
  const { root, args, dbPath } = fixture(t);
  const via = join(root, 'via');
  symlinkSync(args.dataDir, via, 'junction');
  refused({ ...args, dataDir: via }, 'unsafe_path');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const other = join(root, 'other' + suffix);
    writeFileSync(other, 'untouched');
    linkSync(other, dbPath + suffix);
    refused(args, 'unsafe_path');
    assert.equal(readFileSync(other, 'utf8'), 'untouched');
    rmSync(dbPath + suffix);
  }
  linkSync(dbPath, join(root, 'linked.db'));
  refused(args, 'unsafe_path');
  assertOriginal(dbPath);
});

test('不接管来历不明的回滚日志或非空 WAL', t => {
  for (const suffix of ['-journal', '-wal']) {
    const { args, dbPath } = fixture(t);
    writeFileSync(dbPath + suffix, 'untouched');
    refused(args, suffix === '-wal' ? 'busy' : 'unsafe_path');
    assert.equal(readFileSync(dbPath + suffix, 'utf8'), 'untouched');
  }
});

test('额外表、同名替换的触发器、伪造 FTS、未知版本和非 WAL 模式不执行清洗', t => {
  for (const sql of [
    'CREATE TABLE another_table(v TEXT)',
    'DROP TRIGGER docs_au; CREATE TRIGGER docs_au AFTER UPDATE ON search_docs BEGIN DELETE FROM search_files; END',
    'DROP TABLE docs_fts; CREATE TABLE docs_fts (docs_fts TEXT,rank INTEGER)',
    "UPDATE schema_meta SET value='9' WHERE key='schema_version'",
    'PRAGMA journal_mode=DELETE'
  ]) {
    const { args, dbPath } = fixture(t);
    withDb(dbPath, db => db.exec(sql));
    const before = snapshot(dbPath);
    refused(args, 'unsupported_schema');
    assert.deepEqual(snapshot(dbPath), before);
  }
});

test('不为未启用 FTS 的搜索库新建索引或改写命令', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-search-no-fts-'));
  t.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const { dbPath } = ensureSearchFtsDb({ dataDir, simulateNoFts: true });
  withDb(dbPath, db => db.prepare('INSERT INTO search_docs(source,conversation_id,turn_index,cmd_or_err,indexed_ms) VALUES (?,?,?,?,?)')
    .run('ag', 'demo', 1, command, 1));
  const before = sha(readFileSync(dbPath));
  refused({ dataDir, id: 1, expectedSha256: sha(command) }, 'unsupported_schema');
  assert.equal(sha(readFileSync(dbPath)), before);
});

test('更新后索引完整性核对或提交失败时正文和实际索引一并回滚', t => {
  for (const stage of [/integrity-check/i, /^COMMIT/i]) {
    const { args, dbPath } = fixture(t);
    const original = DatabaseSync.prototype.exec;
    const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      if (stage.test(sql)) throw new Error(command);
      return original.call(this, sql);
    });
    try { refused(args, 'transaction_failed'); } finally { mock.mock.restore(); }
    assertOriginal(dbPath);
  }
});

test('提交后整理失败不可报成功，须核对新摘要并在零改写时重建失步的索引', t => {
  const { args, dbPath } = fixture(t);
  const original = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/^VACUUM/i.test(sql)) throw new Error(command);
    return original.call(this, sql);
  });
  try { refused(args, 'cleanup_failed', 1); } finally { mock.mock.restore(); }
  refused(args, 'target_mismatch');
  withDb(dbPath, db => {
    // 只在合成库中制造内容表干净、倒排索引仍包含旧命令的情形。
    db.prepare('INSERT INTO docs_fts(rowid,title,body,cmd_or_err) VALUES (?,?,?,?)').run(1, 'demo', '', command);
    assert.equal(matches(db, sample), 1);
  });
  const retry = { ...args, expectedSha256: sha(masked) };
  assert.deepEqual(redactSearchCacheEntry(retry), { ok: true, changed: 0, verified: true });
  withDb(dbPath, db => assert.equal(matches(db, sample), 0));
  assert.equal(readFileSync(dbPath).includes(sample), false);
});

test('检查点返回非零 busy 时不报完成，也不将已提交的改动报成零', t => {
  const { args } = fixture(t);
  const original = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (/wal_checkpoint/i.test(sql)) return { get: () => ({ busy: 1 }) };
    return original.call(this, sql);
  });
  refused(args, 'cleanup_failed', 1);
});
