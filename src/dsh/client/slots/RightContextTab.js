/**
 * 天工 DSH 单会话右侧栏「上下文」页签槽位（M2）
 * - 两阶段注册：
 *   1. 通过 `ctx.inject(['sidebarRightTabs'], ...)`（无 inject 时回退检查 `ctx.sidebarRightTabs`）注册页签元数据与引导项；
 *   2. 挂载 `sidebar.right.pane.tab` 主体与 `sidebar.right.pane.tab.title` 标题芯片。
 * - 零轮询订阅 DSH 原生投影（`contextPressure` / `contextBreakdown` / `tokenUsage` / `sessionStats` / `modelSelection`）
 *   以及天工自定义投影 `tiangongUsage`。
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
  computeReasoningShare,
  createZeroBuckets,
  normalizeModelSelectionView,
  normalizeReasoningEffort,
  normalizeReasoningTokens,
  normalizeTokenBuckets,
  sumTotalTokens,
} from '../../usage/types.mjs';
import {
  estimateByModelCost,
  formatCompactTokens,
  formatCostDisplay,
  formatDurationMs,
  formatExactTokens,
  formatPercent,
} from '../../usage/pricing.mjs';
import { createTranslator } from '../i18n.js';
import { TiangongSidebarIcon } from './PluginPage.js';

const h = React.createElement;
const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KNOWN_EFFORT_KEYS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', UNSPECIFIED_REASONING_EFFORT]);

function formatReasoningEffortLabel(effort, t) {
  const norm = normalizeReasoningEffort(effort);
  if (!norm) return t('contextTab.metricReasoningUnspecified');
  if (KNOWN_EFFORT_KEYS.has(norm)) {
    return t(`reasoning.effort.${norm}`);
  }
  return norm;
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

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toNonNegativeInt(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.trunc(num);
}

function toNonNegativeNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

function toPositiveNumberOrNull(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

function getService(target, key) {
  if (!target || typeof target !== 'object') return undefined;
  if (typeof target.get === 'function') {
    try {
      return target.get(key);
    } catch {
      return undefined;
    }
  }
  return target[key];
}

function disposeHandle(handle) {
  if (typeof handle === 'function') {
    handle();
  } else if (typeof handle?.dispose === 'function') {
    handle.dispose();
  }
}

function safeUseProjection(useProjection, key) {
  if (typeof useProjection !== 'function') return undefined;
  try {
    return useProjection(key);
  } catch {
    return undefined;
  }
}

function extractUsageBuckets(tokenUsage) {
  if (!isPlainRecord(tokenUsage)) return null;
  if (isPlainRecord(tokenUsage.totals)) {
    return normalizeTokenBuckets(tokenUsage.totals);
  }
  return normalizeTokenBuckets(tokenUsage);
}

function extractBreakdown(contextBreakdown) {
  if (!isPlainRecord(contextBreakdown)) return null;
  const raw = isPlainRecord(contextBreakdown.breakdown)
    ? contextBreakdown.breakdown
    : contextBreakdown;
  return {
    systemTokens: toNonNegativeInt(raw.systemTokens, 0),
    toolsTokens: toNonNegativeInt(raw.toolsTokens, 0),
    messageTokens: toNonNegativeInt(raw.messageTokens, 0),
  };
}

function summarizeTiangongUsageMetrics(tiangongUsage) {
  if (!isPlainRecord(tiangongUsage)) {
    return {
      turnCount: 0,
      stepCount: 0,
      llmMs: 0,
      toolMs: 0,
      reasoningTokens: 0,
      primaryModel: '',
      primaryReasoningEffort: '',
      recentTurns: [],
    };
  }

  const turnsMap = isPlainRecord(tiangongUsage.turns) ? tiangongUsage.turns : {};
  const turnEntries = [];
  let stepCountFromTurns = 0;
  let llmMsFromTurns = 0;
  let toolMsFromTurns = 0;
  let reasoningTokensFromTurns = 0;

  for (const [key, rec] of Object.entries(turnsMap)) {
    if (!isPlainRecord(rec)) continue;
    const turnNo = Number.isInteger(rec.turn) && rec.turn >= 0
      ? rec.turn
      : (/^\d+$/.test(key) ? Number(key) : null);
    if (turnNo === null) continue;
    stepCountFromTurns += toNonNegativeInt(rec.steps, 0);
    llmMsFromTurns += toNonNegativeNumber(rec.llmMs, 0);
    toolMsFromTurns += toNonNegativeNumber(rec.toolMs, 0);
    reasoningTokensFromTurns += normalizeReasoningTokens(rec.reasoningTokens, rec.outputTokens);
    turnEntries.push({ turnNo, rec });
  }
  turnEntries.sort((a, b) => b.turnNo - a.turnNo);

  const byModelMap = isPlainRecord(tiangongUsage.byModel) ? tiangongUsage.byModel : {};
  let stepCountFromModels = 0;
  let llmMsFromModels = 0;
  let toolMsFromModels = 0;
  let primaryModel = '';
  let primaryModelTokens = -1;

  for (const [modelKey, entry] of Object.entries(byModelMap)) {
    if (!isPlainRecord(entry)) continue;
    stepCountFromModels += toNonNegativeInt(entry.steps, 0);
    llmMsFromModels += toNonNegativeNumber(entry.llmMs, 0);
    toolMsFromModels += toNonNegativeNumber(entry.toolMs, 0);
    const tokens = sumTotalTokens(entry);
    if (tokens > primaryModelTokens) {
      primaryModelTokens = tokens;
      primaryModel = modelKey;
    }
  }

  const byReasoningMap = isPlainRecord(tiangongUsage.byReasoning) ? tiangongUsage.byReasoning : {};
  let primaryReasoningEffort = '';
  let primaryReasoningTokens = -1;
  for (const [effortKey, entry] of Object.entries(byReasoningMap)) {
    if (!isPlainRecord(entry)) continue;
    const cleanEffort = normalizeReasoningEffort(effortKey);
    if (!cleanEffort || cleanEffort === UNSPECIFIED_REASONING_EFFORT) continue;
    const tokens = sumTotalTokens(entry);
    if (tokens > primaryReasoningTokens) {
      primaryReasoningTokens = tokens;
      primaryReasoningEffort = cleanEffort;
    }
  }
  if (!primaryReasoningEffort && turnEntries.length > 0) {
    primaryReasoningEffort = normalizeReasoningEffort(turnEntries[0].rec?.reasoningEffort);
  }

  const topReasoningTokens = toNonNegativeInt(tiangongUsage.reasoningTokens, 0);

  return {
    turnCount: turnEntries.length,
    stepCount: Math.max(stepCountFromModels, stepCountFromTurns),
    llmMs: Math.max(llmMsFromModels, llmMsFromTurns),
    toolMs: Math.max(toolMsFromModels, toolMsFromTurns),
    reasoningTokens: Math.max(topReasoningTokens, reasoningTokensFromTurns),
    primaryModel,
    primaryReasoningEffort,
    recentTurns: turnEntries.slice(0, 5),
  };
}

/**
 * 单会话右侧栏「上下文」页签主体组件。
 */
