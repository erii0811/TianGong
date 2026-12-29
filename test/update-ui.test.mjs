import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createTranslator, en, zh } from '../src/dsh/client/i18n.js';

// 渲染设置页中的真实更新组件。用与其他离线界面测试相同的方式替代宿主 React。
const react = `
  export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() });
  let slots, cursor, effects;
  export function draw(type, props, state = []) {
    slots = state;
    cursor = 0;
    effects = [];
    const node = type(props);
    effects.forEach(run => run());
    return node;
  }
  export const useSyncExternalStore = (_, snapshot) => snapshot();
  export function useState(initial) {
    const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
    return [slot.value, value => { slot.value = value; }];
  }
  export const useRef = current => useState({ current })[0];
  export function useEffect(run, deps) {
    const slot = slots[cursor++] ??= {};
    if (!slot.deps || deps.some((dep, i) => dep !== slot.deps[i])) {
      slot.deps = deps;
      effects.push(() => { slot.cleanup?.(); slot.cleanup = run(); });
    }
  }
`;
const hooks = registerHooks({
  resolve(id, context, next) {
    return id === 'react' ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(react) }
      : next(id, context);
  },
});
const [{ draw }, { SettingsSection }, { Updates }] = await Promise.all([
  import('react'), import('../src/dsh/client/panels/SettingsSection.js'), import('../src/dsh/client/panels/Updates.js'),
]).finally(() => hooks.deregister());

const initial = { enabled: false, channel: 'stable', status: 'disabled', current: '0.2.0', target: null, lastCheck: null };

async function mount(context, respond, locale = 'zh') {
  const t = createTranslator({ locale: { getLocale: () => ({ active: locale }) } });
  const calls = [], slots = [], parent = [];
  const connection = { rpc: { call(api, endpoint, { method, payload }, signal) {
    calls.push({ api, endpoint, method, payload, signal });
    return respond(method, payload);
  } } };
  const ctx = { get: key => key === 'connection' ? connection : undefined };
  const card = draw(SettingsSection, { t, ctx }, parent).children.find(n => n?.type === Updates);
  assert.ok(card);
  const unmount = () => [...slots, ...parent].forEach(slot => slot.cleanup?.());
  context.after(unmount);
  let nodes, text;
  function render() {
    nodes = [];
    text = [];
    function visit(node) {
      if (node == null || typeof node === 'boolean') return;
      if (typeof node !== 'object') { text.push(node); return; }
      nodes.push(node);
      node.children.forEach(visit);
    }
    visit(draw(card.type, card.props, slots));
  }
  async function settle() {
    await setImmediate();
    render();
  }
  render();
  await settle();
  const button = key => nodes.find(n => n.type === 'button' &&
    (n.props['aria-label'] === t(key) || n.children.includes(t(key))));
  const select = () => nodes.find(n => n.type === 'select');
  return {
    calls, button, select, unmount, settle, text: () => text.join(' '),
    async click(key) {
      const node = button(key);
      assert.ok(node && !node.props.disabled, key);
      node.props.onClick();
      await settle();
    },
    async change(value) {
      assert.equal(select().props.disabled, false);
      select().props.onChange({ target: { value } });
      await settle();
    },
  };
}

test('打开设置和刷新只查本地状态，启停、换渠道、立即检查单独确认并采用 Host 回执', async context => {
  let data = initial;
  const view = await mount(context, (method, payload) => {
    if (method === 'updates.configure') data = { ...data, channel: payload.channel,
      enabled: payload.enabled, status: payload.enabled ? 'idle' : 'disabled', target: null };
    if (method === 'updates.check') data = { ...data, status: 'pending', target: '0.3.0-rc.1', lastCheck: 1735689600000 };
    return { ok: true, value: data };
  });
  assert.match(view.text(), /启动.*24 小时.*GitHub.*空闲/);
  assert.equal(view.button('updates.check').props.disabled, true);
  assert.deepEqual(view.select().children.map(n => n.props.value), ['stable', 'rc']);
  await view.click('updates.refresh');
  await view.change('rc');
  await view.click('work.cancel');
  assert.equal(view.select().props.value, 'stable');
  await view.click('updates.enabled');
  assert.deepEqual(view.calls.map(c => c.method), ['updates.status', 'updates.status']);
  await view.click('work.confirm');
  assert.equal(view.button('updates.enabled').props['aria-checked'], 'true');
  await view.change('rc');
  await view.click('work.confirm');
  await view.click('updates.check');
  assert.equal(view.calls.length, 4);
  await view.click('work.confirm');
  assert.match(view.text(), /等待 DSH 空闲.*v0\.2\.0.*v0\.3\.0-rc\.1.*上次检查 \d/);
  assert.equal(view.button('updates.check').props.disabled, true);
  await view.change('stable');
  assert.ok(view.text().includes(zh['updates.discard']));
  await view.click('work.confirm');
  await view.click('updates.enabled');
  await view.click('work.confirm');
  assert.equal(view.button('updates.enabled').props['aria-checked'], 'false');
  assert.ok(view.calls.every(c => c.api === '/api' && c.endpoint === 'tiangong-dsh/updates'));
  assert.deepEqual(view.calls.map(c => [c.method, c.payload]), [
    ['updates.status', {}], ['updates.status', {}],
    ['updates.configure', { enabled: true, channel: 'stable', confirmed: true }],
    ['updates.configure', { enabled: true, channel: 'rc', confirmed: true }],
    ['updates.check', { confirmed: true }],
    ['updates.configure', { enabled: true, channel: 'stable', confirmed: true }],
    ['updates.configure', { enabled: false, channel: 'stable', confirmed: true }],
  ]);
});

