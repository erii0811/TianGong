/**
 * 天工 DSH 单会话面板记忆分栏槽位（W2-S3）
 * - 挂载至 `conversation.session.panel.section`（id: SLOTS.sessionMemorySectionId, order: SLOTS.sessionMemoryOrder, locale: LOCALE_NAMESPACE）。
 * - 调用 `MEMORY_RPC_METHODS.list` 展示当前会话可用记忆列表，支持关键词快速筛选、刷新、点击展开正文与触发器、
 *   外源只读 `~/.tiangong` 徽章以及四态完备（180ms 防闪烁 + AbortController + requestSeq + 零匹配一键清空 + 错误重试）。
 */

import * as React from 'react';
import {
  LOCALE_NAMESPACE,
  MEMORY_RPC_METHODS,
  MEMORY_TYPES,
  RPC_CHANNELS,
  SLOTS,
} from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';
import { createTranslator } from '../i18n.js';

const h = React.createElement;

const LOADING_DELAY_MS = 180;

const FALLBACK_LOCALE_STORE = Object.freeze({
  subscribe: () => () => {},
  getSnapshot: () => '',
});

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

function isReadOnlyMemory(item) {
  return Boolean(
    item?.readOnly
    || item?.source === 'legacy-global'
    || item?.source === 'legacy-project',
  );
}

