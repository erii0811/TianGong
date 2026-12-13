import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { redactDatabaseFile } from '../src/core/secret-scan.mjs';
import { ensureSearchFtsDb } from '../src/core/session-search-fts.mjs';

// 合成命令口令只在有上下文的逻辑扫描中命中，不能用结构化字节扫描的零命中代替 WAL 截断。
const sample = 'TgAnvil432Sample';
const command = `redis-cli -a ${sample} ping safehold`;
const pendingKey = 'host_redaction_pending_v1';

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
  return { dataDir, dbPath, run };
}

function state(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const match = word => db.prepare('SELECT count(*) n FROM docs_fts WHERE docs_fts MATCH ?').get(word).n;
    return {
      raw: readFileSync(dbPath).includes(sample),
      old: match(sample), retained: match('safehold'), other: match('ordinary'),
      wal: db.prepare('PRAGMA journal_mode').get().journal_mode,
      meta: db.prepare('SELECT * FROM schema_meta ORDER BY key').all(),
      rows: db.prepare('SELECT * FROM search_docs ORDER BY id').all(),
      files: db.prepare('SELECT * FROM search_files').all()
    };
  } finally { db.close(); }
}

function pending(dbPath) {
  return state(dbPath).meta.find(row => row.key === pendingKey)?.value;
}

