/**
 * 开发时运行 node scripts/compare-routing.mjs。--write 仅更新网关态 v1.11.1 校准样本，绝不篡改既有 85 组原生样本。
 * 直接调上游 v1.11.1 PreToolUse，避免通过派发器时把处理器异常误判为正常放行。
 */
import '../test/helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readGateway as readDragonGateway } from '../src/core/gateway-models.mjs';
import { DEFAULT_ROUTING, routeTool } from '../src/core/swarm-routing.mjs';

const UPSTREAM_VERSION = '1.11.1';
const UPSTREAM_COMMIT = 'cce658cec84ded5c5b5982ddc88c64c8e897aba1';
const NATIVE_BASELINE_COMMIT = 'd090eb2f361e73536c6356df54b0ea0df39053ff';

const root = new URL('../references/TianGong-v1.11.1/', import.meta.url);
const target = new URL('../test/fixtures/tiangong-routing.json', import.meta.url);
const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
  cwd: root, encoding: 'utf8', windowsHide: true,
}).trim();

// 先检查来源，再加载任何参考代码。禁用 Git 可选锁，检查时也不刷新索引。
assert.equal(git('rev-parse', '--show-prefix'), '', '参考目录必须是独立的 Git 工作区根目录');
const commit = git('rev-parse', 'HEAD');
assert.equal(commit, UPSTREAM_COMMIT, `参考工作区不是指定的 TianGong v${UPSTREAM_VERSION} 提交`);
assert.ok(!git('status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'),
  `参考工作区含本地改动，请使用干净的 TianGong v${UPSTREAM_VERSION} 工作区`);
const version = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version;
assert.equal(version, UPSTREAM_VERSION);

const load = path => import(new URL(path, root));
const { createFixtureEnv } = await load('test/helpers/hooks-fixture.mjs');
const { DEFAULT_SETTINGS } = await load('src/core/settings.mjs');
const { MODEL_CATALOG, normalizeModelId } = await load('src/core/models.mjs');
const { readEvents } = await load('src/core/events.mjs');
const { isSwarmSystemRoleName, resolveSwarmTargetMember } = await load('src/core/antigravity-db.mjs');
const { inferRoleMatchByName } = await load('src/modules/quota-guard/helpers.mjs');
const { handlePreToolUse } = await load('src/modules/quota-guard/pre-tool-use.mjs');
const {
  readGateway: readUpstreamGateway,
  projectRouting: projectUpstreamRouting,
} = await load('src/core/gateway-models.mjs');

const defaults = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting;
const auto = { autoFillModelByRoleName: true };
const add = (name, model, routing) => ({ toolCall: { name: 'swarm', args: { action: 'add', name, model } }, routing });
const change = (name, model, selfName) => ({ toolCall: { name: 'swarm', args: { action: 'model', name, model } }, selfName });
const sub = (args, routing) => ({ toolCall: { name: 'invoke_subagent', args }, routing });
const delegate = '[delegate]\nscope: src/example.mjs';

