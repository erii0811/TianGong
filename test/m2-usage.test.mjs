/**
 * 天工 DSH（@erii0811/tiangong-dsh）M2 用量洞察与上下文分析完整测试套件
 * 覆盖 7 大套件：
 * 1. `tiangongUsage` 投影精度对账（1:1 复刻 `@deepseek-ai/dsh-token-meter` 对照、四方守恒、跨午夜、TTFT/decode/toolMs、引用稳定性）
 * 2. 可配置价格表与成本估算（`costEnabled` 默认关闭、4 级模型解析与防误匹配、部分未定价、CNY/USD 预设、格式化边界）
 * 3. 跨会话增量聚合、历史兜底、凭据脱敏与零 `.zstd` 静态/动态守卫
 * 4. 1,000 会话真实文件冷启动性能基准（硬性红线 `< 300ms`，热查询与单文件增量 `< 50ms`，精确总量核验）
 * 5. Usage RPC 分发与 Carrier 安全边界（4 方法、未知方法、`AbortSignal`、`403` 非 loopback 拦截、错误脱敏）
 * 6. Host 总集成（延迟 `ctx.inject(['sessionProjections'], ...)`、Promise handle 早退回收、设置热联动、`dispose()` 零残留）
 * 7. Client M2 全套槽位与端到端交互（真实 `lib/client.js` bundle：`UsageTab`、`SettingsSection`、`RightContextTab`、`TurnTailBar`、`SidebarTrailing`、卸载清零）
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  CLIENT_PLUGIN_NAME,
  DEFAULT_PRICE_TABLE,
  HOST_PLUGIN_NAME,
  LOCALE_NAMESPACE,
  PACKAGE_NAME,
  RPC_CHANNELS,
  SLOTS,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import {
  HEATMAP_DAYS,
  MAX_BY_DAY_ENTRIES,
  MAX_BY_MODEL_ENTRIES,
  MAX_TURNS_TRACKED,
  TIANGONG_USAGE_STATE_SCHEMA,
  TIANGONG_USAGE_VIEW_SCHEMA,
  USAGE_ERROR_CODES,
  USAGE_PROJECTION_KEY,
  USAGE_PROJECTION_VERSION,
  USAGE_RPC_METHODS,
  addBuckets,
  buildRecentDayKeys,
  createZeroBuckets,
  formatLocalDayKey,
  isValidUsageSessionId,
  normalizeModelKey,
  normalizeValidTimestampMs,
  sumTotalTokens,
} from '../src/dsh/usage/types.mjs';
import {
  DEEPSEEK_PRICE_PRESETS,
  estimateBucketsCost,
  estimateByModelCost,
  formatCompactTokens,
  formatCostDisplay,
  formatDurationMs,
  formatExactTokens,
  formatPercent,
  getDeepSeekPricePreset,
  normalizePriceSpec,
  resolveModelPrice,
} from '../src/dsh/usage/pricing.mjs';
import {
  createTiangongUsageProjectionDefinition,
  installTiangongUsageProjection,
  tiangongUsageProjectionDefinition,
} from '../src/dsh/usage/projection.mjs';
import { createUsageAggregator } from '../src/dsh/usage/aggregator.mjs';
import { createUsageRpcHandler, installUsageRpc } from '../src/dsh/rpc/usage-rpc.mjs';
import { callTiangongRpc } from '../src/dsh/rpc/carrier.mjs';
import { createTiangongStoreController, normalizeSettings } from '../src/dsh/config/store.mjs';
import { assertSafeMemoryPath } from '../src/dsh/memory/paths.mjs';
import { MEMORY_ERROR_CODES } from '../src/dsh/memory/types.mjs';
import { apply as applyHostPlugin, installDefaultUsageRuntime } from '../src/dsh/host/index.mjs';
import { TIANGONG_STYLE_ID, TIANGONG_STYLES_CSS } from '../src/dsh/client/styles.js';
import { en as enDict, zh as zhDict } from '../src/dsh/client/i18n.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
}

function makeTestCredentials() {
  return {
    sk: ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    ghp: ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
  };
}

function stripJsComments(source) {
  let out = '';
  let i = 0;
  let state = 'code';
  let quote = '';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line-comment';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block-comment';
        i += 2;
        continue;
      }
      if (ch === '\'' || ch === '"' || ch === '`') {
        state = 'string';
        quote = ch;
      }
      out += ch;
      i += 1;
    } else if (state === 'line-comment') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i += 1;
    } else if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
    } else if (state === 'string') {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        state = 'code';
        quote = '';
      }
      i += 1;
    }
  }
  return out;
}

/**
 * 1:1 复刻自 `@deepseek-ai/dsh-token-meter` 的对照折叠函数：
 * - `assistant/message` 优先取 `data.usage`，否则从 `data.stream` 从后往前取最后一条 `usage` chunk；
 * - `assistant/attempt` 从 `data.stream` 从后往前取最后一条 `usage` chunk；
 * - 同 `(turn, step)` 在未遇 `llm/retry-started` 前命中替换槽（`addReplacing`）；
 * - `llm/retry-started` 在 `(last.turn === turn && last.step === step)` 时关闭替换槽（`last = null`），后续尝试累加。
 */
function referenceTokenUsageFold(events) {
  const toInt = (val) => {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
  };
  const extractUsage = (event) => {
    if (!event || typeof event !== 'object' || !event.data || typeof event.data !== 'object') {
      return null;
    }
    const { type, data } = event;
    let raw = null;
    if (type === 'assistant/message' && data.usage && typeof data.usage === 'object') {
      raw = data.usage;
    } else if ((type === 'assistant/message' || type === 'assistant/attempt') && Array.isArray(data.stream)) {
      for (let i = data.stream.length - 1; i >= 0; i -= 1) {
        const rec = data.stream[i];
        if (rec?.type === 'chunk' && rec?.chunk?.type === 'usage' && rec.chunk.usage && typeof rec.chunk.usage === 'object') {
          raw = rec.chunk.usage;
          break;
        }
      }
    }
    if (!raw) return null;
    return {
      uncachedInputTokens: toInt(raw.inputTokens ?? raw.uncachedInputTokens),
      outputTokens: toInt(raw.outputTokens),
      cacheReadTokens: toInt(raw.cacheReadTokens),
      cacheWriteTokens: toInt(raw.cacheWriteTokens),
    };
  };

  let totals = createZeroBuckets();
  let last = null;
  let openTurn = null;
  let openStep = null;
  let lastTurn = null;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'step/start') {
      if (Number.isInteger(ev.data?.turn) && Number.isInteger(ev.data?.step)) {
        openTurn = ev.data.turn;
        openStep = ev.data.step;
        lastTurn = lastTurn === null ? ev.data.turn : Math.max(lastTurn, ev.data.turn);
      }
      continue;
    }
    if (ev.type === 'llm/retry-started') {
      if (last !== null && last.turn === ev.data?.turn && last.step === ev.data?.step) {
        last = null;
      }
      continue;
    }
    if (ev.type === 'assistant/attempt' || ev.type === 'assistant/message') {
      const turn = Number.isInteger(ev.data?.turn) ? ev.data.turn : (openTurn ?? lastTurn ?? 0);
      const step = Number.isInteger(ev.data?.step) ? ev.data.step : (openStep ?? 0);
      if (ev.type === 'assistant/message' && openTurn === turn && openStep === step) {
        openTurn = null;
        openStep = null;
      }
      const usage = extractUsage(ev);
      if (!usage) continue;
      const prev = last && last.turn === turn && last.step === step ? last.buckets : null;
      totals = {
        uncachedInputTokens: Math.max(0, totals.uncachedInputTokens - (prev?.uncachedInputTokens ?? 0) + usage.uncachedInputTokens),
        outputTokens: Math.max(0, totals.outputTokens - (prev?.outputTokens ?? 0) + usage.outputTokens),
        cacheReadTokens: Math.max(0, totals.cacheReadTokens - (prev?.cacheReadTokens ?? 0) + usage.cacheReadTokens),
        cacheWriteTokens: Math.max(0, totals.cacheWriteTokens - (prev?.cacheWriteTokens ?? 0) + usage.cacheWriteTokens),
      };
      last = { turn, step, buckets: usage };
    }
  }

  return { totals, last };
}

function sumBucketMap(mapObj) {
  let acc = createZeroBuckets();
  for (const entry of Object.values(mapObj || {})) {
    acc = addBuckets(acc, entry);
  }
  return acc;
}

function makeMockRequest({
  host = '127.0.0.1:9863',
  origin = null,
  method = 'POST',
  contentType = 'application/json',
  body = '',
  signal,
} = {}) {
  const headersMap = new Map();
  if (host !== null && host !== undefined) headersMap.set('host', host);
  if (origin !== null && origin !== undefined) headersMap.set('origin', origin);
  if (contentType !== null && contentType !== undefined) headersMap.set('content-type', contentType);
  return {
    method,
    signal,
    headers: {
      get(headerName) {
        return headersMap.get(String(headerName).toLowerCase()) ?? null;
      },
    },
    async json() {
      return JSON.parse(body);
    },
  };
}

function makeRpcEnvelope(endpoint, method, payload, rpcId = 'rpc-m2-1') {
  return JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: {
      method,
      payload,
    },
  });
}

function createMockHostContext({ withEffect = true, services = {} } = {}) {
  const routes = new Map();
  const effectDisposers = [];
  const effectRunners = [];
  const warnings = [];
  const serviceMap = new Map(Object.entries(services));
  const pendingInjectCallbacks = [];

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          if (routes.get(route.path) === route) {
            routes.delete(route.path);
          }
        };
      },
    },
  };
  serviceMap.set('connection', connection);

  const ctx = {
    connection,
    routes,
    warnings,
    effectRunners,
    serviceMap,
    get(key) {
      return serviceMap.get(key);
    },
    logger() {
      return {
        warn(msg) {
          warnings.push(String(msg));
        },
        info() {},
        debug() {},
      };
    },
    triggerInject(depKey, svc) {
      serviceMap.set(depKey, svc);
      const remaining = [];
      for (const item of pendingInjectCallbacks) {
        if (item.deps.includes(depKey) && !item.triggered) {
          item.triggered = true;
          item.resolveNow();
        } else if (!item.triggered) {
          remaining.push(item);
        }
      }
      pendingInjectCallbacks.length = 0;
      pendingInjectCallbacks.push(...remaining);
    },
  };

  if (services.__useDelayedInject) {
    delete services.__useDelayedInject;
    serviceMap.delete('__useDelayedInject');
    ctx.inject = (deps, cb) => {
      let stopped = false;
      let innerCleanup = null;
      const depCtx = {
        get(key) {
          return serviceMap.get(key);
        },
        effect(fn) {
          const stop = fn();
          return typeof stop === 'function' ? stop : () => {};
        },
      };
      const entry = {
        deps,
        triggered: false,
        resolveNow() {
          if (stopped) return;
          innerCleanup = cb(depCtx);
        },
      };
      if (deps.every((d) => serviceMap.has(d))) {
        entry.triggered = true;
        innerCleanup = cb(depCtx);
      } else {
        pendingInjectCallbacks.push(entry);
      }
      return {
        dispose() {
          if (stopped) return;
          stopped = true;
          if (typeof innerCleanup === 'function') innerCleanup();
          else if (typeof innerCleanup?.dispose === 'function') innerCleanup.dispose();
        },
      };
    };
  }

  if (withEffect) {
    ctx.effect = (fn) => {
      effectRunners.push(fn);
      const cleanup = fn();
      if (typeof cleanup === 'function') {
        effectDisposers.push(cleanup);
      }
      return () => {
        if (typeof cleanup === 'function') {
          const idx = effectDisposers.indexOf(cleanup);
          if (idx >= 0) effectDisposers.splice(idx, 1);
          cleanup();
        }
      };
    };
    ctx.dispose = async () => {
      const results = [];
      while (effectDisposers.length > 0) {
        const fn = effectDisposers.pop();
        results.push(Promise.resolve(fn()));
      }
      await Promise.all(results);
    };
  }

  return ctx;
}

function createMockDocument() {
  const elementsById = new Map();
  const headChildren = [];

  const createStyleElement = (tag) => {
    const attrs = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      textContent: '',
      removeCount: 0,
      setAttribute(k, v) {
        attrs.set(String(k), String(v));
      },
      hasAttribute(k) {
        return attrs.has(String(k));
      },
      getAttribute(k) {
        return attrs.get(String(k)) ?? null;
      },
      remove() {
        el.removeCount += 1;
        if (el.id && elementsById.get(el.id) === el) {
          elementsById.delete(el.id);
        }
        const idx = headChildren.indexOf(el);
        if (idx >= 0) headChildren.splice(idx, 1);
      },
    };
    return el;
  };

  return {
    elementsById,
    headChildren,
    document: {
      head: {
        appendChild(el) {
          headChildren.push(el);
          if (el.id) elementsById.set(el.id, el);
          return el;
        },
      },
      createElement(tag) {
        return createStyleElement(tag);
      },
      getElementById(id) {
        return elementsById.get(id) ?? null;
      },
    },
  };
}

function createMockReactHarness() {
  const Fragment = Symbol.for('react.fragment');
  let activeRecord = null;

  class Component {
    constructor(props) {
      this.props = props;
      this.state = {};
    }

    setState(partial) {
      const next = typeof partial === 'function' ? partial(this.state, this.props) : partial;
      this.state = { ...this.state, ...next };
      this.__rerender?.();
    }
  }
  Component.prototype.isReactComponent = {};

  function normalizeChildren(rawChildren) {
    const out = [];
    for (const item of rawChildren) {
      if (Array.isArray(item)) {
        out.push(...normalizeChildren(item));
      } else if (item !== null && item !== undefined && typeof item !== 'boolean') {
        out.push(item);
      }
    }
    return out;
  }

  function createElement(type, props, ...children) {
    const normalized = normalizeChildren(children);
    const mergedProps = props ? { ...props } : {};
    if (normalized.length === 1) {
      mergedProps.children = normalized[0];
    } else if (normalized.length > 1) {
      mergedProps.children = normalized;
    }
    return { $$typeof: 'mock-element', type, props: mergedProps };
  }

  function nextHookSlot() {
    if (!activeRecord) {
      throw new Error('Mock React hook called outside render');
    }
    const idx = activeRecord.hookIndex++;
    if (idx >= activeRecord.hooks.length) {
      activeRecord.hooks.push({});
    }
    return activeRecord.hooks[idx];
  }

  function useState(initial) {
    const slot = nextHookSlot();
    const record = activeRecord;
    if (!slot.initialized) {
      slot.initialized = true;
      slot.value = typeof initial === 'function' ? initial() : initial;
    }
    const setState = (updater) => {
      const nextVal = typeof updater === 'function' ? updater(slot.value) : updater;
      if (!Object.is(nextVal, slot.value)) {
        slot.value = nextVal;
        record.rerender?.();
      }
    };
    return [slot.value, setState];
  }

  function useRef(initial) {
    const slot = nextHookSlot();
    if (!slot.initialized) {
      slot.initialized = true;
      slot.ref = { current: initial };
    }
    return slot.ref;
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return prev.some((val, i) => !Object.is(val, next[i]));
  }

  function useEffect(effect, deps) {
    const slot = nextHookSlot();
    const record = activeRecord;
    if (!slot.initialized || depsChanged(slot.deps, deps)) {
      slot.deps = deps ? [...deps] : undefined;
      slot.initialized = true;
      record.pendingEffects.push(() => {
        if (typeof slot.cleanup === 'function') {
          slot.cleanup();
          slot.cleanup = undefined;
        }
        const cleanup = effect();
        if (typeof cleanup === 'function') {
          slot.cleanup = cleanup;
        }
      });
    }
  }

  function useSyncExternalStore(subscribe, getSnapshot) {
    const slot = nextHookSlot();
    const record = activeRecord;
    if (!slot.initialized || slot.subscribe !== subscribe) {
      if (typeof slot.unsubscribe === 'function') {
        slot.unsubscribe();
      }
      slot.initialized = true;
      slot.subscribe = subscribe;
      slot.unsubscribe = subscribe(() => {
        record.rerender?.();
      });
    }
    return getSnapshot();
  }

  const React = {
    Fragment,
    Component,
    createElement,
    useState,
    useRef,
    useEffect,
    useSyncExternalStore,
  };

  function collectText(node) {
    if (node === null || node === undefined) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(collectText).join('');
    return collectText(node.children);
  }

  function findAll(predicate, node, acc = []) {
    if (!node || typeof node === 'string') return acc;
    if (Array.isArray(node)) {
      for (const item of node) findAll(predicate, item, acc);
      return acc;
    }
    if (predicate(node)) acc.push(node);
    findAll(predicate, node.children, acc);
    return acc;
  }

  function cleanupRecord(record) {
    for (const slot of record.hooks) {
      if (typeof slot.cleanup === 'function') {
        slot.cleanup();
        slot.cleanup = undefined;
      }
      if (typeof slot.unsubscribe === 'function') {
        slot.unsubscribe();
        slot.unsubscribe = undefined;
      }
    }
  }

  function mount(renderFn) {
    const records = new Map();
    const classInstances = new Map();
    let tree = null;
    let unmounted = false;

    const rerender = () => {
      if (unmounted) return;
      const pendingEffects = [];
      const visitedFnPaths = new Set();
      const visitedClassPaths = new Set();

      const renderNode = (node, path) => {
        if (node === null || node === undefined || typeof node === 'boolean') return null;
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) {
          return node.map((child, idx) => renderNode(child, `${path}[${idx}]`)).filter((c) => c !== null);
        }
        if (node.type === Fragment) {
          return renderNode(node.props?.children ?? null, `${path}.f`);
        }
        if (typeof node.type === 'function') {
          if (node.type.prototype?.isReactComponent) {
            visitedClassPaths.add(path);
            let instance = classInstances.get(path);
            if (!instance) {
              instance = new node.type(node.props);
              classInstances.set(path, instance);
            } else {
              instance.props = node.props;
            }
            instance.__rerender = rerender;
            try {
              return renderNode(instance.render(), `${path}.c`);
            } catch (err) {
              if (typeof node.type.getDerivedStateFromError === 'function') {
                instance.state = {
                  ...instance.state,
                  ...node.type.getDerivedStateFromError(err),
                };
                return renderNode(instance.render(), `${path}.c`);
              }
              throw err;
            }
          }

          visitedFnPaths.add(path);
          let record = records.get(path);
          if (!record || record.componentType !== node.type) {
            if (record) {
              cleanupRecord(record);
            }
            record = {
              componentType: node.type,
              hooks: [],
              hookIndex: 0,
              pendingEffects: [],
              rerender,
            };
            records.set(path, record);
          }
          record.hookIndex = 0;
          record.pendingEffects = [];
          record.rerender = rerender;
          const prevRecord = activeRecord;
          activeRecord = record;
          let rendered;
          try {
            rendered = node.type(node.props);
          } finally {
            activeRecord = prevRecord;
          }
          pendingEffects.push(...record.pendingEffects);
          return renderNode(rendered, `${path}.fn`);
        }

        const childTree = renderNode(node.props?.children ?? null, `${path}.k`);
        return {
          type: node.type,
          props: node.props,
          children: childTree === null ? [] : Array.isArray(childTree) ? childTree : [childTree],
        };
      };

      tree = renderNode(renderFn(), 'root');

      for (const [path, record] of [...records.entries()]) {
        if (!visitedFnPaths.has(path)) {
          cleanupRecord(record);
          records.delete(path);
        }
      }
      for (const path of [...classInstances.keys()]) {
        if (!visitedClassPaths.has(path)) {
          classInstances.delete(path);
        }
      }

      for (const runEffect of pendingEffects) {
        runEffect();
      }
      return tree;
    };

    const unmount = () => {
      if (unmounted) return;
      unmounted = true;
      for (const record of records.values()) {
        cleanupRecord(record);
      }
      records.clear();
      classInstances.clear();
    };

    rerender();
    return {
      getTree: () => tree,
      getText: (node = tree) => collectText(node),
      findAll: (predicate, root = tree) => findAll(predicate, root, []),
      rerender,
      unmount,
    };
  }

  return { React, mount, collectText, findAll };
}

