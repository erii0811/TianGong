/**
 * 天工（TianGong）存量凭据扫描与清洗的总入口（方案 §10；evolution-cli scan-secrets / redact-secrets）
 * - 扫描范围：evolution.db（逐表逐文本列，另按字节扫描库文件与 -wal 的空闲页残留）、天工记忆目录、天工目录 backups/
 *   （旧库备份与备份的技能、草案等文本）、插件数据目录里的宿主缓存（待归并线索队列、采集状态、送达索引）
 * - 扫描严格只读：不迁移旧库、不升级库结构、不写任何文件；只报位置、条数与类别，不回显凭据原文
 * - 清洗：先归并并截断待归并队列，再清洗数据库（secure_delete + VACUUM）、记忆文件、宿主缓存与备份，最后按清洗后的内容
 *   重建目录索引 MEMORY.md 与送达索引
 * - 零第三方依赖、全链路 Fail-Open
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  listProjectMemories,
  mergePendingSignalsFile,
  rebuildAllMemoryIndexes,
  redactEvolutionSecrets,
  scanEvolutionSecrets
} from './evolution-store.mjs';
import { getPendingSignalsPath, resolvePluginDataDir } from './friction-log.mjs';
import { redactMemoryFileSecrets, regenerateMemoryDirIndex, scanMemoryFileSecrets } from './memory-service.mjs';
import { redactDirectorySecrets, redactTextFile, scanDirectorySecrets, scanTextFile } from './secret-scan.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from './tiangong-home.mjs';

/**
 * 插件数据目录里可能带凭据原文的宿主缓存文件（只列已存在的）
 */
export function listHostCacheFiles(dataDir) {
  const root = resolvePluginDataDir(dataDir);
  const files = [getPendingSignalsPath(dataDir), join(root, 'friction-collector-state.json')];
  try {
    const projectsDir = join(root, 'projects');
    for (const ent of readdirSync(projectsDir, { withFileTypes: true })) {
      if (ent.isDirectory()) files.push(join(projectsDir, ent.name, 'memory-index.json'));
    }
  } catch {
    // 没有 projects 目录
  }
  return files.filter((p) => existsSync(p));
}

function scanHostCaches(dataDir) {
  const out = { total: 0, files: [] };
  for (const file of listHostCacheFiles(dataDir)) {
    const res = scanTextFile(file);
    if (res.count > 0) {
      out.total += res.count;
      out.files.push({ file, count: res.count, labels: res.labels });
    }
  }
  return out;
}

/**
 * 只读扫描全部存量：返回 { ok, clean, total, database, memoryFiles, backups, hostCaches }
 * total 含数据库逻辑扫描、文件扫描与（逻辑扫描为 0 时）库文件字节级残留
 */
export function scanAllSecrets({ dataDir } = {}) {
  const database = scanEvolutionSecrets({ dataDir, residue: true });
  const memoryFiles = scanMemoryFileSecrets({ dataDir });
  const backupsDir = getTiangongBackupsDir(resolveTiangongHomeForData(dataDir));
  const backups = existsSync(backupsDir) ? scanDirectorySecrets(backupsDir) : { total: 0, files: [] };
  const hostCaches = scanHostCaches(dataDir);
  const residue = Number(database.total || 0) === 0 ? Number(database.residue?.count || 0) : 0;
  const total = Number(database.total || 0) + residue + Number(memoryFiles.total || 0) + Number(backups.total || 0) + Number(hostCaches.total || 0);
  return { ok: true, clean: total === 0, total, database, memoryFiles, backups, hostCaches };
}

function regenerateAllDirIndexes(dataDir) {
  try {
    regenerateMemoryDirIndex({ scope: 'global' }, { dataDir });
    const hashes = new Set(listProjectMemories({ dataDir, scope: 'project_private', sourceType: 'native' }).map((m) => m.workspaceHash));
    for (const wsHash of hashes) {
      if (wsHash) regenerateMemoryDirIndex({ scope: 'project_private', workspaceHash: wsHash }, { dataDir });
    }
  } catch {
    // 目录索引重写失败不影响清洗结论
  }
}

/**
 * 清洗全部存量（调用方负责持有 CLI 独占锁）：返回 { ok, redacted, database, memoryFiles, hostCaches, backups, pending }
 */
export function redactAllSecrets({ dataDir, now = Date.now(), skipIfLocked = false } = {}) {
  // 1. 待归并队列先归并入库（入库时脱敏）；整份消费完后截断，队列文件里不再留旧版本写下的原文
  const pending = mergePendingSignalsFile({ dataDir, now, skipIfLocked, truncateThresholdBytes: 1 });
  // 2. 数据库：secure_delete 下清洗，整理检索段，VACUUM 并截断 WAL
  const database = redactEvolutionSecrets({ dataDir, now, skipIfLocked });
  // 3. 记忆文件
  const memoryFiles = redactMemoryFileSecrets({ dataDir, now, skipIfLocked });
  // 4. 目录索引与送达索引按清洗后的内容重建
  regenerateAllDirIndexes(dataDir);
  try {
    rebuildAllMemoryIndexes({ dataDir, now });
  } catch {
    // 送达索引重建失败时由 Sidecar 维护循环再重建
  }
  // 5. 剩余的宿主缓存（采集状态、没能截断的队列、旧的送达索引）按文本清洗
  const hostCaches = { files: 0, redacted: 0 };
  for (const file of listHostCacheFiles(dataDir)) {
    const res = redactTextFile(file);
    if (res.changed) {
      hostCaches.files += 1;
      hostCaches.redacted += res.count;
    }
  }
  // 6. 天工目录 backups/：旧库备份按库清洗（secure_delete + VACUUM），技能与草案等文本按文本清洗
  const backupsDir = getTiangongBackupsDir(resolveTiangongHomeForData(dataDir));
  const backups = existsSync(backupsDir) ? redactDirectorySecrets(backupsDir) : { ok: true, databases: [], textFiles: [], redacted: 0 };
  const redacted = Number(database.redacted || 0) + Number(memoryFiles.redacted || 0) + hostCaches.redacted + Number(backups.redacted || 0);
  return {
    ok: database.ok !== false && backups.ok !== false,
    redacted,
    database,
    memoryFiles: { files: memoryFiles.files, redacted: memoryFiles.redacted },
    hostCaches,
    backups,
    pending: { inserted: Number(pending?.inserted || 0), truncated: Boolean(pending?.truncated) }
  };
}
