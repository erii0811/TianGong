/**
 * 天工（TianGong）数据归位（§2.2「各宿主插件数据目录只保留本宿主的运行状态」，W1 验收②）
 * - 旧 evolution.db：迁移已校验（迁移标记存在）、新库在天工目录且完整性检查通过、新库就是从旧库迁出的库时，连同 -wal / -shm / -journal
 *   移到 <天工目录>/backups/<时间>/plugin-data/db/，插件数据目录只留迁移标记 evolution.db.migrated.json（补记备份位置）
 *   - 旧库身份：迁移时在旧库 schema_meta 写下身份记号、标记里记下它；旧位置的库没有这个记号（旧库移走后旧版进程重建的库）时，
 *     线索之外的任何行都按迁移后新增处理
 *   - 线索按水位并入：只并入标记记下的并入水位之后的线索（新库按保留期清理掉的线索不会被插回），水位随并入推进
 *   - 线索之外的表有迁移后新增时不归位，记 diverged 由面板提示人工处理
 *   - 先在旧目录改名认领，复核末次提交与日志，再移入 <天工目录>/backups/.relocating/。跨卷只复制认领件并校验内容；
 *     一律清洗并整理（secure_delete、VACUUM、截断 WAL）后才落入时间戳目录；中途退出留下的暂存件下一轮收尾，不丢不重、不累积
 * - 旧版批准的技能草案 evolution-drafts/：迁进技能库，原目录移到 <天工目录>/backups/<时间>/plugin-data/evolution-drafts/
 * - 旧桥接增量状态 projects/<哈希>/bridge-state.json：仓库共享经验的水位转写为 repo-memory-sync.json 后删除
 * - 旧审阅票据目录 evolve-review/：票据记录 evolution.db 线索编号，移到 <天工目录>/state/evolve-review/
 * - 幂等、Fail-Open：文件被占用（如旧版进程仍打开旧库）时本次跳过，下次维护重试；结果写入迁移状态 relocation 一节
 */

import { isDeepStrictEqual } from 'node:util';
import {
  constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, rmdirSync, unlinkSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteFileSync, isPidAlive, withFileLockSync } from './atomic-fs.mjs';
import { parseCheckedJson } from './checked-json.mjs';
import {
  ensureLegacyDbId, LEGACY_DB_CLAIM_NAME as CLAIM_NAME,
  getHomeEvolutionDbPath,
  getLegacyEvolutionDbPath,
  getLegacyMigrationMarkerPath,
  listUserTables,
  readDbFileSequences,
  readDbMigratedFrom,
  readLegacyDbId,
  readTableSequences,
  repairLegacyMigrationMarkerLocked,
  resolveEvolutionDbLocation,
  sequencesCover,
  withEvolutionDbMigrationLock
} from './evolution-db-location.mjs';
import { importLegacySignalsInTx, withEvolutionWriteTransaction } from './evolution-store.mjs';
import { getReviewTicketDir, LEGACY_REVIEW_TICKET_DIR } from './evolution-scan.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import {
  businessDigests, checkedMarker, dbDigest, LEGACY_DB_STAGING_DIRNAME, stagedContentDigest, writeMarker
} from './legacy-db-guard.mjs';
import { readMigrationStatus, setMigrationSection } from './migration-status.mjs';
import { getRepoMemorySyncStatePath } from './repo-memory-sync.mjs';
import { checkDatabasePaths, redactDatabaseFile, requirePlainPath, scanDatabaseFile, scanFileBytes } from './secret-scan.mjs';
import { migrateLegacySkillDrafts } from './skill-library.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData, unsafeMemoryPath } from './tiangong-home.mjs';

export const LEGACY_SKILL_DRAFTS_DIRNAME = 'evolution-drafts';
export const LEGACY_BRIDGE_STATE_FILENAME = 'bridge-state.json';
// 旧库备份的暂存目录（<天工目录>/backups/ 下）：旧库先进这里，清洗整理后才落入时间戳目录
export { LEGACY_DB_STAGING_DIRNAME };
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

