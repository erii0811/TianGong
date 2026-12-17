/** 看板只展示调度器和证据账本的实际记录，周校准是全局记录。 */
import { createButton, createEl, formatDate, formatDateTime, HEALTH_LABELS, TIER_LABELS } from './evolution-common';
import type { ActivityDeps } from './evolution-activity';

interface Feedback {
  approved: number; rejected: number; undone: number;
  discarded: number; overturned: number; overturnRate: number;
}
interface Adjustment {
  ts: number; sinceMs: number;
  feedback: Feedback; healthFeedback: Feedback;
  extractionReason: string; healthReason: string;
  before: Record<string, number>; after: Record<string, number>;
}
interface DashboardMemory { id: number; title: string; tier: string; workspaceHash: string }
interface Dashboard {
  healthCounts: Record<string, number>;
  notHolding: DashboardMemory[];
  underDelivered: DashboardMemory[];
  candidates: Array<{
    memoryId: number; proposalId: number; title: string; workspaceHash: string;
    fromTier: string; toTier: string;
  }>;
  policy: Record<string, number>;
  calibrations: Adjustment[];
  schedule: {
    enabled: boolean; reason: string; message: string; ts: number; kind: string;
    workspaceHash: string; runId: number; nextEligibleMs: number;
  };
}

const policyLabels: Record<string, string> = {
  projectSignals: '项目线索数', globalSignals: '全局线索数', minEvidenceSessions: '最低证据会话数',
  missedSessions: '漏送会话数', reminderCount: '误送判定所需提醒次数'
};

function policyView(after: Dashboard['policy'], before?: Dashboard['policy']) {
  const list = createEl('dl', 'evo-policy-values');
  for (const [key, title] of Object.entries(policyLabels)) {
    const changed = before && before[key] !== after[key];
    list.append(createEl('dt', '', title), createEl('dd', changed ? 'evo-policy-delta' : '',
      changed ? `${before[key]} → ${after[key]}` : String(after[key] ?? '—')));
  }
  return list;
}

function feedbackText(f: Feedback) {
  return `批准 ${f.approved} · 驳回 ${f.rejected} · 撤销 ${f.undone}`;
}

