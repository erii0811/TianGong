import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  findHistoricalPrefixBreakdown, findPrefixChangeBetween, getPrefixFingerprintPath, scanPrefixFingerprintsOnce
} from '../src/core/prefix-fingerprint.mjs';
import { findCredentials, STRUCTURAL_CREDENTIAL_RULE_IDS } from '../src/core/privacy-redact.mjs';
import { redactDatabaseFile, scanFileBytes } from '../src/core/secret-scan.mjs';
import { createLogBuffer } from '../src/modules/dev-servers/log-buffer.mjs';

const sample = 'ghp_' + 'N2x8pR5z'.repeat(4) + 'g6Uw';
const bearer = 'N7aZ5dE6JhXfuT2M_Q4p';
const boundary = 4 * 1024 * 1024;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-sink-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('W1R4-08 令牌两侧都有配色，复位码后紧跟普通标签', () => {
  const line = '日志 \x1b[32m' + sample + '\x1b[0m_tag\n';
  const [visible] = createLogBuffer().push('stdout', line);
  assert.match(visible.text, /已脱敏/);
  assert.equal(visible.text.includes(sample.slice(0, 8)), false);
});

for (const [label, control] of [['配色', '\x1b[0m'], ['超链接', '\x1b]8;;\x07'], ['不可见字符', '\u200b'], ['控制符', '\x08']]) {
  test('W1R4-08 ' + label + '与后缀相邻不泄漏令牌，仍能识别中间插入的控制码', () => {
    const buf = createLogBuffer();
    const raw = '输出 ' + sample + control + '_tag';
    assert.equal(findCredentials(raw).length, 1);
    assert.deepEqual(buf.push('stdout', raw.slice(0, 16)), []);
    const [line] = buf.push('stdout', raw.slice(16) + '\n');
    assert.match(line.text, /已脱敏/);
    assert.equal(line.text.includes(sample.slice(-9)), false);
    buf.push('stderr', raw);
    assert.match(buf.flush('stderr')[0].text, /已脱敏/);
    const split = '输出 ' + sample.slice(0, 20) + control + sample.slice(20);
    assert.match(buf.push('stdout', split + '\n')[0].text, /已脱敏/);
    assert.equal(buf.push('stdout', '普通' + control + '信息\n')[0].text, '普通信息');
    assert.equal(JSON.stringify([buf.stats(), buf.query()]).includes(sample.slice(0, 12)), false);
  });
}

function prefixFixture(t) {
  const dir = fixture(t);
  const dataDir = join(dir, 'data');
  const configRoot = join(dir, 'host');
  const opts = { dataDir, configRoot, appDataDir: join(dir, 'app'), tiangongHome: join(dir, 'home'), workspaceRoots: [] };
  const file = getPrefixFingerprintPath(dataDir);
  const rule = join(configRoot, 'AGENTS.md');
  const start = Date.now() - 1000;
  const scan = offset => scanPrefixFingerprintsOnce({ ...opts, now: start + offset });
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  mkdirSync(configRoot);
  writeFileSync(rule, '说明');
  assert.equal(scan(0).ok, true);
  writeFileSync(rule, '更新说明');
  assert.equal(scan(100).changed, true);
  return { rule, opts, file, read, scan, start };
}

test('W1R4-10 旧缓存文件摘要不能进入本次变化或历史快照', t => {
  const { file, rule, read, scan } = prefixFixture(t);
  const cache = read();
  Object.values(cache.files)[0].sha256 = sample;
  writeFileSync(file, JSON.stringify(cache));
  writeFileSync(rule, '再次更新说明');
  const result = scan(200);
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(result).includes(sample), false);
  assert.equal(JSON.stringify(read()).includes(sample), false);
  assert.match(Object.values(read().files)[0].sha256, /^[0-9a-f]{64}$/);
});

