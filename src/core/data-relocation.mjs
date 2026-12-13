/**
 * 天工（TianGong）数据归位（§2.2「各宿主插件数据目录只保留本宿主的运行状态」，W1 验收②）
 * - 旧 evolution.db：迁移已校验（迁移标记存在）、新库在天工目录且完整性检查通过、新库就是从旧库迁出的库时，连同 -wal / -shm / -journal
 *   移到 <天工目录>/backups/<时间>/plugin-data/db/，插件数据目录只留迁移标记 evolution.db.migrated.json（补记备份位置）
 *   - 旧库身份：迁移时在旧库 schema_meta 写下身份记号、标记里记下它；旧位置的库没有这个记号（旧库移走后旧版进程重建的库）时，
 *     线索之外的任何行都按迁移后新增处理
 *   - 线索按水位并入：只并入标记记下的并入水位之后的线索（新库按保留期清理掉的线索不会被插回），水位随并入推进
 *   - 线索之外的表有迁移后新增时不归位，记 diverged 由面板提示人工处理
 *   - 备份经暂存目录 <天工目录>/backups/.relocating/：同盘改名；跨盘复制、核对大小后删源，删源失败时删掉复制件返回 busy；
 *     一律清洗并整理（secure_delete、VACUUM、截断 WAL）后才落入时间戳目录；中途退出留下的暂存件下一轮收尾，不丢不重、不累积
 * - 旧版批准的技能草案 evolution-drafts/：迁进技能库，原目录移到 <天工目录>/backups/<时间>/plugin-data/evolution-drafts/
 * - 旧桥接增量状态 projects/<哈希>/bridge-state.json：仓库共享经验的水位转写为 repo-memory-sync.json 后删除
 * - 旧审阅票据目录 evolve-review/：票据记录 evolution.db 线索编号，移到 <天工目录>/state/evolve-review/
 * - 幂等、Fail-Open：文件被占用（如旧版进程仍打开旧库）时本次跳过，下次维护重试；结果写入迁移状态 relocation 一节
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteFileSync, isPidAlive } from './atomic-fs.mjs';
import {
  ensureLegacyDbId,
  getHomeEvolutionDbPath,
  getLegacyEvolutionDbPath,
  getLegacyMigrationMarkerPath,
  listUserTables,
  readDbFileSequences,
  readDbMigratedFrom,
  readLegacyDbId,
  readLegacyMigrationMarker,
  repairLegacyMigrationMarkerLocked,
  resolveEvolutionDbLocation,
  sequencesCover,
  withEvolutionDbMigrationLock
} from './evolution-db-location.mjs';
import { insertFrictionSignals } from './evolution-store.mjs';
import { getReviewTicketDir, LEGACY_REVIEW_TICKET_DIR } from './evolution-scan.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { readMigrationStatus, setMigrationSection } from './migration-status.mjs';
import { getRepoMemorySyncStatePath } from './repo-memory-sync.mjs';
import { checkDatabasePaths, redactDatabaseFile, requirePlainPath, scanDatabaseFile, scanFileBytes } from './secret-scan.mjs';
import { migrateLegacySkillDrafts } from './skill-library.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from './tiangong-home.mjs';

export const LEGACY_SKILL_DRAFTS_DIRNAME = 'evolution-drafts';
export const LEGACY_BRIDGE_STATE_FILENAME = 'bridge-state.json';
// 旧库备份的暂存目录（<天工目录>/backups/ 下）：旧库先进这里，清洗整理后才落入时间戳目录
export const LEGACY_DB_STAGING_DIRNAME = '.relocating';
const DB_SIDE_SUFFIXES = Object.freeze(['', '-wal', '-shm', '-journal']);
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
// 数据归位取迁移锁的等待上限：取不到就本次跳过（Sidecar 每 10 分钟重试），不让维护循环久等
const RELOCATION_LOCK_TIMEOUT_MS = 3000;
// 0.22.3 桥接水位的键：仓库共享记忆镜像 .claude/tiangong-memory.json 的真实路径（正斜杠、盘符小写）；W1 开发期还写过 .tiangong/memory.json
const LEGACY_REPO_MEMORY_KEY_RE = /(?:^|\/)\.claude\/tiangong-memory\.json$/i;
const REPO_MEMORY_KEY_RE = /(?:^|\/)\.tiangong\/memory\.json$/i;

function nowOf(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function stampOf(nowMs) {
  return new Date(nowMs).toISOString().replace(/[:.]/g, '-');
}

/**
 * 移动单个文件：同盘改名；跨盘时复制、核对大小后删除源文件（审阅票据等小文件用；旧库主文件走暂存流程）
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

/**
 * 在迁移标记里补记字段（读改写，调用方持有迁移锁）。返回写入后的标记，失败返回 null
 */
