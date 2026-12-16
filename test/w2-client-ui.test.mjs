import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  PACKAGE_NAME,
  SLOTS,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import { TIANGONG_STYLES_CSS } from '../src/dsh/client/styles.js';
import { buildEmptyOverviewResponse } from '../src/dsh/usage/types.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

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
      if (Array.isArray(item)) out.push(...normalizeChildren(item));
      else if (item !== null && item !== undefined && typeof item !== 'boolean') out.push(item);
    }
    return out;
  }

  function createElement(type, props, ...children) {
    const normalized = normalizeChildren(children);
    const mergedProps = props ? { ...props } : {};
    if (normalized.length === 1) mergedProps.children = normalized[0];
    else if (normalized.length > 1) mergedProps.children = normalized;
    return { $$typeof: Symbol.for('react.element'), type, props: mergedProps };
  }

  function nextSlot() {
    const idx = activeRecord.hookIndex;
    activeRecord.hookIndex += 1;
    if (idx >= activeRecord.hooks.length) activeRecord.hooks.push({});
    return activeRecord.hooks[idx];
  }

  function useState(initial) {
    const slot = nextSlot();
    const record = activeRecord;
    if (!slot.initialized) {
      slot.value = typeof initial === 'function' ? initial() : initial;
      slot.initialized = true;
    }
    const setState = (next) => {
      const val = typeof next === 'function' ? next(slot.value) : next;
      if (!Object.is(val, slot.value)) {
        slot.value = val;
        record.rerender?.();
      }
    };
    return [slot.value, setState];
  }

  function useRef(initial) {
    const slot = nextSlot();
    if (!slot.initialized) {
      slot.ref = { current: initial };
      slot.initialized = true;
    }
    return slot.ref;
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return prev.some((v, i) => !Object.is(v, next[i]));
  }

  function useEffect(effect, deps) {
    const slot = nextSlot();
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
        if (typeof cleanup === 'function') slot.cleanup = cleanup;
      });
    }
  }

  function useSyncExternalStore(subscribe, getSnapshot) {
    const slot = nextSlot();
    const record = activeRecord;
    if (!slot.initialized || slot.subscribe !== subscribe) {
      if (typeof slot.unsubscribe === 'function') slot.unsubscribe();
      slot.initialized = true;
      slot.subscribe = subscribe;
      slot.unsubscribe = subscribe(() => record.rerender?.());
    }
    return getSnapshot();
  }

  const React = { Fragment, Component, createElement, useState, useRef, useEffect, useSyncExternalStore };

  function mount(renderFn) {
    const records = new Map();
    const instances = new Map();
    let tree = null;
    let unmounted = false;

    const rerender = () => {
      if (unmounted) return;
      const pendingEffects = [];
      const renderNode = (node, path) => {
        if (node === null || node === undefined || typeof node === 'boolean') return null;
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) {
          return node.map((c, i) => renderNode(c, `${path}[${i}]`)).filter((c) => c !== null);
        }
        if (node.type === Fragment) return renderNode(node.props?.children ?? null, `${path}.f`);
        if (typeof node.type === 'function') {
          if (node.type.prototype?.isReactComponent) {
            let inst = instances.get(path);
            if (!inst) {
              inst = new node.type(node.props);
              instances.set(path, inst);
            } else {
              inst.props = node.props;
            }
            inst.__rerender = rerender;
            return renderNode(inst.render(), `${path}.c`);
          }
          let rec = records.get(path);
          if (!rec || rec.type !== node.type) {
            if (rec) {
              for (const slot of rec.hooks) {
                if (typeof slot.cleanup === 'function') slot.cleanup();
                if (typeof slot.unsubscribe === 'function') slot.unsubscribe();
              }
            }
            rec = { type: node.type, hooks: [], hookIndex: 0, pendingEffects: [], rerender };
            records.set(path, rec);
          }
          rec.hookIndex = 0;
          rec.pendingEffects = [];
          rec.rerender = rerender;
          const prev = activeRecord;
          activeRecord = rec;
          let rendered;
          try {
            rendered = node.type(node.props);
          } finally {
            activeRecord = prev;
          }
          pendingEffects.push(...rec.pendingEffects);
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
      for (const eff of pendingEffects) eff();
    };

    rerender();
    return {
      getTree: () => tree,
      rerender,
      unmount() {
        unmounted = true;
        for (const rec of records.values()) {
          for (const slot of rec.hooks) {
            if (typeof slot.cleanup === 'function') slot.cleanup();
            if (typeof slot.unsubscribe === 'function') slot.unsubscribe();
          }
        }
      },
    };
  }

  return { React, mount };
}

