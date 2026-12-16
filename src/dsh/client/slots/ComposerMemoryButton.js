/**
 * 天工 DSH 对话输入框右侧记忆速览按钮与非阻塞浮层槽位（W2-S3）
 * - 挂载至 `conversation.input.right`（id: SLOTS.composerMemoryId, order: 40, locale: LOCALE_NAMESPACE）。
 * - 严禁顶层静态导入 `react-dom`：仅在浮层展开且存在 `document.body` 时按需尝试获取 `createPortal`，
 *   不可用时平滑降级为 `position: fixed` 行内渲染。
 * - 支持 Esc 关闭、点外部关闭、关闭后焦点归还触发按钮；内置 180ms 防闪烁、AbortController 与 requestSeq。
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
const PANEL_WIDTH = 360;
const PANEL_MIN_WIDTH = 240;
const PANEL_MAX_HEIGHT = 360;
const PANEL_GAP = 8;
const VIEWPORT_MARGIN = 12;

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

function buildCompactPreview(item) {
  const raw = String(item?.howToApply || item?.description || item?.body || '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(raw);
  return chars.length > 120 ? `${chars.slice(0, 120).join('').trimEnd()}…` : raw;
}

function placeOverlayPanel(anchorRect, viewport) {
  const vw = Number(viewport?.width) > 0 ? Number(viewport.width) : 1024;
  const vh = Number(viewport?.height) > 0 ? Number(viewport.height) : 768;
  const width = Math.min(PANEL_WIDTH, Math.max(PANEL_MIN_WIDTH, vw - VIEWPORT_MARGIN * 2));
  const maxHeight = Math.min(PANEL_MAX_HEIGHT, Math.max(180, vh - 96));
  const anchor = anchorRect || { top: vh - 64, bottom: vh - 32, left: vw - 120, right: vw - 16 };
  const above = anchor.top - PANEL_GAP - maxHeight;
  const flipsDown = above < VIEWPORT_MARGIN;
  const top = flipsDown
    ? Math.max(VIEWPORT_MARGIN, Math.round(Math.min(vh - maxHeight - VIEWPORT_MARGIN, anchor.bottom + PANEL_GAP)))
    : null;
  const bottom = flipsDown
    ? null
    : Math.max(VIEWPORT_MARGIN, Math.round(vh - anchor.top + PANEL_GAP));
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, anchor.right - width),
    Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN),
  );
  return {
    top,
    bottom,
    left: Math.round(left),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
    placement: flipsDown ? 'bottom' : 'top',
  };
}

function resolveCreatePortal() {
  if (typeof globalThis?.ReactDOM?.createPortal === 'function') {
    return globalThis.ReactDOM.createPortal;
  }
  if (typeof globalThis?.window?.ReactDOM?.createPortal === 'function') {
    return globalThis.window.ReactDOM.createPortal;
  }
  try {
    if (typeof require === 'function') {
      const reactDom = require('react-dom');
      if (typeof reactDom?.createPortal === 'function') {
        return reactDom.createPortal;
      }
      if (typeof reactDom?.default?.createPortal === 'function') {
        return reactDom.default.createPortal;
      }
    }
  } catch {
    // 沙箱/单测无 react-dom 时降级为行内固定定位渲染，不抛出异常。
  }
  return null;
}

/**
 * 对话输入框右侧天工记忆速览按钮与非阻塞浮层组件。
 */
