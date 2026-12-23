import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTiangongUsageProjectionDefinition } from '../src/dsh/usage/projection.mjs';
import { measureToolTime, measureTurnTime } from '../src/dsh/usage/pricing.mjs';
import {
  MAX_PENDING_CALLS, MAX_TOOL_RANGES, MAX_TOOL_RANGE_TURNS, formatLocalDayKey,
} from '../src/dsh/usage/types.mjs';

const base = new Date(2026, 11, 22, 23, 59, 59, 900).getTime();

function session() {
  const def = createTiangongUsageProjectionDefinition();
  let state = def.init({ createdAt: base });
  let seq = 0;
  function send(type, ms, callId, turn = 0, step = 0) {
    state = def.apply(state, { type, seq: ++seq, time: base + ms, data: { turn, step, callId } });
    return state;
  }
  return {
    send,
    pair(id, start, end, turn, step) {
      send('tool/call', start, id, turn, step);
      return send('tool/result', end, id, turn, step);
    },
    get state() { return state; },
    get view() { return def.wire.viewSchema.parse(def.wire.view(state)); },
    restore(change = () => {}) {
      const saved = JSON.parse(JSON.stringify(state));
      change(saved);
      state = def.stateSchema.parse(saved);
    },
  };
}

test('并行工具按调用配对，跨日累计不变，检查点恢复后并集与整轮经过时间分开', () => {
  const s = session();
  s.send('step/start', 0);
  s.send('tool/call', 10, 'outer');
  s.send('tool/call', 20, 'inner');
  s.send('tool/call', 60, 'later');
  const first = s.send('tool/result', 80, 'inner');
  s.restore();
  s.send('tool/result', 170, 'later');
  s.send('tool/result', 130, 'outer');
  const paired = s.state;
  assert.equal(s.send('tool/result', 180, 'later'), paired);
  assert.deepEqual(first.toolRanges[0], [base + 20, base + 80]);
  assert.equal(first.turns[0].toolUnionMs, 60);
  assert.deepEqual(paired.toolRanges[0], [base + 10, base + 170]);
  assert.equal(Object.hasOwn(s.view, 'toolRanges'), false);
  s.send('step/end', 190);
  s.send('turn/end', 210);
  assert.deepEqual(s.state.toolRanges, {});
  s.restore();
  const view = s.view;
  assert.deepEqual(measureToolTime(view.turns[0]), { cumulativeMs: 290, unionMs: 160 });
  assert.deepEqual(measureTurnTime(view.turns[0]), { ms: 210, key: 'turnTail.duration' });
  assert.equal(view.byDay[formatLocalDayKey(base)].toolMs, 60);
  assert.equal(view.byDay[formatLocalDayKey(base + 170)].toolMs, 230);
  assert.equal(view.byModel.unknown.toolMs, 290);
  assert.equal(Object.hasOwn(view.byModel.unknown, 'toolUnionMs'), false);
});

test('相接、无交集、嵌套和乱序区间可跨步骤合并，其他轮不参与', () => {
  const s = session();
  s.pair('last', 100, 130);
  s.pair('first', 5, 20);
  s.send('step/end', 130);
  s.pair('next', 20, 50, 0, 1);
  s.pair('different', 10, 110, 1);
  s.pair('nested', 12, 15, 0, 1);
  s.pair('zero', 40, 40, 0, 1);
  assert.deepEqual(s.state.toolRanges[0], [base + 5, base + 50, base + 100, base + 130]);
  assert.deepEqual(measureToolTime(s.view.turns[0]), { cumulativeMs: 78, unionMs: 75 });
  s.restore();
  s.pair('bridge', 30, 105, 0, 2);
  assert.deepEqual(measureToolTime(s.view.turns[0]), { cumulativeMs: 153, unionMs: 125 });
  assert.deepEqual(measureToolTime(s.view.turns[1]), { cumulativeMs: 100, unionMs: 100 });
  assert.equal(s.view.turns[0].startedAt, base + 5);
  s.send('turn/end', 150);
  assert.deepEqual(s.state.toolRanges, { 1: [base + 10, base + 110] });
});

