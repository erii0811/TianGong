/**
 * 天工（TianGong）evolution.db 存放位置与一次性迁移
 * - 新位置：<天工目录>/db/evolution.db；旧位置：<插件数据目录>/db/evolution.db
 * - 新库不存在且旧库存在、未写迁移标记时，在跨进程锁下用 VACUUM INTO 生成一致快照，校验后改名就位
 * - 旧库身份：迁移前在旧库 schema_meta 写一个身份记号（旧版只认 schema_version，多一个键不影响它），新库记下迁移来源
 *   （旧库身份、迁移时的自增序号与行数）；数据归位据此判断旧位置的库是不是迁移时那个库（旧版进程在旧库移走后会重建一个新的）
 * - 旧库原地保留到数据归位，写入 evolution.db.migrated.json 标记后本版本不再写它的业务数据；任何一步失败都回退为继续使用旧库，冷却后重试
 * - 零第三方依赖、全链路 Fail-Open
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteFileSync, isPidAlive, withFileLockSync } from './atomic-fs.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { setMigrationSection } from './migration-status.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';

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
  try {
    if (!existsSync(lockPath)) return false;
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

function isPlainRecord(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 只读读取库里 schema_meta 的一个键：库打不开返回 null；没有该表或该键返回 ''
 */
function readMetaValue(dbPath, key) {
  let db = null;
  try {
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
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 3000;');
    const hasMeta = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get());
    if (!hasMeta) db.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    const read = () => String(db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(LEGACY_DB_ID_KEY)?.value ?? '');
    const existing = read();
    if (existing) return { ok: true, id: existing, created: false };
    const id = randomBytes(12).toString('hex');
    db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)').run(LEGACY_DB_ID_KEY, id);
    const stored = read();
    return stored ? { ok: true, id: stored, created: stored === id } : { ok: false, id: '', created: false, error: '身份记号写入后读不到' };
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
    const parsed = JSON.parse(raw);
    if (!isPlainRecord(parsed) || typeof parsed.legacyDbId !== 'string' || !parsed.legacyDbId) return { ok: true, from: null };
    return {
      ok: true,
      from: {
        legacyDbId: parsed.legacyDbId,
        migratedAt: typeof parsed.migratedAt === 'string' ? parsed.migratedAt : '',
        sequences: isPlainRecord(parsed.sequences) ? parsed.sequences : {},
        counts: isPlainRecord(parsed.counts) ? parsed.counts : {}
      }
    };
  } catch {
    return { ok: true, from: null };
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
  return withFileLockSync(join(dirname(newPath), '.evolution-db-migrate.lock'), fn, { timeoutMs, staleMs: MIGRATION_LOCK_STALE_MS });
}

