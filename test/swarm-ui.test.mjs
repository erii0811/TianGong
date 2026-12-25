import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { createGatewayCatalogStore, readGateway } from '../src/core/gateway-models.mjs';
import { loadSettings, loadStoredSettings, saveSettings } from '../src/core/settings.mjs';
import { auditFrontendFiles } from '../src/core/ui-static-audit.mjs';
import { createDragonPanelRpc } from '../src/sidecar/dragon-panel-rpc.mjs';

const ui = new URL('../src/ui/', import.meta.url);
const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL('app.ts', ui))],
  bundle: true, write: false, format: 'iife', globalName: 'panel',
}).outputFiles[0].text;
// 从面板模板提取交互与状态控件，角色行及所有模型选项由实际渲染函数创建。
const html = readFileSync(new URL('index.html', ui), 'utf8');
const templateAst = [...html.matchAll(/<(form|div|span|button|p|input|select|textarea)\b[^>]*\bid="([^"]+)"/g)]
  .map(([, tag, id]) => ({ tag, attrs: { id } }));
const minimalTemplateAst = [...html.matchAll(/<(form|div|button|p|input|select|textarea)\b[^>]*\bid="([^"]+)"/g)]
  .map(([, tag, id]) => ({ tag, attrs: { id } }));

class Element extends EventTarget {
  children = [];
  style = {};
  value = '';
  _text = '';
  parentNode = null;
  _root = null;
  activeElement = null;
  get textContent() {
    if (this.children.length > 0) {
      return this.children.map(child => child.textContent || '').join(' ');
    }
    return this._text;
  }
  set textContent(v) {
    this.children = [];
    this._text = v === undefined || v === null ? '' : String(v);
  }
  setAttribute(key, value) { this[key] = value; }
  removeAttribute(key) { delete this[key]; }
  _linkChild(node) {
    if (!node || typeof node !== 'object') return;
    node.parentNode = this;
    const root = this._root || this;
    const assignRoot = (el) => {
      el._root = root;
      if (Array.isArray(el.children)) {
        for (const c of el.children) assignRoot(c);
      }
    };
    assignRoot(node);
  }
  appendChild(node) {
    this._linkChild(node);
    this.children.push(node);
  }
  append(...nodes) {
    for (const node of nodes) {
      this._linkChild(node);
      this.children.push(node);
    }
  }
  replaceChildren() { this.children = []; this._text = ''; this.value = ''; }
  querySelectorAll() { return []; }
  contains(target) {
    if (target === this) return true;
    for (const child of this.children) {
      if (typeof child.contains === 'function' && child.contains(target)) return true;
    }
    return false;
  }
  focus() {
    const root = this._root || this;
    root.activeElement = this;
  }
  getElementById(id) {
    if (this.id === id) return this;
    for (const child of this.children) {
      const found = child.getElementById(id);
      if (found) return found;
    }
  }
  change(value) {
    assert.ok(!this.disabled && this.children.some(option => option.value === value), `cannot change ${this.id} to ${JSON.stringify(value)}; options=${JSON.stringify(this.children.map(o => o.value))}`);
    this.value = value;
    this.dispatchEvent(new Event('change'));
  }
}

const catalog = [
  { id: 'gemini-4-neon', label: 'Neon', efforts: ['high', 'xhigh'] },
  { id: 'gemini-helium', label: 'Helium', efforts: ['low', 'xhigh'] },
  { id: 'gemini-4-hydrogen', label: 'Hydrogen', efforts: ['low', 'xhigh'] },
  { id: 'gemini-4-carbon', label: 'Carbon', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-test-lite', label: 'Lite', efforts: [] },
];
const values = select => select.children.map(option => option.value);
const labels = select => select.children.map(option => option.textContent);

function writeJson(filePath, obj) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDesktopFetch(ids) {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    async text() {
      return JSON.stringify({ list: ids });
    },
  });
}

function makeFailingDesktopFetch() {
  return async () => {
    throw new Error('desktop loopback unavailable');
  };
}

