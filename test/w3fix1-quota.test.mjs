import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { readQuotaHistory, readQuotaSamples } from '../src/core/antigravity-db.mjs';
import { getQuotaHotDbPath, migrateLegacyQuotaStoreIfNeeded } from '../src/core/quota-store.mjs';
import { mergeAndSaveQuotaSamples, parseQuotaSummaryResponse, sampleQuotaOnce } from '../src/core/quota-sampler.mjs';
import { automaticGate, schedulerSettings } from '../src/core/evolution-scheduler-gates.mjs';
import { runEvolutionSchedule } from '../src/core/evolution-scheduler.mjs';
import { resetSemanticEvolveLaunchState, triggerSemanticEvolveSession } from '../src/core/evolution-engine.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { toAgFolderUri } from '../src/core/evolve-workspace.mjs';
import { insertFrictionSignals, recordWorkspaceMeta } from '../src/core/evolution-store.mjs';
import { reviewMemories } from '../src/core/memory-review.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const accountEmail = 'example@example.test';

function fixture(t, json = false) {
  const root = mkdtempSync(join(tmpdir(), 'tg-quota-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sub = name => mkdirSync(join(root, name), { recursive: true });
  const dataDir = sub('data'), workspaceRoot = sub('workspace'), appDataDir = sub('app');
  const now = Date.now();
  const file = join(dataDir, 'quota-samples.json');
  const ctx = { dataDir, appDataDir, now, ...(json ? { quotaSamplesPath: file } : {}) };
  const host = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    host.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, killed INTEGER, " +
      "status TEXT, not_fully_idle INTEGER, workspace_uris TEXT, project_id TEXT);" +
      "INSERT INTO conversation_summaries VALUES ('idle',0,'CASCADE_RUN_STATUS_IDLE',0,'','')");
  } finally { host.close(); }

  const gate = (at = now) => automaticGate(ctx, schedulerSettings(dataDir), at);
  const read = () => readQuotaSamples(ctx);
  const raw = (five, week, reset = now + 5 * HOUR) => ({ groups: [{ displayName: 'Gemini', buckets: [
    { bucketId: 'gemini-5h', remainingFraction: five, resetTime: reset },
    { bucketId: 'gemini-weekly', remainingFraction: week, resetTime: now + 168 * HOUR }
  ] }] });
  const save = (body, at = now) => mergeAndSaveQuotaSamples(
    parseQuotaSummaryResponse(body, { now: at, accountEmail }), { ...ctx, now: at }
  );
  const sample = (five, week, at) => save(raw(five, week), at);
  const history = bucketId => readQuotaHistory({ ...ctx, bucketId, includeCheckpoints: true }).cycles;
  return { ctx, file, workspaceRoot, now, raw, read, gate, save, sample, history };
}

for (const json of [false, true]) {
  const label = json ? 'JSON' : '热库';
  for (const [key, line, bucketId] of [['fiveHour', 0.05, 'gemini-5h'], ['weekly', 0.02, 'gemini-weekly']]) {
    test(label + ' ' + key + ' 实时读数独立于稀疏检查点，触线、越线和恢复均用原始精度', t => {
      const f = fixture(t, json);
      const put = (v, at) => key === 'fiveHour' ? f.sample(v, 0.8, at) : f.sample(0.8, v, at);
      const first = line + 0.0003;
      put(first, f.now - 3 * MINUTE);
      assert.equal(f.gate(), '');
      for (const [v, age, expected] of [[line - 0.0001, 2, 'low_quota'], [line, 1, 'low_quota'], [line + 0.00001, 0, '']]) {
        const at = f.now - age * MINUTE;
        put(v, at);
        const entry = f.read()[key];
        assert.equal(entry.lastAt, at);
        assert.equal(entry.fraction, v);
        assert.equal(f.gate(), expected);
        const [cycle] = f.history(bucketId);
        assert.deepEqual(cycle.checkpoints, [{ atMs: f.now - 3 * MINUTE, fraction: first }]);
      }
      assert.equal(f.gate(f.now + 10 * MINUTE), '');
      assert.equal(f.gate(f.now + 10 * MINUTE + 1), 'quota_unknown');
    });
  }

  test(label + ' 异常、缺窗、过期不能借用前一批正常额度，合法 0、1、零值省略及重置照常生效', t => {
    const f = fixture(t, json);
    f.sample(0.8, 0.8, f.now - 2 * MINUTE);
    for (const invalid of [1.00001, 1.2, -0.00001, null, true, '0.8']) {
      f.sample(0.8, invalid, f.now - MINUTE);
      assert.equal(f.gate(), 'quota_unknown', String(invalid));
      assert.equal(f.read().weekly, null);
      assert.equal(f.history('gemini-weekly')[0].checkpoints.length, 1);
    }
    f.sample(0.8, 1, f.now - MINUTE);
    assert.equal(f.gate(), '');
    const partial = f.raw(0.8, 0.8);
    partial.groups[0].buckets.pop();
    f.save(partial);
    assert.equal(f.gate(), 'quota_unknown');
    f.sample(0.8, undefined);
    assert.equal(f.gate(), 'low_quota');
    f.sample(0, 1);
    assert.equal(f.gate(), 'low_quota');
    f.save(f.raw(1, 1, f.now));
    assert.equal(f.gate(), 'quota_unknown');
    f.save(f.raw(1, 1, f.now + 10 * HOUR));
    assert.equal(f.gate(), '');
    assert.equal(f.read().fiveHour.resetTimeMs, f.now + 10 * HOUR);
    assert.equal(f.history('gemini-5h').filter(x => x.active).length, 1);
  });

  test(label + ' 后到的旧采样不得覆盖较新低余额，跨重置边界亦然', t => {
    const f = fixture(t, json);
    f.sample(0.05, 0.8);
    f.sample(0.9, 0.9, f.now - 20_000);
    assert.equal(f.gate(), 'low_quota');
    f.save(f.raw(0.8, 0.8, f.now - HOUR), f.now - 2 * HOUR);
    assert.equal(f.gate(), 'low_quota');
    assert.equal(f.read().fiveHour.lastAt, f.now);
  });

  test(label + ' 两个端点都未回报可用窗口时只撤下本轮读数，保留历史，新的完整样本可恢复', async t => {
    const f = fixture(t, json);
    f.sample(0.8, 0.8, f.now - MINUTE);
    const res = await sampleQuotaOnce({
      ...f.ctx, accountEmail, lsAddress: 'localhost:54321', csrfToken: 'fixture',
      fetcher: async () => ({ ok: true, status: 200, json: async () => ({}) })
    });
    assert.equal(res.ok, false);
    assert.equal(f.gate(), 'quota_unknown');
    assert.equal(f.history('gemini-5h')[0].checkpoints.length, 1);
    f.sample(0.8, 0.8);
    assert.equal(f.gate(), '');
  });
}

