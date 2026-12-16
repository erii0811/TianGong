/**
 * 天工 DSH 跨会话全文检索主页签组件（W2-S3）
 * - 调用 `/api/tiangong-dsh/usage` 的 `usage.search` RPC 检索全量会话历史。
 * - 严格遵守 React 7 原语约束、180ms 防闪烁延迟、AbortController + requestSeq 竞态防护，
 *   完整区分「未检索引导」「宿主不支持」「检索零匹配（一键清除）」「错误（保留输入+重试）」四态。
 */

import * as React from 'react';
import { RPC_CHANNELS } from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';
import {
  DEFAULT_SESSION_SEARCH_LIMIT,
  USAGE_ERROR_CODES,
  USAGE_RPC_METHODS,
} from '../../usage/types.mjs';
import { formatExactTokens } from '../../usage/pricing.mjs';

const h = React.createElement;

const LOADING_DELAY_MS = 180;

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

function formatSearchError(err, t) {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'tiangong/unreachable' || code === 'tiangong/no-connection') {
    return t('usage.error.unreachable');
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  return msg || t('search.errorTitle');
}

function formatDateTimeShort(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime()) || d.getTime() <= 0) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

function normalizeSearchHit(rawItem) {
  const item = rawItem && typeof rawItem === 'object' ? rawItem : {};
  const header = item.header && typeof item.header === 'object' ? item.header : {};
  const rawMatch = item.bestMatch && typeof item.bestMatch === 'object' ? item.bestMatch : null;

  const sessionId = String(item.sessionId || header.id || '').trim();
  const createdAt = item.createdAt ?? header.createdAt ?? null;
  const cwd = typeof (item.cwd ?? header.cwd) === 'string' ? String(item.cwd ?? header.cwd).trim() : '';
  const parentSession = typeof (item.parentSession ?? header.parentSession) === 'string'
    ? String(item.parentSession ?? header.parentSession).trim()
    : '';
  const origin = typeof (item.origin ?? header.origin) === 'string'
    ? String(item.origin ?? header.origin).trim()
    : '';

  return {
    sessionId,
    createdAt,
    cwd,
    parentSession,
    origin,
    live: item.live === true,
    persisted: item.persisted === true,
    formatStatus: typeof item.formatStatus === 'string' ? item.formatStatus.trim() : '',
    bestMatch: rawMatch
      ? {
          seq: rawMatch.seq ?? null,
          type: typeof rawMatch.type === 'string' ? rawMatch.type.trim() : '',
          time: rawMatch.time ?? null,
          surface: typeof rawMatch.surface === 'string' ? rawMatch.surface.trim() : '',
          snippet: typeof rawMatch.snippet === 'string' ? rawMatch.snippet : '',
        }
      : null,
  };
}

function makeHitKey(item, fallbackIdx = 0) {
  const sid = item?.sessionId || '';
  const seq = item?.bestMatch?.seq;
  if (sid) {
    return `${sid}#${seq !== null && seq !== undefined ? String(seq) : String(fallbackIdx)}`;
  }
  return `hit-${fallbackIdx}`;
}

function createInitialSearchState() {
  return {
    supported: true,
    searched: false,
    submittedQuery: '',
    items: [],
    nextCursor: null,
    reason: '',
  };
}

/**
 * 跨会话全文检索页签组件。
 */
