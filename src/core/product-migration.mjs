/**
 * 天工（TianGong）产品迁移（方案 §2.6，所有用户升级后执行一次，结果写入迁移状态供面板展示）
 * 1. 建立天工目录；evolution.db 从插件数据目录迁入（由 evolution-db-location 在首次打开时完成，旧库保留为备份）
 * 2. 工作区元信息迁入各项目记忆目录的 workspace.json
 * 3. 按通用规则处理记忆：天工经验转成记忆文件（仓库共享经验以仓库 .tiangong/memory.json 为内容层）；
 *    审查清单桥接条目不再作为记忆；外部副本删除（外部原文按导入设置处理）
 * 4. 报错签名里的原文移入关键词并补报错类别（库结构升级时完成）；精确指纹按来源线索补报错类别
 * 5. 存量凭据清洗一次；重写目录索引 MEMORY.md
 * - 幂等：完成后在库元信息记 product_migration；跨进程文件锁防并发；全链路 Fail-Open
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLockSync } from './atomic-fs.mjs';
import { getLegacyEvolutionDbPath, getHomeEvolutionDbPath, resolveEvolutionDbLocation } from './evolution-db-location.mjs';
import {
  backfillErrorCategoriesFromSignals,
  checkExclusiveLockSkip,
  getEvolutionDbPath,
  listProjectMemories,
  openEvolutionDb,
  readEvolutionMeta,
  readWorkspaceMeta,
  recordWorkspaceMeta,
  redactEvolutionSecrets,
  updateMemoryContent,
  writeEvolutionMeta
} from './evolution-store.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { HOST_SHELL_CATEGORY_RE } from './memory-delivery-format.mjs';
import { applyMemoryForget, materializeMemoryFile } from './memory-service.mjs';
import { backupLegacyEvolutionDb, hasLegacyDbClaim, LEGACY_DB_STAGING_DIRNAME } from './data-relocation.mjs';
import { redactAllSecrets } from './secret-maintenance.mjs';
import { checkDatabasePaths, requirePlainPath, scanDatabaseFamily, scanTextFile } from './secret-scan.mjs';
import { readMigrationStatus, setMigrationSection } from './migration-status.mjs';
import { ensureRepoTiangongMigrated, getRepoTiangongPath } from './repo-tiangong.mjs';
import { ensureTiangongHome, getTiangongBackupsDir, resolveTiangongHomeForData } from './tiangong-home.mjs';

export const PRODUCT_MIGRATION_KEY = 'product_migration';
export const PRODUCT_MIGRATION_VERSION = '1';
const MAX_WORKSPACE_META_BYTES = 16 * 1024;
/**
 * 宿主专属的命令行写法类经验按分类名识别（v0.23.0 之前天工只运行在 Antigravity，存量此类经验都在 AG 上学到）
 */
const LEGACY_HOST = 'antigravity';
const RETIRED_SOURCE_TYPES = Object.freeze({
  checklist_bridge: '审查清单条目不再作为记忆（清单原文件不动）',
  claude_bridge: '外部副本删除（外部原文按导入设置处理）'
});

function readJsonFileSafe(filePath, maxBytes) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const buf = readFileSync(filePath);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return null;
    const parsed = JSON.parse(buf.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 把插件数据目录 projects/<哈希>/workspace-meta.json 迁到天工目录项目记忆目录的 workspace.json（迁完删除旧文件）
 */
export function migrateWorkspaceMetas({ dataDir, now = Date.now() } = {}) {
  const projectsDir = join(resolvePluginDataDir(dataDir), 'projects');
  const out = { migrated: 0, failed: 0 };
  if (!existsSync(projectsDir)) return out;
  let entries = [];
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    out.failed += 1;
    return out;
  }
  for (const entry of entries) {
    const legacyPath = join(projectsDir, entry.name, 'workspace-meta.json');
    if (!existsSync(legacyPath)) continue;
    // 定位信息若无法完整读取或包含凭据，不得以空路径替代并删除旧件。
    const scan = scanTextFile(legacyPath, { maxBytes: MAX_WORKSPACE_META_BYTES });
    if (!scan.ok || scan.count) {
      out.failed += 1;
      continue;
    }
    const before = readFileSync(legacyPath);
    const meta = readJsonFileSafe(legacyPath, MAX_WORKSPACE_META_BYTES);
    const wsHash = String(meta?.workspaceHash || entry.name).trim();
    const root = String(meta?.workspaceRoot || '').trim();
    if (!meta || !wsHash || !root) {
      out.failed += 1;
      continue;
    }
    const ok = recordWorkspaceMeta(wsHash, {
      workspaceRoot: root,
      name: String(meta.name || '').trim(),
      ...(Number(meta.lastEvolveReviewMs) > 0 ? { lastEvolveReviewMs: Number(meta.lastEvolveReviewMs) } : {}),
      dataDir,
      now
    });
    if (ok) {
      try {
        requirePlainPath(legacyPath);
        if (!readFileSync(legacyPath).equals(before)) throw new Error('旧文件已变化');
        unlinkSync(legacyPath);
        out.migrated += 1;
      } catch {
        out.failed += 1;
      }
    } else {
      out.failed += 1;
    }
  }
  return out;
}

