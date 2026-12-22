/**
 * 龙骑士（Dragon Rider）独立控制面板前端主控逻辑
 * - 零 innerHTML / outerHTML / insertAdjacentHTML，全部 DOM 经编译期 AST + createElement/textContent 安全构建
 * - 零 emoji，四态完备（Normal / 180ms 防闪烁 Loading / Empty / Error + Retry），递增序号防异步竞态
 */

import { renderModelRouting, type HostModel } from './swarm-routing';

export const APP_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined' ? __DRAGON_RIDER_VERSION__ : '0.4.0';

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
  let stateSeq = 0;
  let doctorSeq = 0;
  let runsSeq = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let doctorDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let runsDelayTimer: ReturnType<typeof setTimeout> | null = null;

  let cachedRuns: any[] = [];
  let modelCatalog: HostModel[] = [];
  let readRoutingChanges: ReturnType<typeof renderModelRouting>;
  let cachedTrusted: any[] = [];
  let cachedDoctorWorkspaces: any[] = [];
  let cachedCoexistence: any = null;
  let cachedRunsMeta = { complete: true, truncated: false, totalAll: 0 };
  let latestDiagJson = '';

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

  function renderTelemetry(stateData: any, runsData?: any): void {
    const crd = stateData?.settings?.modules?.catRideDragon || {};
    const enabled = Boolean(stateData?.settings?.enabled);
    const versionPill = $('dr-version-pill');
    if (versionPill) {
      versionPill.textContent = `v${stateData?.plugin?.version || options.version || APP_VERSION}`;
    }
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

  function fillSettingsForm(settings: any): void {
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
    readRoutingChanges = renderModelRouting(shadow, settings?.modules?.quotaGuard?.modelRouting, modelCatalog);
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

  async function refreshStateAndRuns(): Promise<void> {
    const seq = ++stateSeq;
    const rSeq = ++runsSeq;
    const runsLoading = $('dr-runs-loading');
    const runsErr = $('dr-runs-error');

    if (runsDelayTimer) clearTimeout(runsDelayTimer);
    runsDelayTimer = setTimeout(() => {
      if (!unmounted && rSeq === runsSeq && runsLoading) runsLoading.hidden = false;
    }, 180);

    try {
      const [stateData, runsDetail, runsSummary] = await Promise.all([
        options.callHost('panel.getState', {}),
        options.callHost('panel.catRideDragonRuns', { limit: 30 }),
        options.callHost('panel.catRideDragonRuns', { summaryOnly: true, limit: 20 }),
      ]);
      if (unmounted || seq !== stateSeq) return;
      if (runsDelayTimer) clearTimeout(runsDelayTimer);
      if (runsLoading) runsLoading.hidden = true;
      if (runsErr) runsErr.hidden = true;

      cachedRuns = Array.isArray(runsDetail?.runs) ? runsDetail.runs : [];
      cachedRunsMeta = {
        complete: runsDetail?.complete !== false && runsSummary?.summary?.complete !== false,
        truncated: Boolean(runsDetail?.truncated) || (Number(runsDetail?.totalAll || 0) > cachedRuns.length),
        totalAll: Number(runsDetail?.totalAll || cachedRuns.length),
      };
      renderTelemetry(stateData, runsSummary);
      modelCatalog = Array.isArray(stateData?.modelCatalog) ? stateData.modelCatalog : [];
      fillSettingsForm(stateData?.settings);
      renderTrustedList(stateData?.trustedWorkspaces || [], stateData?.doctorWorkspaces || []);
      renderRunsTable();
      if (!cachedRunsMeta.complete || cachedRunsMeta.truncated) {
        showToast(
          !cachedRunsMeta.complete
            ? '部分历史运行记录未能完整扫描，顶部计数为已扫描下界，请用 CLI status --run 核实。'
            : `近期运行表已截断展示前 ${cachedRuns.length} 条（共 ${cachedRunsMeta.totalAll} 条）。`
        );
      }
    } catch (err: any) {
      if (unmounted || seq !== stateSeq) return;
      if (runsDelayTimer) clearTimeout(runsDelayTimer);
      if (runsLoading) runsLoading.hidden = true;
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

    const modelRouting = readRoutingChanges?.();
    const payload = {
      enabled: readChecked('dr-opt-global-enabled'),
      geminiModel: readVal('dr-opt-gemini-model') || 'gemini-3-pro',
      modules: {
        ...(modelRouting ? { quotaGuard: { modelRouting } } : {}),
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

    try {
      const res = await options.callHost('panel.saveSettings', { settings: payload });
      if (unmounted) return;
      if (res?.settings) {
        fillSettingsForm(res.settings);
        renderTelemetry({ settings: res.settings });
      }
      showToast('配置已保存并立即生效。', 'ok');
    } catch (err: any) {
      if (!unmounted) showToast(`保存配置失败：${err?.message || '未知错误'}`, 'error');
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
  $('dr-settings-form')?.addEventListener('submit', (ev) => { handleSaveSettings(ev); });
  $('dr-btn-trust-add')?.addEventListener('click', () => { addWorkspaceTrust(); });

  const offSettings = typeof options.onEvent === 'function'
    ? options.onEvent('settings_updated', (payload) => {
        if (unmounted || !payload?.settings) return;
        fillSettingsForm(payload.settings);
        renderTelemetry({ settings: payload.settings });
      })
    : null;

  setTab(activeTab);
  refreshStateAndRuns();

  return () => {
    unmounted = true;
    if (toastTimer) clearTimeout(toastTimer);
    if (doctorDelayTimer) clearTimeout(doctorDelayTimer);
    if (runsDelayTimer) clearTimeout(runsDelayTimer);
    if (typeof offSettings === 'function') offSettings();
  };
}
