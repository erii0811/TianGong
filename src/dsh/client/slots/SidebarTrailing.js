/**
 * 天工 DSH 侧栏行尾角标槽位与统计控制器（M1 + M2）
 * - 挂载至 `sidebar.panellist.trailing`（id: SLOTS.sidebarTrailingId）。
 * - 支持三种模式：
 *   - `todayTokens`：展示当日汇总紧凑 Token 角标（无数据或 <= 0 时自动隐藏，绝不展示假数字）；
 *   - `memoryCount`：实时展示可用记忆条数（> 999 显示 999+）；
 *   - `none`：隐藏角标。
 * - 窄侧栏（!wide）下统一返回 `null`。
 */

import { workspaceTarget } from '../workspaces.js';
import * as React from 'react';
import {
  DEFAULT_PRICE_TABLE,
  LOCALE_NAMESPACE,
  MEMORY_LIMITS,
  MEMORY_RPC_METHODS,
  RPC_CHANNELS,
  SLOTS,
  createDefaultSettings,
} from '../../shared/constants.mjs';
import { USAGE_RPC_METHODS, formatLocalDayKey } from '../../usage/types.mjs';
import { formatCompactTokens, formatExactTokens } from '../../usage/pricing.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';
import { createTranslator } from '../i18n.js';

const h = React.createElement;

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
const DEFAULT_RESOURCE_SNAPSHOT = Object.freeze({
  status: 'idle',
  data: null,
  error: null,
});

const FALLBACK_SETTINGS_CONTROLLER = Object.freeze({
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => DEFAULT_SETTINGS_SNAPSHOT,
  ensureLoaded: () => {},
});

const FALLBACK_RESOURCE_CONTROLLER = Object.freeze({
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => DEFAULT_RESOURCE_SNAPSHOT,
  ensureLoaded: () => {},
  refresh: () => Promise.resolve(null),
  syncStats: () => {},
  syncToday: () => {},
});

const FALLBACK_LOCALE_STORE = Object.freeze({
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => '',
});

function defaultTranslate(key) {
  return key;
}