function updateMarker(markerPath, fields) {
  try {
    const next = { ...(readJsonSafe(markerPath) || {}), ...fields };
    atomicWriteFileSync(markerPath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } catch {
    return null;
  }
}

function safeUnlink(p) {
  try {
    unlinkSync(p);
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function removeEmptyDir(dir) {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // 目录非空或已不存在
  }
}

/**
 * 暂存目录可用：不存在（用时新建），或是普通目录（不是符号链接、目录联接或文件），不跟随链接写到天工目录之外
 */
function stagingDirUsable(stagingDir, legacyPath, homePath) {
  try {
    requirePlainPath(stagingDir, { directory: true, optional: true });
    for (const file of [legacyPath, homePath, join(stagingDir, 'evolution.db')]) {
      for (const suffix of DB_SIDE_SUFFIXES) requirePlainPath(file + suffix, { optional: true });
    }
    return true;
  } catch {
    return false;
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
 * 把旧库的 WAL 合并进主库并截断（归位前调用：之后只有主库一个有效文件，移走时数据不会拆在两处）
 */
function checkpointLegacyDb(legacyPath) {
  let db = null;
  try {
    db = new DatabaseSync(legacyPath);
    db.exec('PRAGMA busy_timeout = 2000;');
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    return { ok: Number(row?.busy ?? 0) === 0 };
  } catch (err) {
    return { ok: false, error: String(err?.code || err?.message || err) };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 新库是迁移得到的库：各自增表的序号不小于标记里迁移时的序号（新库被删后新建的空库不算），且标记记下了旧库身份时
 * 新库记下的迁移来源与之一致
 */
function homeDbIsMigratedCopy(homePath, marker) {
  if (marker.sequences && typeof marker.sequences === 'object' && !sequencesCover(readDbFileSequences(homePath), marker.sequences)) return false;
  if (marker.legacyDbId) {
    const from = readDbMigratedFrom(homePath);
    if (!from || from.legacyDbId !== marker.legacyDbId) return false;
  }
  return true;
}

/**
 * 当前旧库的线索并入水位：标记里有这个库的水位就用它；旧库就是迁移时那个库而还没记过水位时，用迁移时线索表的序号
 * （迁移时已有的线索都在新库里）；旧版进程重建的库从 0 开始（全部是迁移后新写的）
 */
function signalWatermarkOf(marker, legacyDbId, sameDb) {
  const wm = marker?.signalWatermark;
  if (wm && typeof wm === 'object' && wm.legacyDbId === legacyDbId && Number.isFinite(Number(wm.id))) {
    return Math.max(0, Math.trunc(Number(wm.id)));
  }
  if (sameDb) return Math.max(0, Math.trunc(Number(marker?.sequences?.friction_signals || 0)));
  return 0;
}

/**
 * 迁移后旧版进程（如更新时因开发服务在跑而没停的旧 Sidecar）又写进旧库的线索：只取并入水位之后的，按 uid 并入新库
 * （已在新库里的忽略）。返回 { ok, inserted, maxId }（maxId 为本次读到的最大编号，没有新线索时等于水位）
 */
function mergeLegacySignals(legacyPath, dataDir, { afterId = 0 } = {}) {
  let db = null;
  let rows = [];
  try {
    db = new DatabaseSync(legacyPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    rows = db.prepare(`
      SELECT id, uid, ts, workspace_hash, conversation_id, signal_type, target, fingerprint, payload_json, processed
      FROM friction_signals WHERE id > ? ORDER BY id ASC
    `).all(afterId);
  } catch (err) {
    if (/no such table/i.test(String(err?.message || ''))) return { ok: true, inserted: 0, maxId: afterId };
    return { ok: false, inserted: 0, maxId: afterId, error: String(err?.code || err?.message || err) };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
  if (rows.length === 0) return { ok: true, inserted: 0, maxId: afterId };
  let maxId = afterId;
  const signals = rows.map(({ id, ...rest }) => {
    if (Number(id) > maxId) maxId = Number(id);
    return rest;
  });
  const res = insertFrictionSignals(signals, { dataDir, skipIfLocked: false });
  if (res.ok === false) return { ok: false, inserted: 0, maxId: afterId, error: res.error || 'insert_failed' };
  return { ok: true, inserted: Number(res.inserted || 0), maxId };
}

/**
 * 旧库里线索之外的表的迁移后新增行数：baseline 为迁移标记（旧库就是迁移时那个库）时只数自增编号大于迁移时序号的行；
 * baseline 为空（旧版进程重建的库，或认不出来历的库）时任何行都算新增。返回 { ok, rows: { 表: 行数 }, error? }
 */
function newLegacyRows(legacyPath, baseline) {
  let db = null;
  try {
    db = new DatabaseSync(legacyPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    const seqs = baseline?.sequences && typeof baseline.sequences === 'object' ? baseline.sequences : null;
    const counts = baseline?.counts && typeof baseline.counts === 'object' ? baseline.counts : null;
    const rows = {};
    for (const table of listUserTables(db)) {
      if (table === 'friction_signals' || table === 'schema_meta') continue;
      const q = `"${table.replace(/"/g, '""')}"`;
      const total = () => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${q}`).get()?.c || 0);
      let n;
      if (seqs && seqs[table] !== undefined) {
        try {
          n = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${q} WHERE rowid > ?`).get(Number(seqs[table]) || 0)?.c || 0);
        } catch {
          n = Math.max(0, total() - Number(counts?.[table] || 0));
        }
      } else if (counts && counts[table] !== undefined) {
        n = Math.max(0, total() - (Number(counts[table]) || 0));
      } else {
        n = total();
      }
      if (n > 0) rows[table] = n;
    }
    return { ok: true, rows };
  } catch (err) {
    return { ok: false, rows: {}, error: String(err?.code || err?.message || err) };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 丢弃暂存里的旧库复制件（源旧库还在）：连同附属文件删掉；删不掉时确保它已清洗（含空闲页），备份目录里不留未清洗的整库副本。
 * 返回是否已删干净
 */
function discardStagedCopy(stagedMain) {
  let removed = true;
  for (const suf of DB_SIDE_SUFFIXES) {
    if (!safeUnlink(`${stagedMain}${suf}`)) removed = false;
  }
  if (!removed && existsSync(stagedMain)) {
    try {
      const dirty = Number(scanDatabaseFile(stagedMain).total || 0) > 0 || scanFileBytes(stagedMain).count > 0 ||
        (existsSync(`${stagedMain}-wal`) && scanFileBytes(`${stagedMain}-wal`).count > 0);
      if (dirty) redactDatabaseFile(stagedMain);
    } catch {
      // 下一轮再处理
    }
  }
  return removed;
}

/**
 * 把旧库主文件移进暂存：同盘改名；跨盘先复制到暂存里的临时名、核对大小后改成正式名，再删源文件。
 * 删源失败（旧版进程仍打开旧库）时删掉这份复制件再返回 busy（删不掉时先清洗），连续多轮也不累积整库副本。
 * 返回 { ok, busy?, error? }
 */
function stageLegacyMain(legacyPath, stagedMain) {
  const fail = (err) => {
    const code = String(err?.code || '');
    return { ok: false, busy: BUSY_CODES.has(code), error: code || String(err?.message || err) };
  };
  try {
    renameSync(legacyPath, stagedMain);
    return { ok: true };
  } catch (err) {
    if (err?.code !== 'EXDEV') return fail(err);
  }
  const copying = `${stagedMain}.copying`;
  try {
    copyFileSync(legacyPath, copying);
    if (statSync(legacyPath).size !== statSync(copying).size) throw new Error('复制后大小不一致');
    renameSync(copying, stagedMain);
  } catch (err) {
    safeUnlink(copying);
    discardStagedCopy(stagedMain);
    return fail(err);
  }
  try {
    unlinkSync(legacyPath);
    return { ok: true, copied: true };
  } catch (err) {
    discardStagedCopy(stagedMain);
    return fail(err);
  }
}

/**
 * 本次备份落入的时间戳目录（同一时刻已有一份旧库备份时加序号，不覆盖）
 */
function allocateBackupDir(home, nowMs) {
  const root = getTiangongBackupsDir(home);
  const stamp = stampOf(nowMs);
  for (let i = 1; i <= 100; i += 1) {
    const dir = join(root, i === 1 ? stamp : `${stamp}-${i}`, 'plugin-data', 'db');
    if (!existsSync(join(dir, 'evolution.db'))) return dir;
  }
  return join(root, `${stamp}-${process.pid}`, 'plugin-data', 'db');
}

/**
 * 暂存里的旧库清洗、整理后落入时间戳备份目录，并在迁移标记里补记备份位置。返回归位结果
 * - 备份只保留清洗后的副本：逐单元格清洗，并且不论改写了多少单元格都整理检索段、VACUUM、截断 WAL 后改回单文件
 *   （凭据原文只剩在已删除行的空闲页里时同样清掉）
 * - 落入失败时暂存件留在原处，下一轮收尾
 */
function commitStagedBackup(ctx) {
  const { nowMs, home, stagingDir, markerPath } = ctx;
  const stagedMain = join(stagingDir, 'evolution.db');
  let redaction;
  try {
    const res = redactDatabaseFile(stagedMain);
    redaction = { ok: res.ok !== false, redacted: Number(res.redacted || 0), vacuumed: Boolean(res.vacuumed), ...(res.error ? { error: res.error } : {}) };
  } catch (err) {
    redaction = { ok: false, redacted: 0, vacuumed: false, error: String(err?.message || err) };
  }
  if (!redaction.ok || !redaction.vacuumed) {
    // 源库可能已移走，暂存件是唯一副本。保留原位重试，不能发布不完整备份。
    return { state: 'failed', error: 'backup_redaction_failed', redaction };
  }
  const backupDir = allocateBackupDir(home, nowMs);
  const files = [];
  try {
    requirePlainPath(backupDir, { directory: true, optional: true });
    mkdirSync(backupDir, { recursive: true });
    requirePlainPath(backupDir, { directory: true });
    checkDatabasePaths(stagedMain);
    // 附属文件先落、主库最后落：主库在时间戳目录里即表示这份备份完整
    const names = safeReaddir(stagingDir)
      .filter((n) => n.startsWith('evolution.db') && !n.endsWith('.copying'))
      .sort((a, b) => Number(a === 'evolution.db') - Number(b === 'evolution.db'));
    for (const name of names) {
      requirePlainPath(join(stagingDir, name));
      if (lstatSync(join(backupDir, name), { throwIfNoEntry: false })) throw new Error('备份目标已占用');
      renameSync(join(stagingDir, name), join(backupDir, name));
      files.push(name);
    }
  } catch (err) {
    return { state: 'busy', error: String(err?.code || err?.message || err), backupDir };
  }
  removeEmptyDir(stagingDir);
  updateMarker(markerPath, {
    backedUpAt: new Date(nowMs).toISOString(),
    backedUpTo: backupDir,
    backedUpFiles: files,
    backupRedacted: redaction.ok && redaction.vacuumed
  });
  return { state: 'moved', files, backupDir, redaction };
}

/**
 * 收尾上一轮留在暂存目录里的旧库（中途退出，或复制件删不掉）：
 * - 复制到一半的临时件直接删掉
 * - 源旧库还在且身份记号相同：暂存的是没删成源文件的复制件，丢弃（删不掉时确保已清洗，返回 busy）
 * - 否则暂存的是旧库唯一的副本（已删源、还没落入备份；旧位置若又有库，是旧版进程之后重建的）：清洗后落入备份
 * 返回 { state: none | discarded | committed | busy, result?, error? }
 */
function recoverStagedLegacy(ctx) {
  const { legacyPath, stagingDir } = ctx;
  if (!existsSync(stagingDir)) return { state: 'none' };
  for (const name of safeReaddir(stagingDir)) {
    if (name.endsWith('.copying')) safeUnlink(join(stagingDir, name));
  }
  const stagedMain = join(stagingDir, 'evolution.db');
  if (!existsSync(stagedMain)) {
    // 非空日志可能仍含尚未恢复的数据，保留原件。
    if (['-wal', '-journal'].some((suffix) => lstatSync(stagedMain + suffix, { throwIfNoEntry: false })?.size > 0)) {
      return { state: 'busy', error: 'orphan_journal' };
    }
    for (const name of safeReaddir(stagingDir)) safeUnlink(join(stagingDir, name));
    removeEmptyDir(stagingDir);
    return { state: 'none' };
  }
  if (existsSync(legacyPath)) {
    const stagedId = readLegacyDbId(stagedMain);
    const legacyId = readLegacyDbId(legacyPath);
    if (stagedId === null || legacyId === null) return { state: 'busy', error: 'staged_identity_unreadable' };
    if (stagedId && stagedId === legacyId) {
      if (!discardStagedCopy(stagedMain)) return { state: 'busy', error: 'staged_copy_locked' };
      removeEmptyDir(stagingDir);
      return { state: 'discarded' };
    }
  }
  return { state: 'committed', result: commitStagedBackup(ctx) };
}

function backupLegacyEvolutionDbLocked(ctx) {
  const recovered = recoverStagedLegacy(ctx);
  if (recovered.state === 'busy') return { state: 'busy', error: recovered.error };
  if (recovered.state === 'committed' && recovered.result.state !== 'moved') return recovered.result;
  const result = processLegacyDbLocked(ctx);
  if (recovered.state !== 'committed') return result;
  // 上一轮留下的旧库本轮已落入备份：旧位置没有要处理的库时以它为本次结果，否则附在结果里
  const prior = recovered.result;
  if (result.state === 'nothing') return prior;
  return { ...result, recoveredBackup: { state: prior.state, backupDir: prior.backupDir || '', files: prior.files || [] } };
}

function processLegacyDbLocked(ctx) {
  const { dataDir, nowMs, legacyPath, homePath, stagingDir, markerPath } = ctx;
  let present = DB_SIDE_SUFFIXES.filter((suf) => existsSync(`${legacyPath}${suf}`));
  if (present.length === 0) return { state: 'nothing' };
  // 旧库被 0.22.x 的 CLI 独占写入时不碰它（补写标记、写身份记号都在这之后）
  if (present.includes('') && legacyExclusiveLockActive(legacyPath)) return { state: 'locked' };
  let marker = readLegacyMigrationMarker({ dataDir });
  if (!marker) {
    if (!present.includes('')) return { state: 'not_migrated' };
    const repaired = repairLegacyMigrationMarkerLocked({ dataDir }, { now: nowMs });
    if (repaired.state === 'busy') return { state: 'busy', error: repaired.error || 'repair_marker_busy' };
    if (repaired.state !== 'repaired') return { state: 'not_migrated' };
    marker = readLegacyMigrationMarker({ dataDir }) || {};
  }
  const location = resolveEvolutionDbLocation({ dataDir }, { migrate: false, now: nowMs });
  if (location.state !== 'home' || !existsSync(homePath) || !quickCheckOk(homePath)) return { state: 'unverified' };
  if (!homeDbIsMigratedCopy(homePath, marker)) return { state: 'unverified', reason: 'home_db_not_migrated_copy' };
  if (!present.includes('')) {
    // 只要日志仍可能有未并入内容，就不能把它当作已完成归位的空残留。
    if (present.some((suf) => suf !== '-shm' && lstatSync(legacyPath + suf).size > 0)) {
      return { state: 'unverified', reason: 'orphan_journal' };
    }
    const removed = present.filter((suf) => safeUnlink(legacyPath + suf)).map((suf) => 'evolution.db' + suf);
    return { state: removed.length === present.length ? 'nothing' : 'busy', removedLeftovers: removed };
  }
  // 旧库身份：迁移时写下的记号与标记一致才是迁移时那个库；没有记号的（旧库移走后旧版进程重建的）现在写一个，用来记它的并入水位
  const ident = ensureLegacyDbId(legacyPath);
  if (!ident.ok) return { state: 'busy', error: ident.error || 'legacy_db_id_unavailable' };
  const sameDb = Boolean(marker.legacyDbId) && ident.id === marker.legacyDbId;
  const ckpt = checkpointLegacyDb(legacyPath);
  if (!ckpt.ok) return { state: 'busy', error: ckpt.error || 'wal_checkpoint_busy' };
  // 线索：只并入水位之后的（diverged 期间每轮重试也不会把新库已清理的线索插回），水位随并入推进
  const watermark = signalWatermarkOf(marker, ident.id, sameDb);
  const merged = mergeLegacySignals(legacyPath, dataDir, { afterId: watermark });
  if (!merged.ok) return { state: 'busy', error: merged.error || 'merge_signals_failed' };
  if (merged.maxId !== watermark || marker.signalWatermark?.legacyDbId !== ident.id) {
    marker = updateMarker(markerPath, { signalWatermark: { legacyDbId: ident.id, id: merged.maxId } }) || marker;
  }
  // 线索之外的表：迁移时那个库数迁移后新增的行；重建的库任何行都算新增。有新增时不归位，记 diverged 由面板提示人工处理
  const fresh = newLegacyRows(legacyPath, sameDb ? marker : null);
  if (!fresh.ok) return { state: 'busy', error: fresh.error || 'legacy_rows_unreadable' };
  const tables = Object.keys(fresh.rows).sort();
  if (tables.length > 0) {
    return {
      state: 'diverged',
      reason: sameDb ? 'written_after_migration' : 'legacy_recreated',
      tables,
      rows: fresh.rows,
      legacyPath,
      mergedSignals: merged.inserted
    };
  }
  present = DB_SIDE_SUFFIXES.filter((suf) => existsSync(`${legacyPath}${suf}`));
  try {
    mkdirSync(stagingDir, { recursive: true });
  } catch (err) {
    return { state: 'failed', error: String(err?.message || err) };
  }
  const stagedMain = join(stagingDir, 'evolution.db');
  const staged = stageLegacyMain(legacyPath, stagedMain);
  if (!staged.ok) {
    removeEmptyDir(stagingDir);
    return { state: staged.busy ? 'busy' : 'failed', error: staged.error };
  }
  for (const suf of present.filter((x) => x)) {
    // 合并后的 -wal / -shm 是空残留：跟主库一起进暂存，移不走就删
    try {
      renameSync(`${legacyPath}${suf}`, `${stagedMain}${suf}`);
    } catch {
      safeUnlink(`${legacyPath}${suf}`);
    }
  }
  return { ...commitStagedBackup(ctx), mergedSignals: merged.inserted };
}

/**
 * 旧 evolution.db 移入备份：返回 { state, files?, backupDir?, redaction?, error?, reason?, tables?, rows? }
 * state：moved | nothing（没有旧库）| not_migrated（还没迁移、仍在用旧库）| unverified（新库缺失、完整性检查未通过，
 *        或新库不是迁移得到的库）| diverged（旧库里有迁移后新增的线索之外的内容）| locked（旧库被 CLI 独占）|
 *        busy（文件被占用或迁移锁被占用，稍后重试）| failed
 * - 在迁移锁内进行（与迁移、补写标记以及另一个进程的归位互斥）
 * - 标记缺失但新库已在位时先补写标记（改名就位后标记写入失败的情形），补写不核对线索表（线索按 uid 并入），不会卡在 not_migrated
 * - diverged 的 reason：written_after_migration（迁移时那个库在迁移后又被写入）| legacy_recreated（旧库移走后旧版进程重建的库）
 */
export function backupLegacyEvolutionDb({ dataDir, now } = {}) {
  const nowMs = nowOf(now);
  const legacyPath = getLegacyEvolutionDbPath({ dataDir });
  const homePath = getHomeEvolutionDbPath({ dataDir });
  if (legacyPath === homePath) return { state: 'nothing' };
  const home = resolveTiangongHomeForData(dataDir);
  const stagingDir = join(getTiangongBackupsDir(home), LEGACY_DB_STAGING_DIRNAME);
  if (!DB_SIDE_SUFFIXES.some((suf) => existsSync(`${legacyPath}${suf}`)) && !existsSync(stagingDir)) return { state: 'nothing' };
  const ctx = { dataDir, nowMs, legacyPath, homePath, home, stagingDir, markerPath: getLegacyMigrationMarkerPath({ dataDir }) };
  if (!stagingDirUsable(stagingDir, legacyPath, homePath)) {
    // 暂存目录被换成了链接或文件：不跟随、不动它，留给人工处理
    return { state: 'failed', error: 'staging_dir_not_plain', stagingDir };
  }
  try {
    return withEvolutionDbMigrationLock({ dataDir }, () => {
      try {
        return backupLegacyEvolutionDbLocked(ctx);
      } catch (err) {
        return { state: 'failed', error: String(err?.message || err) };
      }
    }, { timeoutMs: RELOCATION_LOCK_TIMEOUT_MS });
  } catch (err) {
    // 取不到迁移锁（迁移或另一个进程的归位正在进行）：本次跳过，下次重试
    return { state: 'busy', error: String(err?.message || err) };
  }
}

/**
 * 插件数据目录里是否还有待归位的旧库（含暂存件）或旧技能草案（Sidecar 归位完成后每 10 分钟据此复查：
 * 更新时没停的旧版进程可能在旧位置重建旧库）
 */
export function hasLegacyDataToRelocate({ dataDir } = {}) {
  try {
    const legacyPath = getLegacyEvolutionDbPath({ dataDir });
    if (legacyPath === getHomeEvolutionDbPath({ dataDir })) return false;
    if (DB_SIDE_SUFFIXES.some((suf) => existsSync(`${legacyPath}${suf}`))) return true;
    if (existsSync(join(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), LEGACY_DB_STAGING_DIRNAME))) return true;
    return existsSync(join(resolvePluginDataDir({ dataDir }), LEGACY_SKILL_DRAFTS_DIRNAME));
  } catch {
    return false;
  }
}

/**
 * 旧桥接增量状态：仓库共享经验的水位转写为 repo-memory-sync.json，其余条目（旧版 Claude 桥接、审查清单）丢弃；转写后删除
 * bridge-state.json。返回 { converted, removed }
 * - 0.22.3 的键是仓库共享记忆镜像 .claude/tiangong-memory.json 的真实路径（仓库迁移只改名成 .tiangong/memory.json，
 *   修改时间与大小不变，可直接沿用）；W1 开发期还写过 .tiangong/memory.json 键，同样识别（两者都有时取后者）
 * - 转写的水位带「核对索引」标记：同步第一次见到它时只补库里缺的条目，不改写已有条目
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
    const entries = Object.entries(state).filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v));
    const keyOf = (k) => String(k).replace(/\\/g, '/');
    const entry = entries.find(([k]) => REPO_MEMORY_KEY_RE.test(keyOf(k))) || entries.find(([k]) => LEGACY_REPO_MEMORY_KEY_RE.test(keyOf(k)));
    try {
      const target = getRepoMemorySyncStatePath(ent.name, dataDir);
      if (entry && !existsSync(target)) {
        const v = entry[1];
        if (Number.isFinite(Number(v.mtimeMs)) && Number.isFinite(Number(v.size)) && typeof v.hash === 'string' && v.hash) {
          atomicWriteFileSync(target, `${JSON.stringify({ mtimeMs: Number(v.mtimeMs), size: Number(v.size), hash: v.hash, verifyIndex: true }, null, 2)}\n`);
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
  const pending = ['busy', 'locked', 'failed', 'unverified', 'not_migrated', 'diverged'].includes(dbState) ||
    Number(report.skillDrafts?.failed || 0) > 0 ||
    existsSync(draftsDir);
  const changed = dbState === 'moved' ||
    Number(report.skillDrafts?.migrated || 0) + Number(report.skillDrafts?.skipped || 0) > 0 ||
    Number(report.bridgeStates?.removed || 0) > 0 ||
    Number(report.reviewTickets?.moved || 0) > 0;
  const home = resolveTiangongHomeForData(dataDir);
  if (changed) {
    // 有实际归位动作：写入本次结果（旧位置已没有旧库时保留此前已移入备份的旧库记录）
    const prev = readMigrationStatus(home).relocation;
    const merged = { ...report, status: pending ? 'pending' : 'done' };
    if (dbState === 'nothing' && prev?.evolutionDb?.state === 'moved') merged.evolutionDb = prev.evolutionDb;
    if (!report.skillDrafts && prev?.skillDrafts) merged.skillDrafts = prev.skillDrafts;
    setMigrationSection('relocation', merged, home);
  } else if (pending) {
    // 仍待归位且原因未变时不重复写盘
    const prev = readMigrationStatus(home).relocation;
    if (prev?.status !== 'pending' || prev?.evolutionDb?.state !== dbState || JSON.stringify(prev?.evolutionDb?.rows || null) !== JSON.stringify(report.evolutionDb?.rows || null)) {
      setMigrationSection('relocation', { ...report, status: 'pending' }, home);
    }
  }
  return { ok: dbState !== 'failed', done: !pending, report };
}
