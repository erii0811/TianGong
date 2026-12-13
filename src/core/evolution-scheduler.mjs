/**
 * §7.5、§8.4 由 Sidecar 维护循环调用。短租约串行化准备过程，事务内再次核实并占用每日额度。
 * 不在事务中等待网络；临门核验之后即便网络超时，也无法证明宿主没有创建会话，保留当日额度。
 */
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { getAntigravityRoot } from './antigravity-db.mjs';
import { getEvolveRunsRoot, readEvolveProjectId } from './evolve-workspace.mjs';
import { assertManagedFile } from './tiangong-home.mjs';
import { checkDatabasePaths } from './secret-scan.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { openEvolutionDb, rankWorkspacesByEvolvePending, withEvolutionWriteTransaction } from './evolution-store.mjs';
import { entryTsMs, readTranscriptEntries, scanGlobalEvolution, scanWorkspaceEvolution } from './evolution-scan.mjs';
import { failEvolutionRun } from './evolution-reports.mjs';
import { calibrateEvolutionPolicy, readEvolutionPolicyInTx } from './evolution-policy.mjs';
import { automaticGate, schedulerSettings, schedulerWorkspace } from './evolution-scheduler-gates.mjs';
import { automaticScope } from './evolution-scheduler-scope.mjs';
import { recordScheduleStatus } from './evolution-scheduler-dashboard.mjs';
import { getPluginDataDir } from './settings.mjs';

export { getEvolutionDashboard } from './evolution-scheduler-dashboard.mjs';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const PREPARATION = 15 * 60_000;
const MODEL = 'gemini-4-neon-xhigh';
const LEASE = 'evolution_schedule_lease';
const CURSOR = 'evolution_schedule_cursor';
const DAILY = 'evolution_schedule_daily:';
const valid = n => Number.isSafeInteger(n) && n > 0;
const denied = reason => ({ ok: false, reason });
const meta = (db, key) => db.prepare('SELECT value FROM schema_meta WHERE key=?').get(key)?.value;
const store = (db, key, value) => db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)').run(key, value);
const keyOf = target => DAILY + target.kind + ':' + (target.workspaceHash || '');

function read(ctx, fn) {
  const db = openEvolutionDb({ dataDir: ctx.dataDir, readOnly: true });
  try {
    db.exec('BEGIN');
    return fn(db);
  } finally {
    db?.close();
  }
}

function write(ctx, fn) {
  const tx = withEvolutionWriteTransaction(fn, ctx);
  return tx.skipped ? denied(tx.reason) : tx.value;
}

