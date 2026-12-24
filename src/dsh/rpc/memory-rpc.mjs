/**
 * 天工 DSH 记忆与设置 RPC 分发层（M1）
 * - 经 registerTiangongRpc 挂载 `/api/tiangong-dsh/memory`（9 个记忆方法）与 `/api/tiangong-dsh/settings`（3 个配置方法）
 * - 统一执行 signal?.aborted 取消检查、保留 err.code 与 err.details、全量经 redactCredentialText 脱敏
 */

import { boundWorkspace } from '../host/workspaces.mjs';
import { dirname } from 'node:path';
import {
  MEMORY_RPC_METHODS,
  RPC_CHANNELS,
  SETTINGS_RPC_METHODS,
  createDefaultSettings,
} from '../shared/constants.mjs';
import { resolveDshHome } from '../config/store.mjs';
import { inspectLegacySource, readLegacyMemories, resolveLegacyMemoryDir } from '../memory/legacy-source.mjs';
import { resolveGlobalMemoryDir } from '../memory/paths.mjs';
import {
  MEMORY_ERROR_CODES,
  createMemoryError,
  redactObjectForOutput,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import { registerTiangongRpc } from './carrier.mjs';

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeCancelledErrorResponse() {
  return {
    ok: false,
    error: {
      code: MEMORY_ERROR_CODES.CANCELLED,
      message: 'Request cancelled.',
      details: {},
    },
  };
}

function toRpcErrorResponse(err, signal, fallbackCode = 'tiangong/internal') {
  if (signal?.aborted || err?.name === 'AbortError' || err?.code === MEMORY_ERROR_CODES.CANCELLED) {
    return makeCancelledErrorResponse();
  }
  const code = typeof err?.code === 'string' && err.code ? err.code : fallbackCode;
  const rawMessage = err instanceof Error ? err.message : String(err || 'Request failed');
  const message = redactTextForOutput(rawMessage);
  const details = isPlainRecord(err?.details) ? redactObjectForOutput(err.details) : {};
  return {
    ok: false,
    error: {
      code,
      message,
      details,
    },
  };
}

function normalizePayloadObject(payload) {
  if (payload === undefined || payload === null) {
    return {};
  }
  if (!isPlainRecord(payload)) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'RPC payload must be a plain object.');
  }
  return payload;
}

function resolvePayloadWorkspace(payload, defaultWorkspaceRoot) {
  const fromPayload = typeof payload?.workspaceRoot === 'string'
    ? stripControlAndBidi(payload.workspaceRoot).trim()
    : '';
  if (payload.workspaceRoot !== undefined) return fromPayload;
  let rawDefault = '';
  try {
    rawDefault = typeof defaultWorkspaceRoot === 'function'
      ? defaultWorkspaceRoot()
      : defaultWorkspaceRoot;
  } catch {
    rawDefault = '';
  }
  return typeof rawDefault === 'string'
    ? stripControlAndBidi(rawDefault).trim()
    : '';
}

/**
 * 创建 `/api/tiangong-dsh/memory` RPC 分发处理器。
 */