test('旧版满额及丢失最新余额的热库需重新采样，不能沿用稀疏末点加新心跳', t => {
  const f = fixture(t);
  const items = ['5h', 'weekly'].map((window, i) => ({
    id: accountEmail + '::gemini-' + window, active: true, window, lastAt: f.now - MINUTE,
    resetTimeMs: f.now + (i ? 168 : 5) * HOUR,
    fraction: i ? 1 : 0.0503,
    checkpoints: [{ atMs: f.now - (i ? 1 : 2) * MINUTE, fraction: i ? 1 : 0.0503 }]
  }));
  writeFileSync(f.file, JSON.stringify(items));
  assert.equal(migrateLegacyQuotaStoreIfNeeded(f.ctx).importedCycles, 2);
  rmSync(f.file);
  assert.equal(f.gate(), 'quota_unknown');
  f.sample(0.0503, 1);
  assert.equal(f.gate(), '');
  const db = new DatabaseSync(getQuotaHotDbPath(f.ctx));
  try { db.exec("UPDATE quota_cycles SET fraction=0.9 WHERE window_name='weekly'"); } finally { db.close(); }
  assert.equal(f.gate(), 'quota_unknown');
});

test('旧 JSON 明示的微小越线值在迁移前后均不能回到历史高余额', t => {
  const f = fixture(t, true);
  const rows = ['5h', 'weekly'].map((window, i) => ({
    id: accountEmail + '::gemini-' + window, active: true, window, lastAt: f.now,
    resetTimeMs: f.now + (i ? 168 : 5) * HOUR, fraction: i ? 0.0199 : 0.8,
    checkpoints: [{ atMs: f.now - MINUTE, fraction: i ? 0.0203 : 0.8 }]
  }));
  writeFileSync(f.file, JSON.stringify(rows));
  assert.equal(f.gate(), 'low_quota');
  delete f.ctx.quotaSamplesPath;
  assert.equal(migrateLegacyQuotaStoreIfNeeded(f.ctx).importedCycles, 2);
  assert.equal(f.read().weekly.fraction, 0.0199);
  assert.equal(f.gate(), 'low_quota');
});

test('新 JSON 的当前余额随旧格式迁移，保留原件与历史末点', t => {
  const f = fixture(t, true);
  f.sample(0.8, 0.0203, f.now - MINUTE);
  f.sample(0.8, 0.0199);
  const before = readFileSync(f.file);
  delete f.ctx.quotaSamplesPath;
  assert.equal(migrateLegacyQuotaStoreIfNeeded(f.ctx).importedCycles, 2);
  assert.deepEqual(readFileSync(f.file), before);
  assert.equal(f.read().weekly.fraction, 0.0199);
  assert.equal(f.gate(), 'low_quota');
  assert.equal(f.history('gemini-weekly')[0].checkpoints.at(-1).fraction, 0.0203);
});

