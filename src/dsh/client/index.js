/**
 * 天工 DSH Client 最小入口（M0 探针阶段）
 * - 注册双语字典、Theme Token 样式、侧栏/主面板/详情页槽位与设置页摘要。
 * - 通过 React.useSyncExternalStore 订阅 `locale/change` 实现切换语言即时重渲染。
 */

import * as React from 'react';
import {
  CLIENT_PLUGIN_NAME,
  LOCALE_NAMESPACE,
  PACKAGE_NAME,
  PLUGIN_ID,
  PLUGIN_VERSION,
  RPC_CHANNELS,
  SLOTS,
} from '../shared/constants.mjs';
import { callTiangongRpc } from '../rpc/carrier.mjs';
import { createTranslator, registerTiangongLocale } from './i18n.js';
import { installTiangongStyles } from './styles.js';
import { installTiangongPluginPage, TiangongSidebarIcon } from './slots/PluginPage.js';

const h = React.createElement;

export const name = CLIENT_PLUGIN_NAME;
export const inject = ['slots', 'connection', 'locale'];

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

function unwrapRpcResult(response, fallbackMessage) {
  if (response && typeof response === 'object') {
    if (response.ok === false) {
      const err = new Error(response.error?.message || fallbackMessage);
      err.code = response.error?.code || 'tiangong/rpc-error';
      throw err;
    }
    if (response.ok === true && Object.hasOwn(response, 'value')) {
      return response.value;
    }
  }
  return response;
}

function createProbeController(connection) {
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
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (next) => {
    state = next;
    notify();
  };

  const refresh = async () => {
    if (disposed) return null;
    requestSeq += 1;
    const seq = requestSeq;
    activeAbort?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = controller;

    setState({
      status: 'loading',
      data: state.data,
      error: null,
    });

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.probe,
        'probe.status',
        {},
        controller?.signal,
      );
      if (disposed || seq !== requestSeq) return null;
      const data = unwrapRpcResult(raw, 'Host probe status failed');
      setState({
        status: 'ready',
        data: data && typeof data === 'object' ? data : {},
        error: null,
      });
      return data;
    } catch (err) {
      if (disposed || seq !== requestSeq || controller?.signal?.aborted || err?.name === 'AbortError') {
        return null;
      }
      setState({
        status: 'error',
        data: state.data,
        error: {
          code: typeof err?.code === 'string' ? err.code : 'tiangong/probe-failed',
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

  const subscribe = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = () => state;

  const dispose = () => {
    disposed = true;
    activeAbort?.abort();
    activeAbort = null;
    listeners.clear();
  };

  return {
    subscribe,
    getSnapshot,
    refresh,
    ensureLoaded,
    dispose,
  };
}

function summarizeServices(dshServices) {
  const map = dshServices && typeof dshServices === 'object' ? dshServices : {};
  const extraKeys = Object.keys(map).filter((key) => !DSH_HOST_SERVICE_KEYS.includes(key));
  const keys = [...DSH_HOST_SERVICE_KEYS, ...extraKeys];
  let available = 0;
  const entries = keys.map((key) => {
    const ok = Boolean(map[key]);
    if (ok) available += 1;
    return { key, available: ok };
  });
  return {
    entries,
    available,
    total: entries.length,
  };
}

function formatTimestamp(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export class TiangongErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error || ''),
    };
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }
    const { t } = this.props;
    const title = typeof t === 'function' ? t('errorBoundary.title') : 'TianGong panel failed to render';
    const hint = typeof t === 'function'
      ? t('errorBoundary.hint')
      : 'Isolated inside local error boundary without affecting the host UI.';
    const retry = typeof t === 'function' ? t('errorBoundary.retry') : 'Retry';

    return h(
      'section',
      { className: 'tg-dsh-errorBoundary', role: 'alert' },
      h('strong', { className: 'tg-dsh-errorBoundaryTitle' }, title),
      h(
        'p',
        { className: 'tg-dsh-errorBoundaryText' },
        this.state.message ? `${hint} (${this.state.message})` : hint,
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'tg-dsh-button',
          onClick: () => this.setState({ hasError: false, message: '' }),
        },
        retry,
      ),
    );
  }
}

