import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readQuotaCycleDetail, readQuotaSamples } from '../src/core/antigravity-db.mjs';
import { buildCycleKey, getQuotaHotDbPath, migrateLegacyQuotaStoreIfNeeded } from '../src/core/quota-store.mjs';
import { mergeAndSaveQuotaSamples } from '../src/core/quota-sampler.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { isConversationInWindDown } from '../src/modules/quota-guard/helpers.mjs';
import { resetSemanticEvolveLaunchState, triggerSemanticEvolveSession } from '../src/core/evolution-engine.mjs';
import { runEvolutionSchedule } from '../src/core/evolution-scheduler.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { attachEvolutionRun, failEvolutionRun, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import {
  createInboxProposal, insertFrictionSignals, recordMemoryEvents, recordWorkspaceMeta, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { getPrivatePolicyPath, savePrivatePolicyOverlay } from '../src/core/project-policy.mjs';
import { reviewMemories } from '../src/core/memory-review.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function withDb(path, fn) {
  const db = new DatabaseSync(path);
  try { return fn(db); } finally { db.close(); }
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sub = name => mkdirSync(join(dir, name), { recursive: true });
  const now = Date.now();
  const ctx = { dataDir: sub('data'), appDataDir: sub('app'), now };
  const local = sub('local'), other = sub('other');
  const hash = workspaceHash(local), far = workspaceHash(other);
  const host = (status, busy = 0) => withDb(join(ctx.appDataDir, 'conversation_summaries.db'), db => {
    db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY,' +
      'status TEXT, killed INTEGER, not_fully_idle INTEGER, workspace_uris TEXT, project_id TEXT)');
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, 0, ?, ?, ?)').run(status, status, busy, '', '');
  });
  host('CASCADE_RUN_STATUS_IDLE');
  const file = join(ctx.dataDir, 'quota-samples.json');
  const samples = ['5h', 'weekly'].map((window, i) => ({
    id: 'example::gemini-' + window, bucketId: 'gemini-' + window, window,
    active: true, lastAt: now, resetTimeMs: now + (i ? 168 : 5) * 3600000, fraction: 0.8
  }));
  const quota = patch => {
    writeFileSync(file, JSON.stringify([samples[0], { ...samples[1], ...patch }]));
  };
  quota();
  const migrate = () => {
    const raw = readFileSync(file);
    assert.equal(migrateLegacyQuotaStoreIfNeeded(ctx).importedCycles, 2);
    assert.deepEqual(readFileSync(file), raw);
  };
  const hot = fn => withDb(getQuotaHotDbPath(ctx), fn);
  let seq = 0;
  const signal = (workspaceHash = hash, quote = '反馈', anonymous = false) => {
    const uid = 'case-' + ++seq;
    assert.equal(insertFrictionSignals([{
      workspaceHash, uid, conversationId: anonymous ? '' : uid, signalType: 'user_feedback', ts: now - 1000 + seq,
      payload: { category: 'missing_conclusion', quote }
    }], ctx).inserted, 1);
  };
  const memory = (workspaceHash, title) => {
    const { id } = upsertProjectMemory({
      workspaceHash, title, scope: workspaceHash ? 'project_private' : 'global', tier: 'T1', guidance: '验证后再交付'
    }, { ...ctx, now: now - 9000 });
    assert.ok(id);
    return id;
  };
  const event = (memoryId, workspaceHash, quote = '检查') => {
    assert.equal(recordMemoryEvents([{
      memoryId, workspaceHash, ts: now - 100, conversationId: 'event-' + ++seq, eventType: 'failed',
      detail: { source: 'attribution', quote }
    }], ctx).inserted, 1);
  };
  const disable = (key = 'evolution.autoEvolveEnabled') =>
    savePrivatePolicyOverlay(other, { overrides: { [key]: false } }, ctx);
  const tick = async (before, review = reviewMemories) => {
    let error, round;
    const result = await runEvolutionSchedule({
      ...ctx, reviewMemories: review, launch(request) {
        try {
          round = exportEvolveRound({ ...ctx, ...request });
          assert.ok(round.ok, round.error);
          const run = startEvolutionRun({ ...ctx, ...request, ...round });
          assert.ok(run.ok, run.error);
          before?.(round);
          const gate = request.recheck({ runId: run.runId, checkScope: round.checkScope });
          if (!gate.ok) {
            failEvolutionRun({ ...ctx, runId: run.runId, reason: gate.reason });
            return gate;
          }
          const conversationId = 'evolve-' + run.runId;
          const linked = attachEvolutionRun({ ...ctx, runId: run.runId, conversationId });
          assert.ok(linked.ok, linked.error);
          return { ...linked, conversationId };
        } catch (err) { error = err; throw err; }
      }
    });
    if (error) throw error;
    return { ...result, round };
  };
  return { ctx, local, other, hash, far, host, signal, memory, event, disable, tick, samples, file, quota, migrate, hot };
}

