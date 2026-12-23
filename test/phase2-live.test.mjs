import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUsageAggregator } from '../src/dsh/usage/aggregator.mjs';
import { createZeroBuckets } from '../src/dsh/usage/types.mjs';

const nowMs = new Date(2026, 11, 23, 12).getTime();
const today = '2026-12-23';
const yesterday = '2026-12-22';
const old = '2026-12-01';
const header = { id: 'active', version: 4, createdAt: nowMs - 3600000, cwd: '/repo', isSeeded: false };
const identity = { formatVersion: 4, createdAt: header.createdAt, cwd: header.cwd, isSeeded: false, inheritedEventCount: 0 };
const tokens = (outputTokens) => ({ ...createZeroBuckets(), outputTokens });
const meta = (seq, stateVersion, extra = {}) => ({ seq, stateVersion, registered: true, error: false, ...extra });

function setup(t, { rows, snapshot, store, headerOverride = {}, seq = 11, ...options } = {}) {
  const projcacheDir = mkdtempSync(join(tmpdir(), 'tg-phase2-live-'));
  t.after(() => rmSync(projcacheDir, { recursive: true, force: true }));
  if (rows) {
    writeFileSync(join(projcacheDir, 'active.json'), JSON.stringify({ version: 7, record: { identity, rows } }));
  }
  const session = { id: header.id, header: { ...header, ...headerOverride }, inheritedEventCount: 0, seq };
  const calls = [];
  const ctx = snapshot && {
    sessions: { list: () => [session], get: (id) => id === session.id ? session : undefined },
    sessionProjections: {
      getProjections(subject, keys) {
        calls.push({ subject, keys });
        return snapshot();
      },
    },
  };
  const agg = createUsageAggregator({ projcacheDir, store, ctx, ...options });
  t.after(() => agg.dispose());
  return { agg, session, calls, projcacheDir };
}

function model(amount, effort, unknownReasoningSteps = 0) {
  const counters = {
    ...tokens(amount), steps: 1, llmMs: 20, toolMs: 1, unknownReasoningSteps,
    reasoningTokens: unknownReasoningSteps ? 0 : amount / 2,
  };
  return { ...counters, provider: 'dsh', reasoningEfforts: { [effort]: counters } };
}

function dailyProjection() {
  const a = model(2000, 'high');
  const b = model(3000, 'low');
  const c = model(1000, 'medium', 1);
  const day = (key, value) => ({
    ...Object.values(value.reasoningEfforts)[0], turns: 1, byModel: { [key]: value },
  });
  return {
    totals: tokens(6000), reasoningTokens: 2500, unknownReasoningSteps: 1, lastActivityAt: nowMs,
    byDay: { [old]: day('alpha', a), [yesterday]: day('beta', b), [today]: day('alpha', c) },
    byModel: {
      alpha: {
        ...tokens(3000), reasoningTokens: 1000, unknownReasoningSteps: 1, steps: 2, llmMs: 40, toolMs: 2,
        reasoningEfforts: { ...a.reasoningEfforts, ...c.reasoningEfforts },
      },
      beta: b,
    },
    byReasoning: { ...a.reasoningEfforts, ...b.reasoningEfforts, ...c.reasoningEfforts },
    turns: {},
  };
}