function ProbeStatusCard({ connection, probeController, t }) {
  const probeState = React.useSyncExternalStore(
    probeController.subscribe,
    probeController.getSnapshot,
    probeController.getSnapshot,
  );
  const [pingInput, setPingInput] = React.useState('');
  const [pingState, setPingState] = React.useState({
    status: 'idle',
    data: null,
    error: '',
  });
  const pingAbortRef = React.useRef(null);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    probeController.ensureLoaded();
    return () => {
      mountedRef.current = false;
      pingAbortRef.current?.abort();
      pingAbortRef.current = null;
    };
  }, [probeController]);

  const handlePing = async () => {
    pingAbortRef.current?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    pingAbortRef.current = controller;

    setPingState({ status: 'loading', data: null, error: '' });
    const startedAt = typeof performance?.now === 'function' ? performance.now() : Date.now();
    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.probe,
        'probe.ping',
        { echo: pingInput },
        controller?.signal,
      );
      if (!mountedRef.current || controller?.signal?.aborted) return;
      const value = unwrapRpcResult(raw, 'Ping failed');
      const endedAt = typeof performance?.now === 'function' ? performance.now() : Date.now();
      const latencyMs = Math.max(0, Math.round(endedAt - startedAt));
      setPingState({
        status: 'ready',
        data: {
          pong: Boolean(value?.pong ?? true),
          echo: typeof value?.echo === 'string' ? value.echo : 'pong',
          timestamp: value?.timestamp,
          latencyMs,
        },
        error: '',
      });
    } catch (err) {
      if (!mountedRef.current || controller?.signal?.aborted || err?.name === 'AbortError') return;
      setPingState({
        status: 'error',
        data: null,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (pingAbortRef.current === controller) {
        pingAbortRef.current = null;
      }
    }
  };

  const isLoading = probeState.status === 'loading' || probeState.status === 'idle';
  const isError = probeState.status === 'error';
  const isReady = probeState.status === 'ready' && probeState.data;
  const statusTone = isError ? 'error' : isReady ? 'ready' : 'loading';
  const statusLabel = isError
    ? t('probe.status.error')
    : isReady
      ? t('probe.status.ready')
      : probeState.status === 'loading'
        ? t('probe.status.loading')
        : t('probe.status.idle');

  const data = probeState.data;
  const services = summarizeServices(data?.dshServices);
  const nodeVersion = data?.nodeVersion ? `v${String(data.nodeVersion).replace(/^v/, '')}` : '—';
  const upstreamCount = Number.isFinite(data?.upstreamModulesCount) ? data.upstreamModulesCount : 13;

  return h(
    'section',
    { className: 'tg-dsh-card', 'aria-label': t('probe.title') },
    h(
      'div',
      { className: 'tg-dsh-cardHeader' },
      h(
        'div',
        { className: 'tg-dsh-cardHeading' },
        h(
          'div',
          { className: 'tg-dsh-cardTitleRow' },
          h('h2', { className: 'tg-dsh-cardTitle' }, t('probe.title')),
          h(
            'span',
            { className: 'tg-dsh-statusPill', 'data-tone': statusTone },
            h('span', { className: 'tg-dsh-statusDot', 'aria-hidden': true }),
            statusLabel,
          ),
        ),
        h('p', { className: 'tg-dsh-cardSubtitle' }, t('probe.subtitle')),
      ),
      h(
        'div',
        { className: 'tg-dsh-cardActions' },
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            disabled: probeState.status === 'loading',
            onClick: () => { void probeController.refresh(); },
          },
          probeState.status === 'loading' ? t('probe.status.loading') : t('probe.refresh'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button tg-dsh-buttonPrimary',
            disabled: pingState.status === 'loading',
            onClick: () => { void handlePing(); },
          },
          pingState.status === 'loading' ? t('probe.pingRunning') : t('probe.pingButton'),
        ),
      ),
    ),
    isLoading && !data
      ? h(
          'div',
          { className: 'tg-dsh-loadingBox', role: 'status' },
          h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
          h('span', null, t('probe.loadingHint')),
        )
      : null,
    isError
      ? h(
          'div',
          { className: 'tg-dsh-errorBox', role: 'alert' },
          h(
            'div',
            { className: 'tg-dsh-errorCopy' },
            h('strong', null, t('probe.errorTitle')),
            h(
              'span',
              null,
              probeState.error?.code
                ? `${probeState.error.message} (${probeState.error.code})`
                : (probeState.error?.message || ''),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              onClick: () => { void probeController.refresh(); },
            },
            t('probe.retry'),
          ),
        )
      : null,
    data
      ? h(
          React.Fragment,
          null,
          h(
            'div',
            { className: 'tg-dsh-metricsGrid' },
            h(
              'div',
              { className: 'tg-dsh-metricCell' },
              h('span', { className: 'tg-dsh-metricLabel' }, t('probe.nodeVersion')),
              h('strong', { className: 'tg-dsh-metricValue' }, nodeVersion),
            ),
            h(
              'div',
              { className: 'tg-dsh-metricCell' },
              h('span', { className: 'tg-dsh-metricLabel' }, t('probe.upstreamModules')),
              h(
                'strong',
                { className: 'tg-dsh-metricValue' },
                t('probe.upstreamReadyCount', { count: upstreamCount }),
              ),
            ),
            h(
              'div',
              { className: 'tg-dsh-metricCell' },
              h('span', { className: 'tg-dsh-metricLabel' }, t('probe.pluginId')),
              h(
                'strong',
                { className: 'tg-dsh-metricValue' },
                `${data.pluginId || PLUGIN_ID} · v${data.version || PLUGIN_VERSION}`,
              ),
            ),
            h(
              'div',
              { className: 'tg-dsh-metricCell' },
              h('span', { className: 'tg-dsh-metricLabel' }, t('probe.lastChecked')),
              h('strong', { className: 'tg-dsh-metricValue' }, formatTimestamp(data.timestamp)),
            ),
          ),
          h(
            'div',
            { className: 'tg-dsh-servicesSection' },
            h(
              'p',
              { className: 'tg-dsh-sectionLabel' },
              t('probe.servicesTitle', { available: services.available, total: services.total }),
            ),
            h(
              'div',
              { className: 'tg-dsh-servicesGrid' },
              services.entries.map((entry) =>
                h(
                  'div',
                  {
                    key: entry.key,
                    className: 'tg-dsh-serviceBadge',
                    'data-available': entry.available ? 'true' : 'false',
                  },
                  h('span', { className: 'tg-dsh-serviceName', title: entry.key }, entry.key),
                  h(
                    'span',
                    { className: 'tg-dsh-serviceState' },
                    h('span', { className: 'tg-dsh-statusDot', 'aria-hidden': true }),
                    entry.available ? t('probe.serviceAvailable') : t('probe.serviceUnavailable'),
                  ),
                )),
            ),
          ),
        )
      : null,
    h(
      'div',
      { className: 'tg-dsh-pingSection' },
      h(
        'div',
        { className: 'tg-dsh-cardHeading' },
        h('p', { className: 'tg-dsh-sectionLabel' }, t('probe.pingTitle')),
        h('p', { className: 'tg-dsh-cardSubtitle' }, t('probe.pingDescription')),
      ),
      h(
        'div',
        { className: 'tg-dsh-pingRow' },
        h('input', {
          type: 'text',
          className: 'tg-dsh-input',
          value: pingInput,
          placeholder: t('probe.pingPlaceholder'),
          'aria-label': t('probe.pingTitle'),
          onChange: (event) => setPingInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && pingState.status !== 'loading') {
              void handlePing();
            }
          },
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            disabled: pingState.status === 'loading',
            onClick: () => { void handlePing(); },
          },
          pingState.status === 'loading' ? t('probe.pingRunning') : t('probe.pingButton'),
        ),
      ),
      pingState.status === 'ready' && pingState.data
        ? h(
            'p',
            { className: 'tg-dsh-pingResult', 'data-tone': 'ready' },
            t('probe.pingSuccess', {
              ms: pingState.data.latencyMs,
              echo: pingState.data.echo,
            }),
          )
        : null,
      pingState.status === 'error'
        ? h(
            'p',
            { className: 'tg-dsh-pingResult', 'data-tone': 'error', role: 'alert' },
            t('probe.pingError', { error: pingState.error }),
          )
        : null,
    ),
  );
}

