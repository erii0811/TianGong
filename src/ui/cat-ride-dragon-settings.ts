/**
 * 猫猫骑龙（cat-ride-dragon）设置卡片交互控制器
 * - 纯 DOM API 构建（createElement / textContent / append），零动态 HTML 字符串注入，零 emoji
 * - 完整实现 Doctor 异步探活与 Runs 只读列表的 4 态机（Normal / Loading / Empty / Error）、160ms 防闪烁加载延迟、递增 seq 竞态保护与 L3 非阻塞轻 Toast
 */

import type {
  CatRideDragonDoctorResponse,
  CatRideDragonParty,
  CatRideDragonProxyMode,
  CatRideDragonReasoningEffort,
  CatRideDragonReviewer,
  CatRideDragonRunItem,
  CatRideDragonRunRoles,
  CatRideDragonRunsResponse,
  CatRideDragonSandbox,
  CatRideDragonSettings,
  CatRideDragonWorkspaceMode
} from './insights-types';

export const DEFAULT_CAT_RIDE_DRAGON_SETTINGS: CatRideDragonSettings = {
  schemaVersion: 1,
  enabled: false,
  autoInjectEnabled: false,
  stopGuardEnabled: true,
  adapter: 'codex-exec',
  codexPath: 'codex',
  defaultModel: '',
  defaultReasoningEffort: '',
  proxyMode: 'inherit_system',
  defaultSandbox: 'workspace-write',
  defaultWorkspaceMode: 'in-place',
  roleSwitchEnabled: false,
  externalReviewEnabled: false,
  defaultExecutor: 'gpt',
  defaultReviewer: 'auto',
  disableCodexMcp: true,
  autoDeleteThreadOnClose: false,
  extraDenyReadGlobs: [],
  timeoutSec: 900,
  maxRounds: 3,
  maxDiffFiles: 25,
  maxDiffLines: 1500,
  runHygieneAudit: true,
  syncBlueprint: false
};

const LOADING_DELAY_MS = 160;
const TOAST_AUTO_HIDE_MS = 2800;

const VALID_EFFORTS = new Set<string>(['', 'low', 'medium', 'high', 'xhigh']);
const VALID_PROXY_MODES = new Set<string>(['inherit_system', 'none']);
const VALID_SANDBOXES = new Set<string>(['workspace-write', 'read-only']);
const VALID_WORKSPACE_MODES = new Set<string>(['in-place', 'worktree', 'patch-only']);
const PARTIES = { gemini: '猫猫', gpt: '龙娘' };
const REASONS: Record<string, string> = {
  disabled: '请先启用天工和猫猫骑龙',
  workspace_unknown: '无法确认工作区，请选择目标或用 CLI 指定工作区自检',
  workspace_untrusted: '工作区未受信任，外发前须明确授权',
  coordinator_write_locked: '工程蓝图已锁定写入，需核对切片授权',
  lock_conflict: '工作区有写锁，请核对在途任务',
  cli_unavailable: '请检查 Codex CLI 和登录状态',
  codex_unavailable: '未找到龙娘攻坚所需的 Codex CLI',
  low_quota: '额度保护生效，已暂停新派工',
  worktree_unavailable: '无法确认 Git 仓库或工作树',
  worktree_required: '指定分工需使用受管工作树',
  worktree_pending: '上一个任务仍持有工作树，请先核对交回与复核记录',
  read_only: '只读策略禁止直接写入',
  windows_sandbox_missing: '尚未配置 Windows 写入沙箱',
  role_switch_disabled: '未启用指定分工与轮次交接',
  external_review_disabled: '未启用龙娘独立复核采信',
  review_cli_unavailable: '龙娘复核需要可用的 Codex CLI，请检查安装和登录状态',
  invalid_roles: '分工选项无效，请重新指定攻坚方和复核方',
  role_history_mismatch: '分工记录不一致，请先核对交接历史',
  role_owner_mismatch: '无法核实任务所属工作区或会话',
  role_request_stale: '轮次已变化，请刷新后核对当前分工',
  role_update_busy: '分工正在更新，请稍后刷新',
  max_rounds_reached: '已达轮次上限，请核对结果或升级人工处理',
  dual_review_required: '本任务需要双方分别完整复核',
  waiting_for_gemini: '等待猫猫交回补丁',
  independent_review_pending: '缺少完整复核证据',
  independent_review_blocked: '复核未通过，请核对问题',
  handoff_unverified: '交接证据不足，暂停派工',
  handoff_patch_conflict: '交回的补丁与工作树冲突',
  handoff_verification_interrupted: '交接验证中断，需核对工作树',
  role_model_changed: '执行模型已变更，需核对授权',
  gemini_model_unavailable: '无法确认猫猫的执行模型',
  worktree_reconciliation_required: '工作树状态待核对',
  worktree_source_changed: '源仓发生变更，暂停交接',
  blueprint_reconciliation_required: '蓝图授权待核对',
  blueprint_reopen_pending: '蓝图正在重开返修，请等待工作树恢复',
  blueprint_repair_required: '蓝图已重开，需先返修再复核',
  reopened_revision_required: '重开后需先返修再复核',
  source_verification_pending: '等待源仓验证结果',
  verification_missing: '缺少验证回执',
  verification_failed: '验证未通过'
};

function executor(raw: unknown): CatRideDragonParty {
  return raw === 'gemini' ? 'gemini' : 'gpt';
}

function reviewer(raw: unknown): CatRideDragonReviewer {
  return raw === 'gemini' || raw === 'gpt' || raw === 'dual' ? raw : 'auto';
}

