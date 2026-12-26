import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../src/dsh/engineering/blueprint.mjs';
import { schedule } from '../src/dsh/engineering/schedule.mjs';

const task = (id, extra) => ({
  id, status: 'ready', title: '实现接口', files: ['src/' + id + '.js'], dependsOn: [], ...extra,
});
const models = [{ id: 'basic', contextWindow: 16_384 }];
const manual = { mode: 'orchestrate', models, requested: ['a'] };
const history = (id, extra) => ({
  id, role: 'implement', model: 'basic', effort: 'medium', success: true, tokens: 2400,
  soloMs: 10_000, elapsedMs: 7000, avoidedReworkMs: 500,
  startupMs: 100, copyMs: 200, inferenceMs: 300, communicationMs: 400, conflictMs: 500, mergeVerifyMs: 600,
  ...extra,
});
const selected = result => result.items.filter(item => item.selected).map(item => item.id);
const first = (options, extra) => schedule([task('a', extra)], options).items[0];

test('F09 目录交叠、读写范围和共享资源保守互斥，分段相邻与只读可并行', () => {
  const busy = extra => ({ ...manual, active: [task('other', extra)] });
  assert.equal(first(busy({ files: ['SRC'] })).reason, 'conflict');
  assert.equal(first(busy({ files: ['src/a.js/deep'] })).reason, 'conflict');
  assert.equal(first(busy({ files: ['src/ab.js'] })).selected, true);
  assert.equal(first(busy({ readFiles: ['src/A.js'] })).reason, 'conflict');
  assert.equal(first(busy({ files: ['src/A.js'], role: 'review' }), { role: 'review' }).selected, true);
  for (const resource of ['port:8000', 'profile:test', 'git:index']) {
    assert.equal(first(busy({ resources: [resource] }), { resources: [resource] }).reason, 'conflict');
  }
  assert.equal(first(manual, { resources: [''] }).reason, 'scope');
});

test('A16 直接接收 evaluate 结果，保留验收依赖且不修改输入，不依据标题自行派工', () => {
  const input = { command: 'node --test test/phase5-schedule.test.mjs', acceptance: '通过专项测试' };
  const { tasks } = evaluate(fileURLToPath(new URL('../', import.meta.url)), { runs: [], accepted: {}, tasks: [
    task('a', { ...input, files: ['src/dsh/engineering/schedule.mjs'] }),
    task('b', { ...input, files: ['test/phase5-schedule.test.mjs'], dependsOn: ['a'] }),
  ] });
  assert.equal(tasks[0].snapshotUnavailable, false);
  const options = { models, history: [history('a')] };
  const before = structuredClone({ tasks, options });
  const plan = schedule(tasks, options);
  assert.equal(plan.mode, 'assist');
  assert.deepEqual(selected(plan), []);
  assert.deepEqual(plan.items.map(item => item.reason), ['assist', 'blocked']);
  assert.deepEqual(schedule(tasks, options), plan);
  assert.deepEqual({ tasks, options }, before);
  assert.deepEqual(selected(schedule(tasks, { ...manual, requested: ['b', 'a'] })), ['a']);
  assert.equal(first(manual, { dependsOn: ['missing'] }).reason, 'blocked');
  assert.equal(first(manual, { status: 'verified' }).reason, 'verified');
  assert.equal(first(manual, { status: 'stale' }).selected, true);
});

test('A16 手动派发只选指定任务，按指定次序协调范围，拒绝活动任务和歧义路径', () => {
  const tasks = [task('a', { files: ['SRC\\A.js'] }), task('b', { files: ['src/a.js'] }), task('c')];
  const result = schedule(tasks, { ...manual, requested: ['b', 'a'] });
  assert.deepEqual(selected(result), ['b']);
  assert.deepEqual(result.items[0].conflicts, ['b']);
  assert.deepEqual(result.items.map(item => item.reason), ['conflict', 'manual', 'requested-only']);
  assert.equal(first({ ...manual, active: [task('a', { files: ['src/old.js'] })] }).reason, 'active');
  assert.equal(first({ ...manual, active: [{ id: 'other', files: ['src/A.js'] }] }).reason, 'conflict');
  assert.equal(first({ ...manual, active: [{ id: 'unknown', files: [] }] }).reason, 'conflict');
  assert.equal(first(manual, { files: ['../outside.js'] }).reason, 'scope');
  assert.equal(first({ ...manual, requested: [] }).selected, false);
  assert.equal(first({ models, mode: 'orchestrate' }).reason, 'manual-required');
});

