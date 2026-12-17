/**
 * 天工（TianGong）evolution.db 存放位置与一次性迁移
 * - 新位置：<天工目录>/db/evolution.db；旧位置：<插件数据目录>/db/evolution.db
 * - 新库不存在且旧库存在、未写迁移标记时，在跨进程锁下用 VACUUM INTO 生成一致快照，校验后改名就位
 * - 旧库身份：冻结快照后、发布前在旧库 schema_meta 写一个身份记号，新库记下迁移来源
 *   （旧库身份、迁移时的自增序号、行数和业务内容摘要），供数据归位核对身份及旧版进程末次写入
 * - 旧库原地保留到数据归位，写入 evolution.db.migrated.json 标记后本版本不再写它的业务数据；任何一步失败都回退为继续使用旧库，冷却后重试
 * - 零第三方依赖、全链路 Fail-Open
 */

import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isPidAlive, withFileLockSync } from './atomic-fs.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import {
  businessDigests, checkedMarker, checkedOrigin, checkMarkerVersion, dbDigest, encodeMarker, validLegacyId, writeMarker
} from './legacy-db-guard.mjs';
import { setMigrationSection } from './migration-status.mjs';
import { checkDatabasePaths, redactDatabaseFile, requirePlainPath } from './secret-scan.mjs';
import { resolveTiangongHomeForData, unsafeMemoryPath } from './tiangong-home.mjs';

export const LEGACY_DB_MIGRATED_MARKER = 'evolution.db.migrated.json';
export const LEGACY_DB_CLAIM_NAME = 'evolution.relocating.db';
// 旧库 schema_meta 里的身份记号键；新库 schema_meta 里的迁移来源键
export const LEGACY_DB_ID_KEY = 'tiangong_legacy_db_id';
export const MIGRATED_FROM_KEY = 'tiangong_migrated_from';
const MIGRATION_RETRY_COOLDOWN_MS = 60 * 1000;
const MIGRATION_LOCK_TIMEOUT_MS = 15 * 1000;
const MIGRATION_LOCK_STALE_MS = 2 * 60 * 1000;

// 进程内失败冷却表：键为「旧库路径\0新库路径」
const failedAttempts = new Map();

function normalizeOpts(dataDirOrOpts) {
  if (typeof dataDirOrOpts === 'string') return { dataDir: dataDirOrOpts };
  return dataDirOrOpts && typeof dataDirOrOpts === 'object' ? dataDirOrOpts : {};
}

/**
 * 旧位置：<插件数据目录>/db/evolution.db
 */
export function getLegacyEvolutionDbPath(dataDirOrOpts) {
  const opts = normalizeOpts(dataDirOrOpts);
  return join(resolvePluginDataDir(opts), 'db', 'evolution.db');
}

/**
 * 新位置：<天工目录>/db/evolution.db
 */
export function getHomeEvolutionDbPath(dataDirOrOpts) {
  return join(resolveTiangongHomeForData(normalizeOpts(dataDirOrOpts)), 'db', 'evolution.db');
}

export function getLegacyMigrationMarkerPath(dataDirOrOpts) {
  return join(dirname(getLegacyEvolutionDbPath(dataDirOrOpts)), LEGACY_DB_MIGRATED_MARKER);
}

function isLegacyExclusiveLockActive(legacyDbPath) {
  const lockPath = `${legacyDbPath}.exclusive`;
  if (!requirePlainPath(lockPath, { optional: true })) return false;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
    const pid = Number(parsed?.pid);
    const ts = Number(parsed?.ts);
    if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return false;
    return !(Number.isFinite(ts) && Date.now() - ts > 10 * 60 * 1000);
  } catch {
    return false;
  }
}

/**
 * 列出库里的普通表（排除 sqlite_ 内部表、全文检索虚拟表及其影子表）
 */
