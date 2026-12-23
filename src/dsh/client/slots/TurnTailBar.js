/**
 * 天工 DSH 对话轮次行内用量微胶囊条（M2）
 * - 挂载至 `conversation.chat.turnTail`（id: SLOTS.turnTailId, scope: 'session'）。
 * - 零轮询订阅 `tiangongUsage` 投影，仅在启用且当轮存在真实 Token/耗时数据时渲染克制的 L2 行内微条。
 */

import * as React from 'react';
import {
  DEFAULT_PRICE_TABLE,
  LOCALE_NAMESPACE,
  MEMORY_LIMITS,
  SLOTS,
  createDefaultSettings,
} from '../../shared/constants.mjs';
import {
  UNSPECIFIED_REASONING_EFFORT,
  USAGE_PROJECTION_KEY,
  computeCacheHitRate,
  normalizeModelKey,
  normalizeReasoningEffort,
  normalizeReasoningTokens,
  sumPromptTokens,
  sumTotalTokens,
} from '../../usage/types.mjs';
import {
  estimateByModelCost,
  formatCompactTokens,
  formatCostDisplay,
  formatDurationMs,
  measureTurnTime,
  measureToolTime,
  formatExactTokens,
  formatPercent,
} from '../../usage/pricing.mjs';
import { createTranslator } from '../i18n.js';

const h = React.createElement;
const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KNOWN_EFFORT_KEYS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', UNSPECIFIED_REASONING_EFFORT]);

function formatEffortLabel(effort, t) {
  const norm = normalizeReasoningEffort(effort);
  if (!norm) return '';
  return KNOWN_EFFORT_KEYS.has(norm) ? t(`reasoning.effort.${norm}`) : norm;
}

function buildDefaultSettings() {
  if (typeof globalThis.structuredClone === 'function') {
    return createDefaultSettings();
  }
  return {
    memory: {
      enabled: true,
      injectIndex: true,
      maxIndexTokens: MEMORY_LIMITS.defaultMaxIndexTokens,
      remindersEnabled: true,
      mountLegacyTiangong: false,
      legacyTiangongPath: '',
    },
    ui: {
      sidebarTrailing: 'todayTokens',
      showTurnTail: true,
    },
    usage: {
      costEnabled: false,
      currency: 'CNY',
      priceTable: JSON.parse(JSON.stringify(DEFAULT_PRICE_TABLE)),
      balanceAlertThreshold: 0,
    },
    guards: {
      commandRetryEnabled: true,
      dangerousCommandEnabled: true,
      commitReviewEnabled: true,
    },
  };
}

const NOOP_SUBSCRIBE = () => () => {};
const DEFAULT_SETTINGS_SNAPSHOT = Object.freeze({
  status: 'idle',
  data: Object.freeze(buildDefaultSettings()),
});

const FALLBACK_SETTINGS_CONTROLLER = Object.freeze({
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => DEFAULT_SETTINGS_SNAPSHOT,
  ensureLoaded: () => {},
});

const FALLBACK_LOCALE_STORE = Object.freeze({
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => '',
});

function defaultTranslate(key) {
  return key;
}

function safeUseProjection(useProjection, key) {
  if (typeof useProjection !== 'function') return undefined;
  try {
    return useProjection(key);
  } catch {
    return undefined;
  }
}

function resolveTurnNumber(turn) {
  const raw = typeof turn === 'number'
    ? turn
    : (turn && typeof turn === 'object' && typeof turn.turn === 'number' ? turn.turn : null);
  if (raw === null || !Number.isInteger(raw) || raw < 0) return null;
  return raw;
}

/**
 * 单轮对话尾部行内用量条组件。
 */