function matchesFilterQuery(item, query) {
  const clean = String(query ?? '').trim().toLowerCase();
  if (!clean) return true;
  const triggers = item?.triggers && typeof item.triggers === 'object' ? item.triggers : {};
  const haystack = [
    item?.title,
    item?.description,
    item?.howToApply,
    item?.body,
    item?.why,
    item?.key,
    item?.memoryType,
    item?.scope,
    ...(Array.isArray(triggers.errorCategories) ? triggers.errorCategories : []),
    ...(Array.isArray(triggers.paths) ? triggers.paths : []),
    ...(Array.isArray(triggers.keywords) ? triggers.keywords : []),
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n')
    .toLowerCase();
  return haystack.includes(clean);
}

function collectTriggerChips(item, t) {
  const triggers = item?.triggers && typeof item.triggers === 'object' ? item.triggers : {};
  const chips = [];
  for (const val of Array.isArray(triggers.errorCategories) ? triggers.errorCategories : []) {
    chips.push(`${t('memory.trigger.errorCategory')}: ${val}`);
  }
  for (const val of Array.isArray(triggers.paths) ? triggers.paths : []) {
    chips.push(`${t('memory.trigger.path')}: ${val}`);
  }
  for (const val of Array.isArray(triggers.keywords) ? triggers.keywords : []) {
    chips.push(`${t('memory.trigger.keyword')}: ${val}`);
  }
  return chips;
}

function buildCompactSummary(item) {
  const raw = String(item?.howToApply || item?.description || item?.body || '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(raw);
  return chars.length > 140 ? `${chars.slice(0, 140).join('').trimEnd()}…` : raw;
}

/**
 * 会话侧栏/浮层记忆分栏组件。
 */
export function SessionMemorySection({
  connection,
  presentation,
  dismissOverlay: _dismissOverlay,
  workspaceRoot,
  cwd,
  t: rawT,
}) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;

  const [filterInput, setFilterInput] = React.useState('');
  const [reloadToken, setReloadToken] = React.useState(0);
  const [listState, setListState] = React.useState({
    items: [],
    hasLoaded: false,
  });
  const [loading, setLoading] = React.useState(false);
  const [showLoading, setShowLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState(null);
  const [expandedKeys, setExpandedKeys] = React.useState(() => new Set());

  const mountedRef = React.useRef(true);
  const reqSeqRef = React.useRef(0);
  const abortRef = React.useRef(null);
  const loadingTimerRef = React.useRef(null);

  const effectiveWorkspaceRoot = typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? workspaceRoot.trim()
    : (typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '');
  const densityMode = presentation === 'overlay' ? 'overlay' : 'docked';

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      safeClearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    reqSeqRef.current += 1;
    const seq = reqSeqRef.current;

    abortRef.current?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    abortRef.current = controller;

    safeClearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = null;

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

    const payload = {
      scope: 'all',
      includeDisabled: false,
      ...(effectiveWorkspaceRoot ? { workspaceRoot: effectiveWorkspaceRoot } : {}),
    };

    void (async () => {
      try {
        const raw = await callTiangongRpc(
          connection,
          RPC_CHANNELS.memory,
          MEMORY_RPC_METHODS.list,
          payload,
          controller?.signal,
        );
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        const data = unwrapRpcResult(raw, 'Failed to load session memories');
        const rawItems = Array.isArray(data?.items)
          ? data.items
          : (Array.isArray(data) ? data : []);
        const activeItems = rawItems.filter((item) => item && !item.disabled);
        setListState({
          items: activeItems,
          hasLoaded: true,
        });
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
          code: typeof err?.code === 'string' ? err.code : 'tiangong/session-memory-load-failed',
          message: err instanceof Error ? err.message : String(err || t('sessionMemory.errorTitle')),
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
  }, [connection, reloadToken, effectiveWorkspaceRoot]);

  const triggerRefresh = () => {
    setReloadToken((n) => n + 1);
  };

  const toggleExpand = (itemKey) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(itemKey)) next.delete(itemKey);
      else next.add(itemKey);
      return next;
    });
  };

  const activeItems = listState.items;
  const filteredItems = filterInput.trim()
    ? activeItems.filter((item) => matchesFilterQuery(item, filterInput))
    : activeItems;
  const showInitialLoading = loading && showLoading && !listState.hasLoaded;
  const showRefreshingPill = loading && showLoading && listState.hasLoaded;

  return h(
    'section',
    {
      className: 'tg-dsh-sessionMemory',
      'data-presentation': densityMode,
      'aria-label': t('sessionMemory.title'),
    },
    h(
      'div',
      { className: 'tg-dsh-sessionMemoryToolbar tg-dsh-memToolbar' },
      h(
        'div',
        { className: 'tg-dsh-sessionMemorySearchWrap tg-dsh-memSearchWrap' },
        h('input', {
          type: 'search',
          className: 'tg-dsh-input',
          value: filterInput,
          placeholder: t('sessionMemory.searchPlaceholder'),
          'aria-label': t('sessionMemory.searchPlaceholder'),
          onChange: (event) => setFilterInput(event?.target?.value ?? ''),
        }),
      ),
      filterInput
        ? h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              onClick: () => setFilterInput(''),
            },
            t('sessionMemory.clearFilter'),
          )
        : null,
      h(
        'button',
        {
          type: 'button',
          className: 'tg-dsh-button',
          disabled: loading,
          'aria-busy': showRefreshingPill ? 'true' : undefined,
          onClick: triggerRefresh,
        },
        showRefreshingPill
          ? h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true })
          : null,
        t('sessionMemory.refresh'),
      ),
    ),
    showInitialLoading
      ? h(
          'div',
          { className: 'tg-dsh-loadingBox', role: 'status' },
          h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
          h('span', null, t('memory.state.loading')),
        )
      : loadError
        ? h(
            'div',
            { className: 'tg-dsh-errorBox', role: 'alert' },
            h(
              'div',
              { className: 'tg-dsh-errorCopy' },
              h('strong', null, t('sessionMemory.errorTitle')),
              h('span', null, loadError.message),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                disabled: loading,
                onClick: triggerRefresh,
              },
              t('sessionMemory.retry'),
            ),
          )
        : listState.hasLoaded && activeItems.length === 0
          ? h(
              'div',
              { className: 'tg-dsh-emptyBox' },
              h('h4', { className: 'tg-dsh-emptyTitle' }, t('sessionMemory.emptyTitle')),
              h('p', { className: 'tg-dsh-emptyDesc' }, t('sessionMemory.emptyDesc')),
            )
          : listState.hasLoaded && activeItems.length > 0 && filteredItems.length === 0
            ? h(
                'div',
                { className: 'tg-dsh-emptyBox' },
                h('h4', { className: 'tg-dsh-emptyTitle' }, t('sessionMemory.zeroMatch')),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    onClick: () => setFilterInput(''),
                  },
                  t('sessionMemory.clearFilter'),
                ),
              )
            : filteredItems.length > 0
              ? h(
                  'div',
                  { className: 'tg-dsh-sessionMemoryList tg-dsh-memList' },
                  filteredItems.map((item, idx) => {
                    const itemKey = String(item?.key || `${item?.scope || 'project'}:${item?.id ?? idx}`);
                    const isReadOnly = isReadOnlyMemory(item);
                    const isExpanded = expandedKeys.has(itemKey);
                    const typeKey = MEMORY_TYPES.includes(item?.memoryType) ? item.memoryType : 'lesson';
                    const scopeKey = item?.scope === 'global' ? 'global' : 'project';
                    const triggerChips = collectTriggerChips(item, t);
                    const summary = buildCompactSummary(item);

                    return h(
                      'article',
                      {
                        key: itemKey,
                        className: 'tg-dsh-sessionMemoryItem tg-dsh-memItem',
                        'data-readonly': isReadOnly ? 'true' : 'false',
                      },
                      h(
                        'div',
                        { className: 'tg-dsh-sessionMemoryHead' },
                        h(
                          'div',
                          { className: 'tg-dsh-memBadges' },
                          h(
                            'span',
                            { className: 'tg-dsh-memId tg-dsh-tabular' },
                            item?.id !== undefined && item?.id !== null ? `#${item.id}` : '#—',
                          ),
                          h('span', { className: 'tg-dsh-badge' }, t(`memory.type.${typeKey}`)),
                          h('span', { className: 'tg-dsh-badge' }, t(`memory.scope.${scopeKey}`)),
                          item?.pinned
                            ? h('span', { className: 'tg-dsh-badge', 'data-tone': 'pinned' }, t('memory.badge.pinned'))
                            : null,
                          isReadOnly
                            ? h(
                                'span',
                                { className: 'tg-dsh-badge', 'data-tone': 'readonly' },
                                t('sessionMemory.readonlyBadge'),
                              )
                            : null,
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tg-dsh-sessionMemoryTitleBtn',
                            'aria-expanded': isExpanded ? 'true' : 'false',
                            onClick: () => toggleExpand(itemKey),
                          },
                          h('span', { className: 'tg-dsh-memTitle' }, item?.title || item?.fileName || itemKey),
                        ),
                        summary
                          ? h('p', { className: 'tg-dsh-memSummary' }, summary)
                          : null,
                      ),
                      isExpanded
                        ? h(
                            'div',
                            { className: 'tg-dsh-sessionMemoryBody tg-dsh-memDetails' },
                            item?.body
                              ? h(
                                  'div',
                                  { className: 'tg-dsh-memDetailBlock' },
                                  h('span', { className: 'tg-dsh-memDetailLabel' }, t('memory.detail.body')),
                                  h('p', { className: 'tg-dsh-memDetailBody' }, item.body),
                                )
                              : null,
                            item?.why
                              ? h(
                                  'div',
                                  { className: 'tg-dsh-memDetailBlock' },
                                  h('span', { className: 'tg-dsh-memDetailLabel' }, t('memory.detail.why')),
                                  h('p', { className: 'tg-dsh-memDetailBody' }, item.why),
                                )
                              : null,
                            item?.howToApply
                              ? h(
                                  'div',
                                  { className: 'tg-dsh-memDetailBlock' },
                                  h('span', { className: 'tg-dsh-memDetailLabel' }, t('memory.detail.howToApply')),
                                  h('p', { className: 'tg-dsh-memDetailBody' }, item.howToApply),
                                )
                              : null,
                            triggerChips.length > 0
                              ? h(
                                  'div',
                                  { className: 'tg-dsh-triggerList' },
                                  triggerChips.map((chip, cIdx) =>
                                    h('span', { key: `${itemKey}-chip-${cIdx}`, className: 'tg-dsh-triggerChip' }, chip)),
                                )
                              : null,
                          )
                        : null,
                    );
                  }),
                )
              : null,
  );
}