function TiangongMainView({ connection, probeController, t }) {
  const [activeTab, setActiveTab] = React.useState('usage');
  const tabs = [
    { id: 'usage', label: t('tabs.usage') },
    { id: 'memory', label: t('tabs.memory') },
  ];

  const isUsage = activeTab === 'usage';
  const placeholderBadge = isUsage ? t('placeholder.usage.badge') : t('placeholder.memory.badge');
  const placeholderTitle = isUsage ? t('placeholder.usage.title') : t('placeholder.memory.title');
  const placeholderDesc = isUsage
    ? t('placeholder.usage.description')
    : t('placeholder.memory.description');

  return h(
    'div',
    { className: 'tg-dsh-root' },
    h(
      'header',
      { className: 'tg-dsh-header' },
      h(
        'div',
        { className: 'tg-dsh-brand' },
        h(
          'div',
          { className: 'tg-dsh-brandMark', 'aria-hidden': true },
          h(TiangongSidebarIcon, { size: 20 }),
        ),
        h(
          'div',
          { className: 'tg-dsh-brandCopy' },
          h(
            'div',
            { className: 'tg-dsh-titleRow' },
            h('h1', { className: 'tg-dsh-title' }, t('panel.title')),
            h('span', { className: 'tg-dsh-version' }, `v${PLUGIN_VERSION}`),
          ),
          h('p', { className: 'tg-dsh-subtitle' }, t('panel.subtitle')),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-headerMeta' },
        h('span', { className: 'tg-dsh-stageBadge' }, t('panel.stageBadge')),
      ),
    ),
    h(
      'div',
      { className: 'tg-dsh-tabs', role: 'tablist', 'aria-label': t('tabs.ariaLabel') },
      tabs.map((tab) =>
        h(
          'button',
          {
            key: tab.id,
            type: 'button',
            role: 'tab',
            id: `tg-dsh-tab-${tab.id}`,
            className: 'tg-dsh-tab',
            'aria-selected': activeTab === tab.id,
            'aria-controls': `tg-dsh-tabpanel-${tab.id}`,
            onClick: () => setActiveTab(tab.id),
          },
          tab.label,
        )),
    ),
    h(
      'section',
      {
        className: 'tg-dsh-card',
        role: 'tabpanel',
        id: `tg-dsh-tabpanel-${activeTab}`,
        'aria-labelledby': `tg-dsh-tab-${activeTab}`,
      },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h(
            'div',
            { className: 'tg-dsh-cardTitleRow' },
            h('h2', { className: 'tg-dsh-cardTitle' }, placeholderTitle),
            h('span', { className: 'tg-dsh-placeholderBadge' }, placeholderBadge),
          ),
          h('p', { className: 'tg-dsh-cardSubtitle' }, placeholderDesc),
        ),
      ),
    ),
    h(ProbeStatusCard, { connection, probeController, t }),
  );
}