function loadClientBundleInVm({ mockReact, mockDocument }) {
  const clientCode = readFileSync(resolve(REPO_ROOT, 'lib/client.js'), 'utf8');
  const registeredModules = [];
  const requiredIds = [];

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          registeredModules.push(spec);
        },
      },
    },
    document: mockDocument,
    AbortController,
    performance,
    Date,
    Error,
    TypeError,
    Set,
    Map,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    URL,
    URLSearchParams,
    structuredClone,
    setTimeout(fn, delayMs, ...args) {
      const handle = setTimeout(fn, delayMs, ...args);
      if (typeof handle?.unref === 'function') handle.unref();
      return handle;
    },
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;

  const script = new vm.Script(clientCode, { filename: 'lib/client.js' });
  const context = vm.createContext(sandbox);
  script.runInContext(context);

  assert.equal(registeredModules.length, 1);
  const spec = registeredModules[0];
  const exportsObj = spec.factory((id) => {
    requiredIds.push(id);
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected external require from lib/client.js: ${id}`);
  });

  return { spec, exportsObj, requiredIds };
}

function createMockClientContext({ rpcHandler } = {}) {
  const registeredSlots = new Map();
  const sidebarRightTabsList = [];
  const effectCleanups = [];
  const fiberDisposals = [];
  const localeNamespaces = new Map();
  const localeListeners = new Set();
  const rpcCalls = [];
  const selectPanelCalls = [];
  const openedSessions = [];

  let activeLocale = 'zh';
  let revision = 0;

  const connection = {
    rpc: {
      async call(carrierPath, endpoint, payload, signal) {
        rpcCalls.push({ carrierPath, endpoint, payload, signal });
        if (typeof rpcHandler === 'function') {
          return rpcHandler(carrierPath, endpoint, payload, signal);
        }
        return { ok: true, value: {} };
      },
    },
  };

  const layout = {
    selectPanel(panelKey) {
      selectPanelCalls.push(panelKey);
    },
  };

  const sessions = {
    open(sessionId) {
      openedSessions.push(sessionId);
    },
  };

  const sidebarRightTabs = {
    register(meta) {
      sidebarRightTabsList.push(meta);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const idx = sidebarRightTabsList.indexOf(meta);
        if (idx >= 0) sidebarRightTabsList.splice(idx, 1);
      };
    },
  };

  const slots = {
    inject(_slotName, factory) {
      const cleanup = factory();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (typeof cleanup === 'function') cleanup();
      };
    },
    register(meta, component) {
      const list = registeredSlots.get(meta.name) ?? [];
      const entry = { meta, component };
      list.push(entry);
      registeredSlots.set(meta.name, list);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const curr = registeredSlots.get(meta.name) ?? [];
        const idx = curr.indexOf(entry);
        if (idx >= 0) curr.splice(idx, 1);
        if (curr.length === 0) registeredSlots.delete(meta.name);
      };
    },
  };

  const locale = {
    register(ns, dicts) {
      localeNamespaces.set(ns, dicts);
      return () => localeNamespaces.delete(ns);
    },
    bind(ns) {
      return (key) => localeNamespaces.get(ns)?.[activeLocale]?.[key] ?? key;
    },
    getLocale() {
      return { active: activeLocale, revision };
    },
  };

  const serviceMap = new Map([
    ['slots', slots],
    ['connection', connection],
    ['locale', locale],
    ['layout', layout],
    ['sessions', sessions],
    ['sidebarRightTabs', sidebarRightTabs],
  ]);

  const ctx = {
    slots,
    connection,
    locale,
    registeredSlots,
    sidebarRightTabsList,
    localeNamespaces,
    localeListeners,
    rpcCalls,
    selectPanelCalls,
    openedSessions,
    get(key) {
      return serviceMap.get(key);
    },
    inject(_deps, cb) {
      const pageCtx = {
        slots,
        connection,
        locale,
        layout,
        sessions,
        sidebarRightTabs,
        get(key) {
          return serviceMap.get(key);
        },
      };
      const disposer = cb(pageCtx);
      const fiber = {
        dispose() {
          if (typeof disposer === 'function') disposer();
        },
      };
      fiberDisposals.push(() => fiber.dispose());
      return fiber;
    },
    on(eventName, listener) {
      if (eventName === 'locale/change') {
        localeListeners.add(listener);
        return () => localeListeners.delete(listener);
      }
      return () => {};
    },
    off(eventName, listener) {
      if (eventName === 'locale/change') {
        localeListeners.delete(listener);
      }
    },
    emitLocaleChange(nextLocale) {
      activeLocale = nextLocale;
      revision += 1;
      for (const listener of [...localeListeners]) {
        listener();
      }
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') {
        effectCleanups.push(cleanup);
      }
      return () => {
        if (typeof cleanup === 'function') {
          const idx = effectCleanups.indexOf(cleanup);
          if (idx >= 0) effectCleanups.splice(idx, 1);
          cleanup();
        }
      };
    },
    dispose() {
      while (effectCleanups.length > 0) {
        effectCleanups.pop()();
      }
      while (fiberDisposals.length > 0) {
        fiberDisposals.pop()();
      }
    },
  };

  return ctx;
}

async function flushAsync(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// 套件 1：投影精度对账（与 DSH 内置 tokenUsage 严格逐字段对比）
// ---------------------------------------------------------------------------
describe('Suite 1: tiangongUsage Projection Reconciliation & Invariants', () => {
  it('reconciles 1:1 with referenceTokenUsageFold across retries, replacement, model switch, cross-midnight & preserves reference identity', () => {
    const def = createTiangongUsageProjectionDefinition();
    assert.equal(def.key, USAGE_PROJECTION_KEY);
    assert.equal(def.stateVersion, USAGE_PROJECTION_VERSION);
    assert.equal(def.wire.summary, false);
    assert.equal(tiangongUsageProjectionDefinition.key, 'tiangongUsage');

    // 使用本地时区时间戳，确保跨午夜测试在任意 CI 时区下均 100% 确定跨日
    const tDay1 = (hh, mm, ss, ms = 0) => new Date(2026, 11, 10, hh, mm, ss, ms).getTime();
    const tDay2 = (hh, mm, ss, ms = 0) => new Date(2026, 11, 11, hh, mm, ss, ms).getTime();
    const day1Key = formatLocalDayKey(tDay1(10, 0, 0));
    const day2Key = formatLocalDayKey(tDay2(0, 0, 10));
    assert.notEqual(day1Key, day2Key);

    const events = [
      // Turn 0, Step 0: deepseek-chat，attempt -> attempt(替换) -> message(替换) + tool/call -> tool/result
      {
        type: 'request/header',
        time: tDay1(23, 50, 0),
        data: { header: { config: { model: 'deepseek-chat', provider: 'deepseek' } } },
      },
      // 干扰：完全相同的 request/header 不得产生新 state 引用
      {
        type: 'request/header',
        time: tDay1(23, 50, 0, 50),
        data: { header: { config: { model: 'deepseek-chat', provider: 'deepseek' } } },
      },
      // 无关干扰事件
      {
        type: 'user/message',
        time: tDay1(23, 50, 1),
        data: { turn: 0, text: 'hello' },
      },
      {
        type: 'step/start',
        time: tDay1(23, 50, 2, 0),
        data: { turn: 0, step: 0 },
      },
      {
        type: 'assistant/attempt',
        time: tDay1(23, 50, 2, 400),
        data: {
          turn: 0,
          step: 0,
          stream: [
            { type: 'chunk', time: tDay1(23, 50, 2, 250), chunk: { type: 'text-delta', delta: 'Hi' } },
            {
              type: 'chunk',
              time: tDay1(23, 50, 2, 390),
              chunk: {
                type: 'usage',
                usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 400, cacheWriteTokens: 50 },
              },
            },
          ],
        },
      },
      // 干扰：同 attempt 重复相同 usage 且 firstTokenTime 已记录 -> 引用必须完全不变
      {
        type: 'assistant/attempt',
        time: tDay1(23, 50, 2, 400),
        data: {
          turn: 0,
          step: 0,
          stream: [
            { type: 'chunk', time: tDay1(23, 50, 2, 250), chunk: { type: 'text-delta', delta: 'Hi' } },
            {
              type: 'chunk',
              time: tDay1(23, 50, 2, 390),
              chunk: {
                type: 'usage',
                usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 400, cacheWriteTokens: 50 },
              },
            },
          ],
        },
      },
      // 同 (0, 0) 的最终 assistant/message（data.usage 优先于 stream chunk）替换上面 attempt
      {
        type: 'assistant/message',
        time: tDay1(23, 50, 3, 250),
        data: {
          turn: 0,
          step: 0,
          usage: { inputTokens: 100, outputTokens: 80, cacheReadTokens: 400, cacheWriteTokens: 50 },
          stream: [
            {
              type: 'chunk',
              chunk: {
                type: 'usage',
                usage: { inputTokens: 999, outputTokens: 999, cacheReadTokens: 999, cacheWriteTokens: 999 },
              },
            },
          ],
        },
      },
      {
        type: 'tool/call',
        time: tDay1(23, 50, 3, 300),
        data: { turn: 0, callId: 'call-1', name: 'read_file' },
      },
      // 干扰：未知 callId 的 tool/result 必须严格返回原引用
      {
        type: 'tool/result',
        time: tDay1(23, 50, 3, 400),
        data: { turn: 0, callId: 'call-nonexistent' },
      },
      {
        type: 'tool/result',
        time: tDay1(23, 50, 3, 750),
        data: { turn: 0, callId: 'call-1' },
      },
      // Turn 0, Step 1: 发生 llm/retry-started（关闭替换槽后二次尝试累加，且二次 attempt -> message 再替换）
      {
        type: 'step/start',
        time: tDay1(23, 51, 0, 0),
        data: { turn: 0, step: 1 },
      },
      {
        type: 'assistant/attempt',
        time: tDay1(23, 51, 0, 500),
        data: {
          turn: 0,
          step: 1,
          stream: [
            {
              type: 'chunk',
              time: tDay1(23, 51, 0, 480),
              chunk: {
                type: 'usage',
                usage: { inputTokens: 60, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 0 },
              },
            },
          ],
        },
      },
      // 不匹配 (0, 1) 的 retry-started 应无副作用
      {
        type: 'llm/retry-started',
        time: tDay1(23, 51, 0, 550),
        data: { turn: 0, step: 99 },
      },
      // 匹配 (0, 1) 的 retry-started 关闭替换槽并 retries += 1
      {
        type: 'llm/retry-started',
        time: tDay1(23, 51, 0, 600),
        data: { turn: 0, step: 1 },
      },
      // 二次尝试 attempt（应累加而非替换第一次失败尝试）
      {
        type: 'assistant/attempt',
        time: tDay1(23, 51, 1, 200),
        data: {
          turn: 0,
          step: 1,
          stream: [
            { type: 'chunk', time: tDay1(23, 51, 0, 900), chunk: { type: 'reasoning-delta', delta: 'think' } },
            {
              type: 'chunk',
              time: tDay1(23, 51, 1, 190),
              chunk: {
                type: 'usage',
                usage: { inputTokens: 65, outputTokens: 15, cacheReadTokens: 310, cacheWriteTokens: 10 },
              },
            },
          ],
        },
      },
      // 二次尝试的 assistant/message（应替换二次 attempt，同时保留第一次失败尝试！）
      {
        type: 'assistant/message',
        time: tDay1(23, 51, 2, 0),
        data: {
          turn: 0,
          step: 1,
          stream: [
            {
              type: 'chunk',
              chunk: {
                type: 'usage',
                usage: { inputTokens: 65, outputTokens: 45, cacheReadTokens: 310, cacheWriteTokens: 10 },
              },
            },
          ],
        },
      },
      {
        type: 'turn/end',
        time: tDay1(23, 51, 2, 50),
        data: { turn: 0 },
      },
      // 切换模型至 deepseek-reasoner，并构造跨越午夜的 Turn 1（attempt 在 Day1 23:59:55，message 在 Day2 00:00:05）
      {
        type: 'model/selection',
        time: tDay1(23, 59, 40),
        data: { model: 'deepseek-reasoner', provider: 'deepseek' },
      },
      {
        type: 'request/header',
        time: tDay1(23, 59, 45),
        data: { header: { config: { model: 'deepseek-reasoner', provider: 'deepseek' } } },
      },
      {
        type: 'step/start',
        time: tDay1(23, 59, 50, 0),
        data: { turn: 1, step: 0 },
      },
      {
        type: 'assistant/attempt',
        time: tDay1(23, 59, 55, 0),
        data: {
          turn: 1,
          step: 0,
          stream: [
            { type: 'chunk', time: tDay1(23, 59, 51, 500), chunk: { type: 'text-delta', delta: 'ok' } },
            {
              type: 'chunk',
              time: tDay1(23, 59, 54, 900),
              chunk: {
                type: 'usage',
                usage: { uncachedInputTokens: 200, outputTokens: 30, cacheReadTokens: 1000, cacheWriteTokens: 0 },
              },
            },
          ],
        },
      },
      // 跨午夜完成同 (1, 0)：必须把 Day1 的旧桶从 byDay[day1Key] 扣除并加到 byDay[day2Key]
      {
        type: 'assistant/message',
        time: tDay2(0, 0, 5, 0),
        data: {
          turn: 1,
          step: 0,
          usage: { inputTokens: 200, outputTokens: 120, cacheReadTokens: 1000, cacheWriteTokens: 20 },
        },
      },
      // Day2 上另一轮同 model (Turn 2)
      {
        type: 'step/start',
        time: tDay2(0, 1, 0, 0),
        data: { turn: 2, step: 0 },
      },
      {
        type: 'assistant/message',
        time: tDay2(0, 1, 1, 0),
        data: {
          turn: 2,
          step: 0,
          model: 'deepseek-flash',
          usage: { inputTokens: 50, outputTokens: 25, cacheReadTokens: 150, cacheWriteTokens: 0 },
        },
      },
    ];

    let state = def.init({ createdAt: tDay1(23, 49, 0) }, 0);
    let noopIdenticalCount = 0;

    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const prevState = state;
      const prevView = def.wire.view(prevState);
      state = def.apply(prevState, ev);
      const nextView = def.wire.view(state);

      if (
        ev.type === 'user/message'
        || (ev.type === 'request/header' && i === 1)
        || (ev.type === 'assistant/attempt' && i === 5)
        || (ev.type === 'tool/result' && ev.data.callId === 'call-nonexistent')
        || (ev.type === 'llm/retry-started' && ev.data.step === 99)
      ) {
        assert.equal(Object.is(state, prevState), true, `No-op event #${i} (${ev.type}) must return exact same state ref`);
        assert.equal(Object.is(nextView, prevView), true, `No-op event #${i} must keep wire.view ref identical`);
        noopIdenticalCount += 1;
      }

      // 任意非变更事件下 wire.view 对同一 state 必须幂等返回缓存引用
      assert.equal(Object.is(def.wire.view(state), nextView), true);
    }
    assert.equal(noopIdenticalCount, 5);

    // 1. 与 referenceTokenUsageFold 4 桶 100% 严格相等
    const refFold = referenceTokenUsageFold(events);
    // 手算核验：
    // Turn0 Step0: { in: 100, out: 80, read: 400, write: 50 }
    // Turn0 Step1 retry1: { in: 60, out: 10, read: 300, write: 0 } + retry2: { in: 65, out: 45, read: 310, write: 10 }
    // Turn1 Step0: { in: 200, out: 120, read: 1000, write: 20 } (跨午夜替换掉 {200,30,1000,0})
    // Turn2 Step0: { in: 50, out: 25, read: 150, write: 0 }
    // 合计: in = 475, out = 280, read = 2160, write = 80
    assert.deepEqual(refFold.totals, {
      uncachedInputTokens: 475,
      outputTokens: 280,
      cacheReadTokens: 2160,
      cacheWriteTokens: 80,
    });
    assert.deepEqual(state.totals, refFold.totals);

    // 2. 四方严格守恒：sum(turns) === sum(byDay) === sum(byModel) === totals
    const view = def.wire.view(state);
    assert.deepEqual(sumBucketMap(view.turns), view.totals);
    assert.deepEqual(sumBucketMap(view.byDay), view.totals);
    assert.deepEqual(sumBucketMap(view.byModel), view.totals);

    // 验证跨午夜扣除：Turn1 的桶不能残留在 Day1，必须全额在 Day2
    assert.deepEqual(
      {
        uncachedInputTokens: view.byDay[day1Key].uncachedInputTokens,
        outputTokens: view.byDay[day1Key].outputTokens,
        cacheReadTokens: view.byDay[day1Key].cacheReadTokens,
        cacheWriteTokens: view.byDay[day1Key].cacheWriteTokens,
      },
      {
        uncachedInputTokens: 225,
        outputTokens: 135,
        cacheReadTokens: 1010,
        cacheWriteTokens: 60,
      },
    );
    assert.deepEqual(
      {
        uncachedInputTokens: view.byDay[day2Key].uncachedInputTokens,
        outputTokens: view.byDay[day2Key].outputTokens,
        cacheReadTokens: view.byDay[day2Key].cacheReadTokens,
        cacheWriteTokens: view.byDay[day2Key].cacheWriteTokens,
      },
      {
        uncachedInputTokens: 250,
        outputTokens: 145,
        cacheReadTokens: 1150,
        cacheWriteTokens: 20,
      },
    );

    // 3. 验证 retries / llmMs / toolMs / ttftMs / ttftSteps / decodeMs / decodeTokens
    const turn0 = view.turns['0'];
    assert.equal(turn0.retries, 1);
    assert.equal(turn0.steps, 2);
    // Step 0 llmMs = 1250ms, Step 1 llmMs = 2000ms => 3250ms
    assert.equal(turn0.llmMs, 3250);
    // tool call-1: 300ms -> 750ms => 450ms
    assert.equal(turn0.toolMs, 450);
    // Step 0 TTFT = 250ms (decodeMs = 1000, decodeTokens = 80)
    // Step 1 TTFT = 900ms (decodeMs = 1100, decodeTokens = 45)
    assert.equal(turn0.ttftMs, 1150);
    assert.equal(turn0.ttftSteps, 2);
    assert.equal(turn0.decodeMs, 2100);
    assert.equal(turn0.decodeTokens, 125);

    const turn1 = view.turns['1'];
    assert.equal(turn1.model, 'deepseek-reasoner');
    assert.equal(turn1.steps, 1);
    assert.equal(turn1.llmMs, 15000);
    assert.equal(turn1.ttftMs, 1500);
    assert.equal(turn1.ttftSteps, 1);
    assert.equal(turn1.decodeMs, 13500);
    assert.equal(turn1.decodeTokens, 120);

    const turn2 = view.turns['2'];
    assert.equal(turn2.model, 'deepseek-flash');
    assert.equal(turn2.ttftSteps, 0);
    assert.equal(turn2.decodeTokens, 0);
    assert.equal(view.byModel['deepseek-flash'].outputTokens, 25);

    // 4. Schema 校验
    const parsedState = TIANGONG_USAGE_STATE_SCHEMA.safeParse(state);
    assert.equal(parsedState.success, true, parsedState.error?.message);
    const parsedView = TIANGONG_USAGE_VIEW_SCHEMA.safeParse(view);
    assert.equal(parsedView.success, true, parsedView.error?.message);
  });

  it('caps tracked turns at MAX_TURNS_TRACKED without breaking totals/byDay/byModel conservation', () => {
    const def = createTiangongUsageProjectionDefinition();
    const baseMs = new Date(2026, 11, 14, 10, 0, 0).getTime();
    let state = def.init({ createdAt: baseMs }, 0);
    const totalTurns = MAX_TURNS_TRACKED + 25;

    for (let t = 0; t < totalTurns; t += 1) {
      state = def.apply(state, {
        type: 'assistant/message',
        time: baseMs + t * 1000,
        data: {
          turn: t,
          step: 0,
          model: 'deepseek-chat',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 0 },
        },
      });
    }

    assert.equal(Object.keys(state.turns).length, MAX_TURNS_TRACKED);
    assert.equal(Object.hasOwn(state.turns, '0'), false);
    assert.equal(Object.hasOwn(state.turns, String(totalTurns - 1)), true);
    assert.deepEqual(state.totals, {
      uncachedInputTokens: totalTurns * 10,
      outputTokens: totalTurns * 5,
      cacheReadTokens: totalTurns * 20,
      cacheWriteTokens: 0,
    });
    assert.deepEqual(sumBucketMap(state.byDay), state.totals);
    assert.deepEqual(sumBucketMap(state.byModel), state.totals);
  });

  it('guards Object.prototype model keys & schema bounds (C3, M7, M8) and handles missing-step/provider/ttft edge cases (m1, m2, m3)', () => {
    const def = createTiangongUsageProjectionDefinition();
    const baseMs = 1_700_000_000_000;

    // C3: Object.prototype 模型名与原型污染键防护
    let protoState = def.init({ createdAt: baseMs }, 0);
    const modelNames = ['toString', 'valueOf', '__proto__', 'constructor'];
    for (let i = 0; i < modelNames.length; i += 1) {
      const m = modelNames[i];
      protoState = def.apply(protoState, {
        type: 'step/start',
        time: baseMs + i * 2000,
        data: { turn: i, step: 0, model: m, provider: 'test' },
      });
      protoState = def.apply(protoState, {
        type: 'assistant/attempt',
        time: baseMs + i * 2000 + 200,
        data: {
          turn: i,
          step: 0,
          model: m,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      });
      protoState = def.apply(protoState, {
        type: 'assistant/message',
        time: baseMs + i * 2000 + 500,
        data: {
          turn: i,
          step: 0,
          model: m,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      });
      protoState = def.apply(protoState, {
        type: 'tool/call',
        time: baseMs + i * 2000 + 600,
        data: { turn: i, callId: `c-${i}` },
      });
      protoState = def.apply(protoState, {
        type: 'tool/result',
        time: baseMs + i * 2000 + 750,
        data: { turn: i, callId: `c-${i}`, model: m },
      });
    }
    assert.equal(Object.hasOwn(protoState.byModel, 'toString'), true);
    assert.equal(Object.hasOwn(protoState.byModel, 'valueOf'), true);
    assert.equal(Object.hasOwn(protoState.byModel, '__proto__'), false);
    assert.equal(Object.hasOwn(protoState.byModel, 'constructor'), false);
    assert.deepEqual(sumBucketMap(protoState.byModel), protoState.totals);
    assert.equal(Number.isNaN(protoState.byModel.toString.uncachedInputTokens), false);
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(protoState).success, true);

    assert.equal(normalizeModelKey(' __proto__ '), 'unknown');
    assert.equal(normalizeModelKey('constructor'), 'unknown');
    const badLastState = {
      ...protoState,
      last: {
        turn: 0,
        step: 0,
        buckets: createZeroBuckets(),
        dayKey: formatLocalDayKey(baseMs),
        modelKey: 'constructor',
      },
    };
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(badLastState).success, false);
    const badCurModelState = {
      ...protoState,
      currentModel: { provider: 'x', model: '__proto__' },
    };
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(badCurModelState).success, false);
    const badPaddedModelMap = {
      ...protoState,
      byModel: { ' constructor ': { ...createZeroBuckets(), steps: 0, llmMs: 0, toolMs: 0, provider: '' } },
    };
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(badPaddedModelMap).success, false);

    // M7 & R2-m1: formatLocalDayKey / buildRecentDayKeys 越界时间戳与投影容错
    const expectedBaseDay = formatLocalDayKey(baseMs);
    assert.equal(normalizeValidTimestampMs(1e20), null);
    assert.equal(normalizeValidTimestampMs(true), null);
    assert.equal(normalizeValidTimestampMs(baseMs), baseMs);
    assert.match(formatLocalDayKey(1e20, baseMs), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(formatLocalDayKey(1e20, baseMs), expectedBaseDay);
    assert.equal(formatLocalDayKey(3e14, baseMs), expectedBaseDay);
    assert.equal(formatLocalDayKey(true, baseMs), expectedBaseDay);
    const badRecentKeys = buildRecentDayKeys(3, 1e20);
    assert.equal(badRecentKeys.length, 3);
    assert.equal(new Set(badRecentKeys).size, 3);
    for (const k of badRecentKeys) {
      assert.match(k, /^\d{4}-\d{2}-\d{2}$/);
    }
    let extremeTsState = def.init({ createdAt: baseMs }, 0);
    extremeTsState = def.apply(extremeTsState, {
      type: 'assistant/message',
      time: 1e20,
      data: { turn: 0, step: 0, model: 'deepseek-chat', usage: { inputTokens: 10, outputTokens: 5 } },
    });
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(extremeTsState).success, true);
    assert.equal(TIANGONG_USAGE_VIEW_SCHEMA.safeParse(def.wire.view(extremeTsState)).success, true);

    // M8: MAX_BY_MODEL_ENTRIES(128), MAX_BY_DAY_ENTRIES(730), turnDayCounted, pendingCalls(256) 与 Schema 上界
    let cappedState = def.init({ createdAt: baseMs }, 0);
    for (let i = 0; i < 2050; i += 1) {
      const modelName = `model-${i % 150}`;
      const dayTime = baseMs + (i % 750) * 86_400_000;
      cappedState = def.apply(cappedState, {
        type: 'assistant/message',
        time: dayTime,
        data: {
          turn: i,
          step: 0,
          model: modelName,
          usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      });
    }
    for (let j = 0; j < 300; j += 1) {
      cappedState = def.apply(cappedState, {
        type: 'tool/call',
        time: baseMs + j * 10,
        data: { turn: 2049, callId: `orphan-${j}` },
      });
    }
    assert.ok(Object.keys(cappedState.byModel).length <= MAX_BY_MODEL_ENTRIES);
    assert.ok(Object.hasOwn(cappedState.byModel, 'other'));
    assert.ok(Object.keys(cappedState.byDay).length <= MAX_BY_DAY_ENTRIES);
    assert.ok(Object.keys(cappedState.turnDayCounted).length <= MAX_TURNS_TRACKED);
    assert.equal(Object.keys(cappedState.turnDayCounted).some((k) => k.endsWith(':0')), false);
    assert.ok(Object.keys(cappedState.pendingCalls).length <= 256);
    assert.deepEqual(sumBucketMap(cappedState.byDay), cappedState.totals);
    assert.deepEqual(sumBucketMap(cappedState.byModel), cappedState.totals);
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(cappedState).success, true);

    // R2-M1: 从含 128 个自定义模型（不含 'other'）的合法持久化状态恢复后再应用新模型不得溢出至 129
    const restoredDayKey = formatLocalDayKey(baseMs);
    const restored128Models = {};
    let restoredTotals = createZeroBuckets();
    for (let k = 0; k < MAX_BY_MODEL_ENTRIES; k += 1) {
      const b = { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
      restored128Models[`m-${k}`] = { ...b, steps: 1, llmMs: 10, toolMs: 0, provider: 'p' };
      restoredTotals = addBuckets(restoredTotals, b);
    }
    const restored128State = {
      ...def.init({ createdAt: baseMs }, 0),
      totals: restoredTotals,
      byDay: {
        [restoredDayKey]: {
          ...restoredTotals,
          steps: MAX_BY_MODEL_ENTRIES,
          turns: 1,
          llmMs: MAX_BY_MODEL_ENTRIES * 10,
          toolMs: 0,
        },
      },
      byModel: restored128Models,
      turns: {},
      turnDayCounted: { [`${restoredDayKey}:0`]: true },
      lastTurn: 0,
      lastActivityAt: baseMs,
    };
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(restored128State).success, true);
    const afterNewModel = def.apply(restored128State, {
      type: 'assistant/message',
      time: baseMs + 500,
      data: {
        turn: 1,
        step: 0,
        model: 'm-new',
        usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    });
    assert.equal(Object.keys(afterNewModel.byModel).length, MAX_BY_MODEL_ENTRIES);
    assert.deepEqual(sumBucketMap(afterNewModel.byModel), afterNewModel.totals);
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse(afterNewModel).success, true);
    assert.equal(TIANGONG_USAGE_VIEW_SCHEMA.safeParse(def.wire.view(afterNewModel)).success, true);

    // M8: turn/end 清理 rec.turn <= turn 的 pendingCalls，并保留 rec.turn > turn
    cappedState = def.apply(cappedState, {
      type: 'tool/call',
      time: baseMs + 9999,
      data: { turn: 2050, callId: 'future-turn-call' },
    });
    cappedState = def.apply(cappedState, {
      type: 'turn/end',
      time: baseMs + 10000,
      data: { turn: 2049 },
    });
    assert.equal(Object.keys(cappedState.pendingCalls).length, 1);
    assert.equal(Object.hasOwn(cappedState.pendingCalls, 'future-turn-call'), true);

    // M8 Schema 上界拒绝超限 byModel / byDay
    const overflowModels = {};
    for (let k = 0; k < MAX_BY_MODEL_ENTRIES + 1; k += 1) {
      overflowModels[`m-${k}`] = { ...createZeroBuckets(), steps: 0, llmMs: 0, toolMs: 0, provider: '' };
    }
    assert.equal(TIANGONG_USAGE_STATE_SCHEMA.safeParse({ ...protoState, byModel: overflowModels }).success, false);

    // m1: 缺失 step 不写入伪 (0,0) nextLast；无 step/start 时同 usage 跨日/跨模型 assistant/message 仍迁移
    let m1State = def.init({ createdAt: baseMs }, 0);
    m1State = def.apply(m1State, {
      type: 'assistant/attempt',
      time: baseMs + 100,
      data: {
        turn: 0,
        model: 'deepseek-chat',
        stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } } }],
      },
    });
    assert.equal(m1State.last, null);
    m1State = def.apply(m1State, {
      type: 'step/start',
      time: baseMs + 200,
      data: { turn: 0, step: 0 },
    });
    m1State = def.apply(m1State, {
      type: 'assistant/message',
      time: baseMs + 300,
      data: { turn: 0, step: 0, model: 'deepseek-chat', usage: { inputTokens: 50, outputTokens: 10 } },
    });
    assert.equal(m1State.totals.uncachedInputTokens, 150);

    const dayA = new Date(2026, 11, 10, 23, 59, 0).getTime();
    const dayB = new Date(2026, 11, 11, 0, 1, 0).getTime();
    let migState = def.init({ createdAt: dayA }, 0);
    migState = def.apply(migState, {
      type: 'assistant/attempt',
      time: dayA,
      data: {
        turn: 0,
        step: 0,
        model: 'deepseek-chat',
        stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 40, outputTokens: 10 } } }],
      },
    });
    migState = def.apply(migState, {
      type: 'assistant/message',
      time: dayB,
      data: { turn: 0, step: 0, model: 'deepseek-reasoner', usage: { inputTokens: 40, outputTokens: 10 } },
    });
    assert.equal(migState.byDay[formatLocalDayKey(dayA)].uncachedInputTokens, 0);
    assert.equal(migState.byDay[formatLocalDayKey(dayA)].outputTokens, 0);
    assert.equal(migState.byDay[formatLocalDayKey(dayB)].uncachedInputTokens, 40);
    assert.equal(Object.hasOwn(migState.byModel, 'deepseek-chat'), false);
    assert.equal(migState.byModel['deepseek-reasoner'].uncachedInputTokens, 40);
    assert.deepEqual(sumBucketMap(migState.byDay), migState.totals);
    assert.deepEqual(sumBucketMap(migState.byModel), migState.totals);

    // m2: event.data.model 无 provider 时不得错误继承旧 currentModel.provider
    let m2State = def.init({ createdAt: baseMs }, 0);
    m2State = def.apply(m2State, {
      type: 'request/header',
      time: baseMs,
      data: { header: { config: { model: 'deepseek-chat', provider: 'deepseek' } } },
    });
    m2State = def.apply(m2State, {
      type: 'assistant/message',
      time: baseMs + 100,
      data: { turn: 0, step: 0, model: 'claude-opus', usage: { inputTokens: 10, outputTokens: 5 } },
    });
    assert.equal(m2State.byModel['claude-opus'].provider, '');
    assert.equal(m2State.turns['0'].provider, '');

    // m3: stream chunk time 为 null / '' / false / 0 时不伪造 0ms TTFT
    let m3State = def.init({ createdAt: baseMs }, 0);
    m3State = def.apply(m3State, {
      type: 'step/start',
      time: baseMs,
      data: { turn: 0, step: 0 },
    });
    m3State = def.apply(m3State, {
      type: 'assistant/attempt',
      time: baseMs + 200,
      data: {
        turn: 0,
        step: 0,
        stream: [
          { type: 'chunk', time: null, chunk: { type: 'text-delta', delta: 'a' } },
          { type: 'chunk', time: '', chunk: { type: 'text-delta', delta: 'b' } },
          { type: 'chunk', time: false, chunk: { type: 'text-delta', delta: 'c' } },
          { type: 'chunk', time: 0, chunk: { type: 'text-delta', delta: 'd' } },
        ],
      },
    });
    m3State = def.apply(m3State, {
      type: 'assistant/message',
      time: baseMs + 500,
      data: { turn: 0, step: 0, usage: { inputTokens: 10, outputTokens: 5 } },
    });
    assert.equal(m3State.turns['0'].ttftSteps, 0);
    assert.equal(m3State.turns['0'].ttftMs, 0);
  });
});

