import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hasLegacyDataToRelocate, relocateTiangongData } from '../src/core/data-relocation.mjs';
import { getReviewTicketDir } from '../src/core/evolution-scan.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import { scanAllSecrets, redactAllSecrets } from '../src/core/secret-maintenance.mjs';
import { scanDirectorySecrets, redactDirectorySecrets } from '../src/core/secret-scan.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';

import { legacy0223InsertSignals } from './helpers/legacy-0223-db.mjs';
import { getLegacyEvolutionDbPath, migrateLegacyEvolutionDb } from '../src/core/evolution-db-location.mjs';

const key = 'a1b2c3d4e5f6b7a8';
const token = 'ghp_' + 'Z5sy2MmD'.repeat(4) + '71tB';
const ticket = { schemaVersion: 1, workspaceHash: key, untilId: 5, cutoffTs: 100, createdMs: 200,
  presentedIds: [2, 4], noiseIds: [], expiredIds: [], truncatedClusters: 0 };
const filename = key + '-5-100.json';
const mirror = 'C:/Users/demo/repo/.claude/tiangong-memory.json';
const state = { mtimeMs: 4.5, size: 10, hash: 'a'.repeat(64) };

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-old-records-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dataDir = join(base, 'pd');
  mkdirSync(dataDir);
  const home = resolveTiangongHomeForData(dataDir);
  const old = join(dataDir, 'evolve-review', filename);
  const next = join(getReviewTicketDir(dataDir), filename);
  const project = join(dataDir, 'projects', key);
  return { base, dataDir, home, old, next, bridge: join(project, 'bridge-state.json'),
    water: join(project, 'repo-memory-sync.json'), run: () => relocateTiangongData({ dataDir }) };
}
function put(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  const buf = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
  writeFileSync(path, buf);
  return buf;
}

test('产品迁移遇到同目录认领中断且无暂存目录时主动收尾', t => {
  const { dataDir, home } = fixture(t);
  legacy0223InsertSignals(dataDir, [{ uid: 'seed', ts: 100 }]);
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  const file = join(dataDir, 'db', 'evolution.relocating.db');
  renameSync(getLegacyEvolutionDbPath({ dataDir }), file);
  assert.equal(existsSync(join(home, 'backups', '.relocating')), false);
  const result = runProductMigration({ dataDir });
  assert.equal(result.ok, true);
  assert.equal(result.report.legacyBackup?.state, 'moved');
  assert.equal(existsSync(file), false);
});

test('W1R3-03 新水位已落盘的旧污染不漏报，不自动改写', t => {
  const { dataDir, water } = fixture(t);
  const raw = put(water, { ...state, hash: token });
  const report = scanAllSecrets({ dataDir });
  assert.equal(report.clean, false);
  assert.ok(report.total > 0);
  assert.equal(redactAllSecrets({ dataDir }).ok, false);
  assert.deepEqual(readFileSync(water), raw);
});

test('W1R3-04 票据附加字段即使能被结构化识别也不能跨目录传递', t => {
  const { old, next, run } = fixture(t);
  const raw = put(old, { ...ticket, DB_PASSWORD: 'Vr8!' + 'NuSm7q2Ks1Kz' });
  assert.equal(run().done, false);
  assert.deepEqual(readFileSync(old), raw);
  assert.equal(existsSync(next), false);
});

test('W1R3-03 独立归位拒绝含令牌的旧水位，新水位也在复扫范围内', t => {
  const { dataDir, bridge, water, run } = fixture(t);
  const raw = put(bridge, { [mirror]: { ...state, hash: token } });
  assert.equal(hasLegacyDataToRelocate({ dataDir }), true);
  const res = run();
  assert.equal(res.done, false);
  assert.equal(JSON.stringify(res).includes(token), false);
  assert.deepEqual(readFileSync(bridge), raw);
  assert.equal(existsSync(water), false);
  rmSync(bridge);
  put(water, { ...state, hash: token });
  const report = scanAllSecrets({ dataDir });
  assert.equal(report.clean, false);
  assert.ok(report.total > 0);
  assert.equal(JSON.stringify(report).includes(token), false);
});
for (const bad of ['short', '', 'b'.repeat(63), 'g'.repeat(64)]) {
  test('W1R3-03 共享经验摘要无效时保留水位原件 ' + bad.length, t => {
    const { bridge, water, run } = fixture(t);
    const raw = put(bridge, { [mirror]: { ...state, hash: bad } });
    assert.equal(run().done, false);
    assert.deepEqual(readFileSync(bridge), raw);
    assert.equal(existsSync(water), false);
  });
}

