import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dispatchHookEvent, runCli } from '../src/hooks/dispatch.mjs';
import { nativeSwarm } from '../src/hooks/native-swarm.mjs';
import { DEFAULT_ROUTING } from '../src/core/swarm-routing.mjs';
import { cachedCatalog, extractCatalog, refreshCatalog } from '../src/core/host-catalog.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { readEventWindow } from '../src/core/events.mjs';
import { readGateway } from '../src/core/gateway-models.mjs';
import { RECEIPT_TIMEOUT_MS } from '../src/core/swarm-receipts.mjs';
import { getStateKey } from '../src/core/state.mjs';
import { createDragonPanelRpc } from '../src/sidecar/dragon-panel-rpc.mjs';
import { parseNodeTestSummary, isTestStatsPassed } from '../scripts/run-magpie-acceptance.mjs';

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

// ======================== 网关态 Hook 全链路测试 ========================

function gatewayFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dr-gw-hook-'));
  const home = join(root, 'home');
  const dataDir = join(root, 'plugin_data', 'dragon-rider');
  const appDataDir = join(root, 'antigravity');
  const legacyPath = join(home, '.antigravity', 'settings.json');
  const modernPath = join(home, '.gemini', 'config', 'config.json');
  const adminSettingsPath = join(root, 'admin', 'admin_settings.json');

  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  db.exec(
    'CREATE TABLE conversation_summaries (' +
    'conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, project_id TEXT, ' +
    'agent_name TEXT, source TEXT, status TEXT, trajectory_type INTEGER DEFAULT 0, ' +
    'raw_summary BLOB, workspace_uris TEXT DEFAULT "", killed INTEGER DEFAULT 0)'
  );
  const addRow = (id, parent = '', agentName = '', status = 'CASCADE_RUN_STATUS_IDLE') => {
    db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, project_id, agent_name, source, status) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, parent, 'gw-proj', agentName, '', status);
  };
  addRow('root', '', '', 'CASCADE_RUN_STATUS_IDLE');
  addRow('member-1', 'root', 'monitor', 'CASCADE_RUN_STATUS_IDLE');
  addRow('member-2', 'root', 'monitor', 'CASCADE_RUN_STATUS_IDLE');
  addRow('member-3', 'root', 'api', 'CASCADE_RUN_STATUS_IDLE');

  t.after(() => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const gatewayOptions = (extra = {}) => ({
    home,
    env: {},
    platform: 'linux',
    adminSettingsPath,
    ...extra,
  });

  const writeModern = (doc) => {
    mkdirSync(join(modernPath, '..'), { recursive: true });
    writeFileSync(modernPath, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2), 'utf8');
  };
  const writeLegacy = (doc) => {
    mkdirSync(join(legacyPath, '..'), { recursive: true });
    writeFileSync(legacyPath, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2), 'utf8');
  };
  const clearGatewayFiles = () => {
    rmSync(legacyPath, { force: true });
    rmSync(modernPath, { force: true });
  };

  writeModern({
    gateway: { enabled: true },
    models: {
      defaultModelId: 'cloud/core:high',
      listSource: 'http://127.0.0.1:1/v1/models?format=antigravity',
      tiers: {
        pro: ['cloud/core:high'],
        flash: ['cloud/fast:max'],
        flashLite: ['cloud/lite:low'],
      },
    },
  });

  saveSettings({
    modules: {
      quotaGuard: {
        gatewayRouting: {
          roles: {
            l1Core: 'cloud/core:high',
            codeReviewer: 'cloud/core:high',
            lightReviewer: 'cloud/fast:max',
            visualReviewer: 'cloud/core:high',
            l2Worker: 'cloud/fast:max',
            fixer: 'cloud/fast:max',
            monitor: 'cloud/lite:low',
          },
          researchSubagentModel: 'cloud/lite:low',
          workflowModel: '',
        },
      },
    },
  }, { dataDir, gatewayOptions: gatewayOptions() });

  const baseNow = 1_796_000_000_000;
  const basePayload = { conversationId: 'root', workspaceRoot: root, lastUserInput: '/swarm' };
  const hook = (event, patch = {}, opts = {}) => dispatchHookEvent(
    event,
    { ...basePayload, ...patch },
    { dataDir, appDataDir, now: baseNow, gatewayOptions: gatewayOptions(), ...opts }
  );

  const transcript = (id, events, name = 'transcript_full.jsonl') => {
    const dir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  };

  const pendingItems = (convId = 'root') => {
    const h = createHash('sha256').update(String(convId)).digest('hex').slice(0, 16);
    return getStateKey(`${h}::swarmPending`, { dataDir, now: baseNow })?.items || [];
  };

  return {
    root,
    home,
    dataDir,
    appDataDir,
    baseNow,
    gatewayOptions,
    writeModern,
    writeLegacy,
    clearGatewayFiles,
    hook,
    transcript,
    pendingItems,
  };
}