test('全量清洗提交后进程中断，逻辑零命中仍须报告待整理，读者释放后可独占恢复', async t => {
  const { dataDir, dbPath, run } = setup(t);
  const before = state(dbPath);
  // 子进程真正提交后立即退出，不运行整理、关闭连接或 finally。
  const module = new URL('../src/core/secret-scan.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { redactDatabaseFile } from '${module}';
    redactDatabaseFile(process.argv[1], { detached: false, beforeCommit(db) {
      const exec = db.exec.bind(db);
      db.exec = sql => {
        const result = exec(sql);
        if (/^COMMIT/i.test(sql)) process.exit(72);
        return result;
      };
    } });
  `, dbPath], { env: { ...process.env, PLUGIN_DATA: dataDir }, windowsHide: true, timeout: 20000 });
  assert.equal(child.status, 72);
  const main = readFileSync(dbPath);
  const wal = readFileSync(dbPath + '-wal');
  assert.ok(main.includes(sample) && wal.length > 0);
  const interrupted = state(dbPath);
  assert.equal(interrupted.old, 0);
  assert.match(interrupted.rows[0].cmd_or_err, /已脱敏/);
  const scan = await run('scan-secrets');
  assert.equal(scan.code, 1);
  assert.equal(scan.clean, false);
  assert.equal(scan.hostDatabases.total, 0);
  assert.equal(pending(dbPath), JSON.stringify({ kind: 'full' }));
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    reader.exec('BEGIN; SELECT * FROM search_docs');
    const busy = await run();
    assert.equal(busy.code, 1);
    assert.equal(busy.verification.clean, false);
    assert.equal(busy.hostDatabases.redacted, 0);
    assert.equal(busy.hostDatabases.files[0].reason, 'database_busy');
    assert.ok(readFileSync(dbPath).equals(main) && readFileSync(dbPath + '-wal').equals(wal));
  } finally { reader.close(); }
  const retry = await run();
  assert.equal(retry.code, 0);
  assert.equal(retry.hostDatabases.redacted, 0);
  assert.equal(retry.verification.clean, true);
  before.rows[0].cmd_or_err = interrupted.rows[0].cmd_or_err;
  assert.deepEqual(state(dbPath), { ...before, raw: false, old: 0 });
  for (const suffix of ['-wal', '-journal', '-shm']) {
    if (existsSync(dbPath + suffix)) assert.equal(readFileSync(dbPath + suffix).includes(sample), false);
  }
  assert.ok(!existsSync(dbPath + '-wal') || !readFileSync(dbPath + '-wal').length);
  assert.deepEqual((await run('scan-secrets')).hostDatabases.files, []);
});

test('提交后真实游标阻止 VACUUM，关闭连接自动检查点仍不能解除待整理状态', async t => {
  const { dbPath, run } = setup(t);
  let cursor;
  const result = redactDatabaseFile(dbPath, { detached: false, beforeCommit(db) {
    cursor = db.prepare('SELECT id FROM search_docs').iterate();
    cursor.next();
  } });
  assert.equal(result.ok, false);
  assert.equal(result.redacted, 1);
  assert.equal(result.vacuumed, false);
  assert.equal(state(dbPath).old, 0);
  assert.equal(pending(dbPath), JSON.stringify({ kind: 'full' }));
  assert.equal((await run('scan-secrets')).code, 1);
  const retry = await run();
  assert.equal(retry.code, 0);
  assert.equal(retry.hostDatabases.redacted, 0);
  assert.equal(pending(dbPath), undefined);
});

test('全量标记写入失败须一并回滚正文、索引，解除标记失败须保留待恢复状态', async t => {
  const { dbPath, run } = setup(t, 2);
  const before = state(dbPath);
  const change = sql => {
    const db = new DatabaseSync(dbPath);
    try { db.exec(sql); } finally { db.close(); }
  };
  change(`CREATE UNIQUE INDEX block ON schema_meta ((1)) WHERE key IN ('schema_version','${pendingKey}')`);
  const rejected = await run();
  assert.equal(rejected.code, 1);
  assert.equal(rejected.hostDatabases.redacted, 0);
  assert.deepEqual(state(dbPath), before);
  change('DROP INDEX block');
  for (const redacted of [2, 0]) {
    const attempt = redactDatabaseFile(dbPath, { detached: false, beforeCommit(db) {
      // 限制标记清除的小事务，第一次检查点仍可成功。
      const exec = db.exec.bind(db);
      db.exec = sql => {
        if (/^BEGIN/i.test(sql)) exec('PRAGMA query_only=ON');
        return exec(sql);
      };
    } });
    assert.equal(attempt.ok, false);
    assert.equal(attempt.redacted, redacted);
    assert.equal(attempt.vacuumed, true);
    assert.equal((await run('scan-secrets')).code, 1);
    assert.equal(state(dbPath).old, 0);
    assert.equal(pending(dbPath), JSON.stringify({ kind: 'full' }));
  }
  assert.equal((await run()).code, 0);
  assert.equal(pending(dbPath), undefined);
});

test('清除标记后的最终截断被活动游标阻止，重新登记后仍可续跑', async t => {
  const { dbPath, run } = setup(t);
  let attempts = 0, cursor;
  const result = redactDatabaseFile(dbPath, { detached: false, beforeCommit(db) {
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      if (/wal_checkpoint/i.test(sql) && ++attempts === 2) {
        cursor = prepare('SELECT id FROM search_docs').iterate();
        cursor.next();
      }
      return prepare(sql);
    };
  } });
  assert.equal(result.ok, false);
  assert.equal(result.redacted, 1);
  assert.equal(result.vacuumed, true);
  assert.equal(attempts, 2);
  assert.equal(pending(dbPath), JSON.stringify({ kind: 'full' }));
  assert.equal((await run('scan-secrets')).code, 1);
  assert.equal((await run()).code, 0);
  assert.equal(pending(dbPath), undefined);
});

test('全量清洗不能接管定向标记，缺少标记表的 WAL 也不允许部分提交', async t => {
  const { dbPath, run } = setup(t);
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(pendingKey, JSON.stringify({ kind: 'search', id: 1 }));
  } finally { db.close(); }
  const before = state(dbPath);
  assert.equal(redactDatabaseFile(dbPath, { detached: false }).ok, false);
  assert.equal((await run()).code, 1);
  assert.deepEqual(state(dbPath), before);
  const legacy = new DatabaseSync(dbPath);
  try { legacy.exec('DROP TABLE schema_meta'); } finally { legacy.close(); }
  assert.equal(redactDatabaseFile(dbPath, { detached: false }).ok, false);
  assert.equal((await run()).code, 1);
  const check = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(check.prepare('SELECT count(*) n FROM docs_fts WHERE docs_fts MATCH ?').get(sample).n, 1);
  } finally { check.close(); }
});

test('宿主 WAL 有已提交帧及进行中的写事务时，清洗拒写并保留原日志', async t => {
  const { dbPath, run } = setup(t);
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0; UPDATE search_files SET updated_ms=11; BEGIN IMMEDIATE; UPDATE search_files SET updated_ms=12');
    const main = readFileSync(dbPath);
    const wal = readFileSync(dbPath + '-wal');
    assert.ok(wal.length > 0);
    const busy = await run();
    assert.equal(busy.code, 1);
    assert.equal(busy.hostDatabases.files[0].reason, 'database_busy');
    assert.equal(busy.hostDatabases.redacted, 0);
    assert.ok(readFileSync(dbPath).equals(main) && readFileSync(dbPath + '-wal').equals(wal));
    assert.equal(state(dbPath).files[0].updated_ms, 11);
    writer.exec('ROLLBACK');
  } finally { writer.close(); }
  assert.equal((await run()).code, 0);
  assert.equal(state(dbPath).files[0].updated_ms, 11);
});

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
