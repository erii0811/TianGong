import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createEngineeringService } from '../src/dsh/engineering/service.mjs';

const task = { id: 'one', title: '调整导出值', files: ['source.js'], dependsOn: [],
  command: 'node --test entry.test.mjs', acceptance: '核对导出值' };
const plan = { revision: 0, title: '本地计划', tasks: [task] };
const route = { provider: 'local', model: 'small' };
const error = code => ({ code: 'tiangong/' + code });

// 使用真实工程服务、蓝图取证、投影和文件账本。只替换 DSH 宿主的服务边界。
async function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tg-coord-')));
  const root = join(base, 'project');
  const dshHome = join(base, 'profile');
  mkdirSync(root);
  mkdirSync(dshHome);
  const change = value => writeFileSync(join(root, 'source.js'), 'export default ' + value + ';');
  change(1);
  writeFileSync(join(root, 'entry.test.mjs'), "import { test } from 'node:test'; test('check export', () => {});");
  const lead = { id: 'lead', session: { id: 'lead', header: { cwd: root } }, model: { current: () => route } };
  const store = { backend: 'json-file' };
  const hooks = new Map();
  const removed = [];
  function on(name, handler) {
    assert.ok(!hooks.has(name), '重复挂载 ' + name);
    hooks.set(name, handler);
    return () => { assert.ok(hooks.delete(name)); removed.push(name); };
  }
  const activations = [];
  const native = new Map();
  const updates = [];
  let sequence = 0;
  const ctx = {
    on, tools: { guard: fn => on('guard', fn) },
    agents: { list: () => [lead] },
    workingDirectory: { get: session => session.header.cwd },
    llm: { resolveModelInfo: async (provider, id) => ({
      provider, id, context: { contextWindow: 16_384 }, reasoning: { efforts: ['low', 'high'] },
    }) },
    subagentModelSelection: { allowedRoutes: () => [route] },
    subagents: {
      rootOf: () => lead, capacityOf: () => ({ running: 0, limit: 2 }), resolveMaxDepth: () => 1,
      getProvider: () => ({ continuable: true, inheritsParentContext: false }),
      async startActivation(input) {
        const end = Promise.withResolvers();
        const agent = { id: input.childId, session: { id: input.childId, header: { cwd: root, origin: 'subagent' } } };
        const job = { input, agent, disposed: false, finish: end.resolve };
        activations.push(job);
        return { childId: agent.id, result: end.promise, async dispose() {
          job.disposed = true;
          end.resolve({ stopReason: 'cancelled' });
        } };
      },
    },
    agentTeams: {
      isEnabled: () => true,
      listTasks: () => structuredClone([...native.values()]),
      async createTask(parent, input) {
        assert.equal(parent, lead);
        const row = { ...input, id: 'native-' + ++sequence, status: 'pending', revision: 1 };
        native.set(row.id, row);
        return { ...row };
      },
      async updateTask(parent, input) {
        assert.equal(parent, lead);
        const row = native.get(input.taskId);
        assert.equal(input.expectedRevision, row.revision);
        updates.push(input.action);
        row.revision++;
        switch (input.action) {
          case 'reassign': row.status = 'in_progress'; row.ownerId = input.owner; break;
          case 'release': row.status = 'pending'; delete row.ownerId; break;
          case 'complete': row.status = 'completed'; break;
          case 'delete': native.delete(row.id); break;
          default: assert.fail(input.action);
        }
        return { ...row };
      },
    },
  };
  const pending = [];
  function hold(owner, key) {
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const run = owner[key];
    pending.push(gate.resolve);
    owner[key] = async (...args) => {
      entered.resolve(args);
      await gate.promise;
      return run(...args);
    };
    return { entered: entered.promise, resume: gate.resolve };
  }
  const service = createEngineeringService(ctx, { store, defaultWorkspaceRoot: root, dshHome });
  t.after(async () => {
    for (const release of pending) release();
    await service.dispose();
    rmSync(base, { recursive: true, force: true });
  });
  await service.save(plan);
  const view = extra => service.coordinate({ action: 'preview', ...extra });
  const request = (s, action, extra) => ({
    action, revision: s.revision, epoch: s.epoch, confirmed: true,
    lead: s.lead, model: s.routes[0], taskId: task.id, child: s.records[0]?.child, ...extra,
  });
  async function act(action, extra) {
    const result = await service.coordinate(request(await view(), action, extra));
    await turn();
    return result;
  }
  const tool = (name, file = 'source.js', extra) => hooks.get('guard')({
    agent: activations.at(-1).agent, name, arguments: { file_path: file }, ...extra,
  });
  async function receipt() {
    const exec = { name: 'pwsh', agent: lead, arguments: { command: task.command } };
    const result = await hooks.get('tools/execute')(exec, async () => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const text = execFileSync(process.execPath, ['--test', 'entry.test.mjs'], { cwd: root, env, encoding: 'utf8' });
      return { isError: false, value: { kind: 'foreground', exitCode: 0, timedOut: false, aborted: false,
        signal: null, cwd: root, stdout: { text, truncated: false }, stderr: { text: '', truncated: false } } };
    });
    hooks.get('tools/result')(exec, result);
    return (await service.overview()).tasks[0].receiptId;
  }
  return { service, root, lead, store, hooks, removed, ctx, activations, native, updates, hold,
    view, request, act, tool, change, receipt };
}

