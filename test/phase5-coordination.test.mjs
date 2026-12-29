import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createEngineeringService as createNativeService } from '../src/dsh/engineering/service.mjs';
// 用固定范围独立回归取证与协作。公开入口的 Git 候选另由 autonomy-gates 测试。
const createEngineeringService = (ctx, options) => createNativeService(ctx, options, (_, input) => input);
import { workspaceLedger } from '../src/dsh/engineering/ledger.mjs';

const task = { id: 'one', title: '调整导出值', files: ['source.js'], dependsOn: [],
  command: 'node --test entry.test.mjs', acceptance: '核对导出值' };
const plan = { revision: 0, title: '本地计划', tasks: [task] };
const route = { provider: 'local', model: 'small' };
const error = code => ({ code: 'tiangong/' + code });

// 使用真实工程服务、候选取证、投影和文件账本。只替换 DSH 宿主的服务边界。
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
    jobs: { list: () => [] },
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
  await service.prepare(plan);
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
    view, request, act, tool, change, receipt, dshHome };
}

test('F08 指派应答前首个工具等待，取消不穿透，确认后仍须受原生保护',async t=>{
  const h=await fixture(t);
  const gate=h.hold(h.ctx.agentTeams,'updateTask');
  await h.act('dispatch',{role:'review'});
  await gate.entered;
  const agent=h.activations[0].agent;
  assert.ok(h.tool('read'));
  const pre=h.hooks.get('tools/pre-execute');
  const controller=new AbortController();
  const stopped=pre({agent,signal:controller.signal},()=>assert.fail('cancelled'));
  controller.abort();
  assert.deepEqual(await stopped,{kind:'cancel'});
  let allowed=false;
  const pending=pre({agent},()=>{allowed=true;return {kind:'allow'};});
  await turn();
  assert.equal(allowed,false);
  gate.resume();
  assert.deepEqual(await pending,{kind:'allow'});
  assert.equal(h.tool('read'),undefined);
  assert.ok(h.tool('edit'));
});

test('F08 并发同键只发一次，重试返回原记录，参数替换拒绝', async t => {
  const h = await fixture(t);
  const input = h.request(await h.view(), 'dispatch', { requestId: 'one-retry' });
  const replies = await Promise.all([h.service.coordinate(input), h.service.coordinate(input)]);
  await turn();
  assert.equal(h.activations.length, 1);
  assert.equal(h.native.size, 1);
  assert.equal(replies[0].records[0].child, replies[1].records[0].child);
  const replay = await h.service.coordinate(input);
  assert.equal(replay.records[0].child, h.activations[0].agent.id);
  await assert.rejects(h.service.coordinate({ ...input, role: 'implement' }), error('conflict'));
});

test('F08 两个工程服务复用同一签名账本，重复请求只能有一次原生副作用', async t => {
  const h = await fixture(t);
  const second = createEngineeringService({ ...h.ctx, on: () => () => {}, tools: { guard: () => () => {} } },
    { store: h.store, dshHome: h.dshHome, defaultWorkspaceRoot: h.root });
  t.after(() => second.dispose());
  const input = h.request(await h.view(), 'dispatch', { requestId: 'two-hosts' });
  const views = await Promise.all([h.service.coordinate(input), second.coordinate(input)]);
  await turn();
  assert.equal(views[0].records[0].child, views[1].records[0].child);
  assert.equal(h.activations.length, 1);
  assert.equal(h.native.size, 1);
  assert.equal((await second.coordinate(input)).records[0].child, h.activations[0].agent.id);
});

