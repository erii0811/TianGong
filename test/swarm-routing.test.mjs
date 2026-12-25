import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_ROUTING,
  FALLBACK_CATALOG,
  formatRoleTable,
  isValidModel,
  normalize,
  resolveGatewayRoleStatuses,
  routeTool,
  sanitizeRouting,
} from '../src/core/swarm-routing.mjs';
import {
  projectRouting,
  readGateway,
} from '../src/core/gateway-models.mjs';
import { cloneDefaults } from '../src/core/settings.mjs';

const swarm = (args, routing, options) => routeTool({ toolCall: { name: 'swarm', args } }, routing, options);
const sub = (args, routing, options) => routeTool({ toolCall: { name: 'invoke_subagent', args } }, routing, options);
const auto = { autoFillModelByRoleName: true };
const catalog = [
  { id: 'gemini-test_v2', label: 'Gemini Test Preview', efforts: ['medium', 'xhigh', 'max'] },
  { id: 'gemini-compact', label: 'Gemini Compact', efforts: [] },
];

test('离线重放上游 PreToolUse 实测样本，比较决策、完整改写、规则、模型和成员角色', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/tiangong-routing.json', import.meta.url), 'utf8'));
  assert.equal(fixture.commit, 'd090eb2f361e73536c6356df54b0ea0df39053ff');
  assert.deepEqual(DEFAULT_ROUTING, fixture.defaults);
  assert.ok(fixture.cases.length >= 85);
  for (const row of fixture.cases) {
    const { toolCall, routing, selfName, expected } = row;
    const { result, rule, role, model } = routeTool({ toolCall }, routing, { selfName });
    const { reason, ...decision } = result;
    if (expected.decision === 'deny') assert.ok(reason);
    assert.deepEqual({ ...decision, rule, model, ...('role' in expected ? { role } : {}) },
      expected, JSON.stringify(row));
  }
});

test('统一宿主显示名、运行记录标记和目录中的动态标签', () => {
  for (const raw of ['Gemini Neon (XHigh) [planner]', 'gemini-4-neon-tiered-xhigh [execution]',
    'GEMINI_4_NEON_XHIGH', 'Gemini 4 Neon (Extra High)']) {
    assert.equal(normalize(raw), 'gemini-4-neon-xhigh');
  }
  assert.equal(normalize('Gemini Test Preview (Medium) [planner]', catalog), 'gemini-test_v2-medium');
  assert.equal(normalize('gemini-test_v2-medium'), 'gemini-test_v2-medium');
  assert.equal(normalize('default'), '');
});

test('清洗旧配置时保留动态 ID，过滤异常键，不修改输入或共享默认值', () => {
  const raw = {
    autoFillModelByRoleName: 'false', overrideSubagentFlash: false, unrecognized: 1,
    readOnlySubagentTypes: [' Research ', 'research', 'Browser', {}, 'x\nscript', '../path'],
    researchSubagentModel: 'Gemini Helium (Extra High)', workflowModel: 'gemini-compact',
    roles: { l1Core: 'gemini-test_v2-xhigh', fixer: 'auto', monitor: 'gpt-5-high', constructor: 'unsafe' },
  };
  const copy = structuredClone(raw);
  const clean = sanitizeRouting(raw);
  assert.deepEqual(raw, copy);
  assert.deepEqual(clean, {
    ...DEFAULT_ROUTING, overrideSubagentFlash: false, readOnlySubagentTypes: ['research', 'browser'],
    researchSubagentModel: 'gemini-helium-xhigh', workflowModel: 'gemini-compact',
    roles: { ...DEFAULT_ROUTING.roles, l1Core: 'gemini-test_v2-xhigh' },
  });
  for (const bad of [null, [], 10, { roles: [], readOnlySubagentTypes: [null] }]) {
    assert.deepEqual(sanitizeRouting(bad), DEFAULT_ROUTING);
  }
  assert.notEqual(clean.roles, DEFAULT_ROUTING.roles);
  assert.notEqual(sanitizeRouting().readOnlySubagentTypes, DEFAULT_ROUTING.readOnlySubagentTypes);
});

test('按七种角色分别取自定义模型，创建别名与 add 相同，保留原任务内容', () => {
  const names = {
    l1Core: 'l1-core', l2Worker: 'worker-2', codeReviewer: 'review-core', lightReviewer: 'l2-review',
    visualReviewer: 'visual-review', fixer: 'visual-fixer', monitor: 'swarm-narrator-4',
  };
  for (const [role, name] of Object.entries(names)) {
    const routing = { ...auto, roles: { [role]: 'gemini-test_v2-medium' } };
    for (const action of ['add', 'create']) {
      const args = Object.freeze({ action, name, brief: 'task', tasks: ['one', 'two'], n: 2 });
      const res = swarm(args, routing, { catalog });
      assert.equal(res.role, role);
      assert.equal(res.model, routing.roles[role]);
      assert.deepEqual(res.result.overwrite, { model: routing.roles[role] });
    }
  }
  assert.equal(swarm({ action: 'add', name: 'L2-api' }, auto).role, 'l2Worker');
  assert.equal(swarm({ action: 'add', name: 'review-impl' }, auto).result.decision, 'deny');
  const table = formatRoleTable();
  assert.match(table, /子代理 gemini-helium-high/);
  assert.equal(table.split(' | ').length, 8);
  assert.ok(swarm({ action: 'add', name: 'unknown' }).result.reason.includes(table));
});

test('仅锁定系统角色，切换自己、切换其他人、禁用锁定或关闭强制声明都独立生效', () => {
  const change = { action: 'model', model: 'gemini-4-neon-high' };
  for (const selfName of ['monitor', 'swarm_narrator2']) {
    for (const name of [undefined, 'self', 'coordinator', selfName]) {
      const res = swarm({ ...change, name }, {}, { selfName });
      assert.equal(res.result.decision, 'deny');
      assert.equal(res.rule, 'enforce_monitor_model');
    }
    assert.deepEqual(swarm({ ...change, name: 'api' }, {}, { selfName }).result, { decision: 'allow' });
    assert.deepEqual(swarm(change, { enforceMonitorModel: false }, { selfName }).result, { decision: 'allow' });
    assert.deepEqual(swarm({ ...change, model: 'Gemini Hydrogen (Low)' }, {}, { selfName }).result, { decision: 'allow' });
  }
  const create = { action: 'add', name: 'monitor' };
  assert.equal(swarm(create, { ...auto, enforceMonitorModel: false }).rule, 'require_explicit_swarm_model');
  assert.equal(swarm(create, { requireExplicitSwarmModel: false }).rule, 'enforce_monitor_model');
  assert.deepEqual(swarm({ ...create, name: 'review' }, { ...auto, requireExplicitSwarmModel: false }).result, { decision: 'allow' });
});

test('严格区分配置变更与显式派工。无目录时保留未知有效显式模型，已知非法组合不放行', () => {
  for (const entry of FALLBACK_CATALOG) {
    assert.equal(isValidModel(entry.id, []), false);
    for (const effort of entry.efforts) assert.ok(isValidModel(`${entry.id}-${effort}`, []));
  }
  const add = model => ({ action: 'add', name: 'worker', model });
  const unknown = 'gemini-next-2.1-high';
  assert.equal(isValidModel(unknown, []), false);
  assert.deepEqual(swarm(add(unknown), auto, { catalog: [] }).result, { decision: 'allow' });
  assert.deepEqual(sub({ TypeName: 'research', Model: unknown }).result, { decision: 'allow' });
  assert.equal(swarm(add(unknown), auto, { catalog }).result.decision, 'deny');
  for (const model of ['gemini-4-carbon-xhigh', 'gemini-4-neon-low-high', 'Gemini Carbon (XHigh)',
    'gemini-4-neon', 'gemini-helium-ultra', 'gemini-4-carbon-max', 'gemini-orchestrator-high']) {
    assert.equal(isValidModel(model), false);
    assert.equal(swarm(add(model)).rule, 'invalid_swarm_model', model);
    assert.equal(swarm({ ...add(model), action: 'model' }).result.decision, 'deny', model);
    assert.equal(sub({ TypeName: 'research', Model: model }).rule, 'invalid_subagent_model', model);
  }
});

test('动态目录逐行校验强度，包括无强度行，显式传入有效值时不改写', () => {
  for (const [model, label] of [
    ['gemini-test_v2-medium', 'Gemini Test Preview (Medium)'],
    ['gemini-test_v2-xhigh', 'Gemini Test Preview (XHigh)'],
    ['gemini-test_v2-max', 'Gemini Test Preview (Max)'],
    ['gemini-compact', 'Gemini Compact'],
  ]) {
    assert.ok(isValidModel(model, catalog));
    const config = { researchSubagentModel: model };
    const res = sub({ TypeName: 'research' }, config, { catalog });
    assert.deepEqual(res.result.overwrite, { Model: label });
    assert.equal(res.model, model);
    assert.deepEqual(sub({ TypeName: 'research', Model: label }, config, { catalog }).result, { decision: 'allow' });
  }
  for (const model of ['gemini-test_v2-high', 'gemini-test_v2', 'gemini-compact-low', 'gemini-4-neon-high']) {
    assert.equal(isValidModel(model, catalog), false);
    const config = { ...auto, roles: { l1Core: model }, researchSubagentModel: model };
    assert.equal(swarm({ action: 'add', name: 'l1' }, config, { catalog }).rule, 'invalid_swarm_model');
    assert.deepEqual(sub({ TypeName: 'research' }, config, { catalog }).result, { decision: 'allow' });
    assert.equal(sub({ TypeName: 'research', Model: model }, config, { catalog }).result.decision, 'deny');
  }
});

