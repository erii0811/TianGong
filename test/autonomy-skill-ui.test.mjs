import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createTranslator, en, zh } from '../src/dsh/client/i18n.js';

// 直接渲染工作台源码。按位置和 key 保留组件状态，复现刷新时确认按钮的卸载与重建。
const react = `
  export const Fragment = Symbol();
  export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() });
  let state, cursor, effects;
  export function draw(node, slots, pending) {
    state = slots;
    cursor = 0;
    effects = pending;
    return node.type(node.props);
  }
  export function useState(initial) {
    const slot = state[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
    return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
  }
  export const useRef = current => useState({ current })[0];
  export function useEffect(run, deps) {
    const slot = state[cursor++] ??= {};
    if (!slot.deps || deps.some((value, i) => !Object.is(value, slot.deps[i]))) {
      slot.deps = deps;
      effects.push(() => { slot.cleanup?.(); slot.cleanup = run(); });
    }
  }
`;
const hook = registerHooks({
  resolve(id, context, next) {
    if (id !== 'react') return next(id, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(react) };
  },
});
const [{ createElement, draw }, { WorkbenchTab }] = await Promise.all([
  import('react'), import('../src/dsh/client/panels/WorkbenchTab.js'),
]).finally(() => hook.deregister());

const workspace = { workspaceId: 'project', workspaceRoot: '/project' };
const stable = {
  id: 'v-a', name: 'review', revision: 'r1', license: 'MIT', body: 'Read the change.', source: 'local',
  tools: [], status: 'active', current: true, rollbackId: 'older', conflicts: [],
  auto: { stage: 'stable', successes: 4, failures: 0, positive: 2, negative: 3,
    baseline: 3, assisted: 5, observations: 6, promotable: true },
};
const shared = { id: 'share', name: 'check', body: 'Run checks.', license: 'MIT', revision: 'r2', own: false };

async function mount(context, { versions = [stable], items = [], respond, locale = 'zh-CN' } = {}) {
  const t = createTranslator({ locale: { getLocale: () => ({ active: locale }) } });
  const calls = [], skills = structuredClone({
    versions, target: 'approval', nativeAvailable: true, activeScope: 'a',
    scopes: [{ key: 'a', label: 'session-a' }, { key: 'b', label: 'session-b' }],
    automation: { enabled: true, observed: 7, version: 'ver1', shared: items },
  });
  const props = { t, kind: 'review', target: workspace, connection: { rpc: {
    async call(api, endpoint, { method, payload }) {
      calls.push({ api, endpoint, method, payload });
      return respond?.(method, payload, skills) ??
        { ok: true, value: method === 'skills.overview' ? structuredClone(skills) : {} };
    },
  } } };
  const cleanup = slots => slots.forEach(slot => slot.cleanup?.());
  let states = new Map(), nodes, text;
  context.after(() => states.forEach(cleanup));
  function render() {
    const seen = new Map(), effects = [];
    nodes = [];
    text = [];
    function visit(node, path) {
      if (node == null || typeof node === 'boolean') return;
      if (typeof node !== 'object') { text.push(node); return; }
      if (typeof node.type === 'function') {
        const key = path + '/' + node.type.name + '/' + (node.props.key ?? '');
        const slots = states.get(key) ?? [];
        seen.set(key, slots);
        visit(draw(node, slots, effects), key);
      } else {
        nodes.push(node);
        node.children.forEach((child, i) => visit(child, path + '.' + i));
      }
    }
    visit(createElement(WorkbenchTab, props), 'tab');
    for (const [key, slots] of states) if (!seen.has(key)) cleanup(slots);
    states = seen;
    effects.forEach(run => run());
  }
  async function settle() {
    render();
    await setImmediate();
    render();
  }
  const button = (key, confirm = false) => nodes.findLast(node => node.type === 'button'
    && node.children.includes((confirm ? t('work.confirm') + ' · ' : '') + t(key)));
  async function click(key, confirm) {
    const node = button(key, confirm);
    assert.ok(node && !node.props.disabled, key);
    node.props.onClick();
    await settle();
  }
  await settle();
  await click('asset.title');
  return {
    calls, skills, props, settle, button, click, text: () => text.join('\n'),
    writes: () => calls.filter(call => !call.method.endsWith('.overview')),
    find: tag => nodes.find(node => node.type === tag),
    async change(tag, value) {
      const field = nodes.find(node => node.type === tag && !node.props.disabled && !node.props.readOnly);
      assert.ok(field, tag);
      field.props.onChange({ target: { value, checked: value } });
      await settle();
    },
    async approve(key) {
      await click(key);
      await click(key, true);
    },
  };
}