// 既有 85 组原生样本：必须完整保留并逐项与上游 v1.11.1 及冻结基线比对
const nativeInputs = [
  add('review-core'), add('review-core', 'inherit', auto),
  add('audit', 'auto', { ...auto, roles: { codeReviewer: 'gemini-4-carbon-high' } }),
  add('slice-x', 'default', { requireExplicitSwarmModel: false }),
  add('light-review', 'gemini-4-neon-low', auto),
  ...['fix-visual', 'visual-fixer', 'be_fix2', 'visual2', 'ui-visual-reviewer', 'light_review',
    'L2-reviewer', 'reviewer', 'api-auditor', 'verify', 'be-verifier', 'test-gate', 'gate3',
    'fixtures', 'visualizer', 'preview-panel', 'review-ui-page', 'monitoring', 'unmatched']
    .map(name => add(name, 'default', auto)),
  add('monitor'), add('narrator', 'gemini-4-carbon-high'),
  add('swarm-monitor_2', 'Gemini Hydrogen (Low)'), add('SWARM_narrator5', 'auto'),
  add('monitor', 'gemini-4-carbon-high', { enforceMonitorModel: false }),
  add('monitor', undefined, { ...auto, enforceMonitorModel: false }),
  add('monitor', undefined, { roles: { monitor: 'gemini-helium-low' } }),
  change('monitor', 'gemini-4-carbon-low'), change('narrator', 'gemini-4-hydrogen-low'),
  change(undefined, 'gemini-4-carbon-high', 'swarm-monitor-1'),
  change('coordinator', 'gemini-helium-high', 'narrator'),
  change('api', 'gemini-helium-high', 'narrator'), change('monitor'),
  sub({ TypeName: 'research' }), sub({ typeName: 'Research', model: 'inherit' }),
  ...['flash', 'pro', 'flash_lite', 'Gemini Helium (High)'].map(Model => sub({ TypeName: 'research', Model })),
  sub({ TypeName: 'browser', Model: 'flash' }),
  sub({ TypeName: 'browser', Model: 'flash' }, { overrideSubagentFlash: false }),
  sub({ TypeName: 'browser', Model: 'flash' }, { researchSubagentModel: 'claude-opus-5-5-high' }),
  sub({ TypeName: 'research' }, { researchSubagentModel: 'gemini-pro-orchestrator-neon-high' }),
  sub({ TypeName: 'research' }, { enforceResearchSubagentFlash: false }),
  sub({ TypeName: 'custom' }, { readOnlySubagentTypes: ['custom'] }),
  sub({ TypeName: 'self' }, { readOnlySubagentTypes: ['self'] }),
  sub({ TypeName: 'self', Prompt: delegate }),
  sub({ typeName: 'self', prompt: delegate, model: 'flash' }, { roles: { l2Worker: 'gemini-4-carbon-high' } }),
  sub({ TypeName: 'self', Prompt: delegate, Model: 'pro' }),
  sub({ TypeName: 'self', Prompt: delegate + '\n【天工胶水委派】', Model: 'pro' }),
  sub({ TypeName: 'self', Prompt: '[delegate] missing line break' }),
  ...MODEL_CATALOG.flatMap(({ id, efforts }) => efforts.flatMap(effort => [
    add('api', `${id}-${effort}`),
    sub({ TypeName: 'research' }, { researchSubagentModel: `${id}-${effort}` }),
  ])),
];

// 网关态共享配置与共同行为校准样本（与上游 v1.11.1 逐项比对）
const SHARED_GATEWAY_CONFIG = {
  gateway: { enabled: true },
  models: {
    defaultModelId: 'cloud/core:high',
    tiers: {
      pro: ['cloud/core:high'],
      flash: ['cloud/fast:max'],
      flashLite: ['cloud/lite:low'],
    },
  },
};

const BASE_GATEWAY_ROUTING = {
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
};

function mergeGatewaySelection(patch) {
  return {
    roles: { ...BASE_GATEWAY_ROUTING.roles, ...(patch?.roles || {}) },
    researchSubagentModel: patch?.researchSubagentModel !== undefined
      ? patch.researchSubagentModel
      : BASE_GATEWAY_ROUTING.researchSubagentModel,
    workflowModel: patch?.workflowModel !== undefined
      ? patch.workflowModel
      : BASE_GATEWAY_ROUTING.workflowModel,
  };
}

const gwAdd = (name, model, routing, gatewayRouting) => ({
  toolCall: { name: 'swarm', args: { action: 'add', name, ...(model !== undefined ? { model } : {}) } },
  ...(routing ? { routing } : {}),
  ...(gatewayRouting ? { gatewayRouting } : {}),
});
const gwChange = (name, model, selfName, routing, gatewayRouting) => ({
  toolCall: { name: 'swarm', args: { action: 'model', ...(name !== undefined ? { name } : {}), ...(model !== undefined ? { model } : {}) } },
  ...(selfName ? { selfName } : {}),
  ...(routing ? { routing } : {}),
  ...(gatewayRouting ? { gatewayRouting } : {}),
});
const gwSub = (args, routing, gatewayRouting) => ({
  toolCall: { name: 'invoke_subagent', args },
  ...(routing ? { routing } : {}),
  ...(gatewayRouting ? { gatewayRouting } : {}),
});

