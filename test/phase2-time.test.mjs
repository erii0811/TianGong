import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTiangongUsageProjectionDefinition } from '../src/dsh/usage/projection.mjs';
import { formatLocalDayKey, USAGE_SUMMARY_SCHEMA_VERSION } from '../src/dsh/usage/types.mjs';

const start = new Date(2026, 11, 22, 23, 59, 59).getTime();
const day1 = formatLocalDayKey(start);
const day2 = formatLocalDayKey(start + 1000);
const usage = { inputTokens: 20, outputTokens: 8, cacheReadTokens: 4, cacheWriteTokens: 1 };
const usageChunk = (value) => ({ type: 'chunk', chunk: { type: 'usage', usage: value } });
const header = (model, reasoningEffort) => ({
  header: { config: { provider: 'test', model, reasoningEffort } },
});

function session() {
  const def = createTiangongUsageProjectionDefinition();
  let state = def.init({ createdAt: start });
  return {
    def,
    get state() { return state; },
    get view() { return def.wire.viewSchema.parse(def.wire.view(state)); },
    restore() { state = def.stateSchema.parse(JSON.parse(JSON.stringify(state))); },
    send(type, ms, data = {}) {
      state = def.apply(state, { type, time: start + ms, data: { turn: 0, step: 0, ...data } });
      return state;
    },
  };
}

function checkBreakdowns(view) {
  const fields = [
    'uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
    'reasoningTokens', 'unknownReasoningSteps', 'steps', 'llmMs', 'toolMs',
  ];
  const check = (expected, map) => {
    for (const key of fields) {
      const actual = Object.values(map).reduce((n, row) => n + row[key], 0);
      assert.equal(actual, expected[key], key);
    }
  };
  const whole = {
    ...view.totals, reasoningTokens: view.reasoningTokens, unknownReasoningSteps: view.unknownReasoningSteps,
    steps: view.turns[0].steps, llmMs: view.turns[0].llmMs, toolMs: view.turns[0].toolMs,
  };
  check(whole, view.byDay);
  check(whole, view.byModel);
  check(whole, view.byReasoning);
  for (const day of Object.values(view.byDay)) {
    check(day, day.byModel);
    for (const model of Object.values(day.byModel)) check(model, model.reasoningEfforts);
  }
}

test('DSH compressed runs use cumulative gaps and the first nonempty fragment or tool name', () => {
  const cases = [
    [{ type: 'text-chunks', texts: ['', '', 'x'], dt: [5, 9] }, 114],
    [{ type: 'reasoning-chunks', texts: ['', ' '], dt: [16] }, 116],
    [{ type: 'tool-call-chunks', id: 't', args: ['', '', '{'], dt: [7, 6] }, 113],
    [{ type: 'tool-call-chunks', id: 'u', args: ['', '{'], name: 'read', dt: [5] }, 100],
    [{ type: 'chunk', time: start + 108, chunk: { type: 'tool-call-delta', argumentsDelta: '{' } }, 108],
  ];
  for (const [record, expected] of cases) {
    const s = session();
    const initial = s.send('step/start', 0);
    assert.equal(s.send('step/start', 10), initial);
    const stream = [
      { type: 'chunk', time: start + 5, chunk: { type: 'text-delta', text: '' } },
      { type: 'text-chunks', time0: start + 6, index: 0, dt: [], texts: [''] },
      { type: 'reasoning-chunks', time0: start + 7, index: 0, dt: [null], texts: ['', 'x'] },
      { time0: start + 100, index: 0, ...record },
    ];
    const settled = s.send('assistant/message', 400, { stream, usage });
    assert.equal(s.send('assistant/message', 400, { stream, usage }), settled);
    s.send('step/end', 401);
    const turn = s.view.turns[0];
    assert.equal(turn.steps, 1);
    assert.equal(turn.llmMs, 400);
    assert.equal(turn.ttftSteps, 1);
    assert.equal(turn.ttftMs, expected);
    assert.equal(turn.decodeMs, 400 - expected);
    assert.equal(turn.decodeTokens, 8);
  }
});