test('P5 自动试用和单项停用分开确认，质量反馈绑定当前版本，成功后回读', async context => {
  const view = await mount(context, { respond(method, payload, data) {
    if (method === 'skills.manage') {
      data.automation.enabled = payload.action !== 'disable';
      data.automation.version += '+';
    }
  } });
  await view.click('asset.auto.disable');
  await view.click('work.cancel');
  assert.equal(view.writes().length, 0);
  await view.approve('asset.auto.disable');
  await view.approve('asset.auto.enable');
  await view.approve('asset.auto.degrade');
  await view.approve('asset.disable');
  const base = { ...workspace, scopeKey: undefined, selectedKey: 'approval', confirmed: true };
  const expected = [
    { ...base, action: 'disable', version: 'ver1' },
    { ...base, action: 'enable', version: 'ver1+' },
    { ...base, action: 'degrade', version: 'ver1++', id: stable.id },
    { ...base, action: 'disable', id: stable.id, confirmPermissions: false },
  ];
  assert.deepEqual(view.writes(), expected.map((payload, i) => ({ api: '/api', endpoint: 'tiangong-dsh/engineering',
    method: i === 3 ? 'skills.decide' : 'skills.manage', payload })));
  assert.ok(view.writes().every(write => view.calls[view.calls.indexOf(write) + 1].method === 'skills.overview'));
});

test('P5 只允许当前稳定且符合条件的版本明确晋升，自动项不经手动发布或回滚', async context => {
  const view = await mount(context);
  await view.click('asset.auto.promote');
  assert.match(view.text(), /其他项目.*review（r1）.*仅批准此版本/);
  assert.equal(view.writes().length, 0);
  await view.click('asset.auto.promote', true);
  assert.deepEqual(view.writes()[0].payload, { ...workspace, scopeKey: undefined, action: 'promote',
    version: 'ver1', confirmed: true, id: 'v-a', selectedKey: 'approval' });
  for (const patch of [
    ...['trial', 'disabled', 'blocked', 'failed'].map(stage => ({ auto: { ...stable.auto, stage } })),
    { current: false }, { auto: { ...stable.auto, promotable: false } }, { conflicts: ['overlap'] },
  ]) {
    view.skills.versions = [{ ...stable, status: 'inactive', ...patch }];
    await view.click('work.reload');
    for (const key of ['asset.auto.promote', 'asset.publish', 'asset.rollback']) assert.equal(view.button(key), undefined);
  }
  assert.equal(view.writes().length, 1);
});

test('P5 版本、目标会话、工作树与只读状态变化时，历史确认不能复用', async context => {
  const view = await mount(context);
  for (const update of [
    data => { data.automation.version = 'ver2'; },
    data => { data.target = 'new-target'; },
    data => { data.versions[0].revision = 'updated'; },
    data => { data.readOnly = true; },
  ]) {
    await view.click('asset.auto.promote');
    update(view.skills);
    await view.click('work.reload');
    assert.equal(view.button('asset.auto.promote', true), undefined);
  }
  assert.equal(view.button('asset.auto.promote').props.disabled, true);
  view.skills.readOnly = false;
  await view.click('work.reload');
  await view.click('asset.auto.promote');
  view.props.target = { ...workspace, workspaceRoot: '/another' };
  await view.settle();
  await view.click('asset.title');
  assert.equal(view.button('asset.auto.promote', true), undefined);
  assert.equal(view.calls.at(-1).payload.workspaceRoot, '/another');
  view.skills.automation.version = null;
  await view.click('work.reload');
  assert.equal(view.button('asset.auto.promote').props.disabled, true);
  assert.equal(view.button('asset.auto.disable').props.disabled, true);
  assert.equal(view.writes().length, 0);
});