test('W1R3-03 水位目标不同、源损坏或包含重复键时不能删源', t => {
  const { bridge, water, run } = fixture(t);
  const existing = put(water, { ...state, size: 2 });
  for (const value of [{ [mirror]: state }, '{"x":1,"x":2}', '{']) {
    const raw = put(bridge, value);
    assert.equal(run().done, false);
    assert.deepEqual(readFileSync(bridge), raw);
    assert.deepEqual(readFileSync(water), existing);
  }
});

test('W1R3-04 旧票据先按完整键值扫描，不能经产品迁移或独立归位写入', t => {
  const { dataDir, old, next, run } = fixture(t);
  const raw = put(old, { ...ticket, DB_PASSWORD: 'Vr8!' + 'NuSm7q2Ks1Kz' });
  assert.equal(hasLegacyDataToRelocate({ dataDir }), true);
  const report = scanAllSecrets({ dataDir });
  assert.equal(report.clean, false);
  assert.ok(report.total > 0);
  assert.equal(runProductMigration({ dataDir }).ok, false);
  assert.equal(run().done, false);
  assert.deepEqual(readFileSync(old), raw);
  assert.equal(existsSync(next), false);
});

test('W1R3-05 同名不同编号保留双方，仅等价内容去重并收尾状态', t => {
  const { home, old, next, run } = fixture(t);
  const original = put(old, ticket);
  const target = put(next, { ...ticket, presentedIds: [1] });
  for (let i = 0; i < 2; i++) {
    assert.equal(run().done, false);
    assert.deepEqual(readFileSync(old), original);
    assert.deepEqual(readFileSync(next), target);
    assert.equal(readMigrationStatus(home).relocation.status, 'pending');
  }
  const valid = put(next, JSON.stringify(ticket, null, 2));
  assert.equal(run().done, true);
  assert.deepEqual(readFileSync(next), valid);
  assert.equal(existsSync(old), false);
  assert.equal(readMigrationStatus(home).relocation.status, 'done');
});

for (const kind of ['source', 'destination', 'hardlink']) {
  test('W1R3-06 票据拒绝目录联接和多链接文件 ' + kind, t => {
    const { base, old, next, run } = fixture(t);
    const outside = join(base, 'other', filename);
    const raw = put(outside, ticket);
    if (kind === 'hardlink') {
      mkdirSync(dirname(old), { recursive: true });
      linkSync(outside, old);
    } else {
      const dir = dirname(kind === 'source' ? old : next);
      mkdirSync(dirname(dir), { recursive: true });
      symlinkSync(dirname(outside), dir, process.platform === 'win32' ? 'junction' : 'dir');
      if (kind === 'destination') put(old, ticket);
    }
    assert.equal(run().done, false);
    assert.deepEqual(readFileSync(outside), raw);
    assert.deepEqual(readFileSync(old), raw);
  });
}

test('W1R3-15 文件名含凭据时只读扫描与清洗均拒绝，报告不回显路径', t => {
  const { base } = fixture(t);
  const path = join(base, token + '.json');
  put(path, {});
  for (const check of [scanDirectorySecrets, redactDirectorySecrets]) {
    const result = check(base);
    assert.equal(result.ok, false);
    assert.ok(result.failures.some(f => f.reason === 'sensitive_path'));
    assert.equal(JSON.stringify(result).includes(token), false);
    assert.equal(readFileSync(path, 'utf8'), '{}');
  }
});

for (const suffix of ['', '-journal', '-shm', '-wal']) {
  test('旧库归位中断的认领件不可漏扫或被普通清洗改写 ' + (suffix || '主库'), t => {
    const { dataDir } = fixture(t);
    const file = join(dataDir, 'db', 'evolution.relocating.db' + suffix);
    if (suffix) put(file, token);
    else {
      mkdirSync(dirname(file));
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE demo(value TEXT)');
      db.prepare('INSERT INTO demo(value) VALUES (?)').run(token);
      db.close();
    }
    const before = readFileSync(file);
    const scan = scanAllSecrets({ dataDir });
    assert.equal(scan.clean, false);
    assert.equal(scan.ok, false);
    assert.equal(redactAllSecrets({ dataDir }).ok, false);
    assert.deepEqual(readFileSync(file), before);
  });
}