function readRepoSharedTitles(workspaceRoot) {
  const doc = readJsonFileSafe(getRepoTiangongPath(workspaceRoot, 'memory'), 256 * 1024);
  if (!doc || doc.version !== 1 || !Array.isArray(doc.entries)) return null;
  return new Set(doc.entries.map((e) => String(e?.title || '').trim()).filter(Boolean));
}

/**
 * 执行一次产品迁移（已完成时直接返回 already；force 为 true 时重跑全部幂等步骤）
 */
export function runProductMigration({ dataDir, now = Date.now(), force = false } = {}) {
  const nowMs = Number(now) || Date.now();
  const tiangongHome = resolveTiangongHomeForData(dataDir);
  const ensured = ensureTiangongHome(tiangongHome, { now: nowMs });
  if (!ensured.ok) return { ok: false, state: 'failed', error: ensured.error };
  if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now: nowMs })) {
    return { ok: false, state: 'skipped', reason: 'exclusive_lock' };
  }
  const lockPath = join(tiangongHome, 'state', 'product-migration.lock');
  try {
    return withFileLockSync(lockPath, () => runLocked({ dataDir, tiangongHome, nowMs, force }), {
      timeoutMs: 5000,
      staleMs: 5 * 60 * 1000
    });
  } catch (err) {
    return { ok: false, state: 'failed', error: String(err?.message || err) };
  }
}