test('DSH tool pairs survive reload and switching models, reject mismatches and duplicates', () => {
  const s = session();
  s.send('request/header', 0, header('A', 'high'));
  s.send('step/start', 10);
  s.send('assistant/message', 50, { usage });
  const dispatched = s.send('tool/call', 100, { callId: 'a' });
  assert.equal(s.send('tool/call', 120, { callId: 'a' }), dispatched);
  s.send('tool/call', 140, { toolCallId: 'b' });
  s.send('tool/call', 160, { callId: 'c' });
  s.send('request/header', 300, header('B', 'low'));
  s.restore();
  const pending = s.state;
  const message = { id: 'b', source: { kind: 'tool', callId: 'a' } };
  assert.equal(s.send('tool/result', 350, { turn: 1, message }), pending);
  assert.equal(s.send('tool/result', 360, { step: 1, message }), pending);
  assert.equal(s.send('tool/result', 380, { message: { id: 'a' } }), pending);
  const first = s.send('tool/result', 500, { id: 'b', message });
  assert.equal(s.send('tool/result', 540, { message }), first);
  s.send('tool/result', 600, { message: { toolCallId: 'b', isError: true } });
  s.send('tool/result', 1060, { toolCallId: 'c' });
  const view = s.view;
  assert.deepEqual(s.state.pendingCalls, {});
  assert.equal(view.turns[0].toolMs, 400 + 460 + 900);
  assert.equal(view.byDay[day1].byModel.A.reasoningEfforts.high.toolMs, 860);
  assert.equal(view.byDay[day2].byModel.A.reasoningEfforts.high.toolMs, 900);
  assert.equal(view.byModel.B, undefined);
  checkBreakdowns(view);
});

test('DSH sequence replay after restore cannot accrue tool, retry or model time again', () => {
  const def = createTiangongUsageProjectionDefinition();
  const events = [
    ['step/start', {}],
    ['assistant/attempt', { stream: [usageChunk(usage)] }],
    ['llm/retry-started', { retryId: 'r', retry: 1 }],
    ['assistant/message', { usage }],
    ['tool/call', { callId: 'id' }],
    ['tool/result', { message: { source: { callId: 'id' } } }],
    ['step/end', {}],
    ['turn/end', {}],
  ].map(([type, data], seq) => ({ type, seq, time: start + seq * 10, data: { turn: 0, step: 0, ...data } }));
  const saved = def.stateSchema.parse(events.reduce(def.apply, def.init({ createdAt: start })));
  assert.equal(saved.turns[0].toolMs, 10);
  assert.equal(saved.turns[0].llmMs, 30);
  assert.equal(saved.turns[0].retries, 1);
  assert.equal(saved.turns[0].outputTokens, 16);
  assert.equal(events.reduce(def.apply, saved), saved);
  assert.equal(def.stateSchema.safeParse({ ...saved, lastAppliedSeq: -1 }).success, false);
});

test('retry retains first token and earlier billed attempt, excludes missing output from decode', () => {
  const s = session();
  s.send('step/start', 0);
  s.send('request/header', 10, header('A', 'high'));
  s.send('assistant/attempt', 200, { stream: [
    { type: 'reasoning-chunks', time0: start + 31, index: 0, dt: [9], texts: ['', 'a'] },
    usageChunk(usage),
  ] });
  const retry = s.send('llm/retry-started', 300);
  assert.equal(s.send('llm/retry-started', 300), retry);
  s.restore();
  s.send('request/header', 400, header('B', 'low'));
  s.send('assistant/message', 1400, {
    stream: [{ type: 'text-chunks', time0: start + 1050, index: 0, dt: [], texts: ['b'] }],
    usage: { ...usage, reasoningTokens: 0 },
  });
  s.send('step/end', 1410);
  const view = s.view;
  assert.equal(view.turns[0].retries, 1);
  assert.equal(view.turns[0].ttftMs, 40);
  assert.equal(view.turns[0].decodeMs, 1360);
  assert.equal(view.turns[0].decodeTokens, 8);
  assert.equal(view.totals.outputTokens, 16);
  assert.equal(view.byDay[day1].byModel.A.reasoningEfforts.high.unknownReasoningSteps, 1);
  assert.equal(view.byDay[day2].byModel.B.reasoningEfforts.low.unknownReasoningSteps, 0);
  assert.equal(view.unknownReasoningSteps, 1);
  checkBreakdowns(view);
  s.send('step/start', 1500, { step: 1 });
  s.send('assistant/message', 1800, {
    step: 1,
    stream: [{ type: 'text-chunks', time0: start + 1600, index: 0, dt: [], texts: ['x'] }],
  });
  assert.equal(s.view.turns[0].ttftSteps, 2);
  assert.equal(s.view.turns[0].decodeMs, 1360);
});