export function ComposerMemoryButton({ connection, workspaceRoot, cwd, t: rawT }) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;

  const [open, setOpen] = React.useState(false);
  const [filterInput, setFilterInput] = React.useState('');
  const [reloadToken, setReloadToken] = React.useState(0);
  const [position, setPosition] = React.useState(() => placeOverlayPanel(null, null));
  const [listState, setListState] = React.useState({
    items: [],
    hasLoaded: false,
  });
  const [loading, setLoading] = React.useState(false);
  const [showLoading, setShowLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState(null);
  const [expandedKey, setExpandedKey] = React.useState('');

  const mountedRef = React.useRef(true);
  const buttonRef = React.useRef(null);
  const overlayRef = React.useRef(null);
  const reqSeqRef = React.useRef(0);
  const abortRef = React.useRef(null);
  const loadingTimerRef = React.useRef(null);

  const effectiveWorkspaceRoot = typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? workspaceRoot.trim()
    : (typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '');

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

  const updateOverlayPosition = () => {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : globalThis;
    const rect = typeof buttonRef.current?.getBoundingClientRect === 'function'
      ? buttonRef.current.getBoundingClientRect()
      : null;
    const viewport = {
      width: win?.innerWidth,
      height: win?.innerHeight,
    };
    const nextPos = placeOverlayPanel(rect, viewport);
    setPosition((prev) => {
      if (
        prev
        && prev.top === nextPos.top
        && prev.bottom === nextPos.bottom
        && prev.left === nextPos.left
        && prev.width === nextPos.width
        && prev.maxHeight === nextPos.maxHeight
        && prev.placement === nextPos.placement
      ) {
        return prev;
      }
      return nextPos;
    });
  };

  const closeOverlay = (restoreFocus = false) => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    safeClearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = null;
    setLoading(false);
    setShowLoading(false);
    setOpen(false);
    if (
      restoreFocus
      && buttonRef.current?.isConnected !== false
      && typeof buttonRef.current?.focus === 'function'
    ) {
      buttonRef.current.focus();
    }
  };

  React.useEffect(() => {
    if (!open) return undefined;
    updateOverlayPosition();

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : globalThis;
    const onReposition = (event) => {
      if (event?.type === 'scroll' && event?.target && overlayRef.current?.contains?.(event.target)) {
        return;
      }
      updateOverlayPosition();
    };
    const onPointerDown = (event) => {
      const target = event?.target;
      if (!target) return;
      if (buttonRef.current?.contains?.(target)) return;
      if (overlayRef.current?.contains?.(target)) return;
      closeOverlay(false);
    };
    const hasExternalModalOrDialog = (event) => {
      const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
      const overlayEl = overlayRef.current;
      const btnEl = buttonRef.current;
      const inOwnScope = (node) => Boolean(
        node && (overlayEl?.contains?.(node) || btnEl?.contains?.(node)),
      );
      const target = event?.target;
      if (target && !inOwnScope(target) && typeof target.closest === 'function') {
        if (target.closest('[aria-modal="true"], dialog[open], [role="dialog"]')) {
          return true;
        }
      }
      const activeEl = doc?.activeElement;
      if (activeEl && !inOwnScope(activeEl) && typeof activeEl.closest === 'function') {
        if (activeEl.closest('[aria-modal="true"], dialog[open], [role="dialog"]')) {
          return true;
        }
      }
      if (doc && typeof doc.querySelectorAll === 'function') {
        const modals = doc.querySelectorAll('[aria-modal="true"], dialog[open]');
        for (const modal of modals) {
          if (modal && modal !== overlayEl && !overlayEl?.contains?.(modal)) {
            return true;
          }
        }
      }
      return false;
    };
    const onKeyDown = (event) => {
      if (event?.key === 'Escape') {
        if (event.defaultPrevented || hasExternalModalOrDialog(event)) {
          return;
        }
        event.preventDefault?.();
        event.stopPropagation?.();
        closeOverlay(true);
      }
    };

    if (typeof win?.addEventListener === 'function') {
      win.addEventListener('resize', onReposition);
      win.addEventListener('scroll', onReposition, true);
      win.addEventListener('pointerdown', onPointerDown, true);
      win.addEventListener('keydown', onKeyDown, true);
    }

    return () => {
      if (typeof win?.removeEventListener === 'function') {
        win.removeEventListener('resize', onReposition);
        win.removeEventListener('scroll', onReposition, true);
        win.removeEventListener('pointerdown', onPointerDown, true);
        win.removeEventListener('keydown', onKeyDown, true);
      }
    };
  }, [open]);

  React.useEffect(() => {
    if (!open) return undefined;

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
        const data = unwrapRpcResult(raw, 'Failed to load memories');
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
          code: typeof err?.code === 'string' ? err.code : 'tiangong/memory-load-failed',
          message: err instanceof Error ? err.message : String(err || t('composer.errorTitle')),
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

    return () => {
      controller?.abort();
      safeClearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    };
  }, [open, connection, reloadToken, effectiveWorkspaceRoot]);

  const activeItems = listState.items;
  const filteredItems = filterInput.trim()
    ? activeItems.filter((item) => matchesFilterQuery(item, filterInput))
    : activeItems;
  const showInitialLoading = loading && showLoading && !listState.hasLoaded;
  const showRefreshingPill = loading && showLoading && listState.hasLoaded;
  const buttonAria = t('composer.buttonAria', { count: activeItems.length });

  const triggerButton = h(
    'span',
    { className: 'tg-dsh-composerWrap' },
    h(
      'button',
      {
        ref: buttonRef,
        type: 'button',
        className: 'tg-dsh-button tg-dsh-composerBtn',
        'aria-expanded': open ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        'aria-label': buttonAria,
        title: buttonAria,
        onClick: () => {
          if (open) {
            closeOverlay(true);
          } else {
            setOpen(true);
          }
        },
      },
      h('span', null, t('composer.buttonLabel')),
      listState.hasLoaded && activeItems.length > 0
        ? h(
            'span',
            { className: 'tg-dsh-sidebarBadge tg-dsh-tabular', 'aria-hidden': true },
            String(activeItems.length),
          )
        : null,
    ),
  );

  if (!open) {
    return triggerButton;
  }

  const overlayStyle = {
    position: 'fixed',
    ...(position.placement === 'top'
      ? { bottom: `${position.bottom}px` }
      : { top: `${position.top}px` }),
    left: `${position.left}px`,
    width: `${position.width}px`,
    maxHeight: `${position.maxHeight}px`,
    zIndex: 2000,
    transformOrigin: position.placement === 'bottom' ? 'top right' : 'bottom right',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '12px',
    overflow: 'hidden',
    borderRadius: '12px',
    border: '1px solid var(--dsw-alias-border-l2, currentColor)',
    background: 'var(--dsw-alias-bg-layer-1, Canvas)',
    color: 'var(--dsw-alias-label-primary, CanvasText)',
  };

  const overlayNode = h(
    'div',
    {
      ref: overlayRef,
      role: 'dialog',
      'aria-modal': 'false',
      'aria-label': t('composer.overlayTitle'),
      className: 'tg-dsh-card tg-dsh-composerOverlay',
      style: overlayStyle,
    },
    h(
      'div',
      { className: 'tg-dsh-composerHeader tg-dsh-cardHeader' },
      h(
        'div',
        { className: 'tg-dsh-cardTitleRow' },
        h('h3', { className: 'tg-dsh-cardTitle' }, t('composer.overlayTitle')),
        listState.hasLoaded
          ? h(
              'span',
              { className: 'tg-dsh-badge tg-dsh-tabular' },
              t('composer.count', { count: filteredItems.length }),
            )
          : null,
        showRefreshingPill
          ? h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true })
          : null,
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'tg-dsh-button',
          onClick: () => closeOverlay(true),
        },
        t('composer.close'),
      ),
    ),
    h(
      'div',
      { className: 'tg-dsh-composerSearchRow tg-dsh-memToolbar' },
      h(
        'div',
        { className: 'tg-dsh-memSearchWrap' },
        h('input', {
          type: 'search',
          className: 'tg-dsh-input',
          value: filterInput,
          placeholder: t('composer.searchPlaceholder'),
          'aria-label': t('composer.searchPlaceholder'),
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
            t('composer.clearFilter'),
          )
        : null,
    ),
    h(
      'div',
      { className: 'tg-dsh-composerBody' },
      showInitialLoading
        ? h(
            'div',
            { className: 'tg-dsh-loadingBox', role: 'status' },
            h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
            h('span', null, t('composer.loading')),
          )
        : loadError
          ? h(
              'div',
              { className: 'tg-dsh-errorBox', role: 'alert' },
              h(
                'div',
                { className: 'tg-dsh-errorCopy' },
                h('strong', null, t('composer.errorTitle')),
                h('span', null, loadError.message),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  disabled: loading,
                  onClick: () => setReloadToken((n) => n + 1),
                },
                t('composer.retry'),
              ),
            )
          : listState.hasLoaded && activeItems.length === 0
            ? h(
                'div',
                { className: 'tg-dsh-emptyBox' },
                h('strong', { className: 'tg-dsh-emptyTitle' }, t('composer.emptyTitle')),
                h('p', { className: 'tg-dsh-emptyDesc' }, t('composer.emptyDesc')),
              )
            : listState.hasLoaded && activeItems.length > 0 && filteredItems.length === 0
              ? h(
                  'div',
                  { className: 'tg-dsh-emptyBox' },
                  h('strong', { className: 'tg-dsh-emptyTitle' }, t('composer.zeroMatchTitle')),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tg-dsh-button',
                      onClick: () => setFilterInput(''),
                    },
                    t('composer.clearFilter'),
                  ),
                )
              : filteredItems.length > 0
                ? h(
                    'div',
                    { className: 'tg-dsh-composerList tg-dsh-memList' },
                    filteredItems.map((item, idx) => {
                      const itemKey = String(item?.key || `${item?.scope || 'project'}:${item?.id ?? idx}`);
                      const isReadOnly = isReadOnlyMemory(item);
                      const isExpanded = expandedKey === itemKey;
                      const typeKey = MEMORY_TYPES.includes(item?.memoryType) ? item.memoryType : 'lesson';
                      const scopeKey = item?.scope === 'global' ? 'global' : 'project';
                      const preview = buildCompactPreview(item);

                      return h(
                        'article',
                        {
                          key: itemKey,
                          className: 'tg-dsh-composerItem tg-dsh-memItem',
                          'data-readonly': isReadOnly ? 'true' : 'false',
                        },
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
                          isReadOnly
                            ? h(
                                'span',
                                { className: 'tg-dsh-badge', 'data-tone': 'readonly' },
                                t('composer.readonlyBadge'),
                              )
                            : null,
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tg-dsh-sessionMemoryTitleBtn',
                            'aria-expanded': isExpanded ? 'true' : 'false',
                            onClick: () => setExpandedKey((prev) => (prev === itemKey ? '' : itemKey)),
                          },
                          h('span', { className: 'tg-dsh-memTitle' }, item?.title || item?.fileName || itemKey),
                        ),
                        preview
                          ? h('p', { className: 'tg-dsh-memSummary' }, preview)
                          : null,
                        isExpanded && item?.body
                          ? h(
                              'div',
                              { className: 'tg-dsh-memDetails' },
                              h('p', { className: 'tg-dsh-memDetailBody' }, item.body),
                            )
                          : null,
                      );
                    }),
                  )
                : null,
    ),
  );

  let renderedOverlay = overlayNode;
  if (typeof globalThis.document !== 'undefined' && globalThis.document.body) {
    const createPortal = resolveCreatePortal();
    if (typeof createPortal === 'function') {
      renderedOverlay = createPortal(overlayNode, globalThis.document.body);
    }
  }

  return h(React.Fragment, null, triggerButton, renderedOverlay);
}

