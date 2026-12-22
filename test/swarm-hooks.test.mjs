import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { DEFAULT_ROUTING } from '../src/core/swarm-routing.mjs';
import { cachedCatalog, extractCatalog, refreshCatalog } from '../src/core/host-catalog.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { readEventWindow } from '../src/core/events.mjs';
import { createDragonPanelRpc } from '../src/sidecar/dragon-panel-rpc.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dr-native-'));
  const ctx = { dataDir: join(root, 'plugin_data', 'dragon-rider'), appDataDir: root, now: Date.now() };
  const payload = { conversationId: 'root', workspaceRoot: root, lastUserInput: '/swarm' };
  const hook = (event, patch = {}, opts = {}) => dispatchHookEvent(event, { ...payload, ...patch }, { ...ctx, ...opts });
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'));
  db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, project_id TEXT, agent_name TEXT, source TEXT, status TEXT)");
  db.exec("INSERT INTO conversation_summaries VALUES ('root', '', 'p', '', '', 'IDLE'),('member','root','p','monitor','','IDLE')");
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const transcript = (id, events, name = 'transcript_full.jsonl') => {
    const dir = join(root, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), events.map(e => JSON.stringify(e)).join('\n'));
  };
  return { ctx, hook, transcript, db };
}

test('PreInvocation 按需下发，去重，在配表变化和上下文压缩后重发，排除自动化与讨论', t => {
  const { ctx, hook, transcript, db } = fixture(t);
  const invoke = (lastUserInput = '/swarm', extra = {}) => hook('PreInvocation', { lastUserInput, ...extra });
  for (const text of ['hello', '不要开启 /swarm', 'do not use /swarm', '解释一下 /swarm', '\x60/swarm\x60']) {
    assert.deepEqual(invoke(text), {});
  }
  assert.deepEqual(invoke('/swarm', { conversationId: 'member' }), {});
  db.exec("UPDATE conversation_summaries SET source='automation' WHERE conversation_id='root'");
  assert.deepEqual(invoke(), {});
  db.exec("UPDATE conversation_summaries SET source='' WHERE conversation_id='root'");
  const message = invoke().injectSteps[0].systemMessage.systemMessage;
  for (const value of Object.values(DEFAULT_ROUTING.roles)) assert.ok(message.includes(value));
  assert.deepEqual(invoke(), {});
  saveSettings({ modules: { quotaGuard: { modelRouting: { roles: { l1Core: 'gemini-4-carbon-high' } } } } }, ctx);
  assert.match(invoke().injectSteps[0].systemMessage.systemMessage, /gemini-4-carbon-high/);
  transcript('root', [{ type: 'COMPACTION' }], 'transcript.jsonl');
  assert.equal(invoke().injectSteps.length, 1);
  assert.deepEqual(invoke(), {});
  db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING' WHERE conversation_id='member'");
  saveSettings({ modules: { quotaGuard: { modelRouting: { autoFillModelByRoleName: true } } } }, ctx);
  assert.equal(invoke('继续').injectSteps.length, 1);
});

test('派工出口透传多键补丁、遵循 deny 优先，敏感参数或模块异常不泄漏、不阻塞宿主', t => {
  const { hook } = fixture(t);
  const toolCall = { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: '[delegate]\nUpdate src/a.js' } };
  const result = hook('PreToolUse', { toolCall });
  assert.equal(result.overwrite.Model, 'Gemini Hydrogen (XHigh)');
  assert.ok(result.overwrite.Prompt.startsWith(toolCall.args.Prompt));
  toolCall.args.Prompt += ' Bearer TESTSECRET1234567890abcdef';
  assert.deepEqual(hook('PreToolUse', { toolCall }), { decision: 'allow' });
  const mod = value => ({ handlers: { PreToolUse: () => value } });
  const modules = [mod({ overwrite: { name: 'abc', flags: [1,2] } }), mod({ overwrite: { model: 'abc' } })];
  assert.deepEqual(hook('PreToolUse', {}, { modules }).overwrite, { name: 'abc', flags: [1,2], model: 'abc' });
  modules.push(mod({ decision: 'deny' }));
  assert.deepEqual(hook('PreToolUse', {}, { modules }), { decision: 'deny' });
  assert.deepEqual(hook('PreToolUse', {}, { modules: [{ handlers: { PreToolUse() { throw Error(); } } }] }), { decision: 'allow' });
  const selfSwitch = { name: 'swarm', args: { action: ' Model ', model: 'gemini-4-neon-high' } };
  assert.equal(hook('PreToolUse', { conversationId: 'member', toolCall: selfSwitch }).decision, 'deny');
});

