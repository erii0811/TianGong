/**
 * 天工（TianGong）迁移状态记录（~/.tiangong/state/migration.json）
 * - 记录 evolution.db 迁移、产品迁移（§2.6）、数据归位（旧库与旧草案移入备份等）与各仓库 .claude/ -> .tiangong/ 文件迁移的结果，
 *   供面板「迁移与导入」视图展示
 * - 任意进程（Sidecar / CLI / MCP / Hook）均可写入：跨进程文件锁 + 原子落盘，UTF-8 无 BOM，全链路 Fail-Open
 * - 读取容忍 UTF-8 BOM；文件损坏时先把原文件备份到天工目录 backups/ 再重写，不悄悄丢掉旧记录
 */

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { parseCheckedJson } from './checked-json.mjs';
import { assertManagedFile, getTiangongBackupsDir, resolveTiangongHome, unsafeToBackupBytes } from './tiangong-home.mjs';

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

/** 只允许备份经检查的语法损坏文件。链接、检查失败与读失败都不能当作「文件不存在」。 */
function loadMigrationStatus(p) {
  assertManagedFile(dirname(dirname(p)), p);
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st) return { status: emptyStatus(), corrupt: false, buf: null };
  if (st.size > MAX_STATUS_BYTES) throw new Error('迁移状态超过大小上限');
  const buf = readFileSyncWithRetry(p, { encoding: null });
  if (!buf || buf.length !== st.size) throw new Error('迁移状态读取不完整');
  let parsed;
  try {
    parsed = parseCheckedJson(new TextDecoder('utf8', { fatal: true }).decode(buf));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  if (!isPlainObject(parsed)) return { status: emptyStatus(), corrupt: true, buf };
  return {
    status: {
      version: MIGRATION_STATUS_VERSION,
      evolutionDb: isPlainObject(parsed.evolutionDb) ? parsed.evolutionDb : null,
      product: isPlainObject(parsed.product) ? parsed.product : null,
      relocation: isPlainObject(parsed.relocation) ? parsed.relocation : null,
      repos: isPlainObject(parsed.repos) ? parsed.repos : {}
    },
    corrupt: false,
    buf
  };
}

