import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  DEV_SERVER_RPC_METHODS,
  PACKAGE_NAME,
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
    let tree = null;
    let unmounted = false;

    const rerender = () => {
      if (unmounted) return;
      const pendingEffects = [];
      const seenKeys = new Set();

      const renderNode = (node, pathKey) => {
        if (node === null || node === undefined || typeof node === 'boolean') return null;
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) {
          return node.map((child, idx) => renderNode(child, `${pathKey}[${idx}]`));
        }
        if (typeof node !== 'object' || node.$$typeof !== Symbol.for('react.element')) {
          return String(node);
        }

        const { type, props } = node;
        if (type === Fragment) {
          const children = props.children === undefined
            ? []
            : (Array.isArray(props.children) ? props.children : [props.children]);
          return {
            type: 'Fragment',
            props,
            children: children.map((c, idx) => renderNode(c, `${pathKey}.f[${idx}]`)).filter((x) => x !== null),
          };
        }

        if (typeof type === 'function') {
          const recKey = `${pathKey}:${type.name || 'anon'}:${props.key ?? ''}`;
          seenKeys.add(recKey);
          if (type.prototype && type.prototype.isReactComponent) {
            let rec = records.get(recKey);
            if (!rec) {
              const inst = new type(props);
              inst.__rerender = rerender;
              rec = { isClass: true, inst, hooks: [] };
              records.set(recKey, rec);
            } else {
              rec.inst.props = props;
            }
            return renderNode(rec.inst.render(), `${recKey}.c`);
          }
          let rec = records.get(recKey);
          if (!rec) {
            rec = { hooks: [], rerender, pendingEffects };
            records.set(recKey, rec);
          }
          rec.hookIndex = 0;
          rec.pendingEffects = pendingEffects;
          const prev = activeRecord;
          activeRecord = rec;
          let rendered;
          try {
            rendered = type(props);
          } finally {
            activeRecord = prev;
          }
          return renderNode(rendered, `${recKey}.r`);
        }

        const rawChildren = props.children === undefined
          ? []
          : (Array.isArray(props.children) ? props.children : [props.children]);
        return {
          type,
          props,
          children: rawChildren.map((c, idx) => renderNode(c, `${pathKey}.${type}[${idx}]`)).filter((x) => x !== null),
        };
      };

      tree = renderNode(renderFn(), 'root');
      for (const [key, rec] of [...records.entries()]) {
        if (!seenKeys.has(key)) {
          for (const slot of rec.hooks || []) {
            if (typeof slot.cleanup === 'function') slot.cleanup();
            if (typeof slot.unsubscribe === 'function') slot.unsubscribe();
          }
          records.delete(key);
        }
      }
      for (const eff of pendingEffects) eff();
    };

    rerender();
    return {
      getTree: () => tree,
      rerender,
      unmount() {
        unmounted = true;
        for (const rec of records.values()) {
          for (const slot of rec.hooks || []) {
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
  return new Promise((resolveFn) => setTimeout(resolveFn, 20));
}

function loadClientBundle(mockReact) {
  const code = readFileSync(resolve(REPO_ROOT, 'lib/client.js'), 'utf8');
  const registered = [];
  const requiredIds = [];
  const doc = {
    head: { appendChild() {}, removeChild() {} },
    body: { appendChild() {} },
    createElement() {
      return { id: '', textContent: '', setAttribute() {}, hasAttribute: () => false, remove() {} };
    },
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { registered.push(spec); },
      },
      addEventListener() {},
      removeEventListener() {},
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
  return { exportsObj, requiredIds };
}

function createClientCtx(rpcHandler) {
  const registeredSlots = new Map();
  const cleanups = [];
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
        const arr = registeredSlots.get(meta.name) ?? [];
        const idx = arr.indexOf(entry);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) registeredSlots.delete(meta.name);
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
  const services = new Map([
    ['slots', slots],
    ['connection', connection],
    ['locale', locale],
    ['layout', layout],
  ]);

  return {
    slots,
    connection,
    locale,
    get(key) {
      return services.get(key);
    },
    inject(_deps, cb) {
      return cb({ slots, locale, connection, layout, get: (key) => services.get(key) });
    },
    on() {
      return () => {};
    },
    effect(fn) {
      const stop = fn();
      if (typeof stop === 'function') cleanups.push(stop);
      return stop;
    },
    registeredSlots,
    dispose() {
      while (cleanups.length > 0) cleanups.pop()();
    },
  };
}

describe('W3 Client DevServersTab & 7-Tab Main Panel Integration', () => {
  it('exposes all 12 .tg-dsh-dev* classes and warn/stopped status pill styles without hardcoded colors', () => {
    const requiredClasses = [
      '.tg-dsh-devTab',
      '.tg-dsh-devList',
      '.tg-dsh-devItem',
      '.tg-dsh-devCommand',
      '.tg-dsh-devMeta',
      '.tg-dsh-devDetectedCard',
      '.tg-dsh-devDetectedList',
      '.tg-dsh-devDetectedItem',
      '.tg-dsh-devLogsDrawer',
      '.tg-dsh-devLogsHeader',
      '.tg-dsh-devLogsOutput',
      '.tg-dsh-devLogLine',
    ];
    for (const cls of requiredClasses) {
      assert.equal(TIANGONG_STYLES_CSS.includes(cls), true, `Missing CSS class ${cls}`);
    }
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-statusPill\[data-tone="warn"\]/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-statusPill\[data-tone="stopped"\]/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-tabs\s*\{[^}]*flex-wrap:\s*wrap;/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-devDetectedItem\s*>\s*\.tg-dsh-memItemHead\s*\{[^}]*flex:\s*1 1 100%;/);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(TIANGONG_STYLES_CSS), false, 'Must not contain hardcoded hex colors');
    assert.equal(/\brgba?\s*\(/.test(TIANGONG_STYLES_CSS), false, 'Must not contain hardcoded rgb/rgba colors');
  });

  it('renders 7 main tabs and exercises DevServersTab list, legacy readonly, start/stop, logs, adopt, secret draft preservation, and inline delete', async () => {
    const { React, mount } = createMockReactHarness();
    const { exportsObj, requiredIds } = loadClientBundle(React);
    assert.deepEqual([...new Set(requiredIds)], ['react']);

    let servers = [
      {
        id: 'web',
        name: 'Web Vite',
        command: 'npm',
        args: ['run', 'dev'],
        cwd: '.',
        port: 5173,
        readyUrl: 'http://127.0.0.1:5173',
        dependsOn: ['legacy-api'],
        source: 'dsh',
        readOnlySource: false,
        status: 'stopped',
        pid: null,
      },
      {
        id: 'legacy-api',
        name: 'Legacy API',
        command: 'node',
        args: ['server.mjs'],
        cwd: '.',
        port: 4000,
        source: 'legacy-tiangong',
        readOnlySource: true,
        status: 'starting',
        pid: 31337,
      },
    ];
    let detected = [
      {
        id: 'docs',
        name: 'Docs Preview',
        command: 'npm',
        args: ['run', 'preview'],
        cwd: '.',
        port: 4173,
        detectedBy: 'package.json',
      },
    ];
    const rpcCalls = [];

    const ctx = createClientCtx(({ method, payload, getSettings }) => {
      rpcCalls.push({ method, payload });
      if (method === 'probe.status') {
        return { ok: true, value: { version: '0.2.0-alpha.0', nodeVersion: '24.15.0', upstreamModulesCount: 14, dshServices: {} } };
      }
      if (method === 'settings.get') {
        return { ok: true, value: { settings: getSettings(), legacyStatus: { exists: false, readable: false } } };
      }
      if (method === 'usage.overview') {
        return { ok: true, value: buildEmptyOverviewResponse() };
      }
      if (method === 'usage.balance') {
        return { ok: true, value: { ok: false, available: false, wallets: [], reason: 'unavailable', fetchedAt: Date.now(), threshold: 0 } };
      }
      if (method === DEV_SERVER_RPC_METHODS.list) {
        return {
          ok: true,
          value: {
            workspaceRoot: '/tmp/ws',
            servers: servers.map((s) => ({ ...s })),
            detected: payload?.includeDetected ? detected.map((d) => ({ ...d })) : [],
          },
        };
      }
      if (method === DEV_SERVER_RPC_METHODS.start) {
        servers = servers.map((s) => (s.id === payload.id ? { ...s, status: 'running', pid: 4242, detectedUrl: 'http://127.0.0.1:5173' } : s));
        return { ok: true, value: { server: servers.find((s) => s.id === payload.id) } };
      }
      if (method === DEV_SERVER_RPC_METHODS.stop) {
        servers = servers.map((s) => (s.id === payload.id ? { ...s, status: 'stopped', pid: null } : s));
        return { ok: true, value: { stopped: true } };
      }
      if (method === DEV_SERVER_RPC_METHODS.logs) {
        return {
          ok: true,
          value: {
            id: payload.id,
            lines: [
              { ts: 1700000000000, stream: 'stdout', text: 'Listening on http://127.0.0.1:5173 (token=[REDACTED])' },
            ],
          },
        };
      }
      if (method === DEV_SERVER_RPC_METHODS.configure) {
        if (payload.action === 'delete') {
          servers = servers.filter((s) => s.id !== payload.id);
          return { ok: true, value: { deleted: true } };
        }
        if (String(payload?.server?.command || '').includes('secret-reject')) {
          return {
            ok: false,
            error: {
              code: 'tiangong/secret-detected',
              message: 'Secret detected',
              details: { fields: ['command'] },
            },
          };
        }
        const next = {
          ...payload.server,
          source: 'dsh',
          readOnlySource: false,
          status: 'stopped',
          pid: null,
        };
        const existingIdx = servers.findIndex((s) => s.id === next.id);
        if (existingIdx >= 0) {
          servers = servers.map((s, idx) => (idx === existingIdx ? next : s));
        } else {
          servers = [...servers, next];
        }
        detected = detected.filter((d) => d.id !== next.id);
        return { ok: true, value: { server: next } };
      }
      return { ok: true, value: {} };
    });

    exportsObj.apply(ctx);

    const mainEntry = ctx.registeredSlots.get('main')[0];
    const mainMount = mount(() => React.createElement(mainEntry.component, mainEntry.meta.inject()));
    await flushMicrotasks();

    // Verify 7 tabs exist
    const tabBtns = findNodes(mainMount.getTree(), (n) => n.type === 'button' && n.props?.role === 'tab' && String(n.props?.id || '').startsWith('tg-dsh-tab-'));
    assert.deepEqual(
      tabBtns.map((b) => b.props.id),
      ['tg-dsh-tab-usage', 'tg-dsh-tab-memory', 'tg-dsh-tab-search', 'tg-dsh-tab-devServers',
        'tg-dsh-tab-review', 'tg-dsh-tab-engineering', 'tg-dsh-tab-guards'],
    );

    // Switch to Dev Servers tab
    tabBtns[3].props.onClick();
    await flushMicrotasks();

    const initialText = collectText(mainMount.getTree());
    assert.match(initialText, /DSH 原生/);
    assert.match(initialText, /Web Vite/);
    assert.match(initialText, /Legacy API/);
    assert.match(initialText, /只读 · \.tiangong/);
    assert.match(initialText, /Docs Preview/);

    // Legacy item in 'starting' state (not initiated by current button click) must show 停止 (stop)
    const initialStopBtns = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '停止');
    assert.equal(initialStopBtns.length, 1, 'Starting server row should render stop button matching its stop action');

    // Legacy item must NOT render a delete button; only DSH item renders delete
    const deleteBtns = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '删除');
    assert.equal(deleteBtns.length, 1, 'Only non-legacy .tiangong-dsh server should have a delete button');

    // Edit 'web' server and save -> must preserve dependsOn and omit env so backend keeps persisted env
    const editBtns = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '编辑服务');
    assert.ok(editBtns.length >= 1);
    editBtns[0].props.onClick();
    await flushMicrotasks();
    const editForm = findNodes(mainMount.getTree(), (n) => n.type === 'form')[0];
    editForm.props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();
    const editCall = [...rpcCalls].reverse().find((c) => c.method === DEV_SERVER_RPC_METHODS.configure && c.payload?.server?.id === 'web');
    assert.ok(editCall, 'Edit submit must call devServers.configure');
    assert.deepEqual([...editCall.payload.server.dependsOn], ['legacy-api'], 'Edit submit must preserve existing dependsOn');
    assert.equal(Object.hasOwn(editCall.payload.server, 'env'), false, 'Edit submit must omit env so backend preserves persisted env');

    // Start web server -> verify status flips to 运行中
    const startBtns = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '启动');
    assert.ok(startBtns.length >= 1);
    startBtns[0].props.onClick();
    await flushMicrotasks();
    assert.match(collectText(mainMount.getTree()), /运行中/);

    // Open logs drawer -> verify redacted log line renders
    const logsBtns = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '日志');
    logsBtns[0].props.onClick();
    await flushMicrotasks();
    assert.match(collectText(mainMount.getTree()), /Listening on http:\/\/127\.0\.0\.1:5173 \(token=\[REDACTED\]\)/);

    // Stop web server
    const stopBtns = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '停止');
    stopBtns[0].props.onClick();
    await flushMicrotasks();
    assert.equal(rpcCalls.some((c) => c.method === DEV_SERVER_RPC_METHODS.stop && c.payload.id === 'web'), true);

    // Adopt detected candidate
    const adoptBtn = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '采纳配置')[0];
    assert.ok(adoptBtn);
    adoptBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(
      rpcCalls.some((c) => c.method === DEV_SERVER_RPC_METHODS.configure && c.payload?.server?.id === 'docs'),
      true,
    );

    // Open Add Server form -> submit secret-rejected payload -> error title & message displayed AND draft preserved
    const addBtn = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '新增服务')[0];
    addBtn.props.onClick();
    await flushMicrotasks();
    const formInputs = findNodes(mainMount.getTree(), (n) => n.type === 'input');
    const idInput = formInputs.find((i) => i.props?.id === 'tg-dsh-dev-id') || formInputs[0];
    const cmdInput = formInputs.find((i) => i.props?.id === 'tg-dsh-dev-command') || formInputs[2];
    idInput.props.onChange({ target: { value: 'secret-srv' } });
    cmdInput.props.onChange({ target: { value: 'secret-reject-cmd' } });
    const formEl = findNodes(mainMount.getTree(), (n) => n.type === 'form')[0];
    formEl.props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();
    const afterSecretText = collectText(mainMount.getTree());
    assert.match(afterSecretText, /配置校验或保存失败/);
    assert.match(afterSecretText, /检测到疑似密钥或凭据/);
    const preservedInputs = findNodes(mainMount.getTree(), (n) => n.type === 'input');
    const preservedCmd = preservedInputs.find((i) => i.props?.id === 'tg-dsh-dev-command') || preservedInputs[2];
    assert.equal(preservedCmd.props.value, 'secret-reject-cmd', 'Secret rejection must preserve user form draft');

    // Inline two-step confirm delete on 'web'
    const delBtn1 = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '删除')[0];
    delBtn1.props.onClick();
    await flushMicrotasks();
    const confirmDelBtn = findNodes(mainMount.getTree(), (n) => n.type === 'button' && collectText(n) === '确认删除')[0];
    assert.ok(confirmDelBtn, 'First click on Delete must transition to inline Confirm Delete');
    confirmDelBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(
      rpcCalls.some((c) => c.method === DEV_SERVER_RPC_METHODS.configure && c.payload?.action === 'delete'),
      true,
    );

    mainMount.unmount();
    ctx.dispose();
  });
});
