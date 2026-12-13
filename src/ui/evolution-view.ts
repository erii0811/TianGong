/**
 * 天工（TianGong）「演进与记忆」控制台：收件箱、记忆台、技能库、迁移与导入、审查清单、画像与策略
 *
 * 设计基线：
 * - 零受限 DOM 注入 API，全量使用 createElement / createTextNode
 * - 遵循请求 seq 竞态丢弃、150ms 延迟加载态防闪烁、四态（Normal / Loading / Empty / Error）
 * - 原生 <dialog> 共享写入确认弹窗配跨 ShadowRoot 焦点采集与关闭安全归还
 * - 记忆台、技能库、迁移与导入、审查清单各自在独立模块实现，本文件负责顶栏、子页签、收件箱与画像策略
 */

import type {
  EffectivePolicySourceEntry,
  EvolutionInboxItem,
  EvolutionInboxStatus,
  EvolutionSummaryPayload,
  EvolutionTargetKind,
  InsightsHostCaller,
  PolicySourceLayer,
  ProjectProfileName,
  WorkspacePolicySnapshot
} from './insights-types';
import {
  MEMORY_TYPE_LABELS,
  createChoiceDialog,
  extractConversationIds,
  extractQuotes
} from './evolution-common';
import { mountMemoryConsole } from './memory-console-view';
import { createChangeReview, changeDescription, INDIVIDUAL_CHANGES } from './evolution-changes';
import { mountMigrationImport } from './migration-import-view';
import { mountReviewChecklist } from './review-checklist-view';
import { mountSkillLibrary } from './skill-library-view';

export type EvolutionSubtabId = 'inbox' | 'memories' | 'skills' | 'migration' | 'review' | 'policy';

export interface EvolutionWorkspaceOption {
  workspaceRoot: string;
  workspaceHash: string;
  name: string;
}

export interface EvolutionViewOptions {
  callHost: InsightsHostCaller;
  getRoot?: () => Document | ShadowRoot;
  onPendingCountChange?: (pendingCount: number) => void;
  onStatus?: (text: string, isError?: boolean) => void;
  onOpenSettingsSection?: (section: 'ui' | 'services' | 'agent' | 'about') => void;
  onNavigateConversation?: (conversationId: string) => void;
}

export interface EvolutionViewController {
  refresh: (opts?: { force?: boolean }) => Promise<void>;
  setActiveSubtab: (tab: EvolutionSubtabId) => void;
  setInitialSummary: (summary: EvolutionSummaryPayload | null | undefined) => void;
  notifyEvolutionUpdated: (payload?: unknown) => void;
  notifyPolicyUpdated: (payload?: unknown) => void;
  hasOpenDialog: () => boolean;
  unmount: () => void;
}

const TARGET_KIND_META: Record<EvolutionTargetKind, { label: string; tone: string; sharedPath?: string }> = {
  memory_private: { label: '项目私有记忆', tone: 'is-muted' },
  memory_shared: { label: '仓库共享记忆', tone: 'is-warn', sharedPath: '.tiangong/memory.json' },
  memory_stack: { label: '技术栈记忆', tone: 'is-info' },
  memory_global: { label: '全局记忆', tone: 'is-ok' },
  memory_update: { label: '记忆修订', tone: 'is-info' },
  tier_change: { label: '档位变更', tone: 'is-warn' },
  rule_patch: { label: '规则补丁', tone: 'is-warn' },
  hygiene_rule: { label: '仓库卫生规则', tone: 'is-warn', sharedPath: '.tiangong/hygiene.json' },
  checklist_item: { label: '审改检查项', tone: 'is-warn', sharedPath: '.tiangong/review-checklist.md' },
  skill_draft: { label: '技能草案', tone: 'is-info' },
  tiangong_calibration: { label: '天工参数校准', tone: 'is-info' },
  stale_cleanup: { label: '记忆维护', tone: 'is-muted' }
};

const MEMORY_TARGET_KINDS = new Set<EvolutionTargetKind>([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global'
]);

const REPO_SHARED_WRITE_KINDS = new Set<EvolutionTargetKind>([
  'hygiene_rule',
  'checklist_item',
  'memory_shared'
]);

const MEMORY_TARGET_SHORT_LABELS: Record<'memory_private' | 'memory_shared' | 'memory_stack' | 'memory_global', string> = {
  memory_private: '项目私有',
  memory_shared: '仓库共享',
  memory_stack: '技术栈',
  memory_global: '全局记忆'
};

const INBOX_STATUS_META: Record<EvolutionInboxStatus, { label: string; tone: string }> = {
  pending: { label: '待审批', tone: 'is-warn' },
  approved: { label: '已采纳', tone: 'is-ok' },
  rejected: { label: '已驳回', tone: 'is-muted' }
};

const DEFAULT_EVOLVE_SUGGEST_THRESHOLD = 20;

const POLICY_SOURCE_META: Record<PolicySourceLayer, { label: string; tone: string }> = {
  global: { label: '全局默认', tone: 'is-muted' },
  profile: { label: '项目画像', tone: 'is-info' },
  repo: { label: '仓库策略', tone: 'is-warn' },
  private: { label: '私有覆盖', tone: 'is-ok' }
};

const PROFILE_LABELS: Record<ProjectProfileName, string> = {
  heavy_engineering: '重工程模式（heavy_engineering）',
  light_mode: '轻量模式（light_mode）'
};

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function formatDateTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatPolicyValue(val: unknown): string {
  if (val === undefined) return '-';
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? '开启（true）' : '关闭（false）';
  if (typeof val === 'number' || typeof val === 'string') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function summarizeEvidence(evidence: Record<string, unknown> | undefined | null): string {
  if (!evidence || typeof evidence !== 'object') return '暂无附加证据摘要';
  const parts: string[] = [];
  if (typeof evidence.summary === 'string' && evidence.summary.trim()) {
    parts.push(evidence.summary.trim());
  }
  if (typeof evidence.reason === 'string' && evidence.reason.trim()) {
    parts.push(evidence.reason.trim());
  }
  if (typeof evidence.signalCount === 'number' && Number.isFinite(evidence.signalCount)) {
    parts.push(`关联摩擦信号 ${evidence.signalCount} 条`);
  } else if (Array.isArray(evidence.signalIds) && evidence.signalIds.length > 0) {
    parts.push(`关联摩擦信号 ${evidence.signalIds.length} 条`);
  }
  if (Array.isArray(evidence.files) && evidence.files.length > 0) {
    const sample = evidence.files.slice(0, 3).map((item) => String(item || '')).filter(Boolean);
    if (sample.length > 0) {
      parts.push(`涉及文件：${sample.join(', ')}${evidence.files.length > 3 ? ' 等' : ''}`);
    }
  }
  if (typeof evidence.workspaceName === 'string' && evidence.workspaceName.trim()) {
    parts.push(`工作区：${evidence.workspaceName.trim()}`);
  }
  if (parts.length > 0) return parts.join(' · ');
  const keys = Object.keys(evidence).filter((k) => evidence[k] !== undefined && evidence[k] !== null);
  if (keys.length === 0) return '暂无附加证据摘要';
  return keys
    .slice(0, 3)
    .map((k) => {
      const v = evidence[k];
      const text = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
        ? String(v)
        : (Array.isArray(v) ? `${v.length} 项` : '对象');
      return `${k}: ${text}`;
    })
    .join(' · ');
}

function extractPathTailName(rawPath: string | undefined | null): string {
  const clean = String(rawPath || '').trim().replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

function resolveProposalSharedPath(
  item: EvolutionInboxItem,
  effectiveKind?: EvolutionTargetKind
): string {
  const target = effectiveKind || item.targetKind;
  if (target === 'memory_shared') {
    return '.tiangong/memory.json';
  }
  const draft = item.draftPayload && typeof item.draftPayload === 'object' ? item.draftPayload : {};
  const candidates = [draft.relativePath, draft.targetPath, draft.sourceFile, draft.filePath];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return cand.trim();
    }
  }
  return TARGET_KIND_META[target]?.sharedPath || '.tiangong/';
}

function isLegacyCleanup(item: EvolutionInboxItem) {
  const draft = item.draftPayload || {};
  return item.targetKind === 'stale_cleanup' &&
    !(draft.reason === 'health_idle' && draft.action === 'downgrade' ||
      draft.reason === 'health_archive' && draft.action === 'archive');
}

function getApproveButtonMeta(kind: EvolutionTargetKind, draft?: EvolutionInboxItem['draftPayload']): {
  label: string;
  action: 'approve_private' | 'approve_shared';
} {
  switch (kind) {
    case 'memory_private':
      return { label: '采纳为项目私有', action: 'approve_private' };
    case 'memory_shared':
      return { label: '写入仓库共享', action: 'approve_shared' };
    case 'memory_stack':
      return { label: '采纳为技术栈记忆', action: 'approve_private' };
    case 'memory_global':
      return { label: '采纳为全局记忆', action: 'approve_private' };
    case 'hygiene_rule':
    case 'checklist_item':
      return { label: '写入仓库共享', action: 'approve_shared' };
    case 'skill_draft':
      return { label: '加入技能库', action: 'approve_private' };
    case 'tier_change':
      return { label: '核对档位与守卫', action: 'approve_private' };
    case 'rule_patch':
      return { label: '预览规则差异', action: 'approve_private' };
    case 'tiangong_calibration':
      return { label: '核对设置变更', action: 'approve_private' };
    case 'stale_cleanup':
      if (draft?.action === 'downgrade') return { label: '改为按需检索', action: 'approve_private' };
      return { label: '确认归档清理', action: 'approve_private' };
    default:
      return { label: '采纳提案', action: 'approve_private' };
  }
}

function buildRecommendationInfo(
  item: EvolutionInboxItem,
  projectName: string
): { summary: string; reason: string } {
  const draft = item.draftPayload && typeof item.draftPayload === 'object' ? item.draftPayload : {};
  const evidence = item.evidence && typeof item.evidence === 'object' ? item.evidence : {};
  const rawReason =
    (typeof draft.scopeReason === 'string' && draft.scopeReason.trim()) ||
    (typeof draft.scope_reason === 'string' && draft.scope_reason.trim()) ||
    (typeof evidence.scopeReason === 'string' && evidence.scopeReason.trim()) ||
    '';
  const projectLabel = projectName || '当前项目';
  const stackTag = typeof draft.stackTag === 'string' ? draft.stackTag.trim() : '';

  switch (item.targetKind) {
    case 'memory_global':
      return {
        summary: '全局记忆（仅存本机 · 跨全部项目按需召回 · 不改 Git）',
        reason: rawReason
      };
    case 'memory_stack':
      return {
        summary: `技术栈记忆（${stackTag || '需技术栈标签'} · 仅存本机 · 跨同技术栈项目生效 · 不改 Git）`,
        reason: rawReason
      };
    case 'memory_private':
      return {
        summary: `项目私有记忆（${projectLabel} · 仅存本机 · 仅当前项目生效 · 不改 Git）`,
        reason: rawReason
      };
    case 'memory_shared':
      return {
        summary: `仓库共享记忆（${projectLabel} / .tiangong/memory.json · 随 Git 团队共享）`,
        reason: rawReason
      };
    case 'hygiene_rule':
      return {
        summary: `仓库卫生规则（${projectLabel} / ${resolveProposalSharedPath(item, 'hygiene_rule')} · 写入仓库随 Git 共享）`,
        reason: rawReason
      };
    case 'checklist_item':
      return {
        summary: `审改检查项（${projectLabel} / ${resolveProposalSharedPath(item, 'checklist_item')} · 写入仓库随 Git 共享）`,
        reason: rawReason
      };
    case 'skill_draft':
      return {
        summary: '技能草案（批准后进天工技能库，并在没有热缓存时生成到已启用的宿主 · 不修改仓库文件）',
        reason: rawReason
      };
    case 'memory_update': {
      const action = draft.action === 'forget' ? '删除' : '修订';
      return {
        summary: `记忆${action}（#${String(draft.memoryId || '')} · 批准后按修订历史可撤销）`,
        reason: rawReason
      };
    }
    case 'rule_patch':
    case 'tier_change':
    case 'tiangong_calibration':
      return { summary: changeDescription(item), reason: rawReason };
    case 'stale_cleanup': {
      if (isLegacyCleanup(item)) return {
        summary: item.status === 'pending' ? '旧清理提案已失效。请驳回，天工会按当前使用情况重新评估。' : '旧版记忆清理记录',
        reason: rawReason
      };
      if (draft.action === 'downgrade') {
        return { summary: '改为按需检索。保留正文和编号，停止主动提醒。', reason: rawReason };
      }
      return { summary: '归档长期闲置的记忆。归档后仍可从修订记录恢复。', reason: rawReason };
    }
    default:
      return {
        summary: TARGET_KIND_META[item.targetKind]?.label || item.targetKind,
        reason: rawReason
      };
  }
}