/**
 * 安装 DSH `conversation.session.panel.section` 记忆分栏槽位，返回幂等清理函数。
 */
export function installSessionMemorySectionSlot(ctx, { connection, t, localeStore } = {}) {
  const slots = getService(ctx, 'slots');
  if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
    return () => {};
  }

  const translate = typeof t === 'function' ? t : createTranslator(ctx);
  const activeLocaleStore = localeStore && typeof localeStore.subscribe === 'function'
    ? localeStore
    : FALLBACK_LOCALE_STORE;
  const activeConnection = connection ?? getService(ctx, 'connection');

  function BoundSessionMemorySection(slotProps) {
    React.useSyncExternalStore(
      activeLocaleStore.subscribe,
      activeLocaleStore.getSnapshot,
      activeLocaleStore.getSnapshot,
    );
    return h(SessionMemorySection, {
      ...(slotProps && typeof slotProps === 'object' ? slotProps : {}),
      connection: activeConnection,
      t: translate,
    });
  }

  const stop = slots.inject('conversation.session.panel.section', () =>
    slots.register(
      {
        name: 'conversation.session.panel.section',
        id: SLOTS.sessionMemorySectionId,
        order: SLOTS.sessionMemoryOrder,
        label: () => translate('sessionMemory.title'),
        locale: LOCALE_NAMESPACE,
      },
      BoundSessionMemorySection,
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