function runLocked({ dataDir, tiangongHome, nowMs, force }) {
  const legacyDbPath = getLegacyEvolutionDbPath(dataDir);
  checkDatabasePaths(getHomeEvolutionDbPath(dataDir), { optional: true });
  // 可能在同目录改名后中断，旧位置还留有空日志。先交还归位锁复核，再检查残留和完成标记。
  const recovered = hasLegacyDbClaim(dataDir) ? backupLegacyEvolutionDb({ dataDir, now: nowMs }) : null;
  if (recovered && !['moved', 'nothing'].includes(recovered.state)) {
    setMigrationSection('product', { status: 'pending', at: nowMs, reason: '旧库归位仍待处理' }, tiangongHome);
    return { ok: false, state: 'deferred', reason: 'relocation_pending', legacyBackup: recovered };
  }
  const hadLegacyDb = Boolean(checkDatabasePaths(legacyDbPath, { optional: true }));
  const dbPath = getEvolutionDbPath(dataDir);
  if (resolveEvolutionDbLocation(dataDir).state === 'legacy_fallback') {
    // 旧库还没迁进天工目录（迁移失败、冷却中）：不在旧库原地升级库结构、退役记忆，等新库就位后再执行
    setMigrationSection('product', { status: 'pending', at: nowMs, reason: 'evolution.db 尚未迁入天工目录，迁入后自动执行' }, tiangongHome);
    return { ok: false, state: 'deferred', reason: 'legacy_fallback' };
  }
  if (!force && existsSync(dbPath) && readEvolutionMeta(PRODUCT_MIGRATION_KEY, { dataDir }) === PRODUCT_MIGRATION_VERSION) {
    return { ok: true, state: 'already', ...(recovered ? { legacyBackup: recovered } : {}) };
  }
  // 打开一次写连接：确保新库就位且库结构已升级到 v2
  try {
    openEvolutionDb({ dataDir }).close();
  } catch (err) {
    setMigrationSection('product', { status: 'failed', at: nowMs, error: String(err?.message || err) }, tiangongHome);
    return { ok: false, state: 'failed', error: String(err?.message || err) };
  }

  if (force && !writeEvolutionMeta(PRODUCT_MIGRATION_KEY, 'pending', { dataDir, now: nowMs })) {
    return { ok: false, state: 'failed', error: '无法登记重新迁移' };
  }
  const report = {
    ...(recovered ? { legacyBackup: recovered } : {}),
    status: 'done',
    at: nowMs,
    evolutionDb: {
      location: dbPath === getHomeEvolutionDbPath(dataDir) ? 'tiangong_home' : 'legacy_fallback',
      legacyKeptAsBackup: hadLegacyDb
    },
    workspaceMetas: migrateWorkspaceMetas({ dataDir, now: nowMs }),
    memories: {
      convertedToFiles: 0,
      repoShared: 0,
      repoSharedPresent: 0,
      repoSharedUnavailable: 0,
      retiredChecklist: 0,
      deletedExternalCopies: 0,
      tieredForReminders: 0,
      failed: 0
    },
    signatures: {},
    errorCategoriesFromSignals: 0,
    redaction: { redacted: 0, byTable: {} },
    items: []
  };
  try {
    report.signatures = JSON.parse(readEvolutionMeta('v2_upgrade_report', { dataDir }) || '{}');
  } catch {
    report.signatures = {};
  }

  // 存量凭据先清洗，再把旧经验写成记忆文件：旧库里的凭据原文不能落进记忆文件与送达索引。
  // 清洗没完成（独占锁、单行失败）时不写完成标记，下次重试
  const redaction = redactEvolutionSecrets({ dataDir, now: nowMs });
  report.redaction = {
    ok: redaction.ok !== false,
    redacted: Number(redaction.redacted || 0),
    byTable: redaction.byTable || {},
    droppedTriggers: Number(redaction.droppedTriggers || 0),
    renamedTitles: Number(redaction.renamedTitles || 0),
    failed: Array.isArray(redaction.failed) ? redaction.failed.length : 0,
    vacuumed: Boolean(redaction.vacuumed),
    ...(redaction.error || redaction.reason ? { error: String(redaction.error || redaction.reason) } : {})
  };
  if (redaction.ok === false) {
    report.status = 'failed';
    report.error = `存量凭据清洗未完成：${report.redaction.error || `${report.redaction.failed} 行清洗失败`}`;
    setMigrationSection('product', report, tiangongHome);
    return { ok: false, state: 'redaction_failed', report };
  }

  const rows = listProjectMemories({ dataDir });
  for (const m of rows) {
    const retireReason = RETIRED_SOURCE_TYPES[m.sourceType];
    if (retireReason) {
      const res = applyMemoryForget(m.id, { reason: retireReason, actor: 'migration', source: 'migration', action: 'retire' }, { dataDir, now: nowMs });
      if (res.ok) {
        if (m.sourceType === 'checklist_bridge') report.memories.retiredChecklist += 1;
        else report.memories.deletedExternalCopies += 1;
        report.items.push({ id: m.id, title: m.title, action: m.sourceType === 'checklist_bridge' ? 'retired_checklist' : 'deleted_external_copy' });
      } else {
        report.memories.failed += 1;
        report.items.push({ id: m.id, title: m.title, action: 'failed', error: res.message || res.code || '' });
      }
      continue;
    }
    if (m.sourceType !== 'native') continue;
    if (m.status === 'active' && m.tier === 'T1' && m.triggers.length > 0) {
      // 旧版按指纹、路径、关键词召回的经验：保留情境提醒能力（§4.2 带触发条件的经验为 T2）
      const tiered = updateMemoryContent(m.id, { tier: 'T2' }, {
        dataDir,
        action: 'migrate',
        actor: 'migration',
        reason: '产品迁移：带触发条件的经验进入情境提醒档（T2）',
        now: nowMs
      });
      if (tiered.ok) {
        report.memories.tieredForReminders += 1;
        report.items.push({ id: m.id, title: m.title, action: 'tier_t2' });
      }
    }
    if (m.scope === 'project_shared') {
      report.memories.repoShared += 1;
      const meta = readWorkspaceMeta(m.workspaceHash, { dataDir });
      if (!meta?.workspaceRoot || !existsSync(meta.workspaceRoot)) {
        report.memories.repoSharedUnavailable += 1;
        report.items.push({ id: m.id, title: m.title, action: 'repo_shared_unavailable' });
        continue;
      }
      ensureRepoTiangongMigrated(meta.workspaceRoot, { tiangongHome });
      const titles = readRepoSharedTitles(meta.workspaceRoot);
      if (titles && titles.has(m.title)) {
        report.memories.repoSharedPresent += 1;
        report.items.push({ id: m.id, title: m.title, action: 'repo_shared_present' });
      } else {
        report.memories.repoSharedUnavailable += 1;
        report.items.push({ id: m.id, title: m.title, action: titles ? 'repo_shared_missing_entry' : 'repo_shared_file_missing' });
      }
      continue;
    }
    if (m.filePath && existsSync(m.filePath)) continue;
    if (m.memoryType === 'lesson' && m.hosts.length === 0 && HOST_SHELL_CATEGORY_RE.test(m.category)) {
      updateMemoryContent(m.id, { hosts: [LEGACY_HOST] }, {
        dataDir,
        action: 'migrate',
        actor: 'migration',
        reason: '产品迁移：宿主命令行写法类经验标注学到它的宿主',
        now: nowMs
      });
      report.items.push({ id: m.id, title: m.title, action: 'host_tagged', hosts: [LEGACY_HOST] });
    }
    const meta = m.workspaceHash ? readWorkspaceMeta(m.workspaceHash, { dataDir }) : null;
    const res = materializeMemoryFile(m.id, {
      workspaceRoot: meta?.workspaceRoot || '',
      actor: 'migration',
      reason: '产品迁移：天工经验转成记忆文件'
    }, { dataDir, now: nowMs });
    if (res.ok) {
      report.memories.convertedToFiles += 1;
      report.items.push({ id: m.id, title: m.title, action: 'converted_to_file', scope: m.scope });
    } else {
      report.memories.failed += 1;
      report.items.push({ id: m.id, title: m.title, action: 'failed' });
    }
  }

  const categories = backfillErrorCategoriesFromSignals({ dataDir, now: nowMs });
  report.errorCategoriesFromSignals = Number(categories.added || 0);
  report.errorCategoriesByMemory = categories.byMemory || {};

  // 仍含凭据的旧库走归位的完整性、身份、水位和占用核对，绝不原地清洗旧版可能还在写的库。
  // 上一轮留下的唯一暂存副本同样先收尾，不能把失败当作已完成。
  const legacy = scanDatabaseFamily(legacyDbPath);
  const staged = join(getTiangongBackupsDir(tiangongHome), LEGACY_DB_STAGING_DIRNAME);
  if ((legacy.ok && (legacy.total || legacy.residue?.count)) || existsSync(staged)) {
    report.legacyBackup = backupLegacyEvolutionDb({ dataDir, now: nowMs });
  }
  const maintenance = redactAllSecrets({ dataDir, now: nowMs, skipIfLocked: true });
  report.memoryFileRedaction = maintenance.memoryFiles;
  report.verification = maintenance.verification;
  report.otherRedactions = {
    caches: maintenance.hostCaches.redacted, hostDatabases: maintenance.hostDatabases.redacted,
    backups: maintenance.backups.redacted, evolveRuns: maintenance.evolveRuns.redacted
  };
  if (!legacy.ok || !maintenance.ok || (report.legacyBackup && !['moved', 'nothing'].includes(report.legacyBackup.state))) {
    report.status = 'failed';
    report.error = '存量仍有待检查或清洗的位置，保留原件，下次重试';
    setMigrationSection('product', report, tiangongHome);
    return { ok: false, state: 'redaction_failed', report };
  }

  if (report.memories.failed > 0 || report.workspaceMetas.failed > 0) {
    report.status = 'partial';
    report.error = '部分记忆或工作区元信息未能迁移，下次重试';
    setMigrationSection('product', report, tiangongHome);
    return { ok: false, state: 'partial', report };
  }
  if (!writeEvolutionMeta(PRODUCT_MIGRATION_KEY, PRODUCT_MIGRATION_VERSION, { dataDir, now: nowMs })) {
    report.status = 'failed';
    report.error = '完成标记写入失败，下次重试';
    setMigrationSection('product', report, tiangongHome);
    return { ok: false, state: 'failed', report };
  }
  report.status = 'done';
  setMigrationSection('product', report, tiangongHome);
  return { ok: true, state: 'migrated', report };
}

/**
 * 读取产品迁移状态（供面板与 CLI 展示）
 */
export function getProductMigrationStatus({ dataDir } = {}) {
  return readMigrationStatus(resolveTiangongHomeForData(dataDir));
}