test('只接受本机宿主目录，过滤不可用项、第三方标签和凭据，刷新后联动面板及派工', async t => {
  const { ctx, hook } = fixture(t);
  const env = { ANTIGRAVITY_LS_ADDRESS: 'localhost:5387', ANTIGRAVITY_CSRF_TOKEN: 'test-only' };
  let calls = 0;
  const fetcher = async (url, init) => {
    calls++;
    assert.equal(init.redirect, 'error');
    assert.match(url, /GetUserStatus$/);
    return { ok: true, json: async () => ({ account: 'UNRELATED', userStatus: { clientModelConfigs: [
      { id: 'gemini-4-carbon', efforts: ['high', 'invalid'] },
      { id: 'gemini-4-neon', disabled: true },
      { modelOrAlias: { model: 'gemini-dynamic-low' }, displayName: 'Gemini Dynamic (Low)' },
      { modelId: 'gemini-mock-low', label: 'Claude Opus' },
      { modelId: 'gemini-danger-high', label: 'Bearer TESTSECRET123456' },
      { id: 'gemini-pro-orchestrator-neon' },
    ] } }) };
  };
  await refreshCatalog(ctx.dataDir, { env: { ...env, ANTIGRAVITY_LS_ADDRESS: 'https://example.org' }, fetcher });
  assert.equal(calls, 0);
  const models = await refreshCatalog(ctx.dataDir, { env, fetcher });
  assert.deepEqual(models.map(m => [m.id, m.efforts]), [['gemini-4-carbon',['high']], ['gemini-dynamic',['low']]]);
  assert.doesNotMatch(readFileSync(join(ctx.dataDir, 'host-models.json'),'utf8'), /TESTSECRET|UNRELATED|test-only/);
  assert.deepEqual(cachedCatalog(ctx.dataDir), models);
  assert.deepEqual(cachedCatalog(ctx.dataDir, Date.now() + 301000), []);
  assert.equal(extractCatalog({ id: 'gemini-4-neon' })[0].efforts.length, 4);
  assert.deepEqual(extractCatalog({ id: 'gemini-lite', efforts: [] })[0].efforts, []);
  const panel = createDragonPanelRpc(ctx);
  assert.deepEqual((await panel.dispatch('panel.getState')).modelCatalog, models);
  const patch = { modules: { quotaGuard: { modelRouting: { roles: { monitor: 'gemini-4-carbon-xhigh' } } } } };
  await assert.rejects(panel.dispatch('panel.saveSettings', { patch }), { code: 'INVALID_PARAMS' });
  await assert.rejects(panel.dispatch('panel.saveSettings', { patch: { ...patch, modelRouting: {} } }), { code: 'INVALID_PARAMS' });
  const toolCall = { name: 'swarm', args: { action: 'add', name: 'api', model: 'gemini-4-carbon-low' } };
  assert.equal(hook('PreToolUse', { toolCall }, { now: Date.now() }).decision, 'deny');
  const old = { roleSwitchEnabled: true, defaultModel: 'codex-choice', defaultReasoningEffort: 'medium' };
  saveSettings({ catRideDragon: old }, ctx);
  patch.modules.quotaGuard.modelRouting.roles.monitor = 'gemini-dynamic-low';
  await panel.dispatch('panel.saveSettings', { patch });
  assert.equal(loadSettings(ctx).modules.catRideDragon.defaultModel, old.defaultModel);
  assert.equal(loadSettings(ctx).modules.catRideDragon.defaultReasoningEffort, 'medium');
  assert.equal(loadSettings(ctx).modules.quotaGuard.modelRouting.roles.monitor, 'gemini-dynamic-low');
});