async function mount(t, modelCatalog, routing = {}) {
  const storage = { dataDir: join(process.env.PLUGIN_DATA, t.name) };
  saveSettings({ modules: {
    quotaGuard: { modelRouting: routing },
    catRideDragon: { defaultModel: 'codex-local', defaultReasoningEffort: 'medium' },
  } }, storage);
  const context = {
    document: { createElement: () => new Element(), createElementNS: () => new Element() },
    setTimeout, clearTimeout,
  };
  runInNewContext(bundle, context);
  const shadowRoot = new Element();
  const get = id => shadowRoot.getElementById(id);
  const rpc = createDragonPanelRpc({
    ...storage,
    getCatalog: () => modelCatalog,
    gatewayOptions: { home: join(storage.dataDir, 'isolated-home'), env: {}, platform: 'linux', adminSettingsPath: '' },
  });
  const pending = [];
  async function settle() {
    await Promise.all(pending.splice(0));
    await setImmediate();
  }
  let submitted;
  let updated;
  const unmount = context.panel.mountDragonRiderPanel({ shadowRoot }, {
    templateAst,
    onEvent(name, fn) { if (name === 'settings_updated') updated = fn; },
    callHost(method, params) {
      const request = structuredClone(params);
      if (method === 'panel.saveSettings') submitted = request.settings;
      const response = rpc.dispatch(method, request);
      pending.push(response);
      return response;
    },
  });
  t.after(unmount);
  await settle();
  assert.equal(get('dr-swarm-routing').hidden, false);
  return {
    get,
    model: key => get('dr-route-model-' + key),
    effort: key => get('dr-route-effort-' + key),
    saved: () => loadSettings(storage).modules.quotaGuard.modelRouting,
    update: () => updated({ settings: loadSettings(storage) }),
    async refresh(nextCatalog) {
      modelCatalog = nextCatalog;
      get('dr-btn-refresh').dispatchEvent(new Event('click'));
      await settle();
    },
    async submit() {
      submitted = undefined;
      get('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
      await settle();
      assert.equal(get('dr-toast')['data-tone'], 'ok', get('dr-toast').textContent);
      return submitted.modules;
    },
  };
}

async function mountGatewayHarness(t, {
  nameSuffix = '',
  nativeCatalog = catalog,
  initialSettings = null,
  gatewayOptionsFactory,
  runningConfigVersion = '',
  interceptCall = null,
  ast = templateAst,
} = {}) {
  const safeName = `${t.name}${nameSuffix}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  const baseDir = join(process.env.PLUGIN_DATA, safeName);
  const dataDir = join(baseDir, 'data');
  const homeDir = join(baseDir, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const catalogStore = createGatewayCatalogStore();
  const resolveGwOpts = () => gatewayOptionsFactory({ baseDir, dataDir, homeDir });

  if (initialSettings) {
    saveSettings(initialSettings, { dataDir, gatewayOptions: resolveGwOpts() });
  }

  const rpc = createDragonPanelRpc({
    dataDir,
    getCatalog: () => nativeCatalog,
    gatewayOptions: resolveGwOpts,
    catalogStore,
    runningConfigVersion,
  });

  const context = {
    document: { createElement: () => new Element(), createElementNS: () => new Element() },
    setTimeout, clearTimeout,
  };
  runInNewContext(bundle, context);
  const shadowRoot = new Element();
  const get = id => shadowRoot.getElementById(id);

  const pending = [];
  const calls = [];
  let updated;
  const unmount = context.panel.mountDragonRiderPanel({ shadowRoot }, {
    templateAst: ast,
    onEvent(name, fn) { if (name === 'settings_updated') updated = fn; },
    callHost(method, params) {
      const request = params === undefined ? {} : structuredClone(params);
      calls.push({ method, params: request });
      const invoke = () => Promise.resolve().then(() => rpc.dispatch(method, request));
      const intercepted = interceptCall ? interceptCall(method, request, invoke) : null;
      if (intercepted && intercepted.held === true) {
        return intercepted.promise;
      }
      const response = intercepted || invoke();
      pending.push(response.catch(() => {}));
      return response;
    },
  });
  t.after(unmount);

  async function settle() {
    for (let i = 0; i < 16; i += 1) {
      const batch = pending.splice(0);
      if (batch.length > 0) await Promise.all(batch);
      await setImmediate();
      if (pending.length === 0) break;
    }
  }

  await settle();
  return {
    baseDir,
    dataDir,
    homeDir,
    rpc,
    catalogStore,
    shadowRoot,
    calls,
    get,
    settle,
    model: key => get('dr-route-model-' + key),
    effort: key => get('dr-route-effort-' + key),
    note: key => get('dr-route-note-' + key),
    stored: () => loadStoredSettings({ dataDir }),
    projected: () => loadSettings({ dataDir, gatewayOptions: resolveGwOpts() }),
    pushSettingsUpdate: payload => updated?.(payload),
    async clickRefreshState() {
      get('dr-btn-refresh').dispatchEvent(new Event('click'));
      await settle();
    },
    async clickRefreshCatalog() {
      get('dr-btn-refresh-catalog').dispatchEvent(new Event('click'));
      await settle();
    },
    async clickReload() {
      get('dr-btn-routing-reload').dispatchEvent(new Event('click'));
      await settle();
    },
    async submitForm() {
      get('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
      await settle();
    },
  };
}

test('面板按七个角色联动宿主强度并独立保存初审、终审及子代理模型', async t => {
  const p = await mount(t, catalog, { workflowModel: 'gemini-4-neon-high' });
  assert.equal(p.get('dr-route-roles').children.length, 7);
  for (const [key, value] of Object.entries(p.saved().roles)) {
    assert.deepEqual(values(p.model(key)), catalog.map(m => m.id));
    assert.equal(p.model(key).value + '-' + p.effort(key).value, value);
  }
  assert.equal(p.model('lightReviewer').value, 'gemini-helium');
  assert.equal(p.model('codeReviewer').value, 'gemini-4-neon');
  p.model('lightReviewer').change('gemini-4-carbon');
  assert.deepEqual(values(p.effort('lightReviewer')), ['low', 'medium', 'high']);
  assert.equal(p.effort('lightReviewer').value, 'high');
  p.effort('lightReviewer').change('medium');
  p.effort('codeReviewer').change('high');
  p.model('researchSubagentModel').change('gemini-test-lite');
  assert.equal(p.effort('researchSubagentModel').disabled, true);
  const modules = await p.submit();
  assert.deepEqual(modules.quotaGuard.modelRouting, {
    roles: { lightReviewer: 'gemini-4-carbon-medium', codeReviewer: 'gemini-4-neon-high' },
    researchSubagentModel: 'gemini-test-lite',
  });
  assert.equal(modules.catRideDragon.defaultModel, 'codex-local');
  assert.equal(modules.catRideDragon.defaultReasoningEffort, 'medium');
  p.update();
  assert.equal(p.effort('lightReviewer').value, 'medium');
  assert.equal(p.model('researchSubagentModel').value, 'gemini-test-lite');
  assert.equal(p.saved().workflowModel, 'gemini-4-neon-high');
  assert.equal((await p.submit()).quotaGuard, undefined);
});

test('缺少型号或强度时保留原值，切换至合法配置后移除提示', async t => {
  const p = await mount(t, catalog, { roles: { fixer: 'gemini-future-high' } });
  assert.equal(p.get('dr-routing-empty').hidden, true);
  assert.equal(p.model('fixer').value, '');
  assert.match(p.get('dr-route-note-fixer').textContent, /gemini-future-high 当前不可用/);
  assert.equal(p.effort('researchSubagentModel').disabled, true);
  assert.match(p.get('dr-route-note-researchSubagentModel').textContent, /gemini-helium-high/);
  p.effort('monitor').value = 'medium';
  assert.equal((await p.submit()).quotaGuard, undefined);
  assert.equal(p.saved().roles.fixer, 'gemini-future-high');
  assert.equal(p.saved().researchSubagentModel, 'gemini-helium-high');
  p.model('fixer').change('gemini-4-neon');
  assert.equal(p.get('dr-route-note-fixer').hidden, true);
  assert.deepEqual((await p.submit()).quotaGuard.modelRouting, { roles: { fixer: 'gemini-4-neon-high' } });
});

test('空目录禁用模型选择，仍可修改全部开关和只读类型', async t => {
  const p = await mount(t, []);
  const before = p.saved();
  assert.equal(p.get('dr-routing-empty').hidden, false);
  for (const key of [...Object.keys(before.roles), 'researchSubagentModel']) {
    assert.equal(p.model(key).disabled, true);
    assert.equal(p.effort(key).disabled, true);
  }
  const patch = { readOnlySubagentTypes: ['research', 'browser'] };
  for (const [key, value] of Object.entries(before)) {
    if (typeof value !== 'boolean') continue;
    const checkbox = p.get('dr-opt-' + key);
    assert.equal(checkbox.checked, value);
    checkbox.checked = patch[key] = !value;
  }
  p.get('dr-opt-readOnlySubagentTypes').value = ' research，browser, research ';
  assert.deepEqual((await p.submit()).quotaGuard.modelRouting, patch);
  assert.deepEqual(p.saved(), { ...before, ...patch });
  await p.refresh(catalog);
  assert.equal(p.get('dr-routing-empty').hidden, true);
  assert.equal(p.model('l1Core').disabled, false);
  assert.equal(p.model('l1Core').value, 'gemini-4-neon');
});

test('网关四态区分、restartRecommended 提示与 unconfirmed 保留原偏好不覆盖', async t => {
  let hostVersion = '2.35.0';
  let execMagpie = async () => { throw new Error('magpie not installed'); };
  let fetchImpl = makeFailingDesktopFetch();

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-4states',
    initialSettings: {
      modules: {
        quotaGuard: {
          modelRouting: { roles: { lightReviewer: 'gemini-4-carbon-medium' } },
        },
      },
    },
    gatewayOptionsFactory: ({ homeDir }) => ({
      home: homeDir,
      env: {},
      platform: 'linux',
      adminSettingsPath: '',
      hostVersion,
      execMagpie: (...args) => execMagpie(...args),
      fetchImpl: (...args) => fetchImpl(...args),
    }),
    runningConfigVersion: '0123456789abcdef',
  });

  // 1) 原生模式（disabled）+ restartRecommended（与启动时 configVersion 不同）
  assert.equal(h.get('dr-gateway-provider-label').textContent, '原生模式');
  assert.equal(h.get('dr-gateway-status')['data-source-status'], 'disabled');
  assert.equal(h.get('dr-gateway-tiers').hidden, true);
  assert.equal(h.get('dr-gateway-diagnostic').hidden, true);
  assert.equal(h.get('dr-gateway-restart').hidden, false);
  assert.match(h.get('dr-gateway-restart').textContent, /重启/);
  assert.equal(h.model('lightReviewer').value, 'gemini-4-carbon');
  assert.equal(h.effort('lightReviewer').value, 'medium');

  // 2) 普通自定义网关（gateway_enabled，不冒充 Magpie）
  const modernCfg = join(h.homeDir, '.gemini', 'config', 'config.json');
  writeJson(modernCfg, {
    gateway: { enabled: true, url: 'http://127.0.0.1:8045' },
    models: {
      defaultModelId: 'cloud/pro:high',
      tiers: { pro: ['cloud/pro:high'] },
    },
  });
  await h.clickRefreshState();
  assert.equal(h.get('dr-gateway-provider-label').textContent, '网关已开启');
  assert.doesNotMatch(h.get('dr-gateway-provider-label').textContent, /Magpie/i);
  assert.doesNotMatch(h.get('dr-gateway-meta').textContent, /Magpie/i);
  assert.equal(h.get('dr-gateway-status')['data-provider-status'], 'gateway_enabled');
  assert.equal(h.get('dr-gateway-tiers').hidden, false);
  assert.equal(h.get('dr-gateway-restart').hidden, false);

  // 3) 刷新目录探测成功 -> 已确认使用 Magpie（magpie_confirmed）
  execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return 'cloud/pro  Cloud Pro  high/xhigh/max\n';
  };
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-gateway-provider-label').textContent, '已确认使用 Magpie');
  assert.equal(h.get('dr-gateway-status')['data-provider-status'], 'magpie_confirmed');
  assert.match(h.get('dr-gateway-meta').textContent, /Magpie 可选 1 项/);

  // 4) 配置来源无法确认（dual_file_conflict）：显示脱敏 diagnostic、保持原生模式且保留用户原偏好
  hostVersion = '';
  const legacyCfg = join(h.homeDir, '.antigravity', 'settings.json');
  writeJson(legacyCfg, {
    gateway: { enabled: false },
  });
  await h.clickRefreshState();
  assert.equal(h.get('dr-gateway-provider-label').textContent, '配置来源无法确认');
  assert.equal(h.get('dr-gateway-status')['data-source-status'], 'unconfirmed');
  assert.equal(h.get('dr-gateway-diagnostic').hidden, false);
  assert.match(h.get('dr-gateway-diagnostic').textContent, /冲突字段/);
  assert.match(h.get('dr-gateway-diagnostic').textContent, /保留原用户偏好/);
  // 原生偏好未被覆盖，且未自动生成网关绑定
  assert.equal(h.model('lightReviewer').value, 'gemini-4-carbon');
  assert.equal(h.effort('lightReviewer').value, 'medium');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.l1Core, '');
});

test('桌面三态区分：桌面读取成功缺项标「桌面未列出」vs 桌面读取失败标「桌面目录未知」', async t => {
  let fetchImpl = makeDesktopFetch(['cloud/pro:high']);
  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return [
      'cloud/pro   Cloud Pro   high/max',
      'cloud/fast  Cloud Fast  low/high',
    ].join('\n');
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-desktop-3state',
    initialSettings: {
      modules: {
        quotaGuard: {
          gatewayRouting: {
            roles: {
              l1Core: 'cloud/pro:high',
              l2Worker: 'cloud/fast:high',
            },
            researchSubagentModel: 'cloud/fast:low',
            workflowModel: '',
          },
        },
      },
    },
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: true, url: 'http://127.0.0.1:8045' },
        models: {
          listSource: 'http://127.0.0.1:8045/v1/models?format=antigravity',
          tiers: {
            pro: ['cloud/pro:high'],
            flash: ['cloud/fast:high'],
          },
        },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: (...args) => fetchImpl(...args),
      };
    },
  });

  // Case A: desktopStatus === 'known'，仅缺项标「桌面未列出」
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-gateway-status')['data-desktop-status'], 'known');
  assert.match(h.get('dr-gateway-desktop-label').textContent, /桌面目录已读取/);
  assert.match(h.note('l1Core').textContent, /已绑定 pro/);
  assert.match(h.note('l1Core').textContent, /桌面已列出/);
  assert.doesNotMatch(h.note('l1Core').textContent, /桌面未列出/);
  assert.match(h.note('l2Worker').textContent, /已绑定 flash/);
  assert.match(h.note('l2Worker').textContent, /桌面未列出/);
  assert.match(h.note('researchSubagentModel').textContent, /暂停派工/);
  assert.match(h.note('researchSubagentModel').textContent, /桌面未列出/);
  assert.match(h.get('dr-gateway-tiers').textContent, /桌面未列出/);

  // Case B: desktopStatus === 'unknown'（桌面读取失败），必须标「桌面目录未知」，绝不误标「桌面未列出」
  fetchImpl = makeFailingDesktopFetch();
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-gateway-status')['data-desktop-status'], 'unknown');
  assert.equal(h.get('dr-gateway-desktop-label').textContent, '桌面目录未知');
  for (const key of ['l1Core', 'l2Worker', 'researchSubagentModel']) {
    assert.match(h.note(key).textContent, /桌面目录未知/);
    assert.doesNotMatch(h.note(key).textContent, /桌面未列出/);
    for (const label of labels(h.effort(key))) {
      assert.doesNotMatch(label, /桌面未列出/);
      assert.doesNotMatch(label, /桌面目录未知/);
      assert.doesNotMatch(label, /暂停派工/);
    }
  }
  assert.doesNotMatch(h.get('dr-gateway-tiers').textContent, /桌面未列出/);
  assert.match(h.get('dr-gateway-tiers').textContent, /桌面目录未知/);
});

test('目录刷新失败保留同配置过期结果（已过期），初次不可用仅展示已知项并保留历史选择', async t => {
  let failMagpie = true;
  const execMagpie = async (args) => {
    if (failMagpie) throw new Error('magpie cli offline');
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return [
      'cloud/pro    Cloud Pro    high/max',
      'cloud/extra  Cloud Extra  low/xhigh',
    ].join('\n');
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-stale-and-init-fail',
    initialSettings: {
      modules: {
        quotaGuard: {
          gatewayRouting: {
            roles: {
              l1Core: 'cloud/historical:xhigh',
              l2Worker: '',
            },
            researchSubagentModel: '',
            workflowModel: '',
          },
        },
      },
    },
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: true, url: 'http://127.0.0.1:8045' },
        models: {
          tiers: { pro: ['cloud/pro:high'] },
        },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeFailingDesktopFetch(),
      };
    },
  });

  // 初次刷新失败：stale=false, failed=true -> 仅展示已知配置项、保留历史选择、绝不生成默认绑定
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-gateway-stale-pill').hidden, true);
  assert.equal(h.get('dr-gateway-catalog-alert').hidden, false);
  assert.match(h.get('dr-gateway-catalog-alert').textContent, /仅展示配置中已知模型项/);
  assert.equal(h.model('l1Core').value, 'cloud/historical');
  assert.equal(h.effort('l1Core').value, 'xhigh');
  assert.match(h.note('l1Core').textContent, /目录未列出/);
  assert.match(h.note('l1Core').textContent, /暂停派工/);
  assert.equal(h.model('l2Worker').value, '');
  assert.match(h.note('l2Worker').textContent, /暂停派工/);

  // 随后刷新成功：获得完整 Magpie 目录
  failMagpie = false;
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-gateway-provider-label').textContent, '已确认使用 Magpie');
  assert.equal(h.get('dr-gateway-stale-pill').hidden, true);
  assert.equal(h.get('dr-gateway-catalog-alert').hidden, true);
  assert.ok(values(h.model('l2Worker')).includes('cloud/extra'));

  // 同配置下再次刷新失败：stale=true, failed=true -> 保留上次成功目录并标明「已过期」
  failMagpie = true;
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-gateway-stale-pill').hidden, false);
  assert.equal(h.get('dr-gateway-catalog-alert').hidden, false);
  assert.match(h.get('dr-gateway-catalog-alert').textContent, /已过期/);
  assert.ok(values(h.model('l2Worker')).includes('cloud/extra'));
  assert.equal(h.model('l1Core').value, 'cloud/historical');
});

test('无后缀 vs :none、大小写敏感、xhigh=Extra/max=Max、未绑定与多档冲突保存标「暂停派工」、保留 workflowModel 空串且关网关恢复原生', async t => {
  let gwEnabled = true;
  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return [
      'Cloud/Dup   SameName  high/xhigh/max',
      'cloud/dup   SameName  high',
      'cloud/fast  Fast      none/minimal/low/medium/high/xhigh/max',
      'cloud/bare  BareOnly  -',
    ].join('\n');
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-gw-full-matrix',
    initialSettings: {
      modules: {
        quotaGuard: {
          modelRouting: {
            roles: {
              l1Core: 'gemini-4-neon-xhigh',
              lightReviewer: 'gemini-4-carbon-medium',
            },
            researchSubagentModel: 'gemini-4-hydrogen-low',
            requireExplicitSwarmModel: true,
          },
          gatewayRouting: {
            roles: {},
            researchSubagentModel: '',
            workflowModel: '',
          },
        },
        catRideDragon: { defaultModel: 'codex-a' },
      },
    },
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
        models: {
          listSource: 'http://127.0.0.1:8045/v1/models?format=antigravity',
          tiers: {
            pro: ['Cloud/Dup:high'],
            flash: ['Cloud/Dup:high'],
            flashLite: ['cloud/fast'],
          },
        },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeDesktopFetch(['Cloud/Dup:high', 'cloud/fast', 'cloud/bare']),
      };
    },
  });

  await h.clickRefreshCatalog();

  // 不渲染 workflowModel 控件
  assert.equal(h.get('dr-route-model-workflowModel'), undefined);
  assert.equal(h.get('dr-route-effort-workflowModel'), undefined);

  // 同显示名但不同大小写 ID 严格区分，且显示名不参与身份比较
  assert.ok(values(h.model('l1Core')).includes('Cloud/Dup'));
  assert.ok(values(h.model('l1Core')).includes('cloud/dup'));
  const dupLabels = labels(h.model('l1Core'));
  assert.ok(dupLabels.some(l => l.includes('SameName') && l.includes('Cloud/Dup')));
  assert.ok(dupLabels.some(l => l.includes('SameName') && l.includes('cloud/dup')));

  // 1) 多档冲突（pro + flash 均绑定 Cloud/Dup:high）：可选可保存，推理强度选项保持精简文案，下方胶囊标 danger 冲突 + warn 暂停派工
  h.model('l1Core').change('Cloud/Dup');
  h.effort('l1Core').change('high');
  const l1EffortOpt = h.effort('l1Core').children.find(o => o.value === 'high');
  assert.equal(l1EffortOpt.textContent, 'High · 多档冲突');
  assert.doesNotMatch(l1EffortOpt.textContent, /暂停派工|桌面未列出/);
  const l1Pills = h.note('l1Core').children;
  const l1ConflictPill = l1Pills.find(el => /多档冲突/.test(el.textContent));
  const l1PausedPill = l1Pills.find(el => el.textContent === '暂停派工');
  assert.ok(l1ConflictPill, 'l1Core note must contain conflict pill');
  assert.equal(l1ConflictPill.className, 'dr-pill dr-pill-danger');
  assert.ok(l1PausedPill, 'l1Core note must contain paused pill');
  assert.equal(l1PausedPill.className, 'dr-pill dr-pill-warn');
  assert.match(h.note('l1Core').textContent, /暂停派工/);
  assert.match(h.note('l1Core').textContent, /pro/);
  assert.match(h.note('l1Core').textContent, /flash/);

  // 2) 大小写敏感：cloud/dup:high 与 Cloud/Dup:high 不是同一个模型（未绑定 -> 暂停派工）
  h.model('researchSubagentModel').change('cloud/dup');
  h.effort('researchSubagentModel').change('high');
  assert.match(h.note('researchSubagentModel').textContent, /暂停派工/);
  assert.match(h.note('researchSubagentModel').textContent, /未绑定档位/);

  // 3) 7 级强度显示：none=关闭、xhigh=Extra、max=Max，并严格区分无后缀 cloud/fast 与显式 cloud/fast:none
  h.model('monitor').change('cloud/fast');
  const fastEffortValues = values(h.effort('monitor'));
  const fastEffortLabels = labels(h.effort('monitor'));
  assert.deepEqual(fastEffortValues, ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(fastEffortLabels[0], '无后缀 · 已绑定 flash_lite');
  assert.equal(fastEffortLabels[1], '关闭 · 未绑定');
  assert.match(fastEffortLabels[2], /^Minimal/);
  assert.match(fastEffortLabels[3], /^Low/);
  assert.match(fastEffortLabels[4], /^Medium/);
  assert.match(fastEffortLabels[5], /^High/);
  assert.match(fastEffortLabels[6], /^Extra/);
  assert.match(fastEffortLabels[7], /^Max/);
  assert.equal(h.note('monitor')['aria-live'], 'polite');

  // monitor 选择无后缀 cloud/fast（已绑定 flash_lite，不暂停；目录未列出与选项文案一致）
  h.effort('monitor').change('');
  assert.match(h.note('monitor').textContent, /已绑定 flash_lite/);
  assert.match(h.note('monitor').textContent, /目录未列出/);
  assert.doesNotMatch(h.note('monitor').textContent, /暂停派工/);

  // lightReviewer 选择显式 cloud/fast:none（未绑定 -> 暂停派工）
  h.model('lightReviewer').change('cloud/fast');
  h.effort('lightReviewer').change('none');
  assert.match(h.note('lightReviewer').textContent, /暂停派工/);
  assert.match(h.note('lightReviewer').textContent, /cloud\/fast:none/);

  // codeReviewer 选择合法未绑定 cloud/fast:max（xhigh/max 合法保存并标暂停派工）
  h.model('codeReviewer').change('cloud/fast');
  h.effort('codeReviewer').change('max');
  assert.match(h.note('codeReviewer').textContent, /暂停派工/);

  // fixer 选择 cloud/fast:xhigh
  h.model('fixer').change('cloud/fast');
  h.effort('fixer').change('xhigh');

  // l2Worker 选择无后缀专属模型 cloud/bare（不附带 :none）
  h.model('l2Worker').change('cloud/bare');
  assert.equal(h.effort('l2Worker').disabled, true);
  assert.equal(h.effort('l2Worker').value, '');

  // 同时修改一个共享开关
  h.get('dr-opt-requireExplicitSwarmModel').checked = false;

  const callsBeforeSave = h.calls.length;
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok', h.get('dr-toast').textContent);

  const saveCall = h.calls.slice(callsBeforeSave).find(c => c.method === 'panel.saveSettings');
  assert.ok(saveCall, 'must invoke panel.saveSettings');
  assert.equal(saveCall.params.expectedMode, 'gateway');
  assert.match(saveCall.params.expectedConfigVersion, /^[a-f0-9]{16}$/);
  assert.deepEqual(saveCall.params.settings.modules.quotaGuard.gatewayRouting, {
    roles: {
      l1Core: 'Cloud/Dup:high',
      l2Worker: 'cloud/bare',
      lightReviewer: 'cloud/fast:none',
      codeReviewer: 'cloud/fast:max',
      fixer: 'cloud/fast:xhigh',
      monitor: 'cloud/fast',
    },
    researchSubagentModel: 'cloud/dup:high',
    workflowModel: '',
  });
  // 网关态下 modelRouting 只允许提交共享开关，绝不写回角色/派生档位/gateway 标志
  assert.deepEqual(saveCall.params.settings.modules.quotaGuard.modelRouting, {
    requireExplicitSwarmModel: false,
  });

  // 核对落盘结果：原生路由完整未受污染，gatewayRouting 严格保留大小写/无后缀/:none/空 workflowModel
  const disk = h.stored();
  assert.equal(disk.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-neon-xhigh');
  assert.equal(disk.modules.quotaGuard.modelRouting.roles.lightReviewer, 'gemini-4-carbon-medium');
  assert.equal(disk.modules.quotaGuard.modelRouting.researchSubagentModel, 'gemini-4-hydrogen-low');
  assert.equal(disk.modules.quotaGuard.modelRouting.requireExplicitSwarmModel, false);
  assert.equal(disk.modules.quotaGuard.gatewayRouting.workflowModel, '');
  assert.equal(disk.modules.quotaGuard.gatewayRouting.roles.monitor, 'cloud/fast');
  assert.equal(disk.modules.quotaGuard.gatewayRouting.roles.lightReviewer, 'cloud/fast:none');
  assert.equal(disk.modules.quotaGuard.gatewayRouting.roles.l2Worker, 'cloud/bare');
  assert.equal(disk.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Dup:high');

  // 再次保存非路由字段，确认 workflowModel 仍保持显式空串
  h.get('dr-opt-model').value = 'codex-b';
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.workflowModel, '');
  assert.equal(h.stored().modules.catRideDragon.defaultModel, 'codex-b');

  // 关闭网关切回原生模式 -> 完整恢复原生模型选择视图且无任何网关派生档位写回
  gwEnabled = false;
  await h.clickRefreshState();
  assert.equal(h.get('dr-gateway-provider-label').textContent, '原生模式');
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'native');
  assert.equal(h.model('l1Core').value, 'gemini-4-neon');
  assert.equal(h.effort('l1Core').value, 'xhigh');
  assert.equal(h.model('lightReviewer').value, 'gemini-4-carbon');
  assert.equal(h.effort('lightReviewer').value, 'medium');
  assert.equal(h.model('researchSubagentModel').value, 'gemini-4-hydrogen');
  assert.equal(h.get('dr-opt-requireExplicitSwarmModel').checked, false);
});

test('统一并发序号与返回顺序反转：旧成功与旧失败均不覆盖新状态与未保存草稿，跨模式刷新保护草稿', async t => {
  let gwEnabled = true;
  let magpieLabel = 'v1';
  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return magpieLabel === 'v1'
      ? 'cloud/old  OldModel  high/max\n'
      : 'cloud/new  NewModel  high/xhigh/max\ncloud/old  OldModel  high/max\n';
  };

  let interceptMode = null;
  let heldReq1 = null;
  let heldReqFail = null;

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-concurrency-race',
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
        models: { tiers: { pro: ['cloud/new:high'] } },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeDesktopFetch(['cloud/new:high']),
      };
    },
    interceptCall(method, _params, invoke) {
      if (interceptMode === 'hold-catalog-success' && method === 'panel.refreshModelCatalog') {
        interceptMode = null;
        const d = makeDeferred();
        heldReq1 = { deferred: d, invoke };
        return { held: true, promise: d.promise };
      }
      if (interceptMode === 'hold-getState-fail' && method === 'panel.getState') {
        interceptMode = null;
        const d = makeDeferred();
        heldReqFail = d;
        return { held: true, promise: d.promise };
      }
      return invoke();
    },
  });

  // 1) 发起慢请求 #1（旧目录 v1），确认 180ms 防闪烁加载仅在超时后显示且被新请求取代后立即清理
  interceptMode = 'hold-catalog-success';
  h.get('dr-btn-refresh-catalog').dispatchEvent(new Event('click'));
  await setImmediate();
  assert.ok(heldReq1, 'slow request #1 should be held');
  assert.equal(h.get('dr-routing-loading').hidden, true, '180ms 内不应闪烁显示加载态');
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.equal(h.get('dr-routing-loading').hidden, false, '超过 180ms 后应显示防闪烁加载态');

  // 请求 #2 返回最新目录（v2）并立即隐藏加载态
  magpieLabel = 'v2';
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-routing-loading').hidden, true);
  assert.equal(h.get('dr-gateway-provider-label').textContent, '已确认使用 Magpie');
  assert.ok(values(h.model('l1Core')).includes('cloud/new'));

  // 用户在 v2 上做出未保存草稿编辑
  h.model('l1Core').change('cloud/new');
  h.effort('l1Core').change('max');
  h.get('dr-opt-model').value = 'codex-unsaved-draft';

  // 旧请求 #1 此时延迟成功返回（旧数据 v1） -> 绝不能覆盖新目录 v2 或用户未保存草稿！
  const staleRes = await heldReq1.invoke();
  staleRes.gateway.models = [{ id: 'cloud/old', label: 'OldModel', efforts: ['high', 'max'] }];
  staleRes.gateway.providerStatus = 'gateway_enabled';
  staleRes.modelCatalog = staleRes.gateway.models;
  heldReq1.deferred.resolve(staleRes);
  await h.settle();

  assert.equal(h.get('dr-gateway-provider-label').textContent, '已确认使用 Magpie');
  assert.ok(values(h.model('l1Core')).includes('cloud/new'));
  assert.equal(h.model('l1Core').value, 'cloud/new');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-unsaved-draft');

  // 2) 发起慢请求 #3（panel.getState 将失败），分别覆盖 180ms 前与 180ms 后被 refreshModelCatalog 抢占：#dr-runs-loading 不得卡死
  interceptMode = 'hold-getState-fail';
  h.get('dr-btn-refresh').dispatchEvent(new Event('click'));
  await setImmediate();
  assert.ok(heldReqFail, 'slow failing getState #3 should be held');
  assert.equal(h.get('dr-runs-loading').hidden, true);

  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  // 同模式刷新后未保存草稿完整保留，且等待 >200ms 后 #dr-runs-loading 绝不延迟浮出卡死
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.equal(h.get('dr-runs-loading').hidden, true, '被抢占的 refreshStateAndRuns 不得在 180ms 后显示 loading');
  assert.equal(h.model('l1Core').value, 'cloud/new');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-unsaved-draft');

  // 旧请求 #3 延迟失败返回 -> 绝不覆盖成功 toast、不展示错误态、不清空草稿！
  heldReqFail.reject(new Error('stale getState network timeout'));
  await h.settle();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  assert.equal(h.get('dr-runs-error').hidden, true);
  assert.equal(h.get('dr-runs-loading').hidden, true);
  assert.equal(h.model('l1Core').value, 'cloud/new');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-unsaved-draft');

  // 2b) 慢 getState 已超过 180ms 显示 dr-runs-loading 后被 refreshModelCatalog 抢占 -> 立即隐藏 dr-runs-loading
  interceptMode = 'hold-getState-fail';
  h.get('dr-btn-refresh').dispatchEvent(new Event('click'));
  await setImmediate();
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.equal(h.get('dr-runs-loading').hidden, false);
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-runs-loading').hidden, true, 'refreshModelCatalog 抢占时应立即隐藏 dr-runs-loading');
  heldReqFail.reject(new Error('late fail after visible'));
  await h.settle();
  assert.equal(h.get('dr-runs-loading').hidden, true);
  assert.equal(h.get('dr-runs-error').hidden, true);

  // 2c) 反向抢占：慢 refreshModelCatalog（已显示 loading 且按钮禁用）被 refreshStateAndRuns 取代瞬间立即恢复按钮并隐藏 loading，且迟到失败不覆盖
  interceptMode = 'hold-catalog-success';
  h.get('dr-btn-refresh-catalog').dispatchEvent(new Event('click'));
  await setImmediate();
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.equal(h.get('dr-routing-loading').hidden, false);
  assert.equal(h.get('dr-btn-refresh-catalog').disabled, true);
  h.get('dr-btn-refresh').dispatchEvent(new Event('click'));
  // 发起瞬间即清理 catalogDelayTimer、loading 与按钮禁用态
  assert.equal(h.get('dr-routing-loading').hidden, true);
  assert.equal(h.get('dr-btn-refresh-catalog').disabled, false);
  await h.settle();
  heldReq1.deferred.reject(new Error('late refreshModelCatalog failure'));
  await h.settle();
  assert.equal(h.get('dr-routing-loading').hidden, true);
  assert.equal(h.get('dr-btn-refresh-catalog').disabled, false);
  assert.equal(h.model('l1Core').value, 'cloud/new');
  assert.equal(h.effort('l1Core').value, 'max');

  // 3) 发生模式切换（gateway -> native）且存在未保存草稿 -> 保护草稿并提醒重新核对，阻止跨模式误存
  gwEnabled = false;
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'mode_switch');
  assert.match(h.get('dr-routing-conflict-text').textContent, /原生模式/);
  assert.match(h.get('dr-routing-conflict-text').textContent, /草稿/);
  // 表单视图与未保存草稿仍受保护未覆盖
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'gateway');
  assert.equal(h.model('l1Core').value, 'cloud/new');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-unsaved-draft');

  // 直接点击保存被前置校验拦截（零写盘，草稿仍保留）
  const saveCountBefore = h.calls.filter(c => c.method === 'panel.saveSettings').length;
  await h.submitForm();
  assert.equal(h.calls.filter(c => c.method === 'panel.saveSettings').length, saveCountBefore);
  assert.equal(h.get('dr-toast')['data-tone'], 'error');
  assert.equal(h.model('l1Core').value, 'cloud/new');
  assert.equal(h.effort('l1Core').value, 'max');

  // 点击一键「重新加载最新状态」时焦点位于重载按钮 -> 清除告警后安全归还焦点至 #dr-btn-refresh-catalog
  h.get('dr-btn-routing-reload').focus();
  assert.equal(h.shadowRoot.activeElement, h.get('dr-btn-routing-reload'));
  await h.clickReload();
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.equal(h.shadowRoot.activeElement, h.get('dr-btn-refresh-catalog'));
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'native');
  assert.equal(h.get('dr-gateway-provider-label').textContent, '原生模式');
});

test('保存前配置版本过期与切换模式触发 409：完整保留未保存草稿、弹出告警并支持一键重载或刷新后重存', async t => {
  let gwEnabled = true;
  let proTier = 'cloud/a:high';
  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return [
      'cloud/a  ModelA  high/max',
      'cloud/b  ModelB  high/max',
    ].join('\n');
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-save-409',
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
        models: { tiers: { pro: [proTier] } },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeDesktopFetch(['cloud/a:high', 'cloud/b:max']),
      };
    },
  });

  await h.clickRefreshCatalog();
  const v1 = readGateway({
    home: h.homeDir, env: {}, platform: 'linux', adminSettingsPath: '', hostVersion: '2.35.0',
  }).configVersion;

  // 编辑草稿：选择未绑定的 cloud/b:max + 非路由字段
  h.model('l1Core').change('cloud/b');
  h.effort('l1Core').change('max');
  h.get('dr-opt-model').value = 'codex-409-draft';
  assert.match(h.note('l1Core').textContent, /暂停派工/);

  // 后台修改宿主档位导致 configVersion 变化（v1 -> v2）
  proTier = 'cloud/b:max';
  writeJson(join(h.homeDir, '.gemini', 'config', 'config.json'), {
    gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
    models: { tiers: { pro: [proTier] } },
  });
  const v2 = readGateway({
    home: h.homeDir, env: {}, platform: 'linux', adminSettingsPath: '', hostVersion: '2.35.0',
  }).configVersion;
  assert.notEqual(v1, v2);

  // 直接保存 -> 服务端返回 409 GATEWAY_CONFIG_STALE，磁盘未被改写，草稿完整保留，行内告警可见
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'error');
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_stale');
  assert.match(h.get('dr-routing-conflict-text').textContent, /409/);
  assert.match(h.get('dr-routing-conflict-text').textContent, /未保存草稿/);
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-409-draft');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.l1Core, '');

  // 点击「刷新模型目录」同步 v2 -> 提示 configVersion 变更（不被通用提示覆盖），草稿保留且 l1Core 变为已绑定 pro，随后保存成功！
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.match(h.get('dr-toast').textContent, /宿主网关配置已更新/);
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-409-draft');
  assert.match(h.note('l1Core').textContent, /已绑定 pro/);

  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/b:max');
  assert.equal(h.stored().modules.catRideDragon.defaultModel, 'codex-409-draft');

  // 再次编辑草稿，然后后台关闭网关（mode: gateway -> native）触发 409 GATEWAY_MODE_MISMATCH
  h.model('codeReviewer').change('cloud/a');
  h.effort('codeReviewer').change('high');
  gwEnabled = false;

  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'error');
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_mode');
  assert.match(h.get('dr-routing-conflict-text').textContent, /409/);
  assert.match(h.get('dr-routing-conflict-text').textContent, /原生模式/);
  // 草稿完整保留，未写入磁盘
  assert.equal(h.model('codeReviewer').value, 'cloud/a');
  assert.equal(h.effort('codeReviewer').value, 'high');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.codeReviewer, '');

  // 一键重新加载最新状态 -> 安全切回原生模式并清告警
  await h.clickReload();
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'native');
  assert.equal(h.get('dr-gateway-provider-label').textContent, '原生模式');
});

test('安全、编码与设计门禁：零 HTML 注入、零 emoji、UTF-8 无 BOM、静态审计零告警且兼容最小 DOM 存根', async t => {
  const htmlSinkRe = new RegExp(['\\b(?:in', 'nerHTML|ou', 'terHTML|insertAdja', 'centHTML)\\b'].join(''));
  const tgNamespaceRe = new RegExp(['__tian', 'gong|data-tian', 'gong-root|tg-rn-|tg-srv-'].join(''));
  const emojiRe = /\p{Extended_Pictographic}/u;

  assert.equal(htmlSinkRe.test(bundle), false, 'compiled bundle must not contain HTML sinks');
  assert.equal(emojiRe.test(bundle), false, 'compiled bundle must not contain emoji');
  assert.equal(tgNamespaceRe.test(bundle), false, 'compiled bundle must not contain TianGong namespace');

  const files = ['swarm-routing.ts', 'app.ts', 'index.html', 'styles.css'];
  for (const name of files) {
    const fileUrl = new URL(name, ui);
    const src = readFileSync(fileUrl, 'utf8');
    assert.notEqual(src.charCodeAt(0), 0xFEFF, `${name} must be UTF-8 without BOM`);
    assert.equal(emojiRe.test(src), false, `${name} must not contain emoji`);
    assert.equal(htmlSinkRe.test(src), false, `${name} must not contain HTML sinks`);
    assert.equal(tgNamespaceRe.test(src), false, `${name} must not contain TianGong namespace`);
  }

  const css = readFileSync(new URL('styles.css', ui), 'utf8');
  assert.equal(/transition\s*:\s*all\b/i.test(css), false, 'styles.css must not use transition: all');
  assert.match(css, /@container\s*\(max-width:\s*460px\)/);
  assert.match(css, /@container\s*\(max-width:\s*340px\)/);
  assert.match(css, /font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /\.dr-pill\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  const gwBgBlock = /\.dr-gw-badges\s+\.dr-pill-ok,[^}]*\{([^}]*)\}/.exec(css);
  assert.ok(gwBgBlock, 'gateway pill background override block must exist');
  assert.match(gwBgBlock[0], /\.dr-gw-badges\s+\.dr-pill-ok\b/);
  assert.match(gwBgBlock[0], /\.dr-gw-badges\s+\.dr-pill-warn\b/);
  assert.match(gwBgBlock[0], /\.dr-gw-badges\s+\.dr-pill-danger\b/);
  assert.match(gwBgBlock[0], /\.dr-route-note\s+\.dr-pill-warn\b/);
  assert.match(gwBgBlock[1], /background:\s*var\(--dr-bg\);/);
  const gwWrapBlock = /\.dr-gw-badges\s+\.dr-pill,[^}]*\.dr-route-note\s+\.dr-pill\s*\{([^}]*)\}/.exec(css);
  assert.ok(gwWrapBlock, 'gateway pill wrap block must exist');
  assert.match(gwWrapBlock[1], /max-width:\s*100%;/);
  const routeSelectBlock = /^\.dr-route-row\s+\.dr-select\s*\{([^}]*)\}/m.exec(css);
  assert.ok(routeSelectBlock, '.dr-route-row .dr-select rule must exist');
  assert.match(routeSelectBlock[1], /height:\s*30px;/);
  assert.match(routeSelectBlock[1], /white-space:\s*nowrap;/);
  assert.match(routeSelectBlock[1], /overflow:\s*hidden;/);
  assert.match(routeSelectBlock[1], /text-overflow:\s*ellipsis;/);

  const auditReport = auditFrontendFiles(files.map(name => fileURLToPath(new URL(name, ui))));
  assert.equal(auditReport.findings.length, 0, JSON.stringify(auditReport.findings, null, 2));

  // 最小 DOM 存根（不含 span 标签）挂载网关态零异常
  const minHarness = await mountGatewayHarness(t, {
    nameSuffix: '-minimal-stub',
    ast: minimalTemplateAst,
    gatewayOptionsFactory: ({ homeDir }) => {
      writeJson(join(homeDir, '.gemini', 'config', 'config.json'), {
        gateway: { enabled: true, url: 'http://127.0.0.1:8045' },
        models: { tiers: { pro: ['cloud/pro:high'] } },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie: async (args) => (args[0] === 'antigravity' ? 'Antigravity magpie/1.0\n' : 'cloud/pro  Pro  high\n'),
        fetchImpl: makeFailingDesktopFetch(),
      };
    },
  });
  await minHarness.clickRefreshCatalog();
  assert.equal(minHarness.get('dr-swarm-routing')['data-mode'], 'gateway');
});

test('零跨模式与跨版本目录污染：空网关不泄原生模型、切回原生不泄网关模型、v1->v2 空目录不留旧模型', async t => {
  let gwEnabled = false;
  let tiers = {};
  let magpieOnline = false;
  let execMagpie = async (args) => {
    if (!magpieOnline) throw new Error('offline');
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return 'cloud/v1  V1Model  high\n';
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-no-catalog-leak',
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
        models: { tiers },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie: (...args) => execMagpie(...args),
        fetchImpl: makeFailingDesktopFetch(),
      };
    },
  });

  // 初始原生模式有 gemini-4-neon 等原生模型
  assert.ok(values(h.model('l1Core')).includes('gemini-4-neon'));

  // 1) 从原生切入空网关（无 tiers、Magpie 离线，gateway.models === []）-> 绝不泄漏原生模型，空下拉禁用
  gwEnabled = true;
  await h.clickRefreshState();
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'gateway');
  assert.deepEqual(values(h.model('l1Core')), ['']);
  assert.equal(h.model('l1Core').disabled, true);
  assert.equal(h.effort('l1Core').disabled, true);
  assert.equal(values(h.model('l1Core')).includes('gemini-4-neon'), false);

  // 2) 通过 settings_updated 从原生切入 gateway(models: []) 同样零原生泄漏
  gwEnabled = false;
  await h.clickRefreshState();
  assert.ok(values(h.model('l1Core')).includes('gemini-4-neon'));
  gwEnabled = true;
  h.pushSettingsUpdate({
    settings: h.projected(),
    gateway: {
      mode: 'gateway',
      active: true,
      sourceStatus: 'confirmed',
      providerStatus: 'gateway_enabled',
      configVersion: 'aaaaaaaaaaaaaaaa',
      models: [],
      tiers: { pro: '', flash: '', flash_lite: '' },
      bound: [],
      ambiguous: [],
      desktopStatus: 'unknown',
      desktopIds: null,
      stale: false,
      failed: true,
      fetchedAt: 0,
      defaultModelId: '',
    },
  });
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'gateway');
  assert.deepEqual(values(h.model('l1Core')), ['']);
  assert.equal(values(h.model('l1Core')).includes('gemini-4-neon'), false);

  // 3) 网关 v1 拥有 cloud/v1，经 settings_updated 切到 v2 且 models: [] -> 绝不保留 v1 的 cloud/v1
  tiers = { pro: ['cloud/v1:high'] };
  magpieOnline = true;
  await h.clickRefreshCatalog();
  assert.ok(values(h.model('l1Core')).includes('cloud/v1'));

  h.pushSettingsUpdate({
    settings: h.projected(),
    gateway: {
      mode: 'gateway',
      active: true,
      sourceStatus: 'confirmed',
      providerStatus: 'gateway_enabled',
      configVersion: 'bbbbbbbbbbbbbbbb',
      models: [],
      tiers: { pro: '', flash: '', flash_lite: '' },
      bound: [],
      ambiguous: [],
      desktopStatus: 'unknown',
      desktopIds: null,
      stale: false,
      failed: true,
      fetchedAt: 0,
      defaultModelId: '',
    },
  });
  assert.equal(values(h.model('l1Core')).includes('cloud/v1'), false);
  assert.deepEqual(values(h.model('l1Core')), ['']);

  // 4) 网关有 cloud/v1 时经 settings_updated 切回原生 -> 绝不把 cloud/v1 灌入原生下拉，且自动刷新拉回原生目录
  await h.clickRefreshCatalog();
  assert.ok(values(h.model('l1Core')).includes('cloud/v1'));
  gwEnabled = false;
  const getStateCountBefore = h.calls.filter(c => c.method === 'panel.getState').length;
  h.pushSettingsUpdate({
    settings: h.projected(),
    gateway: {
      mode: 'native',
      active: false,
      sourceStatus: 'disabled',
      providerStatus: 'none',
      configVersion: 'cccccccccccccccc',
      models: [],
      tiers: { pro: '', flash: '', flash_lite: '' },
      bound: [],
      ambiguous: [],
      desktopStatus: 'unknown',
      desktopIds: null,
      stale: false,
      failed: false,
      fetchedAt: 0,
      defaultModelId: '',
    },
  });
  // 同步瞬间绝不含网关模型 cloud/v1
  assert.equal(values(h.model('l1Core')).includes('cloud/v1'), false);
  await h.settle();
  assert.ok(h.calls.filter(c => c.method === 'panel.getState').length > getStateCountBefore);
  assert.ok(values(h.model('l1Core')).includes('gemini-4-neon'));
  assert.equal(values(h.model('l1Core')).includes('cloud/v1'), false);
});

test('仅非路由脏时同模式刷新不回滚服务端路由，且模式恢复同模式后清除冲突告警', async t => {
  let gwEnabled = true;
  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return [
      'cloud/a  ModelA  high/max',
      'cloud/b  ModelB  high/max',
    ].join('\n');
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-nonrouting-dirty-and-recover',
    initialSettings: {
      modules: {
        quotaGuard: {
          gatewayRouting: {
            roles: { l1Core: 'cloud/a:high' },
            researchSubagentModel: '',
            workflowModel: '',
          },
        },
        catRideDragon: { defaultModel: 'codex-orig' },
      },
    },
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
        models: { tiers: { pro: ['cloud/a:high'], flash: ['cloud/b:high'] } },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeDesktopFetch(['cloud/a:high', 'cloud/b:high']),
      };
    },
  });

  await h.clickRefreshCatalog();
  assert.equal(h.model('l1Core').value, 'cloud/a');

  // 仅修改非路由字段（不改任何路由控件）
  h.get('dr-opt-model').value = 'codex-edited-only';

  // 外部直接把磁盘上的 l1Core 改成了 cloud/b:high
  saveSettings(
    { modules: { quotaGuard: { gatewayRouting: { roles: { l1Core: 'cloud/b:high' } } } } },
    {
      dataDir: h.dataDir,
      gatewayOptions: { home: h.homeDir, env: {}, platform: 'linux', adminSettingsPath: '', hostVersion: '2.35.0' },
    }
  );

  // 同模式刷新 -> 保留非路由草稿 codex-edited-only，同时采用服务端新路由 cloud/b:high（绝不用旧路由覆写）
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-opt-model').value, 'codex-edited-only');
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'high');

  // 提交表单 -> 不会把 l1Core 静默回滚成 cloud/a:high
  const beforeSave = h.calls.length;
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  const saveCall = h.calls.slice(beforeSave).find(c => c.method === 'panel.saveSettings');
  assert.equal(saveCall.params.settings.modules.quotaGuard, undefined);
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/b:high');
  assert.equal(h.stored().modules.catRideDragon.defaultModel, 'codex-edited-only');

  // 触发 mode_switch 后宿主又恢复回原模式 -> 同模式刷新应清除 mode_switch 告警并恢复保存能力
  h.get('dr-opt-model').value = 'codex-after-recover';
  gwEnabled = false;
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'mode_switch');

  gwEnabled = true;
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.equal(h.get('dr-opt-model').value, 'codex-after-recover');
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  assert.equal(h.stored().modules.catRideDragon.defaultModel, 'codex-after-recover');
});

test('保留非空 workflowModel 不被静默清空，且单角色历史非目录值绝不跨行泄漏', async t => {
  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return 'cloud/fast  Fast  low/high/max\n';
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-workflow-and-row-isolation',
    initialSettings: {
      modules: {
        quotaGuard: {
          gatewayRouting: {
            roles: {
              l1Core: 'cloud/fast:custom',
              fixer: 'cloud/fast',
            },
            researchSubagentModel: '',
            workflowModel: 'cloud/workflow:high',
          },
        },
      },
    },
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: true, url: 'http://127.0.0.1:8045' },
        models: { tiers: { pro: ['cloud/fast:high'] } },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeDesktopFetch(['cloud/fast:high']),
      };
    },
  });

  await h.clickRefreshCatalog();

  // l1Core 自身保留历史非目录强度 custom，fixer 自身保留历史无后缀 ''
  assert.equal(h.model('l1Core').value, 'cloud/fast');
  assert.equal(h.effort('l1Core').value, 'custom');
  assert.ok(values(h.effort('l1Core')).includes('custom'));
  assert.equal(h.model('fixer').value, 'cloud/fast');
  assert.equal(h.effort('fixer').value, '');

  // 其余角色（如 l2Worker）切换至 cloud/fast 时，绝不泄漏 l1Core 的 custom 或 fixer 的无后缀 ''
  h.model('l2Worker').change('cloud/fast');
  assert.deepEqual(values(h.effort('l2Worker')), ['low', 'high', 'max']);
  assert.equal(values(h.effort('l2Worker')).includes('custom'), false);
  assert.equal(values(h.effort('l2Worker')).includes(''), false);

  // 保存 l2Worker 修改 -> 提交的 gatewayRouting 绝不包含 workflowModel: ''，磁盘上的非空 workflowModel 完整保留
  h.effort('l2Worker').change('max');
  const beforeSave = h.calls.length;
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  const saveCall = h.calls.slice(beforeSave).find(c => c.method === 'panel.saveSettings');
  assert.equal(Object.hasOwn(saveCall.params.settings.modules.quotaGuard.gatewayRouting, 'workflowModel'), false);
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.workflowModel, 'cloud/workflow:high');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.l2Worker, 'cloud/fast:max');
});

test('PASSIVE 409 不误报网关冲突、无 gateway 字段的 settings_updated 推断模式/版本、保存被抢占不覆写新态', async t => {
  let gwEnabled = true;
  let proTier = 'cloud/a:high';
  let forcePassiveSave = false;
  let holdSave = false;
  let heldSave = null;

  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return 'cloud/a  ModelA  high/max\ncloud/b  ModelB  high/max\n';
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-passive-and-event-compat',
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
        models: { tiers: { pro: [proTier] } },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeDesktopFetch(['cloud/a:high', 'cloud/b:max']),
      };
    },
    interceptCall(method, _params, invoke) {
      if (forcePassiveSave && method === 'panel.saveSettings') {
        forcePassiveSave = false;
        const err = new Error('当前处于天工优先待命态，禁止写入。');
        err.code = 'PASSIVE';
        err.status = 409;
        return Promise.reject(err);
      }
      if (holdSave && method === 'panel.saveSettings') {
        holdSave = false;
        const d = makeDeferred();
        heldSave = { deferred: d, invoke };
        return { held: true, promise: d.promise };
      }
      return invoke();
    },
  });

  await h.clickRefreshCatalog();

  // 1) Sidecar PASSIVE 409：只弹错误 toast 且保留草稿，绝不误弹网关配置过期冲突横幅
  h.model('l1Core').change('cloud/b');
  h.effort('l1Core').change('max');
  forcePassiveSave = true;
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'error');
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');

  // 2) 不带 payload.gateway 的 settings_updated：跨模式（gateway -> native）且有草稿 -> 推断模式变更并保护草稿
  gwEnabled = false;
  h.pushSettingsUpdate({ settings: h.projected() });
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'mode_switch');
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');

  // 无草稿时收到不带 payload.gateway 的 settings_updated 跨模式推送 -> 触发 getState 切回原生
  await h.clickReload();
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'native');
  gwEnabled = true;
  const getStateBeforeSwitch = h.calls.filter(c => c.method === 'panel.getState').length;
  h.pushSettingsUpdate({ settings: h.projected() });
  await h.settle();
  assert.ok(h.calls.filter(c => c.method === 'panel.getState').length > getStateBeforeSwitch);
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'gateway');

  // 3) 不带 payload.gateway 的 settings_updated 同网关模式但 gatewayConfigVersion 变化 -> 触发 getState 同步并保留草稿
  await h.clickRefreshCatalog();
  h.model('l1Core').change('cloud/b');
  h.effort('l1Core').change('max');
  proTier = 'cloud/b:max';
  const getStateBeforeVer = h.calls.filter(c => c.method === 'panel.getState').length;
  h.pushSettingsUpdate({ settings: h.projected() });
  await h.settle();
  assert.ok(h.calls.filter(c => c.method === 'panel.getState').length > getStateBeforeVer);
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.match(h.note('l1Core').textContent, /已绑定 pro/);

  // 4) handleSaveSettings 在途时被更新的刷新取代 -> 旧保存响应绝不覆写新态，且保存按钮恢复可用
  holdSave = true;
  h.get('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await setImmediate();
  assert.ok(heldSave, 'in-flight save should be held');
  assert.equal(h.get('dr-btn-save-settings').disabled, true);

  gwEnabled = false;
  await h.clickReload();
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'native');

  // 迟到的旧保存返回（即使成功带回旧网关态）也绝不把已切换好的原生视图覆写回网关
  heldSave.deferred.resolve({
    ok: true,
    settings: h.stored(),
    gateway: {
      mode: 'gateway',
      active: true,
      sourceStatus: 'confirmed',
      providerStatus: 'magpie_confirmed',
      configVersion: 'dddddddddddddddd',
      models: [{ id: 'cloud/b', label: 'ModelB', efforts: ['max'] }],
      tiers: { pro: 'cloud/b:max', flash: '', flash_lite: '' },
      bound: ['cloud/b:max'],
      ambiguous: [],
      desktopStatus: 'unknown',
      desktopIds: null,
      stale: false,
      failed: false,
      fetchedAt: 0,
      defaultModelId: '',
    },
  });
  await h.settle();
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'native');
  assert.equal(h.get('dr-btn-save-settings').disabled, false);
});

test('冲突横幅激活期间收到无 gateway 的局部 settings_updated 不清告警、不回写 latestServerGateway 且持续拦截保存', async t => {
  let gwEnabled = true;
  let proTier = 'cloud/a:high';
  const execMagpie = async (args) => {
    if (args[0] === 'antigravity') return 'Antigravity magpie/1.2.0 connected\n';
    return 'cloud/a  ModelA  high/max\ncloud/b  ModelB  high/max\n';
  };

  const h = await mountGatewayHarness(t, {
    nameSuffix: '-conflict-partial-settings',
    initialSettings: {
      modules: {
        catRideDragon: { defaultModel: 'codex-initial' },
      },
    },
    gatewayOptionsFactory: ({ homeDir }) => {
      const cfg = join(homeDir, '.gemini', 'config', 'config.json');
      writeJson(cfg, {
        gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
        models: { tiers: { pro: [proTier] } },
      });
      return {
        home: homeDir,
        env: {},
        platform: 'linux',
        adminSettingsPath: '',
        hostVersion: '2.35.0',
        execMagpie,
        fetchImpl: makeDesktopFetch(['cloud/a:high', 'cloud/b:max']),
      };
    },
  });

  await h.clickRefreshCatalog();

  // 场景 A：save_409_stale 激活期间，收到无 payload.gateway 且缺失 gatewayConfigVersion / 缺失 modelRouting 的局部 settings_updated
  h.model('l1Core').change('cloud/b');
  h.effort('l1Core').change('max');
  assert.equal(h.get('dr-opt-model').value, 'codex-initial');

  proTier = 'cloud/b:max';
  writeJson(join(h.homeDir, '.gemini', 'config', 'config.json'), {
    gateway: { enabled: gwEnabled, url: 'http://127.0.0.1:8045' },
    models: { tiers: { pro: [proTier] } },
  });

  await h.submitForm();
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_stale');

  // A1：不含 payload.gateway，且 modelRouting.gatewayConfigVersion 缺失
  const settingsNoVer = structuredClone(h.projected());
  delete settingsNoVer.modules.quotaGuard.modelRouting.gatewayConfigVersion;
  settingsNoVer.modules.catRideDragon.defaultModel = 'codex-synced-non-dirty';
  h.pushSettingsUpdate({ settings: settingsNoVer });

  assert.equal(h.get('dr-routing-conflict').hidden, false, '缺失 gatewayConfigVersion 的局部广播不得清除 save_409_stale');
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_stale');
  assert.equal(h.get('dr-swarm-routing').hidden, false);
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-synced-non-dirty', '非脏非路由字段仍应正常同步');

  // A2：不含 payload.gateway，且完全缺失 modelRouting 对象
  h.pushSettingsUpdate({
    settings: {
      enabled: true,
      modules: { catRideDragon: { defaultModel: 'codex-synced-no-mr' } },
    },
  });
  assert.equal(h.get('dr-routing-conflict').hidden, false, '缺失 modelRouting 的局部广播不得清除 save_409_stale');
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_stale');
  assert.equal(h.get('dr-swarm-routing').hidden, false);
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-synced-no-mr');

  // 未刷新前直接点击保存：受前置冲突守卫拦截，不发出 panel.saveSettings RPC 且草稿保留
  const saveCountBeforeStaleRetry = h.calls.filter(c => c.method === 'panel.saveSettings').length;
  await h.submitForm();
  assert.equal(h.calls.filter(c => c.method === 'panel.saveSettings').length, saveCountBeforeStaleRetry);
  assert.equal(h.get('dr-toast')['data-tone'], 'error');
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_stale');
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');

  // 真正刷新目录同步服务端新 gateway 后，清除 save_409_stale 且可正常保存
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.equal(h.model('l1Core').value, 'cloud/b');
  assert.equal(h.effort('l1Core').value, 'max');
  await h.submitForm();
  assert.equal(h.get('dr-toast')['data-tone'], 'ok');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/b:max');

  // 场景 B1：mode_switch 激活期间，收到无 payload.gateway 且缺失 modelRouting 对象的局部 settings_updated
  h.model('codeReviewer').change('cloud/a');
  h.effort('codeReviewer').change('high');
  h.get('dr-opt-model').value = 'codex-mode-switch-draft';
  gwEnabled = false;
  await h.clickRefreshCatalog();
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'mode_switch');

  h.pushSettingsUpdate({
    settings: {
      enabled: true,
      modules: { catRideDragon: { defaultModel: 'codex-external-change' } },
    },
  });
  assert.equal(h.get('dr-routing-conflict').hidden, false, '缺失 modelRouting 的局部广播不得清除 mode_switch');
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'mode_switch');
  assert.equal(h.get('dr-swarm-routing').hidden, false);
  assert.equal(h.model('codeReviewer').value, 'cloud/a');
  assert.equal(h.effort('codeReviewer').value, 'high');
  assert.equal(h.get('dr-opt-model').value, 'codex-mode-switch-draft');

  // latestServerGateway 未被回写为旧模式：handleSaveSettings 仍由前置模式守卫拦截（零 RPC 落盘）
  const saveCountBeforeModeRetry = h.calls.filter(c => c.method === 'panel.saveSettings').length;
  await h.submitForm();
  assert.equal(h.calls.filter(c => c.method === 'panel.saveSettings').length, saveCountBeforeModeRetry);
  assert.equal(h.get('dr-toast')['data-tone'], 'error');
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'mode_switch');
  assert.equal(h.model('codeReviewer').value, 'cloud/a');
  assert.equal(h.effort('codeReviewer').value, 'high');
  assert.equal(h.get('dr-opt-model').value, 'codex-mode-switch-draft');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.codeReviewer, '');

  // 恢复回网关模式，验证场景 B2：save_409_mode 激活期间收到无 payload.gateway（缺 modelRouting / 缺 gatewayConfigVersion）的局部广播
  gwEnabled = true;
  await h.clickReload();
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'gateway');

  h.model('fixer').change('cloud/a');
  h.effort('fixer').change('max');
  h.get('dr-opt-model').value = 'codex-409-mode-draft';
  gwEnabled = false;
  await h.submitForm();
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_mode');

  // B2a：缺失 modelRouting 的局部广播
  h.pushSettingsUpdate({
    settings: {
      enabled: true,
      modules: { quotaGuard: {} },
    },
  });
  assert.equal(h.get('dr-routing-conflict').hidden, false, '缺失 modelRouting 的局部广播不得清除 save_409_mode');
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_mode');
  assert.equal(h.get('dr-swarm-routing').hidden, false);

  // B2b：缺失 gatewayConfigVersion 且携带旧模式 gateway: true 的局部广播
  const staleModePayload = structuredClone(h.stored());
  staleModePayload.modules.quotaGuard.modelRouting.gateway = true;
  delete staleModePayload.modules.quotaGuard.modelRouting.gatewayConfigVersion;
  h.pushSettingsUpdate({ settings: staleModePayload });
  assert.equal(h.get('dr-routing-conflict').hidden, false, '缺失 gatewayConfigVersion 的局部广播不得清除 save_409_mode');
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_mode');
  assert.equal(h.model('fixer').value, 'cloud/a');
  assert.equal(h.effort('fixer').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-409-mode-draft');

  // handleSaveSettings 仍受前置冲突/模式守卫拦截（零新增 panel.saveSettings RPC）
  const saveCountBefore409ModeRetry = h.calls.filter(c => c.method === 'panel.saveSettings').length;
  await h.submitForm();
  assert.equal(h.calls.filter(c => c.method === 'panel.saveSettings').length, saveCountBefore409ModeRetry);
  assert.equal(h.get('dr-toast')['data-tone'], 'error');
  assert.equal(h.get('dr-routing-conflict').hidden, false);
  assert.equal(h.get('dr-routing-conflict')['data-conflict'], 'save_409_mode');
  assert.equal(h.model('fixer').value, 'cloud/a');
  assert.equal(h.effort('fixer').value, 'max');
  assert.equal(h.get('dr-opt-model').value, 'codex-409-mode-draft');
  assert.equal(h.stored().modules.quotaGuard.gatewayRouting.roles.fixer, '');

  // 一键重新加载最新状态后正常切回原生并清除冲突告警
  await h.clickReload();
  assert.equal(h.get('dr-routing-conflict').hidden, true);
  assert.equal(h.get('dr-swarm-routing')['data-mode'], 'native');
});