test('P5 仅本项目能撤回共享，其他项目各自批准试用，切换会话后重新确认', async context => {
  const view = await mount(context, { items: [shared], respond(method, payload, data) {
    if (method === 'skills.overview' && payload.scopeKey) {
      data.activeScope = payload.scopeKey;
      data.target = 'key-' + payload.scopeKey;
    }
  } });
  assert.equal(view.button('asset.auto.revoke'), undefined);
  await view.click('asset.auto.adopt');
  assert.match(view.text(), /check（r2）.*session-a/);
  await view.change('select', 'b');
  assert.equal(view.button('asset.auto.adopt', true), undefined);
  await view.click('asset.auto.adopt');
  assert.match(view.text(), /check（r2）.*session-b/);
  assert.equal(view.writes().length, 0);
  await view.click('asset.auto.adopt', true);
  view.skills.nativeAvailable = false;
  await view.click('work.reload');
  assert.equal(view.button('asset.auto.adopt').props.disabled, true);
  view.skills.automation.shared[0].own = true;
  view.skills.automation.enabled = false;
  await view.click('work.reload');
  assert.equal(view.button('asset.auto.adopt'), undefined);
  await view.approve('asset.auto.revoke');
  assert.deepEqual(view.writes().map(call => call.payload), ['adopt', 'revoke'].map(action => ({
    ...workspace, scopeKey: 'b', selectedKey: 'key-b', action, id: 'share', version: 'ver1', confirmed: true,
  })));
});

test('P5 仅导出 Host 提供的 JSON，导入内容修改后重审，失败保留文本且不直接启用', async context => {
  const portable = '{"name":"check"}';
  let invalid = true;
  const view = await mount(context, { versions: [{ ...stable, portable }], respond(method) {
    if (method === 'skills.manage' && invalid) return { ok: false, error: { code: 'tiangong/invalid-argument' } };
  } });
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
  const copy = context.mock.fn();
  Object.defineProperty(globalThis.navigator, 'clipboard', { value: { writeText: copy }, configurable: true });
  context.after(() => {
    if (original) Object.defineProperty(globalThis.navigator, 'clipboard', original);
    else delete globalThis.navigator.clipboard;
  });
  assert.equal(view.find('textarea').props.readOnly, true);
  assert.equal(view.find('textarea').props.value, portable);
  assert.equal(copy.mock.callCount(), 0);
  await view.click('asset.copy');
  assert.deepEqual(copy.mock.calls[0].arguments, [portable]);
  assert.ok(view.text().includes(zh['asset.copied']));
  copy.mock.mockImplementationOnce(() => { throw new Error('permission denied'); });
  await view.click('asset.copy');
  assert.ok(view.text().includes(zh['asset.copyManual']));
  assert.equal(view.find('textarea').props.value, portable);
  await view.click('asset.import');
  assert.equal(view.button('asset.submitImport').props.disabled, true);
  await view.change('textarea', portable);
  await view.click('asset.submitImport');
  await view.change('textarea', 'invalid');
  assert.equal(view.button('asset.submitImport', true), undefined);
  assert.equal(view.writes().length, 0);
  await view.approve('asset.submitImport');
  assert.equal(view.find('textarea').props.value, 'invalid');
  assert.ok(view.text().includes(zh['asset.invalid']));
  invalid = false;
  await view.change('textarea', portable);
  await view.approve('asset.submitImport');
  assert.equal(view.button('asset.submitImport'), undefined);
  assert.deepEqual(view.writes().map(x => x.method), ['skills.manage', 'skills.manage']);
  assert.deepEqual(view.writes()[1].payload, { ...workspace, action: 'import', version: 'ver1', text: portable,
    scopeKey: undefined, selectedKey: 'approval', confirmed: true });
});