test('旧版和缺损的活动检查点无法重建并集，继续接收时保留累计，不影响新轮', () => {
  for (const change of [
    state => { delete state.turns[0].toolUnionMs; delete state.toolRanges; },
    state => { delete state.toolRanges; },
    state => { state.toolRanges[0] = [base + 30, base + 20]; },
    state => { state.toolRanges[0] = [base + 10, base + 50]; },
  ]) {
    const s = session();
    s.pair('a', 10, 30);
    s.restore(change);
    assert.deepEqual(s.state.toolRanges, {});
    s.pair('b', 20, 60);
    assert.deepEqual(measureToolTime(s.view.turns[0]), { cumulativeMs: 60, unionMs: null });
    s.pair('c', 30, 40, 1);
    assert.deepEqual(measureToolTime(s.view.turns[1]), { cumulativeMs: 10, unionMs: 10 });
  }
  assert.deepEqual(measureToolTime({ toolMs: 44 }), { cumulativeMs: 44, unionMs: null });
  assert.deepEqual(measureToolTime({ toolMs: 44, toolUnionMs: 45 }), { cumulativeMs: 44, unionMs: null });
  assert.deepEqual(measureToolTime({}), { cumulativeMs: null, unionMs: null });
});

test('同一时刻完成可记零，反向时间、未完成与丢失的配对不推断整轮并集', () => {
  for (const finish of ['tool/result', 'step/end', 'turn/end']) {
    const s = session();
    s.pair('zero', 12, 12);
    assert.deepEqual(measureToolTime(s.view.turns[0]), { cumulativeMs: 0, unionMs: 0 });
    s.pair('ok', 15, 35);
    s.send('tool/call', 50, 'lost');
    s.send(finish, finish === 'tool/result' ? 40 : 60, 'lost');
    assert.deepEqual(measureToolTime(s.view.turns[0]), { cumulativeMs: 20, unionMs: null });
    assert.deepEqual(s.state.toolRanges, {});
  }
  const invalid = session();
  invalid.pair('ok', 10, 15);
  invalid.send('tool/call', NaN, 'bad-start');
  assert.deepEqual(measureToolTime(invalid.view.turns[0]), { cumulativeMs: 5, unionMs: null });
  const s = session();
  s.send('step/start', 0);
  for (let i = 0; i <= MAX_PENDING_CALLS; i++) s.send('tool/call', i, 'id' + i);
  s.send('tool/result', 1000, 'id1');
  assert.deepEqual(measureToolTime(s.view.turns[0]), { cumulativeMs: 999, unionMs: null });
});

test('高并行只占已合并区间，区间和交叉轮次均有上限，超过能力保持累计', () => {
  const s = session();
  for (let i = 0; i < MAX_PENDING_CALLS; i++) s.send('tool/call', i, 'id' + i);
  for (let i = MAX_PENDING_CALLS - 1; i >= 0; i--) s.send('tool/result', i + 500, 'id' + i);
  assert.deepEqual(measureToolTime(s.view.turns[0]), {
    cumulativeMs: MAX_PENDING_CALLS * 500, unionMs: 500 + MAX_PENDING_CALLS - 1,
  });
  assert.equal(s.state.toolRanges[0].length, 2);
  for (let i = 1; i < MAX_TOOL_RANGES; i++) s.pair('gap' + i, 1000 + i * 2, 1001 + i * 2);
  assert.equal(s.state.toolRanges[0].length, 2 * MAX_TOOL_RANGES);
  s.restore();
  s.pair('overflow', 4000, 4001);
  assert.deepEqual(measureToolTime(s.view.turns[0]), {
    cumulativeMs: MAX_PENDING_CALLS * 500 + MAX_TOOL_RANGES, unionMs: null,
  });
  assert.deepEqual(s.state.toolRanges, {});
  for (let i = 1; i <= MAX_TOOL_RANGE_TURNS + 1; i++) s.pair('t' + i, 4100, 4110, i);
  assert.equal(Object.keys(s.state.toolRanges).length, MAX_TOOL_RANGE_TURNS);
  assert.equal(s.state.toolRanges[1], undefined);
  s.restore();
  s.pair('late', 4105, 4115, 1);
  assert.deepEqual(measureToolTime(s.view.turns[1]), { cumulativeMs: 20, unionMs: null });
});

test('缺少步骤开始且首个工具计时反向，恢复后并集仍未知', () => {
  const s = session();
  s.pair('bad', 100, 50);
  s.restore();
  s.pair('good', 120, 150);
  assert.deepEqual(measureToolTime(s.view.turns[0]), { cumulativeMs: 30, unionMs: null });
});