test('live getProjections uses the Session object and accepts a newer downward correction including zero', async (t) => {
  let value = 18;
  const { agg, calls, session } = setup(t, {
    rows: {
      tokenUsage: { ver: 2, seq: 8, val: { totals: tokens(500) } },
      title: { ver: 1, seq: 8, val: 'Stored title' },
    },
    snapshot: () => ({
      asOfSeq: 10,
      values: {
        tokenUsage: tokens(value), turnOutline: [{ prompt: 'Live prompt' }],
        contextPressure: { projectedTokens: 91, contextWindow: 200 },
        contextBreakdown: { systemTokens: 8, toolsTokens: 12, messageTokens: 70 },
      },
      meta: { tokenUsage: meta(10, 2), turnOutline: meta(10, 2), contextPressure: meta(10, 6), contextBreakdown: meta(10, 7) },
    }),
  });
  const detail = await agg.getSessionDetail({ sessionId: 'active' }, { nowMs });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].subject, session);
  for (const key of ['tiangongUsage', 'tokenUsage', 'modelSelection', 'sessionStats']) {
    assert.ok(calls[0].keys.includes(key));
  }
  assert.equal(detail.totalTokens, 18);
  assert.equal(detail.asOfSeq, 10);
  assert.equal(detail.firstPrompt, 'Live prompt');
  assert.equal(detail.title, 'Stored title');
  assert.equal(detail.contextPressure.projectedTokens, 91);
  assert.equal(detail.contextBreakdown.systemTokens, 8);
  assert.equal((await agg.getToday({ nowMs })).totalTokens, 18);
  value = 0;
  const refreshed = await agg.refresh({ range: 'all' }, { nowMs });
  assert.equal(refreshed.summary.totalTokens, 0);
  assert.equal(refreshed.today.totalTokens, 0);
  assert.equal((await agg.getSessionDetail({ sessionId: 'active' })).totalTokens, 0);
});

test('rejects stale cursors and failed, unregistered or incompatible keys without discarding good siblings', async (t) => {
  const snapshot = {
    asOfSeq: 10, error: new Error('projection halted'),
    meta: {
      tiangongUsage: meta(7, 3, { error: true }), tokenUsage: meta(10, 2), title: meta(10, 1, { registered: false }),
      sessionStats: meta(9, 1), modelSelection: meta(10, 99),
    },
    values: {
      tiangongUsage: dailyProjection(), tokenUsage: tokens(32), title: 'Unavailable',
      sessionStats: { steps: 75 }, modelSelection: { lastUsed: { model: 'future' } },
    },
  };
  const { agg } = setup(t, {
    rows: { tokenUsage: { ver: 2, seq: 9, val: { totals: tokens(12) } } },
    snapshot: () => snapshot,
  });
  const detail = () => agg.getSessionDetail({ sessionId: 'active' });
  const result = await detail();
  assert.equal(result.totalTokens, 32);
  assert.equal(result.source, 'builtin-fallback');
  assert.equal(result.title, '');
  assert.equal(result.stepCount, 0);
  assert.equal(result.modelSelection, null);
  delete snapshot.error;
  snapshot.meta.tiangongUsage = meta(10, 4);
  assert.equal((await detail()).totalTokens, 32);
  snapshot.meta.tokenUsage = meta(8, 2);
  assert.equal((await detail()).totalTokens, 12);
  snapshot.asOfSeq = 8;
  assert.equal((await detail()).totalTokens, 12);
  snapshot.asOfSeq = 10;
  snapshot.meta.tokenUsage = meta(10, 2);
  snapshot.error = new Error('unattributed error');
  assert.equal((await detail()).totalTokens, 12);
});

test('recreated Session ids never inherit the old title, context or a larger sequence number', async (t) => {
  const { agg } = setup(t, {
    rows: {
      title: { ver: 1, seq: 210, val: 'Old lifecycle' },
      contextPressure: { ver: 6, seq: 210, val: { surfaceTokens: 600 } },
      tokenUsage: { ver: 2, seq: 210, val: { totals: tokens(600) } },
    },
    headerOverride: { createdAt: nowMs },
    snapshot: () => ({ asOfSeq: 10, values: { tokenUsage: tokens(5) }, meta: { tokenUsage: meta(10, 2) } }),
  });
  const overview = await agg.getOverview({ range: 'all' }, { nowMs });
  assert.equal(overview.summary.totalTokens, 5);
  assert.equal(overview.sessions.items[0].title, '');
  const detail = await agg.getSessionDetail({ sessionId: 'active' });
  assert.equal(detail.totalTokens, 5);
  assert.equal(detail.contextPressure, null);
  assert.equal(detail.title, '');
  assert.equal(detail.createdAt, nowMs);
});