test('F09 首批串行，两个验收窗口后独立任务可以同时持有写范围', async t => {
  const h = await fixture(t);
  const tasks = [task, ...['two', 'three', 'four'].map(id => {
    const file = id + '.js';
    writeFileSync(join(h.root, file), 'export const n = 1;');
    return { ...task, id, files: [file] };
  })];
  await h.service.prepare({ ...plan, revision: 1, tasks });
  const pair = { taskId: undefined, requested: ['three', 'four'], role: 'implement' };
  await assert.rejects(h.act('dispatch', pair), error('not-selected'));
  for (const taskId of ['one', 'two']) {
    await h.act('dispatch', { taskId });
    h.activations.at(-1).finish({ stopReason: 'completed' });
    await turn();
    const receiptId = await h.receipt();
    await h.service.verify({ revision: (await h.view()).revision, taskId, receiptId });
  }
  await h.act('dispatch', pair);
  const active = (await h.view()).records.filter(r => r.status === 'running');
  assert.deepEqual(active.map(r => r.id), ['three', 'four']);
  for (const record of active) {
    const agent = h.activations.find(job => job.agent.id === record.child).agent;
    assert.equal(h.tool('edit', record.files[0], { agent }), undefined);
    assert.ok(h.tool('edit', 'source.js', { agent }));
  }
});

test('F11 任务断点不允许改用另一根恢复', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  await h.act('pause');
  const other = { ...h.lead, id: 'other', session: { ...h.lead.session, id: 'other' } };
  h.ctx.agents.list = () => [h.lead, other];
  h.ctx.subagents.rootOf = agent => agent;
  const preview = await h.view();
  assert.equal(preview.lead, undefined);
  await assert.rejects(h.act('resume', { lead: preview.hosts[1].key, model: 'local/small' }), error('conflict'));
  assert.equal(h.activations.length, 1);
});

test('P6 暂停的只读审查不能在恢复时换为实现角色', async t => {
  const h = await fixture(t);
  await h.act('dispatch', { role: 'review' });
  await h.act('freeze');
  await h.act('restore');
  await assert.rejects(h.act('resume', {role:'implement'}), error('conflict'));
  assert.equal(h.activations.length,1);
});

test('F10 暂停恢复换代不重置同轮尝试上限，只有明确收工开新轮才重新计次', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  for (let i = 1; i <= 2; ++i) {
    const stopped = await h.act('freeze');
    assert.equal(stopped.records[0].attempt, i);
    await h.act('restore');
    if (i === 1) await h.act('resume');
  }
  await assert.rejects(h.act('resume'), error('retry-limit'));
  await h.act('finish');
  await h.act('reopen');
  const next = await h.act('resume');
  assert.equal(next.records[0].attempt, 1);
  assert.equal(h.activations.length, 3);
});

test('F12 同会话号重建根或宿主替换实际子模型，拒绝旧会话占用', async t => {
  const h = await fixture(t);
  await h.act('dispatch', { role: 'implement' });
  const child = h.activations[0].agent;
  child.model = { current: () => ({ ...route, provider: 'other' }) };
  assert.ok(h.tool('edit'));
  child.model.current = () => route;
  assert.equal(h.tool('edit'), undefined);
  h.lead.session.header.createdAt = Date.now();
  assert.ok(h.tool('edit'));
  await assert.rejects(h.act('pause'), error('conflict'));
});

test('F08 原生创建成功后响应丢失，保留未知占用与预留，重试不会创建副本', async t => {
  const h = await fixture(t);
  const create = h.ctx.agentTeams.createTask;
  h.ctx.agentTeams.createTask = async (...args) => { await create(...args); throw new Error('lost'); };
  const input = h.request(await h.view(), 'dispatch', { requestId: 'lost' });
  await h.service.coordinate(input);
  await turn();
  const replay = await h.service.coordinate(input);
  const record = replay.records[0];
  assert.equal(record.status, 'uncertain');
  assert.equal(replay.orchestration.budget.committed, record.reserve);
  assert.equal(replay.spent, record.reserve);
  assert.equal(h.native.size, 1);
  assert.equal(h.activations.length, 0);
  h.ctx.subagents.listDescendants = async () => [];
  await assert.rejects(h.act('takeover'), error('conflict'));
  await assert.rejects(h.act('dispatch'), error('not-selected'));
  const pending = (await h.act('finish')).orchestration;
  assert.equal(pending.phase, 'pending');
  assert.deepEqual(pending.report.unknown, [record.child]);
  await assert.rejects(h.act('reopen'), error('conflict'));
});

