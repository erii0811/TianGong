/**
 * 天工 DSH M1 记忆系统与设置完整单测套件
 * - Part 1：config/store、memory/paths、memory/markdown-repo、memory/legacy-source、
 *   memory/service、以及 Client 入口集成（TiangongMainView + MemoryTab + SettingsSection + SidebarTrailing）。
 * - Part 2：memory/tools、memory/injection、memory/reminders、rpc/memory-rpc、host/index。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  HOST_PLUGIN_NAME,
  LOCALE_NAMESPACE,
  MEMORY_LIMITS,
  MEMORY_PROMPT_SECTION_NAME,
  MEMORY_PROMPT_SECTION_ORDER,
  MEMORY_RPC_METHODS,
  MEMORY_TOOL_NAMES,
  PACKAGE_NAME,
  PLUGIN_VERSION,
  REMINDER_MESSAGE_SOURCE_KIND,
  RPC_CHANNELS,
  SETTINGS_RPC_METHODS,
  SLOTS,
  STORAGE_DOMAIN_NAME,
  STORAGE_DOMAIN_VERSION,
  STORAGE_TABLES,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import {
  MEMORY_META_SCHEMA,
  SETTINGS_SCHEMA,
  TIANGONG_STORAGE_SPEC,
  USAGE_SUMMARY_SCHEMA,
  createTiangongStoreController,
  normalizeSettings,
  openTiangongStore,
  resolveDshHome,
} from '../src/dsh/config/store.mjs';
import {
  MEMORY_ERROR_CODES,
  assertNoSecretsInMemoryInput,
  detectSecretsInMemoryInput,
  normalizeMemoryType,
  parsePositiveInt,
  redactMemoryRecord,
  redactObjectForOutput,
  redactTextForOutput,
  validateSaveInput,
  validateUpdateInput,
} from '../src/dsh/memory/types.mjs';
import {
  assertSafeMemoryPath,
  isRealPathInside,
  isSafeMemoryPath,
  resolveGlobalMemoryDir,
  resolveMemoryMetaKey,
  resolveProjectMemoryDir,
} from '../src/dsh/memory/paths.mjs';
import {
  createRootMemory,
  deleteRootMemory,
  listRootMemories,
  rebuildRootIndex,
  updateRootMemory,
} from '../src/dsh/memory/markdown-repo.mjs';
import {
  inspectLegacySource,
  readLegacyMemories,
  resolveLegacyMemoryDir,
} from '../src/dsh/memory/legacy-source.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { createMemoryToolDefinitions, installMemoryTools } from '../src/dsh/memory/tools.mjs';
import { buildSessionMemoryIndexText, installMemoryPromptSection } from '../src/dsh/memory/injection.mjs';
import {
  buildReminderMessage,
  evaluateErrorCategoryTrigger,
  evaluateKeywordTriggers,
  evaluatePathTriggers,
  installMemoryReminders,
} from '../src/dsh/memory/reminders.mjs';
import {
  createMemoryRpcHandler,
  createSettingsRpcHandler,
  installMemoryAndSettingsRpc,
} from '../src/dsh/rpc/memory-rpc.mjs';
import {
  apply as applyHostPlugin,
  createTiangongHostPlugin,
  inject as hostInject,
  name as hostName,
} from '../src/dsh/host/index.mjs';
import { TIANGONG_STYLE_ID, TIANGONG_STYLES_CSS } from '../src/dsh/client/styles.js';
import { en as enDict, zh as zhDict } from '../src/dsh/client/i18n.js';
import { estimateInjectionTokens } from '../src/upstream/memory-delivery-format.mjs';
import { clearProjectDirCache, sanitizeProjectDirName } from '../src/upstream/tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../src/upstream/workspace-key.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    clearProjectDirCache();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
}

function makeTestCredentials() {
  return {
    sk: ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    bidiSk: ['sk', '\u202Eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    ghp: ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
    privateKeyPem: [
      ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      'MIIBOgIBAAJBALeFakeTestKeyPayload0000000000000000000000000000000',
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n'),
  };
}

function createDirLink(targetDir, linkPath) {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(targetDir, linkPath, linkType);
}

function tryCreateFileSymlink(targetFile, linkPath) {
  try {
    symlinkSync(targetFile, linkPath, 'file');
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      return false;
    }
    throw err;
  }
}

function writeLegacyMarkdown(dir, fileName, { id, title, memoryType = 'lesson', scope = 'global', body, howToApply = '' }) {
  mkdirSync(dir, { recursive: true });
  const lines = [
    '---',
    ...(id ? [`id: ${id}`] : []),
    `name: ${JSON.stringify(title)}`,
    `type: ${memoryType}`,
    `scope: ${scope}`,
    'created: 2026-12-01',
    'updated: 2026-12-02',
    'source: tiangong',
    '---',
    '',
    body,
    ...(howToApply ? ['', `**适用条件：**${howToApply}`] : []),
    '',
  ];
  const target = join(dir, fileName);
  writeFileSync(target, lines.join('\n'), 'utf8');
  return target;
}

function snapshotTree(rootDir) {
  const out = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (entry.isDirectory()) {
        out.push({ path: full, kind: 'dir' });
        walk(full);
      } else if (entry.isFile()) {
        out.push({
          path: full,
          kind: 'file',
          size: st.size,
          mtimeMs: st.mtimeMs,
          content: readFileSync(full, 'utf8'),
        });
      }
    }
  };
  walk(rootDir);
  return out;
}

function createMockStorageDomainService() {
  let globalVal = createDefaultSettings();
  const tables = new Map([
    [STORAGE_TABLES.memoryMeta, new Map()],
    [STORAGE_TABLES.usageSummary, new Map()],
  ]);
  let openCalls = 0;
  let closeCalls = 0;
  const globalSetCalls = [];
  const putCalls = [];
  const deleteCalls = [];

  const domain = {
    global: {
      get: () => globalVal,
      async set(val) {
        globalSetCalls.push(structuredClone(val));
        globalVal = structuredClone(val);
      },
    },
    table(name) {
      const map = tables.get(name);
      if (!map) throw new Error(`Unknown table ${name}`);
      return {
        get: (k) => map.get(k),
        entries: () => map.entries(),
        keys: () => map.keys(),
        get size() {
          return map.size;
        },
        async put(k, v) {
          putCalls.push({ table: name, key: k, value: structuredClone(v) });
          map.set(k, structuredClone(v));
        },
        async delete(k) {
          deleteCalls.push({ table: name, key: k });
          return map.delete(k);
        },
      };
    },
    async close() {
      closeCalls += 1;
    },
  };

  return {
    service: {
      async open(spec) {
        openCalls += 1;
        assert.equal(spec.name, STORAGE_DOMAIN_NAME);
        assert.equal(spec.version, STORAGE_DOMAIN_VERSION);
        assert.equal(spec.layout, 'single');
        return domain;
      },
      get(name) {
        return name === STORAGE_DOMAIN_NAME ? domain : null;
      },
    },
    getStats: () => ({ openCalls, closeCalls, globalSetCalls, putCalls, deleteCalls }),
  };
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
          if (!record || record.componentType !== node.type) {
            if (record) {
              for (const hook of record.hooks) {
                if (typeof hook.cleanup === 'function') hook.cleanup();
                if (typeof hook.unsubscribe === 'function') hook.unsubscribe();
              }
            }
            record = { componentType: node.type, hooks: [], hookIndex: 0, pendingEffects: [], rerender };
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
      for (const runEffect of pendingEffects) {
        runEffect();
      }
      return tree;
    };

    const unmount = () => {
      if (unmounted) return;
      unmounted = true;
      for (const record of records.values()) {
        for (const slot of record.hooks) {
          if (typeof slot.cleanup === 'function') slot.cleanup();
          if (typeof slot.unsubscribe === 'function') slot.unsubscribe();
        }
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
  const exportsObj = registeredModules[0].factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected external require from lib/client.js: ${id}`);
  });
  return { exportsObj };
}

function createMockClientContext({ rpcHandler, workspaces } = {}) {
  const registeredSlots = new Map();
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
        return { ok: true, value: {} };
      },
    },
  };

  const layout = {
    selectPanel(panelKey) {
      selectPanelCalls.push(panelKey);
    },
  };

  const slots = {
    inject(slotName, factory) {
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
    ['workspaces', workspaces],
    ['connection', connection],
    ['locale', locale],
    ['layout', layout],
  ]);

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
    inject(_deps, cb) {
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
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return () => {
        if (typeof cleanup === 'function') {
          const idx = effectCleanups.indexOf(cleanup);
          if (idx >= 0) effectCleanups.splice(idx, 1);
          cleanup();
        }
      };
    },
    dispose() {
      while (effectCleanups.length > 0) effectCleanups.pop()();
      while (fiberDisposals.length > 0) fiberDisposals.pop()();
    },
  };

  return ctx;
}

it('项目下拉包含无会话工作区，草稿和会话速览分别绑定原始目标，移除项目不自动改投', async () => {
  const { React, mount, findAll, collectText } = createMockReactHarness();
  const { exportsObj } = loadClientBundleInVm({ mockReact: React, mockDocument: createMockDocument().document });
  const listeners = new Set();
  const items = ['A', 'B', 'C'].map(id => ({
    workspaceId: id, title: '同名', path: '/work/' + id, sessionIds: id === 'C' ? [] : [id],
  }));
  let snapshot = { phase: 'ready', items };
  const ctx = createMockClientContext({
    workspaces: { list: {
      getSnapshot: () => snapshot,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    } },
    async rpcHandler(_, _channel, { method, payload }) {
      if (method === 'memory.list') return { ok: true, value: { items: [], stats: {}, workspaceRoot: payload.workspaceRoot } };
      if (method === 'settings.get') return { ok: true, value: { settings: createDefaultSettings() } };
      return { ok: true, value: {} };
    },
  });
  const requests = name => ctx.rpcCalls.filter(r => r.payload.method === name).map(r => r.payload.payload);
  // 实机上 workspaces 可能晚于主面板注入，订阅不能只在插件启动时读一次。
  let startWorkspaces;
  const inject = ctx.inject.bind(ctx);
  ctx.inject = (deps, cb) => {
    if (!deps.includes('workspaces')) return inject(deps, cb);
    let cleanup;
    startWorkspaces = () => { cleanup = cb(ctx); };
    return () => cleanup?.();
  };
  exportsObj.apply(ctx);
  const main = mount(() => ctx.registeredSlots.get('main')[0].meta.inject().renderPanel());
  const one = predicate => main.findAll(predicate)[0];
  const change = (node, value) => node.props.onChange({ target: { value } });
  const form = () => one(n => n.type === 'form');
  const destination = () => findAll(n => n.type === 'select', form())[0];
  const pick = () => one(n => n.props.id === 'tg-dsh-workspace');
  const submit = () => form().props.onSubmit({ preventDefault() {} });
  one(n => n.props.id === 'tg-dsh-tab-memory').props.onClick();
  await flushMicrotasks();
  assert.equal(pick().props.disabled, true);
  assert.equal(requests('memory.list').at(-1).workspaceId, null);
  startWorkspaces();
  await flushMicrotasks();
  assert.equal(requests('memory.list').at(-1).workspaceId, null);
  assert.equal(pick().props.value, '');
  one(n => n.type === 'button' && collectText(n) === zhDict['memory.actions.create']).props.onClick();
  assert.deepEqual(findAll(n => n.type === 'option', destination()).map(n => n.props.value), ['', 'global', 'A', 'B', 'C']);
  change(findAll(n => n.type === 'input' && n.props.type === 'text', form())[0], '草稿');
  change(findAll(n => n.type === 'textarea', form())[0], '项目内容');
  submit();
  assert.equal(requests('memory.save').length, 0);
  change(destination(), 'C');
  change(pick(), 'B');
  await flushMicrotasks();
  assert.equal(destination().props.value, 'C');
  assert.equal(requests('memory.list').at(-1).workspaceId, 'B');
  snapshot = { phase: 'ready', items: [items[1]] };
  for (const listener of listeners) listener();
  submit();
  assert.equal(requests('memory.save').length, 0);
  assert.equal(findAll(n => n.type === 'textarea', form())[0].props.value, '项目内容');
  change(destination(), 'B');
  submit();
  await flushMicrotasks();
  assert.equal(requests('memory.save').at(-1).workspaceId, 'B');
  assert.equal(requests('memory.save').at(-1).workspaceRoot, '/work/B');
  assert.equal(form(), undefined);
  for (const name of ['conversation.input.right', 'conversation.session.panel.section']) {
    const Component = ctx.registeredSlots.get(name)[0].component;
    let host = null;
    const view = mount(() => React.createElement(Component, {
      sessionId: 'A', useProjection: key => key === 'workingDirectory' ? '/work/A' : host,
    }));
    if (name === 'conversation.input.right') view.findAll(n => n.type === 'button')[0].props.onClick();
    await flushMicrotasks();
    assert.equal(requests('memory.list').at(-1).sessionId, 'A');
    assert.equal(requests('memory.list').at(-1).workspaceRoot, '/work/A');
    host = { id: 'remote', cwd: '/work/B' };
    view.rerender();
    await flushMicrotasks();
    assert.equal(requests('memory.list').at(-1).workspaceId, null);
    view.unmount();
  }
  main.unmount();
  ctx.dispose();
  assert.equal(listeners.size, 0);
});

async function flushMicrotasks(turns = 16) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('M1 Config Store (src/dsh/config/store.mjs)', () => {
  it('enforces SETTINGS_SCHEMA null sentinel invariant and normalizes bounds', () => {
    assert.equal(SETTINGS_SCHEMA.safeParse(null).success, false);
    assert.equal(SETTINGS_SCHEMA.safeParse(undefined).success, false);
    assert.equal(SETTINGS_SCHEMA.safeParse(['bad']).success, false);
    assert.equal(SETTINGS_SCHEMA.safeParse('bad').success, false);

    const parsed = SETTINGS_SCHEMA.safeParse({
      memory: {
        enabled: false,
        maxIndexTokens: 999999,
      },
      ui: {
        sidebarTrailing: 'unknownMode',
      },
    });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.memory.enabled, false);
    assert.equal(parsed.data.memory.maxIndexTokens, MEMORY_LIMITS.maxMaxIndexTokens);
    assert.equal(parsed.data.ui.sidebarTrailing, 'todayTokens');

    assert.equal(MEMORY_META_SCHEMA.safeParse(null).success, false);
    assert.equal(MEMORY_META_SCHEMA.safeParse({ key: '' }).success, false);
    assert.equal(USAGE_SUMMARY_SCHEMA.safeParse({ sessionId: '' }).success, false);
  });

  it('integrates with DSH storageDomain mock (.put/.delete/global.set/close) and handles already-open', async () =>
    withTempDir('tiangong-domain-', async dshHome => {
    const mockDomain = createMockStorageDomainService();
    const ctx = {
      get(key) {
        return key === 'storageDomain' ? mockDomain.service : undefined;
      },
    };

    const store = await openTiangongStore(ctx, { dshHome });
    assert.equal(store.backend, 'storageDomain');
    assert.equal(TIANGONG_STORAGE_SPEC.global.schema.safeParse(null).success, false);

    let notified = null;
    const unsub = store.onSettingsChange((next) => {
      notified = next;
    });

    const updated = await store.updateSettings({
      memory: { mountLegacyTiangong: true, maxIndexTokens: 1500 },
      ui: { sidebarTrailing: 'memoryCount' },
    });
    assert.equal(updated.memory.mountLegacyTiangong, true);
    assert.equal(updated.memory.maxIndexTokens, 1500);
    assert.equal(updated.ui.sidebarTrailing, 'memoryCount');
    assert.equal(notified?.ui?.sidebarTrailing, 'memoryCount');

    const meta = await store.putMemoryMeta('project:1-rule.md', {
      pinned: true,
      triggers: { errorCategories: ['ENOENT'], keywords: ['cordis'] },
      hitCount: 3,
    });
    assert.equal(meta.pinned, true);
    assert.deepEqual(meta.triggers.errorCategories, ['enoent']);
    assert.equal(store.getMemoryMeta('project:1-rule.md')?.hitCount, 3);

    const deleted = await store.deleteMemoryMeta('project:1-rule.md');
    assert.equal(deleted, true);
    assert.equal(store.getMemoryMeta('project:1-rule.md'), null);

    await store.close();
    unsub();

    const stats = mockDomain.getStats();
    assert.equal(stats.openCalls, 1);
    assert.equal(stats.globalSetCalls.length, 1);
    assert.equal(stats.putCalls.length, 1);
    assert.equal(stats.deleteCalls.length, 1);
    assert.equal(stats.closeCalls, 1);

    // 验证 already-open 恢复分支
    const alreadyOpenCtx = {
      get(key) {
        if (key !== 'storageDomain') return undefined;
        return {
          async open() {
            const err = new Error('Domain already open');
            err.code = 'already-open';
            throw err;
          },
          get: mockDomain.service.get,
        };
      },
    };
    const reusedStore = await openTiangongStore(alreadyOpenCtx, { dshHome });
    assert.equal(reusedStore.backend, 'storageDomain');
    assert.equal(reusedStore.getSettings().ui.sidebarTrailing, 'memoryCount');
    await reusedStore.close();
  }));

  it('persists atomically via JSON fallback across store restarts and rejects secret legacyTiangongPath', async () => {
    await withTempDir('tiangong-store-', async (dir) => {
      const storeFile = join(dir, 'tiangong', 'store.json');
      const creds = makeTestCredentials();

      assert.equal(resolveDshHome({ dshHome: dir }), resolve(dir));

      const storeA = await openTiangongStore(null, { fallbackFilePath: storeFile });
      assert.equal(storeA.backend, 'json-file');

      await storeA.updateSettings({
        memory: {
          injectIndex: false,
          maxIndexTokens: 3200,
          legacyTiangongPath: join(dir, 'custom-legacy'),
        },
        ui: { sidebarTrailing: 'memoryCount' },
      });
      await storeA.putMemoryMeta('global:1-pref.md', {
        pinned: true,
        disabled: false,
        triggers: { keywords: ['vite'], paths: ['src/**'], errorCategories: ['EPERM'] },
        hitCount: 5,
      });
      await storeA.putUsageSummary('sess-1', { sessionId: 'sess-1', totalTokens: 1200 });

      // 拒绝包含疑似凭据的 legacyTiangongPath 与触发器
      await assert.rejects(
        () => storeA.updateSettings({ memory: { legacyTiangongPath: `C:/Users/dev/${creds.sk}` } }),
        (err) => err.code === 'tiangong/secret-detected' && !err.message.includes(creds.sk),
      );
      await assert.rejects(
        () => storeA.putMemoryMeta('global:1-pref.md', { triggers: { keywords: [creds.ghp] } }),
        (err) => err.code === 'tiangong/secret-detected' && !err.message.includes(creds.ghp),
      );
      assert.throws(
        () => normalizeSettings({ memory: { legacyTiangongPath: 'bad\0path' } }, createDefaultSettings(), { strict: true }),
        (err) => err.code === 'tiangong/invalid-argument',
      );

      await storeA.close();

      // 重启重载验证落盘完整性
      const storeB = await openTiangongStore(null, { fallbackFilePath: storeFile });
      const loaded = storeB.getSettings();
      assert.equal(loaded.memory.injectIndex, false);
      assert.equal(loaded.memory.maxIndexTokens, 3200);
      assert.equal(loaded.ui.sidebarTrailing, 'memoryCount');
      assert.equal(storeB.getMemoryMeta('global:1-pref.md')?.hitCount, 5);
      assert.deepEqual(storeB.getMemoryMeta('global:1-pref.md')?.triggers.errorCategories, ['eperm']);
      assert.equal(storeB.getUsageSummary('sess-1')?.totalTokens, 1200);
      await storeB.resetSettings();
      assert.equal(storeB.getSettings().ui.sidebarTrailing, 'todayTokens');
      await storeB.close();

      // 验证 createTiangongStoreController 异步就绪、正常写读与挂起 open() 在途并发 dispose() 零泄漏
      const ctrl = createTiangongStoreController(null, { fallbackFilePath: storeFile });
      assert.equal(ctrl.getSettings().memory.enabled, true);
      await ctrl.ready();
      await ctrl.updateSettings({ ui: { sidebarTrailing: 'none' } });
      assert.equal(ctrl.getSettings().ui.sidebarTrailing, 'none');
      await ctrl.dispose();

      // 真实在途 open() 未完成时并发调用两次 dispose()，必须等待 domain.close() 完成后一起 resolve 且仅 close 1 次
      let resolveOpen;
      let closeFinished = false;
      let pendingCloseCalls = 0;
      const openGate = new Promise((res) => {
        resolveOpen = res;
      });
      const delayedDomain = {
        global: { get: () => createDefaultSettings(), async set() {} },
        table: () => ({
          get: () => undefined,
          entries: () => [][Symbol.iterator](),
          keys: () => [][Symbol.iterator](),
          put: async () => {},
          delete: async () => false,
        }),
        async close() {
          pendingCloseCalls += 1;
          await Promise.resolve();
          closeFinished = true;
        },
      };
      const delayedCtx = {
        get(key) {
          if (key !== 'storageDomain') return undefined;
          return {
            async open() {
              await openGate;
              return delayedDomain;
            },
          };
        },
      };
      const pendingCtrl = createTiangongStoreController(delayedCtx, { memoryOnly: true });
      let dispose1Resolved = false;
      let dispose2Resolved = false;
      const d1 = pendingCtrl.dispose().then(() => {
        dispose1Resolved = true;
      });
      const d2 = pendingCtrl.dispose().then(() => {
        dispose2Resolved = true;
      });
      await flushMicrotasks();
      assert.equal(dispose1Resolved, false, 'first dispose must wait for pending open() + close()');
      assert.equal(dispose2Resolved, false, 'concurrent dispose must also wait for domain.close()');
      assert.equal(closeFinished, false);

      resolveOpen();
      await Promise.all([d1, d2]);
      assert.equal(closeFinished, true);
      assert.equal(pendingCloseCalls, 1);
      assert.equal(dispose1Resolved, true);
      assert.equal(dispose2Resolved, true);
    });
  });

  it('serializes concurrent updateSettings/putMemoryMeta RMW and rejects secret sidebarTrailing/priceTable keys (#17 M2)', async () => {
    const creds = makeTestCredentials();
    let globalVal = createDefaultSettings();
    const metaMap = new Map();

    const asyncCtx = {
      get(key) {
        if (key !== 'storageDomain') return undefined;
        return {
          async open() {
            return {
              global: {
                get: () => globalVal,
                async set(val) {
                  await new Promise((r) => setTimeout(r, 8));
                  globalVal = structuredClone(val);
                },
              },
              table(name) {
                return {
                  get: (k) => (name === STORAGE_TABLES.memoryMeta ? metaMap.get(k) : undefined),
                  entries: () => (name === STORAGE_TABLES.memoryMeta ? metaMap.entries() : [][Symbol.iterator]()),
                  async put(k, v) {
                    await new Promise((r) => setTimeout(r, 8));
                    if (name === STORAGE_TABLES.memoryMeta) metaMap.set(k, structuredClone(v));
                  },
                  async delete(k) {
                    return name === STORAGE_TABLES.memoryMeta ? metaMap.delete(k) : false;
                  },
                };
              },
              async close() {},
            };
          },
        };
      },
    };

    const store = await openTiangongStore(asyncCtx);

    await Promise.all([
      store.updateSettings({ memory: { enabled: false } }),
      store.updateSettings({ ui: { sidebarTrailing: 'none' } }),
    ]);
    assert.equal(store.getSettings().memory.enabled, false);
    assert.equal(store.getSettings().ui.sidebarTrailing, 'none');

    await Promise.all([
      store.putMemoryMeta('global:1-conc.md', { pinned: true }),
      store.putMemoryMeta('global:1-conc.md', { triggers: { keywords: ['k1'] } }),
    ]);
    const mergedMeta = store.getMemoryMeta('global:1-conc.md');
    assert.equal(mergedMeta?.pinned, true);
    assert.deepEqual(mergedMeta?.triggers?.keywords, ['k1']);

    await assert.rejects(
      () => store.updateSettings({ ui: { sidebarTrailing: creds.sk } }),
      (err) => err.code === 'tiangong/invalid-argument' && !err.message.includes(creds.sk),
    );
    await assert.rejects(
      () => store.updateSettings({ usage: { priceTable: { [creds.sk]: { inputPer1M: 1 } } } }),
      (err) => err.code === 'tiangong/secret-detected' && !err.message.includes(creds.sk),
    );
    await assert.rejects(
      () => store.updateSettings({ usage: { priceTable: { [creds.bidiSk]: { inputPer1M: 1 } } } }),
      (err) => err.code === 'tiangong/secret-detected' && !err.message.includes(creds.bidiSk),
    );
    await assert.rejects(
      () => store.updateSettings({ memory: { legacyTiangongPath: `C:/Users/dev/a\u202E${creds.sk}` } }),
      (err) => err.code === 'tiangong/secret-detected' && !err.message.includes(creds.sk),
    );
    await assert.rejects(
      () => store.updateSettings({ usage: { priceTable: { [`model\u202E${creds.sk}`]: { inputPer1M: 1 } } } }),
      (err) => err.code === 'tiangong/secret-detected' && !err.message.includes(creds.sk),
    );

    await store.close();
  });
});

describe('M1 Memory Paths & Security Guards (src/dsh/memory/paths.mjs)', () => {
  it('resolves dual roots and enforces traversal, symlink/junction, hardlink, and unsafe path guards', async () => {
    await withTempDir('tiangong-paths-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      const outsideDir = join(dir, 'outside');
      mkdirSync(wsRoot, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const globalMemDir = resolveGlobalMemoryDir({ dshHome, create: true });
      const projectMemDir = resolveProjectMemoryDir(wsRoot, { create: true });

      assert.equal(globalMemDir, resolve(dshHome, 'tiangong', 'memory'));
      assert.equal(isRealPathInside(resolve(dshHome), globalMemDir), true);
      assert.ok(projectMemDir.endsWith(join('.tiangong-dsh', 'memory')));

      assert.throws(
        () => resolveProjectMemoryDir(''),
        (err) => err.code === MEMORY_ERROR_CODES.WORKSPACE_REQUIRED,
      );

      // 合法内部目标路径
      const safeTarget = assertSafeMemoryPath(projectMemDir, join(projectMemDir, '1-demo.md'));
      assert.equal(safeTarget, resolve(projectMemDir, '1-demo.md'));
      assert.equal(isSafeMemoryPath(projectMemDir, join(projectMemDir, '1-demo.md')), true);

      // 拒绝 .. 穿越、越界绝对路径、空字节、Bidi、脱敏回灌路径、根路径当文件
      const creds = makeTestCredentials();
      for (const badPath of [
        '../escape.md',
        'sub/../../escape.md',
        join(outsideDir, 'escape.md'),
        join(projectMemDir, 'bad\0file.md'),
        join(projectMemDir, `bad\u202E.md`),
        join(projectMemDir, '[已脱敏:API].md'),
        join(projectMemDir, `${creds.sk}.md`),
        projectMemDir,
      ]) {
        assert.throws(
          () => assertSafeMemoryPath(projectMemDir, badPath),
          (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
          `expected PATH_VIOLATION for ${badPath}`,
        );
        assert.equal(isSafeMemoryPath(projectMemDir, badPath), false);
      }

      // 拒绝目录联接 / 目录符号链接逃逸
      const junctionPath = join(projectMemDir, 'linked-dir');
      createDirLink(outsideDir, junctionPath);
      assert.throws(
        () => assertSafeMemoryPath(projectMemDir, join(junctionPath, 'secret.md')),
        (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
      );

      // 拒绝根目录自身为联接 / 符号链接
      const linkedRoot = join(dir, 'linked-root');
      createDirLink(outsideDir, linkedRoot);
      assert.throws(
        () => assertSafeMemoryPath(linkedRoot, join(linkedRoot, '1-x.md')),
        (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
      );

      // 拒绝硬链接（nlink > 1）
      const regularFile = join(projectMemDir, '1-regular.md');
      const hardLinkFile = join(projectMemDir, '1-hardlink.md');
      writeFileSync(regularFile, '# test\n', 'utf8');
      linkSync(regularFile, hardLinkFile);
      assert.throws(
        () => assertSafeMemoryPath(projectMemDir, hardLinkFile, { allowMissing: false }),
        (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
      );

      // 若当前平台允许创建文件符号链接，同步断言拒绝
      const outsideFile = join(outsideDir, 'outside.md');
      writeFileSync(outsideFile, '# outside\n', 'utf8');
      const symFile = join(projectMemDir, '1-symfile.md');
      if (tryCreateFileSymlink(outsideFile, symFile)) {
        assert.throws(
          () => assertSafeMemoryPath(projectMemDir, symFile, { allowMissing: false }),
          (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
        );
      }
    });
  });
});

describe('M1 Markdown Repository (src/dsh/memory/markdown-repo.mjs)', () => {
  it('supports CRUD, atomic MEMORY.md rebuild, MEMORY.md delete guard, conflict hash guard, and read redaction', async () => {
    await withTempDir('tiangong-repo-', async (dir) => {
      const rootDir = join(dir, 'memory');
      const creds = makeTestCredentials();

      const created = createRootMemory(rootDir, 'project', {
        id: 1,
        title: 'DSH Cordis 生命周期规范',
        memoryType: 'lesson',
        description: '挂载资源必须可逆释放',
        body: '所有槽位与 RPC 监听必须放进 ctx.effect。',
        why: '防止热重载残留',
        howToApply: '编写插件入口时',
      });

      assert.equal(created.key, `project:${created.fileName}`);
      assert.match(created.fileName, /^1-.*\.md$/);
      assert.equal(created.readOnly, false);

      const indexPath = join(rootDir, 'MEMORY.md');
      const indexAfterCreate = readFileSync(indexPath, 'utf8');
      assert.ok(indexAfterCreate.includes('#1 [lesson] DSH Cordis 生命周期规范'));
      assert.ok(indexAfterCreate.includes(created.fileName));

      // 禁止直接删除 MEMORY.md
      assert.throws(
        () => deleteRootMemory(rootDir, 'project', { filePath: indexPath }),
        (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
      );
      assert.throws(
        () => deleteRootMemory(rootDir, 'project', { fileName: 'MEMORY.md' }),
        (err) => err.code === MEMORY_ERROR_CODES.PATH_VIOLATION,
      );
      assert.equal(lstatSync(indexPath).isFile(), true);

      // expectedHash 并发冲突拦截
      const staleHash = created.contentHash;
      const updated = updateRootMemory(
        rootDir,
        'project',
        created,
        {
          title: 'DSH Cordis 生命周期规范 v2',
          body: '更新后的正文规则',
          howToApply: '每次变更插件入口时',
        },
        { expectedHash: staleHash },
      );
      assert.equal(updated.title, 'DSH Cordis 生命周期规范 v2');
      assert.notEqual(updated.contentHash, staleHash);

      assert.throws(
        () => updateRootMemory(rootDir, 'project', updated, { body: '会被冲突拒绝' }, { expectedHash: staleHash }),
        (err) => err.code === MEMORY_ERROR_CODES.CONFLICT,
      );

      // 手工落盘含明文凭据的 Markdown 文件 + 点文件/tmp 文件：listRootMemories 跳过杂文件并强制脱敏
      writeFileSync(join(rootDir, '.hidden.md'), 'should skip\n', 'utf8');
      writeFileSync(join(rootDir, '2-temp.md.tmp'), 'should skip\n', 'utf8');
      writeFileSync(
        join(rootDir, '2-manual-secret.md'),
        [
          '---',
          'id: 2',
          'name: 手工记录含密钥',
          'type: reference',
          'scope: project',
          '---',
          '',
          `令牌=${creds.sk} 另一个=${creds.ghp}`,
          '',
        ].join('\n'),
        'utf8',
      );

      const listed = listRootMemories(rootDir, 'project');
      assert.equal(listed.length, 2);
      const manual = listed.find((item) => item.fileName === '2-manual-secret.md');
      assert.ok(manual);
      assert.equal(manual.body.includes(creds.sk), false);
      assert.equal(manual.body.includes(creds.ghp), false);
      assert.match(manual.body, /\[已脱敏:/);

      // 索引重建也必须脱敏
      rebuildRootIndex(rootDir, 'project', listed);
      const rebuiltIndex = readFileSync(indexPath, 'utf8');
      assert.equal(rebuiltIndex.includes(creds.sk), false);

      // 删除普通记忆文件并重建索引
      const staleDeleteHash = created.contentHash;
      assert.throws(
        () => deleteRootMemory(rootDir, 'project', created, { expectedHash: staleDeleteHash }),
        (err) => err.code === MEMORY_ERROR_CODES.CONFLICT,
      );
      assert.equal(lstatSync(created.filePath).isFile(), true);

      const delRes = deleteRootMemory(rootDir, 'project', created, { expectedHash: updated.contentHash });
      assert.equal(delRes.deleted, true);
      assert.equal(lstatSync(created.filePath, { throwIfNoEntry: false }), undefined);
      assert.equal(readFileSync(indexPath, 'utf8').includes(created.fileName), false);
    });
  });

  it('keeps cross-process create/update/delete IDs unique and MEMORY.md consistent (#17 M1)', async () => {
    await withTempDir('tiangong-repo-mp-', async (dir) => {
      const rootDir = join(dir, 'memory');
      const repoUrl = pathToFileURL(resolve(REPO_ROOT, 'src/dsh/memory/markdown-repo.mjs')).href;
      const seed = createRootMemory(rootDir, 'project', {
        title: 'Shared Update Target',
        body: 'Initial shared body',
      });

      const workerScript = `
        import { createRootMemory, deleteRootMemory, updateRootMemory } from ${JSON.stringify(repoUrl)};
        const [rootDir, workerId, seedFile] = process.argv.slice(1);
        for (let i = 0; i < 4; i += 1) {
          const item = createRootMemory(rootDir, 'project', {
            title: \`Worker-\${workerId}-\${i}\`,
            body: \`Body-\${workerId}-\${i}\`,
          });
          if (i === 1) {
            updateRootMemory(rootDir, 'project', item, { body: \`Updated-\${workerId}-\${i}\` });
          }
          if (i === 2) {
            deleteRootMemory(rootDir, 'project', item);
          }
        }
        try {
          updateRootMemory(rootDir, 'project', { fileName: seedFile }, { description: \`Desc-\${workerId}\` });
        } catch {}
      `;

      const runWorker = (workerId) => new Promise((resolveRun, rejectRun) => {
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', workerScript, rootDir, workerId, seed.fileName],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', rejectRun);
        child.on('exit', (code) => {
          if (code === 0) resolveRun();
          else rejectRun(new Error(`Worker ${workerId} exited with ${code}: ${stderr}`));
        });
      });

      await Promise.all([runWorker('A'), runWorker('B')]);

      const finalEntries = listRootMemories(rootDir, 'project');
      const ids = finalEntries.map((item) => item.id);
      assert.equal(new Set(ids).size, finalEntries.length, 'cross-process IDs must not collide');
      assert.equal(finalEntries.length, 7, '1 seed + 2*(4 created - 1 deleted) = 7');

      const finalIndex = readFileSync(join(rootDir, 'MEMORY.md'), 'utf8');
      for (const entry of finalEntries) {
        assert.equal(
          finalIndex.includes(entry.fileName),
          true,
          `MEMORY.md must contain ${entry.fileName}`,
        );
      }
    });
  });
});

describe('M1 Read-Only Legacy Source (src/dsh/memory/legacy-source.mjs)', () => {
  it('contains zero write/mkdir/delete/lock calls in source code (static redline)', () => {
    const src = readFileSync(resolve(REPO_ROOT, 'src/dsh/memory/legacy-source.mjs'), 'utf8');
    const forbiddenOps = [
      'writeFile',
      'writeFileSync',
      'appendFile',
      'appendFileSync',
      'mkdir',
      'mkdirSync',
      'unlink',
      'unlinkSync',
      'rmSync',
      'rename',
      'renameSync',
      'createWriteStream',
      'openSync',
      'atomicWriteFileSync',
      'withFileLockSync',
      'writeMemoryFile',
      'deleteMemoryFile',
      'writeMemoryIndexFile',
    ];
    for (const op of forbiddenOps) {
      assert.equal(
        new RegExp(`\\b${op}\\b`).test(src),
        false,
        `legacy-source.mjs must not call or import ${op}`,
      );
    }
  });

  it('reads global and matching project legacy memories read-only without altering disk mtime/content and blocks symlink escapes', async () => {
    await withTempDir('tiangong-legacy-', async (dir) => {
      const legacyHome = join(dir, 'dot-tiangong');
      const legacyMemDir = join(legacyHome, 'memory');
      const globalDir = join(legacyMemDir, 'global');
      const wsRoot = join(dir, 'my-project');
      const otherWsRoot = join(dir, 'other-project');
      const outsideDir = join(dir, 'outside-secret');
      mkdirSync(wsRoot, { recursive: true });
      mkdirSync(otherWsRoot, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const creds = makeTestCredentials();
      const wsHash = workspaceHash(wsRoot, { collapseWorktree: true, requireExists: true });
      const wsDirName = `${sanitizeProjectDirName('my-project')}-${wsHash.slice(0, 8)}`;
      const projLegacyDir = join(legacyMemDir, 'projects', wsDirName);

      const otherHash = workspaceHash(otherWsRoot, { collapseWorktree: true, requireExists: true });
      const otherLegacyDir = join(legacyMemDir, 'projects', `${sanitizeProjectDirName('other')}-${otherHash.slice(0, 8)}`);

      writeLegacyMarkdown(globalDir, '1-global-rule.md', {
        id: 1,
        title: '全局只读规则',
        memoryType: 'feedback',
        scope: 'global',
        body: `始终使用 UTF-8，且脱敏 ${creds.sk}`,
        howToApply: '写文件时',
      });
      writeLegacyMarkdown(projLegacyDir, '2-project-fact.md', {
        id: 2,
        title: '同工作区项目记忆',
        memoryType: 'project',
        scope: 'project',
        body: '这是当前工作区的旧版天工项目记忆。',
      });
      writeFileSync(join(projLegacyDir, 'workspace.json'), JSON.stringify({ workspaceHash: wsHash }), 'utf8');

      writeLegacyMarkdown(otherLegacyDir, '1-other.md', {
        id: 1,
        title: '其他工作区记忆不应加载',
        memoryType: 'project',
        scope: 'project',
        body: '不应出现在当前工作区。',
      });
      writeFileSync(join(otherLegacyDir, 'workspace.json'), JSON.stringify({ workspaceHash: otherHash }), 'utf8');

      // 注入目录联接逃逸向量：在 legacyHome 中把逃逸目录放进 projects 下模拟匹配目录
      const escapeHash = workspaceHash(join(dir, 'symlink-ws'), { collapseWorktree: false, requireExists: false });
      const escapeProjDir = join(legacyMemDir, 'projects', `escaped-${escapeHash.slice(0, 8)}`);
      writeLegacyMarkdown(outsideDir, '9-escape.md', {
        id: 9,
        title: '符号链接逃逸记忆',
        body: '绝不可读取',
      });
      createDirLink(outsideDir, escapeProjDir);

      // 快照磁盘状态以核对只读零变更
      const beforeSnapshot = snapshotTree(legacyHome);

      // 支持传入 ~/.tiangong 或 ~/.tiangong/memory 两种写法
      const inspectedHome = inspectLegacySource({ legacyPath: legacyHome, workspaceRoot: wsRoot });
      assert.equal(inspectedHome.exists, true);
      assert.equal(inspectedHome.readable, true);
      assert.equal(inspectedHome.globalExists, true);
      assert.equal(inspectedHome.projectExists, true);

      const inspectedMem = inspectLegacySource({ legacyPath: legacyMemDir, workspaceRoot: wsRoot });
      assert.equal(inspectedMem.legacyMemoryDir, resolve(legacyMemDir));
      assert.equal(inspectedMem.globalExists, true);
      assert.equal(inspectedMem.projectExists, true);

      const records = readLegacyMemories({ legacyPath: legacyHome, workspaceRoot: wsRoot });
      assert.equal(records.length, 2);

      const gRec = records.find((r) => r.source === 'legacy-global');
      const pRec = records.find((r) => r.source === 'legacy-project');
      assert.ok(gRec && pRec);
      assert.equal(gRec.readOnly, true);
      assert.equal(pRec.readOnly, true);
      assert.equal(gRec.key, 'legacy-global:1-global-rule.md');
      assert.equal(pRec.key, 'legacy-project:2-project-fact.md');
      assert.equal(gRec.body.includes(creds.sk), false);
      assert.match(gRec.body, /\[已脱敏:/);

      // 符号链接逃逸工作区必须被阻塞且不抛错
      const escapedRecords = readLegacyMemories({
        legacyPath: legacyHome,
        workspaceRoot: join(dir, 'symlink-ws'),
      });
      assert.equal(escapedRecords.some((r) => r.title === '符号链接逃逸记忆'), false);

      // 验证缺失路径 Fail-Open
      assert.deepEqual(readLegacyMemories({ legacyPath: join(dir, 'nonexistent'), workspaceRoot: wsRoot }), []);

      // 核对源目录文件 mtime/size/内容零变更
      const afterSnapshot = snapshotTree(legacyHome);
      assert.deepEqual(afterSnapshot, beforeSnapshot);

      // 验证 resolveLegacyMemoryDir 纯路径解析与 scanLegacyDir 拒绝 Bidi 混淆凭据文件名 (#17 M3)
      assert.equal(resolveLegacyMemoryDir(legacyHome), resolve(legacyMemDir));
      const bidiName = `1-${creds.bidiSk}.md`;
      writeLegacyMarkdown(globalDir, bidiName, {
        id: 88,
        title: 'Bidi 文件名逃逸测试',
        body: '不应加载',
      });
      const filteredRecords = readLegacyMemories({ legacyPath: legacyHome, workspaceRoot: wsRoot });
      assert.equal(filteredRecords.some((r) => r.fileName === bidiName), false);
    });
  });
});

describe('M1 Memory Service (src/dsh/memory/service.mjs)', () => {
  it('manages dual roots, deduplication, secret rejection, readonly legacy guards, deterministic ID remapping, search, and recordHits', async () => {
    await withTempDir('tiangong-service-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'repo');
      const legacyHome = join(dir, 'legacy-tiangong');
      mkdirSync(wsRoot, { recursive: true });

      const creds = makeTestCredentials();
      const wsHash = workspaceHash(wsRoot, { collapseWorktree: true, requireExists: true });
      const legacyProjDir = join(
        legacyHome,
        'memory',
        'projects',
        `${sanitizeProjectDirName('repo')}-${wsHash.slice(0, 8)}`,
      );
      const legacyGlobalDir = join(legacyHome, 'memory', 'global');

      // 故意让 legacy 项目与全局都用 id: 1 以测试跨源 ID 冲突确定性重映射
      writeLegacyMarkdown(legacyProjDir, '1-legacy-proj.md', {
        id: 1,
        title: 'Legacy 项目经验',
        memoryType: 'project',
        scope: 'project',
        body: '旧项目历史经验，含待脱敏 token ' + creds.ghp,
      });
      writeFileSync(join(legacyProjDir, 'workspace.json'), JSON.stringify({ workspaceHash: wsHash }), 'utf8');
      writeLegacyMarkdown(legacyGlobalDir, '1-legacy-global.md', {
        id: 1,
        title: 'Legacy 全局准则',
        memoryType: 'reference',
        scope: 'global',
        body: '旧全局历史经验',
      });
      const legacyBefore = snapshotTree(legacyHome);

      const store = await openTiangongStore(null, {
        fallbackFilePath: join(dshHome, 'tiangong', 'store.json'),
      });
      const service = createMemoryService({
        store,
        dshHome,
        defaultWorkspaceRoot: wsRoot,
      });

      // 默认关闭 mountLegacyTiangong，不加载 legacy
      const initialList = await service.list();
      assert.equal(initialList.items.length, 0);
      assert.equal(initialList.legacyMounted, false);

      // 写入项目记忆与全局记忆
      const savedProj = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: 'Cordis 插件生命周期',
        body: '所有服务注入使用 ctx.get，清理函数放进 ctx.effect。',
        howToApply: '开发 Cordis 插件时',
        triggers: {
          errorCategories: ['Cordis_Warn'],
          paths: ['src/dsh/**'],
          keywords: ['cordis', 'effect'],
        },
        pinned: true,
      });
      assert.equal(savedProj.duplicate, false);
      assert.equal(savedProj.item.id, 1);
      assert.equal(savedProj.item.scope, 'project');
      assert.equal(savedProj.item.pinned, true);

      const savedGlobal = await service.save({
        scope: 'global',
        memoryType: 'user',
        title: '偏好中文回答',
        body: '默认输出简体中文并保留专业术语英文。',
      });
      assert.equal(savedGlobal.item.id, 2);
      assert.equal(savedGlobal.item.scope, 'global');

      // 同 scope 不同标题大小写/空格归一键查重；不同 scope 允许同标题
      await assert.rejects(
        () => service.save({
          scope: 'project',
          memoryType: 'lesson',
          title: '  cordis   插件生命周期 ',
          body: '重复测试',
        }),
        (err) => err.code === MEMORY_ERROR_CODES.DUPLICATE
          && err.details.existingId === savedProj.item.id
          && err.details.existingKey === savedProj.item.key
          && err.details.existingTitle === 'Cordis 插件生命周期',
      );

      const overwritten = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: 'Cordis 插件生命周期',
        body: '覆盖后的 Cordis 规则正文，包含关键词 storageDomain。',
        howToApply: '开发或重构 Cordis 插件时',
        triggers: { keywords: ['cordis', 'storageDomain'] },
        pinned: true,
        overwriteDuplicate: true,
      });
      assert.equal(overwritten.duplicate, true);
      assert.equal(overwritten.updatedExisting, true);
      assert.equal(overwritten.item.key, savedProj.item.key);
      assert.match(overwritten.item.body, /storageDomain/);

      // 同标题放全局 scope 不算重复
      const sameTitleGlobal = await service.save({
        scope: 'global',
        memoryType: 'lesson',
        title: 'Cordis 插件生命周期',
        body: '全局版 Cordis 规范。',
      });
      assert.equal(sameTitleGlobal.item.scope, 'global');

      // 各类明文密钥（sk- / ghp_ / 私钥 / Bidi 混淆）写入必须拒绝且报错不含明文
      for (const secretSample of [creds.sk, creds.ghp, creds.privateKeyPem, creds.bidiSk]) {
        assert.equal(detectSecretsInMemoryInput({ body: secretSample }).hasSecret, true);
        assert.throws(
          () => assertNoSecretsInMemoryInput({ body: secretSample }),
          (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED && !err.message.includes(secretSample),
        );
        await assert.rejects(
          () => service.save({
            scope: 'project',
            memoryType: 'lesson',
            title: '密钥拦截测试',
            body: `不要保存 ${secretSample}`,
          }),
          (err) => {
            const serialized = JSON.stringify(err.details || {});
            return err.code === MEMORY_ERROR_CODES.SECRET_DETECTED
              && !err.message.includes(secretSample)
              && !serialized.includes(secretSample);
          },
        );
      }

      // 挂载只读 legacy 源并验证 ID 冲突确定性重映射与只读保护
      await store.updateSettings({
        memory: {
          mountLegacyTiangong: true,
          legacyTiangongPath: legacyHome,
        },
      });

      const mountedList = await service.list();
      assert.equal(mountedList.legacyMounted, true);
      assert.equal(mountedList.stats.projectCount, 1);
      assert.equal(mountedList.stats.globalCount, 2);
      assert.equal(mountedList.stats.legacyCount, 2);

      // 所有条目展示 ID 必须唯一且不碰撞
      const ids = mountedList.items.map((item) => item.id);
      assert.equal(new Set(ids).size, mountedList.items.length);

      const legacyProjItem = mountedList.items.find((item) => item.source === 'legacy-project');
      const legacyGlobalItem = mountedList.items.find((item) => item.source === 'legacy-global');
      assert.ok(legacyProjItem && legacyGlobalItem);
      assert.equal(legacyProjItem.readOnly, true);
      assert.notEqual(legacyProjItem.id, savedProj.item.id);
      assert.equal(legacyProjItem.body.includes(creds.ghp), false);
      assert.match(legacyProjItem.body, /\[已脱敏:/);

      // 只读 legacy 严禁 update / forget / pin / setDisabled
      for (const op of [
        () => service.update({ key: legacyProjItem.key, patch: { body: '尝试篡改' } }),
        () => service.update({ id: legacyProjItem.id, patch: { body: '尝试按ID篡改' } }),
        () => service.forget({ key: legacyProjItem.key }),
        () => service.pin({ id: legacyGlobalItem.id, pinned: true }),
        () => service.setDisabled({ key: legacyGlobalItem.key, disabled: true }),
      ]) {
        await assert.rejects(op, (err) => err.code === MEMORY_ERROR_CODES.READ_ONLY);
      }

      // get 按 id / key / ids 批量取回与脱敏
      const byIds = await service.get({ ids: [savedProj.item.id, legacyProjItem.key] });
      assert.equal(byIds.items.length, 2);
      assert.equal(byIds.items[1].body.includes(creds.ghp), false);

      // 搜索打分与相关性排序
      const searchRes = await service.search({ query: 'storageDomain' });
      assert.ok(searchRes.items.length >= 1);
      assert.equal(searchRes.items[0].key, savedProj.item.key);
      assert.ok(searchRes.items[0].score > 0);
      assert.ok(searchRes.items[0].snippet.length > 0);

      // recordHits 仅更新原生记忆，忽略只读 legacy 键
      const hitRes = await service.recordHits(
        [savedProj.item.key, legacyProjItem.key, legacyGlobalItem.key],
        { nowMs: 1734150000000 },
      );
      assert.deepEqual(hitRes.updatedKeys, [savedProj.item.key]);
      const fetchedNative = await service.get({ key: savedProj.item.key });
      assert.equal(fetchedNative.item.hitCount, 1);
      assert.equal(fetchedNative.item.lastHitMs, 1734150000000);

      // pin / setDisabled / listActiveForDelivery / forget
      await service.setDisabled({ key: savedGlobal.item.key, disabled: true });
      const activeOnly = await service.listActiveForDelivery();
      assert.equal(activeOnly.some((item) => item.key === savedGlobal.item.key), false);

      await store.updateSettings({ memory: { enabled: false } });
      assert.deepEqual(await service.listActiveForDelivery(), []);
      await store.updateSettings({ memory: { enabled: true } });

      const forgetRes = await service.forget({ key: sameTitleGlobal.item.key });
      assert.equal(forgetRes.deleted, true);
      assert.equal((await service.get({ key: sameTitleGlobal.item.key })).item, null);

      // 核对 legacy 源目录全程零变更
      assert.deepEqual(snapshotTree(legacyHome), legacyBefore);
      await store.close();
    });
  });

  it('enforces pre-slice trigger secret detection, Bidi error redaction, workspace-isolated memoryMeta, empty-body title updates, and strict positive IDs (#17 C2, C3, M1, m1)', async () => {
    await withTempDir('tiangong-service-r1-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsA = join(dir, 'ws-a');
      const wsB = join(dir, 'ws-b');
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });

      const creds = makeTestCredentials();
      const jwtSecret = [
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        `eyJ${'a'.repeat(123)}`,
        'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      ].join('.');
      assert.ok(jwtSecret.length >= 200);
      const cliPwd = ['-p', ['MyS3cr3t', '99!'].join('')].join(' ');
      const longTriggerSk = `${'a'.repeat(150)} ${creds.sk}`;

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome });

      // #17 C2: pre-slice trigger secrets + error_categories alias + cli short password
      const base = await service.save({
        workspaceRoot: wsA,
        scope: 'project',
        memoryType: 'lesson',
        title: 'Rule',
        body: 'Valid project rule in wsA',
      });

      const secretPayloads = [
        { triggers: { keywords: [jwtSecret] } },
        { triggers: { keywords: [longTriggerSk] } },
        { triggers: { keywords: [...Array.from({ length: 10 }, (_, i) => `kw-${i}`), creds.ghp] } },
        { triggers: { keywords: [cliPwd] } },
        { triggers: { error_categories: [creds.sk] } },
        { body: `token\u202E${creds.sk}` },
        { triggers: { keywords: [`token\u202E${creds.sk}`] } },
      ];
      for (const bad of secretPayloads) {
        await assert.rejects(
          () => service.save({
            workspaceRoot: wsA,
            scope: 'project',
            memoryType: 'lesson',
            title: 'Should Reject',
            body: 'Clean body',
            ...bad,
          }),
          (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED && !err.message.includes(creds.sk),
        );
        await assert.rejects(
          () => service.update({
            workspaceRoot: wsA,
            key: base.item.key,
            patch: bad,
          }),
          (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED && !err.message.includes(creds.sk),
        );
      }

      // normalizeMemoryType(bidiSk) 报错不泄露原文 + redactMemoryRecord 剥离 Bidi
      assert.throws(
        () => normalizeMemoryType(creds.bidiSk),
        (err) => err.code === MEMORY_ERROR_CODES.VALIDATION
          && !err.message.includes(creds.bidiSk)
          && !err.message.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'),
      );
      const recRedacted = redactMemoryRecord({
        scope: 'project',
        title: creds.bidiSk,
        body: 'ok',
        origin: creds.bidiSk,
        triggers: { keywords: [creds.bidiSk], paths: [], errorCategories: [] },
      });
      assert.equal(JSON.stringify(recRedacted).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);

      // #17 C3: 跨工作区同名 project:1-Rule.md 互不污染、不互相覆盖/删除
      const ruleA2 = await service.save({
        workspaceRoot: wsA,
        scope: 'project',
        memoryType: 'feedback',
        title: 'Secondary Feedback A',
        body: 'Feedback in wsA',
      });
      const ruleB = await service.save({
        workspaceRoot: wsB,
        scope: 'project',
        memoryType: 'lesson',
        title: 'Rule',
        body: 'Valid project rule in wsB',
      });
      assert.equal(base.item.key, 'project:1-Rule.md');
      assert.equal(ruleB.item.key, 'project:1-Rule.md');
      assert.notEqual(resolveMemoryMetaKey(base.item.key, wsA), resolveMemoryMetaKey(ruleB.item.key, wsB));
      assert.ok(ruleA2.item.key);

      await service.update({
        workspaceRoot: wsA,
        key: base.item.key,
        patch: { pinned: true, triggers: { keywords: ['alpha-only'] } },
      });
      await service.recordHits([base.item.key], { workspaceRoot: wsA, nowMs: 1734200000000 });

      const gotB = await service.get({ workspaceRoot: wsB, key: ruleB.item.key });
      assert.equal(gotB.item.pinned, false);
      assert.deepEqual(gotB.item.triggers.keywords, []);
      assert.equal(gotB.item.hitCount, 0);

      await service.setDisabled({ workspaceRoot: wsB, key: ruleB.item.key, disabled: true });
      await service.forget({ workspaceRoot: wsB, key: ruleB.item.key });

      const gotAAfterBForget = await service.get({ workspaceRoot: wsA, key: base.item.key });
      assert.equal(gotAAfterBForget.item.pinned, true);
      assert.equal(gotAAfterBForget.item.disabled, false);
      assert.deepEqual(gotAAfterBForget.item.triggers.keywords, ['alpha-only']);
      assert.equal(gotAAfterBForget.item.hitCount, 1);

      const idxA = buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsA });
      assert.ok(idxA.indexOf('Rule') >= 0 && idxA.indexOf('Secondary Feedback A') >= 0);
      assert.ok(idxA.indexOf('Rule') < idxA.indexOf('Secondary Feedback A'), 'pinned Rule in wsA must stay ahead of feedback');

      // 空 workspaceRoot recordHits 不写幽灵 project:* 元数据
      const emptyHitRes = await service.recordHits(['project:1-Rule.md'], { workspaceRoot: '' });
      assert.deepEqual(emptyHitRes, { updatedKeys: [], count: 0 });
      assert.equal(store.getMemoryMeta('project:1-Rule.md'), null);

      // #17 M1: 手工空正文 .md 更新标题成功，显式清空正文仍抛 VALIDATION
      const wsEmpty = join(dir, 'ws-empty-body');
      mkdirSync(wsEmpty, { recursive: true });
      const wsEmptyMemDir = resolveProjectMemoryDir(wsEmpty, { create: true });
      writeFileSync(
        join(wsEmptyMemDir, '1-empty-body.md'),
        [
          '---',
          'id: 1',
          'name: "旧空正文标题"',
          'type: lesson',
          'scope: project',
          '---',
          '',
          '**适用条件：**仅在特定空正文场景',
          '',
        ].join('\n'),
        'utf8',
      );
      const updEmptyTitle = await service.update({
        workspaceRoot: wsEmpty,
        key: 'project:1-empty-body.md',
        patch: { title: '新空正文标题' },
      });
      assert.equal(updEmptyTitle.item.title, '新空正文标题');
      await assert.rejects(
        () => service.update({
          workspaceRoot: wsEmpty,
          key: 'project:1-empty-body.md',
          patch: { body: '' },
        }),
        (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
      );

      // #17 m1: parsePositiveInt 严格拒绝布尔值与数组
      assert.equal(parsePositiveInt(true), null);
      assert.equal(parsePositiveInt([1]), null);
      assert.equal(parsePositiveInt(0), null);
      assert.equal(parsePositiveInt('2'), 2);
      assert.equal(parsePositiveInt(3), 3);
      await assert.rejects(
        () => service.get({ id: true, workspaceRoot: wsA }),
        (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
      );
      await assert.rejects(
        () => service.update({ id: [1], patch: { title: 'x' }, workspaceRoot: wsA }),
        (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
      );
      await assert.rejects(
        () => service.forget({ id: true, workspaceRoot: wsA }),
        (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
      );

      await store.close();
    });
  });
});

describe('M1 Client Integration (src/dsh/client/index.js + MemoryTab + SettingsSection + SidebarTrailing)', () => {
  it('wires MemoryTab, SettingsSection, SidebarTrailing, and ProbeStatusCard cleanly with cross-component sync and zero-residue teardown', async () => {
    const { React, mount, findAll, collectText } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    let currentSettings = createDefaultSettings();
    let memories = [
      {
        key: 'project:1-cordis.md',
        id: 1,
        scope: 'project',
        source: 'project',
        readOnly: false,
        memoryType: 'lesson',
        title: 'Cordis 挂载规范',
        description: '使用 ctx.get 访问服务',
        body: '所有槽位必须注册到 disposers。',
        why: '防内存泄漏',
        howToApply: '编写插件入口时',
        triggers: { errorCategories: ['cordis'], paths: ['src/dsh/**'], keywords: ['slots'] },
        pinned: true,
        disabled: false,
        hitCount: 2,
        updatedMs: 1734150000000,
        contentHash: 'hash-1',
      },
      {
        key: 'legacy-global:9-old.md',
        id: 2,
        scope: 'global',
        source: 'legacy-global',
        readOnly: true,
        memoryType: 'feedback',
        title: '只读历史偏好',
        description: '来自 ~/.tiangong',
        body: '只读外部历史规则。',
        triggers: { errorCategories: [], paths: [], keywords: [] },
        pinned: false,
        disabled: false,
        hitCount: 0,
        updatedMs: 1734100000000,
        contentHash: 'hash-legacy',
      },
    ];
    let saveMode = 'normal';
    let statsRefreshCalls = 0;

    const computeStats = () => ({
      total: memories.length,
      active: memories.filter((m) => !m.disabled).length,
      disabled: memories.filter((m) => m.disabled).length,
      pinned: memories.filter((m) => m.pinned).length,
      projectCount: memories.filter((m) => m.source === 'project').length,
      globalCount: memories.filter((m) => m.source === 'global').length,
      legacyCount: memories.filter((m) => m.readOnly).length,
      legacyMounted: Boolean(currentSettings.memory.mountLegacyTiangong),
    });

    const ctx = createMockClientContext({
      async rpcHandler(_carrier, endpoint, call) {
        const method = call?.method;
        const payload = call?.payload || {};

        if (endpoint === `tiangong-dsh${RPC_CHANNELS.probe}`) {
          return {
            ok: true,
            value: {
              packageName: PACKAGE_NAME,
              version: PLUGIN_VERSION,
              pluginId: 'tiangong',
              nodeVersion: process.versions.node,
              upstreamModulesCount: 13,
              dshServices: { connection: true, tools: true, storageDomain: true },
              timestamp: '2026-12-14T00:00:00.000Z',
            },
          };
        }

        if (endpoint === `tiangong-dsh${RPC_CHANNELS.settings}`) {
          if (method === SETTINGS_RPC_METHODS.get) {
            return {
              ok: true,
              value: {
                settings: structuredClone(currentSettings),
                legacyStatus: {
                  exists: true,
                  readable: true,
                  globalCount: 1,
                  projectCount: 0,
                  defaultTiangongHome: '~/.tiangong',
                  defaultMemoryDir: '~/.tiangong/memory',
                  effectiveMemoryDir: '~/.tiangong/memory',
                },
              },
            };
          }
          if (method === SETTINGS_RPC_METHODS.update) {
            currentSettings = normalizeSettings(payload, currentSettings, { strict: true });
            return {
              ok: true,
              value: {
                settings: structuredClone(currentSettings),
                legacyStatus: { exists: true, readable: true, globalCount: 1, projectCount: 0 },
              },
            };
          }
          if (method === SETTINGS_RPC_METHODS.reset) {
            currentSettings = createDefaultSettings();
            return {
              ok: true,
              value: {
                settings: structuredClone(currentSettings),
                legacyStatus: { exists: false, readable: false, globalCount: 0, projectCount: 0 },
              },
            };
          }
        }

        if (endpoint === `tiangong-dsh${RPC_CHANNELS.memory}`) {
          if (method === MEMORY_RPC_METHODS.list) {
            return {
              ok: true,
              value: {
                items: structuredClone(memories),
                stats: computeStats(),
                workspaceRoot: '/tmp/example',
                legacyMounted: Boolean(currentSettings.memory.mountLegacyTiangong),
              },
            };
          }
          if (method === MEMORY_RPC_METHODS.stats) {
            statsRefreshCalls += 1;
            return { ok: true, value: computeStats() };
          }
          if (method === MEMORY_RPC_METHODS.save) {
            if (saveMode === 'secret') {
              return {
                ok: false,
                error: {
                  code: MEMORY_ERROR_CODES.SECRET_DETECTED,
                  message: 'Suspected secret detected',
                  details: { fields: ['body'] },
                },
              };
            }
            if (saveMode === 'duplicate' && !payload.overwriteDuplicate) {
              return {
                ok: false,
                error: {
                  code: MEMORY_ERROR_CODES.DUPLICATE,
                  message: 'Duplicate title',
                  details: { existingId: 1, existingKey: 'project:1-cordis.md', existingTitle: 'Cordis 挂载规范' },
                },
              };
            }
            const nextItem = {
              key: payload.overwriteDuplicate ? 'project:1-cordis.md' : 'global:3-new.md',
              id: payload.overwriteDuplicate ? 1 : 3,
              scope: payload.scope || 'project',
              source: payload.scope || 'project',
              readOnly: false,
              memoryType: payload.memoryType || 'lesson',
              title: payload.title,
              body: payload.body,
              description: payload.description || '',
              why: payload.why || '',
              howToApply: payload.howToApply || '',
              triggers: payload.triggers || { errorCategories: [], paths: [], keywords: [] },
              pinned: Boolean(payload.pinned),
              disabled: false,
              hitCount: 0,
              updatedMs: Date.now(),
              contentHash: 'hash-new',
            };
            if (payload.overwriteDuplicate) {
              memories = memories.map((m) => (m.key === nextItem.key ? nextItem : m));
            } else {
              memories = [...memories, nextItem];
            }
            return { ok: true, value: { item: nextItem, duplicate: Boolean(payload.overwriteDuplicate) } };
          }
          if (method === MEMORY_RPC_METHODS.forget) {
            memories = memories.filter((m) => m.key !== payload.key && m.id !== payload.id);
            return { ok: true, value: { deleted: true } };
          }
        }

        return { ok: true, value: {} };
      },
    });

    exportsObj.apply(ctx);
    assert.equal(ctx.registeredSlots.get('sidebar.panellist.trailing')?.length, 1);

    const mainEntry = ctx.registeredSlots.get('main')[0];
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const trailingEntry = ctx.registeredSlots.get('sidebar.panellist.trailing')[0];
    assert.equal(trailingEntry.meta.id, SLOTS.sidebarTrailingId);
    assert.equal(trailingEntry.meta.locale, LOCALE_NAMESPACE);

    // 1. 挂载主面板、设置页与侧栏角标（默认 todayTokens 模式不显示假数字）
    let trailingProps = { wide: true, active: false };
    const mainMount = mount(() => mainEntry.meta.inject().renderPanel());
    const settingsMount = mount(() => React.createElement(settingsEntry.component, { close: () => {} }));
    const trailingMount = mount(() => React.createElement(trailingEntry.component, trailingProps));
    await flushMicrotasks();

    // 默认激活 usage 页签，切换至 memory 页签后展示记忆管理，并同时保留 ProbeStatusCard 探针
    const usageDefaultBtn = mainMount.findAll((n) => n.props?.id === 'tg-dsh-tab-usage')[0];
    assert.equal(usageDefaultBtn.props['aria-selected'], true);
    assert.ok(mainMount.findAll((n) => n.props?.id === 'tg-dsh-tabpanel-usage')[0]);
    const memTabBtn = mainMount.findAll((n) => n.props?.id === 'tg-dsh-tab-memory')[0];
    memTabBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(mainMount.findAll((n) => n.props?.id === 'tg-dsh-tab-memory')[0].props['aria-selected'], true);
    assert.ok(mainMount.findAll((n) => n.props?.id === 'tg-dsh-tabpanel-memory')[0]);
    assert.ok(ctx.rpcCalls.some((c) => c.payload?.method === 'probe.status'));
    assert.equal(trailingMount.getTree(), null, 'todayTokens stays hidden when today usage is 0 or unavailable');

    // 验证只读 legacy 记忆严禁渲染任何写删按钮，原生记忆具备行内二次确认删除
    const articles = mainMount.findAll((n) => n.type === 'article');
    assert.equal(articles.length, 2);
    const readonlyArticle = articles.find((a) => a.props['data-readonly'] === 'true');
    const nativeArticle = articles.find((a) => a.props['data-readonly'] === 'false');
    assert.ok(readonlyArticle && nativeArticle);
    const readonlyButtons = findAll((n) => n.type === 'button', readonlyArticle).map((b) => collectText(b));
    assert.deepEqual(readonlyButtons, [zhDict['memory.actions.expand']]);

    // 2. 在设置页将 sidebarTrailing 切换为 memoryCount -> 侧栏角标即时同步显示
    const memoryCountRadio = settingsMount.findAll(
      (n) => n.type === 'button' && n.props?.role === 'radio' && collectText(n).includes(zhDict['settings.ui.sidebarTrailing.memoryCount']),
    )[0];
    assert.ok(memoryCountRadio);
    memoryCountRadio.props.onClick();
    await flushMicrotasks();

    const badgeAfterSwitch = trailingMount.findAll((n) => String(n.props?.className || '').includes('tg-dsh-sidebarBadge'))[0];
    assert.ok(badgeAfterSwitch);
    assert.equal(collectText(badgeAfterSwitch), '2');

    // 窄侧栏（wide=false）必须隐藏角标
    trailingProps = { wide: false, active: false };
    trailingMount.rerender();
    assert.equal(trailingMount.getTree(), null);
    trailingProps = { wide: true, active: true };
    trailingMount.rerender();

    // 3. MemoryTab 新建表单：绝不预禁提交、密钥报错保留输入、重复报错支持覆盖并同步刷新角标
    const createBtn = mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.create'])[0];
    createBtn.props.onClick();

    const submitBtn = mainMount.findAll((n) => n.type === 'button' && n.props?.type === 'submit')[0];
    assert.equal(Boolean(submitBtn.props.disabled), false, 'submit button must never be pre-disabled');

    const formInitial = mainMount.findAll((n) => n.type === 'form')[0];
    const titleInput = findAll(
      (n) => n.type === 'input' && n.props?.type === 'text' && String(n.props?.placeholder || '').includes('80'),
      formInitial,
    )[0];
    titleInput.props.onChange({ target: { value: 'Cordis 挂载规范' } });

    const formAfterTitle = mainMount.findAll((n) => n.type === 'form')[0];
    const bodyInput = findAll((n) => n.type === 'textarea', formAfterTitle)[0];
    bodyInput.props.onChange({ target: { value: '补充正文' } });

    saveMode = 'secret';
    mainMount.findAll((n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();
    assert.ok(mainMount.findAll((n) => n.type === 'form')[0], 'form stays open on secret rejection');
    assert.ok(mainMount.getText().includes(zhDict['memory.error.secretDetected']));

    saveMode = 'duplicate';
    mainMount.findAll((n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();
    const overwriteBtn = mainMount.findAll(
      (n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.overwriteDuplicate'],
    )[0];
    assert.ok(overwriteBtn, 'duplicate error should offer one-click overwrite');

    const statsBeforeOverwrite = statsRefreshCalls;
    overwriteBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(statsRefreshCalls, statsBeforeOverwrite, '列表回读包含全部统计，写后不再额外查询 memory.stats');
    assert.equal(mainMount.findAll((n) => n.type === 'form').length, 0);

    // 4. 删除原生记忆（行内二次确认）同步更新侧栏角标计数 2 -> 1
    const nativeNow = mainMount.findAll((n) => n.type === 'article' && n.props['data-readonly'] === 'false')[0];
    const delBtn = findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.delete'], nativeNow)[0];
    delBtn.props.onClick();
    const confirmDelBtn = mainMount.findAll(
      (n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.confirmDelete'],
    )[0];
    confirmDelBtn.props.onClick();
    await flushMicrotasks();

    const badgeAfterDelete = trailingMount.findAll((n) => String(n.props?.className || '').includes('tg-dsh-sidebarBadge'))[0];
    assert.equal(collectText(badgeAfterDelete), '1');

    // 5. 切回用量页签（M2 正式用量洞察）与切换英文语言重渲染
    const usageTabBtn = mainMount.findAll((n) => n.props?.id === 'tg-dsh-tab-usage')[0];
    usageTabBtn.props.onClick();
    assert.ok(mainMount.findAll((n) => n.props?.id === 'tg-dsh-tabpanel-usage')[0]);

    ctx.emitLocaleChange('en');
    assert.ok(mainMount.getText().includes(enDict['usage.title']));
    assert.ok(settingsMount.getText().includes(enDict['settings.heading']));

    // 6. 设置页恢复默认（行内二次确认）后侧栏角标恢复隐藏
    const resetBtn = settingsMount.findAll(
      (n) => n.type === 'button' && collectText(n) === enDict['settings.reset.button'],
    )[0];
    resetBtn.props.onClick();
    const confirmResetBtn = settingsMount.findAll(
      (n) => n.type === 'button' && collectText(n) === enDict['settings.reset.confirm'],
    )[0];
    confirmResetBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(trailingMount.getTree(), null);

    mainMount.unmount();
    settingsMount.unmount();
    trailingMount.unmount();
    ctx.dispose();
    assert.equal(ctx.registeredSlots.size, 0);
    assert.equal(mockDom.document.getElementById(TIANGONG_STYLE_ID), null);
    assert.equal(ctx.localeNamespaces.size, 0);
  });

  it('covers R1 CSS input flex fix, settings write-lock race, sidebar sync, legacy readable gate, duplicate UX, and locale keys (#16)', async () => {
    // #16 Major-1 & Minor-3 & Minor-4: CSS 规则与双语字典校验
    const baseInputMatch = TIANGONG_STYLES_CSS.match(/\.tg-dsh-input\s*\{([^}]*)\}/);
    assert.ok(baseInputMatch, '.tg-dsh-input base rule must exist');
    assert.equal(/\bflex\s*:/.test(baseInputMatch[1]), false, '.tg-dsh-input base rule must not define flex:');
    assert.ok(TIANGONG_STYLES_CSS.includes('.tg-dsh-pingRow > .tg-dsh-input'));
    assert.ok(TIANGONG_STYLES_CSS.includes('.tg-dsh-memSearchWrap > .tg-dsh-input'));
    assert.ok(TIANGONG_STYLES_CSS.includes('.tg-dsh-pathRow > .tg-dsh-input'));
    assert.ok(TIANGONG_STYLES_CSS.includes('.tg-dsh-radioOption:disabled'));

    for (const deadKey of ['placeholder.memory.badge', 'placeholder.memory.title', 'placeholder.memory.description']) {
      assert.equal(Object.hasOwn(zhDict, deadKey), false, `zhDict must remove dead key ${deadKey}`);
      assert.equal(Object.hasOwn(enDict, deadKey), false, `enDict must remove dead key ${deadKey}`);
    }
    assert.ok(zhDict['memory.error.duplicateEdit']);
    assert.ok(enDict['memory.error.duplicateEdit']);

    const { React, mount, findAll, collectText } = createMockReactHarness();
    const mockDom = createMockDocument();
    const { exportsObj } = loadClientBundleInVm({
      mockReact: React,
      mockDocument: mockDom.document,
    });

    let currentSettings = createDefaultSettings();
    currentSettings.ui.sidebarTrailing = 'memoryCount';
    currentSettings.memory.legacyTiangongPath = '/custom/legacy';

    let legacyStatusOverride = {
      exists: true,
      readable: false,
      globalCount: 0,
      projectCount: 0,
      blockedReason: 'unreadable',
      defaultTiangongHome: '~/.tiangong',
      defaultMemoryDir: '~/.tiangong/memory',
    };

    const memories = [
      {
        key: 'project:1-a.md',
        id: 1,
        scope: 'project',
        source: 'project',
        readOnly: false,
        memoryType: 'lesson',
        title: 'Alpha Rule',
        body: 'Body A',
        triggers: { errorCategories: [], paths: [], keywords: [] },
        pinned: false,
        disabled: false,
        hitCount: 0,
        updatedMs: 1734150000000,
        contentHash: 'hash-a',
      },
      {
        key: 'global:2-b.md',
        id: 2,
        scope: 'global',
        source: 'global',
        readOnly: false,
        memoryType: 'user',
        title: 'Beta Rule',
        body: 'Body B',
        triggers: { errorCategories: [], paths: [], keywords: [] },
        pinned: false,
        disabled: false,
        hitCount: 0,
        updatedMs: 1734150000000,
        contentHash: 'hash-b',
      },
    ];
    const legacyEntry = {
      key: 'legacy-global:3-c.md',
      id: 3,
      scope: 'global',
      source: 'legacy-global',
      readOnly: true,
      memoryType: 'reference',
      title: 'Legacy Rule',
      body: 'Body L',
      triggers: { errorCategories: [], paths: [], keywords: [] },
      pinned: false,
      disabled: false,
      hitCount: 0,
      updatedMs: 1734150000000,
      contentHash: 'hash-l',
    };

    let settingsGetCalls = 0;
    let settingsUpdateCalls = 0;
    let statsRpcCalls = 0;
    let failStatsOnce = true;
    let deferredUpdateResolve = null;
    let failClearPath = false;
    let deferredPinResolve = null;
    let listExtraAdded = false;

    const visibleMemories = () => {
      const base = currentSettings.memory.mountLegacyTiangong ? [...memories, legacyEntry] : [...memories];
      if (listExtraAdded) {
        base.push({
          ...memories[0],
          key: 'global:4-synced.md',
          id: 4,
          scope: 'global',
          source: 'global',
          title: 'Synced Memory',
        });
      }
      return base;
    };

    const computeStats = () => {
      const list = visibleMemories();
      return {
        total: list.length,
        active: list.filter((m) => !m.disabled).length,
        disabled: list.filter((m) => m.disabled).length,
        pinned: list.filter((m) => m.pinned).length,
        projectCount: list.filter((m) => m.source === 'project').length,
        globalCount: list.filter((m) => m.source === 'global').length,
        legacyCount: list.filter((m) => m.readOnly).length,
        legacyMounted: Boolean(currentSettings.memory.mountLegacyTiangong),
      };
    };

    const ctx = createMockClientContext({
      async rpcHandler(_carrier, endpoint, call) {
        const method = call?.method;
        const payload = call?.payload || {};

        if (endpoint === `tiangong-dsh${RPC_CHANNELS.probe}`) {
          return {
            ok: true,
            value: {
              packageName: PACKAGE_NAME,
              version: PLUGIN_VERSION,
              nodeVersion: process.versions.node,
              upstreamModulesCount: 13,
              dshServices: { connection: true },
            },
          };
        }

        if (endpoint === `tiangong-dsh${RPC_CHANNELS.settings}`) {
          if (method === SETTINGS_RPC_METHODS.get) {
            settingsGetCalls += 1;
            return {
              ok: true,
              value: {
                settings: structuredClone(currentSettings),
                legacyStatus: structuredClone(legacyStatusOverride),
              },
            };
          }
          if (method === SETTINGS_RPC_METHODS.update) {
            settingsUpdateCalls += 1;
            if (failClearPath && payload?.memory?.legacyTiangongPath === '') {
              return { ok: false, error: { code: 'tiangong/internal', message: 'clear failed' } };
            }
            if (deferredUpdateResolve) {
              await new Promise((res) => {
                const prev = deferredUpdateResolve;
                deferredUpdateResolve = () => {
                  prev();
                  res();
                };
              });
            }
            currentSettings = normalizeSettings(payload, currentSettings, { strict: true });
            return {
              ok: true,
              value: {
                settings: structuredClone(currentSettings),
                legacyStatus: structuredClone(legacyStatusOverride),
              },
            };
          }
          if (method === SETTINGS_RPC_METHODS.reset) {
            currentSettings = createDefaultSettings();
            currentSettings.ui.sidebarTrailing = 'memoryCount';
            return {
              ok: true,
              value: {
                settings: structuredClone(currentSettings),
                legacyStatus: structuredClone(legacyStatusOverride),
              },
            };
          }
        }

        if (endpoint === `tiangong-dsh${RPC_CHANNELS.memory}`) {
          if (method === MEMORY_RPC_METHODS.list) {
            return {
              ok: true,
              value: {
                items: structuredClone(visibleMemories()),
                stats: computeStats(),
                workspaceRoot: '/tmp/example',
                legacyMounted: Boolean(currentSettings.memory.mountLegacyTiangong),
              },
            };
          }
          if (method === MEMORY_RPC_METHODS.stats) {
            statsRpcCalls += 1;
            if (failStatsOnce) {
              failStatsOnce = false;
              return { ok: false, error: { code: 'tiangong/internal', message: 'transient error' } };
            }
            return { ok: true, value: computeStats() };
          }
          if (method === MEMORY_RPC_METHODS.save || method === MEMORY_RPC_METHODS.update) {
            return {
              ok: false,
              error: {
                code: MEMORY_ERROR_CODES.DUPLICATE,
                message: 'Duplicate title',
                details: { existingId: 2, existingKey: 'global:2-b.md', existingTitle: 'Beta Rule' },
              },
            };
          }
          if (method === MEMORY_RPC_METHODS.pin) {
            await new Promise((res) => {
              deferredPinResolve = res;
            });
            return { ok: true, value: { item: memories[0] } };
          }
        }
        return { ok: true, value: {} };
      },
    });

    exportsObj.apply(ctx);
    const mainEntry = ctx.registeredSlots.get('main')[0];
    const settingsEntry = ctx.registeredSlots.get('settings.section')[0];
    const trailingEntry = ctx.registeredSlots.get('sidebar.panellist.trailing')[0];

    let trailingProps = { wide: true, active: false };
    const settingsMount = mount(() => React.createElement(settingsEntry.component, { close: () => {} }));
    const trailingMount = mount(() => React.createElement(trailingEntry.component, trailingProps));
    await flushMicrotasks();

    // #16 Major-3 (2): 首次 memory.stats 失败后，wide: false -> true 自愈刷新角标
    assert.equal(trailingMount.getTree(), null);
    trailingProps = { wide: false, active: false };
    trailingMount.rerender();
    trailingProps = { wide: true, active: false };
    trailingMount.rerender();
    await flushMicrotasks();
    const badgeHealed = trailingMount.findAll((n) => String(n.props?.className || '').includes('tg-dsh-sidebarBadge'))[0];
    assert.equal(collectText(badgeHealed), '2');

    const mainMount = mount(() => mainEntry.meta.inject().renderPanel());
    await flushMicrotasks();
    mainMount.findAll((n) => n.props?.id === 'tg-dsh-tab-memory')[0].props.onClick();
    await flushMicrotasks();

    // #16 Major-3 (1): 开启 mountLegacyTiangong 后角标即时 2 -> 3，且 #16 Major-4 readable: false 不渲染 ready
    const mountSwitch = settingsMount.findAll(
      (n) => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === zhDict['settings.memory.mountLegacyTiangong.label'],
    )[0];
    mountSwitch.props.onClick();
    await flushMicrotasks();

    const badgeAfterLegacy = trailingMount.findAll((n) => String(n.props?.className || '').includes('tg-dsh-sidebarBadge'))[0];
    assert.equal(collectText(badgeAfterLegacy), '3');
    assert.ok(settingsMount.getText().includes(zhDict['settings.memory.legacyStateMissing']));
    const legacyBadges = settingsMount.findAll(
      (n) => String(n.props?.className || '').includes('tg-dsh-badge') && collectText(n).includes(zhDict['settings.memory.legacyStateMissing']),
    );
    assert.equal(legacyBadges.length, 1);
    assert.notEqual(legacyBadges[0].props['data-tone'], 'ready');

    // #16 Major-3 (3): MemoryTab 点击刷新拿到新 stats，角标零额外 memory.stats RPC 即时同步
    listExtraAdded = true;
    const statsCallsBeforeListRefresh = statsRpcCalls;
    const memRefreshBtn = mainMount.findAll(
      (n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.refresh'],
    )[0];
    memRefreshBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(statsRpcCalls, statsCallsBeforeListRefresh, 'MemoryTab refresh must sync sidebar without extra memory.stats RPC');
    const badgeSynced = trailingMount.findAll((n) => String(n.props?.className || '').includes('tg-dsh-sidebarBadge'))[0];
    assert.equal(collectText(badgeSynced), '4');

    // #16 Major-2: 延迟解析 settings.update 期间 refresh 不发竞争 settings.get、Enter 不重复写、写完恢复可点击并保留新值
    let finishPendingUpdate = null;
    deferredUpdateResolve = () => {
      finishPendingUpdate?.();
    };
    const tokenInput = settingsMount.findAll((n) => n.props?.id === 'tg-dsh-max-index-tokens')[0];
    tokenInput.props.onChange({ target: { value: '2400' } });
    const tokenApplyBtn = settingsMount.findAll(
      (n) => n.type === 'button' && collectText(n) === zhDict['settings.apply'],
    )[0];
    const getCallsBeforeWrite = settingsGetCalls;
    const updateCallsBeforeWrite = settingsUpdateCalls;
    tokenApplyBtn.props.onClick();

    const settingsRefreshDuringWrite = settingsMount.findAll(
      (n) => n.type === 'button' && collectText(n) === zhDict['probe.refresh'],
    )[0];
    assert.equal(settingsRefreshDuringWrite.props.disabled, true);
    // 即使代码直接触发 handleRefreshAll / onKeyDown('Enter') 也不得发出竞争读或重复写
    settingsRefreshDuringWrite.props.onClick();
    const tokenDuringWrite = settingsMount.findAll((n) => n.props?.id === 'tg-dsh-max-index-tokens')[0];
    const pathDuringWrite = settingsMount.findAll((n) => n.props?.id === 'tg-dsh-legacy-path')[0];
    tokenDuringWrite.props.onKeyDown({ key: 'Enter' });
    pathDuringWrite.props.onKeyDown({ key: 'Enter' });
    assert.equal(settingsGetCalls, getCallsBeforeWrite);
    assert.equal(settingsUpdateCalls, updateCallsBeforeWrite + 1);

    await new Promise((res) => {
      finishPendingUpdate = res;
      deferredUpdateResolve();
      deferredUpdateResolve = null;
    });
    await flushMicrotasks();
    assert.ok(settingsMount.getText().includes(zhDict['settings.saveStatus.saved']));
    assert.equal(settingsMount.findAll((n) => n.props?.id === 'tg-dsh-max-index-tokens')[0].props.value, '2400');
    assert.equal(
      settingsMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['probe.refresh'])[0].props.disabled,
      false,
    );

    // #16 Minor-2: 清空路径失败保留输入；恢复默认时清空脏草稿
    failClearPath = true;
    const clearBtn = settingsMount.findAll(
      (n) => n.type === 'button' && collectText(n) === zhDict['settings.clearPath'],
    )[0];
    clearBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(settingsMount.findAll((n) => n.props?.id === 'tg-dsh-legacy-path')[0].props.value, '/custom/legacy');
    failClearPath = false;

    settingsMount.findAll((n) => n.props?.id === 'tg-dsh-max-index-tokens')[0].props.onChange({ target: { value: '9999' } });
    settingsMount.findAll((n) => n.props?.id === 'tg-dsh-legacy-path')[0].props.onChange({ target: { value: '/dirty/path' } });
    settingsMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['settings.reset.button'])[0].props.onClick();
    settingsMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['settings.reset.confirm'])[0].props.onClick();
    await flushMicrotasks();
    assert.equal(
      settingsMount.findAll((n) => n.props?.id === 'tg-dsh-max-index-tokens')[0].props.value,
      String(MEMORY_LIMITS.defaultMaxIndexTokens),
    );
    assert.equal(settingsMount.findAll((n) => n.props?.id === 'tg-dsh-legacy-path')[0].props.value, '');

    // #16 Minor-1: 新建重复后改标题清除 overwriteDuplicate；编辑模式重复显示 duplicateEdit 且无覆盖引导
    mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.create'])[0].props.onClick();
    const createForm = mainMount.findAll((n) => n.type === 'form')[0];
    findAll((n) => n.type === 'input' && n.props?.type === 'text' && String(n.props?.placeholder || '').includes('80'), createForm)[0]
      .props.onChange({ target: { value: 'Beta Rule' } });
    findAll((n) => n.type === 'textarea', mainMount.findAll((n) => n.type === 'form')[0])[0]
      .props.onChange({ target: { value: 'Some body' } });
    mainMount.findAll((n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();
    assert.ok(mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.overwriteDuplicate'])[0]);

    const formAfterDup = mainMount.findAll((n) => n.type === 'form')[0];
    findAll((n) => n.type === 'input' && n.props?.type === 'text' && String(n.props?.placeholder || '').includes('80'), formAfterDup)[0]
      .props.onChange({ target: { value: 'Beta Rule Renamed' } });
    assert.equal(
      mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.overwriteDuplicate']).length,
      0,
    );
    mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.cancel'])[0].props.onClick();

    const firstArticle = mainMount.findAll((n) => n.type === 'article' && n.props['data-readonly'] === 'false')[0];
    findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.edit'], firstArticle)[0].props.onClick();
    mainMount.findAll((n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await flushMicrotasks();
    const expectedEditDupText = zhDict['memory.error.duplicateEdit']
      .replace('{title}', 'Beta Rule')
      .replace('{id}', '2');
    assert.ok(mainMount.getText().includes(expectedEditDupText));
    assert.equal(
      mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.overwriteDuplicate']).length,
      0,
    );
    mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.cancel'])[0].props.onClick();

    // #16 Minor-3: 行操作中全部原生行操作按钮 disabled 且当前行异步按钮 aria-busy="true"
    const nativeArticles = mainMount.findAll((n) => n.type === 'article' && n.props['data-readonly'] === 'false');
    const pinFirstBtn = findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.pin'], nativeArticles[0])[0];
    pinFirstBtn.props.onClick();

    const mutArticles = mainMount.findAll((n) => n.type === 'article' && n.props['data-readonly'] === 'false');
    const firstRowPin = findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.pin'], mutArticles[0])[0];
    const secondRowPin = findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.pin'], mutArticles[1])[0];
    assert.equal(firstRowPin.props.disabled, true);
    assert.equal(firstRowPin.props['aria-busy'], 'true');
    assert.equal(secondRowPin.props.disabled, true);
    assert.equal(secondRowPin.props['aria-busy'], undefined);

    deferredPinResolve?.();
    await flushMicrotasks();

    mainMount.unmount();
    settingsMount.unmount();
    trailingMount.unmount();
    ctx.dispose();
  });
});

function createMockHostRuntimeContext({ withEffect = true, workspaceRoot = '', services = {} } = {}) {
  const routes = new Map();
  const tools = new Map();
  const unregisterOrder = [];
  const sections = new Map();
  const listeners = new Map();
  const warnings = [];
  const effectCleanups = [];
  const serviceMap = new Map(Object.entries(services));

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          if (routes.get(route.path) === route) routes.delete(route.path);
        };
      },
    },
  };
  serviceMap.set('connection', connection);

  if (!serviceMap.has('tools')) {
    serviceMap.set('tools', {
      registered: (name) => tools.has(name),
      get: (name) => tools.get(name),
      listTools: () => [...tools.keys()],
      register(def) {
        tools.set(def.name, def);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          unregisterOrder.push(def.name);
          if (tools.get(def.name) === def) tools.delete(def.name);
        };
      },
      unregister(name) {
        unregisterOrder.push(name);
        return tools.delete(name);
      },
    });
  }

  if (!serviceMap.has('systemPrompt')) {
    serviceMap.set('systemPrompt', {
      section(spec) {
        sections.set(spec.name, spec);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          if (sections.get(spec.name) === spec) sections.delete(spec.name);
        };
      },
      remove(name) {
        return sections.delete(name);
      },
    });
  }

  if (!serviceMap.has('workingDirectory') && workspaceRoot) {
    serviceMap.set('workingDirectory', {
      get: () => workspaceRoot,
    });
  }

  const ctx = {
    connection,
    routes,
    tools,
    unregisterOrder,
    sections,
    listeners,
    warnings,
    get(key) {
      return serviceMap.get(key);
    },
    logger() {
      return {
        warn(msg) {
          warnings.push(String(msg));
        },
      };
    },
    on(eventName, fn) {
      const list = listeners.get(eventName) ?? [];
      list.push(fn);
      listeners.set(eventName, list);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const curr = listeners.get(eventName) ?? [];
        const idx = curr.indexOf(fn);
        if (idx >= 0) curr.splice(idx, 1);
        if (curr.length === 0) listeners.delete(eventName);
      };
    },
    off(eventName, fn) {
      const curr = listeners.get(eventName) ?? [];
      const idx = curr.indexOf(fn);
      if (idx >= 0) curr.splice(idx, 1);
      if (curr.length === 0) listeners.delete(eventName);
    },
    async emitHook(eventName, ...args) {
      const fns = [...(listeners.get(eventName) ?? [])];
      if (fns.length === 0) {
        const last = args[args.length - 1];
        return typeof last === 'function' ? last() : undefined;
      }
      return fns[0](...args);
    },
  };

  if (withEffect) {
    const runners = [];
    ctx.effectRunners = runners;
    ctx.effect = (fn) => {
      runners.push(fn);
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return () => {
        if (typeof cleanup === 'function') {
          const idx = effectCleanups.indexOf(cleanup);
          if (idx >= 0) effectCleanups.splice(idx, 1);
          return cleanup();
        }
        return undefined;
      };
    };
    ctx.dispose = async () => {
      const pending = [];
      while (effectCleanups.length > 0) {
        const fn = effectCleanups.pop();
        const ret = fn();
        if (ret && typeof ret.then === 'function') pending.push(ret);
      }
      await Promise.all(pending);
    };
  }

  return ctx;
}

function makeMockFetchRequest({
  host = '127.0.0.1:9863',
  origin = 'http://127.0.0.1:9863',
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

function makeRpcBody(endpoint, method, payload = {}, rpcId = 'rpc-m1') {
  return JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: { method, payload },
  });
}

describe('M1 Memory Tools (src/dsh/memory/tools.mjs)', () => {
  it('enforces DSH JSON Schema subset, conflict skip, reverse unregistration, presentCall, redaction, and CRUD lifecycle', async () => {
    const forbiddenKeywords = new Set([
      'minLength',
      'maxLength',
      'minimum',
      'maximum',
      'minItems',
      'maxItems',
      'pattern',
      'format',
    ]);

    const assertRestrictedSchema = (node, loc) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((item, idx) => assertRestrictedSchema(item, `${loc}[${idx}]`));
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        assert.equal(forbiddenKeywords.has(k), false, `Forbidden DSH JSON Schema keyword "${k}" at ${loc}`);
        assertRestrictedSchema(v, `${loc}.${k}`);
      }
    };

    await withTempDir('tiangong-tools-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      const legacyHome = join(dir, 'legacy-tiangong');
      mkdirSync(wsRoot, { recursive: true });

      const creds = makeTestCredentials();
      const wsHash = workspaceHash(wsRoot, { collapseWorktree: true, requireExists: true });
      const legacyProjDir = join(
        legacyHome,
        'memory',
        'projects',
        `${sanitizeProjectDirName('workspace')}-${wsHash.slice(0, 8)}`,
      );
      writeLegacyMarkdown(legacyProjDir, '1-legacy-tool.md', {
        id: 1,
        title: '只读 legacy 工具拦截测试',
        body: '只读规则',
      });
      writeFileSync(join(legacyProjDir, 'workspace.json'), JSON.stringify({ workspaceHash: wsHash }), 'utf8');

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      await store.updateSettings({
        memory: { mountLegacyTiangong: true, legacyTiangongPath: legacyHome },
      });
      const memoryService = createMemoryService({ store, dshHome });

      // 1. Schema 与纯对象契约验证
      const defs = createMemoryToolDefinitions({ memoryService, defaultWorkspaceRoot: wsRoot });
      assert.deepEqual(defs.map((d) => d.name), [...MEMORY_TOOL_NAMES]);
      for (const def of defs) {
        assert.equal(def.host, 'independent');
        assert.equal(typeof def.execute, 'function');
        assert.equal(typeof def.presentCall, 'function');
        assert.equal(typeof def.output?.render, 'function');
        assertRestrictedSchema(def.parameters, `${def.name}.parameters`);
        assertRestrictedSchema(def.output.schema, `${def.name}.output.schema`);
      }

      // 2. 冲突检测跳过 + workingDirectory 解析 + 逆序注销
      const sessionObj = { id: 'sess-tools-1' };
      const hostCtx = createMockHostRuntimeContext({
        services: {
          workingDirectory: {
            get(target) {
              return target === sessionObj ? wsRoot : '';
            },
          },
        },
      });
      // 预占 memory_save 模拟冲突
      hostCtx.tools.set('memory_save', { name: 'memory_save', existing: true });

      const disposePartial = installMemoryTools(hostCtx, { memoryService });
      assert.equal(hostCtx.tools.get('memory_save').existing, true, 'conflicting tool must not be overwritten');
      assert.ok(hostCtx.warnings.some((w) => w.includes('memory_save')));
      assert.equal(hostCtx.tools.has('memory_update'), true);
      assert.equal(hostCtx.tools.has('memory_forget'), true);
      assert.equal(hostCtx.tools.has('memory_get'), true);
      assert.equal(hostCtx.tools.has('memory_search'), true);

      disposePartial();
      disposePartial();
      assert.deepEqual(hostCtx.unregisterOrder, ['memory_search', 'memory_get', 'memory_forget', 'memory_update']);
      assert.equal(hostCtx.tools.has('memory_update'), false);
      assert.equal(hostCtx.tools.has('memory_save'), true);

      // 3. 完整 5 工具挂载与执行闭环
      const cleanCtx = createMockHostRuntimeContext({
        services: {
          workingDirectory: {
            get: (target) => (target === sessionObj ? wsRoot : ''),
          },
        },
      });
      const disposeTools = installMemoryTools(cleanCtx, { memoryService });
      const byName = (toolName) => cleanCtx.tools.get(toolName);
      const execCtx = { agent: { session: sessionObj } };

      // presentCall 对象契约 + 全对象脱敏 + 截断顺序 + Bidi 剥离 (#17 C1, m2)
      const saveRawArgs = { title: `${'A'.repeat(45)} ${creds.sk}`, body: `k=${creds.sk}` };
      const present = byName('memory_save').presentCall(saveRawArgs);
      assert.equal(present.card, 'generic');
      assert.equal(present.kind, 'other');
      assert.equal(JSON.stringify(present).includes(creds.sk), false);
      assert.equal(JSON.stringify(present).includes('sk-proj-'), false);
      assert.equal(JSON.stringify(present).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
      assert.equal(saveRawArgs.body, `k=${creds.sk}`, 'presentCall must not mutate caller args');

      const presentBidi = byName('memory_save').presentCall({
        title: `保存 ${creds.bidiSk}`,
        body: creds.bidiSk,
      });
      assert.equal(JSON.stringify(presentBidi).includes(creds.bidiSk), false);
      assert.equal(JSON.stringify(presentBidi).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);

      const searchPresent = byName('memory_search').presentCall({ query: `${'A'.repeat(45)} ${creds.sk}` });
      assert.equal(JSON.stringify(searchPresent).includes(creds.sk), false);
      assert.equal(JSON.stringify(searchPresent).includes('sk-proj-'), false);

      const bidiGetRender = byName('memory_get').output.render({}, {
        items: [{
          id: 1,
          key: 'project:1-x.md',
          scope: 'project',
          source: 'project',
          readOnly: false,
          memoryType: 'lesson',
          title: 'Bidi Test',
          body: creds.bidiSk,
          why: '',
          howToApply: '',
          triggers: { errorCategories: [], paths: [], keywords: [] },
        }],
      });
      assert.equal(JSON.stringify(bidiGetRender).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);

      // #17 m1: memory_update / memory_forget / memory_get 严格拒绝布尔值与数组 ID
      for (const badId of [true, [1], 0, -1]) {
        await assert.rejects(
          () => byName('memory_update').execute({ id: badId, body: 'x' }, execCtx),
          (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
        );
        await assert.rejects(
          () => byName('memory_forget').execute({ id: badId }, execCtx),
          (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
        );
        await assert.rejects(
          () => byName('memory_get').execute({ id: badId }, execCtx),
          (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
        );
      }

      // memory_save 成功落盘
      const saveRes = await byName('memory_save').execute(
        {
          scope: 'project',
          memoryType: 'lesson',
          title: '工具层幂等契约',
          body: '所有工具卸载必须逆序释放。',
          howToApply: '注册 DSH 工具时',
          triggers: { keywords: ['tools'] },
          pinned: true,
        },
        execCtx,
      );
      assert.equal(saveRes.saved, true);
      assert.equal(saveRes.item.scope, 'project');
      const saveRender = byName('memory_save').output.render({}, saveRes);
      assert.equal(saveRender[0].type, 'text');
      assert.ok(saveRender[0].text.includes('工具层幂等契约'));

      // memory_save 密钥拒绝（throw 脱敏 Error 且不泄露明文）
      await assert.rejects(
        () => byName('memory_save').execute({ memoryType: 'lesson', title: '泄露测试', body: `key=${creds.sk}` }, execCtx),
        (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED && !err.message.includes(creds.sk),
      );

      // memory_search 参数边界 + 检索
      await assert.rejects(
        () => byName('memory_search').execute({ query: '幂等', limit: 999 }, execCtx),
        (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
      );
      const searchRes = await byName('memory_search').execute({ query: '幂等' }, execCtx);
      assert.equal(searchRes.items.length, 1);
      assert.equal(searchRes.items[0].key, saveRes.item.key);
      const searchRender = byName('memory_search').output.render({}, searchRes);
      assert.match(searchRender[0].text, /Found 1 memory/);

      // memory_get 批量上限拦截 + 正常取回 + output.render 脱敏
      await assert.rejects(
        () => byName('memory_get').execute({ ids: Array.from({ length: 11 }, (_, i) => i + 1) }, execCtx),
        (err) => err.code === MEMORY_ERROR_CODES.VALIDATION,
      );
      const getRes = await byName('memory_get').execute({ key: saveRes.item.key }, execCtx);
      assert.equal(getRes.found, true);
      assert.equal(getRes.item.body, '所有工具卸载必须逆序释放。');
      const redactedRender = byName('memory_get').output.render({}, {
        items: [{ ...getRes.item, body: `含待脱敏 ${creds.ghp}` }],
      });
      assert.equal(redactedRender[0].text.includes(creds.ghp), false);
      assert.match(redactedRender[0].text, /\[已脱敏:/);

      // memory_update / memory_forget 对只读 legacy 拒绝，对原生成功
      const legacyList = await memoryService.list({ workspaceRoot: wsRoot, source: 'legacy' });
      const legacyKey = legacyList.items[0].key;
      await assert.rejects(
        () => byName('memory_update').execute({ key: legacyKey, body: '篡改' }, execCtx),
        (err) => err.code === MEMORY_ERROR_CODES.READ_ONLY,
      );
      await assert.rejects(
        () => byName('memory_forget').execute({ key: legacyKey }, execCtx),
        (err) => err.code === MEMORY_ERROR_CODES.READ_ONLY,
      );

      const updRes = await byName('memory_update').execute(
        { key: saveRes.item.key, body: '更新后的工具层规则。' },
        execCtx,
      );
      assert.equal(updRes.updated, true);

      const delRes = await byName('memory_forget').execute({ key: saveRes.item.key, reason: '清理测试' }, execCtx);
      assert.equal(delRes.deleted, true);

      disposeTools();
      assert.equal(cleanCtx.tools.size, 0);
      await store.close();
    });
  });
});

describe('M1 First-Turn Index Injection (src/dsh/memory/injection.mjs)', () => {
  it('orders by priority, caps tokens <= maxIndexTokens, returns empty when disabled, and freezes per-session KV Cache', async () => {
    await withTempDir('tiangong-inject-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      // 空库返回空串
      assert.equal(buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsRoot }), '');

      await service.save({ scope: 'project', memoryType: 'reference', title: 'Ref Normal', body: 'Ref body' });
      await service.save({ scope: 'project', memoryType: 'project', title: 'Proj Normal', body: 'Proj body' });
      await service.save({ scope: 'project', memoryType: 'lesson', title: 'Lesson Normal', body: 'Lesson body' });
      await service.save({ scope: 'global', memoryType: 'user', title: 'User Normal', body: 'User body' });
      await service.save({ scope: 'global', memoryType: 'feedback', title: 'Feedback Normal', body: 'Feedback body' });
      await service.save({
        scope: 'project',
        memoryType: 'reference',
        title: 'Pinned Reference',
        body: 'Pinned body',
        pinned: true,
      });
      const disabledSave = await service.save({
        scope: 'project',
        memoryType: 'feedback',
        title: 'Disabled Feedback',
        body: 'Should not inject',
      });
      await service.setDisabled({ key: disabledSave.item.key, disabled: true });

      const indexText = buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsRoot });
      assert.ok(indexText.length > 0);
      assert.equal(indexText.includes('Disabled Feedback'), false);

      // 校验排序优先级：Pinned -> feedback -> user -> lesson -> project -> reference
      const orderMarkers = [
        'Pinned Reference',
        'Feedback Normal',
        'User Normal',
        'Lesson Normal',
        'Proj Normal',
        'Ref Normal',
      ];
      const positions = orderMarkers.map((m) => indexText.indexOf(m));
      for (let i = 0; i < positions.length; i += 1) {
        assert.ok(positions[i] >= 0, `expected ${orderMarkers[i]} in index`);
        if (i > 0) {
          assert.ok(positions[i - 1] < positions[i], `${orderMarkers[i - 1]} must precede ${orderMarkers[i]}`);
        }
      }

      // 校验 Token 上限裁剪（<= maxIndexTokens）
      await store.updateSettings({ memory: { maxIndexTokens: 200 } });
      for (let i = 0; i < 12; i += 1) {
        await service.save({
          scope: 'project',
          memoryType: 'lesson',
          title: `预算裁剪长标题条目 ${i} 测试截断行为`,
          howToApply: '当条目数量很多且接近最大索引估算 Token 预算上限时验证严格裁剪',
          body: '详细规则正文内容用于测试预算控制与摘要渲染。',
        });
      }
      const cappedText = buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsRoot });
      assert.ok(cappedText.length > 0);
      assert.ok(estimateInjectionTokens(cappedText) <= 200, `tokens=${estimateInjectionTokens(cappedText)} must be <= 200`);

      // 关闭 injectIndex / enabled 必须返回 ''
      await store.updateSettings({ memory: { injectIndex: false } });
      assert.equal(buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsRoot }), '');
      await store.updateSettings({ memory: { injectIndex: true, enabled: false } });
      assert.equal(buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsRoot }), '');
      await store.updateSettings({ memory: { enabled: true, injectIndex: true, maxIndexTokens: 2000 } });

      // 验证单会话首轮冻结防 KV Cache 失效
      const hostCtx = createMockHostRuntimeContext({ workspaceRoot: wsRoot });
      const promptHandle = installMemoryPromptSection(hostCtx, { store, dshHome, defaultWorkspaceRoot: wsRoot });
      const sectionSpec = hostCtx.sections.get(MEMORY_PROMPT_SECTION_NAME);
      assert.ok(sectionSpec);
      assert.equal(sectionSpec.order, MEMORY_PROMPT_SECTION_ORDER);
      assert.equal(sectionSpec.interpolate, false);

      const session1 = { id: 'sess-kv-1' };
      const session2 = { id: 'sess-kv-2' };
      const s1First = sectionSpec.text({ session: session1, agent: { session: session1 } });
      assert.ok(s1First.includes('Pinned Reference'));
      assert.equal(promptHandle.getFrozenIndexForSession(session1), s1First);

      // 会话途中新增记忆并停用注入开关：S1 必须原样返回冻结前缀，S2 读取最新（空）
      await service.save({ scope: 'project', memoryType: 'lesson', title: 'MidSession New Memory', body: 'New rule' });
      const s1Second = sectionSpec.text({ sessionId: 'sess-kv-1' });
      assert.equal(s1Second, s1First, 'same session must return identical frozen index to preserve KV Cache');

      const s2First = sectionSpec.text({ session: session2, agent: { session: session2 } });
      assert.ok(s2First.includes('MidSession New Memory'), 'new session must observe newly added memories');

      promptHandle.clearSessionCache(session1);
      assert.equal(promptHandle.getFrozenIndexForSession(session1), undefined);

      promptHandle.dispose();
      assert.equal(hostCtx.sections.has(MEMORY_PROMPT_SECTION_NAME), false);
      assert.equal(promptHandle.getFrozenIndexForSession(session2), undefined);
      await store.close();
    });
  });
});

describe('M1 Contextual Reminders (src/dsh/memory/reminders.mjs)', () => {
  it('triggers error_category, path glob, and keyword reminders, deduplicates per session, redacts output, and only records native hits', async () => {
    await withTempDir('tiangong-reminders-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      const legacyHome = join(dir, 'legacy-tiangong');
      mkdirSync(wsRoot, { recursive: true });

      const creds = makeTestCredentials();
      writeLegacyMarkdown(join(legacyHome, 'memory', 'global'), '1-legacy.md', {
        id: 1,
        title: '只读 legacy 提醒校验',
        body: '不应写入命中计数',
      });
      const legacyBefore = snapshotTree(legacyHome);

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      await store.updateSettings({ memory: { mountLegacyTiangong: true, legacyTiangongPath: legacyHome } });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      const memErr = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '缺失模块排查',
        body: '确认 ESM 导入扩展名 .mjs 完整。',
        howToApply: '遇到 module_not_found 时',
        triggers: { errorCategories: ['module_not_found'], keywords: ['esm-missing'] },
      });
      const memPath = await service.save({
        scope: 'project',
        memoryType: 'feedback',
        title: 'Host 入口守则',
        body: '所有 Host 资源挂在 ctx.effect 内。',
        triggers: { paths: ['src/dsh/host/**'] },
      });
      const memKeyword = await service.save({
        scope: 'global',
        memoryType: 'user',
        title: 'Cordis 关键词记忆',
        body: '始终通过 ctx.get 读取可选服务，禁止裸读属性。',
        triggers: { keywords: ['cordis'] },
      });

      // 直接验证 buildReminderMessage 脱敏（含绕过构造的疑似密钥）
      const redactedNotice = buildReminderMessage([
        {
          entry: { ...memKeyword.item, body: `含密钥 ${creds.sk}` },
          trigger: { kind: 'keyword', value: 'cordis' },
        },
      ]);
      assert.equal(redactedNotice.role, 'user');
      assert.equal(redactedNotice.source.kind, REMINDER_MESSAGE_SOURCE_KIND);
      assert.equal(redactedNotice.source.form, 'notice');
      assert.equal(redactedNotice.content[0].text.includes(creds.sk), false);
      assert.match(redactedNotice.content[0].text, /\[已脱敏:/);

      // 验证纯函数评估器
      const activeEntries = await service.listActiveForDelivery({ workspaceRoot: wsRoot });
      assert.equal(
        evaluateErrorCategoryTrigger(activeEntries, { result: { isError: true, text: 'Error: Cannot find module ./foo.mjs' } })
          .map((m) => m.entry.key)
          .includes(memErr.item.key),
        true,
      );
      assert.equal(
        evaluatePathTriggers(activeEntries, { arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') }, workspaceRoot: wsRoot })
          .map((m) => m.entry.key)
          .includes(memPath.item.key),
        true,
      );
      assert.equal(
        evaluateKeywordTriggers(activeEntries, {
          messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect Cordis wiring' }] }],
        })
          .map((m) => m.entry.key)
          .includes(memKeyword.item.key),
        true,
      );

      // 挂载监听器验证全链路与单会话去重
      const hostCtx = createMockHostRuntimeContext({ workspaceRoot: wsRoot });
      const disposeReminders = installMemoryReminders(hostCtx, {
        store,
        memoryService: service,
        defaultWorkspaceRoot: wsRoot,
      });

      const sess1 = { id: 'rem-sess-1' };
      const sess2 = { id: 'rem-sess-2' };

      // 1) error_category 触发
      const post1 = await hostCtx.emitHook(
        'tools/post-execute',
        { agent: { session: sess1 }, arguments: { path: 'README.md' } },
        { isError: true, text: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './x.mjs'" },
        async () => ({ additionalContexts: ['existing-ctx'] }),
      );
      assert.equal(post1.additionalContexts.length, 2);
      assert.equal(post1.additionalContexts[0], 'existing-ctx');
      assert.equal(post1.additionalContexts[1].source.kind, REMINDER_MESSAGE_SOURCE_KIND);
      assert.ok(post1.additionalContexts[1].content[0].text.includes('缺失模块排查'));

      // 同一会话即使用关键词再触发同一记忆 memErr，必须被单会话去重集合拦截
      const pre1Dup = await hostCtx.emitHook(
        'agent/pre-step',
        { agent: { session: sess1 }, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: 'check esm-missing and cordis' }],
        }),
      );
      // 仅新增 memKeyword 的提醒，不应再包含 memErr
      assert.equal(pre1Dup.messages.length, 2);
      assert.ok(pre1Dup.messages[1].content[0].text.includes('Cordis 关键词记忆'));
      assert.equal(pre1Dup.messages[1].content[0].text.includes('缺失模块排查'), false);

      // 2) path glob 触发
      const post2Path = await hostCtx.emitHook(
        'tools/post-execute',
        { agent: { session: sess1 }, arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post2Path.additionalContexts.length, 1);
      assert.ok(post2Path.additionalContexts[0].content[0].text.includes('Host 入口守则'));

      // 同一会话再次触发 path 与 keyword 均不再提醒
      const post2Again = await hostCtx.emitHook(
        'tools/post-execute',
        { agent: { session: sess1 }, arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post2Again.additionalContexts, undefined);

      const pre1Again = await hostCtx.emitHook(
        'agent/pre-step',
        { agent: { session: sess1 }, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: 'cordis again' }],
        }),
      );
      assert.equal(pre1Again.messages.length, 1);

      // reject 决策原样透传不提醒
      const rejected = await hostCtx.emitHook(
        'agent/pre-step',
        { agent: { session: sess2 }, messages: [] },
        async () => ({ kind: 'reject', reason: 'cancelled' }),
      );
      assert.equal(rejected.kind, 'reject');

      // 新会话 S2 可再次提醒
      const pre2 = await hostCtx.emitHook(
        'agent/pre-step',
        { agent: { session: sess2 }, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: 'cordis in session 2' }],
        }),
      );
      assert.equal(pre2.messages.length, 2);

      // 等待异步 recordHits 完成并校验只更新了原生记忆，legacy 零变更
      await flushMicrotasks(20);
      assert.equal((await service.get({ key: memErr.item.key })).item.hitCount, 1);
      assert.equal((await service.get({ key: memPath.item.key })).item.hitCount, 1);
      assert.equal((await service.get({ key: memKeyword.item.key })).item.hitCount, 2);
      assert.deepEqual(snapshotTree(legacyHome), legacyBefore);

      // 卸载清理所有监听
      disposeReminders();
      assert.equal(hostCtx.listeners.size, 0);

      // #17 M4 专项回归：onPreStep 保留 payload.session 去重、先脱敏后截断与 Bidi 清理、output 内容块数组提取
      const r1Ctx = createMockHostRuntimeContext({ workspaceRoot: wsRoot });
      const disposeR1 = installMemoryReminders(r1Ctx, {
        store,
        memoryService: service,
        defaultWorkspaceRoot: wsRoot,
      });

      const directSess = { id: 'direct-sess-m4' };
      const preDirect1 = await r1Ctx.emitHook(
        'agent/pre-step',
        { session: directSess, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: 'check cordis and esm-missing directly' }],
        }),
      );
      assert.equal(preDirect1.messages.length, 2);

      const preDirect2 = await r1Ctx.emitHook(
        'agent/pre-step',
        { session: directSess, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: 'check cordis directly again' }],
        }),
      );
      assert.equal(preDirect2.messages.length, 1, 'same direct session must not remind twice');

      const postDirectDup = await r1Ctx.emitHook(
        'tools/post-execute',
        { session: directSess, arguments: { path: 'README.md' } },
        { isError: true, text: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './x.mjs'" },
        async () => ({}),
      );
      assert.equal(postDirectDup.additionalContexts, undefined);

      const truncAndBidiNotice = buildReminderMessage([
        {
          entry: { ...memKeyword.item, title: `${'X'.repeat(155)} ${creds.sk}`, body: creds.bidiSk },
          trigger: { kind: 'keyword', value: 'cordis' },
        },
      ]);
      assert.equal(truncAndBidiNotice.source.summary.includes(creds.sk), false);
      assert.equal(truncAndBidiNotice.source.summary.includes('sk-proj-'), false);
      assert.equal(truncAndBidiNotice.content[0].text.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);

      const blockMatched = evaluateErrorCategoryTrigger(activeEntries, {
        result: {
          isError: true,
          message: 'Command failed',
          output: [{ type: 'text', text: 'Error: Cannot find module ./x.mjs' }],
        },
      });
      assert.equal(blockMatched.map((m) => m.entry.key).includes(memErr.item.key), true);

      disposeR1();
      await store.close();
    });
  });
});

describe('M1 Memory & Settings RPC (src/dsh/rpc/memory-rpc.mjs)', () => {
  it('handles all 9 memory methods + 3 settings methods, cancellation, redaction, and structured errors over carrier', async () => {
    await withTempDir('tiangong-rpc-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      const legacyHome = join(dir, 'legacy-tiangong');
      mkdirSync(wsRoot, { recursive: true });

      const creds = makeTestCredentials();
      writeLegacyMarkdown(join(legacyHome, 'memory', 'global'), '1-legacy-rpc.md', {
        id: 1,
        title: 'Legacy RPC 只读测试',
        body: '不可改删',
      });

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const memoryService = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });
      const hostCtx = createMockHostRuntimeContext({ workspaceRoot: wsRoot });

      const disposeRpc = installMemoryAndSettingsRpc(hostCtx, {
        store,
        memoryService,
        dshHome,
        defaultWorkspaceRoot: wsRoot,
      });

      const memRoute = hostCtx.routes.get(`/api/tiangong-dsh${RPC_CHANNELS.memory}`);
      const setRoute = hostCtx.routes.get(`/api/tiangong-dsh${RPC_CHANNELS.settings}`);
      assert.ok(memRoute && setRoute);

      const callRoute = async (route, endpoint, method, payload = {}) => {
        const res = await route.fetch(
          makeMockFetchRequest({
            body: makeRpcBody(endpoint, method, payload),
          }),
        );
        assert.equal(res.status, 200);
        return (await res.json()).result;
      };

      // 非 loopback Origin 403
      const forbiddenRes = await memRoute.fetch(
        makeMockFetchRequest({
          origin: 'https://evil.example',
          body: makeRpcBody(`tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.stats, {}),
        }),
      );
      assert.equal(forbiddenRes.status, 403);

      // settings.get / update / reset (#17 M3: 默认 mountLegacyTiangong=false 不扫描外部 .md 条数)
      const getSet = await callRoute(setRoute, `tiangong-dsh${RPC_CHANNELS.settings}`, SETTINGS_RPC_METHODS.get);
      assert.equal(getSet.ok, true);
      assert.ok(getSet.value.defaults);
      assert.equal(getSet.value.storageBackend, 'json-file');
      assert.equal(getSet.value.paths.dshHome, resolve(dshHome));
      assert.equal(getSet.value.legacyStatus.globalCount, 0);
      assert.equal(getSet.value.legacyStatus.projectCount, 0);

      const getWithCustomDisabled = createSettingsRpcHandler({ store, dshHome, defaultWorkspaceRoot: wsRoot });
      await store.updateSettings({ memory: { mountLegacyTiangong: false, legacyTiangongPath: legacyHome } });
      const getDisabledStatus = await getWithCustomDisabled(SETTINGS_RPC_METHODS.get, {});
      assert.equal(getDisabledStatus.value.legacyStatus.checked, false);
      assert.equal(getDisabledStatus.value.legacyStatus.blockedReason, 'not_checked');
      assert.equal(getDisabledStatus.value.legacyStatus.exists, false);
      assert.equal(getDisabledStatus.value.legacyStatus.readable, false);
      assert.equal(getDisabledStatus.value.legacyStatus.globalCount, 0);
      assert.equal(getDisabledStatus.value.legacyStatus.projectCount, 0);

      const updSet = await callRoute(setRoute, `tiangong-dsh${RPC_CHANNELS.settings}`, SETTINGS_RPC_METHODS.update, {
        memory: { mountLegacyTiangong: true, legacyTiangongPath: legacyHome },
        ui: { sidebarTrailing: 'memoryCount' },
      });
      assert.equal(updSet.ok, true);
      assert.equal(updSet.value.legacyStatus.checked, true);
      assert.equal(updSet.value.legacyStatus.readable, true);
      assert.equal(updSet.value.legacyStatus.exists, true);
      assert.equal(updSet.value.legacyStatus.globalCount, 1);

      // memory.save / list / get / search / update / pin / setDisabled / stats / forget
      const saveRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.save, {
        scope: 'project',
        memoryType: 'lesson',
        title: 'RPC 闭环记忆',
        body: '通过载体路由读写。',
      });
      assert.equal(saveRes.ok, true);
      const savedKey = saveRes.value.item.key;

      // 重复标题与密钥拒绝错误码与脱敏透传
      const dupRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.save, {
        scope: 'project',
        memoryType: 'lesson',
        title: 'RPC 闭环记忆',
        body: '重复',
      });
      assert.equal(dupRes.ok, false);
      assert.equal(dupRes.error.code, MEMORY_ERROR_CODES.DUPLICATE);
      assert.equal(dupRes.error.details.existingKey, savedKey);

      const secretRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.save, {
        scope: 'project',
        memoryType: 'lesson',
        title: '密钥报错脱敏',
        body: `secret=${creds.sk}`,
      });
      assert.equal(secretRes.ok, false);
      assert.equal(secretRes.error.code, MEMORY_ERROR_CODES.SECRET_DETECTED);
      assert.equal(secretRes.error.message.includes(creds.sk), false);

      const listRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.list, {});
      assert.equal(listRes.value.items.length, 2);

      const getRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.get, { key: savedKey });
      assert.equal(getRes.value.item.title, 'RPC 闭环记忆');

      const searchRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.search, {
        query: '载体路由',
      });
      assert.equal(searchRes.value.items[0].key, savedKey);

      const updRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.update, {
        key: savedKey,
        patch: { body: '更新后的载体正文。' },
      });
      assert.equal(updRes.value.item.body, '更新后的载体正文。');

      const pinRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.pin, {
        key: savedKey,
        pinned: true,
      });
      assert.equal(pinRes.value.item.pinned, true);

      const disRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.setDisabled, {
        key: savedKey,
        disabled: true,
      });
      assert.equal(disRes.value.item.disabled, true);

      const statsRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.stats, {});
      assert.equal(statsRes.value.total, 2);
      assert.equal(statsRes.value.disabled, 1);

      const forgetRes = await callRoute(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.forget, {
        key: savedKey,
      });
      assert.equal(forgetRes.value.deleted, true);

      // 信号取消检查
      const memHandler = createMemoryRpcHandler({ memoryService, defaultWorkspaceRoot: wsRoot });
      const setHandler = createSettingsRpcHandler({ store, dshHome, defaultWorkspaceRoot: wsRoot });
      const ac = new AbortController();
      ac.abort();
      assert.equal((await memHandler(MEMORY_RPC_METHODS.stats, {}, ac.signal)).error.code, MEMORY_ERROR_CODES.CANCELLED);
      assert.equal((await setHandler(SETTINGS_RPC_METHODS.get, {}, ac.signal)).error.code, MEMORY_ERROR_CODES.CANCELLED);
      assert.equal((await memHandler('memory.unknown', {})).error.code, MEMORY_ERROR_CODES.UNKNOWN_METHOD);
      assert.equal((await setHandler('settings.unknown', {})).error.code, MEMORY_ERROR_CODES.UNKNOWN_METHOD);

      // #17 M5: 未知方法名含 sk / bidiSk 时 details.method 与 message 全量脱敏
      for (const secretMethod of [creds.sk, creds.bidiSk]) {
        const memUnk = await memHandler(secretMethod, {});
        const setUnk = await setHandler(secretMethod, {});
        assert.equal(memUnk.error.code, MEMORY_ERROR_CODES.UNKNOWN_METHOD);
        assert.equal(setUnk.error.code, MEMORY_ERROR_CODES.UNKNOWN_METHOD);
        assert.equal(JSON.stringify(memUnk).includes(secretMethod), false);
        assert.equal(JSON.stringify(memUnk).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
        assert.equal(JSON.stringify(setUnk).includes(secretMethod), false);
        assert.equal(JSON.stringify(setUnk).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
      }

      const resetSet = await callRoute(setRoute, `tiangong-dsh${RPC_CHANNELS.settings}`, SETTINGS_RPC_METHODS.reset, {});
      assert.equal(resetSet.value.settings.ui.sidebarTrailing, 'todayTokens');

      disposeRpc();
      disposeRpc();
      assert.equal(hostCtx.routes.size, 0);
      await store.close();
    });
  });
});

describe('M1 Host Entry Integration (src/dsh/host/index.mjs)', () => {
  it('mounts probe + M1 runtime cleanly and leaves zero residue across routes, tools, prompt sections, listeners, and store on dispose()', async () => {
    await withTempDir('tiangong-host-m1-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      assert.equal(hostName, HOST_PLUGIN_NAME);
      assert.deepEqual(hostInject, ['connection']);

      // 1. ctx.effect 路径：注入 mock storageDomain 验证全量挂载、store.close() 归零卸载与 M1 ctx.effect 重跑 (#17 m2)
      const mockDomain = createMockStorageDomainService();
      const mockCtx = createMockHostRuntimeContext({
        withEffect: true,
        workspaceRoot: wsRoot,
        services: { storageDomain: mockDomain.service },
      });
      const ret = applyHostPlugin(mockCtx, { dshHome, defaultWorkspaceRoot: wsRoot });
      assert.equal(ret, undefined);

      assert.equal(mockCtx.routes.has('/api/tiangong-dsh/probe'), true);
      assert.equal(mockCtx.routes.has('/api/tiangong-dsh/memory'), true);
      assert.equal(mockCtx.routes.has('/api/tiangong-dsh/settings'), true);
      assert.ok(mockCtx.tools.size >= 5);
      assert.equal(mockCtx.sections.has(MEMORY_PROMPT_SECTION_NAME), true);
      assert.ok((mockCtx.listeners.get('tools/post-execute')?.length ?? 0) >= 2);
      assert.ok((mockCtx.listeners.get('agent/pre-step')?.length ?? 0) >= 1);
      assert.ok((mockCtx.listeners.get('session/event')?.length ?? 0) >= 1);

      // 经工具写入一条记忆并校验首轮索引段落渲染成功
      const saveTool = mockCtx.tools.get('memory_save');
      await saveTool.execute({
        memoryType: 'lesson',
        title: 'Host 全链路闭环记忆',
        body: '验证 Host apply 挂载的完整工具与注入链路。',
        triggers: { keywords: ['host-e2e'] },
      });
      const promptText = mockCtx.sections.get(MEMORY_PROMPT_SECTION_NAME).text({ sessionId: 'host-sess-1' });
      assert.ok(promptText.includes('Host 全链路闭环记忆'));

      await mockCtx.dispose();
      assert.equal(mockCtx.routes.size, 0);
      assert.equal(mockCtx.tools.size, 0);
      assert.equal(mockCtx.sections.size, 0);
      assert.equal(mockCtx.listeners.size, 0);
      assert.equal(mockDomain.getStats().closeCalls, 1, 'Host dispose() must close storageDomain');

      // M1+M2 ctx.effect 重跑必须完整重建 4 路由（probe/memory/settings/usage）、5 工具、prompt section 与 2 监听并在清理时再次 close
      assert.equal(mockCtx.effectRunners.length, 2);
      const rerunProbeCleanup = mockCtx.effectRunners[0]();
      const rerunMemCleanup = mockCtx.effectRunners[1]();
      assert.ok(mockCtx.routes.size >= 4);
      assert.ok(mockCtx.tools.size >= 5);
      assert.deepEqual([...mockCtx.sections.keys()].sort(), ['tiangong:memory-index', 'tiangong:protocol']);
      assert.ok(mockCtx.listeners.size >= 3);
      await Promise.resolve(rerunMemCleanup());
      rerunProbeCleanup();
      assert.equal(mockCtx.routes.size, 0);
      assert.equal(mockCtx.tools.size, 0);
      assert.equal(mockCtx.sections.size, 0);
      assert.equal(mockCtx.listeners.size, 0);
      assert.equal(mockDomain.getStats().closeCalls, 2);

      // #17 m3: 未传 config.dshHome 时复用 DSH_HOME 冻结的 dshHome 到 store 控制器
      const envDshHome = join(dir, 'env-dsh-home');
      const prevDshHomeEnv = process.env.DSH_HOME;
      process.env.DSH_HOME = envDshHome;
      try {
        const envCtx = createMockHostRuntimeContext({ withEffect: false, workspaceRoot: wsRoot });
        const disposeEnv = createTiangongHostPlugin().apply(envCtx, { defaultWorkspaceRoot: wsRoot });
        const settingsRoute = envCtx.routes.get('/api/tiangong-dsh/settings');
        const settingsRes = await settingsRoute.fetch(
          makeMockFetchRequest({
            body: makeRpcBody(`tiangong-dsh${RPC_CHANNELS.settings}`, SETTINGS_RPC_METHODS.update, {
              ui: { sidebarTrailing: 'none' },
            }),
          }),
        );
        const settingsJson = (await settingsRes.json()).result;
        assert.equal(settingsJson.value.paths.dshHome, resolve(envDshHome));
        assert.equal(lstatSync(join(envDshHome, 'tiangong', 'store.json')).isFile(), true);
        await disposeEnv();
      } finally {
        if (prevDshHomeEnv === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevDshHomeEnv;
      }

      // 2. 无 ctx.effect 回退路径：同步幂等清理函数
      const plainCtx = createMockHostRuntimeContext({ withEffect: false, workspaceRoot: wsRoot });
      const disposePlain = applyHostPlugin(plainCtx, { dshHome, defaultWorkspaceRoot: wsRoot });
      assert.equal(typeof disposePlain, 'function');
      assert.ok(plainCtx.routes.size >= 4);
      assert.ok(plainCtx.tools.size >= 5);
      assert.deepEqual([...plainCtx.sections.keys()].sort(), ['tiangong:memory-index', 'tiangong:protocol']);
      assert.ok(plainCtx.listeners.size >= 3);

      await disposePlain();
      await disposePlain();
      assert.equal(plainCtx.routes.size, 0);
      assert.equal(plainCtx.tools.size, 0);
      assert.equal(plainCtx.sections.size, 0);
      assert.equal(plainCtx.listeners.size, 0);
    });
  });
});

describe('M1 Final Audit Regression Suite (C1-C3, M1-M2, Minor #1-#4)', () => {
  it('C1: resolves dynamic workspace across tools -> RPC -> defaultDirectory/agents/sessions and supports delayed Cordis ctx.inject', async () => {
    await withTempDir('tiangong-c1-reg-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'ws-session');
      const defaultWs = join(dir, 'ws-default');
      const agentWs = join(dir, 'ws-agent');
      const legacyHome = join(dir, 'legacy-tiangong');
      mkdirSync(wsRoot, { recursive: true });
      mkdirSync(defaultWs, { recursive: true });
      mkdirSync(agentWs, { recursive: true });

      const wsHash = workspaceHash(wsRoot, { collapseWorktree: true, requireExists: true });
      const legacyProjDir = join(
        legacyHome,
        'memory',
        'projects',
        `${sanitizeProjectDirName('ws-session')}-${wsHash.slice(0, 8)}`,
      );
      writeLegacyMarkdown(legacyProjDir, '1-legacy-proj.md', {
        id: 1,
        title: 'Legacy Project Memory',
        scope: 'project',
        body: 'Project legacy body.',
      });
      writeFileSync(join(legacyProjDir, 'workspace.json'), JSON.stringify({ workspaceHash: wsHash }), 'utf8');

      // 1. 不传 defaultWorkspaceRoot 启动：memory_save 在会话中解析工作区并上报后，无 workspaceRoot 的 RPC 必须可见且可新建
      const sessionObj = { id: 'sess-c1-1' };
      const ctxSession = createMockHostRuntimeContext({
        withEffect: true,
        services: {
          workingDirectory: {
            get(target) {
              return target === sessionObj ? wsRoot : '';
            },
          },
        },
      });
      applyHostPlugin(ctxSession, { dshHome });

      const memRoute = ctxSession.routes.get('/api/tiangong-dsh/memory');
      const setRoute = ctxSession.routes.get('/api/tiangong-dsh/settings');
      const callRpc = async (route, endpoint, method, payload = {}) => {
        const res = await route.fetch(makeMockFetchRequest({ body: makeRpcBody(endpoint, method, payload) }));
        assert.equal(res.status, 200);
        return (await res.json()).result;
      };

      await callRpc(setRoute, `tiangong-dsh${RPC_CHANNELS.settings}`, SETTINGS_RPC_METHODS.update, {
        memory: { mountLegacyTiangong: true, legacyTiangongPath: legacyHome },
      });

      const saveTool = ctxSession.tools.get('memory_save');
      await saveTool.execute(
        {
          scope: 'project',
          memoryType: 'lesson',
          title: 'C1 会话项目记忆',
          body: '不传 defaultWorkspaceRoot 也能通过会话写入并被面板读取。',
        },
        { session: sessionObj },
      );

      const listRes = await callRpc(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.list, {});
      assert.equal(listRes.ok, true);
      assert.equal(listRes.value.workspaceRoot, normalizeWorkspaceRoot(wsRoot, { collapseWorktree: true, requireExists: false }));
      assert.ok(listRes.value.items.some((item) => item.title === 'C1 会话项目记忆'));
      assert.ok(listRes.value.stats.projectCount >= 1);

      const rpcSaveRes = await callRpc(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.save, {
        scope: 'project',
        memoryType: 'project',
        title: 'C1 面板无参新建项目记忆',
        body: '前端不传 workspaceRoot 保存项目记忆必须成功。',
      });
      assert.equal(rpcSaveRes.ok, true);
      assert.equal(rpcSaveRes.value.item.scope, 'project');

      const statsRes = await callRpc(memRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.stats, {});
      assert.equal(statsRes.ok, true);
      assert.equal(statsRes.value.projectCount, 2);

      const settingsRes = await callRpc(setRoute, `tiangong-dsh${RPC_CHANNELS.settings}`, SETTINGS_RPC_METHODS.get, {});
      assert.equal(settingsRes.ok, true);
      assert.equal(settingsRes.value.legacyStatus.projectCount, 1);

      await ctxSession.dispose();

      // 2. DSH Web 刚启动无会话时兜底 workingDirectory.defaultDirectory；若有活跃 agents.list() 则优先探测活跃会话
      const dshHomeCold = join(dir, 'dsh-home-cold');
      let activeAgents = [];
      const activeSess = { id: 'sess-active-agent' };
      const coldCtx = createMockHostRuntimeContext({
        withEffect: true,
        services: {
          agents: {
            list: () => activeAgents,
          },
          workingDirectory: {
            defaultDirectory: defaultWs,
            get: (s) => (s === activeSess ? agentWs : ''),
          },
        },
      });
      applyHostPlugin(coldCtx, { dshHome: dshHomeCold });

      const coldMemRoute = coldCtx.routes.get('/api/tiangong-dsh/memory');
      const coldSave = await callRpc(coldMemRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.save, {
        scope: 'project',
        memoryType: 'lesson',
        title: 'C1 默认工作区兜底记忆',
        body: '尚未发对话时应落盘至 defaultDirectory。',
      });
      assert.equal(coldSave.ok, true);
      const coldStats = await callRpc(coldMemRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.stats, {});
      assert.equal(coldStats.value.workspaceRoot, normalizeWorkspaceRoot(defaultWs, { collapseWorktree: true, requireExists: false }));
      assert.equal(coldStats.value.projectCount, 1);

      // 当活跃会话出现且尚未有 lastObservedWorkspaceRoot 时，应实时探测到 agentWs
      activeAgents = [{ session: activeSess }];
      const agentStats = await callRpc(coldMemRoute, `tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.stats, {});
      assert.equal(agentStats.value.workspaceRoot, normalizeWorkspaceRoot(agentWs, { collapseWorktree: true, requireExists: false }));
      assert.equal(agentStats.value.projectCount, 0);
      await coldCtx.dispose();

      // 3. Cordis ctx.inject 延迟挂载防竞态：tools / systemPrompt 晚于 connection 挂载时也应注册，dispose() 零残留
      const dshHomeDelayed = join(dir, 'dsh-home-delayed');
      const delayedTools = new Map();
      const delayedSections = new Map();
      const delayedPending = [];
      const baseDelayed = createMockHostRuntimeContext({ withEffect: true });
      const delayedServiceMap = new Map([
        ['connection', baseDelayed.get('connection')],
        ['workingDirectory', { defaultDirectory: defaultWs }],
      ]);
      const delayedCtx = {
        ...baseDelayed,
        tools: delayedTools,
        sections: delayedSections,
        get: (k) => delayedServiceMap.get(k),
        inject(deps, cb) {
          let fiberDisposed = false;
          let innerCleanup = null;
          let mounted = false;
          const tryMount = () => {
            if (fiberDisposed || mounted) return;
            if (deps.every((d) => delayedServiceMap.has(d))) {
              mounted = true;
              const childCtx = {
                get: (k) => delayedServiceMap.get(k),
                logger: baseDelayed.logger,
              };
              innerCleanup = cb(childCtx);
            }
          };
          delayedPending.push(tryMount);
          tryMount();
          return {
            dispose() {
              if (fiberDisposed) return;
              fiberDisposed = true;
              if (typeof innerCleanup === 'function') innerCleanup();
            },
          };
        },
      };

      applyHostPlugin(delayedCtx, { dshHome: dshHomeDelayed });
      assert.equal(delayedTools.size, 0);
      assert.equal(delayedSections.size, 0);

      // 晚于 connection 挂载 tools 与 systemPrompt
      delayedServiceMap.set('tools', {
        register(def) {
          delayedTools.set(def.name, def);
          return () => delayedTools.delete(def.name);
        },
      });
      delayedServiceMap.set('systemPrompt', {
        section(spec) {
          delayedSections.set(spec.name, spec);
          return () => delayedSections.delete(spec.name);
        },
      });
      for (const fn of delayedPending) fn();

      assert.equal(delayedTools.size, 11);
      assert.equal(delayedTools.has('project_knowledge'), true);
      assert.equal(delayedTools.has('memory_save'), true);
      assert.equal(delayedTools.has('dev_server_list'), true);
      assert.equal(delayedSections.has(MEMORY_PROMPT_SECTION_NAME), true);

      await delayedCtx.dispose();
      assert.equal(delayedCtx.routes.size, 0);
      assert.equal(delayedTools.size, 0);
      assert.equal(delayedSections.size, 0);
      assert.equal(delayedCtx.listeners.size, 0);
    });
  });

  it('C2: MemoryTab passes full untruncated triggers to Host RPC so >=200-char JWT, long-prefix sk, and 11th ghp trigger rejection', async () => {
    await withTempDir('tiangong-c2-reg-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });
      const creds = makeTestCredentials();

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const memoryService = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });
      const handleMemoryRpc = createMemoryRpcHandler({ memoryService, defaultWorkspaceRoot: wsRoot });

      const { React, mount, findAll, collectText } = createMockReactHarness();
      const mockDom = createMockDocument();
      const { exportsObj } = loadClientBundleInVm({
        mockReact: React,
        mockDocument: mockDom.document,
      });

      const capturedSavePayloads = [];
      const ctx = createMockClientContext({
        async rpcHandler(_carrier, endpoint, call) {
          const method = call?.method;
          const payload = call?.payload || {};
          if (endpoint === `tiangong-dsh${RPC_CHANNELS.probe}`) {
            return { ok: true, value: { ready: true, upstreamModulesCount: 13, dshServices: {} } };
          }
          if (endpoint === `tiangong-dsh${RPC_CHANNELS.settings}`) {
            return { ok: true, value: { settings: createDefaultSettings(), legacyStatus: {} } };
          }
          if (endpoint === `tiangong-dsh${RPC_CHANNELS.memory}`) {
            if (method === MEMORY_RPC_METHODS.save) {
              capturedSavePayloads.push(structuredClone(payload));
            }
            return handleMemoryRpc(method, payload);
          }
          return { ok: true, value: {} };
        },
      });

      exportsObj.apply(ctx);
      const mainEntry = ctx.registeredSlots.get('main')[0];
      const mainMount = mount(() => mainEntry.meta.inject().renderPanel());
      await flushMicrotasks();
      mainMount.findAll((n) => n.props?.id === 'tg-dsh-tab-memory')[0].props.onClick();
      await flushMicrotasks();

      const createBtn = mainMount.findAll((n) => n.type === 'button' && collectText(n) === zhDict['memory.actions.create'])[0];
      createBtn.props.onClick();

      const longJwt = [
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        `eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6Ii${'A'.repeat(110)}In0`,
        `sig_${'a9b8c7d6e5'.repeat(6)}`,
      ].join('.');
      assert.ok(longJwt.length >= 200);
      const longPrefixSk = `${'a'.repeat(150)} ${creds.sk}`;
      const elevenKeywords = [
        'kw1', 'kw2', 'kw3', 'kw4', 'kw5',
        'kw6', 'kw7', 'kw8', 'kw9', 'kw10',
        creds.ghp,
      ].join(', ');

      for (const kwInput of [longJwt, longPrefixSk, elevenKeywords]) {
        const form = mainMount.findAll((n) => n.type === 'form')[0];
        const titleInput = findAll(
          (n) => n.type === 'input' && n.props?.type === 'text' && String(n.props?.placeholder || '').includes('80'),
          form,
        )[0];
        titleInput.props.onChange({ target: { value: 'C2 Secret Trigger Check' } });

        const form2 = mainMount.findAll((n) => n.type === 'form')[0];
        const bodyInput = findAll((n) => n.type === 'textarea', form2)[0];
        bodyInput.props.onChange({ target: { value: 'Safe body content' } });

        const form3 = mainMount.findAll((n) => n.type === 'form')[0];
        const keywordsInput = findAll(
          (n) => n.type === 'input' && n.props?.type === 'text' && n.props?.placeholder === zhDict['memory.form.triggerKeywordsPlaceholder'],
          form3,
        )[0];
        assert.ok(keywordsInput, 'keywords input must exist');
        keywordsInput.props.onChange({ target: { value: kwInput } });

        mainMount.findAll((n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
        await flushMicrotasks();

        assert.ok(mainMount.findAll((n) => n.type === 'form')[0], 'form must stay open on Host rejection');
        assert.ok(mainMount.getText().includes(zhDict['memory.error.secretDetected']));
      }

      assert.equal(capturedSavePayloads.length, 3);
      assert.equal(capturedSavePayloads[0].triggers.keywords[0], longJwt);
      assert.equal(capturedSavePayloads[1].triggers.keywords[0], longPrefixSk);
      assert.equal(capturedSavePayloads[2].triggers.keywords.length, 11);
      assert.equal(capturedSavePayloads[2].triggers.keywords[10], creds.ghp);

      const listAfter = await memoryService.list();
      assert.equal(listAfter.items.length, 0, 'no secret memory should be persisted');

      mainMount.unmount();
      ctx.dispose();
      await store.close();
    });
  });

  it('C3: blocks Bidi adhesion+split combo bypasses across save/update/settings/legacy/store.putMemoryMeta and redacts output', async () => {
    await withTempDir('tiangong-c3-reg-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });
      const creds = makeTestCredentials();

      const comboSk = ['prefix\u202Esk', '\u202Eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
      const comboGhp = 'a\u202Eghp_\u202E9a8b7c6d5e4f3g2h1j0k1l2m';
      const comboJwt = 'a\u202EeyJhbGciOiJIUzI1NiJ9\u202E.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh12';
      const comboAkia = 'prefix\u202EAKIA1234\u202E567890123456\u202Esuffix';
      const comboPlaceholderTail = 'foo-\u202Esk-\u202Eproj-9a8b7c6d5e4f3g2h1j0k1l2m3n\u202EEXAMPLE';

      for (const vec of [comboSk, comboGhp, comboJwt, comboAkia, comboPlaceholderTail]) {
        const redacted = redactTextForOutput(vec);
        assert.match(redacted, /\[已脱敏:/, `redactTextForOutput must redact ${JSON.stringify(vec)}`);
        assert.equal(redacted.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
        assert.equal(redacted.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
        assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiJ9'), false);
        assert.equal(redacted.includes(comboAkia.split('\u202E').slice(1, 3).join('')), false);
      }

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      // save / update 必须全部拒收 Bidi 组合向量
      for (const vec of [comboSk, comboGhp, comboJwt]) {
        await assert.rejects(
          () => service.save({ scope: 'project', memoryType: 'lesson', title: 'C3 save', body: vec }),
          (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED,
        );
      }

      const safe = await service.save({ scope: 'project', memoryType: 'lesson', title: 'C3 base', body: 'Safe body' });
      await assert.rejects(
        () => service.update({ key: safe.item.key, patch: { body: comboSk } }),
        (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED,
      );

      // normalizeSettings (legacyTiangongPath & priceTable) 必须拒收
      for (const vec of [comboSk, comboGhp, comboJwt]) {
        assert.throws(
          () => normalizeSettings({ memory: { legacyTiangongPath: vec } }, createDefaultSettings(), { strict: true }),
          (err) => err.code === 'tiangong/secret-detected',
        );
        assert.throws(
          () => normalizeSettings({ usage: { priceTable: { [vec]: { inputPer1M: 1 } } } }, createDefaultSettings(), { strict: true }),
          (err) => err.code === 'tiangong/secret-detected',
        );
      }

      // legacy-source resolveLegacyLayout 必须拦截含 Bidi 组合向量与空字节的 legacyPath
      assert.equal(resolveLegacyMemoryDir(comboSk), '');
      assert.equal(inspectLegacySource({ legacyPath: comboSk, workspaceRoot: wsRoot }).blockedReason, 'unsafe_path');
      assert.equal(inspectLegacySource({ legacyPath: `${dir}\0evil`, workspaceRoot: wsRoot }).blockedReason, 'unsafe_path');

      // store.putMemoryMeta 必须在 MEMORY_META_SCHEMA.parse 之前拦截单层粘连、组合向量、CLI 短口令与 >160 字长串
      for (const badKw of [`prefix\u202E${creds.sk}`, comboSk, '-p MyS3cr3t99!', `${'a'.repeat(170)} ${creds.sk}`]) {
        await assert.rejects(
          () => store.putMemoryMeta('global:1-test.md', { triggers: { keywords: [badKw] } }),
          (err) => err.code === 'tiangong/secret-detected',
        );
      }

      await store.close();
    });
  });

  it('M1 & Minor #4: enforces hosts secret rejection/redaction, presentCall & record trigger context redaction, and update top-level+patch merge', async () => {
    const creds = makeTestCredentials();

    // M1: hosts 写入拒收
    assert.throws(
      () => validateSaveInput({
        scope: 'global',
        memoryType: 'lesson',
        title: 'hosts secret',
        body: 'Safe body',
        hosts: [creds.sk, creds.ghp],
      }),
      (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED && err.details?.fields?.includes('hosts'),
    );
    assert.throws(
      () => validateUpdateInput({
        key: 'global:1-x.md',
        hosts: [creds.sk],
      }),
      (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED && err.details?.fields?.includes('hosts'),
    );

    // M1: redactMemoryRecord 对 hosts 与触发器上下文/短参数口令全量脱敏（含 'true' 前置绕过上下文）
    const redactedRec = redactMemoryRecord({
      scope: 'global',
      source: 'global',
      memoryType: 'lesson',
      title: 'db',
      body: 'password=',
      hosts: [creds.sk, 'normal-host'],
      triggers: {
        errorCategories: [],
        paths: [],
        keywords: ['-p MyS3cr3t99!', 'true', 'MyS3cr3t99!', 'safe-kw'],
      },
    });
    assert.equal(JSON.stringify(redactedRec).includes(creds.sk), false);
    assert.equal(JSON.stringify(redactedRec).includes('MyS3cr3t99!'), false);
    assert.equal(redactedRec.hosts[1], 'normal-host');
    assert.match(redactedRec.hosts[0], /\[已脱敏:/);
    assert.equal(redactedRec.triggers.keywords[0], '-p [已脱敏:口令]');
    assert.equal(redactedRec.triggers.keywords[2], '[已脱敏:口令]');
    assert.equal(redactedRec.triggers.keywords[3], 'safe-kw');

    // M1: tools presentCall 与 redactObjectForOutput 对 -p MyS3cr3t99!、body:'password='+keywords 及 hosts 零明文泄露
    const defs = createMemoryToolDefinitions({});
    const saveTool = defs.find((d) => d.name === 'memory_save');
    const updateTool = defs.find((d) => d.name === 'memory_update');

    const saveCard = saveTool.presentCall({
      title: 'db',
      body: 'password=',
      hosts: [creds.sk],
      triggers: { keywords: ['-p MyS3cr3t99!', 'MyS3cr3t99!'] },
    });
    assert.equal(JSON.stringify(saveCard).includes('MyS3cr3t99!'), false);
    assert.equal(JSON.stringify(saveCard).includes(creds.sk), false);
    assert.equal(saveCard.rawInput.triggers.keywords[0], '-p [已脱敏:口令]');
    assert.equal(saveCard.rawInput.triggers.keywords[1], '[已脱敏:口令]');

    const updateCard = updateTool.presentCall({
      id: 1,
      body: 'password=',
      patch: {
        triggers: { keywords: ['-p MyS3cr3t99!', 'MyS3cr3t99!'] },
      },
    });
    assert.equal(JSON.stringify(updateCard).includes('MyS3cr3t99!'), false);

    const directObjRedacted = redactObjectForOutput({
      title: 'db',
      body: 'password=',
      triggers: {
        error_categories: ['module_not_found'],
        paths: ['src/**'],
        keywords: ['-p MyS3cr3t99!', 'true', 'MyS3cr3t99!'],
      },
    });
    assert.equal(JSON.stringify(directObjRedacted).includes('MyS3cr3t99!'), false);
    assert.equal(directObjRedacted.triggers.keywords[0], '-p [已脱敏:口令]');
    assert.equal(directObjRedacted.triggers.keywords[2], '[已脱敏:口令]');

    // Minor #4: validateUpdateInput 合并 { ...raw, ...raw.patch } 并双扫 raw 与 raw.patch
    const mergedUpdate = validateUpdateInput({
      id: 1,
      pinned: true,
      body: 'Top body kept',
      patch: { title: 'Patch Title Wins' },
    });
    assert.equal(mergedUpdate.patch.pinned, true);
    assert.equal(mergedUpdate.patch.body, 'Top body kept');
    assert.equal(mergedUpdate.patch.title, 'Patch Title Wins');

    assert.throws(
      () => validateUpdateInput({ id: 1, body: creds.sk, patch: { title: 'Safe' } }),
      (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED,
    );
    assert.throws(
      () => validateUpdateInput({ id: 1, body: 'password=', patch: { triggers: { keywords: ['MyS3cr3t99!'] } } }),
      (err) => err.code === MEMORY_ERROR_CODES.SECRET_DETECTED,
    );
  });

  it('M2: blocks all 5 memory_* tools with MEMORY_ERROR_CODES.DISABLED when settings.memory.enabled === false while keeping RPC management active', async () => {
    await withTempDir('tiangong-m2-reg-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      const mockCtx = createMockHostRuntimeContext({ withEffect: true, workspaceRoot: wsRoot });
      applyHostPlugin(mockCtx, { dshHome, defaultWorkspaceRoot: wsRoot });

      const saveTool = mockCtx.tools.get('memory_save');
      const updateTool = mockCtx.tools.get('memory_update');
      const forgetTool = mockCtx.tools.get('memory_forget');
      const getTool = mockCtx.tools.get('memory_get');
      const searchTool = mockCtx.tools.get('memory_search');

      const seeded = await saveTool.execute({
        scope: 'project',
        memoryType: 'lesson',
        title: 'M2 Seeded Memory',
        body: 'Seeded before disabling.',
      });
      const seededKey = seeded.item.key;
      const projDir = resolveProjectMemoryDir(wsRoot, { create: false });
      const snapBeforeDisable = snapshotTree(projDir);

      // 关闭总开关 settings.memory.enabled = false
      const setRoute = mockCtx.routes.get('/api/tiangong-dsh/settings');
      const memRoute = mockCtx.routes.get('/api/tiangong-dsh/memory');
      const updSetRes = await setRoute.fetch(
        makeMockFetchRequest({
          body: makeRpcBody(`tiangong-dsh${RPC_CHANNELS.settings}`, SETTINGS_RPC_METHODS.update, {
            memory: { enabled: false },
          }),
        }),
      );
      assert.equal((await updSetRes.json()).result.value.settings.memory.enabled, false);

      // 5 个工具均必须抛 tiangong/memory-disabled 且零写盘
      await assert.rejects(
        () => saveTool.execute({ memoryType: 'lesson', title: 'Blocked', body: 'Blocked' }),
        (err) => err.code === MEMORY_ERROR_CODES.DISABLED,
      );
      await assert.rejects(
        () => updateTool.execute({ key: seededKey, title: 'Blocked Update' }),
        (err) => err.code === MEMORY_ERROR_CODES.DISABLED,
      );
      await assert.rejects(
        () => forgetTool.execute({ key: seededKey }),
        (err) => err.code === MEMORY_ERROR_CODES.DISABLED,
      );
      await assert.rejects(
        () => getTool.execute({ key: seededKey }),
        (err) => err.code === MEMORY_ERROR_CODES.DISABLED,
      );
      await assert.rejects(
        () => searchTool.execute({ query: 'Seeded' }),
        (err) => err.code === MEMORY_ERROR_CODES.DISABLED,
      );

      assert.deepEqual(snapshotTree(projDir), snapBeforeDisable, 'disabled tools must perform zero disk writes');

      // 管理 RPC 在 disabled 下仍可列表管理既有条目
      const listRpcRes = await memRoute.fetch(
        makeMockFetchRequest({
          body: makeRpcBody(`tiangong-dsh${RPC_CHANNELS.memory}`, MEMORY_RPC_METHODS.list, {}),
        }),
      );
      const listJson = (await listRpcRes.json()).result;
      assert.equal(listJson.ok, true);
      assert.equal(listJson.value.items.length, 1);

      await mockCtx.dispose();
    });
  });

  it('Minor #1, #2, #3: prevents cold-start reminder race, blocks legacy hardlinks (nlink > 1), and redacts trigger.value before 60-char clip', async () => {
    await withTempDir('tiangong-minors-reg-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      const legacyHome = join(dir, 'legacy-tiangong');
      mkdirSync(wsRoot, { recursive: true });

      // Minor #2: legacy-source 必须拦截 nlink > 1 硬链接而保留正常 nlink === 1 文件
      const legacyGlobalDir = join(legacyHome, 'memory', 'global');
      writeLegacyMarkdown(legacyGlobalDir, '1-legit.md', {
        id: 1,
        title: 'Legit Legacy File',
        body: 'Normal legacy file.',
      });
      const externalTarget = join(dir, 'external-source.md');
      writeFileSync(
        externalTarget,
        [
          '---',
          'id: 2',
          'name: "Hardlink Legacy File"',
          'type: lesson',
          'scope: global',
          '---',
          '',
          'Should be blocked because nlink > 1.',
        ].join('\n'),
        'utf8',
      );
      const hardlinkDest = join(legacyGlobalDir, '2-hardlink.md');
      linkSync(externalTarget, hardlinkDest);
      assert.ok(lstatSync(hardlinkDest).nlink > 1);

      const legacyRead = readLegacyMemories({ legacyPath: legacyHome, workspaceRoot: wsRoot });
      assert.equal(legacyRead.length, 1);
      assert.equal(legacyRead[0].fileName, '1-legit.md');

      // Minor #3: buildReminderMessage 对 trigger.value 在 60 字截断前完成 Bidi 脱敏与短口令脱敏
      const longBidiTrig = `${'x'.repeat(20)}prefix\u202Esk-\u202Eproj-9a8b7c6d5e4f3g2h1j0k1l2m3n`;
      const reminderMsg = buildReminderMessage([
        {
          entry: {
            id: 1,
            key: 'project:1-r.md',
            scope: 'project',
            source: 'project',
            memoryType: 'lesson',
            title: 'Trigger Redaction',
            body: 'Body',
          },
          trigger: { kind: 'keyword', value: longBidiTrig },
        },
        {
          entry: {
            id: 2,
            key: 'project:2-r.md',
            scope: 'project',
            source: 'project',
            memoryType: 'lesson',
            title: 'Short CLI Password',
            body: 'Body',
          },
          trigger: { kind: 'keyword', value: '-p MyS3cr3t99!' },
        },
      ]);
      const reminderText = reminderMsg.content[0].text;
      assert.equal(reminderText.includes('sk-proj'), false);
      assert.equal(reminderText.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
      assert.equal(reminderText.includes('MyS3cr3t99!'), false);

      // Minor #1: 冷启动 storageDomain.open 慢于钩子触发时，await listActiveForDelivery 后复核 settings，禁掉时不注入且不记命中
      const baseDomain = createMockStorageDomainService();
      let openFinished = false;
      const projMem = createRootMemory(resolveProjectMemoryDir(wsRoot, { create: true }), 'project', {
        id: 1,
        title: 'Cold Start Memory',
        body: 'Do not inject when remindersEnabled=false on disk.',
      });
      const wsMetaKey = resolveMemoryMetaKey(projMem.key, wsRoot);
      const slowCtx = createMockHostRuntimeContext({
        workspaceRoot: wsRoot,
        services: {
          storageDomain: {
            async open(spec) {
              await new Promise((r) => setTimeout(r, 30));
              const d = await baseDomain.service.open(spec);
              await d.global.set({
                ...createDefaultSettings(),
                memory: {
                  ...createDefaultSettings().memory,
                  enabled: true,
                  remindersEnabled: false,
                },
              });
              await d.table(STORAGE_TABLES.memoryMeta).put(wsMetaKey, {
                key: wsMetaKey,
                pinned: false,
                disabled: false,
                triggers: {
                  errorCategories: ['module_not_found'],
                  paths: [],
                  keywords: ['cold-start-trigger'],
                },
                hitCount: 0,
                lastHitMs: 0,
                updatedMs: Date.now(),
              });
              openFinished = true;
              return d;
            },
          },
        },
      });
      const slowStore = createTiangongStoreController(slowCtx, { dshHome });
      const slowService = createMemoryService({ store: slowStore, dshHome, defaultWorkspaceRoot: wsRoot });
      const disposeColdReminders = installMemoryReminders(slowCtx, {
        store: slowStore,
        memoryService: slowService,
        defaultWorkspaceRoot: wsRoot,
      });

      assert.equal(openFinished, false);
      const coldPostRes = await slowCtx.emitHook(
        'tools/post-execute',
        { sessionId: 'cold-s1', arguments: {} },
        { isError: true, text: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module' },
        () => ({ ok: false }),
      );
      assert.equal(openFinished, true);
      assert.deepEqual(coldPostRes, { ok: false });

      const coldPreRes = await slowCtx.emitHook(
        'agent/pre-step',
        { sessionId: 'cold-s1' },
        () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: 'please check cold-start-trigger' }],
        }),
      );
      assert.equal(coldPreRes.messages.length, 1);
      assert.equal(slowStore.getMemoryMeta(wsMetaKey)?.hitCount ?? 0, 0);

      disposeColdReminders();
      await slowStore.dispose();
    });
  });
});
