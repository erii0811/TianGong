/**
 * 龙骑士（Dragon Rider）被动式 CDP 桥接客户端
 * - 严禁与原版天工（tiangong）共享任何全局符号、Binding 名称或 DOM 标记
 * - Binding: `__dragonRiderHost` | 下行回调: `__dragonRiderReceive` | 实例句柄: `__dragonRiderNative`
 * - 被动轮询 DevToolsActivePort，绝不修改快捷方式或弹出重启窗口
 * - 零第三方依赖（仅使用 Node.js 内置 fetch / globalThis.WebSocket）
 */

import { existsSync, readFileSync } from 'node:fs';
import { PLUGIN_VERSION } from '../core/plugin-meta.mjs';
import { devToolsPortFile } from './paths.mjs';
import { getEmbeddedClientVersion, getSidebarPanelClientSource } from './embedded-clients.mjs';

export const DRAGON_BINDING_NAME = '__dragonRiderHost';
export const DRAGON_RECEIVE_FN = '__dragonRiderReceive';
export const DRAGON_NATIVE_HANDLE = '__dragonRiderNative';
export const DRAGON_BOOT_PENDING = '__dragonRiderBootPending';

const FALLBACK_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined' ? __DRAGON_RIDER_VERSION__ : PLUGIN_VERSION;
const MAX_INCOMING_RPC_BYTES = 512 * 1024;
const MAX_OUTGOING_RPC_BYTES = 8 * 1024 * 1024;
const DEFAULT_POLL_MS = 3000;
const CDP_CALL_TIMEOUT_MS = 8000;
const ALLOWED_LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const HUB_PROBE_EXPRESSION = `(() => {
  try {
    if (location.protocol !== 'https:' && location.protocol !== 'http:') return false;
    if (globalThis.${DRAGON_NATIVE_HANDLE}) return true;
    if (document.querySelector('a[href="/customizations"], [data-testid="plugins-button"], [data-testid="sidebar-navigation-items"]')) return true;
    if (/Antigravity/i.test(navigator.userAgent || '') && /Antigravity/i.test(document.title || '')) return true;
    return false;
  } catch {
    return false;
  }
})()`;

export function serializeForJs(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function readDebugPortFromFile(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const firstLine = raw.split(/\r?\n/)[0].trim();
    const port = Number(firstLine);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return port;
  } catch {
    return null;
  }
}

export function isCandidatePageTarget(target) {
  if (!target || target.type !== 'page') return false;
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  if (!/^wss?:\/\//i.test(wsUrl)) return false;
  try {
    const parsedWs = new URL(wsUrl);
    if (!ALLOWED_LOOPBACK.has(parsedWs.hostname.toLowerCase())) return false;
  } catch {
    return false;
  }
  const pageUrl = String(target.url || '').trim();
  if (!pageUrl) return false;
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (!ALLOWED_LOOPBACK.has(parsed.hostname.toLowerCase())) return false;
  } catch {
    return false;
  }
  return true;
}

class CdpTargetSession {
  constructor({ targetId, wsUrl, onBindingCall, onClose, WebSocketCtor }) {
    this.targetId = targetId;
    this.wsUrl = wsUrl;
    this.onBindingCall = onBindingCall;
    this.onClose = onClose;
    this.WebSocketCtor = WebSocketCtor || globalThis.WebSocket;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.scriptIdentifier = '';
    this.injected = false;
    this.detaching = false;
    this.closed = false;
  }

  open(timeoutMs = CDP_CALL_TIMEOUT_MS) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (typeof this.WebSocketCtor !== 'function') {
        return rejectPromise(new Error('WebSocket unavailable in runtime'));
      }
      const ws = new this.WebSocketCtor(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const openTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        rejectPromise(new Error('CDP WebSocket open timeout'));
      }, timeoutMs);

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(openTimer);
        resolvePromise();
      };
      const onError = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimer);
          rejectPromise(err instanceof Error ? err : new Error('CDP WebSocket error'));
        }
      };
      const onMessage = (event) => {
        this.handleMessage(typeof event?.data === 'string' ? event.data : String(event?.data || ''));
      };
      const onClose = () => {
        clearTimeout(openTimer);
        this.cleanupPending(new Error('CDP session closed'));
        if (!this.closed) {
          this.closed = true;
          if (typeof this.onClose === 'function') this.onClose(this.targetId);
        }
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', onClose);
    });
  }

  handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (Number.isInteger(msg.id) && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || 'CDP error'));
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }
    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === DRAGON_BINDING_NAME) {
      if (typeof this.onBindingCall === 'function') {
        this.onBindingCall(this, String(msg.params.payload || ''));
      }
    }
  }

  send(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) {
        return rejectPromise(new Error('CDP socket not open'));
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(err);
      }
    });
  }

  cleanupPending(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async pushToClient(messageObj) {
    let serialized = serializeForJs(messageObj);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_OUTGOING_RPC_BYTES) {
      serialized = serializeForJs({
        type: 'response',
        id: messageObj?.id || '',
        ok: false,
        code: 'RESPONSE_TOO_LARGE',
        error: 'RPC 响应体积超过上限。',
      });
    }
    await this.send('Runtime.evaluate', {
      expression: `globalThis.${DRAGON_RECEIVE_FN}?.(${serialized})`,
      awaitPromise: false,
    });
  }

  async detach() {
    if (this.closed || this.detaching) return;
    this.detaching = true;
    try {
      if (this.ws && this.ws.readyState === 1) {
        if (this.scriptIdentifier) {
          await this.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.scriptIdentifier }, 1500).catch(() => {});
        }
        if (this.injected) {
          await this.send('Runtime.evaluate', {
            expression: `globalThis.${DRAGON_NATIVE_HANDLE}?.dispose?.()`,
            awaitPromise: false,
          }, 1500).catch(() => {});
        }
        await this.send('Runtime.removeBinding', { name: DRAGON_BINDING_NAME }, 1500).catch(() => {});
      }
    } catch { /* ignore */ }
    this.closed = true;
    this.cleanupPending(new Error('CDP detached'));
    try {
      this.ws?.close();
    } catch { /* ignore */ }
  }
}

