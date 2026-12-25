/**
 * 龙骑士（Dragon Rider）独立控制面板前端主控逻辑
 * - 零危险 HTML 注入，全部 DOM 经编译期 AST + createElement/textContent 安全构建
 * - 零 emoji，四态完备（Normal / 180ms 防闪烁 Loading / Empty / Error + Retry），递增序号防异步竞态
 */

import {
  createDefaultNativeGateway,
  normalizeGatewayState,
  renderModelRouting,
  type GatewayState,
  type HostModel,
  type RoutingController,
} from './swarm-routing';
import {
  createReleaseNotesModal,
  isEditableFocused,
  type PendingReleaseNotes,
  type ReleaseNotesEntry,
  type ReleaseNotesPayload
} from './release-notes-modal';

export const APP_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined' ? __DRAGON_RIDER_VERSION__ : '0.6.0';
const DEFAULT_UPDATE_REPOSITORY = 'erii0811/TianGong';

export interface UpdateState {
  forkOrigin?: string;
  status: string;
  currentVersion?: string;
  latestVersion?: string;
  releaseUrl?: string;
  notes?: string;
  publishedAt?: string | number;
  canInstall?: boolean;
  lastCheckedAt?: number | string | null;
  lastUpdatedAt?: number | string | null;
  restarted?: boolean;
  needsManualRefresh?: boolean;
  sidecarNotice?: string;
  lastSeenReleaseNotesVersion?: string;
  pendingReleaseNotes?: PendingReleaseNotes | null;
  incompatibleVersion?: string;
  error?: string;
  at?: number | string | null;
}

export interface AstNode {
  tag?: string;
  text?: string;
  attrs?: Record<string, string>;
  children?: AstNode[];
}

export interface MountOptions {
  callHost: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>;
  onEvent?: (eventName: string, handler: (payload: any) => void) => () => void;
  templateAst: AstNode | AstNode[] | null;
  stylesCss: string;
  version?: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const PENDING_STATES = new Set(['IN_REVIEW', 'APPLIED', 'PATCH_READY', 'SCOPE_VIOLATION', 'SCOPE_REVERTED', 'FAILED']);
const CLOSED_STATES = new Set(['APPROVED', 'ROLLED_BACK', 'CANCELLED', 'ESCALATED']);
const ERROR_STATES = new Set(['FAILED', 'SCOPE_VIOLATION', 'SCOPE_REVERTED']);

function appendAstNode(parent: Node, node: AstNode): void {
  if (typeof node.text === 'string') {
    parent.appendChild(document.createTextNode(node.text));
    return;
  }
  if (!node.tag) return;
  const el = document.createElement(node.tag);
  if (node.attrs) {
    for (const [k, v] of Object.entries(node.attrs)) {
      if (k.toLowerCase().startsWith('on')) continue;
      el.setAttribute(k, v);
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) appendAstNode(el, child);
  }
  parent.appendChild(el);
}

function createBrandLogoSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 128 128');
  svg.setAttribute('width', '22');
  svg.setAttribute('height', '22');
  svg.setAttribute('fill', 'none');

  const g = document.createElementNS(SVG_NS, 'g');
  g.setAttribute('stroke-width', '8');
  g.setAttribute('stroke-linecap', 'round');
  g.setAttribute('stroke-linejoin', 'round');

  const shield = document.createElementNS(SVG_NS, 'path');
  shield.setAttribute('stroke', 'currentColor');
  shield.setAttribute('d', 'M28 22L48 37L64 29L80 37L100 22L106 60C106 85 88 103 64 112C40 103 22 85 22 60Z');
  const wing = document.createElementNS(SVG_NS, 'path');
  wing.setAttribute('stroke', 'var(--dr-accent)');
  wing.setAttribute('d', 'M42 66L64 48L86 66');
  const spine = document.createElementNS(SVG_NS, 'path');
  spine.setAttribute('stroke', 'var(--dr-accent)');
  spine.setAttribute('d', 'M64 48V88');

  g.appendChild(shield);
  g.appendChild(wing);
  g.appendChild(spine);
  svg.appendChild(g);
  return svg;
}

function clearElement(el: Element | null): void {
  if (!el) return;
  while (el.firstChild) el.removeChild(el.firstChild);
}

function formatTs(raw: unknown): string {
  const n = typeof raw === 'string' && raw.trim()
    ? (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Date.parse(raw.trim()))
    : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '-';
  try {
    const d = new Date(n);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '-';
  }
}

function stateBadgeMeta(state: string): { label: string; cls: string } {
  switch (state) {
    case 'RUNNING': return { label: '运行中', cls: 'dr-pill-accent' };
    case 'SNAPSHOTTED': return { label: '快照就绪', cls: 'dr-pill-accent' };
    case 'REVISION_REQUESTED': return { label: '待返修', cls: 'dr-pill-warn' };
    case 'IN_REVIEW': return { label: '待审查', cls: 'dr-pill-warn' };
    case 'PATCH_READY': return { label: '补丁就绪', cls: 'dr-pill-warn' };
    case 'APPLIED': return { label: '已应用待验', cls: 'dr-pill-warn' };
    case 'APPROVED': return { label: '已通过', cls: 'dr-pill-ok' };
    case 'ROLLED_BACK': return { label: '已回滚', cls: 'dr-pill-muted' };
    case 'CANCELLED': return { label: '已中止', cls: 'dr-pill-muted' };
    case 'ESCALATED': return { label: '已转人工', cls: 'dr-pill-warn' };
    case 'SCOPE_VIOLATION': return { label: '越界拦截', cls: 'dr-pill-danger' };
    case 'SCOPE_REVERTED': return { label: '越界已回退', cls: 'dr-pill-danger' };
    case 'FAILED': return { label: '执行失败', cls: 'dr-pill-danger' };
    default: return { label: state || '未知', cls: 'dr-pill-muted' };
  }
}

function translateLoginStatus(status: string): string {
  if (status === 'logged_in') return '已登录';
  if (status === 'not_logged_in') return '未登录';
  return '状态未知';
}

function formatDateOnly(raw: unknown): string {
  const full = formatTs(raw);
  return full === '-' ? '' : full.slice(0, 10);
}

const ACTIVE_UPDATE_STATUSES = new Set(['checking', 'downloading', 'verifying', 'installing']);
const INSTALL_ACTIVE_STATUSES = new Set(['downloading', 'verifying', 'installing']);
const APPLY_TERMINAL_FAILURE_STATUSES = new Set([
  'failed',
  'rolled-back',
  'unsupported-release',
  'fork-source-blocked',
  'invalid-config',
  'rate-limited',
]);

function updateStatusMeta(status: string): { label: string; cls: string } {
  switch (status) {
    case 'idle': return { label: '未检查', cls: 'dr-pill-muted' };
    case 'checking': return { label: '检查中', cls: 'dr-pill-accent' };
    case 'downloading': return { label: '下载中', cls: 'dr-pill-accent' };
    case 'verifying': return { label: '校验中', cls: 'dr-pill-accent' };
    case 'installing': return { label: '安装中', cls: 'dr-pill-accent' };
    case 'available': return { label: '发现新版本', cls: 'dr-pill-accent' };
    case 'current': return { label: '已是最新', cls: 'dr-pill-ok' };
    case 'no-release': return { label: '暂无发布', cls: 'dr-pill-muted' };
    case 'unsupported-release': return { label: '版本不兼容', cls: 'dr-pill-warn' };
    case 'rate-limited': return { label: '请求受限', cls: 'dr-pill-warn' };
    case 'fork-source-blocked': return { label: '上游仓已拦截', cls: 'dr-pill-danger' };
    case 'invalid-config': return { label: '配置无效', cls: 'dr-pill-danger' };
    case 'completed': return { label: '更新已完成', cls: 'dr-pill-ok' };
    case 'rolled-back': return { label: '已安全回滚', cls: 'dr-pill-warn' };
    case 'failed': return { label: '更新失败', cls: 'dr-pill-danger' };
    default: return { label: status || '未知状态', cls: 'dr-pill-muted' };
  }
}

function buildUpdateMessage(
  state: UpdateState | null,
  currentVer: string,
  willSelfRestart: boolean,
  runningVer: string
): { text: string; tone: 'neutral' | 'ok' | 'accent' | 'warn' | 'danger' } | null {
  if (!state) return null;
  const status = String(state.status || 'idle');
  const latest = String(state.latestVersion || '').trim();
  const extraNotices: string[] = [];
  if (state.sidecarNotice) extraNotices.push(state.sidecarNotice);
  if (state.needsManualRefresh) {
    extraNotices.push('请刷新面板或重启 Antigravity 客户端以确保新版完全生效。');
  }

  if (willSelfRestart) {
    return {
      text: ['正在重启新版龙骑士控制台...', ...extraNotices].join(' '),
      tone: 'ok',
    };
  }

  switch (status) {
    case 'checking':
      return { text: '正在连接发行仓库检查新版本...', tone: 'accent' };
    case 'downloading':
      return { text: latest ? `正在下载 v${latest} 发行包...` : '正在下载新版本发行包...', tone: 'accent' };
    case 'verifying':
      return { text: '正在校验发行包完整性与协议白名单...', tone: 'accent' };
    case 'installing':
      return { text: '正在原子写入新版插件文件，请勿关闭窗口...', tone: 'accent' };
    case 'available':
      if (state.error) {
        return {
          text: `发现新版本 v${latest}（暂未完成安装：${state.error}）。`,
          tone: 'warn',
        };
      }
      if (state.canInstall) {
        return {
          text: `发现新版本 v${latest}，可直接点击「安装 v${latest}」进行热更新。`,
          tone: 'accent',
        };
      }
      return {
        text: `发现新版本 v${latest}，但当前发布不含可自动安装包，请前往发布页手动更新。`,
        tone: 'warn',
      };
    case 'completed': {
      const targetVer = latest || String(state.currentVersion || '').trim() || currentVer;
      const parts: string[] = [];
      if (willSelfRestart || (state.restarted && Boolean(targetVer) && runningVer !== targetVer)) {
        parts.push('正在重启新版龙骑士控制台...');
      } else {
        parts.push(`已完成热更新（v${targetVer}）。`);
      }
      parts.push(...extraNotices);
      return { text: parts.join(' '), tone: 'ok' };
    }
    case 'fork-source-blocked':
      return {
        text: state.error || '已拦截原版上游仓（jlxzl/TianGong）：龙骑士严禁从原版上游仓库拉取更新，请将发行仓库改回 erii0811/TianGong。',
        tone: 'danger',
      };
    case 'invalid-config':
      return {
        text: state.error || '发行仓库配置无效，请使用合法的 owner/repo 格式（默认 erii0811/TianGong）。',
        tone: 'danger',
      };
    case 'rate-limited':
      return {
        text: state.error || 'GitHub API 请求达到频率上限，已暂缓检查，请稍后重试。',
        tone: 'warn',
      };
    case 'unsupported-release': {
      const badVer = String(state.incompatibleVersion || latest || '').trim();
      return {
        text: state.error || `远端版本${badVer ? ` v${badVer}` : ''} 与当前龙骑士分叉协议不兼容，已自动跳过以防误装。`,
        tone: 'warn',
      };
    }
    case 'rolled-back':
      return {
        text: state.error ? `更新安装异常并已自动回滚：${state.error}` : '更新安装过程中发生异常，已自动回滚至更新前版本。',
        tone: 'warn',
      };
    case 'failed':
      return {
        text: state.error ? `检查或安装更新失败：${state.error}` : '检查或安装更新失败，请稍后重试。',
        tone: 'danger',
      };
    case 'no-release':
      return { text: '目标发行仓库当前暂无已发布的正式版本。', tone: 'neutral' };
    case 'current': {
      if (extraNotices.length > 0) {
        return { text: `当前已是最新版本（v${state.currentVersion || currentVer}）。${extraNotices.join(' ')}`, tone: 'warn' };
      }
      return { text: `当前已是最新版本（v${state.currentVersion || currentVer}）。`, tone: 'ok' };
    }
    default:
      if (extraNotices.length > 0) {
        return { text: extraNotices.join(' '), tone: 'warn' };
      }
      return null;
  }
}