// ---------------------------------------------------------------------------
// 套件 2：价格表与成本估算（src/dsh/usage/pricing.mjs）
// ---------------------------------------------------------------------------
describe('Suite 2: Model Price Table, 4-Tier Resolution, Cost Estimation & Formatting', () => {
  it('never produces non-null totalCost when costEnabled is false and computes exact 4-bucket cost when enabled', () => {
    const byModel = {
      'deepseek-chat': {
        uncachedInputTokens: 1_000_000,
        cacheReadTokens: 2_000_000,
        cacheWriteTokens: 500_000,
        outputTokens: 250_000,
      },
    };

    const disabledDefault = estimateByModelCost(byModel);
    assert.equal(disabledDefault.enabled, false);
    assert.equal(disabledDefault.estimated, false);
    assert.equal(disabledDefault.partial, false);
    assert.equal(disabledDefault.totalCost, null);
    assert.equal(disabledDefault.unpricedTokens, 3_750_000);
    assert.deepEqual(disabledDefault.unpricedModels, []);

    const disabledWithTable = estimateByModelCost(byModel, {
      costEnabled: false,
      currency: 'USD',
      priceTable: DEEPSEEK_PRICE_PRESETS.USD.models,
    });
    assert.equal(disabledWithTable.enabled, false);
    assert.equal(disabledWithTable.totalCost, null);

    // CNY 默认单价: in=2.0, cacheHit=0.2, cacheWrite=2.0, out=3.0
    // 1*2.0 + 2*0.2 + 0.5*2.0 + 0.25*3.0 = 2.0 + 0.4 + 1.0 + 0.75 = 4.15
    const enabledCny = estimateByModelCost(byModel, {
      costEnabled: true,
      currency: 'CNY',
      priceTable: DEFAULT_PRICE_TABLE,
    });
    assert.equal(enabledCny.enabled, true);
    assert.equal(enabledCny.estimated, true);
    assert.equal(enabledCny.partial, false);
    assert.equal(enabledCny.totalCost, 4.15);
    assert.equal(enabledCny.pricedTokens, 3_750_000);
    assert.equal(enabledCny.unpricedTokens, 0);
    assert.equal(enabledCny.byModelCost['deepseek-chat'].matchedPriceKey, 'deepseek-chat');

    // 验证 estimateBucketsCost 精度
    assert.equal(estimateBucketsCost(byModel['deepseek-chat'], DEFAULT_PRICE_TABLE['deepseek-chat']), 4.15);
    assert.equal(estimateBucketsCost(byModel['deepseek-chat'], { inputPer1M: -1, outputPer1M: 2 }), null);
    assert.equal(normalizePriceSpec({ inputPer1M: 1, outputPer1M: 2 }).cacheHitPer1M, 1);
  });

  it('resolves model prices across all 4 tiers without false prefix matching and flags partial/unpriced models', () => {
    const priceTable = {
      'deepseek-chat': { inputPer1M: 2, cacheHitPer1M: 0.2, cacheWritePer1M: 2, outputPer1M: 3 },
      'deepseek-chat-v3': { inputPer1M: 4, cacheHitPer1M: 0.4, cacheWritePer1M: 4, outputPer1M: 6 },
      'Qwen-Max': { inputPer1M: 10, cacheHitPer1M: 2, cacheWritePer1M: 10, outputPer1M: 20 },
    };

    // Tier 1: exact
    assert.equal(resolveModelPrice('deepseek-chat', priceTable)?.matchedKey, 'deepseek-chat');
    // Tier 2: case-insensitive
    assert.equal(resolveModelPrice('qwen-max', priceTable)?.matchedKey, 'Qwen-Max');
    assert.equal(resolveModelPrice('DEEPSEEK-CHAT', priceTable)?.matchedKey, 'deepseek-chat');
    // Tier 3: strip provider prefix
    assert.equal(resolveModelPrice('deepseek/deepseek-chat', priceTable)?.matchedKey, 'deepseek-chat');
    assert.equal(resolveModelPrice('openrouter:deepseek-chat', priceTable)?.matchedKey, 'deepseek-chat');
    // Tier 4: prefix family (bounded by - / _ / @ / :) & longest prefix
    assert.equal(resolveModelPrice('deepseek-chat-202605', priceTable)?.matchedKey, 'deepseek-chat');
    assert.equal(resolveModelPrice('deepseek-chat_preview', priceTable)?.matchedKey, 'deepseek-chat');
    assert.equal(resolveModelPrice('deepseek-chat@2026', priceTable)?.matchedKey, 'deepseek-chat');
    assert.equal(resolveModelPrice('deepseek-chat-v3-202605', priceTable)?.matchedKey, 'deepseek-chat-v3');
    // 绝不允许无边界误匹配（deepseek-chatx 不得命中 deepseek-chat）
    assert.equal(resolveModelPrice('deepseek-chatx', priceTable), null);
    assert.equal(resolveModelPrice('claude-opus-4-6', priceTable), null);

    // 混合已定价与未定价模型
    const mixed = estimateByModelCost(
      {
        'deepseek/deepseek-chat': { uncachedInputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        'deepseek-chatx': { uncachedInputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
        'claude-opus-4-6': { uncachedInputTokens: 200_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      { costEnabled: true, currency: 'CNY', priceTable },
    );
    assert.equal(mixed.partial, true);
    assert.deepEqual(mixed.unpricedModels, ['claude-opus-4-6', 'deepseek-chatx']);
    assert.equal(mixed.totalCost, 1.0);
    assert.equal(mixed.pricedTokens, 500_000);
    assert.equal(mixed.unpricedTokens, 350_000);
    assert.equal(mixed.byModelCost['deepseek-chatx'].priced, false);
    assert.equal(mixed.byModelCost['deepseek-chatx'].cost, null);

    // 全部未定价且有 token 时，totalCost 为 null 且 partial === true
    const allUnpriced = estimateByModelCost(
      { 'deepseek-chatx': { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      { costEnabled: true, currency: 'USD', priceTable },
    );
    assert.equal(allUnpriced.partial, true);
    assert.equal(allUnpriced.totalCost, null);
  });

  it('switches CNY/USD presets cleanly as deep clones and formats boundary values accurately', () => {
    const usd = getDeepSeekPricePreset('usd');
    const cny = getDeepSeekPricePreset('CNY');
    assert.equal(usd.currency, 'USD');
    assert.equal(cny.currency, 'CNY');
    assert.notEqual(usd.priceTable, DEEPSEEK_PRICE_PRESETS.USD.models);
    usd.priceTable['deepseek-chat'].inputPer1M = 999;
    assert.equal(DEEPSEEK_PRICE_PRESETS.USD.models['deepseek-chat'].inputPer1M, 0.27);

    assert.equal(formatCostDisplay(null, 'CNY'), '—');
    assert.equal(formatCostDisplay(0, 'USD'), '$0.00');
    assert.equal(formatCostDisplay(0.0042, 'CNY'), '¥0.0042');
    assert.equal(formatCostDisplay(12.345, 'USD'), '$12.35');
    assert.equal(formatCostDisplay(1234.5, 'CHF'), 'CHF 1,234.50');

    assert.equal(formatCompactTokens(-1), '0');
    assert.equal(formatCompactTokens(999), '999');
    assert.equal(formatCompactTokens(1_000), '1.0k');
    assert.equal(formatCompactTokens(9_500), '9.5k');
    assert.equal(formatCompactTokens(12_500), '13k');
    assert.equal(formatCompactTokens(1_250_000), '1.25M');
    assert.equal(formatCompactTokens(15_600_000), '15.6M');
    assert.equal(formatCompactTokens(1_500_000_000), '1.50B');

    assert.equal(formatExactTokens(123456), '123,456');
    assert.equal(formatDurationMs(0), '0ms');
    assert.equal(formatDurationMs(420), '420ms');
    assert.equal(formatDurationMs(1240), '1.2s');
    assert.equal(formatDurationMs(15400), '15s');
    assert.equal(formatDurationMs(72000), '1m 12s');
    assert.equal(formatDurationMs(7500000), '2h 5m');

    assert.equal(formatPercent(null), '—');
    assert.equal(formatPercent(0), '0%');
    assert.equal(formatPercent(1), '100%');
    assert.equal(formatPercent(0.0567), '5.67%');
    assert.equal(formatPercent(0.8642), '86.4%');
  });

  it('rejects empty/boolean rates (M6), supports :tag and provider-prefixed matching (M6), fixes rounding unit carry (m5), and blocks bidi-obfuscated __proto__ in store priceTable', () => {
    const spec = { inputPer1M: 2, cacheHitPer1M: 0.2, cacheWritePer1M: 2, outputPer1M: 3 };
    assert.equal(normalizePriceSpec({ inputPer1M: '', outputPer1M: null }), null);
    assert.equal(normalizePriceSpec({ inputPer1M: '   ', outputPer1M: 1 }), null);
    assert.equal(normalizePriceSpec({ inputPer1M: true, outputPer1M: 1 }), null);
    assert.equal(normalizePriceSpec({ inputPer1M: false, outputPer1M: 0 }), null);
    assert.deepEqual(
      normalizePriceSpec({ inputPer1M: 2, cacheHitPer1M: '', cacheWritePer1M: ' ', outputPer1M: 3 }),
      { inputPer1M: 2, cacheHitPer1M: 2, cacheWritePer1M: 2, outputPer1M: 3 },
    );

    assert.equal(resolveModelPrice('deepseek-chat:free', { 'deepseek-chat': spec })?.matchedKey, 'deepseek-chat');
    assert.equal(
      resolveModelPrice('deepseek/deepseek-chat-202605', { 'deepseek/deepseek-chat': spec })?.matchedKey,
      'deepseek/deepseek-chat',
    );
    assert.equal(resolveModelPrice('deepseek-chatx', { 'deepseek-chat': spec }), null);

    // m5: 进位阈值不得产出 '1000k' / '1000ms' / '60s' / '1m 60s' / '60m'
    assert.equal(formatCompactTokens(999_500), '1.00M');
    assert.equal(formatDurationMs(999.6), '1.0s');
    assert.equal(formatDurationMs(59_900), '1m');
    assert.equal(formatDurationMs(119_600), '2m');
    assert.equal(formatDurationMs(3_599_600), '1h');

    // store.mjs sanitizePriceTable 纵深防御：\u202e__proto__ / \u202econstructor 剥离 Bidi 后不得进入 priceTable 或污染原型
    const normalized = normalizeSettings({
      usage: {
        priceTable: {
          '\u202e__proto__': { inputPer1M: 1, outputPer1M: 2 },
          '\u202econstructor': { inputPer1M: 1, outputPer1M: 2 },
          'deepseek-chat': { inputPer1M: 2, outputPer1M: 3 },
        },
      },
    });
    assert.equal(Object.getPrototypeOf(normalized.usage.priceTable), Object.prototype);
    assert.equal(normalized.usage.priceTable.inputPer1M, undefined);
    assert.equal(Object.hasOwn(normalized.usage.priceTable, '__proto__'), false);
    assert.equal(Object.hasOwn(normalized.usage.priceTable, 'constructor'), false);
    assert.equal(Object.hasOwn(normalized.usage.priceTable, 'deepseek-chat'), true);
  });
});

// ---------------------------------------------------------------------------
// 套件 3：跨会话增量聚合、历史兜底、脱敏与零 .zstd 守卫
// ---------------------------------------------------------------------------
describe('Suite 3: Cross-Session Incremental Aggregator, Legacy Fallback, Redaction & Zero .zstd Guard', () => {
  it('contains zero zstd/brotli/zlib/.jsonl decompression logic in aggregator.mjs and projection.mjs', () => {
    const aggCode = stripJsComments(readFileSync(resolve(REPO_ROOT, 'src/dsh/usage/aggregator.mjs'), 'utf8'));
    const projCode = stripJsComments(readFileSync(resolve(REPO_ROOT, 'src/dsh/usage/projection.mjs'), 'utf8'));
    for (const [label, code] of [['aggregator.mjs', aggCode], ['projection.mjs', projCode]]) {
      assert.equal(
        /\b(zstd|fzstd|brotli|zlib|gunzip|decompress)\b|\.jsonl\b/i.test(code),
        false,
        `${label} executable code must not contain zstd/brotli/zlib/.jsonl decompression logic`,
      );
    }
  });

  it('aggregates tiangongUsage + builtin-fallback, ignores corrupt .zstd, redacts secrets, slices windows/heatmap/sorts, and persists L2 cache', async () => {
    await withTempDir('tg-m2-agg-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const secrets = makeTestCredentials();
      const nowMs = new Date(2026, 11, 14, 16, 0, 0).getTime();
      const dayOffsetMs = (daysAgo, hour = 11) => {
        const d = new Date(nowMs);
        d.setHours(hour, 0, 0, 0);
        d.setDate(d.getDate() - daysAgo);
        return d.getTime();
      };
      const kToday = formatLocalDayKey(dayOffsetMs(0));
      const k3d = formatLocalDayKey(dayOffsetMs(3));
      const k12d = formatLocalDayKey(dayOffsetMs(12));
      const k45d = formatLocalDayKey(dayOffsetMs(45));
      const k120d = formatLocalDayKey(dayOffsetMs(120));

      // 1. 新会话（带 tiangongUsage，跨今天与 12 天前，且含双模型）
      const sessNew = {
        version: 7,
        record: {
          identity: {
            formatVersion: 1,
            createdAt: dayOffsetMs(12, 9),
            cwd: 'C:/workspace/alpha',
            isSeeded: false,
            inheritedEventCount: 0,
          },
          rows: {
            title: { val: 'Alpha Refactor Session' },
            titleInput: { val: { first: { text: 'Optimize indexing pipeline' } } },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 3000, outputTokens: 1000, cacheReadTokens: 6000, cacheWriteTokens: 500 },
                byDay: {
                  [kToday]: { uncachedInputTokens: 1000, outputTokens: 400, cacheReadTokens: 2000, cacheWriteTokens: 100, steps: 2, turns: 1, llmMs: 1200, toolMs: 300 },
                  [k12d]: { uncachedInputTokens: 2000, outputTokens: 600, cacheReadTokens: 4000, cacheWriteTokens: 400, steps: 4, turns: 2, llmMs: 2400, toolMs: 600 },
                },
                byModel: {
                  'deepseek-chat': { uncachedInputTokens: 2000, outputTokens: 700, cacheReadTokens: 4000, cacheWriteTokens: 300, steps: 4, llmMs: 2500, toolMs: 700, provider: 'deepseek' },
                  'deepseek-reasoner': { uncachedInputTokens: 1000, outputTokens: 300, cacheReadTokens: 2000, cacheWriteTokens: 200, steps: 2, llmMs: 1100, toolMs: 200, provider: 'deepseek' },
                },
                turns: {
                  '0': { turn: 0, uncachedInputTokens: 2000, outputTokens: 600, cacheReadTokens: 4000, cacheWriteTokens: 400, steps: 4, retries: 0, llmMs: 2400, toolMs: 600, model: 'deepseek-chat', provider: 'deepseek', dayKey: k12d, startedAt: dayOffsetMs(12, 9), endedAt: dayOffsetMs(12, 9) + 3000 },
                  '1': { turn: 1, uncachedInputTokens: 1000, outputTokens: 400, cacheReadTokens: 2000, cacheWriteTokens: 100, steps: 2, retries: 1, llmMs: 1200, toolMs: 300, model: 'deepseek-reasoner', provider: 'deepseek', dayKey: kToday, startedAt: dayOffsetMs(0, 10), endedAt: dayOffsetMs(0, 10) + 1500 },
                },
                lastActivityAt: dayOffsetMs(0, 10),
              },
            },
            contextPressure: { val: { surfaceTokens: 42000, contextWindow: 128000, pressureTokens: 42000, sampledSurfaceTokens: 42000 } },
            contextBreakdown: { val: { surfaceTokens: 42000, breakdown: { systemTokens: 4000, toolsTokens: 6000, messageTokens: 32000 } } },
            sessionStats: { val: { turns: 3, steps: 6, llmMs: 3600, toolMs: 900, ttftMs: 900, ttftSteps: 3, decodeMs: 2700, decodeTokens: 1000 } },
            modelSelection: { val: { lastUsed: { provider: 'deepseek', model: 'deepseek-reasoner' } } },
          },
        },
      };
      writeFileSync(join(sessionsDir, 'sess-new.json'), JSON.stringify(sessNew), 'utf8');

      // 2. 历史会话兜底（无 tiangongUsage，仅原生 tokenUsage + sessionStats + modelSelection，且 titleInput 含疑似密钥）
      const sessLegacy = {
        version: 7,
        record: {
          identity: { createdAt: dayOffsetMs(3, 8), cwd: 'C:/workspace/legacy' },
          rows: {
            title: { val: `Legacy Debug ghp=${secrets.ghp}` },
            titleInput: { val: { first: { text: `Check auth key ${secrets.sk}` } } },
            tokenUsage: { val: { totals: { uncachedInputTokens: 500, outputTokens: 200, cacheReadTokens: 1500, cacheWriteTokens: 0 } } },
            sessionStats: { val: { turns: 5, steps: 8, llmMs: 4100, toolMs: 500 } },
            modelSelection: { val: { lastUsed: { provider: 'deepseek', model: 'deepseek-flash' } } },
            sessionListMetadata: { val: { lastPromptAt: dayOffsetMs(3, 14) } },
          },
        },
      };
      writeFileSync(join(sessionsDir, 'sess-legacy.json'), JSON.stringify(sessLegacy), 'utf8');

      // 3. 45 天前会话 & 120 天前超老会话（检验 30d/all 窗口与 90 天热力图分级）
      const makeSimpleSession = (dayKey, ts, model, tokens) => ({
        version: 7,
        record: {
          identity: { createdAt: ts, cwd: 'C:/workspace/old' },
          rows: {
            title: { val: `Session ${dayKey}` },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: tokens, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [dayKey]: { uncachedInputTokens: tokens, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 500, toolMs: 0 } },
                byModel: { [model]: { uncachedInputTokens: tokens, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 500, toolMs: 0, provider: 'deepseek' } },
                turns: { '0': { turn: 0, uncachedInputTokens: tokens, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, retries: 0, llmMs: 500, toolMs: 0, model, dayKey, startedAt: ts, endedAt: ts + 500 } },
                lastActivityAt: ts,
              },
            },
          },
        },
      });
      writeFileSync(join(sessionsDir, 'sess-45d.json'), JSON.stringify(makeSimpleSession(k45d, dayOffsetMs(45), 'deepseek-chat', 20000)), 'utf8');
      writeFileSync(join(sessionsDir, 'sess-120d.json'), JSON.stringify(makeSimpleSession(k120d, dayOffsetMs(120), 'deepseek-chat', 50000)), 'utf8');

      // 4. 旁路损坏的 .jsonl.zstd 文件（严禁读取或报错）
      writeFileSync(join(sessionsDir, 'sess-corrupt.jsonl.zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0xff, 0xfe]));
      writeFileSync(join(sessionsDir, 'sess-legacy-raw.zstd'), 'NOT_JSON_AT_ALL{{{');

      const store = createTiangongStoreController(null, { dshHome, forceJsonFallback: true });
      await store.ready();
      await store.updateSettings({ usage: { costEnabled: true, currency: 'CNY', priceTable: DEFAULT_PRICE_TABLE } });

      const agg = createUsageAggregator({ store, dshHome, persistSummaries: true });

      // 校验时间窗口 1d / 7d / 30d / all
      const ov1d = await agg.getOverview({ range: '1d' }, { nowMs });
      assert.equal(ov1d.summary.totalIndexedSessions, 4);
      assert.equal(ov1d.summary.sessionCount, 1);
      assert.deepEqual(ov1d.summary.totals, { uncachedInputTokens: 1000, outputTokens: 400, cacheReadTokens: 2000, cacheWriteTokens: 100 });
      assert.equal(sumTotalTokens(ov1d.models.reduce((acc, m) => addBuckets(acc, m.totals), createZeroBuckets())), ov1d.summary.totalTokens);

      const ov7d = await agg.getOverview({ range: '7d' }, { nowMs });
      assert.equal(ov7d.summary.sessionCount, 2);
      assert.equal(ov7d.meta.fallbackSessions, 1);
      assert.deepEqual(ov7d.summary.totals, { uncachedInputTokens: 1500, outputTokens: 600, cacheReadTokens: 3500, cacheWriteTokens: 100 });

      const ov30d = await agg.getOverview({ range: '30d' }, { nowMs });
      assert.equal(ov30d.summary.sessionCount, 2);
      assert.deepEqual(ov30d.summary.totals, { uncachedInputTokens: 3500, outputTokens: 1200, cacheReadTokens: 7500, cacheWriteTokens: 500 });

      const ovAll = await agg.getOverview({ range: 'all', sortBy: 'tokens' }, { nowMs });
      assert.equal(ovAll.summary.sessionCount, 4);
      assert.deepEqual(ovAll.summary.totals, { uncachedInputTokens: 73500, outputTokens: 1400, cacheReadTokens: 7500, cacheWriteTokens: 500 });

      // 验证历史兜底与密钥脱敏
      const legacyItem = ovAll.sessions.items.find((s) => s.sessionId === 'sess-legacy');
      assert.ok(legacyItem);
      assert.equal(legacyItem.source, 'builtin-fallback');
      assert.equal(legacyItem.primaryModel, 'deepseek-flash');
      assert.equal(legacyItem.title.includes(secrets.ghp), false);
      assert.equal(legacyItem.firstPrompt.includes(secrets.sk), false);
      assert.match(legacyItem.firstPrompt, /\[已脱敏:/);

      // 验证热力图（固定 90 天 + 分位数 level 0..4；sess-120d 不在最近 90 天内）
      assert.equal(ovAll.heatmap.days.length, HEATMAP_DAYS);
      assert.equal(ovAll.heatmap.activeDays, 4);
      const dayLevels = new Set(ovAll.heatmap.days.map((d) => d.level));
      assert.ok(dayLevels.has(0));
      assert.ok(dayLevels.has(4));
      assert.equal(ovAll.heatmap.days.find((d) => d.dayKey === k45d).level, 4);
      assert.equal(ovAll.heatmap.days.find((d) => d.dayKey === k3d).level, 1);

      // 验证搜索与 4 种排序
      const searchRes = await agg.getOverview({ range: 'all', query: 'pipeline' }, { nowMs });
      assert.deepEqual(searchRes.sessions.items.map((x) => x.sessionId), ['sess-new']);
      const modelFilterRes = await agg.getOverview({ range: 'all', model: 'deepseek-flash' }, { nowMs });
      assert.deepEqual(modelFilterRes.sessions.items.map((x) => x.sessionId), ['sess-legacy']);

      const byRecent = await agg.getOverview({ range: 'all', sortBy: 'recent' }, { nowMs });
      assert.deepEqual(byRecent.sessions.items.map((x) => x.sessionId), ['sess-new', 'sess-legacy', 'sess-45d', 'sess-120d']);
      const byTurns = await agg.getOverview({ range: 'all', sortBy: 'turns' }, { nowMs });
      assert.equal(byTurns.sessions.items[0].sessionId, 'sess-legacy');
      const byCost = await agg.getOverview({ range: 'all', sortBy: 'cost' }, { nowMs });
      assert.equal(byCost.sessions.items[0].sessionId, 'sess-120d');

      // getToday 精确匹配 1d
      const todayRes = await agg.getToday({ nowMs });
      assert.equal(todayRes.dayKey, kToday);
      assert.deepEqual(todayRes.totals, ov1d.summary.totals);
      assert.equal(todayRes.sessionCount, 1);

      // getSessionDetail（存在与 NOT_FOUND）
      const detail = await agg.getSessionDetail({ sessionId: 'sess-new' }, { nowMs });
      assert.equal(detail.contextPressure.contextWindow, 128000);
      assert.equal(detail.contextBreakdown.systemTokens, 4000);
      assert.equal(detail.turns['1'].retries, 1);
      assert.equal(detail.cost.enabled, true);

      await assert.rejects(
        () => agg.getSessionDetail({ sessionId: 'does-not-exist' }, { nowMs }),
        (err) => err.code === USAGE_ERROR_CODES.NOT_FOUND,
      );

      // 落盘 L2 缓存后新建聚合器冷启动应 100% 命中缓存（cacheMisses === 0）
      await agg.flushPersistence();
      assert.equal(store.listUsageSummaries().size, 4);

      const aggHydrated = createUsageAggregator({ store, dshHome, persistSummaries: true });
      const hydratedOv = await aggHydrated.getOverview({ range: 'all' }, { nowMs });
      assert.equal(hydratedOv.meta.cacheHits, 4);
      assert.equal(hydratedOv.meta.cacheMisses, 0);

      // 增量新增 / 修改 / 删除
      const addedPath = join(sessionsDir, 'sess-added.json');
      writeFileSync(addedPath, JSON.stringify(makeSimpleSession(kToday, dayOffsetMs(0, 15), 'deepseek-chat', 900)), 'utf8');
      const afterAdd = await aggHydrated.getOverview({ range: '1d' }, { nowMs });
      assert.equal(afterAdd.meta.cacheHits, 4);
      assert.equal(afterAdd.meta.cacheMisses, 1);
      assert.equal(afterAdd.summary.totals.uncachedInputTokens, 1900);

      // 修改 sess-added（同时改变长度与 mtime）
      writeFileSync(addedPath, JSON.stringify(makeSimpleSession(kToday, dayOffsetMs(0, 15), 'deepseek-chat', 1900)), 'utf8');
      const futureSec = Math.floor(Date.now() / 1000) + 10;
      utimesSync(addedPath, futureSec, futureSec);
      const afterEdit = await aggHydrated.getOverview({ range: '1d' }, { nowMs });
      assert.equal(afterEdit.meta.cacheHits, 4);
      assert.equal(afterEdit.meta.cacheMisses, 1);
      assert.equal(afterEdit.summary.totals.uncachedInputTokens, 2900);

      // 删除 sess-added
      rmSync(addedPath);
      const afterDelete = await aggHydrated.getOverview({ range: '1d' }, { nowMs });
      assert.equal(afterDelete.summary.totalIndexedSessions, 4);
      assert.equal(afterDelete.summary.totals.uncachedInputTokens, 1000);
      await aggHydrated.flushPersistence();
      assert.equal(store.getUsageSummary('sess-added'), null);

      // 验证 liveSessionsProvider 实时叠加未落盘活跃会话
      const aggLive = createUsageAggregator({
        store,
        dshHome,
        liveSessionsProvider: () => ([
          {
            sessionId: 'sess-live-only',
            title: 'Live Unflushed Session',
            createdAt: nowMs - 2000,
            lastActivityAt: nowMs,
            tiangongUsage: {
              totals: { uncachedInputTokens: 600, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0 },
              byDay: { [kToday]: { uncachedInputTokens: 600, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 400, toolMs: 0 } },
              byModel: { 'deepseek-chat': { uncachedInputTokens: 600, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 400, toolMs: 0, provider: 'deepseek' } },
              turns: { '0': { turn: 0, uncachedInputTokens: 600, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, retries: 0, llmMs: 400, toolMs: 0, model: 'deepseek-chat', dayKey: kToday } },
              lastActivityAt: nowMs,
            },
          },
        ]),
      });
      const liveOv = await aggLive.getOverview({ range: '1d' }, { nowMs });
      assert.equal(liveOv.summary.sessionCount, 2);
      assert.equal(liveOv.summary.totals.uncachedInputTokens, 1600);
      assert.equal(liveOv.summary.totals.outputTokens, 650);

      aggLive.dispose();
      agg.dispose();
      aggHydrated.dispose();
      await store.dispose();
    });
  });

  it('fixes C1 allocation conservation, C2 bidi/whitespace redaction, C3 aggregator keys, M1 live overlay, M2 cold store.ready, M3 L2 schema sanitize, M4 flush race, and m6 future dayKey', async () => {
    await withTempDir('tg-m2-agg-reg-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const secrets = makeTestCredentials();
      const nowMs = new Date(2026, 11, 14, 15, 0, 0).getTime();
      const todayKey = formatLocalDayKey(nowMs);
      const oldMs = new Date(2026, 11, 1, 10, 0, 0).getTime();
      const oldDayKey = formatLocalDayKey(oldMs);

      // C1: 双模型跨日会话（A: toolMs=500, tokens=10000; B: toolMs=0, tokens=50000），其中一天落在 1d 窗口内，另一天落在窗口外
      // + C2: 含 \u202e Bidi 粘连与 900 空格前导凭据
      // + C3: toString / valueOf 模型名
      // + m6: 晚于 nowMs 的日键 '2099-01-01'
      writeFileSync(join(sessionsDir, 'sess-c1.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: oldMs, cwd: `C:/repo/abc\u202e${secrets.sk}` },
          rows: {
            title: { val: `abc\u202e${secrets.sk}` },
            titleInput: { val: { first: { text: `${' '.repeat(900)}${secrets.sk}` } } },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 60000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: {
                  [todayKey]: { uncachedInputTokens: 30000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 2, turns: 1, llmMs: 1000, toolMs: 500 },
                  [oldDayKey]: { uncachedInputTokens: 30000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 2, turns: 1, llmMs: 500, toolMs: 0 },
                },
                byModel: {
                  'model-a': { uncachedInputTokens: 10000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 2, llmMs: 300, toolMs: 500, provider: 'p' },
                  'model-b': { uncachedInputTokens: 50000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 2, llmMs: 1200, toolMs: 0, provider: 'p' },
                },
                turns: {},
                lastActivityAt: nowMs,
              },
            },
          },
        },
      }), 'utf8');

      writeFileSync(join(sessionsDir, 'sess-c3-future.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs, cwd: 'C:/repo/c3' },
          rows: {
            title: { val: 'Prototype model names' },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 200, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: {
                  [todayKey]: { uncachedInputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 200, toolMs: 0 },
                  '2099-01-01': { uncachedInputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 200, toolMs: 0 },
                },
                byModel: {
                  toString: { uncachedInputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 200, toolMs: 0, provider: '' },
                  valueOf: { uncachedInputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 200, toolMs: 0, provider: '' },
                },
                turns: {},
                lastActivityAt: nowMs,
              },
            },
          },
        },
      }), 'utf8');

      // C1 快速路径测试：窗口外日期存在 0-token 但非零 steps/llmMs/toolMs
      writeFileSync(join(sessionsDir, 'sess-zero-outwin.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: oldMs, cwd: 'C:/repo/zero' },
          rows: {
            title: { val: 'Out-of-window non-zero ms' },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: {
                  [todayKey]: { uncachedInputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 100, toolMs: 0 },
                  [oldDayKey]: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 3, turns: 1, llmMs: 900, toolMs: 400 },
                },
                byModel: {
                  'model-a': { uncachedInputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: '' },
                  'model-b': { uncachedInputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 3, llmMs: 900, toolMs: 400, provider: '' },
                },
                turns: {},
                lastActivityAt: nowMs,
              },
            },
          },
        },
      }), 'utf8');

      // M1: 磁盘已有 100k token 会话 s1，测试仅含 contextPressure 的 live 存根不得抹零，且两 live 源保留更高 token
      writeFileSync(join(sessionsDir, 's1.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 1000, cwd: 'C:/repo/s1' },
          rows: {
            title: { val: 'Disk 100k Session' },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 100000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 100000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 500, toolMs: 0 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 100000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 500, toolMs: 0, provider: 'deepseek' } },
                turns: {},
                lastActivityAt: nowMs - 500,
              },
            },
          },
        },
      }), 'utf8');

      const store = createTiangongStoreController(null, { dshHome, memoryOnly: true });
      await store.ready();
      await store.updateSettings({ usage: { costEnabled: true, currency: 'CNY', priceTable: DEFAULT_PRICE_TABLE } });

      const agg = createUsageAggregator({
        store,
        dshHome,
        persistSummaries: true,
        liveSessionsProvider: () => ([
          { id: 's1', contextPressure: { surfaceTokens: 5000 } },
          {
            sessionId: 's2-multi-live',
            lastActivityAt: nowMs - 100,
            tiangongUsage: {
              totals: { uncachedInputTokens: 5000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
              byDay: { [todayKey]: { uncachedInputTokens: 5000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 100, toolMs: 0 } },
              byModel: { 'deepseek-chat': { uncachedInputTokens: 5000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: 'deepseek' } },
              lastActivityAt: nowMs - 100,
            },
          },
          {
            sessionId: 's2-multi-live',
            lastActivityAt: nowMs,
            tiangongUsage: {
              totals: { uncachedInputTokens: 2000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
              byDay: { [todayKey]: { uncachedInputTokens: 2000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 100, toolMs: 0 } },
              byModel: { 'deepseek-chat': { uncachedInputTokens: 2000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: 'deepseek' } },
              lastActivityAt: nowMs,
            },
          },
        ]),
      });

      const ov1d = await agg.getOverview({ range: '1d' }, { nowMs });
      const s1Item = ov1d.sessions.items.find((s) => s.sessionId === 's1');
      assert.equal(s1Item.totalTokens, 100000);
      const s2Item = ov1d.sessions.items.find((s) => s.sessionId === 's2-multi-live');
      assert.equal(s2Item.totalTokens, 5000);

      // M1: getSessionDetail 对 s1 保留 100k token 并补充 live contextPressure
      const s1Detail = await agg.getSessionDetail({ sessionId: 's1' }, { nowMs });
      assert.equal(s1Detail.totalTokens, 100000);
      assert.equal(s1Detail.contextPressure.surfaceTokens, 5000);

      // C1: model-b toolMs 必须为 0 且 models.toolMs/llmMs 严格守恒于 summary
      const modelB = ov1d.models.find((m) => m.model === 'model-b');
      assert.equal(modelB.toolMs, 0);
      const sumModelToolMs = ov1d.models.reduce((acc, m) => acc + m.toolMs, 0);
      const sumModelLlmMs = ov1d.models.reduce((acc, m) => acc + m.llmMs, 0);
      assert.equal(sumModelToolMs, ov1d.summary.toolMs);
      assert.equal(sumModelLlmMs, ov1d.summary.llmMs);
      assert.equal(ov1d.summary.stepCount, 6);
      // sess-c1 today steps=2, sess-c3 today steps=1, sess-zero today steps=1, s1=1, s2=1 => total 6 (oldDay's 3 steps on sess-zero excluded!)
      assert.equal(ov1d.models.reduce((acc, m) => acc + m.steps, 0), ov1d.summary.stepCount);

      // C2: Bidi 与超长前导空格凭据脱敏（overview / sessionDetail / L2 持久化均无明文）
      const c1Item = ov1d.sessions.items.find((s) => s.sessionId === 'sess-c1');
      assert.equal(c1Item.title.includes(secrets.sk), false);
      assert.equal(c1Item.firstPrompt.includes(secrets.sk), false);
      assert.equal(c1Item.cwd.includes(secrets.sk), false);
      assert.match(c1Item.title, /\[已脱敏:/);
      assert.match(c1Item.firstPrompt, /\[已脱敏:/);
      assert.match(c1Item.cwd, /\[已脱敏:/);

      const c1Detail = await agg.getSessionDetail({ sessionId: 'sess-c1' }, { nowMs });
      assert.equal(c1Detail.title.includes(secrets.sk), false);
      assert.equal(c1Detail.firstPrompt.includes(secrets.sk), false);
      assert.equal(c1Detail.cwd.includes(secrets.sk), false);

      await agg.flushPersistence();
      const persistedC1 = store.getUsageSummary('sess-c1');
      assert.equal(JSON.stringify(persistedC1).includes(secrets.sk), false);

      // C3 & m6: getToday / getSessionDetail / ovAll.models 无 NaN 且 range='all' 保留未来日键 '2099-01-01'
      const tdRes = await agg.getToday({ nowMs });
      assert.equal(Number.isNaN(tdRes.totalTokens), false);
      assert.equal(tdRes.sessionCount, 5);
      assert.ok(tdRes.cost.unpricedModels.includes('toString'));

      const c3Detail = await agg.getSessionDetail({ sessionId: 'sess-c3-future' }, { nowMs });
      assert.equal(c3Detail.byModel.toString.uncachedInputTokens, 100);
      assert.equal(c3Detail.byModel.valueOf.outputTokens, 25);

      const ovAll = await agg.getOverview({ range: 'all' }, { nowMs });
      assert.equal(ovAll.models.find((m) => m.model === 'toString')?.totalTokens, 125);
      assert.equal(ovAll.dailySeries.some((d) => d.dayKey === '2099-01-01'), true);

      agg.dispose();
      await store.dispose();

      // M2: 冷启动异步延迟 ready() 之前调用 getOverview 与 getSessionDetail 必须反映持久化 costEnabled=true
      let isReady = false;
      const delayedStore = {
        async ready() {
          await new Promise((r) => setTimeout(r, 25));
          isReady = true;
        },
        getSettings() {
          return isReady
            ? { usage: { costEnabled: true, currency: 'CNY', priceTable: DEFAULT_PRICE_TABLE } }
            : { usage: { costEnabled: false, currency: 'CNY', priceTable: {} } };
        },
        listUsageSummaries() {
          return new Map();
        },
      };
      const aggCold = createUsageAggregator({ store: delayedStore, dshHome });
      const coldOv = await aggCold.getOverview({ range: '1d' }, { nowMs });
      assert.equal(coldOv.costEnabled, true);
      assert.notEqual(coldOv.summary.cost.totalCost, null);
      aggCold.dispose();

      isReady = false;
      const aggColdDetail = createUsageAggregator({ store: delayedStore, dshHome });
      const coldDet = await aggColdDetail.getSessionDetail({ sessionId: 's1' }, { nowMs });
      assert.equal(coldDet.cost.enabled, true);
      assert.notEqual(coldDet.cost.totalCost, null);
      aggColdDetail.dispose();

      // M3: L2 坏记录（byDay[today]=null / title=undefined / sid 不一致）不得崩溃且必须以 cacheMisses >= 3 从磁盘自愈重建
      const stC1 = statSync(join(sessionsDir, 'sess-c1.json'));
      const stS1 = statSync(join(sessionsDir, 's1.json'));
      const stC3 = statSync(join(sessionsDir, 'sess-c3-future.json'));
      const badMap = new Map([
        ['sess-c1', { schemaVersion: 1, sessionId: 'sess-c1', mtimeMs: stC1.mtimeMs, size: stC1.size, title: 'x', firstPrompt: '', cwd: '', totals: createZeroBuckets(), byDay: { [todayKey]: null }, byModel: {} }],
        ['s1', { schemaVersion: 1, sessionId: 's1', mtimeMs: stS1.mtimeMs, size: stS1.size, title: undefined, firstPrompt: '', cwd: '', totals: createZeroBuckets(), byDay: {}, byModel: {} }],
        ['sess-c3-future', { schemaVersion: 1, sessionId: 'wrong-sid', mtimeMs: stC3.mtimeMs, size: stC3.size, title: 'x', firstPrompt: '', cwd: '', totals: createZeroBuckets(), byDay: {}, byModel: {} }],
      ]);
      const badStore = {
        async ready() {},
        getSettings() { return { usage: { costEnabled: false, currency: 'CNY', priceTable: {} } }; },
        listUsageSummaries() { return badMap; },
      };
      const aggBadL2 = createUsageAggregator({ store: badStore, dshHome, persistSummaries: true });
      const repairedOv = await aggBadL2.getOverview({ range: 'all', query: 'Prototype' }, { nowMs });
      assert.ok(repairedOv.meta.cacheMisses >= 3);
      assert.equal(repairedOv.sessions.items.some((s) => s.sessionId === 'sess-c3-future'), true);
      aggBadL2.dispose();
    });

    // M4: flushPersistence 写盘挂起期间删除文件并触发同步，并发 flushPersistence 后不得复活已删会话
    await withTempDir('tg-m2-flush-race-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });
      const nowMs = Date.now();
      const todayKey = formatLocalDayKey(nowMs);
      const fileA = join(sessionsDir, 'sess-a.json');
      writeFileSync(fileA, JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs, cwd: 'C:/repo/a' },
          rows: {
            title: { val: 'Session A' },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 100, toolMs: 0 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: 'deepseek' } },
                turns: {},
                lastActivityAt: nowMs,
              },
            },
          },
        },
      }), 'utf8');

      const backingMap = new Map();
      let releasePut;
      let putStartedResolve;
      const putStarted = new Promise((r) => { putStartedResolve = r; });
      const raceStore = {
        async ready() {},
        getSettings() { return { usage: { costEnabled: false, currency: 'CNY', priceTable: {} } }; },
        listUsageSummaries() { return new Map(); },
        getUsageSummary(sid) { return backingMap.get(sid) ?? null; },
        async putUsageSummary(sid, summary) {
          if (sid === 'sess-a') {
            putStartedResolve();
            await new Promise((r) => { releasePut = r; });
          }
          backingMap.set(sid, summary);
          return summary;
        },
        async deleteUsageSummary(sid) {
          return backingMap.delete(sid);
        },
      };

      const aggRace = createUsageAggregator({ store: raceStore, dshHome, persistSummaries: true });
      await aggRace.getOverview({ range: 'all' }, { nowMs });
      const flush1 = aggRace.flushPersistence();
      await putStarted;

      rmSync(fileA);
      await aggRace.getOverview({ range: 'all' }, { nowMs });
      const flush2 = aggRace.flushPersistence();
      releasePut();
      await Promise.all([flush1, flush2]);

      assert.equal(raceStore.getUsageSummary('sess-a'), null);
      aggRace.dispose();
    });
  });
});

