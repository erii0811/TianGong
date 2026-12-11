/**
 * 天工（TianGong）宿主「没有热缓存」判定（§11、W0 第 3 项）
 * - 改动会进入宿主系统提示的内容（技能名称与描述、常驻规则引用与被引用文件）时，运行中的会话下一轮整段缓存失效
 * - 自动写入只在「没有热缓存」时进行：没有运行中的会话（与更新器的空闲判定一致），且所有会话最近一次活动都早于
 *   缓存过期线（沿用冷启动熔断的 coldStartIdleMinutes，默认 60 分钟）；会话最近一次活动取会话摘要库的最后修改时间
 * - 读不到会话库时保守按「有热缓存」处理（不写）；没有会话库（全新环境）按没有热缓存处理
 * - 零第三方运行时依赖、Fail-Open
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getAntigravityRoot, hasRunningConversations, readConversationSummaries } from './antigravity-db.mjs';

export const DEFAULT_CACHE_EXPIRY_MINUTES = 60;

/**
 * 读取缓存过期线（分钟）：设置 modules.quotaGuard.cacheProtection.coldStartIdleMinutes，缺省 60
 */
export function resolveCacheExpiryMinutes(settings) {
  const raw = Number(settings?.modules?.quotaGuard?.cacheProtection?.coldStartIdleMinutes);
  return Number.isFinite(raw) && raw >= 1 ? Math.min(1440, Math.trunc(raw)) : DEFAULT_CACHE_EXPIRY_MINUTES;
}

/**
 * 判定宿主当前是否没有热缓存：返回 { cold, reason, lastActivityMs, coolAt, expiryMinutes }
 * reason：running（有运行中的会话）| warm（有会话最近活动仍在缓存过期线内）| read_failed | ''
 */
export function evaluateHostCacheState({
  appDataDir,
  settings = null,
  expiryMinutes,
  now = Date.now(),
  hasRunningFn = hasRunningConversations,
  readSummariesFn = readConversationSummaries
} = {}) {
  const nowMs = Number(now) || Date.now();
  const minutes = Number.isFinite(Number(expiryMinutes)) && Number(expiryMinutes) >= 1
    ? Math.trunc(Number(expiryMinutes))
    : resolveCacheExpiryMinutes(settings);
  const base = { cold: false, reason: '', lastActivityMs: 0, coolAt: 0, expiryMinutes: minutes };
  try {
    const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
    if (!existsSync(dbPath)) return { ...base, cold: true };
    if (hasRunningFn({ appDataDir, now: nowMs })) return { ...base, reason: 'running' };
    const latest = readSummariesFn({ appDataDir, limit: 1 });
    const lastActivityMs = Number(latest?.[0]?.lastModifiedMs || 0);
    const coolAt = lastActivityMs > 0 ? lastActivityMs + minutes * 60 * 1000 : 0;
    if (lastActivityMs > 0 && nowMs < coolAt) return { ...base, reason: 'warm', lastActivityMs, coolAt };
    return { ...base, cold: true, lastActivityMs, coolAt };
  } catch {
    return { ...base, reason: 'read_failed' };
  }
}
