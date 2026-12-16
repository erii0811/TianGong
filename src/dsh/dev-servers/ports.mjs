/**
 * 天工 DSH P4 开发服务器端口探测与 HTTP 就绪探针模块
 * - 零第三方依赖，仅基于 node:net / node:http / node:https
 * - 严格限制 HTTP/HTTPS 探测目标为 loopback 主机（127.0.0.1 / localhost / [::1]），防止 SSRF
 * - 显式禁止跟随重定向，防止本地服务返回 3xx 跳转至外部或内网元数据地址
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {
  findCredentialsWithBidiCuts,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';

export const INVALID_READY_URL_CODE = 'tiangong/dev-server-invalid-url';
export const CANCELLED_ERROR_CODE = 'tiangong/cancelled';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function makePortError(code, message) {
  const err = new Error(redactTextForOutput(String(message || 'Invalid dev server probe target.')));
  err.code = code;
  return err;
}

function makeAbortError(message = 'Operation aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = CANCELLED_ERROR_CODE;
  return err;
}

/**
 * 判断给定主机名是否为允许探测的 loopback 主机（拒绝尾点主机、0.0.0.0 / [::] / 外部域 / 内网 IP）。
 */
export function isLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  if (CONTROL_CHARS_RE.test(rawHost)) return false;
  const trimmed = rawHost.trim();
  if (!trimmed || stripControlAndBidi(trimmed) !== trimmed) return false;
  const host = trimmed.toLowerCase();
  if (host.endsWith('.')) return false;
  if (host === 'localhost' || host === '::1' || host === '[::1]') {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map((part) => Number(part));
  if (octets.some((n, idx) => !Number.isInteger(n) || n < 0 || n > 255 || String(n) !== m[idx + 1])) {
    return false;
  }
  return octets[0] === 127;
}

/**
 * 校验 DNS 解析返回的真实 IP 必须严格落入 127.0.0.0/8 或 ::1，阻断 /etc/hosts 污染或 DNS 重绑定 SSRF。
 */
export function isResolvedLoopbackIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  const ip = rawIp.trim().toLowerCase();
  const family = net.isIP(ip);
  if (family === 4) {
    return Number(ip.split('.', 1)[0]) === 127;
  }
  if (family === 6) {
    return ip === '::1' || ip === '0:0:0:0:0:0:0:1';
  }
  return false;
}

function createLoopbackPinnedLookup(baseLookup = dns.lookup) {
  const resolver = typeof baseLookup === 'function' ? baseLookup : dns.lookup;
  return function loopbackPinnedLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (!isLoopbackHost(hostname)) {
      cb(makePortError(
        INVALID_READY_URL_CODE,
        `SSRF blocked: resolved host "${String(hostname)}" is not a loopback address.`,
      ));
      return;
    }
    const cleanHost = String(hostname).trim().replace(/^\[|\]$/g, '');
    resolver(cleanHost, opts, (err, addressOrList, family) => {
      if (err) {
        cb(err);
        return;
      }
      if (opts && typeof opts === 'object' && opts.all) {
        if (
          !Array.isArray(addressOrList)
          || addressOrList.length === 0
          || !addressOrList.every((item) => isResolvedLoopbackIp(item?.address))
        ) {
          cb(makePortError(
            INVALID_READY_URL_CODE,
            `SSRF blocked: DNS lookup for "${cleanHost}" returned non-loopback address.`,
          ));
          return;
        }
        cb(null, addressOrList);
        return;
      }
      if (!isResolvedLoopbackIp(addressOrList)) {
        cb(makePortError(
          INVALID_READY_URL_CODE,
          `SSRF blocked: DNS lookup for "${cleanHost}" resolved to non-loopback address.`,
        ));
        return;
      }
      cb(null, addressOrList, family);
    });
  };
}

/**
 * 校验并归一化 readyUrl：仅允许无嵌入式凭据的 loopback HTTP/HTTPS URL。
 */
