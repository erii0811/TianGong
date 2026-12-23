/**
 * 天工 DSH 用量与上下文洞察 RPC 分发层（M2 + W2 检索/余额扩展）
 * - 经 `registerTiangongRpc` 挂载 `/api/tiangong-dsh/usage`（overview / today / sessionDetail / refresh / search / balance）
 * - 强制 loopback Host/Origin 守卫、信号取消检查、错误码保留与全量凭据脱敏
 */

import { RPC_CHANNELS } from '../shared/constants.mjs';
import { redactObjectForOutput, redactTextForOutput } from '../memory/types.mjs';
import { createBalanceService } from '../usage/balance.mjs';
import { searchSessions } from '../usage/search.mjs';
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
export function createUsageRpcHandler({
  ctx,
  usageAggregator,
  aggregator,
  searchSessionsFn,
  balanceService,
  store,
  logger,
} = {}) {
  const service = usageAggregator ?? aggregator;
  const searchFn = typeof searchSessionsFn === 'function' ? searchSessionsFn : searchSessions;
  let activeBalanceService = balanceService && typeof balanceService.getBalance === 'function'
    ? balanceService
    : null;

  const requireAggregator = () => {
    if (!service || typeof service !== 'object') {
      throw createUsageError(USAGE_ERROR_CODES.UNAVAILABLE, 'Usage aggregator service is unavailable.');
    }
    return service;
  };

  const getOrCreateBalanceService = () => {
    if (!activeBalanceService) {
      activeBalanceService = createBalanceService(ctx, { store, logger });
    }
    return activeBalanceService;
  };

  return async function handleUsageRpc(method, payload, signal) {
    if (signal?.aborted) {
      return makeCancelledErrorResponse();
    }

    try {
      const p = normalizePayloadObject(payload);
      const timeOpts = resolveTimeOptions(p);

      let value;
      switch (method) {
        case USAGE_RPC_METHODS.overview: {
          const agg = requireAggregator();
          const query = normalizeUsageOverviewQuery(p);
          value = await agg.getOverview(query, timeOpts);
          break;
        }
        case USAGE_RPC_METHODS.today: {
          const agg = requireAggregator();
          value = await agg.getToday(timeOpts);
          break;
        }
        case USAGE_RPC_METHODS.sessionDetail: {
          const agg = requireAggregator();
          const query = normalizeSessionDetailQuery(p);
          value = await agg.getSessionDetail(query, timeOpts);
          break;
        }
        case USAGE_RPC_METHODS.refresh: {
          const agg = requireAggregator();
          value = await agg.refresh(p, timeOpts);
          break;
        }
        case USAGE_RPC_METHODS.search: {
          value = await searchFn(ctx, p, { signal, logger });
          break;
        }
        case USAGE_RPC_METHODS.balance: {
          const balSvc = getOrCreateBalanceService();
          const balOpts = {
            forceRefresh: Boolean(p.forceRefresh),
            signal,
          };
          if (typeof p.locale === 'string' && p.locale.trim()) {
            balOpts.locale = p.locale.trim();
          }
          const generation = balSvc.generation?.();
          value = await balSvc.getBalance(balOpts);
          if (value?.ok && generation !== balSvc.generation?.()) {
            value = { ok: false, available: false, wallets: [], reason: 'account_changed', fetchedAt: Date.now() };
          }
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
export function installUsageRpc(
  ctx,
  {
    usageAggregator,
    aggregator,
    searchSessionsFn,
    balanceService,
    store,
    options = {},
    logger,
  } = {},
) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const hasExternalBalance = Boolean(balanceService && typeof balanceService.getBalance === 'function');
  const activeBalanceService = hasExternalBalance
    ? balanceService
    : createBalanceService(ctx, { store, logger });
  const handler = createUsageRpcHandler({
    ctx,
    usageAggregator,
    aggregator,
    searchSessionsFn,
    balanceService: activeBalanceService,
    store,
    logger,
  });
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
    if (!hasExternalBalance) {
      try {
        activeBalanceService?.clearCache?.();
      } catch {
        // 清理缓存尽力而为
      }
    }
  };
}
