import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { legacy0223InsertSignals, getLegacy0223DbPath, legacy0223CreateInboxProposal } from './helpers/legacy-0223-db.mjs';
import { getHomeEvolutionDbPath, migrateLegacyEvolutionDb, readLegacyMigrationMarker } from '../src/core/evolution-db-location.mjs';
import { readEvolutionMeta, scanEvolutionSecrets } from '../src/core/evolution-store.mjs';
import { runProductMigration, PRODUCT_MIGRATION_KEY, PRODUCT_MIGRATION_VERSION } from '../src/core/product-migration.mjs';
import { relocateTiangongData, LEGACY_DB_STAGING_DIRNAME } from '../src/core/data-relocation.mjs';
import { getGlobalMemoryDir, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';

const secret = 'ghp_' + 'Q8v6'.repeat(9);
function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-maintenance-'));
  const dataDir = join(base, 'data');
  const home = resolveTiangongHomeForData(dataDir);
  const workspaceRoot = join(base, 'project');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { dataDir, home, workspaceRoot };
}
function put(file, bytes = JSON.stringify({ note: secret })) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return file;
}

test('损坏的主库、缺少主库的日志、会话数量超限与链接均报告不完整', (t) => {
  const ctx = setup(t);
  const db = getHomeEvolutionDbPath(ctx);
  const assertIncomplete = (opts = ctx) => {
    const res = scanAllSecrets(opts);
    assert.equal(res.ok, false);
    assert.equal(res.clean, false);
  };
  put(db, 'not sqlite');
  assertIncomplete();
  unlinkSync(db);
  const orphan = put(db + '-journal', secret);
  assertIncomplete();
  assert.equal(redactAllSecrets(ctx).ok, false);
  assert.equal(readFileSync(orphan, 'utf8'), secret);
  unlinkSync(orphan);
  put(join(ctx.dataDir, 'state', 's1.json'), '{}');
  const file = put(join(ctx.dataDir, 'state', 's2.json'), '{}');
  assertIncomplete({ ...ctx, maxStateFiles: 1 });
  assert.equal(scanAllSecrets({ ...ctx, maxStateFiles: 2 }).clean, true);
  linkSync(file, join(ctx.dataDir, 'events.jsonl'));
  assertIncomplete();
});

test('迁移清洗旧事件、诊断和提炼目录，手改文件不能无损处理时不写完成标记，修复后重跑', (t) => {
  const ctx = setup(t);
  const bytes = Buffer.concat([Buffer.from([0xbf, 0xda]), Buffer.from(' token ' + secret)]);
  const manual = put(join(getGlobalMemoryDir(ctx.home), 'manual.md'), bytes);
  const files = [
    put(join(ctx.dataDir, 'events.jsonl')),
    put(join(ctx.dataDir, 'diagnostics', 'sample.json')),
    put(join(ctx.home, 'evolve-runs', 'round', 'proposals.json'))
  ];
  const first = runProductMigration(ctx);
  assert.equal(first.ok, false);
  assert.equal(first.state, 'redaction_failed');
  assert.equal(first.report.status, 'failed');
  assert.notEqual(readEvolutionMeta(PRODUCT_MIGRATION_KEY, ctx), PRODUCT_MIGRATION_VERSION);
  assert.deepEqual(readFileSync(manual), bytes);
  for (const f of files) assert.equal(readFileSync(f, 'utf8').includes(secret), false);
  put(manual, '正常手改');
  assert.equal(runProductMigration(ctx).state, 'migrated');
  assert.equal(runProductMigration(ctx).state, 'already');
  assert.equal(scanAllSecrets(ctx).clean, true);
});

