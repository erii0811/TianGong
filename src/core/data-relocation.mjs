/**
 * 天工（TianGong）数据归位（§2.2「各宿主插件数据目录只保留本宿主的运行状态」，W1 验收②）
 * - 旧 evolution.db：迁移已校验（迁移标记存在）、新库在天工目录且完整性检查通过时，连同 -wal / -shm / -journal 移到
 *   <天工目录>/backups/<时间>/plugin-data/db/，插件数据目录只留迁移标记 evolution.db.migrated.json（补记备份位置）
 * - 旧版批准的技能草案 evolution-drafts/：迁进技能库，原目录移到 <天工目录>/backups/<时间>/plugin-data/evolution-drafts/
 * - 旧桥接增量状态 projects/<哈希>/bridge-state.json：仓库共享经验的水位转写为 repo-memory-sync.json 后删除
 * - 旧审阅票据目录 evolve-review/：票据记录 evolution.db 线索编号，移到 <天工目录>/state/evolve-review/
 * - 幂等、Fail-Open：文件被占用（如旧版进程仍打开旧库）时本次跳过，下次维护重试；结果写入迁移状态 relocation 一节
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteFileSync, isPidAlive } from './atomic-fs.mjs';
import {
  getHomeEvolutionDbPath,
  getLegacyEvolutionDbPath,
  getLegacyMigrationMarkerPath,
  resolveEvolutionDbLocation
} from './evolution-db-location.mjs';
import { getReviewTicketDir, LEGACY_REVIEW_TICKET_DIR } from './evolution-scan.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { readMigrationStatus, setMigrationSection } from './migration-status.mjs';
import { getRepoMemorySyncStatePath } from './repo-memory-sync.mjs';
import { redactDatabaseFile } from './secret-scan.mjs';
import { migrateLegacySkillDrafts } from './skill-library.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from './tiangong-home.mjs';

export const LEGACY_SKILL_DRAFTS_DIRNAME = 'evolution-drafts';
export const LEGACY_BRIDGE_STATE_FILENAME = 'bridge-state.json';
const DB_SIDE_SUFFIXES = Object.freeze(['', '-wal', '-shm', '-journal']);

function nowOf(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function stampOf(nowMs) {
  return new Date(nowMs).toISOString().replace(/[:.]/g, '-');
}

/**
 * 移动单个文件：同盘改名；跨盘时复制、核对大小后删除源文件
 */
function moveFile(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(src, dest);
    return;
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
  }
  copyFileSync(src, dest);
  if (statSync(src).size !== statSync(dest).size) throw new Error(`复制后大小不一致：${src}`);
  unlinkSync(src);
}