const gatewaySharedInputs = [
  // Swarm add: 显式门禁、自动补齐、角色路由、失绑拒绝、显式放行
  gwAdd('review-core'),
  gwAdd('review-core', undefined, auto),
  gwAdd('fix-visual', undefined, auto),
  gwAdd('visual2', undefined, auto),
  gwAdd('light_review', undefined, auto),
  gwAdd('be-verifier', undefined, auto),
  gwAdd('unmatched', undefined, auto),
  gwAdd('slice-x', undefined, { requireExplicitSwarmModel: false }),
  gwAdd('dev', 'pro'),
  gwAdd('dev', 'flash'),
  gwAdd('dev', 'flash_lite'),
  gwAdd('review-core', undefined, auto, { roles: { codeReviewer: 'cloud/unbound:high' } }),
  // Swarm add: monitor / narrator 强制锁定与关闭开关
  gwAdd('monitor'),
  gwAdd('narrator', 'pro'),
  gwAdd('swarm-monitor_2', 'flash_lite'),
  gwAdd('monitor', 'pro', { enforceMonitorModel: false }),
  gwAdd('monitor', undefined, { ...auto, enforceMonitorModel: false }),
  gwAdd('monitor', undefined, undefined, { roles: { monitor: 'cloud/unbound:low' } }),
  // Swarm model switch: monitor 锁定、切自己、切他人、无模型参数
  gwChange('monitor', 'pro'),
  gwChange('narrator', 'flash_lite'),
  gwChange(undefined, 'pro', 'swarm-monitor-1'),
  gwChange('coordinator', 'flash', 'narrator'),
  gwChange('api', 'pro', 'narrator'),
  gwChange('monitor'),
  // invoke_subagent: research / browser / custom / self / delegate / 失绑拒绝
  gwSub({ TypeName: 'research' }),
  gwSub({ typeName: 'Research', model: 'inherit' }),
  gwSub({ TypeName: 'research', Model: 'flash' }),
  gwSub({ TypeName: 'research', Model: 'flash_lite' }),
  gwSub({ TypeName: 'research', Model: 'pro' }),
  gwSub({ TypeName: 'browser', Model: 'flash' }),
  gwSub({ TypeName: 'browser', Model: 'flash' }, { overrideSubagentFlash: false }),
  gwSub({ TypeName: 'research' }, { enforceResearchSubagentFlash: false }),
  gwSub({ TypeName: 'custom' }, { readOnlySubagentTypes: ['custom'] }),
  gwSub({ TypeName: 'self' }, { readOnlySubagentTypes: ['self'] }),
  gwSub({ TypeName: 'self', Prompt: delegate }),
  gwSub({ typeName: 'self', prompt: delegate, model: 'flash' }, undefined, { roles: { l2Worker: 'cloud/core:high' } }),
  gwSub({ TypeName: 'self', Prompt: delegate, Model: 'pro' }),
  gwSub({ TypeName: 'self', Prompt: delegate + '\n【天工胶水委派】', Model: 'pro' }),
  gwSub({ TypeName: 'self', Prompt: '[delegate] missing line break' }),
  gwSub({ TypeName: 'research' }, undefined, { researchSubagentModel: 'cloud/unbound:low' }),
  gwSub({ TypeName: 'browser', Model: 'flash' }, undefined, { researchSubagentModel: 'cloud/unbound:low' }),
  gwSub({ TypeName: 'self', Prompt: delegate }, undefined, { roles: { l2Worker: 'cloud/unbound:high' } }),
  // 网关态非 4 档位拒绝（上游 invalidTier 拒返不记事件，龙骑士附结构化 rule）
  { ...gwAdd('dev', 'cloud/core:high'), dragonRule: 'invalid_swarm_model' },
  { ...gwAdd('dev', 'Gemini Helium (High)'), dragonRule: 'invalid_swarm_model' },
  { ...gwChange('dev', 'cloud/core:high'), dragonRule: 'invalid_swarm_model' },
  { ...gwSub({ TypeName: 'research', Model: 'cloud/core:high' }), dragonRule: 'invalid_subagent_model' },
  { ...gwSub({ TypeName: 'research', Model: 'Gemini Helium (High)' }), dragonRule: 'invalid_subagent_model' },
  {
    toolCall: { name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', tasks: [{ model: 'cloud/core:high' }] } },
    dragonRule: 'invalid_swarm_model',
  },
];

const legacyConfigPath = join(homedir(), '.antigravity', 'settings.json');
const modernConfigPath = join(homedir(), '.gemini', 'config', 'config.json');

function clearGatewayFiles() {
  rmSync(legacyConfigPath, { force: true });
  rmSync(modernConfigPath, { force: true });
}

function writeConfigFile(filePath, doc) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2), 'utf8');
}

