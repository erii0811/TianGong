/**
 * 天工 DSH（@erii0811/tiangong-dsh）可配置模型价格表、成本估算与数值格式化（M2 Wave 0 冻结）
 * - 纯 JS、零 Node 专属依赖、零第三方依赖，Host 与 Client 共用。
 * - 默认成本估算关闭（`usage.costEnabled === false`），开启后按用户配置价格表按百万 Token 分桶估算并清晰标注。
 */

import { DEFAULT_PRICE_TABLE } from '../shared/constants.mjs';
import { normalizeTokenBuckets, sumTotalTokens } from './types.mjs';

const TOKENS_PER_MILLION = 1_000_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 支持的常用货币符号（未列举的货币直接输出币种代码前缀） */
export const CURRENCY_SYMBOLS = Object.freeze({
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  JPY: '¥',
  GBP: '£',
  HKD: 'HK$',
});

/** 内置可一键套用的 DeepSeek 官方参考价格预设（CNY / USD，仅作可编辑参考，默认关闭） */
export const DEEPSEEK_PRICE_PRESETS = Object.freeze({
  CNY: Object.freeze({
    currency: 'CNY',
    models: DEFAULT_PRICE_TABLE,
  }),
  USD: Object.freeze({
    currency: 'USD',
    models: Object.freeze({
      'deepseek-chat': Object.freeze({
        inputPer1M: 0.27,
        cacheHitPer1M: 0.07,
        cacheWritePer1M: 0.27,
        outputPer1M: 1.1,
      }),
      'deepseek-reasoner': Object.freeze({
        inputPer1M: 0.55,
        cacheHitPer1M: 0.14,
        cacheWritePer1M: 0.55,
        outputPer1M: 2.19,
      }),
      'deepseek-flash': Object.freeze({
        inputPer1M: 0.14,
        cacheHitPer1M: 0.03,
        cacheWritePer1M: 0.14,
        outputPer1M: 0.28,
      }),
    }),
  }),
});

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toValidRate(value) {
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 && num <= 1e6 ? num : null;
}

function isUnsetRate(value) {
  return value === null || value === undefined || (typeof value === 'string' && !value.trim());
}

/** 校验并归一化单个模型价格条目，非法条目返回 `null` */
export function normalizePriceSpec(raw) {
  if (!isPlainRecord(raw)) return null;
  const inputPer1M = toValidRate(raw.inputPer1M);
  if (inputPer1M === null) return null;
  const cacheHitPer1M = isUnsetRate(raw.cacheHitPer1M) ? inputPer1M : toValidRate(raw.cacheHitPer1M);
  const cacheWritePer1M = isUnsetRate(raw.cacheWritePer1M) ? inputPer1M : toValidRate(raw.cacheWritePer1M);
  const outputPer1M = toValidRate(raw.outputPer1M);
  if (cacheHitPer1M === null || cacheWritePer1M === null || outputPer1M === null) {
    return null;
  }
  return {
    inputPer1M,
    cacheHitPer1M,
    cacheWritePer1M,
    outputPer1M,
  };
}

/** 清理模型 ID（去除 `provider/` 或 `provider:` 前缀的匹配辅助） */
function stripProviderPrefix(modelId) {
  const s = String(modelId || '').trim();
  if (!s) return '';
  const slashIdx = s.lastIndexOf('/');
  if (slashIdx >= 0 && slashIdx < s.length - 1) {
    return s.slice(slashIdx + 1).trim();
  }
  const colonIdx = s.indexOf(':');
  if (colonIdx > 0 && colonIdx < s.length - 1) {
    return s.slice(colonIdx + 1).trim();
  }
  return s;
}

/**
 * 在用户配置价格表中解析模型价格条目：
 * 1. 精确匹配原键；
 * 2. 大小写不敏感精确匹配；
 * 3. 去 provider 前缀匹配（如 `deepseek/deepseek-chat` -> `deepseek-chat`）；
 * 4. 最长前缀族匹配（如 `deepseek-chat-202601` 命中 `deepseek-chat`，仅接受 `-`/`@`/`_`/`:` 分隔边界，防误匹配）。
 * 均未命中返回 `null`（不伪造价格）。
 */