test('未配置、未知状态、无效渠道、RPC 故障都不触发写入，不回显原始数据，刷新可恢复', async context => {
  const replies = [
    { ...initial, status: 'unconfigured' }, { ...initial, status: 'private-error' },
    { ...initial, channel: 'private-channel' }, { ok: false, error: { message: 'private-error' } },
    { ...initial, current: 'private-path', target: 'private-target', lastCheck: 1e17 },
  ];
  const view = await mount(context, () => replies.shift(), 'en');
  assert.ok(view.text().includes(en['updates.status.unconfigured']));
  assert.equal(view.select(), undefined);
  for (let i = 0; i < 3; i++) {
    await view.click('updates.refresh');
    assert.ok(view.text().includes(en['updates.unavailable']));
    assert.equal(view.button('updates.enabled'), undefined);
    assert.doesNotMatch(view.text(), /private/);
  }
  await view.click('updates.refresh');
  assert.doesNotMatch(view.text(), /private|Invalid Date/);
  assert.ok(view.calls.every(c => c.method === 'updates.status'));
});

test('检查请求防止重复提交，设置页卸载时中止未完成请求', async context => {
  const waiting = Promise.withResolvers();
  const view = await mount(context, method => method === 'updates.check' ? waiting.promise
    : { ...initial, enabled: true, status: 'idle' });
  await view.click('updates.check');
  const confirm = view.button('work.confirm');
  confirm.props.onClick();
  confirm.props.onClick();
  await view.settle();
  assert.equal(view.calls.length, 2);
  assert.equal(view.select().props.disabled, true);
  assert.equal(view.button('updates.refresh').props.disabled, true);
  assert.equal(view.button('updates.enabled').props.disabled, true);
  view.unmount();
  assert.equal(view.calls[1].signal.aborted, true);
  waiting.resolve(initial);
});

test('后台检查只回读本地状态，完成或卸载后停止刷新，缺少独立路由时指引配置', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let status = 'idle';
  const view = await mount(context, method => {
    if (method === 'updates.check') status = 'checking';
    return { ...initial, enabled: true, status };
  });
  await view.click('updates.check');
  await view.click('work.confirm');
  assert.ok(view.text().includes(zh['updates.status.checking']));
  for (status of ['checking', 'applying', 'updated']) {
    context.mock.timers.tick(2_000);
    await view.settle();
    assert.ok(view.text().includes(zh['updates.status.' + status]));
  }
  context.mock.timers.tick(120_000);
  await view.settle();
  assert.deepEqual(view.calls.map(c => c.method),
    ['updates.status', 'updates.check', 'updates.status', 'updates.status', 'updates.status']);
  status = 'pending';
  await view.click('updates.refresh');
  view.unmount();
  context.mock.timers.tick(120_000);
  assert.equal(view.calls.length, 6);

  const absent = await mount(context, () => { throw Object.assign(new Error('not found'), { status: 404 }); });
  assert.ok(absent.text().includes(zh['updates.status.unconfigured']));
  assert.equal(absent.button('updates.check'), undefined);
});

test('两种语言覆盖所有状态，检查、安装和恢复期间禁止写入', async context => {
  const keys = dict => Object.keys(dict).filter(k => k.startsWith('updates.')).sort();
  assert.deepEqual(keys(zh), keys(en));
  for (const key of keys(zh)) assert.deepEqual(zh[key].match(/\{\w+\}/g), en[key].match(/\{\w+\}/g), key);
  for (const locale of [zh, en]) {
    let status = 'idle';
    for (const mode of ['github','signed']) {
      const trust = await mount(context, () => ({ ...initial, status, mode }), locale.$locale);
      assert.ok(trust.text().includes(locale['updates.trust.' + mode]));
    }
    const view = await mount(context, () => ({ ...initial, status, enabled: true }), locale.$locale);
    for (status of ['checking', 'applying', 'recovery', 'current', 'updated', 'rolled-back', 'blocked', 'failed', 'limited']) {
      await view.click('updates.refresh');
      assert.ok(view.text().includes(locale['updates.status.' + status]), status);
      if (['checking', 'applying', 'recovery'].includes(status)) {
        assert.equal(view.button('updates.check').props.disabled, true);
        assert.equal(view.button('updates.enabled').props.disabled, true);
        assert.equal(view.select().props.disabled, true);
      }
    }
  }
});
