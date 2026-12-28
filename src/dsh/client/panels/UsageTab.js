/**
 * 天工 DSH 用量洞察主页签组件（M2）
 * - 展示跨会话 1d / 7d / 30d / all Token 汇总、缓存命中率、会话轮次与可选估算成本（默认关闭）。
 * - 内置纯 SVG 90 天活动热力图（100% --dsw-alias-* CSS 变量适配浅/深主题）、按模型分布筛选与跨会话排行搜索。
 * - 严格遵守 React 7 原语约束、180ms 防闪烁延迟、AbortController + requestSeq 竞态防护与四态完备。
 */

import * as React from 'react';
import { RPC_CHANNELS } from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';
import {
  HEATMAP_DAYS,
  UNSPECIFIED_REASONING_EFFORT,
  USAGE_ERROR_CODES,
  USAGE_RANGES,
  USAGE_RPC_METHODS,
  USAGE_SORT_KEYS,
  buildRecentDayKeys,
  computeReasoningShare,
  formatLocalDayKey,
  normalizeReasoningEffort,
  normalizeReasoningTokens,
  sumPromptTokens,
  sumTotalTokens,
} from '../../usage/types.mjs';
import {
  formatCompactTokens,
  formatCostDisplay,
  formatDurationMs,
  formatExactTokens,
  formatPercent,
} from '../../usage/pricing.mjs';

const h = React.createElement;
const KNOWN_EFFORT_KEYS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', UNSPECIFIED_REASONING_EFFORT]);

function formatEffortDisplay(effort, t) {
  const norm = normalizeReasoningEffort(effort);
  if (!norm || norm === UNSPECIFIED_REASONING_EFFORT) {
    return t('reasoning.effort.unspecified');
  }
  return KNOWN_EFFORT_KEYS.has(norm) ? t(`reasoning.effort.${norm}`) : norm;
}

const LOADING_DELAY_MS = 180;
const SEARCH_DEBOUNCE_MS = 250;
const DEFAULT_RANKING_LIMIT = 50;

const HEATMAP_CELL = 12;
const HEATMAP_GAP = 3;
const HEATMAP_STEP = HEATMAP_CELL + HEATMAP_GAP;
const HEATMAP_PAD = 2;

function safeSetTimeout(fn, delayMs) {
  if (typeof globalThis.setTimeout === 'function') {
    return globalThis.setTimeout(fn, delayMs);
  }
  return null;
}

function safeClearTimeout(timerId) {
  if (timerId !== null && timerId !== undefined && typeof globalThis.clearTimeout === 'function') {
    globalThis.clearTimeout(timerId);
  }
}

function defaultTranslate(key) {
  return key;
}

function unwrapRpcResult(response, fallbackMessage = 'Request failed') {
  if (response && typeof response === 'object') {
    if (response.ok === false) {
      const err = new Error(response.error?.message || fallbackMessage);
      err.code = response.error?.code || 'tiangong/rpc-error';
      err.details = response.error?.details && typeof response.error.details === 'object'
        ? response.error.details
        : {};
      throw err;
    }
    if (response.ok === true && Object.hasOwn(response, 'value')) {
      return response.value;
    }
  }
  return response;
}

function formatUsageError(err, t) {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'tiangong/unreachable' || code === 'tiangong/no-connection') {
    return t('usage.error.unreachable');
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  return msg || t('usage.state.errorTitle');
}

