/**
 * 测试辅助：按 0.22.3 的方式读写旧位置的 evolution.db（<插件数据目录>/db/evolution.db），模拟升级后仍在运行的旧版进程
 * - 建库与打开顺序、表结构逐字取自 0.22.3 的 evolution-store（新库 auto_vacuum = INCREMENTAL、WAL、schema_version 1）；
 *   旧库被移走后旧版进程再写时会按同样方式重建旧库，自增序号从 1 开始
 * - 写入用 0.22.3 的语句形态：线索按 uid 去重插入、收件箱提案按 dedupe_key 去重、记忆按（工作区、作用域、标题）去重
 * - 作为脚本运行时在独立进程里执行一个动作后退出（连接随进程关闭，与旧版进程用完即关一致）：
 *   node legacy-0223-db.mjs <signals|inbox|memory> <插件数据目录> <JSON 参数>
 * - 全部为合成数据，只用于单元测试
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// 0.22.3 evolution-store 的 EVOLUTION_SCHEMA_DDL（逐字）
export const LEGACY_0223_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS friction_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL UNIQUE,
    ts INTEGER NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    conversation_id TEXT NOT NULL DEFAULT '',
    signal_type TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    fingerprint TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    processed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_fs_ws_ts ON friction_signals(workspace_hash, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_fs_fp ON friction_signals(signal_type, fingerprint, processed);
  CREATE INDEX IF NOT EXISTS idx_fs_conv ON friction_signals(conversation_id, ts);

  CREATE TABLE IF NOT EXISTS project_memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    stack_tag TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    guidance TEXT NOT NULL,
    path_globs_json TEXT NOT NULL DEFAULT '[]',
    error_signatures_json TEXT NOT NULL DEFAULT '[]',
    keywords_json TEXT NOT NULL DEFAULT '[]',
    code_anchors_json TEXT NOT NULL DEFAULT '[]',
    source_evidence_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_ms INTEGER,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_mem
    ON project_memories(workspace_hash, scope, title);
  CREATE INDEX IF NOT EXISTS idx_mem_ws ON project_memories(workspace_hash, status, updated_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_mem_stack ON project_memories(stack_tag, status);

  CREATE TABLE IF NOT EXISTS evolution_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_ms INTEGER NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    target_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    draft_payload_json TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    estimated_token_tax INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_ms INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_inbox_pending
    ON evolution_inbox(dedupe_key) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_inbox_ws ON evolution_inbox(workspace_hash, status, created_ms DESC);
`;

export function getLegacy0223DbPath(dataDir) {
  return join(resolve(dataDir), 'db', 'evolution.db');
}

/**
 * 按 0.22.3 的 openEvolutionDb 打开（不存在时新建）旧位置的库
 */
export function openLegacy0223Db(dataDir) {
  const dbPath = getLegacy0223DbPath(dataDir);
  mkdirSync(dirname(dbPath), { recursive: true });
  const isNew = !existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 3000;');
  if (isNew) db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -4000;');
  db.exec('PRAGMA wal_autocheckpoint = 200;');
  const version = (() => {
    try {
      return String(db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value || '');
    } catch {
      return '';
    }
  })();
  if (version !== '1') {
    db.exec('BEGIN IMMEDIATE;');
    db.exec(LEGACY_0223_SCHEMA_DDL);
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', '1');
    db.exec('COMMIT;');
  }
  return db;
}

function inTx(db, fn) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const res = fn();
    db.exec('COMMIT;');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* noop */ }
    throw err;
  }
}

/**
 * 旧版进程写线索：INSERT OR IGNORE 按 uid 去重。返回写入条数
 */
