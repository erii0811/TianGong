/**
 * 天工（TianGong）v0.23 天工目录、evolution.db 迁移与库结构 v2 升级单元测试
 * - 全部使用独立临时目录（测试隔离预载 + 显式 tiangongHome），绝不读写本机真实天工目录与插件数据目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { EVOLUTION_DB_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import {
  getHomeEvolutionDbPath,
  getLegacyEvolutionDbPath,
  getLegacyMigrationMarkerPath,
  migrateLegacyEvolutionDb,
  resetEvolutionDbLocationCache,
  resolveEvolutionDbLocation
} from '../src/core/evolution-db-location.mjs';
import {
  getEvolutionDbPath,
  listProjectMemories,
  readEvolutionMeta,
  searchMemories
} from '../src/core/evolution-store.mjs';
import {
  acknowledgeRepoMigration,
  readMigrationStatus,
  setMigrationSection,
  setRepoMigrationStatus
} from '../src/core/migration-status.mjs';
import {
  NESTED_TIANGONG_HOME_DIRNAME,
  clearProjectDirCache,
  ensureTiangongHome,
  findProjectMemoryDir,
  getGlobalMemoryDir,
  getProjectsMemoryRoot,
  readTiangongConfig,
  resolveProjectMemoryDir,
  resolveTiangongHome,
  resolveTiangongHomeForData,
  sanitizeProjectDirName,
  updateTiangongConfig
} from '../src/core/tiangong-home.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * 在旧位置写一个 v1 结构的 evolution.db（含旧 JSON 触发器列）
 */
