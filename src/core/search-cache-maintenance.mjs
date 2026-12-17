/**
 * 仅供显式维护命令使用。锁定已有的搜索库，按行号和原字段摘要修复一格。
 * 不使用索引器的建库、损坏恢复或迁移入口，也不打开会话源文件。
 */
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { requireIntegrity, verifyHostWal } from './backup-integrity.mjs';
import { clearCleanupState, readCleanupState, setCleanupState } from './host-cleanup-state.mjs';
import { findCredentials, redactIndexSecrets, REDACTION_ERROR_ID } from './privacy-redact.mjs';
import { checkDatabasePaths, compactDatabase, requirePlainPath } from './secret-scan.mjs';
import { getSearchFtsDbPath, initSearchFtsSchema, SEARCH_FTS_SCHEMA_VERSION } from './session-search-fts.mjs';

const MASK = '[secret]';
const CHECK_FTS = "INSERT INTO docs_fts(docs_fts, rank) VALUES ('integrity-check', 1)";

function validDirectory(path) {
  return typeof path === 'string' && path === path.trim() && isAbsolute(path) &&
    !path.includes('\0') && !path.split(/[\\/]/).includes('..') &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
}

// 主库、祖先和伴随文件均不得是链接。回滚日志始终拒绝接管。
function checkPaths(path, original) {
  const main = checkDatabasePaths(path);
  if (main.size < 100 || requirePlainPath(path + '-journal', { optional: true }) ||
      (original && (main.dev !== original.dev || main.ino !== original.ino))) {
    throw new Error('搜索库路径或身份不符');
  }
  return main;
}

function walSize(path) {
  return requirePlainPath(path + '-wal', { optional: true })?.size ?? 0;
}

// 只读连接也可能新建空 WAL 和共享内存。已存在的非空 WAL 不得在取锁前被更换或改写。
function sourceFiles(path, original) {
  const main = checkPaths(path, original?.main);
  const wal = requirePlainPath(path + '-wal', { optional: true });
  if (original) {
    const old = original.wal;
    if (main.size !== original.main.size || main.mtimeMs !== original.main.mtimeMs ||
        (wal?.size ?? 0) !== (old?.size ?? 0) ||
        (old?.size && (wal.dev !== old.dev || wal.ino !== old.ino || wal.mtimeMs !== old.mtimeMs))) {
      throw new Error('搜索库或日志已变化');
    }
  }
  return { main, wal };
}

// 直接用正式建表函数在内存生成基准，覆盖同名替换的触发器、外部内容表、索引和 FTS 影子表。
// 仅折叠排版空白；正式 DDL 中没有带空白的字符串或标识符。
function schema(db) {
  const rows = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
  for (const row of rows) if (row.sql) row.sql = row.sql.replace(/\s+/g, ' ').trim();
  return JSON.stringify(rows);
}

function supported(db) {
  if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal' ||
      db.prepare('PRAGMA encoding').get()?.encoding !== 'UTF-8') return false;
  const reference = new DatabaseSync(':memory:');
  try {
    initSearchFtsSchema(reference, { ftsAvailable: true });
    if (schema(db) !== schema(reference)) return false;
  } finally { reference.close(); }
  const meta = db.prepare('SELECT value FROM schema_meta WHERE key=?');
  return meta.get('schema_version')?.value === String(SEARCH_FTS_SCHEMA_VERSION) && meta.get('fts_available')?.value === '1';
}

function readCommand(db, id) {
  // 先取原始字节，避免 SQLite 文本转换截掉零字节以后的内容或静默替换损坏字符。
  const row = db.prepare('SELECT typeof(cmd_or_err) AS kind, CAST(cmd_or_err AS BLOB) AS bytes FROM search_docs WHERE id=?').get(id);
  if (!row) return undefined;
  if (row.kind !== 'text' || !isUtf8(row.bytes) || row.bytes.includes(0)) return null;
  return Buffer.from(row.bytes).toString('utf8');
}

function replacement(raw) {
  const spans = findCredentials(raw);
  // 整理未完成时，调用方必须重新核对当前字段摘要。仅接受已有占位且再次脱敏结果不变的重试。
  if (!spans.length && !raw.includes(MASK)) return null;
  let expected = '';
  let cursor = 0;
  for (const { id, start, end } of spans) {
    if (id === REDACTION_ERROR_ID || !Number.isInteger(start) || !Number.isInteger(end) ||
        start < cursor || end <= start || end > raw.length) return null;
    expected += raw.slice(cursor, start) + MASK;
    cursor = end;
  }
  expected += raw.slice(cursor);
  // 索引规则还会规范化控制符、JSON、会话 URI 等。定向维护禁止改动命中范围以外的内容。
  // 复查时使用不同占位词，识别异常的整段回退不能和恰好整格为 [secret] 的正常输出混淆。
  if (redactIndexSecrets(raw, MASK) !== expected || findCredentials(expected).length ||
      redactIndexSecrets(expected, '[verify]') !== expected) return null;
  return expected;
}

function verify(db, id, expected) {
  if (readCommand(db, id) !== expected) throw new Error('指定行核对失败');
  db.exec(CHECK_FTS);
  requireIntegrity(db);
}