export function mountDragonRiderPanel(hostEl: HTMLElement, options: MountOptions): () => void {
  const shadow = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
  clearElement(shadow);

  const styleEl = document.createElement('style');
  styleEl.textContent = options.stylesCss || '';
  shadow.appendChild(styleEl);

  const surface = document.createElement('div');
  surface.className = 'dr-panel-surface';
  surface.style.height = '100%';
  if (options.templateAst) {
    const nodes = Array.isArray(options.templateAst) ? options.templateAst : [options.templateAst];
    for (const n of nodes) appendAstNode(surface, n);
  }
  shadow.appendChild(surface);

  const $ = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    shadow.getElementById(id) as T | null;

  const brandLogo = $('dr-brand-logo');
  if (brandLogo) {
    clearElement(brandLogo);
    brandLogo.appendChild(createBrandLogoSvg());
  }

  let unmounted = false;
  let activeTab = 'overview';
  let activeFilter = 'all';
  let searchQuery = '';
  let routingSyncSeq = 0;
  let doctorSeq = 0;
  let updateReqSeq = 0;
  let updateStateSeq = 0;
  let updateAckSeq = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let doctorDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let runsDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let catalogDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let updateDelayTimer: ReturnType<typeof setTimeout> | null = null;

  let runningPluginVersion = String(options.version || APP_VERSION);
  let currentPluginVersion = String(options.version || APP_VERSION);
  let cachedUpdateState: UpdateState | null = null;
  let updateBusyMode: null | 'checking' | 'installing' = null;
  let dismissedBannerVersion = '';
  let willSelfRestartPending = false;
  let autoPromptedReleaseVersion = '';

  let cachedRuns: any[] = [];
  let hasLoadedState = false;
  let renderedSettings: any = null;
  let renderedGateway: GatewayState = createDefaultNativeGateway();
  let modelCatalog: HostModel[] = [];
  let latestServerSettings: any = null;
  let latestServerGateway: GatewayState = createDefaultNativeGateway();
  let pendingConflictReason: '' | 'mode_switch' | 'save_409_mode' | 'save_409_stale' = '';
  let baselineNonRouting: string | null = null;
  let routingController: RoutingController | undefined;
  let cachedTrusted: any[] = [];
  let cachedDoctorWorkspaces: any[] = [];
  let cachedCoexistence: any = null;
  let cachedRunsMeta = { complete: true, truncated: false, totalAll: 0 };
  let latestDiagJson = '';

  const releaseNotesModal = createReleaseNotesModal({
    mountRoot: shadow,
    fetchReleaseNotes: (limit = 12) =>
      options.callHost('panel.getReleaseNotes', { limit }) as Promise<ReleaseNotesPayload>,
    onAcknowledge: async (version: string) => {
      if (unmounted || !version) return;
      const ackSeq = ++updateAckSeq;
      const baseUpdateSeq = updateStateSeq;
      try {
        const res = await options.callHost('panel.ackUpdateNotes', { version });
        if (unmounted || ackSeq !== updateAckSeq) return;
        if (updateStateSeq === baseUpdateSeq && updateBusyMode === null) {
          updateStateSeq += 1;
          if (res?.updateState) {
            applyUpdateState(res.updateState, { allowAutoModal: false });
          } else if (cachedUpdateState) {
            applyUpdateState(
              { ...cachedUpdateState, pendingReleaseNotes: null, lastSeenReleaseNotesVersion: version },
              { allowAutoModal: false }
            );
          }
        } else if (
          cachedUpdateState &&
          cachedUpdateState.pendingReleaseNotes?.toVersion === version &&
          res?.updateState?.pendingReleaseNotes?.toVersion !== version
        ) {
          cachedUpdateState = {
            ...cachedUpdateState,
            pendingReleaseNotes: null,
            lastSeenReleaseNotesVersion: res?.updateState?.lastSeenReleaseNotesVersion || version,
          };
          renderUpdateState(cachedUpdateState);
        }
      } catch {
        // Fail-Open：网络/桥接异常时不阻断关闭
      }
    },
  });

  function showToast(message: string, tone: 'neutral' | 'ok' | 'error' = 'neutral'): void {
    const el = $('dr-toast');
    if (!el) return;
    if (toastTimer) clearTimeout(toastTimer);
    el.textContent = message;
    el.setAttribute('data-tone', tone);
    el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    el.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
    el.hidden = false;
    toastTimer = setTimeout(() => {
      if (!unmounted && el) el.hidden = true;
    }, 3200);
  }

  function setTab(nextTab: string): void {
    activeTab = nextTab;
    shadow.querySelectorAll<HTMLButtonElement>('[data-dr-tab]').forEach((btn) => {
      const active = btn.dataset.drTab === nextTab;
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.setAttribute('tabindex', active ? '0' : '-1');
    });
    shadow.querySelectorAll<HTMLElement>('[data-dr-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.drPane !== nextTab;
    });
  }

  function renderVersionPill(state: UpdateState | null): void {
    const ver = state?.currentVersion || currentPluginVersion;
    const latest = String(state?.latestVersion || '').trim();
    const isAvailable = state?.status === 'available' && Boolean(latest);
    const hasPendingNotes = Boolean(state?.pendingReleaseNotes?.toVersion);

    const versionPill = $<HTMLButtonElement>('dr-version-pill');
    const versionText = $('dr-version-text');
    const versionDot = $('dr-version-dot');
    const versionHint = $('dr-version-hint');
    if (!versionPill) return;

    if (isAvailable) {
      versionPill.className = 'dr-pill dr-pill-accent dr-version-btn';
      versionPill.setAttribute('aria-label', `查看龙骑士更新日志（当前 v${ver}，可更新至 v${latest}）`);
      if (versionText) versionText.textContent = `v${ver}`;
      else versionPill.textContent = `v${ver} · 可更新 v${latest}`;
      if (versionDot) versionDot.hidden = false;
      if (versionHint) {
        versionHint.textContent = `可更新 v${latest}`;
        versionHint.hidden = false;
      }
      return;
    }

    if (hasPendingNotes) {
      versionPill.className = 'dr-pill dr-pill-ok dr-version-btn';
      versionPill.setAttribute('aria-label', `查看龙骑士更新日志（当前 v${ver}，有未读更新说明）`);
      if (versionText) versionText.textContent = `v${ver}`;
      else versionPill.textContent = `v${ver} · 新说明`;
      if (versionDot) versionDot.hidden = false;
      if (versionHint) {
        versionHint.textContent = '新说明';
        versionHint.hidden = false;
      }
      return;
    }

    versionPill.className = 'dr-pill dr-pill-muted dr-version-btn';
    versionPill.setAttribute('aria-label', `查看龙骑士更新日志（当前 v${ver}）`);
    if (versionText) versionText.textContent = `v${ver}`;
    else versionPill.textContent = `v${ver}`;
    if (versionDot) versionDot.hidden = true;
    if (versionHint) {
      versionHint.textContent = '';
      versionHint.hidden = true;
    }
  }

  function syncUpdateButtons(): void {
    const state = cachedUpdateState;
    const status = String(state?.status || 'idle');
    const latest = String(state?.latestVersion || '').trim();
    const isAvailable = status === 'available' && Boolean(latest);
    const canInstallNow = isAvailable && Boolean(state?.canInstall);
    const isHostActive = ACTIVE_UPDATE_STATUSES.has(status);
    const busy = updateBusyMode !== null || isHostActive;
    const isChecking = updateBusyMode === 'checking' || status === 'checking';
    const isInstalling =
      updateBusyMode === 'installing' ||
      status === 'downloading' ||
      status === 'verifying' ||
      status === 'installing';

    const checkBtn = $<HTMLButtonElement>('dr-btn-check-update');
    if (checkBtn) {
      checkBtn.disabled = busy;
      if (busy) checkBtn.setAttribute('aria-busy', 'true');
      else checkBtn.removeAttribute('aria-busy');
      checkBtn.textContent = isChecking ? '检查中...' : '检查更新';
    }

    const applyBtn = $<HTMLButtonElement>('dr-btn-apply-update');
    if (applyBtn) {
      applyBtn.hidden = !(canInstallNow || isInstalling);
      applyBtn.disabled = busy;
      if (busy) applyBtn.setAttribute('aria-busy', 'true');
      else applyBtn.removeAttribute('aria-busy');
      applyBtn.textContent = isInstalling ? '正在安装...' : (latest ? `安装 v${latest}` : '立即安装');
    }

    const bannerInstallBtn = $<HTMLButtonElement>('dr-banner-install');
    if (bannerInstallBtn) {
      bannerInstallBtn.hidden = !(canInstallNow || isInstalling);
      bannerInstallBtn.disabled = busy;
      if (busy) bannerInstallBtn.setAttribute('aria-busy', 'true');
      else bannerInstallBtn.removeAttribute('aria-busy');
      bannerInstallBtn.textContent = isInstalling ? '正在安装...' : '立即更新';
    }
  }

  function renderUpdateState(state: UpdateState | null): void {
    const ver = state?.currentVersion || currentPluginVersion;
    const status = String(state?.status || 'idle');
    const latest = String(state?.latestVersion || '').trim();
    const isAvailable = status === 'available' && Boolean(latest);

    renderVersionPill(state);

    // Compact L4 update banner
    const banner = $('dr-update-banner');
    if (banner) {
      const shouldShowBanner = isAvailable && dismissedBannerVersion !== latest;
      banner.hidden = !shouldShowBanner;
      if (shouldShowBanner) {
        const titleEl = $('dr-banner-title');
        const descEl = $('dr-banner-desc');
        if (titleEl) titleEl.textContent = `龙骑士 v${latest} 可用（当前 v${ver}）`;
        if (descEl) {
          descEl.textContent = state?.canInstall
            ? '发行包已校验就绪，可直接热更新，或点击查看本次更新说明。'
            : '该版本暂不支持自动安装，请先查看更新说明并按指引手动升级。';
        }
      }
    }

    // Settings update section telemetry
    const curVerEl = $('dr-upd-current-version');
    if (curVerEl) curVerEl.textContent = `v${ver}`;

    const meta = updateStatusMeta(status);
    const statusPill = $('dr-upd-status-pill');
    const statusLabel = $('dr-upd-status-label');
    if (statusPill) statusPill.className = `dr-pill ${meta.cls}`;
    if (statusLabel) statusLabel.textContent = meta.label;

    const latestEl = $('dr-upd-latest-version');
    if (latestEl) latestEl.textContent = latest ? `v${latest}` : '-';

    const lastCheckedEl = $('dr-upd-last-checked');
    if (lastCheckedEl) {
      lastCheckedEl.textContent = state?.lastCheckedAt ? formatTs(state.lastCheckedAt) : '尚未检查';
    }

    const msgEl = $('dr-upd-message');
    if (msgEl) {
      const msg = buildUpdateMessage(state, ver, willSelfRestartPending, runningPluginVersion);
      if (msg) {
        msgEl.textContent = msg.text;
        msgEl.setAttribute('data-tone', msg.tone);
        msgEl.setAttribute('role', msg.tone === 'danger' ? 'alert' : 'status');
        msgEl.hidden = false;
      } else {
        msgEl.textContent = '';
        msgEl.removeAttribute('data-tone');
        msgEl.hidden = true;
      }
    }

    syncUpdateButtons();
  }

  function maybeAutoOpenWhatsNew(state: UpdateState | null): void {
    if (willSelfRestartPending || updateBusyMode === 'installing') return;
    const pending = state?.pendingReleaseNotes;
    if (!pending || !pending.toVersion) return;
    if (autoPromptedReleaseVersion === pending.toVersion) return;
    if (releaseNotesModal.isOpen()) return;
    const docRef = typeof document !== 'undefined' ? document : null;
    if (isEditableFocused(shadow, docRef)) return;
    autoPromptedReleaseVersion = pending.toVersion;
    void releaseNotesModal.open({
      mode: 'whats-new',
      pending,
    });
  }

  function applyUpdateState(
    nextState: UpdateState | null,
    opts: { allowAutoModal?: boolean; willSelfRestart?: boolean } = {}
  ): void {
    cachedUpdateState = nextState;
    if (nextState?.currentVersion) {
      currentPluginVersion = String(nextState.currentVersion);
    }
    if (opts.willSelfRestart !== undefined) {
      willSelfRestartPending = opts.willSelfRestart;
    } else if (
      nextState?.status !== 'completed' ||
      (nextState.restarted === false && nextState.needsManualRefresh === true)
    ) {
      willSelfRestartPending = false;
    }
    renderUpdateState(cachedUpdateState);
    if (opts.allowAutoModal) {
      maybeAutoOpenWhatsNew(cachedUpdateState);
    }
  }

  function buildAvailablePreviewEntry(state: UpdateState | null): ReleaseNotesEntry | null {
    const latest = String(state?.latestVersion || '').trim();
    if (!state || state.status !== 'available' || !latest) return null;
    if (!state.notes && !state.releaseUrl) return null;
    return {
      version: latest,
      date: formatDateOnly(state.publishedAt),
      body: state.notes || '',
      releaseUrl: state.releaseUrl || '',
      isPreview: true,
    };
  }

  function renderTelemetry(stateData: any, runsData?: any): void {
    const crd = stateData?.settings?.modules?.catRideDragon || {};
    const enabled = Boolean(stateData?.settings?.enabled);
    if (stateData?.plugin?.version) {
      const pluginVer = String(stateData.plugin.version);
      runningPluginVersion = pluginVer;
      currentPluginVersion = pluginVer;
    }
    renderVersionPill(cachedUpdateState);
    const statusPill = $('dr-status-pill');
    const statusLabel = $('dr-status-label');
    if (statusPill && statusLabel) {
      statusPill.className = `dr-pill ${enabled ? 'dr-pill-ok' : 'dr-pill-muted'}`;
      statusLabel.textContent = enabled ? (crd.enabled ? '已启用' : '仅原生 Swarm') : '已暂停';
    }
    const rolesEl = $('dr-stat-roles');
    if (rolesEl) {
      rolesEl.textContent = `执行 ${crd.defaultExecutor || 'gpt'} / 复核 ${crd.defaultReviewer || 'auto'} / ${crd.defaultWorkspaceMode || 'worktree'}`;
    }
    const coexistEl = $('dr-stat-coexist');
    if (stateData?.coexistence !== undefined) {
      cachedCoexistence = stateData.coexistence;
    }
    if (coexistEl && cachedCoexistence !== null) {
      coexistEl.textContent = cachedCoexistence.mode?.reason === 'tiangong_disabled'
        ? '天工已关闭 · 龙骑士运行中' : '独立运行中';
    }

    if (runsData?.summary) {
      const s = runsData.summary;
      const incomplete = s.complete === false;
      const formatCount = (val: unknown) => {
        if (val === null || val === undefined) return '未知';
        const n = Number(val);
        if (!Number.isFinite(n)) return String(val);
        return incomplete && n > 0 ? `至少 ${n}` : String(n);
      };
      const setVal = (id: string, val: unknown) => {
        const node = $(id);
        if (node) node.textContent = formatCount(val);
      };
      setVal('dr-stat-total', s.total ?? 0);
      setVal('dr-stat-running', s.running ?? 0);
      setVal('dr-stat-pending', s.pending ?? 0);
      const cleanupCount = s.cleanupPending !== undefined
        ? s.cleanupPending
        : (stateData?.runsSummary?.cleanupPending !== undefined ? stateData.runsSummary.cleanupPending : 0);
      setVal('dr-stat-cleanup', cleanupCount);
    }
  }

  function populateDoctorWorkspaces(list: any[]): void {
    const sel = $<HTMLSelectElement>('dr-doctor-ws');
    if (!sel) return;
    const prev = sel.value;
    clearElement(sel);
    const optDefault = document.createElement('option');
    optDefault.value = '';
    optDefault.textContent = '全局环境（不限工作区）';
    sel.appendChild(optDefault);
    for (const item of list) {
      const opt = document.createElement('option');
      opt.value = item.wsHash || item.key || '';
      opt.textContent = item.workspace || item.name || item.wsHash || '';
      sel.appendChild(opt);
    }
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }

  function renderTrustedList(list: any[], doctorList?: any[]): void {
    cachedTrusted = Array.isArray(list) ? list : [];
    if (Array.isArray(doctorList)) {
      cachedDoctorWorkspaces = doctorList;
    }
    populateDoctorWorkspaces(cachedDoctorWorkspaces);
    const emptyEl = $('dr-trust-empty');
    const ul = $('dr-trust-list');
    if (!emptyEl || !ul) return;
    clearElement(ul);

    if (cachedTrusted.length === 0) {
      emptyEl.hidden = false;
      ul.hidden = true;
      return;
    }
    emptyEl.hidden = true;
    ul.hidden = false;

    for (const item of cachedTrusted) {
      const li = document.createElement('li');
      li.className = 'dr-trust-row';

      const info = document.createElement('div');
      info.className = 'dr-trust-info';
      const pathSpan = document.createElement('span');
      pathSpan.className = 'dr-trust-path';
      pathSpan.textContent = item.workspace || item.wsHash;
      const metaSpan = document.createElement('span');
      metaSpan.className = 'dr-trust-meta';
      metaSpan.textContent = `哈希 ${item.wsHash} · 授权时间 ${formatTs(item.trustedAt)}${item.note ? ` · ${item.note}` : ''}`;
      info.appendChild(pathSpan);
      info.appendChild(metaSpan);

      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'dr-btn dr-btn-secondary';
      revokeBtn.textContent = '撤销信任';
      revokeBtn.addEventListener('click', () => {
        revokeWorkspaceTrust(item.wsHash);
      });

      li.appendChild(info);
      li.appendChild(revokeBtn);
      ul.appendChild(li);
    }
  }

  const NON_ROUTING_CHECKBOX_IDS = [
    'dr-opt-global-enabled',
    'dr-opt-enabled',
    'dr-opt-auto-inject',
    'dr-opt-stop-guard',
    'dr-opt-role-switch',
    'dr-opt-external-review',
    'dr-opt-disable-mcp',
    'dr-opt-hygiene',
    'dr-opt-auto-delete',
    'dr-upd-auto-check',
    'dr-upd-auto-install',
  ] as const;

  const NON_ROUTING_VALUE_IDS = [
    'dr-opt-executor',
    'dr-opt-reviewer',
    'dr-opt-gemini-model',
    'dr-opt-workspace-mode',
    'dr-opt-sandbox',
    'dr-opt-proxy',
    'dr-opt-codex-path',
    'dr-opt-model',
    'dr-opt-effort',
    'dr-opt-timeout',
    'dr-opt-max-rounds',
    'dr-opt-max-files',
    'dr-opt-max-lines',
    'dr-opt-deny-globs',
    'dr-upd-interval',
    'dr-upd-repo',
  ] as const;

  function snapshotNonRoutingForm(): string {
    const snap: Record<string, boolean | string> = {};
    for (const id of NON_ROUTING_CHECKBOX_IDS) {
      const el = $<HTMLInputElement>(id);
      if (el) snap[id] = Boolean(el.checked);
    }
    for (const id of NON_ROUTING_VALUE_IDS) {
      const el = $<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id);
      if (el) snap[id] = String(el.value ?? '');
    }
    return JSON.stringify(snap);
  }

  function hasNonRoutingUnsavedChanges(): boolean {
    if (baselineNonRouting === null) return false;
    return snapshotNonRoutingForm() !== baselineNonRouting;
  }

  function hasUnsavedDraft(): boolean {
    return Boolean(routingController?.hasUnsavedChanges() || hasNonRoutingUnsavedChanges());
  }

  function showRoutingConflict(
    reason: 'mode_switch' | 'save_409_mode' | 'save_409_stale',
    message: string
  ): void {
    pendingConflictReason = reason;
    const box = $('dr-routing-conflict');
    const txt = $('dr-routing-conflict-text');
    if (txt) txt.textContent = message;
    if (box) {
      box.setAttribute('data-conflict', reason);
      box.hidden = false;
    }
  }

  function clearRoutingConflict(): void {
    pendingConflictReason = '';
    const box = $('dr-routing-conflict');
    const txt = $('dr-routing-conflict-text');
    const wasVisible = Boolean(box && !box.hidden);
    const activeEl =
      (shadow as any)?.activeElement ||
      (typeof document !== 'undefined' ? document.activeElement : null);
    const focusInBox = Boolean(
      wasVisible &&
      box &&
      activeEl &&
      (activeEl === box ||
        activeEl === $('dr-btn-routing-reload') ||
        (typeof (box as any).contains === 'function' && (box as any).contains(activeEl)))
    );
    if (txt) txt.textContent = '';
    if (box) {
      box.removeAttribute('data-conflict');
      box.hidden = true;
    }
    if (focusInBox) {
      const target = $<HTMLElement>('dr-btn-refresh-catalog');
      if (target && (target as any).isConnected !== false && typeof target.focus === 'function') {
        try {
          target.focus();
        } catch {
          // 忽略模拟环境聚焦异常
        }
      }
    }
  }

  function fillNonRoutingSettingsForm(settings: any): void {
    const crd = settings?.modules?.catRideDragon || {};
    const setChecked = (id: string, val: boolean) => {
      const el = $<HTMLInputElement>(id);
      if (el) el.checked = Boolean(val);
    };
    const setValue = (id: string, val: unknown) => {
      const el = $<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id);
      if (el) el.value = val === undefined || val === null ? '' : String(val);
    };

    setChecked('dr-opt-global-enabled', settings?.enabled !== false);
    setChecked('dr-opt-enabled', crd.enabled !== false);
    setChecked('dr-opt-auto-inject', crd.autoInjectEnabled !== false);
    setChecked('dr-opt-stop-guard', crd.stopGuardEnabled !== false);
    setChecked('dr-opt-role-switch', Boolean(crd.roleSwitchEnabled));
    setChecked('dr-opt-external-review', Boolean(crd.externalReviewEnabled));
    setValue('dr-opt-executor', crd.defaultExecutor || 'gpt');
    setValue('dr-opt-reviewer', crd.defaultReviewer || 'auto');
    setValue('dr-opt-gemini-model', settings?.geminiModel || 'gemini-3-pro');
    setValue('dr-opt-workspace-mode', crd.defaultWorkspaceMode || 'worktree');
    setValue('dr-opt-sandbox', crd.defaultSandbox || 'workspace-write');
    setValue('dr-opt-proxy', crd.proxyMode || 'inherit_system');
    setValue('dr-opt-codex-path', crd.codexPath || 'codex');
    setValue('dr-opt-model', crd.defaultModel || '');
    setValue('dr-opt-effort', crd.defaultReasoningEffort || '');
    setValue('dr-opt-timeout', crd.timeoutSec ?? 900);
    setValue('dr-opt-max-rounds', crd.maxRounds ?? 3);
    setValue('dr-opt-max-files', crd.maxDiffFiles ?? 25);
    setValue('dr-opt-max-lines', crd.maxDiffLines ?? 1500);
    setChecked('dr-opt-disable-mcp', crd.disableCodexMcp !== false);
    setChecked('dr-opt-hygiene', crd.runHygieneAudit !== false);
    setChecked('dr-opt-auto-delete', Boolean(crd.autoDeleteThreadOnClose));
    setValue('dr-opt-deny-globs', Array.isArray(crd.extraDenyReadGlobs) ? crd.extraDenyReadGlobs.join('\n') : '');
    const au = settings?.autoUpdate || {};
    setChecked('dr-upd-auto-check', au.autoCheckOnStart !== false);
    setChecked('dr-upd-auto-install', Boolean(au.autoInstallOnIdle));
    setValue('dr-upd-interval', au.checkIntervalHours ?? 6);
    setValue('dr-upd-repo', au.repository || DEFAULT_UPDATE_REPOSITORY);
    baselineNonRouting = snapshotNonRoutingForm();
  }

  function fillSettingsForm(
    settings: any,
    gateway: GatewayState = renderedGateway,
    catalog: HostModel[] = modelCatalog
  ): void {
    fillNonRoutingSettingsForm(settings);
    routingController = renderModelRouting(
      shadow,
      settings?.modules?.quotaGuard,
      catalog,
      gateway
    );
  }

  function applyRoutingAndSettingsSync(params: {
    settings?: any;
    gateway?: GatewayState | null;
    modelCatalog?: HostModel[];
    forceOverwriteDraft?: boolean;
  }): { applied: boolean; modeChanged: boolean; draftPreserved: boolean; configVersionChanged: boolean } {
    const hasIncomingGateway = params.gateway !== undefined;
    const nextGateway = hasIncomingGateway
      ? normalizeGatewayState(params.gateway)
      : (hasLoadedState ? renderedGateway : createDefaultNativeGateway());
    const nextCatalog = nextGateway.active
      ? nextGateway.models
      : (Array.isArray(params.modelCatalog)
          ? params.modelCatalog
          : (renderedGateway.active ? [] : modelCatalog));
    const rawSettings = params.settings ?? latestServerSettings ?? renderedSettings;
    const incomingHasModelRouting = Boolean(
      rawSettings?.modules?.quotaGuard?.modelRouting &&
      typeof rawSettings.modules.quotaGuard.modelRouting === 'object'
    );
    let nextSettings = rawSettings;
    if (params.settings && renderedSettings && !hasIncomingGateway) {
      const prevModules = renderedSettings.modules || {};
      const inModules = params.settings.modules || {};
      const nextModules: Record<string, any> = {
        ...prevModules,
        ...inModules,
      };
      if (!incomingHasModelRouting && prevModules.quotaGuard?.modelRouting) {
        nextModules.quotaGuard = prevModules.quotaGuard;
      } else if (prevModules.quotaGuard && inModules.quotaGuard && typeof inModules.quotaGuard === 'object') {
        nextModules.quotaGuard = {
          ...(prevModules.quotaGuard.gatewayRouting && inModules.quotaGuard.gatewayRouting === undefined
            ? { gatewayRouting: prevModules.quotaGuard.gatewayRouting }
            : {}),
          ...inModules.quotaGuard,
        };
      }
      if (prevModules.catRideDragon && inModules.catRideDragon && typeof inModules.catRideDragon === 'object') {
        nextModules.catRideDragon = { ...prevModules.catRideDragon, ...inModules.catRideDragon };
      }
      nextSettings = {
        ...renderedSettings,
        ...params.settings,
        ...(renderedSettings.autoUpdate && params.settings.autoUpdate && typeof params.settings.autoUpdate === 'object'
          ? { autoUpdate: { ...renderedSettings.autoUpdate, ...params.settings.autoUpdate } }
          : {}),
        modules: nextModules,
      };
    }

    if (nextSettings) latestServerSettings = nextSettings;
    if (hasIncomingGateway) {
      latestServerGateway = nextGateway;
    }

    if (!hasLoadedState || params.forceOverwriteDraft) {
      hasLoadedState = true;
      renderedSettings = nextSettings;
      renderedGateway = nextGateway;
      modelCatalog = nextCatalog;
      if (hasIncomingGateway || params.forceOverwriteDraft) {
        clearRoutingConflict();
      }
      if (renderedSettings) {
        fillSettingsForm(renderedSettings, renderedGateway, modelCatalog);
      }
      return { applied: true, modeChanged: false, draftPreserved: false, configVersionChanged: false };
    }

    const prevMode = renderedGateway.mode;
    const nextMode = nextGateway.mode;
    const prevConfigVersion = renderedGateway.configVersion;
    const nextConfigVersion = nextGateway.configVersion;
    const configVersionChanged = Boolean(prevConfigVersion && nextConfigVersion && prevConfigVersion !== nextConfigVersion);
    const routingDraft = routingController?.readDraft();
    const dirtyRouting = Boolean(routingDraft?.hasChanges);
    const dirtyNonRouting = hasNonRoutingUnsavedChanges();
    const dirty = dirtyRouting || dirtyNonRouting;

    if (nextMode !== prevMode) {
      if (!dirty) {
        renderedSettings = nextSettings;
        renderedGateway = nextGateway;
        modelCatalog = nextCatalog;
        clearRoutingConflict();
        if (renderedSettings) {
          fillSettingsForm(renderedSettings, renderedGateway, modelCatalog);
        }
        return { applied: true, modeChanged: true, draftPreserved: false, configVersionChanged };
      }
      const nextLabel = nextMode === 'gateway' ? '网关模式' : '原生模式';
      const prevLabel = prevMode === 'gateway' ? '网关模式' : '原生模式';
      showRoutingConflict(
        'mode_switch',
        `检测到宿主连接模式已切换为${nextLabel}（当前草稿基于${prevLabel}）。已完整保护你的未保存草稿，请重新核对后点击「重新加载最新状态」切换视图。`
      );
      return { applied: false, modeChanged: true, draftPreserved: true, configVersionChanged };
    }

    // 同模式刷新：若无未保存草稿则整单刷新；若有未保存草稿则仅保留真实脏段草稿并同步最新三态/目录
    if (!dirty) {
      renderedSettings = nextSettings;
      if (hasIncomingGateway) {
        renderedGateway = nextGateway;
        modelCatalog = nextCatalog;
        clearRoutingConflict();
      }
      if (renderedSettings) {
        fillSettingsForm(renderedSettings, renderedGateway, modelCatalog);
      }
      return { applied: true, modeChanged: false, draftPreserved: false, configVersionChanged };
    }

    renderedSettings = nextSettings || renderedSettings;
    if (hasIncomingGateway) {
      renderedGateway = nextGateway;
      modelCatalog = nextCatalog;
    }
    if (!dirtyNonRouting && renderedSettings) {
      fillNonRoutingSettingsForm(renderedSettings);
    }
    if (renderedSettings && (hasIncomingGateway || incomingHasModelRouting)) {
      routingController = renderModelRouting(
        shadow,
        renderedSettings?.modules?.quotaGuard,
        modelCatalog,
        renderedGateway,
        dirtyRouting ? { draft: routingDraft } : undefined
      );
    }
    if (hasIncomingGateway && pendingConflictReason !== '') {
      clearRoutingConflict();
    }
    return { applied: true, modeChanged: false, draftPreserved: true, configVersionChanged };
  }

  function resetRunsRefreshUi(): void {
    if (runsDelayTimer) {
      clearTimeout(runsDelayTimer);
      runsDelayTimer = null;
    }
    const runsLoading = $('dr-runs-loading');
    if (runsLoading) runsLoading.hidden = true;
  }

  function resetCatalogRefreshUi(): void {
    if (catalogDelayTimer) {
      clearTimeout(catalogDelayTimer);
      catalogDelayTimer = null;
    }
    const loadingEl = $('dr-routing-loading');
    if (loadingEl) loadingEl.hidden = true;
    const btn = $<HTMLButtonElement>('dr-btn-refresh-catalog');
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }

  function renderDoctorResult(doc: any): void {
    const kv = $('dr-doctor-kv');
    const body = $('dr-doctor-body');
    const empty = $('dr-doctor-empty');
    const errBox = $('dr-doctor-error');
    const loading = $('dr-doctor-loading');
    const guidanceWrap = $('dr-doctor-guidance-wrap');
    const guidanceList = $('dr-doctor-guidance');
    if (!kv || !body || !empty || !errBox || !loading) return;

    loading.hidden = true;
    empty.hidden = true;
    errBox.hidden = true;
    body.hidden = false;
    clearElement(kv);

    const rows: [string, string][] = [
      ['Node 运行时', doc?.nodeVersion || '未检测到'],
      ['Git 版本', doc?.gitVersion || '未检测到'],
      ['Codex CLI', doc?.codexFound ? (doc?.codexVersion || '已找到') : '未检测到'],
      ['Codex 登录态', translateLoginStatus(doc?.loginStatus || '')],
      ['代理模式', doc?.proxyMode || 'inherit_system'],
      ['派工就绪态', doc?.dispatchReady === true ? '可派工' : (doc?.dispatchReason || (doc?.ok ? '基础环境正常' : '未就绪'))],
    ];
    for (const [label, value] of rows) {
      const card = document.createElement('div');
      card.className = 'dr-kv-item';
      const l = document.createElement('span');
      l.className = 'dr-kv-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'dr-kv-value';
      v.textContent = value;
      card.appendChild(l);
      card.appendChild(v);
      kv.appendChild(card);
    }

    const tips = [
      ...(Array.isArray(doc?.warnings) ? doc.warnings : []),
      ...(Array.isArray(doc?.guidance) ? doc.guidance : []),
      ...(doc?.reviewWarning ? [doc.reviewWarning] : []),
    ].filter(Boolean);

    if (guidanceWrap && guidanceList) {
      clearElement(guidanceList);
      if (tips.length > 0) {
        guidanceWrap.hidden = false;
        for (const tip of tips) {
          const li = document.createElement('li');
          li.textContent = String(tip);
          guidanceList.appendChild(li);
        }
      } else {
        guidanceWrap.hidden = true;
      }
    }
  }

  function renderRunsTable(): void {
    const tbody = $('dr-runs-tbody');
    const wrap = $('dr-runs-table-wrap');
    const empty = $('dr-runs-empty');
    const emptyText = $('dr-runs-empty-text');
    const clearBtn = $('dr-btn-runs-clear-filter');
    if (!tbody || !wrap || !empty || !emptyText || !clearBtn) return;

    const q = searchQuery.trim().toLowerCase();
    const filtered = cachedRuns.filter((r) => {
      const st = String(r?.status ?? r?.state ?? '');
      if (activeFilter === 'pending' && !PENDING_STATES.has(st)) return false;
      if (activeFilter === 'running' && st !== 'RUNNING') return false;
      if (activeFilter === 'closed' && !CLOSED_STATES.has(st)) return false;
      if (activeFilter === 'error' && !ERROR_STATES.has(st)) return false;
      if (q) {
        const hay = `${r?.runId || ''} ${st} ${r?.wsHash || ''} ${r?.workspaceMode || ''} ${r?.executor || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    clearElement(tbody);
    if (filtered.length === 0) {
      wrap.hidden = true;
      empty.hidden = false;
      const isFiltered = activeFilter !== 'all' || Boolean(q);
      emptyText.textContent = isFiltered
        ? '当前筛选条件下没有匹配的运行记录。'
        : '当前还没有任何龙骑士运行记录。';
      clearBtn.hidden = !isFiltered;
      return;
    }

    empty.hidden = true;
    wrap.hidden = false;

    for (const run of filtered) {
      const tr = document.createElement('tr');

      const tdId = document.createElement('th');
      tdId.setAttribute('scope', 'row');
      tdId.className = 'dr-mono';
      tdId.textContent = run.runId || '-';

      const tdState = document.createElement('td');
      const badge = stateBadgeMeta(String(run.status ?? run.state ?? ''));
      const pill = document.createElement('span');
      pill.className = `dr-pill ${badge.cls}`;
      const dot = document.createElement('span');
      dot.className = 'dr-dot';
      dot.setAttribute('aria-hidden', 'true');
      const txt = document.createElement('span');
      txt.textContent = badge.label;
      pill.appendChild(dot);
      pill.appendChild(txt);
      tdState.appendChild(pill);

      const tdMode = document.createElement('td');
      tdMode.textContent = run.workspaceMode || '-';

      const tdRound = document.createElement('td');
      tdRound.className = 'dr-mono';
      tdRound.textContent = `${run.round ?? run.currentRound ?? 1}/${run.maxRounds || '-'}`;

      const tdRole = document.createElement('td');
      tdRole.textContent = run.executor ? `${run.executor} / ${run.reviewer || 'auto'}` : '-';

      const tdWs = document.createElement('td');
      tdWs.className = 'dr-mono';
      tdWs.textContent = run.wsHash || '-';

      const tdTime = document.createElement('td');
      tdTime.className = 'dr-mono';
      tdTime.textContent = formatTs(run.updatedAt);

      tr.appendChild(tdId);
      tr.appendChild(tdState);
      tr.appendChild(tdMode);
      tr.appendChild(tdRound);
      tr.appendChild(tdRole);
      tr.appendChild(tdWs);
      tr.appendChild(tdTime);
      tbody.appendChild(tr);
    }
  }

  async function refreshStateAndRuns(opts: { forceOverwriteDraft?: boolean } = {}): Promise<void> {
    const seq = ++routingSyncSeq;
    const baseUpdateSeq = updateStateSeq;
    const runsLoading = $('dr-runs-loading');
    const runsErr = $('dr-runs-error');

    resetRunsRefreshUi();
    resetCatalogRefreshUi();
    runsDelayTimer = setTimeout(() => {
      if (!unmounted && seq === routingSyncSeq && runsLoading) runsLoading.hidden = false;
    }, 180);

    try {
      const [stateData, runsDetail, runsSummary] = await Promise.all([
        options.callHost('panel.getState', {}),
        options.callHost('panel.catRideDragonRuns', { limit: 30 }),
        options.callHost('panel.catRideDragonRuns', { summaryOnly: true, limit: 20 }),
      ]);
      if (unmounted || seq !== routingSyncSeq) return;
      resetRunsRefreshUi();
      resetCatalogRefreshUi();
      if (runsErr) runsErr.hidden = true;

      cachedRuns = Array.isArray(runsDetail?.runs) ? runsDetail.runs : [];
      cachedRunsMeta = {
        complete: runsDetail?.complete !== false && runsSummary?.summary?.complete !== false,
        truncated: Boolean(runsDetail?.truncated) || (Number(runsDetail?.totalAll || 0) > cachedRuns.length),
        totalAll: Number(runsDetail?.totalAll || cachedRuns.length),
      };
      renderTelemetry(stateData, runsSummary);
      if (updateStateSeq === baseUpdateSeq && updateBusyMode === null) {
        if (stateData?.updateState) {
          const nextUpdate = stateData.updateState;
          const pendingToVer = String(nextUpdate?.pendingReleaseNotes?.toVersion || '').trim();
          const isRestartFallback =
            nextUpdate.status === 'completed' &&
            nextUpdate.restarted === false &&
            nextUpdate.needsManualRefresh === true;
          const suppressAutoModal =
            (!isRestartFallback && willSelfRestartPending) ||
            (nextUpdate.status === 'completed' &&
              (nextUpdate.needsManualRefresh === false ||
                (nextUpdate.restarted === true && nextUpdate.needsManualRefresh !== true)) &&
              Boolean(pendingToVer) &&
              Boolean(runningPluginVersion) &&
              runningPluginVersion !== pendingToVer);
          applyUpdateState(nextUpdate, { allowAutoModal: !suppressAutoModal });
        } else {
          renderUpdateState(cachedUpdateState);
        }
      }

      const incomingCatalog = Array.isArray(stateData?.modelCatalog) ? stateData.modelCatalog : [];
      const syncResult = applyRoutingAndSettingsSync({
        settings: stateData?.settings,
        gateway: stateData?.gateway !== undefined ? stateData.gateway : null,
        modelCatalog: incomingCatalog,
        forceOverwriteDraft: Boolean(opts.forceOverwriteDraft),
      });
      renderTrustedList(stateData?.trustedWorkspaces || [], stateData?.doctorWorkspaces || []);
      renderRunsTable();
      if (syncResult.modeChanged && syncResult.draftPreserved) {
        showToast('检测到宿主连接模式已变更，已保护未保存草稿，请重新核对后再切换。', 'neutral');
      } else if (syncResult.draftPreserved && syncResult.configVersionChanged) {
        showToast('宿主网关配置已更新，已保留你的未保存草稿，请核对各角色绑定状态后再保存。', 'neutral');
      } else if (!cachedRunsMeta.complete || cachedRunsMeta.truncated) {
        showToast(
          !cachedRunsMeta.complete
            ? '部分历史运行记录未能完整扫描，顶部计数为已扫描下界，请用 CLI status --run 核实。'
            : `近期运行表已截断展示前 ${cachedRuns.length} 条（共 ${cachedRunsMeta.totalAll} 条）。`
        );
      }
    } catch (err: any) {
      if (unmounted || seq !== routingSyncSeq) return;
      resetRunsRefreshUi();
      resetCatalogRefreshUi();
      const wrap = $('dr-runs-table-wrap');
      const empty = $('dr-runs-empty');
      if (wrap) wrap.hidden = true;
      if (empty) empty.hidden = true;
      if (runsErr) {
        runsErr.hidden = false;
        const msg = $('dr-runs-error-text');
        if (msg) msg.textContent = `加载状态失败：${err?.message || '未知错误'}`;
      }
      showToast(`加载龙骑士状态失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  async function refreshModelCatalog(): Promise<void> {
    const seq = ++routingSyncSeq;
    const btn = $<HTMLButtonElement>('dr-btn-refresh-catalog');
    const loadingEl = $('dr-routing-loading');
    resetRunsRefreshUi();
    resetCatalogRefreshUi();
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    }
    catalogDelayTimer = setTimeout(() => {
      if (!unmounted && seq === routingSyncSeq && loadingEl) {
        loadingEl.hidden = false;
      }
    }, 180);

    try {
      const res = await options.callHost('panel.refreshModelCatalog', { force: true });
      if (unmounted || seq !== routingSyncSeq) return;
      resetRunsRefreshUi();
      resetCatalogRefreshUi();

      const nextGateway = res?.gateway !== undefined ? normalizeGatewayState(res.gateway) : renderedGateway;
      const nextCatalog = nextGateway.active
        ? nextGateway.models
        : (Array.isArray(res?.modelCatalog)
            ? res.modelCatalog
            : (Array.isArray(res?.catalog?.models) ? res.catalog.models : (renderedGateway.active ? [] : modelCatalog)));

      const syncResult = applyRoutingAndSettingsSync({
        settings: res?.settings,
        gateway: res?.gateway !== undefined ? nextGateway : undefined,
        modelCatalog: nextCatalog,
        forceOverwriteDraft: false,
      });

      if (syncResult.modeChanged && syncResult.draftPreserved) {
        showToast('检测到宿主连接模式已变更，已保护未保存草稿，请重新核对后再切换。', 'neutral');
      } else if (nextGateway.active && nextGateway.stale && nextGateway.failed) {
        showToast('目录刷新失败，已保留同配置旧目录（已过期）。', 'error');
      } else if (nextGateway.active && nextGateway.failed) {
        showToast('网关模型目录暂不可用，仅展示配置已知项并保留历史选择。', 'error');
      } else if (syncResult.modeChanged) {
        showToast(nextGateway.active ? '已切换至网关模式并刷新模型目录。' : '已恢复原生模式并刷新模型目录。', 'ok');
      } else if (syncResult.draftPreserved && syncResult.configVersionChanged) {
        showToast('宿主网关配置已更新，已保留你的未保存草稿，请核对各角色绑定状态后再保存。', 'neutral');
      } else if (syncResult.draftPreserved) {
        showToast('已刷新模型目录并保留当前未保存草稿。', 'ok');
      } else {
        showToast('已刷新模型目录。', 'ok');
      }
    } catch (err: any) {
      if (unmounted || seq !== routingSyncSeq) return;
      resetCatalogRefreshUi();
      showToast(`刷新模型目录失败：${err?.message || '未知错误'}`, 'error');
    } finally {
      if (!unmounted && seq === routingSyncSeq) {
        resetCatalogRefreshUi();
      }
    }
  }

  async function runDoctorCheck(): Promise<void> {
    const seq = ++doctorSeq;
    const loading = $('dr-doctor-loading');
    const empty = $('dr-doctor-empty');
    const errBox = $('dr-doctor-error');
    const body = $('dr-doctor-body');
    const btnTop = $<HTMLButtonElement>('dr-btn-doctor');
    const btnInline = $<HTMLButtonElement>('dr-btn-doctor-inline');

    if (btnTop) { btnTop.disabled = true; btnTop.setAttribute('aria-busy', 'true'); }
    if (btnInline) { btnInline.disabled = true; btnInline.setAttribute('aria-busy', 'true'); }
    if (errBox) errBox.hidden = true;

    if (doctorDelayTimer) clearTimeout(doctorDelayTimer);
    doctorDelayTimer = setTimeout(() => {
      if (!unmounted && seq === doctorSeq && loading) {
        if (empty) empty.hidden = true;
        loading.hidden = false;
      }
    }, 180);

    try {
      const sel = $<HTMLSelectElement>('dr-doctor-ws');
      const workspaceKey = sel?.value || '';
      const res = await options.callHost('panel.catRideDragonDoctor', workspaceKey ? { workspaceKey } : {}, 20000);
      if (unmounted || seq !== doctorSeq) return;
      if (doctorDelayTimer) clearTimeout(doctorDelayTimer);
      if (res?.busy) {
        showToast('已有体检任务正在运行，请稍后再试。');
        if (loading) loading.hidden = true;
        if (body && body.hidden && empty) empty.hidden = false;
      } else {
        renderDoctorResult(res);
        setTab('overview');
        showToast('环境体检已完成。', res?.ok ? 'ok' : 'neutral');
      }
    } catch (err: any) {
      if (unmounted || seq !== doctorSeq) return;
      if (doctorDelayTimer) clearTimeout(doctorDelayTimer);
      if (loading) loading.hidden = true;
      if (body) body.hidden = true;
      if (empty) empty.hidden = true;
      if (errBox) {
        errBox.hidden = false;
        const txt = $('dr-doctor-error-text');
        if (txt) txt.textContent = `体检失败：${err?.message || '无法连接龙骑士后台服务'}`;
      }
    } finally {
      if (!unmounted) {
        if (btnTop) { btnTop.disabled = false; btnTop.removeAttribute('aria-busy'); }
        if (btnInline) { btnInline.disabled = false; btnInline.removeAttribute('aria-busy'); }
      }
    }
  }

  async function handleSaveSettings(ev: Event): Promise<void> {
    ev.preventDefault();

    // 保存前模式/冲突校验：若已知宿主已切换模式或存在未核销的 409 冲突，拒绝直接覆写并完整保留草稿
    if (
      pendingConflictReason === 'mode_switch' ||
      pendingConflictReason === 'save_409_mode' ||
      (hasLoadedState && latestServerGateway.mode !== renderedGateway.mode)
    ) {
      const serverMode = latestServerGateway.mode !== renderedGateway.mode
        ? latestServerGateway.mode
        : (renderedGateway.mode === 'gateway' ? 'native' : 'gateway');
      const actualLabel = serverMode === 'gateway' ? '网关模式' : '原生模式';
      const draftLabel = renderedGateway.mode === 'gateway' ? '网关模式' : '原生模式';
      showRoutingConflict(
        pendingConflictReason === 'save_409_mode' ? 'save_409_mode' : 'mode_switch',
        `保存已阻止：宿主连接模式已切换为${actualLabel}，当前未保存草稿基于${draftLabel}。已完整保留草稿，请重新核对后点击「重新加载最新状态」。`
      );
      showToast('连接模式已变更，已阻止跨模式保存并保留未保存草稿，请先重新核对并刷新。', 'error');
      return;
    }

    if (
      pendingConflictReason === 'save_409_stale' ||
      (
        hasLoadedState &&
        renderedGateway.mode === 'gateway' &&
        latestServerGateway.mode === 'gateway' &&
        Boolean(renderedGateway.configVersion) &&
        Boolean(latestServerGateway.configVersion) &&
        latestServerGateway.configVersion !== renderedGateway.configVersion
      )
    ) {
      showRoutingConflict(
        'save_409_stale',
        '保存已阻止：宿主网关配置版本已过期。已完整保留你的未保存草稿，请点击「刷新模型目录」核对最新档位状态后保存，或点击「重新加载最新状态」。'
      );
      showToast('宿主网关配置版本已变更，已阻止保存并保留未保存草稿，请先刷新模型目录核对后再保存。', 'error');
      return;
    }

    const saveBtn = $<HTMLButtonElement>('dr-btn-save-settings');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.setAttribute('aria-busy', 'true');
    }

    const readChecked = (id: string) => Boolean($<HTMLInputElement>(id)?.checked);
    const readVal = (id: string) => ($<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id)?.value || '').trim();
    const denyGlobs = readVal('dr-opt-deny-globs')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const routingPatch = routingController?.readPatch();
    let quotaGuardPatch: Record<string, unknown> | undefined;
    if (routingPatch) {
      if (routingPatch.mode === 'gateway') {
        const qg: Record<string, unknown> = {};
        if (routingPatch.gatewayRouting) qg.gatewayRouting = routingPatch.gatewayRouting;
        if (routingPatch.modelRouting) qg.modelRouting = routingPatch.modelRouting;
        if (Object.keys(qg).length > 0) quotaGuardPatch = qg;
      } else if (routingPatch.modelRouting) {
        quotaGuardPatch = { modelRouting: routingPatch.modelRouting };
      }
    }

    const rawIntervalStr = readVal('dr-upd-interval');
    const parsedInterval = rawIntervalStr ? Number(rawIntervalStr) : NaN;
    const checkIntervalHours = Number.isFinite(parsedInterval)
      ? Math.max(1, Math.min(168, Math.floor(parsedInterval)))
      : 6;
    const payload = {
      enabled: readChecked('dr-opt-global-enabled'),
      geminiModel: readVal('dr-opt-gemini-model') || 'gemini-3-pro',
      autoUpdate: {
        autoCheckOnStart: readChecked('dr-upd-auto-check'),
        autoInstallOnIdle: readChecked('dr-upd-auto-install'),
        checkIntervalHours,
        repository: readVal('dr-upd-repo') || DEFAULT_UPDATE_REPOSITORY,
      },
      modules: {
        ...(quotaGuardPatch ? { quotaGuard: quotaGuardPatch } : {}),
        catRideDragon: {
          enabled: readChecked('dr-opt-enabled'),
          autoInjectEnabled: readChecked('dr-opt-auto-inject'),
          stopGuardEnabled: readChecked('dr-opt-stop-guard'),
          roleSwitchEnabled: readChecked('dr-opt-role-switch'),
          externalReviewEnabled: readChecked('dr-opt-external-review'),
          defaultExecutor: readVal('dr-opt-executor') || 'gpt',
          defaultReviewer: readVal('dr-opt-reviewer') || 'auto',
          defaultWorkspaceMode: readVal('dr-opt-workspace-mode') || 'worktree',
          defaultSandbox: readVal('dr-opt-sandbox') || 'workspace-write',
          proxyMode: readVal('dr-opt-proxy') || 'inherit_system',
          codexPath: readVal('dr-opt-codex-path') || 'codex',
          defaultModel: readVal('dr-opt-model'),
          defaultReasoningEffort: readVal('dr-opt-effort'),
          timeoutSec: Number(readVal('dr-opt-timeout')) || 900,
          maxRounds: Number(readVal('dr-opt-max-rounds')) || 3,
          maxDiffFiles: Number(readVal('dr-opt-max-files')) || 25,
          maxDiffLines: Number(readVal('dr-opt-max-lines')) || 1500,
          disableCodexMcp: readChecked('dr-opt-disable-mcp'),
          runHygieneAudit: readChecked('dr-opt-hygiene'),
          autoDeleteThreadOnClose: readChecked('dr-opt-auto-delete'),
          extraDenyReadGlobs: denyGlobs,
        },
      },
    };

    const saveParams: Record<string, unknown> = { settings: payload };
    if (hasLoadedState) {
      saveParams.expectedMode = renderedGateway.mode;
      if (renderedGateway.configVersion) {
        saveParams.expectedConfigVersion = renderedGateway.configVersion;
      }
    }

    // 递增统一序号，避免保存前启动的旧刷新响应在保存期间覆写草稿、加载态或冲突提示
    const seq = ++routingSyncSeq;
    resetRunsRefreshUi();
    resetCatalogRefreshUi();

    try {
      const res = await options.callHost('panel.saveSettings', saveParams);
      if (unmounted || seq !== routingSyncSeq) return;
      routingSyncSeq += 1;
      resetRunsRefreshUi();
      resetCatalogRefreshUi();
      const prevWasGateway = renderedGateway.active;
      const nextGateway = res?.gateway !== undefined ? normalizeGatewayState(res.gateway) : renderedGateway;
      const nextCatalog = nextGateway.active
        ? nextGateway.models
        : (prevWasGateway ? [] : modelCatalog);
      if (res?.settings) {
        applyRoutingAndSettingsSync({
          settings: res.settings,
          gateway: nextGateway,
          modelCatalog: nextCatalog,
          forceOverwriteDraft: true,
        });
        renderTelemetry({ settings: res.settings });
      }
      if (!nextGateway.active && prevWasGateway) {
        void refreshStateAndRuns();
      }
      const pausedCount = nextGateway.active && Array.isArray(nextGateway.pausedRoles)
        ? nextGateway.pausedRoles.length
        : 0;
      showToast(
        pausedCount > 0
          ? `配置已保存并立即生效（当前有 ${pausedCount} 个角色处于暂停派工状态）。`
          : '配置已保存并立即生效。',
        'ok'
      );
    } catch (err: any) {
      if (unmounted || seq !== routingSyncSeq) return;
      const code = String(err?.code || '');
      const isModeMismatch = code === 'GATEWAY_MODE_MISMATCH';
      const isConfigStale = code === 'GATEWAY_CONFIG_STALE';
      const isConflict409 = isModeMismatch || isConfigStale;
      if (isConflict409) {
        // 409 冲突必须完整保留用户未保存草稿，绝不覆写表单控件
        if (isModeMismatch) {
          if (err?.actualMode === 'gateway' || err?.actualMode === 'native') {
            latestServerGateway = {
              ...latestServerGateway,
              mode: err.actualMode,
              active: err.actualMode === 'gateway',
            };
          }
          const actualLabel = err?.actualMode === 'gateway'
            ? '网关模式'
            : (err?.actualMode === 'native' ? '原生模式' : '新连接模式');
          const expectedLabel = (err?.expectedMode || renderedGateway.mode) === 'gateway' ? '网关模式' : '原生模式';
          showRoutingConflict(
            'save_409_mode',
            `保存未写入（409 模式不匹配）：宿主已切换为${actualLabel}，与当前表单的${expectedLabel}不一致。已完整保留你的未保存草稿，请重新核对后点击「重新加载最新状态」。`
          );
          showToast('保存冲突：宿主连接模式已变更，已保留未保存草稿，请重新核对并刷新。', 'error');
        } else {
          if (typeof err?.actualConfigVersion === 'string' && err.actualConfigVersion) {
            latestServerGateway = {
              ...latestServerGateway,
              configVersion: err.actualConfigVersion,
            };
          }
          showRoutingConflict(
            'save_409_stale',
            '保存未写入（409 配置版本已过期）：宿主网关配置已发生变化。已完整保留你的未保存草稿，请点击「刷新模型目录」核对最新档位状态后保存，或点击「重新加载最新状态」。'
          );
          showToast('保存冲突：宿主网关配置版本已变更，已保留未保存草稿，请重新核对并刷新。', 'error');
        }
      } else {
        showToast(`保存配置失败：${err?.message || '未知错误'}`, 'error');
      }
    } finally {
      if (!unmounted && saveBtn) {
        saveBtn.disabled = false;
        saveBtn.removeAttribute('aria-busy');
      }
    }
  }

  async function addWorkspaceTrust(): Promise<void> {
    const pathInput = $<HTMLInputElement>('dr-trust-path');
    const noteInput = $<HTMLInputElement>('dr-trust-note');
    const workspace = (pathInput?.value || '').trim();
    const note = (noteInput?.value || '').trim();
    if (!workspace) {
      showToast('请先输入需要授权的工作区绝对路径。', 'error');
      pathInput?.focus();
      return;
    }
    try {
      const res = await options.callHost('panel.trustWorkspace', { workspace, note, revoke: false });
      if (unmounted) return;
      if (res?.ok) {
        if (pathInput) pathInput.value = '';
        if (noteInput) noteInput.value = '';
        renderTrustedList(res.trustedWorkspaces || [], res.doctorWorkspaces);
        showToast('已授权信任该工作区。', 'ok');
      } else {
        showToast(res?.message || '授权工作区失败。', 'error');
      }
    } catch (err: any) {
      if (!unmounted) showToast(`授权失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  async function revokeWorkspaceTrust(wsHash: string): Promise<void> {
    try {
      const res = await options.callHost('panel.trustWorkspace', { wsHash, revoke: true });
      if (unmounted) return;
      if (Array.isArray(res?.trustedWorkspaces)) {
        renderTrustedList(res.trustedWorkspaces, res.doctorWorkspaces);
      }
      if (res?.ok) {
        showToast('已撤销该工作区信任授权。', 'ok');
      } else {
        showToast(res?.message || '撤销工作区信任失败。', 'error');
      }
    } catch (err: any) {
      if (!unmounted) showToast(`撤销失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  async function exportDiagnostics(): Promise<void> {
    try {
      const res = await options.callHost('panel.exportDiagnostics', {});
      if (unmounted) return;
      latestDiagJson = JSON.stringify(res?.diagnostics || res, null, 2);
      const wrap = $('dr-diag-preview-wrap');
      const pre = $('dr-diag-preview');
      if (pre) pre.textContent = latestDiagJson;
      if (wrap) wrap.hidden = false;
      showToast('已生成脱敏诊断摘要。', 'ok');
    } catch (err: any) {
      if (!unmounted) showToast(`导出诊断失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  async function handleCheckUpdate(): Promise<void> {
    if (updateBusyMode !== null || ACTIVE_UPDATE_STATUSES.has(String(cachedUpdateState?.status || ''))) return;
    const seq = ++updateReqSeq;
    const baseUpdateSeq = updateStateSeq;
    updateBusyMode = 'checking';
    syncUpdateButtons();

    const loadingEl = $('dr-upd-loading');
    const loadingText = $('dr-upd-loading-text');
    if (updateDelayTimer) clearTimeout(updateDelayTimer);
    updateDelayTimer = setTimeout(() => {
      if (!unmounted && seq === updateReqSeq && loadingEl) {
        if (loadingText) loadingText.textContent = '正在连接发行仓库检查更新...';
        loadingEl.hidden = false;
      }
    }, 180);

    try {
      const res = await options.callHost('panel.checkUpdate', { force: true }, 30000);
      if (unmounted || seq !== updateReqSeq) return;
      if (updateDelayTimer) {
        clearTimeout(updateDelayTimer);
        updateDelayTimer = null;
      }
      if (loadingEl) loadingEl.hidden = true;
      updateBusyMode = null;

      const latestStatus = String(cachedUpdateState?.status || '');
      const supersededByCompleted = updateStateSeq > baseUpdateSeq && latestStatus === 'completed';
      const supersededByInstallActive = updateStateSeq > baseUpdateSeq && INSTALL_ACTIVE_STATUSES.has(latestStatus);
      if (!supersededByCompleted && !supersededByInstallActive) {
        if (res?.updateState) {
          dismissedBannerVersion = '';
          updateStateSeq += 1;
          applyUpdateState(res.updateState, { allowAutoModal: false });
          const st = res.updateState.status;
          if (st === 'available' && res.updateState.latestVersion) {
            showToast(`发现新版本 v${res.updateState.latestVersion}。`, 'ok');
          } else if (st === 'current') {
            showToast(`当前已是最新版本（v${res.updateState.currentVersion || currentPluginVersion}）。`, 'ok');
          } else if (st === 'fork-source-blocked' || st === 'invalid-config' || st === 'failed') {
            showToast(res.updateState.error || '更新检查受阻，请查看下方状态说明。', 'error');
          } else if (st === 'rate-limited' || st === 'unsupported-release') {
            showToast(res.updateState.error || '更新检查暂不可用，请查看下方说明。', 'neutral');
          } else if (!ACTIVE_UPDATE_STATUSES.has(st)) {
            showToast('更新检查已完成。');
          }
        }
      }
    } catch (err: any) {
      if (unmounted || seq !== updateReqSeq) return;
      if (updateDelayTimer) {
        clearTimeout(updateDelayTimer);
        updateDelayTimer = null;
      }
      if (loadingEl) loadingEl.hidden = true;
      updateBusyMode = null;
      const errMsg = err?.message || '无法连接龙骑士更新服务';
      const latestStatus = String(cachedUpdateState?.status || '');
      const supersededByCompleted = updateStateSeq > baseUpdateSeq && latestStatus === 'completed';
      const supersededByInstallActive = updateStateSeq > baseUpdateSeq && INSTALL_ACTIVE_STATUSES.has(latestStatus);
      if (!supersededByCompleted && !supersededByInstallActive) {
        updateStateSeq += 1;
        applyUpdateState(
          {
            ...(cachedUpdateState || { currentVersion: currentPluginVersion }),
            status: 'failed',
            error: errMsg,
          },
          { allowAutoModal: false }
        );
      }
      if (!supersededByCompleted) {
        showToast(`检查更新失败：${errMsg}`, 'error');
      }
    } finally {
      if (!unmounted && seq === updateReqSeq) {
        if (updateDelayTimer) {
          clearTimeout(updateDelayTimer);
          updateDelayTimer = null;
        }
        if (loadingEl) loadingEl.hidden = true;
        updateBusyMode = null;
        syncUpdateButtons();
      }
    }
  }

  async function handleApplyUpdate(): Promise<void> {
    if (updateBusyMode !== null || ACTIVE_UPDATE_STATUSES.has(String(cachedUpdateState?.status || ''))) return;
    const seq = ++updateReqSeq;
    const baseUpdateSeq = updateStateSeq;
    updateBusyMode = 'installing';
    syncUpdateButtons();

    const loadingEl = $('dr-upd-loading');
    const loadingText = $('dr-upd-loading-text');
    if (updateDelayTimer) clearTimeout(updateDelayTimer);
    updateDelayTimer = setTimeout(() => {
      if (!unmounted && seq === updateReqSeq && loadingEl) {
        if (loadingText) loadingText.textContent = '正在下载、校验并原子安装新版本...';
        loadingEl.hidden = false;
      }
    }, 180);

    try {
      const res = await options.callHost('panel.applyUpdate', { force: false }, 60000);
      if (unmounted || seq !== updateReqSeq) return;
      if (updateDelayTimer) {
        clearTimeout(updateDelayTimer);
        updateDelayTimer = null;
      }
      if (loadingEl) loadingEl.hidden = true;
      updateBusyMode = null;

      const restarting = Boolean(res?.willSelfRestart);
      const resStatus = String(res?.updateState?.status || '');
      const latestStatus = String(cachedUpdateState?.status || '');
      const supersededByCompleted = updateStateSeq > baseUpdateSeq && latestStatus === 'completed';
      const supersededByInstallActive = updateStateSeq > baseUpdateSeq && INSTALL_ACTIVE_STATUSES.has(latestStatus);
      const isOwnCompletedRes = restarting || Boolean(res?.ok && res?.applied);
      const isSyncedCompletedRes = !supersededByCompleted && resStatus === 'completed';
      const isTerminalFailureRes = APPLY_TERMINAL_FAILURE_STATUSES.has(resStatus);
      const shouldSkipStateApply =
        !isOwnCompletedRes &&
        !isSyncedCompletedRes &&
        (supersededByCompleted || (supersededByInstallActive && !isTerminalFailureRes));

      if (res?.updateState) {
        if (!shouldSkipStateApply) {
          updateStateSeq += 1;
          const mergedState =
            !res?.ok && res?.error && !res.updateState.error && resStatus !== 'completed'
              ? { ...res.updateState, error: res.error }
              : res.updateState;
          applyUpdateState(
            mergedState,
            isOwnCompletedRes
              ? {
                  allowAutoModal: Boolean(res?.ok && res?.applied && !restarting),
                  willSelfRestart: restarting,
                }
              : { allowAutoModal: false }
          );
        }
      } else if (restarting) {
        updateStateSeq += 1;
        willSelfRestartPending = true;
        renderUpdateState(cachedUpdateState);
      }

      const effectiveCompleted = supersededByCompleted || String(cachedUpdateState?.status || '') === 'completed';
      if (restarting) {
        showToast('更新安装完成，正在重启新版龙骑士控制台...', 'ok');
      } else if (res?.ok && res?.applied) {
        showToast('更新已安装完成。', 'ok');
      } else if (!effectiveCompleted) {
        if (res?.ok) {
          showToast(res?.error || '当前无需执行更新。', 'neutral');
        } else {
          showToast(res?.error || res?.updateState?.error || '安装更新未完成，请查看状态说明。', 'error');
        }
      }
    } catch (err: any) {
      if (unmounted || seq !== updateReqSeq) return;
      if (updateDelayTimer) {
        clearTimeout(updateDelayTimer);
        updateDelayTimer = null;
      }
      if (loadingEl) loadingEl.hidden = true;
      updateBusyMode = null;
      const errMsg = err?.message || '安装更新失败';
      const latestStatus = String(cachedUpdateState?.status || '');
      const supersededByCompleted = updateStateSeq > baseUpdateSeq && latestStatus === 'completed';
      const supersededByActive = updateStateSeq > baseUpdateSeq && ACTIVE_UPDATE_STATUSES.has(latestStatus);
      if (!supersededByCompleted && !supersededByActive) {
        updateStateSeq += 1;
        applyUpdateState(
          {
            ...(cachedUpdateState || { currentVersion: currentPluginVersion }),
            status: 'failed',
            error: errMsg,
          },
          { allowAutoModal: false }
        );
      }
      if (!supersededByCompleted) {
        showToast(`安装更新失败：${errMsg}`, 'error');
      }
    } finally {
      if (!unmounted && seq === updateReqSeq) {
        if (updateDelayTimer) {
          clearTimeout(updateDelayTimer);
          updateDelayTimer = null;
        }
        if (loadingEl) loadingEl.hidden = true;
        updateBusyMode = null;
        syncUpdateButtons();
      }
    }
  }

  // Event bindings
  const tabButtons = Array.from(shadow.querySelectorAll<HTMLButtonElement>('[data-dr-tab]'));
  tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.drTab) setTab(btn.dataset.drTab);
    });
    btn.addEventListener('keydown', (ev) => {
      let nextIdx = -1;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = tabButtons.length - 1;
      if (nextIdx < 0) return;
      ev.preventDefault();
      const nextBtn = tabButtons[nextIdx];
      if (nextBtn?.dataset.drTab) {
        setTab(nextBtn.dataset.drTab);
        nextBtn.focus();
      }
    });
  });

  shadow.querySelectorAll<HTMLButtonElement>('[data-dr-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      activeFilter = chip.dataset.drFilter || 'all';
      shadow.querySelectorAll<HTMLButtonElement>('[data-dr-filter]').forEach((c) => {
        c.setAttribute('aria-pressed', c === chip ? 'true' : 'false');
      });
      renderRunsTable();
    });
  });

  $('dr-runs-search')?.addEventListener('input', (ev) => {
    searchQuery = (ev.target as HTMLInputElement)?.value || '';
    renderRunsTable();
  });

  $('dr-btn-runs-clear-filter')?.addEventListener('click', () => {
    activeFilter = 'all';
    searchQuery = '';
    const searchEl = $<HTMLInputElement>('dr-runs-search');
    if (searchEl) searchEl.value = '';
    shadow.querySelectorAll<HTMLButtonElement>('[data-dr-filter]').forEach((c) => {
      c.setAttribute('aria-pressed', c.dataset.drFilter === 'all' ? 'true' : 'false');
    });
    renderRunsTable();
  });

  $('dr-btn-doctor')?.addEventListener('click', () => { runDoctorCheck(); });
  $('dr-btn-doctor-inline')?.addEventListener('click', () => { runDoctorCheck(); });
  $('dr-btn-doctor-retry')?.addEventListener('click', () => { runDoctorCheck(); });
  $('dr-btn-refresh')?.addEventListener('click', () => { refreshStateAndRuns(); });
  $('dr-btn-runs-refresh')?.addEventListener('click', () => { refreshStateAndRuns(); });
  $('dr-btn-runs-retry')?.addEventListener('click', () => { refreshStateAndRuns(); });
  $('dr-btn-export-diag')?.addEventListener('click', () => { exportDiagnostics(); });
  $('dr-btn-close-diag')?.addEventListener('click', () => {
    const wrap = $('dr-diag-preview-wrap');
    if (wrap) wrap.hidden = true;
  });
  $('dr-btn-copy-diag')?.addEventListener('click', async () => {
    if (!latestDiagJson) return;
    try {
      await navigator.clipboard.writeText(latestDiagJson);
      showToast('已复制脱敏诊断 JSON 到剪贴板。', 'ok');
    } catch {
      showToast('当前环境不支持自动复制，请手动选中下方文本框复制。');
    }
  });
  $('dr-btn-refresh-catalog')?.addEventListener('click', () => { void refreshModelCatalog(); });
  $('dr-btn-routing-reload')?.addEventListener('click', () => { void refreshStateAndRuns({ forceOverwriteDraft: true }); });
  $('dr-settings-form')?.addEventListener('submit', (ev) => { handleSaveSettings(ev); });
  $('dr-btn-trust-add')?.addEventListener('click', () => { addWorkspaceTrust(); });

  $('dr-version-pill')?.addEventListener('click', () => {
    const triggerEl = $<HTMLButtonElement>('dr-version-pill');
    const pending = cachedUpdateState?.pendingReleaseNotes || null;
    if (pending?.toVersion) {
      autoPromptedReleaseVersion = pending.toVersion;
      void releaseNotesModal.open({
        mode: 'whats-new',
        pending,
        triggerEl,
      });
      return;
    }
    const previewEntry = buildAvailablePreviewEntry(cachedUpdateState);
    void releaseNotesModal.open({
      mode: 'history',
      initialVersion: previewEntry?.version,
      previewEntry,
      triggerEl,
    });
  });

  $('dr-banner-install')?.addEventListener('click', () => { void handleApplyUpdate(); });
  $('dr-banner-notes')?.addEventListener('click', () => {
    const triggerEl = $<HTMLButtonElement>('dr-banner-notes');
    const previewEntry = buildAvailablePreviewEntry(cachedUpdateState);
    void releaseNotesModal.open({
      mode: 'history',
      initialVersion: cachedUpdateState?.latestVersion || previewEntry?.version,
      previewEntry,
      triggerEl,
    });
  });
  $('dr-banner-dismiss')?.addEventListener('click', () => {
    dismissedBannerVersion = String(cachedUpdateState?.latestVersion || '').trim();
    const banner = $('dr-update-banner');
    if (!banner) return;
    const activeEl =
      (shadow as any)?.activeElement ||
      (typeof document !== 'undefined' ? document.activeElement : null);
    const focusInBanner = Boolean(
      activeEl &&
      (activeEl === banner ||
        activeEl === $('dr-banner-dismiss') ||
        activeEl === $('dr-banner-install') ||
        activeEl === $('dr-banner-notes') ||
        (typeof (banner as any).contains === 'function' && (banner as any).contains(activeEl)))
    );
    banner.hidden = true;
    if (focusInBanner) {
      const versionPill = $<HTMLElement>('dr-version-pill');
      if (
        versionPill &&
        (versionPill as any).isConnected !== false &&
        typeof versionPill.focus === 'function'
      ) {
        try {
          versionPill.focus();
        } catch {
          // 忽略模拟环境聚焦异常
        }
      }
    }
  });

  $('dr-btn-check-update')?.addEventListener('click', () => { void handleCheckUpdate(); });
  $('dr-btn-apply-update')?.addEventListener('click', () => { void handleApplyUpdate(); });
  $('dr-btn-release-notes')?.addEventListener('click', () => {
    const triggerEl = $<HTMLButtonElement>('dr-btn-release-notes');
    const previewEntry = buildAvailablePreviewEntry(cachedUpdateState);
    void releaseNotesModal.open({
      mode: 'history',
      previewEntry,
      triggerEl,
    });
  });

  const offSettings = typeof options.onEvent === 'function'
    ? options.onEvent('settings_updated', (payload) => {
        if (unmounted || !payload?.settings) return;
        const incomingGw = payload.gateway !== undefined ? normalizeGatewayState(payload.gateway) : undefined;
        const dirty = hasUnsavedDraft();

        // 生产 Sidecar 广播 settings_updated 可能仅含 { settings } 而无 gateway 字段：从投影 modelRouting 推断模式与版本
        if (incomingGw === undefined && hasLoadedState) {
          const mr = payload.settings?.modules?.quotaGuard?.modelRouting;
          if (mr && typeof mr === 'object') {
            const projectedMode: 'native' | 'gateway' = mr.gateway === true ? 'gateway' : 'native';
            const projectedVer = typeof mr.gatewayConfigVersion === 'string' ? mr.gatewayConfigVersion : '';
            if (projectedMode !== renderedGateway.mode) {
              latestServerSettings = payload.settings;
              latestServerGateway = {
                ...latestServerGateway,
                mode: projectedMode,
                active: projectedMode === 'gateway',
                ...(projectedVer ? { configVersion: projectedVer } : {}),
              };
              renderTelemetry({ settings: payload.settings });
              if (dirty) {
                const nextLabel = projectedMode === 'gateway' ? '网关模式' : '原生模式';
                const prevLabel = renderedGateway.mode === 'gateway' ? '网关模式' : '原生模式';
                showRoutingConflict(
                  'mode_switch',
                  `检测到宿主连接模式已切换为${nextLabel}（当前草稿基于${prevLabel}）。已完整保护你的未保存草稿，请重新核对后点击「重新加载最新状态」。`
                );
              } else {
                void refreshStateAndRuns();
              }
              return;
            }
            if (
              projectedMode === 'gateway' &&
              renderedGateway.mode === 'gateway' &&
              projectedVer &&
              projectedVer !== renderedGateway.configVersion
            ) {
              renderTelemetry({ settings: payload.settings });
              void refreshStateAndRuns();
              return;
            }
          }
        }

        if (dirty) {
          if (incomingGw) {
            latestServerSettings = payload.settings;
            latestServerGateway = incomingGw;
            if (incomingGw.mode !== renderedGateway.mode) {
              const nextLabel = incomingGw.mode === 'gateway' ? '网关模式' : '原生模式';
              const prevLabel = renderedGateway.mode === 'gateway' ? '网关模式' : '原生模式';
              showRoutingConflict(
                'mode_switch',
                `检测到宿主连接模式已切换为${nextLabel}（当前草稿基于${prevLabel}）。已完整保护你的未保存草稿，请重新核对后点击「重新加载最新状态」。`
              );
            } else {
              applyRoutingAndSettingsSync({
                settings: payload.settings,
                gateway: incomingGw,
                modelCatalog: incomingGw.active ? incomingGw.models : modelCatalog,
                forceOverwriteDraft: false,
              });
            }
          } else {
            applyRoutingAndSettingsSync({
              settings: payload.settings,
              gateway: undefined,
              modelCatalog,
              forceOverwriteDraft: false,
            });
          }
          renderTelemetry({ settings: latestServerSettings || payload.settings });
          return;
        }

        const prevWasGateway = renderedGateway.active;
        const nextCatalog = incomingGw
          ? (incomingGw.active ? incomingGw.models : (prevWasGateway ? [] : modelCatalog))
          : modelCatalog;
        applyRoutingAndSettingsSync({
          settings: payload.settings,
          gateway: incomingGw,
          modelCatalog: nextCatalog,
          forceOverwriteDraft: false,
        });
        renderTelemetry({ settings: latestServerSettings || payload.settings });
        if (incomingGw && !incomingGw.active && prevWasGateway) {
          void refreshStateAndRuns();
        }
      })
    : null;

  const offUpdateState = typeof options.onEvent === 'function'
    ? options.onEvent('update_state_changed', (payload) => {
        if (unmounted) return;
        const nextState = payload?.updateState || (payload && typeof payload.status === 'string' ? payload : null);
        if (!nextState) return;
        updateStateSeq += 1;
        const isRestartFallback =
          nextState.status === 'completed' &&
          nextState.restarted === false &&
          nextState.needsManualRefresh === true;
        const suppressAutoModal =
          updateBusyMode === 'installing' ||
          (!isRestartFallback &&
            (willSelfRestartPending ||
              (nextState.status === 'completed' &&
                (nextState.restarted === true || nextState.needsManualRefresh === false))));
        applyUpdateState(nextState, { allowAutoModal: !suppressAutoModal });
      })
    : null;

  setTab(activeTab);
  renderUpdateState(cachedUpdateState);
  refreshStateAndRuns();

  return () => {
    unmounted = true;
    if (toastTimer) clearTimeout(toastTimer);
    if (doctorDelayTimer) clearTimeout(doctorDelayTimer);
    if (runsDelayTimer) clearTimeout(runsDelayTimer);
    if (catalogDelayTimer) clearTimeout(catalogDelayTimer);
    if (updateDelayTimer) clearTimeout(updateDelayTimer);
    if (typeof offSettings === 'function') offSettings();
    if (typeof offUpdateState === 'function') offUpdateState();
    releaseNotesModal.unmount();
  };
}