test('cancelled step contributes a closed step with no inferred latency, turn end drops orphans', () => {
  const s = session();
  s.send('step/start', 0);
  s.send('request/header', 20, header('A', 'high'));
  s.send('assistant/attempt', 200, { stream: [
    { type: 'text-chunks', time0: start + 50, index: 0, dt: [], texts: ['x'] },
    usageChunk(usage),
  ] });
  const closed = s.send('step/end', 300);
  assert.equal(s.send('step/end', 300), closed);
  s.send('step/start', 400, { step: 1 });
  s.send('tool/call', 450, { step: 1, callId: 'unfinished' });
  const done = s.send('turn/end', 500, { reason: 'cancelled' });
  assert.equal(s.send('tool/result', 600, { step: 1, callId: 'unfinished' }), done);
  assert.equal(done.openStep, null);
  assert.deepEqual(done.pendingCalls, {});
  const turn = s.view.turns[0];
  assert.equal(turn.steps, 1);
  assert.equal(turn.model, 'A');
  assert.equal(turn.reasoningEffort, 'high');
  assert.equal(turn.outputTokens, usage.outputTokens);
  for (const field of ['ttftSteps', 'ttftMs', 'decodeMs', 'decodeTokens', 'llmMs', 'toolMs']) {
    assert.equal(turn[field], 0, field);
  }
  checkBreakdowns(s.view);
});

test('v3 moves an entire sample between days, models and efforts, preserving prior snapshots', () => {
  const s = session();
  assert.equal(s.def.stateVersion, 3);
  assert.equal(USAGE_SUMMARY_SCHEMA_VERSION, 3);
  s.send('step/start', 0);
  s.send('request/header', 10, header('A', 'high'));
  s.send('assistant/attempt', 350, { stream: [usageChunk(usage)] });
  const before = s.state.byDay[day1];
  s.restore();
  s.send('request/header', 950, header('B', 'low'));
  s.send('assistant/message', 1050, { usage });
  assert.equal(before.byModel.A.reasoningEfforts.high.unknownReasoningSteps, 1);
  assert.deepEqual(s.view.byDay[day1].byModel, {});
  assert.equal(s.view.byDay[day2].byModel.B.reasoningEfforts.low.unknownReasoningSteps, 1);
  s.restore();
  s.send('assistant/message', 1100, {
    usage: { ...usage, outputTokens: 12, reasoningTokens: 9 }, reasoningEffort: 'max',
  });
  const view = s.view;
  assert.equal(view.reasoningTokens, 9);
  assert.equal(view.unknownReasoningSteps, 0);
  assert.equal(view.byModel.A, undefined);
  assert.equal(view.byReasoning.high, undefined);
  assert.equal(view.byReasoning.low, undefined);
  assert.equal(view.byDay[day2].byModel.B.reasoningEfforts.max.llmMs, 1050);
  assert.equal(view.byDay[day2].byModel.B.reasoningEfforts.max.outputTokens, 12);
  assert.deepEqual(view.byDay[day2].byModel, view.byModel);
  checkBreakdowns(view);
  const corrupted = structuredClone(s.state);
  corrupted.byDay[day2].byModel.B.reasoningEfforts.max.outputTokens = -1;
  assert.equal(s.def.stateSchema.safeParse(corrupted).success, false);
  assert.equal(s.def.wire.viewSchema.safeParse(corrupted).success, false);
});

test('a single day keeps separate models and multiple efforts, including legacy step metadata', () => {
  const s = session();
  s.send('step/start', 10, { model: 'A', provider: 'test', reasoningEffort: 'low' });
  s.send('assistant/message', 90, { usage: { ...usage, reasoningTokens: 0 } });
  s.send('step/start', 120, { step: 1 });
  s.send('request/header', 150, header('A', 'high'));
  s.send('assistant/message', 270, { step: 1, usage: { ...usage, reasoningTokens: 4 } });
  s.send('step/start', 320, { step: 2 });
  s.send('request/header', 330, header('B', 'low'));
  s.send('assistant/message', 380, { step: 2, usage });
  const view = s.view;
  const day = view.byDay[day1];
  assert.equal(day.turns, 1);
  assert.equal(day.byModel.A.provider, 'test');
  assert.equal(day.byModel.A.reasoningEfforts.low.llmMs, 80);
  assert.equal(day.byModel.A.reasoningEfforts.high.llmMs, 150);
  assert.equal(day.byModel.B.reasoningEfforts.low.llmMs, 60);
  assert.equal(day.byModel.B.unknownReasoningSteps, 1);
  assert.deepEqual(day.byModel, view.byModel);
  checkBreakdowns(view);
});
