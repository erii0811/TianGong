/**
 * §9 演进看板。仅投影能复核的健康状态和当前待审批的升降档，不把模型的建议当作已生效变更。
 */
import { DatabaseSync } from 'node:sqlite';
import { MEMORY_HEALTH_STATES, MEMORY_TIERS } from './evolution-contract.mjs';
import { getHomeEvolutionDbPath } from './evolution-db-location.mjs';
import { evolutionPolicyHistoryInTx, normalizeEvolutionPolicy } from './evolution-policy.mjs';
import { schedulerSettings } from './evolution-scheduler-gates.mjs';
import { readHealthIssuesInTx } from './memory-health.mjs';
import { redactCredentialText, redactSensitiveText } from './privacy-redact.mjs';
import { checkDatabasePaths } from './secret-scan.mjs';
import { getPluginDataDir } from './settings.mjs';

const STATUS = 'evolution_schedule_status';
const messages = {
  pending: '尚未执行自动提炼检查',
  protocol_unavailable: '会话未加载提炼规则，已停止。请核对专用项目后手动发起。',
  disabled: '自动提炼已关闭',
  settings_unknown: '无法核实设置，已暂停',
  idle_unknown: '无法确认宿主空闲，已暂停',
  host_busy: '仍有活跃会话，等待空闲',
  quota_unknown: '无法核实最新的五小时和周配额，已暂停',
  low_quota: '剩余配额低于或达到保护线，已暂停',
  busy: '已有提炼或复审回合进行中',
  exclusive_lock: '演进库正在维护，稍后再试',
  inbox_full: '收件箱已满，请先审批待办',
  daily_limit: '本轮候选已达每日自动提炼上限',
  insufficient_evidence: '暂无达到自动提炼条件的线索或复审证据',
  workspace_unavailable: '无法核实候选工作区，或项目已关闭自动提炼',
  calibration_failed: '无法核实当周策略，已暂停',
  launch_unavailable: '提炼会话接口不可用',
  evidence_changed: '本轮证据或策略已变化，等待重新扫描',
  reservation_expired: '启动资格已失效，等待重新检查',
  launch_failed: '未确认自动提炼会话已创建并绑定，查看提炼报告了解详情',
  invalid_clock: '检查时间异常，已暂停',
  schedule_failed: '本次调度检查未完成',
  started: '已启动自动会话，等待提炼报告'
};
const validHash = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const titleOf = row => redactSensitiveText(redactCredentialText(row.title)).slice(0, 160);

function statusView(state = {}) {
  const reason = Object.hasOwn(messages, state.reason) ? state.reason : 'schedule_failed';
  return {
    reason, message: messages[reason], ts: positive(state.ts),
    kind: ['semantic', 'global', 'review'].includes(state.kind) ? state.kind : '',
    workspaceHash: validHash(state.workspaceHash) ? state.workspaceHash : '',
    runId: positive(state.runId), nextEligibleMs: positive(state.nextEligibleMs)
  };
}

export function recordScheduleStatus(db, state) {
  const value = statusView(state);
  db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)').run(STATUS, JSON.stringify(value));
}

function candidates(db, workspaceHash) {
  const results = [];
  for (const row of db.prepare(
    "SELECT id,title,target_kind,workspace_hash,draft_payload_json FROM evolution_inbox WHERE status='pending' " +
    "AND target_kind IN ('tier_change','rule_patch','stale_cleanup') AND (? IS NULL OR workspace_hash=?) ORDER BY id DESC"
  ).iterate(workspaceHash, workspaceHash)) {
    let draft;
    try { draft = JSON.parse(row.draft_payload_json); } catch { continue; }
    const id = positive(draft?.memoryId || draft?.memoryIds?.[0]);
    if (!id) continue;
    const memory = db.prepare("SELECT tier,workspace_hash FROM project_memories WHERE id=? AND status='active'").get(id);
    if (!memory || memory.workspace_hash !== row.workspace_hash || !MEMORY_TIERS.includes(memory.tier)) continue;
    const toTier = row.target_kind === 'rule_patch' ? 'T4' :
      row.target_kind === 'stale_cleanup' ? (draft.action === 'downgrade' ? 'T0' : '') : draft.toTier;
    if (!MEMORY_TIERS.includes(toTier) || toTier === memory.tier || (draft.fromTier && draft.fromTier !== memory.tier)) continue;
    results.push({
      proposalId: row.id, memoryId: id, title: titleOf(row), targetKind: row.target_kind,
      fromTier: memory.tier, toTier, workspaceHash: validHash(row.workspace_hash) ? row.workspace_hash : ''
    });
  }
  return results;
}

// 独立只读连接。即便库尚未建立或迁移，也不能因为打开看板触发建库、升级或迁移。
export function getEvolutionDashboard({ dataDir = getPluginDataDir(), workspaceHash = null, now = Date.now() } = {}) {
  let db;
  try {
    if (workspaceHash !== null && workspaceHash !== '' && !validHash(workspaceHash)) return { ok: false, reason: 'invalid_workspace' };
    let schedule = statusView({ reason: 'pending' });
    const healthCounts = Object.fromEntries(MEMORY_HEALTH_STATES.map(key => [key, 0]));
    const result = {
      ok: true, healthCounts, notHolding: [], underDelivered: [], candidates: [],
      calibrations: [], policy: normalizeEvolutionPolicy()
    };
    const path = getHomeEvolutionDbPath(dataDir);
    if (checkDatabasePaths(path, { optional: true })) {
      db = new DatabaseSync(path, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500; BEGIN');
      result.calibrations = evolutionPolicyHistoryInTx(db);
      result.policy = result.calibrations[0]?.after || result.policy;
      const saved = db.prepare('SELECT value FROM schema_meta WHERE key=?').get(STATUS);
      if (saved) schedule = statusView(JSON.parse(saved.value));
      const issues = readHealthIssuesInTx(db, { now, policy: result.policy, workspaceHash });
      for (const row of db.prepare(
        "SELECT id,title,tier,workspace_hash,health,status FROM project_memories WHERE status IN ('active','archived') " +
        "AND source_type='native' AND (? IS NULL OR workspace_hash=?) ORDER BY updated_ms DESC,id DESC"
      ).iterate(workspaceHash, workspaceHash)) {
        const health = row.status === 'archived' ? 'archived' : row.health;
        if (!Object.hasOwn(healthCounts, health)) continue;
        healthCounts[health]++;
        const conditions = new Set([health, ...issues.get(row.id) || []]);
        if (!conditions.has('not_holding') && !conditions.has('under_delivered')) continue;
        const item = {
          id: row.id, title: titleOf(row), tier: MEMORY_TIERS.includes(row.tier) ? row.tier : '',
          workspaceHash: validHash(row.workspace_hash) ? row.workspace_hash : '', health
        };
        if (conditions.has('not_holding')) result.notHolding.push(item);
        if (conditions.has('under_delivered')) result.underDelivered.push(item);
      }
      result.candidates = candidates(db, workspaceHash);
    }
    let enabled = false;
    try {
      const settings = schedulerSettings(dataDir);
      enabled = settings.enabled && settings.auto;
      if (!enabled) schedule = statusView({ reason: 'disabled' });
      else if (['disabled', 'settings_unknown'].includes(schedule.reason)) schedule = statusView({ reason: 'pending' });
    } catch {
      schedule = statusView({ reason: 'settings_unknown' });
    }
    return { ...result, schedule: { ...schedule, enabled } };
  } catch {
    return { ok: false, reason: 'dashboard_unavailable' };
  } finally {
    db?.close();
  }
}
