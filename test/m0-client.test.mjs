import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  CLIENT_PLUGIN_NAME,
  HOST_PLUGIN_NAME,
  LOCALE_NAMESPACE,
  PACKAGE_NAME,
  PLUGIN_VERSION,
  SLOTS,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import {
  en as enDict,
  registerTiangongLocale,
  zh as zhDict,
} from '../src/dsh/client/i18n.js';
import {
  TIANGONG_STYLE_ID,
  TIANGONG_STYLES_CSS,
  installTiangongStyles,
} from '../src/dsh/client/styles.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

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
  let activeRenderCallback = null;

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

  function mount(renderFn) {
    const records = new Map();
    const classInstances = new Map();
    let tree = null;
    let unmounted = false;

    const rerender = () => {
      if (unmounted) return;
      const pendingEffects = [];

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

          let record = records.get(path);
          if (!record) {
            record = { hooks: [], hookIndex: 0, pendingEffects: [], rerender };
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

      activeRenderCallback = rerender;
      try {
        tree = renderNode(renderFn(), 'root');
      } finally {
        activeRenderCallback = null;
      }

      for (const runEffect of pendingEffects) {
        runEffect();
      }
      return tree;
    };

    const collectText = (node) => {
      if (node === null || node === undefined) return '';
      if (typeof node === 'string') return node;
      if (Array.isArray(node)) return node.map(collectText).join('');
      return collectText(node.children);
    };

    const findAll = (predicate, node = tree, acc = []) => {
      if (!node || typeof node === 'string') return acc;
      if (Array.isArray(node)) {
        for (const item of node) findAll(predicate, item, acc);
        return acc;
      }
      if (predicate(node)) acc.push(node);
      findAll(predicate, node.children, acc);
      return acc;
    };

    const unmount = () => {
      if (unmounted) return;
      unmounted = true;
      for (const record of records.values()) {
        for (const slot of record.hooks) {
          if (typeof slot.cleanup === 'function') {
            slot.cleanup();
          }
          if (typeof slot.unsubscribe === 'function') {
            slot.unsubscribe();
          }
        }
      }
      records.clear();
      classInstances.clear();
    };

    rerender();
    return {
      getTree: () => tree,
      getText: () => collectText(tree),
      findAll,
      rerender,
      unmount,
    };
  }

  return { React, mount };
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

function createMockClientContext({
  withEffect = true,
  injectReturnsFiber = true,
  withLayout = true,
  failOnSlot = null,
  includeRevision = true,
  rpcHandler,
} = {}) {
  const registeredSlots = new Map();
  const activeMainFactories = [];
  const effectCleanups = [];
  const fiberDisposals = [];
  const localeNamespaces = new Map();
  const localeListeners = new Set();
  const rpcCalls = [];
  const selectPanelCalls = [];

  let activeLocale = 'zh';
  let revision = 0;

  const connection = {
    rpc: {
      async call(carrierPath, endpoint, payload, signal) {
        rpcCalls.push({ carrierPath, endpoint, payload, signal });
        if (typeof rpcHandler === 'function') {
          return rpcHandler(carrierPath, endpoint, payload, signal);
        }
        const rpcMethod = payload?.method;
        if (
          rpcMethod === 'settings.get'
          || rpcMethod === 'settings.update'
          || rpcMethod === 'settings.reset'
        ) {
          return {
            ok: true,
            value: {
              settings: createDefaultSettings(),
              legacyStatus: {
                exists: false,
                readable: false,
                globalCount: 0,
                projectCount: 0,
              },
            },
          };
        }
        if (rpcMethod === 'memory.list') {
          return {
            ok: true,
            value: {
              items: [],
              stats: {
                total: 0,
                active: 0,
                disabled: 0,
                pinned: 0,
                projectCount: 0,
                globalCount: 0,
                legacyCount: 0,
                legacyMounted: false,
              },
              legacyMounted: false,
              legacyPath: '',
              workspaceRoot: '',
            },
          };
        }
        if (rpcMethod === 'memory.stats') {
          return {
            ok: true,
            value: {
              total: 0,
              active: 0,
              disabled: 0,
              pinned: 0,
              projectCount: 0,
              globalCount: 0,
              legacyCount: 0,
              legacyMounted: false,
            },
          };
        }
        return {
          ok: true,
          value: {
            packageName: PACKAGE_NAME,
            version: PLUGIN_VERSION,
            pluginId: 'tiangong',
            nodeVersion: process.versions.node,
            upstreamModulesCount: 13,
            dshServices: { connection: true, tools: true },
            timestamp: '2026-12-14T00:00:00.000Z',
          },
        };
      },
    },
  };

  const layout = withLayout
    ? {
        selectPanel(panelKey) {
          selectPanelCalls.push(panelKey);
        },
      }
    : undefined;

  const slots = {
    inject(slotName, factory) {
      if (failOnSlot === slotName) {
        throw new Error(`Simulated slot failure on ${slotName}`);
      }
      const cleanup = factory();
      if (slotName === 'main' && typeof cleanup === 'function') {
        activeMainFactories.push(cleanup);
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (typeof cleanup === 'function') {
          cleanup();
        }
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
      if (localeNamespaces.has(ns)) {
        throw new Error(`locale namespace "${ns}" already has locale "${activeLocale}"`);
      }
      localeNamespaces.set(ns, dicts);
      return () => {
        localeNamespaces.delete(ns);
      };
    },
    bind(ns) {
      return (key) => localeNamespaces.get(ns)?.[activeLocale]?.[key] ?? key;
    },
    getLocale() {
      return includeRevision ? { active: activeLocale, revision } : { active: activeLocale };
    },
  };

  const serviceMap = new Map([
    ['slots', slots],
    ['connection', connection],
    ['locale', locale],
  ]);
  if (layout) serviceMap.set('layout', layout);

  const ctx = {
    slots,
    connection,
    locale,
    registeredSlots,
    localeNamespaces,
    localeListeners,
    rpcCalls,
    selectPanelCalls,
    get(key) {
      return serviceMap.get(key);
    },
    inject(deps, cb) {
      const pageCtx = {
        slots,
        connection,
        locale,
        layout,
        get(key) {
          return serviceMap.get(key);
        },
      };
      const disposer = cb(pageCtx);
      if (injectReturnsFiber) {
        let fiberDisposed = false;
        const fiber = {
          dispose() {
            if (fiberDisposed) return;
            fiberDisposed = true;
            if (typeof disposer === 'function') disposer();
          },
        };
        fiberDisposals.push(() => fiber.dispose());
        return fiber;
      }
      return disposer;
    },
    on(eventName, listener) {
      if (eventName === 'locale/change') {
        localeListeners.add(listener);
        return () => {
          localeListeners.delete(listener);
        };
      }
      return () => {};
    },
    off(eventName, listener) {
      if (eventName === 'locale/change') {
        localeListeners.delete(listener);
      }
    },
    withdrawMainSlot() {
      while (activeMainFactories.length > 0) {
        const fn = activeMainFactories.pop();
        fn();
      }
    },
    emitLocaleChange(nextLocale) {
      activeLocale = nextLocale;
      revision += 1;
      for (const listener of [...localeListeners]) {
        listener();
      }
    },
    dispose() {
      while (effectCleanups.length > 0) {
        const fn = effectCleanups.pop();
        fn();
      }
      while (fiberDisposals.length > 0) {
        const fn = fiberDisposals.pop();
        fn();
      }
    },
  };

  // Minor-2: 当 ctx.get 为函数时，直接访问 ctx.layout 必须显式报错以防潜伏 Cordis 告警
  Object.defineProperty(ctx, 'layout', {
    configurable: true,
    get() {
      throw new Error('Unexpected direct ctx.layout access when ctx.get is available');
    },
  });

  if (withEffect) {
    const runners = [];
    ctx.effectRunners = runners;
    ctx.effect = (fn) => {
      runners.push(fn);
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
    };
  }

  return ctx;
}

describe('M0 Built Artifacts & Client Contract', () => {
  it('loads lib/client.js via window.__ModuleLoader__.load with only react external', () => {
    const { React } = createMockReactHarness();
    const { document } = createMockDocument();
    const { spec, exportsObj, requiredIds } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: document,
    });

    assert.equal(spec.id, PACKAGE_NAME);
    assert.deepEqual([...new Set(requiredIds)], ['react']);
    assert.equal(exportsObj.name, CLIENT_PLUGIN_NAME);
    assert.deepEqual([...exportsObj.inject], ['slots', 'connection', 'locale']);
    assert.equal(typeof exportsObj.apply, 'function');
    assert.equal(typeof exportsObj.TiangongErrorBoundary, 'function');
  });

  it('dynamically imports lib/index.js and verifies Host bundle apply + dispose', async () => {
    const hostUrl = pathToFileURL(resolve(REPO_ROOT, 'lib/index.js')).href;
    const hostMod = await import(hostUrl);

    assert.equal(hostMod.name, HOST_PLUGIN_NAME);
    assert.deepEqual(hostMod.inject, ['connection']);
    assert.equal(typeof hostMod.apply, 'function');

    const routes = new Map();
    const cleanups = [];
    const mockHostCtx = {
      connection: {
        fetch: {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
      },
      get(key) {
        return key === 'connection' ? this.connection : undefined;
      },
      effect(fn) {
        const stop = fn();
        if (typeof stop === 'function') cleanups.push(stop);
        return stop;
      },
      dispose() {
        while (cleanups.length > 0) cleanups.pop()();
      },
    };

    const ret = hostMod.apply(mockHostCtx);
    assert.equal(ret, undefined);
    assert.ok(routes.has('/api/tiangong-dsh/probe'));
    mockHostCtx.dispose();
    assert.equal(routes.size, 0);
  });
});

describe('M0 Client Lifecycle, Slots, Settings & i18n', () => {
  it('supports Cordis Fiber.dispose(), cascades main slot withdrawal, and keeps cleanup idempotent', () => {
    const { React } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    // 1. Fiber 返回对象 + ctx.effect 路径
    const ctx = createMockClientContext({ withEffect: true, injectReturnsFiber: true });
    const ret = exportsObj.apply(ctx);
    assert.equal(ret, undefined);

    assert.equal(ctx.registeredSlots.get('main')?.length, 1);
    assert.equal(ctx.registeredSlots.get('sidebar.panellist')?.length, 1);
    assert.equal(ctx.registeredSlots.get('sidebar.panellist.trailing')?.length, 1);
    assert.equal(ctx.registeredSlots.get('plugins.detail.actions')?.length, 1);
    assert.equal(ctx.registeredSlots.get('settings.section')?.length, 1);
    assert.ok(mockDom.document.getElementById(TIANGONG_STYLE_ID));
    assert.ok(ctx.localeNamespaces.has(LOCALE_NAMESPACE));

    // 撤回 main 槽位必须级联注销 sidebar.panellist 与 plugins.detail.actions
    ctx.withdrawMainSlot();
    assert.equal(ctx.registeredSlots.has('main'), false);
    assert.equal(ctx.registeredSlots.has('sidebar.panellist'), false);
    assert.equal(ctx.registeredSlots.has('plugins.detail.actions'), false);
    assert.equal(ctx.registeredSlots.get('sidebar.panellist.trailing')?.length, 1);
    assert.equal(ctx.registeredSlots.get('settings.section')?.length, 1);

    // 卸载整个插件清理剩余资源
    ctx.dispose();
    assert.equal(ctx.registeredSlots.size, 0);
    assert.equal(mockDom.document.getElementById(TIANGONG_STYLE_ID), null);
    assert.equal(ctx.localeNamespaces.size, 0);

    // 2. 无 ctx.effect 回退分支：二次调用清理函数必须幂等且不重放 disposer
    const fallbackCtx = createMockClientContext({ withEffect: false, injectReturnsFiber: true });
    let fiberDisposeCount = 0;
    const origInject = fallbackCtx.inject.bind(fallbackCtx);
    fallbackCtx.inject = (deps, cb) => {
      const fiber = origInject(deps, cb);
      const origDispose = fiber.dispose.bind(fiber);
      fiber.dispose = () => {
        fiberDisposeCount += 1;
        origDispose();
      };
      return fiber;
    };

    const cleanup = exportsObj.apply(fallbackCtx);
    assert.equal(typeof cleanup, 'function');
    const expectedSlots = [
      'main',
      'sidebar.panellist',
      'sidebar.panellist.trailing',
      'plugins.detail.actions',
      'settings.section',
    ];
    assert.ok(fallbackCtx.registeredSlots.size >= 4);
    for (const slotName of expectedSlots) {
      assert.equal(fallbackCtx.registeredSlots.get(slotName)?.length, 1, `slot ${slotName} must be registered`);
    }

    cleanup();
    cleanup();
    assert.equal(fiberDisposeCount, 3, 'Fiber.dispose() must be called once per inject fiber (workspaces + layout + sidebarRightTabs)');
    assert.equal(fallbackCtx.registeredSlots.size, 0);
    assert.equal(mockDom.document.getElementById(TIANGONG_STYLE_ID), null);
  });

  it('rolls back locale and <style> when settings.section throws mid-install and allows clean re-apply', () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    const failingCtx = createMockClientContext({
      withEffect: false,
      failOnSlot: 'settings.section',
    });

    assert.throws(
      () => exportsObj.apply(failingCtx),
      /Simulated slot failure on settings\.section/,
    );

    // locale 与 <style> 与先注册槽位必须全部回滚
    assert.equal(failingCtx.localeNamespaces.size, 0, 'locale must be rolled back on partial failure');
    assert.equal(mockDom.document.getElementById(TIANGONG_STYLE_ID), null, 'style element must be rolled back');
    assert.equal(failingCtx.registeredSlots.size, 0, 'slots must be rolled back');

    // 重新安装不得报 locale namespace already exists，且新 probeController 必须可正常发起 RPC
    const healthyCtx = createMockClientContext({ withEffect: true });
    healthyCtx.localeNamespaces.clear();
    exportsObj.apply(healthyCtx);
    assert.ok(healthyCtx.registeredSlots.size >= 4);
    for (const slotName of [
      'main',
      'sidebar.panellist',
      'sidebar.panellist.trailing',
      'plugins.detail.actions',
      'settings.section',
    ]) {
      assert.equal(healthyCtx.registeredSlots.get(slotName)?.length, 1);
    }

    const mainEntry = healthyCtx.registeredSlots.get('main')[0];
    const mainTree = mount(() => mainEntry.meta.inject().renderPanel());
    assert.ok(
      healthyCtx.rpcCalls.some((c) => c.payload?.method === 'probe.status'),
      'fresh probeController must trigger probe.status RPC',
    );
    mainTree.unmount();
    healthyCtx.dispose();
    assert.equal(healthyCtx.registeredSlots.size, 0);

    // ctx.effect 重跑也必须生成全新未 disposed 的 probeController
    const rerunCleanup = healthyCtx.effectRunners[0]();
    const mainEntryAfterRerun = healthyCtx.registeredSlots.get('main')[0];
    const beforeProbeCalls = healthyCtx.rpcCalls.filter((c) => c.payload?.method === 'probe.status').length;
    const mainTreeAfter = mount(() => mainEntryAfterRerun.meta.inject().renderPanel());
    const afterProbeCalls = healthyCtx.rpcCalls.filter((c) => c.payload?.method === 'probe.status').length;
    assert.ok(afterProbeCalls > beforeProbeCalls, 'effect rerun must create fresh probeController');
    mainTreeAfter.unmount();
    rerunCleanup();
  });

  it('settings.section calls close() before layout.selectPanel("tiangong") and uses ctx.get("layout")', () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    const ctx = createMockClientContext({ withEffect: true, withLayout: true });
    const callOrder = [];
    const origSelectPanel = ctx.get('layout').selectPanel;
    ctx.get('layout').selectPanel = (panelKey) => {
      callOrder.push(`selectPanel:${panelKey}`);
      origSelectPanel(panelKey);
    };

    exportsObj.apply(ctx);
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const closeSpy = () => {
      callOrder.push('close');
    };

    const view = mount(() => React.createElement(settingsEntry.component, { close: closeSpy }));
    const openBtn = view.findAll((node) =>
      node.type === 'button' && String(node.props?.className || '').includes('tg-dsh-buttonPrimary'))[0];
    assert.ok(openBtn, 'Open TianGong Panel button should render');

    openBtn.props.onClick();
    assert.deepEqual(callOrder, ['close', `selectPanel:${SLOTS.mainPanelKey}`]);
    view.unmount();
    ctx.dispose();

    // 无 layout 时点击不应调用 close 也不抛错
    const noLayoutCtx = createMockClientContext({ withEffect: true, withLayout: false });
    exportsObj.apply(noLayoutCtx);
    const noLayoutEntry = noLayoutCtx.registeredSlots.get('settings.section')[0];
    let closedWithoutLayout = false;
    const viewNoLayout = mount(() =>
      React.createElement(noLayoutEntry.component, { close: () => { closedWithoutLayout = true; } }));
    const openBtnNoLayout = viewNoLayout.findAll((node) =>
      node.type === 'button' && String(node.props?.className || '').includes('tg-dsh-buttonPrimary'))[0];
    openBtnNoLayout.props.onClick();
    assert.equal(closedWithoutLayout, false);
    viewNoLayout.unmount();
    noLayoutCtx.dispose();
  });

  it('filters OpenTiangongAction strictly for bundle and row subjects (Minor-3)', () => {
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    const ctx = createMockClientContext({ withEffect: true });
    exportsObj.apply(ctx);
    const actionEntry = ctx.registeredSlots.get('plugins.detail.actions')[0];
    const injected = actionEntry.meta.inject();

    const renderSubject = (subject) => {
      const m = mount(() => React.createElement(actionEntry.component, { ...injected, subject }));
      const tree = m.getTree();
      m.unmount();
      return tree;
    };

    // 缺失 kind / wrong pkg / row 缺失 moduleName / row wrong moduleName 全部返回 null
    assert.equal(renderSubject({ pkg: { name: PACKAGE_NAME } }), null);
    assert.equal(renderSubject({ kind: 'bundle', pkg: { name: 'other/pkg' } }), null);
    assert.equal(renderSubject({ kind: 'row', pkg: { name: PACKAGE_NAME }, row: {} }), null);
    assert.equal(
      renderSubject({ kind: 'row', pkg: { name: PACKAGE_NAME }, row: { moduleName: 'other/pkg' } }),
      null,
    );

    // bundle & 精确匹配 row 均正常渲染并触发跳转
    const bundleTree = renderSubject({ kind: 'bundle', pkg: { name: PACKAGE_NAME } });
    assert.equal(bundleTree.type, 'button');
    bundleTree.props.onClick();
    assert.deepEqual(ctx.selectPanelCalls, [SLOTS.mainPanelKey]);

    const rowTree = renderSubject({
      kind: 'row',
      pkg: { name: PACKAGE_NAME },
      row: { moduleName: PACKAGE_NAME },
    });
    assert.equal(rowTree.type, 'button');
    ctx.dispose();
  });

  it('aligns i18n dictionaries with locale JSONs, shares one locale/change listener, and re-renders cleanly', () => {
    const zhJson = JSON.parse(readFileSync(resolve(REPO_ROOT, 'locale/zh-CN.json'), 'utf8'));
    const enJson = JSON.parse(readFileSync(resolve(REPO_ROOT, 'locale/en-US.json'), 'utf8'));
    const enMeta = JSON.parse(readFileSync(resolve(REPO_ROOT, 'locale/en.json'), 'utf8'));
    const zhMeta = JSON.parse(readFileSync(resolve(REPO_ROOT, 'locale/zh.json'), 'utf8'));

    const { $locale: zhMarker, ...zhRest } = zhDict;
    const { $locale: enMarker, ...enRest } = enDict;
    assert.equal(zhMarker, 'zh');
    assert.equal(enMarker, 'en');
    assert.ok(Object.keys(zhRest).length >= 53);
    assert.deepEqual(zhRest, zhJson);
    assert.deepEqual(enRest, enJson);
    assert.equal(enMeta.meta?.detail, 'docs/DETAIL.md');
    assert.equal(zhMeta.meta?.detail, 'docs/DETAIL.md');

    // 验证 registerTiangongLocale 幂等注销
    const dummyCtx = createMockClientContext({ withEffect: false });
    const stopLocale = registerTiangongLocale(dummyCtx);
    assert.equal(dummyCtx.localeNamespaces.has(LOCALE_NAMESPACE), true);
    stopLocale();
    stopLocale();
    assert.equal(dummyCtx.localeNamespaces.has(LOCALE_NAMESPACE), false);

    // 验证主面板与设置页共存时，仅注册 1 个 locale/change 监听器且切换语言单次刷新（Minor-4）
    const { React, mount } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    const ctx = createMockClientContext({ withEffect: true });
    let onCalls = 0;
    const origOn = ctx.on.bind(ctx);
    ctx.on = (ev, fn) => {
      if (ev === 'locale/change') onCalls += 1;
      return origOn(ev, fn);
    };

    exportsObj.apply(ctx);
    const mainEntry = ctx.registeredSlots.get('main')[0];
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];

    const mainMount = mount(() => mainEntry.meta.inject().renderPanel());
    const settingsMount = mount(() => React.createElement(settingsEntry.component, {}));

    assert.equal(onCalls, 1, 'multiple roots must share a single ctx.on("locale/change") listener');
    assert.equal(ctx.localeListeners.size, 1);
    assert.ok(mainMount.getText().includes('天工'));

    ctx.emitLocaleChange('en');
    assert.ok(mainMount.getText().includes('TianGong'));
    assert.ok(settingsMount.getText().includes('TianGong Settings'));

    mainMount.unmount();
    assert.equal(ctx.localeListeners.size, 1, 'listener remains active while second root is mounted');
    settingsMount.unmount();
    assert.equal(ctx.localeListeners.size, 0, 'listener detaches when last subscriber unmounts');
    ctx.dispose();

    // 无 locale.revision 字段时同样回退内部 version 单次递增重渲染
    const noRevCtx = createMockClientContext({ withEffect: true, includeRevision: false });
    exportsObj.apply(noRevCtx);
    const noRevMain = noRevCtx.registeredSlots.get('main')[0];
    const noRevMount = mount(() => noRevMain.meta.inject().renderPanel());
    assert.ok(noRevMount.getText().includes('天工'));
    noRevCtx.emitLocaleChange('en');
    assert.ok(noRevMount.getText().includes('TianGong'));
    noRevMount.unmount();
    noRevCtx.dispose();
  });

  it('manages styles ref-counting cleanly without hardcoded colors and isolates errors in TiangongErrorBoundary', () => {
    assert.equal(/#[0-9a-f]{3,8}\b/i.test(TIANGONG_STYLES_CSS), false);
    assert.equal(/\brgba?\s*\(/i.test(TIANGONG_STYLES_CSS), false);

    const mockDom = createMockDocument();
    const prevDocument = globalThis.document;
    globalThis.document = mockDom.document;
    try {
      const stopA = installTiangongStyles();
      const stopB = installTiangongStyles();
      const styleEl = mockDom.document.getElementById(TIANGONG_STYLE_ID);
      assert.ok(styleEl);
      assert.equal(mockDom.headChildren.length, 1);

      stopA();
      assert.ok(mockDom.document.getElementById(TIANGONG_STYLE_ID), 'style stays while refCount > 0');

      stopB();
      assert.equal(mockDom.document.getElementById(TIANGONG_STYLE_ID), null, 'style removed when refCount == 0');
      const removeCountAfterStopB = styleEl.removeCount;
      stopB();
      assert.equal(styleEl.removeCount, removeCountAfterStopB, 'repeated cleanup must be idempotent');
    } finally {
      globalThis.document = prevDocument;
    }

    // TiangongErrorBoundary 错误隔离与重试恢复
    const { React, mount } = createMockReactHarness();
    const mockDomBoundary = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDomBoundary.document,
    });
    const Boundary = exportsObj.TiangongErrorBoundary;
    let shouldThrow = true;
    const Boom = () => {
      if (shouldThrow) throw new Error('boom-render');
      return React.createElement('div', null, 'recovered-ok');
    };
    const tree = mount(() =>
      React.createElement(Boundary, { t: (k) => enDict[k] ?? k }, React.createElement(Boom)));
    assert.ok(tree.getText().includes('TianGong panel failed to render'));
    assert.ok(tree.getText().includes('boom-render'));

    shouldThrow = false;
    const retryBtn = tree.findAll((n) => n.type === 'button')[0];
    retryBtn.props.onClick();
    assert.ok(tree.getText().includes('recovered-ok'));
    tree.unmount();
  });
});