function unwrapRpcResult(response, fallbackMessage) {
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

function createRpcResourceController({
  connection,
  channel,
  method,
  defaultErrorCode,
  fallbackErrorMessage,
  payload = () => ({}),
}) {
  let state = {
    status: 'idle',
    data: null,
    error: null,
  };
  let disposed = false;
  let requestSeq = 0;
  let activeAbort = null;
  const listeners = new Set();

  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const setState = (next) => {
    state = next;
    notify();
  };

  const refresh = async (clearPrevious = false) => {
    if (disposed) return null;
    requestSeq += 1;
    const seq = requestSeq;

    activeAbort?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = controller;

    setState({
      status: 'loading',
      data: clearPrevious ? null : state.data,
      error: null,
    });

    try {
      const raw = await callTiangongRpc(
        connection,
        channel,
        method,
        payload(),
        controller?.signal,
      );
      if (disposed || seq !== requestSeq) return null;
      const data = unwrapRpcResult(raw, fallbackErrorMessage);
      const normalized = data && typeof data === 'object' ? data : null;
      setState({
        status: 'ready',
        data: normalized,
        error: null,
      });
      return normalized;
    } catch (err) {
      if (disposed || seq !== requestSeq || controller?.signal?.aborted || err?.name === 'AbortError') {
        return null;
      }
      setState({
        status: 'error',
        data: state.data,
        error: {
          code: typeof err?.code === 'string' ? err.code : defaultErrorCode,
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return null;
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  };

  const ensureLoaded = () => {
    if (!disposed && state.status === 'idle') {
      void refresh();
    }
  };

  const syncData = (nextData) => {
    if (disposed || !nextData || typeof nextData !== 'object') return;
    requestSeq += 1;
    activeAbort?.abort();
    activeAbort = null;
    setState({
      status: 'ready',
      data: nextData,
      error: null,
    });
  };

  const subscribe = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = () => state;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    activeAbort?.abort();
    activeAbort = null;
    listeners.clear();
  };

  return {
    subscribe,
    getSnapshot,
    ensureLoaded,
    refresh,
    syncData,
    dispose,
  };
}

/**
 * 创建面向 `useSyncExternalStore` 的记忆统计外部存储控制器（调用 `memory.stats`）。
 */
export function createMemoryStatsController(connection, selection) {
  const core = createRpcResourceController({
    connection,
    channel: RPC_CHANNELS.memory,
    method: MEMORY_RPC_METHODS.stats,
    payload: () => workspaceTarget(selection?.getSnapshot()),
    defaultErrorCode: 'tiangong/memory-stats-failed',
    fallbackErrorMessage: 'Failed to load memory stats',
  });
  const selectedId = () => workspaceTarget(selection?.getSnapshot()).workspaceId;
  let current = selectedId();
  const unsubscribe = selection?.subscribe(() => {
    const next = selectedId();
    if (current === next) return;
    current = next;
    if (core.getSnapshot().status !== 'idle') void core.refresh(true);
  });
  return {
    subscribe: core.subscribe,
    getSnapshot: core.getSnapshot,
    ensureLoaded: core.ensureLoaded,
    refresh: core.refresh,
    syncStats: core.syncData,
    dispose() { unsubscribe?.(); core.dispose(); },
  };
}

/**
 * 创建面向 `useSyncExternalStore` 的今日用量外部存储控制器（调用 `usage.today`）。
 */
export function createTodayUsageController(connection) {
  const core = createRpcResourceController({
    connection,
    channel: RPC_CHANNELS.usage,
    method: USAGE_RPC_METHODS.today,
    defaultErrorCode: 'tiangong/usage-today-failed',
    fallbackErrorMessage: 'Failed to load today usage',
  });
  const syncToday = (nextData) => {
    if (!nextData || typeof nextData !== 'object') return;
    const { partialFromHeatmap, ...cleanNext } = nextData;
    const prev = core.getSnapshot()?.data;
    if (partialFromHeatmap && prev && typeof prev === 'object' && prev.dayKey === cleanNext.dayKey) {
      core.syncData({
        ...prev,
        totals: cleanNext.totals ?? prev.totals,
        totalTokens: cleanNext.totalTokens ?? prev.totalTokens,
        sessionCount: cleanNext.sessionCount ?? prev.sessionCount,
        cacheHitRate: cleanNext.cacheHitRate !== undefined ? cleanNext.cacheHitRate : prev.cacheHitRate,
        generatedAt: cleanNext.generatedAt ?? prev.generatedAt,
      });
      return;
    }
    core.syncData(cleanNext);
  };
  return {
    subscribe: core.subscribe,
    getSnapshot: core.getSnapshot,
    ensureLoaded: core.ensureLoaded,
    refresh: core.refresh,
    syncToday,
    dispose: core.dispose,
  };
}

/**
 * 侧栏行尾角标渲染组件。
 */
export function SidebarTrailing({
  wide,
  active,
  settingsController,
  memoryStatsController,
  todayUsageController,
  t: rawT,
}) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;
  const activeSettings = settingsController ?? FALLBACK_SETTINGS_CONTROLLER;
  const activeStats = memoryStatsController ?? FALLBACK_RESOURCE_CONTROLLER;
  const activeToday = todayUsageController ?? FALLBACK_RESOURCE_CONTROLLER;

  const settingsState = React.useSyncExternalStore(
    activeSettings.subscribe,
    activeSettings.getSnapshot,
    activeSettings.getSnapshot,
  );
  const trailingMode = settingsState?.data?.ui?.sidebarTrailing || 'todayTokens';
  const activeResource = !wide ? FALLBACK_RESOURCE_CONTROLLER
    : trailingMode === 'memoryCount' ? activeStats
    : trailingMode === 'todayTokens' ? activeToday : FALLBACK_RESOURCE_CONTROLLER;
  const resource = React.useSyncExternalStore(
    activeResource.subscribe,
    activeResource.getSnapshot,
    activeResource.getSnapshot,
  );
  const mountLegacy = Boolean(settingsState?.data?.memory?.mountLegacyTiangong);
  const legacyPath = String(settingsState?.data?.memory?.legacyTiangongPath || '');

  React.useEffect(() => {
    activeSettings.ensureLoaded?.();
  }, [activeSettings]);

  React.useEffect(() => {
    if (wide && trailingMode === 'memoryCount') {
      void (activeStats.refresh ? activeStats.refresh() : activeStats.ensureLoaded?.());
    }
  }, [wide, trailingMode, mountLegacy, legacyPath, activeStats]);

  React.useEffect(() => {
    if (wide && trailingMode === 'todayTokens') {
      void (activeToday.refresh ? activeToday.refresh() : activeToday.ensureLoaded?.());
    }
  }, [wide, trailingMode, activeToday]);

  if (!wide || trailingMode === 'none') return null;

  if (trailingMode === 'todayTokens') {
    if (resource?.status === 'error') return null;
    const todayData = resource?.data;
    if (!todayData || typeof todayData !== 'object') return null;
    if (typeof todayData.dayKey === 'string' && todayData.dayKey && todayData.dayKey !== formatLocalDayKey(Date.now())) {
      return null;
    }

    const totalTokens = Number(todayData.totalTokens);
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) return null;

    const intTokens = Math.trunc(totalTokens);
    if (intTokens <= 0) return null;

    const label = t('sidebarTrailing.todayTokensLabel', {
      tokens: formatExactTokens(intTokens),
    });

    return h(
      'span',
      {
        className: 'tg-dsh-sidebarBadge tg-dsh-tabular',
        'data-active': active ? 'true' : 'false',
        title: label,
        'aria-label': label,
      },
      formatCompactTokens(intTokens),
    );
  }

  if (trailingMode !== 'memoryCount') return null;

  const statsData = resource?.data;
  if (!statsData || typeof statsData !== 'object') return null;

  const rawCount = statsData.active ?? statsData.total;
  const count = Number(rawCount);
  if (!Number.isFinite(count) || count < 0) return null;

  const intCount = Math.trunc(count);
  const rawTotal = Number(statsData.total);
  const intTotal = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : intCount;
  const displayValue = intCount > 999 ? '999+' : String(intCount);
  const label = t('sidebarTrailing.memoryCountLabel', {
    active: intCount,
    total: intTotal,
  });

  return h(
    'span',
    {
      className: 'tg-dsh-sidebarBadge tg-dsh-tabular',
      'data-active': active ? 'true' : 'false',
      title: label,
      'aria-label': label,
    },
    displayValue,
  );
}

/**
 * 安装 DSH `sidebar.panellist.trailing` 槽位，返回幂等清理函数。
 */
export function installSidebarTrailingSlot(
  ctx,
  {
    settingsController,
    memoryStatsController,
    todayUsageController,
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

  function BoundTrailing(slotProps) {
    React.useSyncExternalStore(
      activeLocaleStore.subscribe,
      activeLocaleStore.getSnapshot,
      activeLocaleStore.getSnapshot,
    );
    return h(SidebarTrailing, {
      wide: Boolean(slotProps?.wide),
      active: Boolean(slotProps?.active),
      settingsController,
      memoryStatsController,
      todayUsageController,
      t: translate,
    });
  }

  const stop = slots.inject('sidebar.panellist.trailing', () =>
    slots.register(
      {
        name: 'sidebar.panellist.trailing',
        id: SLOTS.sidebarTrailingId,
        locale: LOCALE_NAMESPACE,
      },
      BoundTrailing,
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
