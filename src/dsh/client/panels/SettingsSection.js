/**
 * 天工 DSH 设置页签槽位组件与配置控制器（M1）
 * - 保留 M0 顶部探针摘要与「打开天工面板」兼容契约（tg-dsh-buttonPrimary + close() 先于 layout.selectPanel）。
 * - 提供记忆系统开关、Token 上限、只读 ~/.tiangong 挂载与路径配置、侧栏角标模式与恢复默认二次确认。
 */

import * as React from 'react';
import {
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

const h = React.createElement;

const DSH_HOST_SERVICE_KEYS = Object.freeze([
  'connection',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'sessionProjectionCache',
  'storageDomain',
  'sessions',
  'agents',
]);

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

  const maxTokens = Number(mem.maxIndexTokens);
  const clampedTokens = Number.isFinite(maxTokens)
    ? Math.min(MEMORY_LIMITS.maxMaxIndexTokens, Math.max(MEMORY_LIMITS.minMaxIndexTokens, Math.trunc(maxTokens)))
    : defaults.memory.maxIndexTokens;

  return {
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
    },
  };
}

function extractSettingsPayload(value) {
  if (value && typeof value === 'object') {
    const rawSettings = value.settings && typeof value.settings === 'object'
      ? value.settings
      : (value.memory || value.ui || value.usage ? value : null);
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
  const [confirmReset, setConfirmReset] = React.useState(false);
  const [lastFailedAction, setLastFailedAction] = React.useState(null);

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

  const handleRefreshAll = () => {
    void activeProbe.refresh();
    void activeSettings.refresh();
  };

  const applyPatch = async (patch) => {
    setLastFailedAction({ type: 'update', patch });
    const updated = await activeSettings.update(patch);
    if (updated) {
      setLastFailedAction(null);
    }
    return Boolean(updated);
  };

  const handleApplyTokens = () => {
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
    void applyPatch({ memory: { maxIndexTokens: parsed } });
  };

  const handleApplyPath = (nextPath = pathDraft) => {
    const cleaned = String(nextPath ?? '').trim();
    void applyPatch({ memory: { legacyTiangongPath: cleaned } });
  };

  const handleConfirmReset = async () => {
    setLastFailedAction({ type: 'reset' });
    const res = await activeSettings.reset();
    if (res) {
      setConfirmReset(false);
      setTokenDraft(String(res.memory.maxIndexTokens));
      setPathDraft(String(res.memory.legacyTiangongPath || ''));
      setTokenError('');
      setLastFailedAction(null);
    }
  };

  const handleRetrySave = () => {
    if (!lastFailedAction) {
      void activeSettings.refresh();
      return;
    }
    if (lastFailedAction.type === 'reset') {
      void handleConfirmReset();
    } else if (lastFailedAction.type === 'update') {
      void applyPatch(lastFailedAction.patch);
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

  const isSaving = Boolean(settingsState.saving);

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
              disabled: probeState.status === 'loading' || settingsState.status === 'loading' || isSaving,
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
                          if (ok) {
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
      h(
        'div',
        { className: 'tg-dsh-settingsFooter' },
        h(
          'span',
          { className: 'tg-dsh-saveFeedback', 'data-tone': saveFeedbackTone },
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