test('W1R4-10 只有历史摘要异常也要清理，不等下次文件变更', t => {
  const { file, opts, read, scan, start } = prefixFixture(t);
  const cache = read();
  cache.snapshots[0].files[0].sha256 = sample;
  cache.changes[0].prevSha256 = sample;
  cache.changes[0].nextSha256 = sample;
  cache.changes.push({ ...cache.changes[0], prevSha256: 'recent-old-10', nextSha256: 'recent-new-10' });
  writeFileSync(file, JSON.stringify(cache));
  const history = findHistoricalPrefixBreakdown(start + 1, opts);
  const changes = findPrefixChangeBetween(start, start + 110, opts);
  assert.equal(JSON.stringify({ history, changes }).includes(sample), false);
  assert.equal(scan(200).changed, false);
  assert.equal(JSON.stringify(read()).includes(sample), false);
  assert.equal(read().changes.at(-1).prevSha256, '');
  assert.equal(read().changes.at(-1).nextSha256, '');
});

test('W1R4-11 认证上下文跨分块时只计一次，保留 UTF-8 与邻近命中', t => {
  const file = join(fixture(t), 'bytes.bin');
  const data = Buffer.alloc(boundary + 9000);
  for (const [prefix, value, tail, delta] of [
    ['验证 Bearer ', bearer, ' ', 0],
    ['中文 Basic ', bearer, ' ', 3],
    ['中文 Bearer ', bearer, ' ', -1],
    [' mysql://demo:', 'Ae8mK43_ajWY9p', '@host ', 2]
  ]) {
    data.fill(0);
    data.write(prefix + value + tail, boundary + delta - Buffer.byteLength(prefix));
    data.write('日志 ' + sample + ' ', boundary + 120);
    writeFileSync(file, data);
    const whole = findCredentials(data.toString('utf8'), { only: STRUCTURAL_CREDENTIAL_RULE_IDS });
    assert.equal(whole.length, 2);
    const res = scanFileBytes(file);
    assert.equal(res.ok, true);
    assert.equal(res.bytes, data.length);
    assert.equal(res.count, whole.length, prefix);
  }
});

test('W1R4-11 SQLite 只在 WAL 留下的跨块原文不能漏报', t => {
  const file = join(fixture(t), 'sample.db');
  const db = new DatabaseSync(file);
  try {
    const wal = file + '-wal';
    db.exec('PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF; PRAGMA secure_delete=ON; CREATE TABLE info(x TEXT); INSERT INTO info VALUES (0)');
    const write = db.prepare('UPDATE info SET x=?');
    const frame = 4096 + 24;
    const frames = Math.floor((boundary + 100 - statSync(wal).size) / frame);
    for (let i = 0; i < frames; i++) write.run(i + 20);
    const padding = statSync(wal).size + frame - boundary - bearer.length - 2;
    write.run(' 备注 Bearer ' + bearer + ' '.repeat(padding));
    db.exec('DELETE FROM info');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM info').get().n, 0);
    const raw = readFileSync(wal);
    assert.ok(raw.indexOf('Bearer ') >= boundary - 7 && raw.indexOf('Bearer ') < boundary);
    assert.ok(raw.indexOf(bearer) >= boundary);
    assert.equal(findCredentials(raw.toString('utf8'), { only: STRUCTURAL_CREDENTIAL_RULE_IDS }).length, 1);
    assert.equal(scanFileBytes(wal).count, 1);
  } finally {
    db.close();
  }
});

test('W1R4-19 备份任一行受阻时清洗事务整体回滚，避免重试将半清洗的内容误判为用户修改', t => {
  const file = join(fixture(t), 'staged.db');
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE demo(v TEXT); CREATE TRIGGER stop_update BEFORE UPDATE ON demo WHEN OLD.rowid=2 BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    db.prepare('INSERT INTO demo VALUES (?), (?)').run(sample, sample);
  } finally {
    db.close();
  }
  const first = redactDatabaseFile(file);
  assert.equal(first.ok, false);
  assert.equal(first.failed.length, 1);
  assert.equal(first.redacted, 0);
  const retry = new DatabaseSync(file);
  try {
    assert.equal(retry.prepare('SELECT count(*) AS n FROM demo WHERE v=?').get(sample).n, 2);
    retry.exec('DROP TRIGGER stop_update');
  } finally {
    retry.close();
  }
  assert.equal(redactDatabaseFile(file).ok, true);
  assert.equal(readFileSync(file).includes(sample), false);
});
