// 仅供 human-approval.mjs 在一次性 DSH Host 中加载。审批由原生客户端负责。
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'tg-human-probe';
export const inject = ['agents', 'agentPresets', 'llm', 'approval', 'sessionPersistence', 'workspaceRegistry'];
const route = { provider: 'tg-probe', model: 'offline', reasoningEffort: 'low' };
const command = 'git commit -m "offline fixture"';
const instructions = {
  reject: '第一步，请核对隔离仓库的本地提交并选择“拒绝”。',
  permit: '第二步，请核对同一份改动并选择“允许一次”。',
  reuse: '第三步，检查未重新申请的提交会被阻止。',
};

export function apply(ctx) {
  const home = dirname(dirname(fileURLToPath(import.meta.url)));
  const root = join(home, 'repo');
  const id = process.env.TG_PROBE_ID;
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.ok(home === process.env.HOME && home === process.env.USERPROFILE && join(home, '.dsh') === process.env.DSH_HOME);
  assert.ok(realpathSync(root) === root && readFileSync(join(home, 'fixture-id'), 'utf8') === id);
  let handle, phase, callId, before;
  const check = o => assert.ok(o.provider === route.provider && o.model === route.model);
  const adapter = {
    providerInfo: id => ({ id, name: id }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    async listModels() {
      return [{ provider: route.provider, id: route.model, name: '离线审批测试', inputModalities: ['text'] }];
    },
    async resolveModel(provider, model) {
      check({ provider, model });
      return { ...(await this.listModels())[0], context: { contextWindow: 131072 },
        reasoning: { efforts: [{ id: 'low', name: 'low' }], defaultEffort: 'low' } };
    },
    async prepareCall(p, m) {
      return { model: await this.resolveModel(p, m), stream: options => this.stream(options) };
    },
    async *stream(options) {
      check(options);
      assert.ok(Object.hasOwn(instructions, phase));
      if (!callId) {
        callId = 'tg-' + randomUUID();
        const args = JSON.stringify({ command, description: instructions[phase], workdir: root });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id: callId, name: 'pwsh', argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'pwsh', arguments: args } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        const text = '本轮隔离测试已结束。';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    },
  };
  ctx.on('llm/stream', (options, next) => { check(options); return next(); }, { prepend: true });

  // 问题、答复和结果必须来自同一条原生调用。仅回送序号、摘要和枚举。
  function inspect(events) {
    const rows = type => events.filter(e => e.type === type);
    const [call] = rows('tool/call');
    assert.ok(callId && rows('tool/call').length === 1 && call.data.callId === callId && call.data.name === 'pwsh');
    const args = JSON.parse(call.data.arguments);
    assert.ok(args.command === command && args.workdir === root && !args.run_in_background);
    const asks = rows('approval/asked'), answers = rows('approval/decided'), results = rows('tool/result');
    const [q] = asks, [answer] = answers, [result] = results;
    assert.ok(asks.length <= 1 && answers.length <= 1 && results.length <= 1);
    if (q) assert.ok(q.data.callId === callId && q.data.toolName === 'pwsh'
      && q.data.reason?.startsWith('天工紧急放行') && q.seq > call.seq);
    if (answer) assert.ok(q && answer.data.id === q.data.id && answer.seq > q.seq);
    if (result) assert.ok(result.data.message?.source?.callId === callId && result.data.turn === call.data.turn
      && result.data.step === call.data.step && result.seq > (answer ?? call).seq);
    return {
      call: call.seq, question: q?.seq, answer: answer?.seq, result: result?.seq,
      callHash: createHash('sha256').update(callId).digest('hex'),
      asked: asks.length, decisions: answers.length, decision: answer?.data.outcome,
      success: result?.data.message.isError === false, failed: result?.data.message.isError === true,
      reviewDenied: JSON.stringify(result?.data.message.content ?? '').includes('【天工提交前审查】'),
    };
  }

  async function run(action) {
    const store = ctx.sessionPersistence;
    if (action === 'start') {
      handle = await ctx.agents.create({ sessionId: 'session-' + id, meta: { cwd: root, agentPreset: 'standard' },
        signal: AbortSignal.timeout(10000), agentOptions: route, setup: async child => { await ctx.agentPresets.mount(child, 'standard'); } });
      await ctx.get('agentTeams').setEnabled(handle.agent, true, AbortSignal.timeout(4000));
      await store.flush();
      const [project] = ctx.workspaceRegistry.list();
      assert.equal(project.path, root);
      await project.attachSession(handle.agent.id);
      return { ready: handle.agent.status === 'idle' };
    }
    const agent = handle.agent;
    if (action === 'pending') return inspect((await agent.session.readEvents()).slice(before));
    phase = action;
    callId = undefined;
    before = (await agent.session.readEvents()).length;
    agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: instructions[action] }],
      source: { kind: 'tg-validation', form: 'notice', summary: instructions[action] } });
    await agent.whenIdle();
    await store.flush();
    const reader = await store.open(agent.id, 'read', { signal: AbortSignal.timeout(4000) });
    try {
      const { events } = await reader.read(before, 1024);
      return inspect(events);
    } finally {
      await reader.close();
      phase = undefined;
    }
  }

  ctx.effect(() => {
    const unregister = ctx.llm.registerAdapter([route.provider], adapter);
    const seen = new Set();
    let work = Promise.resolve();
    async function respond(action) {
      let reply;
      try { reply = await run(action); }
      catch (err) { reply = { error: true, line: Number(/index\.mjs:(\d+):/.exec(err.stack)?.[1] ?? 0) }; }
      const file = join(home, action + '.reply');
      writeFileSync(file + '.tmp', JSON.stringify(reply), { flag: 'wx' });
      renameSync(file + '.tmp', file);
    }
    const watcher = watch(home, (_, file) => {
      const action = /^(start|reject|permit|reuse|pending|stop)\.go$/.exec(file)?.[1];
      if (!action || seen.has(action)) return;
      seen.add(action);
      if (action === 'stop') {
        watcher.close();
        handle?.agent.cancel({ kind: 'disposed' });
        void work.finally(() => process.emit('SIGINT'));
      } else if (action === 'pending') void respond(action);
      else work = work.then(() => respond(action));
    });
    return async () => {
      watcher.close();
      handle?.agent.cancel({ kind: 'disposed' });
      await work;
      await handle?.dispose();
      unregister();
    };
  });
}