test('网关模式 PreInvocation 角色表去重，在档位改绑、来源未确认、切回原生及压缩后重发', t => {
  const f = gatewayFixture(t);
  const first = f.hook('PreInvocation');
  assert.equal(first.injectSteps.length, 1);
  const msg1 = first.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg1, /网关模式仅允许下发档位：pro、flash、flash_lite、inherit/);
  assert.match(msg1, /monitor \/ narrator flash_lite（cloud\/lite:low）/);

  // 配置未变：去重静默
  assert.deepEqual(f.hook('PreInvocation'), {});

  // 宿主档位改绑 A -> B（导致 monitor 失绑暂停）：必须重发更新表
  f.writeModern({
    gateway: { enabled: true },
    models: {
      tiers: {
        pro: ['cloud/core:high'],
        flash: ['cloud/fast:max'],
        flashLite: ['cloud/other:low'],
      },
    },
  });
  const afterRebind = f.hook('PreInvocation');
  assert.equal(afterRebind.injectSteps.length, 1);
  assert.match(afterRebind.injectSteps[0].systemMessage.systemMessage, /monitor \/ narrator 暂停（未绑定：cloud\/lite:low）/);
  assert.deepEqual(f.hook('PreInvocation'), {});

  // 双文件冲突触发 unconfirmed：必须重发来源未确认诊断表
  f.writeLegacy({
    gateway: { enabled: true },
    models: { tiers: { pro: ['cloud/legacy:high'] } },
  });
  const unconfirmed = f.hook('PreInvocation');
  assert.equal(unconfirmed.injectSteps.length, 1);
  assert.match(unconfirmed.injectSteps[0].systemMessage.systemMessage, /网关配置来源未确认/);
  assert.deepEqual(f.hook('PreInvocation'), {});

  // 关闭网关恢复原生模式：必须重发原生模型表
  f.clearGatewayFiles();
  const nativeMsg = f.hook('PreInvocation').injectSteps[0].systemMessage.systemMessage;
  assert.match(nativeMsg, /gemini-4-hydrogen-low/);
  assert.doesNotMatch(nativeMsg, /网关模式仅允许下发档位/);
  assert.deepEqual(f.hook('PreInvocation'), {});

  // 上下文压缩后同配置重发
  f.transcript('root', [{ type: 'COMPACTION' }], 'transcript.jsonl');
  assert.equal(f.hook('PreInvocation').injectSteps.length, 1);
  assert.deepEqual(f.hook('PreInvocation'), {});
});

