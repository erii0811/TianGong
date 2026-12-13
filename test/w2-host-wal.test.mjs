import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { ensureSearchFtsDb } from '../src/core/session-search-fts.mjs';

// 合成命令口令只在有上下文的逻辑扫描中命中，不能用结构化字节扫描的零命中代替 WAL 截断。
const sample = 'TgAnvil432Sample';
const command = `redis-cli -a ${sample} ping safehold`;

function setup(t, count = 1) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-host-wal-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { dbPath, ftsAvailable } = ensureSearchFtsDb({ dataDir });
  assert.ok(ftsAvailable);
  const db = new DatabaseSync(dbPath);
  try {
    const insert = db.prepare(`
      INSERT INTO search_docs(source,conversation_id,turn_index,cmd_or_err,indexed_ms)
      VALUES ('antigravity','synthetic',?,?,10)`);
    for (let i = 1; i <= count; i++) insert.run(i, command);
    insert.run(count + 1, 'ordinary command');
    db.exec("INSERT INTO search_files(source,path,updated_ms) VALUES ('antigravity','synthetic.json',10)");
  } finally { db.close(); }
  const run = async (action = 'redact-secrets') => {
    let output = '';
    const code = await runEvolutionCli([action, '--json'], { dataDir, stdout: text => { output += text; } });
    assert.equal(output.includes(sample), false);
    return { code, ...JSON.parse(output) };
  };
  return { dbPath, run };
}

function state(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const match = word => db.prepare('SELECT count(*) n FROM docs_fts WHERE docs_fts MATCH ?').get(word).n;
    return {
      raw: readFileSync(dbPath).includes(sample),
      old: match(sample), retained: match('safehold'), other: match('ordinary'),
      wal: db.prepare('PRAGMA journal_mode').get().journal_mode,
      rows: db.prepare('SELECT * FROM search_docs ORDER BY id').all(),
      files: db.prepare('SELECT * FROM search_files').all()
    };
  } finally { db.close(); }
}

test('全局清洗遇 WAL 读者须在改写前退出，空闲连接仍占用时不能把重试报为成功', async t => {
  const { dbPath, run } = setup(t);
  const before = state(dbPath);
  assert.equal(before.raw, true);
  assert.equal(before.old, 1);
  const scan = await run('scan-secrets');
  assert.equal(scan.code, 2);
  assert.equal(scan.hostDatabases.total, 2);
  assert.equal(scan.hostDatabases.files[0].residue.count, 0);

  const reader = new DatabaseSync(dbPath);
  const anchor = new DatabaseSync(dbPath);
  try {
    reader.exec('BEGIN; SELECT * FROM search_docs;');
    anchor.exec('SELECT * FROM search_docs;');
    const first = await run();
    const during = state(dbPath);
    reader.close();
    const second = await run();
    const retry = state(dbPath);
    assert.deepEqual([first, second].map((r, i) => ({
      code: r.code, ok: r.ok, host: r.hostDatabases.ok, file: r.hostDatabases.files[0]?.ok,
      redacted: r.hostDatabases.redacted, clean: r.verification.clean, total: r.verification.total,
      raw: [during, retry][i].raw, match: [during, retry][i].old
    })), Array(2).fill({
      code: 1, ok: false, host: false, file: false, redacted: 0, clean: false, total: 2, raw: true, match: 1
    }));
    assert.deepEqual(during, before);
    assert.deepEqual(retry, before);
  } finally {
    if (reader.isOpen) reader.close();
    anchor.close();
  }

  const cleaned = await run();
  assert.equal(cleaned.code, 0);
  assert.equal(cleaned.hostDatabases.redacted, 1);
  assert.equal(cleaned.verification.clean, true);
  const after = state(dbPath);
  assert.match(after.rows[0].cmd_or_err, /已脱敏/);
  before.rows[0].cmd_or_err = after.rows[0].cmd_or_err;
  assert.deepEqual(after, { ...before, raw: false, old: 0, retained: 1, other: 1, wal: 'wal' });
  for (const ext of ['-wal', '-shm', '-journal']) {
    if (existsSync(dbPath + ext)) assert.equal(readFileSync(dbPath + ext).includes(sample), false);
  }
  const check = new DatabaseSync(dbPath);
  try {
    check.exec("INSERT INTO docs_fts(docs_fts,rank) VALUES('integrity-check',1)");
    assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    check.exec('BEGIN; SELECT * FROM search_docs;');
    const again = await run();
    assert.equal(again.code, 0);
    assert.deepEqual(again.hostDatabases.files, []);
  } finally { check.close(); }
});

for (const failure of ["ABORT,'hold'", "ROLLBACK,'hold'", 'IGNORE']) {
  test(`全局清洗中第 2 行被触发器拒绝（${failure}），整个宿主库与检索索引保留待重试`, async t => {
    const { dbPath, run } = setup(t, 3);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TRIGGER hold BEFORE UPDATE ON search_docs WHEN old.id=2 BEGIN SELECT RAISE(${failure}); END`);
    } finally { db.close(); }
    const before = state(dbPath);
    const result = await run();
    assert.equal(result.code, 1);
    assert.equal(result.hostDatabases.redacted, 0);
    assert.equal(result.verification.total, 6);
    assert.equal(result.hostDatabases.files[0].ok, false);
    assert.deepEqual(state(dbPath), before);
    const repair = new DatabaseSync(dbPath);
    try { repair.exec('DROP TRIGGER hold'); } finally { repair.close(); }
    assert.equal((await run()).code, 0);
    assert.equal(state(dbPath).old, 0);
  });
}