test('A17 只读、取消、未确认、模型未获准和团队未开启时均不发布', async t => {
  const h = await fixture(t);
  const initial = await h.view();
  assert.equal(initial.mode, 'assist');
  assert.equal(initial.selection.items[0].selected, false);
  const input = h.request(initial, 'dispatch');
  h.store.readOnly = true;
  assert.equal((await h.view()).readOnly, true);
  await assert.rejects(h.service.coordinate(input), error('read-only'));
  h.store.readOnly = false;
  await assert.rejects(h.service.coordinate(input, AbortSignal.abort()), error('cancelled'));
  await assert.rejects(h.act('dispatch', { confirmed: false }), error('confirmation-required'));
  await assert.rejects(h.act('dispatch', { model: 'external/other' }), error('host-unavailable'));
  await assert.rejects(h.act('dispatch', { effort: 'medium' }), error('not-selected'));
  await assert.rejects(h.act('checkpoint', { costBudget: 1 }), error('unsupported-budget'));
  h.ctx.agentTeams.isEnabled = () => false;
  assert.deepEqual((await h.view()).hosts, []);
  await assert.rejects(h.service.coordinate(input), error('host-unavailable'));
  assert.equal(h.native.size, 0);
  assert.equal(h.activations.length, 0);
  assert.equal(h.hooks.has('guard'), false);
});

test('A17 并发重复派单仅成功一次，写权限限本地已分配文件，不影响父会话', async t => {
  const h = await fixture(t);
  const input = h.request(await h.view(), 'dispatch', { role: 'implement', effort: 'high' });
  const attempts = await Promise.allSettled([h.service.coordinate(input), h.service.coordinate(input)]);
  await turn();
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(r => r.status === 'rejected').reason.code, 'tiangong/conflict');
  assert.equal(h.activations.length, 1);
  const job = h.activations[0];
  assert.equal(job.input.parent, h.lead);
  assert.equal(job.input.provider, 'spawn');
  assert.deepEqual(job.input.agentOptions, { ...route, reasoningEffort: 'high' });
  assert.deepEqual([...h.native.values()][0].writeScopes, task.files);
  assert.equal([...h.native.values()][0].ownerId, job.agent.id);
  assert.equal(h.tool('read'), undefined);
  assert.equal(h.tool('edit'), undefined);
  assert.equal(h.tool('bash', '', { agent: h.lead }), undefined);
  for (const name of ['bash', 'write', 'run_code', 'apply_patch', 'subagent', 'subagent_fork']) assert.ok(h.tool(name));
  assert.ok(h.tool('edit', 'entry.test.mjs'));
  assert.ok(h.tool('read', '../external'));
  assert.ok(h.tool('read', 'source.js', { host: { id: 'other' } }));
  assert.ok(h.tool('edit', '', { arguments: { file_path: 'source.js', path: 'entry.test.mjs' } }));
  await assert.rejects(h.service.save({ ...plan, revision: 1 }), error('conflict'));
  await assert.rejects(h.act('dispatch'), error('not-selected'));
  await h.act('cancel');
  assert.equal(job.disposed, true);
  assert.equal(h.native.size, 0);
  assert.equal((await h.view()).records[0].status, 'cancel');
});

test('A17 并发与预算在派发前收紧，只有当前子会话的真实用量可触发预算终止', async t => {
  const h = await fixture(t);
  await h.act('checkpoint', { mode: 'auto', tokenBudget: 10 });
  await assert.rejects(h.act('dispatch'), error('not-selected'));
  await h.act('checkpoint', { tokenBudget: 3000 });
  await assert.rejects(h.act('dispatch', { taskId: undefined }), error('not-selected'));
  h.ctx.subagents.capacityOf = () => ({ running: 2, limit: 2 });
  await assert.rejects(h.act('dispatch'), error('not-selected'));
  h.ctx.subagents.capacityOf = () => ({ running: 0, limit: 2 });
  await h.act('dispatch');
  const job = h.activations[0];
  const running = await h.view();
  const reserve = running.records[0].reserve;
  assert.equal(running.spent, reserve);
  await assert.rejects(h.act('checkpoint', { tokenBudget: 10_000 }), error('conflict'));
  const event = { type: 'assistant/message', time: Date.now(),
    data: { turn: 0, step: 0, usage: { inputTokens: reserve, outputTokens: 1 } } };
  h.hooks.get('session/event')(h.lead.session, event);
  assert.equal(job.disposed, false);
  h.hooks.get('session/event')(job.agent.session, event);
  await turn();
  const stopped = await h.view();
  assert.equal(job.disposed, true);
  assert.equal(stopped.records[0].status, 'budget');
  assert.equal(stopped.spent, reserve + 1);
  assert.equal(h.hooks.has('guard'), false);
});