export function assertLoopbackReadyUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw makePortError(INVALID_READY_URL_CODE, 'readyUrl must be a non-empty URL string.');
  }
  if (CONTROL_CHARS_RE.test(rawUrl) || findCredentialsWithBidiCuts(rawUrl).length > 0) {
    throw makePortError(INVALID_READY_URL_CODE, 'readyUrl contains unsafe control characters or embedded credentials.');
  }
  const cleaned = stripControlAndBidi(rawUrl).trim();
  if (cleaned !== rawUrl.trim()) {
    throw makePortError(INVALID_READY_URL_CODE, 'readyUrl must not contain Bidi control characters.');
  }

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw makePortError(INVALID_READY_URL_CODE, `Invalid readyUrl: ${cleaned}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makePortError(INVALID_READY_URL_CODE, 'readyUrl must use http: or https: protocol.');
  }
  if (parsed.username || parsed.password) {
    throw makePortError(INVALID_READY_URL_CODE, 'readyUrl must not contain embedded credentials.');
  }
  // 校验原始 authority 主机名，拒绝八进制/十六进制/整数 IP 与尾点主机等混淆形态
  const rawAuthority = /^https?:\/\/([^/?#]+)/i.exec(cleaned)?.[1] || '';
  const rawHost = rawAuthority.startsWith('[')
    ? rawAuthority.slice(0, rawAuthority.indexOf(']') + 1)
    : rawAuthority.split(':')[0];
  if (!isLoopbackHost(rawHost) || !isLoopbackHost(parsed.hostname)) {
    throw makePortError(
      INVALID_READY_URL_CODE,
      `SSRF blocked: readyUrl host "${parsed.hostname}" is not a loopback address (127.0.0.1 / localhost / [::1]).`,
    );
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw makePortError(INVALID_READY_URL_CODE, `Invalid port in readyUrl: ${parsed.port}`);
    }
  }
  return parsed.toString();
}

/**
 * 校验合法 TCP 端口号（1..65535）。
 */
export function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 通过 TCP 连接检测 loopback 端口是否已处于监听状态（带解析 IP 钉扎）。
 */
export async function isPortOpen(port, { host = '127.0.0.1', timeoutMs = 400, lookup } = {}) {
  const numericPort = typeof port === 'number' ? port : Number(port);
  if (!isValidPort(numericPort)) {
    return false;
  }
  if (!isLoopbackHost(host)) {
    throw makePortError(
      INVALID_READY_URL_CODE,
      `SSRF blocked: port probe host "${String(host)}" must be a loopback address.`,
    );
  }

  const cleanHost = host.trim().replace(/^\[|\]$/g, '');
  const boundedTimeout = Math.max(50, Math.min(10000, Math.trunc(Number(timeoutMs) || 400)));
  const pinnedLookup = createLoopbackPinnedLookup(lookup);

  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({
      port: numericPort,
      host: cleanHost,
      lookup: pinnedLookup,
    });

    const cleanup = () => {
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {
        // ignore socket cleanup error
      }
    };

    const finish = (open) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(open);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    socket.setTimeout(boundedTimeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', (err) => {
      if (err?.code === INVALID_READY_URL_CODE) {
        fail(err);
        return;
      }
      finish(false);
    });
  });
}

/**
 * 探测 loopback HTTP/HTTPS URL 是否就绪（2xx / 3xx 视为就绪，带解析 IP 钉扎、不跟随重定向、读到状态码即销毁响应流）。
 */
export async function probeHttpReady(url, { timeoutMs = 1000, signal, lookup } = {}) {
  const safeUrl = assertLoopbackReadyUrl(url);
  if (signal?.aborted) {
    throw makeAbortError();
  }

  const parsed = new URL(safeUrl);
  const client = parsed.protocol === 'https:' ? https : http;
  const boundedTimeout = Math.max(50, Math.min(15000, Math.trunc(Number(timeoutMs) || 1000)));
  const pinnedLookup = createLoopbackPinnedLookup(lookup);

  return new Promise((resolve, reject) => {
    let settled = false;
    let req;

    const cleanupSignal = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (ready) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(Boolean(ready));
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      try {
        req?.destroy();
      } catch {
        // ignore abort destroy error
      }
      reject(makeAbortError());
    };

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req = client.request(
      parsed,
      {
        method: 'GET',
        timeout: boundedTimeout,
        lookup: pinnedLookup,
        headers: {
          Accept: '*/*',
          Connection: 'close',
        },
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        finish(status >= 200 && status < 400);
        try {
          res.destroy();
        } catch {
          // ignore stream destroy error
        }
      },
    );

    req.on('timeout', () => {
      try {
        req.destroy();
      } catch {
        // ignore timeout destroy error
      }
      finish(false);
    });

    req.on('error', (err) => {
      if (err?.code === INVALID_READY_URL_CODE) {
        fail(err);
        return;
      }
      finish(false);
    });

    req.end();
  });
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      reject(makeAbortError());
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = null;
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    timer.unref?.();
  });
}

/**
 * 轮询等待开发服务器进入就绪态（支持 readyUrl HTTP 探针或端口 TCP 探针，以及进程提前退出与取消信号）。
 */
export async function waitForServerReady({
  port = null,
  readyUrl = null,
  timeoutMs = 15000,
  pollIntervalMs = 120,
  isExited,
  signal,
} = {}) {
  const safeReadyUrl = readyUrl ? assertLoopbackReadyUrl(readyUrl) : null;
  const hasPort = port !== null && port !== undefined && isValidPort(Number(port));
  const numericPort = hasPort ? Number(port) : null;

  if (signal?.aborted) {
    throw makeAbortError();
  }

  if (!safeReadyUrl && !hasPort) {
    return {
      ready: false,
      url: null,
      reason: 'no_probe_target',
    };
  }

  const boundedTimeout = Math.max(50, Math.min(120000, Math.trunc(Number(timeoutMs) || 15000)));
  const interval = Math.max(30, Math.min(1000, Math.trunc(Number(pollIntervalMs) || 120)));
  const deadline = Date.now() + boundedTimeout;

  while (true) {
    if (signal?.aborted) {
      throw makeAbortError();
    }
    if (typeof isExited === 'function' && isExited()) {
      return {
        ready: false,
        url: null,
        reason: 'process_exited',
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ready: false,
        url: null,
        reason: 'timeout',
      };
    }

    if (safeReadyUrl) {
      const ok = await probeHttpReady(safeReadyUrl, {
        timeoutMs: Math.min(1000, remaining),
        signal,
      });
      if (ok) {
        return {
          ready: true,
          url: safeReadyUrl,
          reason: 'http_ready',
        };
      }
    } else if (hasPort) {
      const probeBudget = Math.min(400, remaining);
      const openV4 = await isPortOpen(numericPort, { host: '127.0.0.1', timeoutMs: probeBudget });
      if (signal?.aborted) {
        throw makeAbortError();
      }
      if (openV4) {
        return {
          ready: true,
          url: `http://127.0.0.1:${numericPort}`,
          reason: 'port_open',
        };
      }
      const openV6 = await isPortOpen(numericPort, { host: '::1', timeoutMs: Math.min(250, probeBudget) });
      if (signal?.aborted) {
        throw makeAbortError();
      }
      if (openV6) {
        return {
          ready: true,
          url: `http://[::1]:${numericPort}`,
          reason: 'port_open',
        };
      }
    }

    if (typeof isExited === 'function' && isExited()) {
      return {
        ready: false,
        url: null,
        reason: 'process_exited',
      };
    }

    const sleepMs = Math.min(interval, Math.max(0, deadline - Date.now()));
    if (sleepMs <= 0) {
      return {
        ready: false,
        url: null,
        reason: 'timeout',
      };
    }
    await sleepAbortable(sleepMs, signal);
  }
}
