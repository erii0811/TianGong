import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { ensureSearchFtsDb } from '../src/core/session-search-fts.mjs';

const sample = 'SyntheticStudy48Test';
const masked = 'redis-cli -a [secret] ping';
const raw = 'redis-cli -a ' + sample + ' ping';
const key = 'host_redaction_pending_v1';

// 在没有其他写者的隔离进程中保留真实 SQLite 提交的主件与 WAL，不让正常 close 自动整理现场。
function interrupted(t, { walOnly = false, state, clean = false, flush = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-commit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = ensureSearchFtsDb({ dataDir: join(root, 'start') });
  assert.ok(src.ok && src.ftsAvailable);
  const dataDir = join(root, 'target'), file = join(dataDir, 'db', 'search-fts.db');
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(src.dbPath);
  try {
    db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA secure_delete=ON;');
    const add = db.prepare("INSERT INTO search_docs(source,conversation_id,turn_index,cmd_or_err,indexed_ms) VALUES('ag','fixture',?,?,5)");
    add.run(1, 'ordinary command');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    add.run(2, clean ? 'original command' : raw);
    if (!walOnly) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE search_docs SET cmd_or_err=? WHERE id=2').run(clean ? 'updated command' : masked);
    if (state) db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)').run(key, state);
    db.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild'); COMMIT");
    if (flush) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    copyFileSync(src.dbPath, file);
    if (!flush) copyFileSync(src.dbPath + '-wal', file + '-wal');
  } finally { db.close(); }
  const run = async command => {
    let output = '';
    const code = await runEvolutionCli([command, '--data-dir', dataDir, '--json'], { stdout: s => { output += s; } });
    assert.equal(output.includes(sample), false);
    return { code, ...JSON.parse(output) };
  };
  const snapshot = () => ['', '-wal'].map(s => existsSync(file + s) ? readFileSync(file + s) : null);
  const residue = () => snapshot().some(bytes => bytes?.includes(Buffer.from(sample)));
  return { file, run, snapshot, residue };
}

for (const walOnly of [false, true]) {
  test('旧版没有整理标记，凭据仅在' + (walOnly ? '较早提交的 WAL' : '旧主库') + '时不能误报干净', async t => {
    const f = interrupted(t, { walOnly });
    const before = f.snapshot();
    assert.ok(f.residue());
    if (walOnly) assert.equal(before[0].includes(Buffer.from(sample)), false);
    const scan = await f.run('scan-secrets');
    assert.notEqual(scan.code, 0);
    assert.equal(scan.clean, false);
    assert.deepEqual(f.snapshot(), before);
    const clean = await f.run('redact-secrets');
    assert.equal(clean.code, 0);
    assert.equal(clean.verification.clean, true);
    assert.equal(f.residue(), false);
    assert.equal((await f.run('scan-secrets')).code, 0);
    const db = new DatabaseSync(f.file, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      assert.deepEqual(db.prepare('SELECT cmd_or_err FROM search_docs ORDER BY id').all().map(r => r.cmd_or_err),
        ['ordinary command', masked]);
      assert.equal(db.prepare("SELECT count(*) AS n FROM docs_fts WHERE docs_fts MATCH 'ordinary'").get().n, 1);
    } finally { db.close(); }
  });
}

test('待整理标记在日志已截断时仍生效，完整清洗后才消除', async t => {
  const f = interrupted(t, { state: '{"kind":"full"}', flush: true });
  const scan = await f.run('scan-secrets');
  assert.notEqual(scan.code, 0);
  assert.equal(scan.clean, false);
  assert.equal((await f.run('redact-secrets')).code, 0);
  const db = new DatabaseSync(f.file, { readOnly: true });
  try { assert.equal(db.prepare('SELECT value FROM schema_meta WHERE key=?').get(key), undefined); }
  finally { db.close(); }
});

test('不接管其他范围、损坏标记或截断 WAL，拒绝后原件不变', async t => {
  for (const state of ['{"kind":"search","id":2}', 'invalid', undefined]) {
    const f = interrupted(t, { state });
    if (!state) truncateSync(f.file + '-wal', readFileSync(f.file + '-wal').length - 1);
    const before = f.snapshot();
    for (const command of ['scan-secrets', 'redact-secrets']) {
      const result = await f.run(command);
      assert.notEqual(result.code, 0);
      assert.equal(result.clean ?? result.verification?.clean, false);
      assert.deepEqual(f.snapshot(), before);
    }
  }
});

test('正常无命中小库在可以完整复核各次提交时不重排', async t => {
  const f = interrupted(t, { walOnly: true, clean: true });
  const before = f.snapshot();
  const scan = await f.run('scan-secrets');
  assert.deepEqual(f.snapshot(), before);
  if (typeof DatabaseSync.prototype.deserialize === 'function') {
    assert.equal(scan.code, 0);
    assert.equal((await f.run('redact-secrets')).code, 0);
    assert.deepEqual(f.snapshot(), before);
  } else {
    assert.equal(scan.clean, false);
  }
});
