/**
 * §8.4 每周校准。仅调普通提案证据数、自动启动线索数和软送达门槛。
 * 不从草案或模型读取设置，不改权限、配额、守卫校准、失守判据与两段 30 天。
 * schema_meta 每周一条，只存计数、决策和数值，不存记忆、命令、会话或项目路径。
 */
import { openEvolutionDb, withEvolutionWriteTransaction } from './evolution-store.mjs';

const WEEK = 7 * 86_400_000;
const PREFIX = 'evolution_policy_v1:';
const LIMITS = {
  projectSignals: [10, 5, 30],
  globalSignals: [10, 5, 30],
  minEvidenceSessions: [2, 1, 4],
  missedSessions: [2, 2, 4],
  reminderCount: [5, 5, 10]
};

export function normalizeEvolutionPolicy(value) {
  const policy = {};
  for (const [key, [initial, min, max]] of Object.entries(LIMITS)) {
    const n = value?.[key];
    policy[key] = Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : initial;
  }
  return policy;
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const reasons = {
  insufficient: '反馈不足，沿用原门槛',
  balanced: '反馈分散，沿用原门槛',
  stricter: '驳回和撤销占比高，提高证据门槛',
  lighter: '批准占比高，适当降低证据门槛',
  overturned: '剔除后改判比例高，适当降低普通提案门槛'
};

function feedback(values) {
  const { approved, rejected, undone, discarded, overturned } = values;
  return {
    approved: count(approved), rejected: count(rejected), undone: count(undone),
    discarded: count(discarded), overturned: count(overturned),
    overturnRate: count(discarded) ? count(overturned) / discarded : 0
  };
}

export function evolutionPolicyHistoryInTx(db, limit = 52) {
  if (!db) return [];
  const records = db.prepare('SELECT key,value FROM schema_meta WHERE key GLOB ? ORDER BY key DESC LIMIT ?')
    .all(PREFIX + '*', limit);
  return records.map(({ key, value }) => {
    const entry = JSON.parse(value);
    const { ts, sinceMs, extraction, health } = entry;
    if (!count(ts) || key !== PREFIX + String(ts).padStart(16, '0') || !count(sinceMs) ||
        !Object.hasOwn(reasons, extraction) || !Object.hasOwn(reasons, health)) {
      throw new Error('周校准记录损坏');
    }
    return {
      ts, sinceMs, feedback: feedback(entry.feedback), healthFeedback: feedback(entry.healthFeedback),
      extraction, health, extractionReason: reasons[extraction], healthReason: reasons[health],
      before: normalizeEvolutionPolicy(entry.before), after: normalizeEvolutionPolicy(entry.after)
    };
  });
}

export function readEvolutionPolicyInTx(db) {
  return evolutionPolicyHistoryInTx(db, 1)[0]?.after || normalizeEvolutionPolicy();
}

export function readEvolutionPolicy({ dataDir } = {}) {
  let db;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    return readEvolutionPolicyInTx(db);
  } catch {
    return normalizeEvolutionPolicy();
  } finally {
    db?.close();
  }
}

