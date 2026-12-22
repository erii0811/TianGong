import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { createDragonPanelRpc } from '../src/sidecar/dragon-panel-rpc.mjs';

const ui = new URL('../src/ui/', import.meta.url);
const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL('app.ts', ui))],
  bundle: true, write: false, format: 'iife', globalName: 'panel',
}).outputFiles[0].text;
// 只从面板模板取交互所需的控件，角色行及所有模型选项由实际渲染函数创建。
const html = readFileSync(new URL('index.html', ui), 'utf8');
const templateAst = [...html.matchAll(/<(form|div|button|p|input|select|textarea)\b[^>]*\bid="([^"]+)"/g)]
  .map(([, tag, id]) => ({ tag, attrs: { id } }));

class Element extends EventTarget {
  children = [];
  style = {};
  value = '';
  setAttribute(key, value) { this[key] = value; }
  removeAttribute(key) { delete this[key]; }
  appendChild(node) { this.children.push(node); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; this.value = ''; }
  querySelectorAll() { return []; }
  getElementById(id) {
    if (this.id === id) return this;
    for (const child of this.children) {
      const found = child.getElementById(id);
      if (found) return found;
    }
  }
  change(value) {
    assert.ok(!this.disabled && this.children.some(option => option.value === value));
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

async function mount(t, modelCatalog, routing = {}) {
  const storage = { dataDir: join(process.env.PLUGIN_DATA, t.name) };
  saveSettings({ modules: {
    quotaGuard: { modelRouting: routing },
    catRideDragon: { defaultModel: 'codex-local', defaultReasoningEffort: 'medium' },
  } }, storage);
  const context = {
    document: { createElement: () => new Element() },
    setTimeout, clearTimeout,
  };
  runInNewContext(bundle, context);
  const shadowRoot = new Element();
  const get = id => shadowRoot.getElementById(id);
  const rpc = createDragonPanelRpc({ ...storage, getCatalog: () => modelCatalog });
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