test('F10 收工保底不可派发，路由切换立即失效，重复用量仅结算一次，超用如实记录', async t => {
  const h = await fixture(t);
  const estimate = (await h.view()).selection.items[0].estimatedTokens;
  await h.act('checkpoint', { tokenBudget: estimate });
  await assert.rejects(h.act('dispatch'), error('not-selected'));
  await h.act('checkpoint', { tokenBudget: 3000 });
  await h.act('dispatch');
  const job = h.activations[0];
  h.lead.model.current = () => ({ ...route, provider: 'other' });
  assert.ok(h.tool('read'));
  const event = (requestId, step, inputTokens) => h.hooks.get('session/event')(job.agent.session,
    { type: 'assistant/message', time: Date.now(), data: { turn: 0, step, requestId, usage: { inputTokens } } });
  event('request-a', 0, 100);
  event('request-a', 1, 100);
  event('request-b', 2, 4000);
  await turn();
  const after = await h.view();
  assert.equal(after.spent, 4100);
  assert.equal(after.records[0].requests, 2);
  assert.deepEqual(after.orchestration.budget, { reserve: 300, committed: 0, available: -1400 });
  assert.equal(after.selection.availableSlots, 0);
  assert.equal((await h.act('finish')).orchestration.phase, 'closed');
});

test('F11/F12 执行中编辑排空后才有断点，冻结中及同根新代拒绝旧请求', async t => {
  const h = await fixture(t);
  await h.act('dispatch', { role: 'implement' });
  const exec = { name: 'edit', agent: h.activations[0].agent, arguments: { file_path: 'source.js' } };
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let writes = 0;
  const pending = h.hooks.get('tools/execute')(exec, async () => {
    entered.resolve();
    await waiting.promise;
    writes++;
    h.change(2);
    return { isError: false };
  });
  await entered.promise;
  const freezing = h.act('freeze');
  try {
    await turn();
    const interim = (await h.view()).orchestration;
    assert.equal(interim.phase, 'pausing');
    assert.equal(interim.checkpoint, null);
    await assert.rejects(h.act('restore'), error('conflict'));
    await assert.rejects(h.hooks.get('tools/execute')(exec, async () => ++writes), error('conflict'));
  } finally { waiting.resolve(); }
  await pending;
  const paused = (await freezing).orchestration;
  assert.equal(paused.phase, 'paused');
  assert.deepEqual(paused.checkpoint.drift, []);
  await assert.rejects(h.act('checkpoint'), error('conflict'));
  await assert.rejects(h.act('dispatch'), error('conflict'));
  await assert.rejects(h.service.prepare({ ...plan, revision: 1 }), error('conflict'));
  h.change(3);
  assert.deepEqual((await h.view()).orchestration.checkpoint.drift, ['one']);
  await assert.rejects(h.act('restore'), error('conflict'));
  h.change(2);
  const restored = (await h.act('restore')).orchestration;
  assert.equal(restored.phase, 'running');
  assert.equal(restored.owner, paused.owner);
  assert.equal(restored.generation, paused.generation + 1);
  await assert.rejects(h.act('resume', { generation: paused.generation }), error('conflict'));
  await h.act('resume', { role: 'implement' });
  await assert.rejects(h.hooks.get('tools/execute')(exec, async () => ++writes), error('conflict'));
  assert.equal(h.tool('edit'), undefined);
  assert.equal(writes, 1);
});