export function legacy0223InsertSignals(dataDir, signals = []) {
  const db = openLegacy0223Db(dataDir);
  try {
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO friction_signals (uid, ts, workspace_hash, conversation_id, signal_type, target, fingerprint, payload_json, processed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    return inTx(db, () => signals.reduce((n, s) => n + Number(stmt.run(
      String(s.uid), Number(s.ts || 1), String(s.workspaceHash || ''), String(s.conversationId || ''), String(s.signalType || 'cmd_fail'),
      String(s.target || ''), String(s.fingerprint || ''), JSON.stringify(s.payload || {}), Number(s.processed) === 1 ? 1 : 0
    ).changes || 0), 0));
  } finally {
    db.close();
  }
}

/**
 * 旧版进程写收件箱提案（pending 按 dedupe_key 去重）。返回新行编号或 0
 */
export function legacy0223CreateInboxProposal(dataDir, proposal = {}) {
  const db = openLegacy0223Db(dataDir);
  try {
    const dedupeKey = String(proposal.dedupeKey || `k-${proposal.title}`);
    return inTx(db, () => {
      const existing = db.prepare("SELECT id FROM evolution_inbox WHERE dedupe_key = ? AND status = 'pending'").get(dedupeKey);
      if (existing) return 0;
      const res = db.prepare(`
        INSERT INTO evolution_inbox (created_ms, workspace_hash, target_kind, title, rationale, evidence_json, draft_payload_json, dedupe_key, status)
        VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 'pending')
      `).run(Number(proposal.createdMs || 1), String(proposal.workspaceHash || ''), String(proposal.targetKind || 'memory_private'),
        String(proposal.title || '提案'), String(proposal.rationale || '理由'), JSON.stringify(proposal.draftPayload || {}), dedupeKey);
      return Number(res.lastInsertRowid || 0);
    });
  } finally {
    db.close();
  }
}

/**
 * 旧版进程写记忆（按工作区、作用域、标题去重；已有时更新正文与时间）。返回记忆编号
 */
export function legacy0223UpsertMemory(dataDir, memory = {}) {
  const db = openLegacy0223Db(dataDir);
  try {
    const scope = String(memory.scope || 'project_private');
    const wsHash = String(memory.workspaceHash || '');
    const title = String(memory.title || '经验');
    const now = Number(memory.nowMs || 1700000000000);
    return inTx(db, () => {
      const existing = db.prepare('SELECT id FROM project_memories WHERE workspace_hash = ? AND scope = ? AND title = ?').get(wsHash, scope, title);
      if (existing) {
        db.prepare('UPDATE project_memories SET guidance = ?, updated_ms = ? WHERE id = ?').run(String(memory.guidance || ''), now, existing.id);
        return Number(existing.id);
      }
      const res = db.prepare(`
        INSERT INTO project_memories (scope, workspace_hash, stack_tag, source_type, category, title, guidance, keywords_json, created_ms, updated_ms)
        VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?)
      `).run(scope, wsHash, String(memory.sourceType || 'native'), String(memory.category || 'lesson'), title,
        String(memory.guidance || '正文'), JSON.stringify(memory.keywords || []), now, now);
      return Number(res.lastInsertRowid || 0);
    });
  } finally {
    db.close();
  }
}

const ACTIONS = {
  signals: (dataDir, args) => legacy0223InsertSignals(dataDir, args.signals || []),
  inbox: (dataDir, args) => legacy0223CreateInboxProposal(dataDir, args.proposal || {}),
  memory: (dataDir, args) => legacy0223UpsertMemory(dataDir, args.memory || {})
};

/**
 * 在独立进程里以 0.22.3 的方式写一次旧库（进程退出即关闭连接）。返回动作结果
 */
export function runLegacy0223Writer(dataDir, action, args = {}) {
  const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), action, dataDir, JSON.stringify(args)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return JSON.parse(out || 'null');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, dataDir, raw] = process.argv.slice(2);
  const fn = ACTIONS[action];
  if (!fn) throw new Error(`unknown action ${action}`);
  process.stdout.write(JSON.stringify(fn(dataDir, raw ? JSON.parse(raw) : {})));
}