export function SearchTab({ connection, onOpenSession, t: rawT }) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;

  const [queryInput, setQueryInput] = React.useState('');
  const [searchState, setSearchState] = React.useState(createInitialSearchState);
  const [loading, setLoading] = React.useState(false);
  const [showLoading, setShowLoading] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [loadError, setLoadError] = React.useState(null);
  const [expandedKeys, setExpandedKeys] = React.useState(() => new Set());

  const mountedRef = React.useRef(true);
  const reqSeqRef = React.useRef(0);
  const abortRef = React.useRef(null);
  const loadingTimerRef = React.useRef(null);
  const lastSubmittedRef = React.useRef('');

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

  const executeSearch = async ({ query, cursor = null, append = false }) => {
    const cleanQuery = String(query ?? '').trim();
    if (!cleanQuery) {
      reqSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      safeClearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
      setLoading(false);
      setShowLoading(false);
      setLoadingMore(false);
      setLoadError(null);
      setExpandedKeys(new Set());
      setSearchState(createInitialSearchState());
      lastSubmittedRef.current = '';
      return;
    }

    reqSeqRef.current += 1;
    const seq = reqSeqRef.current;

    abortRef.current?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    abortRef.current = controller;

    safeClearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = null;

    setLoadError(null);
    if (append) {
      setLoadingMore(true);
    } else {
      lastSubmittedRef.current = cleanQuery;
      setExpandedKeys(new Set());
      setLoading(true);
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
    }

    const payload = {
      query: cleanQuery,
      limit: DEFAULT_SESSION_SEARCH_LIMIT,
      ...(cursor ? { cursor } : {}),
    };

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.usage,
        USAGE_RPC_METHODS.search,
        payload,
        controller?.signal,
      );
      if (!mountedRef.current || seq !== reqSeqRef.current) return;

      const data = unwrapRpcResult(raw, 'Failed to search sessions');
      const supported = data?.supported !== false;
      if (!supported) {
        setSearchState({
          supported: false,
          searched: false,
          submittedQuery: cleanQuery,
          items: [],
          nextCursor: null,
          reason: typeof data?.reason === 'string' ? data.reason.trim() : '',
        });
        return;
      }

      if (!append && data?.searched === false) {
        setSearchState(createInitialSearchState());
        return;
      }

      const incoming = Array.isArray(data?.items)
        ? data.items.map((item) => normalizeSearchHit(item))
        : [];
      const nextCursor = typeof data?.nextCursor === 'string' && data.nextCursor
        ? data.nextCursor
        : null;

      setSearchState((prev) => {
        if (!append) {
          return {
            supported: true,
            searched: true,
            submittedQuery: cleanQuery,
            items: incoming,
            nextCursor,
            reason: '',
          };
        }
        const seen = new Set(prev.items.map((item, idx) => makeHitKey(item, idx)));
        const merged = [...prev.items];
        for (let idx = 0; idx < incoming.length; idx += 1) {
          const item = incoming[idx];
          const hitKey = makeHitKey(item, prev.items.length + idx);
          if (seen.has(hitKey)) continue;
          seen.add(hitKey);
          merged.push(item);
        }
        return {
          supported: true,
          searched: true,
          submittedQuery: prev.submittedQuery || cleanQuery,
          items: merged,
          nextCursor,
          reason: '',
        };
      });
    } catch (err) {
      if (
        !mountedRef.current
        || seq !== reqSeqRef.current
        || controller?.signal?.aborted
        || err?.name === 'AbortError'
        || err?.code === USAGE_ERROR_CODES.CANCELLED
      ) {
        return;
      }
      setLoadError({
        code: typeof err?.code === 'string' ? err.code : 'tiangong/search-failed',
        message: formatSearchError(err, t),
        retryAppend: Boolean(append),
        retryCursor: cursor || null,
        retryQuery: cleanQuery,
      });
    } finally {
      if (seq === reqSeqRef.current) {
        safeClearTimeout(loadingTimerRef.current);
        loadingTimerRef.current = null;
        if (mountedRef.current) {
          setLoading(false);
          setShowLoading(false);
          setLoadingMore(false);
        }
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  };

  const handleSubmit = (event) => {
    event?.preventDefault?.();
    if (loading || loadingMore) return;
    void executeSearch({ query: queryInput, cursor: null, append: false });
  };

  const handleClear = () => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    safeClearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = null;
    lastSubmittedRef.current = '';
    setQueryInput('');
    setLoading(false);
    setShowLoading(false);
    setLoadingMore(false);
    setLoadError(null);
    setExpandedKeys(new Set());
    setSearchState(createInitialSearchState());
  };

  const handleLoadMore = () => {
    if (loading || loadingMore || !searchState.nextCursor) return;
    void executeSearch({
      query: searchState.submittedQuery || lastSubmittedRef.current || queryInput,
      cursor: searchState.nextCursor,
      append: true,
    });
  };

  const handleRetry = () => {
    if (loading || loadingMore) return;
    if (loadError?.retryAppend && loadError?.retryCursor) {
      void executeSearch({
        query: loadError.retryQuery || searchState.submittedQuery || queryInput,
        cursor: loadError.retryCursor,
        append: true,
      });
      return;
    }
    const targetQuery = queryInput.trim() || loadError?.retryQuery || searchState.submittedQuery;
    void executeSearch({ query: targetQuery, cursor: null, append: false });
  };

  const toggleExpand = (hitKey) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(hitKey)) next.delete(hitKey);
      else next.add(hitKey);
      return next;
    });
  };

  const items = searchState.items;
  const canClear = Boolean(
    queryInput.trim()
    || searchState.searched
    || !searchState.supported
    || loadError
    || items.length > 0,
  );
  const showInitialLoading = loading && showLoading && items.length === 0;
  const showResultsLoadingPill = loading && showLoading && items.length > 0;

  return h(
    'section',
    {
      className: 'tg-dsh-card tg-dsh-searchTab',
      role: 'tabpanel',
      id: 'tg-dsh-tabpanel-search',
      'aria-labelledby': 'tg-dsh-tab-search',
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
          h('h2', { className: 'tg-dsh-cardTitle' }, t('search.title')),
          showResultsLoadingPill
            ? h(
                'span',
                { className: 'tg-dsh-statusPill', role: 'status' },
                h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
                t('search.searching'),
              )
            : null,
        ),
        h('p', { className: 'tg-dsh-cardSubtitle' }, t('search.subtitle')),
      ),
    ),
    h(
      'form',
      {
        className: 'tg-dsh-searchForm tg-dsh-memToolbar',
        onSubmit: handleSubmit,
      },
      h(
        'div',
        { className: 'tg-dsh-memSearchWrap' },
        h('input', {
          type: 'search',
          className: 'tg-dsh-input',
          value: queryInput,
          placeholder: t('search.placeholder'),
          'aria-label': t('search.title'),
          onChange: (event) => setQueryInput(event?.target?.value ?? ''),
          onKeyDown: (event) => {
            if (event?.key === 'Enter') {
              event.preventDefault();
              handleSubmit(event);
            }
          },
        }),
      ),
      h(
        'button',
        {
          type: 'submit',
          className: 'tg-dsh-button tg-dsh-buttonPrimary',
          disabled: loading || loadingMore,
          'aria-busy': loading ? 'true' : undefined,
        },
        loading ? t('search.searching') : t('search.submit'),
      ),
      canClear
        ? h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              disabled: loading || loadingMore,
              onClick: handleClear,
            },
            t('search.clear'),
          )
        : null,
    ),
    showInitialLoading
      ? h(
          'div',
          { className: 'tg-dsh-loadingBox', role: 'status' },
          h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
          h('span', null, t('search.searching')),
        )
      : null,
    loadError
      ? h(
          'div',
          { className: 'tg-dsh-errorBox', role: 'alert' },
          h(
            'div',
            { className: 'tg-dsh-errorCopy' },
            h('strong', null, t('search.errorTitle')),
            h('span', null, loadError.message),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              disabled: loading || loadingMore,
              onClick: handleRetry,
            },
            t('search.retry'),
          ),
        )
      : null,
    !showInitialLoading && !loadError && !searchState.supported
      ? h(
          'div',
          { className: 'tg-dsh-emptyBox' },
          h('h3', { className: 'tg-dsh-emptyTitle' }, t('search.unavailableTitle')),
          h('p', { className: 'tg-dsh-emptyDesc' }, t('search.unavailableDesc')),
          searchState.reason
            ? h('span', { className: 'tg-dsh-mono' }, searchState.reason)
            : null,
        )
      : null,
    !showInitialLoading && !loadError && searchState.supported && !searchState.searched
      ? h(
          'div',
          { className: 'tg-dsh-emptyBox' },
          h('h3', { className: 'tg-dsh-emptyTitle' }, t('search.idleTitle')),
          h('p', { className: 'tg-dsh-emptyDesc' }, t('search.idleDesc')),
        )
      : null,
    !showInitialLoading && !loadError && searchState.supported && searchState.searched && items.length === 0
      ? h(
          'div',
          { className: 'tg-dsh-emptyBox' },
          h('h3', { className: 'tg-dsh-emptyTitle' }, t('search.emptyTitle')),
          h('p', { className: 'tg-dsh-emptyDesc' }, t('search.emptyDesc')),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              onClick: handleClear,
            },
            t('search.clear'),
          ),
        )
      : null,
    items.length > 0
      ? h(
          React.Fragment,
          null,
          h(
            'div',
            { className: 'tg-dsh-searchResultsMeta' },
            h(
              'span',
              { className: 'tg-dsh-badge tg-dsh-tabular' },
              t('search.resultsCount', { count: formatExactTokens(items.length) }),
            ),
          ),
          h(
            'div',
            { className: 'tg-dsh-searchList tg-dsh-memList' },
            items.map((item, idx) => {
              const rowKey = makeHitKey(item, idx);
              const isExpanded = expandedKeys.has(rowKey);
              const matchTimeStr = formatDateTimeShort(item.bestMatch?.time);
              const createdStr = formatDateTimeShort(item.createdAt);
              const displayTime = matchTimeStr || createdStr;
              const matchTypeLabel = item.bestMatch?.type || item.origin || '';

              return h(
                'article',
                {
                  key: rowKey,
                  className: 'tg-dsh-searchItem tg-dsh-memItem',
                },
                h(
                  'div',
                  { className: 'tg-dsh-memItemHead' },
                  h(
                    'div',
                    { className: 'tg-dsh-memTitleBlock' },
                    h(
                      'div',
                      { className: 'tg-dsh-memBadges' },
                      h(
                        'span',
                        {
                          className: 'tg-dsh-memId tg-dsh-mono tg-dsh-tabular',
                          title: item.sessionId || '—',
                        },
                        item.sessionId || '—',
                      ),
                      item.live
                        ? h(
                            'span',
                            { className: 'tg-dsh-badge', 'data-tone': 'ready' },
                            t('search.liveTag'),
                          )
                        : null,
                      item.persisted
                        ? h('span', { className: 'tg-dsh-badge' }, t('search.persistedTag'))
                        : null,
                      matchTypeLabel
                        ? h('span', { className: 'tg-dsh-badge' }, matchTypeLabel)
                        : null,
                    ),
                    item.bestMatch?.snippet
                      ? h(
                          'p',
                          { className: 'tg-dsh-searchSnippet tg-dsh-memSummary' },
                          item.bestMatch.snippet,
                        )
                      : null,
                  ),
                ),
                h(
                  'div',
                  { className: 'tg-dsh-memFoot' },
                  h(
                    'div',
                    { className: 'tg-dsh-memMetaRow tg-dsh-tabular' },
                    displayTime ? h('span', null, displayTime) : null,
                    item.cwd
                      ? h('span', { className: 'tg-dsh-mono', title: item.cwd }, item.cwd)
                      : null,
                  ),
                  h(
                    'div',
                    { className: 'tg-dsh-memActions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tg-dsh-button',
                        'aria-expanded': isExpanded ? 'true' : 'false',
                        onClick: () => toggleExpand(rowKey),
                      },
                      isExpanded ? t('search.collapse') : t('search.expand'),
                    ),
                    typeof onOpenSession === 'function' && item.sessionId
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'tg-dsh-button',
                            onClick: () => onOpenSession(item.sessionId, item),
                          },
                          t('search.openSession'),
                        )
                      : null,
                  ),
                ),
                isExpanded
                  ? h(
                      'div',
                      { className: 'tg-dsh-memDetails' },
                      h('p', { className: 'tg-dsh-fieldHint' }, t('search.noTitleHint')),
                      h(
                        'div',
                        { className: 'tg-dsh-memDetailBlock' },
                        h('span', { className: 'tg-dsh-memDetailLabel' }, t('search.metaCwd')),
                        h('span', { className: 'tg-dsh-mono' }, item.cwd || '—'),
                      ),
                      h(
                        'div',
                        { className: 'tg-dsh-memDetailBlock' },
                        h('span', { className: 'tg-dsh-memDetailLabel' }, t('search.metaCreated')),
                        h('span', { className: 'tg-dsh-tabular' }, createdStr || '—'),
                      ),
                      h(
                        'div',
                        { className: 'tg-dsh-memDetailBlock' },
                        h('span', { className: 'tg-dsh-memDetailLabel' }, t('search.metaType')),
                        h(
                          'span',
                          { className: 'tg-dsh-mono' },
                          [item.bestMatch?.type, item.origin, item.formatStatus].filter(Boolean).join(' · ') || '—',
                        ),
                      ),
                    )
                  : null,
              );
            }),
          ),
          searchState.nextCursor
            ? h(
                'div',
                { className: 'tg-dsh-searchFooter' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    disabled: loading || loadingMore,
                    'aria-busy': loadingMore ? 'true' : undefined,
                    onClick: handleLoadMore,
                  },
                  loadingMore ? t('search.loadingMore') : t('search.loadMore'),
                ),
              )
            : null,
        )
      : null,
  );
}
