import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { getHomeEvolutionDbPath, getLegacyEvolutionDbPath, getLegacyMigrationMarkerPath, migrateLegacyEvolutionDb } from '../src/core/evolution-db-location.mjs';
import { relocateTiangongData } from '../src/core/data-relocation.mjs';
import { legacy0223InsertSignals, legacy0223CreateInboxProposal } from './helpers/legacy-0223-db.mjs';

function usingDb(path, fn) {
  const db = new DatabaseSync(path);
  try { return fn(db); } finally { db.close(); }
}

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-merge-recovery-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const opts = { dataDir };
  const active = getHomeEvolutionDbPath(opts);
  const legacy = getLegacyEvolutionDbPath(opts);
  const marker = getLegacyMigrationMarkerPath(opts);
  const insert = (...names) => legacy0223InsertSignals(dataDir, names.map((uid, i) => ({ uid, ts: i + 1 })));
  insert('seed');
  assert.equal(migrateLegacyEvolutionDb(opts).state, 'migrated');
  const initial = join(dataDir, 'first.db');
  usingDb(active, db => db.prepare('VACUUM INTO ?').run(initial));
  insert('late1', 'late2');
  const move = () => relocateTiangongData(opts).report.evolutionDb;
  const list = () => usingDb(active, db => db.prepare('SELECT uid FROM friction_signals ORDER BY id').all().map(r => r.uid));
  const read = () => JSON.parse(readFileSync(marker, 'utf8'));
  return { dataDir, active, legacy, marker, initial, move, insert, list, read };
}

test('W1R5-07 恢复活动库后按实际接收进度重并，保留期正常清理不会重放', t => {
  const f = fixture(t);
  legacy0223CreateInboxProposal(f.dataDir, { title: '待确认' });
  assert.equal(f.move().state, 'diverged');
  assert.equal(f.read().signalWatermark.id, 3);
  assert.deepEqual(f.list(), ['seed', 'late1', 'late2']);
  usingDb(f.active, db => db.exec("DELETE FROM friction_signals WHERE uid='late1'"));
  assert.equal(f.move().state, 'diverged');
  assert.deepEqual(f.list(), ['seed', 'late2']);
  for (const suffix of ['-wal', '-shm', '']) {
    if (existsSync(f.active + suffix)) renameSync(f.active + suffix, f.active + '.kept' + suffix);
  }
  copyFileSync(f.initial, f.active);
  usingDb(f.legacy, db => db.exec('DELETE FROM evolution_inbox'));
  assert.deepEqual(f.list(), ['seed']);
  assert.equal(f.move().state, 'moved');
  assert.deepEqual(f.list(), ['seed', 'late1', 'late2']);
  assert.equal(f.move().state, 'nothing');
});

for (const id of [2, 3]) {
  test('W1R5-07 同源外部标记提前到 ' + id + ' 时不能跳过未并入的记录', t => {
    const f = fixture(t);
    const current = f.read();
    current.signalWatermark.id = id;
    writeFileSync(f.marker, JSON.stringify(current));
    assert.equal(f.move().state, 'moved');
    assert.deepEqual(f.list(), ['seed', 'late1', 'late2']);
  });
}

test('W1R5-07 接收进度写入失败时信号和进度一起回滚', t => {
  const f = fixture(t);
  usingDb(f.active, db => db.exec("CREATE TRIGGER block_progress BEFORE INSERT ON schema_meta WHEN NEW.key LIKE 'legacy_signal_progress:%' BEGIN SELECT RAISE(ABORT, 'busy'); END"));
  assert.notEqual(f.move().state, 'moved');
  assert.equal(f.read().signalWatermark.id, 1);
  assert.equal(existsSync(f.legacy), true);
  assert.deepEqual(f.list(), ['seed']);
  usingDb(f.active, db => db.exec('DROP TRIGGER block_progress'));
  assert.equal(f.move().state, 'moved');
  assert.deepEqual(f.list(), ['seed', 'late1', 'late2']);
});
