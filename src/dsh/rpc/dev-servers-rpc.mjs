/**
 * 天工 DSH P4 开发服务器 RPC 分发层
 * - 经 `registerTiangongRpc` 挂载 `/api/tiangong-dsh/dev-servers`（强制 loopback Host/Origin 守卫）
 * - 分发全部 5 个 `DEV_SERVER_RPC_METHODS`：
 *   devServers.list / devServers.configure / devServers.start / devServers.stop / devServers.logs
 * - 统一执行 `signal?.aborted` 取消检查、保留 `err.code` 与 `err.details`、全量凭据脱敏与幂等卸载清理
 */

import {
  DEV_SERVER_RPC_METHODS,
  RPC_CHANNELS,
} from '../shared/constants.mjs';
import {
  redactObjectForOutput,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import {
  DEV_SERVER_ERROR_CODES,
  createDevServerError,
} from '../dev-servers/config.mjs';
import { boundWorkspace } from '../host/workspaces.mjs';
import { registerTiangongRpc } from './carrier.mjs';

const UNKNOWN_METHOD_CODE = 'tiangong/unknown-method';
const SERVICE_UNAVAILABLE_CODE = 'tiangong/service-unavailable';

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeCancelledErrorResponse() {
  return {
    ok: false,
    error: {
      code: DEV_SERVER_ERROR_CODES.CANCELLED,
      message: 'Request cancelled.',
      details: {},
    },
  };
}

function toRpcErrorResponse(err, signal, fallbackCode = 'tiangong/internal') {
  if (signal?.aborted || err?.name === 'AbortError' || err?.code === DEV_SERVER_ERROR_CODES.CANCELLED) {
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
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'RPC payload must be a plain object.');
  }
  return payload;
}

function resolvePayloadWorkspace(ctx, payload, defaultWorkspaceRoot) {
  const bound = boundWorkspace(ctx, payload);
  if (bound) return bound;
  if (payload.workspaceRoot !== undefined) {
    if (typeof payload.workspaceRoot !== 'string') {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'workspaceRoot must be a string.');
    }
    // 保留控制符/Bidi 给下游路径与凭据校验拦截，防止剥离后隐蔽绕过
    const trimmed = payload.workspaceRoot.trim();
    if (trimmed) return trimmed;
    throw createDevServerError(DEV_SERVER_ERROR_CODES.WORKSPACE_REQUIRED, '请选择工作区。');
  }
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

function assertPositiveNumberIfDefined(raw, fieldName) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `${fieldName} must be a positive number.`);
  }
  return raw;
}

function assertNonNegativeIntIfDefined(raw, fieldName) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `${fieldName} must be a non-negative integer.`);
  }
  return raw;
}

function stripPlaintextEnvFromDto(dto) {
  if (!isPlainRecord(dto)) return dto;
  if (!Object.hasOwn(dto, 'env')) return dto;
  const { env: _omittedEnv, ...rest } = dto;
  return rest;
}

function sanitizeRpcResponseValue(value) {
  const redacted = redactObjectForOutput(value);
  if (!isPlainRecord(redacted)) return redacted;
  const out = { ...redacted };
  if (isPlainRecord(out.server)) {
    out.server = stripPlaintextEnvFromDto(out.server);
  }
  if (Array.isArray(out.servers)) {
    out.servers = out.servers.map(stripPlaintextEnvFromDto);
  }
  if (Array.isArray(out.detected)) {
    out.detected = out.detected.map(stripPlaintextEnvFromDto);
  }
  return out;
}

/**
 * 创建 `/api/tiangong-dsh/dev-servers` RPC 分发处理器。
 */