function readJsonSafe(p) {
  try {
    const buf = readFileSync(p);
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return null;
    const parsed = JSON.parse(buf.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function legacyExclusiveLockActive(legacyDbPath) {
  const parsed = readJsonSafe(`${legacyDbPath}.exclusive`);
  if (!parsed) return false;
  const pid = Number(parsed.pid);
  return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) && !(Number(parsed.ts) > 0 && Date.now() - Number(parsed.ts) > 10 * 60 * 1000);
}

function quickCheckOk(dbPath) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    const row = db.prepare('PRAGMA quick_check').get();
    return String(row?.quick_check || Object.values(row || {})[0] || '') === 'ok';
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 旧 evolution.db 移入备份：返回 { state, files?, backupDir?, error? }
 * state：moved | nothing（没有旧库）| not_migrated（还没迁移或迁移失败、仍在用旧库）| unverified（新库缺失或完整性检查未通过）|
 *        locked（旧库被 CLI 独占）| busy（文件被占用，稍后重试）| failed
 */
export function backupLegacyEvolutionDb({ dataDir, now } = {}) {
  const nowMs = nowOf(now);
  const legacyPath = getLegacyEvolutionDbPath({ dataDir });
  const homePath = getHomeEvolutionDbPath({ dataDir });
  const markerPath = getLegacyMigrationMarkerPath({ dataDir });
  const present = DB_SIDE_SUFFIXES.filter((suf) => existsSync(`${legacyPath}${suf}`));
  if (present.length === 0) return { state: 'nothing' };
  if (legacyPath === homePath) return { state: 'nothing' };
  if (!existsSync(markerPath)) return { state: 'not_migrated' };
  const location = resolveEvolutionDbLocation({ dataDir }, { migrate: false, now: nowMs });
  if (location.state !== 'home' || !existsSync(homePath) || !quickCheckOk(homePath)) return { state: 'unverified' };
  if (legacyExclusiveLockActive(legacyPath)) return { state: 'locked' };
  const home = resolveTiangongHomeForData(dataDir);
  const backupDir = join(getTiangongBackupsDir(home), stampOf(nowMs), 'plugin-data', 'db');
  const moved = [];
  try {
    // 先移主库：被占用时这里就失败，-wal / -shm 保持原样，下次整体重试
    for (const suf of present.includes('') ? ['', ...present.filter((x) => x)] : present) {
      const src = `${legacyPath}${suf}`;
      moveFile(src, join(backupDir, `evolution.db${suf}`));
      moved.push(`evolution.db${suf}`);
    }
  } catch (err) {
    const code = String(err?.code || '');
    if (moved.length === 0 && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
      return { state: 'busy', error: code };
    }
    return { state: 'failed', files: moved, backupDir, error: String(err?.message || err) };
  }
  // 备份只保留清洗后的副本：旧库里还没清洗过的凭据原文（迁移只清洗新库）在备份里同样清洗，
  // secure_delete + VACUUM 后改回单文件，原文不留在空闲页与日志里
  let redaction = { ok: true, redacted: 0 };
  try {
    const res = redactDatabaseFile(join(backupDir, 'evolution.db'));
    redaction = { ok: res.ok !== false, redacted: Number(res.redacted || 0), vacuumed: Boolean(res.vacuumed), ...(res.error ? { error: res.error } : {}) };
  } catch (err) {
    redaction = { ok: false, redacted: 0, error: String(err?.message || err) };
  }
  try {
    const marker = readJsonSafe(markerPath) || {};
    atomicWriteFileSync(markerPath, `${JSON.stringify({
      ...marker,
      backedUpAt: new Date(nowMs).toISOString(),
      backedUpTo: backupDir,
      backedUpFiles: moved,
      backupRedacted: redaction.ok
    }, null, 2)}\n`);
  } catch {
    // 标记补记失败不影响结果
  }
  return { state: 'moved', files: moved, backupDir, redaction };
}

/**
 * 旧桥接增量状态：仓库共享经验（.tiangong/memory.json）的水位转写为 repo-memory-sync.json，其余条目（旧版 Claude 桥接）丢弃；
 * 转写后删除 bridge-state.json。返回 { converted, removed }
 */
export function convertLegacyBridgeStates({ dataDir } = {}) {
  const out = { converted: 0, removed: 0 };
  const projectsDir = join(resolvePluginDataDir({ dataDir }), 'projects');
  let ents = [];
  try {
    ents = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const legacy = join(projectsDir, ent.name, LEGACY_BRIDGE_STATE_FILENAME);
    if (!existsSync(legacy)) continue;
    const state = readJsonSafe(legacy) || {};
    const entry = Object.entries(state).find(([k, v]) => /(?:^|\/)\.tiangong\/memory\.json$/i.test(String(k).replace(/\\/g, '/')) && v && typeof v === 'object');
    try {
      const target = getRepoMemorySyncStatePath(ent.name, dataDir);
      if (entry && !existsSync(target)) {
        const v = entry[1];
        if (Number.isFinite(Number(v.mtimeMs)) && Number.isFinite(Number(v.size)) && typeof v.hash === 'string' && v.hash) {
          atomicWriteFileSync(target, `${JSON.stringify({ mtimeMs: Number(v.mtimeMs), size: Number(v.size), hash: v.hash }, null, 2)}\n`);
          out.converted += 1;
        }
      }
      unlinkSync(legacy);
      out.removed += 1;
    } catch {
      // 单个工作区失败不影响其余，下次重试
    }
  }
  return out;
}

/**
 * 旧审阅票据目录 <插件数据目录>/evolve-review/ 移到 <天工目录>/state/evolve-review/
 */
export function relocateLegacyReviewTickets({ dataDir } = {}) {
  const out = { moved: 0 };
  const legacyDir = join(resolvePluginDataDir({ dataDir }), LEGACY_REVIEW_TICKET_DIR);
  let names = [];
  try {
    names = readdirSync(legacyDir);
  } catch {
    return out;
  }
  const target = getReviewTicketDir(dataDir);
  for (const name of names) {
    try {
      const src = join(legacyDir, name);
      if (!statSync(src).isFile()) continue;
      if (!existsSync(join(target, name))) moveFile(src, join(target, name));
      else unlinkSync(src);
      out.moved += 1;
    } catch {
      // 下次重试
    }
  }
  try {
    if (readdirSync(legacyDir).length === 0) rmdirSync(legacyDir);
  } catch {
    // 目录非空或已不存在
  }
  return out;
}

/**
 * 执行一次数据归位（幂等）。返回 { ok, done, report }；done 为 true 表示插件数据目录里已没有待归位的天工数据
 */
export function relocateTiangongData({ dataDir, now } = {}) {
  const nowMs = nowOf(now);
  const report = { at: nowMs, evolutionDb: null, skillDrafts: null, bridgeStates: null, reviewTickets: null };
  try {
    report.evolutionDb = backupLegacyEvolutionDb({ dataDir, now: nowMs });
  } catch (err) {
    report.evolutionDb = { state: 'failed', error: String(err?.message || err) };
  }
  const draftsDir = join(resolvePluginDataDir({ dataDir }), LEGACY_SKILL_DRAFTS_DIRNAME);
  if (existsSync(draftsDir)) {
    try {
      const res = migrateLegacySkillDrafts({ dataDir, draftsDir, now: nowMs });
      report.skillDrafts = { migrated: res.migrated, skipped: res.skipped, failed: res.failed, backup: res.backup, items: res.items.slice(0, 100) };
    } catch (err) {
      report.skillDrafts = { failed: 1, error: String(err?.message || err) };
    }
  }
  try {
    report.bridgeStates = convertLegacyBridgeStates({ dataDir });
  } catch (err) {
    report.bridgeStates = { error: String(err?.message || err) };
  }
  try {
    report.reviewTickets = relocateLegacyReviewTickets({ dataDir });
  } catch (err) {
    report.reviewTickets = { error: String(err?.message || err) };
  }
  const dbState = report.evolutionDb?.state;
  const pending = ['busy', 'locked', 'failed', 'unverified', 'not_migrated'].includes(dbState) ||
    Number(report.skillDrafts?.failed || 0) > 0 ||
    existsSync(draftsDir);
  const changed = dbState === 'moved' ||
    Number(report.skillDrafts?.migrated || 0) + Number(report.skillDrafts?.skipped || 0) > 0 ||
    Number(report.bridgeStates?.removed || 0) > 0 ||
    Number(report.reviewTickets?.moved || 0) > 0;
  const home = resolveTiangongHomeForData(dataDir);
  if (changed) {
    // 有实际归位动作：写入本次结果（保留此前已移入备份的旧库记录）
    const prev = readMigrationStatus(home).relocation;
    const merged = { ...report, status: pending ? 'pending' : 'done' };
    if (dbState !== 'moved' && prev?.evolutionDb?.state === 'moved') merged.evolutionDb = prev.evolutionDb;
    if (!report.skillDrafts && prev?.skillDrafts) merged.skillDrafts = prev.skillDrafts;
    setMigrationSection('relocation', merged, home);
  } else if (pending) {
    // 仍待归位且原因未变时不重复写盘
    const prev = readMigrationStatus(home).relocation;
    if (prev?.status !== 'pending' || prev?.evolutionDb?.state !== dbState) {
      setMigrationSection('relocation', { ...report, status: 'pending' }, home);
    }
  }
  return { ok: dbState !== 'failed', done: !pending, report };
}