// Both the workspace summary and settings list use the same fixed labels.
export function appendRunRoles(cell: HTMLElement, run: CatRideDragonRunRoles & {
  status: string; round: number; archived?: boolean;
}) {
  const ended = run.archived || ['APPROVED', 'ESCALATED', 'ROLLED_BACK'].includes(run.status);
  const details: string[] = [];
  if (run.executor && Object.hasOwn(PARTIES, run.executor)) {
    const name = PARTIES[run.executor];
    const next = !ended && run.nextExecutor && Object.hasOwn(PARTIES, run.nextExecutor) && PARTIES[run.nextExecutor];
    const progress = run.status === 'RUNNING' && run.round > 1 && !next
      ? name + '返修中' : '本轮' + name;
    details.push(progress + (next ? ' · 下一轮' + next : ''));
  }
  const handoff = run.lastHandoff;
  if (handoff && handoff.round + 1 === run.round && handoff.to === run.executor) {
    details.push('第 ' + handoff.round + ' 轮交回后，' + PARTIES[handoff.from] +
      (handoff.automatic ? '自动转交' : '转交') + PARTIES[handoff.to]);
  }
  const rule = run.handoffRule;
  if (!ended && rule && run.executor === rule.from && !run.nextExecutor) {
    details.push(PARTIES[rule.from] + '连续 ' + rule.after + ' 轮未解决' + (rule.sameIssue ? '同一问题' : '') +
      '时转交' + PARTIES[rule.to] + (run.failureStreak ? '，已连续 ' + run.failureStreak + ' 轮未解决' : ''));
  }
  const reports: string[] = [];
  for (const party of ['gemini', 'gpt'] as const) {
    const result = run.reviewStatus?.[party];
    if (result === 'passed') reports.push(PARTIES[party] + '已复核');
    else if (result === 'failed') reports.push(PARTIES[party] + '未通过');
    else if (!ended && (result === 'pending' || (run.status === 'IN_REVIEW' &&
      (run.reviewer === 'dual' || run.reviewer === party)))) reports.push(PARTIES[party] + '待复核');
  }
  if (reports.length && run.waitReason !== 'blueprint_repair_required') details.push(reports.join(' · '));
  else if (!ended && run.reviewer === 'dual') details.push('双方独立复核');
  else if (!ended && (run.reviewer === 'gemini' || run.reviewer === 'gpt')) {
    details.push(PARTIES[run.reviewer] + '复核');
  }
  if (!ended && run.openIssueCount) details.push('仍有 ' + run.openIssueCount + ' 项意见待处理，换复核方后仍需解决');
  if (!ended && run.reviewWarning && run.reviewWarning !== run.waitReason && Object.hasOwn(REASONS, run.reviewWarning)) {
    details.push(REASONS[run.reviewWarning]);
  }
  if (!ended && run.waitReason && Object.hasOwn(REASONS, run.waitReason)) details.push(REASONS[run.waitReason]);
  for (const text of details) {
    const line = document.createElement('div');
    line.className = 'hint crd-role-line';
    line.textContent = text;
    cell.appendChild(line);
  }
}

// Arm the next read only after this one finishes. Pausing on focused row
// controls avoids removing the user's keyboard target during a refresh.
export function createRunPoll(root: ShadowRoot, bodyId: string, refresh: () => void) {
  let timer: number | null = null;
  function stop() {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  }
  function paused() {
    return document.hidden || !!(root.activeElement && root.getElementById(bodyId)?.contains(root.activeElement));
  }
  function schedule() {
    stop();
    timer = window.setTimeout(() => {
      timer = null;
      if (paused()) schedule();
      else refresh();
    }, 5000);
  }
  return { schedule, stop, paused };
}

export function hasActiveRuns(runs: Pick<CatRideDragonRunItem, 'status' | 'archived'>[]) {
  return runs.some(run => !run.archived && !['APPROVED', 'ESCALATED', 'ROLLED_BACK'].includes(run.status));
}

export const RUN_STATUS_META: Record<string, { label: string; tagClass: string }> = {
  CONTRACT_FROZEN: { label: '契约冻结', tagClass: 'act-overwrite' },
  SNAPSHOTTED: { label: '已快照', tagClass: 'act-overwrite' },
  RUNNING: { label: '执行中', tagClass: 'act-inject' },
  AUDITED: { label: '已审计', tagClass: 'act-overwrite' },
  PATCH_READY: { label: '补丁待应用', tagClass: 'act-inject' },
  APPLIED: { label: '已写回', tagClass: 'act-inject' },
  IN_REVIEW: { label: '待审查', tagClass: 'act-inject' },
  REVISION_REQUESTED: { label: '待返修', tagClass: 'act-force_ask' },
  SCOPE_VIOLATION: { label: '越界拦截', tagClass: 'act-deny' },
  SCOPE_REVERTED: { label: '越界已回退', tagClass: 'act-force_ask' },
  APPROVED: { label: '已批准', tagClass: 'act-updated' },
  ROLLED_BACK: { label: '已回滚', tagClass: 'act-rolled-back' },
  ESCALATED: { label: '已升级人工', tagClass: 'act-force_ask' },
  FAILED: { label: '执行失败', tagClass: 'act-failed' }
};

export interface CatRideDragonControllerOptions {
  shadowRoot: ShadowRoot;
  callHost: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>;
  copyText: (text: string) => Promise<boolean>;
  onStatus?: (message: string, isError?: boolean) => void;
  onSyncDisabledArea?: () => void;
  onScheduleSave?: (delayMs?: number, forceSync?: boolean) => void;
}

export interface CatRideDragonController {
  populate: (rawCrd: Partial<CatRideDragonSettings> | undefined | null) => void;
  collect: (curCrd?: Partial<CatRideDragonSettings> | null) => CatRideDragonSettings;
  syncNumericFields: (rawCrd: Partial<CatRideDragonSettings> | undefined | null, forceAll?: boolean) => void;
  resetToDefaults: () => void;
  ensureRunsLoaded: () => void;
  refreshRuns: (force?: boolean) => Promise<void>;
  cancelRuns: () => void;
  runDoctor: () => Promise<void>;
  dispose: () => void;
}