// ---------------------------------------------------------------------------
// 套件 4：1000 会话性能基准（硬性红线 < 300ms）
// ---------------------------------------------------------------------------
describe('Suite 4: 1000-Session Cold Scan Performance Benchmark (< 300ms)', () => {
  it('cold-scans 1000 realistic projcache JSON files in < 300ms with exact totals and < 50ms warm/delta queries', async (t) => {
    await withTempDir('tg-m2-bench-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const nowMs = new Date(2026, 11, 14, 14, 0, 0).getTime();
      const recent30Keys = new Set(buildRecentDayKeys(30, nowMs));
      const dayTimestamps = [];
      const dayKeys = [];
      for (let d = 0; d < 90; d += 1) {
        const dt = new Date(nowMs);
        dt.setHours(10, 0, 0, 0);
        dt.setDate(dt.getDate() - d);
        dayTimestamps.push(dt.getTime());
        dayKeys.push(formatLocalDayKey(dt.getTime()));
      }

      const models = ['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash'];
      let expected30d = createZeroBuckets();
      let expectedAll = createZeroBuckets();

      for (let i = 0; i < 1000; i += 1) {
        const dayIdx = i % 90;
        const dayKey = dayKeys[dayIdx];
        const ts = dayTimestamps[dayIdx];
        const model = models[i % models.length];
        const isFallback = i % 10 >= 7; // 700 tiangongUsage + 300 builtin-fallback

        const b = {
          uncachedInputTokens: 200 + (i % 50) * 10,
          outputTokens: 80 + (i % 20) * 5,
          cacheReadTokens: 1000 + (i % 40) * 25,
          cacheWriteTokens: (i % 5) * 20,
        };
        expectedAll = addBuckets(expectedAll, b);
        if (recent30Keys.has(dayKey)) {
          expected30d = addBuckets(expected30d, b);
        }

        const payload = isFallback
          ? {
              version: 7,
              record: {
                identity: { formatVersion: 1, createdAt: ts, cwd: `/repo/proj-${i % 8}`, isSeeded: false, inheritedEventCount: 0 },
                rows: {
                  title: { val: `Legacy Task #${i} - benchmark analysis & diagnostics` },
                  titleInput: { val: { first: { text: `Run verification pass ${i} on module ${i % 12}` } } },
                  tokenUsage: { val: { totals: b } },
                  sessionStats: { val: { turns: 2, steps: 3, llmMs: 1400, toolMs: 250 } },
                  modelSelection: { val: { lastUsed: { provider: 'deepseek', model } } },
                  sessionListMetadata: { val: { lastPromptAt: ts } },
                },
              },
            }
          : {
              version: 7,
              record: {
                identity: { formatVersion: 1, createdAt: ts, cwd: `/repo/proj-${i % 8}`, isSeeded: false, inheritedEventCount: 0 },
                rows: {
                  title: { val: `TianGong Session #${i} - usage projection benchmark` },
                  titleInput: { val: { first: { text: `Inspect code structure and run unit checks for batch ${i}` } } },
                  tiangongUsage: {
                    val: {
                      totals: b,
                      byDay: { [dayKey]: { ...b, steps: 3, turns: 2, llmMs: 1500, toolMs: 300 } },
                      byModel: { [model]: { ...b, steps: 3, llmMs: 1500, toolMs: 300, provider: 'deepseek' } },
                      turns: {
                        '0': { turn: 0, uncachedInputTokens: Math.floor(b.uncachedInputTokens / 2), outputTokens: Math.floor(b.outputTokens / 2), cacheReadTokens: Math.floor(b.cacheReadTokens / 2), cacheWriteTokens: 0, steps: 1, retries: 0, llmMs: 700, toolMs: 100, model, provider: 'deepseek', dayKey, startedAt: ts, endedAt: ts + 800 },
                        '1': { turn: 1, uncachedInputTokens: b.uncachedInputTokens - Math.floor(b.uncachedInputTokens / 2), outputTokens: b.outputTokens - Math.floor(b.outputTokens / 2), cacheReadTokens: b.cacheReadTokens - Math.floor(b.cacheReadTokens / 2), cacheWriteTokens: b.cacheWriteTokens, steps: 2, retries: 0, llmMs: 800, toolMs: 200, model, provider: 'deepseek', dayKey, startedAt: ts + 1000, endedAt: ts + 2000 },
                      },
                      lastTurn: 1,
                      lastActivityAt: ts + 2000,
                    },
                  },
                  contextPressure: { val: { surfaceTokens: 36000, contextWindow: 128000, pressureTokens: 36000 } },
                  contextBreakdown: { val: { systemTokens: 3200, toolsTokens: 4800, messageTokens: 28000 } },
                },
              },
            };

        writeFileSync(join(sessionsDir, `session-${String(i).padStart(4, '0')}.json`), JSON.stringify(payload), 'utf8');
      }

      const store = createTiangongStoreController(null, { dshHome, memoryOnly: true });
      await store.ready();
      const agg = createUsageAggregator({ store, dshHome });

      // 冷启动首次全扫描（30d）
      const tCold0 = performance.now();
      const coldOverview = await agg.getOverview({ range: '30d' }, { nowMs });
      const coldElapsedMs = performance.now() - tCold0;

      assert.equal(coldOverview.summary.totalIndexedSessions, 1000);
      assert.equal(coldOverview.meta.cacheHits, 0);
      assert.equal(coldOverview.meta.cacheMisses, 1000);
      assert.deepEqual(coldOverview.summary.totals, expected30d);
      assert.ok(coldElapsedMs < 300, `Cold scan of 1000 sessions took ${coldElapsedMs.toFixed(2)}ms (must be < 300ms)`);

      // 热查询二次 getOverview（all）
      const tWarm0 = performance.now();
      const warmOverview = await agg.getOverview({ range: 'all' }, { nowMs });
      const warmElapsedMs = performance.now() - tWarm0;
      assert.equal(warmOverview.meta.cacheHits, 1000);
      assert.equal(warmOverview.meta.cacheMisses, 0);
      assert.deepEqual(warmOverview.summary.totals, expectedAll);
      assert.ok(warmElapsedMs < 50, `Warm query of 1000 sessions took ${warmElapsedMs.toFixed(2)}ms (must be < 50ms)`);

      // 单文件增量变更（修改 session-0000.json）
      const targetFile = join(sessionsDir, 'session-0000.json');
      const parsed0 = JSON.parse(readFileSync(targetFile, 'utf8'));
      const deltaInput = 777;
      parsed0.record.rows.tiangongUsage.val.totals.uncachedInputTokens += deltaInput;
      parsed0.record.rows.tiangongUsage.val.byDay[dayKeys[0]].uncachedInputTokens += deltaInput;
      parsed0.record.rows.tiangongUsage.val.byModel[models[0]].uncachedInputTokens += deltaInput;
      writeFileSync(targetFile, JSON.stringify(parsed0), 'utf8');
      const bumpedSec = Math.floor(Date.now() / 1000) + 20;
      utimesSync(targetFile, bumpedSec, bumpedSec);

      const tDelta0 = performance.now();
      const deltaOverview = await agg.getOverview({ range: '30d' }, { nowMs });
      const deltaElapsedMs = performance.now() - tDelta0;
      assert.equal(deltaOverview.meta.cacheHits, 999);
      assert.equal(deltaOverview.meta.cacheMisses, 1);
      assert.deepEqual(deltaOverview.summary.totals, {
        ...expected30d,
        uncachedInputTokens: expected30d.uncachedInputTokens + deltaInput,
      });
      assert.ok(deltaElapsedMs < 50, `Single-file delta update took ${deltaElapsedMs.toFixed(2)}ms (must be < 50ms)`);

      t.diagnostic(`1000-session benchmark: cold=${coldElapsedMs.toFixed(2)}ms (internal=${coldOverview.meta.elapsedMs}ms), warm=${warmElapsedMs.toFixed(2)}ms, delta=${deltaElapsedMs.toFixed(2)}ms`);

      agg.dispose();
      await store.dispose();
    });
  });
});