for (const [label, fraction] of [['缺失', undefined], ['空值', null], ['越界', 1.2], ['布尔', true],
  ['字符串', '0.7'], ['负值', -0.02], ['轻微越界', 1.00001]]) {
  test('旧快照额度' + label + '在迁移前后均不可用，不能用作自动启动依据', async t => {
    const f = fixture(t);
    f.signal();
    f.quota({ fraction });
    assert.equal((await f.tick()).reason, 'quota_unknown');
    f.migrate();
    assert.equal((await f.tick()).reason, 'quota_unknown');
    assert.equal(readQuotaSamples(f.ctx).weekly, null);
  });
}

for (const fraction of [0, 0.8, 1]) {
  test('合法额度在热库迁移后保持原值 ' + fraction, async t => {
    const f = fixture(t);
    f.signal();
    f.quota({ fraction });
    f.migrate();
    assert.equal(readQuotaSamples(f.ctx).weekly.fraction, fraction);
    assert.equal((await f.tick()).reason, fraction ? 'started' : 'low_quota');
  });
}

test('旧版迁移把无效值钳成满额后，仍需独立原始证据，新采样可恢复', async t => {
  const f = fixture(t);
  f.signal();
  f.quota({ fraction: null });
  f.migrate();
  f.hot(db => db.exec("UPDATE quota_cycles SET fraction=1 WHERE window_name='weekly'"));
  assert.equal((await f.tick()).reason, 'quota_unknown');
  rmSync(f.file);
  assert.equal((await f.tick()).reason, 'quota_unknown');
  mergeAndSaveQuotaSamples(f.samples.map(b => ({ ...b, fraction: 1, atMs: f.ctx.now })), f.ctx);
  assert.equal((await f.tick()).reason, 'started');
});

test('无效热库窗口不冒充耗尽，不触发普通请求收尾或伪造可用的额度详情', t => {
  const f = fixture(t);
  f.quota({ fraction: -0.01 });
  f.migrate();
  const qg = loadSettings(f.ctx).modules.quotaGuard;
  assert.equal(isConversationInWindDown('active', readQuotaSamples(f.ctx), qg, f.ctx), false);
  assert.equal(readQuotaCycleDetail({ ...f.ctx, cycleKey: buildCycleKey(f.samples[1]) }).available, false);
});

test('检查点未知不得回退到顶层值，旧版钳制过的热库仍保留原始检查点', async t => {
  const f = fixture(t);
  f.signal();
  const checkpoints = [{ atMs: f.ctx.now, fraction: null }];
  f.quota({ checkpoints });
  assert.equal((await f.tick()).reason, 'quota_unknown');
  f.quota({ checkpoints: [{ atMs: f.ctx.now, fraction: 1.2 }] });
  f.migrate();
  f.hot(db => db.exec("UPDATE quota_cycles SET fraction=1 WHERE window_name='weekly'"));
  assert.equal((await f.tick()).reason, 'quota_unknown');
  const raw = f.hot(db => db.prepare('SELECT checkpoints_json FROM quota_cycle_details').get());
  assert.equal(JSON.parse(raw.checkpoints_json)[0].fraction, 1.2);
});