test('F11/F13 重载后仍绑定原根、路由与原生任务版本，无安全交接服务时拒绝换根', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  const frozen = await h.act('freeze');
  await h.service.dispose();
  const service = createEngineeringService(h.ctx, { store: h.store, dshHome: h.dshHome, defaultWorkspaceRoot: h.root });
  t.after(() => service.dispose());
  const prior = await service.coordinate({});
  assert.equal(prior.orchestration.checkpoint.id, frozen.orchestration.checkpoint.id);
  assert.equal(prior.orchestration.transfer.enabled, false);
  for (const action of ['transfer', 'ackTransfer']) {
    await assert.rejects(service.coordinate(h.request(prior, action)), error('host-unavailable'));
  }
  const restore = h.request(prior, 'restore');
  const native = [...h.native.values()][0];
  native.revision++;
  await assert.rejects(service.coordinate(restore), error('conflict'));
  native.revision--;
  h.lead.model.current = () => ({ ...route, model: 'changed' });
  await assert.rejects(service.coordinate(restore), error('conflict'));
  h.lead.model.current = () => route;
  const restored = await service.coordinate(restore);
  assert.equal(restored.orchestration.generation, 2);
  assert.equal(h.activations.length, 1);
  const expired = { agent: h.activations[0].agent, name: 'edit', arguments: { file_path: 'source.js' } };
  await assert.rejects(h.hooks.get('tools/execute')(expired, () => assert.fail('旧子会话重新获权')), error('conflict'));
});

test('收工时作业服务缺失或子会话盘点异常，必须保持未完成', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  h.activations[0].finish({ stopReason: 'completed' });
  await turn();
  for (const jobs of [undefined, { list: id => id === 'lead' ? [] : null }]) {
    h.ctx.jobs = jobs;
    const result = (await h.act('finish')).orchestration;
    assert.equal(result.phase, 'pending');
    assert.equal(result.report.unknownJobs, true);
    assert.equal(result.report.inventoryComplete, false);
  }
  h.ctx.jobs = { list: () => [] };
  assert.equal((await h.act('finish')).orchestration.phase, 'closed');
});

test('F14 收工清点与真实验收分开，不干预外部作业，明确开新轮次才可继续', async t => {
  const h = await fixture(t);
  h.ctx.jobs = {
    list: () => [{ id: 'other', owner: 'lead', kind: 'pwsh', status: 'running', label: 'private' }],
    kill: () => assert.fail('不应结束外部作业'),
  };
  await h.act('dispatch');
  h.activations[0].finish({ stopReason: 'completed' });
  await turn();
  const closed = (await h.act('finish')).orchestration;
  assert.equal(closed.phase, 'closed');
  assert.deepEqual(closed.report.done, []);
  assert.deepEqual(closed.report.returned, ['one']);
  assert.deepEqual(closed.report.unfinished, ['one']);
  assert.equal(closed.report.jobs[0].managed, false);
  assert.ok(!JSON.stringify(closed).includes('private'));
  assert.equal((await h.view()).orchestration.report.at, closed.report.at);
  await assert.rejects(h.act('dispatch'), error('conflict'));
  await assert.rejects(h.act('restore'), error('conflict'));
  const next = (await h.act('reopen')).orchestration;
  assert.equal(next.phase, 'ready');
  assert.equal(next.generation, closed.generation + 1);
  assert.equal(h.activations.length, 1);
});

test('F11 原根断点同时核对分支与索引，恢复失败不丢原断点', async t => {
  const h = await fixture(t);
  const git = join(h.root, '.git');
  mkdirSync(git);
  const write = (name, value) => writeFileSync(join(git, name), value);
  write('HEAD', 'ref: refs/heads/main\n');
  write('index', 'index-before');
  const paused = (await h.act('freeze')).orchestration;
  write('HEAD', 'ref: refs/heads/other\n');
  await assert.rejects(h.act('restore'), error('conflict'));
  write('HEAD', 'ref: refs/heads/main\n');
  write('index', 'index-after');
  await assert.rejects(h.act('restore'), error('conflict'));
  assert.equal((await h.view()).orchestration.checkpoint.id, paused.checkpoint.id);
  write('index', 'index-before');
  assert.equal((await h.act('restore')).orchestration.generation, 2);
});

