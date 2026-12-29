/**
 * 天工 DSH 设置页签槽位组件与配置控制器（M1 + M2）
 * - 保留 M0 顶部探针摘要与「打开天工面板」兼容契约（tg-dsh-buttonPrimary + close() 先于 layout.selectPanel）。
 * - 提供记忆系统开关、Token 上限、只读 ~/.tiangong 挂载与路径配置、侧栏角标模式、轮次行内条开关、本地成本估算与可配置模型价格表编辑器。
 */

import * as React from 'react';
import {
  GUARD_LIMITS,
  DEFAULT_PRICE_TABLE,
  MEMORY_LIMITS,
  PACKAGE_NAME,
  PLUGIN_VERSION,
  RPC_CHANNELS,
  SETTINGS_RPC_METHODS,
  SIDEBAR_TRAILING_MODES,
  SLOTS,
  createDefaultSettings,
} from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';
import { getDeepSeekPricePreset } from '../../usage/pricing.mjs';
import { Updates } from './Updates.js';

const h = React.createElement;

const FORBIDDEN_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const MAX_PRICE_MODEL_NAME_CHARS = 120;
const MAX_PRICE_MODELS = 64;

function sanitizeModelName(raw) {
  return String(raw ?? '').replace(CONTROL_BIDI_RE, '').trim();
}

const PRICE_RATE_FIELDS = Object.freeze([
  Object.freeze({ key: 'inputPer1M', labelKey: 'settings.usage.priceTable.colInput' }),
  Object.freeze({ key: 'cacheHitPer1M', labelKey: 'settings.usage.priceTable.colCacheHit' }),
  Object.freeze({ key: 'cacheWritePer1M', labelKey: 'settings.usage.priceTable.colCacheWrite' }),
  Object.freeze({ key: 'outputPer1M', labelKey: 'settings.usage.priceTable.colOutput' }),
]);

function priceTableToRows(priceTable) {
  const src = priceTable && typeof priceTable === 'object' ? priceTable : DEFAULT_PRICE_TABLE;
  const rows = [];
  for (const [model, spec] of Object.entries(src)) {
    const cleanModel = sanitizeModelName(model);
    if (!cleanModel || FORBIDDEN_MODEL_KEYS.has(cleanModel)) continue;
    rows.push({
      model: cleanModel,
      inputPer1M: String(spec?.inputPer1M ?? 0),
      cacheHitPer1M: String(spec?.cacheHitPer1M ?? spec?.inputPer1M ?? 0),
      cacheWritePer1M: String(spec?.cacheWritePer1M ?? spec?.inputPer1M ?? 0),
      outputPer1M: String(spec?.outputPer1M ?? 0),
    });
  }
  return rows.length > 0 ? rows : priceTableToRows(DEFAULT_PRICE_TABLE);
}

function createEmptyNewModelDraft() {
  return {
    model: '',
    inputPer1M: '0',
    cacheHitPer1M: '0',
    cacheWritePer1M: '0',
    outputPer1M: '0',
  };
}

function parsePriceRate(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 1e6) return null;
  return num;
}

const DSH_HOST_SERVICE_KEYS = Object.freeze([
  'connection',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'sessionProjectionCache',
  'storageDomain',
  'sessions',
  'agents',
  'sessionQuery',
  'deepseekAccount',
]);

function buildDefaultSettings() {
  if (typeof globalThis.structuredClone === 'function') {
    return createDefaultSettings();
  }
  return {
    officialSkills: { testCraft: true, kbInit: true, kbSync: true, kbAudit: true,
      evolve: true, skillCraft: true, repoWatch: true, review: true, uiCraft: true, pause: true, resume: true, handoff: true },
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
      repoHygieneEnabled: true,
      liveVerificationEnabled: true,
      protocolInjectEnabled: true,
      repoHygienePersonalPaths: 'remote_only',
      commitReviewMinFiles: GUARD_LIMITS.defaultMinReviewFiles,
      commitReviewMinLines: GUARD_LIMITS.defaultMinReviewLines,
      dangerousGitMaxAskPerTurn: GUARD_LIMITS.defaultMaxGitAskPerTurn,
    },
  };
}

const NOOP_SUBSCRIBE = () => () => {};
const DEFAULT_SETTINGS_SNAPSHOT = Object.freeze({
  status: 'idle',
  saving: false,
  saveStatus: 'idle',
  data: Object.freeze(buildDefaultSettings()),
  legacyStatus: null,
  error: null,
  saveError: null,
  lastSavedAt: null,
});
const DEFAULT_PROBE_SNAPSHOT = Object.freeze({
  status: 'idle',
  data: null,
  error: null,
});

const FALLBACK_SETTINGS_CONTROLLER = Object.freeze({
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => DEFAULT_SETTINGS_SNAPSHOT,
  ensureLoaded: () => {},
  refresh: async () => null,
  update: async () => null,
  reset: async () => null,
  dispose: () => {},
});