test('GetUserStatus 降级采样不把周窗口轻微越界当成满额', async t => {
  const f = fixture(t);
  f.sample(0.8, 0.8, f.now - MINUTE);
  const rows = f.raw(0.8, 1.00001).groups[0].buckets;
  const res = await sampleQuotaOnce({
    ...f.ctx, accountEmail, lsAddress: 'localhost:54321', csrfToken: 'fixture',
    fetcher: async url => url.endsWith('/GetUserStatus')
      ? { ok: true, json: async () => ({ userStatus: { cascadeModelConfigData: {
          clientModelConfigs: rows.map(quotaInfo => ({ label: 'Gemini', quotaInfo }))
        } } }) }
      : { ok: false, status: 404 }
  });
  assert.equal(res.source, 'GetUserStatus');
  assert.equal(f.gate(), 'quota_unknown');
});

function launcher(t) {
  const f = fixture(t);
  resetSemanticEvolveLaunchState();
  t.after(resetSemanticEvolveLaunchState);
  const hash = workspaceHash(f.workspaceRoot);
  recordWorkspaceMeta(hash, { ...f.ctx, workspaceRoot: f.workspaceRoot });
  const rows = Array.from({ length: 10 }, (_, i) => ({
    workspaceHash: hash, uid: 'example-' + i, conversationId: 'test-' + i, ts: f.now - 2000 + i,
    signalType: 'degrade_event', payload: { category: 'integration', quote: '核验配额' }
  }));
  const db = new DatabaseSync(join(f.ctx.appDataDir, 'conversation_summaries.db'));
  try {
    const add = db.prepare("INSERT INTO conversation_summaries VALUES (?,0,'CASCADE_RUN_STATUS_IDLE',0,?,'sample')");
    for (const row of rows) add.run(row.conversationId, JSON.stringify([toAgFolderUri(f.workspaceRoot)]));
  } finally { db.close(); }
  assert.equal(insertFrictionSignals(rows, f.ctx).inserted, 10);
  const methods = [], projects = [];
  const trigger = (change, request) => triggerSemanticEvolveSession({
    ...f.ctx, workspaceRoot: f.workspaceRoot, ...request, exportRound: exportEvolveRound,
    lsAddress: '127.0.0.1:53143', csrfToken: 'fixture', env: { PLUGIN_ROOT: process.cwd() },
    fetchImpl: async (url, init) => {
      const method = url.split('/').at(-1);
      methods.push(method);
      if (method === 'CreateProject') projects.push(JSON.parse(init.body).project);
      const body = {
        ListConversations: { conversations: [] }, ReadProjects: { projects },
        CreateProject: {}, CreateConversation: { conversation: { id: 'synthetic' } }
      }[method];
      if (method === 'ReadProjects') change?.();
      return { ok: Boolean(body), status: body ? 200 : 400, text: async () => JSON.stringify(body) };
    }
  });
  const auto = change => runEvolutionSchedule({ ...f.ctx, reviewMemories, launch: request => trigger(change, request) });
  return { ...f, methods, trigger, auto };
}

for (const [name, index, first, next, late, expected] of [
  ['周初筛', 1, 0.0203, 0.0199, false, 'low_quota'], ['周临门', 1, 0.0203, 0.0199, true, 'low_quota'],
  ['五小时初筛', 0, 0.0503, 0.0499, false, 'low_quota'], ['五小时临门', 0, 0.0503, 0.0499, true, 'low_quota'],
  ['周等值', 1, 0.0203, 0.02, false, 'low_quota'], ['五小时等值', 0, 0.0503, 0.05, false, 'low_quota'],
  ['周明显下降', 1, 0.0205, 0.0199, true, 'low_quota'], ['五小时明显下降', 0, 0.0505, 0.0499, false, 'low_quota'],
  ['周健康', 1, 0.0203, 0.0203, false, 'started'], ['五小时健康', 0, 0.0503, 0.0503, true, 'started'],
  ['周轻微越界', 1, 0.8, 1.00001, true, 'quota_unknown'], ['周明显越界', 1, 0.8, 1.2, false, 'quota_unknown']
]) {
  test('自动提炼·' + name, async t => {
    const f = launcher(t);
    const put = (v, at) => index ? f.sample(0.8, v, at) : f.sample(v, 0.8, at);
    put(first, f.now - MINUTE);
    if (!late) put(next, f.now);
    const result = await f.auto(late ? () => put(next, f.now) : null);
    assert.equal(result.reason, expected);
    assert.equal(f.methods.includes('CreateConversation'), expected === 'started');
    if (late) assert.ok(f.methods.includes('ReadProjects'));
    if (late && expected !== 'started') {
      put(0.8, f.now);
      assert.equal((await f.auto()).reason, 'started', '临门拦住不消耗日限');
    }
  });
}

for (const late of [false, true]) {
  test('手动提炼·' + (late ? '创建前刚好触线' : '初筛小幅越线'), async t => {
    const f = launcher(t);
    f.sample(0.8, 0.0203, f.now - MINUTE);
    if (!late) f.sample(0.8, 0.0199);
    const result = await f.trigger(late ? () => f.sample(0.8, 0.02, f.now + 100) : null);
    assert.equal(result.code, 'LOW_QUOTA');
    assert.equal(f.methods.includes('CreateConversation'), false);
    assert.equal(f.methods.includes('ReadProjects'), late);
    if (late) assert.equal(result.reason, 'low_quota');
  });
}