const add = { id: 'call-1', name: 'swarm', args: {
  action: 'add', name: 'monitor', model: 'gemini-4-neon-high', brief: 'PRIVATE_BRIEF',
} };
const planner = (model, at) => ({ type: 'PLANNER_RESPONSE', status: 'DONE', model, created_at: new Date(at).toISOString() });

test('真实 CLI 格式双层回执与成员实跑核对，不能用旧成员、失败回执或其他调用冒充', async t => {
  const { ctx, hook, transcript } = fixture(t);
  const m = DEFAULT_ROUTING.roles.monitor;
  const run = (event, result) => hook(event, { toolCall: add, result });
  const receipts = () => readEventWindow(ctx).events.filter(e => e.event === 'SwarmReceipt');
  const at = Math.floor(ctx.now / 1000) * 1000;
  transcript('member', [planner(m, at)]);
  const success = { status: 'added', name: 'monitor', model: m, conversation_id: 'member' };
  for (const body of [{ ...success, ok: false }, { ...success, isError: true }, { ...success, status: 'FAILED' }, undefined]) {
    assert.equal(run('PreToolUse').overwrite.model, m);
    run('PostToolUse', body);
    assert.equal(receipts().length, 0);
  }
  const header = 'Created At: ' + new Date(at).toISOString() + '\nCompleted At: ' + new Date(at).toISOString() + '\n';
  const result = { type: 'GENERIC', status: 'DONE', content: header +
    'A pre-tool hook changed the arguments of this tool call before it ran. Changed: model.\n\n' + header + JSON.stringify(success) };
  transcript('root', [{ type: 'PLANNER_RESPONSE', tool_calls: [{ ...add, id: 'other-request' }] }, result]);
  hook('Stop');
  assert.equal(receipts().length, 0);
  transcript('root', [{ type: 'PLANNER_RESPONSE', tool_calls: [add] }, result]);
  hook('Stop'); hook('Stop');
  assert.equal(receipts().length, 1);
  assert.equal(receipts()[0].action, 'verified');
  const panel = createDragonPanelRpc(ctx);
  const { diagnostics } = await panel.dispatch('panel.exportDiagnostics');
  const last = diagnostics.recentEvents.at(-1);
  assert.deepEqual([last.requestedModel, last.routedModel, last.actualModel], [add.args.model, m, m]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_BRIEF|call-1|conversation_id|member/);
  assert.doesNotMatch(readFileSync(join(ctx.dataDir, 'events.jsonl'), 'utf8'), /PRIVATE_BRIEF|call-1/);
});

test('仅以首个已完成成员响应判定偏差，不将后续切换算入首派', t => {
  const { ctx, hook, transcript } = fixture(t);
  transcript('member', [planner('gemini-helium-high', ctx.now), planner(DEFAULT_ROUTING.roles.monitor, ctx.now)]);
  hook('PreToolUse', { toolCall: add });
  hook('PostToolUse', { toolCall: add, result: JSON.stringify({ status: 'added', conversation_id: 'member' }) });
  assert.equal(readEventWindow(ctx).events.at(-1).action, 'mismatch');
});

test('产物钩子实际改写，停用时原样放行，监听包含宿主事件', t => {
  const { ctx } = fixture(t);
  const hooks = JSON.parse(readFileSync('hooks.json', 'utf8'))['dragon-rider'];
  for (const evt of ['PreToolUse', 'PostToolUse']) for (const name of ['swarm', 'invoke_subagent']) {
    assert.match(name, new RegExp(hooks[evt][0].matcher));
  }
  const exec = () => {
    const result = spawnSync(process.execPath, ['dist/hook-dispatch.mjs', 'PreToolUse'], {
      input: JSON.stringify({ toolCall: add }), encoding: 'utf8', env: { ...process.env, PLUGIN_DATA: ctx.dataDir },
    });
    assert.equal(result.status, 0);
    return JSON.parse(result.stdout);
  };
  assert.equal(exec().overwrite.model, DEFAULT_ROUTING.roles.monitor);
  saveSettings({ enabled: false }, ctx);
  assert.deepEqual(exec(), { decision: 'allow' });
});
