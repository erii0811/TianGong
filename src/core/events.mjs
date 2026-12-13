/**
 * 天工（TianGong）拦截与守护事件滚动日志
 * 存储位置：${PLUGIN_DATA}/events.jsonl（最多保留最近 200 条，全路径 Fail-Open）
 * - 采用短文件锁 + 单行追加写 + 超阈值滚动裁剪，杜绝多路 Swarm 并发覆写丢日志
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  appendFileSyncWithRetry,
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';
import { redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';

export const MAX_EVENTS = 200;
const COMPACT_TRIGGER_BYTES = 48 * 1024;

export function getEventsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'events.jsonl');
}

function getEventsLockPath(filePath) {
  return `${filePath}.lock`;
}

function parseJsonlLines(raw) {
  if (!raw) return [];
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        for (const key of ['id', 'conversationId', 'event', 'rule', 'action']) {
          if (typeof parsed[key] === 'string') parsed[key] = safeSignalIdentifier(parsed[key]);
        }
        items.push(redactCredentialsDeep(parsed).value);
      }
    } catch {
      // 跳过损坏行
    }
  }
  return items;
}

function readRawEvents(filePath, { throwOnIoError = false } = {}) {
  try {
    const raw = readFileSyncWithRetry(filePath);
    if (raw === null) return [];
    return parseJsonlLines(raw);
  } catch (err) {
    if (throwOnIoError) throw err;
    return [];
  }
}

function atomicWriteLines(filePath, items) {
  const content = items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
  atomicWriteFileSync(filePath, content);
}

/**
 * 追加一条事件并在超阈值时滚动裁剪至最近 MAX_EVENTS 条。
 * 目标与原因落盘前先脱敏再截断（拦截事件的目标常是命令原文，可能带口令或令牌）
 */
export function appendEvent(entry, { dataDir } = {}) {
  try {
    const dir = getPluginDataDir(dataDir);
    const filePath = join(dir, 'events.jsonl');
    const ts = Number.isFinite(entry?.ts) ? entry.ts : Date.now();
    const record = {
      id: safeSignalIdentifier(entry?.id || `${ts}-${randomBytes(3).toString('hex')}`),
      ts,
      iso: new Date(ts).toISOString(),
      event: safeSignalIdentifier(entry?.event || 'Unknown'),
      rule: safeSignalIdentifier(entry?.rule || 'unknown'),
      action: safeSignalIdentifier(entry?.action || 'info'),
      conversationId: safeSignalIdentifier(entry?.conversationId || ''),
      ...(entry?.event === 'Blueprint' && /^[a-f0-9]{16}$/.test(entry?.workspaceHash)
        ? { workspaceHash: entry.workspaceHash } : {}),
      target: redactCredentialText(String(entry?.target || '')),
      reason: redactCredentialText(String(entry?.reason || '')).slice(0, 600),
      estimatedSavedUsd: Number.isFinite(Number(entry?.estimatedSavedUsd))
        ? Number(Number(entry.estimatedSavedUsd).toFixed(4))
        : 0
    };

    withFileLockSync(getEventsLockPath(filePath), () => {
      appendFileSyncWithRetry(filePath, JSON.stringify(record) + '\n');
      let size = 0;
      try {
        size = statSync(filePath).size;
      } catch {
        size = 0;
      }
      if (size > COMPACT_TRIGGER_BYTES) {
        const existing = readRawEvents(filePath, { throwOnIoError: true });
        if (existing.length > MAX_EVENTS) {
          atomicWriteLines(filePath, existing.slice(-MAX_EVENTS));
        }
      }
    });
    return record;
  } catch {
    return null;
  }
}

/**
 * 查询近期事件（按时间倒序）
 */
export function readEvents({ dataDir, limit = 200, event = '', action = '', rule = '' } = {}) {
  const filePath = getEventsPath(dataDir);
  let items = readRawEvents(filePath);
  if (event) items = items.filter((e) => e.event === event);
  if (action) items = items.filter((e) => e.action === action);
  if (rule) items = items.filter((e) => e.rule === rule);
  items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const max = Math.max(1, Math.min(MAX_EVENTS, Number(limit) || MAX_EVENTS));
  return items.slice(0, max);
}

/**
 * 清空全部事件日志
 */
export function clearEvents({ dataDir } = {}) {
  try {
    const dir = getPluginDataDir(dataDir);
    const filePath = join(dir, 'events.jsonl');
    withFileLockSync(getEventsLockPath(filePath), () => {
      atomicWriteLines(filePath, []);
    });
    return true;
  } catch {
    return false;
  }
}