function checkTarget(db, id, digest, hasWal) {
  let pending;
  try { pending = readCleanupState(db); } catch { return { reason: 'busy' }; }
  if (pending ? pending.kind !== 'search' || pending.id !== id : hasWal) return { reason: 'busy' };
  if (!supported(db)) return { reason: 'unsupported_schema' };
  const raw = readCommand(db, id);
  if (raw === null) return { reason: 'unsafe_redaction' };
  if (raw === undefined || createHash('sha256').update(raw).digest('hex') !== digest) {
    return { reason: 'target_mismatch' };
  }
  const clean = replacement(raw);
  // 已提交的任务只能整理原来那一格，不能顺便替换后来写入的新命中。
  if (clean === null || (pending && raw !== clean)) return { reason: 'unsafe_redaction' };
  return { raw, clean, pending: Boolean(pending) };
}

function finishCleanup(db, path, main, state) {
  clearCleanupState(db, state);
  try {
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    checkPaths(path, main);
    if (checkpoint?.busy !== 0 || checkpoint.log !== 0 || checkpoint.checkpointed !== 0 ||
        walSize(path) || readCleanupState(db)) throw new Error('清洗标记未完成截断');
  } catch (error) {
    // 已清除标记但最后一次截断失败，仍在独占锁内，尽可能恢复待整理状态。
    checkPaths(path, main);
    db.exec('BEGIN EXCLUSIVE');
    setCleanupState(db, state);
    db.exec('COMMIT');
    throw error;
  }
}

/**
 * verified 只覆盖指定命令及搜索索引。提交后的整理失败会保留实际 changed 值，不宣称已完成。
 */
export function redactSearchCacheEntry(options) {
  let db;
  let changed = 0;
  let reason = 'invalid_args';
  const fail = why => ({ ok: false, changed, verified: false, reason: why });
  try {
    const { dataDir, id, expectedSha256 } = options ?? {};
    if (!validDirectory(dataDir) || !Number.isSafeInteger(id) || id <= 0 ||
        typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) return fail(reason);

    reason = 'unsafe_path';
    const path = getSearchFtsDbPath({ dataDir });
    const files = sourceFiles(path);
    const { main, wal } = files;
    const hasWal = Boolean(wal?.size);
    const uri = pathToFileURL(path).href;
    const digest = expectedSha256.toLowerCase();
    const state = { kind: 'search', id };

    // 可写连接即使仅回滚、关闭，也可能将旧 WAL 写回主库。先在只读快照内核对归属和当前字段。
    reason = hasWal ? 'busy' : 'transaction_failed';
    db = new DatabaseSync(uri + '?mode=ro', { readOnly: true });
    db.exec('PRAGMA busy_timeout=0; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
    const before = checkTarget(db, id, digest, hasWal);
    if (before.reason) return fail(before.reason);
    if (hasWal) {
      verifyHostWal(path, files);
      requireIntegrity(db);
    }
    db.close();
    db = null;
    reason = 'unsafe_path';
    sourceFiles(path, files);
    db = new DatabaseSync(uri + '?mode=rw');
    // WAL 下仅 BEGIN EXCLUSIVE 仍可能与读者共存。必须在首次读库之前请求连接级独占。
    reason = 'transaction_failed';
    db.exec('PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY;');
    if (db.prepare('PRAGMA locking_mode=EXCLUSIVE').get()?.locking_mode !== 'exclusive') return fail('busy');
    // 大索引重建可能超出自动检查点阈值。让 COMMIT 与 VACUUM 仍在同一代 WAL，整理后再显式截断。
    db.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0');
    db.exec('BEGIN EXCLUSIVE');
    reason = 'unsafe_path';
    sourceFiles(path, files);
    reason = 'busy';
    if (hasWal) verifyHostWal(path, files);
    const locked = checkTarget(db, id, digest, hasWal);
    if (locked.reason) return fail(locked.reason);
    if (locked.pending !== before.pending || locked.clean !== before.clean) return fail('busy');
    const { raw, clean } = locked;

    reason = 'transaction_failed';
    requireIntegrity(db);
    db.exec('PRAGMA secure_delete=ON');
    if (raw !== clean) {
      const update = db.prepare('UPDATE search_docs SET cmd_or_err=? WHERE id=? AND cmd_or_err=?');
      if (update.run(clean, id, raw).changes !== 1) return fail('target_mismatch');
    }
    db.exec("INSERT INTO docs_fts(docs_fts) VALUES ('rebuild')");
    verify(db, id, clean);
    setCleanupState(db, state);
    checkPaths(path, main);
    db.exec('COMMIT');
    changed = raw === clean ? 0 : 1;

    reason = 'cleanup_failed';
    // 仍持有连接级独占锁。不能用复扫零命中替代 VACUUM 与成功的截断检查点。
    const compact = compactDatabase(db, { strictWal: true });
    if (!compact.vacuumed || !compact.checkpointed || walSize(path) || !supported(db)) return fail(reason);
    verify(db, id, clean);
    checkPaths(path, main);
    finishCleanup(db, path, main, state);
    db.close();
    db = null;
    return { ok: true, changed, verified: true };
  } catch (err) {
    if (reason !== 'cleanup_failed' && [5, 6].includes(err?.errcode & 0xff)) return fail('busy');
    return fail(reason);
  } finally {
    try { if (db?.isTransaction) db.exec('ROLLBACK'); } catch { /* 关闭时再次回滚 */ }
    try { db?.close(); } catch { /* 不回显底层错误 */ }
  }
}