// 宿主可在未载入工作区协议时立即停下。只认专用项目本轮的明确终止回复，
// 不能因暂时空闲、等待工具或未能读到结果就断言失败，也不能重发已计费的调用。
function stoppedForMissingProtocol(ctx, row) {
  let host;
  try {
    if (!isSafeConversationId(row.conversation_id)) return false;
    const project = readEvolveProjectId(ctx);
    const name = JSON.parse(row.summary_json)?.directory?.name;
    if (!project.ok || !project.projectId || !/^[a-z0-9_-]{1,120}$/i.test(name || '')) return false;
    const runs = getEvolveRunsRoot(ctx);
    if (assertManagedFile(runs, join(runs, name, 'proposals.json'))) return false;
    const root = getAntigravityRoot(ctx.appDataDir);
    const file = join(root, 'conversation_summaries.db');
    checkDatabasePaths(file);
    host = new DatabaseSync(file, { readOnly: true });
    const idle = host.prepare(`SELECT 1 FROM conversation_summaries WHERE conversation_id=? AND project_id=?
      AND status='CASCADE_RUN_STATUS_IDLE' AND killed=0 AND not_fully_idle=0`).get(row.conversation_id, project.projectId);
    if (!idle) return false;
    const path = join(root, 'brain', row.conversation_id, '.system_generated', 'logs', 'transcript_full.jsonl');
    const entries = readTranscriptEntries(root, path);
    const last = entries.at(-1);
    const ts = entryTsMs(last);
    const text = String(last?.content || '');
    const matchesRun = s => Number(/\brunId\s*=\s*([0-9]+)\b/i.exec(s)?.[1]) === row.id;
    return last?.type === 'PLANNER_RESPONSE' && !last.tool_calls?.length && !last.toolCalls?.length &&
      ts >= row.started_ms && ts <= ctx.now - 60_000 &&
      matchesRun(entries.find(e => e?.type === 'USER_INPUT')?.content) && matchesRun(text) &&
      /^(?:\s|[*_#>`]|【|】)*已停止执行/.test(text) && text.includes('未加载') &&
      text.includes('tiangong-evolve.md') && /未.{0,5}写入.{0,8}proposals\.json/.test(text) &&
      /未.{0,4}执行.{0,8}import-proposals/.test(text);
  } catch { return false; }
  finally { host?.close(); }
}

function expireRuns(ctx) {
  const expired = read(ctx, db => db.prepare(
    "SELECT id,conversation_id,started_ms,summary_json FROM evolve_runs WHERE status='running' AND model=? " +
    "AND started_ms <= CASE WHEN conversation_id='' THEN ? ELSE ? END ORDER BY id"
  ).all(MODEL, ctx.now - PREPARATION, ctx.now - 60_000));
  let stopped = false;
  for (const row of expired) {
    const missing = row.conversation_id && stoppedForMissingProtocol(ctx, row);
    if (!missing && row.conversation_id && row.started_ms > ctx.now - DAY) continue;
    const result = failEvolutionRun({
      dataDir: ctx.dataDir, now: ctx.now, runId: row.id,
      reason: missing ? 'protocol_unavailable' : row.conversation_id ? 'report_timeout' : 'preparation_timeout'
    });
    if (missing && result.ok) stopped = true;
  }
  return stopped;
}

function availability(db, settings, except = 0) {
  if (db.prepare("SELECT 1 FROM evolve_runs WHERE status='running' AND id<>? LIMIT 1").get(except)) return 'busy';
  if (db.prepare("SELECT COUNT(*) AS n FROM evolution_inbox WHERE status='pending'").get().n >= settings.inboxSoftCap) {
    return 'inbox_full';
  }
  return '';
}

function nextEligible(db, target) {
  const value = meta(db, keyOf(target));
  if (value !== undefined && !valid(Number(value))) throw new Error('无法确认上次自动启动时间');
  const run = db.prepare(
    "SELECT MAX(started_ms) AS ts FROM evolve_runs WHERE kind=? AND workspace_hash=? AND conversation_id<>'' " +
    "AND json_extract(summary_json,'$.automatic')=1"
  ).get(target.kind, target.workspaceHash || '');
  const last = Math.max(Number(value || 0), run.ts || 0);
  return last ? last + DAY : 0;
}

function claim(ctx, settings) {
  return write(ctx, db => {
    const lease = JSON.parse(meta(db, LEASE) || 'null');
    if (lease && ctx.now < lease.until) return denied('busy');
    const reason = availability(db, settings);
    if (reason) return denied(reason);
    const token = randomUUID();
    store(db, LEASE, JSON.stringify({ token, until: ctx.now + PREPARATION }));
    return { ok: true, token, afterId: db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM evolve_runs').get().n };
  });
}

// 只比较会改变复审任务的内容，不能因为上次运行时间或模型文案变化而每天重复发起。
function reviewKey(topic) {
  const { memoryIds, eventIds, topicKey, snapshot = {} } = topic;
  const { contentMs, operations, conditions, events, expansion, guardingIds, promotion } = snapshot;
  return createHash('sha256').update(JSON.stringify([
    topicKey, memoryIds, eventIds, contentMs, operations, conditions, events, expansion, guardingIds, promotion
  ])).digest('hex');
}

function reviewDue(ctx, topics) {
  const reviewed = read(ctx, db => {
    const recent = new Set();
    for (const row of db.prepare(
      "SELECT d.evidence_json FROM evolve_decisions d JOIN evolve_runs r ON r.id=d.run_id WHERE r.kind='review' " +
      "AND r.status='completed' AND r.finished_ms>? ORDER BY r.id DESC"
    ).iterate(ctx.now - WEEK)) recent.add(reviewKey(JSON.parse(row.evidence_json).topic));
    return recent;
  });
  return topics.some(topic => !reviewed.has(reviewKey(topic)));
}

function weeklyGlobal(ctx) {
  return read(ctx, db => !db.prepare(
    "SELECT 1 FROM evolve_runs WHERE status='completed' AND kind='global' AND finished_ms>? LIMIT 1"
  ).get(ctx.now - WEEK));
}

function evidenceFor(ctx, target) {
  const { kind } = target;
  const scope = automaticScope(ctx.dataDir);
  const options = { dataDir: ctx.dataDir, now: ctx.now, scope, automatic: true };
  if (kind === 'review') {
    if (!ctx.reviewMemories) return null;
    const reviewed = ctx.reviewMemories({ ...options, policy: ctx.policy });
    if (!reviewed?.ok || !reviewed.topics.length || !reviewDue(ctx, reviewed.topics)) return null;
    return { scope, review: new Set(reviewed.topics.map(reviewKey)) };
  }
  const params = { ...options, appDataDir: ctx.appDataDir, sinceDays: 7, issueTicket: false };
  const scan = kind === 'global' ? scanGlobalEvolution(params) :
    scanWorkspaceEvolution({ ...params, workspaceRoot: target.workspaceRoot });
  const threshold = kind === 'semantic' ? ctx.policy.projectSignals : weeklyGlobal(ctx) ? 1 : ctx.policy.globalSignals;
  if (scan.workspaceHash !== (target.workspaceHash || '') || scan.totals.presentedSignals < threshold) return null;
  return { scope, threshold, signals: new Map(scan.clusters.map(c => [c.key, new Set(c.signalIds)])) };
}

function choose(ctx) {
  let blocked, unavailable = false;
  const candidates = [{ kind: 'review' }];
  for (const { workspaceHash, evolvePending } of rankWorkspacesByEvolvePending(ctx)) {
    if (evolvePending < ctx.policy.projectSignals) break;
    if (/^[a-f0-9]{16}$/.test(workspaceHash)) candidates.push({ kind: 'semantic', workspaceHash });
  }
  candidates.push({ kind: 'global' });
  // 一次只准备一个回合。上次导出失败、目录不可写等情况也要轮转，避免压住其余项目和周检。
  const cursor = read(ctx, db => {
    for (const target of candidates) target.nextEligibleMs = nextEligible(db, target);
    return meta(db, CURSOR);
  });
  const start = candidates.findIndex(t => keyOf(t) === cursor) + 1;
  for (const target of [...candidates.slice(start), ...candidates.slice(0, start)]) {
    const { nextEligibleMs } = target;
    if (nextEligibleMs > ctx.now) {
      if (!blocked || blocked.nextEligibleMs > nextEligibleMs) blocked = { ...target, nextEligibleMs, reason: 'daily_limit' };
      continue;
    }
    if (target.kind === 'semantic') {
      const project = schedulerWorkspace(target.workspaceHash, ctx.dataDir);
      if (!project) {
        unavailable = true;
        continue;
      }
      Object.assign(target, project);
    }
    if (evidenceFor(ctx, target)) return target;
  }
  return blocked || { reason: unavailable ? 'workspace_unavailable' : 'insufficient_evidence' };
}

function eligibleGrants(grants, evidence) {
  if (!grants?.length || !evidence) return false;
  if (evidence.review) return grants.every(({ topic }) => evidence.review.has(reviewKey(topic)));
  const ids = new Set();
  for (const { topic } of grants) {
    const cluster = evidence.signals.get(topic.topicKey);
    for (const id of topic.signalIds) {
      if (!cluster?.has(id)) return false;
      ids.add(id);
    }
  }
  return ids.size >= evidence.threshold;
}

function recheck(ctx, target, lease, runId, checkScope) {
  if (!valid(runId) || runId <= lease.afterId) return denied('reservation_expired');
  if (!valid(ctx.now)) return denied('invalid_clock');
  if (target.kind === 'semantic' &&
      schedulerWorkspace(target.workspaceHash, ctx.dataDir)?.workspaceRoot !== target.workspaceRoot) {
    return denied('workspace_unavailable');
  }
  // 扫描可能较慢，不持有写锁。用同一只读连接的 data_version 检查这段时间是否有其它
  // 事务改动账本、主题或记忆。若有改动，即使编号仍完全相同也必须重新准备。
  const watcher = openEvolutionDb({ dataDir: ctx.dataDir, readOnly: true });
  try {
    const version = () => watcher.prepare('PRAGMA data_version').get().data_version;
    const before = version();
    const evidence = evidenceFor(ctx, target);
    if (!evidence) return denied('evidence_changed');
    return commitGate(ctx, target, lease, runId, evidence, () =>
      before === version() && evidence.scope.check() && (!checkScope || checkScope()));
  } finally {
    watcher?.close();
  }
}

function commitGate(ctx, target, lease, runId, evidence, unchanged) {
  return write(ctx, db => {
    const held = JSON.parse(meta(db, LEASE) || 'null');
    const now = ctx.clock();
    if (!valid(now) || now < ctx.now) return denied('invalid_clock');
    if (held?.token !== lease.token || held.until <= now) return denied('reservation_expired');
    const run = db.prepare(
      "SELECT summary_json FROM evolve_runs WHERE id=? AND kind=? AND model=? AND workspace_hash=? AND status='running' " +
      "AND conversation_id='' AND started_ms<=?"
    ).get(runId, target.kind, MODEL, target.workspaceHash || '', now);
    const summary = run && JSON.parse(run.summary_json);
    if (summary?.automatic !== true || !eligibleGrants(summary.grants, evidence) ||
        !isDeepStrictEqual(readEvolutionPolicyInTx(db), ctx.policy)) return denied('evidence_changed');
    if (nextEligible(db, target) > now) return denied('daily_limit');
    let settings;
    try { settings = schedulerSettings(ctx.dataDir); }
    catch { return denied('settings_unknown'); }
    const reason = availability(db, settings, runId) || automaticGate(ctx, settings, now);
    if (reason) return denied(reason);
    if (!unchanged()) return denied('evidence_changed');
    store(db, keyOf(target), String(now));
    return { ok: true, nextEligibleMs: now + DAY };
  });
}

async function launchSelected(ctx, target, lease) {
  const { kind, workspaceRoot, workspaceName } = target;
  let gate, runId, result;
  const check = args => {
    if (gate) return denied('reservation_expired');
    runId = args?.runId;
    try {
      gate = recheck({ ...ctx, now: ctx.clock() }, target, lease, runId, args?.checkScope);
    } catch {
      gate = denied('schedule_failed');
    }
    return gate;
  };
  try {
    result = await ctx.launch({
      kind, workspaceRoot, workspaceName, now: ctx.now, automatic: true, policy: { ...ctx.policy },
      recheck: check, sinceDays: 7
    });
  } catch { /* 无法证明已绑定时绝不报告启动成功。 */ }
  const state = { runId, nextEligibleMs: gate?.nextEligibleMs };
  if (gate?.ok && result?.ok && result.runId === runId && result.conversationId &&
      read(ctx, db => db.prepare(
        "SELECT 1 FROM evolve_runs WHERE id=? AND conversation_id=? AND status IN ('running','completed')"
      ).get(runId, result.conversationId))) return { ...state, reason: 'started', launched: true };
  const reason = gate?.reason || 'launch_failed';
  // 引擎通常在 finally 处理。接线异常时也只关闭本次已核实取得启动资格的回合。
  if (gate?.ok) failEvolutionRun({ dataDir: ctx.dataDir, runId, now: ctx.clock(), reason });
  return { ...state, reason };
}

export async function runEvolutionSchedule({
  dataDir = getPluginDataDir(), appDataDir, quotaSamplesPath, launch, reviewMemories,
  now, clock = () => now ?? Date.now()
} = {}) {
  const ctx = { dataDir, appDataDir, quotaSamplesPath, launch, reviewMemories, clock };
  let lease, target, active = false;
  function finish(result) {
    const { kind, workspaceHash } = target || result;
    const { reason, runId, nextEligibleMs, launched = false } = result;
    const state = { reason, kind, workspaceHash, runId, nextEligibleMs, ts: ctx.now, launched, skipped: !launched };
    try {
      if (active && valid(ctx.now)) write(ctx, db => {
        if (lease?.ok) {
          if (JSON.parse(meta(db, LEASE) || 'null')?.token !== lease.token) return;
          if (target?.kind && !target.reason) store(db, CURSOR, keyOf(target));
          db.prepare('DELETE FROM schema_meta WHERE key=?').run(LEASE);
        }
        recordScheduleStatus(db, state);
      });
    } catch { /* 失败也保留临门事务的每日额度，短租约稍后自动过期。 */ }
    return { ...state, ok: !['schedule_failed', 'launch_failed', 'launch_unavailable', 'calibration_failed',
      'settings_unknown', 'invalid_clock'].includes(reason) };
  }
  try {
    ctx.now = clock();
    if (!valid(ctx.now)) return finish(denied('invalid_clock'));
    let settings;
    try { settings = schedulerSettings(dataDir); }
    catch { return finish(denied('settings_unknown')); }
    if (!settings.enabled) return finish(denied('disabled'));
    active = true;
    const calibrated = calibrateEvolutionPolicy(ctx);
    if (!calibrated.ok) return finish(calibrated);
    ctx.policy = calibrated.policy;
    if (expireRuns(ctx)) return finish(denied('protocol_unavailable'));
    const reason = automaticGate(ctx, settings, ctx.now);
    if (reason) return finish(denied(reason));
    if (typeof launch !== 'function') return finish(denied('launch_unavailable'));
    lease = claim(ctx, settings);
    if (!lease.ok) return finish(lease);
    target = choose(ctx);
    if (target.reason) return finish(target);
    return finish(await launchSelected(ctx, target, lease));
  } catch {
    return finish(denied('schedule_failed'));
  }
}
