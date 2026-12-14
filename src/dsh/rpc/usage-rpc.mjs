/**
 * 天工 DSH 用量与上下文洞察 RPC 分发层（M2）
 * - 经 `registerTiangongRpc` 挂载 `/api/tiangong-dsh/usage`（4 个方法：overview / today / sessionDetail / refresh）
 * - 强制 loopback Host/Origin 守卫、信号取消检查、错误码保留与全量凭据脱敏
 */

import { RPC_CHANNELS } from '../shared/constants.mjs';
import { redactObjectForOutput, redactTextForOutput } from '../memory/types.mjs';
import {
  USAGE_ERROR_CODES,
  USAGE_RPC_METHODS,
  normalizeSessionDetailQuery,
  normalizeUsageOverviewQuery,
  normalizeValidTimestampMs,
} from '../usage/types.mjs';
import { registerTiangongRpc } from './carrier.mjs';

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createUsageError(code, message, details = {}) {
  const err = new Error(redactTextForOutput(String(message || 'Usage operation failed.')));
  err.code = typeof code === 'string' && code ? code : USAGE_ERROR_CODES.VALIDATION;
  err.details = isPlainRecord(details) ? redactObjectForOutput(details) : {};
  return err;
}

function makeCancelledErrorResponse() {
  return {
    ok: false,
    error: {
      code: USAGE_ERROR_CODES.CANCELLED,
      message: 'Request cancelled.',
      details: {},
    },
  };
}

function toRpcErrorResponse(err, signal, fallbackCode = 'tiangong/internal') {
  if (signal?.aborted || err?.name === 'AbortError' || err?.code === USAGE_ERROR_CODES.CANCELLED) {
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
    throw createUsageError(USAGE_ERROR_CODES.VALIDATION, 'RPC payload must be a plain object.');
  }
  return payload;
}

function resolveTimeOptions(payload) {
  const valid = normalizeValidTimestampMs(payload?.nowMs);
  return valid !== null ? { nowMs: Math.trunc(valid) } : {};
}

/**
 * 创建 `/api/tiangong-dsh/usage` RPC 分发处理器。
 */
export function createUsageRpcHandler({ usageAggregator, aggregator, logger: _logger } = {}) {
  const service = usageAggregator ?? aggregator;

  return async function handleUsageRpc(method, payload, signal) {
    if (signal?.aborted) {
      return makeCancelledErrorResponse();
    }

    try {
      if (!service || typeof service !== 'object') {
        throw createUsageError(USAGE_ERROR_CODES.UNAVAILABLE, 'Usage aggregator service is unavailable.');
      }

      const p = normalizePayloadObject(payload);
      const timeOpts = resolveTimeOptions(p);

      let value;
      switch (method) {
        case USAGE_RPC_METHODS.overview: {
          const query = normalizeUsageOverviewQuery(p);
          value = await service.getOverview(query, timeOpts);
          break;
        }
        case USAGE_RPC_METHODS.today: {
          value = await service.getToday(timeOpts);
          break;
        }
        case USAGE_RPC_METHODS.sessionDetail: {
          const query = normalizeSessionDetailQuery(p);
          value = await service.getSessionDetail(query, timeOpts);
          break;
        }
        case USAGE_RPC_METHODS.refresh: {
          value = await service.refresh(p, timeOpts);
          break;
        }
        default: {
          const safeMethod = redactTextForOutput(String(method));
          return {
            ok: false,
            error: {
              code: USAGE_ERROR_CODES.UNKNOWN_METHOD,
              message: `Unknown usage RPC method: ${safeMethod}`,
              details: { method: safeMethod },
            },
          };
        }
      }

      if (signal?.aborted) {
        return makeCancelledErrorResponse();
      }
      return { ok: true, value };
    } catch (err) {
      return toRpcErrorResponse(err, signal);
    }
  };
}

/**
 * 在 DSH Host 上挂载 `/api/tiangong-dsh/usage` 路由，返回幂等清理函数。
 */
export function installUsageRpc(ctx, { usageAggregator, aggregator, options = {}, logger } = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const handler = createUsageRpcHandler({ usageAggregator, aggregator, logger });
  const unregister = registerTiangongRpc(ctx, RPC_CHANNELS.usage, handler, safeOptions);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof unregister === 'function') {
        unregister();
      }
    } catch {
      // 卸载清理尽力而为
    }
  };
}