test('A19 暂停后仅由原任务显式恢复，沿用原生任务，接管或取消后不可再恢复', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  assert.ok(h.tool('edit'));
  assert.equal(h.tool('read'), undefined);
  await h.act('pause');
  assert.equal((await h.view()).records[0].status, 'paused');
  await assert.rejects(h.act('dispatch'), error('conflict'));
  await h.act('resume');
  assert.equal(h.activations.length, 2);
  assert.notEqual(h.activations[0].agent.id, h.activations[1].agent.id);
  assert.equal(h.native.size, 1);
  assert.equal([...h.native.values()][0].ownerId, h.activations[1].agent.id);
  await h.act('pause');
  await h.act('takeover');
  assert.equal([...h.native.values()][0].ownerId, h.lead.id);
  assert.equal((await h.view()).records[0].status, 'takeover');
  await assert.rejects(h.act('resume'), error('conflict'));
  assert.deepEqual(h.updates, ['reassign', 'release', 'reassign', 'release', 'reassign']);
});

test('A20 返回报告不能关闭任务，须以匹配的真实测试回执人工验收，文件变化撤销资格', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  await assert.rejects(h.act('close'), error('evidence-required'));
  h.activations[0].finish({ stopReason: 'completed', output: [{ type: 'text', text: '已完成' }] });
  await turn();
  const returned = (await h.view()).records[0];
  assert.equal(returned.status, 'returned');
  assert.equal(returned.report, '已完成');
  await assert.rejects(h.act('close'), error('evidence-required'));
  const receiptId = await h.receipt();
  assert.ok(receiptId);
  await assert.rejects(h.act('close'), error('evidence-required'));
  await h.service.verify({ revision: 1, taskId: task.id, receiptId });
  h.change(2);
  await assert.rejects(h.act('close'), error('evidence-required'));
  h.change(1);
  await h.act('close');
  assert.equal([...h.native.values()][0].status, 'completed');
  assert.deepEqual(h.updates, ['reassign', 'complete']);
});

test('A20 复核角色须有原回执，提示准确标识原回执，发布后不得继续使用旧回执验收', async t => {
  const h = await fixture(t);
  await assert.rejects(h.act('dispatch', { role: 'verify' }), error('not-selected'));
  const receiptId = await h.receipt();
  assert.ok(receiptId);
  await h.act('dispatch', { role: 'verify' });
  assert.ok(h.activations[0].input.prompt.some(chunk => chunk.text?.includes(receiptId)));
  assert.ok(h.tool('edit'));
  assert.ok(h.tool('pwsh'));
  await assert.rejects(h.service.verify({ revision: 1, taskId: task.id, receiptId }), error('evidence-required'));
});

test('A17 原生团队撤销归属或停用后，旧子会话不能继续修改文件', async t => {
  const h = await fixture(t);
  await h.act('dispatch', { role: 'implement' });
  assert.equal(h.tool('edit'), undefined);
  h.ctx.agentTeams.isEnabled = () => false;
  assert.ok(h.tool('edit'));
  h.ctx.agentTeams.isEnabled = () => true;
  const native = [...h.native.values()][0];
  native.ownerId = 'other';
  native.revision++;
  assert.ok(h.tool('edit'));
});

test('A17 原生任务尚未确认归属时，即使激活已返回也禁止子会话写入', async t => {
  const h = await fixture(t);
  const gate = h.hold(h.ctx.agentTeams, 'updateTask');
  await h.act('dispatch', { role: 'implement' });
  await gate.entered;
  if (h.activations.length) assert.ok(h.tool('edit'));
  gate.resume();
  await turn();
  assert.equal(h.tool('edit'), undefined);
});

test('A17 取消后才返回的原生任务随请求清理，不能启动或遗留孤立任务', async t => {
  const h = await fixture(t);
  const gate = h.hold(h.ctx.agentTeams, 'createTask');
  await h.act('dispatch');
  const [, , signal] = await gate.entered;
  const cancel = h.act('cancel');
  await turn();
  assert.equal(signal.aborted, true);
  gate.resume();
  await cancel;
  assert.equal(h.native.size, 0);
  assert.equal(h.activations.length, 0);
  assert.equal((await h.view()).records[0].status, 'cancel');
});

