import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { ensureSearchFtsDb } from '../src/core/session-search-fts.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { openEvolutionDb } from '../src/core/evolution-store.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const fake = 'TestOnly' + '84k2d9e6F1';
const value = 'tool --password=' + fake + ' --dry-run';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-search-scope-'));
  const { dbPath, ftsAvailable } = ensureSearchFtsDb({ dataDir });
  assert.equal(ftsAvailable, true);
  const search = new DatabaseSync(dbPath);
  try {
    const insert = search.prepare("INSERT INTO search_docs(source,conversation_id,turn_index,cmd_or_err,indexed_ms) VALUES('ag','sample',?,?,1)");
    insert.run(1, value);
    insert.run(2, 'ordinary ' + value);
  } finally { search.close(); }
  const queue = getPendingSignalsPath(dataDir);
  writeFileSync(queue, JSON.stringify({ uid: 'pending', ts: Date.now(), signalType: 'gate_intercept', payload: {} }) + '\n');
  const original = readFileSync(queue);
  const db = openEvolutionDb({ dataDir });
  const signals = () => db.prepare('SELECT count(*) AS n FROM friction_signals').get().n;
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  async function run(...args) {
    let output = '';
    const exit = await runEvolutionCli([...args, '--data-dir', dataDir, '--json'], { stdout: s => { output += s; } });
    assert.equal(output.includes(fake), false);
    assert.equal(output.includes(sha(value)), false);
    assert.equal(output.includes(dataDir), false);
    return { exit, result: JSON.parse(output) };
  }
  const checkUnrelated = () => {
    assert.deepEqual(readFileSync(queue), original);
    assert.equal(signals(), 0);
  };
  return { dataDir, dbPath, run, checkUnrelated };
}

test('全局清洗禁止静默忽略范围、目标和散列约束', async t => {
  const { dbPath, run, checkUnrelated } = fixture(t);
  const original = sha(readFileSync(dbPath));
  for (const args of [['--scope', 'search'], ['--id', '1'], ['--expected-sha256', sha(value)]]) {
    const { exit, result } = await run('redact-secrets', ...args);
    assert.equal(exit, 1);
    assert.equal(result.ok, false);
    assert.equal(sha(readFileSync(dbPath)), original);
    checkUnrelated();
  }
});

test('搜索缓存定点脱敏只更新目标命令字段和对应全文索引，不清其他记录或合并队列', async t => {
  const { dbPath, run, checkUnrelated } = fixture(t);
  const { exit, result } = await run('redact-search-cache', '--id', '1', '--expected-sha256', sha(value));
  assert.equal(exit, 0);
  assert.equal(result.ok, true);
  assert.equal(result.changed, 1);
  assert.equal(result.verified, true);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT cmd_or_err AS text FROM search_docs ORDER BY id').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].text.includes(fake), false);
    assert.match(rows[0].text, /--dry-run$/);
    assert.equal(rows[1].text, 'ordinary ' + value);
    assert.deepEqual(db.prepare('SELECT rowid FROM docs_fts WHERE docs_fts MATCH ?').all(fake).map(r => r.rowid), [2]);
  } finally { db.close(); }
  checkUnrelated();
});

test('定点入口缺少数据目录、摘要改变、参数重复和附带其他范围均拒写', async t => {
  const { dataDir, run, dbPath, checkUnrelated } = fixture(t);
  const original = sha(readFileSync(dbPath));
  const args = ['--id', '1', '--expected-sha256', sha(value)];
  for (const extra of [[], ['--id', '1'], ['--id', '1', '--expected-sha256', sha('changed')],
    [...args, '--scope', 'all'], [...args, '--id', '2'], [...args, '--data-dir', tmpdir()],
    ['--id', '1e0', '--expected-sha256', sha(value)], [...args, '--force']]) {
    const { exit, result } = await run('redact-search-cache', ...extra);
    assert.equal(exit, 1);
    assert.equal(result.ok, false);
  }
  assert.equal(await runEvolutionCli(['redact-search-cache', ...args], { stdout: () => {} }), 1);
  // 不能先折叠越界段，再把看似正常的绝对路径交给维护函数。
  assert.equal(await runEvolutionCli(['redact-search-cache', ...args, '--data-dir', dataDir + '/sub/..'],
    { stdout: () => {} }), 1);
  checkUnrelated();
  assert.equal(sha(readFileSync(dbPath)), original);
});