function updateMarker(markerPath, fields) {
  try {
    const previous = checkedMarker(markerPath);
    const next = { ...previous.value, ...fields };
    writeMarker(markerPath, next, previous);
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
function stagingDirUsable({ stagingDir, legacyPath, claimPath, homePath, markerPath }) {
  try {
    requirePlainPath(stagingDir, { directory: true, optional: true });
    requirePlainPath(markerPath, { optional: true });
    requirePlainPath(join(stagingDir, 'evolution.db.copying'), { optional: true });
    for (const file of [legacyPath, claimPath, homePath, join(stagingDir, 'evolution.db')]) {
      for (const suffix of DB_SIDE_SUFFIXES) requirePlainPath(file + suffix, { optional: true });
    }
    return true;
  } catch {
    return false;
  }
}

function legacyExclusiveLockActive(legacyDbPath) {
  requirePlainPath(legacyDbPath + '.exclusive', { optional: true });
  const parsed = readJsonSafe(`${legacyDbPath}.exclusive`);
  if (!parsed) return false;
  const pid = Number(parsed.pid);
  return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) && !(Number(parsed.ts) > 0 && Date.now() - Number(parsed.ts) > 10 * 60 * 1000);
}

function quickCheckOk(dbPath) {
  let db = null;
  try {
    checkDatabasePaths(dbPath);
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
function checkpointLegacyDb(legacyPath, detached = false) {
  let db = null;
  try {
    checkDatabasePaths(legacyPath);
    db = new DatabaseSync(legacyPath);
    db.exec('PRAGMA busy_timeout = 2000;');
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (Number(row?.busy ?? 0) !== 0) return { ok: false };
    // 认领后须能取得独占锁并退回单文件模式。旧连接尚未退出时，留待下一轮。
    if (detached && db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') return { ok: false };
    return { ok: true };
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
    if (!isDeepStrictEqual(from.digests, marker.digests) || !isDeepStrictEqual(from.sequences, marker.sequences) ||
        !isDeepStrictEqual(from.counts, marker.counts)) return false;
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
function mergeLegacySignals(legacyPath, dataDir, { sourceId, baseline, watermark }) {
  let db = null;
  try {
    checkDatabasePaths(legacyPath);
    db = new DatabaseSync(legacyPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000; BEGIN');
    const upper = Number(readTableSequences(db).friction_signals || 0);
    if (watermark > upper || baseline > upper) {
      return { ok: false, error: 'signal_watermark_unverified' };
    }
    if (upper === baseline) return { ok: true, inserted: 0, maxId: baseline };
    const select = db.prepare(`
      SELECT id, uid, ts, workspace_hash, conversation_id, signal_type, target, fingerprint, payload_json, processed
      FROM friction_signals WHERE id > ? ORDER BY id ASC
    `);
    // 外部标记可能来自恢复之前的较新版本，只用于校验范围，不能决定跳过哪些行。
    const { value } = withEvolutionWriteTransaction(active => importLegacySignalsInTx(active, {
      sourceId, baseline, upper, readAfter: id => select.all(id)
    }), { dataDir, skipIfLocked: false });
    return { ok: true, ...value };
  } catch (err) {
    return { ok: false, inserted: 0, error: String(err?.code || 'legacy_signal_merge_failed') };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 旧库里线索之外的表的迁移后新增行数：baseline 为迁移标记（旧库就是迁移时那个库）时只数自增编号大于迁移时序号的行；
 * baseline 为空（旧版进程重建的库，或认不出来历的库）时任何行都算新增。另列原业务行内容变化的表 changedTables。
 */
function newLegacyRows(legacyPath, baseline) {
  let db = null;
  try {
    checkDatabasePaths(legacyPath);
    db = new DatabaseSync(legacyPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000; BEGIN');
    const seqs = baseline?.sequences && typeof baseline.sequences === 'object' ? baseline.sequences : null;
    const counts = baseline?.counts && typeof baseline.counts === 'object' ? baseline.counts : null;
    const rows = {};
    const tables = listUserTables(db);
    // 旧版迁移记录没有摘要时，无法以新库当前内容回推当时状态。已有业务行保留待核对。
    const digests = baseline?.digests;
    const actual = digests ? businessDigests(db, tables, seqs) : {};
    const changedTables = digests
      ? Object.keys(digests).filter(table => counts[table] > 0 && actual[table] !== digests[table]).sort()
      : Object.keys(counts || {}).filter(table => table !== 'schema_meta' && counts[table] > 0).sort();
    for (const table of tables) {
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
    return { ok: true, rows, changedTables };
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

function hasDataJournal(path) {
  return ['-wal', '-journal'].some((suffix) => requirePlainPath(path + suffix, { optional: true })?.size > 0);
}

function familyPresent(path) {
  return DB_SIDE_SUFFIXES.some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }));
}

export function hasLegacyDbClaim(dataDir) {
  return familyPresent(join(dirname(getLegacyEvolutionDbPath({ dataDir })), CLAIM_NAME));
}

/**
 * 分歧或原位置仍有未完成的日志时，尽量归还原路径。硬链接只在目标不存在时创建，绝不覆盖旧版刚重建的库。
 * 无法归还时始终保留认领件，并让面板指向实际原件。
 */
function returnClaim({ claimPath, legacyPath }) {
  try {
    checkDatabasePaths(claimPath);
    if (hasDataJournal(claimPath)) return claimPath;
    linkSync(claimPath, legacyPath);
    unlinkSync(claimPath);
    return legacyPath;
  } catch {
    return claimPath;
  }
}

// 归还原件时可能中断在 link 与 unlink 之间。仅在两个固定路径就是该文件的全部链接时完成这一步。
function finishClaimReturn({ claimPath, legacyPath }) {
  if (!requirePlainPath(dirname(legacyPath), { directory: true, optional: true })) return;
  const claim = lstatSync(claimPath, { bigint: true, throwIfNoEntry: false });
  if (!claim?.isFile() || claim.nlink !== 2n || !claim.ino) return;
  const old = lstatSync(legacyPath, { bigint: true, throwIfNoEntry: false });
  if (old?.isFile() && old.nlink === 2n && old.ino === claim.ino && old.dev === claim.dev && !hasDataJournal(claimPath)) {
    unlinkSync(claimPath);
  }
}

/**
 * 只允许从已在旧目录改名认领、合并过 WAL 的库转存。跨卷复制期间持有 SQLite 写锁。
 * 旧版此刻在原路径的新提交属于另一个库，归位流程不会按原路径删源。
 */
function stageLegacyMain(claimPath, stagedMain, markerPath) {
  const fail = (err) => {
    const code = String(err?.code || '');
    return { ok: false, busy: BUSY_CODES.has(code) || code === 'ERR_SQLITE_ERROR', error: code || 'backup_copy_failed' };
  };
  try {
    checkDatabasePaths(claimPath);
    if (familyPresent(stagedMain) || hasDataJournal(claimPath)) return { ok: false, busy: true, error: 'journal_pending' };
    renameSync(claimPath, stagedMain);
    return { ok: true };
  } catch (err) {
    if (err?.code !== 'EXDEV') return fail(err);
  }
  const copying = stagedMain + '.copying';
  let created = false;
  let staged = false;
  try {
    checkDatabasePaths(claimPath);
    const db = new DatabaseSync(claimPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      const digest = dbDigest(claimPath);
      copyFileSync(claimPath, copying, constants.COPYFILE_EXCL);
      created = true;
      if (digest !== dbDigest(copying) || digest !== dbDigest(claimPath)) throw new Error('复制内容不一致');
      if (familyPresent(stagedMain)) throw new Error('暂存槽位已被占用');
      renameSync(copying, stagedMain);
      staged = true;
      if (!quickCheckOk(stagedMain)) throw new Error('复制件无法通过完整性校验');
    } finally {
      db.close();
    }
    if (hasDataJournal(claimPath)) throw new Error('认领库仍有未合并的日志');
    unlinkSync(claimPath);
    return { ok: true, copied: true };
  } catch (err) {
    if (staged && !discardStagedCopy(stagedMain)) {
      // 源与复制件都删不掉时，退回临时名。清洗过的重复件和原件哈希会不同，不可误认作另一份唯一副本发布。
      if (existsSync(stagedMain) && !existsSync(copying)) {
        // 清洗过的重复件与认领库的摘要不同。持锁记下本次两份实物，下轮只回收这对文件。
        const copyProof = { source: dbDigest(claimPath), copy: dbDigest(stagedMain) };
        if (updateMarker(markerPath, { copyProof })) renameSync(stagedMain, copying);
      }
    } else if (!staged && created) {
      discardStagedCopy(copying);
    }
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

function matchesStagedContent(path, digest) {
  let db;
  try {
    checkDatabasePaths(path);
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('BEGIN');
    return stagedContentDigest(db, listUserTables(db)) === digest;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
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
  let contentDigest;
  let markerBusy = false;
  try {
    const res = redactDatabaseFile(stagedMain, { beforeCommit(db) {
      // 清洗改变业务行，须在 SQLite 提交前留下可核验的结果。标记被占用时回滚整个清洗事务。
      // 若登记后事务未提交，原库仍与迁移快照一致。不能仅凭存在登记就跳过内容比对。
      contentDigest = stagedContentDigest(db, listUserTables(db));
      if (!updateMarker(markerPath, { stagedContentDigest: contentDigest, stagedDigest: undefined })) {
        markerBusy = true;
        throw new Error('暂存库清洗摘要无法登记');
      }
    } });
    if (markerBusy) return { state: 'busy', error: 'backup_marker_unavailable' };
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
    const stagedDigest = dbDigest(stagedMain);
    if (!matchesStagedContent(stagedMain, contentDigest)) return { state: 'busy', error: 'staged_content_changed' };
    // 真正发布前还需登记整理后的单文件摘要，兼容前期只登记文件摘要的暂存件。
    if (!updateMarker(markerPath, { stagedDigest })) {
      return { state: 'busy', error: 'backup_marker_unavailable' };
    }
    requirePlainPath(backupDir, { directory: true, optional: true });
    mkdirSync(backupDir, { recursive: true });
    requirePlainPath(backupDir, { directory: true });
    checkDatabasePaths(stagedMain);
    if (hasDataJournal(stagedMain) || stagedDigest !== dbDigest(stagedMain)) {
      return { state: 'busy', error: 'staged_content_changed' };
    }
    // 附属文件先落、主库最后落：主库在时间戳目录里即表示这份备份完整
    const names = readdirSync(stagingDir)
      .filter((n) => DB_SIDE_SUFFIXES.some(s => n === 'evolution.db' + s))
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
  const saved = updateMarker(markerPath, {
    backedUpAt: new Date(nowMs).toISOString(),
    backedUpTo: backupDir,
    backedUpFiles: files,
    backupRedacted: redaction.ok && redaction.vacuumed,
    stagedDigest: undefined,
    stagedContentDigest: undefined,
    copyProof: undefined
  });
  if (!saved) {
    // 原件已经清洗。标记发布失败时尽量退回暂存区，保持待办，不覆盖新出现的文件。
    try {
      for (const name of files.toReversed()) {
        const from = join(backupDir, name);
        const to = join(stagingDir, name);
        requirePlainPath(from);
        if (requirePlainPath(to, { optional: true })) throw new Error('暂存位置已被占用');
        renameSync(from, to);
      }
      return { state: 'busy', error: 'backup_marker_failed' };
    } catch {
      return { state: 'failed', error: 'backup_marker_failed', backupDir, files };
    }
  }
  removeEmptyDir(stagingDir);
  return { state: 'moved', files, backupDir, redaction };
}

// 摘要只证明备份内容没变，不能证明当前活动库仍有这些记录。包括已清洗的中断暂存件在内，
// 发布前都要按活动库内的接收进度补齐线索。
function reconcileLegacySignals(ctx, path, marker, sourceId) {
  if (!sourceId) return { ok: false, error: 'legacy_db_id_unavailable' };
  const sameDb = marker.legacyDbId === sourceId;
  const watermark = signalWatermarkOf(marker, sourceId, sameDb);
  const baseline = sameDb ? Number(marker.sequences?.friction_signals || 0) : 0;
  const merged = mergeLegacySignals(path, ctx.dataDir, { sourceId, baseline, watermark });
  if (!merged.ok) return merged;
  if (merged.maxId !== watermark || marker.signalWatermark?.legacyDbId !== sourceId) {
    const saved = updateMarker(ctx.markerPath, { signalWatermark: { legacyDbId: sourceId, id: merged.maxId } });
    if (!saved) return { ok: false, error: 'signal_watermark_failed' };
  }
  return merged;
}

/**
 * 未认领、已认领和上次崩溃留下的暂存库均走相同核验。认领前的检查只是为了让已知分歧的旧库一直留在原位，
 * 最终结论以脱离旧路径后的实物为准，不能复用第一次检查时看到的行数。
 */
function inspectLegacyDb(ctx, path) {
  const { dataDir, nowMs, legacyPath, homePath, markerPath } = ctx;
  checkDatabasePaths(path);
  let marker = checkedMarker(markerPath)?.value;
  if (!marker && path === legacyPath) {
    const repaired = repairLegacyMigrationMarkerLocked({ dataDir }, { now: nowMs });
    if (repaired.state === 'busy') return { state: 'busy', error: repaired.error || 'repair_marker_busy' };
    if (repaired.state === 'repaired') marker = checkedMarker(markerPath)?.value;
  }
  if (!marker) return { state: 'not_migrated' };
  const location = resolveEvolutionDbLocation({ dataDir }, { migrate: false, now: nowMs });
  if (location.state !== 'home' || !existsSync(homePath) || !quickCheckOk(homePath)) return { state: 'unverified' };
  if (!homeDbIsMigratedCopy(homePath, marker)) return { state: 'unverified', reason: 'home_db_not_migrated_copy' };
  const ident = ensureLegacyDbId(path);
  if (!ident.ok) return { state: 'busy', error: ident.error || 'legacy_db_id_unavailable' };
  const sameDb = Boolean(marker.legacyDbId) && ident.id === marker.legacyDbId;
  const ckpt = checkpointLegacyDb(path, path !== legacyPath);
  if (!ckpt.ok) return { state: 'busy', error: ckpt.error || 'wal_checkpoint_busy' };
  const merged = reconcileLegacySignals(ctx, path, marker, ident.id);
  if (!merged.ok) return { state: 'busy', error: merged.error || 'merge_signals_failed' };
  const fresh = newLegacyRows(path, sameDb ? marker : null);
  if (!fresh.ok) return { state: 'busy', error: fresh.error || 'legacy_rows_unreadable' };
  const tables = [...new Set([...Object.keys(fresh.rows), ...fresh.changedTables])].sort();
  if (tables.length > 0) {
    return {
      state: 'diverged',
      reason: sameDb ? 'written_after_migration' : 'legacy_recreated',
      tables,
      rows: fresh.rows,
      ...(fresh.changedTables.length ? { changedTables: fresh.changedTables } : {}),
      legacyPath: path,
      mergedSignals: merged.inserted
    };
  }
  return { state: 'ready', mergedSignals: merged.inserted };
}

/** 上轮可能中断在改名、跨卷复制或清洗之前。身份相同不能证明两个库仍然相同。 */
function recoverStagedLegacy(ctx) {
  const { stagingDir, legacyPath, claimPath } = ctx;
  if (!existsSync(stagingDir)) return null;
  const stagedMain = join(stagingDir, 'evolution.db');
  const copying = stagedMain + '.copying';
  if (existsSync(copying)) {
    if (!existsSync(claimPath) || hasDataJournal(claimPath) || hasDataJournal(copying)) {
      return { state: 'busy', error: 'orphan_copy' };
    }
    const proof = checkedMarker(ctx.markerPath)?.value.copyProof;
    const source = dbDigest(claimPath);
    const copy = dbDigest(copying);
    if (copy !== source && !(proof?.source === source && proof.copy === copy)) {
      return { state: 'busy', error: 'staged_copy_unverified' };
    }
    if (!safeUnlink(copying)) return { state: 'busy', error: 'staged_copy_locked' };
  }
  if (!existsSync(stagedMain)) {
    if (familyPresent(stagedMain)) return { state: 'busy', error: 'orphan_journal' };
    return null;
  }
  if (!existsSync(legacyPath) && hasDataJournal(legacyPath)) return { state: 'busy', error: 'orphan_journal' };
  const marker = checkedMarker(ctx.markerPath)?.value;
  if (marker && !hasDataJournal(stagedMain) &&
      ((marker.stagedDigest && marker.stagedDigest === dbDigest(stagedMain)) ||
       (marker.stagedContentDigest && matchesStagedContent(stagedMain, marker.stagedContentDigest))) &&
      quickCheckOk(ctx.homePath) && homeDbIsMigratedCopy(ctx.homePath, marker)) {
    const merged = reconcileLegacySignals(ctx, stagedMain, marker, readLegacyDbId(stagedMain));
    if (!merged.ok) return { state: 'busy', error: merged.error };
    return { ...commitStagedBackup(ctx), mergedSignals: merged.inserted };
  }
  const source = existsSync(claimPath) ? claimPath : legacyPath;
  if (existsSync(source) && !hasDataJournal(source) && !hasDataJournal(stagedMain) &&
      readLegacyDbId(stagedMain) && dbDigest(source) === dbDigest(stagedMain)) {
    if (!discardStagedCopy(stagedMain)) return { state: 'busy', error: 'staged_copy_locked' };
    return null;
  }
  const checked = inspectLegacyDb(ctx, stagedMain);
  if (checked.state !== 'ready') return checked;
  return { ...commitStagedBackup(ctx), mergedSignals: checked.mergedSignals };
}

function processLegacyDbLocked(ctx) {
  const { legacyPath, claimPath, stagingDir } = ctx;
  let mergedSignals = 0;
  if (familyPresent(claimPath) && !existsSync(claimPath)) return { state: 'busy', error: 'orphan_claim_journal' };
  if (!existsSync(claimPath)) {
    if (!existsSync(legacyPath)) {
      if (hasDataJournal(legacyPath)) return { state: 'unverified', reason: 'orphan_journal' };
      const sides = DB_SIDE_SUFFIXES.filter((s) => s && existsSync(legacyPath + s));
      for (const suffix of sides) {
        if (existsSync(legacyPath) || hasDataJournal(legacyPath) || !safeUnlink(legacyPath + suffix)) return { state: 'busy' };
      }
      removeEmptyDir(stagingDir);
      return { state: 'nothing' };
    }
    if (legacyExclusiveLockActive(legacyPath)) return { state: 'locked' };
    const before = inspectLegacyDb(ctx, legacyPath);
    if (before.state !== 'ready') return before;
    mergedSignals = before.mergedSignals;
    // 只读检查 WAL 库也可能留下空日志。改名前最后关闭一次可写连接，正常情况下只剩主库。
    if (!checkpointLegacyDb(legacyPath).ok || hasDataJournal(legacyPath)) return { state: 'busy', error: 'journal_pending' };
    if (legacyExclusiveLockActive(legacyPath)) return { state: 'locked' };
    mkdirSync(stagingDir, { recursive: true });
    if (!stagingDirUsable(ctx) || familyPresent(claimPath)) return { state: 'busy', error: 'claim_occupied' };
    try {
      // 始终在同目录改名，失败即停止。切勿把旧进程仍能按原名打开的文件作为复制后可删除的源。
      renameSync(legacyPath, claimPath);
    } catch (err) {
      removeEmptyDir(stagingDir);
      return { state: 'busy', error: err?.code || 'claim_failed' };
    }
  }
  if (hasDataJournal(legacyPath)) {
    // 检查之后提交、进程未正常关闭。将主库放回尚有日志的旧路径，让 SQLite 下次成套恢复。
    // 若原路径已重建，不能确定日志所属，不覆盖任一主库，也不挪动日志。
    if (!existsSync(legacyPath)) returnClaim(ctx);
    return { state: 'busy', error: 'journal_pending' };
  }
  const final = inspectLegacyDb(ctx, claimPath);
  if (final.state !== 'ready') {
    if (final.state === 'diverged') {
      final.legacyPath = returnClaim(ctx);
      final.mergedSignals += mergedSignals;
    }
    return final;
  }
  mkdirSync(stagingDir, { recursive: true });
  const stagedMain = join(stagingDir, 'evolution.db');
  const staged = stageLegacyMain(claimPath, stagedMain, ctx.markerPath);
  if (!staged.ok) return { state: staged.busy ? 'busy' : 'failed', error: staged.error };
  // 旧路径若已重建，日志也归新建库所有。只有无主库的空日志和旧共享索引才允许随备份移动。
  for (const suffix of DB_SIDE_SUFFIXES.slice(1)) {
    if (existsSync(legacyPath)) break;
    if (hasDataJournal(legacyPath)) return { state: 'busy', error: 'orphan_journal' };
    if (!requirePlainPath(legacyPath + suffix, { optional: true })) continue;
    try {
      renameSync(legacyPath + suffix, stagedMain + suffix);
    } catch {
      // 空残留留在原地，下轮复核。
    }
  }
  return { ...commitStagedBackup(ctx), mergedSignals: mergedSignals + final.mergedSignals };
}

function backupLegacyEvolutionDbLocked(ctx) {
  let prior = recoverStagedLegacy(ctx);
  if (prior && prior.state !== 'moved') return prior;
  // 认领、复制或清洗期间旧版可能重建。立即复查一次，连续重建则下轮重试，不在维护循环里无界等待。
  for (let pass = 0; pass < 2; pass++) {
    const result = processLegacyDbLocked(ctx);
    if (result.state === 'nothing') return prior || result;
    if (prior) result.recoveredBackup = { state: prior.state, backupDir: prior.backupDir || '', files: prior.files || [] };
    if (result.state !== 'moved' || (!existsSync(ctx.legacyPath) && !hasDataJournal(ctx.legacyPath))) return result;
    prior = result;
  }
  return { state: 'busy', error: 'legacy_recreated', recoveredBackup: prior };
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
  const claimPath = join(dirname(legacyPath), CLAIM_NAME);
  const ctx = { dataDir, nowMs, legacyPath, claimPath, homePath, home, stagingDir, markerPath: getLegacyMigrationMarkerPath({ dataDir }) };
  try {
    if (!familyPresent(legacyPath) && !familyPresent(claimPath) && !lstatSync(stagingDir, { throwIfNoEntry: false })) return { state: 'nothing' };
    requirePlainPath(dirname(homePath), { directory: true, optional: true });
    return withEvolutionDbMigrationLock({ dataDir }, () => {
      try {
        finishClaimReturn(ctx);
        if (!stagingDirUsable(ctx)) return { state: 'failed', error: 'staging_dir_not_plain', stagingDir };
        return backupLegacyEvolutionDbLocked(ctx);
      } catch (err) {
        return { state: 'failed', error: err?.code || 'legacy_relocation_failed' };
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
    if (familyPresent(legacyPath) || familyPresent(join(dirname(legacyPath), CLAIM_NAME))) return true;
    if (existsSync(join(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), LEGACY_DB_STAGING_DIRNAME))) return true;
    const root = resolvePluginDataDir({ dataDir });
    if (existsSync(join(root, LEGACY_SKILL_DRAFTS_DIRNAME)) ||
        lstatSync(join(root, LEGACY_REVIEW_TICKET_DIR), { throwIfNoEntry: false })) return true;
    let incomplete = false;
    return legacyProjectFiles(root, () => { incomplete = true; }).length > 0 || incomplete;
  } catch {
    return true;
  }
}

// 只接受完整、无重复键且不含凭据的 JSON 原件。快照和解析共用同一批字节。
function loadRecord(path) {
  if (unsafeMemoryPath(path)) throw new Error('敏感路径');
  const st = requirePlainPath(path);
  if (st.size > 4 * 1024 * 1024) throw new Error('文件过大');
  const bytes = readFileSync(path);
  if (bytes.length !== st.size) throw new Error('文件读取不完整');
  const value = parseCheckedJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('内容格式错误');
  return { value, bytes };
}

function verifyBytes(path, expected) {
  const st = requirePlainPath(path);
  if (st.size !== expected.length || !readFileSync(path).equals(expected)) throw new Error('原件已变化');
}

// 先发布并复核新记录，再删旧件。中断在两步之间时，重试只合并内容等价的记录。
function publishRecord(source, original, dest, value) {
  if (unsafeMemoryPath(dest)) throw new Error('敏感路径');
  const lock = dest + '.lock';
  requirePlainPath(lock, { optional: true });
  withFileLockSync(lock, () => {
    const check = () => {
      verifyBytes(source, original);
      if (requirePlainPath(dest, { optional: true })) throw new Error('目标已存在');
    };
    let saved;
    if (requirePlainPath(dest, { optional: true })) {
      const existing = loadRecord(dest);
      if (!isDeepStrictEqual(value, existing.value)) throw new Error('记录冲突');
      saved = existing.bytes;
    } else {
      saved = Buffer.from(JSON.stringify(value) + '\n');
      check();
      atomicWriteFileSync(dest, saved, { beforeReplace: check });
    }
    verifyBytes(dest, saved);
    verifyBytes(source, original);
    unlinkSync(source);
  }, { timeoutMs: 250 });
}

function legacyProjectFiles(root, onFailure) {
  const dir = join(root, 'projects');
  const files = [];
  try {
    if (!requirePlainPath(dir, { directory: true, optional: true })) return files;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      try {
        const path = join(dir, ent.name, LEGACY_BRIDGE_STATE_FILENAME);
        if (requirePlainPath(path, { optional: true })) files.push({ path, hash: ent.name });
      } catch { onFailure(); }
    }
  } catch { onFailure(); }
  return files;
}

/** 仅沿用旧版共享经验镜像的 SHA-256 水位。其他已退役的桥接条目不复制。 */
export function convertLegacyBridgeStates({ dataDir } = {}) {
  const out = { converted: 0, removed: 0, pending: 0 };
  const files = legacyProjectFiles(resolvePluginDataDir({ dataDir }), () => { out.pending++; });
  for (const { path, hash } of files) {
    try {
      const { value, bytes } = loadRecord(path);
      const entries = Object.entries(value);
      const pick = re => entries.find(([key]) => re.test(key.replace(/\\/g, '/')));
      const entry = pick(REPO_MEMORY_KEY_RE) || pick(LEGACY_REPO_MEMORY_KEY_RE);
      if (entry) {
        const v = entry[1];
        if (!/^[a-f0-9]{16}$/i.test(hash) || !Number.isFinite(v?.mtimeMs) || v.mtimeMs < 0 ||
            !Number.isSafeInteger(v.size) || v.size < 0 || typeof v.hash !== 'string' || !/^[a-f0-9]{64}$/i.test(v.hash)) {
          throw new Error('水位无效');
        }
        publishRecord(path, bytes, getRepoMemorySyncStatePath(hash, dataDir), {
          mtimeMs: v.mtimeMs, size: v.size, hash: v.hash, verifyIndex: true
        });
        out.converted++;
      } else {
        verifyBytes(path, bytes);
        unlinkSync(path);
      }
      out.removed++;
    } catch { out.pending++; }
  }
  return out;
}

function validReviewTicket(name, t) {
  return t.schemaVersion === 1 && typeof t.workspaceHash === 'string' && /^[a-f0-9]{16}$/i.test(t.workspaceHash) &&
    [t.untilId, t.cutoffTs, t.createdMs, t.truncatedClusters].every(n => Number.isSafeInteger(n) && n >= 0) &&
    name === t.workspaceHash + '-' + t.untilId + '-' + t.cutoffTs + '.json' &&
    [t.presentedIds, t.noiseIds, t.expiredIds].every(ids =>
      Array.isArray(ids) && ids.every(id => Number.isSafeInteger(id) && id > 0 && id <= t.untilId));
}

/** 旧审阅票据与目标同名时，必须逐字段核对，不能只凭名称或水位删源。 */
export function relocateLegacyReviewTickets({ dataDir } = {}) {
  const out = { moved: 0, pending: 0 };
  const dir = join(resolvePluginDataDir({ dataDir }), LEGACY_REVIEW_TICKET_DIR);
  const target = getReviewTicketDir(dataDir);
  try {
    if (!requirePlainPath(dir, { directory: true, optional: true })) return out;
    for (const name of readdirSync(dir)) {
      try {
        const path = join(dir, name);
        const { value, bytes } = loadRecord(path);
        if (!validReviewTicket(name, value)) throw new Error('票据格式错误');
        publishRecord(path, bytes, join(target, name), value);
        out.moved++;
      } catch { out.pending++; }
    }
    if (!out.pending && requirePlainPath(dir, { directory: true }) && !readdirSync(dir).length) rmdirSync(dir);
  } catch { out.pending++; }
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
  const recordsPending = [report.bridgeStates, report.reviewTickets].some(r => r?.pending || r?.error);
  const pending = recordsPending || ['busy', 'locked', 'failed', 'unverified', 'not_migrated', 'diverged'].includes(dbState) ||
    Number(report.skillDrafts?.failed || 0) > 0 ||
    existsSync(draftsDir);
  const changed = dbState === 'moved' ||
    Number(report.skillDrafts?.migrated || 0) + Number(report.skillDrafts?.skipped || 0) > 0 ||
    Number(report.bridgeStates?.removed || 0) > 0 ||
    Number(report.reviewTickets?.moved || 0) > 0;
  const home = resolveTiangongHomeForData(dataDir);
  const prev = readMigrationStatus(home).relocation;
  // 旧库分歧按提示由用户手动解除时，没有文件移动也要把上一轮的 pending 收尾，之后恢复幂等。
  const statusChanged = pending
    ? prev?.status !== 'pending' || prev?.evolutionDb?.state !== dbState ||
      prev?.bridgeStates?.pending !== report.bridgeStates?.pending ||
      prev?.reviewTickets?.pending !== report.reviewTickets?.pending ||
      prev?.evolutionDb?.legacyPath !== report.evolutionDb?.legacyPath ||
      JSON.stringify(prev?.evolutionDb?.changedTables) !== JSON.stringify(report.evolutionDb?.changedTables) ||
      JSON.stringify(prev?.evolutionDb?.rows || null) !== JSON.stringify(report.evolutionDb?.rows || null)
    : prev?.status === 'pending';
  if (changed || statusChanged) {
    const merged = { ...report, status: pending ? 'pending' : 'done' };
    const previous = report.evolutionDb.recoveredBackup || prev?.evolutionDb;
    if (dbState === 'nothing' && previous?.state === 'moved') merged.evolutionDb = previous;
    else if (dbState !== 'moved' && previous?.backupDir) {
      merged.evolutionDb = { ...report.evolutionDb, backupDir: previous.backupDir, files: previous.files || [] };
    }
    if (!report.skillDrafts && prev?.skillDrafts) merged.skillDrafts = prev.skillDrafts;
    if (!setMigrationSection('relocation', merged, home)) {
      return { ok: false, done: false, report, error: 'relocation_status_failed' };
    }
  }
  return { ok: dbState !== 'failed' && !recordsPending, done: !pending, report };
}