export function RightContextTab({
  sessionId,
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

  const contextPressure = safeUseProjection(useProjection, 'contextPressure');
  const contextBreakdown = safeUseProjection(useProjection, 'contextBreakdown');
  const tokenUsage = safeUseProjection(useProjection, 'tokenUsage');
  const sessionStats = safeUseProjection(useProjection, 'sessionStats');
  const modelSelection = safeUseProjection(useProjection, 'modelSelection');
  const tiangongUsage = safeUseProjection(useProjection, USAGE_PROJECTION_KEY);

  const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleanSessionId) {
    return h(
      'div',
      { className: 'tg-dsh-ctxRoot' },
      h(
        'div',
        { className: 'tg-dsh-ctxEmpty' },
        h('strong', { className: 'tg-dsh-ctxTitle' }, t('contextTab.noSessionTitle')),
        h('p', { className: 'tg-dsh-ctxHint' }, t('contextTab.noSessionDesc')),
      ),
    );
  }

  const used = toNonNegativeNumber(
    contextPressure?.projectedTokens
      ?? contextPressure?.pressureTokens
      ?? contextPressure?.surfaceTokens
      ?? 0,
    0,
  );
  const windowLimit = toPositiveNumberOrNull(contextPressure?.contextWindow);
  const ratio = windowLimit !== null ? Math.min(1, Math.max(0, used / windowLimit)) : null;
  const pressureLevel = ratio === null
    ? 'normal'
    : (ratio >= 0.85 ? 'high' : ratio >= 0.65 ? 'warn' : 'normal');
  const pressureText = pressureLevel === 'high'
    ? t('contextTab.pressureHigh')
    : (pressureLevel === 'warn' ? t('contextTab.pressureWarn') : t('contextTab.pressureNormal'));
  const remaining = windowLimit !== null ? Math.max(0, windowLimit - used) : null;

  const breakdown = extractBreakdown(contextBreakdown);
  const systemTokens = breakdown?.systemTokens ?? 0;
  const toolsTokens = breakdown?.toolsTokens ?? 0;
  const messageTokens = breakdown?.messageTokens ?? 0;
  const breakdownTotal = systemTokens + toolsTokens + messageTokens;

  const builtinBuckets = extractUsageBuckets(tokenUsage);
  const tgBuckets = isPlainRecord(tiangongUsage?.totals)
    ? normalizeTokenBuckets(tiangongUsage.totals)
    : null;
  const usageBuckets = (builtinBuckets && sumTotalTokens(builtinBuckets) > 0)
    ? builtinBuckets
    : (tgBuckets ?? builtinBuckets ?? createZeroBuckets());
  const totalTokens = sumTotalTokens(usageBuckets);
  const cacheHitRate = computeCacheHitRate(usageBuckets);

  const tgMetrics = summarizeTiangongUsageMetrics(tiangongUsage);
  const turns = toNonNegativeInt(sessionStats?.turns, tgMetrics.turnCount);
  const steps = toNonNegativeInt(sessionStats?.steps, tgMetrics.stepCount);
  const llmMs = toNonNegativeNumber(sessionStats?.llmMs, tgMetrics.llmMs);
  const toolMs = toNonNegativeNumber(sessionStats?.toolMs, tgMetrics.toolMs);

  const dshSelection = normalizeModelSelectionView(modelSelection);
  const tgSelection = normalizeModelSelectionView(tiangongUsage?.modelSelection);
  const lastUsedSel = dshSelection?.lastUsed ?? tgSelection?.lastUsed ?? null;
  const nextSel = dshSelection?.next ?? tgSelection?.next ?? lastUsedSel;
  const activeSel = lastUsedSel ?? nextSel;

  const activeModel = (activeSel?.model && !FORBIDDEN_MODEL_KEYS.has(activeSel.model) ? activeSel.model : '')
    || (tgMetrics.primaryModel && tgMetrics.primaryModel !== 'unknown' ? tgMetrics.primaryModel : '');

  const tgMatchesLastUsedModel = Boolean(
    lastUsedSel
    && tgSelection?.lastUsed?.model
    && tgSelection.lastUsed.model === lastUsedSel.model
    && (!lastUsedSel.provider || !tgSelection.lastUsed.provider || tgSelection.lastUsed.provider === lastUsedSel.provider),
  );
  const lastUsedEffort = normalizeReasoningEffort(lastUsedSel?.reasoningEffort || '');
  const effectiveLastUsedEffort = normalizeReasoningEffort(
    lastUsedEffort
      || (tgMatchesLastUsedModel ? tgSelection?.lastUsed?.reasoningEffort : '')
      || '',
  );
  const tgMatchesActiveModel = Boolean(
    tgSelection?.lastUsed?.model && activeModel && tgSelection.lastUsed.model === activeModel,
  );
  const activeReasoningEffort = normalizeReasoningEffort(
    activeSel?.reasoningEffort
      || (tgMatchesActiveModel ? tgSelection?.lastUsed?.reasoningEffort : '')
      || tgMetrics.primaryReasoningEffort
      || '',
  );
  const activeEffortDefaulted = Boolean(
    activeSel?.reasoningEffortDefaulted
      || (!activeSel?.reasoningEffort && tgMatchesActiveModel && tgSelection?.lastUsed?.reasoningEffortDefaulted),
  );
  const activeEffortDisplay = activeReasoningEffort
    ? (activeEffortDefaulted
      ? `${formatReasoningEffortLabel(activeReasoningEffort, t)} (${t('reasoning.defaultSuffix')})`
      : formatReasoningEffortLabel(activeReasoningEffort, t))
    : t('contextTab.metricReasoningUnspecified');

  const nextEffort = normalizeReasoningEffort(nextSel?.reasoningEffort || '');
  const sameModelAndProvider = Boolean(
    lastUsedSel
    && nextSel
    && nextSel.model === lastUsedSel.model
    && (nextSel.provider || '') === (lastUsedSel.provider || ''),
  );
  const effortChanged = Boolean(
    lastUsedSel
    && nextSel
    && (
      lastUsedEffort
        ? nextEffort !== lastUsedEffort
        : Boolean(nextEffort && (!sameModelAndProvider || nextEffort !== effectiveLastUsedEffort))
    ),
  );
  const hasPendingSwitch = Boolean(
    lastUsedSel
    && nextSel
    && (!sameModelAndProvider || effortChanged),
  );
  const nextEffortLabel = nextEffort
    ? formatReasoningEffortLabel(nextEffort, t)
    : (effortChanged ? t('contextTab.metricReasoningUnspecified') : '');
  const nextSwitchTarget = hasPendingSwitch
    ? [nextSel.model, nextEffortLabel].filter(Boolean).join(' · ')
    : '';

  const reasoningTokens = normalizeReasoningTokens(
    tgMetrics.reasoningTokens,
    usageBuckets.outputTokens,
  );
  const reasoningShare = computeReasoningShare(reasoningTokens, usageBuckets.outputTokens);

  const hasAnyData = used > 0
    || breakdownTotal > 0
    || totalTokens > 0
    || turns > 0
    || steps > 0
    || llmMs > 0
    || toolMs > 0
    || tgMetrics.recentTurns.length > 0;

  if (!hasAnyData) {
    return h(
      'div',
      { className: 'tg-dsh-ctxRoot' },
      h(
        'div',
        { className: 'tg-dsh-ctxHeader' },
        h('h3', { className: 'tg-dsh-ctxTitle' }, t('contextTab.heading')),
        h(
          'div',
          { className: 'tg-dsh-ctxHeaderBadges' },
          h(
            'span',
            {
              className: 'tg-dsh-ctxModelBadge',
              title: activeModel || t('contextTab.metricModelUnknown'),
            },
            activeModel || t('contextTab.metricModelUnknown'),
          ),
          activeReasoningEffort
            ? h(
                'span',
                {
                  className: 'tg-dsh-ctxEffortBadge',
                  title: activeEffortDisplay,
                },
                t('reasoning.badgePrefix', { effort: activeEffortDisplay }),
              )
            : null,
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-ctxEmpty' },
        h('strong', { className: 'tg-dsh-ctxTitle' }, t('contextTab.emptyTitle')),
        h('p', { className: 'tg-dsh-ctxHint' }, t('contextTab.emptyDesc')),
      ),
    );
  }

  const breakdownItems = [
    { kind: 'system', label: t('contextTab.breakdownSystem'), tokens: systemTokens },
    { kind: 'tools', label: t('contextTab.breakdownTools'), tokens: toolsTokens },
    { kind: 'messages', label: t('contextTab.breakdownMessages'), tokens: messageTokens },
  ];

  const settings = settingsOverride ?? settingsState?.data;
  const safeModelKey = activeModel && !FORBIDDEN_MODEL_KEYS.has(activeModel) ? activeModel : 'unknown';
  const byModelInput = (isPlainRecord(tiangongUsage?.byModel) && Object.keys(tiangongUsage.byModel).length > 0)
    ? tiangongUsage.byModel
    : (totalTokens > 0 ? { [safeModelKey]: usageBuckets } : {});
  const costResult = estimateByModelCost(byModelInput, settings?.usage);

  const kvMetrics = [
    {
      key: 'total',
      label: t('contextTab.metricTotal'),
      value: formatCompactTokens(totalTokens),
      title: formatExactTokens(totalTokens),
    },
    {
      key: 'cacheHit',
      label: t('contextTab.metricCacheHit'),
      value: formatPercent(cacheHitRate),
    },
    {
      key: 'input',
      label: t('contextTab.metricInput'),
      value: formatCompactTokens(usageBuckets.uncachedInputTokens),
      title: formatExactTokens(usageBuckets.uncachedInputTokens),
    },
    {
      key: 'cacheRead',
      label: t('contextTab.metricCacheRead'),
      value: formatCompactTokens(usageBuckets.cacheReadTokens),
      title: formatExactTokens(usageBuckets.cacheReadTokens),
    },
    {
      key: 'cacheWrite',
      label: t('contextTab.metricCacheWrite'),
      value: formatCompactTokens(usageBuckets.cacheWriteTokens),
      title: formatExactTokens(usageBuckets.cacheWriteTokens),
    },
    {
      key: 'output',
      label: t('contextTab.metricOutput'),
      value: formatCompactTokens(usageBuckets.outputTokens),
      title: formatExactTokens(usageBuckets.outputTokens),
    },
    {
      key: 'turnsSteps',
      label: t('contextTab.metricTurnsSteps'),
      value: `${turns} / ${steps}`,
    },
    {
      key: 'latency',
      label: t('contextTab.metricLatency'),
      value: `${formatDurationMs(llmMs)} / ${formatDurationMs(toolMs)}`,
    },
    {
      key: 'model',
      label: t('contextTab.metricModel'),
      value: activeModel || t('contextTab.metricModelUnknown'),
      title: activeModel || t('contextTab.metricModelUnknown'),
    },
    {
      key: 'reasoningEffort',
      label: t('contextTab.metricReasoningEffort'),
      value: activeEffortDisplay,
      title: activeEffortDisplay,
    },
    ...(reasoningTokens > 0
      ? [{
          key: 'reasoningTokens',
          label: t('contextTab.metricReasoningTokens'),
          value: reasoningShare !== null
            ? `${formatCompactTokens(reasoningTokens)} (${formatPercent(reasoningShare)})`
            : formatCompactTokens(reasoningTokens),
          title: formatExactTokens(reasoningTokens),
        }]
      : []),
  ];

  return h(
    'div',
    { className: 'tg-dsh-ctxRoot' },
    h(
      'div',
      { className: 'tg-dsh-ctxHeader' },
      h('h3', { className: 'tg-dsh-ctxTitle' }, t('contextTab.heading')),
      h(
        'div',
        { className: 'tg-dsh-ctxHeaderBadges' },
        h(
          'span',
          {
            className: 'tg-dsh-ctxModelBadge',
            title: activeModel || t('contextTab.metricModelUnknown'),
          },
          activeModel || t('contextTab.metricModelUnknown'),
        ),
        activeReasoningEffort
          ? h(
              'span',
              {
                className: 'tg-dsh-ctxEffortBadge',
                title: activeEffortDisplay,
              },
              t('reasoning.badgePrefix', { effort: activeEffortDisplay }),
            )
          : null,
      ),
    ),
    hasPendingSwitch
      ? h(
          'p',
          { className: 'tg-dsh-ctxNextSwitch', role: 'status' },
          t('contextTab.nextSwitchBanner', { target: nextSwitchTarget }),
        )
      : null,
    h(
      'section',
      { className: 'tg-dsh-ctxSection' },
      h(
        'div',
        { className: 'tg-dsh-ctxSectionHeader' },
        h('h4', { className: 'tg-dsh-ctxSectionTitle' }, t('contextTab.occupancyTitle')),
        ratio !== null
          ? h(
              'span',
              {
                className: 'tg-dsh-badge tg-dsh-tabular',
                'data-level': pressureLevel,
              },
              `${t('contextTab.pressureLabel')}: ${pressureText} · ${formatPercent(ratio)}`,
            )
          : null,
      ),
      windowLimit !== null
        ? h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'tg-dsh-ctxBarTrack' },
              h('div', {
                className: 'tg-dsh-ctxBarFill',
                'data-level': pressureLevel,
                style: { width: `${(ratio * 100).toFixed(1)}%` },
              }),
            ),
            h(
              'div',
              { className: 'tg-dsh-ctxBarMeta tg-dsh-tabular' },
              h(
                'span',
                { title: `${formatExactTokens(used)} / ${formatExactTokens(windowLimit)}` },
                t('contextTab.occupancyUsed', {
                  used: formatCompactTokens(used),
                  window: formatCompactTokens(windowLimit),
                }),
              ),
              h(
                'span',
                { title: formatExactTokens(remaining) },
                t('contextTab.occupancyAvailable', {
                  remaining: formatCompactTokens(remaining),
                }),
              ),
            ),
          )
        : h(
            'p',
            {
              className: 'tg-dsh-ctxHint tg-dsh-tabular',
              title: formatExactTokens(used),
            },
            t('contextTab.occupancyUnknown', { used: formatCompactTokens(used) }),
          ),
    ),
    h(
      'section',
      { className: 'tg-dsh-ctxSection' },
      h(
        'div',
        { className: 'tg-dsh-ctxSectionHeader' },
        h('h4', { className: 'tg-dsh-ctxSectionTitle' }, t('contextTab.breakdownTitle')),
        breakdownTotal > 0
          ? h(
              'span',
              {
                className: 'tg-dsh-ctxHint tg-dsh-tabular',
                title: formatExactTokens(breakdownTotal),
              },
              formatCompactTokens(breakdownTotal),
            )
          : null,
      ),
      breakdownTotal > 0
        ? h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'tg-dsh-ctxStackBar' },
              breakdownItems
                .filter((item) => item.tokens > 0)
                .map((item) =>
                  h('div', {
                    key: item.kind,
                    className: 'tg-dsh-ctxStackSeg',
                    'data-kind': item.kind,
                    style: { width: `${((item.tokens / breakdownTotal) * 100).toFixed(2)}%` },
                    title: `${item.label}: ${formatExactTokens(item.tokens)} (${formatPercent(item.tokens / breakdownTotal)})`,
                  })),
            ),
            h(
              'div',
              { className: 'tg-dsh-ctxLegend' },
              breakdownItems.map((item) =>
                h(
                  'div',
                  {
                    key: item.kind,
                    className: 'tg-dsh-ctxLegendItem tg-dsh-tabular',
                    title: formatExactTokens(item.tokens),
                  },
                  h(
                    'span',
                    null,
                    h('span', {
                      className: 'tg-dsh-ctxLegendDot',
                      'data-kind': item.kind,
                      'aria-hidden': true,
                    }),
                    item.label,
                  ),
                  h(
                    'span',
                    null,
                    `${formatCompactTokens(item.tokens)} (${formatPercent(item.tokens / breakdownTotal)})`,
                  ),
                )),
            ),
          )
        : h('p', { className: 'tg-dsh-ctxHint' }, t('contextTab.breakdownEmpty')),
    ),
    h(
      'section',
      { className: 'tg-dsh-ctxSection' },
      h(
        'div',
        { className: 'tg-dsh-ctxSectionHeader' },
        h('h4', { className: 'tg-dsh-ctxSectionTitle' }, t('contextTab.usageTitle')),
      ),
      h(
        'div',
        { className: 'tg-dsh-ctxKvGrid' },
        kvMetrics.map((metric) =>
          h(
            'div',
            { key: metric.key, className: 'tg-dsh-ctxKvCell' },
            h('span', { className: 'tg-dsh-ctxKvLabel' }, metric.label),
            h(
              'strong',
              {
                className: 'tg-dsh-ctxKvVal tg-dsh-tabular',
                ...(metric.title ? { title: metric.title } : {}),
              },
              metric.value,
            ),
          )),
      ),
    ),
    h(
      'section',
      { className: 'tg-dsh-ctxSection' },
      h(
        'div',
        { className: 'tg-dsh-ctxSectionHeader' },
        h('h4', { className: 'tg-dsh-ctxSectionTitle' }, t('contextTab.costTitle')),
        costResult.enabled
          ? h(
              'div',
              { className: 'tg-dsh-memBadges' },
              h('span', { className: 'tg-dsh-badge' }, t('contextTab.costEstimatedTag')),
              costResult.partial
                ? h('span', { className: 'tg-dsh-badge' }, t('contextTab.costPartialTag'))
                : null,
            )
          : null,
      ),
      !costResult.enabled
        ? h('p', { className: 'tg-dsh-ctxHint' }, t('contextTab.costDisabledHint'))
        : costResult.totalCost === null
          ? h(
              'div',
              { className: 'tg-dsh-ctxCostRow' },
              h('span', { className: 'tg-dsh-ctxHint' }, t('contextTab.costUnpriced')),
            )
          : h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'tg-dsh-ctxCostRow' },
                h(
                  'strong',
                  { className: 'tg-dsh-ctxKvVal tg-dsh-tabular' },
                  formatCostDisplay(costResult.totalCost, costResult.currency),
                ),
              ),
              costResult.partial && costResult.unpricedModels.length > 0
                ? h(
                    'p',
                    { className: 'tg-dsh-ctxHint' },
                    `${t('contextTab.costUnpriced')}: ${costResult.unpricedModels.join(', ')}`,
                  )
                : null,
            ),
    ),
    tgMetrics.recentTurns.length > 0
      ? h(
          'section',
          { className: 'tg-dsh-ctxSection' },
          h(
            'div',
            { className: 'tg-dsh-ctxSectionHeader' },
            h('h4', { className: 'tg-dsh-ctxSectionTitle' }, t('contextTab.turnsRecentTitle')),
          ),
          h(
            'div',
            { className: 'tg-dsh-ctxTurnsList' },
            tgMetrics.recentTurns.map(({ turnNo, rec }) => {
              const turnTokens = sumTotalTokens(rec);
              const turnReasoningTokens = normalizeReasoningTokens(rec.reasoningTokens, rec.outputTokens);
              const turnEffort = normalizeReasoningEffort(rec.reasoningEffort);
              const turnCacheHit = computeCacheHitRate(rec);
              const turnDurationMs = toNonNegativeNumber(rec.llmMs, 0) + toNonNegativeNumber(rec.toolMs, 0);
              const summaryParts = [
                t('turnTail.tokens', { total: formatCompactTokens(turnTokens) }),
              ];
              if (turnEffort) {
                summaryParts.push(t('turnTail.reasoningEffort', { effort: formatReasoningEffortLabel(turnEffort, t) }));
              }
              if (turnReasoningTokens > 0) {
                summaryParts.push(t('turnTail.reasoningTokens', { tokens: formatCompactTokens(turnReasoningTokens) }));
              }
              if (turnCacheHit !== null) {
                summaryParts.push(t('turnTail.cacheHit', { rate: formatPercent(turnCacheHit) }));
              }
              if (turnDurationMs > 0) {
                summaryParts.push(formatDurationMs(turnDurationMs));
              }
              return h(
                'div',
                { key: String(turnNo), className: 'tg-dsh-ctxTurnItem tg-dsh-tabular' },
                h('span', null, t('contextTab.turnLabel', { turn: turnNo })),
                h(
                  'span',
                  { title: formatExactTokens(turnTokens) },
                  summaryParts.join(' · '),
                ),
              );
            }),
          ),
        )
      : null,
  );
}