export function createDevServersRpcHandler({
  ctx,
  supervisor,
  defaultWorkspaceRoot = '',
  logger,
} = {}) {
  const requireSupervisor = (methodName) => {
    if (!supervisor || typeof supervisor !== 'object' || typeof supervisor[methodName] !== 'function') {
      throw createDevServerError(SERVICE_UNAVAILABLE_CODE, 'Dev server supervisor service is unavailable.');
    }
    return supervisor;
  };

  return async function handleDevServersRpc(method, payload, signal) {
    if (signal?.aborted) {
      return makeCancelledErrorResponse();
    }

    try {
      const p = normalizePayloadObject(payload);
      let value;

      switch (method) {
        case DEV_SERVER_RPC_METHODS.list: {
          const svc = requireSupervisor('list');
          const workspaceRoot = resolvePayloadWorkspace(ctx, p, defaultWorkspaceRoot);
          value = await svc.list(workspaceRoot, {
            includeDetected: Boolean(p.includeDetected),
          });
          break;
        }
        case DEV_SERVER_RPC_METHODS.configure: {
          const svc = requireSupervisor('configure');
          if (p.action !== undefined && p.action !== null && typeof p.action !== 'string') {
            throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'action must be "upsert" or "delete".');
          }
          if (p.id !== undefined && p.id !== null && typeof p.id !== 'string') {
            throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'id must be a string.');
          }
          const action = typeof p.action === 'string' ? p.action.trim().toLowerCase() : 'upsert';
          const workspaceRoot = resolvePayloadWorkspace(ctx, p, defaultWorkspaceRoot);
          value = await svc.configure(workspaceRoot, {
            action,
            id: p.id,
            server: p.server,
          });
          break;
        }
        case DEV_SERVER_RPC_METHODS.start: {
          const svc = requireSupervisor('start');
          const timeoutMs = assertPositiveNumberIfDefined(p.timeoutMs, 'timeoutMs');
          const workspaceRoot = resolvePayloadWorkspace(ctx, p, defaultWorkspaceRoot);
          value = await svc.start(workspaceRoot, p.id, {
            env: p.env,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(signal ? { signal } : {}),
          });
          break;
        }
        case DEV_SERVER_RPC_METHODS.stop: {
          const svc = requireSupervisor('stop');
          const timeoutMs = assertPositiveNumberIfDefined(p.timeoutMs, 'timeoutMs');
          const workspaceRoot = resolvePayloadWorkspace(ctx, p, defaultWorkspaceRoot);
          value = await svc.stop(
            workspaceRoot,
            p.id,
            timeoutMs !== undefined ? { timeoutMs } : undefined,
          );
          break;
        }
        case DEV_SERVER_RPC_METHODS.logs: {
          const svc = requireSupervisor('logs');
          const tail = assertNonNegativeIntIfDefined(p.tail, 'tail');
          if (p.query !== undefined && p.query !== null && typeof p.query !== 'string') {
            throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'query must be a string.');
          }
          const workspaceRoot = resolvePayloadWorkspace(ctx, p, defaultWorkspaceRoot);
          value = await svc.logs(workspaceRoot, p.id, {
            ...(tail !== undefined ? { tail } : {}),
            ...(p.query !== undefined && p.query !== null ? { query: p.query } : {}),
          });
          break;
        }
        default: {
          const safeMethod = redactTextForOutput(String(method));
          return {
            ok: false,
            error: {
              code: UNKNOWN_METHOD_CODE,
              message: `Unknown dev-servers RPC method: ${safeMethod}`,
              details: { method: safeMethod },
            },
          };
        }
      }

      if (signal?.aborted) {
        return makeCancelledErrorResponse();
      }
      return {
        ok: true,
        value: sanitizeRpcResponseValue(value),
      };
    } catch (err) {
      const resp = toRpcErrorResponse(err, signal);
      if (resp.error.code === 'tiangong/internal') {
        logger?.warn?.(`[tiangong-dev-servers-rpc] ${redactTextForOutput(String(method))} failed: ${resp.error.message}`);
      }
      return resp;
    }
  };
}

/**
 * 在 DSH Host 上挂载 `/api/tiangong-dsh/dev-servers` 路由，返回幂等清理函数。
 */
export function installDevServersRpc(
  ctx,
  { supervisor, defaultWorkspaceRoot = '', options = {}, logger } = {},
) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const rpcOptions = logger && !safeOptions.logger
    ? { ...safeOptions, logger }
    : safeOptions;
  const handler = createDevServersRpcHandler({
    ctx,
    supervisor,
    defaultWorkspaceRoot,
    logger,
  });
  const unregister = registerTiangongRpc(ctx, RPC_CHANNELS.devServers, handler, rpcOptions);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof unregister === 'function') {
        unregister();
      } else if (typeof unregister?.dispose === 'function') {
        unregister.dispose();
      }
    } catch {
      // 卸载清理尽力而为
    }
  };
}