export function listUserTables(db) {
  const rows = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  ).all();
  const virtualNames = rows
    .filter((r) => /^CREATE VIRTUAL TABLE/i.test(String(r.sql || '')))
    .map((r) => String(r.name));
  return rows
    .map((r) => String(r.name))
    .filter((name) => !virtualNames.includes(name) && !virtualNames.some((v) => name.startsWith(`${v}_`)));
}

function countTables(db, tables) {
  const counts = {};
  for (const name of tables) {
    const safe = name.replace(/"/g, '""');
    counts[name] = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${safe}"`).get()?.c || 0);
  }
  return counts;
}

/**
 * 读取库里各自增表的序号（sqlite_sequence）：只增不减，用来判断一个库是否「覆盖」另一个库（迁移得到的新库的序号不会小于旧库）
 */
export function readTableSequences(db) {
  const out = {};
  try {
    for (const r of db.prepare('SELECT name, seq FROM sqlite_sequence').all()) out[String(r.name)] = Number(r.seq || 0);
  } catch {
    // 没有自增表时为空
  }
  return out;
}

/**
 * 只读打开一个库文件读取自增表序号；打不开返回 null
 */
export function readDbFileSequences(dbPath) {
  let db = null;
  try {
    checkDatabasePaths(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    return readTableSequences(db);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * newer 的每张自增表序号都不小于 base（base 里有、newer 里没有的表算不覆盖）
 */
export function sequencesCover(newer, base) {
  if (!newer || !base) return false;
  return Object.entries(base).every(([name, seq]) => Number(newer[name] ?? -1) >= Number(seq || 0));
}

/**
 * 只读读取库里 schema_meta 的一个键：库打不开返回 null；没有该表或该键返回 ''
 */
function readMetaValue(dbPath, key) {
  let db = null;
  try {
    checkDatabasePaths(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    try {
      return String(db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key)?.value ?? '');
    } catch (err) {
      return /no such table/i.test(String(err?.message || '')) ? '' : null;
    }
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取旧库的身份记号：没有记号返回 ''，库读不到返回 null
 */
export function readLegacyDbId(dbPath) {
  return readMetaValue(dbPath, LEGACY_DB_ID_KEY);
}

/**
 * 确保旧库带身份记号：已有则沿用，没有则写入一个新的随机记号（迁移时写进要迁移的旧库；数据归位遇到没有记号的库——
 * 旧库移走后旧版进程重建的库——同样写一个，用来记它的线索并入水位）。返回 { ok, id, created, error? }
 */
export function ensureLegacyDbId(dbPath) {
  let db = null;
  try {
    checkDatabasePaths(dbPath);
    requirePlainPath(dbPath + '.exclusive', { optional: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 3000;');
    const hasMeta = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get());
    if (!hasMeta) db.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    const read = () => String(db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(LEGACY_DB_ID_KEY)?.value ?? '');
    const existing = read();
    if (existing && !validLegacyId(existing)) throw new Error('身份记号异常');
    if (existing) return { ok: true, id: existing, created: false };
    const id = randomBytes(12).toString('hex');
    db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)').run(LEGACY_DB_ID_KEY, id);
    const stored = read();
    return validLegacyId(stored) ? { ok: true, id: stored, created: stored === id } : { ok: false, id: '', created: false, error: '身份记号写入后读不到' };
  } catch (err) {
    return { ok: false, id: '', created: false, error: String(err?.code || err?.message || err) };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取新库记下的迁移来源：{ ok, from }。库读不到时 ok 为 false；没有记录时 from 为 null
 */
function readMigratedFromResult(dbPath) {
  const raw = readMetaValue(dbPath, MIGRATED_FROM_KEY);
  if (raw === null) return { ok: false, from: null };
  if (!raw) return { ok: true, from: null };
  try {
    return { ok: true, from: checkedOrigin(raw) };
  } catch {
    return { ok: false, from: null };
  }
}

/**
 * 读取新库记下的迁移来源：{ legacyDbId, migratedAt, sequences, counts }；没有记录或读不到返回 null
 */
export function readDbMigratedFrom(dbPath) {
  return readMigratedFromResult(dbPath).from;
}

/**
 * 迁移锁（<天工目录>/db/.evolution-db-migrate.lock）：迁移、补写标记与数据归位互斥（Sidecar 与 CLI 可能同时跑）。
 * fn 在锁内执行；取锁超时抛错（timeoutMs 默认 15 s；数据归位用较短的等待，取不到就本次跳过、下轮重试）
 */
export function withEvolutionDbMigrationLock(dataDirOrOpts, fn, { timeoutMs = MIGRATION_LOCK_TIMEOUT_MS } = {}) {
  const newPath = getHomeEvolutionDbPath(normalizeOpts(dataDirOrOpts));
  const lock = join(dirname(newPath), '.evolution-db-migrate.lock');
  requirePlainPath(lock, { optional: true });
  return withFileLockSync(lock, fn, { timeoutMs, staleMs: MIGRATION_LOCK_STALE_MS });
}

/** 对外只读接口。缺失返回 null，无法核验返回 undefined。写路径始终使用带原字节的 checkedMarker。 */
export function readLegacyMigrationMarker(dataDirOrOpts) {
  try {
    return checkedMarker(getLegacyMigrationMarkerPath(dataDirOrOpts))?.value ?? null;
  } catch {
    return undefined;
  }
}

function samePath(a, b) {
  const norm = (p) => resolve(String(p || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

export const MIGRATING_DB_NAME = /^evolution\.db\.migrating-[1-9]\d{0,9}-[a-f0-9]{8}$/;

// 先给刚生成的原始快照记录身份和摘要。重启后旧进程可能已经追加数据，
// 不能把不同于最新快照的旧内容当垃圾删除，更不能按前缀接管用户自己的文件。
function vacuumProof(file, st, digest) {
  const path = join(dirname(file), '.vacuum-' + basename(file).slice('evolution.db.migrating-'.length));
  const text = JSON.stringify({ dev: st.dev, ino: st.ino, created: st.birthtimeMs, digest });
  const matches = () => requirePlainPath(path, { optional: true })?.size === Buffer.byteLength(text) &&
    readFileSync(path, 'utf8') === text;
  return {
    record() { writeFileSync(path, text, { flag: 'wx', mode: 0o600 }); },
    matches,
    clear() {
      try { if (matches()) unlinkSync(path); } catch { /* 不清理变化的记录 */ }
    }
  };
}

function preserveInterruptedSnapshot(file, original, digest) {
  const backups = join(dirname(dirname(file)), 'backups');
  requirePlainPath(backups, { directory: true, optional: true });
  mkdirSync(backups, { recursive: true });
  requirePlainPath(backups, { directory: true });
  const dir = join(backups, 'interrupted-' + Date.now() + '-' + randomBytes(6).toString('hex'));
  mkdirSync(dir, { mode: 0o700 });
  const dest = join(dir, 'evolution.db');
  if (checkDatabasePaths(dest, { optional: true })) throw new Error('备份目标已存在');
  checkFileIdentity(file, original);
  if (dbDigest(file) !== digest) throw new Error('临时副本已变化');
  renameSync(file, dest);
  // 先保留在受扫描的备份目录，再清洗。清洗中断时存量清洗仍能发现并处理这份副本。
  return redactDatabaseFile(dest).ok;
}

/** 锁内清除完全相同的重复件，核实后保留不同版本。非空日志或不明来源成套保留待核对。 */
function cleanupStaleMigratingFiles(tmpPath) {
  const dir = dirname(tmpPath);
  const current = checkDatabasePaths(tmpPath);
  let digest;
  let pending = 0;
  for (const name of readdirSync(dir)) {
    if (!MIGRATING_DB_NAME.test(name)) continue;
    const candidate = join(dir, name);
    if (candidate === tmpPath) continue;
    try {
      const original = checkDatabasePaths(candidate);
      const sides = ['-wal', '-shm', '-journal'].map(s => candidate + s);
      if (sides.some(p => requirePlainPath(p, { optional: true })?.size > 0)) {
        pending++;
        continue;
      }
      const prior = dbDigest(candidate);
      const proof = vacuumProof(candidate, original, prior);
      const identical = original.size === current.size && prior === (digest ??= dbDigest(tmpPath));
      if (!identical && !proof.matches()) {
        pending++;
        continue;
      }
      for (const p of sides) {
        const side = requirePlainPath(p, { optional: true });
        if (side?.size) throw new Error('临时库日志已变化');
        if (side) unlinkSync(p);
      }
      checkFileIdentity(candidate, original);
      if (identical) {
        if (dbDigest(candidate) !== digest) throw new Error('临时副本已变化');
        unlinkSync(candidate);
      } else if (!preserveInterruptedSnapshot(candidate, original, prior)) {
        pending++;
      }
      proof.clear();
    } catch {
      pending++;
    }
  }
  return pending;
}

function checkFileIdentity(path, original) {
  const current = checkDatabasePaths(path);
  if (!original || current.dev !== original.dev || current.ino !== original.ino) throw new Error('库文件已变化');
  return current;
}

// 缺失与不可读必须分开。认领或备份尚未完成时，旧路径可能暂时没有主库，切勿在新位置创建空库。
function inspectLocation(legacyPath, newPath, markerPath) {
  const active = checkDatabasePaths(newPath, { optional: true });
  if (active || samePath(legacyPath, newPath)) return { state: active ? 'already' : 'nothing' };
  if (unsafeMemoryPath(newPath) || unsafeMemoryPath(legacyPath)) throw new Error('库路径含疑似凭据');
  const legacy = checkDatabasePaths(legacyPath, { optional: true });
  requirePlainPath(legacyPath + '.exclusive', { optional: true });
  const previous = checkedMarker(markerPath);
  if (legacy) return { legacy, previous };
  const claim = join(dirname(legacyPath), LEGACY_DB_CLAIM_NAME);
  const staged = join(dirname(dirname(newPath)), 'backups', '.relocating', 'evolution.db');
  for (const p of [claim, staged, staged + '.copying']) {
    if (checkDatabasePaths(p, { optional: true })) throw new Error('旧库归位待核验');
  }
  return { state: previous ? 'marked' : 'nothing', previous };
}

/**
 * 在跨进程锁下执行一次旧库迁移（幂等）。返回 { ok, state, counts?, error? }
 * state: already（新库已存在）| nothing（无旧库）| marked（旧库已迁移过且新库在位）| migrated | remigrated | failed
 * - 迁移标记还在但天工目录里没有新库（改了 TIANGONG_HOME、新库被删或挪走）而旧库仍在时，从旧库重新迁移并记下原因，
 *   不悄悄改用空库
 * - 发布前在旧库写身份记号（写不进时本次失败、冷却后重试），新库记下迁移来源；标记记录旧库身份（legacyDbId）、迁移时旧库
 *   各自增表的序号（sequences）与线索并入水位（signalWatermark），数据归位据此判断新库是否就是迁移得到的库、旧位置的库是否
 *   迁移时那个库、迁移后又写了哪些内容
 */
export function migrateLegacyEvolutionDb(dataDirOrOpts, { now = Date.now() } = {}) {
  const opts = normalizeOpts(dataDirOrOpts);
  const legacyPath = getLegacyEvolutionDbPath(opts);
  const newPath = getHomeEvolutionDbPath(opts);
  const markerPath = getLegacyMigrationMarkerPath(opts);
  const tiangongHome = resolveTiangongHomeForData(opts);
  const nowMs = Number(now) || Date.now();

  const failed = error => ({ ok: false, state: 'failed', path: legacyPath, error });
  const complete = state => ({ ok: true, state, path: newPath });
  let result;
  let previousMarker = null;
  try {
    const initial = inspectLocation(legacyPath, newPath, markerPath);
    if (initial.state) return complete(initial.state);
    result = withEvolutionDbMigrationLock(opts, () => {
      const { state, legacy, previous } = inspectLocation(legacyPath, newPath, markerPath);
      if (state) return complete(state);
      previousMarker = previous?.value;
      if (isLegacyExclusiveLockActive(legacyPath)) return failed('旧库正被 CLI 独占写入，稍后重试');

      const tmpPath = `${newPath}.migrating-${process.pid}-${randomBytes(4).toString('hex')}`;
      let src = null;
      let dst = null;
      let owned;
      let proof;
      let published = false;
      try {
        const id = readLegacyDbId(legacyPath);
        if (id === null || (id && !validLegacyId(id))) return failed('旧库身份不可核验');
        if (checkDatabasePaths(tmpPath, { optional: true })) return failed('临时库名称已占用');
        const fd = openSync(tmpPath, 'wx');
        try { owned = fstatSync(fd); } finally { closeSync(fd); }
        checkFileIdentity(legacyPath, legacy);
        src = new DatabaseSync(legacyPath, { readOnly: true });
        src.exec('PRAGMA busy_timeout = 3000;');
        const srcTables = listUserTables(src);
        const srcCounts = countTables(src, srcTables);
        checkFileIdentity(tmpPath, owned);
        src.prepare('VACUUM INTO ?').run(tmpPath);
        src.close();
        src = null;

        checkFileIdentity(tmpPath, owned);
        proof = vacuumProof(tmpPath, owned, dbDigest(tmpPath));
        proof.record();
        const pendingCopies = cleanupStaleMigratingFiles(tmpPath);
        checkFileIdentity(tmpPath, owned);
        dst = new DatabaseSync(tmpPath);
        if (dst.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') return failed('迁移副本完整性校验未通过');
        const tables = listUserTables(dst);
        const counts = countTables(dst, tables);
        if (srcTables.length !== tables.length || srcTables.some(name => counts[name] !== srcCounts[name])) {
          return failed('迁移副本行数不一致');
        }

        // 身份在冻结快照后、发布前写入，水位与摘要均以副本中的同一份实际业务内容为准。
        const sequences = readTableSequences(dst);
        const digests = businessDigests(dst, tables, sequences);
        checkFileIdentity(legacyPath, legacy);
        const ident = ensureLegacyDbId(legacyPath);
        if (!ident.ok || (id && id !== ident.id)) return failed('旧库身份已变化或无法写入');
        const migratedAt = new Date(nowMs).toISOString();
        const origin = { legacyDbId: ident.id, migratedAt, sequences, counts, digests };
        const marker = {
          ...origin,
          migratedTo: newPath,
          legacySize: checkFileIdentity(legacyPath, legacy).size,
          signalWatermark: { legacyDbId: ident.id, id: Number(sequences.friction_signals || 0) },
          ...(previousMarker ? {
            remigratedFrom: previousMarker.migratedTo,
            remigrateReason: !samePath(previousMarker.migratedTo, newPath) ? 'home_changed' : 'home_db_missing'
          } : {})
        };
        encodeMarker(marker, previous);
        dst.exec('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        dst.prepare('DELETE FROM schema_meta WHERE key = ?').run(LEGACY_DB_ID_KEY);
        dst.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(MIGRATED_FROM_KEY, JSON.stringify(origin));
        dst.close();
        dst = null;

        checkMarkerVersion(markerPath, previous);
        checkFileIdentity(tmpPath, owned);
        if (checkDatabasePaths(newPath, { optional: true })) return failed('新库已存在');
        renameSync(tmpPath, newPath);
        published = true;
        writeMarker(markerPath, marker, previous);
        return { ...complete(previousMarker ? 'remigrated' : 'migrated'), counts, legacyPath, pendingCopies };
      } catch {
        // 只认本轮发布成功的副本。首次写标记失败可由归位补写；若标记遭替换则保留原件、报告待核验。
        if (published && !previous && !requirePlainPath(markerPath, { optional: true })) {
          return { ...complete('migrated'), legacyPath, markerMissing: true };
        }
        return failed('旧库迁移或标记核验失败，已保留原件');
      } finally {
        try { src?.close(); } catch { /* noop */ }
        try { dst?.close(); } catch { /* noop */ }
        if (!published && owned) {
          try {
            checkFileIdentity(tmpPath, owned);
            unlinkSync(tmpPath);
            proof?.clear();
          } catch { /* 身份不明的文件保留 */ }
        }
        if (published) proof?.clear();
      }
    });
  } catch {
    return failed('库路径、迁移锁或标记无法安全核验，已保留原件');
  }
  if (result.state === 'migrated' || result.state === 'remigrated' || result.state === 'failed') {
    setMigrationSection('evolutionDb', {
      status: result.ok ? result.state : 'failed',
      at: nowMs,
      from: legacyPath,
      to: newPath,
      legacyKeptAsBackup: true,
      ...(result.pendingCopies ? { pendingCopies: result.pendingCopies } : {}),
      ...(result.counts ? { counts: result.counts } : {}),
      ...(result.state === 'remigrated' && previousMarker ? {
        previousMigratedTo: String(previousMarker.migratedTo || ''),
        reason: previousMarker.migratedTo && !samePath(previousMarker.migratedTo, newPath) ? 'home_changed' : 'home_db_missing'
      } : {}),
      ...(result.error ? { error: result.error } : {})
    }, tiangongHome);
  }
  return result;
}

/**
 * 补写迁移标记（改名就位后标记写入失败的情形），调用方须已持有迁移锁（withEvolutionDbMigrationLock）。
 * 新库在位、旧库还在、标记缺失时：
 * - 新库记下的迁移来源与旧库的身份记号一致（新库就是从这个旧库迁出的）：按迁移来源原样补写标记（迁移时的序号、行数与线索水位），
 *   之后旧版进程又写进旧库的线索按 uid 并入，线索之外的表有新增时记 diverged；线索表不参与「新库覆盖旧库」的核对
 * - 认不出是同一个库（新库没有迁移来源记录，或旧库被旧版进程重建过）：照样补写标记，但不认定是同一个库（legacyDbId 为空），
 *   归位时旧库里线索之外的任何行都按迁移后新增处理（记 diverged 提示人工处理），线索按 uid 并入
 * 返回 { ok, state: repaired | nothing | busy, sameDb?, error? }
 */
export function repairLegacyMigrationMarkerLocked(dataDirOrOpts, { now = Date.now() } = {}) {
  const opts = normalizeOpts(dataDirOrOpts);
  const legacyPath = getLegacyEvolutionDbPath(opts);
  const newPath = getHomeEvolutionDbPath(opts);
  const markerPath = getLegacyMigrationMarkerPath(opts);
  try {
    if (unsafeMemoryPath(newPath) || unsafeMemoryPath(legacyPath)) throw new Error('库路径异常');
    if (samePath(legacyPath, newPath) || !checkDatabasePaths(newPath, { optional: true }) ||
        !checkDatabasePaths(legacyPath, { optional: true }) || checkedMarker(markerPath)) {
      return { ok: true, state: 'nothing' };
    }
  } catch {
    return { ok: false, state: 'busy', error: 'legacy_marker_unverified' };
  }
  const nowIso = new Date(Number(now) || Date.now()).toISOString();
  // 新库此刻读不到时不下结论（不把迁移时那个库误记成认不出来历的库），下一轮再补
  const origin = readMigratedFromResult(newPath);
  if (!origin.ok) return { ok: false, state: 'busy', error: 'home_db_unreadable' };
  const ident = ensureLegacyDbId(legacyPath);
  if (!ident.ok) return { ok: false, state: 'busy', error: ident.error };
  const from = origin.from;
  try {
    if (from && from.legacyDbId === ident.id) {
      writeMarker(markerPath, {
        migratedAt: from.migratedAt || nowIso,
        migratedTo: newPath,
        counts: from.counts,
        sequences: from.sequences,
        digests: from.digests,
        legacyDbId: ident.id,
        signalWatermark: { legacyDbId: ident.id, id: Number(from.sequences.friction_signals || 0) },
        repaired: true
      });
      return { ok: true, state: 'repaired', sameDb: true };
    }
    writeMarker(markerPath, {
      migratedAt: nowIso,
      migratedTo: newPath,
      legacyDbId: '',
      repaired: true,
      repairNote: from ? 'legacy_db_id_mismatch' : 'home_db_without_origin'
    });
    return { ok: true, state: 'repaired', sameDb: false };
  } catch (err) {
    return { ok: false, state: 'busy', error: String(err?.code || err?.message || err) };
  }
}

// 进程内：已为「标记在、新库与旧库都不在」记过一次提示的天工目录
const missingHomeDbNoted = new Set();

/**
 * 解析当前应使用的 evolution.db 路径（必要时触发一次迁移；迁移失败回退旧库并在冷却期内不重试）
 * 返回 { path, state }，state: home | fresh | migrated | remigrated | legacy_fallback
 * - 标记在、新库不在、旧库还在：重新迁移（不悄悄改用空库）
 * - 标记在、新库与旧库都不在（旧库已移入备份）：新建空库，并在迁移状态里记一次提示（备份位置见标记）
 */
export function resolveEvolutionDbLocation(dataDirOrOpts, { migrate = true, now = Date.now() } = {}) {
  const opts = normalizeOpts(dataDirOrOpts);
  const newPath = getHomeEvolutionDbPath(opts);
  const legacyPath = getLegacyEvolutionDbPath(opts);
  try {
    const { state } = inspectLocation(legacyPath, newPath, getLegacyMigrationMarkerPath(opts));
    if (state === 'already' || samePath(legacyPath, newPath)) return { path: newPath, state: 'home' };
    if (state) {
      if (migrate && state === 'marked') noteMissingHomeDb(opts, newPath, now);
      return { path: newPath, state: 'fresh' };
    }
  } catch {
    return { path: legacyPath, state: 'legacy_fallback', error: '库路径或迁移标记无法核验' };
  }
  if (!migrate) return { path: legacyPath, state: 'legacy_fallback' };

  const key = `${legacyPath}\u0000${newPath}`;
  const nowMs = Number(now) || Date.now();
  const lastFail = failedAttempts.get(key);
  if (lastFail && Math.abs(nowMs - lastFail) < MIGRATION_RETRY_COOLDOWN_MS) {
    return { path: legacyPath, state: 'legacy_fallback' };
  }
  const res = migrateLegacyEvolutionDb(opts, { now: nowMs });
  if (res.ok) {
    failedAttempts.delete(key);
    return { path: newPath, state: res.state === 'migrated' || res.state === 'remigrated' ? res.state : 'home' };
  }
  failedAttempts.set(key, nowMs);
  return { path: legacyPath, state: 'legacy_fallback', error: res.error };
}

function noteMissingHomeDb(opts, newPath, now) {
  try {
    const marker = readLegacyMigrationMarker(opts);
    if (!marker || missingHomeDbNoted.has(newPath)) return;
    missingHomeDbNoted.add(newPath);
    setMigrationSection('evolutionDb', {
      status: 'home_db_missing',
      at: Number(now) || Date.now(),
      to: newPath,
      previousMigratedTo: String(marker.migratedTo || ''),
      backupDir: String(marker.backedUpTo || ''),
      note: '天工目录里的 evolution.db 不存在，已新建空库；此前的数据在迁移标记记下的位置或备份目录里'
    }, resolveTiangongHomeForData(opts));
  } catch {
    // 提示写不进不影响建库
  }
}

/**
 * 清空进程内失败冷却表（供单元测试隔离）
 */
export function resetEvolutionDbLocationCache() {
  failedAttempts.clear();
  missingHomeDbNoted.clear();
}