function TiangongSettingsView({ ctx, close, probeController, t }) {
  const probeState = React.useSyncExternalStore(
    probeController.subscribe,
    probeController.getSnapshot,
    probeController.getSnapshot,
  );

  React.useEffect(() => {
    probeController.ensureLoaded();
  }, [probeController]);

  const data = probeState.data;
  const services = summarizeServices(data?.dshServices);
  const nodeVersion = data?.nodeVersion ? `v${String(data.nodeVersion).replace(/^v/, '')}` : '—';

  let probeSummaryText = t('settings.probeSummaryLoading');
  let summaryTone = 'loading';
  if (probeState.status === 'ready' && data) {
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
            h('span', { className: 'tg-dsh-version' }, `v${data?.version || PLUGIN_VERSION}`),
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
              disabled: probeState.status === 'loading',
              onClick: () => { void probeController.refresh(); },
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
          h('span', { className: 'tg-dsh-settingsVal' }, `v${data?.version || PLUGIN_VERSION}`),
        ),
        h(
          'div',
          { className: 'tg-dsh-settingsRow' },
          h('span', { className: 'tg-dsh-settingsKey' }, t('settings.packageLabel')),
          h('span', { className: 'tg-dsh-settingsVal' }, data?.packageName || PACKAGE_NAME),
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
  );
}

