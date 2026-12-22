import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  DEFAULT_ROUTING, FALLBACK_CATALOG, formatRoleTable, isValidModel, normalize, routeTool, sanitizeRouting,
} from '../src/core/swarm-routing.mjs';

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