export function resolveModelPrice(modelId, priceTable) {
  if (typeof modelId !== 'string' || !modelId.trim() || !isPlainRecord(priceTable)) {
    return null;
  }
  const raw = modelId.trim();
  if (!FORBIDDEN_KEYS.has(raw) && Object.hasOwn(priceTable, raw)) {
    const direct = normalizePriceSpec(priceTable[raw]);
    if (direct) return { matchedKey: raw, spec: direct };
  }

  const rawLower = raw.toLowerCase();
  const bare = stripProviderPrefix(raw);
  const bareLower = bare.toLowerCase();

  let exactLowerMatch = null;
  let bareMatch = null;
  let bestPrefixMatch = null;

  for (const [key, value] of Object.entries(priceTable)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    const spec = normalizePriceSpec(value);
    if (!spec) continue;
    const keyLower = cleanKey.toLowerCase();

    if (keyLower === rawLower) {
      exactLowerMatch = { matchedKey: cleanKey, spec };
      break;
    }
    if (bareLower && keyLower === bareLower && !bareMatch) {
      bareMatch = { matchedKey: cleanKey, spec };
      continue;
    }
    const targets = bareLower && bareLower !== rawLower ? [rawLower, bareLower] : [rawLower];
    for (const target of targets) {
      if (
        target.length > keyLower.length
        && target.startsWith(keyLower)
        && /^[-_@:/]/.test(target.slice(keyLower.length))
      ) {
        if (!bestPrefixMatch || keyLower.length > bestPrefixMatch.matchedKey.length) {
          bestPrefixMatch = { matchedKey: cleanKey, spec };
        }
      }
    }
  }

  return exactLowerMatch ?? bareMatch ?? bestPrefixMatch ?? null;
}

/**
 * 按给定价格条目估算单个 Token 桶成本（返回非负浮点数，保留足够精度，由展示层四舍五入）。
 */
export function estimateBucketsCost(buckets, priceSpec) {
  const spec = normalizePriceSpec(priceSpec);
  if (!spec) return null;
  const b = normalizeTokenBuckets(buckets);
  const cost = (
    b.uncachedInputTokens * spec.inputPer1M
    + b.cacheReadTokens * spec.cacheHitPer1M
    + b.cacheWriteTokens * spec.cacheWritePer1M
    + b.outputTokens * spec.outputPer1M
  ) / TOKENS_PER_MILLION;
  return Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 1e6) / 1e6 : null;
}

/**
 * 对按模型聚合的桶映射估算总成本与分模型成本。
 * - 当 `usageSettings.costEnabled !== true` 时直接返回关闭态（`enabled: false, totalCost: null`）。
 * - 未命中价格表的模型记录在 `unpricedModels` 中并设置 `partial: true`，绝不静默伪造 0 价或隐藏缺失。
 */
export function estimateByModelCost(byModel, usageSettings) {
  const costEnabled = Boolean(usageSettings?.costEnabled);
  const currency = typeof usageSettings?.currency === 'string' && usageSettings.currency.trim()
    ? usageSettings.currency.trim().toUpperCase()
    : 'CNY';
  const priceTable = isPlainRecord(usageSettings?.priceTable) ? usageSettings.priceTable : {};

  if (!costEnabled) {
    let totalTokens = 0;
    if (isPlainRecord(byModel)) {
      for (const [key, buckets] of Object.entries(byModel)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        totalTokens += sumTotalTokens(buckets);
      }
    }
    return {
      enabled: false,
      currency,
      estimated: false,
      partial: false,
      totalCost: null,
      pricedTokens: 0,
      unpricedTokens: totalTokens,
      unpricedModels: [],
      byModelCost: {},
    };
  }

  let totalCost = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  const unpricedModels = [];
  const byModelCost = {};

  if (isPlainRecord(byModel)) {
    for (const [modelKey, rawBuckets] of Object.entries(byModel)) {
      if (FORBIDDEN_KEYS.has(modelKey)) continue;
      const buckets = normalizeTokenBuckets(rawBuckets);
      const tokens = sumTotalTokens(buckets);
      const resolved = resolveModelPrice(modelKey, priceTable);
      if (!resolved) {
        unpricedTokens += tokens;
        if (tokens > 0) unpricedModels.push(modelKey);
        byModelCost[modelKey] = {
          cost: null,
          priced: false,
          matchedPriceKey: null,
        };
        continue;
      }
      const cost = estimateBucketsCost(buckets, resolved.spec) ?? 0;
      totalCost += cost;
      pricedTokens += tokens;
      byModelCost[modelKey] = {
        cost,
        priced: true,
        matchedPriceKey: resolved.matchedKey,
      };
    }
  }

  const roundedTotal = Math.round(totalCost * 1e6) / 1e6;
  const hasAnyPriced = pricedTokens > 0 || unpricedModels.length === 0;

  return {
    enabled: true,
    currency,
    estimated: true,
    partial: unpricedModels.length > 0,
    totalCost: hasAnyPriced ? roundedTotal : null,
    pricedTokens,
    unpricedTokens,
    unpricedModels: unpricedModels.sort(),
    byModelCost,
  };
}

