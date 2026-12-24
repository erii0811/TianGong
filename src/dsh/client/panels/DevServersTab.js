/**
 * 天工 DSH 开发服务器管理主页签组件（M4 / P4）
 * - 调用 `/api/tiangong-dsh/dev-servers` RPC 管理当前工作区开发服务与只读自动探测候选。
 * - 严格写入隔离：新增、编辑、采纳与删除仅写入 `<workspace>/.tiangong-dsh/launch.json`；
 *   来自 `<workspace>/.tiangong/launch.json` 的只读继承条目显式标记来源徽章并隐藏删除按钮，编辑保存时覆写到 `.tiangong-dsh/launch.json`。
 * - 严格遵守 React 7 原语约束（仅 Fragment / Component / createElement / useState / useRef / useEffect / useSyncExternalStore）、
 *   180ms 防闪烁延迟、AbortController + requestSeq 竞态防护、四态完备与宽容表单。
 */

import * as React from 'react';
import {
  DEV_SERVER_RPC_METHODS,
  RPC_CHANNELS,
} from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';

const h = React.createElement;

const LOADING_DELAY_MS = 180;
const LOGS_TAIL_LINES = 100;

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

/**
 * 轻量 O(N) 解析空格分隔的参数字符串（支持单双引号包裹含空格参数）。
 * @param {string} raw
 * @returns {string[]}
 */
export function parseArgsText(raw) {
  const src = String(raw ?? '').trim();
  if (!src) return [];
  const args = [];
  let current = '';
  let hasToken = false;
  let quote = '';

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\')) {
        current += src[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = '';
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken || current) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken || current) {
    args.push(current);
  }
  return args;
}

function formatArgsText(args) {
  if (Array.isArray(args)) {
    return args
      .map((part) => {
        const text = String(part ?? '');
        return /[\s"']/.test(text) ? JSON.stringify(text) : text;
      })
      .filter(Boolean)
      .join(' ');
  }
  if (typeof args === 'string') return args.trim();
  return '';
}

function normalizeOptionalPort(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

function normalizeServerStatus(rawStatus) {
  const val = String(rawStatus ?? 'stopped').trim().toLowerCase();
  if (val === 'running') return 'running';
  if (val === 'starting') return 'starting';
  if (val === 'stopping') return 'stopping';
  if (val === 'error' || val === 'failed') return 'error';
  return 'stopped';
}

export function normalizeDevServerEntry(raw, index = 0) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const id = typeof item.id === 'string' && item.id.trim()
    ? item.id.trim()
    : `server-${index + 1}`;
  const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
  const command = typeof item.command === 'string' ? item.command.trim() : '';
  const args = Array.isArray(item.args)
    ? item.args.map((a) => String(a ?? '')).filter(Boolean)
    : parseArgsText(item.args);
  const cwd = typeof item.cwd === 'string' ? item.cwd.trim() : '';
  const port = normalizeOptionalPort(item.port);
  const readyUrl = typeof item.readyUrl === 'string' ? item.readyUrl.trim() : '';
  const detectedUrl = typeof item.detectedUrl === 'string' ? item.detectedUrl.trim() : '';
  const source = item.source === 'legacy-tiangong' ? 'legacy-tiangong' : 'dsh';
  const readOnlySource = item.readOnlySource !== undefined
    ? Boolean(item.readOnlySource)
    : source === 'legacy-tiangong';
  const status = normalizeServerStatus(item.status);
  const pid = Number.isInteger(Number(item.pid)) && Number(item.pid) > 0 ? Number(item.pid) : null;
  const lastError = typeof item.lastError === 'string' ? item.lastError.trim() : '';
  const dependsOn = Array.isArray(item.dependsOn)
    ? item.dependsOn.map((d) => String(d ?? '').trim()).filter(Boolean)
    : [];

  return {
    id,
    name,
    command,
    args,
    cwd,
    port,
    readyUrl,
    detectedUrl,
    source,
    readOnlySource,
    status,
    ready: status === 'running' && item.ready === true,
    pid,
    lastError,
    dependsOn,
  };
}

function formatDevServerError(err, t, fallbackKey = 'devServers.errorTitle') {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'tiangong/secret-detected') {
    const fields = Array.isArray(err?.details?.fields) && err.details.fields.length > 0
      ? ` (${err.details.fields.join(', ')})`
      : '';
    return `${t('devServers.secretError')}${fields}`;
  }
  if (code === 'tiangong/dev-server-readonly-source') {
    return t('devServers.legacyHint');
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  return msg || t(fallbackKey);
}

function getStatusBadgeMeta(status, t, ready) {
  if (status === 'running') {
    return { label: t('devServers.statusRunning') + ' · ' + t(ready ? 'devServers.confirmedReady' : 'devServers.unconfirmed'),
      tone: ready ? 'ready' : 'warn' };
  }
  if (status === 'starting') {
    return { label: t('devServers.statusStarting'), tone: 'warn' };
  }
  if (status === 'stopping') {
    return { label: t('devServers.stopping'), tone: 'warn' };
  }
  if (status === 'error') {
    return { label: t('devServers.statusError'), tone: 'error' };
  }
  return { label: t('devServers.statusStopped'), tone: 'stopped' };
}

function createEmptyEditorDraft() {
  return {
    mode: 'create',
    source: 'dsh',
    id: '',
    name: '',
    command: '',
    argsText: '',
    cwd: '',
    portText: '',
    readyUrl: '',
    dependsOn: [],
  };
}

function createEditEditorDraft(server) {
  return {
    mode: 'edit',
    source: server.source,
    id: server.id,
    name: server.name,
    command: server.command,
    argsText: formatArgsText(server.args),
    cwd: server.cwd,
    portText: server.port !== null ? String(server.port) : '',
    readyUrl: server.readyUrl,
    dependsOn: Array.isArray(server.dependsOn) ? [...server.dependsOn] : [],
  };
}

function formatLogTimestamp(ts) {
  if (ts === null || ts === undefined || ts === '') return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime()) || d.getTime() <= 0) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function normalizeLogLine(raw, index) {
  if (typeof raw === 'string') {
    return { seq: index + 1, ts: '', stream: 'stdout', text: raw };
  }
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    seq: obj.seq ?? index + 1,
    ts: formatLogTimestamp(obj.ts),
    stream: obj.stream === 'stderr' ? 'stderr' : 'stdout',
    text: typeof obj.text === 'string' ? obj.text : String(obj.text ?? ''),
  };
}

