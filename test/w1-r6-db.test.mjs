import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { getHomeEvolutionDbPath, migrateLegacyEvolutionDb } from '../src/core/evolution-db-location.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { scanAllSecrets, redactAllSecrets } from '../src/core/secret-maintenance.mjs';
import { legacy0223InsertSignals } from './helpers/legacy-0223-db.mjs';

const secret = 'ghp_' + 'Lm8N2r69'.repeat(4) + '29ge';
function fixture(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'tg-snapshot-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const active = getHomeEvolutionDbPath({ dataDir });
  const dir = dirname(active);
  fs.mkdirSync(dir, { recursive: true });
  return { dataDir, active, dir };
}

function stopDuringMigration(f) {
  legacy0223InsertSignals(f.dataDir, [{ uid: 'first', ts: 100, target: secret }]);
  const imports = new URL('../src/core/evolution-db-location.mjs', import.meta.url).href;
  const worker = join(f.dataDir, 'interrupt.mjs');
  fs.writeFileSync(worker, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { migrateLegacyEvolutionDb } from '${imports}';
    const list = fs.readdirSync;
    fs.readdirSync = (dir, ...args) => {
      const result = list(dir, ...args);
      if (dir === process.argv[3] && result.some(n => typeof n === 'string' && n.startsWith('evolution.db.migrating-'))) {
        process.exit(73);
      }
      return result;
    };
    syncBuiltinESMExports();
    migrateLegacyEvolutionDb({ dataDir: process.argv[2] });
  `);
  const child = spawnSync(process.execPath, [worker, f.dataDir, f.dir], { timeout: 20000 });
  assert.equal(child.status, 73, String(child.stderr));
  const name = fs.readdirSync(f.dir).find(n => n.startsWith('evolution.db.migrating-'));
  assert.ok(name);
  const copy = join(f.dir, name);
  assert.ok(fs.readFileSync(copy).includes(secret));
  return copy;
}

test('W1R5-03 旧进程又写入后，完整保留并清洗已核实的中断快照', t => {
  const f = fixture(t);
  const copy = stopDuringMigration(f);
  legacy0223InsertSignals(f.dataDir, [{ uid: 'late', ts: 200 }]);
  const res = runProductMigration(f);
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(copy), false);
  const saved = fs.readdirSync(join(dirname(f.dir), 'backups'), { recursive: true })
    .filter(n => n.includes('interrupted-') && n.endsWith('evolution.db'));
  assert.equal(saved.length, 1);
  for (const [path, n] of [[join(dirname(f.dir), 'backups', saved[0]), 1], [f.active, 2]]) {
    assert.equal(fs.readFileSync(path).includes(secret), false);
    const db = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) n FROM friction_signals').get().n, n); }
    finally { db.close(); }
  }
  assert.equal(scanAllSecrets(f).clean, true);
  assert.equal(runProductMigration(f).state, 'already');
});

test('W1R5-03 中断后被改过的唯一快照禁止改写，扫描和重试均不能误报成功', t => {
  const f = fixture(t);
  const copy = stopDuringMigration(f);
  const db = new DatabaseSync(copy);
  db.exec("CREATE TABLE private_notes(body TEXT); INSERT INTO private_notes VALUES('手改')");
  db.close();
  const original = fs.readFileSync(copy);
  assert.equal(runProductMigration(f).ok, false);
  assert.equal(scanAllSecrets(f).clean, false);
  assert.equal(redactAllSecrets(f).ok, false);
  assert.deepEqual(fs.readFileSync(copy), original);
});

test('W1R5-03 未核实来源的副本逐表检查，不回显、不清洗、不触碰普通同前缀文件', t => {
  const f = fixture(t);
  const path = f.active + '.migrating-99999-abc12345';
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE sample(v TEXT)');
  db.prepare('INSERT INTO sample VALUES (?)').run('DB_PASSWORD=Se67kuN!e12');
  db.close();
  const original = fs.readFileSync(path);
  const report = scanAllSecrets(f);
  assert.ok(report.total > 0);
  assert.equal(report.clean, false);
  assert.equal(JSON.stringify(report).includes('Se67kuN'), false);
  assert.equal(redactAllSecrets(f).ok, false);
  assert.deepEqual(fs.readFileSync(path), original);
  fs.renameSync(path, f.active + '.migrating-notes');
  assert.equal(scanAllSecrets(f).clean, true);
});

test('W1R5-03 伴随文件孤立或是链接时保持原样，拒报已完成', t => {
  const f = fixture(t);
  const family = f.active + '.migrating-99999-bbba1234';
  fs.writeFileSync(family + '-wal', secret);
  assert.equal(scanAllSecrets(f).ok, false);
  assert.ok(scanAllSecrets(f).total > 0);
  fs.linkSync(family + '-wal', family);
  assert.equal(redactAllSecrets(f).ok, false);
  assert.equal(fs.readFileSync(family, 'utf8'), secret);
  assert.equal(fs.statSync(family).nlink, 2);
  assert.equal(migrateLegacyEvolutionDb(f).state, 'nothing');
});
