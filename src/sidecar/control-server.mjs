/**
 * 龙骑士（Dragon Rider）Sidecar 本地环回控制 HTTP API 服务端
 * - 强制绑定 127.0.0.1，全路由执行 Bearer Token + crypto.timingSafeEqual 常量时间鉴权（fail-closed）
 * - 仅提供 /health、/runtime/stop 与 /rpc（供面板与自动化测试使用），零第三方依赖
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { PLUGIN_VERSION, SIDECAR_ID } from '../core/plugin-meta.mjs';

const MAX_BODY_BYTES = 512 * 1024;
const FALLBACK_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined' ? __DRAGON_RIDER_VERSION__ : PLUGIN_VERSION;

export function verifyBearerToken(authHeader, expectedToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) return false;
  if (typeof authHeader !== 'string' || !authHeader) return false;
  const match = authHeader.match(/^Bearer ([^\s]+)$/);
  if (!match) return false;
  const providedBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function readBodyJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('请求体超出上限。');
        err.code = 'BODY_TOO_LARGE';
        err.status = 413;
        req.resume();
        rejectPromise(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        const err = new Error('请求体不是合法 JSON。');
        err.code = 'INVALID_JSON';
        err.status = 400;
        rejectPromise(err);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
  });
}

export function createControlServer({
  token = randomBytes(24).toString('hex'),
  version = FALLBACK_VERSION,
  onRpc = null,
  onStopRequest = null,
  getBridgeStatus = null,
} = {}) {
  const startedAt = Date.now();
  let server = null;
  let boundPort = 0;

  async function handleRequest(req, res) {
    if (!verifyBearerToken(req.headers?.authorization, token)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED' });
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Malformed URL', code: 'INVALID_URL' });
    }
    const pathname = parsedUrl.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      const bridge = typeof getBridgeStatus === 'function' ? getBridgeStatus() : {};
      return sendJson(res, 200, {
        ok: true,
        id: SIDECAR_ID,
        version,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        ...bridge,
      });
    }

    if (req.method === 'POST' && pathname === '/runtime/stop') {
      if (typeof onStopRequest === 'function') {
        setTimeout(() => {
          Promise.resolve(onStopRequest()).catch(() => {});
        }, 10);
      }
      return sendJson(res, 200, { ok: true, id: SIDECAR_ID, stopping: true });
    }

    if (req.method === 'POST' && pathname === '/rpc') {
      if (typeof onRpc !== 'function') {
        return sendJson(res, 501, { ok: false, error: 'RPC dispatcher unavailable', code: 'NOT_IMPLEMENTED' });
      }
      try {
        const body = await readBodyJson(req);
        const method = typeof body?.method === 'string' ? body.method.trim() : '';
        const params = body?.params && typeof body.params === 'object' && !Array.isArray(body.params)
          ? body.params
          : {};
        if (!method) {
          return sendJson(res, 400, { ok: false, error: 'method is required', code: 'INVALID_PARAMS' });
        }
        const result = await onRpc(method, params);
        return sendJson(res, 200, { ok: true, result });
      } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 400;
        return sendJson(res, status, {
          ok: false,
          error: String(err?.message || 'RPC error'),
          code: String(err?.code || 'RPC_ERROR'),
        });
      }
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found', code: 'NOT_FOUND' });
  }

  return {
    id: SIDECAR_ID,
    token,
    get port() {
      return boundPort;
    },
    start(port = 0) {
      return new Promise((resolvePromise, rejectPromise) => {
        server = createServer((req, res) => {
          handleRequest(req, res).catch((err) => {
            if (!res.headersSent) {
              sendJson(res, 500, { ok: false, error: String(err?.message || 'Internal Error'), code: 'INTERNAL_ERROR' });
            }
          });
        });
        server.once('error', rejectPromise);
        server.listen(port, '127.0.0.1', () => {
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : port;
          resolvePromise({ host: '127.0.0.1', port: boundPort, token });
        });
      });
    },
    stop() {
      return new Promise((resolvePromise) => {
        if (!server) return resolvePromise();
        const ref = server;
        server = null;
        ref.close(() => resolvePromise());
        if (typeof ref.closeAllConnections === 'function') ref.closeAllConnections();
      });
    },
  };
}
