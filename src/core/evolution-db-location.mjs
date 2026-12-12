/**
 * 天工（TianGong）evolution.db 存放位置与一次性迁移
 * - 新位置：<天工目录>/db/evolution.db；旧位置：<插件数据目录>/db/evolution.db
 * - 新库不存在且旧库存在、未写迁移标记时，在跨进程锁下用 VACUUM INTO 生成一致快照，校验后改名就位
 * - 旧库原地保留为备份，写入 evolution.db.migrated.json 标记后不再读写；任何一步失败都回退为继续使用旧库，冷却后重试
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

function listUserTables(db) {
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
 * - 标记记录迁移时旧库各自增表的序号（sequences），数据归位据此判断新库是否就是迁移得到的库、旧库迁移后是否又被写过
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

  const lockPath = join(dirname(newPath), '.evolution-db-migrate.lock');
  let result;
  let previousMarker = null;
  try {
    result = withFileLockSync(lockPath, () => {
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
        dst.close();
        dst = null;

        renameSync(tmpPath, newPath);
        const legacySize = (() => {
          try { return Number(statSync(legacyPath).size || 0); } catch { return 0; }
        })();
        writeLegacyMigrationMarker(markerPath, {
          migratedAt: new Date(nowMs).toISOString(),
          migratedTo: newPath,
          legacySize,
          counts: srcCounts,
          sequences: srcSequences,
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
          // 改名成功但标记写入失败：保留新库（数据完整），标记由数据归位在核对序号后补写
          return { ok: true, state: 'migrated', path: newPath, legacyPath, markerMissing: true };
        }
        return { ok: false, state: 'failed', path: legacyPath, error: String(err?.message || err) };
      }
    }, { timeoutMs: MIGRATION_LOCK_TIMEOUT_MS, staleMs: MIGRATION_LOCK_STALE_MS });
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
 * 补写迁移标记（W1 改名就位后标记写入失败的情形）：新库在位、旧库还在、标记缺失时，在迁移锁内核对新库各自增表的序号都不小于旧库
 * （新库就是从旧库迁出的库）且完整性检查通过，再补写标记。返回 { ok, state: repaired | not_covered | locked | nothing, error? }
 */
export function repairLegacyMigrationMarker(dataDirOrOpts, { now = Date.now() } = {}) {
  const opts = normalizeOpts(dataDirOrOpts);
  const legacyPath = getLegacyEvolutionDbPath(opts);
  const newPath = getHomeEvolutionDbPath(opts);
  const markerPath = getLegacyMigrationMarkerPath(opts);
  if (legacyPath === newPath || !existsSync(newPath) || !existsSync(legacyPath) || existsSync(markerPath)) {
    return { ok: true, state: 'nothing' };
  }
  try {
    return withFileLockSync(join(dirname(newPath), '.evolution-db-migrate.lock'), () => {
      if (existsSync(markerPath)) return { ok: true, state: 'nothing' };
      const legacySeq = readDbFileSequences(legacyPath);
      const newSeq = readDbFileSequences(newPath);
      if (!legacySeq || !newSeq) return { ok: false, state: 'not_covered', error: '库读不到' };
      if (!sequencesCover(newSeq, legacySeq)) return { ok: false, state: 'not_covered' };
      let counts = {};
      let src = null;
      try {
        src = new DatabaseSync(legacyPath, { readOnly: true });
        counts = countTables(src, listUserTables(src));
      } catch {
        counts = {};
      } finally {
        try { src?.close(); } catch { /* noop */ }
      }
      writeLegacyMigrationMarker(markerPath, {
        migratedAt: new Date(Number(now) || Date.now()).toISOString(),
        migratedTo: newPath,
        counts,
        sequences: legacySeq,
        repaired: true
      });
      return { ok: true, state: 'repaired' };
    }, { timeoutMs: MIGRATION_LOCK_TIMEOUT_MS, staleMs: MIGRATION_LOCK_STALE_MS });
  } catch (err) {
    return { ok: false, state: 'locked', error: String(err?.message || err) };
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
