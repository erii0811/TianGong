/**
 * 天工 DSH Host <-> Client 公共 RPC 载体（Wave 0 冻结契约）
 * - 复用 DSH 公共 /api 载体：Host 通过 ctx.connection.fetch.register('/api/tiangong-dsh/<channel>') 暴露，
 *   Client 通过 ctx.connection.rpc.call('/api', 'tiangong-dsh/<channel>', { method, payload }, signal) 调用。
 * - 强制 loopback Host/Origin 校验、Content-Type 校验与结构化错误响应。
 */

import { RPC_PREFIX } from '../shared/constants.mjs';
import { redactTextForOutput } from '../memory/types.mjs';

const VALID_CHANNEL_RE = /^\/[A-Za-z0-9._~-]+$/;
const active = new WeakMap();
export const rpcBusy = ctx => Boolean(active.get(ctx));
const INVALID_AUTHORITY_RE = /[\u0000-\u0020\u007f/@?#\\]/;
const INVALID_ORIGIN_CHAR_RE = /[\u0000-\u0020\u007f@?#\\]/;

export function buildRpcEndpoint(channel) {
  if (typeof channel !== 'string' || !VALID_CHANNEL_RE.test(channel)) {
    throw new TypeError(`Invalid TianGong RPC channel: ${String(channel)}`);
  }
  return `${RPC_PREFIX}${channel}`;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isLoopbackAuthority(authority) {
  if (typeof authority !== 'string' || !authority || INVALID_AUTHORITY_RE.test(authority) || authority.endsWith(':')) {
    return false;
  }
  try {
    const url = new URL(`http://${authority}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      return false;
    }
    const hostname = url.hostname.replace(/\.$/, '').toLowerCase();
    return hostname === 'localhost'
      || hostname === '[::1]'
      || hostname === '::1'
      || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
  } catch {
    return false;
  }
}

export function isLoopbackRequest(request) {
  if (!isLoopbackAuthority(request?.headers?.get?.('host'))) return false;
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  if (typeof origin !== 'string' || !origin || INVALID_ORIGIN_CHAR_RE.test(origin) || origin.endsWith(':')) {
    return false;
  }
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return false;
    if (origin.includes('/', url.protocol.length + 2)) return false;
    return isLoopbackAuthority(url.host);
  } catch {
    return false;
  }
}

function makeRpcResponse(rpcId, result) {
  const normalized = result && result.ok === false
    ? {
        ok: false,
        error: {
          code: String(result.error?.code || 'tiangong/error'),
          message: String(result.error?.message || 'Request failed'),
          details: isPlainRecord(result.error?.details) ? result.error.details : {},
        },
      }
    : {
        ok: true,
        value: result && typeof result === 'object' && 'value' in result ? result.value : result,
      };
  return Response.json({
    type: 'server-response',
    rpcId,
    result: normalized,
  });
}

/**
 * 在 DSH Host 上注册一个管理 RPC 通道，返回 Cordis 清理函数。
 * @param {object} ctx - DSH Host Cordis Context（需具备 connection.fetch.register）
 * @param {string} channel - 通道名，如 '/probe'、'/memory'
 * @param {(method: string, payload: unknown, signal?: AbortSignal) => Promise<object>} handler
 * @param {{ logger?: object }} [options]
 */
export function registerTiangongRpc(ctx, channel, handler, options = {}) {
  const endpoint = buildRpcEndpoint(channel);
  const logger = options.logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-rpc') : ctx?.logger);

  if (typeof ctx?.connection?.fetch?.register !== 'function') {
    throw new TypeError('DSH Host connection.fetch.register is required for TianGong RPC');
  }
  if (typeof handler !== 'function') {
    throw new TypeError('TianGong RPC handler must be a function');
  }

  return ctx.connection.fetch.register({
    path: `/api/${endpoint}`,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (!isLoopbackRequest(request)) {
        return new Response('forbidden', { status: 403 });
      }
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 });
      }
      const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (contentType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 });
      }

      let message;
      try {
        message = await request.json();
      } catch {
        return new Response('body is not JSON', { status: 400 });
      }

      const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request';
      const call = message?.payload;
      if (
        !isPlainRecord(message)
        || message.type !== 'client-request'
        || typeof message.rpcId !== 'string'
        || message.method !== endpoint
        || !isPlainRecord(call)
        || typeof call.method !== 'string'
        || !Object.hasOwn(call, 'payload')
      ) {
        return makeRpcResponse(rpcId, {
          ok: false,
          error: {
            code: 'tiangong/bad-request',
            message: 'Invalid TianGong RPC request envelope.',
            details: {},
          },
        });
      }

      try {
        if (channel !== '/updates' && typeof ctx.emit === 'function') {
          let frozen = false;
          ctx.emit('tiangong-dsh/update-freeze', () => { frozen = true; });
          if (frozen) return new Response('maintenance', { status: 503 });
        }
        active.set(ctx, (active.get(ctx) ?? 0) + 1);
        try {
          return makeRpcResponse(rpcId, await handler(call.method, call.payload, request.signal));
        } finally {
          active.set(ctx, active.get(ctx) - 1);
        }
      } catch (err) {
        const safeMethod = redactTextForOutput(String(call.method));
        const safeMessage = redactTextForOutput(err instanceof Error ? err.message : String(err));
        logger?.warn?.(`[tiangong-rpc] ${endpoint}.${safeMethod} failed: ${safeMessage}`);
        return makeRpcResponse(rpcId, {
          ok: false,
          error: {
            code: typeof err?.code === 'string' ? err.code : 'tiangong/internal',
            message: safeMessage,
            details: {},
          },
        });
      }
    },
  });
}

function extractHttpStatus(cause, endpoint) {
  if (Number.isInteger(cause?.status) && cause.status >= 100 && cause.status <= 599) {
    return cause.status;
  }
  const prefix = `transport failure for /api/${endpoint}: HTTP `;
  if (typeof cause?.message === 'string' && cause.message.startsWith(prefix)) {
    const num = Number(cause.message.slice(prefix.length));
    if (Number.isInteger(num) && num >= 100 && num <= 599 && cause.message === `${prefix}${num}`) {
      return num;
    }
  }
  return undefined;
}

/**
 * 在 DSH Client 上调用天工 Host RPC。
 */
export async function callTiangongRpc(connection, channel, method, payload = {}, signal) {
  const endpoint = buildRpcEndpoint(channel);
  if (typeof connection?.rpc?.call !== 'function') {
    const err = new Error('DSH Client connection.rpc.call is unavailable');
    err.code = 'tiangong/no-connection';
    throw err;
  }
  try {
    return await connection.rpc.call('/api', endpoint, { method, payload }, signal);
  } catch (cause) {
    if (signal?.aborted || cause?.name === 'AbortError') throw cause;
    const httpStatus = extractHttpStatus(cause, endpoint);
    const err = new Error(
      httpStatus
        ? `TianGong RPC failed (HTTP ${httpStatus})`
        : (cause instanceof Error ? cause.message : 'TianGong RPC unreachable'),
      { cause }
    );
    err.code = 'tiangong/unreachable';
    err.details = { endpoint, method, ...(httpStatus !== undefined ? { httpStatus } : {}) };
    throw err;
  }
}