test('旧版进程另写的提案可定位，清洗不得修改分歧旧库，重新迁移不得误报成功', (t) => {
  const ctx = setup(t);
  const file = getLegacy0223DbPath(ctx.dataDir);
  legacy0223InsertSignals(ctx.dataDir, [{ uid: 'old', ts: 1, target: 'test' }]);
  assert.equal(migrateLegacyEvolutionDb(ctx).state, 'migrated');
  assert.equal(relocateTiangongData(ctx).done, true);
  legacy0223CreateInboxProposal(ctx.dataDir, { title: '后来写入', draftPayload: { guidance: secret } });
  assert.equal(relocateTiangongData(ctx).report.evolutionDb.state, 'diverged');
  const before = readFileSync(file);
  const scan = scanAllSecrets(ctx);
  assert.ok(scan.database.legacy.total >= 1);
  assert.ok(scanEvolutionSecrets(ctx).total >= 1);
  assert.equal(scan.clean, false);
  assert.equal(redactAllSecrets(ctx).ok, false);
  assert.deepEqual(readFileSync(file), before);
  const result = runProductMigration(ctx);
  assert.equal(result.ok, false);
  assert.notEqual(readEvolutionMeta(PRODUCT_MIGRATION_KEY, ctx), PRODUCT_MIGRATION_VERSION);
  assert.equal(readFileSync(file).includes(secret), true);
});

test('暂存备份清洗失败保留唯一副本并等待重试，恢复后行数与内容可核对', (t) => {
  const ctx = setup(t);
  legacy0223InsertSignals(ctx.dataDir, [{ uid: 'old', ts: 1, target: secret }]);
  assert.equal(migrateLegacyEvolutionDb(ctx).state, 'migrated');
  const old = new DatabaseSync(getLegacy0223DbPath(ctx.dataDir));
  old.exec("CREATE TRIGGER block_clean BEFORE UPDATE ON friction_signals BEGIN SELECT RAISE(ABORT, 'hold'); END;");
  old.close();
  const first = relocateTiangongData(ctx);
  assert.equal(first.done, false);
  assert.notEqual(first.report.evolutionDb.state, 'moved');
  assert.notEqual(readLegacyMigrationMarker(ctx).backupRedacted, true);
  const path = join(ctx.home, 'backups', LEGACY_DB_STAGING_DIRNAME, 'evolution.db');
  assert.equal(existsSync(path), true);
  assert.equal(relocateTiangongData(ctx).done, false);
  const staged = new DatabaseSync(path);
  try {
    assert.equal(staged.prepare('SELECT target FROM friction_signals').get().target, secret);
    staged.exec('DROP TRIGGER block_clean');
  } finally { staged.close(); }
  const retried = relocateTiangongData(ctx);
  assert.equal(retried.done, true);
  assert.equal(retried.report.evolutionDb.state, 'moved');
  const backup = join(retried.report.evolutionDb.backupDir, 'evolution.db');
  assert.equal(readFileSync(backup).includes(secret), false);
  const check = new DatabaseSync(backup, { readOnly: true });
  try { assert.equal(check.prepare('SELECT COUNT(*) AS n FROM friction_signals').get().n, 1); }
  finally { check.close(); }
});

test('宿主缓存可以清洗，仓库、在用技能、执行配置只定位，不触碰鉴权状态和未指定项目', (t) => {
  const ctx = setup(t);
  const copies = ['context-ledger.json', 'prefix-fingerprints.json', 'model-catalog-cache.json', 'cache-stats.json', 'update-state.json',
    'diagnostics/item.json'].map((rel) => put(join(ctx.dataDir, rel)));
  const inputs = [
    put(join(ctx.dataDir, 'servers', 'sample.json')), put(join(ctx.dataDir, 'settings.json')),
    put(join(ctx.dataDir, 'projects', 'sample', 'policy.json')), put(join(ctx.home, 'skills', 'demo', 'SKILL.md'), secret),
    put(join(ctx.workspaceRoot, '.tiangong', 'launch.json')), put(join(ctx.workspaceRoot, '.claude', 'tiangong-memory.json'))
  ];
  const token = put(join(ctx.dataDir, 'runtime', 'session.json'));
  assert.equal(scanAllSecrets(ctx).total, copies.length + inputs.length);
  assert.equal(scanAllSecrets({ dataDir: ctx.dataDir }).total, copies.length + inputs.length - 2);
  const res = redactAllSecrets(ctx);
  assert.equal(res.ok, false);
  for (const f of copies) assert.equal(readFileSync(f).includes(secret), false);
  for (const f of [...inputs, token]) assert.equal(readFileSync(f).includes(secret), true);
  assert.equal(scanAllSecrets(ctx).total, inputs.length);
});