test('A16 动态并发按剩余槽位、风险和窗口压力收紧', () => {
  const both = { ...manual, requested: ['a', 'b'], limit: 2 };
  const pair = [task('a'), task('b')];
  assert.deepEqual(selected(schedule(pair, both)), ['a', 'b']);
  assert.deepEqual(selected(schedule(pair, { ...both, active: [task('c')] })), ['a']);
  assert.deepEqual(selected(schedule(pair, { ...both, limit: 0 })), []);
  const high = schedule([task('a', { files: ['src/auth/login.js'] }), task('b')], both);
  assert.equal(high.items[0].effort, 'high');
  assert.equal(high.items[1].reason, 'concurrency');
  assert.equal(high.availableSlots, 0);
  assert.equal(first({ ...manual, active: [task('b')] }, { snapshotUnavailable: true }).selected, false);
  assert.deepEqual(selected(schedule(pair, { ...both, contextTokens: 12_000 })), ['a']);
});

test('A16 跨批次继续尊重活动任务的独占范围和正在返工的前置任务', () => {
  for (const job of [task('b', { files: ['src/auth/roles.js'] }), task('b', { serial: true })]) {
    assert.equal(first({ ...manual, active: [job] }).reason, 'concurrency');
  }
  const dependency = task('b', { status: 'verified' });
  const result = schedule([task('a', { dependsOn: ['b'] }), dependency], { ...manual, active: [dependency] });
  assert.equal(result.items[0].reason, 'blocked');
});

test('A18 单模型调整角色和档位，手动覆盖不能突破模型、工具或上下文限制', () => {
  const opts = { ...manual, models: [{ ...models[0], roles: ['review', 'implement'], efforts: ['low'], tools: ['read'] }] };
  assert.equal(first(opts).reason, 'permissions');
  const review = first(opts, { title: '审查接口' });
  assert.deepEqual([review.selected, review.role, review.effort], [true, 'review', 'low']);
  assert.equal(first({ ...opts, effort: 'high' }, { role: 'review' }).reason, 'effort-unavailable');
  assert.equal(first({ ...opts, tools: [] }, { role: 'review' }).reason, 'permissions');
  assert.equal(first({ ...manual, tools: ['read', 'write'] }, { requiredTools: ['test'] }).reason, 'permissions');
  assert.equal(first({ ...manual, overrides: { a: { model: 'other' } } }).reason, 'model-unavailable');
  assert.equal(first({ ...manual, models: [] }).selected, false);
  assert.equal(first({ ...manual, contextTokens: 16_383 }).reason, 'context');
  assert.equal(first({ ...manual, models: [{ id: 'unknown' }] }).reason, 'context');
  const verify = first({ ...manual, overrides: { a: { role: 'verify', effort: 'high' } } });
  assert.deepEqual([verify.role, verify.effort, verify.selected], ['verify', 'high', true]);
});

test('A18 多模型避开不可用与上下文不足的低价模型，价格未知不当作免费', () => {
  const opts = { ...manual, models: [
    { id: 'tiny', contextWindow: 128, costPerMillion: 0 },
    { id: 'offline', contextWindow: 8192, costPerMillion: 0, available: false },
    { ...models[0], costPerMillion: 10 }, { id: 'cheap', contextWindow: 8192 },
  ], priceTable: { cheap: { inputPer1M: 1, outputPer1M: 2 } } };
  assert.equal(first(opts).model, 'cheap');
  assert.equal(first(opts).estimatedCost, first(opts).estimatedTokens * 2 / 1e6);
  assert.equal(first({ ...opts, model: 'basic' }).model, 'basic');
  assert.equal(first({ ...opts, model: 'tiny' }).reason, 'context');
  assert.equal(first({ ...opts, model: 'offline' }).reason, 'model-unavailable');
  assert.equal(first(manual).estimatedCost, null);
  assert.equal(first({ ...manual, costBudget: 1 }).reason, 'cost-budget');
});

