import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { en, zh, createTranslator } from '../src/dsh/client/i18n.js';
import { parseBoard } from '../src/dsh/context/inputs.mjs';
import { schedule } from '../src/dsh/engineering/schedule.mjs';

// 直接渲染源码。按组件位置与 key 隔离状态，依赖变化和卸载都执行清理。
const react = `
  export const Fragment = Symbol();
  export const createElement = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() });
  let hooks, index, effects;
  export function draw(element, state, queue) {
    hooks = state;
    index = 0;
    effects = queue;
    return element.type(element.props);
  }
  export function useState(initial) {
    const i = index++;
    const slot = hooks[i] ??= { value: typeof initial === 'function' ? initial() : initial };
    return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
  }
  export const useRef = current => useState({ current })[0];
  export function useEffect(run, deps) {
    const slot = hooks[index++] ??= {};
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

const target = { workspaceId: 'project-a', workspaceRoot: '/sample' };
const t = createTranslator({ locale: { getLocale: () => ({ active: 'zh-CN' }) } });
const confirm = key => t('work.confirm') + ' · ' + t(key);
const board = (text = '', version = 'v1') => {
  const checks = [];
  return { text, version, checks, legacy: [], readOnly: false, ...parseBoard(text, checks) };
};
const candidate = {
  id: 'A', title: '候选', files: ['src/example.js'], dependsOn: [], command: 'node --test',
  status: 'ready', acceptance: '检查变更', canVerify: false,
};

async function mount(context, data = {}, respond) {
  const overview = { revision: 3, tasks: [], board: board(), receipts: [], teams: [], jobs: [], ...data };
  const calls = [];
  const connection = { rpc: { async call(api, endpoint, { method, payload }, signal) {
    calls.push({ api, endpoint, method, payload, signal });
    if (method === 'engineering.overview') return { ok: true, value: structuredClone(overview) };
    return respond?.(method, payload, overview) ?? { ok: true, value: {} };
  } } };
  let states = new Map();
  const cleanup = state => state.forEach(slot => slot.cleanup?.());
  context.after(() => { for (const state of states.values()) cleanup(state); });
  let nodes, text;
  function render() {
    const effects = [], seen = new Map();
    nodes = [];
    text = [];
    function visit(node, path) {
      if (node == null || typeof node === 'boolean') return;
      if (typeof node !== 'object') { text.push(node); return; }
      if (typeof node.type === 'function') {
        const key = path + '/' + node.type.name + '/' + (node.props.key ?? '');
        const state = states.get(key) ?? [];
        seen.set(key, state);
        visit(draw(node, state, effects), key);
      } else {
        nodes.push(node);
        node.children.forEach((child, i) => visit(child, path + '.' + i));
      }
    }
    visit(createElement(WorkbenchTab, { t, target, connection, kind: 'engineering' }), 'tab');
    for (const [key, state] of states) if (!seen.has(key)) cleanup(state);
    states = seen;
    effects.forEach(run => run());
  }
  async function settle() {
    render();
    await setImmediate();
    render();
  }
  await settle();
  const find = (tag, label) => nodes.find(node => node.type === tag && (!label || node.children.includes(label)));
  const action = label => find('button', label);
  return {
    calls, overview, find, action,
    text: () => text.join('\n'),
    methods: () => calls.map(x => x.method),
    async click(label) {
      const button = action(label);
      assert.ok(button, '找不到按钮 ' + label);
      assert.ok(!button.props.disabled, '按钮被禁用 ' + label);
      await button.props.onClick();
      await settle();
    },
    async change(control, value) {
      assert.ok(!control.props.disabled && !control.props.readOnly);
      control.props.onChange({ target: { value, checked: value } });
      await settle();
    },
  };
}

test('P2 打开工作台不创建看板、候选或团队，手动保存只写打开时的工作区和版本', async context => {
  const view = await mount(context);
  assert.match(view.text(), /简单任务/);
  assert.equal(view.find('input'), undefined);
  assert.equal(view.find('textarea'), undefined);
  assert.equal(view.action(t('evidence.expand')).props['aria-expanded'], false);
  assert.equal(view.action(t('coop.expand')).props['aria-expanded'], false);

  await view.click(t('board.create'));
  const text = '- [ ] 保留 Markdown\n';
  await view.change(view.find('textarea'), text);
  assert.deepEqual(view.methods(), ['engineering.overview']);
  await view.click(t('board.save'));
  assert.deepEqual(view.methods(), ['engineering.overview', 'engineering.boardWrite', 'engineering.overview']);
  const write = view.calls[1];
  assert.equal(write.api, '/api');
  assert.equal(write.endpoint, 'tiangong-dsh/engineering');
  assert.deepEqual(write.payload, { ...target, text, version: 'v1' });
});

test('P2 勾选按 Host 标出的位置更新，保留围栏、换行和非 ASCII 字符，手改后停用旧位置', async context => {
  const source = '📌\r\n~~~\r\n- [ ] 示例\r\n~~~\r\n- [ ] 待完成\r\n';
  const view = await mount(context, { board: board(source) });
  await view.change(view.find('input'), true);
  assert.deepEqual(view.methods(), ['engineering.overview']);
  await view.click(t('board.edit'));
  assert.equal(view.find('input'), undefined);
  assert.equal(view.find('textarea').props.value, source.replace('[ ] 待完成', '[x] 待完成'));
  await view.change(view.find('textarea'), '# 标题\n' + view.find('textarea').props.value);
  assert.equal(view.find('input'), undefined);
  await view.click(t('board.save'));
  assert.equal(view.calls[1].payload.text, '# 标题\n' + source.replace('[ ] 待完成', '[x] 待完成'));
});

test('P2 冲突后刷新保留两份内容，同数换项时禁用旧稿保存', async context => {
  const view = await mount(context, { board: board('- [ ] 最初内容') },
    () => ({ ok: false, error: { code: 'tiangong/conflict', message: '版本冲突' } }));
  await view.click(t('board.edit'));
  await view.change(view.find('textarea'), '- [ ] 本地草稿');
  await view.click(t('board.save'));
  assert.match(view.text(), /版本冲突/);
  view.overview.board = board('- [ ] 外部新内容', 'v2');
  await view.click(t('work.reload'));
  assert.match(view.text(), /外部新内容/);
  assert.equal(view.find('textarea').props.value, '- [ ] 本地草稿');
  assert.equal(view.action(t('board.save')).props.disabled, true);
  await view.click(t('work.cancel'));
  assert.match(view.text(), /外部新内容/);
  assert.doesNotMatch(view.text(), /最初内容/);
  assert.equal(view.calls.filter(c => c.method === 'engineering.boardWrite').length, 1);
});

test('P2 按选择恢复旧任务，暂停原因、旧来源和依赖只读可见', async context => {
  const legacy = [{ id: 'first', title: '暂停项', dependsOn: ['dep'], status: 'paused' },
    { id: 'second', title: '阻塞项', dependsOn: [], status: 'blocked' }];
  const view = await mount(context, {
    board: { ...board(), readOnly: true, reason: 'busy', legacy },
    hints: { board: { path: '.tiangong/task-board.md', items: ['旧项目'], done: 0, pending: 1 }, principles: [], entries: [] },
  });
  assert.match(view.text(), /旧项目/);
  assert.match(view.text(), /已暂停/);
  assert.match(view.text(), /dep/);
  assert.equal(view.action(t('board.create')), undefined);
  assert.equal(view.find('input').props.disabled, true);
  assert.equal(view.action(t('board.recover')).props.disabled, true);
  view.overview.board = { ...board('', 'v2'), legacy };
  await view.click(t('work.reload'));
  await view.change(view.find('input'), true);
  await view.click(t('board.recover'));
  assert.deepEqual(view.methods(), ['engineering.overview', 'engineering.overview']);
  await view.click(confirm('board.recover'));
  assert.deepEqual(view.calls[2].payload, { ...target, version: 'v2', ids: ['first'], confirmed: true });
  assert.equal(view.calls[2].method, 'engineering.boardRecover');
});

test('P2 旧任务同数换项会清除旧选择和确认', async context => {
  const old = { id: 'A', title: '旧内容', dependsOn: [], status: 'pending' };
  const view = await mount(context, { board: { ...board(), legacy: [old] } });
  await view.change(view.find('input'), true);
  await view.click(t('board.recover'));
  assert.ok(view.action(confirm('board.recover')));
  view.overview.board = { ...board('', 'v2'), legacy: [{ ...old, title: '新内容' }] };
  await view.click(t('work.reload'));
  assert.match(view.text(), /新内容/);
  assert.equal(view.find('input').props.checked, false);
  assert.equal(view.action(confirm('board.recover')), undefined);
  assert.equal(view.action(t('board.recover')).props.disabled, true);
  assert.ok(!view.methods().includes('engineering.boardRecover'));
});

test('P2 明确确认后按暂存区准备验收并刷新，独审缺失时只能核验证据', async context => {
  const view = await mount(context, {}, (method, _, overview) => {
    if (method === 'engineering.prepare') {
      overview.revision++;
      overview.tasks = [{ ...candidate, delivery: { reasons: ['review'], eligible: false } }];
    }
  });
  await view.click(t('evidence.expand'));
  assert.equal(view.find('input').props.value, 'node --test');
  await view.click(t('evidence.prepare'));
  await view.change(view.find('input'), 'node --test example.test.js');
  assert.equal(view.action(confirm('evidence.prepare')), undefined);
  await view.click(t('evidence.prepare'));
  assert.deepEqual(view.methods(), ['engineering.overview']);
  await view.click(confirm('evidence.prepare'));
  assert.deepEqual(view.methods(), ['engineering.overview', 'engineering.prepare', 'engineering.overview']);
  assert.deepEqual(view.calls[1].payload, { ...target, revision: 3, command: 'node --test example.test.js', confirmed: true });
  assert.match(view.text(), /src\/example\.js/);
  assert.match(view.text(), /待独立审查/);
  assert.equal(view.action(t('evidence.accept')), undefined);
  await view.click(t('evidence.check'));
  assert.equal(view.calls[3].method, 'engineering.audit');
  assert.deepEqual(view.calls[3].payload, { ...target, taskId: 'A', revision: 4 });
  assert.ok(!view.methods().includes('engineering.coordinate'));
});

test('P2 本地回执确认和交付验收分别绑定版本，证据过期后撤销确认', async context => {
  const task = { ...candidate, canVerify: true, receiptId: 'receipt-1' };
  const view = await mount(context, { tasks: [task] }, (method, _, overview) => {
    if (method === 'engineering.verify') {
      overview.revision++;
      overview.tasks = [{ ...task, canVerify: false, status: 'verified',
        delivery: { contract: 'proof-1', eligible: true, reasons: [] } }];
    }
  });
  await view.click(t('evidence.expand'));
  await view.click(t('engineering.verify'));
  await view.click(confirm('engineering.verify'));
  assert.equal(view.calls[1].method, 'engineering.verify');
  assert.deepEqual(view.calls[1].payload, { ...target, revision: 3, taskId: 'A', receiptId: 'receipt-1' });
  await view.click(t('evidence.accept'));
  view.overview.tasks[0].delivery.stale = true;
  await view.click(t('work.reload'));
  assert.equal(view.action(confirm('evidence.accept')), undefined);
  assert.equal(view.action(t('evidence.accept')), undefined);
  assert.ok(!view.methods().includes('engineering.audit'));
  view.overview.tasks[0].delivery = { contract: 'proof-2', eligible: true, reasons: [] };
  await view.click(t('work.reload'));
  await view.click(t('evidence.accept'));
  await view.click(confirm('evidence.accept'));
  const accepted = view.calls.find(c => c.method === 'engineering.audit');
  assert.deepEqual(accepted.payload, {
    ...target, revision: 4, taskId: 'A', confirmed: true, accept: true, contract: 'proof-2',
  });
});

function team() {
  return {
    revision: 3, epoch: 4, mode: 'assist', limit: 1, tokenBudget: 10000, spent: 0, records: [],
    hosts: [{ key: 'owner', team: true, running: 0, limit: 1 }], routes: ['local'], lead: 'owner',
    orchestration: { phase: 'ready', generation: 5, owner: 'owner', budget: { available: 9000, reserve: 1000 } },
    selection: { availableSlots: 1, items: [{ id: 'A', risk: 'low', reason: 'assist', conflicts: [],
      estimatedTokens: 100, binding: 'scope' }] },
    inspection: { items: [{ id: 'A', complete: true, reviewFiles: candidate.files, reusedFiles: [] }] },
  };
}

test('P2 本地通过后可显式补独审，展开只预览，二次确认前不创建 Agent', async context => {
  const localOnly = { ...candidate, status: 'verified', delivery: { reasons: ['review'], eligible: false } };
  const view = await mount(context, { tasks: [localOnly] }, (_, payload) => {
    const preview = team();
    preview.selection = schedule([{ ...localOnly, role: payload.role }], {
      mode: preview.mode, limit: 1, models: [{ id: 'local', contextWindow: 32000 }],
      requested: payload.taskId ? [payload.taskId] : undefined,
    });
    preview.selection.items[0].binding = 'scope';
    return { ok: true, value: preview };
  });
  await view.click(t('coop.expand'));
  assert.equal(view.action(t('coop.action.batch')), undefined);
  await view.click(t('coop.action.dispatch'));
  assert.deepEqual(view.methods(), ['engineering.overview', 'engineering.coordinate']);
  assert.equal(view.calls[1].payload.action, 'preview');
  await view.click(confirm('coop.action.dispatch'));
  const dispatches = view.calls.filter(call => call.payload.action === 'dispatch');
  assert.equal(dispatches.length, 1);
  const { requestId, ...body } = dispatches[0].payload;
  assert.ok(requestId);
  assert.deepEqual(body, {
    ...target, action: 'dispatch', confirmed: true, taskId: 'A', binding: 'scope', role: 'review',
    revision: 3, epoch: 4, generation: 5, lead: 'owner', model: 'local',
  });
});

test('P2 单主会话不显示派工，紧急放行先预览候选，显式确认只准备原生批准请求', async context => {
  const solo = team();
  solo.hosts[0].team = false;
  solo.routes = [];
  solo.orchestration.owner = null;
  const view = await mount(context, { tasks: [candidate] }, method => ({ ok: true,
    value: method === 'engineering.previewException'
      ? { id: 'request', candidate: 'scope', files: candidate.files, expires: Date.now() + 300000 }
      : solo }));
  await view.click(t('coop.expand'));
  assert.match(view.text(), /单主会话/);
  for (const key of ['dispatch', 'batch', 'checkpoint', 'solo']) assert.equal(view.action(t('coop.action.' + key)), undefined);
  await view.click(t('coop.action.exception'));
  assert.match(view.text(), /scope/);
  assert.equal(view.calls.at(-1).method, 'engineering.previewException');
  assert.ok(!view.methods().includes('engineering.armException'));
  await view.click(confirm('coop.action.exception'));
  const request = view.calls.find(c => c.method === 'engineering.armException');
  assert.deepEqual(request.payload, { ...target, id: 'request', candidate: 'scope', confirmed: true });
  assert.ok(!view.methods().includes('engineering.audit'));
  assert.ok(!view.calls.some(c => c.payload.action === 'dispatch'));
});

test('P2 工作台中英文字典键和占位符一致，旧编辑入口已清理', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(en).filter(k => /^(board|evidence|engineering|coop)\./.test(k))) {
    const placeholders = value => (value.match(/\{\w+\}/g) ?? []).sort();
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  for (const messages of [zh, en]) {
    assert.doesNotMatch(Object.values(messages).join(' '), /蓝图|blueprint/i);
    assert.equal(messages['engineering.edit'], undefined);
    assert.equal(messages['engineering.save'], undefined);
  }
});

test('P2 无任务也能展开原主会话恢复入口，不展示批量派工',async context=>{
  const view=await mount(context,{},(method,payload)=>{
    assert.equal(method,'engineering.coordinate');
    assert.equal(payload.action,'preview');
    const state=team();
    state.orchestration.phase='paused';
    state.orchestration.frozen=true;
    state.selection.items=[];
    state.inspection.items=[];
    return {ok:true,value:state};
  });
  await view.click(t('coop.expand'));
  assert.deepEqual(view.methods(),['engineering.overview','engineering.coordinate']);
  assert.match(view.text(), /派工需单独确认/);
  assert.equal(Boolean(view.action(t('coop.action.restore')).props.disabled),false);
  assert.ok(!view.text().includes(t('coop.action.checkpoint')));
});

test('P2 撤销写入前再次确认，只能带最新版本恢复上次编辑前的文本', async context=>{
  const first={...board('- [ ] 旧内容','one'),exists:true};
  const view=await mount(context,{board:first},(method,input,overview)=>{
    assert.equal(method,'engineering.boardWrite');
    overview.board={...board(input.text,input.version==='one'?'two':'three'),exists:true};
    return {ok:true,value:overview.board};
  });
  await view.change(view.find('input'),true);
  await view.click(t('board.save'));
  await view.click(t('board.undo'));
  assert.equal(view.methods().length,3);
  await view.click(confirm('board.undo'));
  assert.deepEqual(view.calls[3].payload,{...target,version:'two',text:first.text});
  assert.equal(view.find('input').props.checked,false);
});
