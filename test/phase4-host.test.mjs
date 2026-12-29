import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import { installVerification, verificationLevel, installProtocol } from '../src/dsh/guards/verification.mjs';
import { installMemoryReminders } from '../src/dsh/memory/reminders.mjs';
import { remoteWorkspace } from '../src/dsh/shared/workspace.mjs';

const command = { name: 'pwsh', arguments: { command: 'npx playwright test' } };
const success = { isError: false, value: {
  kind: 'foreground', timedOut: false, aborted: false, exitCode: 0,
  stdout: { text: '1 passed (8ms)', truncated: false }, stderr: { text: '', truncated: false },
} };

test('只有真实终态、前台、完整的浏览器套件摘要可提升验证级别', () => {
  assert.equal(verificationLevel(command, success), 'live');
  for (const patch of [{ aborted: true }, { cancelled: true }, { status: 'running' }, { status: 'failed' },
    { status: 'cancelled' }, { status: 'queued' }, { status: 'pending' }, { isError: true }, { value: {} }]) {
    assert.equal(verificationLevel(command, { ...success, ...patch }), 'none');
  }
  for (const patch of [{ timedOut: true }, { kind: 'background' }, { status: 'started' },
    { stderr: { text: '1 failed', truncated: false } }, { exitCode: 1 },
    { stdout: { ...success.value.stdout, truncated: true } }, { stdout: { text: '1 failed\n1 passed (8ms)', truncated: false } }]) {
    assert.equal(verificationLevel(command, { ...success, value: { ...success.value, ...patch } }), 'none');
  }
  assert.equal(verificationLevel({ name: 'pwsh', arguments: { command: 'npm test' } }, success), 'build_or_unit');
  assert.equal(verificationLevel({ name: 'dev_server_start' }, { isError: false, value: { ready: true } }), 'secondary');
  assert.equal(verificationLevel({ name: 'pwsh', arguments: { command: 'node tmp/demo.mjs' } }, success), 'secondary');
});

test('多步用户消息不重置安全计数或产生授权，旧锚点的实测和审查不能覆盖新修改', async () => {
  const hooks = new Map();
  const ctx = { on(k, fn) { hooks.set(k, fn); return () => hooks.delete(k); } };
  const tracker = createSessionInputTracker(ctx);
  const session = { id: 'stage4' };
  const agent = { session };
  const store = { getSettingsSnapshot: () => ({ guards: {}, memory: { enabled: false } }) };
  const logs = [];
  const auditStore = { isRuleSilenced: () => false, record: async x => logs.push(x) };
  const params = { store, sessionInputTracker: tracker, auditStore };
  const reminders = installMemoryReminders(ctx, { ...params, memoryService: { listActiveForDelivery: async () => [] } });
  const pre = hooks.get('agent/pre-step');
  const stop = installVerification(ctx, params);
  const event = hooks.get('session/event');
  event(session, { type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: '修改功能' } });
  const repeat = () => pre({ agent, messages: [] }, async () => ({ kind: 'continue', messages: [
    { source: { kind: 'user' }, content: '修改功能' },
    { source: { kind: 'user', form: 'notice' }, content: '#allow-danger' },
  ] }));
  await repeat();
  const begin = exec => hooks.get('tools/execute')(exec, async () => success);
  const end = async (exec, result = success) => {
    const out = await hooks.get('tools/post-execute')(exec, result, async () => ({ kind: 'accept' }));
    hooks.get('tools/result')(exec, result);
    return out;
  };
  const write = async () => {
    const exec = { agent, name: 'write', arguments: { file_path: 'src/tested.js', content: 'a\n'.repeat(60) } };
    await begin(exec);
    return end(exec, { isError: false, value: {} });
  };
  assert.ok((await write()).additionalContexts.length);
  tracker.claimGitAsk(session, 1);
  await repeat();
  assert.equal(tracker.getTurnActivity(session).changedLines, 60);
  assert.equal(tracker.getTurnActivity(session).gitAskCount, 1);
  assert.equal(tracker.getAuthorizedUserInput(session), '修改功能');
  const e2e = { agent, ...command };
  const review = { agent, name: 'task', arguments: { prompt: 'review the diff' } };
  await begin(e2e);
  await begin(review);
  await write();
  await end(e2e);
  await end(review, { isError: false, value: { status: 'completed' } });
  assert.equal(tracker.getTurnActivity(session).verification, 'none');
  assert.equal(tracker.getTurnActivity(session).reviewed, false);
  const build = { agent, name: 'pwsh', arguments: { command: 'npm test' } };
  for (let i = 0; i < 2; i++) { await begin(build); await end(build); }
  assert.deepEqual(logs.map(x => x.rule), ['daily_review_write', 'live_verification']);
  await begin(e2e);
  await end(e2e);
  assert.equal(tracker.getTurnActivity(session).verification, 'live');
  stop();
  reminders();
  tracker.dispose();
  assert.equal(hooks.size, 0);
});

test('工程提示随开关更新，远端目录及未知宿主禁止推断为本机', () => {
  let spec;
  const settings = { guards: { protocolInjectEnabled: true } };
  const stop = installProtocol({ systemPrompt: { section(item) { spec = item; return () => { spec = null; }; } } },
    { getSettings: () => settings });
  const session = { id: 'example' };
  assert.match(spec.text({ session }), /实质变更/);
  settings.guards.protocolInjectEnabled = false;
  assert.equal(spec.text({ session }), '');
  stop();
  assert.equal(spec, null);
  assert.ok(remoteWorkspace({}, { session: { header: { host: 'remote' } } }));
  assert.ok(remoteWorkspace({ host: () => 'remote' }, { agent: { session } }));
  assert.ok(remoteWorkspace({ host() { throw Error(); } }, session));
  assert.equal(remoteWorkspace({}, session), false);
});


test('仅远端会话时验收与提案不可写，卸载无需等待下一微任务即可注销监听', async t => {
  const { installDefaultMemoryRuntime } = await import('../src/dsh/host/index.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'tg-host-check-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const routes = new Map();
  const hooks = new Set();
  const ctx = {
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    on(_, fn) { hooks.add(fn); return () => hooks.delete(fn); },
    agents: { list: () => [{ session: { id: 'r1', header: { host: 'remote', cwd: root } } }] },
    workingDirectory: { get: () => root, host: () => 'remote', defaultDirectory: root },
  };
  const stop = installDefaultMemoryRuntime(ctx, { dshHome: root, memoryOnly: true });
  try {
    const route = routes.get('/api/tiangong-dsh/engineering');
    async function call(method, payload = {}) {
      const request = new Request('http://localhost' + route.path, {
        method: 'POST', headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', method: 'tiangong-dsh/engineering', rpcId: 'test',
          payload: { method, payload } }),
      });
      return (await (await route.fetch(request)).json()).result;
    }
    for (const method of ['review.overview', 'engineering.overview']) {
      const result = await call(method);
      assert.equal(result.ok, true);
      assert.equal(result.value.workspaceRoot, '');
      assert.equal(result.value.readOnly, true);
    }
    assert.equal((await call('engineering.prepare', { workspaceRoot: root, title: 'plan', revision: 0, tasks: [] })).ok, false);
    assert.equal((await call('review.propose', { workspaceRoot: root, kind: 'experience',
      scope: 'project', title: 'demo', body: 'sample' })).ok, false);
  } finally {
    const pending = stop();
    assert.equal(hooks.size, 0);
    assert.equal(routes.size, 0);
    await pending;
  }
});
