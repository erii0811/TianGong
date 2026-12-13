import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { getHomeEvolutionDbPath, migrateLegacyEvolutionDb } from '../src/core/evolution-db-location.mjs';
import { backupLegacyEvolutionDb } from '../src/core/data-relocation.mjs';
import { legacy0223InsertSignals } from './helpers/legacy-0223-db.mjs';

function fixture(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'tg-staged-progress-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  legacy0223InsertSignals(dataDir, [{ uid: 'original', ts: 1 }]);
  return { dataDir, file: getHomeEvolutionDbPath({ dataDir }) };
}

function blockRename(fn, block) {
  const original = fs.renameSync;
  let count = 0;
  try {
    fs.renameSync = (src, dest) => {
      if (block(src, dest)) {
        count++;
        throw Object.assign(new Error('占用'), { code: 'EBUSY' });
      }
      return original(src, dest);
    };
    syncBuiltinESMExports();
    const result = fn();
    assert.ok(count > 0);
    return result;
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
}

test('W1R5-07 备份发布中断后恢复早期活动库，已清洗的暂存件仍须核对接收进度', t => {
  const f = fixture(t);
  assert.equal(migrateLegacyEvolutionDb(f).state, 'migrated');
  const initial = join(f.dataDir, 'initial.db');
  const db = new DatabaseSync(f.file, { readOnly: true });
  try { db.prepare('VACUUM INTO ?').run(initial); } finally { db.close(); }
  legacy0223InsertSignals(f.dataDir, [{ uid: 'late', ts: 2 }]);
  const first = blockRename(() => backupLegacyEvolutionDb(f), src => src.endsWith(join('.relocating', 'evolution.db')));
  assert.equal(first.state, 'busy');
  for (const suffix of ['-wal', '-shm', '']) {
    if (fs.existsSync(f.file + suffix)) fs.renameSync(f.file + suffix, f.file + '.saved' + suffix);
  }
  fs.copyFileSync(initial, f.file);
  const next = backupLegacyEvolutionDb(f);
  assert.equal(next.state, 'moved');
  const result = new DatabaseSync(f.file, { readOnly: true });
  try {
    assert.deepEqual(result.prepare('SELECT uid FROM friction_signals ORDER BY id').all().map(r => r.uid), ['original', 'late']);
  } finally {
    result.close();
  }
  assert.equal(next.mergedSignals, 1);
});

test('W1R5-03 迁移副本发布失败，自己的文件和证明都要清理', t => {
  const f = fixture(t);
  const result = blockRename(() => migrateLegacyEvolutionDb(f), (_, dest) => dest === f.file);
  assert.equal(result.state, 'failed');
  assert.deepEqual(fs.readdirSync(dirname(f.file)).filter(n => n.includes('.migrating-') || n.startsWith('.vacuum-')), []);
});
