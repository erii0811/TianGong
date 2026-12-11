/**
 * 天工（TianGong）迁移状态记录（~/.tiangong/state/migration.json）
 * - 记录 evolution.db 迁移、产品迁移（§2.6）、数据归位（旧库与旧草案移入备份等）与各仓库 .claude/ -> .tiangong/ 文件迁移的结果，
 *   供面板「迁移与导入」视图展示
 * - 任意进程（Sidecar / CLI / MCP / Hook）均可写入：跨进程文件锁 + 原子落盘，UTF-8 无 BOM，全链路 Fail-Open
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { resolveTiangongHome } from './tiangong-home.mjs';

export const MIGRATION_STATUS_VERSION = 1;
const MAX_STATUS_BYTES = 1024 * 1024;
const MAX_REPO_ENTRIES = 200;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function getMigrationStatusPath(tiangongHome) {
  return join(resolveTiangongHome(tiangongHome), 'state', 'migration.json');
}

const SECTIONS = Object.freeze(['evolutionDb', 'product', 'relocation']);

function emptyStatus() {
  return { version: MIGRATION_STATUS_VERSION, evolutionDb: null, product: null, relocation: null, repos: {} };
}

/**
 * 读取迁移状态（缺失、BOM、超限或损坏时返回空结构）
 */
export function readMigrationStatus(tiangongHome) {
  try {
    const p = getMigrationStatusPath(tiangongHome);
    if (!existsSync(p)) return emptyStatus();
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_STATUS_BYTES) return emptyStatus();
    const buf = readFileSyncWithRetry(p, { encoding: null });
    if (!Buffer.isBuffer(buf) || (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)) return emptyStatus();
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!isPlainObject(parsed)) return emptyStatus();
    return {
      version: MIGRATION_STATUS_VERSION,
      evolutionDb: isPlainObject(parsed.evolutionDb) ? parsed.evolutionDb : null,
      product: isPlainObject(parsed.product) ? parsed.product : null,
      relocation: isPlainObject(parsed.relocation) ? parsed.relocation : null,
      repos: isPlainObject(parsed.repos) ? parsed.repos : {}
    };
  } catch {
    return emptyStatus();
  }
}

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    out[k] = sanitize(v);
  }
  return out;
}

/**
 * 在锁内读改写迁移状态：mutate(status) 返回新状态（或直接修改入参）
 */
export function updateMigrationStatus(mutate, tiangongHome) {
  try {
    const p = getMigrationStatusPath(tiangongHome);
    return withFileLockSync(`${p}.lock`, () => {
      const current = readMigrationStatus(tiangongHome);
      const next = typeof mutate === 'function' ? (mutate(current) || current) : current;
      const repos = isPlainObject(next.repos) ? next.repos : {};
      const repoKeys = Object.keys(repos);
      if (repoKeys.length > MAX_REPO_ENTRIES) {
        repoKeys
          .sort((a, b) => Number(repos[a]?.at || 0) - Number(repos[b]?.at || 0))
          .slice(0, repoKeys.length - MAX_REPO_ENTRIES)
          .forEach((k) => { delete repos[k]; });
      }
      const payload = sanitize({ ...next, version: MIGRATION_STATUS_VERSION, repos });
      atomicWriteFileSync(p, `${JSON.stringify(payload, null, 2)}\n`);
      return payload;
    }, { timeoutMs: 3000, staleMs: 30000 });
  } catch {
    return null;
  }
}

/**
 * 写入某一节（evolutionDb / product / relocation）的完整结果
 */
export function setMigrationSection(section, value, tiangongHome) {
  if (!SECTIONS.includes(section)) return null;
  return updateMigrationStatus((status) => {
    status[section] = isPlainObject(value) ? value : null;
    return status;
  }, tiangongHome);
}

/**
 * 写入单个仓库的文件迁移结果（键为工作区哈希）
 */
export function setRepoMigrationStatus(workspaceHash, value, tiangongHome) {
  const key = String(workspaceHash || '').trim();
  if (!key || FORBIDDEN_KEYS.has(key)) return null;
  return updateMigrationStatus((status) => {
    status.repos = isPlainObject(status.repos) ? status.repos : {};
    status.repos[key] = isPlainObject(value) ? value : {};
    return status;
  }, tiangongHome);
}

/**
 * 面板确认已读某仓库的迁移提示（「迁移与导入」视图）
 */
export function acknowledgeRepoMigration(workspaceHash, tiangongHome, { now = Date.now() } = {}) {
  const key = String(workspaceHash || '').trim();
  if (!key) return null;
  return updateMigrationStatus((status) => {
    const entry = isPlainObject(status.repos?.[key]) ? status.repos[key] : null;
    if (entry) entry.acknowledgedAt = Number(now) || Date.now();
    return status;
  }, tiangongHome);
}