function createDefaultLogState(open = false) {
  return {
    open,
    loading: false,
    showLoading: false,
    hasLoaded: false,
    error: '',
    status: '',
    totalLines: 0,
    lines: [],
  };
}

/**
 * 开发服务器管理主页签组件。
 */
export function DevServersTab({ connection, workspaceId, workspaceRoot, cwd, t: rawT }) {
  const t = typeof rawT === 'function' ? rawT : defaultTranslate;

  const effectiveWorkspaceRoot = typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? workspaceRoot.trim()
    : (typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '');

  const [reloadToken, setReloadToken] = React.useState(0);
  const [listState, setListState] = React.useState({
    workspaceRoot: '',
    configPath: '',
    legacyConfigPath: '',
    servers: [],
    detected: [],
    hasLoaded: false,
  });
  const [loading, setLoading] = React.useState(false);
  const [showLoading, setShowLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState(null);

  const [actionError, setActionError] = React.useState('');
  const [mutatingState, setMutatingState] = React.useState(null); // { id, action }
  const [confirmDeleteId, setConfirmDeleteId] = React.useState('');
  const [adoptingId, setAdoptingId] = React.useState('');

  const [editor, setEditor] = React.useState(null);
  const [saving, setSaving] = React.useState(false);
  const [formError, setFormError] = React.useState('');

  const [logsById, setLogsById] = React.useState({});

  const mountedRef = React.useRef(true);
  const listSeqRef = React.useRef(0);
  const listAbortRef = React.useRef(null);
  const loadingTimerRef = React.useRef(null);
  const editorErrorRef = React.useRef(null);
  const logSeqMapRef = React.useRef({});
  const logAbortMapRef = React.useRef({});
  const logTimerMapRef = React.useRef({});

  const workspaceScopePayload = (listing = false) => {
    if (workspaceId) return { workspaceId, workspaceRoot: effectiveWorkspaceRoot };
    if (effectiveWorkspaceRoot) return { workspaceRoot: effectiveWorkspaceRoot };
    return listing ? {} : { workspaceRoot: listState.workspaceRoot };
  };

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      safeClearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;

      for (const controller of Object.values(logAbortMapRef.current)) {
        controller?.abort();
      }
      logAbortMapRef.current = {};
      for (const timerId of Object.values(logTimerMapRef.current)) {
        safeClearTimeout(timerId);
      }
      logTimerMapRef.current = {};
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

    const payload = {
      includeDetected: true,
      ...workspaceScopePayload(true),
    };

    void (async () => {
      try {
        const raw = await callTiangongRpc(
          connection,
          RPC_CHANNELS.devServers,
          DEV_SERVER_RPC_METHODS.list,
          payload,
          controller?.signal,
        );
        if (!mountedRef.current || seq !== listSeqRef.current) return;
        const data = unwrapRpcResult(raw, 'Failed to load dev servers');
        const rawServers = Array.isArray(data?.servers) ? data.servers : [];
        const rawDetected = Array.isArray(data?.detected) ? data.detected : [];
        setListState({
          workspaceRoot: typeof data?.workspaceRoot === 'string' ? data.workspaceRoot : '',
          configPath: typeof data?.configPath === 'string' ? data.configPath : '',
          legacyConfigPath: typeof data?.legacyConfigPath === 'string' ? data.legacyConfigPath : '',
          servers: rawServers.map((item, idx) => normalizeDevServerEntry(item, idx)),
          detected: rawDetected.map((item, idx) => normalizeDevServerEntry(item, idx)),
          hasLoaded: true,
        });
      } catch (err) {
        if (
          !mountedRef.current
          || seq !== listSeqRef.current
          || controller?.signal?.aborted
          || err?.name === 'AbortError'
          || err?.code === 'tiangong/cancelled'
        ) {
          return;
        }
        setLoadError({
          code: typeof err?.code === 'string' ? err.code : 'tiangong/dev-servers-load-failed',
          message: formatDevServerError(err, t),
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

    return () => {
      controller?.abort();
      safeClearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    };
  }, [connection, reloadToken, effectiveWorkspaceRoot, workspaceId]);

  const triggerReload = () => {
    setReloadToken((n) => n + 1);
  };

  const fetchServerLogs = async (serverId) => {
    if (!serverId) return;
    const prevSeq = Number(logSeqMapRef.current[serverId] || 0);
    const seq = prevSeq + 1;
    logSeqMapRef.current[serverId] = seq;

    logAbortMapRef.current[serverId]?.abort();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    logAbortMapRef.current[serverId] = controller;

    safeClearTimeout(logTimerMapRef.current[serverId]);
    logTimerMapRef.current[serverId] = null;

    setLogsById((prev) => {
      const base = prev[serverId] ?? createDefaultLogState(true);
      return {
        ...prev,
        [serverId]: {
          ...base,
          open: true,
          loading: true,
          showLoading: typeof globalThis.setTimeout !== 'function',
          error: '',
        },
      };
    });

    if (typeof globalThis.setTimeout === 'function') {
      logTimerMapRef.current[serverId] = safeSetTimeout(() => {
        if (mountedRef.current && logSeqMapRef.current[serverId] === seq) {
          setLogsById((prev) => {
            const cur = prev[serverId];
            if (!cur || !cur.open) return prev;
            return {
              ...prev,
              [serverId]: { ...cur, showLoading: true },
            };
          });
        }
      }, LOADING_DELAY_MS);
    }

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.devServers,
        DEV_SERVER_RPC_METHODS.logs,
        {
          id: serverId,
          tail: LOGS_TAIL_LINES,
          ...workspaceScopePayload(),
        },
        controller?.signal,
      );
      if (!mountedRef.current || logSeqMapRef.current[serverId] !== seq) return;
      const data = unwrapRpcResult(raw, 'Failed to load server logs');
      const rawLines = Array.isArray(data?.lines) ? data.lines : [];
      setLogsById((prev) => {
        const base = prev[serverId] ?? createDefaultLogState(true);
        return {
          ...prev,
          [serverId]: {
            ...base,
            open: true,
            hasLoaded: true,
            error: '',
            status: typeof data?.status === 'string' ? data.status : base.status,
            totalLines: Number.isFinite(Number(data?.totalLines))
              ? Number(data.totalLines)
              : rawLines.length,
            lines: rawLines.map((line, idx) => normalizeLogLine(line, idx)),
          },
        };
      });
    } catch (err) {
      if (
        !mountedRef.current
        || logSeqMapRef.current[serverId] !== seq
        || controller?.signal?.aborted
        || err?.name === 'AbortError'
        || err?.code === 'tiangong/cancelled'
      ) {
        return;
      }
      setLogsById((prev) => {
        const base = prev[serverId] ?? createDefaultLogState(true);
        return {
          ...prev,
          [serverId]: {
            ...base,
            open: true,
            error: formatDevServerError(err, t, 'devServers.logsErrorTitle'),
          },
        };
      });
    } finally {
      if (logSeqMapRef.current[serverId] === seq) {
        safeClearTimeout(logTimerMapRef.current[serverId]);
        logTimerMapRef.current[serverId] = null;
        if (mountedRef.current) {
          setLogsById((prev) => {
            const cur = prev[serverId];
            if (!cur) return prev;
            return {
              ...prev,
              [serverId]: {
                ...cur,
                loading: false,
                showLoading: false,
              },
            };
          });
        }
      }
      if (logAbortMapRef.current[serverId] === controller) {
        delete logAbortMapRef.current[serverId];
      }
    }
  };

  const closeServerLogs = (serverId) => {
    logSeqMapRef.current[serverId] = Number(logSeqMapRef.current[serverId] || 0) + 1;
    logAbortMapRef.current[serverId]?.abort();
    delete logAbortMapRef.current[serverId];
    safeClearTimeout(logTimerMapRef.current[serverId]);
    delete logTimerMapRef.current[serverId];

    setLogsById((prev) => {
      const cur = prev[serverId];
      if (!cur) return prev;
      return {
        ...prev,
        [serverId]: {
          ...cur,
          open: false,
          loading: false,
          showLoading: false,
        },
      };
    });
  };

  const toggleServerLogs = (serverId) => {
    const isOpen = Boolean(logsById[serverId]?.open);
    if (isOpen) {
      closeServerLogs(serverId);
    } else {
      void fetchServerLogs(serverId);
    }
  };

  const openCreateForm = () => {
    setFormError('');
    setActionError('');
    setConfirmDeleteId('');
    setEditor({ ...createEmptyEditorDraft(), target: workspaceScopePayload() });
  };

  const openEditForm = (server) => {
    if (!server) return;
    setFormError('');
    setActionError('');
    setConfirmDeleteId('');
    setEditor({ ...createEditEditorDraft(server), target: workspaceScopePayload() });
  };

  const closeEditor = () => {
    if (saving) return;
    setEditor(null);
    setFormError('');
  };

  const updateEditorField = (field, value) => {
    setEditor((prev) => (prev ? { ...prev, [field]: value } : prev));
  };

  const handleFormSubmit = async (event) => {
    event?.preventDefault?.();
    if (!editor || saving) return;

    const id = editor.id.trim();
    const name = editor.name.trim();
    const command = editor.command.trim();
    const cwdValue = editor.cwd.trim();
    const portTrimmed = editor.portText.trim();
    const readyUrl = editor.readyUrl.trim();
    const args = parseArgsText(editor.argsText);

    if (!id || !command) {
      setFormError(t('devServers.formValidationRequired'));
      return;
    }

    let port = null;
    if (portTrimmed) {
      const parsedPort = Number(portTrimmed);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setFormError(t('devServers.formValidationRequired'));
        return;
      }
      port = parsedPort;
    }

    const serverSpec = {
      id,
      name: name || id,
      command,
      args,
      ...(cwdValue ? { cwd: cwdValue } : {}),
      ...(port !== null ? { port } : {}),
      ...(readyUrl ? { readyUrl } : {}),
      ...(Array.isArray(editor.dependsOn) && editor.dependsOn.length > 0
        ? { dependsOn: editor.dependsOn }
        : {}),
    };

    setSaving(true);
    setFormError('');
    setActionError('');

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.devServers,
        DEV_SERVER_RPC_METHODS.configure,
        {
          action: 'upsert',
          server: serverSpec,
          ...editor.target,
        },
      );
      unwrapRpcResult(raw, 'Failed to save dev server');
      if (!mountedRef.current) return;
      setEditor(null);
      setFormError('');
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      setFormError(formatDevServerError(err, t, 'devServers.formErrorTitle'));
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const handleStartOrStop = async (server, shouldStop) => {
    if (!server || mutatingState || adoptingId) return;
    const action = shouldStop ? 'stop' : 'start';
    const method = shouldStop ? DEV_SERVER_RPC_METHODS.stop : DEV_SERVER_RPC_METHODS.start;
    setMutatingState({ id: server.id, action });
    setActionError('');

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.devServers,
        method,
        {
          id: server.id,
          ...workspaceScopePayload(),
        },
      );
      unwrapRpcResult(raw, `Failed to ${action} dev server`);
      if (!mountedRef.current) return;
      triggerReload();
      if (logsById[server.id]?.open) {
        void fetchServerLogs(server.id);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(formatDevServerError(err, t, 'devServers.actionErrorTitle'));
      triggerReload();
      if (logsById[server.id]?.open) {
        void fetchServerLogs(server.id);
      }
    } finally {
      if (mountedRef.current) {
        setMutatingState(null);
      }
    }
  };

  const handleConfirmDelete = async (server) => {
    if (!server || server.readOnlySource || mutatingState || adoptingId) return;
    setMutatingState({ id: server.id, action: 'delete' });
    setActionError('');

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.devServers,
        DEV_SERVER_RPC_METHODS.configure,
        {
          action: 'delete',
          id: server.id,
          ...workspaceScopePayload(),
        },
      );
      unwrapRpcResult(raw, 'Failed to delete dev server');
      if (!mountedRef.current) return;
      setConfirmDeleteId('');
      if (editor?.mode === 'edit' && editor.id === server.id) {
        setEditor(null);
      }
      if (logsById[server.id]?.open) {
        closeServerLogs(server.id);
      }
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(formatDevServerError(err, t, 'devServers.actionErrorTitle'));
    } finally {
      if (mountedRef.current) {
        setMutatingState(null);
      }
    }
  };

  const handleAdoptCandidate = async (candidate) => {
    if (!candidate || mutatingState || adoptingId) return;
    setAdoptingId(candidate.id);
    setActionError('');

    const serverSpec = {
      id: candidate.id,
      name: candidate.name || candidate.id,
      command: candidate.command,
      args: Array.isArray(candidate.args) ? candidate.args : [],
      ...(candidate.cwd ? { cwd: candidate.cwd } : {}),
      ...(candidate.port !== null ? { port: candidate.port } : {}),
      ...(candidate.readyUrl ? { readyUrl: candidate.readyUrl } : {}),
      ...(Array.isArray(candidate.dependsOn) && candidate.dependsOn.length > 0
        ? { dependsOn: candidate.dependsOn }
        : {}),
    };

    try {
      const raw = await callTiangongRpc(
        connection,
        RPC_CHANNELS.devServers,
        DEV_SERVER_RPC_METHODS.configure,
        {
          action: 'upsert',
          server: serverSpec,
          ...workspaceScopePayload(),
        },
      );
      unwrapRpcResult(raw, 'Failed to adopt detected dev server');
      if (!mountedRef.current) return;
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(formatDevServerError(err, t, 'devServers.actionErrorTitle'));
    } finally {
      if (mountedRef.current) {
        setAdoptingId('');
      }
    }
  };

  const servers = listState.servers;
  const detected = listState.detected;
  const showInitialLoading = loading && showLoading && !listState.hasLoaded;
  const showRefreshingPill = loading && showLoading && listState.hasLoaded;
  const isBusyGlobally = Boolean(mutatingState || adoptingId);

  const renderEditorForm = () => {
    if (!editor) return null;
    const isEdit = editor.mode === 'edit';
    const isLegacyEdit = isEdit && editor.source === 'legacy-tiangong';
    const headingText = isEdit ? t('devServers.editServer') : t('devServers.addServer');

    return h(
      'form',
      {
        className: 'tg-dsh-formPanel',
        role: 'region',
        'aria-label': headingText,
        onSubmit: handleFormSubmit,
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
          t('devServers.cancel'),
        ),
      ),
      isLegacyEdit
        ? h('div', { className: 'tg-dsh-readonlyNotice', role: 'status' }, t('devServers.legacyHint'))
        : null,
      h(
        'div',
        { className: 'tg-dsh-formGrid' },
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('devServers.formId')),
          h('input', {
            type: 'text',
            className: 'tg-dsh-input tg-dsh-mono',
            value: editor.id,
            disabled: isEdit || saving,
            onChange: (event) => updateEditorField('id', event?.target?.value ?? ''),
          }),
        ),
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('devServers.formName')),
          h('input', {
            type: 'text',
            className: 'tg-dsh-input',
            value: editor.name,
            disabled: saving,
            onChange: (event) => updateEditorField('name', event?.target?.value ?? ''),
          }),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-formGrid' },
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('devServers.formCommand')),
          h('input', {
            type: 'text',
            className: 'tg-dsh-input tg-dsh-mono',
            value: editor.command,
            disabled: saving,
            onChange: (event) => updateEditorField('command', event?.target?.value ?? ''),
          }),
        ),
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('devServers.formArgs')),
          h('input', {
            type: 'text',
            className: 'tg-dsh-input tg-dsh-mono',
            value: editor.argsText,
            disabled: saving,
            onChange: (event) => updateEditorField('argsText', event?.target?.value ?? ''),
          }),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-formGrid' },
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('devServers.formCwd')),
          h('input', {
            type: 'text',
            className: 'tg-dsh-input tg-dsh-mono',
            value: editor.cwd,
            disabled: saving,
            onChange: (event) => updateEditorField('cwd', event?.target?.value ?? ''),
          }),
        ),
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('devServers.formPort')),
          h('input', {
            type: 'number',
            className: 'tg-dsh-input tg-dsh-tabular',
            min: 1,
            max: 65535,
            value: editor.portText,
            disabled: saving,
            onChange: (event) => updateEditorField('portText', event?.target?.value ?? ''),
          }),
        ),
        h(
          'label',
          { className: 'tg-dsh-field' },
          h('span', { className: 'tg-dsh-fieldLabel' }, t('devServers.formReadyUrl')),
          h('input', {
            type: 'text',
            className: 'tg-dsh-input tg-dsh-mono',
            value: editor.readyUrl,
            disabled: saving,
            onChange: (event) => updateEditorField('readyUrl', event?.target?.value ?? ''),
          }),
        ),
      ),
      formError
        ? h(
            'div',
            { ref: editorErrorRef, className: 'tg-dsh-errorBox', role: 'alert' },
            h(
              'div',
              { className: 'tg-dsh-errorCopy' },
              h('strong', null, t('devServers.formErrorTitle')),
              h('span', null, formError),
            ),
          )
        : null,
      h(
        'div',
        { className: 'tg-dsh-formActions' },
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            disabled: saving,
            onClick: closeEditor,
          },
          t('devServers.cancel'),
        ),
        h(
          'button',
          {
            type: 'submit',
            className: 'tg-dsh-button tg-dsh-buttonPrimary',
            disabled: saving,
            'aria-busy': saving ? 'true' : undefined,
          },
          saving ? t('devServers.saving') : t('devServers.save'),
        ),
      ),
    );
  };

  const renderLogsDrawer = (serverId) => {
    const logState = logsById[serverId];
    if (!logState?.open) return null;

    const showInitialLogsLoading = logState.loading && logState.showLoading && !logState.hasLoaded;
    const showRefreshingLogs = logState.loading && logState.showLoading && logState.hasLoaded;

    return h(
      'div',
      {
        className: 'tg-dsh-memDetails tg-dsh-devLogsDrawer',
        role: 'region',
        'aria-label': t('devServers.logsTitle'),
      },
      h(
        'div',
        { className: 'tg-dsh-devLogsHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardTitleRow' },
          h('span', { className: 'tg-dsh-memDetailLabel' }, t('devServers.logsTitle')),
          logState.hasLoaded
            ? h(
                'span',
                { className: 'tg-dsh-badge tg-dsh-tabular' },
                String(logState.totalLines ?? logState.lines.length),
              )
            : null,
          showRefreshingLogs
            ? h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true })
            : null,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'tg-dsh-button',
            disabled: logState.loading,
            'aria-busy': logState.loading ? 'true' : undefined,
            onClick: () => { void fetchServerLogs(serverId); },
          },
          t('devServers.logsRefresh'),
        ),
      ),
      showInitialLogsLoading
        ? h(
            'div',
            { className: 'tg-dsh-loadingBox', role: 'status' },
            h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
            h('span', null, t('devServers.refreshing')),
          )
        : logState.error
          ? h(
              'div',
              { className: 'tg-dsh-errorBox', role: 'alert' },
              h(
                'div',
                { className: 'tg-dsh-errorCopy' },
                h('strong', null, t('devServers.logsErrorTitle')),
                h('span', null, logState.error),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  disabled: logState.loading,
                  onClick: () => { void fetchServerLogs(serverId); },
                },
                t('devServers.retry'),
              ),
            )
          : logState.lines.length === 0 && logState.hasLoaded
            ? h('p', { className: 'tg-dsh-emptyDesc' }, t('devServers.logsEmpty'))
            : logState.lines.length > 0
              ? h(
                  'div',
                  { className: 'tg-dsh-devLogsOutput tg-dsh-mono' },
                  logState.lines.map((line, idx) =>
                    h(
                      'div',
                      {
                        key: `${serverId}-log-${line.seq ?? idx}-${idx}`,
                        className: 'tg-dsh-devLogLine',
                        'data-stream': line.stream,
                      },
                      line.ts ? `[${line.ts}] ` : '',
                      line.stream === 'stderr' ? '[stderr] ' : '',
                      line.text,
                    )),
                )
              : null,
    );
  };

  const renderServerItem = (server) => {
    const isLegacy = server.source === 'legacy-tiangong';
    const isReadOnlySource = Boolean(server.readOnlySource);
    const isRunningOrStarting = server.status === 'running' || server.status === 'starting';
    const isStopping = server.status === 'stopping';
    const isRowStarting = mutatingState?.id === server.id && mutatingState.action === 'start';
    const isRowStopping = mutatingState?.id === server.id && mutatingState.action === 'stop';
    const isRowDeleting = mutatingState?.id === server.id && mutatingState.action === 'delete';
    const isConfirmingDelete = !isReadOnlySource && confirmDeleteId === server.id;
    const isLogsOpen = Boolean(logsById[server.id]?.open);

    const statusMeta = getStatusBadgeMeta(server.status, t, server.ready);
    const commandLine = [server.command, ...server.args].filter(Boolean).join(' ');
    const displayUrl = server.detectedUrl || server.readyUrl;

    let startStopLabel = t('devServers.start');
    if (isRowStarting) {
      startStopLabel = t('devServers.starting');
    } else if (isRowStopping || isStopping) {
      startStopLabel = t('devServers.stopping');
    } else if (isRunningOrStarting) {
      startStopLabel = t('devServers.stop');
    }

    return h(
      'article',
      {
        key: server.id,
        className: 'tg-dsh-memItem tg-dsh-devItem',
        'data-readonly': isLegacy ? 'true' : 'false',
        'data-status': server.status,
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
            h('span', { className: 'tg-dsh-memId tg-dsh-mono tg-dsh-tabular' }, server.id),
            h(
              'span',
              {
                className: 'tg-dsh-statusPill tg-dsh-tabular',
                'data-tone': statusMeta.tone,
                'data-status': server.status,
              },
              h('span', { className: 'tg-dsh-statusDot', 'aria-hidden': true }),
              statusMeta.label,
            ),
            h(
              'span',
              {
                className: 'tg-dsh-badge',
                'data-tone': isLegacy ? 'readonly' : undefined,
              },
              isLegacy ? t('devServers.sourceLegacy') : t('devServers.sourceDsh'),
            ),
            server.port !== null
              ? h('span', { className: 'tg-dsh-badge tg-dsh-mono tg-dsh-tabular' }, `:${server.port}`)
              : null,
            server.pid !== null
              ? h('span', { className: 'tg-dsh-badge tg-dsh-mono tg-dsh-tabular' }, `PID ${server.pid}`)
              : null,
          ),
          h('h3', { className: 'tg-dsh-memTitle' }, server.name),
          commandLine
            ? h('div', { className: 'tg-dsh-devCommand tg-dsh-mono tg-dsh-tabular' }, commandLine)
            : null,
          isLegacy
            ? h('p', { className: 'tg-dsh-fieldHint' }, t('devServers.legacyHint'))
            : null,
          server.lastError
            ? h('p', { className: 'tg-dsh-pingResult', 'data-tone': 'error', role: 'alert' }, server.lastError)
            : null,
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-memFoot' },
        h(
          'div',
          { className: 'tg-dsh-memMetaRow tg-dsh-devMeta tg-dsh-tabular' },
          displayUrl
            ? h('span', { className: 'tg-dsh-mono tg-dsh-tabular' }, displayUrl)
            : null,
          server.cwd
            ? h('span', { className: 'tg-dsh-mono' }, server.cwd)
            : null,
        ),
        h(
          'div',
          { className: 'tg-dsh-memActions' },
          h(
            'button',
            {
              type: 'button',
              className: isRunningOrStarting ? 'tg-dsh-button' : 'tg-dsh-button tg-dsh-buttonPrimary',
              disabled: isBusyGlobally || isStopping,
              'aria-busy': isRowStarting || isRowStopping ? 'true' : undefined,
              onClick: () => { void handleStartOrStop(server, isRunningOrStarting); },
            },
            startStopLabel,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              'aria-expanded': isLogsOpen ? 'true' : 'false',
              onClick: () => toggleServerLogs(server.id),
            },
            isLogsOpen ? t('devServers.hideLogs') : t('devServers.logs'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              disabled: isBusyGlobally || saving || isRunningOrStarting || isStopping,
              onClick: () => openEditForm(server),
            },
            t('devServers.editServer'),
          ),
          !isReadOnlySource
            ? (isConfirmingDelete
                ? h(
                    'span',
                    { className: 'tg-dsh-inlineConfirm' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tg-dsh-button tg-dsh-buttonDanger',
                        disabled: isBusyGlobally,
                        'aria-busy': isRowDeleting ? 'true' : undefined,
                        onClick: () => { void handleConfirmDelete(server); },
                      },
                      t('devServers.confirmDelete'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tg-dsh-button',
                        disabled: isBusyGlobally,
                        onClick: () => setConfirmDeleteId(''),
                      },
                      t('devServers.cancel'),
                    ),
                  )
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'tg-dsh-button tg-dsh-buttonDanger',
                      disabled: isBusyGlobally,
                      onClick: () => setConfirmDeleteId(server.id),
                    },
                    t('devServers.delete'),
                  ))
            : null,
        ),
      ),
      renderLogsDrawer(server.id),
    );
  };

  const renderDetectedSection = () => {
    if (!listState.hasLoaded || detected.length === 0) return null;

    return h(
      'section',
      { className: 'tg-dsh-card tg-dsh-devDetectedCard', 'aria-label': t('devServers.detectedTitle') },
      h(
        'div',
        { className: 'tg-dsh-cardHeader' },
        h(
          'div',
          { className: 'tg-dsh-cardHeading' },
          h(
            'div',
            { className: 'tg-dsh-cardTitleRow' },
            h('h3', { className: 'tg-dsh-cardTitle' }, t('devServers.detectedTitle')),
            h('span', { className: 'tg-dsh-badge tg-dsh-tabular' }, String(detected.length)),
          ),
        ),
      ),
      h(
        'div',
        { className: 'tg-dsh-memList tg-dsh-devDetectedList' },
        detected.map((cand) => {
          const isAdopting = adoptingId === cand.id;
          const commandLine = [cand.command, ...cand.args].filter(Boolean).join(' ');
          return h(
            'article',
            { key: `detected-${cand.id}`, className: 'tg-dsh-memItem tg-dsh-devDetectedItem' },
            h(
              'div',
              { className: 'tg-dsh-memItemHead' },
              h(
                'div',
                { className: 'tg-dsh-memTitleBlock' },
                h(
                  'div',
                  { className: 'tg-dsh-memBadges' },
                  h('span', { className: 'tg-dsh-memId tg-dsh-mono tg-dsh-tabular' }, cand.id),
                  cand.port !== null
                    ? h('span', { className: 'tg-dsh-badge tg-dsh-mono tg-dsh-tabular' }, `:${cand.port}`)
                    : null,
                ),
                h('h4', { className: 'tg-dsh-memTitle' }, cand.name),
                commandLine
                  ? h('div', { className: 'tg-dsh-devCommand tg-dsh-mono tg-dsh-tabular' }, commandLine)
                  : null,
                cand.readyUrl || cand.cwd
                  ? h(
                      'div',
                      { className: 'tg-dsh-memMetaRow tg-dsh-tabular' },
                      cand.readyUrl ? h('span', { className: 'tg-dsh-mono' }, cand.readyUrl) : null,
                      cand.cwd ? h('span', { className: 'tg-dsh-mono' }, cand.cwd) : null,
                    )
                  : null,
              ),
              h(
                'div',
                { className: 'tg-dsh-memActions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button tg-dsh-buttonPrimary',
                    disabled: isBusyGlobally || saving,
                    'aria-busy': isAdopting ? 'true' : undefined,
                    onClick: () => { void handleAdoptCandidate(cand); },
                  },
                  isAdopting ? t('devServers.adopting') : t('devServers.adopt'),
                ),
              ),
            ),
          );
        }),
      ),
    );
  };

  return h(
    'section',
    {
      className: 'tg-dsh-usageTab tg-dsh-devTab',
      role: 'tabpanel',
      id: 'tg-dsh-tabpanel-devServers',
      'aria-labelledby': 'tg-dsh-tab-devServers',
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
            h('h2', { className: 'tg-dsh-cardTitle' }, t('devServers.title')),
            showRefreshingPill
              ? h(
                  'span',
                  { className: 'tg-dsh-statusPill', role: 'status' },
                  h('span', { className: 'tg-dsh-spinner', 'aria-hidden': true }),
                  t('devServers.refreshing'),
                )
              : null,
          ),
          h('p', { className: 'tg-dsh-cardSubtitle' }, t('devServers.subtitle')),
        ),
        h(
          'div',
          { className: 'tg-dsh-cardActions' },
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button',
              disabled: loading,
              onClick: () => {
                setActionError('');
                triggerReload();
              },
            },
            loading ? t('devServers.refreshing') : t('devServers.refresh'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tg-dsh-button tg-dsh-buttonPrimary',
              disabled: saving,
              onClick: openCreateForm,
            },
            t('devServers.addServer'),
          ),
        ),
      ),
      actionError
        ? h(
            'div',
            { className: 'tg-dsh-errorBox', role: 'alert' },
            h(
              'div',
              { className: 'tg-dsh-errorCopy' },
              h('strong', null, t('devServers.actionErrorTitle')),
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
            h('span', null, t('devServers.refreshing')),
          )
        : loadError
          ? h(
              'div',
              { className: 'tg-dsh-errorBox', role: 'alert' },
              h(
                'div',
                { className: 'tg-dsh-errorCopy' },
                h('strong', null, t('devServers.errorTitle')),
                h('span', null, loadError.message),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tg-dsh-button',
                  onClick: () => {
                    setActionError('');
                    triggerReload();
                  },
                },
                t('devServers.retry'),
              ),
            )
          : servers.length === 0 && listState.hasLoaded
            ? h(
                'div',
                { className: 'tg-dsh-emptyBox' },
                h('h3', { className: 'tg-dsh-emptyTitle' }, t('devServers.emptyTitle')),
                h('p', { className: 'tg-dsh-emptyDesc' }, t('devServers.emptyDesc')),
                detected.length === 0
                  ? h('p', { className: 'tg-dsh-fieldHint' }, t('devServers.detectedEmpty'))
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tg-dsh-button tg-dsh-buttonPrimary',
                    onClick: openCreateForm,
                  },
                  t('devServers.addServer'),
                ),
              )
            : servers.length > 0
              ? h(
                  'div',
                  { className: 'tg-dsh-memList tg-dsh-devList' },
                  servers.map(renderServerItem),
                )
              : null,
    ),
    renderDetectedSection(),
  );
}
