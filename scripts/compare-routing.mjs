/**
 * 开发时运行 node scripts/compare-routing.mjs。--write 从未打包的上游源码重新采样。
 * 直接调上游 PreToolUse，避免通过派发器时把处理器异常误判为正常放行。
 */
import '../test/helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { DEFAULT_ROUTING, routeTool } from '../src/core/swarm-routing.mjs';

const root = new URL('../references/TianGong-v1.10.1/', import.meta.url);
const target = new URL('../test/fixtures/tiangong-routing.json', import.meta.url);
const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
  cwd: root, encoding: 'utf8', windowsHide: true,
}).trim();
// 先检查来源，再加载任何参考代码。禁用 Git 可选锁，检查时也不刷新索引。
assert.equal(git('rev-parse', '--show-prefix'), '', '参考目录必须是独立的 Git 工作区根目录');
const commit = git('rev-parse', 'HEAD');
assert.equal(commit, 'd090eb2f361e73536c6356df54b0ea0df39053ff', '参考工作区不是指定的 TianGong v1.10.1 提交');
assert.ok(!git('status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'),
  '参考工作区含本地改动，请使用干净的 TianGong v1.10.1 工作区');
const version = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version;
assert.equal(version, '1.10.1');
const load = path => import(new URL(path, root));
const { createFixtureEnv } = await load('test/helpers/hooks-fixture.mjs');
const { DEFAULT_SETTINGS } = await load('src/core/settings.mjs');
const { MODEL_CATALOG, normalizeModelId } = await load('src/core/models.mjs');
const { readEvents } = await load('src/core/events.mjs');
const { isSwarmSystemRoleName, resolveSwarmTargetMember } = await load('src/core/antigravity-db.mjs');
const { inferRoleMatchByName } = await load('src/modules/quota-guard/helpers.mjs');
const { handlePreToolUse } = await load('src/modules/quota-guard/pre-tool-use.mjs');

const defaults = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting;
const auto = { autoFillModelByRoleName: true };
const add = (name, model, routing) => ({ toolCall: { name: 'swarm', args: { action: 'add', name, model } }, routing });
const change = (name, model, selfName) => ({ toolCall: { name: 'swarm', args: { action: 'model', name, model } }, selfName });
const sub = (args, routing) => ({ toolCall: { name: 'invoke_subagent', args }, routing });
const delegate = '[delegate]\nscope: src/example.mjs';
const inputs = [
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

function sample({ toolCall, routing, selfName }, index, env) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const qg = settings.modules.quotaGuard;
  // 隔离模型决策，避免额度、工程蓝图等其他门禁先行拦截。
  qg.swarmWorkflow.requireBlueprintGate = false;
  qg.quota.enabled = false;
  qg.modelRouting = { ...defaults, ...routing, roles: { ...defaults.roles, ...routing?.roles } };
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

const env = createFixtureEnv('dragon-routing-');
try {
  const rows = inputs.map((input, i) => sample(input, i, env));
  const data = { version, commit, defaults, cases: rows };
  if (process.argv.includes('--write')) {
    // 一例一行，便于逐条审阅新旧样本差异。
    const header = JSON.stringify({ ...data, cases: undefined }, null, 2).slice(0, -2);
    writeFileSync(target, `${header},\n  "cases": [\n    ${rows.map(row => JSON.stringify(row)).join(',\n    ')}\n  ]\n}\n`);
  } else {
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), JSON.parse(JSON.stringify(data)), '上游实测与离线样本不一致');
  }
  assert.deepEqual(DEFAULT_ROUTING, defaults);
  for (const { toolCall, routing, selfName, expected } of rows) {
    const { result, role, rule, model } = routeTool({ toolCall }, routing, { selfName });
    // 提示文案属于各自的插件。比较决策、完整参数补丁、规则、模型与可从上游读取的角色。
    const { reason, ...decision } = result;
    const actual = { ...decision, model, rule, ...('role' in expected ? { role } : {}) };
    assert.deepEqual(actual, expected, JSON.stringify({ toolCall, routing, selfName }));
  }
  console.log(`TianGong v${version} PreToolUse 与龙骑士的 ${rows.length} 组派工样本一致。`);
} finally {
  env.cleanup();
}