export function TurnTailBar({
  turn,
  useProjection,
  settingsController,
  settings: settingsOverride,
  t: rawT,
}) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;
  const activeSettings = settingsController ?? FALLBACK_SETTINGS_CONTROLLER;

  const settingsState = React.useSyncExternalStore(
    activeSettings.subscribe,
    activeSettings.getSnapshot,
    activeSettings.getSnapshot,
  );

  React.useEffect(() => {
    activeSettings.ensureLoaded?.();
  }, [activeSettings]);

  const tiangongUsage = safeUseProjection(useProjection, USAGE_PROJECTION_KEY);

  const settings = settingsOverride ?? settingsState?.data;
  if (settings?.ui?.showTurnTail === false) return null;

  const turnNum = resolveTurnNumber(turn);
  if (turnNum === null) return null;

  const turnsMap = tiangongUsage && typeof tiangongUsage === 'object'
    && tiangongUsage.turns && typeof tiangongUsage.turns === 'object'
    ? tiangongUsage.turns
    : null;
  if (!turnsMap) return null;

  const turnKey = String(turnNum);
  const turnRecord = Object.hasOwn(turnsMap, turnKey)
    ? turnsMap[turnKey]
    : (Object.hasOwn(turnsMap, turnNum) ? turnsMap[turnNum] : null);
  if (!turnRecord || typeof turnRecord !== 'object') return null;

  const totalTokens = sumTotalTokens(turnRecord);
  const { ms: durationMs, key: durationKey } = measureTurnTime(turnRecord);
  if (totalTokens <= 0 && durationMs <= 0) return null;

  const items = [];

  if (totalTokens > 0) {
    const promptTokens = sumPromptTokens(turnRecord);
    const outputTokens = Math.max(0, Math.trunc(Number(turnRecord.outputTokens) || 0));
    const ioSplit = t('turnTail.ioSplit', {
      input: formatExactTokens(promptTokens),
      output: formatExactTokens(outputTokens),
    });
    items.push({
      kind: 'item',
      key: 'tokens',
      text: t('turnTail.tokens', { total: formatCompactTokens(totalTokens) }),
      title: `${formatExactTokens(totalTokens)} tok · ${ioSplit}`,
    });
  }

  const turnReasoningTokens = normalizeReasoningTokens(turnRecord.reasoningTokens, turnRecord.outputTokens);
  if (turnReasoningTokens > 0) {
    items.push({
      kind: 'item',
      key: 'reasoningTokens',
      text: t('turnTail.reasoningTokens', { tokens: formatCompactTokens(turnReasoningTokens) }),
      title: formatExactTokens(turnReasoningTokens),
    });
  }

  const turnEffort = normalizeReasoningEffort(turnRecord.reasoningEffort);
  if (turnEffort && turnEffort !== UNSPECIFIED_REASONING_EFFORT) {
    const label = formatEffortLabel(turnEffort, t);
    items.push({
      kind: 'badge',
      key: 'reasoningEffort',
      text: t('turnTail.reasoningEffort', { effort: label }),
      title: label,
    });
  }

  const cacheHitRate = computeCacheHitRate(turnRecord);
  if (cacheHitRate !== null) {
    items.push({
      kind: 'item',
      key: 'cache',
      text: t('turnTail.cacheHit', { rate: formatPercent(cacheHitRate) }),
    });
  }

  const { cumulativeMs, unionMs } = measureToolTime(turnRecord);
  if (durationMs > 0) {
    items.push({
      kind: 'item',
      key: 'duration',
      text: t(durationKey, { time: formatDurationMs(durationMs) }),
      title: cumulativeMs > 0 ? t(unionMs === null ? 'turnTail.toolSum' : 'turnTail.toolOverlap', {
        sum: formatDurationMs(cumulativeMs), union: unionMs === null ? '' : formatDurationMs(unionMs),
      }) : undefined,
    });
  }

  const retries = Number.isFinite(Number(turnRecord.retries)) && Number(turnRecord.retries) > 0
    ? Math.trunc(Number(turnRecord.retries))
    : 0;
  if (retries > 0) {
    items.push({
      kind: 'badge',
      key: 'retries',
      text: t('turnTail.retries', { count: retries }),
    });
  }

  if (settings?.usage?.costEnabled === true && totalTokens > 0) {
    const rawModelKey = normalizeModelKey(turnRecord.model, turnRecord.provider);
    const modelKey = FORBIDDEN_MODEL_KEYS.has(rawModelKey) ? 'unknown' : rawModelKey;
    const costResult = estimateByModelCost({ [modelKey]: turnRecord }, settings.usage);
    if (costResult.enabled && !costResult.partial && costResult.totalCost !== null && costResult.pricedTokens > 0) {
      items.push({
        kind: 'item',
        key: 'cost',
        text: t('turnTail.estimatedCost', {
          cost: formatCostDisplay(costResult.totalCost, costResult.currency),
        }),
      });
    }
  }

  if (items.length === 0) return null;

  const children = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (i > 0) {
      children.push(
        h('span', {
          key: `dot-${item.key}`,
          className: 'tg-dsh-turnTailDot',
          'aria-hidden': true,
        }),
      );
    }
    children.push(
      h(
        'span',
        {
          key: item.key,
          className: item.kind === 'badge' ? 'tg-dsh-turnTailBadge' : 'tg-dsh-turnTailItem',
          ...(item.title ? { title: item.title } : {}),
        },
        item.text,
      ),
    );
  }

  return h(
    'div',
    {
      className: 'tg-dsh-turnTail tg-dsh-tabular',
      role: 'note',
      'aria-label': t('turnTail.ariaLabel'),
    },
    children,
  );
}

/**
 * 安装 DSH `conversation.chat.turnTail` 槽位，返回幂等清理函数。
 */
export function installTurnTailBarSlot(
  ctx,
  {
    settingsController,
    t,
    localeStore,
  } = {},
) {
  const slots = typeof ctx?.get === 'function' ? ctx.get('slots') : ctx?.slots;
  if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
    return () => {};
  }

  const translate = typeof t === 'function' ? t : createTranslator(ctx);
  const activeLocaleStore = localeStore && typeof localeStore.subscribe === 'function'
    ? localeStore
    : FALLBACK_LOCALE_STORE;

  function BoundTurnTailBar(slotProps) {
    React.useSyncExternalStore(
      activeLocaleStore.subscribe,
      activeLocaleStore.getSnapshot,
      activeLocaleStore.getSnapshot,
    );
    return h(TurnTailBar, {
      ...(slotProps && typeof slotProps === 'object' ? slotProps : {}),
      settingsController,
      t: translate,
    });
  }

  const stop = slots.inject('conversation.chat.turnTail', () =>
    slots.register(
      {
        name: 'conversation.chat.turnTail',
        id: SLOTS.turnTailId,
        order: 20,
        locale: LOCALE_NAMESPACE,
      },
      BoundTurnTailBar,
    ));

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (typeof stop === 'function') {
      stop();
    } else if (typeof stop?.dispose === 'function') {
      stop.dispose();
    }
  };
}