test('daily model and reasoning intersections drive ranking, costs, today, and rehydration', async (t) => {
  const summaries = new Map();
  const store = {
    listUsageSummaries: () => summaries,
    putUsageSummary: async (id, record) => summaries.set(id, structuredClone(record)),
    getSettings: () => ({ usage: {
      costEnabled: true, currency: 'CNY',
      priceTable: { alpha: { inputPer1M: 0, outputPer1M: 10 }, beta: { inputPer1M: 0, outputPer1M: 100 } },
    } }),
  };
  const { agg, projcacheDir } = setup(t, {
    store, persistSummaries: true, rows: { tiangongUsage: { ver: 3, seq: 10, val: dailyProjection() } },
  });
  const one = await agg.getOverview({ range: '1d' }, { nowMs });
  assert.deepEqual(one.models.map((m) => m.model), ['alpha']);
  assert.deepEqual(one.reasoningEfforts.map((e) => e.effort), ['medium']);
  assert.equal(one.summary.totalTokens, 1000);
  assert.equal(one.summary.unknownReasoningSteps, 1);
  assert.equal(one.models[0].reasoningEfforts[0].unknownReasoningSteps, 1);
  assert.equal(one.summary.cost.totalCost, 0.01);
  assert.equal(one.sessions.items[0].usageAttribution, 'exact');
  assert.equal((await agg.getToday({ nowMs })).cost.totalCost, one.summary.cost.totalCost);
  const week = await agg.getOverview({ range: '7d' }, { nowMs });
  assert.deepEqual(week.models.map((m) => [m.model, m.totalTokens]), [['beta', 3000], ['alpha', 1000]]);
  assert.deepEqual(week.reasoningEfforts.map((e) => [e.effort, e.models]), [['low', ['beta']], ['medium', ['alpha']]]);
  assert.equal(week.summary.reasoningTokens, 1500);
  assert.equal(week.summary.stepCount, 2);
  const wrongPair = await agg.getOverview({ range: '7d', model: 'alpha', reasoningEffort: 'low' }, { nowMs });
  assert.equal(wrongPair.sessions.totalMatched, 0);
  const month = await agg.getOverview({ range: '30d' }, { nowMs });
  assert.equal(month.models.find((m) => m.model === 'alpha').reasoningTokens, 1000);
  assert.equal(month.summary.totalTokens, 6000);
  assert.equal(month.summary.unknownReasoningSteps, 1);
  await agg.flushPersistence();
  const hydrated = createUsageAggregator({ projcacheDir, store, persistSummaries: true });
  t.after(() => hydrated.dispose());
  const warmWeek = await hydrated.getOverview({ range: '7d' }, { nowMs });
  assert.equal(warmWeek.meta.cacheHits, 1);
  assert.deepEqual(warmWeek.models, week.models);
  assert.deepEqual(warmWeek.reasoningEfforts, week.reasoningEfforts);
});

test('distinguishes old estimates from missing v3 day attribution and checks disk row versions and seq', async (t) => {
  const val = dailyProjection();
  delete val.byDay[today].byModel;
  const { agg } = setup(t, {
    liveSessionsProvider: () => [
      { id: 'legacy', rows: { tiangongUsage: { ver: 2, val } } },
      { id: 'partial', rows: { tiangongUsage: { ver: 3, val } } },
    ],
    rows: { tiangongUsage: { ver: 4, seq: 10, val }, tokenUsage: { ver: 2, seq: 10, val: { totals: tokens(12) } } },
  });
  const view = await agg.getOverview({ range: '1d' }, { nowMs });
  assert.equal(view.meta.missingSessions, 1);
  assert.equal(view.meta.estimatedSessions, 2);
  assert.equal(view.summary.totalTokens, 2012);
  assert.equal(view.sessions.items.find((s) => s.sessionId === 'partial').primaryModel, 'unknown');
  assert.equal(view.sessions.items.find((s) => s.sessionId === 'legacy').usageAttribution, 'estimated');
  const stale = setup(t, {
    rows: { tiangongUsage: { ver: 3, seq: 7, val }, tokenUsage: { ver: 2, seq: 10, val: { totals: tokens(12) } } },
  });
  const detail = await stale.agg.getSessionDetail({ sessionId: 'active' });
  assert.equal(detail.totalTokens, 12);
  assert.equal(detail.asOfSeq, 10);
  assert.equal(detail.source, 'builtin-fallback');
});

