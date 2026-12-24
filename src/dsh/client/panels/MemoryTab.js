/**
 * 天工 DSH 记忆管理页签组件（M1）
 * - 支持双根目录原生记忆（project / global）的查询、筛选、新建、编辑、置顶、启用/停用与删除（行内二次确认）。
 * - 支持只读 ~/.tiangong 外部记忆展示与检索，严禁展示或触发任何写删按钮。
 * - 遵循 UI Craft：180ms 防闪烁延迟、AbortController + requestSeq 防竞态、宽容表单、绝不预禁提交按钮。
 */

import { projectOptions, workspaceTarget } from '../workspaces.js';
import * as React from 'react';
import {
  MEMORY_LIMITS,
  MEMORY_RPC_METHODS,
  MEMORY_SCOPES,
  MEMORY_TYPES,
  RPC_CHANNELS,
} from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';

const h = React.createElement;

const LOADING_DELAY_MS = 180;
const SEARCH_DEBOUNCE_MS = 180;
const TYPE_FILTER_ORDER = Object.freeze(['feedback', 'user', 'lesson', 'project', 'reference']);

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

/**
 * 解包天工 Host RPC 标准响应，保留 `code` 与 `details` 供前端区分重复/密钥/只读错误。
 */
export function unwrapRpcResult(response, fallbackMessage = 'Request failed') {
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

function defaultTranslate(key, vars) {
  if (!vars || typeof vars !== 'object') return key;
  return `${key}`;
}

function isReadOnlyMemory(item) {
  return Boolean(
    item?.readOnly
    || item?.source === 'legacy-global'
    || item?.source === 'legacy-project',
  );
}

function parseTriggerInput(raw, { lower = false } = {}) {
  const parts = String(raw ?? '')
    .split(/[,，\n]+/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const value = lower ? part.toLowerCase() : part;
    const dedup = value.toLowerCase();
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push(value);
  }
  return out;
}

function deriveStatsFromItems(items) {
  let active = 0;
  let disabled = 0;
  let pinned = 0;
  let projectCount = 0;
  let globalCount = 0;
  let legacyCount = 0;

  for (const item of items) {
    if (item?.disabled) disabled += 1;
    else active += 1;
    if (item?.pinned) pinned += 1;
    if (isReadOnlyMemory(item)) {
      legacyCount += 1;
    } else if (item?.scope === 'global') {
      globalCount += 1;
    } else {
      projectCount += 1;
    }
  }

  return {
    total: items.length,
    active,
    disabled,
    pinned,
    projectCount,
    globalCount,
    legacyCount,
  };
}

function formatUpdatedTime(item, t) {
  const ms = Number(item?.updatedMs);
  if (Number.isFinite(ms) && ms > 0) {
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) {
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, '0');
      const d = String(date.getDate()).padStart(2, '0');
      const hh = String(date.getHours()).padStart(2, '0');
      const mm = String(date.getMinutes()).padStart(2, '0');
      return `${y}-${m}-${d} ${hh}:${mm}`;
    }
  }
  if (typeof item?.updatedAt === 'string' && item.updatedAt.trim()) {
    return item.updatedAt.trim();
  }
  return t('memory.meta.never');
}