test('A18 已花与本轮预留累计，Token 和费用预算均不能由手工指派绕过', () => {
  const pair = [task('a', { estimatedTokens: 1000 }), task('b', { estimatedTokens: 1000 })];
  const both = { ...manual, requested: ['a', 'b'], models: [{ ...models[0], costPerMillion: 10 }] };
  const result = schedule(pair, { ...both, tokenBudget: 2500, spentTokens: 501 });
  assert.deepEqual(selected(result), ['a']);
  assert.equal(result.items[1].reason, 'budget');
  assert.equal(result.remainingTokens, 999);
  assert.equal(result.estimatedTokens, 1000);
  assert.equal(result.estimatedCost, 0.01);
  const money = schedule(pair, { ...both, costBudget: 0.025, spentCost: 0.01 });
  assert.deepEqual(selected(money), ['a']);
  assert.equal(money.items[1].reason, 'cost-budget');
  for (const tokenBudget of [0, -1, NaN, Infinity]) assert.equal(first({ ...manual, tokenBudget }).selected, false);
});

test('A18 同批预留后重选可用低价模型，精确边界不因浮点减法错判', () => {
  const options = { ...manual, requested: ['a', 'b'], models: [
    { ...models[0], costPerMillion: 20 }, { id: 'cheap', contextWindow: 8192, costPerMillion: 10, efforts: ['low'] },
  ] };
  const pair = [task('a', { estimatedTokens: 1200 }), task('b', { estimatedTokens: 1000 })];
  const plan = schedule(pair, { ...options, costBudget: 0.035 });
  assert.deepEqual(selected(plan), ['a', 'b']);
  assert.equal(plan.items[1].model, 'cheap');
  assert.equal(plan.items[1].effort, 'low');
  assert.equal(first({ ...options, costBudget: 0.03, spentCost: 0.01, model: 'basic' },
    { estimatedTokens: 1000 }).selected, true);
});

test('A21 同任务关键路径与返工收益扣除六类开销，净收益非正、缺证、失败均不自动派工', () => {
  const auto = { mode: 'auto', models, history: [history('a')] };
  const result = first(auto);
  assert.equal(result.netGainMs, 1400);
  assert.equal(result.estimatedTokens, 2400);
  assert.equal(result.reason, 'positive-gain');
  assert.equal(result.selected, true);
  for (const conflictMs of [1900, 1901]) {
    assert.equal(first({ ...auto, history: [history('a', { conflictMs })] }).reason, 'no-gain');
  }
  for (const rows of [[], [history('b')], [history('a', { role: 'review' })],
    [history('a', { mergeVerifyMs: undefined })], [history('a', { communicationMs: -1 })],
    [history('a'), history('a', { success: false })]]) {
    const item = first({ ...auto, history: rows });
    assert.equal(item.selected, false);
    assert.equal(item.reason, 'no-evidence');
  }
  assert.equal(first(auto, { snapshotUnavailable: true }).selected, false);
  assert.equal(first({ ...auto, requested: [] }).selected, false);
  assert.equal(first({ ...auto, history: [], requested: ['a'] }).reason, 'manual');
});

test('A21 自适应模式有同配置对照才启用，按历史收益选择模型和并发任务，人工覆盖优先', () => {
  const options = { mode: 'adaptive', limit: 1, models: [...models, { id: 'better', contextWindow: 16_384 }],
    history: [history('a'), history('b', { model: 'better', effort: 'high', soloMs: 15_000 })] };
  const pair = [task('a'), task('b')];
  const result = schedule(pair, options);
  assert.equal(result.effectiveMode, 'auto');
  assert.deepEqual(selected(result), ['b']);
  assert.equal(result.items[1].model, 'better');
  assert.equal(result.items[1].effort, 'high');
  assert.equal(schedule(pair, { ...options, history: [] }).effectiveMode, 'assist');
  assert.deepEqual(selected(schedule(pair, { ...options, model: 'basic' })), ['a']);
  assert.deepEqual(selected(schedule(pair, { ...options, requested: ['a'] })), ['a']);
});