test('子代理委派保留参数大小写、提示文本并避免二次附注', () => {
  const args = Object.freeze({ typeName: 'self', prompt: '[delegate]\r\nscope: x', model: 'inherit' });
  const first = sub(args);
  assert.equal(first.rule, 'route_delegate_subagent_model');
  assert.equal(first.result.overwrite.model, 'Gemini Hydrogen (XHigh)');
  assert.ok(first.result.overwrite.prompt.startsWith(args.prompt));
  assert.deepEqual(sub({ ...args, ...first.result.overwrite }).result, { decision: 'allow' });
  assert.deepEqual(sub({ TypeName: 'self', Model: 'inherit' }, { readOnlySubagentTypes: ['self'] }).result, { decision: 'allow' });
});

test('非派工工具及格式异常的调用不参与路由', () => {
  for (const toolCall of [undefined, {}, { name: 'swarm', args: null }, { name: 'swarm', args: { action: 'status' } },
    { name: 'swarm', args: { action: 'kill' } }, { name: 'run_command', args: { action: 'add' } }]) {
    assert.equal(routeTool({ toolCall }), null);
  }
});

test('中文角色补齐和独立强度参数不可与最终模型冲突', () => {
  const first = swarm({ action: 'add', name: '独立代码初审' }, auto);
  assert.equal(first.role, 'lightReviewer');
  assert.equal(first.result.overwrite.model, 'gemini-helium-xhigh');
  assert.equal(swarm({ action: 'add', name: '独立代码复核', model: 'gemini-4-carbon-high', effort: 'xhigh' }).rule, 'invalid_effort');
  assert.deepEqual(swarm({ action: 'add', name: '看门狗', model: 'gemini-4-neon-high', effort: 'high' }).result.overwrite,
    { model: 'gemini-4-hydrogen-low', effort: 'low' });
});