function makeIsolatedUpstreamSettings(routing) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const qg = settings.modules.quotaGuard;
  // 隔离模型决策，避免额度、工程蓝图、接力、记忆与项目策略先行拦截。
  qg.swarmWorkflow.requireBlueprintGate = false;
  qg.quota.enabled = false;
  qg.sessionRelay.enabled = false;
  qg.evolution.memoryRecallEnabled = false;
  settings.modules.projectPolicy.enabled = false;
  qg.modelRouting = { ...defaults, ...routing, roles: { ...defaults.roles, ...routing?.roles } };
  return settings;
}

function sampleNative({ toolCall, routing, selfName }, index, env) {
  const settings = makeIsolatedUpstreamSettings(routing);
  const qg = settings.modules.quotaGuard;
  const now = 1_795_700_000_000 + index;
  const conversationId = `routing-${index}`;
  if (selfName) env.addChild(conversationId, selfName, 'parent');
  const result = handlePreToolUse({ toolCall, conversationId }, { ...env, settings, now });
  const event = readEvents({ dataDir: env.dataDir, limit: 1 })[0];
  const rule = event?.conversationId === conversationId ? event.rule : '';
  const args = { ...toolCall.args, ...result.overwrite };
  const expected = {
    decision: result.decision || 'allow',
    ...(result.overwrite ? { overwrite: result.overwrite } : {}),
    model: normalizeModelId(args.Model ?? args.model),
    rule,
  };
  if (toolCall.name === 'swarm') {
    const name = args.action === 'model'
      ? resolveSwarmTargetMember(conversationId, args.name, env).agentName : args.name;
    expected.role = isSwarmSystemRoleName(name) ? 'monitor' : inferRoleMatchByName(name, qg.modelRouting.roles)?.roleKey || '';
  }
  return { toolCall, routing, selfName, expected };
}

function sampleGatewayShared(item, index, env, upstreamGw) {
  const { toolCall, routing, gatewayRouting, selfName, dragonRule } = item;
  const settings = makeIsolatedUpstreamSettings(routing);
  const selection = mergeGatewaySelection(gatewayRouting);
  settings.modules.quotaGuard.gatewayRouting = selection;
  projectUpstreamRouting(settings, upstreamGw);
  const qg = settings.modules.quotaGuard;
  const now = 1_795_800_000_000 + index;
  const conversationId = `gw-routing-${index}`;
  if (selfName) env.addChild(conversationId, selfName, 'parent');
  const result = handlePreToolUse({ toolCall, conversationId }, { ...env, settings, now });
  const event = readEvents({ dataDir: env.dataDir, limit: 1 })[0];
  const upstreamRule = event?.conversationId === conversationId ? event.rule : '';
  const decision = result.decision || 'allow';
  const args = { ...toolCall.args, ...result.overwrite };
  const tier = decision === 'allow' ? String(args.Model ?? args.model ?? '').trim() : '';
  const expected = {
    decision,
    ...(result.overwrite ? { overwrite: result.overwrite } : {}),
    tier,
    rule: dragonRule || upstreamRule,
    ...(dragonRule ? { upstreamRule } : {}),
  };
  if (toolCall.name === 'swarm') {
    const name = args.action === 'model'
      ? resolveSwarmTargetMember(conversationId, args.name, env).agentName : args.name;
    expected.role = isSwarmSystemRoleName(name) ? 'monitor' : inferRoleMatchByName(name, qg.modelRouting.roles)?.roleKey || '';
  }
  return {
    toolCall,
    ...(routing ? { routing } : {}),
    ...(gatewayRouting ? { gatewayRouting } : {}),
    ...(selfName ? { selfName } : {}),
    expected,
  };
}