function normalizeListResponse<T>(raw: unknown, keys: string[]): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as T[];
    }
  }
  return [];
}

function getDeepActiveElement(rootDoc: Document): HTMLElement | null {
  let active = rootDoc.activeElement as HTMLElement | null;
  let hops = 0;
  while (active && active.shadowRoot && active.shadowRoot.activeElement && hops < 8) {
    const next = active.shadowRoot.activeElement as HTMLElement | null;
    if (!next || next === active) break;
    active = next;
    hops += 1;
  }
  return active;
}

function isElementConnectedSafe(el: Element | null | undefined): el is HTMLElement {
  if (!el) return false;
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  return Boolean(typeof document !== 'undefined' && document.contains(el));
}

function isElementFocusableSafe(el: Element | null | undefined): el is HTMLElement {
  if (!el || !isElementConnectedSafe(el)) return false;
  if ((el as HTMLButtonElement).disabled || el.hasAttribute('disabled')) return false;
  let cur: any = el;
  let hops = 0;
  while (cur && hops < 64) {
    if (cur.nodeType === 1) {
      if (
        cur.hidden ||
        cur.inert === true ||
        (typeof cur.hasAttribute === 'function' && (cur.hasAttribute('hidden') || cur.hasAttribute('inert')))
      ) {
        return false;
      }
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) {
        return false;
      }
      const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (cur !== el && tag === 'FIELDSET' && (cur.disabled || cur.hasAttribute('disabled'))) {
        return false;
      }
    }
    if (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement)) break;
    cur = cur.parentNode || cur.host || null;
    hops += 1;
  }
  return true;
}