test('临门热库异常暂停，不消耗当日限额，恢复合法检查点后可重试', async t => {
  const f = fixture(t);
  f.signal();
  f.quota({ fraction: undefined, checkpoints: [{ atMs: f.ctx.now - 1000, fraction: 1 }] });
  f.migrate();
  const update = n => f.hot(db => db.prepare("UPDATE quota_cycles SET fraction=? WHERE window_name='weekly'").run(n));
  assert.equal((await f.tick(() => update(1.2))).reason, 'quota_unknown');
  assert.equal(readQuotaSamples(f.ctx).weekly, null);
  update(1);
  assert.equal((await f.tick()).reason, 'started');
});

test('归档会话须确认完全空闲，未知状态仍不放行', async t => {
  const f = fixture(t);
  f.signal();
  f.host('CASCADE_RUN_STATUS_ARCHIVED', 1);
  assert.equal((await f.tick()).reason, 'host_busy');
  f.host('CASCADE_RUN_STATUS_ARCHIVED', null);
  assert.equal((await f.tick()).reason, 'idle_unknown');
  f.host('CASCADE_RUN_STATUS_ARCHIVED');
  assert.equal((await f.tick(() => f.host('CASCADE_RUN_STATUS_ARCHIVED', 1))).reason, 'host_busy');
  f.host('CASCADE_RUN_STATUS_ARCHIVED');
  assert.equal((await f.tick()).reason, 'started');
});

for (const key of ['evolution.enabled', 'evolution.autoEvolveEnabled']) {
  for (const kind of ['global', 'review']) {
    test(key + ' 关闭的项目不能触发自动 ' + kind + '，手动入口仍能独立复核', async t => {
      const f = fixture(t);
      f.disable(key);
      if (kind === 'global') f.signal(f.far);
      else f.event(f.memory(f.far, '独立主题'), f.far);
      assert.equal(exportEvolveRound({ ...f.ctx, kind }).topics.length, 1);
      assert.equal(Boolean((await f.tick()).round), false);
      assert.equal(exportEvolveRound({ ...f.ctx, automatic: true, kind }).topics.length, 0);
    });
  }
}

function exported(round) {
  return readFileSync(round.scanFile, 'utf8') + readFileSync(round.evidenceFile, 'utf8') + JSON.stringify(round.topics);
}

test('同主题的未停用项目、项目外可自动提炼，停用项目不参与计数、证据与待审覆盖', async t => {
  const f = fixture(t);
  f.disable();
  f.signal(f.far, '不应导出的原文');
  f.signal(f.hash);
  f.signal('');
  assert.ok(createInboxProposal({ targetKind: 'memory_global', workspaceHash: f.far, title: '不应导出的标题' }, f.ctx).id);
  const result = await f.tick();
  assert.equal(result.reason, 'started');
  assert.equal(result.kind, 'global');
  const scan = JSON.parse(readFileSync(result.round.scanFile, 'utf8'));
  assert.equal(scan.workspaceCount, 1);
  assert.equal(scan.noWorkspace, 1);
  assert.equal(scan.totals.presentedSignals, 2);
  assert.equal(result.round.topics[0].signalIds.length, 2);
  assert.doesNotMatch(exported(result.round), /不应导出/);
  const local = exportEvolveRound({ ...f.ctx, workspaceRoot: f.local, automatic: true });
  assert.equal(local.topics[0].snapshot.cluster.crossWorkspace.otherWorkspaces, 0);
  assert.doesNotMatch(exported(local), /不应导出/);
});