const FALLBACK_PROBE_CONTROLLER = Object.freeze({
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => DEFAULT_PROBE_SNAPSHOT,
  ensureLoaded: () => {},
  refresh: async () => null,
  dispose: () => {},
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

function mergeWithDefaults(raw) {
  const defaults = buildDefaultSettings();
  if (!raw || typeof raw !== 'object') return defaults;
  const mem = raw.memory && typeof raw.memory === 'object' ? raw.memory : {};
  const ui = raw.ui && typeof raw.ui === 'object' ? raw.ui : {};
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : {};
  const guards = raw.guards && typeof raw.guards === 'object' ? raw.guards : {};

  const maxTokens = Number(mem.maxIndexTokens);
  const clampedTokens = Number.isFinite(maxTokens)
    ? Math.min(MEMORY_LIMITS.maxMaxIndexTokens, Math.max(MEMORY_LIMITS.minMaxIndexTokens, Math.trunc(maxTokens)))
    : defaults.memory.maxIndexTokens;

  const rawThreshold = usage.balanceAlertThreshold;
  const invalidThreshold = typeof rawThreshold === 'boolean'
    || rawThreshold === null
    || rawThreshold === undefined
    || (typeof rawThreshold === 'string' && rawThreshold.trim() === '');
  const parsedThreshold = invalidThreshold ? Number.NaN : Number(rawThreshold);
  const balanceAlertThreshold = Number.isFinite(parsedThreshold) && parsedThreshold >= 0 && parsedThreshold <= 1e7
    ? parsedThreshold
    : defaults.usage.balanceAlertThreshold;

  return {
    officialSkills: Object.fromEntries(Object.entries(defaults.officialSkills).map(([key,fallback]) =>
      [key,(raw.officialSkills?.[key] ?? fallback) === true])),
    memory: {
      enabled: typeof mem.enabled === 'boolean' ? mem.enabled : defaults.memory.enabled,
      injectIndex: typeof mem.injectIndex === 'boolean' ? mem.injectIndex : defaults.memory.injectIndex,
      maxIndexTokens: clampedTokens,
      remindersEnabled: typeof mem.remindersEnabled === 'boolean'
        ? mem.remindersEnabled
        : defaults.memory.remindersEnabled,
      mountLegacyTiangong: typeof mem.mountLegacyTiangong === 'boolean'
        ? mem.mountLegacyTiangong
        : defaults.memory.mountLegacyTiangong,
      legacyTiangongPath: typeof mem.legacyTiangongPath === 'string'
        ? mem.legacyTiangongPath
        : defaults.memory.legacyTiangongPath,
    },
    ui: {
      sidebarTrailing: SIDEBAR_TRAILING_MODES.includes(ui.sidebarTrailing)
        ? ui.sidebarTrailing
        : defaults.ui.sidebarTrailing,
      showTurnTail: typeof ui.showTurnTail === 'boolean' ? ui.showTurnTail : defaults.ui.showTurnTail,
    },
    usage: {
      costEnabled: typeof usage.costEnabled === 'boolean' ? usage.costEnabled : defaults.usage.costEnabled,
      currency: typeof usage.currency === 'string' && usage.currency.trim()
        ? usage.currency.trim()
        : defaults.usage.currency,
      priceTable: usage.priceTable && typeof usage.priceTable === 'object'
        ? usage.priceTable
        : defaults.usage.priceTable,
      balanceAlertThreshold,
    },
    guards: {
      ...Object.fromEntries(Object.entries(defaults.guards).map(([k, fallback]) =>
        [k, typeof guards[k] === typeof fallback ? guards[k] : fallback])),
    },
  };
}

function extractSettingsPayload(value) {
  if (value && typeof value === 'object') {
    const rawSettings = value.settings && typeof value.settings === 'object'
      ? value.settings
      : (value.memory || value.ui || value.usage || value.guards ? value : null);
    const legacyStatus = value.legacyStatus
      ?? value.legacySource
      ?? value.legacy
      ?? value.meta?.legacyStatus
      ?? null;
    return {
      settings: mergeWithDefaults(rawSettings),
      legacyStatus: legacyStatus && typeof legacyStatus === 'object' ? legacyStatus : null,
    };
  }
  return {
    settings: buildDefaultSettings(),
    legacyStatus: null,
  };
}

function summarizeServices(dshServices) {
  const map = dshServices && typeof dshServices === 'object' ? dshServices : {};
  const extraKeys = Object.keys(map).filter((key) => !DSH_HOST_SERVICE_KEYS.includes(key));
  const keys = [...DSH_HOST_SERVICE_KEYS, ...extraKeys];
  let available = 0;
  for (const key of keys) {
    if (map[key]) available += 1;
  }
  return {
    available,
    total: keys.length,
  };
}

/**
 * 创建面向 `useSyncExternalStore` 的天工设置外部存储控制器。
 */
export function createSettingsController(connection) {
  let state = {
    status: 'idle',
    saving: false,
    saveStatus: 'idle',
    data: buildDefaultSettings(),
    legacyStatus: null,
    error: null,
    saveError: null,
    lastSavedAt: null,
  };

  let disposed = false;
  let requestSeq = 0;
  let activeWriteCount = 0;
  let readAbort = null;
  const writeAborts = new Set();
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

  const refresh = async () => {
    if (disposed || activeWriteCount > 0) return null;
    requestSeq += 1;
    const seq = requestSeq;

    readAbort?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    readAbort = controller;

    setState({
      ...state,
      status: 'loading',
      error: null,
    });

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.settings,
        SETTINGS_RPC_METHODS.get,
        {},
        controller?.signal,
      );
      if (disposed || seq !== requestSeq) return null;
      const value = unwrapRpcResult(raw, 'Failed to load settings');
      const { settings, legacyStatus } = extractSettingsPayload(value);
      setState({
        ...state,
        readOnly: value?.readOnly === true,
        status: 'ready',
        data: settings,
        legacyStatus: legacyStatus ?? state.legacyStatus,
        error: null,
      });
      return settings;
    } catch (err) {
      if (disposed || seq !== requestSeq || controller?.signal?.aborted || err?.name === 'AbortError') {
        return null;
      }
      setState({
        ...state,
        status: 'error',
        error: {
          code: typeof err?.code === 'string' ? err.code : 'tiangong/settings-load-failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return null;
    } finally {
      if (readAbort === controller) {
        readAbort = null;
      }
    }
  };

  const ensureLoaded = () => {
    if (!disposed && state.status === 'idle') {
      void refresh();
    }
  };

  const update = async (patch) => {
    if (disposed) return null;
    activeWriteCount += 1;
    requestSeq += 1;
    const seq = requestSeq;

    // 取消在途读取请求，防止旧的 settings.get 覆盖即将写入的新配置
    readAbort?.abort();
    readAbort = null;

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) writeAborts.add(controller);

    setState({
      ...state,
      saving: true,
      saveStatus: 'saving',
      saveError: null,
    });

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.settings,
        SETTINGS_RPC_METHODS.update,
        patch && typeof patch === 'object' ? patch : {},
        controller?.signal,
      );
      if (disposed || seq !== requestSeq) return null;
      const value = unwrapRpcResult(raw, 'Failed to save settings');
      const { settings, legacyStatus } = extractSettingsPayload(value);
      setState({
        ...state,
        status: 'ready',
        saving: false,
        saveStatus: 'saved',
        data: settings,
        legacyStatus: legacyStatus ?? state.legacyStatus,
        error: null,
        saveError: null,
        lastSavedAt: Date.now(),
      });
      return settings;
    } catch (err) {
      if (disposed || seq !== requestSeq || controller?.signal?.aborted || err?.name === 'AbortError') {
        return null;
      }
      setState({
        ...state,
        saving: false,
        saveStatus: 'error',
        saveError: {
          code: typeof err?.code === 'string' ? err.code : 'tiangong/settings-save-failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return null;
    } finally {
      if (controller) writeAborts.delete(controller);
      activeWriteCount = Math.max(0, activeWriteCount - 1);
      if (!disposed && activeWriteCount === 0 && state.saving) {
        setState({
          ...state,
          saving: false,
          saveStatus: state.saveStatus === 'saving' ? 'idle' : state.saveStatus,
        });
      }
    }
  };

  const reset = async () => {
    if (disposed) return null;
    activeWriteCount += 1;
    requestSeq += 1;
    const seq = requestSeq;

    readAbort?.abort();
    readAbort = null;

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) writeAborts.add(controller);

    setState({
      ...state,
      saving: true,
      saveStatus: 'saving',
      saveError: null,
    });

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.settings,
        SETTINGS_RPC_METHODS.reset,
        {},
        controller?.signal,
      );
      if (disposed || seq !== requestSeq) return null;
      const value = unwrapRpcResult(raw, 'Failed to reset settings');
      const { settings, legacyStatus } = extractSettingsPayload(value);
      setState({
        ...state,
        status: 'ready',
        saving: false,
        saveStatus: 'reset',
        data: settings,
        legacyStatus: legacyStatus ?? state.legacyStatus,
        error: null,
        saveError: null,
        lastSavedAt: Date.now(),
      });
      return settings;
    } catch (err) {
      if (disposed || seq !== requestSeq || controller?.signal?.aborted || err?.name === 'AbortError') {
        return null;
      }
      setState({
        ...state,
        saving: false,
        saveStatus: 'error',
        saveError: {
          code: typeof err?.code === 'string' ? err.code : 'tiangong/settings-reset-failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return null;
    } finally {
      if (controller) writeAborts.delete(controller);
      activeWriteCount = Math.max(0, activeWriteCount - 1);
      if (!disposed && activeWriteCount === 0 && state.saving) {
        setState({
          ...state,
          saving: false,
          saveStatus: state.saveStatus === 'saving' ? 'idle' : state.saveStatus,
        });
      }
    }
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
    readAbort?.abort();
    readAbort = null;
    for (const controller of writeAborts) {
      controller.abort();
    }
    writeAborts.clear();
    listeners.clear();
  };

  return {
    subscribe,
    getSnapshot,
    ensureLoaded,
    refresh,
    update,
    reset,
    dispose,
  };
}

function renderToggleSwitch({ label, checked, disabled, onToggle, onLabel, offLabel }) {
  return h(
    'div',
    { className: 'tg-dsh-switchWrap' },
    h('span', { className: 'tg-dsh-switchStateText' }, checked ? onLabel : offLabel),
    h(
      'button',
      {
        type: 'button',
        role: 'switch',
        className: 'tg-dsh-switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled: Boolean(disabled),
        onClick: onToggle,
      },
      h(
        'span',
        { className: 'tg-dsh-switchTrack', 'aria-hidden': true },
        h('span', { className: 'tg-dsh-switchThumb' }),
      ),
    ),
  );
}

/**
 * DSH 设置页面天工配置分区组件。
 */
export function SettingsSection({
  ctx,
  close,
  probeController,
  settingsController,
  t: rawT,
}) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;
  const activeProbe = probeController ?? FALLBACK_PROBE_CONTROLLER;
  const activeSettings = settingsController ?? FALLBACK_SETTINGS_CONTROLLER;

  const probeState = React.useSyncExternalStore(
    activeProbe.subscribe,
    activeProbe.getSnapshot,
    activeProbe.getSnapshot,
  );
  const settingsState = React.useSyncExternalStore(
    activeSettings.subscribe,
    activeSettings.getSnapshot,
    activeSettings.getSnapshot,
  );

  const settings = settingsState.data ?? buildDefaultSettings();
  const [tokenDraft, setTokenDraft] = React.useState(String(settings.memory.maxIndexTokens));
  const [tokenError, setTokenError] = React.useState('');
  const [pathDraft, setPathDraft] = React.useState(String(settings.memory.legacyTiangongPath || ''));
  const [currencyDraft, setCurrencyDraft] = React.useState(String(settings.usage?.currency || 'CNY'));
  const [thresholdDraft, setThresholdDraft] = React.useState(
    String(settings.usage?.balanceAlertThreshold ?? 0),
  );
  const [thresholdError, setThresholdError] = React.useState(false);
  const [priceRowsDraft, setPriceRowsDraft] = React.useState(() => priceTableToRows(settings.usage?.priceTable));
  const [newModelDraft, setNewModelDraft] = React.useState(createEmptyNewModelDraft);
  const [priceError, setPriceError] = React.useState('');
  const [confirmReset, setConfirmReset] = React.useState(false);
  const [lastFailedAction, setLastFailedAction] = React.useState(null);
  const mountedRef = React.useRef(true);

  const priceTableKey = JSON.stringify(settings.usage?.priceTable || {});

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    activeProbe.ensureLoaded();
  }, [activeProbe]);

  React.useEffect(() => {
    activeSettings.ensureLoaded();
  }, [activeSettings]);

  React.useEffect(() => {
    setTokenDraft(String(settings.memory.maxIndexTokens));
    setTokenError('');
  }, [settings.memory.maxIndexTokens]);

  React.useEffect(() => {
    setPathDraft(String(settings.memory.legacyTiangongPath || ''));
  }, [settings.memory.legacyTiangongPath]);

  React.useEffect(() => {
    setCurrencyDraft(String(settings.usage?.currency || 'CNY'));
    setPriceError('');
  }, [settings.usage?.currency]);

  React.useEffect(() => {
    setThresholdDraft(String(settings.usage?.balanceAlertThreshold ?? 0));
    setThresholdError(false);
  }, [settings.usage?.balanceAlertThreshold]);

  React.useEffect(() => {
    setPriceRowsDraft(priceTableToRows(settings.usage?.priceTable));
    setPriceError('');
  }, [priceTableKey]);

  const probeData = probeState.data;
  const services = summarizeServices(probeData?.dshServices);
  const nodeVersion = probeData?.nodeVersion ? `v${String(probeData.nodeVersion).replace(/^v/, '')}` : '—';

  let probeSummaryText = t('settings.probeSummaryLoading');
  let summaryTone = 'loading';
  if (probeState.status === 'ready' && probeData) {
    probeSummaryText = t('settings.probeSummaryReady', {
      node: nodeVersion,
      available: services.available,
      total: services.total,
    });
    summaryTone = 'ready';
  } else if (probeState.status === 'error') {
    probeSummaryText = t('settings.probeSummaryError', {
      error: probeState.error?.message || t('probe.status.error'),
    });
    summaryTone = 'error';
  }

  const handleOpenPanel = () => {
    const layout = typeof ctx?.get === 'function' ? ctx.get('layout') : ctx?.layout;
    if (typeof layout?.selectPanel === 'function') {
      if (typeof close === 'function') {
        close();
      }
      layout.selectPanel(SLOTS.mainPanelKey);
    }
  };

  const syncAllDraftsFromSettings = (nextSettings) => {
    if (!nextSettings || typeof nextSettings !== 'object') return;
    setTokenDraft(String(nextSettings.memory?.maxIndexTokens ?? MEMORY_LIMITS.defaultMaxIndexTokens));
    setPathDraft(String(nextSettings.memory?.legacyTiangongPath || ''));
    setCurrencyDraft(String(nextSettings.usage?.currency || 'CNY'));
    setThresholdDraft(String(nextSettings.usage?.balanceAlertThreshold ?? 0));
    setPriceRowsDraft(priceTableToRows(nextSettings.usage?.priceTable));
    setNewModelDraft(createEmptyNewModelDraft());
    setTokenError('');
    setThresholdError(false);
    setPriceError('');
  };

  const handleRefreshAll = async () => {
    void activeProbe.refresh();
    const refreshed = await activeSettings.refresh();
    if (mountedRef.current && refreshed) {
      syncAllDraftsFromSettings(refreshed);
    }
  };

  const applyPatch = async (patch) => {
    setLastFailedAction({ type: 'update', patch });
    const updated = await activeSettings.update(patch);
    if (mountedRef.current && updated) {
      setLastFailedAction(null);
    }
    return updated ?? null;
  };

  const handleApplyTokens = async () => {
    const trimmed = tokenDraft.trim();
    const parsed = Number(trimmed);
    if (
      !trimmed
      || !Number.isInteger(parsed)
      || parsed < MEMORY_LIMITS.minMaxIndexTokens
      || parsed > MEMORY_LIMITS.maxMaxIndexTokens
    ) {
      setTokenError(t('settings.memory.maxIndexTokens.invalid', {
        min: MEMORY_LIMITS.minMaxIndexTokens,
        max: MEMORY_LIMITS.maxMaxIndexTokens,
      }));
      return;
    }
    setTokenError('');
    const updated = await applyPatch({ memory: { maxIndexTokens: parsed } });
    if (mountedRef.current && updated) {
      setTokenDraft(String(updated.memory?.maxIndexTokens ?? parsed));
    }
  };

  const handleApplyPath = async (nextPath = pathDraft) => {
    const cleaned = String(nextPath ?? '').trim();
    const updated = await applyPatch({ memory: { legacyTiangongPath: cleaned } });
    if (mountedRef.current && updated) {
      setPathDraft(String(updated.memory?.legacyTiangongPath || ''));
    }
  };

  const handleApplyThreshold = async () => {
    const trimmed = thresholdDraft.trim();
    const parsed = trimmed ? Number(trimmed) : Number.NaN;
    if (!trimmed || !Number.isFinite(parsed) || parsed < 0 || parsed > 1e7) {
      setThresholdError(true);
      return;
    }
    setThresholdError(false);
    const updated = await applyPatch({ usage: { balanceAlertThreshold: parsed } });
    if (mountedRef.current && updated) {
      setThresholdDraft(String(updated.usage?.balanceAlertThreshold ?? parsed));
    }
  };

  const handleApplyPreset = async (presetCurrency) => {
    const preset = getDeepSeekPricePreset(presetCurrency);
    setPriceError('');
    const updated = await applyPatch({
      usage: {
        currency: preset.currency,
        priceTable: preset.priceTable,
      },
    });
    if (mountedRef.current && updated) {
      setCurrencyDraft(String(updated.usage?.currency || preset.currency));
      setPriceRowsDraft(priceTableToRows(updated.usage?.priceTable));
      setNewModelDraft(createEmptyNewModelDraft());
      setPriceError('');
    }
  };

  const handleUpdatePriceRow = (index, field, value) => {
    setPriceError('');
    setPriceRowsDraft((prev) => prev.map((row, idx) => (idx === index ? { ...row, [field]: value } : row)));
  };

  const handleRemovePriceRow = (index) => {
    if (priceRowsDraft.length <= 1) {
      setPriceError(t('settings.usage.priceTable.errorAtLeastOne'));
      return;
    }
    setPriceError('');
    setPriceRowsDraft((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleAddPriceModel = () => {
    const cleanModel = sanitizeModelName(newModelDraft.model);
    if (!cleanModel || FORBIDDEN_MODEL_KEYS.has(cleanModel)) {
      setPriceError(t('settings.usage.priceTable.errorModelRequired'));
      return;
    }
    if (cleanModel.length > MAX_PRICE_MODEL_NAME_CHARS) {
      setPriceError(t('settings.usage.priceTable.errorModelTooLong', { max: MAX_PRICE_MODEL_NAME_CHARS }));
      return;
    }
    if (priceRowsDraft.some((row) => sanitizeModelName(row.model) === cleanModel)) {
      setPriceError(t('settings.usage.priceTable.errorModelDuplicate', { model: cleanModel }));
      return;
    }
    if (priceRowsDraft.length >= MAX_PRICE_MODELS) {
      setPriceError(t('settings.usage.priceTable.errorTooManyModels', { max: MAX_PRICE_MODELS }));
      return;
    }
    const nextRow = { model: cleanModel };
    for (const field of PRICE_RATE_FIELDS) {
      const parsed = parsePriceRate(newModelDraft[field.key]);
      if (parsed === null) {
        setPriceError(t('settings.usage.priceTable.errorRateInvalid', {
          model: cleanModel,
          field: t(field.labelKey),
        }));
        return;
      }
      nextRow[field.key] = String(parsed);
    }
    setPriceError('');
    setPriceRowsDraft((prev) => [...prev, nextRow]);
    setNewModelDraft(createEmptyNewModelDraft());
  };

  const handleSavePriceTable = async () => {
    const cleanCurrency = currencyDraft.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(cleanCurrency)) {
      setPriceError(t('settings.usage.priceTable.errorCurrencyRequired'));
      return;
    }
    if (priceRowsDraft.length === 0) {
      setPriceError(t('settings.usage.priceTable.errorAtLeastOne'));
      return;
    }
    if (priceRowsDraft.length > MAX_PRICE_MODELS) {
      setPriceError(t('settings.usage.priceTable.errorTooManyModels', { max: MAX_PRICE_MODELS }));
      return;
    }

    const nextTable = {};
    for (const row of priceRowsDraft) {
      const cleanModel = sanitizeModelName(row.model);
      if (!cleanModel || FORBIDDEN_MODEL_KEYS.has(cleanModel)) {
        setPriceError(t('settings.usage.priceTable.errorModelRequired'));
        return;
      }
      if (cleanModel.length > MAX_PRICE_MODEL_NAME_CHARS) {
        setPriceError(t('settings.usage.priceTable.errorModelTooLong', { max: MAX_PRICE_MODEL_NAME_CHARS }));
        return;
      }
      if (Object.hasOwn(nextTable, cleanModel)) {
        setPriceError(t('settings.usage.priceTable.errorModelDuplicate', { model: cleanModel }));
        return;
      }
      const spec = {};
      for (const field of PRICE_RATE_FIELDS) {
        const parsed = parsePriceRate(row[field.key]);
        if (parsed === null) {
          setPriceError(t('settings.usage.priceTable.errorRateInvalid', {
            model: cleanModel,
            field: t(field.labelKey),
          }));
          return;
        }
        spec[field.key] = parsed;
      }
      nextTable[cleanModel] = spec;
    }

    setPriceError('');
    const updated = await applyPatch({
      usage: {
        currency: cleanCurrency,
        priceTable: nextTable,
      },
    });
    if (mountedRef.current && updated) {
      setCurrencyDraft(String(updated.usage?.currency || cleanCurrency));
      setPriceRowsDraft(priceTableToRows(updated.usage?.priceTable));
      setPriceError('');
    }
  };

  const handleConfirmReset = async () => {
    setLastFailedAction({ type: 'reset' });
    const res = await activeSettings.reset();
    if (mountedRef.current && res) {
      setConfirmReset(false);
      syncAllDraftsFromSettings(res);
      setLastFailedAction(null);
    }
  };

  const handleRetrySave = async () => {
    if (!lastFailedAction) {
      const refreshed = await activeSettings.refresh();
      if (mountedRef.current && refreshed) {
        syncAllDraftsFromSettings(refreshed);
      }
      return;
    }
    if (lastFailedAction.type === 'reset') {
      await handleConfirmReset();
    } else if (lastFailedAction.type === 'update') {
      const patch = lastFailedAction.patch;
      const updated = await applyPatch(patch);
      if (mountedRef.current && updated && patch?.usage?.priceTable) {
        setCurrencyDraft(String(updated.usage?.currency || 'CNY'));
        setPriceRowsDraft(priceTableToRows(updated.usage?.priceTable));
        setPriceError('');
      }
    }
  };

  const legacyStatus = settingsState.legacyStatus;
  const legacyDefaultPath = legacyStatus?.defaultPath
    || legacyStatus?.defaultTiangongHome
    || legacyStatus?.defaultMemoryDir
    || '~/.tiangong';
  const legacyEffectivePath = legacyStatus?.effectiveMemoryDir
    || legacyStatus?.resolvedMemoryDir
    || legacyStatus?.legacyMemoryDir
    || legacyStatus?.resolvedPath
    || '';

  let legacyDetectionText = t('settings.memory.legacyStateUnchecked');
  let legacyDetectionTone = 'idle';
  if (!settings.memory.mountLegacyTiangong) {
    legacyDetectionText = t('settings.memory.legacyStateDisabled');
  } else if (legacyStatus) {
    const isLegacyReadable = typeof legacyStatus.readable === 'boolean'
      ? legacyStatus.readable
      : Boolean(legacyStatus.exists || legacyStatus.available);
    if (isLegacyReadable) {
      legacyDetectionText = t('settings.memory.legacyStateReady', {
        globalCount: Number(legacyStatus.globalCount ?? 0),
        projectCount: Number(legacyStatus.projectCount ?? 0),
      });
      legacyDetectionTone = 'ready';
    } else {
      legacyDetectionText = t('settings.memory.legacyStateMissing');
    }
  }

  let saveFeedbackText = t('settings.saveStatus.idle');
  let saveFeedbackTone = 'idle';
  if (settingsState.saveStatus === 'saving') {
    saveFeedbackText = t('settings.saveStatus.saving');
    saveFeedbackTone = 'saving';
  } else if (settingsState.saveStatus === 'saved') {
    saveFeedbackText = t('settings.saveStatus.saved');
    saveFeedbackTone = 'ready';
  } else if (settingsState.saveStatus === 'reset') {
    saveFeedbackText = t('settings.saveStatus.reset');
    saveFeedbackTone = 'ready';
  } else if (settingsState.saveStatus === 'error') {
    saveFeedbackText = t('settings.saveStatus.error', {
      error: settingsState.saveError?.message || t('probe.status.error'),
    });
    saveFeedbackTone = 'error';
  }

  const trailingModes = [
    {
      id: 'todayTokens',
      title: t('settings.ui.sidebarTrailing.todayTokens'),
      hint: t('settings.ui.sidebarTrailing.todayTokensHint'),
    },
    {
      id: 'memoryCount',
      title: t('settings.ui.sidebarTrailing.memoryCount'),
      hint: t('settings.ui.sidebarTrailing.memoryCountHint'),
    },
    {
      id: 'none',
      title: t('settings.ui.sidebarTrailing.none'),
      hint: t('settings.ui.sidebarTrailing.noneHint'),
    },
  ];

  const isSaving = Boolean(settingsState.saving || settingsState.readOnly);
  const isPriceTableSecretError = settingsState.saveStatus === 'error'
    && settingsState.saveError?.code === 'tiangong/secret-detected'
    && lastFailedAction?.type === 'update'
    && Boolean(lastFailedAction?.patch?.usage?.priceTable);
  const priceTableInlineError = priceError || (isPriceTableSecretError ? t('settings.usage.priceTable.secretError') : '');

  return h(
    'section',
    { className: 'tg-dsh-settings', 'aria-label': t('settings.heading') },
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
            h('h2', { className: 'tg-dsh-cardTitle' }, t('settings.heading')),
            h('span', { className: 'tg-dsh-version' }, `v${probeData?.version || PLUGIN_VERSION}`),
          ),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('settings.subtitle')),
        ),
        h(
          'div',
          { className: 'tg-dsh-cardActions' },
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              disabled: probeState.status === 'loading' || settingsState.status === 'loading' || settingsState.saving,
              onClick: handleRefreshAll,
            },
            probeState.status === 'error' ? t('probe.retry') : t('probe.refresh'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button tg-dsh-buttonPrimary',
              onClick: handleOpenPanel,
            },
            t('settings.openPanelButton'),
          ),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-settingsRows' },
        h(
          'div',
          { className: 'tg-dsh-settingsRow' },
          h('span', { className: 'tg-dsh-settingsKey' }, t('settings.versionLabel')),
          h('span', { className: 'tg-dsh-settingsVal' }, `v${probeData?.version || PLUGIN_VERSION}`),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingsRow' },
          h('span', { className: 'tg-dsh-settingsKey' }, t('settings.packageLabel')),
          h('span', { className: 'tg-dsh-settingsVal' }, probeData?.packageName || PACKAGE_NAME),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingsRow' },
          h('span', { className: 'tg-dsh-settingsKey' }, t('settings.probeSummaryLabel')),
          h(
            'span',
            { className: 'tg-dsh-settingsVal', 'data-tone': summaryTone },
            probeSummaryText,
          ),
        ),
      ),
    ),
    h(Updates, { ctx, t, renderToggleSwitch }),
    h(
      'div',
      { className: 'tg-dsh-card' },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h('h3', { className: 'tg-dsh-cardTitle' }, t('settings.memoryHeading')),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('settings.memorySubtitle')),
        ),
        h(
          'div',
          { className: 'tg-dsh-cardActions' },
          h(
            'div',
            {
              className: 'tg-dsh-saveFeedback',
              'data-tone': saveFeedbackTone,
              role: 'status',
              'aria-live': 'polite',
            },
            settingsState.saveStatus === 'saving'
              ? h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true })
              : null,
            h('span', null, saveFeedbackText),
          ),
          settingsState.saveStatus === 'error'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  disabled: isSaving,
                  onClick: handleRetrySave,
                },
                t('settings.retry'),
              )
            : null,
        ),
      ),
      settingsState.readOnly ? h('p', { role: 'status', className: 'tg-dsh-cardSubtitle' }, t('settings.readOnly')) : null,
      settingsState.status === 'error'
        ? h(
            'div',
            { className: 'tg-dsh-errorBox', role: 'alert' },
            h(
              'div',
              { className: 'tg-dsh-errorCopy' },
              h(
                'span',
                null,
                t('settings.loadError', {
                  error: settingsState.error?.message || t('probe.status.error'),
                }),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                onClick: () => { void activeSettings.refresh(); },
              },
              t('settings.retry'),
            ),
          )
        : null,
      h(
        'div',
        { className: 'tg-dsh-settingList' },
        ...['testCraft','kbInit','kbSync','kbAudit','evolve','skillCraft','repoWatch','review','uiCraft','pause','resume','handoff'].map(key=>h('div', { className: 'tg-dsh-settingItem',key },
          h('div', { className: 'tg-dsh-settingInfo' },
            h('span', { className:'tg-dsh-settingLabel' }, t('settings.official.'+key+'.label')),
            h('p', { className:'tg-dsh-settingDesc' }, t('settings.official.'+key+'.desc'))),
          h('div', { className:'tg-dsh-settingControl' }, renderToggleSwitch({
            label: t('settings.official.'+key+'.label'), checked: settings.officialSkills[key],
            disabled: isSaving, onLabel: t('settings.toggleOn'), offLabel: t('settings.toggleOff'),
            onToggle: () => { void applyPatch({ officialSkills: { [key]: !settings.officialSkills[key] } }); },
          })))),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.memory.enabled.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.memory.enabled.desc')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.memory.enabled.label'),
              checked: settings.memory.enabled,
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({ memory: { enabled: !settings.memory.enabled } });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.memory.injectIndex.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.memory.injectIndex.desc')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.memory.injectIndex.label'),
              checked: settings.memory.injectIndex,
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({ memory: { injectIndex: !settings.memory.injectIndex } });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('label', {
              className: 'tg-dsh-settingLabel',
              htmlFor: 'tg-dsh-max-index-tokens',
            }, t('settings.memory.maxIndexTokens.label')),
            h(
              'p',
              { className: 'tg-dsh-settingDesc' },
              t('settings.memory.maxIndexTokens.desc', {
                min: MEMORY_LIMITS.minMaxIndexTokens,
                max: MEMORY_LIMITS.maxMaxIndexTokens,
              }),
            ),
            tokenError
              ? h('span', { className: 'tg-dsh-pingResult', 'data-tone': 'error', role: 'alert' }, tokenError)
              : null,
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            h('input', {
              id: 'tg-dsh-max-index-tokens',
              type: 'number',
              className: 'tg-dsh-input tg-dsh-numberInput tg-dsh-tabular',
              min: MEMORY_LIMITS.minMaxIndexTokens,
              max: MEMORY_LIMITS.maxMaxIndexTokens,
              step: 100,
              value: tokenDraft,
              onChange: (event) => {
                setTokenDraft(event.target.value);
                if (tokenError) setTokenError('');
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter' && !isSaving) {
                  handleApplyTokens();
                }
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                disabled: isSaving,
                onClick: handleApplyTokens,
              },
              t('settings.apply'),
            ),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.memory.remindersEnabled.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.memory.remindersEnabled.desc')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.memory.remindersEnabled.label'),
              checked: settings.memory.remindersEnabled,
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({ memory: { remindersEnabled: !settings.memory.remindersEnabled } });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.memory.mountLegacyTiangong.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.memory.mountLegacyTiangong.desc')),
            h(
              'div',
              { className: 'tg-dsh-readonlyNotice' },
              t('settings.memory.mountLegacyReadonlyNotice'),
            ),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.memory.mountLegacyTiangong.label'),
              checked: settings.memory.mountLegacyTiangong,
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({
                  memory: { mountLegacyTiangong: !settings.memory.mountLegacyTiangong },
                });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('label', {
              className: 'tg-dsh-settingLabel',
              htmlFor: 'tg-dsh-legacy-path',
            }, t('settings.memory.legacyTiangongPath.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.memory.legacyTiangongPath.desc')),
            h(
              'div',
              { className: 'tg-dsh-pathRow' },
              h('input', {
                id: 'tg-dsh-legacy-path',
                type: 'text',
                className: 'tg-dsh-input',
                value: pathDraft,
                placeholder: t('settings.memory.legacyTiangongPath.placeholder'),
                onChange: (event) => setPathDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && !isSaving) {
                    handleApplyPath(pathDraft);
                  }
                },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  disabled: isSaving,
                  onClick: () => handleApplyPath(pathDraft),
                },
                t('settings.apply'),
              ),
              pathDraft || settings.memory.legacyTiangongPath
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'tg-dsh-button',
                      disabled: isSaving,
                      onClick: () => {
                        if (!settings.memory.legacyTiangongPath) {
                          setPathDraft('');
                          return;
                        }
                        void (async () => {
                          const ok = await applyPatch({ memory: { legacyTiangongPath: '' } });
                          if (mountedRef.current && ok) {
                            setPathDraft('');
                          }
                        })();
                      },
                    },
                    t('settings.clearPath'),
                  )
                : null,
            ),
            h(
              'div',
              { className: 'tg-dsh-pathMeta' },
              h(
                'span',
                { className: 'tg-dsh-fieldHint' },
                `${t('settings.memory.legacyDefaultPathLabel')}: `,
                h('span', { className: 'tg-dsh-mono' }, legacyDefaultPath),
              ),
              legacyEffectivePath
                ? h(
                    'span',
                    { className: 'tg-dsh-fieldHint' },
                    `${t('settings.memory.legacyEffectivePathLabel')}: `,
                    h('span', { className: 'tg-dsh-mono' }, legacyEffectivePath),
                  )
                : null,
              h(
                'span',
                { className: 'tg-dsh-fieldHint' },
                `${t('settings.memory.legacyStateLabel')}: `,
                h(
                  'span',
                  {
                    className: 'tg-dsh-badge tg-dsh-tabular',
                    'data-tone': legacyDetectionTone === 'ready' ? 'ready' : undefined,
                  },
                  legacyDetectionText,
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    h(
      'div',
      { className: 'tg-dsh-card' },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h('h3', { className: 'tg-dsh-cardTitle' }, t('settings.uiHeading')),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('settings.uiSubtitle')),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-settingList' },
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.ui.sidebarTrailing.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.ui.sidebarTrailing.desc')),
          ),
          h(
            'div',
            {
              className: 'tg-dsh-radioGroup',
              role: 'radiogroup',
              'aria-label': t('settings.ui.sidebarTrailing.label'),
            },
            trailingModes.map((mode) => {
              const selected = settings.ui.sidebarTrailing === mode.id;
              return h(
                'button',
                {
                  key: mode.id,
                  type: 'button',
                  role: 'radio',
                  className: 'tg-dsh-radioOption',
                  'aria-checked': selected ? 'true' : 'false',
                  'data-selected': selected ? 'true' : 'false',
                  disabled: isSaving,
                  onClick: () => {
                    if (mode.id !== settings.ui.sidebarTrailing) {
                      void applyPatch({ ui: { sidebarTrailing: mode.id } });
                    }
                  },
                },
                h('span', { className: 'tg-dsh-radioTitle' }, mode.title),
                h('span', { className: 'tg-dsh-radioHint' }, mode.hint),
              );
            }),
          ),
        ),
      ),
    ),
    h(
      'div',
      { className: 'tg-dsh-card' },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h('h3', { className: 'tg-dsh-cardTitle' }, t('settings.guards.title')),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('settings.guards.subtitle')),
        ),
        h(
          'div',
          { className: 'tg-dsh-cardActions' },
          h(
            'div',
            {
              className: 'tg-dsh-saveFeedback',
              'data-tone': saveFeedbackTone,
              role: 'status',
              'aria-live': 'polite',
            },
            settingsState.saveStatus === 'saving'
              ? h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true })
              : null,
            h('span', null, saveFeedbackText),
          ),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-settingList' },
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.guards.commandRetry')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.guards.commandRetryHint')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.guards.commandRetry'),
              checked: settings.guards?.commandRetryEnabled !== false,
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({
                  guards: { commandRetryEnabled: !(settings.guards?.commandRetryEnabled !== false) },
                });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.guards.dangerousCommand')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.guards.dangerousCommandHint')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.guards.dangerousCommand'),
              checked: settings.guards?.dangerousCommandEnabled !== false,
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({
                  guards: { dangerousCommandEnabled: !(settings.guards?.dangerousCommandEnabled !== false) },
                });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.guards.commitReview')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.guards.commitReviewHint')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.guards.commitReview'),
              checked: settings.guards?.commitReviewEnabled !== false,
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({
                  guards: { commitReviewEnabled: !(settings.guards?.commitReviewEnabled !== false) },
                });
              },
            }),
          ),
        ),
        ...['repoHygieneEnabled', 'liveVerificationEnabled', 'protocolInjectEnabled'].map(key =>
          h('div', { key, className: 'tg-dsh-settingRow' },
            h('div', { className: 'tg-dsh-settingInfo' },
              h('span', { className: 'tg-dsh-settingLabel' }, t('settings.guards.' + key)),
              h('p', { className: 'tg-dsh-settingDesc' }, t('settings.guards.' + key + 'Hint'))),
            renderToggleSwitch({ label: t('settings.guards.' + key), checked: settings.guards[key],
              disabled: isSaving, onLabel: t('settings.toggleOn'), offLabel: t('settings.toggleOff'),
              onToggle: () => void applyPatch({ guards: { [key]: !settings.guards[key] } }) }))),
        h('div', { className: 'tg-dsh-workRow' },
          ...[['dangerousGitMaxAskPerTurn', [0, 1, 2, 3]],
            ['repoHygienePersonalPaths', ['remote_only', 'always', 'warn_only']]].map(([key, items]) =>
            h('label', { key, className: 'tg-dsh-workField' }, t('settings.guards.' + key),
              h('select', { className: 'tg-dsh-input', disabled: isSaving, value: settings.guards[key],
                onChange: e => void applyPatch({ guards: { [key]: typeof items[0] === 'number'
                  ? Number(e.target.value) : e.target.value } }) },
              items.map(x => h('option', { key: x, value: x },
                typeof x === 'number' ? x : t('settings.guards.' + x)))))),
          ...[['commitReviewMinFiles', GUARD_LIMITS.minReviewFiles, GUARD_LIMITS.maxReviewFiles],
            ['commitReviewMinLines', GUARD_LIMITS.minReviewLines, GUARD_LIMITS.maxReviewLines]].map(([key, min, max]) =>
            h('label', { key, className: 'tg-dsh-workField' }, t('settings.guards.' + key),
              h('input', { className: 'tg-dsh-input', key: settings.guards[key], type: 'number', min, max,
                defaultValue: settings.guards[key], disabled: isSaving, onBlur: e => {
                  const value = Number(e.target.value);
                  e.target.value = String(settings.guards[key]);
                  if (Number.isInteger(value) && value >= min && value <= max && settings.guards[key] !== value) {
                    void applyPatch({ guards: { [key]: value } });
                  }
                } })))),
      ),
    ),
    h(
      'div',
      { className: 'tg-dsh-card' },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h('h3', { className: 'tg-dsh-cardTitle' }, t('settings.usageHeading')),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('settings.usageSubtitle')),
        ),
        h(
          'div',
          { className: 'tg-dsh-cardActions' },
          h(
            'div',
            {
              className: 'tg-dsh-saveFeedback',
              'data-tone': saveFeedbackTone,
              role: 'status',
              'aria-live': 'polite',
            },
            settingsState.saveStatus === 'saving'
              ? h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true })
              : null,
            h('span', null, saveFeedbackText),
          ),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-settingList' },
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.ui.showTurnTail.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.ui.showTurnTail.desc')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.ui.showTurnTail.label'),
              checked: Boolean(settings.ui.showTurnTail),
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({ ui: { showTurnTail: !settings.ui.showTurnTail } });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.usage.costEnabled.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.usage.costEnabled.desc')),
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            renderToggleSwitch({
              label: t('settings.usage.costEnabled.label'),
              checked: Boolean(settings.usage?.costEnabled),
              disabled: isSaving,
              onLabel: t('settings.toggleOn'),
              offLabel: t('settings.toggleOff'),
              onToggle: () => {
                void applyPatch({ usage: { costEnabled: !settings.usage?.costEnabled } });
              },
            }),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('label', {
              className: 'tg-dsh-settingLabel',
              htmlFor: 'tg-dsh-usage-balance-threshold',
            }, t('settings.usage.balanceThresholdLabel')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.usage.balanceThresholdHint')),
            thresholdError
              ? h(
                  'span',
                  { className: 'tg-dsh-pingResult', 'data-tone': 'error', role: 'alert' },
                  t('settings.usage.balanceThresholdHint'),
                )
              : null,
          ),
          h(
            'div',
            { className: 'tg-dsh-settingControl' },
            h('input', {
              id: 'tg-dsh-usage-balance-threshold',
              type: 'number',
              className: 'tg-dsh-input tg-dsh-numberInput tg-dsh-tabular',
              min: 0,
              max: 10000000,
              step: 'any',
              value: thresholdDraft,
              onChange: (event) => {
                setThresholdDraft(event.target.value);
                if (thresholdError) setThresholdError(false);
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter' && !isSaving) {
                  void handleApplyThreshold();
                }
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                disabled: isSaving,
                onClick: () => { void handleApplyThreshold(); },
              },
              t('settings.apply'),
            ),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('label', {
              className: 'tg-dsh-settingLabel',
              htmlFor: 'tg-dsh-usage-currency',
            }, t('settings.usage.currency.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.usage.currency.desc')),
            h(
              'div',
              { className: 'tg-dsh-currencyRow' },
              h('input', {
                id: 'tg-dsh-usage-currency',
                type: 'text',
                className: 'tg-dsh-input tg-dsh-currencyInput',
                maxLength: 12,
                value: currencyDraft,
                placeholder: t('settings.usage.currency.placeholder'),
                onChange: (event) => {
                  setCurrencyDraft(event.target.value);
                  if (priceError) setPriceError('');
                },
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && !isSaving) {
                    void handleSavePriceTable();
                  }
                },
              }),
              h(
                'div',
                { className: 'tg-dsh-currencyPresets' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    disabled: isSaving,
                    onClick: () => handleApplyPreset('CNY'),
                  },
                  t('settings.usage.presetCny'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    disabled: isSaving,
                    onClick: () => handleApplyPreset('USD'),
                  },
                  t('settings.usage.presetUsd'),
                ),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingItem' },
          h(
            'div',
            { className: 'tg-dsh-settingInfo' },
            h('span', { className: 'tg-dsh-settingLabel' }, t('settings.usage.priceTable.label')),
            h('p', { className: 'tg-dsh-settingDesc' }, t('settings.usage.priceTable.desc')),
            h(
              'div',
              { className: 'tg-dsh-priceTableWrap' },
              h(
                'div',
                { className: 'tg-dsh-priceGridHeader' },
                h('span', null, t('settings.usage.priceTable.colModel')),
                PRICE_RATE_FIELDS.map((field) =>
                  h('span', { key: `hdr-${field.key}` }, t(field.labelKey))),
                h('span', null, t('settings.usage.priceTable.colActions')),
              ),
              priceRowsDraft.map((row, rowIndex) =>
                h(
                  'div',
                  { key: `${row.model}-${rowIndex}`, className: 'tg-dsh-priceRow' },
                  h(
                    'span',
                    { className: 'tg-dsh-priceModelName', title: row.model },
                    row.model,
                  ),
                  PRICE_RATE_FIELDS.map((field) =>
                    h(
                      'div',
                      { key: `${row.model}-${field.key}`, className: 'tg-dsh-priceCell' },
                      h('span', { className: 'tg-dsh-priceCellLabel' }, t(field.labelKey)),
                      h('input', {
                        type: 'number',
                        min: 0,
                        max: 1000000,
                        step: 'any',
                        className: 'tg-dsh-input tg-dsh-priceTableInput',
                        'aria-label': `${row.model} ${t(field.labelKey)}`,
                        value: row[field.key],
                        onChange: (event) => handleUpdatePriceRow(rowIndex, field.key, event.target.value),
                      }),
                    )),
                  h(
                    'div',
                    { className: 'tg-dsh-priceRowActions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tg-dsh-button tg-dsh-buttonDanger',
                        disabled: isSaving,
                        onClick: () => handleRemovePriceRow(rowIndex),
                      },
                      t('settings.usage.priceTable.remove'),
                    ),
                  ),
                )),
              h(
                'div',
                { className: 'tg-dsh-priceAddCard' },
                h(
                  'div',
                  { className: 'tg-dsh-priceAddGrid' },
                  h(
                    'div',
                    { className: 'tg-dsh-priceCell tg-dsh-priceAddModelCell' },
                    h('span', { className: 'tg-dsh-priceCellLabel' }, t('settings.usage.priceTable.colModel')),
                    h('input', {
                      type: 'text',
                      className: 'tg-dsh-input',
                      'aria-label': t('settings.usage.priceTable.colModel'),
                      placeholder: t('settings.usage.priceTable.newModelPlaceholder'),
                      value: newModelDraft.model,
                      onChange: (event) => {
                        setPriceError('');
                        setNewModelDraft((prev) => ({ ...prev, model: event.target.value }));
                      },
                    }),
                  ),
                  PRICE_RATE_FIELDS.map((field) =>
                    h(
                      'div',
                      { key: `new-${field.key}`, className: 'tg-dsh-priceCell' },
                      h('span', { className: 'tg-dsh-priceCellLabel' }, t(field.labelKey)),
                      h('input', {
                        type: 'number',
                        min: 0,
                        max: 1000000,
                        step: 'any',
                        className: 'tg-dsh-input tg-dsh-priceTableInput',
                        'aria-label': `${t('settings.usage.priceTable.addModel')} ${t(field.labelKey)}`,
                        value: newModelDraft[field.key],
                        onChange: (event) => {
                          setPriceError('');
                          setNewModelDraft((prev) => ({ ...prev, [field.key]: event.target.value }));
                        },
                      }),
                    )),
                  h(
                    'div',
                    { className: 'tg-dsh-priceRowActions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tg-dsh-button',
                        disabled: isSaving,
                        onClick: handleAddPriceModel,
                      },
                      t('settings.usage.priceTable.addModel'),
                    ),
                  ),
                ),
              ),
              priceTableInlineError
                ? h(
                    'span',
                    { className: 'tg-dsh-pingResult', 'data-tone': 'error', role: 'alert' },
                    priceTableInlineError,
                  )
                : null,
              h(
                'div',
                { className: 'tg-dsh-priceFooter' },
                h(
                  'span',
                  { className: 'tg-dsh-fieldDesc' },
                  t('settings.usage.priceTable.unitHint'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    disabled: isSaving,
                    onClick: handleSavePriceTable,
                  },
                  t('settings.usage.priceTable.save'),
                ),
              ),
            ),
          ),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-settingsFooter' },
        h(
          'span',
          {
            className: 'tg-dsh-saveFeedback',
            'data-tone': saveFeedbackTone,
            role: 'status',
            'aria-live': 'polite',
          },
          saveFeedbackText,
        ),
        confirmReset
          ? h(
              'div',
              { className: 'tg-dsh-inlineConfirm' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button tg-dsh-buttonDanger',
                  disabled: isSaving,
                  onClick: () => { void handleConfirmReset(); },
                },
                t('settings.reset.confirm'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  disabled: isSaving,
                  onClick: () => setConfirmReset(false),
                },
                t('settings.reset.cancel'),
              ),
            )
          : h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                disabled: isSaving,
                onClick: () => setConfirmReset(true),
              },
              t('settings.reset.button'),
            ),
      ),
    ),
  );
}