function writeLegacyV1Db(dbPath, { memories = [], signals = [] } = {}) {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE friction_signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL,
      workspace_hash TEXT NOT NULL DEFAULT '', conversation_id TEXT NOT NULL DEFAULT '', signal_type TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL DEFAULT '{}',
      processed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE project_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, workspace_hash TEXT NOT NULL DEFAULT '',
      stack_tag TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
      guidance TEXT NOT NULL, path_globs_json TEXT NOT NULL DEFAULT '[]', error_signatures_json TEXT NOT NULL DEFAULT '[]',
      keywords_json TEXT NOT NULL DEFAULT '[]', code_anchors_json TEXT NOT NULL DEFAULT '[]',
      source_evidence_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active',
      hit_count INTEGER NOT NULL DEFAULT 0, last_hit_ms INTEGER, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX uq_mem ON project_memories(workspace_hash, scope, title);
    CREATE TABLE evolution_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_ms INTEGER NOT NULL, workspace_hash TEXT NOT NULL DEFAULT '',
      target_kind TEXT NOT NULL, title TEXT NOT NULL, rationale TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '{}',
      draft_payload_json TEXT NOT NULL, dedupe_key TEXT NOT NULL, estimated_token_tax INTEGER,
      status TEXT NOT NULL DEFAULT 'pending', decided_ms INTEGER
    );
    INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
  `);
  const insMem = db.prepare(`
    INSERT INTO project_memories (scope, workspace_hash, source_type, category, title, guidance,
      path_globs_json, error_signatures_json, keywords_json, created_ms, updated_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const m of memories) {
    insMem.run(
      m.scope || 'global',
      m.workspaceHash || '',
      m.sourceType || 'native',
      m.category || 'general',
      m.title,
      m.guidance || '正文',
      JSON.stringify(m.pathGlobs || []),
      JSON.stringify(m.errorSignatures || []),
      JSON.stringify(m.keywords || []),
      1700000000000,
      1700000000000
    );
  }
  const insSig = db.prepare(`
    INSERT INTO friction_signals (uid, ts, workspace_hash, conversation_id, signal_type, target, fingerprint, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const s of signals) {
    insSig.run(s.uid, s.ts || 1700000000000, '', 'conv', s.signalType || 'cmd_fail', s.target || '', s.fingerprint || '', JSON.stringify(s.payload || {}));
  }
  db.close();
}

test('天工目录：显式路径 > TIANGONG_HOME；测试隔离下插件数据目录带嵌套天工目录；骨架与默认配置无 BOM', () => {
  const base = makeTempDir('tg-home-');
  assert.equal(resolveTiangongHome(join(base, 'explicit')), join(base, 'explicit'));
  assert.equal(resolveTiangongHome({ tiangongHome: join(base, 'obj') }), join(base, 'obj'));
  assert.equal(resolveTiangongHome(), process.env.TIANGONG_HOME, '未显式传入时取 TIANGONG_HOME');

  const dataDir = join(base, 'plugin-data');
  assert.equal(resolveTiangongHomeForData(dataDir), join(dataDir, NESTED_TIANGONG_HOME_DIRNAME));
  assert.equal(resolveTiangongHomeForData({ dataDir, tiangongHome: join(base, 'x') }), join(base, 'x'));

  const home = join(base, 'home');
  const ensured = ensureTiangongHome(home, { now: 1700000000000 });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.created, true);
  for (const dir of [join(home, 'db'), getGlobalMemoryDir(home), getProjectsMemoryRoot(home)]) {
    assert.equal(existsSync(dir), true, `缺少目录：${dir}`);
  }
  const cfgBuf = readFileSync(join(home, 'config.json'));
  assert.notDeepEqual([...cfgBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'config.json 不得带 BOM');
  const cfg = readTiangongConfig(home).config;
  assert.equal(cfg.dirVersion, 1);
  assert.equal(cfg.imports.claude.enabled, false, 'Claude 导入默认关闭');
  assert.equal(cfg.hosts.antigravity.enabled, true);

  updateTiangongConfig({ imports: { claude: { enabled: true } } }, home);
  assert.equal(readTiangongConfig(home).config.imports.claude.enabled, true);
  assert.equal(readTiangongConfig(home).config.hosts.antigravity.enabled, true, '浅合并不得丢失其他节');
  assert.equal(ensureTiangongHome(home).created, false, '二次确保应幂等');

  // 带 BOM 的配置照常读出（BOM 与损坏配置的完整边界见 config-repo-boundaries.test.mjs）
  writeFileSync(join(home, 'config.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"imports":{"claude":{"enabled":true}}}')]));
  assert.equal(readTiangongConfig(home).config.imports.claude.enabled, true);
});

test('项目记忆目录：名称-哈希8位、非法字符清洗、按 workspace.json 消歧且目录名一经创建不随名称改变', () => {
  const home = makeTempDir('tg-home-proj-');
  clearProjectDirCache();
  assert.equal(sanitizeProjectDirName('My App: v2/中文 目录'), 'My-App-v2-中文-目录');
  assert.equal(sanitizeProjectDirName('...'), 'workspace');
  assert.equal(Array.from(sanitizeProjectDirName('长'.repeat(100))).length, 40);

  const wsHash = 'a1b2c3d4e5f60718';
  const dir = resolveProjectMemoryDir(wsHash, { workspaceRoot: '/repos/Demo App', create: true, tiangongHome: home });
  assert.equal(dir, join(getProjectsMemoryRoot(home), 'Demo-App-a1b2c3d4'));
  assert.equal(existsSync(dir), true);
  writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ workspaceHash: wsHash }), 'utf8');

  // 同前缀不同完整哈希的目录不得被误认
  const other = join(getProjectsMemoryRoot(home), 'Other-a1b2c3d4');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'workspace.json'), JSON.stringify({ workspaceHash: 'a1b2c3d4ffffffff' }), 'utf8');
  clearProjectDirCache();
  assert.equal(findProjectMemoryDir(wsHash, { tiangongHome: home }), dir);
  assert.equal(findProjectMemoryDir('a1b2c3d4ffffffff', { tiangongHome: home }), other);
  // 名称变化后仍找到原目录
  assert.equal(resolveProjectMemoryDir(wsHash, { workspaceRoot: '/repos/Renamed', create: true, tiangongHome: home }), dir);
});

test('迁移状态：分节写入、仓库条目、确认已读与 BOM/损坏回退', () => {
  const home = makeTempDir('tg-mig-status-');
  assert.deepEqual(readMigrationStatus(home), { version: 1, evolutionDb: null, product: null, relocation: null, repos: {} });
  setMigrationSection('product', { status: 'done', at: 1 }, home);
  setRepoMigrationStatus('wshash01', { workspaceRoot: '/r', at: 2, moved: [{ from: '.claude/a', to: '.tiangong/a' }] }, home);
  acknowledgeRepoMigration('wshash01', home, { now: 3 });
  const st = readMigrationStatus(home);
  assert.equal(st.product.status, 'done');
  assert.equal(st.repos.wshash01.acknowledgedAt, 3);
  assert.equal(setRepoMigrationStatus('__proto__', {}, home), null, '原型污染键必须拒绝');
});

test('evolution.db 迁移：旧库在锁下 VACUUM INTO 迁入天工目录、旧库保留并写标记、幂等与失败回退', () => {
  resetEvolutionDbLocationCache();
  const base = makeTempDir('tg-dbloc-');
  const dataDir = join(base, 'plugin-data');
  const tiangongHome = join(base, 'home');
  const opts = { dataDir, tiangongHome };
  const legacy = getLegacyEvolutionDbPath(opts);
  writeLegacyV1Db(legacy, { memories: [{ title: '旧库记忆', guidance: '迁移后仍在' }] });

  const res = migrateLegacyEvolutionDb(opts, { now: 1700000000000 });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'migrated');
  assert.equal(res.counts.project_memories, 1);
  assert.equal(existsSync(getHomeEvolutionDbPath(opts)), true);
  assert.equal(existsSync(legacy), true, '旧库必须保留为备份');
  assert.equal(existsSync(getLegacyMigrationMarkerPath(opts)), true);
  assert.equal(readMigrationStatus(tiangongHome).evolutionDb.status, 'migrated');

  assert.equal(migrateLegacyEvolutionDb(opts).state, 'already', '新库已存在时幂等');
  assert.equal(resolveEvolutionDbLocation(opts).path, getHomeEvolutionDbPath(opts));

  // 失败回退：旧库损坏时继续用旧库，冷却期内不重试
  resetEvolutionDbLocationCache();
  const badBase = makeTempDir('tg-dbloc-bad-');
  const badOpts = { dataDir: join(badBase, 'pd'), tiangongHome: join(badBase, 'home') };
  const badLegacy = getLegacyEvolutionDbPath(badOpts);
  mkdirSync(join(badLegacy, '..'), { recursive: true });
  writeFileSync(badLegacy, 'not-a-sqlite-file', 'utf8');
  const loc = resolveEvolutionDbLocation(badOpts, { now: 1000 });
  assert.equal(loc.state, 'legacy_fallback');
  assert.equal(loc.path, badLegacy);
  assert.equal(existsSync(getHomeEvolutionDbPath(badOpts)), false, '失败时不得留下半成品新库');
  assert.equal(readMigrationStatus(badOpts.tiangongHome).evolutionDb.status, 'failed');
  assert.equal(resolveEvolutionDbLocation(badOpts, { now: 2000 }).state, 'legacy_fallback');
});

test('库结构 v1 -> v2：触发器移入 memory_triggers、报错原文移入关键词并补报错类别、精确指纹保留、旧列删除、全文检索可用', () => {
  resetEvolutionDbLocationCache();
  const base = makeTempDir('tg-dbupg-');
  const dataDir = join(base, 'plugin-data');
  const legacy = join(dataDir, 'db', 'evolution.db');
  writeLegacyV1Db(legacy, {
    memories: [
      {
        title: 'PowerShell 内联脚本解析失败',
        guidance: 'pwsh 会提前解析方括号，改用 here-string 管道',
        category: 'powershell_cli',
        keywords: ['pwsh'],
        pathGlobs: ['scripts/**'],
        errorSignatures: ['0123456789abcdef', "ParserError: Missing type name after '['"]
      },
      { title: '用户偏好', guidance: '全程中文', category: 'user' }
    ]
  });

  const dbPath = getEvolutionDbPath(dataDir);
  assert.equal(dbPath, join(dataDir, NESTED_TIANGONG_HOME_DIRNAME, 'db', 'evolution.db'));
  const mems = listProjectMemories({ dataDir });
  const pw = mems.find((m) => m.title.startsWith('PowerShell'));
  assert.deepEqual(pw.errorSignatures, ['0123456789abcdef'], '16 位十六进制签名保留为精确指纹');
  assert.ok(pw.keywords.includes("ParserError: Missing type name after '['"), '报错原文移入关键词');
  assert.ok(pw.keywords.includes('pwsh'));
  assert.deepEqual(pw.errorCategories, ['pwsh_parser_error']);
  assert.deepEqual(pw.pathGlobs, ['scripts/**']);
  const fromText = pw.triggers.find((t) => t.kind === 'error_category');
  assert.equal(fromText.evidence.from, 'error_signature_text', '触发器需记录证据来源');
  assert.equal(pw.memoryType, 'lesson', '非类型名的旧 category 归为 lesson');
  assert.equal(mems.find((m) => m.title === '用户偏好').memoryType, 'user');

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(project_memories)').all().map((r) => r.name));
    for (const old of ['path_globs_json', 'error_signatures_json', 'keywords_json']) {
      assert.equal(cols.has(old), false, `旧列 ${old} 应删除`);
    }
    for (const col of ['memory_type', 'why', 'how_to_apply', 'tier', 'health', 'confidence', 'review_due_ms', 'governance', 'file_path', 'content_hash']) {
      assert.equal(cols.has(col), true, `缺少新列 ${col}`);
    }
    assert.equal(String(db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value), String(EVOLUTION_DB_SCHEMA_VERSION));
  } finally {
    db.close();
  }
  const report = JSON.parse(readEvolutionMeta('v2_upgrade_report', { dataDir }));
  assert.equal(report.signaturesToKeywords, 1);
  assert.equal(report.fingerprints, 1);
  assert.equal(report.categoriesFromText, 1);

  const hit = searchMemories({ dataDir, query: 'here-string' });
  assert.equal(hit.items.length, 1);
  assert.equal(hit.degradedLike, false);
  const shortHit = searchMemories({ dataDir, query: '中文' });
  assert.equal(shortHit.degradedLike, true, '不足 3 字按 LIKE 降级');
  assert.equal(shortHit.items[0].title, '用户偏好');
});
