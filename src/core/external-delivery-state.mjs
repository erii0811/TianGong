/**
 * 外部记忆的送达许可与 memory-index.json 分开发布。Hook 不开库、不重试；
 * 只有索引和许可都列出的外部编号才可送达。写方统一在演进库写锁内操作。
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { MAX_MEMORY_INDEX_ENTRIES } from './evolution-contract.mjs';
import { assertManagedFile } from './tiangong-home.mjs';

function permitPath(indexPath) {
  return join(dirname(indexPath), 'external-delivery.json');
}

function validIds(ids) {
  return Array.isArray(ids) && ids.length <= MAX_MEMORY_INDEX_ENTRIES &&
    ids.every(id => Number.isSafeInteger(id) && id > 0);
}

/** 原编号可能删除后恢复或在同一时刻换正文。只核对影响命令提醒的字段，避开送达记账时间。 */
export function externalReminderVersion(entry) {
  return createHash('sha256').update(JSON.stringify([
    entry.id, entry.updatedMs, entry.sourceRef, entry.title, entry.memoryType, entry.tier,
    entry.bodyFull, entry.guidance, entry.howToApply, entry.commands
  ])).digest('hex');
}

/** 不沿用进程内旧许可。缺失、损坏、链接或更新失败时只停外部来源。 */
export function readExternalDeliveryIds(indexPath, dataDir) {
  try {
    const path = permitPath(indexPath);
    assertManagedFile(dataDir, path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && stat.size <= MAX_MEMORY_INDEX_ENTRIES * 18 + 2) {
      const text = readFileSync(path, 'utf8');
      const ids = JSON.parse(text);
      if (validIds(ids) && JSON.stringify(ids) === text && !lstatSync(path + '.paused', { throwIfNoEntry: false })) {
        return new Set(ids);
      }
    }
  } catch {
    // 不可信，按无许可处理。
  }
  return new Set();
}

export function publishExternalDeliveryIds(indexPath, dataDir, ids) {
  if (!validIds(ids)) throw new Error('外部记忆送达编号无效');
  const path = permitPath(indexPath);
  const check = () => assertManagedFile(dataDir, path);
  check();
  atomicWriteFileSync(path, JSON.stringify(ids), { beforeReplace: check, maxRetries: 0 });
  if (lstatSync(path + '.paused', { throwIfNoEntry: false })) {
    assertManagedFile(dataDir, path + '.paused');
    if (lstatSync(path + '.paused').size !== 1 || readFileSync(path + '.paused', 'utf8') !== '1') {
      throw new Error('外部记忆暂停标记异常，保留原件');
    }
    unlinkSync(path + '.paused');
  }
}

/** 先从已有许可中撤回受影响编号，绝不由旧索引补发。许可也被占用时独立标记暂停。 */
export function revokeExternalDeliveryIds(indexPath, dataDir, changed) {
  const path = permitPath(indexPath);
  try {
    assertManagedFile(dataDir, path);
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const ids = readExternalDeliveryIds(indexPath, dataDir);
    publishExternalDeliveryIds(indexPath, dataDir, [...ids].filter(id => !changed.has(id)));
  } catch {
    const marker = path + '.paused';
    const check = () => assertManagedFile(dataDir, marker);
    check();
    if (!lstatSync(marker, { throwIfNoEntry: false })) atomicWriteFileSync(marker, '1', { beforeReplace: check, maxRetries: 0 });
  }
}