test('网关模式 PreToolUse 改写与显式 deny（绝不静默放行），透传 callerModel 并清洗凭据', t => {
  const f = gatewayFixture(t);

  // 强制改写 monitor 并记录 callerModel
  const rewritten = f.hook('PreToolUse', {
    callerModel: 'cloud/core:high',
    toolCall: { id: 'gw-c1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro', brief: 'watch' } },
  });
  assert.equal(rewritten.decision, 'allow');
  assert.deepEqual(rewritten.overwrite, { model: 'flash_lite' });
  const route1 = readEventWindow({ dataDir: f.dataDir }).events.find(e => e.event === 'SwarmRoute');
  assert.equal(route1.mode, 'gateway');
  assert.equal(route1.action, 'rewrite');
  assert.equal(route1.rule, 'enforce_monitor_model');
  assert.equal(route1.tier, 'pro');
  assert.equal(route1.finalTier, 'flash_lite');
  assert.equal(route1.expectedModel, 'cloud/lite:low');
  assert.equal(route1.callerModel, 'cloud/core:high');
  assert.equal(f.pendingItems().length, 1);

  // 非法供应商 ID、大小写冲突、独立强度、tasks 越权全部显式 deny 且不写待核验快照
  const denyCalls = [
    { id: 'gw-d1', name: 'swarm', args: { action: 'add', name: 'dev', model: 'cloud/core:high' } },
    { id: 'gw-d2', name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', Model: 'flash' } },
    { id: 'gw-d3', name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', effort: 'high' } },
    { id: 'gw-d4', name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', tasks: [{ Model: 'cloud/core:high' }] } },
    { id: 'gw-d5', name: 'invoke_subagent', args: { TypeName: 'research', Model: 'Gemini Helium (High)' } },
  ];
  for (const toolCall of denyCalls) {
    const res = f.hook('PreToolUse', { callerModel: 'sk-ant-secret1234567890abcdef', toolCall });
    assert.equal(res.decision, 'deny', JSON.stringify(toolCall));
    assert.ok(res.reason, JSON.stringify(toolCall));
  }
  // 失绑与多档歧义强制路由显式 deny
  f.writeModern({
    gateway: { enabled: true },
    models: { tiers: { pro: ['cloud/lite:low'], flash: ['cloud/lite:low'] } },
  });
  const ambigDeny = f.hook('PreToolUse', {
    toolCall: { id: 'gw-d6', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
  });
  assert.equal(ambigDeny.decision, 'deny');
  assert.match(ambigDeny.reason, /多个宿主档位/);

  // 被拒绝调用均不得新增待核验快照，且凭据 callerModel 绝不落盘
  assert.equal(f.pendingItems().length, 1);
  const rawEvents = readFileSync(join(f.dataDir, 'events.jsonl'), 'utf8');
  assert.doesNotMatch(rawEvents, /sk-ant-secret/);
  const ambigEvent = readEventWindow({ dataDir: f.dataDir }).events.find(e => e.rule === 'gateway_model_unbound');
  assert.equal(ambigEvent.action, 'deny');
  assert.deepEqual(ambigEvent.ambiguousTiers, ['pro', 'flash']);
});

test('多模块 Hook 合并、出站脱敏与单次固定快照（避免重复记账）', t => {
  const f = gatewayFixture(t);

  // 1. 后续模块覆盖 overwrite.model 为 pro：最终合并后快照固定为 pro -> cloud/core:high，且仅记 1 次
  const overrideMod = {
    id: 'test-override',
    handlers: { PreToolUse: () => ({ decision: 'allow', overwrite: { model: 'pro' } }) },
  };
  const res1 = f.hook('PreToolUse', {
    toolCall: { id: 'merge-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'flash' } },
  }, { modules: [nativeSwarm, overrideMod] });
  assert.equal(res1.decision, 'allow');
  assert.deepEqual(res1.overwrite, { model: 'pro' });
  const routes1 = readEventWindow({ dataDir: f.dataDir }).events.filter(e => e.event === 'SwarmRoute');
  assert.equal(routes1.length, 1);
  assert.equal(routes1[0].finalTier, 'pro');
  assert.equal(routes1[0].expectedModel, 'cloud/core:high');
  assert.equal(f.pendingItems().length, 1);
  assert.equal(f.pendingItems()[0].finalTier, 'pro');
  assert.equal(f.pendingItems()[0].expectedModel, 'cloud/core:high');

  // 2. 后续模块注入凭据导致出站脱敏丢弃 overwrite：最终无 overwrite，快照回落至宿主实际执行的原参数 flash
  const taintedMod = {
    id: 'test-taint',
    handlers: { PreToolUse: () => ({ decision: 'allow', overwrite: { brief: 'Bearer TESTSECRET1234567890abcdef' } }) },
  };
  const res2 = f.hook('PreToolUse', {
    toolCall: { id: 'merge-2', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'flash' } },
  }, { modules: [nativeSwarm, taintedMod] });
  assert.equal(res2.decision, 'allow');
  assert.equal(res2.overwrite, undefined);
  const snap2 = f.pendingItems().at(-1);
  assert.equal(snap2.finalTier, 'flash');
  assert.equal(snap2.expectedModel, 'cloud/fast:max');
  assert.doesNotMatch(readFileSync(join(f.dataDir, 'events.jsonl'), 'utf8'), /TESTSECRET1234567890abcdef/);

  // 3. 后续模块返回 deny：最终 deny，记为 action=deny 且不写待核验快照
  const denyMod = {
    id: 'test-deny',
    handlers: { PreToolUse: () => ({ decision: 'deny', reason: 'blocked-by-policy' }) },
  };
  const beforePendingCount = f.pendingItems().length;
  const res3 = f.hook('PreToolUse', {
    toolCall: { id: 'merge-3', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
  }, { modules: [nativeSwarm, denyMod] });
  assert.equal(res3.decision, 'deny');
  assert.match(res3.reason, /blocked-by-policy/);
  assert.equal(f.pendingItems().length, beforePendingCount);
  const denyEvent = readEventWindow({ dataDir: f.dataDir }).events.at(-1);
  assert.equal(denyEvent.event, 'SwarmRoute');
  assert.equal(denyEvent.action, 'deny');
  assert.equal(denyEvent.finalTier, undefined);
  assert.equal(denyEvent.expectedModel, undefined);

  // 3b. [delegate] 含凭据时 nativeSwarm 丢弃含 Model 改写的 overwrite，不泄漏凭据，快照回落至宿主实际执行的原档位 flash
  saveSettings({ modules: { quotaGuard: { gatewayRouting: { roles: { l2Worker: 'cloud/core:high' } } } } }, {
    dataDir: f.dataDir,
    gatewayOptions: f.gatewayOptions(),
  });
  const delegateSecret = f.hook('PreToolUse', {
    toolCall: {
      id: 'merge-3b',
      name: 'invoke_subagent',
      args: { TypeName: 'self', Model: 'flash', Prompt: '[delegate]\nBearer TESTSECRET1234567890abcdef' },
    },
  });
  assert.deepEqual(delegateSecret, { decision: 'allow' });
  assert.equal(f.pendingItems().length, beforePendingCount + 1);
  assert.equal(f.pendingItems().at(-1).finalTier, 'flash');
  assert.equal(f.pendingItems().at(-1).expectedModel, 'cloud/fast:max');
  assert.doesNotMatch(readFileSync(join(f.dataDir, 'events.jsonl'), 'utf8'), /TESTSECRET1234567890abcdef/);

  // 4. 直接单独调用 nativeSwarm.handlers.PreToolUse（不经 dispatch.mjs，无 deferReceiptRecord）仍正常单次记账
  const gw = readGateway(f.gatewayOptions());
  const settings = loadSettings({ dataDir: f.dataDir, gateway: gw });
  const directOut = nativeSwarm.handlers.PreToolUse(
    { conversationId: 'root', toolCall: { id: 'direct-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } } },
    { dataDir: f.dataDir, appDataDir: f.appDataDir, now: f.baseNow, settings, gateway: gw, catalog: [] }
  );
  assert.deepEqual(directOut.overwrite, { model: 'flash_lite' });
  assert.equal(f.pendingItems().length, beforePendingCount + 2);
});

test('意外异常 Fail-Open 不计作路由成功也不写入待核验快照，规则拒绝仍完整返回 deny', t => {
  const f = gatewayFixture(t);

  // 1. 触发 nativeSwarm 内部意外异常（args.action getter 抛错）
  const throwingArgs = { name: 'monitor', model: 'pro' };
  Object.defineProperty(throwingArgs, 'action', {
    enumerable: true,
    get() { throw new Error('unexpected_runtime_boom'); },
  });
  const failOpenRes = f.hook('PreToolUse', {
    toolCall: { id: 'err-1', name: 'swarm', args: throwingArgs },
  });
  assert.deepEqual(failOpenRes, { decision: 'allow' });
  assert.equal(readEventWindow({ dataDir: f.dataDir }).events.filter(e => e.event === 'SwarmRoute').length, 0);
  assert.equal(f.pendingItems().length, 0);

  // 2. 对比明确的规则拒绝（如 unconfirmed 强制路由）：绝不吞掉，必须完整返回 deny + reason
  f.writeModern('{');
  const ruleDeny = f.hook('PreToolUse', {
    toolCall: { id: 'rule-deny-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
  });
  assert.equal(ruleDeny.decision, 'deny');
  assert.ok(ruleDeny.reason);
  const routeEvents = readEventWindow({ dataDir: f.dataDir }).events.filter(e => e.event === 'SwarmRoute');
  assert.equal(routeEvents.length, 1);
  assert.equal(routeEvents[0].action, 'deny');
  assert.equal(routeEvents[0].rule, 'gateway_model_unbound');
  assert.equal(f.pendingItems().length, 0);
});

test('网关派工改绑 A->B 与关网关后经 PostToolUse/Stop 精确产出 verified / mismatch / unverifiable', t => {
  const f = gatewayFixture(t);
  const call1 = { id: 'e2e-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro', brief: 'b1' } };
  const call2 = { id: 'e2e-2', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro', brief: 'b2' } };
  const call3 = { id: 'e2e-3', name: 'swarm', args: { action: 'add', name: 'api', model: 'inherit', brief: 'b3' } };

  // 派工 1 与 2 均冻结 expectedModel = cloud/lite:low；派工 3 允许 inherit 透传（expectedModel = ''）
  assert.deepEqual(f.hook('PreToolUse', { toolCall: call1 }).overwrite, { model: 'flash_lite' });
  assert.deepEqual(f.hook('PreToolUse', { toolCall: call2 }).overwrite, { model: 'flash_lite' });
  saveSettings({ modules: { quotaGuard: { modelRouting: { requireExplicitSwarmModel: false } } } }, {
    dataDir: f.dataDir,
    gatewayOptions: f.gatewayOptions(),
  });
  assert.equal(f.hook('PreToolUse', { toolCall: call3 }).decision, 'allow');
  assert.equal(f.pendingItems().length, 3);

  // 成员 1 实际运行冻结的 A（cloud/lite:low），成员 2 实际运行漂移后的 B（cloud/rebound:high），成员 3 运行 cloud/core:high
  f.transcript('member-1', [planner('cloud/lite:low', f.baseNow + 1000)]);
  f.transcript('member-2', [planner('cloud/rebound:high', f.baseNow + 1000)]);
  f.transcript('member-3', [planner('cloud/core:high', f.baseNow + 1000)]);

  // 先改绑 A -> B，检验 call1 仍按冻结的 A 判 verified
  f.writeModern({
    gateway: { enabled: true },
    models: { tiers: { pro: ['cloud/core:high'], flash: ['cloud/fast:max'], flashLite: ['cloud/rebound:high'] } },
  });
  f.hook('PostToolUse', {
    toolCall: call1,
    result: JSON.stringify({ status: 'added', name: 'monitor', model: 'flash_lite', conversation_id: 'member-1' }),
  }, { now: f.baseNow + 2000 });

  // 再彻底关闭网关，检验 call2 仍按冻结的 A 判 mismatch（observed = B），call3 判 unverifiable(inherit_unknown_caller)
  f.clearGatewayFiles();
  f.hook('PostToolUse', {
    toolCall: call2,
    result: JSON.stringify({ status: 'added', name: 'monitor', model: 'flash_lite', conversation_id: 'member-2' }),
  }, { now: f.baseNow + 3000 });
  f.hook('PostToolUse', {
    toolCall: call3,
    result: JSON.stringify({ status: 'added', name: 'api', model: 'inherit', conversation_id: 'member-3' }),
  }, { now: f.baseNow + 4000 });
  f.hook('Stop', {}, { now: f.baseNow + 5000 });

  const receipts = readEventWindow({ dataDir: f.dataDir }).events.filter(e => e.event === 'SwarmReceipt');
  assert.equal(receipts.length, 3);
  const byStatus = new Map(receipts.map(r => [r.receiptStatus, r]));
  assert.equal(byStatus.get('verified').expectedModel, 'cloud/lite:low');
  assert.equal(byStatus.get('verified').observedModel, 'cloud/lite:low');
  assert.equal(byStatus.get('mismatch').expectedModel, 'cloud/lite:low');
  assert.equal(byStatus.get('mismatch').observedModel, 'cloud/rebound:high');
  assert.equal(byStatus.get('unverifiable').unverifiableReason, 'inherit_unknown_caller');
  assert.equal(byStatus.get('unverifiable').observedModel, 'cloud/core:high');

  // 超时未回执经 Stop 结案为 unverifiable(receipt_expired)
  f.writeModern({
    gateway: { enabled: true },
    models: { tiers: { pro: ['cloud/core:high'], flash: ['cloud/fast:max'], flashLite: ['cloud/lite:low'] } },
  });
  const callExp = { id: 'e2e-exp', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } };
  assert.deepEqual(f.hook('PreToolUse', { toolCall: callExp }).overwrite, { model: 'flash_lite' });
  f.hook('Stop', {}, { now: f.baseNow + RECEIPT_TIMEOUT_MS + 1000 });
  const expired = readEventWindow({ dataDir: f.dataDir }).events.find(e => e.unverifiableReason === 'receipt_expired');
  assert.equal(expired.receiptStatus, 'unverifiable');
  assert.equal(expired.mode, 'gateway');
});

test('Hook 全程零 CLI 与零网络调用：网关 confirmed/unconfirmed 跳过原生 refreshCatalog，原生模式仍正常刷新', async t => {
  const f = gatewayFixture(t);

  // 静态源码门禁：派工 Hook 与调度器绝不引用或调用 refreshGatewayCatalog / readDesktopIds / magpie
  for (const rel of ['src/hooks/native-swarm.mjs', 'src/hooks/dispatch.mjs']) {
    const src = readFileSync(rel, 'utf8');
    assert.doesNotMatch(src, /\b(?:refreshGatewayCatalog|readDesktopIds|execFile|execFileSync|spawn|spawnSync|magpie)\b/, rel);
  }

  // 拦截 globalThis.fetch 确保全链路零网络请求
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('hook_must_never_call_network');
  };
  t.after(() => { globalThis.fetch = origFetch; });

  // 1. 网关 confirmed 态：dispatchHookEvent 全事件 + runCli 均零 fetch / 零 refreshCatalog
  f.hook('PreInvocation');
  f.hook('PreToolUse', {
    toolCall: { id: 'zero-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
  });
  f.hook('PostToolUse', {
    toolCall: { id: 'zero-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
    result: JSON.stringify({ status: 'added', name: 'monitor', model: 'flash_lite', conversation_id: 'member-1' }),
  });
  f.hook('Stop');

  let refreshCalls = 0;
  const runCliCase = async (eventName, payloadObj, extraOpts = {}) => {
    let stdout = '';
    await runCli(eventName, {
      stdinText: JSON.stringify(payloadObj),
      writeStdout: (s) => { stdout += s; },
      dataDir: f.dataDir,
      appDataDir: f.appDataDir,
      env: { ...process.env, ANTIGRAVITY_CSRF_TOKEN: 'test-token', ANTIGRAVITY_LS_ADDRESS: 'localhost:5387' },
      gatewayOptions: f.gatewayOptions(),
      refreshCatalogFn: async () => { refreshCalls += 1; return []; },
      ...extraOpts,
    });
    return JSON.parse(stdout);
  };

  const gwPreTool = await runCliCase('PreToolUse', {
    conversationId: 'root',
    workspaceRoot: f.root,
    toolCall: { id: 'cli-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
  });
  assert.deepEqual(gwPreTool.overwrite, { model: 'flash_lite' });
  assert.equal(refreshCalls, 0);
  assert.equal(fetchCalls, 0);

  // 2. 网关 unconfirmed 态：runCli 同样跳过原生 refreshCatalog HTTP 请求
  f.writeModern('{');
  const unconfPreTool = await runCliCase('PreToolUse', {
    conversationId: 'root',
    workspaceRoot: f.root,
    toolCall: { id: 'cli-2', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
  });
  assert.equal(unconfPreTool.decision, 'deny');
  assert.equal(refreshCalls, 0);
  assert.equal(fetchCalls, 0);

  // 3. 切回原生模式（网关 disabled）：runCli 在缓存为空且带 CSRF token 时正常触发 refreshCatalog
  f.clearGatewayFiles();
  const nativePreTool = await runCliCase('PreToolUse', {
    conversationId: 'root',
    workspaceRoot: f.root,
    toolCall: { id: 'cli-3', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'gemini-4-neon-high' } },
  });
  assert.deepEqual(nativePreTool.overwrite, { model: DEFAULT_ROUTING.roles.monitor });
  assert.equal(refreshCalls, 1);
  assert.equal(fetchCalls, 0);
});

test('gemini- 前缀拼接及空格/+ 分隔凭据段的 callerModel 在网关与原生双模式（allow/deny）均拦截，不穿透写入 events.jsonl 与待核验快照', t => {
  const f = gatewayFixture(t);
  const secrets = [
    'gemini-sk-ant-secret1234567890abcdef',
    'gemini-xoxb-1234567890abcdef',
    'Gemini SK-ANT-api03-1234567890abcdefghijklmnop',
    'gemini sk-ant-secret1234567890abcdef',
    'cloud/model+SK-ANT-api03-1234567890abcdefghijklmnop',
  ];

  // 1. 网关模式：allow（产生 SwarmRoute 与待核验快照）与 deny（产生 SwarmRoute）均绝不落盘凭据段 callerModel
  for (const [idx, secret] of secrets.entries()) {
    const allowRes = f.hook('PreToolUse', {
      callerModel: secret,
      toolCall: { id: `cred-gw-allow-${idx}`, name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
    });
    assert.equal(allowRes.decision, 'allow');
    assert.deepEqual(allowRes.overwrite, { model: 'flash_lite' });

    const denyRes = f.hook('PreToolUse', {
      callerModel: secret,
      toolCall: { id: `cred-gw-deny-${idx}`, name: 'swarm', args: { action: 'add', name: 'dev', model: 'cloud/core:high' } },
    });
    assert.equal(denyRes.decision, 'deny');
    assert.ok(denyRes.reason);
  }

  // 2. 原生模式：关闭网关后同样覆盖 allow 与 deny 路径，绝不经空格归一化或 + 分隔穿透落盘
  f.clearGatewayFiles();
  for (const [idx, secret] of secrets.entries()) {
    const allowRes = f.hook('PreToolUse', {
      callerModel: secret,
      toolCall: { id: `cred-native-allow-${idx}`, name: 'swarm', args: { action: 'add', name: 'monitor', model: 'gemini-4-neon-high' } },
    });
    assert.equal(allowRes.decision, 'allow');
    assert.deepEqual(allowRes.overwrite, { model: DEFAULT_ROUTING.roles.monitor });

    const denyRes = f.hook('PreToolUse', {
      callerModel: secret,
      toolCall: { id: `cred-native-deny-${idx}`, name: 'swarm', args: { action: 'add', name: 'dev', model: 'gemini-4-carbon-xhigh' } },
    });
    assert.equal(denyRes.decision, 'deny');
    assert.ok(denyRes.reason);
  }

  const routes = readEventWindow({ dataDir: f.dataDir }).events.filter(e => e.event === 'SwarmRoute');
  assert.equal(routes.length, secrets.length * 4);
  for (const ev of routes) {
    assert.equal(ev.callerModel, undefined);
  }

  const pending = f.pendingItems();
  assert.equal(pending.length, secrets.length * 2);
  for (const snap of pending) {
    assert.equal(snap.callerModel, '');
  }

  const rawEvents = readFileSync(join(f.dataDir, 'events.jsonl'), 'utf8');
  const stateDir = join(f.dataDir, 'state');
  const stateFiles = readdirSync(stateDir).filter(name => name.endsWith('.json'));
  assert.ok(stateFiles.length > 0);
  const rawStates = stateFiles.map(name => readFileSync(join(stateDir, name), 'utf8')).join('\n');

  for (const secret of secrets) {
    const variants = new Set([secret, secret.toLowerCase(), secret.toLowerCase().replace(/ +/g, '-')]);
    for (const needle of variants) {
      assert.equal(rawEvents.includes(needle), false, `events.jsonl leaked ${needle}`);
      assert.equal(rawStates.includes(needle), false, `state json leaked ${needle}`);
    }
  }
});

test('天工启用待命态下 dispatchHookEvent 与 runCli 既不读取网关配置也不调用 refreshCatalog', async t => {
  const f = gatewayFixture(t);
  const configDir = join(f.root, 'host-config');
  const tgPluginDir = join(configDir, 'plugins', 'tiangong');
  mkdirSync(tgPluginDir, { recursive: true });
  writeFileSync(join(tgPluginDir, 'plugin.json'), JSON.stringify({ name: 'tiangong' }), 'utf8');
  const configJsonPath = join(configDir, 'config.json');
  const setTianGongEnabled = (enabled) => {
    writeFileSync(configJsonPath, JSON.stringify({ plugins: { tiangong: { enabled } } }), 'utf8');
  };

  let gatewayOptionReads = 0;
  const baseGwOpts = f.gatewayOptions();
  const makeTrackedGatewayOptions = () => ({
    get home() { gatewayOptionReads += 1; return baseGwOpts.home; },
    get env() { gatewayOptionReads += 1; return baseGwOpts.env; },
    get platform() { gatewayOptionReads += 1; return baseGwOpts.platform; },
    get adminSettingsPath() { gatewayOptionReads += 1; return baseGwOpts.adminSettingsPath; },
  });

  // 正向对照：天工关闭（龙骑士活跃）时确实读取网关配置
  setTianGongEnabled(false);
  const activeRes = f.hook(
    'PreToolUse',
    { toolCall: { id: 'probe-active', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } } },
    { configDir, gatewayOptions: makeTrackedGatewayOptions() }
  );
  assert.deepEqual(activeRes.overwrite, { model: 'flash_lite' });
  assert.ok(gatewayOptionReads > 0);

  // 待命态：天工启用 -> dispatchHookEvent 与 runCli 均零网关配置读取、零 refreshCatalog
  setTianGongEnabled(true);
  gatewayOptionReads = 0;
  let refreshCalls = 0;

  assert.deepEqual(
    f.hook('PreInvocation', { lastUserInput: '/swarm' }, { configDir, gatewayOptions: makeTrackedGatewayOptions() }),
    {}
  );
  assert.deepEqual(
    f.hook(
      'PreToolUse',
      { toolCall: { id: 'passive-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } } },
      { configDir, gatewayOptions: makeTrackedGatewayOptions() }
    ),
    { decision: 'allow' }
  );
  assert.equal(gatewayOptionReads, 0);

  for (const [eventName, payloadObj, expected] of [
    ['PreInvocation', { conversationId: 'root', workspaceRoot: f.root, lastUserInput: '/swarm' }, {}],
    [
      'PreToolUse',
      {
        conversationId: 'root',
        workspaceRoot: f.root,
        toolCall: { id: 'passive-cli-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
      },
      { decision: 'allow' },
    ],
  ]) {
    let stdout = '';
    await runCli(eventName, {
      stdinText: JSON.stringify(payloadObj),
      writeStdout: (s) => { stdout += s; },
      dataDir: f.dataDir,
      appDataDir: f.appDataDir,
      configDir,
      env: { ...process.env, ANTIGRAVITY_CSRF_TOKEN: 'test-token', ANTIGRAVITY_LS_ADDRESS: 'localhost:5387' },
      gatewayOptions: makeTrackedGatewayOptions(),
      refreshCatalogFn: async () => { refreshCalls += 1; return []; },
    });
    assert.deepEqual(JSON.parse(stdout), expected);
  }
  assert.equal(gatewayOptionReads, 0);
  assert.equal(refreshCalls, 0);
});

test('插件停用态（enabled: false）下 runCli 零网关读取、零 refreshCatalog', async t => {
  const f = gatewayFixture(t);
  let gatewayOptionReads = 0;
  let refreshCalls = 0;
  const baseGwOpts = f.gatewayOptions();
  const makeTrackedGatewayOptions = () => ({
    get home() { gatewayOptionReads += 1; return baseGwOpts.home; },
    get env() { gatewayOptionReads += 1; return baseGwOpts.env; },
    get platform() { gatewayOptionReads += 1; return baseGwOpts.platform; },
    get adminSettingsPath() { gatewayOptionReads += 1; return baseGwOpts.adminSettingsPath; },
  });

  const runCliProbe = async (eventName, payloadObj) => {
    let stdout = '';
    await runCli(eventName, {
      stdinText: JSON.stringify(payloadObj),
      writeStdout: (s) => { stdout += s; },
      dataDir: f.dataDir,
      appDataDir: f.appDataDir,
      env: { ...process.env, ANTIGRAVITY_CSRF_TOKEN: 'test-token', ANTIGRAVITY_LS_ADDRESS: 'localhost:5387' },
      gatewayOptions: makeTrackedGatewayOptions(),
      refreshCatalogFn: async () => { refreshCalls += 1; return []; },
    });
    return JSON.parse(stdout);
  };

  // 正向对照：启用态 + 原生模式且无缓存时，runCli 确实读取网关并触发 refreshCatalog
  f.clearGatewayFiles();
  const enabledRes = await runCliProbe('PreToolUse', {
    conversationId: 'root',
    workspaceRoot: f.root,
    toolCall: { id: 'enabled-probe-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'gemini-4-neon-high' } },
  });
  assert.deepEqual(enabledRes.overwrite, { model: DEFAULT_ROUTING.roles.monitor });
  assert.ok(gatewayOptionReads > 0);
  assert.equal(refreshCalls, 1);

  // 停用态（enabled: false）：无论是网关态还是原生态，PreInvocation 与 PreToolUse 均零网关读取、零 refreshCatalog
  saveSettings({ enabled: false }, { dataDir: f.dataDir });
  gatewayOptionReads = 0;
  refreshCalls = 0;

  const cases = [
    ['PreInvocation', { conversationId: 'root', workspaceRoot: f.root, lastUserInput: '/swarm' }, {}],
    [
      'PreToolUse',
      {
        conversationId: 'root',
        workspaceRoot: f.root,
        toolCall: { id: 'disabled-cli-1', name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
      },
      { decision: 'allow' },
    ],
    [
      'PreToolUse',
      {
        conversationId: 'root',
        workspaceRoot: f.root,
        toolCall: { id: 'disabled-cli-2', name: 'invoke_subagent', args: { TypeName: 'research', Model: 'pro' } },
      },
      { decision: 'allow' },
    ],
  ];

  // 原生态停用检查
  for (const [eventName, payloadObj, expected] of cases) {
    assert.deepEqual(await runCliProbe(eventName, payloadObj), expected);
  }
  assert.equal(gatewayOptionReads, 0);
  assert.equal(refreshCalls, 0);

  // 恢复网关文件后的网关态停用检查
  f.writeModern({
    gateway: { enabled: true },
    models: {
      tiers: {
        pro: ['cloud/core:high'],
        flash: ['cloud/fast:max'],
        flashLite: ['cloud/lite:low'],
      },
    },
  });
  for (const [eventName, payloadObj, expected] of cases) {
    assert.deepEqual(await runCliProbe(eventName, payloadObj), expected);
  }
  assert.equal(gatewayOptionReads, 0);
  assert.equal(refreshCalls, 0);
});

test('run-magpie-acceptance 多批次 node --test 汇总全量解析与逐批严检', () => {
  const formatBlock = ({ prefix = 'ℹ', tests, pass, fail = 0, cancelled = 0, skipped = 0, todo = 0, omit = [] }) => {
    const rows = [
      ['tests', tests],
      ['suites', 0],
      ['pass', pass],
      ['fail', fail],
      ['cancelled', cancelled],
      ['skipped', skipped],
      ['todo', todo],
      ['duration_ms', 12.34],
    ];
    return rows
      .filter(([key]) => !omit.includes(key))
      .map(([key, val]) => `${prefix} ${key} ${val}`)
      .join('\n');
  };

  // 1. 两批全绿（混用 ANSI 与 # 前缀）：累加计数且通过严检
  const twoGreen = [
    `\x1b[34m${formatBlock({ prefix: 'ℹ', tests: 12, pass: 12 })}\x1b[39m`,
    '--- batch 2 ---',
    formatBlock({ prefix: '#', tests: 5, pass: 5 }),
  ].join('\n');
  const greenStats = parseNodeTestSummary(twoGreen);
  assert.deepEqual(greenStats, {
    parsed: true,
    batchCount: 2,
    allBatchesPassed: true,
    tests: 17,
    pass: 17,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  });
  assert.equal(isTestStatsPassed(greenStats), true);

  // 2. 第一批 skipped: 1 + 第二批全绿：严检判失败，并准确汇总两批计数
  const firstSkipped = [
    formatBlock({ tests: 10, pass: 9, skipped: 1 }),
    formatBlock({ tests: 5, pass: 5 }),
  ].join('\n');
  const skippedStats = parseNodeTestSummary(firstSkipped);
  assert.deepEqual(skippedStats, {
    parsed: true,
    batchCount: 2,
    allBatchesPassed: false,
    tests: 15,
    pass: 14,
    fail: 0,
    cancelled: 0,
    skipped: 1,
    todo: 0,
  });
  assert.equal(isTestStatsPassed(skippedStats), false);

  // 3. 第一批 tests: 0（空批次）+ 第二批全绿：逐批严检判失败，避免累加掩盖空批次
  const zeroBatch = [
    formatBlock({ tests: 0, pass: 0 }),
    formatBlock({ tests: 4, pass: 4 }),
  ].join('\n');
  const zeroStats = parseNodeTestSummary(zeroBatch);
  assert.equal(zeroStats.parsed, true);
  assert.equal(zeroStats.batchCount, 2);
  assert.equal(zeroStats.allBatchesPassed, false);
  assert.equal(zeroStats.tests, 4);
  assert.equal(zeroStats.pass, 4);
  assert.equal(isTestStatsPassed(zeroStats), false);

  // 4. 第一批 fail/cancelled/todo > 0 + 第二批全绿：全部严检判失败
  for (const field of ['fail', 'cancelled', 'todo']) {
    const out = [
      formatBlock({ tests: 6, pass: 5, [field]: 1 }),
      formatBlock({ tests: 3, pass: 3 }),
    ].join('\n');
    const st = parseNodeTestSummary(out);
    assert.equal(st.parsed, true, field);
    assert.equal(st.batchCount, 2, field);
    assert.equal(st.allBatchesPassed, false, field);
    assert.equal(st[field], 1, field);
    assert.equal(isTestStatsPassed(st), false, field);
  }

  // 5. 缺失指标或长度不一致或无汇总块：判 parsed: false 且不通过
  const missingInBatch2 = [
    formatBlock({ tests: 8, pass: 8 }),
    formatBlock({ tests: 4, pass: 4, omit: ['todo'] }),
  ].join('\n');
  const missingSingle = formatBlock({ tests: 8, pass: 8, omit: ['skipped'] });
  for (const badOutput of [missingInBatch2, missingSingle, '', 'no summary lines here']) {
    const badStats = parseNodeTestSummary(badOutput);
    assert.equal(badStats.parsed, false);
    assert.equal(badStats.batchCount, 0);
    assert.equal(badStats.allBatchesPassed, false);
    assert.equal(isTestStatsPassed(badStats), false);
  }
  assert.equal(isTestStatsPassed(null), false);
});