// ---------------------------------------------------------------------------
// 套件 5：Usage RPC 与 Carrier 安全边界
// ---------------------------------------------------------------------------
describe('Suite 5: Usage RPC Dispatch & Loopback Carrier Guards', () => {
  it('dispatches usage.overview/today/sessionDetail/refresh over carrier, enforces 403 non-loopback, handles cancel & redaction', async () => {
    await withTempDir('tg-m2-rpc-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const nowMs = new Date(2026, 11, 14, 12, 0, 0).getTime();
      const todayKey = formatLocalDayKey(nowMs);
      writeFileSync(join(sessionsDir, 'rpc-sess-1.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 5000, cwd: 'C:/repo/rpc' },
          rows: {
            title: { val: 'RPC Session' },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 400, outputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 400, outputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 800, toolMs: 100 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 400, outputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 0, steps: 1, llmMs: 800, toolMs: 100, provider: 'deepseek' } },
                turns: { '0': { turn: 0, uncachedInputTokens: 400, outputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 0, steps: 1, retries: 0, llmMs: 800, toolMs: 100, model: 'deepseek-chat', dayKey: todayKey, startedAt: nowMs - 2000, endedAt: nowMs - 1000 } },
                lastActivityAt: nowMs - 1000,
              },
            },
          },
        },
      }), 'utf8');

      const store = createTiangongStoreController(null, { dshHome, memoryOnly: true });
      await store.ready();
      const agg = createUsageAggregator({ store, dshHome });
      const ctx = createMockHostContext({ withEffect: true });
      const disposeRpc = installUsageRpc(ctx, { usageAggregator: agg });

      const route = ctx.routes.get('/api/tiangong-dsh/usage');
      assert.ok(route);

      const clientConn = {
        rpc: {
          async call(carrierPath, endpoint, callPayload, signal) {
            assert.equal(carrierPath, '/api');
            const target = ctx.routes.get(`/api/${endpoint}`);
            const res = await target.fetch(makeMockRequest({
              host: '127.0.0.1:9863',
              origin: 'http://127.0.0.1:9863',
              body: makeRpcEnvelope(endpoint, callPayload.method, callPayload.payload, 'rpc-u-1'),
              signal,
            }));
            assert.equal(res.status, 200);
            const env = await res.json();
            return env.result;
          },
        },
      };

      const ov = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.overview, { range: '7d', nowMs });
      assert.equal(ov.ok, true);
      assert.equal(ov.value.summary.totalTokens, 1350);

      const td = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.today, { nowMs });
      assert.equal(td.ok, true);
      assert.equal(td.value.totalTokens, 1350);

      const det = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.sessionDetail, { sessionId: 'rpc-sess-1', nowMs });
      assert.equal(det.ok, true);
      assert.equal(det.value.sessionId, 'rpc-sess-1');

      const missing = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.sessionDetail, { sessionId: 'nope', nowMs });
      assert.equal(missing.ok, false);
      assert.equal(missing.error.code, USAGE_ERROR_CODES.NOT_FOUND);

      const invalidId = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.sessionDetail, { sessionId: '../escape' });
      assert.equal(invalidId.ok, false);
      assert.equal(invalidId.error.code, USAGE_ERROR_CODES.VALIDATION);

      const ref = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.refresh, { range: '30d', nowMs });
      assert.equal(ref.ok, true);
      assert.equal(ref.value.refreshed, true);
      assert.equal(ref.value.today.totalTokens, 1350);

      const unknown = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, 'usage.bogus', {});
      assert.equal(unknown.ok, false);
      assert.equal(unknown.error.code, USAGE_ERROR_CODES.UNKNOWN_METHOD);

      // 已取消 AbortSignal -> tiangong/cancelled
      const ac = new AbortController();
      ac.abort();
      const cancelled = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.overview, {}, ac.signal);
      assert.equal(cancelled.ok, false);
      assert.equal(cancelled.error.code, USAGE_ERROR_CODES.CANCELLED);

      // 非 loopback Origin / Host -> 403
      const badOriginRes = await route.fetch(makeMockRequest({
        host: '127.0.0.1:9863',
        origin: 'https://evil.example',
        body: makeRpcEnvelope('tiangong-dsh/usage', USAGE_RPC_METHODS.today, {}),
      }));
      assert.equal(badOriginRes.status, 403);

      const badHostRes = await route.fetch(makeMockRequest({
        host: 'evil.example:9863',
        origin: null,
        body: makeRpcEnvelope('tiangong-dsh/usage', USAGE_RPC_METHODS.today, {}),
      }));
      assert.equal(badHostRes.status, 403);

      // 错误消息中包含疑似凭据时必须脱敏
      const secret = makeTestCredentials().sk;
      const throwingHandler = createUsageRpcHandler({
        usageAggregator: {
          async getToday() {
            throw new Error(`boom with ${secret}`);
          },
        },
      });
      const errResp = await throwingHandler(USAGE_RPC_METHODS.today, {});
      assert.equal(errResp.ok, false);
      assert.equal(errResp.error.message.includes(secret), false);
      assert.match(errResp.error.message, /\[已脱敏:/);

      // M5: 严格拦截 .. / . / __proto__ / constructor / Windows 盘符别名 C: / ADS : / Bidi 控制符
      for (const badId of ['..', '.', '__proto__', 'constructor', 'C:rpc-sess-1', 'foo:bar', 'bad\u202eid']) {
        assert.equal(isValidUsageSessionId(badId), false);
        const badRes = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.sessionDetail, { sessionId: badId });
        assert.equal(badRes.ok, false, `sessionId=${JSON.stringify(badId)} must fail`);
        assert.equal(badRes.error.code, USAGE_ERROR_CODES.VALIDATION);
      }

      // m6 & R2-m1: resolveTimeOptions 拒绝 boolean/null/'' 与越界 nowMs=1e20（不得产生 1970-01-01 或 NaN-NaN-NaN 热力图塌缩）
      const boolNowRes = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.today, { nowMs: true });
      assert.equal(boolNowRes.ok, true);
      assert.equal(boolNowRes.value.dayKey, formatLocalDayKey(Date.now()));

      const extremeNowOv = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.overview, { range: '7d', nowMs: 1e20 });
      assert.equal(extremeNowOv.ok, true);
      assert.equal(extremeNowOv.value.heatmap.days.length, HEATMAP_DAYS);
      for (const dayEntry of extremeNowOv.value.heatmap.days) {
        assert.match(dayEntry.dayKey, /^\d{4}-\d{2}-\d{2}$/);
      }

      disposeRpc();
      disposeRpc(); // 幂等
      assert.equal(ctx.routes.size, 0);
      agg.dispose();
      await store.dispose();
    });
  });
});