test('P5 刷新失败、确认冲突和写后回读失败均锁定旧版本，保留三方冲突，刷新不重放', async context => {
  const conflict = { ...stable, id: 'blocked', status: 'conflict', current: false, conflicts: ['overlap'],
    preview: { base: 'original', local: 'local edit', remote: 'new text' } };
  for (const failure of ['read', 'conflict', 'after']) {
    let offline = false;
    const view = await mount(context, { versions: [stable, conflict], respond(method) {
      if (method === 'skills.manage') {
        if (failure === 'conflict') return { ok: false, error: { code: 'tiangong/conflict' } };
        offline = true;
      } else if (offline) throw new Error('offline');
    } });
    await view.click('asset.auto.promote');
    if (failure === 'read') {
      offline = true;
      await view.click('work.reload');
    } else await view.click('asset.auto.promote', true);
    assert.ok(view.text().includes(zh[{ read: 'asset.reload', conflict: 'asset.changed', after: 'work.reloadFailed' }[failure]]));
    assert.match(view.text(), /overlap[\s\S]*original[\s\S]*local edit[\s\S]*new text/);
    assert.equal(view.button('asset.auto.promote', true), undefined);
    assert.equal(view.button('asset.auto.promote').props.disabled, true);
    assert.equal(view.button('asset.disable').props.disabled, true);
    offline = false;
    await view.click('work.reload');
    assert.equal(view.button('asset.auto.promote').props.disabled, false);
    assert.equal(view.writes().length, failure === 'read' ? 0 : 1);
  }
});

test('P5 手动审批必须重新核对权限，兼容无自动化字段的 Host', async context => {
  const draft = { ...stable, status: 'draft', current: false, auto: undefined, rollbackId: '', permissionsChanged: true };
  const view = await mount(context, { versions: [draft] });
  view.skills.automation = undefined;
  await view.click('work.reload');
  assert.equal(view.button('asset.import'), undefined);
  assert.equal(view.button('asset.publish').props.disabled, true);
  await view.change('input', true);
  await view.click('asset.publish');
  await view.change('input', false);
  await view.change('input', true);
  assert.equal(view.button('asset.publish', true), undefined);
  await view.click('asset.publish');
  view.skills.versions[0].tools = ['read'];
  await view.click('work.reload');
  assert.equal(view.find('input').props.checked, false);
  assert.equal(view.button('asset.publish', true), undefined);
  assert.equal(view.button('asset.publish').props.disabled, true);
  assert.equal(view.writes().length, 0);
  await view.change('input', true);
  await view.approve('asset.publish');
  assert.deepEqual(view.writes()[0].payload, { ...workspace, id: 'v-a', action: 'publish',
    selectedKey: 'approval', scopeKey: undefined, confirmed: true, confirmPermissions: true });
});

test('P5 本地编辑、来源同步和三方处理使用打开时的共同祖先', async context => {
  for (const action of ['local', 'remote', 'resolve']) {
    const entry = { ...stable, auto: undefined, parentId: 'base', rollbackId: '' };
    if (action === 'resolve') Object.assign(entry, { conflicts: ['overlap'], current: false, status: 'conflict' });
    const view = await mount(context, { versions: [entry] });
    await view.click('asset.' + action);
    view.skills.versions[0].id = 'another-id';
    await view.click('work.reload');
    await view.click('asset.draft');
    const write = view.writes()[0];
    assert.equal(write.method, 'skills.draft');
    assert.equal(write.payload.baseId, action === 'resolve' ? 'base' : entry.id);
    assert.equal(write.payload.conflictId, action === 'resolve' ? entry.id : undefined);
  }
});

test('P5 试用、正反例对照和项目复用证据分开显示，中英文字典及占位符一致', async context => {
  const keys = dict => Object.keys(dict).filter(key => key.startsWith('asset.')).sort();
  assert.deepEqual(keys(zh), keys(en));
  for (const key of keys(zh)) assert.deepEqual(zh[key].match(/\{\w+\}/g), en[key].match(/\{\w+\}/g), key);
  const view = await mount(context, { locale: 'en-US' });
  for (const phrase of ['7 independent successes observed', 'Stable', 'Independent successes 6', 'Positive cases 2',
    'Negative cases 3', 'Without hints 3', 'With hints 5', 'Trial successes 4', 'Failures 0']) {
    assert.ok(view.text().includes(phrase), phrase);
  }
});