function sanitizeEffort(raw: unknown): CatRideDragonReasoningEffort {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (VALID_EFFORTS.has(s) ? s : '') as CatRideDragonReasoningEffort;
}

function sanitizeProxyMode(raw: unknown): CatRideDragonProxyMode {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (VALID_PROXY_MODES.has(s) ? s : 'inherit_system') as CatRideDragonProxyMode;
}

function sanitizeSandbox(raw: unknown): CatRideDragonSandbox {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (VALID_SANDBOXES.has(s) ? s : 'workspace-write') as CatRideDragonSandbox;
}

function sanitizeWorkspaceMode(raw: unknown): CatRideDragonWorkspaceMode {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (VALID_WORKSPACE_MODES.has(s) ? s : 'in-place') as CatRideDragonWorkspaceMode;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)));
}

function parseGlobsText(rawText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.length > 256 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

export function formatDurationMs(ms: number): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '0s';
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(Math.round(sec) / 60);
  const remSec = Math.round(sec) % 60;
  return `${mins}m ${remSec}s`;
}

function formatIsoShort(iso: string): string {
  const raw = String(iso || '').trim();
  if (!raw) return '-';
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return raw.slice(0, 16);
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function getLoginLabel(status: string): { text: string; tagClass: string } {
  if (status === 'logged_in') return { text: '已登录', tagClass: 'act-updated' };
  if (status === 'not_logged_in') return { text: '未登录', tagClass: 'act-deny' };
  return { text: '状态未知', tagClass: 'act-inject' };
}

export function createCatRideDragonController(options: CatRideDragonControllerOptions): CatRideDragonController {
  const { shadowRoot, callHost, copyText, onStatus, onSyncDisabledArea, onScheduleSave } = options;

  let disposed = false;
  let doctorSeq = 0;
  let doctorLoadingTimer: number | null = null;
  let doctorInFlight = false;
  let runsSeq = 0;
  let runsLoadingTimer: number | null = null;
  let runsLoadedOnce = false;
  let lastTotalAll = 0;
  let toastTimer: number | null = null;

  const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    shadowRoot.getElementById(id) as T | null;
  const poll = createRunPoll(shadowRoot, 'crd-runs-tbody', () => { void refreshRuns(false, true); });

  function clearDoctorTimer() {
    if (doctorLoadingTimer !== null) {
      window.clearTimeout(doctorLoadingTimer);
      doctorLoadingTimer = null;
    }
  }

  function clearRunsTimer() {
    if (runsLoadingTimer !== null) {
      window.clearTimeout(runsLoadingTimer);
      runsLoadingTimer = null;
    }
  }

  function clearToastTimer() {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function showToast(message: string, isError = false) {
    if (disposed) return;
    clearToastTimer();
    const region = byId('crd-runs-feedback');
    if (region) {
      region.textContent = message;
      region.classList.toggle('is-error', isError);
      region.classList.toggle('is-success', !isError);
      region.removeAttribute('hidden');
      toastTimer = window.setTimeout(() => {
        toastTimer = null;
        if (!disposed) {
          region.setAttribute('hidden', '');
          region.textContent = '';
        }
      }, TOAST_AUTO_HIDE_MS);
    }
    onStatus?.(message, isError);
  }

  async function copyWithToast(text: string, label: string) {
    if (!text) {
      showToast(`当前没有可复制的${label}`, true);
      return;
    }
    const ok = await copyText(text);
    if (disposed) return;
    if (ok) {
      showToast(`已复制${label}`);
    } else {
      showToast(`剪贴板不可用，请手动复制${label}：${text}`, true);
    }
  }

  function doctorRoles() {
    const author = byId<HTMLSelectElement>('crd-doctor-executor')?.value;
    const audit = byId<HTMLSelectElement>('crd-doctor-reviewer')?.value;
    return { ...(author ? { executor: executor(author) } : {}), ...(audit ? { reviewer: reviewer(audit) } : {}) };
  }

  function updateRoleWarnings() {
    const settings = collect();
    const preview = doctorRoles();
    const warning = (author: CatRideDragonParty, audit: CatRideDragonReviewer, task: boolean) => {
      if (!task && author === 'gpt' && audit === 'auto') return '';
      const messages = [];
      if (!settings.roleSwitchEnabled) messages.push('请启用指定分工与轮次交接。');
      if (settings.defaultWorkspaceMode === 'patch-only' || (!task && settings.defaultWorkspaceMode !== 'worktree')) {
        messages.push('指定分工需要选择 worktree 模式。');
      }
      if (settings.defaultSandbox === 'read-only') messages.push('只读沙箱无法执行攻坚任务。');
      if (!settings.externalReviewEnabled && (audit === 'gpt' || audit === 'dual' || (audit === 'auto' && author === 'gemini'))) {
        messages.push('龙娘独立复核采信已关闭，交回后将等待复核，无法批准。');
      }
      return messages.join('');
    };
    const defaults = byId('crd-default-warning');
    if (defaults) defaults.textContent = warning(settings.defaultExecutor, settings.defaultReviewer, false);
    const single = byId('crd-doctor-warning');
    if (single) single.textContent = preview.executor || preview.reviewer
      ? warning(preview.executor || settings.defaultExecutor, preview.reviewer || settings.defaultReviewer, true)
      : '';
  }

  function populate(rawCrd: Partial<CatRideDragonSettings> | undefined | null) {
    const crd = rawCrd && typeof rawCrd === 'object' ? rawCrd : {};
    const enabled = Boolean(crd.enabled);

    const enabledEl = byId<HTMLInputElement>('cat-ride-dragon-enabled');
    if (enabledEl) enabledEl.checked = enabled;

    const autoInjectEl = byId<HTMLInputElement>('crd-auto-inject');
    if (autoInjectEl) autoInjectEl.checked = Boolean(crd.autoInjectEnabled);

    const stopGuardEl = byId<HTMLInputElement>('crd-stop-guard');
    if (stopGuardEl) stopGuardEl.checked = crd.stopGuardEnabled !== false;

    const disableMcpEl = byId<HTMLInputElement>('crd-disable-mcp');
    if (disableMcpEl) disableMcpEl.checked = crd.disableCodexMcp !== false;

    const autoDeleteEl = byId<HTMLInputElement>('crd-auto-delete-thread');
    if (autoDeleteEl) autoDeleteEl.checked = Boolean(crd.autoDeleteThreadOnClose);

    const hygieneEl = byId<HTMLInputElement>('crd-run-hygiene');
    if (hygieneEl) hygieneEl.checked = crd.runHygieneAudit !== false;
    const syncEl = byId<HTMLInputElement>('crd-sync-blueprint');
    if (syncEl) syncEl.checked = crd.syncBlueprint === true;
    const rolesEl = byId<HTMLInputElement>('crd-role-switch');
    if (rolesEl) rolesEl.checked = crd.roleSwitchEnabled === true;
    const reviewEl = byId<HTMLInputElement>('crd-external-review');
    if (reviewEl) reviewEl.checked = crd.externalReviewEnabled === true;
    const executorEl = byId<HTMLSelectElement>('crd-default-executor');
    if (executorEl) executorEl.value = executor(crd.defaultExecutor);
    const reviewerEl = byId<HTMLSelectElement>('crd-default-reviewer');
    if (reviewerEl) reviewerEl.value = reviewer(crd.defaultReviewer);

    const codexPathEl = byId<HTMLInputElement>('crd-codex-path');
    if (codexPathEl) {
      codexPathEl.value = typeof crd.codexPath === 'string' && crd.codexPath.trim()
        ? crd.codexPath.trim()
        : DEFAULT_CAT_RIDE_DRAGON_SETTINGS.codexPath;
    }

    const defaultModelEl = byId<HTMLInputElement>('crd-default-model');
    if (defaultModelEl) {
      defaultModelEl.value = typeof crd.defaultModel === 'string' ? crd.defaultModel.trim() : '';
    }

    const effortEl = byId<HTMLSelectElement>('crd-reasoning-effort');
    if (effortEl) effortEl.value = sanitizeEffort(crd.defaultReasoningEffort);

    const proxyEl = byId<HTMLSelectElement>('crd-proxy-mode');
    if (proxyEl) proxyEl.value = sanitizeProxyMode(crd.proxyMode);

    const sandboxEl = byId<HTMLSelectElement>('crd-default-sandbox');
    if (sandboxEl) sandboxEl.value = sanitizeSandbox(crd.defaultSandbox);

    const wsModeEl = byId<HTMLSelectElement>('crd-workspace-mode');
    if (wsModeEl) wsModeEl.value = sanitizeWorkspaceMode(crd.defaultWorkspaceMode);

    const timeoutEl = byId<HTMLInputElement>('crd-timeout-sec');
    if (timeoutEl) timeoutEl.value = String(clampInt(crd.timeoutSec, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.timeoutSec, 60, 3600));

    const maxRoundsEl = byId<HTMLInputElement>('crd-max-rounds');
    if (maxRoundsEl) maxRoundsEl.value = String(clampInt(crd.maxRounds, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxRounds, 1, 5));

    const maxFilesEl = byId<HTMLInputElement>('crd-max-diff-files');
    if (maxFilesEl) maxFilesEl.value = String(clampInt(crd.maxDiffFiles, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffFiles, 1, 200));

    const maxLinesEl = byId<HTMLInputElement>('crd-max-diff-lines');
    if (maxLinesEl) maxLinesEl.value = String(clampInt(crd.maxDiffLines, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffLines, 50, 20000));

    const globsEl = byId<HTMLTextAreaElement>('crd-extra-deny-globs');
    if (globsEl) {
      const list = Array.isArray(crd.extraDenyReadGlobs) ? crd.extraDenyReadGlobs : [];
      globsEl.value = list.join('\n');
    }

    byId('cat-ride-dragon-fields-area')?.classList.toggle('is-disabled-area', !enabled);
    updateRoleWarnings();
  }

  function syncNumericFields(rawCrd: Partial<CatRideDragonSettings> | undefined | null, forceAll = false) {
    const crd = rawCrd && typeof rawCrd === 'object' ? rawCrd : {};
    const pairs: Array<[string, number]> = [
      ['crd-timeout-sec', clampInt(crd.timeoutSec, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.timeoutSec, 60, 3600)],
      ['crd-max-rounds', clampInt(crd.maxRounds, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxRounds, 1, 5)],
      ['crd-max-diff-files', clampInt(crd.maxDiffFiles, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffFiles, 1, 200)],
      ['crd-max-diff-lines', clampInt(crd.maxDiffLines, DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffLines, 50, 20000)]
    ];
    for (const [id, expected] of pairs) {
      const el = byId<HTMLInputElement>(id);
      if (!el) continue;
      if (forceAll || shadowRoot.activeElement !== el) {
        const text = String(expected);
        if (el.value !== text) el.value = text;
      }
    }
  }

  function collect(curCrd?: Partial<CatRideDragonSettings> | null): CatRideDragonSettings {
    const cur = curCrd && typeof curCrd === 'object' ? curCrd : DEFAULT_CAT_RIDE_DRAGON_SETTINGS;
    const checked = (id: string, fallback: boolean) => {
      const el = byId<HTMLInputElement>(id);
      return el ? Boolean(el.checked) : fallback;
    };
    const strVal = (id: string, fallback: string) => {
      const el = byId<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id);
      return el ? String(el.value ?? '') : fallback;
    };
    const numVal = (id: string, fallback: number, min: number, max: number) => {
      const el = byId<HTMLInputElement>(id);
      return el ? clampInt(el.value, fallback, min, max) : fallback;
    };

    const rawCodexPath = strVal('crd-codex-path', cur.codexPath ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.codexPath).trim();
    const globsEl = byId<HTMLTextAreaElement>('crd-extra-deny-globs');
    const extraDenyReadGlobs = globsEl
      ? parseGlobsText(globsEl.value)
      : (Array.isArray(cur.extraDenyReadGlobs) ? [...cur.extraDenyReadGlobs] : []);

    return {
      schemaVersion: typeof cur.schemaVersion === 'number' ? cur.schemaVersion : DEFAULT_CAT_RIDE_DRAGON_SETTINGS.schemaVersion,
      enabled: checked('cat-ride-dragon-enabled', Boolean(cur.enabled)),
      autoInjectEnabled: checked('crd-auto-inject', Boolean(cur.autoInjectEnabled)),
      stopGuardEnabled: checked('crd-stop-guard', cur.stopGuardEnabled !== false),
      adapter: 'codex-exec',
      codexPath: rawCodexPath || DEFAULT_CAT_RIDE_DRAGON_SETTINGS.codexPath,
      defaultModel: strVal('crd-default-model', cur.defaultModel ?? '').trim(),
      defaultReasoningEffort: sanitizeEffort(strVal('crd-reasoning-effort', cur.defaultReasoningEffort ?? '')),
      proxyMode: sanitizeProxyMode(strVal('crd-proxy-mode', cur.proxyMode ?? 'inherit_system')),
      defaultSandbox: sanitizeSandbox(strVal('crd-default-sandbox', cur.defaultSandbox ?? 'workspace-write')),
      defaultWorkspaceMode: sanitizeWorkspaceMode(strVal('crd-workspace-mode', cur.defaultWorkspaceMode ?? 'in-place')),
      roleSwitchEnabled: checked('crd-role-switch', cur.roleSwitchEnabled === true),
      externalReviewEnabled: checked('crd-external-review', cur.externalReviewEnabled === true),
      defaultExecutor: executor(strVal('crd-default-executor', cur.defaultExecutor ?? 'gpt')),
      defaultReviewer: reviewer(strVal('crd-default-reviewer', cur.defaultReviewer ?? 'auto')),
      disableCodexMcp: checked('crd-disable-mcp', cur.disableCodexMcp !== false),
      autoDeleteThreadOnClose: checked('crd-auto-delete-thread', Boolean(cur.autoDeleteThreadOnClose)),
      extraDenyReadGlobs,
      timeoutSec: numVal('crd-timeout-sec', cur.timeoutSec ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.timeoutSec, 60, 3600),
      maxRounds: numVal('crd-max-rounds', cur.maxRounds ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxRounds, 1, 5),
      maxDiffFiles: numVal('crd-max-diff-files', cur.maxDiffFiles ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffFiles, 1, 200),
      maxDiffLines: numVal('crd-max-diff-lines', cur.maxDiffLines ?? DEFAULT_CAT_RIDE_DRAGON_SETTINGS.maxDiffLines, 50, 20000),
      runHygieneAudit: checked('crd-run-hygiene', cur.runHygieneAudit !== false),
      syncBlueprint: checked('crd-sync-blueprint', Boolean(cur.syncBlueprint))
    };
  }

  function renderDoctorEmpty() {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'empty');
    panel.textContent = '';
    const p = document.createElement('p');
    p.className = 'hint crd-state-text';
    p.textContent = '点击「一键环境自检（Doctor）」检查本机 Node、Git、Codex CLI 与登录状态。';
    panel.appendChild(p);
  }

  function renderDoctorLoading() {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'loading');
    panel.textContent = '';
    const p = document.createElement('p');
    p.className = 'hint crd-state-text';
    p.textContent = '正在异步探测本机 Node、Git、Codex CLI 与登录状态（超时上限 15s）…';
    panel.appendChild(p);
  }

  function renderDoctorError(message: string) {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'error');
    panel.textContent = '';

    const box = document.createElement('div');
    box.className = 'crd-error-box';

    const tag = document.createElement('span');
    tag.className = 'action-tag act-deny';
    tag.textContent = '自检失败';

    const msg = document.createElement('span');
    msg.className = 'crd-error-msg';
    msg.textContent = message || '环境自检未完成，请稍后重试。';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.id = 'btn-crd-doctor-retry';
    retryBtn.className = 'btn btn-sm';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => {
      void runDoctor();
    });

    box.append(tag, msg, retryBtn);
    panel.appendChild(box);
  }

  function createDoctorMetaBox(labelText: string, valueText: string, badge?: { text: string; tagClass: string }) {
    const box = document.createElement('div');
    box.className = 'status-box';

    const label = document.createElement('span');
    label.className = 'status-label';
    label.textContent = labelText;
    box.appendChild(label);

    if (badge) {
      const tag = document.createElement('span');
      tag.className = `action-tag ${badge.tagClass}`;
      tag.textContent = badge.text;
      box.appendChild(tag);
    }

    if (valueText) {
      const val = document.createElement('span');
      val.className = 'hint num-cell';
      val.textContent = valueText;
      box.appendChild(val);
    }
    return box;
  }

  function renderDoctorNormal(res: CatRideDragonDoctorResponse) {
    const panel = byId('crd-doctor-panel');
    if (!panel) return;
    panel.setAttribute('data-state', 'normal');
    panel.textContent = '';

    const headRow = document.createElement('div');
    headRow.className = 'crd-doctor-head';

    const overallTag = document.createElement('span');
    overallTag.className = `action-tag ${res.ok ? 'act-updated' : 'act-inject'}`;
    overallTag.textContent = res.ok ? 'Codex CLI 可用' : 'Codex CLI 未就绪';

    const timeText = document.createElement('span');
    timeText.className = 'hint num-cell';
    timeText.textContent = `检测时间：${formatIsoShort(res.checkedAt)}`;

    headRow.append(overallTag, timeText);
    panel.appendChild(headRow);

    const grid = document.createElement('div');
    grid.className = 'status-grid crd-doctor-grid';

    const loginMeta = getLoginLabel(res.loginStatus);
    grid.append(
      createDoctorMetaBox('Node 版本', res.nodeVersion || '-'),
      createDoctorMetaBox('Git 版本', res.gitVersion || '未检测到', {
        text: res.gitVersion ? '可用' : '未找到',
        tagClass: res.gitVersion ? 'act-updated' : 'act-inject'
      }),
      createDoctorMetaBox('Codex CLI', res.codexVersion || '未检测到', {
        text: res.codexFound ? '已安装' : '未安装',
        tagClass: res.codexFound ? 'act-updated' : 'act-deny'
      }),
      createDoctorMetaBox('ChatGPT 登录态', '', loginMeta),
      createDoctorMetaBox('Windows 沙箱', res.windowsSandbox || '未配置'),
      createDoctorMetaBox('代理模式', res.proxyMode || 'inherit_system')
    );
    panel.appendChild(grid);

    const targets = byId('crd-doctor-target');
    const select = byId<HTMLSelectElement>('crd-doctor-workspace');
    if (targets && select) {
      const workspaces = Array.isArray(res.workspaces) ? res.workspaces : [];
      targets.hidden = !workspaces.length;
      select.textContent = '';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '选择自检工作区';
      select.appendChild(placeholder);
      for (const ws of workspaces) {
        const option = document.createElement('option');
        option.value = ws.key;
        option.textContent = workspaces.some(other => other !== ws && other.name === ws.name)
          ? ws.name + ' · ' + ws.key.slice(0, 8) : ws.name;
        select.appendChild(option);
      }
      select.value = res.workspaceKey || '';
    }
    const ready = res.dispatchReady === true && res.dispatchReason === 'ready';
    const reason = res.dispatchReason && Object.hasOwn(REASONS, res.dispatchReason)
      ? REASONS[res.dispatchReason] : REASONS.workspace_unknown;
    const roles = doctorRoles();
    const preview = roles.executor || roles.reviewer;
    const dispatch = createDoctorMetaBox(preview ? '单任务派工' : '工作区派工', '', {
      text: ready ? (res.reviewWarning ? '可派工，复核待配置' : '预检通过') : res.dispatchReady === false ? '暂不可派工' : '待确认',
      tagClass: ready && !res.reviewWarning ? 'act-updated' : 'act-inject'
    });
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = ready ? (preview ? '本次分工' : '默认分工') + '满足基本条件。派工时仍会核对任务授权、输入和写入范围。' : reason;
    if (res.reviewWarning === 'external_review_disabled') {
      hint.textContent += '未启用龙娘复核采信，交回后将等待复核，无法批准。';
    } else if (res.reviewWarning === 'review_cli_unavailable') {
      hint.textContent += REASONS.review_cli_unavailable + '。';
    }
    if (res.openIssues) hint.textContent += ' 当前工作区至少有 ' + res.openIssues + ' 项意见待处理。';
    dispatch.appendChild(hint);
    for (const party of ['gemini', 'gpt'] as const) {
      const pending = res.pendingReviews?.[party];
      if (pending) {
        const message = document.createElement('span');
        message.className = 'hint';
        message.textContent = PARTIES[party] + '待复核，至少 ' + pending + ' 条记录仍缺完整证据。';
        dispatch.appendChild(message);
      }
    }
    panel.appendChild(dispatch);

    const guidanceList = Array.isArray(res.guidance) ? res.guidance.filter(Boolean) : [];
    if (guidanceList.length > 0) {
      const wrap = document.createElement('div');
      wrap.className = 'crd-guidance-list';

      const title = document.createElement('span');
      title.className = 'status-label';
      title.textContent = '可复制修复指引：';
      wrap.appendChild(title);

      for (const step of guidanceList) {
        const row = document.createElement('div');
        row.className = 'crd-guidance-row';

        const code = document.createElement('code');
        code.className = 'crd-guidance-code';
        code.textContent = step;

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-sm btn-ghost';
        copyBtn.textContent = '复制指引';
        copyBtn.addEventListener('click', () => {
          void copyWithToast(step, '修复指引');
        });

        row.append(code, copyBtn);
        wrap.appendChild(row);
      }
      panel.appendChild(wrap);
    }
  }

  function invalidateDoctor() {
    doctorSeq++;
    clearDoctorTimer();
    renderDoctorEmpty();
  }

  async function runDoctor() {
    if (disposed || doctorInFlight) return;
    const btn = byId<HTMLButtonElement>('btn-crd-doctor');
    const reqSeq = ++doctorSeq;
    doctorInFlight = true;
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    }

    clearDoctorTimer();
    doctorLoadingTimer = window.setTimeout(() => {
      doctorLoadingTimer = null;
      if (!disposed && reqSeq === doctorSeq) {
        renderDoctorLoading();
      }
    }, LOADING_DELAY_MS);

    try {
      const workspaceKey = byId<HTMLSelectElement>('crd-doctor-workspace')?.value;
      const params = { ...(workspaceKey ? { workspaceKey } : {}), ...doctorRoles() };
      const res = (await callHost('panel.catRideDragonDoctor', params, 20_000)) as CatRideDragonDoctorResponse | null;
      clearDoctorTimer();
      if (disposed || reqSeq !== doctorSeq) return;

      if (!res || typeof res !== 'object') {
        renderDoctorError('服务端未返回自检结果。');
        return;
      }
      if (res.busy) {
        renderDoctorError(res.error || '环境自检正在进行中，请稍候…');
        return;
      }
      if (res.error && !res.ok) {
        renderDoctorError(res.error);
        return;
      }
      renderDoctorNormal(res);
    } catch (err: any) {
      clearDoctorTimer();
      if (disposed || reqSeq !== doctorSeq) return;
      renderDoctorError(err?.message || '无法执行环境自检，请重试。');
    } finally {
      clearDoctorTimer();
      doctorInFlight = false;
      if (!disposed && btn) {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
      }
    }
  }

  function setRunsSummary(text: string) {
    const el = byId('crd-runs-summary');
    if (el) el.textContent = text;
  }

  function renderRunsMessageRow(message: string, opts: { actionLabel?: string; actionId?: string; onAction?: () => void } = {}) {
    const tbody = byId('crd-runs-tbody');
    if (!tbody) return;
    tbody.textContent = '';

    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;

    if (!opts.actionLabel || !opts.onAction) {
      td.textContent = message;
    } else {
      const box = document.createElement('div');
      box.className = 'events-empty-state';

      const msg = document.createElement('p');
      msg.className = 'events-empty-text';
      msg.textContent = message;

      const btn = document.createElement('button');
      btn.type = 'button';
      if (opts.actionId) btn.id = opts.actionId;
      btn.className = 'btn btn-sm';
      btn.textContent = opts.actionLabel;
      btn.addEventListener('click', opts.onAction);

      box.append(msg, btn);
      td.appendChild(box);
    }

    tr.appendChild(td);
    tbody.appendChild(tr);
  }

  function renderRunsNormal(runs: CatRideDragonRunItem[], totalAll: number, activeFilter: string) {
    const tbody = byId('crd-runs-tbody');
    if (!tbody) return;
    tbody.textContent = '';

    if (runs.length === 0) {
      const isFilteredEmpty = Boolean(activeFilter) && totalAll > 0;
      if (isFilteredEmpty) {
        setRunsSummary(`当前筛选 0 条（总计 ${totalAll} 条）`);
        renderRunsMessageRow(`当前状态筛选下无匹配记录（共 ${totalAll} 条）`, {
          actionLabel: '清除筛选',
          actionId: 'btn-crd-runs-clear-filter',
          onAction: () => {
            const filterEl = byId<HTMLSelectElement>('crd-runs-status-filter');
            if (filterEl) {
              filterEl.value = '';
              if (typeof filterEl.focus === 'function') {
                try {
                  filterEl.focus({ preventScroll: true });
                } catch {
                  filterEl.focus();
                }
              }
            }
            void refreshRuns();
          }
        });
      } else {
        setRunsSummary('共 0 条记录');
        renderRunsMessageRow('暂无猫猫骑龙运行记录');
      }
      return;
    }

    setRunsSummary(`显示 ${runs.length} 条${activeFilter ? `（筛选：${activeFilter}）` : ''}`);

    for (const item of runs) {
      const tr = document.createElement('tr');

      const thRun = document.createElement('th');
      thRun.scope = 'row';

      const idEl = document.createElement('code');
      idEl.className = 'num-cell';
      idEl.textContent = item.runId;

      const wsEl = document.createElement('div');
      wsEl.className = 'hint';
      wsEl.textContent = item.workspaceName || '-';

      thRun.append(idEl, wsEl);

      const tdStatus = document.createElement('td');
      const statusMeta = RUN_STATUS_META[item.status] || { label: item.status, tagClass: 'act-overwrite' };
      const statusTag = document.createElement('span');
      statusTag.className = `action-tag ${statusMeta.tagClass}`;
      statusTag.textContent = `${statusMeta.label} (${item.status})`;
      tdStatus.appendChild(statusTag);
      appendRunRoles(tdStatus, item);

      const tdRound = document.createElement('td');
      tdRound.className = 'num-cell';
      tdRound.textContent = `${item.round}/${item.maxRounds ?? 3}`;

      const tdFiles = document.createElement('td');
      tdFiles.className = 'num-cell';
      tdFiles.textContent = String(item.changedFilesCount);

      const tdTime = document.createElement('td');
      tdTime.className = 'num-cell';
      tdTime.textContent = `${formatDurationMs(item.durationMs)} · ${formatIsoShort(item.updatedAt)}`;

      const tdActions = document.createElement('td');
      const actionWrap = document.createElement('div');
      actionWrap.className = 'crd-row-actions';

      const copyRollbackBtn = document.createElement('button');
      copyRollbackBtn.type = 'button';
      copyRollbackBtn.className = 'btn btn-sm btn-ghost';
      copyRollbackBtn.setAttribute('data-crd-copy-rollback', item.runId);
      copyRollbackBtn.textContent = '复制回滚命令';
      copyRollbackBtn.addEventListener('click', () => {
        void copyWithToast(item.rollbackCommand, '回滚命令');
      });

      const copyDirBtn = document.createElement('button');
      copyDirBtn.type = 'button';
      copyDirBtn.className = 'btn btn-sm btn-ghost';
      copyDirBtn.setAttribute('data-crd-copy-dir', item.runId);
      copyDirBtn.textContent = '复制目录路径';
      copyDirBtn.addEventListener('click', () => {
        void copyWithToast(item.artifactsDir, '目录路径');
      });

      actionWrap.append(copyRollbackBtn, copyDirBtn);
      tdActions.appendChild(actionWrap);

      tr.append(thRun, tdStatus, tdRound, tdFiles, tdTime, tdActions);
      tbody.appendChild(tr);
    }
  }

  async function refreshRuns(force = false, silent = false) {
    if (disposed) return;
    poll.stop();
    const reqSeq = ++runsSeq;
    const filterEl = byId<HTMLSelectElement>('crd-runs-status-filter');
    const statusFilter = filterEl ? String(filterEl.value || '').trim() : '';
    const refreshBtn = byId<HTMLButtonElement>('btn-crd-runs-refresh');
    if (!silent && refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.setAttribute('aria-busy', 'true');
    }

    clearRunsTimer();
    if (!silent) runsLoadingTimer = window.setTimeout(() => {
      runsLoadingTimer = null;
      if (!disposed && reqSeq === runsSeq) {
        renderRunsMessageRow('正在读取最近运行记录…');
      }
    }, LOADING_DELAY_MS);

    try {
      const params: Record<string, unknown> = { limit: 20, refresh: force };
      if (statusFilter) params.status = statusFilter;
      const res = (await callHost('panel.catRideDragonRuns', params)) as CatRideDragonRunsResponse | null;
      if (disposed || reqSeq !== runsSeq) return;
      clearRunsTimer();
      if (silent && poll.paused()) return poll.schedule();

      runsLoadedOnce = true;
      if (res && res.ok === false) {
        setRunsSummary('读取失败');
        renderRunsMessageRow(res.error || '读取运行记录失败，请重试', {
          actionLabel: '重试',
          actionId: 'btn-crd-runs-retry',
          onAction: () => {
            void refreshRuns();
          }
        });
        return;
      }

      const runs = Array.isArray(res?.runs) ? res.runs : [];
      if (typeof res?.totalAll === 'number') {
        lastTotalAll = res.totalAll;
      } else if (!statusFilter) {
        lastTotalAll = runs.length;
      } else {
        lastTotalAll = Math.max(lastTotalAll, runs.length);
      }
      if (!res || !Array.isArray(res.runs)) throw new Error('运行记录不可用');
      if (res.complete === false && !runs.length) {
        setRunsSummary('数据不完整');
        renderRunsMessageRow('无法确认匹配记录，请刷新重试。');
      } else {
        renderRunsNormal(runs, lastTotalAll, statusFilter);
        if (res.complete === false) setRunsSummary('数据不完整，已显示 ' + runs.length + ' 条');
        if (hasActiveRuns(runs)) poll.schedule();
      }
    } catch (err: any) {
      if (disposed || reqSeq !== runsSeq) return;
      clearRunsTimer();
      setRunsSummary('读取失败');
      renderRunsMessageRow(`读取运行记录失败：${err?.message || '请重试'}`, {
        actionLabel: '重试',
        actionId: 'btn-crd-runs-retry',
        onAction: () => {
          void refreshRuns();
        }
      });
    } finally {
      if (reqSeq === runsSeq) {
        clearRunsTimer();
        if (!disposed && refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.removeAttribute('aria-busy');
        }
      }
    }
  }

  function cancelRuns() {
    poll.stop();
    runsSeq += 1;
    runsLoadedOnce = false;
    const button = byId<HTMLButtonElement>('btn-crd-runs-refresh');
    if (button?.disabled) {
      clearRunsTimer();
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }

  function ensureRunsLoaded() {
    if (disposed || runsLoadedOnce || byId<HTMLButtonElement>('btn-crd-runs-refresh')?.disabled) return;
    void refreshRuns();
  }

  function resetToDefaults() {
    for (const id of ['crd-doctor-executor', 'crd-doctor-reviewer']) {
      const field = byId<HTMLSelectElement>(id);
      if (field) field.value = '';
    }
    invalidateDoctor();
    populate(DEFAULT_CAT_RIDE_DRAGON_SETTINGS);
    onSyncDisabledArea?.();
    onScheduleSave?.(0, true);
    showToast('已恢复猫猫骑龙本区默认配置');
  }

  function bindEvents() {
    const changed = () => {
      invalidateDoctor();
      updateRoleWarnings();
    };
    byId('crd-doctor-workspace')?.addEventListener('change', invalidateDoctor);
    byId('crd-doctor-executor')?.addEventListener('change', changed);
    byId('crd-doctor-reviewer')?.addEventListener('change', changed);
    byId('global-enabled')?.addEventListener('change', invalidateDoctor);
    byId('cat-ride-dragon-enabled')?.addEventListener('change', invalidateDoctor);
    byId('cat-ride-dragon-fields-area')?.addEventListener('change', changed);
    byId('btn-crd-copy-handoff')?.addEventListener('click', () => {
      void copyWithToast(byId('crd-handoff-example')?.textContent || '', '交接示例');
    });
    byId('btn-crd-doctor')?.addEventListener('click', () => {
      void runDoctor();
    });
    byId('btn-crd-runs-refresh')?.addEventListener('click', () => {
      void refreshRuns(true);
    });
    byId('crd-runs-status-filter')?.addEventListener('change', () => {
      void refreshRuns();
    });
    byId('btn-crd-reset')?.addEventListener('click', () => {
      resetToDefaults();
    });
  }

  renderDoctorEmpty();
  bindEvents();

  function dispose() {
    if (disposed) return;
    disposed = true;
    doctorSeq += 1;
    runsSeq += 1;
    clearDoctorTimer();
    clearRunsTimer();
    poll.stop();
    clearToastTimer();
  }

  return {
    populate,
    collect,
    syncNumericFields,
    resetToDefaults,
    ensureRunsLoaded,
    refreshRuns,
    cancelRuns,
    runDoctor,
    dispose
  };
}
