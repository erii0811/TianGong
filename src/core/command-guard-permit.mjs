/**
 * T3 批准许可与送达索引分开。索引可能滞后，执行前必须重新核对模式、工作区、档位和生效批次。
 * 许可中仅保存摘要。批准和撤销由写方在演进事务互斥区发布，撤销后不再信任旧索引。
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertManagedFile, readManagedRecord } from './tiangong-home.mjs';
import { normalizeGuardPatterns } from './command-guard.mjs';
import { guardCalibration, guardModeAllowed } from './guard-calibration.mjs';

const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const approvedFields = new Set(['guardId', 'workspaceHash', 'version', 'digest', 'patterns', 'mode', 'excluded']);

export function normalizeApprovedGuard(guard) {
  if (!guard || typeof guard !== 'object' || Array.isArray(guard) ||
      Object.keys(guard).some(key => !approvedFields.has(key))) return null;
  const { guardId, workspaceHash, version, digest, mode, excluded = [] } = guard;
  const patterns = normalizeGuardPatterns(guard.patterns);
  if (!patterns || typeof guardId !== 'string' || !/^[0-9a-f]{32}$/.test(guardId) ||
      typeof workspaceHash !== 'string' || !/^(?:[0-9a-f]{16})?$/.test(workspaceHash) ||
      !['warn', 'deny'].includes(mode) || !isHash(digest) ||
      !Array.isArray(excluded) || excluded.length > 128 || !excluded.every(isHash)) return null;
  const proof = guardCalibration(patterns);
  if (!proof || proof.version !== version || proof.digest !== digest || !guardModeAllowed(patterns, mode)) return null;
  return { guardId, workspaceHash, version, digest, patterns, mode, excluded: [...new Set(excluded)].sort() };
}

function permitPath(memoryId, dataDir) {
  if (!Number.isSafeInteger(memoryId) || memoryId <= 0 || typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('命令守卫的记忆编号或数据目录无效');
  }
  return join(dataDir, 'command-guards', memoryId + '.json');
}

function fingerprint(memoryId, guard, batch, issuedMs) {
  const fields = batch ? [memoryId, guard, batch] : [memoryId, guard];
  if (issuedMs !== undefined) fields.push(issuedMs);
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

const validTime = ms => Number.isSafeInteger(ms) && ms > 0;

function knownRecord(record) {
  if (record?.schemaVersion === 1) return Object.keys(record).length === 2 &&
    (record.approval === '' || isHash(record.approval));
  if (typeof record?.batch !== 'string' || !/^[0-9a-f]{32}$/.test(record.batch) || !isHash(record.approval)) return false;
  if (record.schemaVersion === 2) return Object.keys(record).length === 3;
  return record.schemaVersion === 3 && Object.keys(record).length === 4 && validTime(record.issuedMs);
}

function writePermit(memoryId, guard, { dataDir, now = Date.now(), onlyMissing = false }) {
  const path = permitPath(memoryId, dataDir);
  const file = readManagedRecord(dataDir, path, { maxBytes: 256, allowBom: false });
  if (file.value && !knownRecord(file.value)) return false;
  if (guard) {
    // 自动补签只能从缺失或已撤销状态恢复。无法核实的非空原件保留给用户检查。
    if (!validTime(now) || onlyMissing && file.value?.approval) return false;
    const batch = randomBytes(16).toString('hex');
    file.write({ schemaVersion: 3, batch, issuedMs: now, approval: fingerprint(memoryId, guard, batch, now) });
  } else if (file.value?.approval) file.write({ schemaVersion: 1, approval: '' });
  return true;
}

export function publishGuardPermit(memoryId, guard, ctx = {}) {
  try {
    const checked = normalizeApprovedGuard(guard);
    return Boolean(checked) && writePermit(memoryId, checked, ctx);
  } catch { return false; }
}

export function revokeGuardPermit(memoryId, ctx = {}) {
  try { return writePermit(memoryId, null, ctx); }
  catch { return false; }
}

function readPermit(memoryId, guard, { dataDir } = {}) {
  try {
    const checked = normalizeApprovedGuard(guard);
    if (!checked) return null;
    const path = permitPath(memoryId, dataDir);
    const st = assertManagedFile(dataDir, path);
    if (!st || st.size > 256) return null;
    const bytes = readFileSync(path);
    const record = JSON.parse(bytes.toString('utf8'));
    if (!knownRecord(record)) return null;
    const { schemaVersion, batch, issuedMs } = record;
    const approval = fingerprint(memoryId, checked, batch, issuedMs);
    const expected = { schemaVersion, batch, issuedMs, approval };
    return bytes.equals(Buffer.from(JSON.stringify(expected, null, 2) + '\n')) ? record : null;
  } catch { return null; }
}

// 守卫编号标识历史审批，放行票还须绑定本次许可。恢复旧审批时不复用撤下前签发的票。
export function guardPermitBatch(memoryId, guard, ctx) {
  return readPermit(memoryId, guard, ctx)?.approval || '';
}

// 旧许可仍能执行，但没有随摘要核验的签发时间，不能用来证明保护时长。
export function guardPermitIssuedMs(memoryId, guard, ctx) {
  return readPermit(memoryId, guard, ctx)?.issuedMs || 0;
}

export function hasGuardPermit(memoryId, guard, ctx) {
  return !!guardPermitBatch(memoryId, guard, ctx);
}

// 账本只记本次签发的摘要，不写许可文件中的审批值和随机批次。
export function guardPermitHash(batch) {
  return isHash(batch) ? createHash('sha256').update(batch).digest('hex') : '';
}
