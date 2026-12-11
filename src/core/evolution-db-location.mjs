/**
 * 天工（TianGong）evolution.db 存放位置与一次性迁移
 * - 新位置：<天工目录>/db/evolution.db；旧位置：<插件数据目录>/db/evolution.db
 * - 新库不存在且旧库存在、未写迁移标记时，在跨进程锁下用 VACUUM INTO 生成一致快照，校验后改名就位
 * - 旧库原地保留为备份，写入 evolution.db.migrated.json 标记后不再读写；任何一步失败都回退为继续使用旧库，冷却后重试
 * - 零第三方依赖、全链路 Fail-Open
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
 * 在跨进程锁下执行一次旧库迁移（幂等）。返回 { ok, state, counts?, error? }
 * state: already（新库已存在）| nothing（无旧库）| marked（旧库已迁移过）| migrated | failed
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
  if (!existsSync(legacyPath)) return { ok: true, state: 'nothing', path: newPath };
  if (existsSync(markerPath)) return { ok: true, state: 'marked', path: newPath };

  try {
    mkdirSync(dirname(newPath), { recursive: true });
  } catch (err) {
    return { ok: false, state: 'failed', path: legacyPath, error: String(err?.message || err) };
  }

  const lockPath = join(dirname(newPath), '.evolution-db-migrate.lock');
  let result;
  try {
    result = withFileLockSync(lockPath, () => {
      if (existsSync(newPath)) return { ok: true, state: 'already', path: newPath };
      if (!existsSync(legacyPath)) return { ok: true, state: 'nothing', path: newPath };
      if (existsSync(markerPath)) return { ok: true, state: 'marked', path: newPath };
      if (isLegacyExclusiveLockActive(legacyPath)) {
        return { ok: false, state: 'failed', path: legacyPath, error: '旧库正被 CLI 独占写入，稍后重试' };
      }

      const tmpPath = `${newPath}.migrating-${process.pid}-${randomBytes(4).toString('hex')}`;
      let src = null;
      let dst = null;
      try {
        src = new DatabaseSync(legacyPath, { readOnly: true });
        src.exec('PRAGMA busy_timeout = 3000;');
        const srcTables = listUserTables(src);
        const srcCounts = countTables(src, srcTables);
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
        atomicWriteFileSync(markerPath, `${JSON.stringify({
          migratedAt: new Date(nowMs).toISOString(),
          migratedTo: newPath,
          legacySize,
          counts: srcCounts
        }, null, 2)}\n`);
        return { ok: true, state: 'migrated', path: newPath, counts: srcCounts, legacyPath };
      } catch (err) {
        try { src?.close(); } catch { /* noop */ }
        try { dst?.close(); } catch { /* noop */ }
        for (const p of [tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`, `${tmpPath}-journal`]) {
          try { unlinkSync(p); } catch { /* noop */ }
        }
        if (existsSync(newPath) && !existsSync(markerPath)) {
          // 改名成功但标记写入失败：保留新库（数据完整），补写标记失败不影响下次判定
          return { ok: true, state: 'migrated', path: newPath, legacyPath };
        }
        return { ok: false, state: 'failed', path: legacyPath, error: String(err?.message || err) };
      }
    }, { timeoutMs: MIGRATION_LOCK_TIMEOUT_MS, staleMs: MIGRATION_LOCK_STALE_MS });
  } catch (err) {
    result = { ok: false, state: 'failed', path: legacyPath, error: String(err?.message || err) };
  }

  if (result.state === 'migrated' || result.state === 'failed') {
    setMigrationSection('evolutionDb', {
      status: result.ok ? 'migrated' : 'failed',
      at: nowMs,
      from: legacyPath,
      to: newPath,
      legacyKeptAsBackup: true,
      ...(result.counts ? { counts: result.counts } : {}),
      ...(result.error ? { error: result.error } : {})
    }, tiangongHome);
  }
  return result;
}

/**
 * 解析当前应使用的 evolution.db 路径（必要时触发一次迁移；迁移失败回退旧库并在冷却期内不重试）
 * 返回 { path, state }，state: home | fresh | migrated | legacy_fallback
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
  if (!existsSync(legacyPath)) return { path: newPath, state: 'fresh' };
  let marked = false;
  try {
    marked = existsSync(getLegacyMigrationMarkerPath(opts));
  } catch {
    marked = false;
  }
  if (marked) return { path: newPath, state: 'fresh' };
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
    return { path: newPath, state: res.state === 'migrated' ? 'migrated' : 'home' };
  }
  failedAttempts.set(key, nowMs);
  return { path: legacyPath, state: 'legacy_fallback', error: res.error };
}

/**
 * 清空进程内失败冷却表（供单元测试隔离）
 */
export function resetEvolutionDbLocationCache() {
  failedAttempts.clear();
}