export function readMigrationStatus(tiangongHome) {
  try {
    return loadMigrationStatus(getMigrationStatusPath(tiangongHome)).status;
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
 * 迁移状态文件损坏时，重写前先把原字节备份到 <天工目录>/backups/<时间>/state/migration.json（Fail-Open）
 */
function backupCorruptStatus(home, buf) {
  if (unsafeToBackupBytes(buf)) throw new Error('无法生成安全的迁移状态备份');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(6).toString('hex');
  const dest = join(getTiangongBackupsDir(home), stamp, 'state', 'migration.json');
  const check = () => {
    assertManagedFile(home, dest);
    if (existsSync(dest)) throw new Error('备份路径已被占用');
  };
  check();
  atomicWriteFileSync(dest, buf, { beforeReplace: check });
  if (!readFileSync(dest).equals(buf)) throw new Error('备份未通过校验');
}

/**
 * 在锁内读改写迁移状态：mutate(status) 返回新状态（或直接修改入参）
 */
export function updateMigrationStatus(mutate, tiangongHome) {
  try {
    const p = getMigrationStatusPath(tiangongHome);
    const home = resolveTiangongHome(tiangongHome);
    assertManagedFile(home, p + '.lock');
    return withFileLockSync(`${p}.lock`, () => {
      const loaded = loadMigrationStatus(p);
      const current = loaded.status;
      const before = JSON.stringify(sanitize(current));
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
      // 内容没变就不重写（钩子等高频调用方不反复落盘）
      if (existsSync(p) && !loaded.corrupt && JSON.stringify(payload) === before) return payload;
      const text = JSON.stringify(payload, null, 2) + '\n';
      if (Buffer.byteLength(text) > MAX_STATUS_BYTES) return null;
      parseCheckedJson(text);
      if (loaded.corrupt) backupCorruptStatus(home, loaded.buf);
      atomicWriteFileSync(p, text, { beforeReplace() {
        assertManagedFile(home, p);
        const current = readFileSyncWithRetry(p, { encoding: null });
        if (loaded.buf ? !current?.equals(loaded.buf) : current) throw new Error('迁移状态已变化');
      } });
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

function itemKeys(list, field = 'from') {
  return new Set((Array.isArray(list) ? list : []).map((x) => String(isPlainObject(x) ? x[field] : x)));
}

function unionBy(prevList, nextList, field = 'from') {
  const out = Array.isArray(prevList) ? [...prevList] : [];
  const seen = itemKeys(out, field);
  for (const item of Array.isArray(nextList) ? nextList : []) {
    const key = String(isPlainObject(item) ? item[field] : item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function sameKeySet(a, b, field = 'from') {
  const ka = itemKeys(a, field);
  const kb = itemKeys(b, field);
  return ka.size === kb.size && [...ka].every((k) => kb.has(k));
}

function listLength(list) {
  return Array.isArray(list) ? list.length : 0;
}

/**
 * 排除条目的比较键：记录里写入成功的条目带前导斜杠（/.tiangong/x），待补条目是仓库相对路径（.tiangong/x）
 */
function excludeKey(entry) {
  return String(entry || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function uniqueExcludes(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const k = excludeKey(raw);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

/**
 * 仓库迁移记录的状态：没有冲突、跳过与待补排除时为 migrated；整目录跳过（只有跳过项）沿用 skipped；其余为 partial
 */
function repoStateFor(conflicts, skipped, excludePending, fallback = '') {
  const c = listLength(conflicts);
  const s = listLength(skipped);
  const p = listLength(excludePending);
  if (c + s + p === 0) return 'migrated';
  if (fallback === 'skipped' && c === 0 && p === 0) return 'skipped';
  return 'partial';
}

/**
 * 合并写入单个仓库的文件迁移结果：已移动、已去重与写入排除的记录累积（重复运行只处理剩余文件，不能把首次的记录冲掉），
 * needsCommit 一旦为真保持为真；冲突与跳过以本次为准；待补写的排除（excludePending：.git/info/exclude 写不进、当前没有被忽略的文件）
 * 累积到写入成功为止（excludeSettled 为本次已写入或本来就在的条目，不入记录）。
 * 本次没有新的移动、去重、待补排除，冲突与跳过也没有新增时保留「已读」；什么都没变时不改记录（不刷新时间、不落盘）
 */
export function mergeRepoMigrationStatus(workspaceHash, value, tiangongHome) {
  const key = String(workspaceHash || '').trim();
  if (!key || FORBIDDEN_KEYS.has(key) || !isPlainObject(value)) return null;
  const { excludeSettled = [], ...incoming } = value;
  return updateMigrationStatus((status) => {
    status.repos = isPlainObject(status.repos) ? status.repos : {};
    const prev = isPlainObject(status.repos[key]) ? status.repos[key] : null;
    const excluded = unionBy(prev?.excluded, incoming.excluded, '');
    const settledKeys = new Set([...excludeSettled, ...excluded].map(excludeKey));
    const pending = uniqueExcludes([...(prev?.excludePending || []), ...(incoming.excludePending || [])])
      .filter((p) => !settledKeys.has(p));
    const mergedState = incoming.state === 'failed'
      ? 'failed'
      : repoStateFor(incoming.conflicts, incoming.skipped, pending, incoming.state);
    if (!prev) {
      const rec = { ...incoming, excluded, state: mergedState };
      if (pending.length > 0) rec.excludePending = pending;
      else delete rec.excludePending;
      status.repos[key] = rec;
      return status;
    }
    const newMoved = (incoming.moved || []).filter((m) => !itemKeys(prev.moved).has(String(m.from)));
    const newDedup = (incoming.deduplicated || []).filter((m) => !itemKeys(prev.deduplicated).has(String(m.from)));
    const newConflicts = (incoming.conflicts || []).filter((m) => !itemKeys(prev.conflicts).has(String(m.from)));
    const sameSkip = (a, b) => a.from === b.from && a.to === b.to && a.reason === b.reason && a.code === b.code;
    const newSkipped = (incoming.skipped || []).filter((m) => !(prev.skipped || []).some((p) => sameSkip(p, m)));
    const newExcluded = (incoming.excluded || []).filter((x) => !itemKeys(prev.excluded, '').has(String(x)));
    const prevPending = uniqueExcludes(prev.excludePending);
    const newPending = pending.filter((p) => !prevPending.includes(p));
    const unchanged = newMoved.length === 0 && newDedup.length === 0 && newExcluded.length === 0 &&
      sameKeySet(prev.conflicts, incoming.conflicts) && !newSkipped.length && sameKeySet(prev.skipped, incoming.skipped) &&
      (!incoming.needsCommit || prev.needsCommit) &&
      sameKeySet(prevPending, pending, '') && (!incoming.excludeError || incoming.excludeError === prev.excludeError) &&
      String(prev.state || '') === mergedState && !incoming.error === !prev.error;
    if (unchanged) return status;
    const hasNews = newMoved.length > 0 || newDedup.length > 0 || newConflicts.length > 0 || newSkipped.length > 0 || newPending.length > 0;
    const merged = {
      ...prev,
      ...incoming,
      state: mergedState,
      moved: unionBy(prev.moved, incoming.moved),
      deduplicated: unionBy(prev.deduplicated, incoming.deduplicated),
      excluded,
      needsCommit: Boolean(prev.needsCommit) || Boolean(incoming.needsCommit)
    };
    if (pending.length > 0) merged.excludePending = pending;
    else {
      delete merged.excludePending;
      delete merged.excludeError;
    }
    if (hasNews) delete merged.acknowledgedAt;
    else if (prev.acknowledgedAt) merged.acknowledgedAt = prev.acknowledgedAt;
    if (!incoming.error) delete merged.error;
    status.repos[key] = merged;
    return status;
  }, tiangongHome);
}

/**
 * 复核写回仓库迁移记录的遗留项（用户手工处理了冲突、跳过项，或补写排除成功之后）：
 * resolvedConflicts / resolvedSkipped 为源文件已不存在（或越界原因已消除）的 from，settledExcludes 为已写入或本来就在排除里的路径，
 * addedExcludes 为本次补写进去的条目。移除已解决的遗留项；没有遗留项时状态改为 migrated。返回 { changed }，什么都没变时不改记录
 */
export function reconcileRepoMigrationRecord(workspaceHash, changes = {}, tiangongHome) {
  const key = String(workspaceHash || '').trim();
  if (!key || FORBIDDEN_KEYS.has(key)) return { changed: false };
  let changed = false;
  const res = updateMigrationStatus((status) => {
    const rec = isPlainObject(status.repos?.[key]) ? status.repos[key] : null;
    if (!rec) return status;
    const rc = new Set((changes.resolvedConflicts || []).map(String));
    const rs = new Set((changes.resolvedSkipped || []).map(String));
    const settled = new Set((changes.settledExcludes || []).map(excludeKey));
    const conflicts = (Array.isArray(rec.conflicts) ? rec.conflicts : []).filter((c) => !rc.has(String(isPlainObject(c) ? c.from : c)));
    const skipped = (Array.isArray(rec.skipped) ? rec.skipped : []).filter((s) => !rs.has(String(isPlainObject(s) ? s.from : s)));
    const excluded = unionBy(rec.excluded, changes.addedExcludes || [], '');
    const pending = uniqueExcludes(rec.excludePending).filter((p) => !settled.has(p));
    const errorChanged = Boolean(pending.length && changes.excludeError && changes.excludeError !== rec.excludeError);
    if (!errorChanged && conflicts.length === listLength(rec.conflicts) && skipped.length === listLength(rec.skipped) &&
      pending.length === listLength(rec.excludePending) && excluded.length === listLength(rec.excluded)) {
      return status;
    }
    changed = true;
    rec.conflicts = conflicts;
    rec.skipped = skipped;
    rec.excluded = excluded;
    if (pending.length > 0) {
      rec.excludePending = pending;
      if (errorChanged) rec.excludeError = changes.excludeError;
    } else {
      delete rec.excludePending;
      delete rec.excludeError;
    }
    if (conflicts.length + skipped.length + pending.length === 0) rec.state = 'migrated';
    rec.reconciledAt = Number(changes.now) || Date.now();
    return status;
  }, tiangongHome);
  return { changed: changed && res !== null };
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