// ---------------------------------------------------------------------------
// 套件 6：Host 总集成（延迟投影注入、Promise handle 早退回收、设置热联动、零残留）
// ---------------------------------------------------------------------------
describe('Suite 6: Host Total Integration & Zero-Residue Disposal', () => {
  it('registers tiangongUsage projection via delayed ctx.inject, shares store across settings & usage RPCs, and disposes cleanly', async () => {
    await withTempDir('tg-m2-host-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const nowMs = new Date(2026, 11, 14, 13, 0, 0).getTime();
      const todayKey = formatLocalDayKey(nowMs);
      writeFileSync(join(sessionsDir, 'host-sess-1.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 1000, cwd: 'C:/repo/host' },
          rows: {
            title: { val: 'Host Integration Session' },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 1000, toolMs: 0 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 1000, toolMs: 0, provider: 'deepseek' } },
                turns: { '0': { turn: 0, uncachedInputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, retries: 0, llmMs: 1000, toolMs: 0, model: 'deepseek-chat', dayKey: todayKey } },
                lastActivityAt: nowMs,
              },
            },
          },
        },
      }), 'utf8');

      const registeredProjections = [];
      let projDisposeCount = 0;
      const mockSessionProjections = {
        register(def) {
          registeredProjections.push(def);
          return Promise.resolve({
            dispose() {
              projDisposeCount += 1;
              const idx = registeredProjections.indexOf(def);
              if (idx >= 0) registeredProjections.splice(idx, 1);
            },
          });
        },
      };

      const ctx = createMockHostContext({
        withEffect: true,
        services: { __useDelayedInject: true },
      });

      const ret = applyHostPlugin(ctx, { dshHome, memoryOnly: true });
      assert.equal(ret, undefined);
      assert.equal(ctx.effectRunners.length, 2);
      assert.equal(ctx.routes.size, 7);
      assert.ok(ctx.routes.has('/api/tiangong-dsh/probe'));
      assert.ok(ctx.routes.has('/api/tiangong-dsh/memory'));
      assert.ok(ctx.routes.has('/api/tiangong-dsh/settings'));
      assert.ok(ctx.routes.has('/api/tiangong-dsh/usage'));
      assert.ok(ctx.routes.has('/api/tiangong-dsh/dev-servers'));
      assert.ok(ctx.routes.has('/api/tiangong-dsh/guards'));
      assert.ok(ctx.routes.has('/api/tiangong-dsh/engineering'));
      assert.equal(registeredProjections.length, 0);

      // 延迟注入 sessionProjections
      ctx.triggerInject('sessionProjections', mockSessionProjections);
      await flushAsync(4);
      assert.equal(registeredProjections.length, 1);
      assert.equal(registeredProjections[0].key, 'tiangongUsage');
      assert.equal(registeredProjections[0].stateVersion, USAGE_PROJECTION_VERSION);
      assert.equal(registeredProjections[0].wire.summary, false);

      const callHostRoute = async (endpoint, method, payload) => {
        const route = ctx.routes.get(`/api/${endpoint}`);
        const res = await route.fetch(makeMockRequest({
          host: '127.0.0.1:9863',
          body: makeRpcEnvelope(endpoint, method, payload),
        }));
        return (await res.json()).result;
      };

      // 默认 costEnabled: false
      const beforeCost = await callHostRoute('tiangong-dsh/usage', 'usage.overview', { range: '7d', nowMs });
      assert.equal(beforeCost.ok, true);
      assert.equal(beforeCost.value.summary.cost.enabled, false);
      assert.equal(beforeCost.value.summary.cost.totalCost, null);

      // 通过 /settings RPC 修改 costEnabled = true，同一 store 驱动的 usage.overview 必须立即反映估算成本
      const upd = await callHostRoute('tiangong-dsh/settings', 'settings.update', { usage: { costEnabled: true } });
      assert.equal(upd.ok, true);
      assert.equal(upd.value.settings.usage.costEnabled, true);

      const afterCost = await callHostRoute('tiangong-dsh/usage', 'usage.overview', { range: '7d', nowMs });
      assert.equal(afterCost.ok, true);
      assert.equal(afterCost.value.summary.cost.enabled, true);
      // 1M * 2.0 + 0.5M * 3.0 = 3.5 CNY
      assert.equal(afterCost.value.summary.cost.totalCost, 3.5);

      await ctx.dispose();
      assert.equal(ctx.routes.size, 0);
      assert.equal(registeredProjections.length, 0);
      assert.equal(projDisposeCount, 1);

      // 早退清理：Promise<ProjectionHandle> 在 dispose() 之后才 resolve 时，仍必须自动回收 handle
      let lateDisposed = false;
      let resolveLateReg;
      const lateProjSvc = {
        register() {
          return new Promise((r) => {
            resolveLateReg = r;
          });
        },
      };
      const noEffectCtx = createMockHostContext({
        withEffect: false,
        services: { sessionProjections: lateProjSvc },
      });
      const stopSync = installTiangongUsageProjection(noEffectCtx);
      stopSync();
      resolveLateReg({
        dispose() {
          lateDisposed = true;
        },
      });
      await flushAsync(4);
      assert.equal(lateDisposed, true);

      // 无 ctx.effect 时 applyHostPlugin 返回同步清理函数，清理全部 4 个路由与投影
      let syncProjDisposed = false;
      const syncHostCtx = createMockHostContext({
        withEffect: false,
        services: {
          sessionProjections: {
            register() {
              return () => {
                syncProjDisposed = true;
              };
            },
          },
        },
      });
      const stopAllHost = applyHostPlugin(syncHostCtx, { dshHome, memoryOnly: true });
      assert.equal(typeof stopAllHost, 'function');
      assert.equal(syncHostCtx.routes.size, 7);
      await stopAllHost();
      assert.equal(syncHostCtx.routes.size, 0);
      assert.equal(syncProjDisposed, true);

      // m4: installDefaultUsageRuntime 在 installUsageRpc 抛错回滚时必须置 localDisposed=true，防止延迟 inject 回调泄漏投影
      const failingCtx = createMockHostContext({
        withEffect: false,
        services: { __useDelayedInject: true },
      });
      const origRegister = failingCtx.connection.fetch.register;
      failingCtx.connection.fetch.register = (route) => {
        if (route.path === '/api/tiangong-dsh/usage') {
          throw new Error('simulated usage rpc mount failure');
        }
        return origRegister(route);
      };
      let capturedInjectCb = null;
      failingCtx.inject = (_deps, cb) => {
        capturedInjectCb = cb;
        return { dispose() {} };
      };
      const lateRegistered = [];
      assert.throws(
        () => installDefaultUsageRuntime(failingCtx, { dshHome, memoryOnly: true }),
        /simulated usage rpc mount failure/,
      );
      assert.equal(typeof capturedInjectCb, 'function');
      capturedInjectCb({
        get: (k) => (k === 'sessionProjections'
          ? {
              register(def) {
                lateRegistered.push(def);
                return () => {};
              },
            }
          : undefined),
      });
      assert.equal(lateRegistered.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// 套件 7：Client M2 全套槽位与交互端到端测试（加载真实 lib/client.js）
// ---------------------------------------------------------------------------
describe('Suite 7: Client M2 Full Slots & E2E Interactions (lib/client.js)', () => {
  it('verifies UsageTab, SettingsSection price editor, RightContextTab, TurnTailBar, SidebarTrailing and zero-residue dispose()', async () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { spec, exportsObj, requiredIds } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    assert.equal(spec.id, PACKAGE_NAME);
    assert.deepEqual([...new Set(requiredIds)], ['react']);
    assert.equal(exportsObj.name, CLIENT_PLUGIN_NAME);

    // 1. 构造响应式 mock projection store 供 RightContextTab 与 TurnTailBar 使用
    const projectionData = new Map();
    const projListeners = new Set();
    const emitProj = () => {
      for (const l of [...projListeners]) l();
    };
    const useProjection = (key) => React.useSyncExternalStore(
      (listener) => {
        projListeners.add(listener);
        return () => projListeners.delete(listener);
      },
      () => projectionData.get(key),
    );

    // 2. 构造交互式 mock Host RPC 服务状态
    let serverSettings = createDefaultSettings();
    let overviewMode = 'normal'; // 'normal' | 'empty-filter' | 'error' | 'delayed'
    let delayedResolve = null;
    let todayTokensValue = 9_500;
    let todayFail = false;

    const nowMs = Date.now();
    const heatmapDays = buildRecentDayKeys(HEATMAP_DAYS, nowMs).map((dayKey, idx) => ({
      dayKey,
      uncachedInputTokens: idx === 89 ? 3000 : (idx % 10 === 0 ? 1000 : 0),
      cacheReadTokens: idx === 89 ? 6000 : (idx % 10 === 0 ? 2000 : 0),
      cacheWriteTokens: 0,
      outputTokens: idx === 89 ? 500 : (idx % 10 === 0 ? 200 : 0),
      totalTokens: idx === 89 ? 9500 : (idx % 10 === 0 ? 3200 : 0),
      sessionCount: idx === 89 || idx % 10 === 0 ? 1 : 0,
      level: idx === 89 ? 4 : (idx % 10 === 0 ? 2 : 0),
    }));

    const buildOverviewPayload = (query) => {
      const costEnabled = Boolean(serverSettings.usage.costEnabled);
      const currency = serverSettings.usage.currency;
      const byModelBuckets = {
        'deepseek-chat': { uncachedInputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, outputTokens: 50_000 },
        'custom-unpriced-model': { uncachedInputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5_000 },
      };
      const filteredBuckets = query?.model
        ? { [query.model]: byModelBuckets[query.model] || createZeroBuckets() }
        : byModelBuckets;

      if (query?.query === 'zero-match-xyz') {
        return {
          range: query.range || '7d',
          sortBy: query.sortBy || 'tokens',
          query: query.query,
          model: query.model || '',
          currency,
          costEnabled,
          summary: {
            totals: createZeroBuckets(),
            totalTokens: 0,
            promptTokens: 0,
            sessionCount: 0,
            activeSessionCount: 0,
            totalIndexedSessions: 2,
            turnCount: 0,
            stepCount: 0,
            llmMs: 0,
            toolMs: 0,
            cacheHitRate: null,
            cost: { enabled: costEnabled, currency, estimated: costEnabled, partial: false, totalCost: costEnabled ? 0 : null, unpricedModels: [] },
          },
          heatmap: { days: heatmapDays.map((d) => ({ ...d, totalTokens: 0, level: 0 })), maxTokens: 0, totalTokens: 0, activeDays: 0 },
          models: [],
          sessions: { items: [], totalMatched: 0, totalInRange: 2, offset: 0, limit: 50 },
          meta: { generatedAt: nowMs, elapsedMs: 12, cacheHits: 2, cacheMisses: 0, fallbackSessions: 0 },
        };
      }

      const costEval = estimateByModelCost(filteredBuckets, serverSettings.usage);
      let totals = createZeroBuckets();
      for (const b of Object.values(filteredBuckets)) totals = addBuckets(totals, b);
      const totalTokens = sumTotalTokens(totals);

      const allItems = [
        {
          sessionId: 'sess-alpha',
          title: 'Alpha Architecture Review',
          firstPrompt: 'Review projection invariants',
          createdAt: nowMs - 7200_000,
          lastActivityAt: nowMs - 60_000,
          cwd: '/repo/alpha',
          source: 'tiangongUsage',
          primaryModel: 'deepseek-chat',
          models: ['deepseek-chat'],
          totals: byModelBuckets['deepseek-chat'],
          totalTokens: 350_000,
          cacheHitRate: 200_000 / 300_000,
          turnCount: 4,
          stepCount: 7,
          llmMs: 4200,
          toolMs: 800,
          cost: costEnabled ? costEval.byModelCost['deepseek-chat']?.cost ?? null : null,
          costPartial: false,
        },
        {
          sessionId: 'sess-beta',
          title: 'Beta Experimental Model',
          firstPrompt: 'Test unpriced fallback',
          createdAt: nowMs - 86400_000,
          lastActivityAt: nowMs - 120_000,
          cwd: '/repo/beta',
          source: 'builtin-fallback',
          primaryModel: 'custom-unpriced-model',
          models: ['custom-unpriced-model'],
          totals: byModelBuckets['custom-unpriced-model'],
          totalTokens: 15_000,
          cacheHitRate: 0,
          turnCount: 1,
          stepCount: 2,
          llmMs: 900,
          toolMs: 0,
          cost: null,
          costPartial: costEnabled,
        },
      ];
      const items = query?.model ? allItems.filter((it) => it.models.includes(query.model)) : allItems;

      return {
        range: query.range || '7d',
        sortBy: query.sortBy || 'tokens',
        query: query.query || '',
        model: query.model || '',
        currency,
        costEnabled,
        summary: {
          totals,
          totalTokens,
          promptTokens: totals.uncachedInputTokens + totals.cacheReadTokens + totals.cacheWriteTokens,
          sessionCount: items.length,
          activeSessionCount: items.length,
          totalIndexedSessions: 2,
          turnCount: items.reduce((a, b) => a + b.turnCount, 0),
          stepCount: items.reduce((a, b) => a + b.stepCount, 0),
          llmMs: 5100,
          toolMs: 800,
          cacheHitRate: (totals.uncachedInputTokens + totals.cacheReadTokens + totals.cacheWriteTokens) > 0
            ? totals.cacheReadTokens / (totals.uncachedInputTokens + totals.cacheReadTokens + totals.cacheWriteTokens)
            : null,
          cost: {
            enabled: costEval.enabled,
            currency: costEval.currency,
            estimated: costEval.estimated,
            partial: costEval.partial,
            totalCost: costEval.totalCost,
            pricedTokens: costEval.pricedTokens,
            unpricedTokens: costEval.unpricedTokens,
            unpricedModels: costEval.unpricedModels,
          },
        },
        heatmap: { days: heatmapDays, maxTokens: 9500, totalTokens: 35100, activeDays: 9 },
        models: [
          {
            model: 'deepseek-chat',
            provider: 'deepseek',
            totals: byModelBuckets['deepseek-chat'],
            totalTokens: 350_000,
            share: 350_000 / 365_000,
            cacheHitRate: 200_000 / 300_000,
            steps: 7,
            llmMs: 4200,
            toolMs: 800,
            cost: costEnabled ? estimateByModelCost({ 'deepseek-chat': byModelBuckets['deepseek-chat'] }, serverSettings.usage).totalCost : null,
            priced: costEnabled,
          },
          {
            model: 'custom-unpriced-model',
            provider: 'custom',
            totals: byModelBuckets['custom-unpriced-model'],
            totalTokens: 15_000,
            share: 15_000 / 365_000,
            cacheHitRate: 0,
            steps: 2,
            llmMs: 900,
            toolMs: 0,
            cost: null,
            priced: false,
          },
        ],
        sessions: { items, totalMatched: items.length, totalInRange: 2, offset: 0, limit: 50 },
        meta: { generatedAt: nowMs, elapsedMs: 14, cacheHits: 2, cacheMisses: 0, fallbackSessions: 1 },
      };
    };

    const ctx = createMockClientContext({
      async rpcHandler(_carrierPath, _endpoint, callPayload) {
        const { method, payload } = callPayload || {};
        if (method === 'probe.status') {
          return {
            ok: true,
            value: {
              packageName: PACKAGE_NAME,
              version: '0.1.0-alpha.0',
              pluginId: 'tiangong',
              nodeVersion: process.versions.node,
              upstreamModulesCount: 13,
              dshServices: { connection: true, tools: true, sessionProjections: true },
              timestamp: new Date(nowMs).toISOString(),
            },
          };
        }
        if (method === 'settings.get') {
          return { ok: true, value: { settings: structuredClone(serverSettings), legacyStatus: { exists: false, readable: false } } };
        }
        if (method === 'settings.update') {
          serverSettings = normalizeSettings(payload, serverSettings, { strict: true });
          return { ok: true, value: { settings: structuredClone(serverSettings), legacyStatus: { exists: false, readable: false } } };
        }
        if (method === 'settings.reset') {
          serverSettings = createDefaultSettings();
          return { ok: true, value: { settings: structuredClone(serverSettings), legacyStatus: { exists: false, readable: false } } };
        }
        if (method === 'usage.today') {
          if (todayFail) {
            return { ok: false, error: { code: 'tiangong/unreachable', message: 'today failed' } };
          }
          return {
            ok: true,
            value: {
              dayKey: heatmapDays[89].dayKey,
              totals: { uncachedInputTokens: 3000, outputTokens: 500, cacheReadTokens: 6000, cacheWriteTokens: 0 },
              totalTokens: todayTokensValue,
              sessionCount: 1,
              turnCount: 2,
              stepCount: 3,
              cacheHitRate: 0.66,
              cost: { enabled: serverSettings.usage.costEnabled, currency: serverSettings.usage.currency, estimated: serverSettings.usage.costEnabled, partial: false, totalCost: null, unpricedModels: [] },
              generatedAt: nowMs,
            },
          };
        }
        if (method === 'usage.overview') {
          if (overviewMode === 'error') {
            return { ok: false, error: { code: 'tiangong/unreachable', message: 'Simulated usage offline' } };
          }
          if (overviewMode === 'delayed') {
            await new Promise((r) => {
              delayedResolve = r;
            });
          }
          return { ok: true, value: buildOverviewPayload(payload) };
        }
        return { ok: true, value: {} };
      },
    });

    exportsObj.apply(ctx);

    // 验证所有 M2 新增槽位已注册
    assert.equal(ctx.registeredSlots.get('main')?.length, 1);
    assert.equal(ctx.registeredSlots.get('settings.section')?.length, 1);
    assert.equal(ctx.registeredSlots.get('sidebar.panellist.trailing')?.length, 1);
    assert.equal(ctx.registeredSlots.get('sidebar.right.pane.tab')?.length, 1);
    assert.equal(ctx.registeredSlots.get('sidebar.right.pane.tab.title')?.length, 1);
    assert.equal(ctx.registeredSlots.get('conversation.chat.turnTail')?.length, 1);
    assert.equal(ctx.sidebarRightTabsList.length, 1);
    assert.equal(ctx.sidebarRightTabsList[0].id, SLOTS.rightTabId);
    assert.equal(ctx.sidebarRightTabsList[0].kind, SLOTS.rightTabKind);
    assert.equal(ctx.sidebarRightTabsList[0].title(), zhDict['contextTab.title']);

    // A. SidebarTrailing（todayTokens 模式：先 0 隐藏 -> 9500 显示 9.5k -> 失败隐藏 -> narrow 隐藏）
    const trailingEntry = ctx.registeredSlots.get('sidebar.panellist.trailing')[0];
    todayTokensValue = 0;
    const trailingZero = mount(() => React.createElement(trailingEntry.component, { wide: true, active: false }));
    await flushAsync();
    assert.equal(trailingZero.getTree(), null);
    trailingZero.unmount();

    const todayCallsBeforeFail = ctx.rpcCalls.filter((c) => c.payload?.method === 'usage.today').length;
    todayFail = true;
    const trailingFail = mount(() => React.createElement(trailingEntry.component, { wide: true, active: false }));
    await flushAsync();
    assert.equal(
      ctx.rpcCalls.filter((c) => c.payload?.method === 'usage.today').length,
      todayCallsBeforeFail + 1,
      'todayTokens effect must refresh usage.today on failure rather than staying locked by ensureLoaded',
    );
    assert.equal(trailingFail.getTree(), null);
    trailingFail.unmount();
    todayFail = false;

    // 同一 ctx 上恢复为 9500 后重挂即可直接恢复显示 9.5k，无需新建 fresh context；随后再触发失败刷新必须隐藏脏值
    todayTokensValue = 9500;
    let trailingRecProps = { wide: true, active: true };
    const trailingRecovered = mount(() => React.createElement(trailingEntry.component, trailingRecProps));
    await waitFor(() => trailingRecovered.getText().includes('9.5k'));
    assert.equal(trailingRecovered.getText(), '9.5k');
    todayFail = true;
    trailingRecProps = { wide: false, active: true };
    trailingRecovered.rerender();
    trailingRecProps = { wide: true, active: true };
    trailingRecovered.rerender();
    await waitFor(() => trailingRecovered.getTree() === null);
    assert.equal(trailingRecovered.getTree(), null, 'failed refresh after ready state must hide stale badge');
    trailingRecovered.unmount();
    todayFail = false;

    // 新挂载一个 fresh context 来测 non-zero todayTokens（不带 dayKey 的兼容响应与 wide=false 隐藏）
    todayTokensValue = 9500;
    const trailingCtx2 = createMockClientContext({
      rpcHandler: async (_cp, _ep, cp) => {
        if (cp?.method === 'settings.get') return { ok: true, value: { settings: structuredClone(serverSettings) } };
        if (cp?.method === 'usage.today') return { ok: true, value: { totalTokens: 9500 } };
        return { ok: true, value: {} };
      },
    });
    exportsObj.apply(trailingCtx2);
    const trailing2 = trailingCtx2.registeredSlots.get('sidebar.panellist.trailing')[0];
    const trailingNarrow = mount(() => React.createElement(trailing2.component, { wide: false, active: true }));
    await flushAsync();
    assert.equal(trailingNarrow.getTree(), null);
    trailingNarrow.unmount();

    const trailingActive = mount(() => React.createElement(trailing2.component, { wide: true, active: true }));
    await waitFor(() => trailingActive.getText().includes('9.5k'));
    assert.equal(trailingActive.getText(), '9.5k');
    trailingActive.unmount();
    trailingCtx2.dispose();

    // B. UsageTab（挂载主面板 + 协同 SidebarTrailing，验证 KPI / 90 天 SVG 热力图 / 模型筛选 / 零匹配清除筛选 / 成本关闭不显示 $0.00 / 错误重试 / onTodaySync / 打开会话）
    const mainEntry = ctx.registeredSlots.get('main')[0];
    const trailingLive = mount(() => React.createElement(trailingEntry.component, { wide: true, active: false }));
    const mainView = mount(() => mainEntry.meta.inject().renderPanel());

    await waitFor(() => mainView.getText().includes('Alpha Architecture Review'));
    const mainText = mainView.getText();
    assert.ok(mainText.includes('365k'), 'KPI total tokens should display 365k');
    assert.ok(mainText.includes('成本估算已关闭'), 'Cost disabled hint must appear');
    assert.equal(mainText.includes('$0.00') || mainText.includes('¥0.00'), false, 'Must never render fake $0.00/¥0.00 when costEnabled is false');

    // 验证 onTodaySync 已将 heatmap 末日 9500 tokens 同步到 SidebarTrailing
    await waitFor(() => trailingLive.getText().includes('9.5k'));
    assert.equal(trailingLive.getText(), '9.5k');

    // 验证会话行模型徽章具备 title 属性（Major-7）
    assert.ok(
      mainView.findAll((n) => n.type === 'span' && n.props?.className === 'tg-dsh-badge' && n.props?.title === 'deepseek-chat').length >= 1,
    );

    // 验证 90 天 SVG 热力图含 90 个日格、role="group"（Minor-6）并支持点击选日
    const heatmapSvgs = mainView.findAll((n) => n.type === 'svg' && String(n.props?.className || '').includes('tg-dsh-heatmapSvg'));
    assert.equal(heatmapSvgs.length, 1);
    assert.equal(heatmapSvgs[0].props.role, 'group');
    const heatCells = mainView.findAll((n) => n.type === 'rect' && String(n.props?.className || '').includes('tg-dsh-heatCell'));
    assert.equal(heatCells.length, 90);
    heatCells[89].props.onClick();
    assert.ok(mainView.getText().includes(heatmapDays[89].dayKey));
    assert.ok(mainView.getText().includes('9,500'));

    // 点击模型分布行筛选，再次点击清除模型筛选
    const modelRows = mainView.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('tg-dsh-modelRow'));
    assert.equal(modelRows.length, 2);
    modelRows[0].props.onClick();
    await waitFor(() => !mainView.getText().includes('Beta Experimental Model'));
    assert.ok(mainView.getText().includes('Alpha Architecture Review'));
    assert.ok(mainView.getText().includes('已筛选'));

    const modelRowsAgain = mainView.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('tg-dsh-modelRow'));
    modelRowsAgain[0].props.onClick();
    await waitFor(() => mainView.getText().includes('Beta Experimental Model'));

    // 时间范围切换（今日 1d -> 全部 all）与排序选择器切换
    const rangeAllBtn = mainView.findAll((n) => n.type === 'button' && n.props?.['aria-pressed'] === false && mainView.getText(n) === '全部')[0];
    assert.ok(rangeAllBtn);
    rangeAllBtn.props.onClick();
    await waitFor(() => ctx.rpcCalls.some((c) => c.payload?.method === 'usage.overview' && c.payload?.payload?.range === 'all'));

    const sortSelect = mainView.findAll((n) => n.type === 'select' && String(n.props?.className || '').includes('tg-dsh-select'))[0];
    assert.ok(sortSelect);
    sortSelect.props.onChange({ target: { value: 'recent' } });
    await waitFor(() => ctx.rpcCalls.some((c) => c.payload?.method === 'usage.overview' && c.payload?.payload?.sortBy === 'recent'));

    // 切到「记忆管理」页签再切回「用量洞察」验证组件切换钩子清理无报错
    const memoryTabBtn = mainView.findAll((n) => n.type === 'button' && n.props?.id === 'tg-dsh-tab-memory')[0];
    assert.ok(memoryTabBtn);
    memoryTabBtn.props.onClick();
    await waitFor(() => mainView.getText().includes('天工记忆库'));
    const usageTabBtn = mainView.findAll((n) => n.type === 'button' && n.props?.id === 'tg-dsh-tab-usage')[0];
    usageTabBtn.props.onClick();
    await waitFor(() => mainView.getText().includes('Alpha Architecture Review'));

    // 空筛选零结果 -> 展示救援按钮「清除筛选」-> 点击恢复正常
    const searchInputs = mainView.findAll((n) => n.type === 'input' && n.props?.type === 'search');
    assert.equal(searchInputs.length, 1);
    searchInputs[0].props.onChange({ target: { value: 'zero-match-xyz' } });
    searchInputs[0].props.onKeyDown({ key: 'Enter', target: { value: 'zero-match-xyz' } });
    await waitFor(() => mainView.getText().includes('当前筛选条件无匹配会话'));

    const clearFilterBtn = mainView.findAll((n) =>
      n.type === 'button' && mainView.getText(n) === '清除筛选')[0];
    assert.ok(clearFilterBtn);
    clearFilterBtn.props.onClick();
    await waitFor(() => mainView.getText().includes('Beta Experimental Model'));

    // 点击「打开会话」调用 sessions.open + layout.selectPanel(null)
    const openSessBtns = mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '打开会话');
    assert.ok(openSessBtns.length >= 1);
    openSessBtns[0].props.onClick();
    assert.deepEqual(ctx.openedSessions, ['sess-alpha']);
    assert.ok(ctx.selectPanelCalls.includes(null));

    const sessionsView = ctx.get('sessions');
    const originalOpen = sessionsView.open;
    const panelCount = ctx.selectPanelCalls.length;
    sessionsView.open = async () => { throw new Error('missing'); };
    await openSessBtns[0].props.onClick();
    await waitFor(() => mainView.getText().includes('无法打开该会话'));
    assert.equal(ctx.selectPanelCalls.length, panelCount);
    sessionsView.open = originalOpen;

    // 错误态（保留已加载现场 KPI/排行）+ 真实重试等待错误横幅消失
    overviewMode = 'error';
    const refreshBtn = mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '刷新')[0];
    refreshBtn.props.onClick();
    await waitFor(() => mainView.getText().includes('加载用量统计失败'));
    assert.ok(mainView.getText().includes('365k'), 'already-loaded KPI must stay visible beneath error banner');
    assert.ok(mainView.getText().includes('Alpha Architecture Review'));

    overviewMode = 'normal';
    const retryBtn = mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '重试')[0];
    assert.ok(retryBtn);
    retryBtn.props.onClick();
    await waitFor(() => !mainView.getText().includes('加载用量统计失败') && mainView.getText().includes('365k'));

    // 180ms 防闪烁延迟验证：延迟 > 180ms 后出现加载提示，完成后消失
    overviewMode = 'delayed';
    const refreshBtn2 = mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '刷新')[0];
    refreshBtn2.props.onClick();
    await waitFor(() => mainView.getText().includes('正在刷新'), 600);
    overviewMode = 'normal';
    delayedResolve?.();
    await waitFor(() => !mainView.getText().includes('正在刷新'));

    // C. SettingsSection 价格表编辑器 + 开关（通过同一 ctx 触发联动 UsageTab！）
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const settingsView = mount(() => React.createElement(settingsEntry.component, {}));
    await waitFor(() => settingsView.getText().includes('模型价格表'));

    // 顶部唯一 tg-dsh-buttonPrimary 必须归属「打开天工面板」
    const primaryBtns = settingsView.findAll((n) =>
      n.type === 'button' && String(n.props?.className || '').includes('tg-dsh-buttonPrimary'));
    assert.equal(primaryBtns.length, 1);
    assert.equal(settingsView.getText(primaryBtns[0]), '打开天工面板');

    // 开启 costEnabled
    const costSwitch = settingsView.findAll((n) =>
      n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === '开启本地成本估算')[0];
    assert.ok(costSwitch);
    assert.equal(costSwitch.props['aria-checked'], 'false');
    costSwitch.props.onClick();
    await waitFor(() => serverSettings.usage.costEnabled === true);
    // UsageTab 必须随共享 settingsController 自动刷新并展示估算成本与部分估算徽章（100k*2.0 + 200k*0.2 + 50k*3.0 = ¥0.39）
    await waitFor(() => mainView.getText().includes('部分估算'));
    assert.ok(mainView.getText().includes('¥0.39'));

    // 套用 USD 预设（等待 save 完成且 UI 同步）
    const usdPresetBtn = settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '套用 DeepSeek USD 预设')[0];
    usdPresetBtn.props.onClick();
    await waitFor(() => serverSettings.usage.currency === 'USD' && settingsView.getText().includes('已保存配置'));

    // 新增自定义模型：负数单价校验报错且保留用户草稿输入（每次 onChange 后重查节点避免拿到旧闭包）
    const addModelNameInput = settingsView.findAll((n) =>
      n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0];
    addModelNameInput.props.onChange({ target: { value: 'custom-pro-model' } });

    const addModelInputRate = settingsView.findAll((n) =>
      n.type === 'input' && n.props?.['aria-label'] === '添加模型 未命中输入')[0];
    addModelInputRate.props.onChange({ target: { value: '-5' } });

    const addModelBtn = settingsView.findAll((n) =>
      n.type === 'button' && settingsView.getText(n) === '添加模型')[0];
    addModelBtn.props.onClick();
    assert.ok(settingsView.getText().includes('单价必须为 0 到 1,000,000'));
    // 出错后必须保留用户输入
    const preservedName = settingsView.findAll((n) =>
      n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0];
    assert.equal(preservedName.props.value, 'custom-pro-model');

    // 修正单价后添加并保存价格表
    const fixedRateInput = settingsView.findAll((n) =>
      n.type === 'input' && n.props?.['aria-label'] === '添加模型 未命中输入')[0];
    fixedRateInput.props.onChange({ target: { value: '4.5' } });
    const addModelBtn2 = settingsView.findAll((n) =>
      n.type === 'button' && settingsView.getText(n) === '添加模型')[0];
    addModelBtn2.props.onClick();
    assert.ok(settingsView.getText().includes('custom-pro-model'));

    const savePriceBtn = settingsView.findAll((n) =>
      n.type === 'button' && settingsView.getText(n) === '保存价格表')[0];
    assert.equal(String(savePriceBtn.props.className).includes('tg-dsh-buttonPrimary'), false);
    savePriceBtn.props.onClick();
    await waitFor(() => Object.hasOwn(serverSettings.usage.priceTable, 'custom-pro-model') && settingsView.getText().includes('已保存配置'));
    assert.equal(serverSettings.usage.priceTable['custom-pro-model'].inputPer1M, 4.5);

    // 切回 CNY 预设供后续测试
    const cnyPresetBtn = settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '套用 DeepSeek CNY 预设')[0];
    cnyPresetBtn.props.onClick();
    await waitFor(() => serverSettings.usage.currency === 'CNY' && settingsView.getText().includes('已保存配置'));

    // D. RightContextTab & Title 槽位
    const rightTitleEntry = ctx.registeredSlots.get('sidebar.right.pane.tab.title')[0];
    const rightTitleView = mount(() => React.createElement(rightTitleEntry.component, {}));
    assert.equal(rightTitleView.getText(), '上下文');
    assert.equal(rightTitleView.findAll((n) => n.type === 'svg').length, 1);
    rightTitleView.unmount();

    const rightTabEntry = ctx.registeredSlots.get('sidebar.right.pane.tab')[0];
    // 1) 无会话空态
    const ctxNoSess = mount(() => React.createElement(rightTabEntry.component, { sessionId: '', useProjection }));
    assert.ok(ctxNoSess.getText().includes('未选择会话'));
    ctxNoSess.unmount();

    // 2) 有会话无数据等待首轮态
    const ctxWaiting = mount(() => React.createElement(rightTabEntry.component, { sessionId: 'sess-wait', useProjection }));
    assert.ok(ctxWaiting.getText().includes('等待首轮请求'));

    // 3) 注入真实投影，验证 normal / warn / high 分级 + 构成堆叠条 + 累计指标 + 成本 + 最近轮次
    projectionData.set('contextPressure', { projectedTokens: 40_000, contextWindow: 100_000 });
    projectionData.set('contextBreakdown', { systemTokens: 10_000, toolsTokens: 10_000, messageTokens: 20_000 });
    projectionData.set('tokenUsage', { uncachedInputTokens: 20_000, cacheReadTokens: 60_000, cacheWriteTokens: 5_000, outputTokens: 15_000 });
    projectionData.set('sessionStats', { turns: 2, steps: 4, llmMs: 2400, toolMs: 600 });
    projectionData.set('modelSelection', { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' } });
    projectionData.set(USAGE_PROJECTION_KEY, {
      totals: { uncachedInputTokens: 20_000, cacheReadTokens: 60_000, cacheWriteTokens: 5_000, outputTokens: 15_000 },
      byModel: {
        'deepseek-chat': { uncachedInputTokens: 20_000, cacheReadTokens: 60_000, cacheWriteTokens: 5_000, outputTokens: 15_000, steps: 4, llmMs: 2400, toolMs: 600, provider: 'deepseek' },
      },
      turns: {
        '0': { turn: 0, uncachedInputTokens: 10_000, cacheReadTokens: 30_000, cacheWriteTokens: 0, outputTokens: 5_000, steps: 2, retries: 0, llmMs: 1000, toolMs: 200, model: 'deepseek-chat' },
        '1': { turn: 1, uncachedInputTokens: 10_000, cacheReadTokens: 30_000, cacheWriteTokens: 5_000, outputTokens: 10_000, steps: 2, retries: 2, llmMs: 1200, toolMs: 300, model: 'deepseek-chat' },
      },
    });
    emitProj();

    assert.ok(ctxWaiting.getText().includes('充裕'));
    assert.equal(ctxWaiting.findAll((n) => n.props?.className === 'tg-dsh-ctxBarFill' && n.props['data-level'] === 'normal').length, 1);
    const stackSegs = ctxWaiting.findAll((n) => n.props?.className === 'tg-dsh-ctxStackSeg');
    assert.equal(stackSegs.length, 3);
    assert.deepEqual(stackSegs.map((s) => s.props['data-kind']), ['system', 'tools', 'messages']);
    assert.equal(stackSegs[0].props.style.width, '25.00%');
    assert.equal(stackSegs[2].props.style.width, '50.00%');
    assert.ok(ctxWaiting.getText().includes('100k'));
    assert.ok(ctxWaiting.getText().includes('按价格表估算'));
    assert.ok(ctxWaiting.getText().includes('第 1 轮'));
    assert.ok(ctxWaiting.getText().includes('第 0 轮'));

    // warn 分级（>= 65% & < 85%）
    projectionData.set('contextPressure', { projectedTokens: 70_000, contextWindow: 100_000 });
    emitProj();
    assert.ok(ctxWaiting.getText().includes('偏高'));
    assert.equal(ctxWaiting.findAll((n) => n.props?.className === 'tg-dsh-ctxBarFill' && n.props['data-level'] === 'warn').length, 1);
    assert.equal(ctxWaiting.findAll((n) => String(n.props?.className || '').includes('tg-dsh-badge') && n.props['data-level'] === 'warn').length, 1);

    // high 分级（>= 85%）
    projectionData.set('contextPressure', { projectedTokens: 90_000, contextWindow: 100_000 });
    emitProj();
    assert.ok(ctxWaiting.getText().includes('紧张'));
    assert.equal(ctxWaiting.findAll((n) => n.props?.className === 'tg-dsh-ctxBarFill' && n.props['data-level'] === 'high').length, 1);
    assert.equal(ctxWaiting.findAll((n) => String(n.props?.className || '').includes('tg-dsh-badge') && n.props['data-level'] === 'high').length, 1);

    // 未知窗口上限 + 未定价模型
    projectionData.set('contextPressure', { projectedTokens: 12_000, contextWindow: null });
    projectionData.set('modelSelection', { lastUsed: { provider: 'custom', model: 'unpriced-model-z' } });
    projectionData.set(USAGE_PROJECTION_KEY, {
      totals: { uncachedInputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2_000 },
      byModel: { 'unpriced-model-z': { uncachedInputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2_000, steps: 1, llmMs: 500, toolMs: 0 } },
      turns: {},
    });
    emitProj();
    assert.ok(ctxWaiting.getText().includes('窗口上限未知'));
    assert.ok(ctxWaiting.getText().includes('当前模型未配置价格'));

    // 还原 deepseek-chat 投影供 TurnTailBar 与后续 cost 关闭验证使用
    projectionData.set('contextPressure', { projectedTokens: 40_000, contextWindow: 100_000 });
    projectionData.set('modelSelection', { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' } });
    projectionData.set(USAGE_PROJECTION_KEY, {
      totals: { uncachedInputTokens: 20_000, cacheReadTokens: 60_000, cacheWriteTokens: 5_000, outputTokens: 15_000 },
      byModel: {
        'deepseek-chat': { uncachedInputTokens: 20_000, cacheReadTokens: 60_000, cacheWriteTokens: 5_000, outputTokens: 15_000, steps: 4, llmMs: 2400, toolMs: 600, provider: 'deepseek' },
      },
      turns: {
        '0': { turn: 0, uncachedInputTokens: 10_000, cacheReadTokens: 30_000, cacheWriteTokens: 0, outputTokens: 5_000, steps: 2, retries: 0, llmMs: 1000, toolMs: 200, model: 'deepseek-chat' },
        '1': { turn: 1, uncachedInputTokens: 10_000, cacheReadTokens: 30_000, cacheWriteTokens: 5_000, outputTokens: 10_000, steps: 2, retries: 2, llmMs: 1200, toolMs: 300, model: 'deepseek-chat' },
      },
    });
    emitProj();

    // E. TurnTailBar 槽位（展示 token / 缓存命中率 / 耗时 / 重试徽章 / 估算成本，关闭 showTurnTail 或无数据返回 null）
    const turnTailEntry = ctx.registeredSlots.get('conversation.chat.turnTail')[0];
    const turnTailView = mount(() => React.createElement(turnTailEntry.component, { turn: 1, sessionId: 'sess-wait', useProjection }));
    const ttText = turnTailView.getText();
    assert.ok(ttText.includes('55k tok'));
    assert.ok(ttText.includes('缓存 66.7%'));
    assert.ok(ttText.includes('1.5s'));
    assert.ok(ttText.includes('重试 2'));
    assert.ok(ttText.includes('约 ¥'));

    // 无数据轮次返回 null
    const turnTailEmpty = mount(() => React.createElement(turnTailEntry.component, { turn: 99, sessionId: 'sess-wait', useProjection }));
    assert.equal(turnTailEmpty.getTree(), null);
    turnTailEmpty.unmount();

    // 通过 SettingsSection 关闭 showTurnTail 与 costEnabled -> TurnTailBar 返回 null
    const tailSwitch = settingsView.findAll((n) =>
      n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === '对话轮次行内用量条')[0];
    tailSwitch.props.onClick();
    await waitFor(() => serverSettings.ui.showTurnTail === false && turnTailView.getTree() === null);

    // 重新开启 showTurnTail 且关闭 costEnabled -> TurnTailBar 恢复显示但不再显示估算成本；RightContextTab 显示默认关闭提示
    const tailSwitch2 = settingsView.findAll((n) =>
      n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === '对话轮次行内用量条')[0];
    tailSwitch2.props.onClick();
    await waitFor(() => serverSettings.ui.showTurnTail === true && turnTailView.getText().includes('55k tok'));
    const costSwitchOff = settingsView.findAll((n) =>
      n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === '开启本地成本估算')[0];
    costSwitchOff.props.onClick();
    await waitFor(() => serverSettings.usage.costEnabled === false && !turnTailView.getText().includes('约 ¥'));
    assert.ok(turnTailView.getText().includes('55k tok'));
    assert.ok(ctxWaiting.getText().includes('默认关闭'));
    ctxWaiting.unmount();

    // 卸载与 ctx.dispose() 零残留校验
    turnTailView.unmount();
    settingsView.unmount();
    mainView.unmount();
    trailingLive.unmount();

    ctx.dispose();
    assert.equal(ctx.registeredSlots.size, 0, 'all slots must be unregistered on dispose');
    assert.equal(ctx.sidebarRightTabsList.length, 0, 'sidebarRightTabs registration must be removed on dispose');
    assert.equal(mockDom.document.getElementById(TIANGONG_STYLE_ID), null, 'injected style must be removed');
    assert.equal(ctx.localeNamespaces.size, 0, 'locale namespace must be unregistered');
    assert.equal(ctx.localeListeners.size, 0, 'locale/change listeners must be zero after unmount & dispose');
    assert.deepEqual(Object.keys(zhDict).sort(), Object.keys(enDict).sort());
  });

  it('covers #17 Major-1 & Major-2: SidebarTrailing recovery/midnight guard and UsageTab today-sync isolation + partialFromHeatmap merge', async () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const todaySnapshots = [];
    const origUseSync = React.useSyncExternalStore;
    React.useSyncExternalStore = (sub, getSnap, getServerSnap) => {
      const snap = origUseSync(sub, getSnap, getServerSnap);
      if (snap && typeof snap === 'object' && snap.data && typeof snap.data === 'object' && Object.hasOwn(snap.data, 'dayKey')) {
        todaySnapshots.push(structuredClone(snap.data));
      }
      return snap;
    };

    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    const nowMs = Date.now();
    const todayKey = formatLocalDayKey(nowMs);
    const yesterdayKey = formatLocalDayKey(nowMs - 86_400_000);
    let serverSettings = createDefaultSettings();
    let todayResp = { dayKey: yesterdayKey, totalTokens: 8800, turnCount: 1, stepCount: 1 };
    let overviewHeatmapMode = 'yesterdayOnly'; // 'yesterdayOnly' | 'today9500' | 'today99900'
    let overviewForceEchoModel = '';

    const makeHeatmap = (mode) => {
      const anchor = mode === 'yesterdayOnly' ? nowMs - 86_400_000 : nowMs;
      const days = buildRecentDayKeys(HEATMAP_DAYS, anchor).map((dayKey, idx) => {
        const isLast = idx === HEATMAP_DAYS - 1;
        const tok = isLast ? (mode === 'today99900' ? 99_900 : (mode === 'today9500' ? 9_500 : 77_700)) : 0;
        return {
          dayKey,
          uncachedInputTokens: tok,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: tok,
          sessionCount: tok > 0 ? 1 : 0,
          level: tok > 0 ? 4 : 0,
        };
      });
      return { days, maxTokens: 99_900, totalTokens: days[89].totalTokens, activeDays: 1 };
    };

    const ctx = createMockClientContext({
      async rpcHandler(_cp, _ep, callPayload) {
        const { method, payload } = callPayload || {};
        if (method === 'probe.status') return { ok: true, value: { packageName: PACKAGE_NAME, version: '0.1.0-alpha.0', dshServices: {} } };
        if (method === 'settings.get') return { ok: true, value: { settings: structuredClone(serverSettings), legacyStatus: { exists: false } } };
        if (method === 'settings.update') {
          serverSettings = normalizeSettings(payload, serverSettings, { strict: true });
          return { ok: true, value: { settings: structuredClone(serverSettings), legacyStatus: { exists: false } } };
        }
        if (method === 'usage.today') return { ok: true, value: structuredClone(todayResp) };
        if (method === 'usage.overview') {
          const is1d = payload?.range === '1d';
          const buckets = { 'deepseek-chat': { uncachedInputTokens: is1d ? 6600 : 10000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } };
          return {
            ok: true,
            value: {
              range: payload?.range || '7d',
              sortBy: payload?.sortBy || 'tokens',
              query: payload?.query || '',
              model: overviewForceEchoModel || payload?.model || '',
              currency: serverSettings.usage.currency,
              costEnabled: false,
              summary: {
                totals: buckets['deepseek-chat'],
                totalTokens: is1d ? 6600 : 10000,
                promptTokens: is1d ? 6600 : 10000,
                sessionCount: 1,
                activeSessionCount: 1,
                totalIndexedSessions: 1,
                turnCount: 4,
                stepCount: 9,
                llmMs: 1200,
                toolMs: 0,
                cacheHitRate: 0,
                cost: { enabled: false, currency: 'CNY', estimated: false, partial: false, totalCost: null, unpricedModels: [] },
              },
              heatmap: makeHeatmap(overviewHeatmapMode),
              models: [{
                model: 'deepseek-chat',
                provider: 'deepseek',
                totals: buckets['deepseek-chat'],
                totalTokens: 10000,
                share: 1,
                cacheHitRate: 0,
                steps: 9,
                llmMs: 1200,
                toolMs: 0,
                cost: null,
                priced: false,
              }],
              sessions: {
                items: [{
                  sessionId: 'sess-alpha',
                  title: 'Alpha Session',
                  firstPrompt: 'hello',
                  createdAt: nowMs - 1000,
                  lastActivityAt: nowMs - 500,
                  cwd: '/repo',
                  source: 'tiangongUsage',
                  primaryModel: 'deepseek-chat',
                  models: ['deepseek-chat'],
                  totals: buckets['deepseek-chat'],
                  totalTokens: 10000,
                  cacheHitRate: 0,
                  turnCount: 4,
                  stepCount: 9,
                  llmMs: 1200,
                  toolMs: 0,
                  cost: null,
                  costPartial: false,
                }],
                totalMatched: 1,
                totalInRange: 1,
                offset: 0,
                limit: 50,
              },
              meta: { generatedAt: nowMs, elapsedMs: 5, cacheHits: 1, cacheMisses: 0, fallbackSessions: 0 },
            },
          };
        }
        return { ok: true, value: {} };
      },
    });

    exportsObj.apply(ctx);
    const trailingEntry = ctx.registeredSlots.get('sidebar.panellist.trailing')[0];
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const mainEntry = ctx.registeredSlots.get('main')[0];

    const trailingView = mount(() => React.createElement(trailingEntry.component, { wide: true, active: false }));
    const settingsView = mount(() => React.createElement(settingsEntry.component, {}));
    await waitFor(() => settingsView.getText().includes('侧栏行尾角标模式'));
    await flushAsync();
    assert.equal(trailingView.getTree(), null, 'yesterday dayKey from usage.today must render null');

    const switchTrailingMode = async (label) => {
      const radio = settingsView.findAll((n) => n.type === 'button' && n.props?.role === 'radio' && settingsView.getText(n).includes(label))[0];
      assert.ok(radio);
      radio.props.onClick();
      await flushAsync();
    };

    // 1. 从 none 切回 todayTokens 时刷新并展示 5.0k，随后切 0 token 挂载 UsageTab（末日为昨日）不得被 77.7k 污染
    todayResp = {
      dayKey: todayKey,
      totals: { uncachedInputTokens: 2000, outputTokens: 500, cacheReadTokens: 2500, cacheWriteTokens: 0 },
      totalTokens: 5000,
      sessionCount: 1,
      turnCount: 2,
      stepCount: 3,
      cacheHitRate: 0.5,
      cost: { enabled: true, currency: 'CNY', estimated: true, partial: false, totalCost: 0.25, unpricedModels: [] },
      generatedAt: nowMs - 1000,
    };
    await switchTrailingMode('隐藏角标');
    await switchTrailingMode('今日 Token');
    await waitFor(() => trailingView.getText().includes('5.0k'));

    todayResp = { dayKey: todayKey, totalTokens: 0, turnCount: 0, stepCount: 0 };
    await switchTrailingMode('隐藏角标');
    await switchTrailingMode('今日 Token');
    await waitFor(() => trailingView.getTree() === null);

    const mainView = mount(() => mainEntry.meta.inject().renderPanel());
    await waitFor(() => mainView.getText().includes('Alpha Session'));
    await flushAsync();
    assert.equal(trailingView.getTree(), null, 'yesterday-ending heatmap must not pollute SidebarTrailing');

    // 2. 先收取完整 usage.today (5.0k, turnCount=2, stepCount=3, cost=0.25)，再触发 7d heatmap (9.5k) 增量同步：保留 turnCount/stepCount/cost 且不透出 partialFromHeatmap
    todayResp = {
      dayKey: todayKey,
      totals: { uncachedInputTokens: 2000, outputTokens: 500, cacheReadTokens: 2500, cacheWriteTokens: 0 },
      totalTokens: 5000,
      sessionCount: 1,
      turnCount: 2,
      stepCount: 3,
      cacheHitRate: 0.5,
      cost: { enabled: true, currency: 'CNY', estimated: true, partial: false, totalCost: 0.25, unpricedModels: [] },
      generatedAt: nowMs - 1000,
    };
    await switchTrailingMode('隐藏角标');
    await switchTrailingMode('今日 Token');
    await waitFor(() => trailingView.getText().includes('5.0k'));

    todaySnapshots.length = 0;
    overviewHeatmapMode = 'today9500';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '刷新')[0].props.onClick();
    await waitFor(() => trailingView.getText().includes('9.5k'));
    const mergedSnap = todaySnapshots.at(-1);
    assert.equal(mergedSnap.totalTokens, 9500);
    assert.equal(mergedSnap.turnCount, 2);
    assert.equal(mergedSnap.stepCount, 3);
    assert.equal(mergedSnap.cost?.totalCost, 0.25);
    assert.equal(Object.hasOwn(mergedSnap, 'partialFromHeatmap'), false);

    // 3. model / query 筛选与响应体含 model 字段时严禁同步污染侧栏角标
    overviewHeatmapMode = 'today99900';
    mainView.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('tg-dsh-modelRow'))[0].props.onClick();
    await waitFor(() => mainView.getText().includes('已筛选'));
    await flushAsync();
    assert.equal(trailingView.getText(), '9.5k');

    overviewHeatmapMode = 'today9500';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '清除筛选')[0].props.onClick();
    await waitFor(() => !mainView.getText().includes('已筛选'));

    overviewHeatmapMode = 'today99900';
    const searchInput = mainView.findAll((n) => n.type === 'input' && n.props?.type === 'search')[0];
    searchInput.props.onChange({ target: { value: 'alpha' } });
    searchInput.props.onKeyDown({ key: 'Enter', target: { value: 'alpha' } });
    await flushAsync();
    assert.equal(trailingView.getText(), '9.5k');

    // 响应体纵深防御：客户端清筛选但服务端回包仍带 model 时也不同步
    overviewForceEchoModel = 'deepseek-chat';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '清除筛选')[0].props.onClick();
    await flushAsync();
    assert.equal(trailingView.getText(), '9.5k');

    // 4. 1d 口径即使热力图末日为昨日，也以 todayKey 同步今日 summary (6.6k)
    overviewForceEchoModel = '';
    overviewHeatmapMode = 'yesterdayOnly';
    mainView.findAll((n) => n.type === 'button' && n.props?.['aria-pressed'] === false && mainView.getText(n) === '今日')[0].props.onClick();
    await waitFor(() => trailingView.getText().includes('6.6k'));
    assert.equal(todaySnapshots.at(-1).dayKey, todayKey);

    mainView.unmount();
    settingsView.unmount();
    trailingView.unmount();
    ctx.dispose();
  });

  it('covers #17 Major-3: RightContextTab Cordis 4 rtCtx.effect cleanup & delayed inject guard', () => {
    const { React } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    // 1. 模拟真实 Cordis 4：ctx.inject 忽略回调返回值，仅在 fiber.dispose() 执行 rtCtx.effect 清理
    const baseCtx = createMockClientContext();
    let registerDisposedCount = 0;
    const origRegister = baseCtx.get('sidebarRightTabs').register;
    const wrappedSidebarRightTabs = {
      register(meta) {
        const stop = origRegister(meta);
        return () => {
          registerDisposedCount += 1;
          stop();
        };
      },
    };
    const origGet = baseCtx.get.bind(baseCtx);
    baseCtx.get = (k) => (k === 'sidebarRightTabs' ? wrappedSidebarRightTabs : origGet(k));

    const cordisCleanups = [];
    const origInject = baseCtx.inject.bind(baseCtx);
    baseCtx.inject = (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('sidebarRightTabs')) {
        const rtCleanups = [];
        const rtCtx = {
          get(k) {
            return k === 'sidebarRightTabs' ? wrappedSidebarRightTabs : origGet(k);
          },
          effect(fn) {
            const stop = fn();
            if (typeof stop === 'function') rtCleanups.push(stop);
          },
        };
        cb(rtCtx); // 刻意忽略返回值！
        const fiber = {
          dispose() {
            while (rtCleanups.length > 0) rtCleanups.pop()();
          },
        };
        cordisCleanups.push(() => fiber.dispose());
        return fiber;
      }
      return origInject(deps, cb);
    };

    exportsObj.apply(baseCtx);
    assert.equal(baseCtx.sidebarRightTabsList.length, 1);
    assert.equal(registerDisposedCount, 0);

    for (const d of cordisCleanups) d();
    baseCtx.dispose();
    assert.equal(baseCtx.sidebarRightTabsList.length, 0);
    assert.equal(registerDisposedCount, 1);

    // 2. 延迟 inject 在 cleanup() 后才触发不得产生僵尸注册
    const delayedCtx = createMockClientContext();
    delete delayedCtx.effect;
    let deferredInject = null;
    const origDelayedInject = delayedCtx.inject.bind(delayedCtx);
    delayedCtx.inject = (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('sidebarRightTabs')) {
        deferredInject = () => cb({
          get: (k) => delayedCtx.get(k),
          effect(fn) { return fn(); },
        });
        return { dispose() {} };
      }
      return origDelayedInject(deps, cb);
    };

    const cleanup = exportsObj.apply(delayedCtx);
    assert.equal(typeof cleanup, 'function');
    cleanup();
    deferredInject?.();
    assert.equal(delayedCtx.sidebarRightTabsList.length, 0);
  });

  it('covers #17 Major-4: UsageTab 4-state transitions (initial error, loaded error preservation, zero-match error, pre-debounce stability)', async () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    const nowMs = Date.now();
    const heatmapDays = buildRecentDayKeys(HEATMAP_DAYS, nowMs).map((dayKey) => ({
      dayKey,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      sessionCount: 0,
      level: 0,
    }));

    let overviewMode = 'error'; // 'error' | 'normal' | 'zero-window-with-history'
    const ctx = createMockClientContext({
      async rpcHandler(_cp, _ep, callPayload) {
        const { method, payload } = callPayload || {};
        if (method === 'settings.get') return { ok: true, value: { settings: createDefaultSettings() } };
        if (method === 'usage.today') return { ok: true, value: { dayKey: formatLocalDayKey(nowMs), totalTokens: 0 } };
        if (method === 'usage.overview') {
          if (overviewMode === 'error') {
            return { ok: false, error: { code: 'tiangong/unreachable', message: 'Offline' } };
          }
          if (payload?.query === 'zero-match-xyz' || overviewMode === 'zero-window-with-history') {
            return {
              ok: true,
              value: {
                range: payload?.range || '7d',
                sortBy: 'tokens',
                query: payload?.query || '',
                model: '',
                currency: 'CNY',
                costEnabled: false,
                summary: {
                  totals: createZeroBuckets(),
                  totalTokens: 0,
                  promptTokens: 0,
                  sessionCount: 0,
                  activeSessionCount: 0,
                  totalIndexedSessions: 2,
                  turnCount: 0,
                  stepCount: 0,
                  llmMs: 0,
                  toolMs: 0,
                  cacheHitRate: null,
                  cost: { enabled: false, currency: 'CNY', estimated: false, partial: false, totalCost: null, unpricedModels: [] },
                },
                heatmap: { days: heatmapDays, maxTokens: 0, totalTokens: 0, activeDays: 0 },
                models: [],
                sessions: { items: [], totalMatched: 0, totalInRange: 2, offset: 0, limit: 50 },
                meta: { generatedAt: nowMs, elapsedMs: 4, cacheHits: 1, cacheMisses: 0, fallbackSessions: 0 },
              },
            };
          }
          const b = { uncachedInputTokens: 300_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 65_000 };
          return {
            ok: true,
            value: {
              range: '7d',
              sortBy: 'tokens',
              query: '',
              model: '',
              currency: 'CNY',
              costEnabled: false,
              summary: {
                totals: b,
                totalTokens: 365_000,
                promptTokens: 300_000,
                sessionCount: 1,
                activeSessionCount: 1,
                totalIndexedSessions: 2,
                turnCount: 3,
                stepCount: 5,
                llmMs: 1200,
                toolMs: 100,
                cacheHitRate: 0,
                cost: { enabled: false, currency: 'CNY', estimated: false, partial: false, totalCost: null, unpricedModels: [] },
              },
              heatmap: { days: heatmapDays, maxTokens: 0, totalTokens: 0, activeDays: 0 },
              models: [{ model: 'deepseek-chat', provider: 'deepseek', totals: b, totalTokens: 365_000, share: 1, cacheHitRate: 0, steps: 5, llmMs: 1200, toolMs: 100, cost: null, priced: false }],
              sessions: {
                items: [{
                  sessionId: 'sess-alpha',
                  title: 'Alpha Architecture Review',
                  firstPrompt: 'hello',
                  createdAt: nowMs - 1000,
                  lastActivityAt: nowMs,
                  cwd: '/repo',
                  source: 'tiangongUsage',
                  primaryModel: 'deepseek-chat',
                  models: ['deepseek-chat'],
                  totals: b,
                  totalTokens: 365_000,
                  cacheHitRate: 0,
                  turnCount: 3,
                  stepCount: 5,
                  llmMs: 1200,
                  toolMs: 100,
                  cost: null,
                  costPartial: false,
                }],
                totalMatched: 1,
                totalInRange: 2,
                offset: 0,
                limit: 50,
              },
              meta: { generatedAt: nowMs, elapsedMs: 6, cacheHits: 1, cacheMisses: 0, fallbackSessions: 0 },
            },
          };
        }
        return { ok: true, value: {} };
      },
    });

    exportsObj.apply(ctx);
    const mainEntry = ctx.registeredSlots.get('main')[0];
    const mainView = mount(() => mainEntry.meta.inject().renderPanel());

    // 1. 首次加载失败：仅展示错误横幅，不渲染 KPI 卡片
    await waitFor(() => mainView.getText().includes('加载用量统计失败'));
    assert.equal(mainView.findAll((n) => n.props?.className === 'tg-dsh-usageKpiGrid').length, 0);

    // 2. 重试成功后再触发失败：同时展示错误横幅与保留的 365k KPI/热力图/模型/排行
    overviewMode = 'normal';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '重试')[0].props.onClick();
    await waitFor(() => !mainView.getText().includes('加载用量统计失败') && mainView.getText().includes('365k'));

    overviewMode = 'error';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '刷新')[0].props.onClick();
    await waitFor(() => mainView.getText().includes('加载用量统计失败'));
    assert.ok(mainView.getText().includes('365k'));
    assert.equal(mainView.findAll((n) => String(n.props?.className || '').includes('tg-dsh-heatmapSvg')).length, 1);
    assert.equal(mainView.findAll((n) => String(n.props?.className || '').includes('tg-dsh-modelCard')).length, 1);
    assert.ok(mainView.getText().includes('Alpha Architecture Review'));

    overviewMode = 'normal';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '重试')[0].props.onClick();
    await waitFor(() => !mainView.getText().includes('加载用量统计失败'));

    // 3. 筛选零结果态触发刷新失败：不弹出空热力图与空模型卡片
    const searchInput = mainView.findAll((n) => n.type === 'input' && n.props?.type === 'search')[0];
    searchInput.props.onChange({ target: { value: 'zero-match-xyz' } });
    searchInput.props.onKeyDown({ key: 'Enter', target: { value: 'zero-match-xyz' } });
    await waitFor(() => mainView.getText().includes('当前筛选条件无匹配会话'));

    overviewMode = 'error';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '刷新')[0].props.onClick();
    await waitFor(() => mainView.getText().includes('加载用量统计失败'));
    assert.equal(mainView.findAll((n) => String(n.props?.className || '').includes('tg-dsh-heatmapSvg')).length, 0);
    assert.equal(mainView.findAll((n) => String(n.props?.className || '').includes('tg-dsh-modelCard')).length, 0);

    // 4. 0-token 窗口有历史索引时，未到 250ms 防抖前键入字符不得提前卸载 KPI/热力图/模型
    overviewMode = 'zero-window-with-history';
    mainView.findAll((n) => n.type === 'button' && mainView.getText(n) === '清除筛选')[0].props.onClick();
    await waitFor(() => !mainView.getText().includes('加载用量统计失败') && mainView.findAll((n) => String(n.props?.className || '').includes('tg-dsh-heatmapSvg')).length === 1);
    const searchInput2 = mainView.findAll((n) => n.type === 'input' && n.props?.type === 'search')[0];
    searchInput2.props.onChange({ target: { value: 'a' } });
    assert.equal(mainView.findAll((n) => n.props?.className === 'tg-dsh-usageKpiGrid').length, 1);
    assert.equal(mainView.findAll((n) => String(n.props?.className || '').includes('tg-dsh-heatmapSvg')).length, 1);
    assert.equal(mainView.findAll((n) => String(n.props?.className || '').includes('tg-dsh-modelCard')).length, 1);
    assert.equal(mainView.getText().includes('当前筛选条件无匹配会话'), false);

    mainView.unmount();
    ctx.dispose();
  });

  it('covers #17 Major-5 & Major-6: SettingsSection draft protection, refresh restore, normalization, secret attribution & model limits', async () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    let serverSettings = createDefaultSettings();
    let updateFailMode = null; // null | 'network' | 'secret'
    const ctx = createMockClientContext({
      async rpcHandler(_cp, _ep, callPayload) {
        const { method, payload } = callPayload || {};
        if (method === 'probe.status') return { ok: true, value: { packageName: PACKAGE_NAME, version: '0.1.0-alpha.0', dshServices: {} } };
        if (method === 'settings.get') return { ok: true, value: { settings: structuredClone(serverSettings), legacyStatus: { exists: false } } };
        if (method === 'settings.update') {
          if (updateFailMode === 'network') {
            return { ok: false, error: { code: 'tiangong/unreachable', message: 'Network failed' } };
          }
          if (updateFailMode === 'secret') {
            return { ok: false, error: { code: 'tiangong/secret-detected', message: 'Suspected secret' } };
          }
          serverSettings = normalizeSettings(payload, serverSettings, { strict: true });
          return { ok: true, value: { settings: structuredClone(serverSettings), legacyStatus: { exists: false } } };
        }
        return { ok: true, value: {} };
      },
    });

    exportsObj.apply(ctx);
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const settingsView = mount(() => React.createElement(settingsEntry.component, {}));
    await waitFor(() => settingsView.getText().includes('模型价格表'));

    // 先保存自定义模型 my-custom-model
    settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0]
      .props.onChange({ target: { value: 'my-custom-model' } });
    settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '添加模型 未命中输入')[0]
      .props.onChange({ target: { value: '4.5' } });
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '添加模型')[0].props.onClick();
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '保存价格表')[0].props.onClick();
    await waitFor(() => Object.hasOwn(serverSettings.usage.priceTable, 'my-custom-model'));

    // 1. Major-5: 套用预设 RPC 失败不得乐观擦除自定义模型
    updateFailMode = 'network';
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '套用 DeepSeek USD 预设')[0].props.onClick();
    await waitFor(() => settingsView.getText().includes('保存失败'));
    assert.ok(settingsView.getText().includes('my-custom-model'));
    assert.equal(settingsView.findAll((n) => n.props?.id === 'tg-dsh-usage-currency')[0].props.value, 'CNY');

    // 2. Major-5: 脏改草稿后点击顶部「刷新」强制还原为 Host 真实值
    updateFailMode = null;
    settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === 'my-custom-model 未命中输入')[0]
      .props.onChange({ target: { value: '999' } });
    assert.equal(settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === 'my-custom-model 未命中输入')[0].props.value, '999');
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '刷新')[0].props.onClick();
    await waitFor(() => settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === 'my-custom-model 未命中输入')[0].props.value === '4.5');

    // 3. Major-5: 保存 ' cny ' 与 '002.00' 后归一化回填为 'CNY' 与 '2'
    settingsView.findAll((n) => n.props?.id === 'tg-dsh-usage-currency')[0].props.onChange({ target: { value: ' cny ' } });
    settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === 'deepseek-chat 未命中输入')[0]
      .props.onChange({ target: { value: '002.00' } });
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '保存价格表')[0].props.onClick();
    await waitFor(() => settingsView.findAll((n) => n.props?.id === 'tg-dsh-usage-currency')[0].props.value === 'CNY');
    assert.equal(settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === 'deepseek-chat 未命中输入')[0].props.value, '2');

    // 4. Major-6: legacyTiangongPath 触发 tiangong/secret-detected 不得误报到价格表区
    updateFailMode = 'secret';
    const pathInput = settingsView.findAll((n) => n.props?.id === 'tg-dsh-legacy-path')[0];
    pathInput.props.onChange({ target: { value: '/tmp/secret-path' } });
    const applyBtns = settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '应用');
    applyBtns[1].props.onClick();
    await waitFor(() => settingsView.getText().includes('保存失败'));
    assert.equal(settingsView.getText().includes(zhDict['settings.usage.priceTable.secretError']), false);

    // 价格表自身触发 secret-detected 时正确在价格表区报错
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '保存价格表')[0].props.onClick();
    await waitFor(() => settingsView.getText().includes(zhDict['settings.usage.priceTable.secretError']));

    // 5. Major-6: Bidi 绕过、>120 字符模型名、>64 模型上限均前端拦截且保留输入不发 RPC
    updateFailMode = null;
    const updateCallsBefore = ctx.rpcCalls.filter((c) => c.payload?.method === 'settings.update').length;

    settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0]
      .props.onChange({ target: { value: '\u202e__proto__' } });
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '添加模型')[0].props.onClick();
    assert.ok(settingsView.getText().includes(zhDict['settings.usage.priceTable.errorModelRequired']));
    assert.equal(settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0].props.value, '\u202e__proto__');

    const longModel = 'm'.repeat(121);
    settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0]
      .props.onChange({ target: { value: longModel } });
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '添加模型')[0].props.onClick();
    assert.ok(settingsView.getText().includes('120'));
    assert.equal(settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0].props.value, longModel);

    // 将列表补至 64 行，第 65 行必须拦截
    const existingRowsCount = settingsView.findAll((n) => n.props?.className === 'tg-dsh-priceRow').length;
    for (let i = existingRowsCount; i < 64; i += 1) {
      settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0]
        .props.onChange({ target: { value: `extra-model-${i}` } });
      settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '添加模型')[0].props.onClick();
    }
    assert.equal(settingsView.findAll((n) => n.props?.className === 'tg-dsh-priceRow').length, 64);

    settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0]
      .props.onChange({ target: { value: 'extra-model-65th' } });
    settingsView.findAll((n) => n.type === 'button' && settingsView.getText(n) === '添加模型')[0].props.onClick();
    assert.ok(settingsView.getText().includes('64'));
    assert.equal(settingsView.findAll((n) => n.type === 'input' && n.props?.['aria-label'] === '模型名称')[0].props.value, 'extra-model-65th');
    assert.equal(ctx.rpcCalls.filter((c) => c.payload?.method === 'settings.update').length, updateCallsBefore);

    settingsView.unmount();
    ctx.dispose();
  });

  it('covers #17 Major-7 & Minor-1..7: CSS container queries/wrapping/tokens, long badge title, and RightContextTab/TurnTailBar null/proto guards', async () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    const longModel = `custom-${'x'.repeat(75)}`;
    const nowMs = Date.now();
    const heatmapDays = buildRecentDayKeys(HEATMAP_DAYS, nowMs).map((dayKey) => ({
      dayKey,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      sessionCount: 0,
      level: 0,
    }));

    const costSettings = createDefaultSettings();
    costSettings.usage.costEnabled = true;

    const ctx = createMockClientContext({
      async rpcHandler(_cp, _ep, callPayload) {
        const { method } = callPayload || {};
        if (method === 'settings.get') return { ok: true, value: { settings: structuredClone(costSettings) } };
        if (method === 'usage.today') return { ok: true, value: { dayKey: formatLocalDayKey(nowMs), totalTokens: 0 } };
        if (method === 'usage.overview') {
          const b = { uncachedInputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200 };
          return {
            ok: true,
            value: {
              range: '7d',
              sortBy: 'tokens',
              query: '',
              model: '',
              currency: 'CNY',
              costEnabled: true,
              summary: {
                totals: b,
                totalTokens: 1200,
                promptTokens: 1000,
                sessionCount: 1,
                activeSessionCount: 1,
                totalIndexedSessions: 1,
                turnCount: 1,
                stepCount: 1,
                llmMs: 100,
                toolMs: 0,
                cacheHitRate: 0,
                cost: { enabled: true, currency: 'CNY', estimated: true, partial: true, totalCost: null, unpricedModels: [longModel] },
              },
              heatmap: { days: heatmapDays, maxTokens: 0, totalTokens: 0, activeDays: 0 },
              models: [{ model: longModel, provider: 'custom', totals: b, totalTokens: 1200, share: 1, cacheHitRate: 0, steps: 1, llmMs: 100, toolMs: 0, cost: null, priced: false }],
              sessions: {
                items: [{
                  sessionId: 'sess-long',
                  title: 'Long Model Badge Session',
                  firstPrompt: 'test',
                  createdAt: nowMs - 1000,
                  lastActivityAt: nowMs,
                  cwd: '/repo',
                  source: 'tiangongUsage',
                  primaryModel: longModel,
                  models: [longModel],
                  totals: b,
                  totalTokens: 1200,
                  cacheHitRate: 0,
                  turnCount: 1,
                  stepCount: 1,
                  llmMs: 100,
                  toolMs: 0,
                  cost: null,
                  costPartial: true,
                }],
                totalMatched: 1,
                totalInRange: 1,
                offset: 0,
                limit: 50,
              },
              meta: { generatedAt: nowMs, elapsedMs: 3, cacheHits: 1, cacheMisses: 0, fallbackSessions: 0 },
            },
          };
        }
        return { ok: true, value: {} };
      },
    });

    exportsObj.apply(ctx);

    // 1. 校验注入 DOM 的真实 bundle CSS 与 styles.js 源码静态规范（Major-7, Minor-2/3/4/5/7）
    const injectedCss = mockDom.document.getElementById(TIANGONG_STYLE_ID)?.textContent || '';
    for (const cssText of [TIANGONG_STYLES_CSS, injectedCss]) {
      assert.ok(cssText.includes('container-type: inline-size;'));
      assert.ok(cssText.includes('@container (max-width: 560px)'));
      assert.equal(cssText.includes('@media (max-width: 680px)'), false);
      assert.ok(cssText.includes('.tg-dsh-sessionBadges .tg-dsh-badge'));
      assert.ok(cssText.includes('text-overflow: ellipsis;'));
      assert.ok(cssText.includes('transition: opacity 150ms ease-out, stroke 150ms ease-out;'));
      assert.equal(cssText.includes('stroke-color'), false);
      assert.ok(cssText.includes('.tg-dsh-badge[data-level="warn"]'));
      assert.ok(cssText.includes('.tg-dsh-badge[data-level="high"]'));
      assert.ok(cssText.includes('.tg-dsh-ctxRoot,'));
      assert.ok(cssText.includes('.tg-dsh-turnTail,'));
      assert.equal(cssText.includes('.tg-dsh-placeholderBadge'), false);
      assert.equal(cssText.includes('.tg-dsh-usageFilterTags'), false);
      const ctxBadgeBlock = cssText.match(/\.tg-dsh-ctxModelBadge\s*\{([^}]*)\}/)?.[1] || '';
      assert.ok(ctxBadgeBlock.includes('display: inline-block;'));
      assert.ok(ctxBadgeBlock.includes('vertical-align: middle;'));
      assert.equal(ctxBadgeBlock.includes('inline-flex'), false);
      for (const cls of ['.tg-dsh-button', '.tg-dsh-badge']) {
        const block = cssText.match(new RegExp(`\\${cls}\\s*\\{([^}]*)\\}`))?.[1] || '';
        assert.ok(block.includes('max-width: 100%;') && block.includes('overflow-wrap: anywhere;'));
      }
    }

    assert.equal(Object.hasOwn(zhDict, 'plugin.name'), false);
    assert.equal(Object.hasOwn(enDict, 'plugin.name'), false);
    assert.ok(zhDict['settings.usage.priceTable.errorModelTooLong']);
    assert.ok(enDict['settings.usage.priceTable.errorModelTooLong']);
    assert.ok(zhDict['settings.usage.priceTable.errorTooManyModels']);
    assert.ok(enDict['settings.usage.priceTable.errorTooManyModels']);

    // 2. Major-7 & Minor-6: UsageTab 长模型徽章 title 与 heatmap role="group"
    const mainView = mount(() => ctx.registeredSlots.get('main')[0].meta.inject().renderPanel());
    await waitFor(() => mainView.getText().includes('Long Model Badge Session'));
    assert.ok(mainView.findAll((n) => n.type === 'span' && n.props?.className === 'tg-dsh-badge' && n.props?.title === longModel).length >= 1);
    assert.equal(mainView.findAll((n) => n.type === 'svg' && String(n.props?.className || '').includes('tg-dsh-heatmapSvg'))[0].props.role, 'group');
    mainView.unmount();

    // 3. Minor-1: RightContextTab null/空串回退与原型键模型名防护；TurnTailBar 原型键防护
    const projectionData = new Map();
    const useProjection = (key) => projectionData.get(key);
    projectionData.set('contextPressure', { projectedTokens: 10_000, contextWindow: 100_000 });
    projectionData.set('sessionStats', { turns: null, steps: '', llmMs: null, toolMs: '' });
    projectionData.set('modelSelection', { lastUsed: { model: '__proto__' } });
    projectionData.set(USAGE_PROJECTION_KEY, {
      totals: { uncachedInputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2_000 },
      byModel: {},
      turns: {
        '0': { turn: 0, uncachedInputTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1000, steps: 2, llmMs: 1200, toolMs: 300, model: '__proto__' },
        '1': { turn: 1, uncachedInputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500, steps: 2, llmMs: 1200, toolMs: 300, model: '__proto__' },
      },
    });

    const rightTabView = mount(() => React.createElement(ctx.registeredSlots.get('sidebar.right.pane.tab')[0].component, { sessionId: 'sess-minor1', useProjection }));
    await flushAsync();
    const rightText = rightTabView.getText();
    assert.ok(rightText.includes('2 / 4'), 'null/empty sessionStats must fall back to tiangongUsage turns/steps');
    assert.ok(rightText.includes('2.4s / 600ms'), 'null/empty sessionStats must fall back to tiangongUsage latencies');
    assert.ok(rightText.includes('当前模型未配置价格'), '__proto__ model must fall back to unpriced unknown rather than ¥0.00');
    assert.equal(rightText.includes('¥0.00'), false);
    rightTabView.unmount();

    const turnTailView = mount(() => React.createElement(ctx.registeredSlots.get('conversation.chat.turnTail')[0].component, { turn: 1, sessionId: 'sess-minor1', useProjection }));
    await flushAsync();
    assert.ok(turnTailView.getText().includes('1.5k tok'));
    assert.equal(turnTailView.getText().includes('约 ¥'), false, '__proto__ model must never render fake 约 ¥0.00');
    turnTailView.unmount();

    ctx.dispose();
  });
});

