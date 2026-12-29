/**
 * 天工 DSH Client 入口（M1 记忆管理 + M2 用量洞察 + M3 会话检索与会话内记忆 + M4 开发服务管理）
 * - 注册双语字典、Theme Token 样式、侧栏/行尾角标/主面板（4 页签）/详情页/右侧上下文页签/对话轮次条/输入框记忆速览/会话侧栏记忆段与完整设置页。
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
  UPSTREAM_MODULES_COUNT,
} from '../shared/constants.mjs';
import { callTiangongRpc } from '../rpc/carrier.mjs';
import { createTranslator, registerTiangongLocale } from './i18n.js';
import { installTiangongStyles } from './styles.js';
import { installTiangongPluginPage, TiangongSidebarIcon } from './slots/PluginPage.js';
import { createWorkspaceSelection, WorkspacePicker, workspaceTarget } from './workspaces.js';
import { MemoryTab } from './panels/MemoryTab.js';
import { WorkbenchTab } from './panels/WorkbenchTab.js';
import { UsageTab } from './panels/UsageTab.js';
import { SearchTab } from './panels/SearchTab.js';
import { DevServersTab } from './panels/DevServersTab.js';
import { SettingsSection, createSettingsController } from './panels/SettingsSection.js';
import {
  createMemoryStatsController,
  createTodayUsageController,
  installSidebarTrailingSlot,
} from './slots/SidebarTrailing.js';
import { installRightContextTabSlot } from './slots/RightContextTab.js';
import { installTurnTailBarSlot } from './slots/TurnTailBar.js';
import { installComposerMemorySlot } from './slots/ComposerMemoryButton.js';
import { installSessionMemorySectionSlot } from './slots/SessionMemorySection.js';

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
  'sessionQuery',
  'deepseekAccount',
]);

function getService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(key);
    } catch {
      return undefined;
    }
  }
  return ctx[key];
}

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
  const upstreamCount = Number.isFinite(data?.upstreamModulesCount) ? data.upstreamModulesCount : UPSTREAM_MODULES_COUNT;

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

function TiangongMainView({
  ctx,
  connection,
  probeController,
  settingsController,
  selection,
  memoryStatsController,
  todayUsageController,
  onOpenSession,
  t,
}) {
  const workspace = React.useSyncExternalStore(selection.subscribe, selection.getSnapshot, selection.getSnapshot);
  const [activeTab, setActiveTab] = React.useState('usage');
  const tabButtons = React.useRef({});
  const projectTab = ['review', 'engineering', 'devServers'].includes(activeTab);
  const [openFailed, setOpenFailed] = React.useState(false);
  const open = id => {
    setOpenFailed(false);
    return Promise.resolve(onOpenSession(id)).then(ok => { if (!ok) setOpenFailed(true); });
  };
  const settingsState = React.useSyncExternalStore(
    settingsController.subscribe,
    settingsController.getSnapshot,
    settingsController.getSnapshot,
  );

  React.useEffect(() => {
    settingsController.ensureLoaded();
  }, [settingsController]);

  // Only report committed main views. Never include session or workspace data.
  React.useEffect(() => {
    ctx.emit?.('tiangong-dsh/panel', true);
    return () => { ctx.emit?.('tiangong-dsh/panel', false); };
  }, [ctx]);

  const tabs = [
    { id: 'usage', label: t('tabs.usage') },
    { id: 'memory', label: t('tabs.memory') },
    { id: 'search', label: t('tabs.search') },
    { id: 'devServers', label: t('tabs.devServers') },
    ...['review', 'engineering', 'guards'].map(id => ({ id, label: t('tabs.' + id) })),
  ];
  const selectTab = id => { setOpenFailed(false); setActiveTab(id); };
  function moveTab(event, id) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = tabs.findIndex(tab => tab.id === id);
    const next = { Home: 0, End: tabs.length - 1, ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index + tabs.length - 1) % tabs.length }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    const target = tabs[next].id;
    selectTab(target);
    tabButtons.current[target]?.focus();
  }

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
            'aria-controls': activeTab === tab.id ? 'tg-dsh-tabpanel-' + tab.id : undefined,
            tabIndex: activeTab === tab.id ? 0 : -1,
            ref: node => { tabButtons.current[tab.id] = node; },
            onKeyDown: event => moveTab(event, tab.id),
            onClick: () => selectTab(tab.id),
          },
          tab.label,
        )),
    ),
    h('div', { role: 'alert', hidden: !openFailed, className: openFailed ? 'tg-dsh-errorBox' : undefined }, openFailed ? t('usage.openFailed') : ''),
    projectTab || activeTab === 'memory' ? h(WorkspacePicker, { selection: workspace, memory: activeTab === 'memory', t }) : null,
    projectTab && workspace && !workspace.current
      ? h('div', { className: 'tg-dsh-card', role: 'tabpanel', id: 'tg-dsh-tabpanel-' + activeTab,
          'aria-labelledby': 'tg-dsh-tab-' + activeTab },
          t(workspace.pending ? 'work.loading' : 'workspace.required'))
      : ['review', 'engineering', 'guards'].includes(activeTab)
      ? h(WorkbenchTab, { key: activeTab + (workspace?.current?.workspaceId ?? ''), connection, t, kind: activeTab,
          settingsState,settingsController,onReview:()=>selectTab('review'),
          target: projectTab ? workspaceTarget(workspace) : {},
          onMemoriesMutated: () => { void memoryStatsController.refresh(); } })
      : activeTab === 'usage'
      ? h(UsageTab, {
          ctx,
          connection,
          settings: settingsState?.data,
          t,
          onTodaySync: (todayData) => todayUsageController?.syncToday?.(todayData),
          onOpenSession: open,
        })
      : activeTab === 'memory'
        ? h(MemoryTab, {
            workspace,
            connection,
            t,
            settings: settingsState?.data,
            // 仅在写后的列表回读未完成时补查角标。
            onMemoriesMutated: () => { void memoryStatsController.refresh(); },
            onStatsLoaded: (stats) => memoryStatsController?.syncStats?.(stats),
          })
        : activeTab === 'search'
          ? h(SearchTab, {
              connection,
              onOpenSession: open,
              t,
            })
          : h(DevServersTab, {
              key: workspace?.current?.workspaceId,
              ...workspaceTarget(workspace),
              connection,
              t,
            }),
    h(ProbeStatusCard, { connection, probeController, t }),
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

function TiangongMainRoot({
  ctx,
  connection,
  probeController,
  settingsController,
  selection,
  memoryStatsController,
  todayUsageController,
  onOpenSession,
  t,
  localeStore,
}) {
  React.useSyncExternalStore(
    localeStore.subscribe,
    localeStore.getSnapshot,
    localeStore.getSnapshot,
  );
  return h(
    TiangongErrorBoundary,
    { t },
    h(TiangongMainView, {
      ctx,
      connection,
      probeController,
      settingsController,
      selection,
      memoryStatsController,
      todayUsageController,
      onOpenSession,
      t,
    }),
  );
}

function TiangongSettingsRoot({
  ctx,
  close,
  probeController,
  settingsController,
  t,
  localeStore,
}) {
  React.useSyncExternalStore(
    localeStore.subscribe,
    localeStore.getSnapshot,
    localeStore.getSnapshot,
  );
  return h(
    TiangongErrorBoundary,
    { t },
    h(SettingsSection, {
      ctx,
      close,
      probeController,
      settingsController,
      t,
    }),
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
      const connection = getService(ctx, 'connection');

      const probeController = createProbeController(connection);
      disposers.push(() => probeController.dispose());

      const settingsController = createSettingsController(connection);
      disposers.push(() => settingsController.dispose());

      const selection = createWorkspaceSelection();
      disposers.push(() => selection.dispose());
      // 工作区控制器可晚于插件启动，也可能在重连期间被替换。
      if (typeof ctx.inject === 'function') {
        disposers.push(ctx.inject(['workspaces'], owner =>
          selection.bind((owner.workspaces ?? getService(owner, 'workspaces'))?.list)));
      } else {
        disposers.push(selection.bind(getService(ctx, 'workspaces')?.list));
      }
      const memoryStatsController = createMemoryStatsController(connection, selection);
      disposers.push(() => memoryStatsController.dispose());

      const todayUsageController = createTodayUsageController(connection);
      disposers.push(() => todayUsageController.dispose());

      const localeStore = createLocaleSubscription(ctx);
      disposers.push(() => localeStore.dispose());

      disposers.push(registerTiangongLocale(ctx));
      disposers.push(installTiangongStyles(state => ctx.emit?.('tiangong-dsh/styles',state)));

      const t = createTranslator(ctx);

      const handleOpenSession = async sessionId => {
        try {
          const sessions = getService(ctx, 'sessions');
          const method = ['open', 'select', 'selectSession', 'setActive', 'activate']
            .find(name => typeof sessions?.[name] === 'function');
          if (!method || !sessionId || disposed) return false;
          const result = sessions[method](sessionId);
          const switched = result?.then ? await result : result;
          if (disposed || switched === false || switched?.ok === false) return false;
          getService(ctx, 'layout')?.selectPanel?.(null);
          return true;
        } catch { return false; }
      };

      const renderMainPanel = () => h(TiangongMainRoot, {
        ctx,
        connection,
        probeController,
        settingsController,
        selection,
        memoryStatsController,
        todayUsageController,
        onOpenSession: handleOpenSession,
        t,
        localeStore,
      });

      const buildSettingsSection = (props) => h(TiangongSettingsRoot, {
        ctx,
        close: props?.close,
        probeController,
        settingsController,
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

      disposers.push(
        installSidebarTrailingSlot(ctx, {
          settingsController,
          memoryStatsController,
          todayUsageController,
          t,
          localeStore,
        }),
      );

      disposers.push(
        installRightContextTabSlot(ctx, {
          settingsController,
          t,
          localeStore,
        }),
      );

      disposers.push(
        installTurnTailBarSlot(ctx, {
          settingsController,
          t,
          localeStore,
        }),
      );

      disposers.push(
        installComposerMemorySlot(ctx, {
          connection,
          t,
          localeStore,
        }),
      );

      disposers.push(
        installSessionMemorySectionSlot(ctx, {
          connection,
          t,
          localeStore,
        }),
      );

      const slots = getService(ctx, 'slots');
      if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
        const stopSettings = slots.inject('settings.section', () =>
          slots.register(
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
    ctx.effect(installAll, 'tiangong-dsh: client');
    return undefined;
  }
  return installAll();
}