export function renderDashboard(data: Dashboard, deps: ActivityDeps, scope: string, kindLabel: (k: string) => string) {
  const view = createEl('div', 'evo-cards-list evo-activity');
  const section = (title: string) => {
    const wrap = createEl('section', 'card evo-item-card');
    wrap.appendChild(createEl('h3', 'evo-item-title', title));
    view.appendChild(wrap);
    return wrap;
  };

  const s = data.schedule;
  const schedule = section('自动提炼与复审 · 全局调度');
  const line = createEl('div', 'evo-activity-links');
  const tone = s.reason === 'started' ? 'is-ok' : s.reason === 'disabled' || s.reason === 'pending' ? 'is-muted' : 'is-warn';
  const status = createEl('span', 'status-pill ' + tone, s.reason === 'settings_unknown' ? '设置未知' : s.enabled ? '已开启' : '已关闭');
  status.setAttribute('data-evo-schedule', s.reason);
  line.append(status, createEl('strong', '', s.message));
  if (s.runId) {
    const report = createButton(`查看报告 #${s.runId}`);
    report.addEventListener('click', () => deps.openReport(s.runId));
    line.appendChild(report);
  }
  if (deps.settings) {
    const settings = createButton('自动提炼设置', 'btn btn-sm btn-ghost', 'btn-evo-auto-settings');
    settings.addEventListener('click', deps.settings);
    line.appendChild(settings);
  }
  schedule.append(line, createEl('p', 'hint', [
    s.ts && '上次检查 ' + formatDateTime(s.ts), s.kind && kindLabel(s.kind),
    s.workspaceHash && deps.workspaceName(s.workspaceHash),
    s.nextEligibleMs && '最早可再次启动 ' + formatDateTime(s.nextEligibleMs)
  ].filter(Boolean).join(' · ')), createEl('p', 'hint', '仅在宿主空闲且配额充足时自动启动。每个项目每天最多一次，按周或证据触发全局提炼与记忆复审。'));

  const total = Object.values(data.healthCounts).reduce((sum, n) => sum + n, 0);
  const health = section(`记忆健康 · ${scope} · ${total} 条天工记忆`);
  const distribution = createEl('div', 'evo-health-counts');
  for (const [key, count] of Object.entries(data.healthCounts)) {
    const state = HEALTH_LABELS[key];
    const metric = createEl('div', 'evo-health-metric');
    metric.setAttribute('data-evo-health', key);
    metric.append(createEl('span', 'status-pill ' + (state?.tone || 'is-muted'), state?.label || key),
      createEl('strong', 'evo-tabular', String(count)));
    distribution.appendChild(metric);
  }
  health.appendChild(distribution);
  if (!total) health.appendChild(createEl('p', 'hint', '暂无可统计的天工记忆。'));

  for (const [key, items] of [['not_holding', data.notHolding], ['under_delivered', data.underDelivered]] as const) {
    const title = HEALTH_LABELS[key].label;
    const wrap = section(`${title} · ${items.length}`);
    if (!items.length) wrap.appendChild(createEl('p', 'hint', `当前范围没有“${title}”的记忆。`));
    for (const m of items) {
      const row = createEl('div', 'evo-activity-row');
      const link = createButton(`#${m.id} ${m.title}`, 'btn-link');
      link.setAttribute('data-evo-memory', String(m.id));
      link.addEventListener('click', () => deps.openMemory(m.id));
      row.append(link, createEl('span', 'hint', `${deps.workspaceName(m.workspaceHash)} · ${TIER_LABELS[m.tier] || m.tier}`));
      wrap.appendChild(row);
    }
  }

  const candidates = section(`待审升降档 · ${data.candidates.length}`);
  if (!data.candidates.length) candidates.appendChild(createEl('p', 'hint', '当前范围没有待审批的升降档候选。'));
  for (const c of data.candidates) {
    const row = createEl('div', 'evo-activity-row');
    const memory = createButton(`记忆 #${c.memoryId} · ${c.title}`, 'btn-link');
    memory.addEventListener('click', () => deps.openMemory(c.memoryId));
    const proposal = createButton(`核对提案 #${c.proposalId}`);
    proposal.setAttribute('data-evo-proposal', String(c.proposalId));
    proposal.addEventListener('click', () => deps.openProposal(c.proposalId));
    row.append(memory, createEl('span', 'hint', `${deps.workspaceName(c.workspaceHash)} · ${c.fromTier} → ${c.toTier}`), proposal);
    candidates.appendChild(row);
  }

  const policy = section('每周策略校准 · 全局');
  policy.append(createEl('p', 'hint', '当前阈值根据审批、撤销和改判记录在限定范围内调整。'), policyView(data.policy));
  if (!data.calibrations.length) policy.appendChild(createEl('p', 'hint', '暂无周校准记录，当前使用初始阈值。'));
  for (const entry of data.calibrations) {
    const details = createEl('details', 'evo-evidence-details');
    const f = entry.feedback;
    const rate = f.discarded ? `（${(f.overturnRate * 100).toFixed(1)}%）` : '';
    details.append(
      createEl('summary', 'evo-evidence-summary', `${formatDate(entry.sinceMs)} 至 ${formatDate(entry.ts)} · ${entry.extractionReason}`),
      createEl('p', '', `提炼 · ${entry.extractionReason}`),
      createEl('p', 'hint', `${feedbackText(f)} · 剔除 ${f.discarded} · 改判 ${f.overturned}${rate}`),
      createEl('p', '', `记忆健康 · ${entry.healthReason}`),
      createEl('p', 'hint', feedbackText(entry.healthFeedback)), policyView(entry.after, entry.before)
    );
    policy.appendChild(details);
  }
  return view;
}