// ---------------------------------------------------------------------------
// 套件 8：M2 终审定点修复可反证回归测试（Major-1 / Major-2 / Minor-1 / Minor-2）
// ---------------------------------------------------------------------------
describe('Suite 8: Final Audit Regression Fixes (Major-1/2, Minor-1/2)', () => {
  it('fixes Major-1: live overlay preserves disk metadata & detail projections and reads string/object sessionProjections', async () => {
    await withTempDir('tg-m2-major1-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const secrets = makeTestCredentials();
      const nowMs = new Date(2026, 11, 14, 18, 0, 0).getTime();
      const t0 = nowMs - 3600_000;
      const todayKey = formatLocalDayKey(nowMs);

      writeFileSync(join(sessionsDir, 's1.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: t0, cwd: '/repo' },
          rows: {
            title: { val: 'Fix OAuth' },
            titleInput: { val: { first: { text: 'Debug login' } } },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 5000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 5000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 2, turns: 1, llmMs: 400, toolMs: 50 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 5000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 2, llmMs: 400, toolMs: 50, provider: 'deepseek' } },
                turns: {},
                lastActivityAt: t0 + 1000,
              },
            },
            contextPressure: { val: { surfaceTokens: 12000, contextWindow: 128000, pressureTokens: 12000, sampledSurfaceTokens: 12000 } },
            contextBreakdown: { val: { surfaceTokens: 12000, breakdown: { systemTokens: 1000, toolsTokens: 2000, messageTokens: 9000 } } },
            modelSelection: { val: { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' } } },
          },
        },
      }), 'utf8');

      writeFileSync(join(sessionsDir, 's3-live-title.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: t0, cwd: '/repo/s3' },
          rows: {
            title: { val: 'Old Disk Title' },
            titleInput: { val: { first: { text: 'Disk prompt' } } },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 100, toolMs: 0 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: 'deepseek' } },
                turns: {},
                lastActivityAt: t0 + 500,
              },
            },
          },
        },
      }), 'utf8');

      const snapshots = new Map([
        ['s1', {
          rows: {
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 8000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 8000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 3, turns: 2, llmMs: 700, toolMs: 80 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 8000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 3, llmMs: 700, toolMs: 80, provider: 'deepseek' } },
                turns: {},
                lastActivityAt: nowMs,
              },
            },
          },
        }],
        ['s2-proj', {
          rows: {
            title: { val: 'Live Projection Title' },
            workingDirectory: { val: '/live/proj-ws' },
            turnOutline: { val: { turns: [{ prompt: 'First via outline' }] } },
            timeContext: { val: { lastMessageTime: nowMs } },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 4000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 4000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 200, toolMs: 0 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 4000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 200, toolMs: 0, provider: 'deepseek' } },
                turns: {},
                lastActivityAt: nowMs - 1000,
              },
            },
          },
        }],
        ['s3-live-title', {
          rows: {
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 2000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 2000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, turns: 1, llmMs: 150, toolMs: 0 } },
                byModel: { 'deepseek-chat': { uncachedInputTokens: 2000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 150, toolMs: 0, provider: 'deepseek' } },
                turns: {},
                lastActivityAt: nowMs,
              },
            },
          },
        }],
      ]);

      const mockCtx = {
        get(key) {
          if (key === 'sessions') {
            return {
              list() {
                return [
                  { id: 's1' },
                  { id: 's2-proj', title: '', cwd: '' },
                  { id: 's3-live-title', title: `New Title ${secrets.sk}` },
                ];
              },
            };
          }
          if (key === 'sessionProjections') {
            return {
              getSnapshot(sid) {
                return snapshots.get(sid) ?? null;
              },
            };
          }
          return undefined;
        },
      };

      const store = createTiangongStoreController(null, { dshHome, memoryOnly: true });
      await store.ready();
      const agg = createUsageAggregator({ store, dshHome, ctx: mockCtx });

      // 1. 冷启动直接调 getSessionDetail（diskCache 尚未填充）也必须保留磁盘元数据与缺失上下文投影
      const s1Detail = await agg.getSessionDetail({ sessionId: 's1' }, { nowMs });
      assert.equal(s1Detail.totalTokens, 8000);
      assert.equal(s1Detail.title, 'Fix OAuth');
      assert.equal(s1Detail.firstPrompt, 'Debug login');
      assert.equal(s1Detail.cwd, '/repo');
      assert.equal(s1Detail.createdAt, t0);
      assert.equal(s1Detail.contextPressure?.surfaceTokens, 12000);
      assert.equal(s1Detail.contextBreakdown?.systemTokens, 1000);
      assert.equal(s1Detail.modelSelection?.lastUsed?.model, 'deepseek-chat');

      // 2. getOverview 按标题检索必须命中活跃叠加后的 s1，并保有最新 8000 tokens
      const ovOAuth = await agg.getOverview({ range: 'all', query: 'OAuth' }, { nowMs });
      assert.equal(ovOAuth.sessions.items.length, 1);
      assert.equal(ovOAuth.sessions.items[0].sessionId, 's1');
      assert.equal(ovOAuth.sessions.items[0].totalTokens, 8000);
      assert.equal(ovOAuth.sessions.items[0].title, 'Fix OAuth');
      assert.equal(ovOAuth.sessions.items[0].firstPrompt, 'Debug login');
      assert.equal(ovOAuth.sessions.items[0].cwd, '/repo');
      assert.equal(ovOAuth.sessions.items[0].createdAt, t0);

      // 3. readProjAny 正确读取字符串型 title/workingDirectory 与 turnOutline/timeContext
      const ovProj = await agg.getOverview({ range: 'all', query: 'Live Projection' }, { nowMs });
      assert.equal(ovProj.sessions.items.length, 1);
      assert.equal(ovProj.sessions.items[0].sessionId, 's2-proj');
      assert.equal(ovProj.sessions.items[0].title, 'Live Projection Title');
      assert.equal(ovProj.sessions.items[0].firstPrompt, 'First via outline');
      assert.equal(ovProj.sessions.items[0].cwd, '/live/proj-ws');
      assert.equal(ovProj.sessions.items[0].lastActivityAt, nowMs);

      // 4. 非空活跃标题优先于磁盘标题且经过脱敏
      const ovAll = await agg.getOverview({ range: 'all' }, { nowMs });
      const s3Item = ovAll.sessions.items.find((x) => x.sessionId === 's3-live-title');
      assert.ok(s3Item);
      assert.equal(s3Item.totalTokens, 2000);
      assert.equal(s3Item.title.startsWith('New Title '), true);
      assert.match(s3Item.title, /\[已脱敏:/);
      assert.equal(s3Item.title.includes(secrets.sk), false);
      assert.equal(s3Item.firstPrompt, 'Disk prompt');

      agg.dispose();
      await store.dispose();
    });
  });

  it('fixes Major-2: sanitizePriceTable blocks prototype-chain fallback entries like toString/valueOf', async () => {
    const res = normalizeSettings({
      usage: {
        priceTable: {
          toString: null,
          valueOf: 123,
          hasOwnProperty: 'bad',
        },
      },
    });
    assert.equal(Object.hasOwn(res.usage.priceTable, 'toString'), false);
    assert.equal(Object.hasOwn(res.usage.priceTable, 'valueOf'), false);
    assert.equal(Object.hasOwn(res.usage.priceTable, 'hasOwnProperty'), false);
    assert.deepEqual(res.usage.priceTable, DEFAULT_PRICE_TABLE);

    await withTempDir('tg-m2-major2-', async (tmpRoot) => {
      const store = createTiangongStoreController(null, { dshHome: tmpRoot, forceJsonFallback: true });
      await store.ready();
      const updated = await store.updateSettings({
        usage: {
          priceTable: {
            toString: null,
            valueOf: 'bad',
            'deepseek-chat': null,
            'custom-m': { inputPer1M: 5, outputPer1M: 9 },
          },
        },
      });
      assert.equal(Object.hasOwn(updated.usage.priceTable, 'toString'), false);
      assert.equal(Object.hasOwn(updated.usage.priceTable, 'valueOf'), false);
      assert.deepEqual(updated.usage.priceTable['deepseek-chat'], DEFAULT_PRICE_TABLE['deepseek-chat']);
      assert.deepEqual(updated.usage.priceTable['custom-m'], {
        inputPer1M: 5,
        cacheHitPer1M: 0,
        cacheWritePer1M: 0,
        outputPer1M: 9,
      });
      await store.dispose();
    });
  });

  it('fixes Minor-1: safeModelKey and cleanProvider redact plaintext, bidi-glued & proxy URL credentials across overview and detail', async () => {
    await withTempDir('tg-m2-minor1-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const secrets = makeTestCredentials();
      const proxyPass = ['super', 'secret', 'pass', 123].join('');
      const proxyUrl = `https://user:${proxyPass}@proxy.example.com/v1`;
      const nowMs = new Date(2026, 11, 14, 18, 0, 0).getTime();
      const todayKey = formatLocalDayKey(nowMs);

      writeFileSync(join(sessionsDir, 'sess-secret-models.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 2000, cwd: '/repo/sec' },
          rows: {
            title: { val: 'Secret Model Check' },
            tiangongUsage: {
              val: {
                totals: { uncachedInputTokens: 300, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 },
                byDay: { [todayKey]: { uncachedInputTokens: 300, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 3, turns: 1, llmMs: 300, toolMs: 0 } },
                byModel: {
                  [secrets.sk]: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: proxyUrl },
                  [`abc\u202e${secrets.sk}`]: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: 'openai' },
                  '   ': { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 1, llmMs: 100, toolMs: 0, provider: secrets.ghp },
                },
                turns: {},
                lastActivityAt: nowMs,
              },
            },
          },
        },
      }), 'utf8');

      writeFileSync(join(sessionsDir, 'sess-fallback-secret-model.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 1000, cwd: '/repo/sec-fb' },
          rows: {
            title: { val: 'Fallback Secret Model' },
            tokenUsage: { val: { totals: { uncachedInputTokens: 200, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
            sessionStats: { val: { turns: 1, steps: 1, llmMs: 100, toolMs: 0 } },
            modelSelection: { val: { lastUsed: { provider: proxyUrl, model: `m\u202e${secrets.sk}` } } },
            sessionListMetadata: { val: { lastPromptAt: nowMs } },
          },
        },
      }), 'utf8');

      const store = createTiangongStoreController(null, { dshHome, memoryOnly: true });
      await store.ready();
      await store.updateSettings({ usage: { costEnabled: true, currency: 'CNY', priceTable: DEFAULT_PRICE_TABLE } });

      const agg = createUsageAggregator({ store, dshHome });
      const ov = await agg.getOverview({ range: 'all' }, { nowMs });
      const ovJson = JSON.stringify(ov);
      assert.equal(ovJson.includes(secrets.sk), false);
      assert.equal(ovJson.includes(secrets.ghp), false);
      assert.equal(ovJson.includes(proxyPass), false);
      assert.ok(ov.models.some((m) => m.model.includes('[已脱敏:')));
      assert.ok(ov.models.some((m) => m.provider.includes('[已脱敏:')));
      assert.ok(ov.summary.cost.unpricedModels.some((m) => m.includes('[已脱敏:')));

      const d1 = await agg.getSessionDetail({ sessionId: 'sess-secret-models' }, { nowMs });
      const d1Json = JSON.stringify(d1);
      assert.equal(d1Json.includes(secrets.sk), false);
      assert.equal(d1Json.includes(secrets.ghp), false);
      assert.equal(d1Json.includes(proxyPass), false);
      assert.ok(Object.keys(d1.byModel).some((k) => k.includes('[已脱敏:')));
      assert.ok(d1.cost.unpricedModels.some((m) => m.includes('[已脱敏:')));

      const d2 = await agg.getSessionDetail({ sessionId: 'sess-fallback-secret-model' }, { nowMs });
      const d2Json = JSON.stringify(d2);
      assert.equal(d2Json.includes(secrets.sk), false);
      assert.equal(d2Json.includes(proxyPass), false);
      assert.ok(Object.keys(d2.byModel).some((k) => k.includes('[已脱敏:')));

      agg.dispose();
      await store.dispose();
    });
  });

  it('fixes Minor-2: assertSafeMemoryPath restricts allowEqual=true on 1-level files strictly to ENOENT fallback', async () => {
    await withTempDir('tg-m2-minor2-', async (tmpRoot) => {
      const rootDir = resolve(tmpRoot, 'mem');
      mkdirSync(rootDir, { recursive: true });

      const targetFile = join(rootDir, '1-level.md');
      writeFileSync(targetFile, '# regular\n', 'utf8');

      const origNative = realpathSync.native;
      assert.equal(typeof origNative, 'function');
      const realRoot = origNative(rootDir);

      // 1. 非 ENOENT 路径：即使 allowMissing=true，若 lstatSync 与 safeRealpath 之间被替换为指向 rootDir 的链接，allowEqual 必须为 false 并拦截
      realpathSync.native = (p) => {
        if (resolve(p) === resolve(targetFile)) {
          return realRoot;
        }
        return origNative(p);
      };
      try {
        assert.throws(
          () => assertSafeMemoryPath(rootDir, targetFile, { allowMissing: true }),
          (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
        );
      } finally {
        realpathSync.native = origNative;
      }

      // 2. 并发 .lock 消失触发 ENOENT 回退时，仍合法放行 1 级文件校验
      const lockFile = join(rootDir, '1-level.lock');
      writeFileSync(lockFile, 'lock', 'utf8');
      realpathSync.native = (p) => {
        if (resolve(p) === resolve(lockFile)) {
          rmSync(lockFile, { force: true });
          const err = new Error('ENOENT: no such file or directory');
          err.code = 'ENOENT';
          throw err;
        }
        return origNative(p);
      };
      try {
        const checked = assertSafeMemoryPath(rootDir, lockFile, { allowMissing: true });
        assert.equal(checked, resolve(lockFile));
      } finally {
        realpathSync.native = origNative;
      }
    });
  });
});