export function createCdpBridge({
  pluginRoot = '',
  version = FALLBACK_VERSION,
  onRpc = null,
  pollIntervalMs = DEFAULT_POLL_MS,
  portFileOverride = '',
  fetchImpl = globalThis.fetch,
  WebSocketCtor = globalThis.WebSocket,
} = {}) {
  const sessions = new Map();
  let pollTimer = null;
  let stopped = false;
  let polling = false;
  let inFlight = null;
  let currentPort = null;

  function buildInjectionScript() {
    const clientSource = getSidebarPanelClientSource(pluginRoot);
    if (!clientSource) return '';
    const clientVersion = getEmbeddedClientVersion();
    return [
      `globalThis.${DRAGON_BOOT_PENDING} = ${serializeForJs({ version, clientVersion })};`,
      clientSource,
    ].join('\n');
  }

  async function handleBindingCall(session, rawPayload) {
    if (Buffer.byteLength(rawPayload, 'utf8') > MAX_INCOMING_RPC_BYTES) return;
    let parsed;
    try {
      parsed = JSON.parse(rawPayload);
    } catch {
      return;
    }
    const id = typeof parsed?.id === 'string' && parsed.id.length > 0 && parsed.id.length <= 128 ? parsed.id : '';
    const method = typeof parsed?.method === 'string' ? parsed.method.trim() : '';
    const params = parsed?.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
      ? parsed.params
      : {};
    if (!id || !method) return;

    if (typeof onRpc !== 'function') {
      await session.pushToClient({ type: 'response', id, ok: false, code: 'NO_HANDLER', error: 'RPC 未就绪' }).catch(() => {});
      return;
    }

    try {
      const result = await onRpc(method, params);
      await session.pushToClient({ type: 'response', id, ok: true, result }).catch(() => {});
    } catch (err) {
      await session.pushToClient({
        type: 'response',
        id,
        ok: false,
        code: String(err?.code || 'RPC_ERROR'),
        error: String(err?.message || 'RPC 执行失败'),
      }).catch(() => {});
    }
  }

  async function attachToTarget(target) {
    if (stopped || sessions.has(target.id)) return;
    const injectionScript = buildInjectionScript();
    if (!injectionScript) return;

    const session = new CdpTargetSession({
      targetId: target.id,
      wsUrl: target.webSocketDebuggerUrl,
      onBindingCall: (sess, payload) => {
        handleBindingCall(sess, payload).catch(() => {});
      },
      onClose: (tid) => {
        sessions.delete(tid);
      },
      WebSocketCtor,
    });

    try {
      await session.open();
      if (stopped) { await session.detach(); return; }
      await session.send('Runtime.enable');
      await session.send('Page.enable');
      const probe = await session.send('Runtime.evaluate', {
        expression: HUB_PROBE_EXPRESSION,
        returnByValue: true,
      });
      if (stopped || probe?.result?.value !== true) {
        await session.detach();
        return;
      }
      await session.send('Runtime.addBinding', { name: DRAGON_BINDING_NAME });
      const added = await session.send('Page.addScriptToEvaluateOnNewDocument', {
        source: injectionScript,
      });
      session.scriptIdentifier = String(added?.identifier || '');
      if (stopped) { await session.detach(); return; }
      await session.send('Runtime.evaluate', {
        expression: injectionScript,
        awaitPromise: false,
      });
      session.injected = true;
      if (stopped) { await session.detach(); return; }
      sessions.set(target.id, session);
    } catch {
      await session.detach();
    }
  }

  async function pollOnce() {
    if (stopped || polling) return;
    polling = true;
    try {
      const portFile = portFileOverride || devToolsPortFile();
      const port = readDebugPortFromFile(portFile);
      currentPort = port;
      if (!port || typeof fetchImpl !== 'function') return;

      const resp = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!resp?.ok) return;
      const targets = await resp.json();
      if (!Array.isArray(targets)) return;

      const activeIds = new Set();
      for (const target of targets) {
        if (!isCandidatePageTarget(target)) continue;
        activeIds.add(target.id);
        if (!sessions.has(target.id)) {
          await attachToTarget(target);
        }
      }
      for (const [tid, sess] of sessions) {
        if (!activeIds.has(tid)) {
          sessions.delete(tid);
          await sess.detach();
        }
      }
    } catch {
      // Fail-Open：CDP 尚未就绪或目标暂不可达，静默等待下次轮询
    } finally {
      polling = false;
    }
  }

  function tick() {
    if (stopped || inFlight) return;
    inFlight = pollOnce().catch(() => {}).finally(() => { inFlight = null; });
  }

  return {
    start() {
      if (pollTimer) return;
      stopped = false;
      tick();
      pollTimer = setInterval(tick, Math.max(1000, pollIntervalMs));
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    },

    broadcast(event, payload) {
      for (const sess of sessions.values()) {
        sess.pushToClient({ type: 'event', event, payload }).catch(() => {});
      }
    },

    getStatus() {
      return {
        connected: sessions.size > 0,
        attachedTargets: sessions.size,
        cdpPort: currentPort,
      };
    },

    async stop() {
      stopped = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      const list = [...sessions.values()];
      sessions.clear();
      await Promise.all([inFlight, ...list.map((s) => s.detach())]);
    },
  };
}