function runDragonStrictConstraintAssertions() {
  const strictChecks = [];
  const check = (name, fn) => {
    fn();
    strictChecks.push(name);
  };
  const dragonOpts = (extra = {}) => ({
    home: homedir(),
    env: {},
    platform: process.platform,
    adminSettingsPath: '',
    ...extra,
  });

  // 1. 原始 [A, A] 重复与 [A, 非法项] 失效拒绝（严于上游去重）
  check('raw_duplicate_and_mixed_invalid_tier_rejected', () => {
    clearGatewayFiles();
    writeConfigFile(legacyConfigPath, {
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['cloud/core:high'],
          flash: ['cloud/fast:max', 'cloud/fast:max'],
          flashLite: ['cloud/lite:low', 'https://invalid'],
        },
      },
    });
    const upstreamGw = readUpstreamGateway();
    assert.deepEqual(upstreamGw.tiers.flash, ['cloud/fast:max'], '上游 v1.11.1 会对 [A, A] 去重');
    const dragonGw = readDragonGateway(dragonOpts());
    assert.equal(dragonGw.sourceStatus, 'confirmed');
    assert.equal(dragonGw.tiers.pro, 'cloud/core:high');
    assert.equal(dragonGw.tiers.flash, '');
    assert.equal(dragonGw.tierDetails.flash.reason, 'multiple_elements');
    assert.equal(dragonGw.tiers.flash_lite, '');
    assert.equal(dragonGw.tierDetails.flash_lite.reason, 'multiple_elements');

    const gwRouting = mergeGatewaySelection({
      roles: { monitor: 'cloud/fast:max' },
      researchSubagentModel: 'cloud/lite:low',
    });
    const dupDeny = routeTool(
      { toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } } },
      DEFAULT_ROUTING,
      { gateway: dragonGw, gatewayRouting: gwRouting }
    );
    assert.equal(dupDeny.result.decision, 'deny');
    assert.equal(dupDeny.rule, 'gateway_model_unbound');
    assert.equal(dupDeny.unverifiableReason, 'tier_unbound');

    const mixedDeny = routeTool(
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } },
      DEFAULT_ROUTING,
      { gateway: dragonGw, gatewayRouting: gwRouting }
    );
    assert.equal(mixedDeny.result.decision, 'deny');
    assert.equal(mixedDeny.rule, 'gateway_model_unbound');
    assert.equal(mixedDeny.unverifiableReason, 'tier_unbound');
  });

  // 2. pro=[A] & flash=[A] 自动反查歧义拒绝 vs 显式单档允许
  check('ambiguous_multi_tier_deny_vs_explicit_single_tier_allow', () => {
    clearGatewayFiles();
    writeConfigFile(legacyConfigPath, {
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['cloud/shared:high'],
          flash: ['cloud/shared:high'],
          flashLite: ['cloud/lite:low'],
        },
      },
    });
    const upstreamSettings = makeIsolatedUpstreamSettings(auto);
    upstreamSettings.modules.quotaGuard.gatewayRouting = mergeGatewaySelection({
      roles: { monitor: 'cloud/shared:high' },
      researchSubagentModel: 'cloud/shared:high',
    });
    projectUpstreamRouting(upstreamSettings, readUpstreamGateway());
    assert.equal(upstreamSettings.modules.quotaGuard.modelRouting.roles.monitor, 'pro', '上游会按表序默认取 pro');

    const dragonGw = readDragonGateway(dragonOpts());
    const gwRouting = mergeGatewaySelection({
      roles: { monitor: 'cloud/shared:high', codeReviewer: 'cloud/shared:high' },
      researchSubagentModel: 'cloud/shared:high',
    });
    const ambigMonitor = routeTool(
      { toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor' } } },
      DEFAULT_ROUTING,
      { gateway: dragonGw, gatewayRouting: gwRouting }
    );
    assert.equal(ambigMonitor.result.decision, 'deny');
    assert.equal(ambigMonitor.rule, 'gateway_model_unbound');
    assert.deepEqual(ambigMonitor.ambiguousTiers, ['pro', 'flash']);
    assert.equal(ambigMonitor.unverifiableReason, 'tier_ambiguous');

    const ambigResearch = routeTool(
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } },
      DEFAULT_ROUTING,
      { gateway: dragonGw, gatewayRouting: gwRouting }
    );
    assert.equal(ambigResearch.result.decision, 'deny');
    assert.equal(ambigResearch.rule, 'gateway_model_unbound');
    assert.deepEqual(ambigResearch.ambiguousTiers, ['pro', 'flash']);
    assert.equal(ambigResearch.unverifiableReason, 'tier_ambiguous');

    // 显式单档允许，并正确解析对应单一档位预期模型
    const explicitPro = routeTool(
      { toolCall: { name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro' } } },
      DEFAULT_ROUTING,
      { gateway: dragonGw, gatewayRouting: gwRouting }
    );
    assert.equal(explicitPro.result.decision, 'allow');
    assert.equal(explicitPro.finalTier, 'pro');
    assert.equal(explicitPro.expectedModel, 'cloud/shared:high');
    assert.equal(explicitPro.unverifiableReason, undefined);

    const explicitSub = routeTool(
      { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'pro' } } },
      DEFAULT_ROUTING,
      { gateway: dragonGw, gatewayRouting: gwRouting }
    );
    assert.equal(explicitSub.result.decision, 'allow');
    assert.equal(explicitSub.finalTier, 'pro');
    assert.equal(explicitSub.expectedModel, 'cloud/shared:high');
  });

  // 3. tasks 的 Model / 大小写冲突 / 独立强度参数 / 批量越权拒绝
  check('tasks_model_case_conflict_and_effort_denied', () => {
    clearGatewayFiles();
    writeConfigFile(legacyConfigPath, SHARED_GATEWAY_CONFIG);
    const dragonGw = readDragonGateway(dragonOpts());
    const gwRouting = mergeGatewaySelection();

    const cases = [
      [{ name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', tasks: [{ Model: 'cloud/core:high' }] } }, 'invalid_swarm_model'],
      [{ name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', tasks: [{ Model: 'pro', model: 'flash' }] } }, 'invalid_swarm_model'],
      [{ name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', tasks: [{ model: 'pro', effort: 'high' }] } }, 'invalid_effort'],
      [{ name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', Tasks: [{ Model: 'cloud/core:high' }] } }, 'invalid_swarm_model'],
      [{ name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', Model: 'flash' } }, 'invalid_swarm_model'],
      [{ name: 'swarm', args: { action: 'add', name: 'dev', model: 'pro', reasoningEffort: 'high' } }, 'invalid_effort'],
      [{ name: 'invoke_subagent', args: { TypeName: 'research', Model: 'pro', model: 'flash' } }, 'invalid_subagent_model'],
      [{ name: 'invoke_subagent', args: { TypeName: 'research', Model: 'pro', effort: 'low' } }, 'invalid_effort'],
    ];
    for (const [toolCall, expectedRule] of cases) {
      const res = routeTool({ toolCall }, DEFAULT_ROUTING, { gateway: dragonGw, gatewayRouting: gwRouting });
      assert.equal(res.result.decision, 'deny', JSON.stringify(toolCall));
      assert.equal(res.rule, expectedRule, JSON.stringify(toolCall));
    }
  });

  // 4. unconfirmed（损坏或新旧双文件矛盾）强制路由拒绝，普通显式宿主操作保留可用
  check('unconfirmed_forced_route_denied', () => {
    const gwRouting = mergeGatewaySelection();
    // 4a. 单文件损坏
    clearGatewayFiles();
    writeConfigFile(legacyConfigPath, '{');
    assert.equal(readUpstreamGateway(), null, '上游对损坏配置直接回退 null');
    const corruptGw = readDragonGateway(dragonOpts());
    assert.equal(corruptGw.sourceStatus, 'unconfirmed');
    assert.equal(corruptGw.diagnosticCode, 'user_file_corrupt');

    // 4b. 新旧双文件冲突（未知宿主版本绝不拼接）
    clearGatewayFiles();
    writeConfigFile(legacyConfigPath, SHARED_GATEWAY_CONFIG);
    writeConfigFile(modernConfigPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/other:high'], flash: ['cloud/fast:max'], flashLite: ['cloud/lite:low'] } },
    });
    const conflictGw = readDragonGateway(dragonOpts());
    assert.equal(conflictGw.sourceStatus, 'unconfirmed');
    assert.equal(conflictGw.diagnosticCode, 'dual_file_conflict');

    for (const unconfirmedGw of [corruptGw, conflictGw]) {
      const forcedCalls = [
        { toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } }, routing: DEFAULT_ROUTING },
        { toolCall: { name: 'swarm', args: { action: 'add', name: 'review-core' } }, routing: auto },
        { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } }, routing: DEFAULT_ROUTING },
        { toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Model: 'flash' } }, routing: DEFAULT_ROUTING },
        { toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: delegate } }, routing: DEFAULT_ROUTING },
      ];
      for (const { toolCall, routing } of forcedCalls) {
        const res = routeTool({ toolCall }, routing, { gateway: unconfirmedGw, gatewayRouting: gwRouting });
        assert.equal(res.result.decision, 'deny', JSON.stringify(toolCall));
        assert.equal(res.rule, 'gateway_model_unbound', JSON.stringify(toolCall));
        assert.equal(res.sourceStatus, 'unconfirmed');
        assert.equal(res.unverifiableReason, 'config_unconfirmed');
      }
      const allowedExplicit = routeTool(
        { toolCall: { name: 'swarm', args: { action: 'add', name: 'api', model: 'pro' } } },
        DEFAULT_ROUTING,
        { gateway: unconfirmedGw, gatewayRouting: gwRouting }
      );
      assert.equal(allowedExplicit.result.decision, 'allow');
      assert.equal(allowedExplicit.expectedModel, '');
      assert.equal(allowedExplicit.unverifiableReason, 'config_unconfirmed');
    }
  });

  return strictChecks;
}

