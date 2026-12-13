/**
 * 仅供显式维护命令使用。锁定已有的搜索库，按行号和原字段摘要修复一格。
 * 不使用索引器的建库、损坏恢复或迁移入口，也不打开会话源文件。
 */
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { requireIntegrity } from './backup-integrity.mjs';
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

// 主库、祖先和伴随文件均不得是链接。拒绝接管回滚日志或有待恢复的 WAL。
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
    const main = checkPaths(path);
    if (walSize(path)) return fail('busy');
    db = new DatabaseSync(pathToFileURL(path).href + '?mode=rw');
    // WAL 下仅 BEGIN EXCLUSIVE 仍可能与读者共存。必须在首次读库之前请求连接级独占。
    reason = 'transaction_failed';
    db.exec('PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY;');
    if (db.prepare('PRAGMA locking_mode=EXCLUSIVE').get()?.locking_mode !== 'exclusive') return fail('busy');
    db.exec('BEGIN EXCLUSIVE');
    reason = 'unsafe_path';
    checkPaths(path, main);
    if (walSize(path)) return fail('busy');

    reason = 'unsupported_schema';
    if (!supported(db)) return fail(reason);
    reason = 'transaction_failed';
    const raw = readCommand(db, id);
    if (raw === null) return fail('unsafe_redaction');
    if (raw === undefined || createHash('sha256').update(raw).digest('hex') !== expectedSha256.toLowerCase()) {
      return fail('target_mismatch');
    }
    const clean = replacement(raw);
    if (clean === null) return fail('unsafe_redaction');

    requireIntegrity(db);
    db.exec('PRAGMA secure_delete=ON');
    if (raw !== clean) {
      const update = db.prepare('UPDATE search_docs SET cmd_or_err=? WHERE id=? AND cmd_or_err=?');
      if (update.run(clean, id, raw).changes !== 1) return fail('target_mismatch');
    }
    db.exec("INSERT INTO docs_fts(docs_fts) VALUES ('rebuild')");
    verify(db, id, clean);
    checkPaths(path, main);
    db.exec('COMMIT');
    changed = raw === clean ? 0 : 1;

    reason = 'cleanup_failed';
    // 仍持有连接级独占锁。不能用复扫零命中替代 VACUUM 与成功的截断检查点。
    const compact = compactDatabase(db);
    if (!compact.vacuumed || !compact.checkpointed || !supported(db)) return fail(reason);
    verify(db, id, clean);
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    checkPaths(path, main);
    if (checkpoint?.busy !== 0 || checkpoint.log !== 0 || checkpoint.checkpointed !== 0 || walSize(path)) return fail(reason);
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
