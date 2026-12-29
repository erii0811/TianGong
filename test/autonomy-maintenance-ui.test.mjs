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

const target = { workspaceId: 'A', workspaceRoot: '/worktree/a' };
const adjustment = { id: 'change', title: '命令约定', scope: 'project', reason: 'unused',
  previous: 'normal', current: 'demand', at: 1700000000000, canUndo: true };
const maintenance = {
  enabled: true, available: true, version: 'v1', lastRunMs: 1700000000000,
  stats: { duplicate: 1, conflict: 2, stale: 3, onDemand: 4, archived: 5 },
  adjustments: [adjustment],
};

async function mount(context, { initial = maintenance, workspace = target, respond, locale = 'zh-CN' } = {}) {
  const t = createTranslator({ locale: { getLocale: () => ({ active: locale }) } });
  const calls = [];
  const overview = { maintenance: structuredClone(initial) };
  const props = { t, target: workspace, kind: 'review', onMemoriesMutated: context.mock.fn(),
    connection: { rpc: { async call(api, endpoint, { method, payload }) {
      calls.push({ api, endpoint, method, payload });
      return respond?.(method, payload, overview) ??
        { ok: true, value: method === 'review.overview' ? structuredClone(overview) : {} };
    } } } };
  const cleanup = slots => slots.forEach(slot => slot.cleanup?.());
  let states = new Map(), buttons, text;
  context.after(() => states.forEach(cleanup));
  function render() {
    const seen = new Map(), effects = [];
    buttons = [];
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
        if (node.type === 'button') buttons.push(node);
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
  await settle();
  const button = (key, confirm) => buttons.find(node =>
    node.children.includes((confirm ? t('work.confirm') + ' · ' : '') + t(key)));
  return {
    calls, overview, props, button, settle, text: () => text.join('\n'),
    async click(key, confirm = false) {
      const node = button(key, confirm);
      assert.ok(node && !node.props.disabled, key);
      node.props.onClick();
      await settle();
    },
  };
}

test('知识联合体检只在展开后查询，复核需二次确认，回读失败清除旧票',async context=>{
  let loaded=false;
  const view=await mount(context,{respond(method){
    if (method==='knowledge.audit') {
      if (loaded) return {ok:false,error:{code:'tiangong/conflict'}};
      loaded=true;
      return {ok:true,value:{summary:{status:'local',findings:1,reviewed:0},items:[
        {kind:'conflict',path:'rules.md',line:2,peer:'guide.md',peerLine:4,action:'review',ticket:'single-use'}]}};
    }
  }});
  assert.equal(loaded,false);
  await view.click('knowledge.title');
  assert.match(view.text(),/rules.md#L2 ↔ guide.md#L4/);
  await view.click('knowledge.review');
  assert.equal(view.calls.length,2);
  await view.click('knowledge.review',true);
  assert.deepEqual(view.calls.map(c=>c.method),['review.overview','knowledge.audit','knowledge.decide','knowledge.audit']);
  assert.deepEqual(view.calls[2].payload,{...target,action:'review',ticket:'single-use',confirmed:true});
  assert.equal(view.button('knowledge.review'),undefined);
});

test('P4 维护开关只在二次确认后写入，携带工作树和版本，成功后回读', async context => {
  const view = await mount(context, { initial: { ...maintenance, enabled: false },
    respond(method, payload, data) {
      if (method === 'review.maintain') Object.assign(data.maintenance, { enabled: true, version: 'v2' });
    } });
  assert.match(view.text(), /所有工作区.*空闲.*本地.*不调用模型.*保留原件/);
  await view.click('maintenance.enable');
  await view.click('work.cancel');
  await view.click('maintenance.enable');
  assert.equal(view.calls.length, 1);
  await view.click('maintenance.enable', true);
  assert.deepEqual(view.calls.map(x => x.method), ['review.overview', 'review.maintain', 'review.overview']);
  assert.deepEqual(view.calls[1], { api: '/api', endpoint: 'tiangong-dsh/engineering', method: 'review.maintain',
    payload: { ...target, action: 'enable', version: 'v1', confirmed: true } });
  assert.ok(view.button('maintenance.disable'));
  assert.equal(view.props.onMemoriesMutated.mock.callCount(), 0);
});

test('P4 空闲状态不可用时可关闭，停用后仍可按原记录撤销，不能重新开启', async context => {
  const view = await mount(context, { initial: { ...maintenance, available: false },
    respond(method, payload, data) {
      if (payload.action === 'disable') Object.assign(data.maintenance, { enabled: false, version: 'v2' });
      if (payload.action === 'undo') data.maintenance.adjustments = [];
    } });
  assert.match(view.text(), /自动维护暂缓/);
  await view.click('maintenance.disable');
  await view.click('maintenance.disable', true);
  assert.deepEqual(view.calls[1].payload, { ...target, action: 'disable', version: 'v1', confirmed: true });
  assert.equal(view.button('maintenance.enable').props.disabled, true);
  assert.match(view.text(), /命令约定[\s\S]*闲置满 30 天[\s\S]*正常 → 按需使用/);
  await view.click('maintenance.undo');
  assert.equal(view.calls.length, 3);
  await view.click('maintenance.undo', true);
  assert.deepEqual(view.calls[3].payload, { ...target, action: 'undo', id: 'change', version: 'v2', confirmed: true });
  assert.equal(view.calls[4].method, 'review.overview');
  assert.equal(view.button('maintenance.undo'), undefined);
  assert.equal(view.props.onMemoriesMutated.mock.callCount(), 1);
});

test('P4 版本、调整或工作区变化后清除旧确认，已失效的调整不再提供撤销', async context => {
  const view = await mount(context);
  await view.click('maintenance.disable');
  await view.click('maintenance.undo');
  view.overview.maintenance.version = 'v2';
  await view.click('work.reload');
  assert.equal(view.button('maintenance.disable', true), undefined);
  assert.equal(view.button('maintenance.undo', true), undefined);
  await view.click('maintenance.undo');
  view.overview.maintenance.adjustments = [{ ...adjustment, id: 'other', title: '新调整' }];
  await view.click('work.reload');
  assert.equal(view.button('maintenance.undo', true), undefined);
  assert.match(view.text(), /新调整/);
  await view.click('maintenance.undo');
  view.props.target = { workspaceId: 'B', workspaceRoot: '/worktree/b' };
  await view.settle();
  assert.equal(view.button('maintenance.undo', true), undefined);
  assert.deepEqual(view.calls.at(-1).payload, view.props.target);
  view.overview.maintenance.adjustments[0].canUndo = false;
  await view.click('work.reload');
  assert.equal(view.button('maintenance.undo'), undefined);
  assert.match(view.text(), /不可撤销/);
  assert.ok(view.calls.every(x => x.method === 'review.overview'));
});

test('P4 撤销冲突和成功后回读失败均不重放旧版请求', async context => {
  for (const committed of [false, true]) {
    let fail = false;
    const view = await mount(context, { respond(method) {
      if (method === 'review.maintain') {
        if (!committed) return { ok: false, error: { code: 'tiangong/conflict' } };
        fail = true;
      } else if (fail && method === 'review.overview') {
        throw new Error('offline');
      }
    } });
    await view.click('maintenance.undo');
    await view.click('maintenance.undo', true);
    assert.ok(view.text().includes(zh[committed ? 'work.reloadFailed' : 'maintenance.conflict']));
    assert.equal(view.button('maintenance.undo').props.disabled, true);
    assert.equal(view.button('maintenance.disable').props.disabled, true);
    assert.equal(view.props.onMemoriesMutated.mock.callCount(), Number(committed));
    fail = false;
    view.overview.maintenance.version = 'new';
    await view.click('work.reload');
    assert.equal(view.button('maintenance.undo').props.disabled, false);
    assert.equal(view.calls.filter(x => x.method === 'review.maintain').length, 1);
  }
});

test('P4 手动刷新失败即清除待确认的撤销，恢复连接后需要重新确认', async context => {
  let offline = false;
  const view = await mount(context, { respond() {
    if (offline) throw new Error('offline');
  } });
  await view.click('maintenance.undo');
  offline = true;
  await view.click('work.reload');
  assert.equal(view.button('maintenance.undo', true), undefined);
  assert.equal(view.button('maintenance.undo').props.disabled, true);
  offline = false;
  await view.click('work.reload');
  assert.equal(view.button('maintenance.undo').props.disabled, false);
  assert.equal(view.button('maintenance.undo', true), undefined);
  assert.ok(view.calls.every(x => x.method === 'review.overview'));
});

test('P4 兼容无维护字段的 Host，缺少绑定、版本或只读时禁用维护写入', async context => {
  const view = await mount(context, { initial: null });
  assert.equal(view.button('maintenance.enable'), undefined);
  assert.equal(view.button('maintenance.disable'), undefined);
  assert.ok(view.button('review.create'));
  view.overview.maintenance = { ...maintenance, version: null };
  await view.click('work.reload');
  assert.equal(view.button('maintenance.disable').props.disabled, true);
  view.overview.maintenance = maintenance;
  view.overview.readOnly = true;
  await view.click('work.reload');
  assert.equal(view.button('maintenance.undo').props.disabled, true);
  view.overview.readOnly = false;
  view.props.target = {};
  await view.settle();
  assert.equal(view.button('maintenance.disable').props.disabled, true);
  assert.equal(view.button('maintenance.undo').props.disabled, true);
  assert.ok(view.calls.every(x => x.method === 'review.overview'));
});

test('P4 维护记录展示原范围、状态、原因和统计，中英字典与占位符对齐', async context => {
  const keys = messages => Object.keys(messages).filter(key => key.startsWith('maintenance.')).sort();
  assert.deepEqual(keys(zh), keys(en));
  for (const key of keys(en)) assert.deepEqual(zh[key].match(/\{\w+\}/g), en[key].match(/\{\w+\}/g), key);
  const view = await mount(context, { locale: 'en-US', initial: { ...maintenance, adjustments: [
    { ...adjustment, current: 'merged', reason: 'duplicate' },
    { ...adjustment, id: 'archived', scope: 'global', previous: 'demand', current: 'archived', reason: 'archive' },
  ] } });
  const text = view.text();
  for (const phrase of ['Duplicates 1', 'Conflicts 2', 'Possibly stale 3', 'On demand 4', 'Archived 5',
    'Last review · ' + new Date(maintenance.lastRunMs).toLocaleString(), 'Review and undo adjustments (2)',
    'Project', 'Global', 'Normal → Merged', 'On demand → Archived', 'Duplicate content', 'another 30 days']) {
    assert.ok(text.includes(phrase), phrase);
  }
});