function findNodes(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out;
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(tree)) out.push(tree);
  if (Array.isArray(tree.children)) {
    for (const c of tree.children) findNodes(c, predicate, out);
  }
  return out;
}

function collectText(tree) {
  if (tree === null || tree === undefined) return '';
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(collectText).join(' ');
  if (typeof tree === 'object' && Array.isArray(tree.children)) {
    return tree.children.map(collectText).join(' ');
  }
  return '';
}

function flushMicrotasks() {
  return new Promise((resolveFn) => setTimeout(resolveFn, 15));
}

function loadClientBundle(mockReact) {
  const code = readFileSync(resolve(REPO_ROOT, 'lib/client.js'), 'utf8');
  const registered = [];
  const requiredIds = [];
  const listeners = new Map();
  const winListeners = new Map();
  const doc = {
    head: { appendChild() {}, removeChild() {} },
    body: { appendChild() {} },
    createElement() {
      return { id: '', textContent: '', setAttribute() {}, hasAttribute: () => false, remove() {} };
    },
    getElementById: () => null,
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { registered.push(spec); },
      },
      addEventListener(type, fn) {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
      innerWidth: 1280,
      innerHeight: 800,
    },
    document: doc,
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  new vm.Script(code, { filename: 'lib/client.js' }).runInContext(ctx);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].id, PACKAGE_NAME);
  const exportsObj = registered[0].factory((id) => {
    requiredIds.push(id);
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected top-level require: ${id}`);
  });
  return { exportsObj, requiredIds, docListeners: listeners, winListeners };
}

function createClientCtx(rpcHandler) {
  const registeredSlots = new Map();
  const cleanups = [];
  const openedSessions = [];
  let activeSettings = createDefaultSettings();

  const slots = {
    inject(_name, factory) {
      return factory();
    },
    register(meta, component) {
      const list = registeredSlots.get(meta.name) ?? [];
      const entry = { meta, component };
      list.push(entry);
      registeredSlots.set(meta.name, list);
      return () => {
        const curr = registeredSlots.get(meta.name) ?? [];
        const idx = curr.indexOf(entry);
        if (idx >= 0) curr.splice(idx, 1);
        if (curr.length === 0) registeredSlots.delete(meta.name);
      };
    },
  };

  const localeStore = new Map();
  const locale = {
    register(ns, dicts) {
      localeStore.set(ns, dicts);
      return () => localeStore.delete(ns);
    },
    bind(ns) {
      return (k) => localeStore.get(ns)?.zh?.[k] ?? k;
    },
    getLocale() {
      return { active: 'zh', revision: 1 };
    },
  };

  const connection = {
    rpc: {
      async call(carrierPath, endpoint, payload, signal) {
        return rpcHandler({
          carrierPath,
          endpoint,
          method: payload?.method,
          payload: payload?.payload,
          signal,
          getSettings: () => activeSettings,
          setSettings: (s) => { activeSettings = s; },
        });
      },
    },
  };

  const layout = { selectPanel() {} };
  const sessions = {
    open(sid) { openedSessions.push(sid); },
  };
  const services = new Map([
    ['slots', slots],
    ['locale', locale],
    ['connection', connection],
    ['layout', layout],
    ['sessions', sessions],
  ]);

  const ctx = {
    slots,
    locale,
    connection,
    registeredSlots,
    openedSessions,
    get: (k) => services.get(k),
    inject(_deps, cb) {
      return cb({ slots, locale, connection, layout, sessions, get: (k) => services.get(k) });
    },
    on: () => () => {},
    effect(fn) {
      const c = fn();
      if (typeof c === 'function') cleanups.push(c);
      return c;
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()();
    },
  };
  return ctx;
}

describe('W2 Client UI E2E Integration (lib/client.js)', () => {
  it('registers SearchTab, ComposerMemoryButton, SessionMemorySection, BalanceCard & Guards Settings cleanly and disposes with zero residue', async () => {
    const { React, mount } = createMockReactHarness();
    const { exportsObj, requiredIds } = loadClientBundle(React);
    assert.deepEqual([...new Set(requiredIds)], ['react']);

    const searchCalls = [];
    const settingsUpdates = [];
    const ctx = createClientCtx(({ method, payload, getSettings, setSettings }) => {
      if (method === 'probe.status') {
        return {
          ok: true,
          value: {
            version: '0.2.0-alpha.0',
            nodeVersion: '24.15.0',
            upstreamModulesCount: 14,
            dshServices: { connection: true, sessionQuery: true, deepseekAccount: true },
          },
        };
      }
      if (method === 'settings.get') {
        return {
          ok: true,
          value: { settings: getSettings(), legacyStatus: { exists: false, readable: false } },
        };
      }
      if (method === 'settings.update') {
        settingsUpdates.push(payload);
        const cur = getSettings();
        const patch = payload?.patch ?? payload ?? {};
        const next = {
          ...cur,
          ...(patch?.usage ? { usage: { ...cur.usage, ...patch.usage } } : {}),
          ...(patch?.guards ? { guards: { ...cur.guards, ...patch.guards } } : {}),
        };
        setSettings(next);
        return { ok: true, value: { settings: next } };
      }
      if (method === 'usage.overview') {
        return { ok: true, value: buildEmptyOverviewResponse() };
      }
      if (method === 'usage.balance') {
        return {
          ok: true,
          value: {
            ok: true,
            available: true,
            wallets: [{ currency: 'CNY', totalBalance: 12.5, grantedBalance: 2.5, toppedUpBalance: 10 }],
            reason: '',
            fetchedAt: Date.now(),
            threshold: 20,
          },
        };
      }
      if (method === 'usage.search') {
        searchCalls.push(payload);
        if (!payload?.query) {
          return { ok: true, value: { supported: true, searched: false, query: '', items: [], nextCursor: null, reason: '' } };
        }
        return {
          ok: true,
          value: {
            supported: true,
            searched: true,
            query: payload.query,
            items: [
              {
                sessionId: payload.cursor ? 'sess-page-2' : 'sess-page-1',
                createdAt: Date.now(),
                cwd: '/workspace/demo',
                parentSession: '',
                origin: 'user',
                live: true,
                persisted: true,
                formatStatus: 'ok',
                bestMatch: { seq: 4, type: 'user/message', time: Date.now(), surface: 'chat', snippet: '命中天工检索关键词' },
              },
            ],
            nextCursor: payload.cursor ? null : 'opaque-cursor-2',
            reason: '',
          },
        };
      }
      if (method === 'memory.list') {
        return {
          ok: true,
          value: {
            items: [
              {
                key: 'project:1-rule.md',
                id: 1,
                title: 'PowerShell 禁双与号',
                memoryType: 'lesson',
                scope: 'project',
                source: 'project',
                readOnly: false,
                body: '使用分号分隔命令',
                why: 'PowerShell 5.1 语法限制',
                howToApply: '执行命令时',
                triggers: { keywords: ['powershell'], paths: [], errorCategories: [] },
              },
            ],
            stats: { total: 1, active: 1, disabled: 0, pinned: 0, projectCount: 1, globalCount: 0, legacyCount: 0 },
          },
        };
      }
      return { ok: true, value: {} };
    });

    exportsObj.apply(ctx);

    // Verify new slots are registered
    assert.equal(ctx.registeredSlots.get('conversation.input.right')?.[0]?.meta?.id, SLOTS.composerMemoryId);
    assert.equal(ctx.registeredSlots.get('conversation.session.panel.section')?.[0]?.meta?.id, SLOTS.sessionMemorySectionId);

    // 1. Mount Main Panel: verify BalanceCard in UsageTab + switch to SearchTab
    const mainEntry = ctx.registeredSlots.get('main')[0];
    const mainMount = mount(() => React.createElement(mainEntry.component, mainEntry.meta.inject()));
    await flushMicrotasks();

    const usageText = collectText(mainMount.getTree());
    assert.match(usageText, /12\.50|12\.5/);
    assert.match(usageText, /低于预算阈值/);

    const searchTabBtn = findNodes(mainMount.getTree(), (n) => n.type === 'button' && n.props?.id === 'tg-dsh-tab-search')[0];
    assert.ok(searchTabBtn, 'Search tab button must exist');
    searchTabBtn.props.onClick();
    await flushMicrotasks();

    // Idle state before searching
    assert.match(collectText(mainMount.getTree()), /尚未开始检索/);

    // Enter query and submit search
    const searchInput = findNodes(mainMount.getTree(), (n) => n.type === 'input' && n.props?.className?.includes('tg-dsh-input'))[0];
    searchInput.props.onChange({ target: { value: '天工' } });
    const formNode = findNodes(mainMount.getTree(), (n) => n.type === 'form')[0];
    formNode.props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();

    const resultText = collectText(mainMount.getTree());
    assert.match(resultText, /sess-page-1/);
    assert.match(resultText, /命中天工检索关键词/);

    // Load more via opaque cursor
    const loadMoreBtn = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n).includes('加载更多'))[0];
    assert.ok(loadMoreBtn, 'Load more button must render when nextCursor is present');
    loadMoreBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(searchCalls.length, 2);
    assert.equal(searchCalls[1].cursor, 'opaque-cursor-2');
    assert.match(collectText(mainMount.getTree()), /sess-page-2/);
    mainMount.unmount();

    // 2. Mount ComposerMemoryButton slot and open overlay
    const composerEntry = ctx.registeredSlots.get('conversation.input.right')[0];
    const composerMount = mount(() => React.createElement(composerEntry.component, {}));
    const toggleBtn = findNodes(composerMount.getTree(), (n) => n.type === 'button' && n.props?.className?.includes('tg-dsh-composerBtn'))[0];
    assert.ok(toggleBtn);
    toggleBtn.props.onClick();
    await flushMicrotasks();
    assert.match(collectText(composerMount.getTree()), /PowerShell 禁双与号/);
    composerMount.unmount();

    // 3. Mount SessionMemorySection slot
    const sessionMemEntry = ctx.registeredSlots.get('conversation.session.panel.section')[0];
    const sessionMemMount = mount(() => React.createElement(sessionMemEntry.component, { presentation: 'docked' }));
    await flushMicrotasks();
    assert.match(collectText(sessionMemMount.getTree()), /PowerShell 禁双与号/);
    sessionMemMount.unmount();

    // 4. Mount SettingsSection and toggle a guard switch
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const settingsMount = mount(() => React.createElement(settingsEntry.component, { close() {} }));
    await flushMicrotasks();
    assert.match(collectText(settingsMount.getTree()), /事中安全围栏与命令纠偏/);
    const switches = findNodes(settingsMount.getTree(), (n) => n.type === 'button' && n.props?.role === 'switch');
    assert.ok(switches.length >= 6, 'SettingsSection must include guard switches');
    const commitSwitch = switches.find((s) => String(s.props?.['aria-label'] || '').includes('git commit'));
    assert.ok(commitSwitch, 'git commit review switch must exist');
    commitSwitch.props.onClick();
    await flushMicrotasks();
    assert.ok(
      settingsUpdates.some((u) => {
        const g = u?.patch?.guards ?? u?.guards;
        return g && g.commitReviewEnabled === false;
      }),
    );
    settingsMount.unmount();

    // 5. Dispose leaves zero registered slots
    ctx.dispose();
    assert.equal(ctx.registeredSlots.size, 0);
  });

  it('covers #31 M-4 & Minor-5: CSS vertical sessionMemoryHead, Esc/outside-click close + focus return, unavailable balance, zero-match clear & invalid threshold draft', async () => {
    // M-4 CSS layout assertions
    const headBlock = /\.tg-dsh-sessionMemoryHead\s*\{[^}]*\}/.exec(TIANGONG_STYLES_CSS)?.[0] || '';
    assert.match(headBlock, /flex-direction:\s*column;/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-composerOverlay[\s\S]*box-sizing:\s*border-box;/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-sessionMemory[\s\S]*box-sizing:\s*border-box;/);

    const { React, mount } = createMockReactHarness();
    const { exportsObj, docListeners, winListeners } = loadClientBundle(React);
    const settingsUpdates = [];
    const ctx = createClientCtx(({ method, payload, getSettings }) => {
      if (method === 'probe.status') {
        return { ok: true, value: { version: '0.2.0-alpha.0', nodeVersion: '24.15.0', upstreamModulesCount: 14, dshServices: {} } };
      }
      if (method === 'settings.get') {
        return { ok: true, value: { settings: getSettings(), legacyStatus: { exists: false, readable: false } } };
      }
      if (method === 'settings.update') {
        settingsUpdates.push(payload);
        return { ok: true, value: { settings: getSettings() } };
      }
      if (method === 'usage.overview') {
        return { ok: true, value: buildEmptyOverviewResponse() };
      }
      if (method === 'usage.balance') {
        return { ok: true, value: { ok: false, available: false, wallets: [], reason: 'account_service_unavailable', fetchedAt: Date.now(), threshold: 0 } };
      }
      if (method === 'usage.search') {
        return { ok: true, value: { supported: true, searched: Boolean(payload?.query), query: payload?.query || '', items: [], nextCursor: null, reason: '' } };
      }
      if (method === 'memory.list') {
        return { ok: true, value: { items: [], stats: { total: 0, active: 0, disabled: 0, pinned: 0, projectCount: 0, globalCount: 0, legacyCount: 0 } } };
      }
      return { ok: true, value: {} };
    });

    exportsObj.apply(ctx);

    // 1. UsageTab unavailable balance must not render 0 balance
    const mainEntry = ctx.registeredSlots.get('main')[0];
    const mainMount = mount(() => React.createElement(mainEntry.component, mainEntry.meta.inject()));
    await flushMicrotasks();
    const usageText = collectText(mainMount.getTree());
    assert.match(usageText, /余额不可知/);
    assert.equal(/¥0\.00/.test(usageText), false);

    // 2. SearchTab zero-match state + clear rescue button
    const searchTabBtn = findNodes(mainMount.getTree(), (n) => n.type === 'button' && n.props?.id === 'tg-dsh-tab-search')[0];
    searchTabBtn.props.onClick();
    await flushMicrotasks();
    const searchInput = findNodes(mainMount.getTree(), (n) => n.type === 'input' && n.props?.className?.includes('tg-dsh-input'))[0];
    searchInput.props.onChange({ target: { value: 'no-such-hit' } });
    findNodes(mainMount.getTree(), (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();
    assert.match(collectText(mainMount.getTree()), /筛选无匹配结果/);
    const clearBtn = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n).includes('清空'))[0];
    assert.ok(clearBtn);
    clearBtn.props.onClick();
    await flushMicrotasks();
    assert.match(collectText(mainMount.getTree()), /尚未开始检索/);
    mainMount.unmount();

    // 3. ComposerMemoryButton Esc close, focus return & listener cleanup
    const composerEntry = ctx.registeredSlots.get('conversation.input.right')[0];
    const composerMount = mount(() => React.createElement(composerEntry.component, {}));
    const toggleBtn = findNodes(composerMount.getTree(), (n) => n.type === 'button' && n.props?.className?.includes('tg-dsh-composerBtn'))[0];
    let focusedCount = 0;
    if (toggleBtn.props?.ref && typeof toggleBtn.props.ref === 'object') {
      toggleBtn.props.ref.current = {
        focus() { focusedCount += 1; },
        contains: () => false,
        getBoundingClientRect: () => ({ top: 600, bottom: 632, left: 400, right: 480, width: 80, height: 32 }),
      };
    }
    toggleBtn.props.onClick();
    await flushMicrotasks();
    const openedOverlays = findNodes(composerMount.getTree(), (n) => n.props?.className?.includes('tg-dsh-composerOverlay'));
    assert.equal(openedOverlays.length, 1);
    assert.ok(openedOverlays[0].props?.style?.bottom, 'Top-placed overlay should anchor via bottom CSS property');
    assert.equal(openedOverlays[0].props?.style?.top, undefined, 'Top-placed overlay should not set top CSS property');
    const keydownListeners = [
      ...(winListeners.get('keydown') || []),
      ...(docListeners.get('keydown') || []),
    ];
    assert.ok(keydownListeners.length >= 1);
    for (const fn of keydownListeners) {
      fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }
    await flushMicrotasks();
    assert.equal(findNodes(composerMount.getTree(), (n) => n.props?.className?.includes('tg-dsh-composerOverlay')).length, 0);
    assert.equal(focusedCount >= 1, true, 'Closing overlay via Escape must return focus to trigger button');
    assert.equal((winListeners.get('keydown')?.size ?? 0) + (docListeners.get('keydown')?.size ?? 0), 0, 'Escape close must detach keydown listeners');

    // Re-open and verify outside pointerdown closes without leaking listeners
    toggleBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(findNodes(composerMount.getTree(), (n) => n.props?.className?.includes('tg-dsh-composerOverlay')).length, 1);
    const pointerListeners = [
      ...(winListeners.get('pointerdown') || []),
      ...(docListeners.get('pointerdown') || []),
    ];
    assert.ok(pointerListeners.length >= 1);
    for (const fn of pointerListeners) {
      fn({ target: { outside: true } });
    }
    await flushMicrotasks();
    assert.equal(findNodes(composerMount.getTree(), (n) => n.props?.className?.includes('tg-dsh-composerOverlay')).length, 0);
    assert.equal((winListeners.get('pointerdown')?.size ?? 0) + (docListeners.get('pointerdown')?.size ?? 0), 0, 'Outside pointerdown close must detach listeners');
    composerMount.unmount();

    // 4. SettingsSection invalid negative threshold preserves draft without issuing settings.update
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const settingsMount = mount(() => React.createElement(settingsEntry.component, { close() {} }));
    await flushMicrotasks();
    const thresholdInput = findNodes(settingsMount.getTree(), (n) => n.type === 'input' && n.props?.id === 'tg-dsh-usage-balance-threshold')[0];
    assert.ok(thresholdInput);
    thresholdInput.props.onChange({ target: { value: '-5' } });
    const applyBtns = findNodes(settingsMount.getTree(), (n) => n.type === 'button' && collectText(n).includes('应用'));
    applyBtns[applyBtns.length - 1].props.onClick();
    await flushMicrotasks();
    assert.equal(settingsUpdates.length, 0, 'Invalid threshold must be blocked before calling settings.update');
    const updatedInput = findNodes(settingsMount.getTree(), (n) => n.type === 'input' && n.props?.id === 'tg-dsh-usage-balance-threshold')[0];
    assert.equal(updatedInput.props.value, '-5', 'Invalid draft value must be preserved');
    settingsMount.unmount();

    ctx.dispose();
  });
});
