import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { getEvolutionDashboard, runEvolutionSchedule } from '../src/core/evolution-scheduler.mjs';
import { getHomeEvolutionDbPath } from '../src/core/evolution-db-location.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import {
  attachEvolutionRun, failEvolutionRun, getEvolutionReport, importEvolutionReport, listEvolutionReports, startEvolutionRun
} from '../src/core/evolution-reports.mjs';
import {
  acquireExclusiveLock, createInboxProposal, decideInboxProposal, insertFrictionSignals, openEvolutionDb, recordMemoryEvents,
  recordWorkspaceMeta, releaseExclusiveLock, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { reviewMemories } from '../src/core/memory-review.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { getSettingsPath, saveSettings } from '../src/core/settings.mjs';
import { getQuotaHotDbPath, migrateLegacyQuotaStoreIfNeeded } from '../src/core/quota-store.mjs';
import { savePrivatePolicyOverlay } from '../src/core/project-policy.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';

const DAY = 86_400_000;
const WEEK = 7 * DAY;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-scheduling-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'host');
  const workspaceRoot = join(root, 'workspace');
  for (const path of [dataDir, appDataDir, workspaceRoot]) mkdirSync(path);
  const ws = workspaceHash(workspaceRoot);
  const ctx = { dataDir, appDataDir, now: Date.now() };
  const hostPath = join(appDataDir, 'conversation_summaries.db');
  const quotaPath = join(dataDir, 'quota-samples.json');
  const host = (status = 'CASCADE_RUN_STATUS_IDLE', busy = 0) => {
    const db = new DatabaseSync(hostPath);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, ' +
        'killed INTEGER, status TEXT, not_fully_idle INTEGER)');
      db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES ('example',0,?,?)").run(status, busy);
    } finally { db.close(); }
  };
  const quota = (five = 0.8, week = 0.8, age = 0, reset = 1000 * DAY) => {
    const items = ['5h', 'weekly'].map((window, i) => ({
      id: 'example::gemini-' + window, active: true, lastAt: ctx.now - age,
      resetTimeMs: ctx.now + reset, fraction: i ? week : five
    }));
    writeFileSync(quotaPath, JSON.stringify(items));
  };
  const dbAction = fn => {
    const db = openEvolutionDb(ctx);
    try { return fn(db); } finally { db.close(); }
  };
  let uid = 0;
  const add = (n, hash = ws, signalType = 'degrade_event', ts = ctx.now - 1) => {
    const rows = Array.from({ length: n }, () => ({
      uid: 'signal-' + ++uid, ts, workspaceHash: hash, signalType,
      conversationId: 'session-' + uid, payload: { category: 'integration' }
    }));
    assert.equal(insertFrictionSignals(rows, ctx).inserted, n);
  };
  const recorded = () => recordWorkspaceMeta(ws, { ...ctx, workspaceRoot });
  const prepare = request => {
    const exported = exportEvolveRound({ ...ctx, ...request });
    assert.ok(exported.ok, exported.error);
    const run = startEvolutionRun({ ...ctx, ...request, ...exported });
    assert.ok(run.ok, run.error);
    return { ...run, ...exported };
  };
  const finish = run => {
    const file = join(run.runDir, 'proposals.json');
    const decisions = run.topics.map(({ topicKey }) => ({ topicKey, verdict: 'discarded', reason: '证据需补充' }));
    writeFileSync(file, JSON.stringify({ runId: run.runId, proposals: [], decisions }));
    const result = importEvolutionReport({ ...ctx, runId: run.runId, file });
    assert.ok(result.ok, result.error);
  };
  const runs = [];
  let calls = 0;
  async function tick(beforeCheck, extra = {}) {
    let error;
    const result = await runEvolutionSchedule({
      ...ctx, clock: () => ctx.now, reviewMemories,
      launch: async request => {
        calls++;
        try {
          assert.equal(request.automatic, true);
          const run = prepare(request);
          runs.push(run);
          await beforeCheck?.(run, request);
          const gate = request.recheck(run);
          if (!gate.ok) {
            failEvolutionRun({ ...ctx, runId: run.runId, reason: gate.reason });
            return gate;
          }
          assert.equal(request.recheck(run).ok, false, '单次放行不能重用');
          const conversationId = 'evolve-' + run.runId;
          const linked = attachEvolutionRun({ ...ctx, runId: run.runId, conversationId });
          assert.ok(linked.ok, linked.error);
          return { ...linked, conversationId };
        } catch (err) {
          error = err;
          throw err;
        }
      },
      ...extra
    });
    if (error) throw error;
    return result;
  }
  return {
    root, dataDir, workspaceRoot, ws, ctx, host, hostPath, quota, quotaPath, dbAction,
    add, recorded, tick, calls: () => calls, runs, finish, prepare
  };
}

