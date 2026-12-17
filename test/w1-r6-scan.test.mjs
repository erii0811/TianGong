import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { findCredentials, STRUCTURAL_CREDENTIAL_RULE_IDS } from '../src/core/privacy-redact.mjs';
import { scanFileBytes, scanDirectorySecrets, redactDirectorySecrets } from '../src/core/secret-scan.mjs';

const block = 4 * 1024 * 1024;
const token = n => 'eyJ' + 'YZ3JaF73'.repeat(4) + '.eyJ' + 'Ukd1a2'.repeat(n) + '.Aj22rX5uH23a';
const full = data => findCredentials(data.toString('utf8'), { only: STRUCTURAL_CREDENTIAL_RULE_IDS });
function dir(t) {
  const path = mkdtempSync(join(tmpdir(), 'tg-scan-boundary-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

for (const [label, value, start] of [
  ['长令牌', token(1250), -8],
  ['起点超出左侧预读区', token(3600), -9500],
  ['认证标签的空白', 'Bearer ' + ' '.repeat(10900) + 'QkZ4MC1yY2VsYW5wMGlqMg==', -7200],
  ['多字节分隔', '测 ' + token(1200), -1],
  ['跨两条块边界', token(710000), -5000]
]) {
  test('W1R5-05 保留完整字段并对相邻项只计一次 ' + label, t => {
    const file = join(dir(t), 'sample.bin');
    const bytes = Buffer.concat([Buffer.alloc(block + start), Buffer.from(value + ' ' + token(8) + ' ')]);
    writeFileSync(file, bytes);
    assert.equal(full(bytes).length, 2);
    const result = scanFileBytes(file);
    assert.equal(result.ok, true);
    assert.equal(result.bytes, bytes.length);
    assert.equal(result.count, 2);
  });
}

test('W1R5-05 连续字段超过缓存上限，拒绝报告扫描成功', t => {
  const path = join(dir(t), 'continuous.bin');
  writeFileSync(path, Buffer.alloc(block * 10, 65));
  const result = scanFileBytes(path);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unterminated_field_limit');
});

test('W1R5-05 离线 WAL 跨块长令牌经扫描、清洗及独立复扫无残留', t => {
  const source = join(dir(t), 'temp.db');
  const backup = dir(t);
  const file = join(backup, 'backup.db');
  const wal = file + '-wal';
  const secret = token(980);
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA page_size=16384; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF; PRAGMA secure_delete=ON; CREATE TABLE info(v TEXT); INSERT INTO info VALUES(1)');
    const write = db.prepare('UPDATE info SET v=?');
    const frame = 16384 + 24;
    const steps = Math.floor((block + 100 - statSync(source + '-wal').size) / frame);
    for (let i = 0; i < steps; i++) write.run(i + 100);
    const offset = statSync(source + '-wal').size + frame - block;
    write.run(' session ' + secret + ' '.repeat(offset - secret.length + 7));
    db.exec('DELETE FROM info');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM info').get().n, 0);
    copyFileSync(source, file);
    copyFileSync(source + '-wal', wal);
  } finally {
    db.close();
  }
  const before = readFileSync(wal);
  assert.ok(before.indexOf(secret) >= block - 12 && before.indexOf(secret) < block);
  assert.equal(full(before).length, 1);
  assert.equal(scanFileBytes(wal).count, 1);
  assert.equal(scanDirectorySecrets(backup).clean, false);
  assert.equal(redactDirectorySecrets(backup).ok, true);
  assert.equal(scanDirectorySecrets(backup).clean, true);
  for (const path of [file, wal, file + '-journal']) {
    assert.equal(existsSync(path) && readFileSync(path).includes(secret.slice(-32)), false);
  }
});