function makeConfirmedGateway({
  pro = 'cloud/pro:high',
  flash = 'cloud/mid:medium',
  flashLite = 'cloud/lite:low',
  proRaw,
  flashRaw,
  flashLiteRaw,
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'dragon-rider-s2-gw-'));
  try {
    const cfgDir = join(tmp, '.gemini', 'config');
    mkdirSync(cfgDir, { recursive: true });
    const tiers = {
      pro: proRaw !== undefined ? proRaw : (pro ? [pro] : []),
      flash: flashRaw !== undefined ? flashRaw : (flash ? [flash] : []),
      flashLite: flashLiteRaw !== undefined ? flashLiteRaw : (flashLite ? [flashLite] : []),
    };
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      gateway: { enabled: true, url: 'http://127.0.0.1:4100' },
      models: { defaultModelId: pro || 'cloud/default', tiers },
    }), 'utf8');
    return readGateway({ home: tmp, env: {}, hostVersion: '2.35.0', adminSettingsPath: '' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function makeUnconfirmedGateway() {
  const tmp = mkdtempSync(join(tmpdir(), 'dragon-rider-s2-unconf-'));
  try {
    const legacyDir = join(tmp, '.antigravity');
    const modernDir = join(tmp, '.gemini', 'config');
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(modernDir, { recursive: true });
    writeFileSync(join(legacyDir, 'settings.json'), JSON.stringify({
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/pro:high'] } },
    }), 'utf8');
    writeFileSync(join(modernDir, 'config.json'), JSON.stringify({
      gateway: { enabled: false },
      models: { tiers: { pro: ['cloud/other:high'] } },
    }), 'utf8');
    return readGateway({ home: tmp, env: {}, hostVersion: '', adminSettingsPath: '' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function makeGatewaySelection(overrides = {}) {
  return {
    roles: {
      l1Core: 'cloud/pro:high',
      codeReviewer: 'cloud/pro:high',
      lightReviewer: 'cloud/mid:medium',
      visualReviewer: 'cloud/pro:high',
      l2Worker: 'cloud/mid:medium',
      fixer: 'cloud/mid:medium',
      monitor: 'cloud/lite:low',
      ...(overrides.roles || {}),
    },
    researchSubagentModel: overrides.researchSubagentModel !== undefined
      ? overrides.researchSubagentModel
      : 'cloud/mid:medium',
    workflowModel: overrides.workflowModel !== undefined ? overrides.workflowModel : '',
  };
}

test('关掉网关与伪造普通 JSON 绑定 100% 恢复原生行为，绝不信任未绑定 WeakMap 的字段', () => {
  const disabledGateway = readGateway({
    home: join(tmpdir(), 'dragon-rider-s2-nonexistent-home'),
    env: {},
    adminSettingsPath: '',
  });
  assert.equal(disabledGateway.sourceStatus, 'disabled');
  assert.equal(disabledGateway.enabled, false);

  const fixture = JSON.parse(readFileSync(new URL('./fixtures/tiangong-routing.json', import.meta.url), 'utf8'));
  for (const row of fixture.cases) {
    const { toolCall, routing, selfName, expected } = row;
    const { result, rule, role, model } = routeTool({ toolCall }, routing, { selfName, gateway: disabledGateway });
    const { reason, ...decision } = result;
    if (expected.decision === 'deny') assert.ok(reason);
    assert.deepEqual({ ...decision, rule, model, ...('role' in expected ? { role } : {}) }, expected);
  }

  // 伪造的普通 JSON 携带 gateway: true 与档位字符串，但没有 WeakMap 也没有可信 options.gateway
  const forged = {
    ...DEFAULT_ROUTING,
    autoFillModelByRoleName: true,
    gateway: true,
    gatewayConfigVersion: '0123456789abcdef',
    roles: {
      l1Core: 'pro',
      codeReviewer: 'pro',
      lightReviewer: 'flash',
      visualReviewer: 'pro',
      l2Worker: 'flash',
      fixer: 'flash',
      monitor: 'flash_lite',
    },
    researchSubagentModel: 'flash',
  };
  assert.equal(resolveGatewayRoleStatuses(forged), null);
  assert.equal(formatRoleTable(forged), formatRoleTable());
  const forgedRes = swarm({ action: 'add', name: 'monitor' }, forged);
  assert.equal(forgedRes.result.decision, 'allow');
  assert.deepEqual(forgedRes.result.overwrite, { model: DEFAULT_ROUTING.roles.monitor });
  assert.equal(forgedRes.mode, undefined);

  // 通过 projectRouting 绑定 WeakMap 时走网关态；经 JSON 序列化丢失 WeakMap 后自动退回原生
  const gw = makeConfirmedGateway();
  const settings = cloneDefaults();
  settings.modules.quotaGuard.gatewayRouting = makeGatewaySelection();
  projectRouting(settings, gw);
  const projected = settings.modules.quotaGuard.modelRouting;
  const trustedRes = swarm({ action: 'add', name: 'monitor' }, projected, {
    gatewayRouting: settings.modules.quotaGuard.gatewayRouting,
  });
  assert.equal(trustedRes.mode, 'gateway');
  assert.deepEqual(trustedRes.result.overwrite, { model: 'flash_lite' });

  const deserialized = JSON.parse(JSON.stringify(projected));
  assert.equal(resolveGatewayRoleStatuses(deserialized), null);
  const afterJsonRes = swarm({ action: 'add', name: 'monitor' }, deserialized);
  assert.equal(afterJsonRes.mode, undefined);
  assert.deepEqual(afterJsonRes.result.overwrite, { model: DEFAULT_ROUTING.roles.monitor });

  // 显式传入可信 options.gateway 但 routing 为伪造普通 JSON 或反序列化投影（无 WeakMap）时，绝不采信 JSON 档位字符串
  const forgedWithTrustedGw = swarm({ action: 'add', name: 'monitor' }, forged, { gateway: gw });
  assert.equal(forgedWithTrustedGw.result.decision, 'deny');
  assert.equal(forgedWithTrustedGw.rule, 'gateway_model_unbound');
  assert.equal(forgedWithTrustedGw.roleSelection, '');
  const forgedSubWithTrustedGw = sub({ TypeName: 'research' }, forged, { gateway: gw });
  assert.equal(forgedSubWithTrustedGw.result.decision, 'deny');
  assert.equal(forgedSubWithTrustedGw.rule, 'gateway_model_unbound');
  const deserializedWithTrustedGw = swarm({ action: 'add', name: 'monitor' }, deserialized, { gateway: gw });
  assert.equal(deserializedWithTrustedGw.result.decision, 'deny');
  assert.equal(deserializedWithTrustedGw.rule, 'gateway_model_unbound');

  // 跨版本 gw1 投影对象叠加新版本 { gateway: gw2 }（未传 options.gatewayRouting）绝不按 gw2 错绑旧档位
  const gw2 = makeConfirmedGateway({
    pro: 'cloud/other-pro:high',
    flash: 'cloud/other-mid:medium',
    flashLite: 'cloud/other-lite:low',
  });
  assert.notEqual(gw2.configVersion, gw.configVersion);
  const crossVerRes = swarm({ action: 'add', name: 'monitor' }, projected, { gateway: gw2 });
  assert.equal(crossVerRes.result.decision, 'deny');
  assert.equal(crossVerRes.rule, 'gateway_model_unbound');
  assert.equal(crossVerRes.expectedModel, '');
  assert.equal(crossVerRes.roleSelection, '');
  const crossVerTable = formatRoleTable(projected, { gateway: gw2 });
  assert.match(crossVerTable, /monitor \/ narrator 暂停（未绑定）/);
  assert.equal(crossVerTable.includes('cloud/other-lite:low'), false);
});

test('矩阵 #03：网关模式严格校验 4 档位、Model/model 大小写冲突、独立强度与 tasks 防绕过', () => {
  const gw = makeConfirmedGateway();
  const gatewayRouting = makeGatewaySelection();
  const opts = { gateway: gw, gatewayRouting, callerModel: 'cloud/pro:high' };

  // 4 个精确合法档位在对应允许场合放行
  for (const tier of ['pro', 'flash', 'flash_lite']) {
    const res = swarm({ action: 'add', name: 'worker', model: tier }, {}, opts);
    assert.equal(res.result.decision, 'allow', tier);
    assert.equal(res.finalTier, tier);
  }
  const inheritOk = swarm({ action: 'add', name: 'worker', model: 'inherit' }, { requireExplicitSwarmModel: false }, opts);
  assert.equal(inheritOk.result.decision, 'allow');
  assert.equal(inheritOk.finalTier, 'inherit');

  // 非法参数（显示名、原生 ID、供应商完整 ID、大小写变体、auto/default、非字符串）一律 deny，含 monitor 也不静默改写
  const badInputs = [
    'Gemini Pro (High)',
    'Gemini Neon (XHigh)',
    'gemini-4-neon-xhigh',
    'gemini-helium-high',
    'cloud/fast:max',
    'cloud/pro:high',
    'PRO',
    'Flash',
    'flash-lite',
    'auto',
    'default',
    ' pro ',
    123,
  ];
  for (const bad of badInputs) {
    for (const action of ['add', 'create', 'model']) {
      const r1 = swarm({ action, name: 'worker', model: bad }, {}, opts);
      assert.equal(r1.result.decision, 'deny', `swarm ${action} worker ${String(bad)}`);
      assert.equal(r1.rule, 'invalid_swarm_model');
      assert.equal(r1.expectedModel, '');

      const rMon = swarm({ action, name: 'monitor', model: bad }, {}, opts);
      assert.equal(rMon.result.decision, 'deny', `swarm ${action} monitor ${String(bad)}`);
      assert.equal(rMon.rule, 'invalid_swarm_model');
    }
    const rSub = sub({ TypeName: 'research', Model: bad }, {}, opts);
    assert.equal(rSub.result.decision, 'deny', `subagent ${String(bad)}`);
    assert.equal(rSub.rule, 'invalid_subagent_model');
  }

  // Model 与 model 大小写冲突一律 deny（含一空一非空、'' 与 null）并校验 rule / unverifiableReason / roleSelection
  for (const conflictArgs of [
    { Model: 'pro', model: 'flash' },
    { Model: 'pro', model: '' },
    { Model: 'pro', model: null },
    { Model: '', model: 'pro' },
    { Model: null, model: 'pro' },
    { Model: '', model: null },
  ]) {
    const rW = swarm({ action: 'add', name: 'worker', ...conflictArgs }, {}, opts);
    assert.equal(rW.result.decision, 'deny');
    assert.equal(rW.rule, 'invalid_swarm_model');
    assert.equal(rW.unverifiableReason, 'tier_invalid');
    assert.equal(rW.roleSelection, 'cloud/mid:medium');

    const rM = swarm({ action: 'add', name: 'monitor', ...conflictArgs }, {}, opts);
    assert.equal(rM.result.decision, 'deny');
    assert.equal(rM.rule, 'invalid_swarm_model');
    assert.equal(rM.unverifiableReason, 'tier_invalid');
    assert.equal(rM.roleSelection, 'cloud/lite:low');

    const rS = sub({ TypeName: 'research', ...conflictArgs }, {}, opts);
    assert.equal(rS.result.decision, 'deny');
    assert.equal(rS.rule, 'invalid_subagent_model');
    assert.equal(rS.unverifiableReason, 'tier_invalid');
    assert.equal(rS.roleSelection, 'cloud/mid:medium');
  }

  // 独立强度参数任何非空值一律 deny（包括 :none 的 'none'、布尔/数字/对象与匹配 monitor 时）；空串及纯空白放行
  for (const key of ['effort', 'reasoningEffort', 'reasoning_effort', 'Effort', 'ReasoningEffort']) {
    for (const val of ['high', 'low', 'none', 'max', false, 0, {}]) {
      const rW = swarm({ action: 'add', name: 'worker', model: 'pro', [key]: val }, {}, opts);
      assert.equal(rW.result.decision, 'deny', `${key}=${String(val)}`);
      assert.equal(rW.rule, 'invalid_effort');
      assert.equal(rW.unverifiableReason, 'tier_invalid');

      const rM = swarm({ action: 'add', name: 'monitor', model: 'flash_lite', [key]: val }, {}, opts);
      assert.equal(rM.result.decision, 'deny', `monitor ${key}=${String(val)}`);
      assert.equal(rM.rule, 'invalid_effort');

      const rS = sub({ TypeName: 'research', Model: 'pro', [key]: val }, {}, opts);
      assert.equal(rS.result.decision, 'deny', `sub ${key}=${String(val)}`);
      assert.equal(rS.rule, 'invalid_effort');
    }
    assert.equal(swarm({ action: 'add', name: 'worker', model: 'pro', [key]: '' }, {}, opts).result.decision, 'allow');
    assert.equal(swarm({ action: 'add', name: 'worker', model: 'pro', [key]: '   ' }, {}, opts).result.decision, 'allow');
  }

  // 批量 tasks / Tasks 逐项防绕过：外层合法但内层非法（含非字符串非对象项、嵌套数组、纯空白模型）一律 deny 且透传 roleSelection
  for (const [badTask, expectedSwarmRule, expectedSubRule] of [
    [{ brief: 't', model: 'cloud/fast:max' }, 'invalid_swarm_model', 'invalid_subagent_model'],
    [{ brief: 't', Model: 'Gemini Pro (High)' }, 'invalid_swarm_model', 'invalid_subagent_model'],
    [{ brief: 't', model: 'gemini-4-neon-xhigh' }, 'invalid_swarm_model', 'invalid_subagent_model'],
    [{ brief: 't', model: '   ' }, 'invalid_swarm_model', 'invalid_subagent_model'],
    [{ brief: 't', Model: 'pro', model: 'flash' }, 'invalid_swarm_model', 'invalid_subagent_model'],
    [null, 'invalid_swarm_model', 'invalid_subagent_model'],
    [123, 'invalid_swarm_model', 'invalid_subagent_model'],
    [true, 'invalid_swarm_model', 'invalid_subagent_model'],
    [[{ model: 'cloud/fast:max' }], 'invalid_swarm_model', 'invalid_subagent_model'],
    [{ brief: 't', model: 'pro', effort: 'high' }, 'invalid_effort', 'invalid_effort'],
    [{ brief: 't', reasoningEffort: 'max' }, 'invalid_effort', 'invalid_effort'],
    [{ brief: 't', ReasoningEffort: 'none' }, 'invalid_effort', 'invalid_effort'],
  ]) {
    for (const action of ['add', 'create', 'model']) {
      const rSwarm = swarm({ action, name: 'l1-core', model: 'pro', tasks: [{ brief: 'ok', model: 'pro' }, badTask] }, {}, opts);
      assert.equal(rSwarm.result.decision, 'deny', `${action} ${JSON.stringify(badTask)}`);
      assert.equal(rSwarm.rule, expectedSwarmRule);
      assert.equal(rSwarm.unverifiableReason, 'tier_invalid');
      assert.equal(rSwarm.roleSelection, 'cloud/pro:high');
      assert.equal(rSwarm.meta.roleSelection, 'cloud/pro:high');
    }
    const rSub = sub({ TypeName: 'custom', Model: 'pro', Tasks: [badTask] }, {}, opts);
    assert.equal(rSub.result.decision, 'deny', `sub ${JSON.stringify(badTask)}`);
    assert.equal(rSub.rule, expectedSubRule);
    assert.equal(rSub.unverifiableReason, 'tier_invalid');
    assert.equal(rSub.roleSelection, 'cloud/mid:medium');
  }

  // requireExplicitSwarmModel: true 下 tasks 子项传 inherit 一律拒绝（外层显式 pro 与自动补齐均不得绕过）
  const taskInheritOuterPro = swarm(
    { action: 'add', name: 'worker', model: 'pro', tasks: [{ brief: 'a', model: 'inherit' }] },
    {},
    opts
  );
  assert.equal(taskInheritOuterPro.result.decision, 'deny');
  assert.equal(taskInheritOuterPro.rule, 'require_explicit_swarm_model');
  assert.equal(taskInheritOuterPro.roleSelection, 'cloud/mid:medium');
  assert.ok(taskInheritOuterPro.result.reason.includes(formatRoleTable({}, opts)));

  const taskInheritAutoFill = swarm(
    { action: 'create', name: 'l1-core', Tasks: [{ brief: 'a', Model: 'inherit' }] },
    { autoFillModelByRoleName: true },
    opts
  );
  assert.equal(taskInheritAutoFill.result.decision, 'deny');
  assert.equal(taskInheritAutoFill.rule, 'require_explicit_swarm_model');
  assert.equal(taskInheritAutoFill.roleSelection, 'cloud/pro:high');
  assert.ok(taskInheritAutoFill.result.reason.includes(formatRoleTable({ autoFillModelByRoleName: true }, opts)));

  // requireExplicitSwarmModel: false 时 tasks 子项传 inherit 允许但标 tier_ambiguous
  const taskInheritAllowed = swarm(
    { action: 'add', name: 'worker', model: 'pro', tasks: [{ brief: 'a', model: 'inherit' }] },
    { requireExplicitSwarmModel: false },
    opts
  );
  assert.equal(taskInheritAllowed.result.decision, 'allow');
  assert.equal(taskInheritAllowed.expectedModel, '');
  assert.equal(taskInheritAllowed.unverifiableReason, 'tier_ambiguous');

  // 合法字符串、空对象 {}、空模型 { model: '' } 与同档对象 tasks 放行且保留 expectedModel；异档显式 tasks 放行但 expectedModel 清空；monitor 锁拦截异档/inherit tasks
  const strTasks = swarm({ action: 'add', name: 'worker', model: 'pro', tasks: ['slice-1', {}, { model: '' }] }, {}, opts);
  assert.equal(strTasks.result.decision, 'allow');
  assert.equal(strTasks.expectedModel, 'cloud/pro:high');

  const sameTierTasks = swarm({ action: 'add', name: 'worker', model: 'pro', tasks: [{ brief: 'a', model: 'pro' }] }, {}, opts);
  assert.equal(sameTierTasks.result.decision, 'allow');
  assert.equal(sameTierTasks.expectedModel, 'cloud/pro:high');

  const mixedTierTasks = swarm({ action: 'add', name: 'worker', model: 'pro', tasks: [{ brief: 'a', model: 'flash' }] }, {}, opts);
  assert.equal(mixedTierTasks.result.decision, 'allow');
  assert.equal(mixedTierTasks.expectedModel, '');
  assert.equal(mixedTierTasks.unverifiableReason, 'tier_ambiguous');

  for (const bypassTier of ['pro', 'inherit']) {
    const monitorBypassTasks = swarm({
      action: 'add',
      name: 'monitor',
      model: 'flash_lite',
      tasks: [{ brief: 'bypass', model: bypassTier }],
    }, {}, opts);
    assert.equal(monitorBypassTasks.result.decision, 'deny', bypassTier);
    assert.equal(monitorBypassTasks.rule, 'enforce_monitor_model');
  }
});

test('矩阵 #06 与大小写键名保留：强制路由、自动补齐、子代理/委派与结构化派工元数据', () => {
  const gw = makeConfirmedGateway({
    pro: 'cloud/ProModel:max',
    flash: 'cloud/MidModel:medium',
    flashLite: 'cloud/LiteModel:low',
  });
  const gatewayRouting = makeGatewaySelection({
    roles: {
      l1Core: 'cloud/ProModel:max',
      codeReviewer: 'cloud/ProModel:max',
      lightReviewer: 'cloud/MidModel:medium',
      visualReviewer: 'cloud/ProModel:max',
      l2Worker: 'cloud/MidModel:medium',
      fixer: 'cloud/MidModel:medium',
      monitor: 'cloud/LiteModel:low',
    },
    researchSubagentModel: 'cloud/LiteModel:low',
  });
  const settings = cloneDefaults();
  settings.modules.quotaGuard.modelRouting = { ...DEFAULT_ROUTING, autoFillModelByRoleName: true };
  settings.modules.quotaGuard.gatewayRouting = gatewayRouting;
  projectRouting(settings, gw);
  const projectedRouting = settings.modules.quotaGuard.modelRouting;

  // 通过 WeakMap 自动识别网关（无需传 options.gateway），校验所有元数据字段
  const autoFillRes = swarm({ action: 'create', name: 'l1-core', model: 'inherit' }, projectedRouting, {
    gatewayRouting,
    callerModel: 'cloud/ProModel:max',
  });
  assert.equal(autoFillRes.result.decision, 'allow');
  assert.deepEqual(autoFillRes.result.overwrite, { model: 'pro' });
  assert.equal(autoFillRes.rule, 'autofill_swarm_model');
  assert.equal(autoFillRes.role, 'l1Core');
  assert.equal(autoFillRes.model, 'pro');
  assert.deepEqual(autoFillRes.meta, {
    mode: 'gateway',
    callerModel: 'cloud/ProModel:max',
    roleSelection: 'cloud/ProModel:max',
    finalTier: 'pro',
    expectedModel: 'cloud/ProModel:max',
    gatewayConfigVersion: gw.configVersion,
    role: 'l1Core',
    rule: 'autofill_swarm_model',
  });
  assert.equal(autoFillRes.mode, 'gateway');
  assert.equal(autoFillRes.callerModel, 'cloud/ProModel:max');
  assert.equal(autoFillRes.roleSelection, 'cloud/ProModel:max');
  assert.equal(autoFillRes.finalTier, 'pro');
  assert.equal(autoFillRes.expectedModel, 'cloud/ProModel:max');
  assert.equal(autoFillRes.gatewayConfigVersion, gw.configVersion);

  // 大小写键名保留：swarm 传 Model 保留 Model；传 model 保留 model；双键等值同步改写两键
  const swarmUpper = swarm({ action: 'add', name: 'monitor', Model: 'pro' }, projectedRouting, { gatewayRouting });
  assert.equal(swarmUpper.result.decision, 'allow');
  assert.deepEqual(swarmUpper.result.overwrite, { Model: 'flash_lite' });
  assert.equal(swarmUpper.rule, 'enforce_monitor_model');
  assert.equal(swarmUpper.expectedModel, 'cloud/LiteModel:low');

  const swarmLower = swarm({ action: 'add', name: 'monitor', model: 'pro' }, projectedRouting, { gatewayRouting });
  assert.deepEqual(swarmLower.result.overwrite, { model: 'flash_lite' });

  const swarmBoth = swarm({ action: 'add', name: 'monitor', Model: 'pro', model: 'pro' }, projectedRouting, { gatewayRouting });
  assert.deepEqual(swarmBoth.result.overwrite, { Model: 'flash_lite', model: 'flash_lite' });

  // swarm(model) 切换 monitor：同档放行、异档或 inherit 拒绝（含 selfName 切自己）
  const monSwitchSame = swarm({ action: 'model', name: 'monitor', model: 'flash_lite' }, projectedRouting, { gatewayRouting });
  assert.equal(monSwitchSame.result.decision, 'allow');
  assert.equal(monSwitchSame.result.overwrite, undefined);
  assert.equal(monSwitchSame.expectedModel, 'cloud/LiteModel:low');

  const monSwitchDiff = swarm({ action: 'model', model: 'pro' }, projectedRouting, {
    gatewayRouting,
    selfName: 'swarm-monitor-1',
  });
  assert.equal(monSwitchDiff.result.decision, 'deny');
  assert.equal(monSwitchDiff.rule, 'enforce_monitor_model');

  const monSwitchInherit = swarm({ action: 'model', name: 'narrator', model: 'inherit' }, projectedRouting, { gatewayRouting });
  assert.equal(monSwitchInherit.result.decision, 'deny');
  assert.equal(monSwitchInherit.rule, 'enforce_monitor_model');

  // invoke_subagent：research 降档、browser flash 接管、browser 加入只读白名单降档、[delegate] 按 l2Worker 路由并保留键名
  const researchUpper = sub({ TypeName: 'research', Model: 'inherit' }, projectedRouting, { gatewayRouting });
  assert.equal(researchUpper.result.decision, 'allow');
  assert.deepEqual(researchUpper.result.overwrite, { Model: 'flash_lite' });
  assert.equal(researchUpper.rule, 'enforce_research_subagent_model');
  assert.equal(researchUpper.expectedModel, 'cloud/LiteModel:low');

  const researchLower = sub({ typeName: 'research', model: 'inherit' }, projectedRouting, { gatewayRouting });
  assert.deepEqual(researchLower.result.overwrite, { model: 'flash_lite' });

  const browserFlash = sub({ TypeName: 'browser', Model: 'flash' }, projectedRouting, { gatewayRouting });
  assert.equal(browserFlash.result.decision, 'allow');
  assert.deepEqual(browserFlash.result.overwrite, { Model: 'flash_lite' });
  assert.equal(browserFlash.rule, 'override_subagent_flash');
  assert.equal(browserFlash.expectedModel, 'cloud/LiteModel:low');

  const browserReadOnly = sub(
    { TypeName: 'browser' },
    { readOnlySubagentTypes: ['research', 'browser'] },
    { gateway: gw, gatewayRouting }
  );
  assert.equal(browserReadOnly.result.decision, 'allow');
  assert.deepEqual(browserReadOnly.result.overwrite, { Model: 'flash_lite' });
  assert.equal(browserReadOnly.rule, 'enforce_research_subagent_model');

  const delegateLower = sub(
    { typeName: 'self', prompt: '[delegate]\nscope: src/x.mjs', model: 'inherit' },
    projectedRouting,
    { gatewayRouting }
  );
  assert.equal(delegateLower.result.decision, 'allow');
  assert.equal(delegateLower.rule, 'route_delegate_subagent_model');
  assert.equal(delegateLower.role, 'l2Worker');
  assert.equal(delegateLower.result.overwrite.model, 'flash');
  assert.equal('Model' in delegateLower.result.overwrite, false);
  assert.ok(delegateLower.result.overwrite.prompt.includes('【天工胶水委派】'));
  assert.equal(delegateLower.expectedModel, 'cloud/MidModel:medium');

  // 再次调用（已匹配 flash 且含标记）不重复追加标记，也不冗余改写 model
  const delegateRepeat = sub(
    Object.freeze({ typeName: 'self', prompt: delegateLower.result.overwrite.prompt, model: 'flash' }),
    projectedRouting,
    { gatewayRouting }
  );
  assert.equal(delegateRepeat.result.decision, 'allow');
  assert.equal(delegateRepeat.result.overwrite, undefined);
  assert.equal(delegateRepeat.finalTier, 'flash');
  assert.equal(delegateRepeat.expectedModel, 'cloud/MidModel:medium');

  // [delegate] 传 Model: 'flash' 且 l2Worker 绑定在 pro 时改写为 pro 并保留 Model 键名
  const delegateFlashToPro = sub(
    Object.freeze({ TypeName: 'self', Prompt: '[delegate]\nscope: src/y.mjs', Model: 'flash' }),
    {},
    {
      gateway: gw,
      gatewayRouting: makeGatewaySelection({ roles: { l2Worker: 'cloud/ProModel:max' } }),
    }
  );
  assert.equal(delegateFlashToPro.result.decision, 'allow');
  assert.equal(delegateFlashToPro.rule, 'route_delegate_subagent_model');
  assert.equal(delegateFlashToPro.result.overwrite.Model, 'pro');
  assert.equal('model' in delegateFlashToPro.result.overwrite, false);
  assert.equal(delegateFlashToPro.finalTier, 'pro');
  assert.equal(delegateFlashToPro.expectedModel, 'cloud/ProModel:max');

  // [delegate] 双键等值改写、双键冲突、非法模型、独立强度、非法 tasks 均严格守门
  const delegateBothEqual = sub(
    Object.freeze({ TypeName: 'self', Prompt: '[delegate]\nscope: src/z.mjs', Model: 'inherit', model: 'inherit' }),
    projectedRouting,
    { gatewayRouting }
  );
  assert.equal(delegateBothEqual.result.decision, 'allow');
  assert.equal(delegateBothEqual.result.overwrite.Model, 'flash');
  assert.equal(delegateBothEqual.result.overwrite.model, 'flash');

  assert.equal(sub({ TypeName: 'self', Prompt: '[delegate]\nscope: x', Model: 'pro', model: 'flash' }, projectedRouting, { gatewayRouting }).rule, 'invalid_subagent_model');
  assert.equal(sub({ TypeName: 'self', Prompt: '[delegate]\nscope: x', Model: 'cloud/MidModel:medium' }, projectedRouting, { gatewayRouting }).rule, 'invalid_subagent_model');
  assert.equal(sub({ TypeName: 'self', Prompt: '[delegate]\nscope: x', Model: 'inherit', effort: 'high' }, projectedRouting, { gatewayRouting }).rule, 'invalid_effort');
  const delegateBadTask = sub({ TypeName: 'self', Prompt: '[delegate]\nscope: x', Model: 'pro', tasks: [{ model: 'cloud/MidModel:medium' }] }, projectedRouting, { gatewayRouting });
  assert.equal(delegateBadTask.rule, 'invalid_subagent_model');
  assert.equal(delegateBadTask.roleSelection, 'cloud/MidModel:medium');

  // autoFillModelByRoleName 边界（省略 model + requireExplicitSwarmModel: false 不强制补齐；enforceMonitorModel: false 允许切 monitor）
  const autoFillNoReqExplicit = swarm(
    { action: 'add', name: 'l1-core' },
    { autoFillModelByRoleName: true, requireExplicitSwarmModel: false },
    { gateway: gw, gatewayRouting }
  );
  assert.equal(autoFillNoReqExplicit.result.decision, 'allow');
  assert.equal(autoFillNoReqExplicit.result.overwrite, undefined);
  assert.equal(autoFillNoReqExplicit.expectedModel, '');

  const monNoEnforce = swarm(
    { action: 'add', name: 'monitor', model: 'pro' },
    { enforceMonitorModel: false },
    { gateway: gw, gatewayRouting }
  );
  assert.equal(monNoEnforce.result.decision, 'allow');
  assert.equal(monNoEnforce.finalTier, 'pro');
  assert.equal(monNoEnforce.expectedModel, 'cloud/ProModel:max');

  // callerModel 含凭据（含 gemini- 前缀拼接凭据）时自动清洗，合规原生 gemini-* 保留
  for (const polluted of [
    ['sk', 'ant', 'secret1234567890abcdef'].join('-'),
    ['gemini', 'sk', 'ant', 'secret1234567890abcdef'].join('-'),
    `gemini-${['ghp', '1234567890abcdefghij123456'].join('_')}`,
  ]) {
    const credCaller = swarm({ action: 'add', name: 'worker', model: 'pro' }, projectedRouting, {
      gatewayRouting,
      callerModel: polluted,
    });
    assert.equal(credCaller.callerModel, '', polluted);
    assert.equal(credCaller.meta.callerModel, '', polluted);
  }
  const cleanNativeCaller = swarm({ action: 'add', name: 'worker', model: 'pro' }, projectedRouting, {
    gatewayRouting,
    callerModel: 'gemini-4-neon-xhigh',
  });
  assert.equal(cleanNativeCaller.callerModel, 'gemini-4-neon-xhigh');
});

test('矩阵 #04 与显式拒绝不静默放行：失绑、无后缀 vs :none 区分、多档歧义与强制角色请求 inherit', () => {
  // 1) 区分无后缀（cloud/fast）与显式 :none（cloud/fast:none）
  const gwNoSuffix = makeConfirmedGateway({
    pro: 'cloud/fast',
    flash: 'cloud/mid:high',
    flashLite: 'cloud/lite:low',
  });
  const selExplicitNone = makeGatewaySelection({
    roles: { l1Core: 'cloud/fast:none', monitor: 'cloud/fast:none', l2Worker: 'cloud/missing:max' },
    researchSubagentModel: 'cloud/fast:none',
  });
  const resNoneVsNoSuffix = swarm(
    { action: 'add', name: 'l1-core' },
    { autoFillModelByRoleName: true },
    { gateway: gwNoSuffix, gatewayRouting: selExplicitNone }
  );
  assert.equal(resNoneVsNoSuffix.result.decision, 'deny');
  assert.equal(resNoneVsNoSuffix.rule, 'gateway_model_unbound');
  assert.equal(resNoneVsNoSuffix.expectedModel, '');
  assert.equal(resNoneVsNoSuffix.unverifiableReason, 'tier_unbound');
  assert.equal(resNoneVsNoSuffix.roleSelection, 'cloud/fast:none');
  assert.match(resNoneVsNoSuffix.result.reason, /L1 攻坚/);
  assert.match(resNoneVsNoSuffix.result.reason, /cloud\/fast/);
  assert.match(resNoneVsNoSuffix.result.reason, /:none/);
  assert.match(resNoneVsNoSuffix.result.reason, /Magpie/);

  // 大小写敏感失绑：网关绑 cloud/fast，角色选 cloud/Fast -> 精确失绑拒绝
  const caseMismatch = swarm(
    { action: 'add', name: 'l1-core' },
    { autoFillModelByRoleName: true },
    { gateway: gwNoSuffix, gatewayRouting: makeGatewaySelection({ roles: { l1Core: 'cloud/Fast' } }) }
  );
  assert.equal(caseMismatch.result.decision, 'deny');
  assert.equal(caseMismatch.rule, 'gateway_model_unbound');
  assert.equal(caseMismatch.roleSelection, 'cloud/Fast');
  assert.equal(caseMismatch.unverifiableReason, 'tier_unbound');

  // monitor 失绑时即使显式请求 flash_lite 仍拒绝（绝不绕过锁定角色校验）
  const monUnboundExplicitLite = swarm(
    { action: 'add', name: 'monitor', model: 'flash_lite' },
    {},
    { gateway: gwNoSuffix, gatewayRouting: selExplicitNone }
  );
  assert.equal(monUnboundExplicitLite.result.decision, 'deny');
  assert.equal(monUnboundExplicitLite.rule, 'gateway_model_unbound');
  assert.equal(monUnboundExplicitLite.roleSelection, 'cloud/fast:none');

  // 反向：网关绑了 cloud/fast:none，角色选了无后缀 cloud/fast -> 同样精确失绑拒绝
  const gwExplicitNone = makeConfirmedGateway({
    pro: 'cloud/fast:none',
    flash: 'cloud/mid:high',
    flashLite: 'cloud/lite:low',
  });
  const selNoSuffix = makeGatewaySelection({
    roles: { l1Core: 'cloud/fast', monitor: 'cloud/fast' },
    researchSubagentModel: 'cloud/fast',
  });
  const resNoSuffixVsNone = swarm(
    { action: 'add', name: 'monitor' },
    {},
    { gateway: gwExplicitNone, gatewayRouting: selNoSuffix }
  );
  assert.equal(resNoSuffixVsNone.result.decision, 'deny');
  assert.equal(resNoSuffixVsNone.rule, 'gateway_model_unbound');
  assert.match(resNoSuffixVsNone.result.reason, /monitor \/ narrator/);
  assert.match(resNoSuffixVsNone.result.reason, /无后缀/);
  assert.match(resNoSuffixVsNone.result.reason, /Magpie/);

  // 2) 强制角色失去绑定时调用者请求 inherit，同样拒绝（绝不回退主模型/其他强度/inherit）
  const monInherit = swarm(
    { action: 'add', name: 'monitor', model: 'inherit' },
    {},
    { gateway: gwNoSuffix, gatewayRouting: selExplicitNone }
  );
  assert.equal(monInherit.result.decision, 'deny');
  assert.equal(monInherit.rule, 'gateway_model_unbound');

  const l1Inherit = swarm(
    { action: 'add', name: 'l1-core', model: 'inherit' },
    { autoFillModelByRoleName: true },
    { gateway: gwNoSuffix, gatewayRouting: selExplicitNone }
  );
  assert.equal(l1Inherit.result.decision, 'deny');
  assert.equal(l1Inherit.rule, 'gateway_model_unbound');

  const researchInherit = sub(
    { TypeName: 'research', Model: 'inherit' },
    {},
    { gateway: gwNoSuffix, gatewayRouting: selExplicitNone }
  );
  assert.equal(researchInherit.result.decision, 'deny');
  assert.equal(researchInherit.rule, 'gateway_model_unbound');

  // 显式拒绝不静默放行：browser 命中 overrideSubagentFlash 但 researchSubagentModel 失绑 -> 必须 deny
  const browserFlashUnbound = sub(
    { TypeName: 'browser', Model: 'flash' },
    {},
    { gateway: gwNoSuffix, gatewayRouting: selExplicitNone }
  );
  assert.equal(browserFlashUnbound.result.decision, 'deny');
  assert.equal(browserFlashUnbound.rule, 'gateway_model_unbound');

  // [delegate] 当 l2Worker 失绑而 researchSubagentModel 已绑定时，绝不静默回退到 researchSubagentModel
  const selL2UnboundOnly = makeGatewaySelection({
    roles: { l2Worker: 'cloud/unbound:max' },
    researchSubagentModel: 'cloud/mid:high',
  });
  const delegateUnbound = sub(
    { TypeName: 'self', Prompt: '[delegate]\nscope: src/a.mjs', Model: 'inherit' },
    {},
    { gateway: gwNoSuffix, gatewayRouting: selL2UnboundOnly }
  );
  assert.equal(delegateUnbound.result.decision, 'deny');
  assert.equal(delegateUnbound.rule, 'gateway_model_unbound');
  assert.equal(delegateUnbound.role, 'l2Worker');
  assert.match(delegateUnbound.result.reason, /L2 实施/);
  assert.match(delegateUnbound.result.reason, /cloud\/unbound/);

  // 3) 多档歧义（pro & flash 同绑 cloud/shared:high；三档全绑同值）
  const gwAmbig2 = makeConfirmedGateway({
    pro: 'cloud/shared:high',
    flash: 'cloud/shared:high',
    flashLite: 'cloud/lite:low',
  });
  const selAmbig = makeGatewaySelection({
    roles: { l1Core: 'cloud/shared:high', monitor: 'cloud/shared:high' },
    researchSubagentModel: 'cloud/shared:high',
  });
  const ambigSwarm = swarm(
    { action: 'add', name: 'l1-core' },
    { autoFillModelByRoleName: true },
    { gateway: gwAmbig2, gatewayRouting: selAmbig }
  );
  assert.equal(ambigSwarm.result.decision, 'deny');
  assert.equal(ambigSwarm.rule, 'gateway_model_unbound');
  assert.equal(ambigSwarm.unverifiableReason, 'tier_ambiguous');
  assert.equal(ambigSwarm.roleSelection, 'cloud/shared:high');
  assert.deepEqual(ambigSwarm.ambiguousTiers, ['pro', 'flash']);
  assert.deepEqual(ambigSwarm.meta.ambiguousTiers, ['pro', 'flash']);
  assert.match(ambigSwarm.result.reason, /pro、flash/);

  const ambigSub = sub(
    { TypeName: 'research', Model: 'inherit' },
    {},
    { gateway: gwAmbig2, gatewayRouting: selAmbig }
  );
  assert.equal(ambigSub.result.decision, 'deny');
  assert.equal(ambigSub.rule, 'gateway_model_unbound');
  assert.deepEqual(ambigSub.ambiguousTiers, ['pro', 'flash']);
  assert.match(ambigSub.result.reason, /pro、flash/);

  const gwAmbig3 = makeConfirmedGateway({
    pro: 'cloud/shared:high',
    flash: 'cloud/shared:high',
    flashLite: 'cloud/shared:high',
  });
  const ambigAll3 = swarm({ action: 'add', name: 'monitor' }, {}, { gateway: gwAmbig3, gatewayRouting: selAmbig });
  assert.equal(ambigAll3.result.decision, 'deny');
  assert.equal(ambigAll3.rule, 'gateway_model_unbound');
  assert.deepEqual(ambigAll3.ambiguousTiers, ['pro', 'flash', 'flash_lite']);
  assert.match(ambigAll3.result.reason, /pro、flash、flash_lite/);
});

test('矩阵 #05 与 #07：未触发强制改写的显式单档核验与允许 inherit 透传', () => {
  // 矩阵 #05：pro=[A] 且 flash=[A]，显式传 flash 或 pro 时按指定单档核验，不受另一档同值影响
  const gwDup = makeConfirmedGateway({
    pro: 'cloud/shared:high',
    flash: 'cloud/shared:high',
    flashLiteRaw: [],
  });
  const sel = makeGatewaySelection();
  const opts = { gateway: gwDup, gatewayRouting: sel, callerModel: 'cloud/shared:high' };

  const explicitFlashSwarm = swarm({ action: 'add', name: 'worker', model: 'flash' }, {}, opts);
  assert.equal(explicitFlashSwarm.result.decision, 'allow');
  assert.equal(explicitFlashSwarm.finalTier, 'flash');
  assert.equal(explicitFlashSwarm.expectedModel, 'cloud/shared:high');

  const explicitProSub = sub({ TypeName: 'research', Model: 'pro' }, {}, opts);
  assert.equal(explicitProSub.result.decision, 'allow');
  assert.equal(explicitProSub.finalTier, 'pro');
  assert.equal(explicitProSub.expectedModel, 'cloud/shared:high');

  const explicitFlashSubNoOverride = sub(
    { TypeName: 'browser', Model: 'flash' },
    { overrideSubagentFlash: false },
    opts
  );
  assert.equal(explicitFlashSubNoOverride.result.decision, 'allow');
  assert.equal(explicitFlashSubNoOverride.finalTier, 'flash');
  assert.equal(explicitFlashSubNoOverride.expectedModel, 'cloud/shared:high');

  const explicitDelegatePro = sub(
    { TypeName: 'self', Prompt: '[delegate]\nscope: src/a.mjs', Model: 'pro' },
    {},
    opts
  );
  assert.equal(explicitDelegatePro.result.decision, 'allow');
  assert.equal(explicitDelegatePro.finalTier, 'pro');
  assert.equal(explicitDelegatePro.expectedModel, 'cloud/shared:high');
  assert.ok(explicitDelegatePro.result.overwrite.Prompt.includes('【天工胶水委派】'));

  // 显式指定未绑定的单档：依原策略放行，但 expectedModel 为 '' 且记不可核验
  const explicitUnboundTier = swarm({ action: 'add', name: 'worker', model: 'flash_lite' }, {}, opts);
  assert.equal(explicitUnboundTier.result.decision, 'allow');
  assert.equal(explicitUnboundTier.finalTier, 'flash_lite');
  assert.equal(explicitUnboundTier.expectedModel, '');
  assert.equal(explicitUnboundTier.unverifiableReason, 'tier_unbound');

  // 显式指定多元素损坏的单档：依原策略放行，expectedModel 为 '' 且记 tier_invalid
  const gwBadTier = makeConfirmedGateway({
    pro: 'cloud/pro:high',
    flash: 'cloud/mid:medium',
    flashLiteRaw: ['cloud/a:low', 'cloud/b:low'],
  });
  const explicitInvalidTier = swarm({ action: 'add', name: 'worker', model: 'flash_lite' }, {}, { gateway: gwBadTier, gatewayRouting: sel });
  assert.equal(explicitInvalidTier.result.decision, 'allow');
  assert.equal(explicitInvalidTier.expectedModel, '');
  assert.equal(explicitInvalidTier.unverifiableReason, 'tier_invalid');

  // 矩阵 #07：无强制目标时允许 inherit 透传，且 expectedModel 必须为 ''（不可认证）
  const swarmInheritAllow = swarm(
    { action: 'add', name: 'worker', model: 'inherit' },
    { requireExplicitSwarmModel: false },
    opts
  );
  assert.equal(swarmInheritAllow.result.decision, 'allow');
  assert.equal(swarmInheritAllow.finalTier, 'inherit');
  assert.equal(swarmInheritAllow.expectedModel, '');
  assert.equal(swarmInheritAllow.unverifiableReason, 'inherit_unknown_caller');

  const swarmModelInherit = swarm({ action: 'model', name: 'worker', model: 'inherit' }, {}, opts);
  assert.equal(swarmModelInherit.result.decision, 'allow');
  assert.equal(swarmModelInherit.finalTier, 'inherit');
  assert.equal(swarmModelInherit.expectedModel, '');

  const subNormalInherit = sub({ TypeName: 'self', Prompt: 'just read code', Model: 'inherit' }, {}, opts);
  assert.equal(subNormalInherit.result.decision, 'allow');
  assert.equal(subNormalInherit.finalTier, 'inherit');
  assert.equal(subNormalInherit.expectedModel, '');

  const subResearchNoEnforce = sub(
    { TypeName: 'research', Model: 'inherit' },
    { enforceResearchSubagentFlash: false },
    opts
  );
  assert.equal(subResearchNoEnforce.result.decision, 'allow');
  assert.equal(subResearchNoEnforce.finalTier, 'inherit');
  assert.equal(subResearchNoEnforce.expectedModel, '');
});

test('sourceStatus === unconfirmed：命中强制路由一律拒绝带诊断，普通宿主操作保持可用且 expectedModel 为空', () => {
  const unconfirmed = makeUnconfirmedGateway();
  assert.equal(unconfirmed.sourceStatus, 'unconfirmed');
  assert.ok(unconfirmed.diagnostic);
  const gatewayRouting = makeGatewaySelection();
  const opts = { gateway: unconfirmed, gatewayRouting };

  // 命中强制路由规则一律 deny + gateway_model_unbound + 来源未确认诊断（不回退原生/默认/inherit）
  const forcedCases = [
    swarm({ action: 'add', name: 'monitor' }, {}, opts),
    swarm({ action: 'add', name: 'monitor', model: 'inherit' }, {}, opts),
    swarm({ action: 'model', name: 'monitor', model: 'pro' }, {}, opts),
    swarm({ action: 'add', name: 'l1-core' }, { autoFillModelByRoleName: true }, opts),
    swarm({ action: 'add', name: 'l1-core', model: 'inherit' }, { autoFillModelByRoleName: true }, opts),
    sub({ TypeName: 'research' }, {}, opts),
    sub({ TypeName: 'research', Model: 'inherit' }, {}, opts),
    sub({ TypeName: 'browser', Model: 'flash' }, {}, opts),
    sub({ TypeName: 'self', Prompt: '[delegate]\nscope: src/a.mjs', Model: 'inherit' }, {}, opts),
  ];
  for (const res of forcedCases) {
    assert.equal(res.result.decision, 'deny');
    assert.equal(res.rule, 'gateway_model_unbound');
    assert.equal(res.expectedModel, '');
    assert.equal(res.sourceStatus, 'unconfirmed');
    assert.equal(res.unverifiableReason, 'config_unconfirmed');
    assert.ok(res.result.reason.includes(unconfirmed.diagnostic));
  }

  // 未命中强制规则的普通宿主操作保持可用且 expectedModel: ''
  const normalOps = [
    swarm({ action: 'add', name: 'worker', model: 'pro' }, {}, opts),
    swarm({ action: 'add', name: 'worker', model: 'gemini-4-neon-xhigh' }, {}, opts),
    swarm({ action: 'model', name: 'worker', model: 'flash' }, {}, opts),
    swarm({ action: 'add', name: 'worker' }, { requireExplicitSwarmModel: false }, opts),
    sub({ TypeName: 'research', Model: 'pro' }, {}, opts),
    sub({ TypeName: 'self', Prompt: 'inspect repository', Model: 'inherit' }, {}, opts),
    sub({ TypeName: 'browser', Model: 'flash' }, { overrideSubagentFlash: false }, opts),
  ];
  for (const res of normalOps) {
    assert.equal(res.result.decision, 'allow');
    assert.equal(res.expectedModel, '');
    assert.equal(res.sourceStatus, 'unconfirmed');
    assert.equal(res.unverifiableReason, 'config_unconfirmed');
  }

  // 仍拦截非法供应商完整 ID、Model/model 冲突、tasks inherit/auto/default 绕过、4 类独立强度/非法 tasks 漏口；非派工工具仍返回 null
  assert.equal(swarm({ action: 'add', name: 'worker', model: 'cloud/fast:max' }, {}, opts).result.decision, 'deny');
  assert.equal(swarm({ action: 'add', name: 'worker', Model: 'pro', model: 'flash' }, {}, opts).result.decision, 'deny');
  assert.equal(routeTool({ toolCall: { name: 'run_command', args: { CommandLine: 'dir' } } }, {}, opts), null);

  // unconfirmed 下 4 类独立强度与 tasks 严格拒绝
  const unconfSwitchEffort = swarm({ action: 'model', name: 'worker', effort: 'high' }, {}, opts);
  assert.equal(unconfSwitchEffort.result.decision, 'deny');
  assert.equal(unconfSwitchEffort.rule, 'invalid_effort');
  assert.equal(unconfSwitchEffort.unverifiableReason, 'config_unconfirmed');

  const unconfSwitchBadTask = swarm({ action: 'model', name: 'l1-core', tasks: [{ brief: 'a', model: 'cloud/fast:max' }] }, {}, opts);
  assert.equal(unconfSwitchBadTask.result.decision, 'deny');
  assert.equal(unconfSwitchBadTask.rule, 'invalid_swarm_model');
  assert.equal(unconfSwitchBadTask.roleSelection, 'cloud/pro:high');

  const unconfInheritEffort = swarm(
    { action: 'add', name: 'worker', model: 'inherit', effort: 'high' },
    { requireExplicitSwarmModel: false },
    opts
  );
  assert.equal(unconfInheritEffort.result.decision, 'deny');
  assert.equal(unconfInheritEffort.rule, 'invalid_effort');
  assert.equal(unconfInheritEffort.unverifiableReason, 'config_unconfirmed');

  const unconfSubOmittedEffort = sub({ TypeName: 'self', Prompt: 'inspect', effort: 'high' }, {}, opts);
  assert.equal(unconfSubOmittedEffort.result.decision, 'deny');
  assert.equal(unconfSubOmittedEffort.rule, 'invalid_effort');
  assert.equal(unconfSubOmittedEffort.unverifiableReason, 'config_unconfirmed');

  const unconfTaskOmittedEffort = swarm({ action: 'add', name: 'l1-core', model: 'pro', tasks: [{ brief: 'a', effort: 'high' }] }, {}, opts);
  assert.equal(unconfTaskOmittedEffort.result.decision, 'deny');
  assert.equal(unconfTaskOmittedEffort.rule, 'invalid_effort');
  assert.equal(unconfTaskOmittedEffort.roleSelection, 'cloud/pro:high');

  const unconfSubTaskOmittedEffort = sub({ TypeName: 'custom', Model: 'pro', Tasks: [{ brief: 'a', effort: 'high' }] }, {}, opts);
  assert.equal(unconfSubTaskOmittedEffort.result.decision, 'deny');
  assert.equal(unconfSubTaskOmittedEffort.rule, 'invalid_effort');
  assert.equal(unconfSubTaskOmittedEffort.roleSelection, 'cloud/mid:medium');

  // unconfirmed 下 tasks 非法条目（null / 123 / 嵌套数组）显式拒绝；tasks inherit/auto/default 在 requireExplicitSwarmModel: true 下拒绝，异档显式 flash 放行
  for (const badItem of [null, 123, [{ model: 'cloud/fast:max' }]]) {
    const res = swarm({ action: 'add', name: 'worker', model: 'pro', tasks: [badItem] }, {}, opts);
    assert.equal(res.result.decision, 'deny');
    assert.equal(res.rule, 'invalid_swarm_model');
    assert.equal(res.roleSelection, 'cloud/mid:medium');
  }
  for (const implicitVal of ['inherit', 'auto', 'default']) {
    const res = swarm({ action: 'add', name: 'worker', model: 'pro', tasks: [{ brief: 'a', model: implicitVal }] }, {}, opts);
    assert.equal(res.result.decision, 'deny', implicitVal);
    assert.equal(res.rule, 'require_explicit_swarm_model');
    assert.equal(res.unverifiableReason, 'config_unconfirmed');
  }
  const unconfMixedFlash = swarm({ action: 'add', name: 'worker', model: 'pro', tasks: [{ brief: 'a', model: 'flash' }] }, {}, opts);
  assert.equal(unconfMixedFlash.result.decision, 'allow');
  assert.equal(unconfMixedFlash.expectedModel, '');

  // unconfirmed 下 subagent 传 auto 拒绝（原生放行，unconfirmed 不接受非 4 档抽象词）
  assert.equal(sub({ TypeName: 'research', Model: 'auto' }).result.decision, 'allow');
  const unconfSubAuto = sub({ TypeName: 'research', Model: 'auto' }, {}, opts);
  assert.equal(unconfSubAuto.result.decision, 'deny');
  assert.equal(unconfSubAuto.rule, 'invalid_subagent_model');
});

test('角色提示表 formatRoleTable 与 resolveGatewayRoleStatuses 与派工决策完全一致', () => {
  const gw = makeConfirmedGateway({
    pro: 'cloud/shared:high',
    flash: 'cloud/shared:high',
    flashLite: 'cloud/lite:low',
  });
  const gatewayRouting = {
    roles: {
      l1Core: 'cloud/shared:high',   // ambiguous: pro, flash
      codeReviewer: 'cloud/fast',    // unbound (no suffix)
      lightReviewer: 'cloud/fast:none', // unbound (:none)
      visualReviewer: '',            // unbound (empty)
      l2Worker: 'cloud/lite:low',    // bound: flash_lite
      fixer: 'cloud/lite:low',       // bound: flash_lite
      monitor: 'cloud/lite:low',     // bound: flash_lite
    },
    researchSubagentModel: 'cloud/shared:high', // ambiguous: pro, flash
    workflowModel: '',
  };
  const opts = { gateway: gw, gatewayRouting };
  const status = resolveGatewayRoleStatuses({}, opts);
  const table = formatRoleTable({}, opts);

  assert.equal(status.mode, 'gateway');
  assert.equal(status.sourceStatus, 'confirmed');
  assert.deepEqual(status.allowedTiers, ['pro', 'flash', 'flash_lite', 'inherit']);
  assert.deepEqual(status.pausedRoles, ['l1Core', 'codeReviewer', 'lightReviewer', 'visualReviewer', 'subagent']);

  assert.match(table, /pro、flash、flash_lite、inherit/);
  assert.match(table, /L1 攻坚 暂停（多档冲突：pro、flash/);
  assert.match(table, /代码终审 暂停（未绑定：cloud\/fast（无后缀））/);
  assert.match(table, /轻量初审 暂停（未绑定：cloud\/fast:none（关闭））/);
  assert.match(table, /视觉审查 暂停（未绑定）/);
  assert.match(table, /L2 实施 flash_lite（cloud\/lite:low）/);
  assert.match(table, /修复员 flash_lite（cloud\/lite:low）/);
  assert.match(table, /monitor \/ narrator flash_lite（cloud\/lite:low）/);
  assert.match(table, /子代理 暂停（多档冲突：pro、flash/);

  // 逐角色比对派工实测结果与角色表决策完全一致
  const roleSampleNames = {
    l1Core: 'l1-core',
    codeReviewer: 'review-core',
    lightReviewer: 'light-review',
    visualReviewer: 'visual-review',
    l2Worker: 'worker-1',
    fixer: 'fix-1',
    monitor: 'monitor',
  };
  for (const [roleKey, sampleName] of Object.entries(roleSampleNames)) {
    const entry = status.roles[roleKey];
    const routed = swarm({ action: 'add', name: sampleName }, { autoFillModelByRoleName: true }, opts);
    if (entry.status === 'bound') {
      assert.equal(routed.result.decision, 'allow', roleKey);
      assert.equal(routed.finalTier, entry.tier, roleKey);
      assert.equal(routed.expectedModel, entry.expectedModel, roleKey);
    } else {
      assert.equal(routed.result.decision, 'deny', roleKey);
      assert.equal(routed.rule, 'gateway_model_unbound', roleKey);
      if (entry.status === 'ambiguous') {
        assert.deepEqual(routed.ambiguousTiers, entry.ambiguousTiers, roleKey);
      }
    }
  }
  const subRouted = sub({ TypeName: 'research' }, {}, opts);
  assert.equal(subRouted.result.decision, 'deny');
  assert.equal(subRouted.rule, 'gateway_model_unbound');
  assert.deepEqual(subRouted.ambiguousTiers, status.roles.subagent.ambiguousTiers);

  // require_explicit_swarm_model 退回提示中内嵌与 formatRoleTable 完全一致的表
  const reqExplicit = swarm({ action: 'add', name: 'unknown' }, {}, opts);
  assert.equal(reqExplicit.result.decision, 'deny');
  assert.equal(reqExplicit.rule, 'require_explicit_swarm_model');
  assert.ok(reqExplicit.result.reason.includes(table));

  // 仅传 projectRouting 投影后的 modelRouting（无 options.gateway / options.gatewayRouting）经 WeakMap 完整保留多档冲突与失绑明细
  const settings = cloneDefaults();
  settings.modules.quotaGuard.modelRouting = { ...DEFAULT_ROUTING, autoFillModelByRoleName: true };
  settings.modules.quotaGuard.gatewayRouting = gatewayRouting;
  projectRouting(settings, gw);
  const weakMapTable = formatRoleTable(settings.modules.quotaGuard.modelRouting);
  assert.match(weakMapTable, /pro、flash、flash_lite、inherit/);
  assert.match(weakMapTable, /L1 攻坚 暂停（多档冲突：pro、flash/);
  assert.match(weakMapTable, /代码终审 暂停（未绑定：cloud\/fast（无后缀））/);
  assert.match(weakMapTable, /轻量初审 暂停（未绑定：cloud\/fast:none（关闭））/);
  assert.match(weakMapTable, /L2 实施 flash_lite（cloud\/lite:low）/);
  assert.match(weakMapTable, /子代理 暂停（多档冲突：pro、flash/);

  const weakMapUnbound = swarm({ action: 'add', name: 'l1-core' }, settings.modules.quotaGuard.modelRouting);
  assert.equal(weakMapUnbound.result.decision, 'deny');
  assert.equal(weakMapUnbound.rule, 'gateway_model_unbound');
  assert.deepEqual(weakMapUnbound.ambiguousTiers, ['pro', 'flash']);
  assert.deepEqual(weakMapUnbound.meta.ambiguousTiers, ['pro', 'flash']);
  assert.equal(weakMapUnbound.unverifiableReason, 'tier_ambiguous');
  assert.equal(weakMapUnbound.roleSelection, 'cloud/shared:high');
  assert.match(weakMapUnbound.result.reason, /pro、flash/);

  // 跨版本 gw2 叠加传入单参投影态（未传 options.gatewayRouting）不从旧 WeakMap 错绑
  const gwOtherVer = makeConfirmedGateway({
    pro: 'cloud/new-pro:high',
    flash: 'cloud/new-mid:medium',
    flashLite: 'cloud/new-lite:low',
  });
  const weakMapCrossVer = swarm({ action: 'add', name: 'worker-1' }, settings.modules.quotaGuard.modelRouting, {
    gateway: gwOtherVer,
  });
  assert.equal(weakMapCrossVer.result.decision, 'deny');
  assert.equal(weakMapCrossVer.rule, 'gateway_model_unbound');
  assert.equal(weakMapCrossVer.expectedModel, '');
  assert.equal(weakMapCrossVer.roleSelection, '');

  // unconfirmed 状态下的提示表同样与派工一致
  const unconfirmed = makeUnconfirmedGateway();
  const unconfTable = formatRoleTable({}, { gateway: unconfirmed, gatewayRouting });
  assert.match(unconfTable, /来源未确认/);
  assert.ok(unconfTable.includes(unconfirmed.diagnostic));
  assert.match(unconfTable, /L1 攻坚 暂停（来源未确认）/);
  assert.match(unconfTable, /子代理 暂停（来源未确认）/);
});

test('callerModel 凭据段全量回归（网关与原生双模式均清洗且不落出站参数，合法模型 ID 正常保留）', () => {
  const gw = makeConfirmedGateway({
    pro: 'cloud/ProModel:max',
    flash: 'cloud/MidModel:medium',
    flashLite: 'cloud/LiteModel:low',
  });
  const unconfirmed = makeUnconfirmedGateway();
  const disabledGateway = readGateway({
    home: join(tmpdir(), 'dragon-rider-s2-caller-cred-disabled'),
    env: {},
    adminSettingsPath: '',
  });
  const gatewayRouting = makeGatewaySelection({
    roles: {
      l1Core: 'cloud/ProModel:max',
      codeReviewer: 'cloud/ProModel:max',
      lightReviewer: 'cloud/MidModel:medium',
      visualReviewer: 'cloud/ProModel:max',
      l2Worker: 'cloud/MidModel:medium',
      fixer: 'cloud/MidModel:medium',
      monitor: 'cloud/LiteModel:low',
    },
    researchSubagentModel: 'cloud/LiteModel:low',
  });

  const pollutedCallerModels = [
    'cloud/SK-ANT-api03-1234567890abcdefghijklmnop',
    'cloud/model+SK-ANT-api03-1234567890abcdefghijklmnop',
    'cloud/model-sk-ant-secret1234567890abcdef',
    'cloud/model-xoxb-1234567890abcdef',
    'gemini-sk-ant-secret1234567890abcdef',
    'gemini-xoxb-1234567890abcdef',
  ];

  for (const polluted of pollutedCallerModels) {
    // 1) 网关确认态（swarm 与 invoke_subagent）
    const gwSwarmRes = swarm(
      { action: 'add', name: 'worker', model: 'pro' },
      {},
      { gateway: gw, gatewayRouting, callerModel: polluted }
    );
    assert.equal(gwSwarmRes.result.decision, 'allow', polluted);
    assert.equal(gwSwarmRes.callerModel, '', polluted);
    assert.equal(gwSwarmRes.meta.callerModel, '', polluted);
    assert.equal(JSON.stringify(gwSwarmRes).includes(polluted), false, polluted);

    const gwSubRes = sub(
      { TypeName: 'research', Model: 'inherit' },
      {},
      { gateway: gw, gatewayRouting, callerModel: polluted }
    );
    assert.equal(gwSubRes.result.decision, 'allow', polluted);
    assert.equal(gwSubRes.callerModel, '', polluted);
    assert.equal(gwSubRes.meta.callerModel, '', polluted);
    assert.equal(JSON.stringify(gwSubRes).includes(polluted), false, polluted);

    // 2) 网关未确认态（swarm 与 invoke_subagent）
    const unconfSwarmRes = swarm(
      { action: 'add', name: 'worker', model: 'pro' },
      {},
      { gateway: unconfirmed, gatewayRouting, callerModel: polluted }
    );
    assert.equal(unconfSwarmRes.result.decision, 'allow', polluted);
    assert.equal(unconfSwarmRes.callerModel, '', polluted);
    assert.equal(unconfSwarmRes.meta.callerModel, '', polluted);
    assert.equal(JSON.stringify(unconfSwarmRes).includes(polluted), false, polluted);

    const unconfSubRes = sub(
      { TypeName: 'self', Prompt: 'inspect', Model: 'pro' },
      {},
      { gateway: unconfirmed, gatewayRouting, callerModel: polluted }
    );
    assert.equal(unconfSubRes.result.decision, 'allow', polluted);
    assert.equal(unconfSubRes.callerModel, '', polluted);
    assert.equal(unconfSubRes.meta.callerModel, '', polluted);
    assert.equal(JSON.stringify(unconfSubRes).includes(polluted), false, polluted);

    // 3) 原生模式（未传网关与网关关闭态，swarm 与 invoke_subagent 均不透出或泄漏 callerModel）
    for (const nativeOpts of [
      { callerModel: polluted },
      { gateway: disabledGateway, callerModel: polluted },
    ]) {
      const nativeSwarmRes = swarm(
        { action: 'add', name: 'worker', model: 'gemini-4-neon-xhigh' },
        {},
        nativeOpts
      );
      assert.equal(nativeSwarmRes.result.decision, 'allow', polluted);
      assert.equal(nativeSwarmRes.model, 'gemini-4-neon-xhigh', polluted);
      assert.equal(nativeSwarmRes.callerModel, undefined, polluted);
      assert.equal(nativeSwarmRes.meta, undefined, polluted);
      assert.equal(JSON.stringify(nativeSwarmRes).includes(polluted), false, polluted);

      const nativeSubRes = sub(
        { TypeName: 'research', Model: 'inherit' },
        {},
        nativeOpts
      );
      assert.equal(nativeSubRes.result.decision, 'allow', polluted);
      assert.deepEqual(nativeSubRes.result.overwrite, { Model: 'Gemini Helium (High)' });
      assert.equal(nativeSubRes.callerModel, undefined, polluted);
      assert.equal(nativeSubRes.meta, undefined, polluted);
      assert.equal(JSON.stringify(nativeSubRes).includes(polluted), false, polluted);
    }
  }

  // 合法模型 ID（网关完整 ID、含 + 正常型号、档位、原生 gemini-*）均正常保留
  for (const validCaller of [
    'cloud/ProModel:max',
    'cloud/fast',
    'cloud/fast:none',
    'cloud/model+v2:high',
    'pro',
    'flash',
    'flash_lite',
    'inherit',
    'gemini-4-neon-xhigh',
    'gemini-helium-high',
    'gemini-test_v2-medium',
  ]) {
    const gwSwarmValid = swarm(
      { action: 'add', name: 'worker', model: 'pro' },
      {},
      { gateway: gw, gatewayRouting, callerModel: validCaller }
    );
    assert.equal(gwSwarmValid.result.decision, 'allow', validCaller);
    assert.equal(gwSwarmValid.callerModel, validCaller, validCaller);
    assert.equal(gwSwarmValid.meta.callerModel, validCaller, validCaller);

    const gwSubValid = sub(
      { TypeName: 'research', Model: 'inherit' },
      {},
      { gateway: gw, gatewayRouting, callerModel: validCaller }
    );
    assert.equal(gwSubValid.result.decision, 'allow', validCaller);
    assert.equal(gwSubValid.callerModel, validCaller, validCaller);
    assert.equal(gwSubValid.meta.callerModel, validCaller, validCaller);

    const nativeSwarmValid = swarm(
      { action: 'add', name: 'worker', model: 'gemini-4-neon-xhigh' },
      {},
      { gateway: disabledGateway, callerModel: validCaller }
    );
    assert.equal(nativeSwarmValid.result.decision, 'allow', validCaller);
    assert.equal(nativeSwarmValid.model, 'gemini-4-neon-xhigh', validCaller);
  }
});