export function createMemoryRpcHandler({ ctx, memoryService, defaultWorkspaceRoot = '' } = {}) {
  return async function handleMemoryRpc(method, payload, signal) {
    if (signal?.aborted) {
      return makeCancelledErrorResponse();
    }

    try {
      if (!memoryService || typeof memoryService !== 'object') {
        throw createMemoryError('tiangong/service-unavailable', 'Memory service is unavailable.');
      }

      const p = normalizePayloadObject(payload);
      const workspaceRoot = boundWorkspace(ctx, p, {
        allowGlobal: true, allowSession: method === MEMORY_RPC_METHODS.list,
      }) ?? resolvePayloadWorkspace(p, defaultWorkspaceRoot);

      switch (method) {
        case MEMORY_RPC_METHODS.list: {
          const value = await memoryService.list({
            workspaceRoot,
            scope: p.scope,
            source: p.source,
            type: p.type,
            query: p.query,
            includeDisabled: p.includeDisabled,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.get: {
          const value = await memoryService.get({
            id: p.id,
            key: p.key,
            ids: p.ids,
            workspaceRoot,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.save: {
          const value = await memoryService.save({
            ...p,
            workspaceRoot,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.update: {
          const value = await memoryService.update({
            ...p,
            workspaceRoot,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.forget: {
          const value = await memoryService.forget({
            workspaceId: p.workspaceId,
            id: p.id,
            key: p.key,
            reason: p.reason,
            workspaceRoot,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.search: {
          const value = await memoryService.search({
            query: p.query,
            workspaceRoot,
            scope: p.scope,
            type: p.type,
            limit: p.limit,
            includeDisabled: p.includeDisabled,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.pin: {
          const value = await memoryService.pin({
            workspaceId: p.workspaceId,
            id: p.id,
            key: p.key,
            pinned: p.pinned,
            workspaceRoot,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.setDisabled: {
          const value = await memoryService.setDisabled({
            workspaceId: p.workspaceId,
            id: p.id,
            key: p.key,
            disabled: p.disabled,
            workspaceRoot,
          });
          return { ok: true, value };
        }
        case MEMORY_RPC_METHODS.stats: {
          const value = await memoryService.stats({
            workspaceRoot,
          });
          return { ok: true, value };
        }
        default: {
          const safeMethod = redactTextForOutput(String(method));
          return {
            ok: false,
            error: {
              code: MEMORY_ERROR_CODES.UNKNOWN_METHOD,
              message: `Unknown memory RPC method: ${safeMethod}`,
              details: { method: safeMethod },
            },
          };
        }
      }
    } catch (err) {
      return toRpcErrorResponse(err, signal);
    }
  };
}

function buildSettingsPayload({ store, settings, dshHome, workspaceRoot }) {
  const resolvedDshHome = resolveDshHome({ dshHome });
  let globalMemoryDir = '';
  try {
    globalMemoryDir = resolveGlobalMemoryDir({ dshHome: resolvedDshHome, create: false });
  } catch {
    globalMemoryDir = '';
  }

  const legacyPath = String(settings?.memory?.legacyTiangongPath || '');
  const mounted = settings?.memory?.mountLegacyTiangong === true;
  // settings.get 也用于面板和角标初始化，关闭挂载时只做路径计算，不探测旧目录。
  const defaultLegacyMemoryDir = resolveLegacyMemoryDir();
  const legacyInfo = mounted
    ? inspectLegacySource({ legacyPath, workspaceRoot: workspaceRoot || '' })
    : {
        defaultLegacyMemoryDir,
        defaultTiangongHome: dirname(defaultLegacyMemoryDir),
        legacyMemoryDir: resolveLegacyMemoryDir(legacyPath),
        blockedReason: 'not_checked',
      };

  let globalCount = 0;
  let projectCount = 0;
  if (mounted && legacyInfo.readable) {
    const legacyRecords = readLegacyMemories({
      legacyPath,
      workspaceRoot: workspaceRoot || '',
    });
    for (const rec of legacyRecords) {
      if (rec.source === 'legacy-global') globalCount += 1;
      else if (rec.source === 'legacy-project') projectCount += 1;
    }
  }

  return {
    settings,
    defaults: createDefaultSettings(),
    readOnly: store?.readOnly === true,
    storageBackend: typeof store?.backend === 'string' ? store.backend : 'unknown',
    paths: {
      dshHome: resolvedDshHome,
      globalMemoryDir,
      defaultLegacyDir: legacyInfo.defaultLegacyMemoryDir,
      legacyExists: Boolean(legacyInfo.exists),
    },
    legacyStatus: {
      checked: mounted,
      exists: Boolean(legacyInfo.exists),
      readable: Boolean(legacyInfo.readable),
      globalExists: Boolean(legacyInfo.globalExists),
      projectExists: Boolean(legacyInfo.projectExists),
      globalCount,
      projectCount,
      defaultTiangongHome: legacyInfo.defaultTiangongHome,
      defaultMemoryDir: legacyInfo.defaultLegacyMemoryDir,
      legacyMemoryDir: legacyInfo.legacyMemoryDir,
      effectiveMemoryDir: legacyInfo.legacyMemoryDir,
      blockedReason: legacyInfo.blockedReason || '',
    },
  };
}

/**
 * 创建 `/api/tiangong-dsh/settings` RPC 分发处理器。
 */
export function createSettingsRpcHandler({ store, dshHome, defaultWorkspaceRoot = '' } = {}) {
  return async function handleSettingsRpc(method, payload, signal) {
    if (signal?.aborted) {
      return makeCancelledErrorResponse();
    }

    try {
      if (!store || typeof store !== 'object') {
        throw createMemoryError('tiangong/store-unavailable', 'TianGong settings store is unavailable.');
      }

      if (typeof store.ready === 'function') {
        await store.ready();
      }
      if (signal?.aborted) {
        return makeCancelledErrorResponse();
      }

      const p = normalizePayloadObject(payload);
      const workspaceRoot = resolvePayloadWorkspace(p, defaultWorkspaceRoot);

      switch (method) {
        case SETTINGS_RPC_METHODS.get: {
          const settings = store.getSettings();
          return {
            ok: true,
            value: buildSettingsPayload({ store, settings, dshHome, workspaceRoot }),
          };
        }
        case SETTINGS_RPC_METHODS.update: {
          if (!isPlainRecord(payload)) {
            throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Settings update payload must be a plain object.');
          }
          const settings = await store.updateSettings(payload);
          return {
            ok: true,
            value: buildSettingsPayload({ store, settings, dshHome, workspaceRoot }),
          };
        }
        case SETTINGS_RPC_METHODS.reset: {
          const settings = await store.resetSettings();
          return {
            ok: true,
            value: buildSettingsPayload({ store, settings, dshHome, workspaceRoot }),
          };
        }
        default: {
          const safeMethod = redactTextForOutput(String(method));
          return {
            ok: false,
            error: {
              code: MEMORY_ERROR_CODES.UNKNOWN_METHOD,
              message: `Unknown settings RPC method: ${safeMethod}`,
              details: { method: safeMethod },
            },
          };
        }
      }
    } catch (err) {
      return toRpcErrorResponse(err, signal);
    }
  };
}

/**
 * 在 DSH Host 上同时挂载 `/api/tiangong-dsh/memory` 与 `/api/tiangong-dsh/settings` 路由。
 * 返回幂等清理函数，卸载时逆序注销两条路由。
 */
export function installMemoryAndSettingsRpc(
  ctx,
  { store, memoryService, dshHome, defaultWorkspaceRoot = '', options = {} } = {},
) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const memoryHandler = createMemoryRpcHandler({ ctx, memoryService, defaultWorkspaceRoot });
  const settingsHandler = createSettingsRpcHandler({ store, dshHome, defaultWorkspaceRoot });

  const disposers = [];
  try {
    disposers.push(registerTiangongRpc(ctx, RPC_CHANNELS.memory, memoryHandler, safeOptions));
    disposers.push(registerTiangongRpc(ctx, RPC_CHANNELS.settings, settingsHandler, safeOptions));
  } catch (err) {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        if (typeof fn === 'function') fn();
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        if (typeof fn === 'function') fn();
      } catch {
        // ignore cleanup error
      }
    }
  };
}