test('A17 宿主监听器挂载失败时回滚守卫，不启动激活也不留下派单意图', async t => {
  const h = await fixture(t);
  h.ctx.on = () => { throw new Error('observer unavailable'); };
  await assert.rejects(h.act('dispatch'));
  assert.equal(h.hooks.has('guard'), false);
  assert.equal(h.activations.length, 0);
  assert.deepEqual((await h.view()).records, []);
});

test('A17 活动中卸载会终止句柄并逆序卸载监听器，重新调用不再发布', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  await h.service.dispose();
  assert.equal(h.activations[0].disposed, true);
  assert.equal(h.activations[0].input.signal.aborted, true);
  assert.equal(h.hooks.size, 0);
  assert.ok(h.removed.indexOf('session/event') < h.removed.indexOf('guard'));
  await assert.rejects(h.view(), error('cancelled'));
  await h.service.dispose();
  assert.equal(h.removed.length, 4);
});

test('批量确认只对相同选中集有效，文件或配置变化使旧的单项确认失效', async t => {
  const h = await fixture(t);
  const s = await h.view();
  const selection = s.selection.items[0];
  const batch = h.request(s,'dispatch',{taskId:undefined, batch:'different'});
  await assert.rejects(h.service.coordinate(batch),error('conflict'));
  h.change(2);
  await assert.rejects(h.service.coordinate(h.request(s,'dispatch',{binding:selection.binding})),error('conflict'));
  assert.equal(h.activations.length,0);
  assert.notEqual((await h.view()).selection.items[0].binding,selection.binding);
});

test('A19 同号任务改写不能挪用旧派单、操作或单人起点，暂停时须先接管', async t => {
  const h = await fixture(t);
  const revised = { ...plan, revision: 1, tasks: [{ ...task, title: '新目标' }] };
  await h.act('dispatch');
  await h.act('pause');
  await assert.rejects(h.service.save(revised), error('conflict'));
  await h.act('takeover');
  await h.act('solo');
  assert.equal((await h.view()).solo, task.id);
  await h.service.save(revised);
  const s = await h.view();
  assert.equal(s.records[0].current, false);
  assert.equal(s.solo, undefined);
  await assert.rejects(h.act('cancel'), error('conflict'));
  await h.act('dispatch');
  assert.equal(h.native.size, 2);
  assert.deepEqual((await h.view()).records.map(x => x.current), [true, false]);
});

test('A17 清理拒绝时保留拒绝所有工具的守卫，直到真实终态或确认子项不活动', async t => {
  for (const failAssign of [true, false]) {
    const h = await fixture(t);
    const start = h.ctx.subagents.startActivation;
    h.ctx.subagents.startActivation = async args => ({
      ...await start(args), async dispose() { throw Error('dispose'); },
    });
    if (failAssign) h.ctx.agentTeams.updateTask = async () => { throw Error('owner'); };
    await h.act('dispatch');
    if (!failAssign) await assert.rejects(h.act('cancel'), error('conflict'));
    const r = (await h.view()).records[0];
    assert.equal(r.status, 'uncertain');
    assert.ok(h.tool('read'));
    assert.ok(h.tool('edit'));
    assert.equal(h.hooks.get('guard')({ agent: h.lead }), undefined);
    if (failAssign) {
      h.activations[0].finish({ stopReason: 'cancelled' });
      await turn();
    } else {
      h.ctx.subagents.listDescendants = async () => [{ id:r.child, parentId:h.lead.id, activity:'inactive' }];
      await h.act('takeover');
    }
    assert.equal(h.hooks.has('guard'), false);
  }
});

test('A17 宿主异常码和分块报告不能把凭据写入账本或返回面板', async t => {
  const key = ['s', 'k', '-', 'AB12cdEF'.repeat(4)].join('');
  const h = await fixture(t);
  await h.act('dispatch');
  h.activations[0].finish({ stopReason:'completed',
    output:[key.slice(0,10),key.slice(10)].map(text => ({ type:'text', text })) });
  await turn();
  assert.equal((await h.view()).records[0].report, undefined);
  h.ctx.subagents.startActivation = async () => { throw Object.assign(Error('failure'), { code:key }); };
  await h.act('dispatch');
  assert.equal((await h.view()).records[0].failure, 'host');
});

test('A17 单项派发不可替换为另一目标、扩充列表或绕开批次校验', async t => {
  const h = await fixture(t);
  const other = { ...task, id:'two', files:['entry.test.mjs'] };
  await h.service.save({ ...plan, revision:1, tasks:[task,other] });
  for (const extra of [{requested:['two']}, {requested:['one','two']}, {batch:'stale'},
    {taskId:undefined, requested:['two'], batch:'stale'}]) {
    await assert.rejects(h.act('dispatch',extra),error('conflict'));
  }
  assert.equal(h.activations.length,0);
});