test('存量检索库清洗后重建外部内容 FTS，可搜索的正文保留，主库字节复扫为零', (t) => {
  const ctx = setup(t);
  const file = join(ctx.dataDir, 'db', 'search-fts.db');
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE search_docs (id INTEGER PRIMARY KEY, body TEXT); CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='search_docs', content_rowid='id')");
  db.prepare('INSERT INTO search_docs (id,body) VALUES (1, ?)').run('penguin ' + secret);
  db.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild')");
  db.close();
  assert.equal(scanAllSecrets(ctx).clean, false);
  assert.equal(redactAllSecrets(ctx).ok, true);
  const after = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(after.prepare("SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'penguin'").get().rowid, 1);
    assert.equal(after.prepare("SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'ghp'").get(), undefined);
  } finally { after.close(); }
  assert.equal(readFileSync(file).includes(secret), false);
  assert.equal(scanAllSecrets(ctx).clean, true);
});

test('归位前拒绝备份父目录联接，旧库留在原位，不写外部路径', (t) => {
  const ctx = setup(t);
  const original = getLegacy0223DbPath(ctx.dataDir);
  legacy0223InsertSignals(ctx.dataDir, [{ uid: 'old', ts: 1, target: secret }]);
  assert.equal(migrateLegacyEvolutionDb(ctx).state, 'migrated');
  const outside = join(ctx.workspaceRoot, 'external');
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(ctx.home, 'backups'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(relocateTiangongData(ctx).done, false);
  assert.equal(existsSync(original), true);
  assert.equal(existsSync(join(outside, LEGACY_DB_STAGING_DIRNAME)), false);
});

test('旧自动取词只剩在备份库里也要复扫和移除，保留手工触发器', (t) => {
  const ctx = setup(t);
  const file = join(ctx.home, 'backups', 'old', 'evolution.db');
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE project_memories(id INTEGER PRIMARY KEY, source_type TEXT, source_evidence_json TEXT, title TEXT, guidance TEXT);' +
    'CREATE TABLE memory_triggers(memory_id INTEGER, kind TEXT, value TEXT, evidence_json TEXT)');
  db.prepare("INSERT INTO project_memories VALUES (1,'external',?,'正常标题','保留正文')").run(JSON.stringify({ importer: 'claude' }));
  const add = db.prepare("INSERT INTO memory_triggers VALUES (1, 'keyword', ?, ?)");
  add.run('DetachedValue98', JSON.stringify({ from: 'import:claude' }));
  add.run('手工关键词', JSON.stringify({ from: 'manual' }));
  db.close();
  assert.ok(scanAllSecrets(ctx).backups.total > 0);
  assert.equal(redactAllSecrets(ctx).ok, true);
  assert.equal(readFileSync(file).includes('DetachedValue98'), false);
  const after = new DatabaseSync(file, { readOnly: true });
  try { assert.deepEqual(after.prepare('SELECT value FROM memory_triggers').all().map((r) => r.value), ['手工关键词']); }
  finally { after.close(); }
});

test('工作区元数据的定位值含凭据时不删除原件，强制重试失败也不能沿用旧的完成标记', (t) => {
  const ctx = setup(t);
  assert.equal(runProductMigration(ctx).state, 'migrated');
  const body = JSON.stringify({ workspaceHash: 'a'.repeat(16), workspaceRoot: join(ctx.workspaceRoot, secret) });
  const file = put(join(ctx.dataDir, 'projects', 'a'.repeat(16), 'workspace-meta.json'), body);
  const result = runProductMigration({ ...ctx, force: true });
  assert.equal(result.ok, false);
  assert.equal(readFileSync(file, 'utf8'), body);
  assert.notEqual(readEvolutionMeta(PRODUCT_MIGRATION_KEY, ctx), PRODUCT_MIGRATION_VERSION);
  assert.notEqual(runProductMigration(ctx).state, 'already');
  put(file, JSON.stringify({ workspaceHash: 'a'.repeat(16), workspaceRoot: ctx.workspaceRoot }));
  assert.equal(runProductMigration(ctx).state, 'migrated');
});