/**
 * 安装 DSH 右侧栏「上下文」页签（`sidebarRightTabs` + `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`）。
 */
export function installRightContextTabSlot(
  ctx,
  {
    settingsController,
    t,
    localeStore,
  } = {},
) {
  const slots = getService(ctx, 'slots');
  if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
    return () => {};
  }

  const translate = typeof t === 'function' ? t : createTranslator(ctx);
  const activeLocaleStore = localeStore && typeof localeStore.subscribe === 'function'
    ? localeStore
    : FALLBACK_LOCALE_STORE;

  function BoundRightContextTab(slotProps) {
    React.useSyncExternalStore(
      activeLocaleStore.subscribe,
      activeLocaleStore.getSnapshot,
      activeLocaleStore.getSnapshot,
    );
    return h(RightContextTab, {
      ...(slotProps && typeof slotProps === 'object' ? slotProps : {}),
      settingsController,
      t: translate,
    });
  }

  function BoundRightContextTitle() {
    React.useSyncExternalStore(
      activeLocaleStore.subscribe,
      activeLocaleStore.getSnapshot,
      activeLocaleStore.getSnapshot,
    );
    return h(
      'span',
      { className: 'tg-dsh-ctxTabTitle' },
      h(TiangongSidebarIcon, { size: 14 }),
      h('span', null, translate('contextTab.title')),
    );
  }

  const tabMeta = {
    id: SLOTS.rightTabId,
    kind: SLOTS.rightTabKind,
    priority: 'extension',
    title: () => translate('contextTab.title'),
    guide: [{
      id: 'tiangong-context',
      order: 40,
      title: () => translate('contextTab.guideTitle'),
      description: () => translate('contextTab.guideDesc'),
      icon: TiangongSidebarIcon,
    }],
  };

  const disposers = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const handle of [...disposers].reverse()) {
      try {
        disposeHandle(handle);
      } catch {
        // Ensure remaining slot registrations still unwind cleanly.
      }
    }
  };

  try {
    if (typeof ctx?.inject === 'function') {
      let regCleanup = null;
      const clearReg = () => {
        const fn = regCleanup;
        regCleanup = null;
        if (fn) fn();
      };
      const fiber = ctx.inject(['sidebarRightTabs'], (rtCtx) => {
        if (cleaned) return undefined;
        const fromGet = typeof rtCtx?.get === 'function' ? getService(rtCtx, 'sidebarRightTabs') : undefined;
        const sidebarRightTabs = fromGet ?? (rtCtx !== ctx ? rtCtx?.sidebarRightTabs : undefined);
        if (typeof sidebarRightTabs?.register !== 'function') {
          return undefined;
        }
        const register = () => {
          if (cleaned) return () => {};
          const stop = sidebarRightTabs.register(tabMeta);
          regCleanup = () => disposeHandle(stop);
          return clearReg;
        };
        if (typeof rtCtx?.effect === 'function') {
          rtCtx.effect(register, 'tiangong-dsh: sidebarRightTabs');
          return undefined;
        }
        return register();
      });
      disposers.push(() => {
        disposeHandle(fiber);
        clearReg();
      });
    } else {
      const sidebarRightTabs = getService(ctx, 'sidebarRightTabs');
      if (typeof sidebarRightTabs?.register === 'function') {
        disposers.push(sidebarRightTabs.register(tabMeta));
      }
    }

    disposers.push(
      slots.inject('sidebar.right.pane.tab', () =>
        slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: SLOTS.rightTabId,
            locale: LOCALE_NAMESPACE,
          },
          BoundRightContextTab,
        )),
    );

    disposers.push(
      slots.inject('sidebar.right.pane.tab.title', () =>
        slots.register(
          {
            name: 'sidebar.right.pane.tab.title',
            key: SLOTS.rightTabId,
            locale: LOCALE_NAMESPACE,
          },
          BoundRightContextTitle,
        )),
    );
  } catch (err) {
    cleanup();
    throw err;
  }

  return cleanup;
}