export function readLegacyMigrationMarker(dataDirOrOpts) {
  try {
    const p = getLegacyMigrationMarkerPath(dataDirOrOpts);
    if (!existsSync(p)) return null;
    const parsed = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeLegacyMigrationMarker(markerPath, marker) {
  atomicWriteFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
}

function samePath(a, b) {
  const norm = (p) => resolve(String(p || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/**
 * 清理迁移中途崩溃留下的临时副本（只在持有迁移锁时调用：此时不会有别的进程正在生成副本）
 */
function cleanupStaleMigratingFiles(newPath) {
  const dir = dirname(newPath);
  const prefix = `${basename(newPath)}.migrating-`;
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      try {
        unlinkSync(join(dir, name));
        removed += 1;
      } catch {
        // 删不掉的留到下次
      }
    }
  } catch {
    // 目录读不到
  }
  return removed;
}

/**
 * 在跨进程锁下执行一次旧库迁移（幂等）。返回 { ok, state, counts?, error? }
 * state: already（新库已存在）| nothing（无旧库）| marked（旧库已迁移过且新库在位）| migrated | remigrated | failed
 * - 迁移标记还在但天工目录里没有新库（改了 TIANGONG_HOME、新库被删或挪走）而旧库仍在时，从旧库重新迁移并记下原因，
 *   不悄悄改用空库
 * - 迁移前在旧库写身份记号（写不进时本次失败、冷却后重试），新库记下迁移来源；标记记录旧库身份（legacyDbId）、迁移时旧库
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

  if (legacyPath === newPath) return { ok: true, state: 'already', path: newPath };
  if (existsSync(newPath)) return { ok: true, state: 'already', path: newPath };
  if (!existsSync(legacyPath)) return { ok: true, state: existsSync(markerPath) ? 'marked' : 'nothing', path: newPath };

  try {
    mkdirSync(dirname(newPath), { recursive: true });
  } catch (err) {
    return { ok: false, state: 'failed', path: legacyPath, error: String(err?.message || err) };
  }

  let result;
  let previousMarker = null;
  try {
    result = withEvolutionDbMigrationLock(opts, () => {
      if (existsSync(newPath)) return { ok: true, state: 'already', path: newPath };
      if (!existsSync(legacyPath)) return { ok: true, state: existsSync(markerPath) ? 'marked' : 'nothing', path: newPath };
      previousMarker = existsSync(markerPath) ? (readLegacyMigrationMarker(opts) || {}) : null;
      if (isLegacyExclusiveLockActive(legacyPath)) {
        return { ok: false, state: 'failed', path: legacyPath, error: '旧库正被 CLI 独占写入，稍后重试' };
      }
      cleanupStaleMigratingFiles(newPath);

      const tmpPath = `${newPath}.migrating-${process.pid}-${randomBytes(4).toString('hex')}`;
      let src = null;
      let dst = null;
      try {
        // 迁移前在旧库写身份记号（已有则沿用）：数据归位据此认出旧位置的库是不是迁移时那个库
        const ident = ensureLegacyDbId(legacyPath);
        if (!ident.ok) throw new Error(`旧库写不进身份记号：${ident.error || '未知原因'}`);
        src = new DatabaseSync(legacyPath, { readOnly: true });
        src.exec('PRAGMA busy_timeout = 3000;');
        const srcTables = listUserTables(src);
        const srcCounts = countTables(src, srcTables);
        const srcSequences = readTableSequences(src);
        src.exec(`VACUUM INTO '${tmpPath.replace(/'/g, "''")}'`);
        src.close();
        src = null;

        dst = new DatabaseSync(tmpPath);
        const check = dst.prepare('PRAGMA quick_check').get();
        if (String(check?.quick_check || Object.values(check || {})[0] || '') !== 'ok') {
          throw new Error('迁移副本完整性校验未通过');
        }
        const dstCounts = countTables(dst, srcTables);
        for (const [name, count] of Object.entries(srcCounts)) {
          if (dstCounts[name] !== count) {
            throw new Error(`迁移副本行数不一致（${name}：${count} -> ${dstCounts[name]}）`);
          }
        }
        // 新库记下迁移来源（旧库身份、迁移时各自增表的序号与行数）；旧库的身份记号不带进新库
        const migratedAt = new Date(nowMs).toISOString();
        dst.prepare('DELETE FROM schema_meta WHERE key = ?').run(LEGACY_DB_ID_KEY);
        dst.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(
          MIGRATED_FROM_KEY,
          JSON.stringify({ legacyDbId: ident.id, migratedAt, sequences: srcSequences, counts: srcCounts })
        );
        dst.close();
        dst = null;

        renameSync(tmpPath, newPath);
        const legacySize = (() => {
          try { return Number(statSync(legacyPath).size || 0); } catch { return 0; }
        })();
        writeLegacyMigrationMarker(markerPath, {
          migratedAt,
          migratedTo: newPath,
          legacySize,
          counts: srcCounts,
          sequences: srcSequences,
          legacyDbId: ident.id,
          // 线索并入水位：迁移时已有的线索都在新库里，归位只并入编号更大的（迁移后旧版进程又写的）
          signalWatermark: { legacyDbId: ident.id, id: Number(srcSequences.friction_signals || 0) },
          ...(previousMarker ? {
            remigratedFrom: String(previousMarker.migratedTo || ''),
            remigrateReason: previousMarker.migratedTo && !samePath(previousMarker.migratedTo, newPath) ? 'home_changed' : 'home_db_missing'
          } : {})
        });
        return { ok: true, state: previousMarker ? 'remigrated' : 'migrated', path: newPath, counts: srcCounts, legacyPath };
      } catch (err) {
        try { src?.close(); } catch { /* noop */ }
        try { dst?.close(); } catch { /* noop */ }
        for (const p of [tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`, `${tmpPath}-journal`]) {
          try { unlinkSync(p); } catch { /* noop */ }
        }
        if (existsSync(newPath) && !existsSync(markerPath)) {
          // 改名成功但标记写入失败：保留新库（数据完整，记有迁移来源），标记由数据归位按迁移来源补写
          return { ok: true, state: 'migrated', path: newPath, legacyPath, markerMissing: true };
        }
        return { ok: false, state: 'failed', path: legacyPath, error: String(err?.message || err) };
      }
    });
  } catch (err) {
    result = { ok: false, state: 'failed', path: legacyPath, error: String(err?.message || err) };
  }

  if (result.state === 'migrated' || result.state === 'remigrated' || result.state === 'failed') {
    setMigrationSection('evolutionDb', {
      status: result.ok ? result.state : 'failed',
      at: nowMs,
      from: legacyPath,
      to: newPath,
      legacyKeptAsBackup: true,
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
  if (legacyPath === newPath || !existsSync(newPath) || !existsSync(legacyPath) || existsSync(markerPath)) {
    return { ok: true, state: 'nothing' };
  }
  const nowIso = new Date(Number(now) || Date.now()).toISOString();
  const ident = ensureLegacyDbId(legacyPath);
  if (!ident.ok) return { ok: false, state: 'busy', error: ident.error };
  // 新库此刻读不到时不下结论（不把迁移时那个库误记成认不出来历的库），下一轮再补
  const origin = readMigratedFromResult(newPath);
  if (!origin.ok) return { ok: false, state: 'busy', error: 'home_db_unreadable' };
  const from = origin.from;
  try {
    if (from && from.legacyDbId === ident.id) {
      writeLegacyMigrationMarker(markerPath, {
        migratedAt: from.migratedAt || nowIso,
        migratedTo: newPath,
        counts: from.counts,
        sequences: from.sequences,
        legacyDbId: ident.id,
        signalWatermark: { legacyDbId: ident.id, id: Number(from.sequences.friction_signals || 0) },
        repaired: true
      });
      return { ok: true, state: 'repaired', sameDb: true };
    }
    writeLegacyMigrationMarker(markerPath, {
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
  let newPath;
  let legacyPath;
  try {
    newPath = getHomeEvolutionDbPath(opts);
    legacyPath = getLegacyEvolutionDbPath(opts);
  } catch {
    return { path: getHomeEvolutionDbPath(opts), state: 'fresh' };
  }
  if (existsSync(newPath) || legacyPath === newPath) return { path: newPath, state: 'home' };
  if (!existsSync(legacyPath)) {
    if (migrate) noteMissingHomeDb(opts, newPath, now);
    return { path: newPath, state: 'fresh' };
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