function createLocaleSubscription(ctx) {
  let version = 0;
  const listeners = new Set();
  let unsubscribeHost = null;

  const onChange = () => {
    version += 1;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const attachHostListener = () => {
    if (unsubscribeHost || typeof ctx?.on !== 'function') return;
    const off = ctx.on('locale/change', onChange);
    if (typeof off === 'function') {
      unsubscribeHost = off;
    } else if (typeof ctx?.off === 'function') {
      unsubscribeHost = () => ctx.off('locale/change', onChange);
    } else {
      unsubscribeHost = () => {};
    }
  };

  const detachHostListener = () => {
    const fn = unsubscribeHost;
    unsubscribeHost = null;
    if (typeof fn === 'function') {
      fn();
    }
  };

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wasEmpty = listeners.size === 0;
    listeners.add(listener);
    if (wasEmpty) {
      attachHostListener();
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (listeners.size === 0) {
        detachHostListener();
      }
    };
  };

  const getSnapshot = () => {
    const localeState = ctx?.locale?.getLocale?.();
    const active = localeState?.active ?? '';
    const revision = localeState?.revision ?? version;
    return `${active}:${revision}`;
  };

  const dispose = () => {
    listeners.clear();
    detachHostListener();
  };

  return { subscribe, getSnapshot, dispose };
}

function TiangongMainRoot({ connection, probeController, t, localeStore }) {
  React.useSyncExternalStore(
    localeStore.subscribe,
    localeStore.getSnapshot,
    localeStore.getSnapshot,
  );
  return h(
    TiangongErrorBoundary,
    { t },
    h(TiangongMainView, { connection, probeController, t }),
  );
}

function TiangongSettingsRoot({ ctx, close, probeController, t, localeStore }) {
  React.useSyncExternalStore(
    localeStore.subscribe,
    localeStore.getSnapshot,
    localeStore.getSnapshot,
  );
  return h(
    TiangongErrorBoundary,
    { t },
    h(TiangongSettingsView, { ctx, close, probeController, t }),
  );
}

/**
 * Cordis Client 插件入口。
 * @param {object} ctx
 */
export function apply(ctx) {
  const installAll = () => {
    const disposers = [];
    let disposed = false;

    const unwind = () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of [...disposers].reverse()) {
        try {
          if (typeof dispose === 'function') {
            dispose();
          } else if (typeof dispose?.dispose === 'function') {
            dispose.dispose();
          }
        } catch {
          // Unwind remaining registrations cleanly even if one fails.
        }
      }
    };

    try {
      const probeController = createProbeController(ctx?.connection);
      disposers.push(() => probeController.dispose());

      const localeStore = createLocaleSubscription(ctx);
      disposers.push(() => localeStore.dispose());

      disposers.push(registerTiangongLocale(ctx));
      disposers.push(installTiangongStyles());

      const t = createTranslator(ctx);

      const renderMainPanel = () => h(TiangongMainRoot, {
        connection: ctx?.connection,
        probeController,
        t,
        localeStore,
      });

      const buildSettingsSection = (props) => h(TiangongSettingsRoot, {
        ctx,
        close: props?.close,
        probeController,
        t,
        localeStore,
      });

      disposers.push(
        installTiangongPluginPage(ctx, {
          packageName: PACKAGE_NAME,
          renderPanel: renderMainPanel,
          getLabel: () => t('sidebar.title'),
          getOpenLabel: () => t('action.openPanel'),
        }),
      );

      if (typeof ctx?.slots?.inject === 'function' && typeof ctx?.slots?.register === 'function') {
        const stopSettings = ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: SLOTS.settingsSectionId,
              order: SLOTS.settingsOrder,
              label: () => t('settings.title'),
              locale: LOCALE_NAMESPACE,
            },
            buildSettingsSection,
          ));
        if (typeof stopSettings === 'function' || typeof stopSettings?.dispose === 'function') {
          disposers.push(stopSettings);
        }
      }

      return unwind;
    } catch (err) {
      unwind();
      throw err;
    }
  };

  if (typeof ctx?.effect === 'function') {
    ctx.effect(installAll, 'tiangong-dsh: client probe');
    return undefined;
  }
  return installAll();
}