function buildSummaryPreview(item) {
  const raw = String(item?.howToApply || item?.description || item?.body || '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(raw);
  return chars.length > 160 ? `${chars.slice(0, 160).join('').trimEnd()}…` : raw;
}

function formatMemoryError(err, t, { allowOverwrite = true } = {}) {
  const code = typeof err?.code === 'string' ? err.code : '';
  const details = err?.details && typeof err.details === 'object' ? err.details : {};

  if (code === 'tiangong/secret-detected') {
    const fields = Array.isArray(details.fields) && details.fields.length > 0
      ? ` ${t('memory.error.secretFields', { fields: details.fields.join(', ') })}`
      : '';
    return `${t('memory.error.secretDetected')}${fields}`;
  }
  if (code === 'tiangong/memory-duplicate') {
    if (!allowOverwrite) {
      return t('memory.error.duplicateEdit', {
        title: details.existingTitle || t('memory.meta.never'),
        id: details.existingId ?? '?',
      });
    }
    if (details.existingTitle && details.existingId) {
      return t('memory.error.duplicate', {
        title: details.existingTitle,
        id: details.existingId,
      });
    }
    return t('memory.error.duplicateNoId');
  }
  if (code === 'tiangong/memory-readonly') {
    return t('memory.error.readonly');
  }
  if (code === 'tiangong/workspace-required') {
    return t(details.reason === 'unavailable' ? 'workspace.unavailable' : 'memory.error.workspaceRequired');
  }
  if (code === 'tiangong/conflict') {
    return t('memory.error.conflict');
  }
  if (code === 'tiangong/unreachable' || code === 'tiangong/no-connection') {
    return t('memory.error.unreachable');
  }

  const rawMsg = err instanceof Error ? err.message : String(err || '');
  return rawMsg || t('memory.state.actionErrorTitle');
}

function createEmptyFormDraft(defaultScope = 'project', defaultType = 'lesson') {
  return {
    mode: 'create',
    targetKey: '',
    targetId: null,
    expectedHash: '',
    scope: MEMORY_SCOPES.includes(defaultScope) ? defaultScope : 'project',
    memoryType: MEMORY_TYPES.includes(defaultType) ? defaultType : 'lesson',
    title: '',
    body: '',
    description: '',
    why: '',
    howToApply: '',
    errorCategoriesText: '',
    pathsText: '',
    keywordsText: '',
    pinned: false,
  };
}

function createEditFormDraft(item) {
  const triggers = item?.triggers && typeof item.triggers === 'object' ? item.triggers : {};
  return {
    mode: 'edit',
    targetKey: String(item?.key || ''),
    targetId: Number.isInteger(Number(item?.id)) ? Number(item.id) : null,
    expectedHash: String(item?.contentHash || ''),
    scope: item?.scope === 'global' ? 'global' : 'project',
    memoryType: MEMORY_TYPES.includes(item?.memoryType) ? item.memoryType : 'lesson',
    title: String(item?.title || ''),
    body: String(item?.body || ''),
    description: String(item?.description || ''),
    why: String(item?.why || ''),
    howToApply: String(item?.howToApply || ''),
    errorCategoriesText: Array.isArray(triggers.errorCategories) ? triggers.errorCategories.join(', ') : '',
    pathsText: Array.isArray(triggers.paths) ? triggers.paths.join(', ') : '',
    keywordsText: Array.isArray(triggers.keywords) ? triggers.keywords.join(', ') : '',
    pinned: Boolean(item?.pinned),
  };
}

function collectTriggerChips(item, t) {
  const triggers = item?.triggers && typeof item.triggers === 'object' ? item.triggers : {};
  const chips = [];
  for (const val of Array.isArray(triggers.errorCategories) ? triggers.errorCategories : []) {
    chips.push({ kind: 'err', label: `${t('memory.trigger.errorCategory')}: ${val}` });
  }
  for (const val of Array.isArray(triggers.paths) ? triggers.paths : []) {
    chips.push({ kind: 'path', label: `${t('memory.trigger.path')}: ${val}` });
  }
  for (const val of Array.isArray(triggers.keywords) ? triggers.keywords : []) {
    chips.push({ kind: 'kw', label: `${t('memory.trigger.keyword')}: ${val}` });
  }
  return chips;
}

export function MemoryTab({ workspace, connection, t: rawT, settings, onMemoriesMutated, onStatsLoaded }) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;

  const workspaceId = workspaceTarget(workspace).workspaceId;
  const [searchInput, setSearchInput] = React.useState('');
  const [appliedQuery, setAppliedQuery] = React.useState('');
  const [scopeFilter, setScopeFilter] = React.useState('all');
  const [typeFilter, setTypeFilter] = React.useState('all');
  const [sourceFilter, setSourceFilter] = React.useState('all');
  const [reloadToken, setReloadToken] = React.useState(0);

  const [listState, setListState] = React.useState({
    items: [],
    stats: null,
    legacyMounted: false,
    legacyPath: '',
    target: {},
    hasLoaded: false,
  });
  const [loading, setLoading] = React.useState(false);
  const [showLoading, setShowLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState(null);

  const [expandedKeys, setExpandedKeys] = React.useState(() => new Set());
  const [confirmDeleteKey, setConfirmDeleteKey] = React.useState('');
  const [mutatingKey, setMutatingKey] = React.useState('');
  const [actionError, setActionError] = React.useState('');
  const [statusMessage, setStatusMessage] = React.useState('');

  const [editor, setEditor] = React.useState(null);
  const [saving, setSaving] = React.useState(false);
  const [formError, setFormError] = React.useState('');
  const [duplicateInfo, setDuplicateInfo] = React.useState(null);

  const mountedRef = React.useRef(true);
  const listSeqRef = React.useRef(0);
  const pendingStats = React.useRef(false);
  const recoverStats = () => {
    if (!pendingStats.current) return;
    pendingStats.current = false;
    onMemoriesMutated?.();
  };
  const markMutation = () => {
    pendingStats.current = true;
    listSeqRef.current++;
    if (!mountedRef.current) recoverStats();
  };
  const listAbortRef = React.useRef(null);
  const loadingTimerRef = React.useRef(null);
  const searchTimerRef = React.useRef(null);
  const editorErrorRef = React.useRef(null);

  const mountLegacyFlag = settings?.memory?.mountLegacyTiangong;
  const legacyPathSetting = settings?.memory?.legacyTiangongPath;
  const memoryDisabledInSettings = settings?.memory?.enabled === false;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recoverStats();
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      safeClearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
      safeClearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    if (formError) {
      editorErrorRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [formError]);

  React.useEffect(() => {
    listSeqRef.current += 1;
    const seq = listSeqRef.current;

    listAbortRef.current?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    listAbortRef.current = controller;

    safeClearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = null;

    setLoading(true);
    setLoadError(null);
    if (typeof globalThis.setTimeout === 'function') {
      setShowLoading(false);
      loadingTimerRef.current = safeSetTimeout(() => {
        if (mountedRef.current && seq === listSeqRef.current) {
          setShowLoading(true);
        }
      }, LOADING_DELAY_MS);
    } else {
      setShowLoading(true);
    }

    const target = workspaceTarget(workspace);
    const payload = {
      ...target,
      scope: scopeFilter,
      source: sourceFilter,
      type: typeFilter === 'all' ? '' : typeFilter,
      query: appliedQuery.trim(),
      includeDisabled: true,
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
        if (!mountedRef.current || seq !== listSeqRef.current) return;
        const data = unwrapRpcResult(raw, 'Failed to load memories');
        const items = Array.isArray(data?.items)
          ? data.items
          : (Array.isArray(data) ? data : []);
        const stats = data?.stats && typeof data.stats === 'object'
          ? data.stats
          : deriveStatsFromItems(items);

        setListState({
          items,
          stats,
          legacyMounted: Boolean(data?.legacyMounted ?? stats?.legacyMounted),
          legacyPath: typeof data?.legacyPath === 'string' ? data.legacyPath : '',
          target: workspace ? target : { workspaceRoot: data?.workspaceRoot || '' },
          hasLoaded: true,
        });
        if (data?.stats && typeof data.stats === 'object' && typeof onStatsLoaded === 'function') {
          pendingStats.current = false;
          onStatsLoaded(data.stats);
        } else {
          recoverStats();
        }
      } catch (err) {
        if (
          !mountedRef.current
          || seq !== listSeqRef.current
          || controller?.signal?.aborted
          || err?.name === 'AbortError'
        ) {
          return;
        }
        recoverStats();
        setLoadError({
          code: typeof err?.code === 'string' ? err.code : 'tiangong/memory-load-failed',
          message: formatMemoryError(err, t),
        });
      } finally {
        if (seq === listSeqRef.current) {
          safeClearTimeout(loadingTimerRef.current);
          loadingTimerRef.current = null;
          if (mountedRef.current) {
            setLoading(false);
            setShowLoading(false);
          }
        }
        if (listAbortRef.current === controller) {
          listAbortRef.current = null;
        }
      }
    })();
  }, [
    connection,
    workspaceId,
    scopeFilter,
    typeFilter,
    sourceFilter,
    appliedQuery,
    reloadToken,
    mountLegacyFlag,
    legacyPathSetting,
  ]);

  const triggerReload = () => {
    setReloadToken((n) => n + 1);
  };

  const handleSearchChange = (value) => {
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
    setSearchInput('');
    setAppliedQuery('');
    setScopeFilter('all');
    setTypeFilter('all');
    setSourceFilter('all');
  };

  React.useEffect(() => {
    setConfirmDeleteKey('');
    setExpandedKeys(new Set());
  }, [workspaceId]);

  const openCreateForm = () => {
    setFormError('');
    setDuplicateInfo(null);
    setActionError('');
    setStatusMessage('');
    setEditor({ target: workspace ? workspaceTarget(workspace) : listState.target, ...createEmptyFormDraft(
      scopeFilter === 'global' ? 'global' : 'project',
      typeFilter !== 'all' ? typeFilter : 'lesson',
    ) });
  };

  const openEditForm = (item) => {
    if (!item || isReadOnlyMemory(item)) return;
    setFormError('');
    setDuplicateInfo(null);
    setActionError('');
    setStatusMessage('');
    setConfirmDeleteKey('');
    setEditor({ target: listState.target, ...createEditFormDraft(item) });
  };

  const closeEditor = () => {
    if (saving) return;
    setEditor(null);
    setFormError('');
    setDuplicateInfo(null);
  };

  const updateEditorField = (field, value) => {
    if (field === 'title' || field === 'scope') {
      setDuplicateInfo(null);
    }
    setEditor((prev) => (prev ? { ...prev, [field]: value } : prev));
  };

  function chooseDestination(value) {
    setFormError('');
    setDuplicateInfo(null);
    const project = workspace.items.find(item => item.workspaceId === value);
    setEditor(prev => ({
      ...prev, scope: value === 'global' ? 'global' : 'project',
      target: project ? { workspaceId: project.workspaceId, workspaceRoot: project.path } : { workspaceId: null },
    }));
  }

  const showFormError = (message) => {
    if (message && message === formError) {
      editorErrorRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
    setFormError(message);
  };

  const handleFormSubmit = async ({ overwriteDuplicate = false } = {}) => {
    if (!editor || saving) return;

    const title = editor.title.trim();
    const body = editor.body.trim();
    const description = editor.description.trim();
    const why = editor.why.trim();
    const howToApply = editor.howToApply.trim();

    if (!title) {
      showFormError(t('memory.validation.titleRequired'));
      setDuplicateInfo(null);
      return;
    }
    if (Array.from(title).length > MEMORY_LIMITS.maxTitleChars) {
      showFormError(t('memory.validation.titleTooLong', { max: MEMORY_LIMITS.maxTitleChars }));
      setDuplicateInfo(null);
      return;
    }
    if (!body) {
      showFormError(t('memory.validation.bodyRequired'));
      setDuplicateInfo(null);
      return;
    }
    if (Array.from(body).length > MEMORY_LIMITS.maxBodyChars) {
      showFormError(t('memory.validation.bodyTooLong', { max: MEMORY_LIMITS.maxBodyChars }));
      setDuplicateInfo(null);
      return;
    }
    if (Array.from(description).length > MEMORY_LIMITS.maxDescriptionChars) {
      showFormError(t('memory.validation.fieldTooLong', {
        field: t('memory.form.description'),
        max: MEMORY_LIMITS.maxDescriptionChars,
      }));
      setDuplicateInfo(null);
      return;
    }
    if (Array.from(why).length > MEMORY_LIMITS.maxWhyChars) {
      showFormError(t('memory.validation.fieldTooLong', {
        field: t('memory.form.why'),
        max: MEMORY_LIMITS.maxWhyChars,
      }));
      setDuplicateInfo(null);
      return;
    }
    if (Array.from(howToApply).length > MEMORY_LIMITS.maxHowChars) {
      showFormError(t('memory.validation.fieldTooLong', {
        field: t('memory.form.howToApply'),
        max: MEMORY_LIMITS.maxHowChars,
      }));
      setDuplicateInfo(null);
      return;
    }

    const target = editor.scope === 'global' ? { workspaceId: null } : editor.target;
    if (editor.scope === 'project' && (!target.workspaceRoot || (workspace && !workspace.items.some(
      item => item.workspaceId === target.workspaceId && item.path === target.workspaceRoot,
    )))) {
      showFormError(t(target.workspaceRoot ? 'workspace.unavailable' : 'memory.error.workspaceRequired'));
      setDuplicateInfo(null);
      return;
    }
    const triggers = {
      errorCategories: parseTriggerInput(editor.errorCategoriesText, { lower: true }),
      paths: parseTriggerInput(editor.pathsText, { lower: false }),
      keywords: parseTriggerInput(editor.keywordsText, { lower: false }),
    };

    setSaving(true);
    setFormError('');
    setDuplicateInfo(null);

    try {
      if (editor.mode === 'edit') {
        const updatePayload = {
          ...target,
          id: editor.targetId,
          key: editor.targetKey,
          expectedHash: editor.expectedHash || '',
          patch: {
            memoryType: editor.memoryType,
            title,
            body,
            description,
            why,
            howToApply,
            triggers,
            pinned: Boolean(editor.pinned),
          },
        };
        const raw = await callTiangongRpc(
          connection,
          RPC_CHANNELS.memory,
          MEMORY_RPC_METHODS.update,
          updatePayload,
        );
        unwrapRpcResult(raw, 'Failed to update memory');
        markMutation();
        if (!mountedRef.current) return;
        setEditor(null);
        setStatusMessage(t('memory.status.updated'));
      } else {
        const savePayload = {
          ...target,
          scope: editor.scope,
          memoryType: editor.memoryType,
          title,
          body,
          description,
          why,
          howToApply,
          triggers,
          pinned: Boolean(editor.pinned),
          overwriteDuplicate: Boolean(overwriteDuplicate),
        };
        const raw = await callTiangongRpc(
          connection,
          RPC_CHANNELS.memory,
          MEMORY_RPC_METHODS.save,
          savePayload,
        );
        unwrapRpcResult(raw, 'Failed to save memory');
        markMutation();
        if (!mountedRef.current) return;
        setEditor(null);
        setStatusMessage(t('memory.status.saved'));
        if (target.workspaceId) workspace?.select(target.workspaceId);
      }
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      if (err?.code === 'tiangong/memory-duplicate' && editor.mode === 'create') {
        setDuplicateInfo({
          existingId: err.details?.existingId ?? null,
          existingKey: err.details?.existingKey ?? '',
          existingTitle: err.details?.existingTitle ?? title,
        });
      }
      showFormError(formatMemoryError(err, t, { allowOverwrite: editor.mode === 'create' }));
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const toggleExpand = (key) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleTogglePin = async (item) => {
    if (!item || isReadOnlyMemory(item) || mutatingKey) return;
    const itemKey = String(item.key || item.id || '');
    setMutatingKey(itemKey);
    setActionError('');
    setStatusMessage('');
    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.memory,
        MEMORY_RPC_METHODS.pin,
        { ...listState.target, id: item.id, key: item.key, pinned: !item.pinned },
      );
      unwrapRpcResult(raw, 'Failed to update pin state');
      markMutation();
      if (!mountedRef.current) return;
      setStatusMessage(t('memory.status.pinned'));
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(formatMemoryError(err, t));
    } finally {
      if (mountedRef.current) {
        setMutatingKey('');
      }
    }
  };

  const handleToggleDisabled = async (item) => {
    if (!item || isReadOnlyMemory(item) || mutatingKey) return;
    const itemKey = String(item.key || item.id || '');
    setMutatingKey(itemKey);
    setActionError('');
    setStatusMessage('');
    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.memory,
        MEMORY_RPC_METHODS.setDisabled,
        { ...listState.target, id: item.id, key: item.key, disabled: !item.disabled },
      );
      unwrapRpcResult(raw, 'Failed to update disabled state');
      markMutation();
      if (!mountedRef.current) return;
      setStatusMessage(t('memory.status.toggled'));
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(formatMemoryError(err, t));
    } finally {
      if (mountedRef.current) {
        setMutatingKey('');
      }
    }
  };

  const handleConfirmDelete = async (item) => {
    if (!item || isReadOnlyMemory(item) || mutatingKey) return;
    const itemKey = String(item.key || item.id || '');
    setMutatingKey(itemKey);
    setActionError('');
    setStatusMessage('');
    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.memory,
        MEMORY_RPC_METHODS.forget,
        { ...listState.target, id: item.id, key: item.key },
      );
      unwrapRpcResult(raw, 'Failed to delete memory');
      markMutation();
      if (!mountedRef.current) return;
      setConfirmDeleteKey('');
      setStatusMessage(t('memory.status.deleted'));
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(formatMemoryError(err, t));
    } finally {
      if (mountedRef.current) {
        setMutatingKey('');
      }
    }
  };

  // 切换期间旧请求即使刚刚完成，也不能让旧项目的操作出现在新列表中。
  const sameProject = listState.target.workspaceId === workspaceId;
  const items = sameProject ? listState.items : [];
  const stats = (sameProject && listState.stats) || deriveStatsFromItems(items);
  const hasActiveFilters = Boolean(
    searchInput.trim()
    || appliedQuery.trim()
    || scopeFilter !== 'all'
    || typeFilter !== 'all'
    || sourceFilter !== 'all',
  );
  const showInitialLoading = loading && showLoading && !listState.hasLoaded;
  const showRefreshingPill = loading && showLoading && listState.hasLoaded;

  const renderStatCell = (label, value) => h(
    'div',
    { className: 'tg-dsh-memStatCell' },
    h('span', { className: 'tg-dsh-memStatLabel' }, label),
    h('strong', { className: 'tg-dsh-memStatValue tg-dsh-tabular' }, String(value ?? 0)),
  );

  const renderEditorForm = () => {
    if (!editor) return null;
    const isEdit = editor.mode === 'edit';
    const selected = editor.scope === 'global' ? 'global' : editor.target.workspaceId || '';
    const missing = workspace && selected && selected !== 'global'
      && !workspace.items.some(item => item.workspaceId === selected && item.path === editor.target.workspaceRoot);
    const headingText = isEdit
      ? t('memory.form.editTitle', { id: editor.targetId ?? '—' })
      : t('memory.form.createTitle');

    return h(
      'form',
      {
        className: 'tg-dsh-formPanel',
        role: 'region',
        'aria-label': headingText,
        onSubmit: (event) => {
          event.preventDefault();
          void handleFormSubmit({ overwriteDuplicate: false });
        },
      },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h('h3', { className: 'tg-dsh-cardTitle' }, headingText),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            disabled: saving,
            onClick: closeEditor,
          },
          t('memory.actions.cancel'),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-formGrid' },
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('memory.form.scope')),
          h(
            'select',
            {
              className: 'tg-dsh-select',
              value: workspace ? selected : editor.scope,
              disabled: isEdit || saving,
              'aria-label': t('memory.form.scope'),
              onChange: (event) => workspace ? chooseDestination(event.target.value)
                : updateEditorField('scope', event.target.value),
            },
            workspace ? [
              h('option', { key: 'none', value: '', disabled: true }, t('workspace.chooseDestination')),
              h('option', { key: 'global', value: 'global' }, t('memory.scope.global')),
              missing ? h('option', { key: selected, value: selected, disabled: true }, t('workspace.unavailable')) : null,
              ...projectOptions(workspace.items),
            ] : MEMORY_SCOPES.map((scopeVal) =>
              h('option', { key: scopeVal, value: scopeVal }, t(`memory.scope.${scopeVal}`))),
          ),
          missing ? h('span', { className: 'tg-dsh-fieldHint' }, editor.target.workspaceRoot) : null,
          isEdit
            ? h('span', { className: 'tg-dsh-fieldHint' }, t('memory.form.scopeLockedHint'))
            : null,
        ),
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('memory.form.type')),
          h(
            'select',
            {
              className: 'tg-dsh-select',
              value: editor.memoryType,
              disabled: saving,
              onChange: (event) => updateEditorField('memoryType', event.target.value),
            },
            TYPE_FILTER_ORDER.map((typeVal) =>
              h('option', { key: typeVal, value: typeVal }, t(`memory.type.${typeVal}`))),
          ),
        ),
      ),
      h(
        'label',
        { className: 'tg-dsh-field' },
        h('span', { className: 'tg-dsh-fieldLabel' }, t('memory.form.title')),
        h('input', {
          type: 'text',
          className: 'tg-dsh-input',
          value: editor.title,
          placeholder: t('memory.form.titlePlaceholder', { max: MEMORY_LIMITS.maxTitleChars }),
          onChange: (event) => updateEditorField('title', event.target.value),
        }),
      ),
      h(
        'label',
        { className: 'tg-dsh-field' },
        h('span', { className: 'tg-dsh-fieldLabel' }, t('memory.form.body')),
        h('textarea', {
          className: 'tg-dsh-textarea',
          value: editor.body,
          placeholder: t('memory.form.bodyPlaceholder', { max: MEMORY_LIMITS.maxBodyChars }),
          onChange: (event) => updateEditorField('body', event.target.value),
        }),
      ),
      h(
        'label',
        { className: 'tg-dsh-field' },
        h('span', { className: 'tg-dsh-fieldLabel' }, t('memory.form.description')),
        h('input', {
          type: 'text',
          className: 'tg-dsh-input',
          value: editor.description,
          placeholder: t('memory.form.descriptionPlaceholder', { max: MEMORY_LIMITS.maxDescriptionChars }),
          onChange: (event) => updateEditorField('description', event.target.value),
        }),
      ),
      h(
        'div',
        { className: 'tg-dsh-formGrid' },
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('memory.form.why')),
          h('textarea', {
            className: 'tg-dsh-textarea',
            value: editor.why,
            placeholder: t('memory.form.whyPlaceholder'),
            onChange: (event) => updateEditorField('why', event.target.value),
          }),
        ),
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('memory.form.howToApply')),
          h('textarea', {
            className: 'tg-dsh-textarea',
            value: editor.howToApply,
            placeholder: t('memory.form.howToApplyPlaceholder'),
            onChange: (event) => updateEditorField('howToApply', event.target.value),
          }),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-field' },
        h(
          'span',
          { className: 'tg-dsh-fieldLabel' },
          t('memory.form.triggersHeading', { max: MEMORY_LIMITS.maxTriggerValues }),
        ),
        h(
          'div',
          { className: 'tg-dsh-formGrid' },
          h(
            'label',
            { className: 'tg-dsh-field' },
            h('span', { className: 'tg-dsh-fieldHint' }, t('memory.form.triggerErrorCategories')),
            h('input', {
              type: 'text',
              className: 'tg-dsh-input',
              value: editor.errorCategoriesText,
              placeholder: t('memory.form.triggerErrorCategoriesPlaceholder'),
              onChange: (event) => updateEditorField('errorCategoriesText', event.target.value),
            }),
          ),
          h(
            'label',
            { className: 'tg-dsh-field' },
            h('span', { className: 'tg-dsh-fieldHint' }, t('memory.form.triggerPaths')),
            h('input', {
              type: 'text',
              className: 'tg-dsh-input',
              value: editor.pathsText,
              placeholder: t('memory.form.triggerPathsPlaceholder'),
              onChange: (event) => updateEditorField('pathsText', event.target.value),
            }),
          ),
          h(
            'label',
            { className: 'tg-dsh-field' },
            h('span', { className: 'tg-dsh-fieldHint' }, t('memory.form.triggerKeywords')),
            h('input', {
              type: 'text',
              className: 'tg-dsh-input',
              value: editor.keywordsText,
              placeholder: t('memory.form.triggerKeywordsPlaceholder'),
              onChange: (event) => updateEditorField('keywordsText', event.target.value),
            }),
          ),
        ),
      ),
      h(
        'label',
        { className: 'tg-dsh-checkboxRow' },
        h('input', {
          type: 'checkbox',
          checked: Boolean(editor.pinned),
          onChange: (event) => updateEditorField('pinned', Boolean(event.target.checked)),
        }),
        h('span', null, t('memory.form.pinned')),
      ),
      formError
        ? h(
            'div',
            { ref: editorErrorRef, className: 'tg-dsh-errorBox', role: 'alert' },
            h(
              'div',
              { className: 'tg-dsh-errorCopy' },
              h('strong', null, t('memory.state.actionErrorTitle')),
              h('span', null, formError),
            ),
            duplicateInfo && !isEdit
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button tg-dsh-buttonPrimary',
                    disabled: saving,
                    onClick: () => { void handleFormSubmit({ overwriteDuplicate: true }); },
                  },
                  t('memory.actions.overwriteDuplicate'),
                )
              : null,
          )
        : null,
      h(
        'div',
        { className: 'tg-dsh-formActions' },
        h('span', { className: 'tg-dsh-fieldHint tg-dsh-destination' },
          t('memory.form.scope') + ' · ' + (editor.scope === 'global' ? t('memory.scope.global')
            : editor.target.workspaceRoot || t('workspace.chooseDestination'))),
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            disabled: saving,
            onClick: closeEditor,
          },
          t('memory.actions.cancel'),
        ),
        h(
          'button',
          {
            type: 'submit',
            className: 'tg-dsh-button tg-dsh-buttonPrimary',
            disabled: saving,
            'aria-busy': saving ? 'true' : undefined,
          },
          saving
            ? t('memory.actions.saving')
            : (isEdit ? t('memory.actions.update') : t('memory.actions.save')),
        ),
      ),
    );
  };

  const renderMemoryItem = (item) => {
    const itemKey = String(item?.key || `${item?.scope || 'project'}:${item?.id ?? item?.title ?? ''}`);
    const isReadOnly = isReadOnlyMemory(item);
    const isExpanded = expandedKeys.has(itemKey);
    const isConfirmingDelete = !isReadOnly && confirmDeleteKey === JSON.stringify([listState.target, itemKey]);
    const isRowMutating = mutatingKey === itemKey;
    const isAnyMutating = Boolean(mutatingKey);
    const triggerChips = collectTriggerChips(item, t);
    const preview = buildSummaryPreview(item);
    const typeKey = MEMORY_TYPES.includes(item?.memoryType) ? item.memoryType : 'lesson';
    const scopeKey = item?.scope === 'global' ? 'global' : 'project';

    const readonlyBadgeLabel = item?.source === 'legacy-project'
      ? t('memory.badge.readonlyLegacyProject')
      : item?.source === 'legacy-global'
        ? t('memory.badge.readonlyLegacyGlobal')
        : t('memory.badge.readonlyLegacy');

    return h(
      'article',
      {
        key: itemKey,
        className: 'tg-dsh-memItem',
        'data-readonly': isReadOnly ? 'true' : 'false',
        'data-disabled': item?.disabled ? 'true' : 'false',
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
              { className: 'tg-dsh-memId tg-dsh-tabular' },
              item?.id !== undefined && item?.id !== null ? `#${item.id}` : '#—',
            ),
            h('span', { className: 'tg-dsh-badge' }, t(`memory.type.${typeKey}`)),
            h('span', { className: 'tg-dsh-badge' }, t(`memory.scope.${scopeKey}`)),
            item?.pinned
              ? h('span', { className: 'tg-dsh-badge', 'data-tone': 'pinned' }, t('memory.badge.pinned'))
              : null,
            item?.disabled
              ? h('span', { className: 'tg-dsh-badge', 'data-tone': 'disabled' }, t('memory.badge.disabled'))
              : null,
            isReadOnly
              ? h('span', { className: 'tg-dsh-badge', 'data-tone': 'readonly' }, readonlyBadgeLabel)
              : null,
          ),
          h('h3', { className: 'tg-dsh-memTitle' }, item?.title || item?.fileName || itemKey),
          preview ? h('p', { className: 'tg-dsh-memSummary' }, preview) : null,
        ),
      ),
      triggerChips.length > 0
        ? h(
            'div',
            { className: 'tg-dsh-triggerList' },
            triggerChips.map((chip, idx) =>
              h('span', { key: `${itemKey}-trig-${idx}`, className: 'tg-dsh-triggerChip' }, chip.label)),
          )
        : null,
      h(
        'div',
        { className: 'tg-dsh-memFoot' },
        h(
          'div',
          { className: 'tg-dsh-memMetaRow tg-dsh-tabular' },
          h('span', null, t('memory.meta.hits', { count: Number(item?.hitCount || 0) })),
          h('span', null, t('memory.meta.updated', { time: formatUpdatedTime(item, t) })),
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
              onClick: () => toggleExpand(itemKey),
            },
            isExpanded ? t('memory.actions.collapse') : t('memory.actions.expand'),
          ),
          !isReadOnly
            ? h(
                React.Fragment,
                null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    disabled: isAnyMutating,
                    'aria-busy': isRowMutating ? 'true' : undefined,
                    onClick: () => { void handleTogglePin(item); },
                  },
                  item?.pinned ? t('memory.actions.unpin') : t('memory.actions.pin'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    disabled: isAnyMutating,
                    'aria-busy': isRowMutating ? 'true' : undefined,
                    onClick: () => { void handleToggleDisabled(item); },
                  },
                  item?.disabled ? t('memory.actions.enable') : t('memory.actions.disable'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button',
                    disabled: isAnyMutating,
                    onClick: () => openEditForm(item),
                  },
                  t('memory.actions.edit'),
                ),
                isConfirmingDelete
                  ? h(
                      'span',
                      { className: 'tg-dsh-inlineConfirm' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tg-dsh-button tg-dsh-buttonDanger',
                          disabled: isAnyMutating,
                          'aria-busy': isRowMutating ? 'true' : undefined,
                          onClick: () => { void handleConfirmDelete(item); },
                        },
                        t('memory.actions.confirmDelete'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tg-dsh-button',
                          disabled: isAnyMutating,
                          onClick: () => setConfirmDeleteKey(''),
                        },
                        t('memory.actions.cancel'),
                      ),
                    )
                  : h(
                      'button',
                      {
                        type: 'button',
                        className: 'tg-dsh-button tg-dsh-buttonDanger',
                        disabled: isAnyMutating,
                        'aria-busy': isRowMutating ? 'true' : undefined,
                        onClick: () => setConfirmDeleteKey(JSON.stringify([listState.target, itemKey])),
                      },
                      t('memory.actions.delete'),
                    ),
              )
            : null,
        ),
      ),
      isExpanded
        ? h(
            'div',
            { className: 'tg-dsh-memDetails' },
            isReadOnly
              ? h('div', { className: 'tg-dsh-readonlyNotice' }, t('memory.detail.readonlyNotice'))
              : null,
            item?.description
              ? h(
                  'div',
                  { className: 'tg-dsh-memDetailBlock' },
                  h('span', { className: 'tg-dsh-memDetailLabel' }, t('memory.detail.description')),
                  h('p', { className: 'tg-dsh-memDetailBody' }, item.description),
                )
              : null,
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
            item?.filePath || item?.fileName
              ? h(
                  'div',
                  { className: 'tg-dsh-memDetailBlock' },
                  h('span', { className: 'tg-dsh-memDetailLabel' }, t('memory.detail.filePath')),
                  h('span', { className: 'tg-dsh-mono' }, item.filePath || item.fileName),
                )
              : null,
            item?.key
              ? h(
                  'div',
                  { className: 'tg-dsh-memDetailBlock' },
                  h('span', { className: 'tg-dsh-memDetailLabel' }, t('memory.detail.key')),
                  h('span', { className: 'tg-dsh-mono' }, item.key),
                )
              : null,
          )
        : null,
    );
  };

  return h(
    'section',
    {
      className: 'tg-dsh-card',
      role: 'tabpanel',
      id: 'tg-dsh-tabpanel-memory',
      'aria-labelledby': 'tg-dsh-tab-memory',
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
          h('h2', { className: 'tg-dsh-cardTitle' }, t('memory.heading')),
          listState.legacyMounted
            ? h(
                'span',
                { className: 'tg-dsh-badge tg-dsh-tabular', 'data-tone': 'readonly' },
                t('memory.legacyBadgeMounted', { count: stats.legacyCount ?? 0 }),
              )
            : null,
          showRefreshingPill
            ? h(
                'span',
                { className: 'tg-dsh-statusPill', role: 'status' },
                h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
                t('memory.state.refreshing'),
              )
            : null,
        ),
        h('p', { className: 'tg-dsh-cardSubtitle' }, t('memory.subtitle')),
      ),
      h(
        'div',
        { className: 'tg-dsh-cardActions' },
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            onClick: triggerReload,
          },
          t('memory.actions.refresh'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button tg-dsh-buttonPrimary',
            onClick: openCreateForm,
          },
          t('memory.actions.create'),
        ),
      ),
    ),
    memoryDisabledInSettings
      ? h('div', { className: 'tg-dsh-banner', role: 'status' }, t('memory.disabledBanner'))
      : null,
    h(
      'div',
      { className: 'tg-dsh-memStats' },
      renderStatCell(t('memory.stats.total'), stats.total ?? 0),
      renderStatCell(t('memory.stats.active'), stats.active ?? 0),
      renderStatCell(t('memory.stats.project'), stats.projectCount ?? 0),
      renderStatCell(t('memory.stats.global'), stats.globalCount ?? 0),
      renderStatCell(t('memory.stats.legacy'), stats.legacyCount ?? 0),
    ),
    h(
      'div',
      { className: 'tg-dsh-memToolbar' },
      h(
        'div',
        { className: 'tg-dsh-memSearchWrap' },
        h('input', {
          type: 'search',
          className: 'tg-dsh-input',
          value: searchInput,
          placeholder: t('memory.filter.searchPlaceholder'),
          'aria-label': t('memory.filter.searchLabel'),
          onChange: (event) => handleSearchChange(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              safeClearTimeout(searchTimerRef.current);
              searchTimerRef.current = null;
              setAppliedQuery(searchInput);
            }
          },
        }),
      ),
      h(
        'div',
        { className: 'tg-dsh-memFilters' },
        h(
          'select',
          {
            className: 'tg-dsh-select',
            'aria-label': t('memory.filter.scopeLabel'),
            value: scopeFilter,
            onChange: (event) => setScopeFilter(event.target.value),
          },
          h('option', { value: 'all' }, t('memory.filter.scopeAll')),
          h('option', { value: 'project' }, t('memory.filter.scopeProject')),
          h('option', { value: 'global' }, t('memory.filter.scopeGlobal')),
        ),
        h(
          'select',
          {
            className: 'tg-dsh-select',
            'aria-label': t('memory.filter.typeLabel'),
            value: typeFilter,
            onChange: (event) => setTypeFilter(event.target.value),
          },
          h('option', { value: 'all' }, t('memory.filter.typeAll')),
          TYPE_FILTER_ORDER.map((typeVal) =>
            h('option', { key: typeVal, value: typeVal }, t(`memory.type.${typeVal}`))),
        ),
        h(
          'select',
          {
            className: 'tg-dsh-select',
            'aria-label': t('memory.filter.sourceLabel'),
            value: sourceFilter,
            onChange: (event) => setSourceFilter(event.target.value),
          },
          h('option', { value: 'all' }, t('memory.filter.sourceAll')),
          h('option', { value: 'native' }, t('memory.filter.sourceNative')),
          h('option', { value: 'legacy' }, t('memory.filter.sourceLegacy')),
        ),
        hasActiveFilters
          ? h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                onClick: handleClearFilters,
              },
              t('memory.actions.clearFilters'),
            )
          : null,
      ),
    ),
    statusMessage
      ? h('p', { className: 'tg-dsh-statusMessage', role: 'status', 'aria-live': 'polite' }, statusMessage)
      : null,
    actionError
      ? h(
          'div',
          { className: 'tg-dsh-errorBox', role: 'alert' },
          h(
            'div',
            { className: 'tg-dsh-errorCopy' },
            h('strong', null, t('memory.state.actionErrorTitle')),
            h('span', null, actionError),
          ),
        )
      : null,
    renderEditorForm(),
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
              h('strong', null, t('memory.state.errorTitle')),
              h('span', null, loadError.message),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'tg-dsh-button',
                onClick: triggerReload,
              },
              t('memory.actions.retry'),
            ),
          )
        : items.length === 0 && listState.hasLoaded
          ? (hasActiveFilters || (stats.total ?? 0) > 0
              ? h(
                  'div',
                  { className: 'tg-dsh-emptyBox' },
                  h('h3', { className: 'tg-dsh-emptyTitle' }, t('memory.state.noMatchTitle')),
                  h('p', { className: 'tg-dsh-emptyDesc' }, t('memory.state.noMatchDescription')),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tg-dsh-button',
                      onClick: handleClearFilters,
                    },
                    t('memory.actions.clearFilters'),
                  ),
                )
              : h(
                  'div',
                  { className: 'tg-dsh-emptyBox' },
                  h('h3', { className: 'tg-dsh-emptyTitle' }, t('memory.state.emptyTitle')),
                  h('p', { className: 'tg-dsh-emptyDesc' }, t('memory.state.emptyDescription')),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tg-dsh-button tg-dsh-buttonPrimary',
                      onClick: openCreateForm,
                    },
                    t('memory.state.emptyCreate'),
                  ),
                ))
          : items.length > 0
            ? h(
                'div',
                { className: 'tg-dsh-memList' },
                items.map(renderMemoryItem),
              )
            : null,
  );
}