test('F12 指派应答丢失不能放开，原生成员确认终止后可接管，旧写始终被拒', async t => {
  const h = await fixture(t);
  const assign = h.ctx.agentTeams.updateTask;
  h.ctx.agentTeams.updateTask = async (...args) => { await assign(...args); throw Error('response lost'); };
  await h.act('dispatch', { role: 'implement' });
  const row = (await h.view()).records[0];
  assert.equal(row.status, 'uncertain');
  assert.equal(row.committed, row.reserve);
  const child = { id: row.child, parentId: h.lead.id, activity: 'running' };
  h.ctx.subagents.listDescendants = async () => [child];
  await assert.rejects(h.act('takeover'), error('conflict'));
  h.ctx.agentTeams.updateTask = assign;
  child.activity = 'inactive';
  await h.act('takeover');
  assert.equal(h.native.get(row.native).ownerId, h.lead.id);
  const exec = { name: 'edit', agent: h.activations[0].agent, arguments: { file_path: 'source.js' } };
  await assert.rejects(h.hooks.get('tools/execute')(exec, () => assert.fail('接管后不得写入')), error('conflict'));
});

test('F12 重启前写下控制意图，接管仍须查到原子项已停止',async t=>{
  const h=await fixture(t);
  await h.act('dispatch');
  await h.act('pause');
  const record=(await h.view()).records[0];
  const disk=workspaceLedger(h.dshHome,h.root);
  disk.update(d=>{d.coordination.records[0].control={token:'interrupted',action:'pause'};});
  const child={id:record.child,parentId:h.lead.id,activity:'running'};
  h.ctx.subagents.listDescendants=async()=>[child];
  await assert.rejects(h.act('takeover'),error('conflict'));
  child.activity='inactive';
  await h.act('takeover');
  assert.equal(disk.read().coordination.records[0].control,undefined);
  assert.equal(h.native.get(record.native).ownerId,h.lead.id);
});

test('F14 控制意图未回读时收工只记待核，确认后再次清点即可封存', async t => {
  const h = await fixture(t);
  await h.act('dispatch');
  const gate = h.hold(h.ctx.agentTeams, 'updateTask');
  const pausing = h.act('pause');
  await gate.entered;
  try {
    const pending = (await h.act('finish')).orchestration;
    assert.equal(pending.phase, 'pending');
    assert.deepEqual(pending.report.unknown, [h.activations[0].agent.id]);
    await assert.rejects(h.act('takeover'), error('conflict'));
  } finally { gate.resume(); }
  await pausing;
  const closed = (await h.act('finish')).orchestration;
  assert.equal(closed.phase, 'closed');
  assert.deepEqual(closed.report.unknown, []);
});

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
  await assert.rejects(h.act('dispatch', { confirmed: false }), error('confirmation-required'), 'dispatch must require confirmation');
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
  await assert.rejects(h.service.prepare({ ...plan, revision: 1 }), error('conflict'));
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
  assert.ok(h.removed.indexOf('tools/pre-execute') < h.removed.indexOf('guard'));
  assert.equal(h.removed.length, 5);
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
  await assert.rejects(h.service.prepare(revised), error('conflict'));
  await h.act('takeover');
  await h.act('solo');
  assert.equal((await h.view()).solo, task.id);
  await h.service.prepare(revised);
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
  await h.service.prepare({ ...plan, revision:1, tasks:[task,other] });
  for (const extra of [{requested:['two']}, {requested:['one','two']}, {batch:'stale'},
    {taskId:undefined, requested:['two'], batch:'stale'}]) {
    await assert.rejects(h.act('dispatch',extra),error('conflict'));
  }
  assert.equal(h.activations.length,0);
});