test('自动复审排除停用项目自身、全局反例与跨域证据，保留其他反例', async t => {
  const f = fixture(t);
  f.disable();
  const a = f.memory(f.hash, '本项目');
  const b = f.memory(f.far, '不应导出的标题');
  const g = f.memory('', '全局');
  f.event(b, f.far, '不应导出的归因');
  f.event(a, f.far, '不应导出的跨域');
  f.event(g, f.far, '不应导出的反例');
  f.event(g, '');
  f.event(a, f.hash);
  const manual = reviewMemories(f.ctx);
  assert.equal(manual.topics.length, 3);
  assert.equal(manual.topics[0].snapshot.expansion.workspaceCount, 1);
  const { reason, round } = await f.tick();
  assert.equal(reason, 'started');
  assert.deepEqual(round.topics.map(t => t.memoryIds), [[a], [g]]);
  assert.equal(round.topics[0].snapshot.expansion.workspaceCount, 0);
  assert.equal(round.topics[1].snapshot.counts.failed, 1);
  assert.doesNotMatch(exported(round), /不应导出/);
});

test('有其他有效证据时临门停用其中一个项目也要放弃旧导出，下一次只取剩余证据', async t => {
  const f = fixture(t);
  f.signal(f.far);
  f.signal(f.hash);
  assert.equal((await f.tick(() => f.disable())).reason, 'evidence_changed');
  const retry = await f.tick();
  assert.equal(retry.reason, 'started');
  assert.equal(retry.round.topics[0].signalIds.length, 1);
});

test('复审批次二次扫描后变更私有开关也不得启动', async t => {
  const f = fixture(t);
  f.event(f.memory(f.far, '复审'), f.far);
  let calls = 0;
  const result = await f.tick(null, opts => {
    const review = reviewMemories(opts);
    if (++calls === 2) f.disable();
    return review;
  });
  assert.equal(calls, 2);
  assert.equal(result.reason, 'evidence_changed');
});

test('项目回合临门关闭辅助证据项目也要重新导出，损坏的私有策略不放行', async t => {
  const f = fixture(t);
  recordWorkspaceMeta(f.hash, { ...f.ctx, workspaceRoot: f.local });
  for (let i = 0; i < 10; i++) f.signal();
  f.signal(f.far);
  assert.equal((await f.tick(() => f.disable())).reason, 'evidence_changed');
  writeFileSync(getPrivatePolicyPath(f.other, f.ctx), '{');
  const retry = await f.tick();
  assert.equal(retry.reason, 'started');
  assert.equal(retry.round.topics[0].signalIds.length, 10);
});

test('引擎从自动调度收到项目范围，临门关闭仅贡献待审标题的项目后不会请求创建会话', async t => {
  const f = fixture(t);
  resetSemanticEvolveLaunchState();
  t.after(resetSemanticEvolveLaunchState);
  f.signal('', '可用样本', true);
  assert.ok(createInboxProposal({ targetKind: 'memory_global', workspaceHash: f.far, title: '将要停用' }, f.ctx).id);
  const projects = [];
  let requests = 0;
  const fetchImpl = async (url, init) => {
    const reply = body => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (url.endsWith('/ReadProjects')) return reply({ projects });
    if (url.endsWith('/CreateProject')) {
      projects.push(JSON.parse(init.body).project);
      return reply({});
    }
    if (url.endsWith('/ListConversations')) return reply({ conversations: [] });
    assert.ok(url.endsWith('/CreateConversation'));
    return reply({ conversation: { id: 'example-' + ++requests } });
  };
  let round, seen;
  const run = () => runEvolutionSchedule({
    ...f.ctx, reviewMemories, launch: request => triggerSemanticEvolveSession({
      ...f.ctx, ...request, fetchImpl, lsAddress: '127.0.0.1:54321', csrfToken: 'test-only',
      exportRound(opts) {
        seen = opts.automatic;
        round = exportEvolveRound(opts);
        f.disable();
        return round;
      }
    })
  });
  const paused = await run();
  assert.equal(seen, true);
  assert.match(exported(round), /将要停用/);
  assert.equal(paused.reason, 'evidence_changed');
  assert.equal(requests, 0);
  assert.equal((await run()).reason, 'started');
  assert.doesNotMatch(exported(round), /将要停用/);
  assert.equal(requests, 1);
});