export function mountEvolutionView(
  container: HTMLElement,
  options: EvolutionViewOptions
): EvolutionViewController {
  container.textContent = '';

  let disposed = false;
  let activeSubtab: EvolutionSubtabId = 'inbox';
  let summaryData: EvolutionSummaryPayload | null = null;
  let summarySeq = 0;
  let quickTaskSeq = 0;
  let observedWorkspaces: EvolutionWorkspaceOption[] = [];
  let selectedWorkspaceRoot = '';

  // 收件箱状态（默认仅展示待审批，隐藏已采纳/已驳回）
  let inboxItems: EvolutionInboxItem[] = [];
  let inboxStatusFilter = 'pending';
  let inboxKindFilter = '';
  let inboxLoading = false;
  let inboxShowLoading = false;
  let inboxError = '';
  let inboxLoadedOnce = false;
  let inboxSeq = 0;
  let inboxLoadingTimer: number | null = null;
  const decidingIds = new Set<number>();
  const selectedProposalTargets = new Map<number, EvolutionTargetKind>();

  const decidingBatch = { active: false };
  const batchSelected = new Set<number>();

  // 画像与策略状态
  let policyData: WorkspacePolicySnapshot | null = null;
  let policyLoading = false;
  let policyShowLoading = false;
  let policyError = '';
  let policyLoadedOnce = false;
  let policySeq = 0;
  let policyLoadingTimer: number | null = null;
  let policyMutating = false;

  // 原生确认弹窗状态
  const dialogReturnFocusMap = new WeakMap<Element, HTMLElement>();

  // 根结构
  const root = createEl('div', 'evo-root');

  // 顶栏摘要与快捷操作
  const summaryBar = createEl('section', 'evo-summary-card card');
  summaryBar.setAttribute('aria-label', '演进与记忆总览');
  const summaryTop = createEl('div', 'evo-summary-top');
  const summaryStats = createEl('div', 'evo-summary-stats');
  const statPendingEl = createEl('span', 'inline-metric-chip evo-tabular', '待审提案 0');
  const statMemoriesEl = createEl('span', 'inline-metric-chip evo-tabular', '生效记忆 0');
  const statSignalsEl = createEl('span', 'inline-metric-chip evo-tabular', '摩擦信号 0');
  statSignalsEl.id = 'evo-stat-signals';
  const statMaintainerEl = createEl('span', 'inline-metric-chip', '维护器待命');
  summaryStats.append(statPendingEl, statMemoriesEl, statSignalsEl, statMaintainerEl);

  const quickActions = createEl('div', 'evo-quick-actions');
  const wsPickerWrap = createEl('div', 'evo-ws-picker');
  const wsLabel = createEl('label', 'evo-inline-label', '工作区');
  wsLabel.setAttribute('for', 'evo-workspace-select');
  const wsSelect = createEl('select', 'evo-select') as HTMLSelectElement;
  wsSelect.id = 'evo-workspace-select';
  const defaultWsOpt = document.createElement('option');
  defaultWsOpt.value = '';
  defaultWsOpt.textContent = '全部观察工作区';
  wsSelect.appendChild(defaultWsOpt);
  wsPickerWrap.append(wsLabel, wsSelect);

  const btnMineNow = createEl('button', 'btn btn-sm btn-accent', '立即挖掘') as HTMLButtonElement;
  btnMineNow.id = 'btn-evo-mine-now';
  btnMineNow.type = 'button';
  btnMineNow.title =
    '仅运行零消耗确定性规则（高频失败修复 >=3 次且跨 >=2 会话、门禁校准、休眠与失效记忆）；命令失败与反复编辑等原始线索可点击「语义提炼」一键运行 /evolve。';

  const btnSemanticEvolve = createEl('button', 'btn btn-sm evo-tabular', '语义提炼') as HTMLButtonElement;
  btnSemanticEvolve.id = 'btn-evo-semantic-evolve';
  btnSemanticEvolve.type = 'button';
  btnSemanticEvolve.title =
    '拉起隔离轻量（flash）会话运行 /evolve，将命令失败、反复编辑、门禁拦截等原始摩擦线索提炼为待审提案写入收件箱，严禁直接修改仓库源码。';

  const btnBridgeNow = createEl('button', 'btn btn-sm btn-ghost', '同步记忆') as HTMLButtonElement;
  btnBridgeNow.id = 'btn-evo-bridge-now';
  btnBridgeNow.type = 'button';

  const btnRefreshAll = createEl('button', 'btn btn-sm', '刷新') as HTMLButtonElement;
  btnRefreshAll.id = 'btn-evo-refresh';
  btnRefreshAll.type = 'button';

  quickActions.append(wsPickerWrap, btnMineNow, btnSemanticEvolve, btnBridgeNow, btnRefreshAll);
  summaryTop.append(summaryStats, quickActions);
  const taskFeedbackEl = createEl('p', 'evo-task-feedback hint') as HTMLParagraphElement;
  taskFeedbackEl.id = 'evo-task-feedback';
  taskFeedbackEl.setAttribute('role', 'status');
  taskFeedbackEl.setAttribute('aria-live', 'polite');
  taskFeedbackEl.setAttribute('hidden', '');
  summaryBar.append(summaryTop, taskFeedbackEl);

  // 子页签导航
  const subbar = createEl('div', 'view-subbar evo-subbar');
  const subtabGroup = createEl('div', 'subtab-group');
  subtabGroup.setAttribute('role', 'tablist');
  subtabGroup.setAttribute('aria-label', '演进与记忆子视图');

  const btnSubInbox = createEl('button', 'subtab-btn') as HTMLButtonElement;
  btnSubInbox.id = 'evo-subtab-inbox';
  btnSubInbox.type = 'button';
  btnSubInbox.setAttribute('role', 'tab');
  btnSubInbox.setAttribute('aria-selected', 'true');
  btnSubInbox.setAttribute('tabindex', '0');
  const inboxSubLabel = document.createTextNode('收件箱 ');
  const inboxSubBadge = createEl('span', 'tab-badge', '0');
  inboxSubBadge.id = 'evo-subtab-inbox-badge';
  btnSubInbox.append(inboxSubLabel, inboxSubBadge);

  const btnSubMemories = createEl('button', 'subtab-btn', '记忆台') as HTMLButtonElement;
  btnSubMemories.id = 'evo-subtab-memories';
  btnSubMemories.type = 'button';
  btnSubMemories.setAttribute('role', 'tab');
  btnSubMemories.setAttribute('aria-selected', 'false');
  btnSubMemories.setAttribute('tabindex', '-1');

  const makeSubtab = (id: string, label: string) => {
    const btn = createEl('button', 'subtab-btn', label) as HTMLButtonElement;
    btn.id = id;
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', 'false');
    btn.setAttribute('tabindex', '-1');
    return btn;
  };
  const btnSubSkills = makeSubtab('evo-subtab-skills', '技能库');
  const btnSubMigration = makeSubtab('evo-subtab-migration', '迁移与导入');
  const btnSubReview = makeSubtab('evo-subtab-review', '审查清单');
  const btnSubPolicy = makeSubtab('evo-subtab-policy', '画像与策略');

  subtabGroup.append(btnSubInbox, btnSubMemories, btnSubSkills, btnSubMigration, btnSubReview, btnSubPolicy);
  subbar.appendChild(subtabGroup);

  // 三个子视图面板
  const panelInbox = createEl('section', 'evo-subpanel') as HTMLElement;
  panelInbox.id = 'evo-panel-inbox';
  panelInbox.setAttribute('role', 'tabpanel');
  panelInbox.setAttribute('aria-labelledby', 'evo-subtab-inbox');

  const panelMemories = createEl('section', 'evo-subpanel') as HTMLElement;
  panelMemories.id = 'evo-panel-memories';
  panelMemories.setAttribute('role', 'tabpanel');
  panelMemories.setAttribute('aria-labelledby', 'evo-subtab-memories');
  panelMemories.setAttribute('hidden', '');

  const makePanel = (id: string, labelledBy: string) => {
    const el = createEl('section', 'evo-subpanel') as HTMLElement;
    el.id = id;
    el.setAttribute('role', 'tabpanel');
    el.setAttribute('aria-labelledby', labelledBy);
    el.setAttribute('hidden', '');
    return el;
  };
  const panelSkills = makePanel('evo-panel-skills', 'evo-subtab-skills');
  const panelMigration = makePanel('evo-panel-migration', 'evo-subtab-migration');
  const panelReview = makePanel('evo-panel-review', 'evo-subtab-review');
  const panelPolicy = makePanel('evo-panel-policy', 'evo-subtab-policy');

  // 原生确认弹窗（用于高风险仓库写入二次确认，含跨 Shadow DOM 焦点安全归还）
  const confirmDlg = createEl('dialog', 'confirm-dialog evo-confirm-dialog') as HTMLDialogElement;
  confirmDlg.id = 'evo-confirm-dialog';
  confirmDlg.setAttribute('aria-labelledby', 'evo-confirm-title');
  const confirmTitleEl = createEl('h2', '', '确认写入仓库共享文件');
  confirmTitleEl.id = 'evo-confirm-title';
  const confirmMsgEl = createEl('p', 'evo-confirm-msg');
  confirmMsgEl.id = 'evo-confirm-message';
  const confirmPathBox = createEl('div', 'evo-confirm-path-box');
  const confirmPathLabel = createEl('span', 'evo-confirm-path-label', '目标路径');
  const confirmPathCode = createEl('code', 'evo-confirm-path-code');
  confirmPathCode.id = 'evo-confirm-path';
  confirmPathBox.append(confirmPathLabel, confirmPathCode);
  const confirmActions = createEl('div', 'dialog-actions');
  const confirmCancelBtn = createEl('button', 'btn', '取消') as HTMLButtonElement;
  confirmCancelBtn.id = 'evo-confirm-cancel';
  confirmCancelBtn.type = 'button';
  const confirmOkBtn = createEl('button', 'btn btn-danger', '确认写入') as HTMLButtonElement;
  confirmOkBtn.id = 'evo-confirm-ok';
  confirmOkBtn.type = 'button';
  confirmActions.append(confirmCancelBtn, confirmOkBtn);
  confirmDlg.append(confirmTitleEl, confirmMsgEl, confirmPathBox, confirmActions);

  const choiceDialog = createChoiceDialog('evo-choice');
  const changeReview = createChangeReview({
    callHost: options.callHost,
    dialog: choiceDialog,
    confirmProject: confirmSharedWrite,
    disposed: () => disposed,
    feedback(text, isError) {
      setTaskFeedback(text, isError);
      options.onStatus?.(text, isError);
    },
    async refresh() {
      memoryConsole.markStale();
      policyLoadedOnce = false;
      await Promise.all([loadSummary(), loadInbox()]);
    }
  });
  root.append(summaryBar, subbar, panelInbox, panelMemories, panelSkills, panelMigration, panelReview, panelPolicy, confirmDlg, choiceDialog.element);
  container.appendChild(root);

  // ---------------- 弹窗焦点管理 ----------------
  function captureDialogFocus(dlg: HTMLDialogElement) {
    const active = getDeepActiveElement(document);
    if (active && !dlg.contains(active) && isElementConnectedSafe(active)) {
      dialogReturnFocusMap.set(dlg, active);
    } else {
      dialogReturnFocusMap.delete(dlg);
    }
  }

  function restoreDialogFocus(dlg: HTMLDialogElement) {
    const trigger = dialogReturnFocusMap.get(dlg) || null;
    dialogReturnFocusMap.delete(dlg);
    if (disposed || !trigger || dlg.open || !isElementFocusableSafe(trigger)) return;
    try {
      trigger.focus({ preventScroll: true });
    } catch {
      try {
        trigger.focus();
      } catch {
        // 忽略模拟环境焦点恢复异常
      }
    }
  }

  confirmDlg.addEventListener('close', () => {
    restoreDialogFocus(confirmDlg);
  });

  function confirmSharedWrite(title: string, message: string, relPath: string): Promise<boolean> {
    if (confirmDlg.open) {
      const existing = dialogReturnFocusMap.get(confirmDlg) || null;
      confirmDlg.close();
      if (existing) dialogReturnFocusMap.set(confirmDlg, existing);
    } else {
      captureDialogFocus(confirmDlg);
    }
    confirmTitleEl.textContent = title;
    confirmMsgEl.textContent = message;
    confirmPathCode.textContent = relPath;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (confirmDlg.open) confirmDlg.close();
        resolve(ok);
      };
      const onCancel = () => finish(false);
      const onOk = () => finish(true);
      const onClose = () => finish(false);
      const cleanup = () => {
        confirmCancelBtn.removeEventListener('click', onCancel);
        confirmOkBtn.removeEventListener('click', onOk);
        confirmDlg.removeEventListener('cancel', onClose);
        confirmDlg.removeEventListener('close', onClose);
      };
      confirmCancelBtn.addEventListener('click', onCancel);
      confirmOkBtn.addEventListener('click', onOk);
      confirmDlg.addEventListener('cancel', onClose);
      confirmDlg.addEventListener('close', onClose);
      confirmDlg.showModal();
    });
  }

  // ---------------- 工具函数 ----------------
  function getSelectedWorkspaceHash(): string {
    if (!selectedWorkspaceRoot) return '';
    const match = observedWorkspaces.find((w) => w.workspaceRoot === selectedWorkspaceRoot);
    return match?.workspaceHash || '';
  }

  function getSelectedWorkspaceEffectiveRoot(): string {
    if (selectedWorkspaceRoot) return selectedWorkspaceRoot;
    return observedWorkspaces[0]?.workspaceRoot || '';
  }

  function resolveWorkspaceDisplay(
    wsHash: string | undefined | null,
    explicitName?: string,
    explicitRoot?: string
  ): { name: string; root: string; hash: string; isFallback: boolean } | null {
    const cleanHash = typeof wsHash === 'string' ? wsHash.trim() : '';
    const cleanExplicitName = typeof explicitName === 'string' ? explicitName.trim() : '';
    const cleanExplicitRoot = typeof explicitRoot === 'string' ? explicitRoot.trim() : '';
    const matched = cleanHash
      ? observedWorkspaces.find((w) => w.workspaceHash === cleanHash) || null
      : null;
    const resolvedRoot = cleanExplicitRoot || matched?.workspaceRoot || '';
    const resolvedName =
      cleanExplicitName ||
      matched?.name?.trim() ||
      extractPathTailName(resolvedRoot);
    if (resolvedName) {
      return { name: resolvedName, root: resolvedRoot, hash: cleanHash, isFallback: false };
    }
    if (cleanHash) {
      return {
        name: `项目 #${cleanHash.slice(0, 8)}`,
        root: resolvedRoot,
        hash: cleanHash,
        isFallback: true
      };
    }
    return null;
  }

  function getDecidedInboxCount(): number {
    return (
      Number(summaryData?.inboxByStatus?.approved ?? 0) +
      Number(summaryData?.inboxByStatus?.rejected ?? 0)
    );
  }

  function buildSignalsTooltip(
    breakdown: EvolutionSummaryPayload['signalsBreakdown'] | undefined,
    signalsPending: number
  ): string {
    const guide =
      '「立即挖掘」仅消费高频重复修复、注入观测与门禁校准规则；命令失败、反复编辑、门禁拦截等原始线索需在会话运行 /evolve 语义提炼。';
    if (!breakdown || typeof breakdown !== 'object') {
      return signalsPending > 0 ? `未处理信号 ${signalsPending} 条。${guide}` : guide;
    }
    const byType = breakdown.byTypeUnprocessed;
    const labels: Array<[keyof NonNullable<EvolutionSummaryPayload['signalsBreakdown']>['byTypeUnprocessed'], string]> = [
      ['cmd_fail', '命令失败'],
      ['cmd_fail_then_fix', '失败后修复'],
      ['repeat_file_edit', '反复编辑'],
      ['gate_intercept', '门禁拦截'],
      ['inject', '注入观测'],
      ['inject_outcome', '注入结果'],
      ['escape_hatch', '逃生放行'],
      ['other', '其他']
    ];
    const parts: string[] = [];
    if (byType && typeof byType === 'object') {
      for (const [key, label] of labels) {
        const cnt = Number(byType[key] || 0);
        if (cnt > 0) parts.push(`${label} ${cnt}`);
      }
    }
    const detail = parts.length > 0 ? `未处理明细：${parts.join(' / ')}。` : '';
    return `${detail}${guide}`;
  }

  let activeQuickTaskKind: 'mining' | 'evolve' | 'bridge' | null = null;

  function shouldSuggestSemanticEvolve(): boolean {
    const pending = Number(summaryData?.inboxByStatus?.pending ?? 0);
    const evoPending = Number(summaryData?.signalsBreakdown?.evolvePending || 0);
    const thresholdRaw = Number(summaryData?.evolveSuggestThreshold);
    const threshold = Number.isFinite(thresholdRaw) && thresholdRaw > 0
      ? Math.trunc(thresholdRaw)
      : DEFAULT_EVOLVE_SUGGEST_THRESHOLD;
    return pending === 0 && evoPending >= threshold;
  }

  function buildInboxEmptyHint(): string {
    const detPending = Number(summaryData?.signalsBreakdown?.deterministicPending || 0);
    const evoPending = Number(summaryData?.signalsBreakdown?.evolvePending || 0);
    const topWs = !selectedWorkspaceRoot ? summaryData?.topEvolveWorkspace : null;
    const topHint = topWs && topWs.name
      ? `（当前优先工作区「${topWs.name}」${topWs.evolvePending} 条）`
      : '';
    if (detPending > 0 && evoPending > 0) {
      return `收件箱暂无待审提案。当前有 ${detPending} 条确定性规则候选（达到高频门槛后由「立即挖掘」生成）和 ${evoPending} 条原始摩擦线索${topHint}，可点击「语义提炼」一键拉起隔离轻量会话（flash）运行 /evolve 写入收件箱。`;
    }
    if (evoPending > 0) {
      return `收件箱暂无待审提案。当前有 ${evoPending} 条原始摩擦线索${topHint}（命令失败、反复编辑、门禁拦截等），不会由「立即挖掘」自动生成，可点击「语义提炼」一键拉起隔离轻量会话（flash）运行 /evolve 送入收件箱。`;
    }
    if (detPending > 0) {
      return `收件箱暂无待审提案。当前有 ${detPending} 条确定性规则候选，暂未跨过高频门槛（如同类修复需 >=3 次且跨 >=2 会话）；可稍后点击「立即挖掘」或点击「语义提炼」深度分析。`;
    }
    return '收件箱暂无演进提案。可点击上方「立即挖掘」执行确定性规则扫描，或点击「语义提炼」运行 /evolve 从高摩擦记录提炼提案。';
  }

  function syncQuickTaskButtons() {
    const busy = activeQuickTaskKind !== null;
    const evoPending = Number(summaryData?.signalsBreakdown?.evolvePending || 0);
    const suggest = shouldSuggestSemanticEvolve();
    btnSemanticEvolve.textContent = suggest ? `语义提炼 (${evoPending})` : '语义提炼';
    btnSemanticEvolve.classList.toggle('is-suggested', suggest);

    const pairs: Array<[HTMLButtonElement, 'mining' | 'evolve' | 'bridge']> = [
      [btnMineNow, 'mining'],
      [btnSemanticEvolve, 'evolve'],
      [btnBridgeNow, 'bridge']
    ];
    for (const [el, kind] of pairs) {
      el.disabled = busy;
      if (activeQuickTaskKind === kind) {
        el.setAttribute('aria-busy', 'true');
      } else {
        el.removeAttribute('aria-busy');
      }
    }

    const emptyEvolveBtn = panelInbox.querySelector('#btn-evo-empty-semantic-evolve') as HTMLButtonElement | null;
    if (emptyEvolveBtn) {
      emptyEvolveBtn.disabled = busy;
      if (activeQuickTaskKind === 'evolve') {
        emptyEvolveBtn.setAttribute('aria-busy', 'true');
      } else {
        emptyEvolveBtn.removeAttribute('aria-busy');
      }
      if (suggest) {
        emptyEvolveBtn.removeAttribute('hidden');
      } else {
        emptyEvolveBtn.setAttribute('hidden', '');
      }
    }
  }

  function updateSummaryDom() {
    const pending = Number(summaryData?.inboxByStatus?.pending ?? 0);
    const activeMem = Number(summaryData?.memoriesByStatus?.active ?? 0);
    const signalsTotal = Number(summaryData?.signalsTotal ?? 0);
    const signalsPending = Number(summaryData?.signalsUnprocessed ?? 0);
    const breakdown = summaryData?.signalsBreakdown;
    statPendingEl.textContent = `待审提案 ${pending}`;
    statPendingEl.classList.toggle('is-warn', pending > 0);
    inboxSubBadge.textContent = String(pending);
    inboxSubBadge.classList.toggle('has-items', pending > 0);
    statMemoriesEl.textContent = `生效记忆 ${activeMem}`;

    if (breakdown && typeof breakdown === 'object') {
      const detPending = Number(breakdown.deterministicPending || 0);
      const evoPending = Number(breakdown.evolvePending || 0);
      if (detPending > 0 && evoPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（规则候选 ${detPending} · 待 /evolve ${evoPending}）`;
      } else if (detPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（规则候选 ${detPending}）`;
      } else if (evoPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（待 /evolve ${evoPending}）`;
      } else if (signalsPending > 0) {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}（待处理 ${signalsPending}）`;
      } else {
        statSignalsEl.textContent = `摩擦信号 ${signalsTotal}`;
      }
    } else {
      statSignalsEl.textContent = signalsPending > 0
        ? `摩擦信号 ${signalsTotal}（待掘 ${signalsPending}）`
        : `摩擦信号 ${signalsTotal}`;
    }
    statSignalsEl.title = buildSignalsTooltip(breakdown, signalsPending);

    if (summaryData?.exclusiveLockActive) {
      statMaintainerEl.textContent = '挖掘器运行中';
      statMaintainerEl.className = 'inline-metric-chip is-warn';
    } else if (summaryData?.maintainerStatus?.lastError) {
      statMaintainerEl.textContent = '维护器异常';
      statMaintainerEl.className = 'inline-metric-chip is-warn';
      statMaintainerEl.title = summaryData.maintainerStatus.lastError;
    } else if (summaryData?.maintainerStatus?.lastMiningAt) {
      statMaintainerEl.textContent = `最近挖掘 ${formatDateTime(summaryData.maintainerStatus.lastMiningAt)}`;
      statMaintainerEl.className = 'inline-metric-chip is-positive';
    } else {
      statMaintainerEl.textContent = '维护器待命';
      statMaintainerEl.className = 'inline-metric-chip';
    }

    if (typeof options.onPendingCountChange === 'function') {
      const globalPending = Number(summaryData?.globalInboxPending ?? pending);
      options.onPendingCountChange(globalPending);
    }

    const nextWsList = Array.isArray(summaryData?.observedWorkspaces)
      ? summaryData.observedWorkspaces
      : [];
    observedWorkspaces = nextWsList.filter(
      (item): item is EvolutionWorkspaceOption => Boolean(item && typeof item.workspaceRoot === 'string' && item.workspaceRoot.trim())
    );
    const prevVal = selectedWorkspaceRoot;
    wsSelect.textContent = '';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = observedWorkspaces.length > 0 ? '全部观察工作区' : '默认工作区';
    wsSelect.appendChild(allOpt);
    for (const ws of observedWorkspaces) {
      const opt = document.createElement('option');
      opt.value = ws.workspaceRoot;
      opt.textContent = ws.name ? `${ws.name} (${ws.workspaceHash.slice(0, 6)})` : ws.workspaceRoot;
      opt.title = ws.workspaceRoot;
      wsSelect.appendChild(opt);
    }
    if (prevVal && observedWorkspaces.some((w) => w.workspaceRoot === prevVal)) {
      wsSelect.value = prevVal;
    } else {
      selectedWorkspaceRoot = '';
      wsSelect.value = '';
    }

    if (!inboxLoading && !inboxError && inboxItems.length === 0 && inboxStatusFilter === 'pending' && !inboxKindFilter) {
      const existingEmptyHint = panelInbox.querySelector('#evo-inbox-empty-hint');
      if (existingEmptyHint) {
        existingEmptyHint.textContent = buildInboxEmptyHint();
        const showDecidedBtn = panelInbox.querySelector('#btn-evo-show-decided-inbox') as HTMLButtonElement | null;
        if (showDecidedBtn) {
          const decidedCount = getDecidedInboxCount();
          if (decidedCount > 0) {
            showDecidedBtn.textContent = `查看已审批记录（${decidedCount}）`;
            showDecidedBtn.removeAttribute('hidden');
          } else {
            showDecidedBtn.setAttribute('hidden', '');
          }
        }
      } else {
        renderInbox();
      }
    }
    memoryConsole.updateEmptyHint();
    syncQuickTaskButtons();
  }

  function clearLoadingTimer(kind: 'inbox' | 'policy') {
    if (kind === 'inbox' && inboxLoadingTimer !== null) {
      window.clearTimeout(inboxLoadingTimer);
      inboxLoadingTimer = null;
    } else if (kind === 'policy' && policyLoadingTimer !== null) {
      window.clearTimeout(policyLoadingTimer);
      policyLoadingTimer = null;
    }
  }

  // ---------------- 收件箱渲染与请求 ----------------
  function renderInbox() {
    panelInbox.textContent = '';

    const hasFilters = Boolean(inboxStatusFilter !== 'pending' || inboxKindFilter);
    const visibleItems = inboxItems.filter((item) => {
      if (inboxStatusFilter && item.status !== inboxStatusFilter) return false;
      if (inboxKindFilter && item.targetKind !== inboxKindFilter) return false;
      return true;
    });

    const toolbar = createEl('search', 'evo-toolbar');
    toolbar.setAttribute('aria-label', '筛选演进提案收件箱');

    const filterGroup = createEl('div', 'filter-group');

    const statusItem = createEl('div', 'filter-item');
    const statusLabel = createEl('label', '', '状态');
    statusLabel.setAttribute('for', 'evo-inbox-status');
    const statusSel = createEl('select', 'evo-select') as HTMLSelectElement;
    statusSel.id = 'evo-inbox-status';
    for (const [v, lbl] of [
      ['pending', '待审批（默认）'],
      ['', '全部状态'],
      ['approved', '已采纳'],
      ['rejected', '已驳回']
    ]) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = lbl;
      statusSel.appendChild(opt);
    }
    statusSel.value = inboxStatusFilter;
    statusSel.addEventListener('change', () => {
      inboxStatusFilter = statusSel.value;
      void loadInbox();
    });
    statusItem.append(statusLabel, statusSel);

    const kindItem = createEl('div', 'filter-item');
    const kindLabel = createEl('label', '', '目标类型');
    kindLabel.setAttribute('for', 'evo-inbox-kind');
    const kindSel = createEl('select', 'evo-select') as HTMLSelectElement;
    kindSel.id = 'evo-inbox-kind';
    const allKindOpt = document.createElement('option');
    allKindOpt.value = '';
    allKindOpt.textContent = '全部类型';
    kindSel.appendChild(allKindOpt);
    for (const [k, meta] of Object.entries(TARGET_KIND_META)) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = meta.label;
      kindSel.appendChild(opt);
    }
    kindSel.value = inboxKindFilter;
    kindSel.addEventListener('change', () => {
      inboxKindFilter = kindSel.value;
      void loadInbox();
    });
    kindItem.append(kindLabel, kindSel);

    filterGroup.append(statusItem, kindItem);
    const metaRight = createEl('div', 'toolbar-right');
    metaRight.appendChild(createEl('span', 'events-summary evo-tabular', `当前展示 ${visibleItems.length} 条提案`));
    const pendingVisible = visibleItems.filter((i) => i.status === 'pending' && !INDIVIDUAL_CHANGES.has(i.targetKind));
    for (const id of [...batchSelected]) {
      if (!pendingVisible.some((i) => i.id === id)) batchSelected.delete(id);
    }
    if (pendingVisible.length > 1) {
      const selectedCount = batchSelected.size;
      const batchBox = createEl('div', 'evo-batch-bar');
      batchBox.setAttribute('aria-label', '批量审批');
      const selAll = createEl('input') as HTMLInputElement;
      selAll.type = 'checkbox';
      selAll.id = 'evo-batch-select-all';
      selAll.checked = selectedCount > 0 && selectedCount === pendingVisible.length;
      selAll.disabled = decidingBatch.active;
      const selAllLabel = createEl('label', 'evo-inline-label', '全选可批量项');
      selAllLabel.setAttribute('for', 'evo-batch-select-all');
      selAll.addEventListener('change', () => {
        batchSelected.clear();
        if (selAll.checked) pendingVisible.forEach((i) => batchSelected.add(i.id));
        renderInbox();
      });
      const countEl = createEl('span', 'events-summary evo-tabular', `已选 ${selectedCount} 条`);
      countEl.id = 'evo-batch-count';
      const btnBatchApprove = createEl('button', 'btn btn-sm btn-accent', '批量采纳') as HTMLButtonElement;
      btnBatchApprove.id = 'btn-evo-batch-approve';
      btnBatchApprove.type = 'button';
      btnBatchApprove.disabled = selectedCount === 0 || decidingBatch.active;
      btnBatchApprove.addEventListener('click', () => { void handleBatchDecision('approve'); });
      const btnBatchReject = createEl('button', 'btn btn-sm btn-danger', '批量驳回') as HTMLButtonElement;
      btnBatchReject.id = 'btn-evo-batch-reject';
      btnBatchReject.type = 'button';
      btnBatchReject.disabled = selectedCount === 0 || decidingBatch.active;
      btnBatchReject.addEventListener('click', () => { void handleBatchDecision('reject'); });
      batchBox.append(selAll, selAllLabel, countEl, btnBatchApprove, btnBatchReject);
      metaRight.appendChild(batchBox);
    }
    toolbar.append(filterGroup, metaRight);
    panelInbox.append(toolbar, changeReview.root);

    if (inboxShowLoading && !inboxLoadedOnce) {
      const box = createEl('div', 'evo-state-box');
      box.appendChild(createEl('p', 'hint', '正在加载演进提案收件箱…'));
      panelInbox.appendChild(box);
      return;
    }

    if (inboxError) {
      const errBox = createEl('div', 'evo-state-box is-error');
      errBox.appendChild(createEl('p', 'evo-error-text', `收件箱加载失败：${inboxError}`));
      const retryBtn = createEl('button', 'btn btn-sm', '重试') as HTMLButtonElement;
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => { void loadInbox(); });
      errBox.appendChild(retryBtn);
      panelInbox.appendChild(errBox);
      return;
    }

    if (visibleItems.length === 0) {
      const emptyBox = createEl('div', 'evo-state-box');
      const emptyHint = hasFilters ? '当前筛选条件下无匹配演进提案。' : buildInboxEmptyHint();
      const emptyHintEl = createEl('p', 'hint', emptyHint);
      emptyHintEl.id = 'evo-inbox-empty-hint';
      emptyBox.appendChild(emptyHintEl);
      if (hasFilters) {
        const resetBtn = createEl('button', 'btn btn-sm', '清除筛选') as HTMLButtonElement;
        resetBtn.id = 'btn-evo-reset-inbox-filter';
        resetBtn.type = 'button';
        resetBtn.addEventListener('click', () => {
          inboxStatusFilter = 'pending';
          inboxKindFilter = '';
          void loadInbox().then(() => {
            const firstSel = panelInbox.querySelector('#evo-inbox-status') as HTMLElement | null;
            if (firstSel && isElementFocusableSafe(firstSel)) firstSel.focus();
          });
        });
        emptyBox.appendChild(resetBtn);
      } else {
        const emptyActions = createEl('div', 'evo-empty-actions');
        const emptyEvolveBtn = createEl('button', 'btn btn-sm is-suggested', '一键语义提炼（/evolve）') as HTMLButtonElement;
        emptyEvolveBtn.id = 'btn-evo-empty-semantic-evolve';
        emptyEvolveBtn.type = 'button';
        emptyEvolveBtn.disabled = activeQuickTaskKind !== null;
        if (activeQuickTaskKind === 'evolve') {
          emptyEvolveBtn.setAttribute('aria-busy', 'true');
        }
        if (!shouldSuggestSemanticEvolve()) {
          emptyEvolveBtn.setAttribute('hidden', '');
        }
        emptyEvolveBtn.addEventListener('click', () => {
          void runQuickTask('evolve');
        });

        const decidedCount = getDecidedInboxCount();
        const showDecidedBtn = createEl(
          'button',
          'btn btn-sm btn-ghost',
          `查看已审批记录（${decidedCount}）`
        ) as HTMLButtonElement;
        showDecidedBtn.id = 'btn-evo-show-decided-inbox';
        showDecidedBtn.type = 'button';
        if (decidedCount <= 0) {
          showDecidedBtn.setAttribute('hidden', '');
        }
        showDecidedBtn.addEventListener('click', () => {
          inboxStatusFilter = '';
          void loadInbox();
        });

        emptyActions.append(emptyEvolveBtn, showDecidedBtn);
        emptyBox.appendChild(emptyActions);
      }
      panelInbox.appendChild(emptyBox);
      return;
    }

    const list = createEl('div', 'evo-cards-list');
    for (const item of visibleItems) {
      const card = createEl('article', 'card evo-item-card');
      card.setAttribute('data-proposal-id', String(item.id));
      const wsInfo = resolveWorkspaceDisplay(item.workspaceHash, item.workspaceName, item.workspaceRoot);

      const head = createEl('div', 'evo-item-head');
      const titleWrap = createEl('div', 'evo-item-title-wrap');
      if (pendingVisible.length > 1 && pendingVisible.includes(item)) {
        const pick = createEl('input', 'evo-batch-pick') as HTMLInputElement;
        pick.type = 'checkbox';
        pick.setAttribute('data-evo-select', String(item.id));
        pick.setAttribute('aria-label', `选中提案「${item.title || item.id}」`);
        pick.checked = batchSelected.has(item.id);
        pick.disabled = decidingBatch.active;
        pick.addEventListener('change', () => {
          if (pick.checked) batchSelected.add(item.id);
          else batchSelected.delete(item.id);
          renderInbox();
        });
        titleWrap.appendChild(pick);
      }
      titleWrap.appendChild(createEl('h3', 'evo-item-title', item.title || `提案 #${item.id}`));

      const badges = createEl('div', 'evo-badges');
      const kindMeta = TARGET_KIND_META[item.targetKind] || { label: item.targetKind, tone: 'is-muted' };
      badges.appendChild(createEl('span', `status-pill ${kindMeta.tone}`, kindMeta.label));

      if (wsInfo) {
        const wsBadge = createEl('span', 'inline-metric-chip evo-project-chip', `项目：${wsInfo.name}`);
        wsBadge.setAttribute('data-proposal-project', wsInfo.name);
        wsBadge.title = wsInfo.root
          ? `关联工作区：${wsInfo.root}`
          : `关联工作区哈希：${wsInfo.hash}`;
        badges.appendChild(wsBadge);
      }

      const stMeta = INBOX_STATUS_META[item.status] || { label: item.status, tone: 'is-muted' };
      badges.appendChild(createEl('span', `status-pill ${stMeta.tone}`, stMeta.label));

      if (typeof item.estimatedTokenTax === 'number' && Number.isFinite(item.estimatedTokenTax)) {
        badges.appendChild(createEl('span', 'inline-metric-chip evo-tabular', `上下文税 ~${item.estimatedTokenTax} tok`));
      }
      head.append(titleWrap, badges);
      card.appendChild(head);

      if (item.rationale) {
        card.appendChild(createEl('p', 'evo-item-rationale', item.rationale));
      }
      if (item.targetKind === 'memory_update') {
        card.appendChild(renderMemoryUpdateDiff(item));
      }

      const rec = buildRecommendationInfo(item, wsInfo?.name || '');
      const recLine = createEl('div', 'evo-recommend-line');
      recLine.setAttribute('data-proposal-recommendation', item.targetKind);
      recLine.appendChild(createEl('span', 'evo-recommend-label', '推荐落地：'));
      recLine.appendChild(createEl('span', 'evo-recommend-text', rec.summary));
      if (rec.reason) {
        recLine.appendChild(createEl('span', 'evo-recommend-reason', ` · 理由：${rec.reason}`));
      }
      card.appendChild(recLine);

      const evidenceBox = createEl('div', 'evo-evidence-line');
      evidenceBox.appendChild(createEl('span', 'evo-evidence-label', '依据摘要：'));
      evidenceBox.appendChild(createEl('span', 'evo-evidence-text', summarizeEvidence(item.evidence)));
      card.appendChild(evidenceBox);
      const evidenceDetails = renderEvidenceDetails(item);
      if (evidenceDetails) card.appendChild(evidenceDetails);

      const metaFoot = createEl('div', 'evo-item-foot');
      const timeMeta = createEl(
        'span',
        'hint evo-tabular',
        `创建于 ${formatDateTime(item.createdMs)}${item.decidedMs ? ` · 决策于 ${formatDateTime(item.decidedMs)}` : ''}`
      );
      metaFoot.appendChild(timeMeta);

      if (item.status === 'pending') {
        const actions = createEl('div', 'evo-item-actions');
        const busy = decidingIds.has(item.id);

        if (MEMORY_TARGET_KINDS.has(item.targetKind)) {
          const draft = item.draftPayload && typeof item.draftPayload === 'object' ? item.draftPayload : {};
          const draftStackTag = typeof draft.stackTag === 'string' ? draft.stackTag.trim() : '';
          const canTargetProjectPrivate = Boolean(wsInfo || selectedWorkspaceRoot);
          const canTargetProjectShared = Boolean(wsInfo?.root || selectedWorkspaceRoot);
          const projectDisplay = wsInfo?.name || extractPathTailName(selectedWorkspaceRoot) || '当前项目';
          const optionsList: Array<{ value: EvolutionTargetKind; label: string }> = [];

          if (canTargetProjectPrivate || item.targetKind === 'memory_private') {
            optionsList.push({
              value: 'memory_private',
              label: `${MEMORY_TARGET_SHORT_LABELS.memory_private}（${projectDisplay}）`
            });
          }
          if (canTargetProjectShared || item.targetKind === 'memory_shared') {
            optionsList.push({
              value: 'memory_shared',
              label: `${MEMORY_TARGET_SHORT_LABELS.memory_shared}（${projectDisplay}）`
            });
          }
          if (draftStackTag || item.targetKind === 'memory_stack') {
            optionsList.push({
              value: 'memory_stack',
              label: `${MEMORY_TARGET_SHORT_LABELS.memory_stack}（${draftStackTag || 'stack'}）`
            });
          }
          optionsList.push({
            value: 'memory_global',
            label: `${MEMORY_TARGET_SHORT_LABELS.memory_global}（跨项目）`
          });

          const savedChoice = selectedProposalTargets.get(item.id);
          let chosenKind: EvolutionTargetKind = savedChoice && optionsList.some((o) => o.value === savedChoice)
            ? savedChoice
            : item.targetKind;
          if (!optionsList.some((o) => o.value === chosenKind)) {
            chosenKind = optionsList[0].value;
          }

          const pickerWrap = createEl('div', 'evo-target-picker');
          const pickerLabel = createEl('label', 'evo-inline-label', '落地范围');
          const pickerId = `evo-proposal-target-${item.id}`;
          pickerLabel.setAttribute('for', pickerId);
          const targetSel = createEl('select', 'evo-select evo-target-select') as HTMLSelectElement;
          targetSel.id = pickerId;
          targetSel.setAttribute('data-evo-target-select', String(item.id));
          targetSel.disabled = busy;
          for (const optDef of optionsList) {
            const opt = document.createElement('option');
            opt.value = optDef.value;
            opt.textContent = optDef.value === item.targetKind ? `${optDef.label} · 推荐` : optDef.label;
            targetSel.appendChild(opt);
          }
          targetSel.value = chosenKind;
          pickerWrap.append(pickerLabel, targetSel);

          const initApproveMeta = getApproveButtonMeta(chosenKind);
          const btnApprove = createEl('button', 'btn btn-sm btn-accent', initApproveMeta.label) as HTMLButtonElement;
          btnApprove.type = 'button';
          btnApprove.setAttribute('data-evo-action', initApproveMeta.action);
          btnApprove.setAttribute('data-evo-target-kind', chosenKind);
          btnApprove.disabled = busy;
          if (busy) btnApprove.setAttribute('aria-busy', 'true');

          targetSel.addEventListener('change', () => {
            const nextKind = targetSel.value as EvolutionTargetKind;
            chosenKind = nextKind;
            selectedProposalTargets.set(item.id, nextKind);
            const nextMeta = getApproveButtonMeta(nextKind);
            btnApprove.textContent = nextMeta.label;
            btnApprove.setAttribute('data-evo-action', nextMeta.action);
            btnApprove.setAttribute('data-evo-target-kind', nextKind);
          });

          btnApprove.addEventListener('click', () => {
            const activeKind = (targetSel.value as EvolutionTargetKind) || chosenKind;
            const meta = getApproveButtonMeta(activeKind);
            void handleDecideProposal(item, meta.action, btnApprove, activeKind);
          });

          const btnReject = createEl('button', 'btn btn-sm btn-danger', '驳回') as HTMLButtonElement;
          btnReject.type = 'button';
          btnReject.setAttribute('data-evo-action', 'reject');
          btnReject.disabled = busy;
          if (busy) btnReject.setAttribute('aria-busy', 'true');
          btnReject.addEventListener('click', () => {
            void handleDecideProposal(item, 'reject', btnReject);
          });

          actions.append(pickerWrap, btnApprove, btnReject);
        } else {
          const approveMeta = getApproveButtonMeta(item.targetKind, item.draftPayload);
          const btnApprove = createEl('button', 'btn btn-sm btn-accent', approveMeta.label) as HTMLButtonElement;
          btnApprove.type = 'button';
          btnApprove.setAttribute('data-evo-action', approveMeta.action);
          btnApprove.setAttribute('data-evo-target-kind', item.targetKind);
          btnApprove.disabled = busy;
          if (busy) btnApprove.setAttribute('aria-busy', 'true');
          btnApprove.addEventListener('click', () => {
            void handleDecideProposal(item, approveMeta.action, btnApprove, item.targetKind);
          });

          const btnReject = createEl('button', 'btn btn-sm btn-danger', '驳回') as HTMLButtonElement;
          btnReject.type = 'button';
          btnReject.setAttribute('data-evo-action', 'reject');
          btnReject.disabled = busy;
          if (busy) btnReject.setAttribute('aria-busy', 'true');
          btnReject.addEventListener('click', () => {
            void handleDecideProposal(item, 'reject', btnReject);
          });

          if (!isLegacyCleanup(item)) actions.appendChild(btnApprove);
          actions.appendChild(btnReject);
        }

        metaFoot.appendChild(actions);
      }

      card.appendChild(metaFoot);
      list.appendChild(card);
    }

    panelInbox.appendChild(list);
  }

  const DIFF_FIELDS: Array<[string, string]> = [
    ['title', '标题'],
    ['memoryType', '类型'],
    ['description', '摘要'],
    ['body', '正文'],
    ['why', '为什么'],
    ['howToApply', '适用条件'],
    ['hosts', '宿主'],
    ['triggers', '触发器']
  ];

  function diffValueText(key: string, val: unknown): string {
    if (val === undefined || val === null) return '';
    if (key === 'memoryType') return `${MEMORY_TYPE_LABELS[String(val)] || String(val)}（${String(val)}）`;
    if (Array.isArray(val)) {
      return val.map((v) => (v && typeof v === 'object' && 'kind' in (v as Record<string, unknown>)
        ? `${String((v as Record<string, unknown>).kind)}:${String((v as Record<string, unknown>).value)}`
        : String(v))).join('、');
    }
    return String(val);
  }

  function renderMemoryUpdateDiff(item: EvolutionInboxItem): HTMLElement {
    const box = createEl('div', 'evo-diff');
    box.setAttribute('data-proposal-diff', String(item.id));
    const draft = item.draftPayload && typeof item.draftPayload === 'object' ? item.draftPayload : {};
    const before = item.memoryBefore || null;
    const isForget = draft.action === 'forget';
    if (!before) {
      box.appendChild(createEl('p', 'hint', `目标记忆 #${String(draft.memoryId || '')} 已不存在，批准会失败，可直接驳回。`));
      return box;
    }
    if (isForget) {
      box.appendChild(createEl('p', 'evo-diff-title', `删除记忆 #${before.id}「${before.title || ''}」`));
      const del = createEl('div', 'evo-diff-row');
      del.appendChild(createEl('span', 'evo-diff-label', '正文'));
      del.appendChild(createEl('del', 'evo-diff-before', before.body || ''));
      box.appendChild(del);
      return box;
    }
    const patch = draft.patch && typeof draft.patch === 'object' ? draft.patch as Record<string, unknown> : {};
    box.appendChild(createEl('p', 'evo-diff-title', `修订记忆 #${before.id}「${before.title || ''}」`));
    let changed = 0;
    for (const [key, label] of DIFF_FIELDS) {
      if (patch[key] === undefined) continue;
      const beforeText = diffValueText(key, (before as Record<string, unknown>)[key]);
      const afterText = diffValueText(key, patch[key]);
      if (beforeText === afterText) continue;
      changed += 1;
      const row = createEl('div', 'evo-diff-row');
      row.setAttribute('data-diff-field', key);
      row.appendChild(createEl('span', 'evo-diff-label', label));
      const pair = createEl('div', 'evo-diff-pair');
      pair.appendChild(createEl('del', 'evo-diff-before', beforeText || '（空）'));
      pair.appendChild(createEl('ins', 'evo-diff-after', afterText || '（空）'));
      row.appendChild(pair);
      box.appendChild(row);
    }
    if (changed === 0) box.appendChild(createEl('p', 'hint', '与当前内容相同。'));
    return box;
  }

  function renderEvidenceDetails(item: EvolutionInboxItem): HTMLElement | null {
    const evidence = item.evidence && typeof item.evidence === 'object' ? item.evidence : {};
    const convIds = extractConversationIds(evidence);
    const quotes = extractQuotes(evidence);
    const keys = Object.keys(evidence).filter((k) => evidence[k] !== undefined && evidence[k] !== null);
    if (convIds.length === 0 && quotes.length === 0 && keys.length === 0) return null;
    const det = createEl('details', 'evo-evidence-details');
    det.setAttribute('data-proposal-evidence', String(item.id));
    det.appendChild(createEl('summary', 'evo-evidence-summary', `展开证据${convIds.length > 0 ? `（${convIds.length} 个会话）` : ''}`));
    for (const q of quotes) det.appendChild(createEl('blockquote', 'evo-evidence-quote', q));
    if (convIds.length > 0) {
      const row = createEl('div', 'evo-evidence-convs');
      for (const id of convIds) {
        const btn = createEl('button', 'btn btn-sm btn-ghost', `会话 ${id.slice(0, 8)}`) as HTMLButtonElement;
        btn.type = 'button';
        btn.title = id;
        btn.setAttribute('data-conversation-id', id);
        btn.disabled = typeof options.onNavigateConversation !== 'function';
        btn.addEventListener('click', () => options.onNavigateConversation?.(id));
        row.appendChild(btn);
      }
      det.appendChild(row);
    }
    const dl = createEl('dl', 'evo-evidence-fields');
    for (const k of keys.slice(0, 12)) {
      const v = evidence[k];
      let text = '';
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') text = String(v);
      else {
        try {
          text = JSON.stringify(v);
        } catch {
          text = String(v);
        }
      }
      if (text.length > 400) text = `${text.slice(0, 400)}…`;
      dl.append(createEl('dt', '', k), createEl('dd', '', text));
    }
    det.appendChild(dl);
    return det;
  }

  async function handleBatchDecision(kind: 'approve' | 'reject') {
    if (decidingBatch.active) return;
    const targets = inboxItems.filter((i) => batchSelected.has(i.id) && i.status === 'pending' && !INDIVIDUAL_CHANGES.has(i.targetKind));
    if (targets.length === 0) return;
    const plan = targets.map((item) => {
      const effectiveKind: EvolutionTargetKind = kind === 'reject'
        ? item.targetKind
        : (selectedProposalTargets.get(item.id) || item.targetKind);
      const repoWrite = kind === 'approve' && (
        REPO_SHARED_WRITE_KINDS.has(effectiveKind) ||
        (effectiveKind === 'memory_update' && item.memoryBefore?.scope === 'project_shared')
      );
      const meta = getApproveButtonMeta(effectiveKind, item.draftPayload);
      return {
        item,
        effectiveKind,
        repoWrite,
        action: kind === 'reject' ? 'reject' : (repoWrite && REPO_SHARED_WRITE_KINDS.has(effectiveKind) ? 'approve_shared' : meta.action),
        path: repoWrite ? (effectiveKind === 'memory_update' ? '.tiangong/memory.json' : resolveProposalSharedPath(item, effectiveKind)) : ''
      };
    });
    if (kind === 'reject') {
      const answer = await choiceDialog.ask({
        title: '批量驳回',
        message: `驳回选中的 ${plan.length} 条提案？驳回后不再出现在待审列表。`,
        okLabel: '驳回',
        danger: true
      });
      if (!answer.ok) return;
    } else if (plan.some((p) => p.repoWrite)) {
      const paths = [...new Set(plan.filter((p) => p.repoWrite).map((p) => p.path))];
      const confirmed = await confirmSharedWrite(
        '确认批量写入仓库共享文件',
        `将批准 ${plan.length} 条提案，其中 ${plan.filter((p) => p.repoWrite).length} 条会写入以下仓库文件（随 Git 共享）：`,
        paths.join('、')
      );
      if (disposed || !confirmed) return;
    }
    decidingBatch.active = true;
    renderInbox();
    let ok = 0;
    const failed: string[] = [];
    for (const p of plan) {
      if (kind === 'approve' && isLegacyCleanup(p.item)) {
        failed.push(`${p.item.title}（旧提案已失效，请驳回）`);
        continue;
      }
      const matchedWs = p.item.workspaceHash
        ? (observedWorkspaces.find((w) => w.workspaceHash === p.item.workspaceHash)?.workspaceRoot || p.item.workspaceRoot || '')
        : '';
      try {
        const res = await options.callHost('evolution.decideProposal', {
          id: p.item.id,
          proposalId: p.item.id,
          action: p.action,
          workspaceRoot: (matchedWs || selectedWorkspaceRoot) || undefined,
          ...(kind === 'approve' && MEMORY_TARGET_KINDS.has(p.item.targetKind) ? { targetKind: p.effectiveKind } : {}),
          ...(p.repoWrite ? { confirmSharedWrite: true } : {})
        }) as Record<string, unknown> | null;
        if (res && res.requiresConfirmation === true) {
          failed.push(`${p.item.title}（需要单独确认写入路径）`);
        } else {
          ok += 1;
          selectedProposalTargets.delete(p.item.id);
        }
      } catch (err: any) {
        failed.push(`${p.item.title}（${err?.message || '处理失败'}）`);
      }
      if (disposed) return;
    }
    decidingBatch.active = false;
    batchSelected.clear();
    const verb = kind === 'reject' ? '驳回' : '采纳';
    options.onStatus?.(
      failed.length > 0 ? `批量${verb}：成功 ${ok} 条，失败 ${failed.length} 条：${failed.slice(0, 3).join('；')}` : `已批量${verb} ${ok} 条提案`,
      failed.length > 0
    );
    memoryConsole.markStale();
    skillLibrary.markStale();
    await Promise.all([loadSummary(), loadInbox()]);
  }

  async function loadInbox() {
    const seq = ++inboxSeq;
    void changeReview.load();
    inboxLoading = true;
    inboxError = '';
    clearLoadingTimer('inbox');
    inboxLoadingTimer = window.setTimeout(() => {
      inboxLoadingTimer = null;
      if (!disposed && seq === inboxSeq && inboxLoading) {
        inboxShowLoading = true;
        renderInbox();
      }
    }, 150);

    try {
      const wsHash = getSelectedWorkspaceHash();
      const res = await options.callHost('evolution.listInbox', {
        workspaceHash: wsHash || undefined,
        status: inboxStatusFilter || undefined,
        targetKind: inboxKindFilter || undefined,
        limit: 100
      });
      if (disposed || seq !== inboxSeq) return;
      inboxItems = normalizeListResponse<EvolutionInboxItem>(res, ['items', 'proposals']);
      inboxLoadedOnce = true;
      inboxError = '';
    } catch (err: any) {
      if (disposed || seq !== inboxSeq) return;
      inboxError = err?.message || '读取收件箱失败';
    } finally {
      clearLoadingTimer('inbox');
      if (!disposed && seq === inboxSeq) {
        inboxLoading = false;
        inboxShowLoading = false;
        renderInbox();
      }
    }
  }

  async function handleDecideProposal(
    item: EvolutionInboxItem,
    action: 'approve_private' | 'approve_shared' | 'reject',
    triggerBtn: HTMLButtonElement,
    chosenTargetKind?: EvolutionTargetKind
  ) {
    if (decidingIds.has(item.id)) return;
    const matchedWs = item.workspaceHash
      ? (observedWorkspaces.find((w) => w.workspaceHash === item.workspaceHash)?.workspaceRoot || item.workspaceRoot || '')
      : '';
    const wsRoot = matchedWs || selectedWorkspaceRoot || '';
    if (action !== 'reject' && INDIVIDUAL_CHANGES.has(item.targetKind)) {
      decidingIds.add(item.id);
      triggerBtn.disabled = true;
      try {
        await changeReview.approve(item, matchedWs);
      } finally {
        decidingIds.delete(item.id);
        if (!disposed) renderInbox();
      }
      return;
    }
    const effectiveKind: EvolutionTargetKind = action === 'reject'
      ? item.targetKind
      : (chosenTargetKind || selectedProposalTargets.get(item.id) || item.targetKind);
    const effectiveAction: 'approve_private' | 'approve_shared' | 'reject' = action === 'reject'
      ? 'reject'
      : (REPO_SHARED_WRITE_KINDS.has(effectiveKind) ? 'approve_shared' : action);
    let hasSharedWriteConfirm = false;
    let restoreActionFocusOnCancel = false;
    const predictedPath = resolveProposalSharedPath(item, effectiveKind);

    if (effectiveAction !== 'reject' && REPO_SHARED_WRITE_KINDS.has(effectiveKind)) {
      if (isElementFocusableSafe(triggerBtn)) triggerBtn.focus();
      const confirmed = await confirmSharedWrite(
        '确认写入仓库共享文件',
        `将提案「${item.title}」写入仓库共享目录？该变更可能随 Git 提交给团队成员。`,
        predictedPath
      );
      if (disposed || !confirmed) return;
      hasSharedWriteConfirm = true;
    }

    const requestPayload: Record<string, unknown> = {
      id: item.id,
      proposalId: item.id,
      action: effectiveAction,
      workspaceRoot: wsRoot || undefined,
      ...(effectiveAction !== 'reject' && MEMORY_TARGET_KINDS.has(item.targetKind) ? { targetKind: effectiveKind } : {}),
      ...(hasSharedWriteConfirm ? { confirmSharedWrite: true } : {})
    };

    decidingIds.add(item.id);
    renderInbox();
    try {
      const firstRes: any = await options.callHost('evolution.decideProposal', requestPayload);
      if (disposed) return;

      if (firstRes && firstRes.requiresConfirmation === true && !hasSharedWriteConfirm) {
        const targetPath = typeof firstRes.targetPath === 'string' && firstRes.targetPath.trim()
          ? firstRes.targetPath.trim()
          : predictedPath;
        const confirmed = await confirmSharedWrite(
          '确认写入仓库共享文件',
          `后端要求显式确认将提案「${item.title}」写入以下仓库相对路径：`,
          targetPath
        );
        if (disposed) return;
        if (!confirmed) {
          restoreActionFocusOnCancel = true;
          return;
        }
        await options.callHost('evolution.decideProposal', {
          ...requestPayload,
          confirmSharedWrite: true
        });
        if (disposed) return;
      }

      selectedProposalTargets.delete(item.id);
      const label = effectiveAction === 'reject'
        ? '已驳回提案'
        : `已按「${TARGET_KIND_META[effectiveKind]?.label || effectiveKind}」采纳提案`;
      options.onStatus?.(`${label}：${item.title}`);
      memoryConsole.markStale();
      skillLibrary.markStale();
      await Promise.all([loadSummary(), loadInbox()]);
    } catch (err: any) {
      if (!disposed) {
        options.onStatus?.(`提案处理失败：${err?.message || '请重试'}`, true);
      }
    } finally {
      decidingIds.delete(item.id);
      if (!disposed) {
        renderInbox();
        if (restoreActionFocusOnCancel) {
          const card = panelInbox.querySelector(`[data-proposal-id="${item.id}"]`);
          const nextBtn = card
            ? (card.querySelector(`[data-evo-action="${effectiveAction}"]`) || card.querySelector('[data-evo-action]'))
            : null;
          if (nextBtn && isElementFocusableSafe(nextBtn)) {
            try {
              nextBtn.focus({ preventScroll: true });
            } catch {
              try {
                nextBtn.focus();
              } catch {
                // 忽略模拟环境焦点恢复异常
              }
            }
          }
        }
      }
    }
  }

  // ---------------- 记忆台、技能库、迁移与导入、审查清单（独立模块） ----------------
  const memoryConsole = mountMemoryConsole(panelMemories, {
    callHost: options.callHost,
    getWorkspaces: () => observedWorkspaces,
    getSelectedWorkspace: () => ({ root: selectedWorkspaceRoot, hash: getSelectedWorkspaceHash() }),
    getArchivedCount: () => Number(summaryData?.memoriesByStatus?.archived ?? 0),
    resolveWorkspaceDisplay: (hash, name, rootPath) => resolveWorkspaceDisplay(hash, name, rootPath),
    dialog: choiceDialog,
    onStatus: (text, isError) => options.onStatus?.(text, isError),
    onNavigateConversation: options.onNavigateConversation,
    onOpenImportSettings: () => setActiveSubtab('migration'),
    onOpenInbox: (rules, memoryId) => {
      if (rules) changeReview.openRules(memoryId);
      else {
        inboxStatusFilter = 'pending';
        inboxKindFilter = '';
      }
      inboxLoadedOnce = false;
      setActiveSubtab('inbox');
    },
    onDataChanged: () => { inboxLoadedOnce = false; void loadSummary(); }
  });
  const skillLibrary = mountSkillLibrary(panelSkills, {
    callHost: options.callHost,
    dialog: choiceDialog,
    onStatus: (text, isError) => options.onStatus?.(text, isError)
  });
  const migrationImport = mountMigrationImport(panelMigration, {
    callHost: options.callHost,
    dialog: choiceDialog,
    getWorkspaces: () => observedWorkspaces,
    onStatus: (text, isError) => options.onStatus?.(text, isError),
    onDataChanged: () => {
      void loadSummary();
      memoryConsole.markStale();
    }
  });
  const reviewChecklist = mountReviewChecklist(panelReview, {
    callHost: options.callHost,
    getWorkspaceRoot: () => getSelectedWorkspaceEffectiveRoot()
  });

  // ---------------- 画像与策略渲染与请求 ----------------  // ---------------- 画像与策略渲染与请求 ----------------
  function renderPolicy() {
    panelPolicy.textContent = '';

    const activeWs = getSelectedWorkspaceEffectiveRoot();

    if (policyShowLoading && !policyLoadedOnce) {
      const box = createEl('div', 'evo-state-box');
      box.appendChild(createEl('p', 'hint', '正在解析当前工作区项目画像与生效策略…'));
      panelPolicy.appendChild(box);
      return;
    }

    if (policyError) {
      const errBox = createEl('div', 'evo-state-box is-error');
      errBox.appendChild(createEl('p', 'evo-error-text', `加载画像与策略失败：${policyError}`));
      const retryBtn = createEl('button', 'btn btn-sm', '重试') as HTMLButtonElement;
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => { void loadPolicy(); });
      errBox.appendChild(retryBtn);
      panelPolicy.appendChild(errBox);
      return;
    }

    if (!policyData && !activeWs) {
      const emptyBox = createEl('div', 'evo-state-box');
      emptyBox.appendChild(createEl('p', 'hint', '暂未检测到已观察到的本机工作区；运行一次会话后将自动生成画像与生效策略视图。'));
      panelPolicy.appendChild(emptyBox);
      return;
    }

    if (!policyData) {
      const emptyBox = createEl('div', 'evo-state-box');
      emptyBox.appendChild(createEl('p', 'hint', '暂无策略快照数据。'));
      panelPolicy.appendChild(emptyBox);
      return;
    }

    // L4 一次性轻量模式建议横幅
    if (policyData.lightModeSuggestion?.shouldSuggest) {
      const banner = createEl('div', 'inline-alert evo-light-banner');
      banner.id = 'evo-light-mode-banner';
      const txtWrap = createEl('div', 'inline-alert-text');
      txtWrap.appendChild(createEl('strong', '', '建议切换为轻量模式（L4 局部提醒）'));
      txtWrap.appendChild(createEl(
        'span',
        'hint',
        policyData.lightModeSuggestion.reason || '检测到当前目录偏文档或非 Git 工程，轻量模式可减少重工程审改阻断。'
      ));

      const bannerActions = createEl('div', 'evo-item-actions');
      const btnSwitchLight = createEl('button', 'btn btn-sm btn-accent', '切换为轻量模式') as HTMLButtonElement;
      btnSwitchLight.id = 'btn-evo-accept-light';
      btnSwitchLight.type = 'button';
      btnSwitchLight.disabled = policyMutating;
      btnSwitchLight.addEventListener('click', () => {
        void handleSetProfile('light_mode');
      });

      const btnDismissLight = createEl('button', 'btn btn-sm btn-ghost', '不再提示') as HTMLButtonElement;
      btnDismissLight.id = 'btn-evo-dismiss-light';
      btnDismissLight.type = 'button';
      btnDismissLight.disabled = policyMutating;
      btnDismissLight.addEventListener('click', () => {
        void handleDismissLightSuggestion();
      });

      bannerActions.append(btnSwitchLight, btnDismissLight);
      banner.append(txtWrap, bannerActions);
      panelPolicy.appendChild(banner);
    }

    // 画像与切换卡片
    const profileCard = createEl('section', 'card card-wide evo-profile-card');
    const profileHead = createEl('div', 'card-head-bar');
    const headLeft = createEl('div', 'card-head-title');
    headLeft.appendChild(createEl('h3', 'card-heading', '项目画像与运行模式'));
    const curProfile = policyData.profile || 'heavy_engineering';
    const srcMeta = POLICY_SOURCE_META[policyData.profileSource] || { label: policyData.profileSource, tone: 'is-muted' };
    headLeft.appendChild(createEl('span', `status-pill ${srcMeta.tone}`, `当前：${PROFILE_LABELS[curProfile]} · 来源 ${srcMeta.label}`));

    const modeSwitchGroup = createEl('div', 'qh-seg-group');
    modeSwitchGroup.setAttribute('role', 'group');
    modeSwitchGroup.setAttribute('aria-label', '手动切换项目画像模式');

    const btnHeavy = createEl(
      'button',
      `qh-seg-btn${curProfile === 'heavy_engineering' ? ' is-active' : ''}`,
      '重工程模式（heavy_engineering）'
    ) as HTMLButtonElement;
    btnHeavy.id = 'btn-evo-profile-heavy';
    btnHeavy.type = 'button';
    btnHeavy.setAttribute('aria-pressed', String(curProfile === 'heavy_engineering'));
    btnHeavy.disabled = policyMutating || curProfile === 'heavy_engineering';
    btnHeavy.addEventListener('click', () => {
      void handleSetProfile('heavy_engineering');
    });

    const btnLight = createEl(
      'button',
      `qh-seg-btn${curProfile === 'light_mode' ? ' is-active' : ''}`,
      '轻量模式（light_mode）'
    ) as HTMLButtonElement;
    btnLight.id = 'btn-evo-profile-light';
    btnLight.type = 'button';
    btnLight.setAttribute('aria-pressed', String(curProfile === 'light_mode'));
    btnLight.disabled = policyMutating || curProfile === 'light_mode';
    btnLight.addEventListener('click', () => {
      void handleSetProfile('light_mode');
    });

    modeSwitchGroup.append(btnHeavy, btnLight);
    profileHead.append(headLeft, modeSwitchGroup);
    profileCard.appendChild(profileHead);

    const metaRow = createEl('div', 'evo-policy-meta');
    metaRow.appendChild(createEl('span', 'hint mono-path', `工作区：${policyData.workspaceRoot || activeWs || '-'}`));
    if (Array.isArray(policyData.stackTags) && policyData.stackTags.length > 0) {
      metaRow.appendChild(createEl('span', 'inline-metric-chip', `识别技术栈：${policyData.stackTags.join(', ')}`));
    }
    metaRow.appendChild(createEl(
      'span',
      'inline-metric-chip',
      policyData.hasRepoConfig ? `含仓库配置 ${policyData.repoConfigPath}` : '无仓库策略覆盖'
    ));
    metaRow.appendChild(createEl(
      'span',
      'inline-metric-chip',
      policyData.hasPrivateOverlay ? '含本机私有覆盖' : '无本机私有覆盖'
    ));
    profileCard.appendChild(metaRow);
    panelPolicy.appendChild(profileCard);

    // 生效策略来源逐项表格（已接入 styles.css 公共表格样式与 @container 响应式堆叠）
    const tableCard = createEl('section', 'card card-wide');
    const tHeadBar = createEl('div', 'card-head-bar');
    const tHeadLeft = createEl('div', 'card-head-title');
    tHeadLeft.appendChild(createEl('h3', 'card-heading', '生效策略来源明细'));
    tHeadLeft.appendChild(createEl('span', 'events-summary evo-tabular', `共 ${policyData.entries?.length ?? 0} 项策略`));
    tHeadBar.appendChild(tHeadLeft);
    tableCard.appendChild(tHeadBar);

    const wrapper = createEl('div', 'table-wrapper');
    wrapper.setAttribute('tabindex', '0');
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-labelledby', 'policy-effective-table-caption');

    const table = document.createElement('table');
    table.id = 'policy-effective-table';
    const caption = createEl('caption', 'visually-hidden', '当前工作区各策略配置项的最终生效值与覆盖来源层级');
    caption.id = 'policy-effective-table-caption';

    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    for (const colTitle of ['配置项', '当前生效值', '生效来源', '默认值与键名']) {
      const th = createEl('th', '', colTitle);
      th.setAttribute('scope', 'col');
      headTr.appendChild(th);
    }
    thead.appendChild(headTr);

    const tbody = document.createElement('tbody');
    tbody.id = 'policy-effective-tbody';
    const entries: EffectivePolicySourceEntry[] = Array.isArray(policyData.entries) ? policyData.entries : [];
    if (entries.length === 0) {
      const tr = createEl('tr', 'empty-row');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.textContent = '当前工作区暂无细粒度策略条目。';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const entry of entries) {
        const tr = document.createElement('tr');
        const thKey = document.createElement('th');
        thKey.setAttribute('scope', 'row');
        thKey.textContent = entry.label || entry.key;

        const tdVal = createEl('td', 'evo-tabular', formatPolicyValue(entry.value));

        const tdSrc = document.createElement('td');
        const layerMeta = POLICY_SOURCE_META[entry.source] || { label: entry.source, tone: 'is-muted' };
        tdSrc.appendChild(createEl('span', `status-pill ${layerMeta.tone}`, layerMeta.label));

        const tdDef = createEl(
          'td',
          'hint',
          `默认：${formatPolicyValue(entry.defaultValue)}（${entry.key}）`
        );

        tr.append(thKey, tdVal, tdSrc, tdDef);
        tbody.appendChild(tr);
      }
    }

    table.append(caption, thead, tbody);
    wrapper.appendChild(table);
    tableCard.appendChild(wrapper);
    panelPolicy.appendChild(tableCard);
  }

  async function loadPolicy() {
    const seq = ++policySeq;
    const wsRoot = getSelectedWorkspaceEffectiveRoot();
    if (!wsRoot) {
      policyData = null;
      policyError = '';
      policyLoading = false;
      policyShowLoading = false;
      policyLoadedOnce = true;
      renderPolicy();
      return;
    }

    policyLoading = true;
    policyError = '';
    clearLoadingTimer('policy');
    policyLoadingTimer = window.setTimeout(() => {
      policyLoadingTimer = null;
      if (!disposed && seq === policySeq && policyLoading) {
        policyShowLoading = true;
        renderPolicy();
      }
    }, 150);

    try {
      const res = await options.callHost('policy.getEffective', { workspaceRoot: wsRoot });
      if (disposed || seq !== policySeq) return;
      policyData = res && typeof res === 'object' ? (res as WorkspacePolicySnapshot) : null;
      policyLoadedOnce = true;
      policyError = '';
    } catch (err: any) {
      if (disposed || seq !== policySeq) return;
      policyError = err?.message || '读取项目画像失败';
    } finally {
      clearLoadingTimer('policy');
      if (!disposed && seq === policySeq) {
        policyLoading = false;
        policyShowLoading = false;
        renderPolicy();
      }
    }
  }

  async function handleSetProfile(profile: ProjectProfileName) {
    const wsRoot = getSelectedWorkspaceEffectiveRoot();
    if (!wsRoot) return;
    policyMutating = true;
    renderPolicy();
    try {
      const res = await options.callHost('policy.setProfile', { workspaceRoot: wsRoot, profile });
      if (disposed) return;
      if (res && typeof res === 'object' && 'entries' in (res as Record<string, unknown>)) {
        policyData = res as WorkspacePolicySnapshot;
      } else {
        await loadPolicy();
      }
      if (disposed) return;
      if (policyData && policyData.profile !== profile && policyData.profileSource === 'repo') {
        const lockedLabel = PROFILE_LABELS[policyData.profile] || policyData.profile;
        options.onStatus?.(
          `已保存本机私有偏好，但当前生效画像仍由仓库 .tiangong/policy.json（${lockedLabel}）优先锁定`,
          true
        );
      } else {
        options.onStatus?.(`已将当前工作区切换为${PROFILE_LABELS[profile]}`);
      }
    } catch (err: any) {
      if (!disposed) {
        options.onStatus?.(`切换项目画像失败：${err?.message || '请重试'}`, true);
      }
    } finally {
      policyMutating = false;
      if (!disposed) renderPolicy();
    }
  }

  async function handleDismissLightSuggestion() {
    const wsRoot = getSelectedWorkspaceEffectiveRoot();
    if (!wsRoot) return;
    policyMutating = true;
    renderPolicy();
    try {
      await options.callHost('policy.dismissLightModeSuggestion', { workspaceRoot: wsRoot });
      if (disposed) return;
      if (policyData?.lightModeSuggestion) {
        policyData = {
          ...policyData,
          lightModeSuggestion: { ...policyData.lightModeSuggestion, shouldSuggest: false }
        };
      }
      options.onStatus?.('已关闭该工作区的轻量模式推荐提示');
    } catch (err: any) {
      if (!disposed) {
        options.onStatus?.(`关闭提醒失败：${err?.message || '请重试'}`, true);
      }
    } finally {
      policyMutating = false;
      if (!disposed) renderPolicy();
    }
  }

  // ---------------- 摘要与顶部快捷动作 ----------------
  async function loadSummary() {
    const seq = ++summarySeq;
    try {
      const wsRoot = selectedWorkspaceRoot;
      const wsHash = getSelectedWorkspaceHash();
      const params: Record<string, unknown> = {};
      if (wsRoot) params.workspaceRoot = wsRoot;
      if (wsHash) params.workspaceHash = wsHash;
      const res = await options.callHost('evolution.getSummary', params);
      if (disposed || seq !== summarySeq || !res || typeof res !== 'object') return;
      summaryData = res as EvolutionSummaryPayload;
      updateSummaryDom();
    } catch {
      // Fail-Open：摘要获取失败不阻断子视图
    }
  }

  function formatSkippedReason(rawReason: unknown): string {
    const clean = typeof rawReason === 'string' ? rawReason.trim() : '';
    if (!clean || clean === 'disabled') return '演进功能未启用';
    if (clean === 'exclusive_lock') return 'CLI 持有独占锁';
    if (clean === 'already_running') return '任务已在运行中';
    return clean;
  }

  function setTaskFeedback(text: string, isError = false) {
    const clean = text.trim();
    taskFeedbackEl.textContent = clean;
    taskFeedbackEl.classList.toggle('is-error', isError);
    if (clean) {
      taskFeedbackEl.removeAttribute('hidden');
    } else {
      taskFeedbackEl.setAttribute('hidden', '');
    }
  }

  async function runQuickTask(kind: 'mining' | 'evolve' | 'bridge') {
    if (activeQuickTaskKind !== null) return;
    const seq = ++quickTaskSeq;
    const method = kind === 'mining'
      ? 'evolution.runMiningNow'
      : (kind === 'evolve' ? 'evolution.runSemanticEvolveNow' : 'evolution.syncMemoriesNow');
    const label = kind === 'mining' ? '演进挖掘' : (kind === 'evolve' ? '语义提炼' : '记忆同步');
    activeQuickTaskKind = kind;
    syncQuickTaskButtons();
    setTaskFeedback(`正在执行${label}…`, false);
    options.onStatus?.(`正在执行${label}…`);
    try {
      const wsRoot = selectedWorkspaceRoot;
      const res = await options.callHost(method, { workspaceRoot: wsRoot || undefined }) as Record<string, unknown> | null;
      if (disposed) return;
      if (seq === quickTaskSeq) {
        const customSummary = typeof res?.summary === 'string' ? res.summary.trim() : '';
        const isSkipped = Boolean(res?.skipped);
        const isFailed = !isSkipped && res?.ok === false;
        let feedbackText = isFailed
          ? `${label}失败（${String(res?.reason || res?.code || '内部异常').trim() || '内部异常'}）`
          : `已完成${label}`;
        if (customSummary) {
          feedbackText = customSummary;
        } else if (isSkipped) {
          feedbackText = `${label}已跳过（${formatSkippedReason(res?.reason)}）`;
        }
        setTaskFeedback(feedbackText, isFailed);
        const fallbackShort = isFailed ? `${label}失败` : (isSkipped ? `${label}已跳过` : `已完成${label}`);
        const shortStatus = feedbackText.length > 36 ? fallbackShort : feedbackText;
        options.onStatus?.(shortStatus, isFailed);
      }
      await refreshAllData();
    } catch (err: any) {
      if (!disposed && seq === quickTaskSeq) {
        const errMsg = `${label}失败：${err?.message || '请重试'}`;
        setTaskFeedback(errMsg, true);
        options.onStatus?.(errMsg, true);
      }
    } finally {
      activeQuickTaskKind = null;
      if (!disposed) {
        syncQuickTaskButtons();
      }
    }
  }

  function markAllSubviewsStale() {
    inboxLoadedOnce = false;
    policyLoadedOnce = false;
    memoryConsole.markStale();
    skillLibrary.markStale();
    migrationImport.markStale();
    reviewChecklist.markStale();
  }

  async function loadActiveSubview() {
    if (activeSubtab === 'inbox') await loadInbox();
    else if (activeSubtab === 'memories') await memoryConsole.load();
    else if (activeSubtab === 'skills') await skillLibrary.load();
    else if (activeSubtab === 'migration') await migrationImport.load();
    else if (activeSubtab === 'review') await reviewChecklist.load();
    else await loadPolicy();
  }

  async function refreshAllData() {
    await loadSummary();
    await loadActiveSubview();
  }

  function setActiveSubtab(tab: EvolutionSubtabId) {
    activeSubtab = tab;
    const pairs: Array<[EvolutionSubtabId, HTMLButtonElement, HTMLElement]> = [
      ['inbox', btnSubInbox, panelInbox],
      ['memories', btnSubMemories, panelMemories],
      ['skills', btnSubSkills, panelSkills],
      ['migration', btnSubMigration, panelMigration],
      ['review', btnSubReview, panelReview],
      ['policy', btnSubPolicy, panelPolicy]
    ];
    for (const [id, btn, panel] of pairs) {
      const active = id === tab;
      btn.setAttribute('aria-selected', String(active));
      btn.setAttribute('tabindex', active ? '0' : '-1');
      if (active) {
        panel.removeAttribute('hidden');
      } else {
        panel.setAttribute('hidden', '');
      }
    }
    if (tab === 'inbox' && !inboxLoadedOnce) {
      void loadInbox();
    } else if (tab === 'memories' && !memoryConsole.isLoadedOnce()) {
      void memoryConsole.load();
    } else if (tab === 'skills' && !skillLibrary.isLoadedOnce()) {
      void skillLibrary.load();
    } else if (tab === 'migration' && !migrationImport.isLoadedOnce()) {
      void migrationImport.load();
    } else if (tab === 'review' && !reviewChecklist.isLoadedOnce()) {
      void reviewChecklist.load();
    } else if (tab === 'policy' && !policyLoadedOnce) {
      void loadPolicy();
    }
  }

  // 绑定顶栏与子页签事件
  const subtabBtns: Array<[EvolutionSubtabId, HTMLButtonElement]> = [
    ['inbox', btnSubInbox],
    ['memories', btnSubMemories],
    ['skills', btnSubSkills],
    ['migration', btnSubMigration],
    ['review', btnSubReview],
    ['policy', btnSubPolicy]
  ];
  for (const [id, btn] of subtabBtns) {
    btn.addEventListener('click', () => setActiveSubtab(id));
  }
  subtabBtns.forEach(([, btn], idx) => {
    btn.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        let next = idx;
        if (e.key === 'ArrowRight') next = (idx + 1) % subtabBtns.length;
        else if (e.key === 'ArrowLeft') next = (idx - 1 + subtabBtns.length) % subtabBtns.length;
        else if (e.key === 'Home') next = 0;
        else next = subtabBtns.length - 1;
        setActiveSubtab(subtabBtns[next][0]);
        subtabBtns[next][1].focus();
      }
    });
  });

  wsSelect.addEventListener('change', () => {
    selectedWorkspaceRoot = wsSelect.value;
    selectedProposalTargets.clear();
    batchSelected.clear();
    markAllSubviewsStale();
    void refreshAllData();
  });

  btnMineNow.addEventListener('click', () => { void runQuickTask('mining'); });
  btnSemanticEvolve.addEventListener('click', () => { void runQuickTask('evolve'); });
  btnBridgeNow.addEventListener('click', () => { void runQuickTask('bridge'); });
  btnRefreshAll.addEventListener('click', () => { void refreshAllData(); });

  // 初始骨架渲染与首次加载
  updateSummaryDom();
  renderInbox();
  memoryConsole.render();
  renderPolicy();

  return {
    refresh: async (opts) => {
      if (disposed) return;
      if (opts?.force) markAllSubviewsStale();
      await refreshAllData();
    },
    setActiveSubtab,
    setInitialSummary: (summary) => {
      if (disposed || !summary || typeof summary !== 'object') return;
      if (selectedWorkspaceRoot && !summary.workspaceHash) {
        if (typeof options.onPendingCountChange === 'function') {
          const globalPending = Number(summary.globalInboxPending ?? summary.inboxByStatus?.pending ?? 0);
          options.onPendingCountChange(globalPending);
        }
        void loadSummary();
        return;
      }
      summarySeq += 1;
      summaryData = summary;
      updateSummaryDom();
    },
    notifyEvolutionUpdated: (payload) => {
      if (disposed) return;
      const candidate = payload && typeof payload === 'object' && 'summary' in (payload as Record<string, unknown>)
        ? (payload as Record<string, unknown>).summary
        : payload;
      // 已选定特定工作区时，避免用全局广播覆盖当前工作区的局部信号/线索统计，改按选定工作区重拉 summary
      if (
        !selectedWorkspaceRoot &&
        candidate &&
        typeof candidate === 'object' &&
        'inboxByStatus' in (candidate as Record<string, unknown>)
      ) {
        summarySeq += 1;
        summaryData = candidate as EvolutionSummaryPayload;
        updateSummaryDom();
      } else {
        void loadSummary();
      }
      const activeBefore = activeSubtab;
      inboxLoadedOnce = activeBefore === 'inbox' ? inboxLoadedOnce : false;
      if (activeBefore !== 'memories') memoryConsole.markStale();
      if (activeBefore !== 'skills') skillLibrary.markStale();
      if (activeBefore !== 'migration') migrationImport.markStale();
      if (activeBefore === 'inbox' || activeBefore === 'memories' || activeBefore === 'skills' || activeBefore === 'migration') {
        void loadActiveSubview();
      }
    },
    notifyPolicyUpdated: () => {
      if (disposed) return;
      if (activeSubtab === 'policy') {
        void loadPolicy();
      } else {
        policyLoadedOnce = false;
      }
    },
    hasOpenDialog: () => Boolean(confirmDlg.open) || choiceDialog.isOpen(),
    unmount: () => {
      if (disposed) return;
      disposed = true;
      summarySeq += 1;
      inboxSeq += 1;
      policySeq += 1;
      clearLoadingTimer('inbox');
      clearLoadingTimer('policy');
      memoryConsole.dispose();
      skillLibrary.dispose();
      migrationImport.dispose();
      reviewChecklist.dispose();
      if (confirmDlg.open) confirmDlg.close();
      choiceDialog.close();
      container.textContent = '';
    }
  };
}