function tickInOtherProcess(ctx, crash = false) {
  const script = `
    import { runEvolutionSchedule } from './src/core/evolution-scheduler.mjs';
    import { exportEvolveRound } from './src/core/evolve-round-export.mjs';
    import { startEvolutionRun } from './src/core/evolution-reports.mjs';
    import { reviewMemories } from './src/core/memory-review.mjs';
    const ctx = JSON.parse(process.argv[1]);
    const result = await runEvolutionSchedule({ ...ctx, reviewMemories, launch(request) {
      const round = exportEvolveRound({ ...ctx, ...request });
      const run = startEvolutionRun({ ...ctx, ...request, ...round });
      if (!run.ok || !request.recheck(run).ok) process.exit(2);
      process.exit(17);
    }});
    console.log(JSON.stringify(result));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(ctx)], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, PLUGIN_DATA: ctx.dataDir },
    windowsHide: true, encoding: 'utf8', timeout: 20_000
  });
  assert.equal(child.status, crash ? 17 : 0, child.stderr);
  return crash ? null : JSON.parse(child.stdout);
}

test('只在已绑定项目的空闲会话明确因协议未加载停止且未写结果时关单，原日限保留', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.add(10);
  f.recorded();
  assert.equal((await f.tick()).reason, 'started');
  const { runId, runDir } = f.runs[0];
  const cid = 'evolve-' + runId;
  const project = 'tg-sample-project';
  const config = { tiangongHome: resolveTiangongHomeForData(f.dataDir) };
  assert.ok(updateTiangongConfig({ evolve: { projectId: project } }, config).ok);
  const state = (pid, busy) => {
    const db = new DatabaseSync(f.hostPath);
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('conversation_summaries') WHERE name='project_id'").get()) {
        db.exec('ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT');
      }
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,0,?,?,?)')
        .run(cid, 'CASCADE_RUN_STATUS_IDLE', busy, pid);
    } finally { db.close(); }
  };
  const logs = join(f.ctx.appDataDir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const started = f.ctx.now;
  const stop = id => '已停止执行，runId=' + id + '。未写入 proposals.json，未执行 import-proposals，未加载 tiangong-evolve.md。';
  const entries = (id, tail = []) => writeFileSync(join(logs, 'transcript_full.jsonl'), [
    { type: 'USER_INPUT', content: '提炼 runId=' + runId, ts: started },
    { type: 'PLANNER_RESPONSE', content: stop(id), ts: started + 1000 }, ...tail
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const report = () => getEvolutionReport({ ...f.ctx, runId }).report;
  const running = async () => { await f.tick(); assert.equal(report().status, 'running'); };
  entries(runId);
  f.ctx.now += 180000;
  state('other-project', 0);
  await running();
  state(project, 1);
  await running();
  state(project, 0);
  entries(runId + 1);
  await running();
  entries(runId, [{ type: 'USER_INPUT', content: '已经重新启动' }]);
  await running();
  entries(runId);
  const file = join(runDir, 'proposals.json');
  writeFileSync(file, '{}');
  await running();
  rmSync(file);
  await f.tick();
  assert.equal(report().status, 'failed');
  assert.equal(report().summary.reason, 'protocol_unavailable');
  assert.equal(f.calls(), 1);
  assert.equal((await f.tick()).reason, 'daily_limit');
});

test('空闲与配额都须可核实，未知、失效、过期、非空闲或任一窗口触线均暂停', async t => {
  const f = fixture(t);
  f.add(10);
  f.recorded();
  const check = async reason => {
    const result = await f.tick();
    assert.equal(result.reason, reason);
    assert.equal(result.launched, false);
    assert.equal(getEvolutionDashboard(f.ctx).schedule.reason, reason);
    assert.equal(f.calls(), 0);
  };
  await check('quota_unknown');
  f.quota();
  await check('idle_unknown');
  f.host('CASCADE_RUN_STATUS_RUNNING');
  await check('host_busy');
  f.host(undefined, 1);
  await check('host_busy');
  f.host('unknown');
  await check('idle_unknown');
  f.host();
  f.quota(0.05);
  await check('low_quota');
  f.quota(1, 0.02);
  await check('low_quota');
  f.quota(1, null);
  await check('quota_unknown');
  f.quota(1, 1, 11 * 60_000);
  await check('quota_unknown');
  f.quota(1, 1, -10);
  await check('quota_unknown');
  f.quota(1, 1, 0, 0);
  await check('quota_unknown');
  f.quota();
  saveSettings({ modules: { quotaGuard: { evolution: { autoEvolveEnabled: false } } } }, f.ctx);
  await check('disabled');
  writeFileSync(getSettingsPath(f.dataDir), '{');
  await check('settings_unknown');
});

test('热库可确认配额，热库异常时不能改用看似健康的旧 JSON', async t => {
  const f = fixture(t);
  f.add(10);
  f.recorded();
  f.host();
  f.quota();
  migrateLegacyQuotaStoreIfNeeded(f.ctx);
  const file = getQuotaHotDbPath(f.ctx);
  assert.ok(existsSync(file));
  const req = await f.tick();
  assert.equal(req.reason, 'started');
  f.finish(f.runs[0]);
  f.quota();
  const db = new DatabaseSync(file);
  try { db.exec('DROP TABLE quota_cycles'); } finally { db.close(); }
  assert.equal((await f.tick()).reason, 'quota_unknown');
});

test('临近创建会话复验空闲、配额、开关、证据、租约，暂停不消耗当日上限', async t => {
  const f = fixture(t);
  f.add(10);
  f.recorded();
  f.host();
  f.quota();
  assert.equal((await f.tick(() => f.host(undefined, 1))).reason, 'host_busy');
  f.host();
  assert.equal((await f.tick(() => f.quota(0.01))).reason, 'low_quota');
  f.quota();
  const enable = autoEvolveEnabled =>
    saveSettings({ modules: { quotaGuard: { evolution: { autoEvolveEnabled } } } }, f.ctx);
  assert.equal((await f.tick(() => enable(false))).reason, 'disabled');
  enable(true);
  assert.equal((await f.tick(() => f.dbAction(db => db.exec('UPDATE friction_signals SET processed=1'))))
    .reason, 'evidence_changed');
  f.add(10);
  assert.equal((await f.tick(() => { f.ctx.now += 16 * 60_000; f.quota(); })).reason, 'reservation_expired');
  const result = await f.tick();
  assert.equal(result.reason, 'started');
  assert.equal(result.kind, 'semantic');
  const reports = listEvolutionReports(f.ctx).reports;
  assert.equal(reports.filter(r => r.conversationId).length, 1);
  assert.equal(reports.filter(r => r.status === 'failed').length, 5);
  assert.equal(reports[0].model, 'gemini-4-neon-xhigh');
});

test('只按真实登记项目与近七天待提炼证据调度，每个工作区分别限 24 小时', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.add(9);
  f.add(20, f.ws, 'degrade_event', f.ctx.now - WEEK - 1);
  f.recorded();
  assert.equal((await f.tick()).reason, 'insufficient_evidence');
  f.add(1);
  savePrivatePolicyOverlay(f.workspaceRoot, { overrides: { 'evolution.autoEvolveEnabled': false } }, f.ctx);
  assert.equal((await f.tick()).reason, 'workspace_unavailable');
  savePrivatePolicyOverlay(f.workspaceRoot, { overrides: { 'evolution.autoEvolveEnabled': true } }, f.ctx);
  const other = workspaceHash(f.root);
  f.add(11, other);
  recordWorkspaceMeta(other, { ...f.ctx, workspaceRoot: f.workspaceRoot });
  assert.equal((await f.tick()).workspaceHash, f.ws, '忽略哈希与目录不一致的项目');
  assert.equal((await f.tick()).reason, 'busy');
  f.finish(f.runs[0]);
  assert.equal((await f.tick()).reason, 'daily_limit');
  recordWorkspaceMeta(other, { ...f.ctx, workspaceRoot: f.root });
  assert.equal((await f.tick()).workspaceHash, other);
  f.finish(f.runs[1]);
  f.ctx.now += DAY - 1;
  f.quota();
  assert.equal((await f.tick()).reason, 'daily_limit');
  f.ctx.now++;
  assert.equal((await f.tick()).reason, 'started');
  assert.equal(f.calls(), 3);
});

test('全局按周或达阈值提炼项目外线索；完成后无新增主题时不启动', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.add(1, '', 'user_feedback');
  const first = await f.tick();
  assert.equal(first.kind, 'global');
  assert.equal(first.reason, 'started');
  f.finish(f.runs[0]);
  f.ctx.now += DAY;
  f.quota();
  assert.equal((await f.tick()).reason, 'insufficient_evidence');
  f.add(9, '', 'user_feedback');
  assert.equal((await f.tick()).reason, 'insufficient_evidence');
  f.add(1, f.ws, 'user_feedback');
  const next = await f.tick();
  assert.equal(next.kind, 'global');
  f.finish(f.runs[1]);
  f.ctx.now += WEEK;
  f.quota();
  f.add(1, '', 'memory_intent');
  assert.equal((await f.tick()).reason, 'started');
  assert.equal(f.runs[2].kind, 'global');
});

test('准备失败的项目不能永久阻塞其他合格项目或周检，重新轮到它时仍可重试', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.recorded();
  f.add(12);
  const other = workspaceHash(f.root);
  recordWorkspaceMeta(other, { ...f.ctx, workspaceRoot: f.root });
  f.add(11, other);
  f.add(1, '', 'user_feedback');
  const failed = () => f.tick(null, { launch: () => ({ ok: false }) });
  assert.equal((await failed()).workspaceHash, f.ws);
  assert.equal((await failed()).workspaceHash, other);
  assert.equal((await failed()).kind, 'global');
  assert.equal((await f.tick()).workspaceHash, f.ws);
});

test('复审无证据不启动，新增状态证据立即触发，未变化的证据每周再审', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  const { id } = upsertProjectMemory({
    title: '复审样例', guidance: '执行打包前检查输出', workspaceHash: f.ws, tier: 'T1'
  }, f.ctx);
  assert.equal((await f.tick()).reason, 'insufficient_evidence');
  const signal = () => recordMemoryEvents([{
    memoryId: id, workspaceHash: f.ws, ts: f.ctx.now, conversationId: 'case-' + f.ctx.now,
    eventType: 'failed', detail: { command: 'npm run build', reportedExitCode: 1 }
  }], f.ctx);
  f.ctx.now++;
  assert.equal(signal().inserted, 1);
  const first = await f.tick();
  assert.equal(first.reason, 'started');
  assert.equal(first.kind, 'review');
  f.finish(f.runs[0]);
  f.ctx.now += DAY;
  f.quota();
  assert.equal((await f.tick()).reason, 'insufficient_evidence');
  signal();
  assert.equal((await f.tick()).reason, 'started');
  f.finish(f.runs[1]);
  f.ctx.now += WEEK;
  f.quota();
  assert.equal((await f.tick()).kind, 'review');
  assert.equal(f.calls(), 3);
});

test('复审快照读出至取得写锁之间的并发归档令本次启动失效', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  const { id } = upsertProjectMemory({
    title: '复核归档', guidance: '需要复核', workspaceHash: f.ws, tier: 'T1'
  }, f.ctx);
  f.ctx.now++;
  recordMemoryEvents([{
    memoryId: id, workspaceHash: f.ws, ts: f.ctx.now, conversationId: 'case-review',
    eventType: 'failed', detail: { command: 'npm run build', reportedExitCode: 1 }
  }], f.ctx);
  let checks = 0;
  const result = await f.tick(null, { reviewMemories: opts => {
    const review = reviewMemories(opts);
    if (++checks === 2) f.dbAction(db => db.prepare("UPDATE project_memories SET status='archived' WHERE id=?").run(id));
    return review;
  } });
  assert.equal(checks, 2);
  assert.equal(result.reason, 'evidence_changed');
  assert.equal(result.launched, false);
});

test('启动未复验或绑定不实不报成功；临门通过后传输失败及重启仍保留当天额度', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.recorded();
  f.add(10);
  const fake = { ok: true, runId: 1, conversationId: 'unconfirmed' };
  assert.equal((await f.tick(null, { launch: () => fake })).reason, 'launch_failed');
  let granted;
  const result = await f.tick(null, { launch: request => {
    const run = f.prepare(request);
    granted = request.recheck(run);
    throw new Error('连接中断');
  } });
  assert.equal(granted.ok, true);
  assert.equal(result.ok, false);
  assert.equal(result.launched, false);
  assert.equal(getEvolutionReport({ ...f.ctx, runId: result.runId }).report.status, 'failed');
  assert.equal((await f.tick()).reason, 'daily_limit');
  f.ctx.now += DAY;
  f.quota();
  assert.equal((await f.tick()).reason, 'started');
});

test('准备和提交超时均显式关单，手动回合也不遗留永久运行中状态', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.recorded();
  f.add(10);
  const args = { kind: 'semantic', workspaceRoot: f.workspaceRoot };
  const pending = f.prepare(args);
  const linked = f.prepare(args);
  assert.ok(attachEvolutionRun({ ...f.ctx, runId: linked.runId, conversationId: 'manual' }).ok);
  f.ctx.now += 15 * 60_000;
  f.quota();
  assert.equal((await f.tick()).reason, 'busy');
  const get = run => getEvolutionReport({ ...f.ctx, runId: run.runId }).report;
  assert.equal(get(pending).summary.reason, 'preparation_timeout');
  assert.equal(get(linked).status, 'running');
  f.ctx.now += DAY;
  f.quota();
  assert.equal((await f.tick()).reason, 'started');
  assert.equal(get(linked).summary.reason, 'report_timeout');
});

test('CLI 独占锁阻止调度，异步准备期间另一实例不能重复启动', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.recorded();
  f.add(10);
  const lock = acquireExclusiveLock(f.ctx);
  try { assert.equal((await f.tick()).reason, 'exclusive_lock'); } finally { releaseExclusiveLock(lock); }
  let second;
  const first = await f.tick(async () => { second = await f.tick(); });
  assert.equal(second.reason, 'busy');
  assert.equal(first.reason, 'started');
  assert.equal(f.calls(), 1);
});

test('独立进程共用短租约，临门事务刚提交后进程退出，恢复时仍不重复发起', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.recorded();
  f.add(10);
  let blocked;
  await f.tick(null, { launch: () => {
    blocked = tickInOtherProcess(f.ctx);
    return { ok: false };
  } });
  assert.equal(blocked.reason, 'busy');
  tickInOtherProcess(f.ctx, true);
  assert.equal((await f.tick()).reason, 'busy');
  f.ctx.now += 16 * 60_000;
  f.quota();
  assert.equal(tickInOtherProcess(f.ctx).reason, 'daily_limit');
  const previous = listEvolutionReports(f.ctx).reports;
  assert.equal(previous.length, 1);
  assert.equal(previous[0].status, 'failed');
  assert.equal(previous[0].summary.reason, 'preparation_timeout');
  f.ctx.now += DAY;
  f.quota();
  assert.equal((await f.tick()).reason, 'started');
});

test('周校准联动自动发起与实际证据许可，关闭自动模式不影响每周校准', async t => {
  const f = fixture(t);
  f.host();
  f.quota();
  f.recorded();
  for (let i = 0; i < 3; i++) {
    const { id } = createInboxProposal({ targetKind: 'memory_update', title: '修订 ' + i }, f.ctx);
    assert.equal(decideInboxProposal(id, 'rejected', f.ctx).updated, 1);
  }
  const toggle = autoEvolveEnabled =>
    saveSettings({ modules: { quotaGuard: { evolution: { autoEvolveEnabled } } } }, f.ctx);
  toggle(false);
  assert.equal((await f.tick()).reason, 'disabled');
  assert.equal(getEvolutionDashboard(f.ctx).policy.projectSignals, 11);
  toggle(true);
  f.add(10);
  assert.equal((await f.tick()).reason, 'insufficient_evidence');
  f.add(1);
  assert.equal((await f.tick()).reason, 'started');
  assert.equal(f.runs[0].topics[0].snapshot.policy.minEvidenceSessions, 3);
  assert.equal(f.runs[0].topics[0].snapshot.basis, 'sufficient');
});

test('看板不建库，按作用域列出健康状态与待审批的档位提案', t => {
  const f = fixture(t);
  const dbPath = getHomeEvolutionDbPath(f.dataDir);
  assert.ok(getEvolutionDashboard(f.ctx).ok);
  assert.equal(existsSync(dbPath), false);
  const add = (health, workspaceHash) => upsertProjectMemory({
    title: health, guidance: '运行验证', tier: 'T1', workspaceHash, health
  }, f.ctx).id;
  const id = add('not_holding', f.ws);
  add('under_delivered', workspaceHash(f.root));
  const proposal = createInboxProposal({
    workspaceHash: f.ws, title: '调整等级', targetKind: 'tier_change', draftPayload: { memoryId: id, toTier: 'T2' }
  }, f.ctx);
  const dashboard = getEvolutionDashboard(f.ctx);
  assert.equal(dashboard.healthCounts.not_holding, 1);
  assert.equal(dashboard.healthCounts.under_delivered, 1);
  assert.equal(dashboard.notHolding[0].id, id);
  assert.equal(dashboard.underDelivered.length, 1);
  assert.equal(dashboard.candidates[0].proposalId, proposal.id);
  assert.equal(getEvolutionDashboard({ ...f.ctx, workspaceHash: f.ws }).underDelivered.length, 0);
});

test('同一条记忆同时守不住且漏送，看板的两份问题清单都可查', t => {
  const f = fixture(t);
  const { id } = upsertProjectMemory({
    title: '多种状态', guidance: '检查输出', workspaceHash: f.ws, health: 'not_holding'
  }, f.ctx);
  f.ctx.now++;
  const rows = ['missed', 'failed'].flatMap(eventType => [1, 2].map(i => ({
    memoryId: id, workspaceHash: f.ws, eventType, conversationId: eventType + i, ts: f.ctx.now
  })));
  assert.equal(recordMemoryEvents(rows, f.ctx).inserted, 4);
  const result = getEvolutionDashboard(f.ctx);
  assert.deepEqual(result.notHolding.map(m => m.id), [id]);
  assert.deepEqual(result.underDelivered.map(m => m.id), [id]);
  assert.equal(result.healthCounts.not_holding + result.healthCounts.under_delivered, 1, '主状态分布只计一次');
});