function formatDateTimeShort(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '';
  const d = new Date(num);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

function parseDayWeekday(dayKey) {
  const parts = String(dayKey || '').split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return 0;
  const d = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  if (Number.isNaN(d.getTime())) return 0;
  return d.getDay();
}

function buildTodaySyncPayload(data, range, settings) {
  if (!data || typeof data !== 'object') return null;
  const todayKey = formatLocalDayKey(Date.now());
  if (data.today && typeof data.today === 'object') {
    return data.today.dayKey === todayKey ? data.today : null;
  }

  const days = Array.isArray(data.heatmap?.days) ? data.heatmap.days : [];
  const todayDay = days.find((d) => d?.dayKey === todayKey) ?? null;

  if (range === '1d' && data.summary && typeof data.summary === 'object') {
    const summary = data.summary;
    const totals = {
      uncachedInputTokens: Number(summary.totals?.uncachedInputTokens || 0),
      outputTokens: Number(summary.totals?.outputTokens || 0),
      cacheReadTokens: Number(summary.totals?.cacheReadTokens || 0),
      cacheWriteTokens: Number(summary.totals?.cacheWriteTokens || 0),
    };
    return {
      dayKey: todayKey,
      totals,
      totalTokens: Number(summary.totalTokens ?? sumTotalTokens(totals)),
      sessionCount: Number(summary.sessionCount || 0),
      turnCount: Number(summary.turnCount || 0),
      stepCount: Number(summary.stepCount || 0),
      cacheHitRate: summary.cacheHitRate ?? null,
      cost: summary.cost && typeof summary.cost === 'object'
        ? summary.cost
        : {
            enabled: Boolean(data.costEnabled ?? settings?.usage?.costEnabled),
            currency: String(data.currency || settings?.usage?.currency || 'CNY'),
            estimated: Boolean(data.costEnabled ?? settings?.usage?.costEnabled),
            partial: false,
            totalCost: null,
            unpricedModels: [],
          },
      generatedAt: Number(data.meta?.generatedAt) || Date.now(),
    };
  }

  if (!todayDay) return null;
  const totals = {
    uncachedInputTokens: Number(todayDay.uncachedInputTokens || 0),
    outputTokens: Number(todayDay.outputTokens || 0),
    cacheReadTokens: Number(todayDay.cacheReadTokens || 0),
    cacheWriteTokens: Number(todayDay.cacheWriteTokens || 0),
  };
  const prompt = sumPromptTokens(totals);
  const costEnabled = Boolean(data.costEnabled ?? settings?.usage?.costEnabled);
  return {
    dayKey: todayKey,
    totals,
    totalTokens: Number(todayDay.totalTokens ?? sumTotalTokens(totals)),
    sessionCount: Number(todayDay.sessionCount || 0),
    turnCount: Number(todayDay.turns || 0),
    stepCount: Number(todayDay.steps || 0),
    cacheHitRate: prompt > 0 ? Math.min(1, Math.max(0, totals.cacheReadTokens / prompt)) : null,
    cost: {
      enabled: costEnabled,
      currency: String(data.currency || settings?.usage?.currency || 'CNY'),
      estimated: costEnabled,
      partial: false,
      totalCost: null,
      unpricedModels: [],
    },
    generatedAt: Number(data.meta?.generatedAt) || Date.now(),
    partialFromHeatmap: true,
  };
}

function clampHeatLevel(day, maxTokens) {
  const raw = Number(day?.level);
  if (Number.isInteger(raw) && raw >= 0 && raw <= 4) {
    return raw;
  }
  const tokens = Number(day?.totalTokens || 0);
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  const peak = Number(maxTokens || 0);
  if (!Number.isFinite(peak) || peak <= 0) return 1;
  const ratio = tokens / peak;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function formatThresholdNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return '0';
  return Number.isInteger(num)
    ? num.toLocaleString('en-US')
    : num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function formatSignedBalance(amount, currency) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return '—';
  if (num < 0) {
    return `-${formatCostDisplay(Math.abs(num), currency)}`;
  }
  return formatCostDisplay(num, currency);
}

function parseOptionalFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function normalizeBalancePayload(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const available = obj.available === true;
  const rawWallets = available && Array.isArray(obj.wallets) ? obj.wallets : [];
  const wallets = [];
  for (const w of rawWallets) {
    if (!w || typeof w !== 'object') continue;
    const currency = typeof w.currency === 'string' && w.currency.trim()
      ? w.currency.trim().toUpperCase()
      : 'CNY';
    const totalBalance = parseOptionalFiniteNumber(w.totalBalance);
    if (totalBalance === null) continue;
    wallets.push({
      currency,
      totalBalance,
      grantedBalance: parseOptionalFiniteNumber(w.grantedBalance),
      toppedUpBalance: parseOptionalFiniteNumber(w.toppedUpBalance),
    });
  }
  const thresholdNum = parseOptionalFiniteNumber(obj.threshold);
  return {
    available,
    wallets,
    threshold: thresholdNum !== null && thresholdNum >= 0 ? thresholdNum : null,
    reason: typeof obj.reason === 'string' ? obj.reason.trim() : '',
    fetchedAt: Number(obj.fetchedAt) || 0,
  };
}

export function UsageTab({
  ctx,
  connection,
  settings,
  t: rawT,
  onTodaySync,
  onOpenSession,
}) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;

  const [range, setRange] = React.useState('7d');
  const [sortBy, setSortBy] = React.useState('tokens');
  const [searchInput, setSearchInput] = React.useState('');
  const [appliedQuery, setAppliedQuery] = React.useState('');
  const [selectedModel, setSelectedModel] = React.useState('');
  const [selectedReasoningEffort, setSelectedReasoningEffort] = React.useState('');
  const [selectedDayKey, setSelectedDayKey] = React.useState('');
  const [reloadToken, setReloadToken] = React.useState(0);

  const [overviewState, setOverviewState] = React.useState({
    data: null,
    hasLoaded: false,
  });
  const [loading, setLoading] = React.useState(false);
  const [showLoading, setShowLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState(null);

  const [balanceState, setBalanceState] = React.useState({
    available: false,
    wallets: [],
    threshold: null,
    reason: '',
    fetchedAt: 0,
    hasLoaded: false,
  });
  const [balanceLoading, setBalanceLoading] = React.useState(false);
  const [balanceShowLoading, setBalanceShowLoading] = React.useState(false);
  const [balanceError, setBalanceError] = React.useState(null);
  const [balanceReloadToken, setBalanceReloadToken] = React.useState(0);
  const [directoryId, setDirectoryId] = React.useState('');
  const [heatMetric, setHeatMetric] = React.useState('tokens');

  const mountedRef = React.useRef(true);
  const reqSeqRef = React.useRef(0);
  const abortRef = React.useRef(null);
  const loadingTimerRef = React.useRef(null);
  const searchTimerRef = React.useRef(null);
  const searchInputRef = React.useRef('');
  const nextForceRefreshRef = React.useRef(false);
  const balanceSeqRef = React.useRef(0);
  const balanceAbortRef = React.useRef(null);
  const balanceLoadingTimerRef = React.useRef(null);
  const balanceForceRefreshRef = React.useRef(false);
  const prevSettingsThresholdRef = React.useRef(settings?.usage?.balanceAlertThreshold);
  const settingsThresholdOverrideRef = React.useRef(false);
  const onTodaySyncRef = React.useRef(onTodaySync);
  onTodaySyncRef.current = onTodaySync;

  const settingsThresholdProp = settings?.usage?.balanceAlertThreshold;
  if (!Object.is(prevSettingsThresholdRef.current, settingsThresholdProp)) {
    prevSettingsThresholdRef.current = settingsThresholdProp;
    settingsThresholdOverrideRef.current = true;
  }

  const usageConfig = settings?.usage;
  const lastUsage = React.useRef(null);
  if (!lastUsage.current || lastUsage.current.value !== usageConfig) {
    lastUsage.current = { value: usageConfig, key: JSON.stringify(usageConfig ?? null) };
  }
  const usageSettingsKey = lastUsage.current.key;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      safeClearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
      safeClearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
      balanceAbortRef.current?.abort();
      balanceAbortRef.current = null;
      safeClearTimeout(balanceLoadingTimerRef.current);
      balanceLoadingTimerRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    if (typeof ctx?.on !== 'function') return undefined;
    const off = ctx.on('account-ui/change', (_, reset) => {
      if (!reset || !mountedRef.current) return;
      balanceSeqRef.current++;
      balanceAbortRef.current?.abort();
      setBalanceState({ available: false, wallets: [], fetchedAt: 0, hasLoaded: false });
      balanceForceRefreshRef.current = true;
      setBalanceReloadToken(token => token + 1);
    });
    return typeof off === 'function' ? off : undefined;
  }, [ctx]);

  React.useEffect(() => {
    balanceSeqRef.current += 1;
    const seq = balanceSeqRef.current;

    balanceAbortRef.current?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    balanceAbortRef.current = controller;

    safeClearTimeout(balanceLoadingTimerRef.current);
    balanceLoadingTimerRef.current = null;

    const forceRefresh = balanceForceRefreshRef.current;
    balanceForceRefreshRef.current = false;

    setBalanceLoading(true);
    setBalanceError(null);
    if (typeof globalThis.setTimeout === 'function') {
      setBalanceShowLoading(false);
      balanceLoadingTimerRef.current = safeSetTimeout(() => {
        if (mountedRef.current && seq === balanceSeqRef.current) {
          setBalanceShowLoading(true);
        }
      }, LOADING_DELAY_MS);
    } else {
      setBalanceShowLoading(true);
    }

    void (async () => {
      try {
        const raw = await callTiangongRpc(
          connection,
          RPC_CHANNELS.usage,
          USAGE_RPC_METHODS.balance,
          { forceRefresh },
          controller?.signal,
        );
        if (!mountedRef.current || seq !== balanceSeqRef.current) return;
        const data = unwrapRpcResult(raw, 'Failed to load balance');
        const normalized = normalizeBalancePayload(data);
        setBalanceState({
          ...normalized,
          hasLoaded: true,
        });
      } catch (err) {
        if (
          !mountedRef.current
          || seq !== balanceSeqRef.current
          || controller?.signal?.aborted
          || err?.name === 'AbortError'
          || err?.code === USAGE_ERROR_CODES.CANCELLED
        ) {
          return;
        }
        if (
          err?.code === USAGE_ERROR_CODES.UNKNOWN_METHOD
          || err?.code === 'tiangong/unknown-method'
        ) {
          setBalanceState({
            available: false,
            wallets: [],
            threshold: null,
            reason: 'unknown_method',
            fetchedAt: Date.now(),
            hasLoaded: true,
          });
          return;
        }
        setBalanceError({
          code: typeof err?.code === 'string' ? err.code : 'tiangong/balance-load-failed',
          message: formatUsageError(err, t),
        });
      } finally {
        if (seq === balanceSeqRef.current) {
          safeClearTimeout(balanceLoadingTimerRef.current);
          balanceLoadingTimerRef.current = null;
          if (mountedRef.current) {
            setBalanceLoading(false);
            setBalanceShowLoading(false);
          }
        }
        if (balanceAbortRef.current === controller) {
          balanceAbortRef.current = null;
        }
      }
    })();
  }, [connection, balanceReloadToken]);

  React.useEffect(() => {
    reqSeqRef.current += 1;
    const seq = reqSeqRef.current;

    abortRef.current?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    abortRef.current = controller;

    safeClearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = null;

    const forceRefresh = nextForceRefreshRef.current;
    nextForceRefreshRef.current = false;

    setLoading(true);
    setLoadError(null);
    if (typeof globalThis.setTimeout === 'function') {
      setShowLoading(false);
      loadingTimerRef.current = safeSetTimeout(() => {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setShowLoading(true);
        }
      }, LOADING_DELAY_MS);
    } else {
      setShowLoading(true);
    }

    const cleanQuery = appliedQuery.trim();
    const payload = {
      range,
      sortBy,
      query: cleanQuery,
      ...(directoryId ? { directoryId } : {}),
      model: selectedModel,
      reasoningEffort: selectedReasoningEffort,
      limit: DEFAULT_RANKING_LIMIT,
      forceRefresh,
    };

    void (async () => {
      try {
        const raw = await callTiangongRpc(
          connection,
          RPC_CHANNELS.usage,
          USAGE_RPC_METHODS.overview,
          payload,
          controller?.signal,
        );
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        const data = unwrapRpcResult(raw, 'Failed to load usage overview');
        const normalizedData = data && typeof data === 'object' ? data : {};

        setOverviewState({
          data: normalizedData,
          hasLoaded: true,
        });

        if (!directoryId && typeof onTodaySyncRef.current === 'function') {
          const isUnfiltered = !cleanQuery && !selectedModel && !selectedReasoningEffort
            && !normalizedData.query && !normalizedData.model && !normalizedData.reasoningEffort;
          if (normalizedData.today || isUnfiltered) {
            const todayPayload = buildTodaySyncPayload(normalizedData, range, settings);
            if (todayPayload) {
              onTodaySyncRef.current(todayPayload);
            }
          }
        }
      } catch (err) {
        if (
          !mountedRef.current
          || seq !== reqSeqRef.current
          || controller?.signal?.aborted
          || err?.name === 'AbortError'
        ) {
          return;
        }
        setLoadError({
          code: typeof err?.code === 'string' ? err.code : 'tiangong/usage-load-failed',
          message: formatUsageError(err, t),
        });
      } finally {
        if (seq === reqSeqRef.current) {
          safeClearTimeout(loadingTimerRef.current);
          loadingTimerRef.current = null;
          if (mountedRef.current) {
            setLoading(false);
            setShowLoading(false);
          }
        }
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      }
    })();
  }, [
    connection,
    range,
    sortBy,
    appliedQuery,
    selectedModel,
    selectedReasoningEffort,
    directoryId,
    reloadToken,
    usageSettingsKey,
  ]);

  const triggerRefresh = (force = false) => {
    nextForceRefreshRef.current = Boolean(force);
    setReloadToken((n) => n + 1);
  };

  const triggerBalanceRefresh = (force = true) => {
    balanceForceRefreshRef.current = Boolean(force);
    setBalanceReloadToken((n) => n + 1);
  };

  const handleSearchChange = (value) => {
    searchInputRef.current = value;
    setSearchInput(value);
    safeClearTimeout(searchTimerRef.current);
    searchTimerRef.current = null;
    if (typeof globalThis.setTimeout === 'function') {
      searchTimerRef.current = safeSetTimeout(() => {
        if (mountedRef.current) {
          setAppliedQuery(value);
        }
      }, SEARCH_DEBOUNCE_MS);
    } else {
      setAppliedQuery(value);
    }
  };

  const handleClearFilters = () => {
    safeClearTimeout(searchTimerRef.current);
    searchTimerRef.current = null;
    searchInputRef.current = '';
    setSearchInput('');
    setAppliedQuery('');
    setSelectedModel('');
    setSelectedReasoningEffort('');
    setDirectoryId('');
    setSelectedDayKey('');
  };

  const data = (overviewState.data?.directoryId || '') === directoryId ? overviewState.data : null;
  const summary = data?.summary && typeof data.summary === 'object' ? data.summary : {};
  const totals = summary.totals && typeof summary.totals === 'object'
    ? summary.totals
    : {
        uncachedInputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
  const totalTokens = Number(summary.totalTokens ?? sumTotalTokens(totals));
  const promptTokens = Number(summary.promptTokens ?? sumPromptTokens(totals));
  const summaryReasoningTokens = normalizeReasoningTokens(summary.reasoningTokens, totals.outputTokens);
  const summaryReasoningShare = summary.unknownReasoningSteps > 0 ? null : summary.reasoningShare !== undefined
    ? summary.reasoningShare
    : computeReasoningShare(summaryReasoningTokens, totals.outputTokens);
  const cacheHitRate = summary.cacheHitRate !== undefined ? summary.cacheHitRate : null;

  const costObj = summary.cost && typeof summary.cost === 'object' ? summary.cost : {};
  const costEnabled = Boolean(
    costObj.enabled !== undefined
      ? costObj.enabled
      : (data?.costEnabled !== undefined ? data.costEnabled : settings?.usage?.costEnabled),
  );
  const currency = String(costObj.currency || data?.currency || settings?.usage?.currency || 'CNY');
  const unpricedModels = Array.isArray(costObj.unpricedModels) ? costObj.unpricedModels : [];

  const heatmapDays = Array.isArray(data?.heatmap?.days) && data.heatmap.days.length > 0
    ? data.heatmap.days
    : buildRecentDayKeys(HEATMAP_DAYS).map((dayKey) => ({
        dayKey,
        totalTokens: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        sessionCount: 0,
        level: 0,
      }));
  const heatmapMaxTokens = Number(data?.heatmap?.maxTokens || 0);
  const heatmapTotalTokens = Number(data?.heatmap?.totalTokens || 0);
  const heatmapActiveDays = Number(data?.heatmap?.activeDays || 0);
  const selectedDayObj = selectedDayKey
    ? heatmapDays.find((day) => day?.dayKey === selectedDayKey) ?? null
    : null;

  const models = Array.isArray(data?.models) ? data.models : [];
  const reasoningEfforts = Array.isArray(data?.reasoningEfforts) ? data.reasoningEfforts : [];
  const sessionsObj = data?.sessions && typeof data.sessions === 'object' ? data.sessions : {};
  const sessionItems = Array.isArray(sessionsObj.items) ? sessionsObj.items : [];
  const totalMatched = Number(sessionsObj.totalMatched ?? sessionItems.length);
  const totalIndexedSessions = Number(summary.totalIndexedSessions ?? 0);

  const directories = Array.isArray(data?.directories) ? data.directories : [];
  const hasAppliedFilters = Boolean(appliedQuery.trim() || selectedModel || selectedReasoningEffort || directoryId);
  const hasActiveFilters = Boolean(searchInput.trim() || hasAppliedFilters);
  const showInitialLoading = loading && showLoading && !overviewState.hasLoaded;
  const showRefreshingPill = loading && showLoading && overviewState.hasLoaded;
  const isCompletelyEmpty = overviewState.hasLoaded
    && !hasAppliedFilters
    && totalTokens === 0
    && heatmapTotalTokens === 0
    && sessionItems.length === 0
    && totalIndexedSessions === 0;
  const isFilterOnlyEmpty = overviewState.hasLoaded
    && hasAppliedFilters
    && totalTokens === 0
    && heatmapTotalTokens === 0
    && sessionItems.length === 0;

  const settingsThresholdNum = parseOptionalFiniteNumber(settings?.usage?.balanceAlertThreshold);
  const hasValidSettingsThreshold = settingsThresholdNum !== null && settingsThresholdNum >= 0;
  let activeBalanceThreshold = 0;
  if (settingsThresholdOverrideRef.current && hasValidSettingsThreshold) {
    activeBalanceThreshold = settingsThresholdNum;
  } else if (balanceState.hasLoaded && balanceState.threshold !== null && balanceState.threshold > 0) {
    activeBalanceThreshold = balanceState.threshold;
  } else if (hasValidSettingsThreshold && settingsThresholdNum > 0) {
    activeBalanceThreshold = settingsThresholdNum;
  } else if (balanceState.hasLoaded && balanceState.threshold !== null) {
    activeBalanceThreshold = balanceState.threshold;
  } else if (hasValidSettingsThreshold) {
    activeBalanceThreshold = settingsThresholdNum;
  }

  const renderBalanceSection = () => {
    const wallets = balanceState.wallets;
    const showInitialBalLoading = balanceLoading && balanceShowLoading && !balanceState.hasLoaded;
    const showRefreshingBal = balanceLoading && balanceShowLoading && balanceState.hasLoaded;

    return h(
      'div',
      { className: 'tg-dsh-balanceCard', 'aria-label': t('balance.title') },
      h(
        'div',
        { className: 'tg-dsh-balanceHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardTitleRow' },
          h('h3', { className: 'tg-dsh-cardTitle' }, t('balance.title')),
          showRefreshingBal
            ? h(
                'span',
                { className: 'tg-dsh-statusPill', role: 'status' },
                h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
                t('balance.refreshing'),
              )
            : null,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            disabled: balanceLoading,
            'aria-busy': balanceLoading ? 'true' : undefined,
            onClick: () => triggerBalanceRefresh(true),
          },
          balanceLoading ? t('balance.refreshing') : t('balance.refresh'),
        ),
      ),
      showInitialBalLoading
        ? h(
            'div',
            { className: 'tg-dsh-loadingBox', role: 'status' },
            h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
            h('span', null, t('balance.refreshing')),
          )
        : null,
      !showInitialBalLoading && balanceError
        ? h(
            'div',
            { className: 'tg-dsh-errorBox', role: 'alert' },
            h(
              'div',
              { className: 'tg-dsh-errorCopy' },
              h('strong', null, t('balance.errorTitle')),
              h('span', null, balanceError.message),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                disabled: balanceLoading,
                onClick: () => triggerBalanceRefresh(true),
              },
              t('balance.retry'),
            ),
          )
        : null,
      !showInitialBalLoading && balanceState.hasLoaded
        ? (!balanceState.available
            ? h(
                'div',
                { className: 'tg-dsh-balanceUnavailable' },
                h('strong', { className: 'tg-dsh-settingLabel' }, t('balance.unavailable')),
                h('span', { className: 'tg-dsh-fieldHint' }, t('balance.unavailableHint')),
              )
            : wallets.length === 0
              ? h(
                  'div',
                  { className: 'tg-dsh-balanceUnavailable' },
                  h('span', { className: 'tg-dsh-fieldHint' }, t('balance.empty')),
                )
              : h(
                  'div',
                  { className: 'tg-dsh-balanceWallets' },
                  wallets.map((wallet, idx) => {
                    const isLow = activeBalanceThreshold > 0 && wallet.totalBalance <= activeBalanceThreshold;
                    return h(
                      'div',
                      {
                        key: `${wallet.currency}-${idx}`,
                        className: 'tg-dsh-balanceWallet',
                        'data-low': isLow ? 'true' : 'false',
                      },
                      h(
                        'div',
                        { className: 'tg-dsh-balanceWalletHead' },
                        h('span', { className: 'tg-dsh-balanceCurrency tg-dsh-mono' }, wallet.currency),
                        h(
                          'div',
                          { className: 'tg-dsh-memBadges' },
                          activeBalanceThreshold > 0
                            ? h(
                                'span',
                                { className: 'tg-dsh-badge tg-dsh-tabular' },
                                t('balance.thresholdTag', {
                                  threshold: formatThresholdNumber(activeBalanceThreshold),
                                  currency: wallet.currency,
                                }),
                              )
                            : null,
                          isLow
                            ? h(
                                'span',
                                {
                                  className: 'tg-dsh-badge tg-dsh-balanceAlert',
                                  'data-level': 'warn',
                                  role: 'status',
                                },
                                t('balance.lowAlert'),
                              )
                            : null,
                        ),
                      ),
                      h(
                        'div',
                        { className: 'tg-dsh-balanceTotalRow' },
                        h('span', { className: 'tg-dsh-usageKpiLabel' }, t('balance.total')),
                        h(
                          'strong',
                          { className: 'tg-dsh-balanceTotal tg-dsh-mono tg-dsh-tabular' },
                          formatSignedBalance(wallet.totalBalance, wallet.currency),
                        ),
                      ),
                      h(
                        'div',
                        { className: 'tg-dsh-balanceMeta tg-dsh-tabular' },
                        wallet.grantedBalance !== null
                          ? h(
                              'span',
                              null,
                              `${t('balance.granted')}: ${formatSignedBalance(wallet.grantedBalance, wallet.currency)}`,
                            )
                          : null,
                        wallet.toppedUpBalance !== null
                          ? h(
                              'span',
                              null,
                              `${t('balance.toppedUp')}: ${formatSignedBalance(wallet.toppedUpBalance, wallet.currency)}`,
                            )
                          : null,
                      ),
                    );
                  }),
                ))
        : null,
    );
  };

  const renderHeatmapSection = () => {
    const bySessions = heatMetric === 'sessions';
    const startDow = parseDayWeekday(heatmapDays[0]?.dayKey);
    const totalCols = Math.max(1, Math.ceil((startDow + heatmapDays.length) / 7));
    const svgWidth = HEATMAP_PAD * 2 + totalCols * HEATMAP_CELL + Math.max(0, totalCols - 1) * HEATMAP_GAP;
    const svgHeight = HEATMAP_PAD * 2 + 7 * HEATMAP_CELL + 6 * HEATMAP_GAP;

    return h(
      'section',
      { className: 'tg-dsh-card tg-dsh-heatmapCard', 'aria-label': t('usage.heatmap.title') },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h('h3', { className: 'tg-dsh-cardTitle' }, t('usage.heatmap.title')),
          h(
            'p',
            { className: 'tg-dsh-cardSubtitle tg-dsh-tabular' },
            bySessions ? t('usage.heatmap.sessionSubtitle', {
              activeDays: formatExactTokens(data?.heatmap?.sessionDays || 0),
              peak: formatExactTokens(data?.heatmap?.maxSessions || 0),
            }) : t('usage.heatmap.subtitle', {
              activeDays: formatExactTokens(heatmapActiveDays),
              total: formatCompactTokens(heatmapTotalTokens),
            }),
          ),
        ),
        h('div', { className: 'tg-dsh-rangeGroup', role: 'group', 'aria-label': t('usage.heatmap.metric') },
          ['tokens','sessions'].map(metric => h('button', {
            key: metric, type: 'button', className: 'tg-dsh-rangeBtn',
            'data-active': String(heatMetric === metric), 'aria-pressed': heatMetric === metric,
            onClick: () => setHeatMetric(metric),
          }, t('usage.heatmap.' + metric)))),
      ),
      h(
        'div',
        { className: 'tg-dsh-heatmapScroll' },
        h(
          'svg',
          {
            className: 'tg-dsh-heatmapSvg',
            viewBox: `0 0 ${svgWidth} ${svgHeight}`,
            role: 'group',
            'aria-label': t(bySessions ? 'usage.heatmap.sessionsAria' : 'usage.heatmap.ariaLabel'),
          },
          heatmapDays.map((day, index) => {
            const slot = startDow + index;
            const col = Math.floor(slot / 7);
            const row = slot % 7;
            const x = HEATMAP_PAD + col * HEATMAP_STEP;
            const y = HEATMAP_PAD + row * HEATMAP_STEP;
            const level = bySessions ? clampHeatLevel({level:day.sessionLevel,totalTokens:day.sessionCount}, data?.heatmap?.maxSessions)
              : clampHeatLevel(day, heatmapMaxTokens);
            const isSelected = selectedDayKey === day.dayKey;
            const tooltip = t('usage.heatmap.cellTooltip', {
              date: day.dayKey,
              tokens: formatExactTokens(day.totalTokens || 0),
              sessions: formatExactTokens(day.sessionCount || 0),
            });

            return h(
              'rect',
              {
                key: day.dayKey,
                x,
                y,
                width: HEATMAP_CELL,
                height: HEATMAP_CELL,
                rx: 3,
                ry: 3,
                className: 'tg-dsh-heatCell',
                'data-level': String(level),
                'data-selected': isSelected ? 'true' : 'false',
                role: 'button',
                tabIndex: 0,
                'aria-label': tooltip,
                'aria-pressed': isSelected ? 'true' : 'false',
                onClick: () => setSelectedDayKey((prev) => (prev === day.dayKey ? '' : day.dayKey)),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setSelectedDayKey((prev) => (prev === day.dayKey ? '' : day.dayKey));
                  }
                },
              },
              h('title', null, tooltip),
            );
          }),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-heatmapFoot' },
        selectedDayObj
          ? h(
              'p',
              { className: 'tg-dsh-heatmapSelected' },
              t('usage.heatmap.selectedDay', {
                date: selectedDayObj.dayKey,
                tokens: formatExactTokens(selectedDayObj.totalTokens || 0),
                input: formatCompactTokens(selectedDayObj.uncachedInputTokens || 0),
                cacheRead: formatCompactTokens(selectedDayObj.cacheReadTokens || 0),
                cacheWrite: formatCompactTokens(selectedDayObj.cacheWriteTokens || 0),
                output: formatCompactTokens(selectedDayObj.outputTokens || 0),
                sessions: formatExactTokens(selectedDayObj.sessionCount || 0),
              }),
              Number.isFinite(selectedDayObj.hitRate) ? t('usage.heatmap.hits',{
                rate:(selectedDayObj.hitRate*100).toFixed(1),
              }) : null,
              Number.isFinite(selectedDayObj.changeFromYesterday) ? t('usage.heatmap.delta',{
                points:(selectedDayObj.changeFromYesterday>0?'+':'')+(selectedDayObj.changeFromYesterday*100).toFixed(1),
              }) : null,
            )
          : null,
        h(
          'div',
          { className: 'tg-dsh-heatmapLegend', 'aria-hidden': true },
          h('span', null, t('usage.heatmap.legendLess')),
          [0, 1, 2, 3, 4].map((lvl) =>
            h('span', {
              key: `legend-${lvl}`,
              className: 'tg-dsh-heatLegendSwatch',
              'data-level': String(lvl),
            })),
          h('span', null, t('usage.heatmap.legendMore')),
        ),
      ),
    );
  };

  const renderModelsSection = () => h(
    'section',
    { className: 'tg-dsh-card tg-dsh-modelCard', 'aria-label': t('usage.models.title') },
    h(
      'div',
      { className: 'tg-dsh-cardHeader' },
      h(
        'div',
        { className: 'tg-dsh-cardHeading' },
        h('h3', { className: 'tg-dsh-cardTitle' }, t('usage.models.title')),
        h('p', { className: 'tg-dsh-cardSubtitle' }, t('usage.models.subtitle')),
      ),
      selectedModel
        ? h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              onClick: () => setSelectedModel(''),
            },
            t('usage.actions.clearModelFilter', { model: selectedModel }),
          )
        : null,
    ),
    models.length === 0
      ? h('p', { className: 'tg-dsh-emptyDesc' }, t('usage.models.empty'))
      : h(
          'div',
          { className: 'tg-dsh-modelList' },
          models.map((item) => {
            const modelId = String(item?.model || 'unknown');
            const displayModel = modelId === 'unknown' ? t('usage.models.unknown') : modelId;
            const isSelected = selectedModel === modelId;
            const sharePct = Math.min(100, Math.max(0, Number(item?.share || 0) * 100));

            return h(
              'button',
              {
                key: modelId,
                type: 'button',
                className: 'tg-dsh-modelRow',
                'data-selected': isSelected ? 'true' : 'false',
                'aria-pressed': isSelected ? 'true' : 'false',
                onClick: () => setSelectedModel((prev) => (prev === modelId ? '' : modelId)),
              },
              h(
                'div',
                { className: 'tg-dsh-modelRowHead' },
                h(
                  'div',
                  { className: 'tg-dsh-modelNameWrap' },
                  h('span', { className: 'tg-dsh-modelName', title: displayModel }, displayModel),
                  isSelected
                    ? h('span', { className: 'tg-dsh-badge', 'data-tone': 'pinned' }, t('usage.models.selectedBadge'))
                    : null,
                ),
                h(
                  'div',
                  { className: 'tg-dsh-modelMeta' },
                  h(
                    'strong',
                    { className: 'tg-dsh-tabular', title: formatExactTokens(item?.totalTokens || 0) },
                    formatCompactTokens(item?.totalTokens || 0),
                  ),
                  h('span', null, formatPercent(item?.share ?? 0)),
                  item?.cacheHitRate !== null && item?.cacheHitRate !== undefined
                    ? h('span', null, t('usage.models.cacheHit', { rate: formatPercent(item.cacheHitRate) }))
                    : null,
                  item?.reasoningTokens > 0
                    ? h(
                        'span',
                        { title: formatExactTokens(item.reasoningTokens) },
                        t('usage.models.reasoningTokens', { tokens: formatCompactTokens(item.reasoningTokens) }),
                      )
                    : null,
                  costEnabled
                    ? h(
                        'span',
                        null,
                        item?.priced && item?.cost !== null && item?.cost !== undefined
                          ? formatCostDisplay(item.cost, currency)
                          : t('usage.models.unpriced'),
                      )
                    : null,
                ),
              ),
              Array.isArray(item?.reasoningEfforts)
              && item.reasoningEfforts.some((eff) => eff?.effort && eff.effort !== UNSPECIFIED_REASONING_EFFORT)
                ? h(
                    'div',
                    { className: 'tg-dsh-modelEffortRow' },
                    item.reasoningEfforts.slice(0, 4).map((eff) => {
                      const effKey = String(eff?.effort || UNSPECIFIED_REASONING_EFFORT);
                      const effLabel = formatEffortDisplay(effKey, t);
                      return h(
                        'span',
                        {
                          key: `${modelId}-${effKey}`,
                          className: 'tg-dsh-effortChip',
                          title: `${effLabel} · ${formatExactTokens(eff?.totalTokens || 0)}`,
                        },
                        `${effLabel} · ${formatPercent(eff?.share ?? 0)}`,
                      );
                    }),
                  )
                : null,
              h(
                'div',
                { className: 'tg-dsh-modelBarTrack', 'aria-hidden': true },
                h('div', {
                  className: 'tg-dsh-modelBarFill',
                  style: { width: `${sharePct.toFixed(1)}%` },
                }),
              ),
            );
          }),
        ),
  );

  const renderReasoningSection = () => {
    if (reasoningEfforts.length === 0) return null;
    return h(
      'section',
      { className: 'tg-dsh-card tg-dsh-reasoningCard', 'aria-label': t('usage.reasoning.title') },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h('h3', { className: 'tg-dsh-cardTitle' }, t('usage.reasoning.title')),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('usage.reasoning.subtitle')),
        ),
        selectedReasoningEffort
          ? h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                onClick: () => setSelectedReasoningEffort(''),
              },
              t('usage.actions.clearReasoningFilter', {
                effort: formatEffortDisplay(selectedReasoningEffort, t),
              }),
            )
          : null,
      ),
      h(
        'div',
        { className: 'tg-dsh-modelList' },
        reasoningEfforts.map((item) => {
          const effortKey = normalizeReasoningEffort(item?.effort) || UNSPECIFIED_REASONING_EFFORT;
          const displayEffort = formatEffortDisplay(effortKey, t);
          const isSelected = selectedReasoningEffort === effortKey;
          const sharePct = Math.min(100, Math.max(0, Number(item?.share || 0) * 100));
          const modelsCount = Array.isArray(item?.models) ? item.models.length : 0;

          return h(
            'button',
            {
              key: effortKey,
              type: 'button',
              className: 'tg-dsh-modelRow',
              'data-selected': isSelected ? 'true' : 'false',
              'aria-pressed': isSelected ? 'true' : 'false',
              onClick: () => setSelectedReasoningEffort((prev) => (prev === effortKey ? '' : effortKey)),
            },
            h(
              'div',
              { className: 'tg-dsh-modelRowHead' },
              h(
                'div',
                { className: 'tg-dsh-modelNameWrap' },
                h('span', { className: 'tg-dsh-modelName', title: displayEffort }, displayEffort),
                isSelected
                  ? h('span', { className: 'tg-dsh-badge', 'data-tone': 'pinned' }, t('usage.models.selectedBadge'))
                  : null,
              ),
              h(
                'div',
                { className: 'tg-dsh-modelMeta' },
                h(
                  'strong',
                  { className: 'tg-dsh-tabular', title: formatExactTokens(item?.totalTokens || 0) },
                  formatCompactTokens(item?.totalTokens || 0),
                ),
                h('span', null, formatPercent(item?.share ?? 0)),
                item?.reasoningTokens > 0
                  ? h(
                      'span',
                      { title: formatExactTokens(item.reasoningTokens) },
                      t('usage.reasoning.tokens', { tokens: formatCompactTokens(item.reasoningTokens) }),
                    )
                  : null,
                item?.cacheHitRate !== null && item?.cacheHitRate !== undefined
                  ? h('span', null, t('usage.models.cacheHit', { rate: formatPercent(item.cacheHitRate) }))
                  : null,
                modelsCount > 0
                  ? h('span', null, t('usage.reasoning.modelsCount', { count: formatExactTokens(modelsCount) }))
                  : null,
              ),
            ),
            h(
              'div',
              { className: 'tg-dsh-modelBarTrack', 'aria-hidden': true },
              h('div', {
                className: 'tg-dsh-modelBarFill',
                style: { width: `${sharePct.toFixed(1)}%` },
              }),
            ),
          );
        }),
      ),
    );
  };

  const renderRankingSection = () => h(
    'section',
    { className: 'tg-dsh-card tg-dsh-rankingCard', 'aria-label': t('usage.ranking.title') },
    h(
      'div',
      { className: 'tg-dsh-cardHeader' },
      h(
        'div',
        { className: 'tg-dsh-cardHeading' },
        h('h3', { className: 'tg-dsh-cardTitle' }, t('usage.ranking.title')),
        h(
          'p',
          { className: 'tg-dsh-cardSubtitle tg-dsh-tabular' },
          t('usage.ranking.subtitle', {
            shown: formatExactTokens(sessionItems.length),
            total: formatExactTokens(totalMatched),
          }),
        ),
      ),
    ),
    h(
      'div',
      { className: 'tg-dsh-usageToolbar' },
      h(
        'div',
        { className: 'tg-dsh-usageSearchWrap' },
        h('input', {
          type: 'search',
          className: 'tg-dsh-input',
          value: searchInput,
          placeholder: t('usage.ranking.searchPlaceholder'),
          'aria-label': t('usage.ranking.searchLabel'),
          onChange: (event) => handleSearchChange(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              safeClearTimeout(searchTimerRef.current);
              searchTimerRef.current = null;
              const current = typeof event?.target?.value === 'string'
                ? event.target.value
                : searchInputRef.current;
              setAppliedQuery(current);
            }
          },
        }),
      ),
      h(
        'select',
        {
          className: 'tg-dsh-select',
          'aria-label': t('usage.ranking.sortLabel'),
          value: sortBy,
          onChange: (event) => setSortBy(event.target.value),
        },
        USAGE_SORT_KEYS.map((sortKey) =>
          h('option', { key: sortKey, value: sortKey }, t(`usage.ranking.sort.${sortKey}`))),
      ),
      selectedModel
        ? h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              onClick: () => setSelectedModel(''),
            },
            t('usage.actions.clearModelFilter', { model: selectedModel }),
          )
        : null,
      selectedReasoningEffort
        ? h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              onClick: () => setSelectedReasoningEffort(''),
            },
            t('usage.actions.clearReasoningFilter', {
              effort: formatEffortDisplay(selectedReasoningEffort, t),
            }),
          )
        : null,
      hasActiveFilters
        ? h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              onClick: handleClearFilters,
            },
            t('usage.actions.clearFilters'),
          )
        : null,
    ),
    sessionItems.length === 0
      ? (() => {
          const dataHasFilter = Boolean(
            String(data?.query || '').trim()
            || String(data?.model || '').trim()
            || String(data?.reasoningEffort || '').trim(),
          );
          if (
            loading
            && (totalTokens > 0 || totalIndexedSessions > 0 || (!hasAppliedFilters && dataHasFilter))
          ) {
            return h(
              'div',
              { className: 'tg-dsh-loadingBox', role: 'status' },
              h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
              h('span', null, t('usage.state.refreshing')),
            );
          }
          if (hasAppliedFilters || dataHasFilter) {
            return h(
              'div',
              { className: 'tg-dsh-emptyBox' },
              h('h4', { className: 'tg-dsh-emptyTitle' }, t('usage.state.noMatchTitle')),
              h('p', { className: 'tg-dsh-emptyDesc' }, t('usage.state.noMatchDesc')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  onClick: handleClearFilters,
                },
                t('usage.actions.clearFilters'),
              ),
            );
          }
          return h(
            'div',
            { className: 'tg-dsh-emptyBox' },
            h('h4', { className: 'tg-dsh-emptyTitle' }, t('usage.state.emptyTitle')),
            h('p', { className: 'tg-dsh-emptyDesc' }, t('usage.state.emptyDesc')),
          );
        })()
      : h(
          'div',
          { className: 'tg-dsh-sessionList' },
          sessionItems.map((item) => {
            const sessionId = String(item?.sessionId || '');
            const rawTitle = typeof item?.title === 'string' ? item.title.trim() : '';
            const rawPrompt = typeof item?.firstPrompt === 'string' ? item.firstPrompt.trim() : '';
            const displayTitle = rawTitle || rawPrompt || t('usage.ranking.untitled', {
              id: sessionId.slice(0, 12) || '—',
            });
            const showPrompt = Boolean(rawPrompt && rawPrompt !== displayTitle);
            const modelsList = Array.isArray(item?.models) && item.models.length > 0
              ? item.models
              : (item?.primaryModel ? [item.primaryModel] : []);
            const visibleModels = modelsList.slice(0, 2);
            const extraModelsCount = Math.max(0, modelsList.length - visibleModels.length);
            const durationMs = Number(item?.llmMs || 0) + Number(item?.toolMs || 0);
            const activityStr = formatDateTimeShort(item?.lastActivityAt);

            return h(
              'article',
              {
                key: sessionId || displayTitle,
                className: 'tg-dsh-sessionRow',
              },
              h(
                'div',
                { className: 'tg-dsh-sessionRowMain' },
                h(
                  'div',
                  { className: 'tg-dsh-sessionHead' },
                  h('h4', { className: 'tg-dsh-sessionTitle', title: displayTitle }, displayTitle),
                  h(
                    'div',
                    { className: 'tg-dsh-sessionBadges' },
                    visibleModels.map((mName) => {
                      const displayBadgeModel = mName === 'unknown' ? t('usage.models.unknown') : mName;
                      return h(
                        'span',
                        {
                          key: `${sessionId}-${mName}`,
                          className: 'tg-dsh-badge',
                          title: displayBadgeModel,
                        },
                        displayBadgeModel,
                      );
                    }),
                    extraModelsCount > 0
                      ? h('span', { className: 'tg-dsh-badge tg-dsh-tabular' }, `+${extraModelsCount}`)
                      : null,
                    item?.primaryReasoningEffort && item.primaryReasoningEffort !== UNSPECIFIED_REASONING_EFFORT
                      ? h(
                          'span',
                          {
                            className: 'tg-dsh-badge',
                            title: formatEffortDisplay(item.primaryReasoningEffort, t),
                          },
                          t('reasoning.badgePrefix', {
                            effort: formatEffortDisplay(item.primaryReasoningEffort, t),
                          }),
                        )
                      : null,
                    item?.source === 'builtin-fallback'
                      ? h(
                          'span',
                          { className: 'tg-dsh-badge', 'data-tone': 'readonly' },
                          t('usage.ranking.fallbackBadge'),
                        )
                      : null,
                  ),
                ),
                showPrompt
                  ? h('p', { className: 'tg-dsh-sessionPrompt', title: rawPrompt }, rawPrompt)
                  : null,
                h(
                  'div',
                  { className: 'tg-dsh-sessionMetrics' },
                  h(
                    'strong',
                    { title: formatExactTokens(item?.totalTokens || 0) },
                    `${formatCompactTokens(item?.totalTokens || 0)} tok`,
                  ),
                  item?.reasoningTokens > 0
                    ? h(
                        'span',
                        { title: formatExactTokens(item.reasoningTokens) },
                        t('usage.ranking.reasoningTokens', {
                          tokens: formatCompactTokens(item.reasoningTokens),
                        }),
                      )
                    : null,
                  item?.cacheHitRate !== null && item?.cacheHitRate !== undefined
                    ? h('span', null, t('usage.ranking.cacheHitLabel', { rate: formatPercent(item.cacheHitRate) }))
                    : null,
                  h(
                    'span',
                    null,
                    (() => {
                      const turnsNum = Math.max(0, Math.trunc(Number(item?.turnCount || 0)));
                      return turnsNum === 1
                        ? t('usage.ranking.turnSingleLabel', { turns: '1' })
                        : t('usage.ranking.turnsLabel', { turns: formatExactTokens(turnsNum) });
                    })(),
                  ),
                  durationMs > 0
                    ? h('span', null, formatDurationMs(durationMs))
                    : null,
                  activityStr
                    ? h('span', null, activityStr)
                    : null,
                  costEnabled
                    ? h(
                        'span',
                        null,
                        item?.cost !== null && item?.cost !== undefined
                          ? formatCostDisplay(item.cost, currency)
                          : t('usage.ranking.costUnpriced'),
                      )
                    : null,
                  costEnabled && item?.costPartial && item?.cost !== null && item?.cost !== undefined
                    ? h('span', { className: 'tg-dsh-badge', 'data-tone': 'readonly' }, t('usage.ranking.partialCostTag'))
                    : null,
                ),
              ),
              typeof onOpenSession === 'function' && sessionId
                ? h(
                    'div',
                    { className: 'tg-dsh-sessionRowSide' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tg-dsh-button',
                        onClick: () => onOpenSession(sessionId, item),
                      },
                      t('usage.actions.openSession'),
                    ),
                  )
                : null,
            );
          }),
        ),
  );

  return h(
    'section',
    {
      className: 'tg-dsh-usageTab',
      'data-directory': data ? (data.directoryId || 'all') : 'pending',
      role: 'tabpanel',
      id: 'tg-dsh-tabpanel-usage',
      'aria-labelledby': 'tg-dsh-tab-usage',
    },
    h(
      'div',
      { className: 'tg-dsh-card' },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h(
            'div',
            { className: 'tg-dsh-cardTitleRow' },
            h('h2', { className: 'tg-dsh-cardTitle' }, t('usage.title')),
            showRefreshingPill
              ? h(
                  'span',
                  { className: 'tg-dsh-statusPill', role: 'status' },
                  h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
                  t('usage.state.refreshing'),
                )
              : null,
          ),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('usage.subtitle')),
        ),
        h(
          'div',
          { className: 'tg-dsh-usageControls' },
          directories.length || directoryId ? h('select', {
            className: 'tg-dsh-select tg-dsh-directoryFilter', value: directoryId,
            'aria-label': t('usage.directory.label'),
            onChange: event => {
              setDirectoryId(event.target.value);
              setSelectedDayKey('');
              setSelectedModel('');
              setSelectedReasoningEffort('');
            },
          }, h('option', {value:''}, t('usage.directory.all')),
          directoryId && !directories.some(d=>d.id===directoryId)
            ? h('option',{value:directoryId}, t('usage.directory.stale')) : null,
          directories.map(dir=>h('option',{key:dir.id,value:dir.id},
            (dir.id==='unassigned'?t('usage.directory.none'):(dir.label || t('usage.directory.private'))+' · '+dir.id.slice(0,6))+' ('+dir.count+')'))) : null,
          h(
            'div',
            {
              className: 'tg-dsh-rangeGroup',
              role: 'tablist',
              'aria-label': t('usage.range.ariaLabel'),
            },
            USAGE_RANGES.map((rangeKey) => {
              const active = range === rangeKey;
              return h(
                'button',
                {
                  key: rangeKey,
                  type: 'button',
                  role: 'tab',
                  className: 'tg-dsh-rangeBtn',
                  'aria-selected': active ? 'true' : 'false',
                  'data-active': active ? 'true' : 'false',
                  onClick: () => setRange(rangeKey),
                },
                t(`usage.range.${rangeKey}`),
              );
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              disabled: loading,
              onClick: () => triggerRefresh(true),
            },
            t('usage.actions.refresh'),
          ),
        ),
      ),
      overviewState.hasLoaded && data?.meta
        ? h(
            'div',
            { className: 'tg-dsh-usageMetaRow tg-dsh-tabular' },
            h(
              'span',
              { className: 'tg-dsh-usageMetaChip' },
              t('usage.meta.sessionsCount', { count: formatExactTokens(summary.sessionCount ?? 0) }),
            ),
            h(
              'span',
              { className: 'tg-dsh-usageMetaChip' },
              t('usage.meta.elapsed', { ms: Math.max(0, Math.round(Number(data.meta.elapsedMs || 0))) }),
            ),
            ...[['estimated', data.meta.estimatedSessions], ['missing', data.meta.missingSessions],
              ['timing', data.meta.estimatedTimingSessions], ['turns', data.meta.estimatedTurnSessions],
              ['cacheErrors', data.meta.cacheErrors], ['unknownReasoning', summary.unknownReasoningSteps]].filter(([, count]) => count > 0)
              .map(([key, count]) => h('span', { key, className: 'tg-dsh-usageMetaChip' },
                t('usage.meta.' + key, { count: formatExactTokens(count) }))),
            Number(data.meta.fallbackSessions || 0) > 0
              ? h(
                  'span',
                  { className: 'tg-dsh-usageMetaChip' },
                  t('usage.meta.fallbackCount', { count: formatExactTokens(data.meta.fallbackSessions) }),
                )
              : null,
          )
        : null,
      showInitialLoading
        ? h(
            'div',
            { className: 'tg-dsh-loadingBox', role: 'status' },
            h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
            h('span', null, t('usage.state.loading')),
          )
        : null,
      !showInitialLoading && loadError
        ? h(
            'div',
            { className: 'tg-dsh-errorBox', role: 'alert' },
            h(
              'div',
              { className: 'tg-dsh-errorCopy' },
              h('strong', null, t('usage.state.errorTitle')),
              h('span', null, loadError.message),
            ),
            h(
              'div',
              { className: 'tg-dsh-cardActions' },
              hasActiveFilters
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'tg-dsh-button',
                      onClick: handleClearFilters,
                    },
                    t('usage.actions.clearFilters'),
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  onClick: () => triggerRefresh(true),
                },
                t('usage.actions.retry'),
              ),
            ),
          )
        : null,
      renderBalanceSection(),
      !showInitialLoading && overviewState.hasLoaded
        ? (isCompletelyEmpty
            ? h(
                'div',
                { className: 'tg-dsh-emptyBox' },
                h('h3', { className: 'tg-dsh-emptyTitle' }, t('usage.state.emptyTitle')),
                h('p', { className: 'tg-dsh-emptyDesc' }, t('usage.state.emptyDesc')),
              )
            : !isFilterOnlyEmpty
              ? h(
                  'div',
                  { className: 'tg-dsh-usageKpiGrid' },
                  h(
                    'div',
                    { className: 'tg-dsh-usageKpiCard' },
                    h(
                      'div',
                      { className: 'tg-dsh-usageKpiHead' },
                      h('span', { className: 'tg-dsh-usageKpiLabel' }, t('usage.kpi.totalTokens')),
                    ),
                    h(
                      'strong',
                      {
                        className: 'tg-dsh-usageKpiValue tg-dsh-tabular',
                        title: formatExactTokens(totalTokens),
                      },
                      formatCompactTokens(totalTokens),
                    ),
                    h(
                      'p',
                      { className: 'tg-dsh-usageKpiSub' },
                      t('usage.kpi.tokensBreakdown', {
                        input: formatCompactTokens(totals.uncachedInputTokens || 0),
                        cacheRead: formatCompactTokens(totals.cacheReadTokens || 0),
                        cacheWrite: formatCompactTokens(totals.cacheWriteTokens || 0),
                        output: formatCompactTokens(totals.outputTokens || 0),
                      }),
                    ),
                    summaryReasoningTokens > 0
                      ? h(
                          'p',
                          {
                            className: 'tg-dsh-usageKpiSub',
                            title: formatExactTokens(summaryReasoningTokens),
                          },
                          summaryReasoningShare !== null
                            ? t('usage.kpi.reasoningSub', {
                                tokens: formatCompactTokens(summaryReasoningTokens),
                                share: formatPercent(summaryReasoningShare),
                              })
                            : t('usage.kpi.reasoningOnlySub', {
                                tokens: formatCompactTokens(summaryReasoningTokens),
                              }),
                        )
                      : null,
                  ),
                  h(
                    'div',
                    { className: 'tg-dsh-usageKpiCard' },
                    h(
                      'div',
                      { className: 'tg-dsh-usageKpiHead' },
                      h('span', { className: 'tg-dsh-usageKpiLabel' }, t('usage.kpi.cacheHitRate')),
                    ),
                    h(
                      'strong',
                      { className: 'tg-dsh-usageKpiValue tg-dsh-tabular' },
                      formatPercent(cacheHitRate),
                    ),
                    h(
                      'p',
                      { className: 'tg-dsh-usageKpiSub' },
                      promptTokens > 0
                        ? t('usage.kpi.cacheHitDetail', {
                            read: formatCompactTokens(totals.cacheReadTokens || 0),
                            prompt: formatCompactTokens(promptTokens),
                          })
                        : t('usage.kpi.cacheHitEmpty'),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'tg-dsh-usageKpiCard' },
                    h(
                      'div',
                      { className: 'tg-dsh-usageKpiHead' },
                      h('span', { className: 'tg-dsh-usageKpiLabel' }, t('usage.kpi.sessionsAndTurns')),
                    ),
                    h(
                      'strong',
                      { className: 'tg-dsh-usageKpiValue tg-dsh-tabular' },
                      `${formatExactTokens(summary.sessionCount ?? 0)} / ${formatExactTokens(summary.turnCount ?? 0)}`,
                    ),
                    h(
                      'p',
                      { className: 'tg-dsh-usageKpiSub' },
                      t('usage.kpi.sessionsSub', {
                        sessions: formatExactTokens(summary.sessionCount ?? 0),
                        turns: formatExactTokens(summary.turnCount ?? 0),
                        steps: formatExactTokens(summary.stepCount ?? 0),
                      }),
                    ),
                    h(
                      'p',
                      { className: 'tg-dsh-usageKpiSub' },
                      t('usage.kpi.latencySub', {
                        llm: formatDurationMs(summary.llmMs ?? 0),
                        tool: formatDurationMs(summary.toolMs ?? 0),
                      }),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'tg-dsh-usageKpiCard' },
                    h(
                      'div',
                      { className: 'tg-dsh-usageKpiHead' },
                      h('span', { className: 'tg-dsh-usageKpiLabel' }, t('usage.kpi.estimatedCost')),
                      costEnabled
                        ? h(
                            'span',
                            {
                              className: 'tg-dsh-badge',
                              'data-tone': costObj.partial ? 'readonly' : 'ready',
                            },
                            costObj.partial
                              ? t('usage.kpi.costPartialBadge')
                              : t('usage.kpi.costEstimatedBadge'),
                          )
                        : null,
                    ),
                    h(
                      'strong',
                      { className: 'tg-dsh-usageKpiValue tg-dsh-tabular' },
                      costEnabled ? formatCostDisplay(costObj.totalCost, currency) : '—',
                    ),
                    h(
                      'p',
                      { className: 'tg-dsh-usageKpiSub' },
                      !costEnabled
                        ? t('usage.kpi.costDisabled')
                        : (unpricedModels.length > 0
                            ? t('usage.kpi.costUnpricedHint', { models: unpricedModels.join(', ') })
                            : t('usage.kpi.costPricedAll', { currency })),
                    ),
                  ),
                )
              : null)
        : null,
    ),
    overviewState.hasLoaded && !isCompletelyEmpty
      ? h(
          React.Fragment,
          null,
          !isFilterOnlyEmpty ? renderHeatmapSection() : null,
          !isFilterOnlyEmpty ? renderModelsSection() : null,
          !isFilterOnlyEmpty ? renderReasoningSection() : null,
          renderRankingSection(),
        )
      : null,
  );
}