const builtin = (amount, seq = 10) => ({ ver: 2, seq, val: { totals: tokens(amount) } });

test('compatible cache domains still require a current Session format, valid identity and projection rows', async (t) => {
  const { agg, projcacheDir } = setup(t);
  const path = join(projcacheDir, 'active.json');
  const total = async (version, stamp = identity, row = builtin(27)) => {
    writeFileSync(path, JSON.stringify({ version, record: { identity: stamp, rows: { tokenUsage: row } } }));
    return (await agg.refresh({ range: 'all' }, { nowMs })).summary.totalTokens;
  };
  for (const version of [3, 4, 5, 6, 7]) {
    assert.equal(await total(version, { createdAt: nowMs, formatVersion: 4 }), 27);
  }
  for (const version of [2, 8]) assert.equal(await total(version), 0);
  for (const formatVersion of [undefined, 3, 5]) {
    assert.equal(await total(6, { ...identity, formatVersion }), 0);
  }
  assert.equal(await total(5, { ...identity, createdAt: -1 }), 0);
  assert.equal(await total(5, { ...identity, inheritedEventCount: 1 }), 0);
  assert.equal(await total(5, identity, { ...builtin(27), ver: 3 }), 0);
  assert.equal(await total(5, identity, { ...builtin(27), seq: undefined }), 0);
  assert.equal(await total(5, identity, { ...builtin(27), seq: -2 }), 0);
});

test('strict lifecycle compares missing cwd, original full path, default lineage and exact fork cut across L2', async (t) => {
  const prefix = '/repo/' + 'z'.repeat(600);
  for (const [disk, live, cut, mismatch] of [
    [{ cwd: undefined }, { cwd: '/repo' }, 0, true],
    [{ cwd: '/repo' }, { cwd: undefined }, 0, true],
    [{ cwd: prefix + 'old' }, { cwd: prefix + 'new' }, 0, true],
    [{ isSeeded: undefined, inheritedEventCount: undefined }, { isSeeded: true }, 2, true],
    [{ isSeeded: true, inheritedEventCount: undefined }, { isSeeded: true }, 2, true],
    [{ isSeeded: undefined, inheritedEventCount: undefined }, {}, 0, false],
  ]) {
    const persisted = new Map();
    const store = {
      listUsageSummaries: () => persisted,
      putUsageSummary: async (id, entry) => persisted.set(id, structuredClone(entry)),
    };
    const { agg, projcacheDir, session } = setup(t, { store, persistSummaries: true, headerOverride: live });
    session.inheritedEventCount = cut;
    const rows = { tokenUsage: builtin(97, 77), title: { ver: 1, seq: 77, val: 'Old title' } };
    writeFileSync(join(projcacheDir, 'active.json'), JSON.stringify({ version: 6, record: { identity: { ...identity, ...disk }, rows } }));
    await agg.getOverview({ range: 'all' });
    await agg.flushPersistence();
    assert.equal(Object.hasOwn(persisted.get('active').lifecycle, 'cwd'), false);
    const hydrated = createUsageAggregator({ store, projcacheDir, persistSummaries: true, ctx: {
      sessions: { list: () => [session] },
      sessionProjections: { getProjections: () => ({ asOfSeq: 10, values: { tokenUsage: tokens(3) }, meta: { tokenUsage: meta(10, 2) } }) },
    } });
    t.after(() => hydrated.dispose());
    const view = await hydrated.getOverview({ range: 'all' });
    assert.equal(view.meta.cacheHits, 1);
    assert.equal(view.summary.totalTokens, mismatch ? 3 : 97);
    assert.equal((await hydrated.getSessionDetail({ sessionId: 'active' })).title, mismatch ? '' : 'Old title');
  }
});