/**
 * 安装 DSH `conversation.input.right` 记忆速览按钮槽位，返回幂等清理函数。
 */
export function installComposerMemorySlot(ctx, { connection, t, localeStore } = {}) {
  const slots = getService(ctx, 'slots');
  if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
    return () => {};
  }

  const translate = typeof t === 'function' ? t : createTranslator(ctx);
  const activeLocaleStore = localeStore && typeof localeStore.subscribe === 'function'
    ? localeStore
    : FALLBACK_LOCALE_STORE;
  const activeConnection = connection ?? getService(ctx, 'connection');

  function BoundComposerMemoryButton(slotProps) {
    React.useSyncExternalStore(
      activeLocaleStore.subscribe,
      activeLocaleStore.getSnapshot,
      activeLocaleStore.getSnapshot,
    );
    return h(ComposerMemoryButton, {
      ...(slotProps && typeof slotProps === 'object' ? slotProps : {}),
      connection: activeConnection,
      t: translate,
    });
  }

  const stop = slots.inject('conversation.input.right', () =>
    slots.register(
      {
        name: 'conversation.input.right',
        id: SLOTS.composerMemoryId,
        order: 40,
        label: () => translate('composer.buttonLabel'),
        locale: LOCALE_NAMESPACE,
      },
      BoundComposerMemoryButton,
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