function signals(db, since, now) {
  // 只计本窗口内用户实际作出的决定，不能用模型自报采纳代替批准。
  const inbox = db.prepare(
    "SELECT status,target_kind,COUNT(*) AS n FROM evolution_inbox WHERE status IN ('approved','rejected') " +
    'AND decided_ms > ? AND decided_ms <= ? GROUP BY status,target_kind'
  ).all(since, now);
  const all = { approved: 0, rejected: 0, undone: 0 };
  const health = { ...all };
  for (const row of inbox) {
    all[row.status] += row.n;
    if (['memory_update', 'tier_change', 'stale_cleanup'].includes(row.target_kind)) health[row.status] += row.n;
  }
  // 合并、拆分等一次复审审批会对应多条修订，整组撤销只是一笔用户反馈。
  const undos = db.prepare(
    "SELECT action,COUNT(DISTINCT CASE WHEN action='review' AND json_valid(evidence_json) " +
    "THEN COALESCE('proposal:'||json_extract(evidence_json,'$.proposalId'),id) ELSE id END) AS n " +
    'FROM memory_revisions WHERE rolled_back_ms > ? AND rolled_back_ms <= ? GROUP BY action'
  ).all(since, now);
  for (const row of undos) {
    all.undone += row.n;
    if (['health_adjust', 'tier_change', 'review'].includes(row.action)) health.undone += row.n;
  }
  const exists = name => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (exists('setting_calibrations')) {
    all.undone += db.prepare('SELECT COUNT(*) AS n FROM setting_calibrations WHERE undone_ms > ? AND undone_ms <= ?')
      .get(since, now).n;
  }
  if (exists('rule_patch_events')) {
    // 关联记忆的规则回滚已记入 memory_revisions，此处补无记忆的回滚及取消排队。
    all.undone += db.prepare(
      "SELECT COUNT(DISTINCT e.proposal_id) AS n FROM rule_patch_events e JOIN rule_patch_jobs j ON j.proposal_id=e.proposal_id " +
      "WHERE e.ts > ? AND e.ts <= ? AND (e.status='cancelled' OR (e.status='undone' AND COALESCE(j.revision_id,0)=0))"
    ).get(since, now).n;
  }
  // 分母是本周剔除及本周才改判的往周剔除的并集。避免漏掉跨周改判或将同一次改判反复计入。
  Object.assign(all, db.prepare(
    'SELECT COUNT(*) AS discarded, COUNT(CASE WHEN d.overturned_ms > ? AND d.overturned_ms <= ? THEN 1 END) AS overturned ' +
    "FROM evolve_decisions d JOIN evolve_runs r ON r.id=d.run_id WHERE r.status='completed' AND r.kind<>'reconsider' " +
    "AND d.verdict='discarded' AND d.created_ms <= ? AND (d.created_ms > ? OR (d.overturned_ms > ? AND d.overturned_ms <= ?))"
  ).get(since, now, now, since, since, now));
  return { feedback: feedback(all), healthFeedback: feedback(health) };
}

function decide({ approved, rejected, undone, overturnRate, discarded }) {
  const total = approved + rejected + undone;
  if (total >= 3 && (rejected + undone) * 2 >= total) return 'stricter';
  if (discarded >= 3 && overturnRate >= 0.25) return 'overturned';
  if (total < 3) return 'insufficient';
  return approved * 5 >= total * 4 ? 'lighter' : 'balanced';
}

function calibrate(db, now) {
  const last = evolutionPolicyHistoryInTx(db, 1)[0];
  const before = last?.after || normalizeEvolutionPolicy();
  if (last && now < last.ts + WEEK) {
    return { ok: true, skipped: true, reason: 'weekly_limit', policy: before };
  }
  const sinceMs = last?.ts || Math.max(1, now - WEEK);
  const counts = signals(db, sinceMs, now);
  const extraction = decide(counts.feedback);
  const health = decide(counts.healthFeedback);
  const step = reason => reason === 'stricter' ? 1 : ['lighter', 'overturned'].includes(reason) ? -1 : 0;
  const after = normalizeEvolutionPolicy({
    projectSignals: before.projectSignals + step(extraction),
    globalSignals: before.globalSignals + step(extraction),
    minEvidenceSessions: before.minEvidenceSessions + step(extraction),
    missedSessions: before.missedSessions + step(health),
    reminderCount: before.reminderCount + step(health)
  });
  const entry = { ts: now, sinceMs, ...counts, extraction, health, before, after };
  db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)')
    .run(PREFIX + String(now).padStart(16, '0'), JSON.stringify(entry));
  return { ok: true, skipped: false, policy: after, entry };
}

export function calibrateEvolutionPolicy({ dataDir, now = Date.now() } = {}) {
  if (!count(now)) return { ok: false, reason: 'invalid_clock' };
  try {
    const tx = withEvolutionWriteTransaction(db => calibrate(db, now), { dataDir, now });
    return tx.skipped ? { ok: false, reason: tx.reason } : tx.value;
  } catch {
    return { ok: false, reason: 'calibration_failed' };
  }
}