test('unreadable replacements evict L1 and L2 even after an empty flush with a synchronous bare store', async (t) => {
  const persisted = new Map();
  const store = {
    putUsageSummary: (sid, summary) => persisted.set(sid, summary),
    deleteUsageSummary: (sid) => persisted.delete(sid),
  };
  const { agg, projcacheDir } = setup(t, { store, persistSummaries: true });
  const path = join(projcacheDir, 'active.json');
  await agg.flushPersistence();
  for (const invalid of ['', '{', 'null', 'directory']) {
    writeFileSync(path, JSON.stringify({ version: 7, record: { identity, rows: { tokenUsage: builtin(87) } } }));
    assert.equal((await agg.refresh({ range: 'all' })).summary.totalTokens, 87);
    await Promise.all([agg.flushPersistence(), agg.flushPersistence()]);
    assert.equal(persisted.has('active'), true);
    if (invalid === 'directory') {
      rmSync(path);
      mkdirSync(path);
    } else {
      writeFileSync(path, invalid);
    }
    assert.equal((await agg.refresh({ range: 'all' })).summary.totalTokens, 0);
    await agg.flushPersistence();
    assert.equal(persisted.has('active'), false);
    await assert.rejects(agg.getSessionDetail({ sessionId: 'active' }), { code: 'tiangong/usage-session-not-found' });
  }
});

test('partial windows deduplicate a turn crossing midnight, flag incomplete history and decline impossible v3 totals', async (t) => {
  const val = dailyProjection();
  val.turnDayCounted = { [old + ':0']: true, [yesterday + ':1']: true, [today + ':1']: true };
  val.turns = { 0: { dayKey: old }, 1: { dayKey: today } };
  const { agg } = setup(t, {
    snapshot: () => ({
      asOfSeq: 10, values: { tiangongUsage: val, tokenUsage: tokens(15) },
      meta: { tiangongUsage: meta(10, 3), tokenUsage: meta(10, 2) },
    }),
  });
  const week = () => agg.getOverview({ range: '7d' }, { nowMs });
  const exact = await week();
  assert.equal(exact.summary.turnCount, 1);
  assert.equal(exact.summary.turnCountEstimated, false);
  delete val.turnDayCounted;
  assert.equal((await week()).summary.turnCountEstimated, true);
  val.totals = tokens(15);
  const inconsistent = await week();
  assert.equal(inconsistent.summary.totalTokens, 15);
  assert.equal(inconsistent.sessions.items[0].usageAttribution, 'estimated');
  assert.equal(inconsistent.summary.unknownReasoningSteps, 1);
});

test('same-cut closed steps and turns override provisional assistant counters, preserving single-day v2 timing', async (t) => {
  const entry = model(100, 'high');
  const base = {
    totals: tokens(100), reasoningTokens: 50, byModel: { A: entry },
    byDay: { [today]: { ...entry.reasoningEfforts.high, turns: 1, byModel: { A: entry } } },
    turns: { 0: { dayKey: today, model: 'A' } }, lastTurn: 0,
  };
  const stats = { turns: 0, steps: 0, llmMs: 20, toolMs: 1 };
  const { agg } = setup(t, {
    snapshot: () => ({
      asOfSeq: 10, values: { tiangongUsage: base, sessionStats: stats },
      meta: { tiangongUsage: meta(10, 3), sessionStats: meta(10, 1) },
    }),
  });
  const view = await agg.refresh({ range: '1d' }, { nowMs });
  assert.equal(view.summary.stepCount, 0);
  assert.equal(view.models[0].steps, 0);
  assert.equal(view.summary.turnCount, 0);
  assert.equal(view.today.stepCount, 0);
  assert.equal(view.today.turnCount, 0);
  assert.equal(view.summary.totalTokens, 100);
  delete base.byDay[today].byModel;
  base.byDay[today].toolMs = 0;
  entry.toolMs = 0;
  const legacy = setup(t, { rows: {
    tiangongUsage: { ver: 2, seq: 8, val: base },
    sessionStats: { ver: 1, seq: 8, val: { turns: 1, steps: 1, toolMs: 1400 } },
  } });
  for (const range of ['1d', 'all']) {
    const result = await legacy.agg.getOverview({ range }, { nowMs });
    assert.equal(result.summary.toolMs, 1400);
    assert.equal(result.models[0].toolMs, 1400);
    assert.equal(result.reasoningEfforts[0].toolMs, 1400);
  }
});