function serializeFixture(existingFixture, gatewayCalibration) {
  const topHeader = JSON.stringify({
    version: existingFixture.version,
    commit: existingFixture.commit,
    defaults: existingFixture.defaults,
  }, null, 2).slice(0, -2);
  const nativeLines = existingFixture.cases.map(row => JSON.stringify(row)).join(',\n    ');
  const gwCasesLines = gatewayCalibration.gatewayCases.map(row => JSON.stringify(row)).join(',\n      ');
  return `${topHeader},\n  "cases": [\n    ${nativeLines}\n  ],\n  "gatewayCalibration": {\n    "version": ${JSON.stringify(gatewayCalibration.version)},\n    "commit": ${JSON.stringify(gatewayCalibration.commit)},\n    "gatewayCases": [\n      ${gwCasesLines}\n    ]\n  }\n}\n`;
}

const env = createFixtureEnv('dragon-routing-');
try {
  const existingFixture = JSON.parse(readFileSync(target, 'utf8'));
  assert.equal(existingFixture.commit, NATIVE_BASELINE_COMMIT, '离线原生基线 commit 被意外篡改');
  assert.equal(existingFixture.cases.length, 85, '离线原生基线必须完整保留 85 组样本');
  assert.deepEqual(DEFAULT_ROUTING, defaults, 'DEFAULT_ROUTING 与上游默认配置不一致');
  assert.deepEqual(existingFixture.defaults, defaults, '离线基线 defaults 与上游默认配置不一致');

  // 轨 1：关闭网关，重放既有 85 组原生样本，与上游 v1.11.1 与冻结基线逐项比对
  clearGatewayFiles();
  assert.equal(readUpstreamGateway(), null, '原生轨运行前应确认网关处于关闭态');
  const disabledGateway = readDragonGateway({ home: homedir(), env: {}, adminSettingsPath: '' });
  assert.equal(disabledGateway.sourceStatus, 'disabled');

  const nativeRows = nativeInputs.map((input, i) => sampleNative(input, i, env));
  assert.deepEqual(
    JSON.parse(JSON.stringify(nativeRows)),
    existingFixture.cases,
    '上游 v1.11.1 原生 85 组样本与既有冻结基线不一致'
  );
  for (const { toolCall, routing, selfName, expected } of nativeRows) {
    const { result, role, rule, model } = routeTool({ toolCall }, routing, { selfName, gateway: disabledGateway });
    const { reason, ...decision } = result;
    const actual = { ...decision, model, rule, ...('role' in expected ? { role } : {}) };
    assert.deepEqual(actual, expected, JSON.stringify({ toolCall, routing, selfName }));
  }

  // 轨 2(a)：启用网关，重放共同行为样本，与上游 v1.11.1 PreToolUse 逐项比对
  writeConfigFile(legacyConfigPath, SHARED_GATEWAY_CONFIG);
  const upstreamGw = readUpstreamGateway();
  assert.ok(upstreamGw, '上游 v1.11.1 应识别隔离网关配置');
  const dragonGw = readDragonGateway({ home: homedir(), env: {}, adminSettingsPath: '' });
  assert.equal(dragonGw.sourceStatus, 'confirmed');

  const gatewayRows = gatewaySharedInputs.map((input, i) => sampleGatewayShared(input, i, env, upstreamGw));
  const gatewayCalibration = {
    version,
    commit,
    gatewayCases: JSON.parse(JSON.stringify(gatewayRows)),
  };

  if (process.argv.includes('--write')) {
    writeFileSync(target, serializeFixture(existingFixture, gatewayCalibration), 'utf8');
  } else {
    assert.deepEqual(
      existingFixture.gatewayCalibration,
      gatewayCalibration,
      '上游 v1.11.1 网关态实测与离线网关校准样本不一致（如需刷新请运行 --write）'
    );
  }

  for (const row of gatewayCalibration.gatewayCases) {
    const { toolCall, routing, gatewayRouting, selfName, expected } = row;
    const selection = mergeGatewaySelection(gatewayRouting);
    const routed = routeTool({ toolCall }, routing, {
      selfName,
      gateway: dragonGw,
      gatewayRouting: selection,
    });
    assert.equal(routed.mode, 'gateway', JSON.stringify(row));
    const { reason, ...decision } = routed.result;
    if (expected.decision === 'deny') assert.ok(reason, JSON.stringify(row));
    const actual = {
      ...decision,
      tier: routed.finalTier || '',
      rule: routed.rule,
      ...('upstreamRule' in expected ? { upstreamRule: expected.upstreamRule } : {}),
      ...('role' in expected ? { role: routed.role } : {}),
    };
    assert.deepEqual(actual, expected, JSON.stringify(row));
  }

  // 轨 2(b)：龙骑士额外严格约束断言
  const strictChecks = runDragonStrictConstraintAssertions();

  console.log(
    `TianGong v${version} (${commit.slice(0, 12)}) 校准通过：` +
    `原生 ${nativeRows.length} 组样本一致，网关共同行为 ${gatewayRows.length} 组样本一致，` +
    `龙骑士额外严格约束 ${strictChecks.length} 组断言全部通过。`
  );
} finally {
  clearGatewayFiles();
  env.cleanup();
}