/** 获取指定预设币种的价格表深拷贝 */
export function getDeepSeekPricePreset(currency = 'CNY') {
  const key = String(currency || 'CNY').trim().toUpperCase();
  const preset = key === 'USD' ? DEEPSEEK_PRICE_PRESETS.USD : DEEPSEEK_PRICE_PRESETS.CNY;
  return {
    currency: preset.currency,
    priceTable: JSON.parse(JSON.stringify(preset.models)),
  };
}

/** 格式化估算成本（带币种符号与约等于提示由调用方拼接） */
export function formatCostDisplay(amount, currency = 'CNY') {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) {
    return '—';
  }
  const value = Math.max(0, Number(amount));
  const code = String(currency || 'CNY').trim().toUpperCase() || 'CNY';
  const symbol = CURRENCY_SYMBOLS[code];
  const prefix = symbol ?? `${code} `;
  if (value === 0) return `${prefix}0.00`;
  if (value < 0.01) return `${prefix}${value.toFixed(4)}`;
  if (value < 100) return `${prefix}${value.toFixed(2)}`;
  return `${prefix}${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 紧凑格式化 Token 数量（供侧栏角标、轮次行内条与 KPI 卡片统一口径） */
export function formatCompactTokens(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return '0';
  const intVal = Math.trunc(num);
  if (intVal < 1_000) return String(intVal);
  if (intVal < 10_000) return `${(intVal / 1_000).toFixed(1)}k`;
  if (intVal < 999_500) return `${Math.round(intVal / 1_000)}k`;
  if (intVal < 10_000_000) return `${(intVal / 1_000_000).toFixed(2)}M`;
  if (intVal < 1_000_000_000) return `${(intVal / 1_000_000).toFixed(1)}M`;
  return `${(intVal / 1_000_000_000).toFixed(2)}B`;
}

/** 精确千分位格式化 Token 数量（供 Tooltip 与详情表格） */
export function formatExactTokens(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return '0';
  return Math.trunc(num).toLocaleString('en-US');
}

/** 格式化毫秒耗时（`<1s` 显示 `ms`，`<60s` 显示 `1.2s`，`>=60s` 显示 `1m 12s`） */
export function formatDurationMs(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '0ms';
  if (num < 999.5) return `${Math.round(num)}ms`;
  const totalSec = Math.round(num / 1000);
  if (totalSec < 60) {
    const secFloat = num / 1000;
    return secFloat < 9.95 ? `${secFloat.toFixed(1)}s` : `${totalSec}s`;
  }
  const totalMins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMins < 60) return remSec > 0 ? `${totalMins}m ${remSec}s` : `${totalMins}m`;
  const hours = Math.floor(totalMins / 60);
  const remMin = totalMins % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

/** 格式化百分比（0..1 -> `86.4%`） */
export function formatPercent(ratio) {
  if (ratio === null || ratio === undefined || !Number.isFinite(Number(ratio))) {
    return '—';
  }
  const pct = Math.min(100, Math.max(0, Number(ratio) * 100));
  if (pct === 0) return '0%';
  if (pct === 100) return '100%';
  return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`;
}

/** 起止时间有据可查时才展示经过时间。分项之和可能含并行区间。 */
export function measureTurnTime(turn) {
  const { startedAt, endedAt } = turn ?? {};
  if (Number.isFinite(startedAt) && startedAt > 0 && Number.isFinite(endedAt) && endedAt > startedAt) {
    return { ms: endedAt - startedAt, key: 'turnTail.duration' };
  }
  const positive = value => Number.isFinite(value) && value > 0 ? value : 0;
  return { ms: positive(turn?.llmMs) + positive(turn?.toolMs), key: 'turnTail.cumulative' };
}

/** 工具按配对累计，时间并集只取投影明确记录的值。旧轮次的并集未知。 */
export function measureToolTime(turn) {
  const cumulativeMs = Number.isFinite(turn?.toolMs) && turn.toolMs >= 0 ? turn.toolMs : null;
  const union = turn?.toolUnionMs;
  const unionMs = cumulativeMs !== null && Number.isFinite(union) && union >= 0 && union <= cumulativeMs
    ? union : null;
  return { cumulativeMs, unionMs };
}
