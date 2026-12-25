/**
 * 龙骑士（Dragon Rider）Swarm 模型路由与网关三态联动视图
 * - 零危险 DOM 注入（仅 createElement / textContent），零 emoji，UTF-8 无 BOM
 * - 严格区分：原生模式（disabled）/ 普通网关（gateway_enabled）/ Magpie 已确认（magpie_confirmed）/ 来源未确认（unconfirmed）
 * - 严格区分三态：目录可用性、桌面列表状态（仅 desktopStatus === 'known' 缺项标「桌面未列出」）、档位绑定态（唯一档位 / 未绑定暂停派工 / 多档冲突暂停派工）
 * - 严格保留网关模型 ID 大小写、无后缀与显式 :none 差异；显示名绝不参与身份比较；绝不渲染或篡改 workflowModel
 */

const ROLES = {
  l1Core: 'L1 攻坚工程师',
  l2Worker: 'L2 实施工程师',
  lightReviewer: '独立代码初审',
  codeReviewer: '独立代码终审',
  visualReviewer: '独立视觉审查',
  fixer: '替补接管（Fixer）',
  monitor: '看门狗（monitor）',
} as const;

const SWITCHES = [
  'requireExplicitSwarmModel',
  'autoFillModelByRoleName',
  'enforceMonitorModel',
  'overrideSubagentFlash',
  'enforceResearchSubagentFlash',
] as const;

const EXPLICIT_TIERS = ['pro', 'flash', 'flash_lite'] as const;

const DEFAULT_GATEWAY_EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};

const TIER_SOURCE_LABELS: Record<string, string> = {
  admin: '管理员',
  env: '环境变量',
  user: '用户配置',
};

const TIER_REASON_LABELS: Record<string, string> = {
  missing: '未配置',
  not_array: '格式非法（非数组）',
  empty: '未绑定',
  multiple_elements: '多值配置已失效',
  invalid_element: '模型标识无效',
};

const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f\s\u200B-\u200F\u202A-\u202E\u2066-\u2069]/;
const GATEWAY_MODEL_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._+-]*)+(?::[A-Za-z0-9][A-Za-z0-9_-]*)?$/;

export type SwitchKey = typeof SWITCHES[number];

export type ModelRouting = Record<SwitchKey, boolean> & {
  gateway?: boolean;
  roles: Record<string, string>;
  researchSubagentModel: string;
  workflowModel?: string;
  readOnlySubagentTypes: string[];
};

export interface GatewayRouting {
  roles: Record<string, string>;
  researchSubagentModel: string;
  workflowModel?: string;
}

export interface QuotaGuardSettings {
  modelRouting?: ModelRouting;
  nativeRouting?: ModelRouting;
  gatewayRouting?: GatewayRouting;
}

export interface HostModel {
  id: string;
  label: string;
  efforts: string[];
}

export interface GatewayTierDetail {
  valid: boolean;
  modelId: string;
  reason: string;
  rawCount: number;
  source: string;
}

export interface GatewayAmbiguousBinding {
  modelId: string;
  tiers: string[];
}

export interface GatewayPausedRole {
  role: string;
  modelId: string;
  status: string;
  reason: string;
  tiers: string[];
}

export interface GatewayState {
  mode: 'native' | 'gateway';
  active: boolean;
  sourceStatus: 'disabled' | 'confirmed' | 'unconfirmed';
  providerStatus: 'none' | 'gateway_enabled' | 'magpie_confirmed' | 'unconfirmed';
  diagnostic: string;
  diagnosticCode: string;
  configVersion: string;
  restartRecommended: boolean;
  tiers: { pro: string; flash: string; flash_lite: string };
  tierDetails?: {
    pro?: GatewayTierDetail;
    flash?: GatewayTierDetail;
    flash_lite?: GatewayTierDetail;
  };
  bound: string[];
  ambiguous: GatewayAmbiguousBinding[];
  desktopStatus: 'known' | 'unknown';
  desktopIds: string[] | null;
  models: HostModel[];
  effortLabels?: Record<string, string>;
  stale: boolean;
  failed: boolean;
  fetchedAt: number;
  defaultModelId: string;
  pausedRoles?: GatewayPausedRole[];
}

export interface RoutingDraftSnapshot {
  mode: 'native' | 'gateway';
  roles: Record<string, string>;
  researchSubagentModel: string;
  switches: Record<SwitchKey, boolean>;
  readOnlySubagentTypesRaw: string;
  hasChanges: boolean;
}

export interface RoutingSavePatch {
  mode: 'native' | 'gateway';
  modelRouting?: Partial<ModelRouting>;
  gatewayRouting?: Partial<GatewayRouting>;
}

export interface RoutingController {
  mode: 'native' | 'gateway';
  readDraft(): RoutingDraftSnapshot;
  readPatch(): RoutingSavePatch | undefined;
  hasUnsavedChanges(): boolean;
}

export interface RenderRoutingOptions {
  draft?: RoutingDraftSnapshot;
  onUserEdit?: () => void;
}

export function createDefaultNativeGateway(): GatewayState {
  return {
    mode: 'native',
    active: false,
    sourceStatus: 'disabled',
    providerStatus: 'none',
    diagnostic: '',
    diagnosticCode: '',
    configVersion: '',
    restartRecommended: false,
    tiers: { pro: '', flash: '', flash_lite: '' },
    tierDetails: {
      pro: { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' },
      flash: { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' },
      flash_lite: { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' },
    },
    bound: [],
    ambiguous: [],
    desktopStatus: 'unknown',
    desktopIds: null,
    models: [],
    effortLabels: { ...DEFAULT_GATEWAY_EFFORT_LABELS },
    stale: false,
    failed: false,
    fetchedAt: 0,
    defaultModelId: '',
    pausedRoles: [],
  };
}

export function normalizeGatewayState(raw: GatewayState | null | undefined): GatewayState {
  if (!raw || typeof raw !== 'object') return createDefaultNativeGateway();
  const active = Boolean(raw.active && raw.mode === 'gateway');
  const sourceStatus = raw.sourceStatus === 'confirmed' || raw.sourceStatus === 'unconfirmed' || raw.sourceStatus === 'disabled'
    ? raw.sourceStatus
    : (active ? 'confirmed' : 'disabled');
  const providerStatus = raw.providerStatus === 'magpie_confirmed'
    || raw.providerStatus === 'gateway_enabled'
    || raw.providerStatus === 'unconfirmed'
    || raw.providerStatus === 'none'
    ? raw.providerStatus
    : (sourceStatus === 'unconfirmed' ? 'unconfirmed' : (active ? 'gateway_enabled' : 'none'));
  const tiers = {
    pro: typeof raw.tiers?.pro === 'string' ? raw.tiers.pro : '',
    flash: typeof raw.tiers?.flash === 'string' ? raw.tiers.flash : '',
    flash_lite: typeof raw.tiers?.flash_lite === 'string' ? raw.tiers.flash_lite : '',
  };
  return {
    mode: active ? 'gateway' : 'native',
    active,
    sourceStatus,
    providerStatus,
    diagnostic: typeof raw.diagnostic === 'string' ? raw.diagnostic : '',
    diagnosticCode: typeof raw.diagnosticCode === 'string' ? raw.diagnosticCode : '',
    configVersion: typeof raw.configVersion === 'string' ? raw.configVersion : '',
    restartRecommended: Boolean(raw.restartRecommended),
    tiers,
    tierDetails: raw.tierDetails,
    bound: Array.isArray(raw.bound) ? raw.bound.filter((s) => typeof s === 'string' && Boolean(s)) : [],
    ambiguous: Array.isArray(raw.ambiguous)
      ? raw.ambiguous
          .filter((item) => item && typeof item.modelId === 'string' && Array.isArray(item.tiers))
          .map((item) => ({ modelId: item.modelId, tiers: item.tiers.filter((t) => typeof t === 'string') }))
      : [],
    desktopStatus: raw.desktopStatus === 'known' ? 'known' : 'unknown',
    desktopIds: raw.desktopStatus === 'known' && Array.isArray(raw.desktopIds)
      ? raw.desktopIds.filter((s) => typeof s === 'string')
      : null,
    models: Array.isArray(raw.models)
      ? raw.models
          .filter((m) => m && typeof m.id === 'string' && Boolean(m.id))
          .map((m) => ({
            id: m.id,
            label: typeof m.label === 'string' ? m.label : m.id,
            efforts: Array.isArray(m.efforts) ? m.efforts.filter((e) => typeof e === 'string') : [],
          }))
      : [],
    effortLabels: { ...DEFAULT_GATEWAY_EFFORT_LABELS, ...(raw.effortLabels || {}) },
    stale: Boolean(raw.stale),
    failed: Boolean(raw.failed),
    fetchedAt: Number.isFinite(Number(raw.fetchedAt)) ? Number(raw.fetchedAt) : 0,
    defaultModelId: typeof raw.defaultModelId === 'string' ? raw.defaultModelId : '',
    pausedRoles: Array.isArray(raw.pausedRoles) ? raw.pausedRoles : [],
  };
}

export function isValidGatewayModelId(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (CONTROL_OR_SPACE_RE.test(value) || value.includes('://')) return false;
  return GATEWAY_MODEL_ID_RE.test(value);
}

export function splitGatewayModelId(value: string): { baseId: string; effort: string; hasEffort: boolean } {
  if (typeof value !== 'string' || !value) {
    return { baseId: '', effort: '', hasEffort: false };
  }
  const colonIdx = value.indexOf(':');
  if (colonIdx === -1) {
    return { baseId: value, effort: '', hasEffort: false };
  }
  return {
    baseId: value.slice(0, colonIdx),
    effort: value.slice(colonIdx + 1),
    hasEffort: true,
  };
}

export function composeGatewayModelId(baseId: string, effort: string): string {
  if (!baseId) return '';
  if (effort === '') return baseId;
  return `${baseId}:${effort}`;
}

function clearNode(el: HTMLElement | null): void {
  if (!el) return;
  if (typeof el.replaceChildren === 'function') {
    el.replaceChildren();
    return;
  }
  while (el.firstChild) el.removeChild(el.firstChild);
}

function addOption(select: HTMLSelectElement, value: string, label: string): void {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  select.appendChild(option);
}

function createPill(text: string, cls: string): HTMLSpanElement {
  const pill = document.createElement('span');
  pill.className = `dr-pill ${cls}`;
  pill.textContent = text;
  return pill;
}

function formatSyncTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  try {
    const d = new Date(ts);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

function nativeModelId(id: string, effort: string): string {
  return effort ? `${id}-${effort}` : id;
}

function formatGatewayEffortLabel(effort: string, labels: Record<string, string>): string {
  if (effort === '') return '无后缀';
  return labels[effort] || DEFAULT_GATEWAY_EFFORT_LABELS[effort] || effort;
}

interface BindingStatus {
  status: 'unselected' | 'bound' | 'unbound' | 'ambiguous';
  tier: string;
  tiers: string[];
}

function resolveBindingStatus(gw: GatewayState, fullId: string): BindingStatus {
  if (!fullId) return { status: 'unselected', tier: '', tiers: [] };
  const matches: string[] = [];
  for (const tier of EXPLICIT_TIERS) {
    const detail = gw.tierDetails?.[tier];
    const boundId = detail ? (detail.valid ? detail.modelId : '') : (gw.tiers?.[tier] || '');
    if (boundId && boundId === fullId) {
      matches.push(tier);
    }
  }
  if (matches.length === 0) {
    const amb = gw.ambiguous.find((item) => item.modelId === fullId);
    if (amb && amb.tiers.length > 1) {
      return { status: 'ambiguous', tier: '', tiers: [...amb.tiers] };
    }
    return { status: 'unbound', tier: '', tiers: [] };
  }
  if (matches.length === 1) {
    return { status: 'bound', tier: matches[0], tiers: matches };
  }
  return { status: 'ambiguous', tier: '', tiers: matches };
}

type DesktopPresence = 'listed' | 'missing' | 'unknown';

function resolveDesktopPresence(gw: GatewayState, fullId: string): DesktopPresence {
  if (!fullId) return 'unknown';
  if (gw.desktopStatus === 'known' && Array.isArray(gw.desktopIds)) {
    return gw.desktopIds.includes(fullId) ? 'listed' : 'missing';
  }
  return 'unknown';
}

function isInGatewayCatalog(models: Map<string, HostModel>, fullId: string): boolean {
  if (!fullId) return false;
  const parsed = splitGatewayModelId(fullId);
  const model = models.get(parsed.baseId);
  if (!model) return false;
  if (!parsed.hasEffort) {
    return model.efforts.length === 0;
  }
  return model.efforts.includes(parsed.effort);
}

function renderGatewayStatusCard(
  root: ShadowRoot,
  gw: GatewayState,
  nativeCatalogCount: number,
  gatewayModelsCount: number
): void {
  const card = root.getElementById('dr-gateway-status');
  const providerPill = root.getElementById('dr-gateway-provider-pill');
  const providerLabel = root.getElementById('dr-gateway-provider-label');
  const desktopPill = root.getElementById('dr-gateway-desktop-pill');
  const desktopLabel = root.getElementById('dr-gateway-desktop-label');
  const stalePill = root.getElementById('dr-gateway-stale-pill');
  const metaEl = root.getElementById('dr-gateway-meta');
  const tiersEl = root.getElementById('dr-gateway-tiers');
  const diagEl = root.getElementById('dr-gateway-diagnostic');
  const restartEl = root.getElementById('dr-gateway-restart');
  const alertEl = root.getElementById('dr-gateway-catalog-alert');
  const descEl = root.getElementById('dr-routing-desc');
  const colModelEl = root.getElementById('dr-route-col-model');

  const isUnconfirmed = gw.sourceStatus === 'unconfirmed' || gw.providerStatus === 'unconfirmed';
  const isGateway = gw.active && gw.mode === 'gateway';
  const isMagpie = isGateway && gw.providerStatus === 'magpie_confirmed';

  if (card) {
    card.setAttribute('data-mode', gw.mode);
    card.setAttribute('data-source-status', gw.sourceStatus);
    card.setAttribute('data-provider-status', gw.providerStatus);
    card.setAttribute('data-desktop-status', gw.desktopStatus);
    card.setAttribute('data-stale', String(gw.stale));
    card.setAttribute('data-failed', String(gw.failed));
    card.setAttribute('data-config-version', gw.configVersion);
  }

  if (descEl) {
    descEl.textContent = isGateway
      ? '网关模式：按完整模型 ID（含大小写与推理强度）配置角色与只读子代理，保存后绝不改写原生路由。这里的设置不影响 Codex CLI。'
      : '为每个角色选择 Antigravity 提供的模型和推理强度。这里的设置不影响 Codex CLI。';
  }
  if (colModelEl) {
    colModelEl.textContent = isGateway ? '网关模型' : '宿主模型';
  }

  // 4-state provider badge
  let pillCls = 'dr-pill dr-pill-muted';
  let pillText = '原生模式';
  if (isUnconfirmed) {
    pillCls = 'dr-pill dr-pill-warn';
    pillText = '配置来源无法确认';
  } else if (isMagpie) {
    pillCls = 'dr-pill dr-pill-ok';
    pillText = '已确认使用 Magpie';
  } else if (isGateway) {
    pillCls = 'dr-pill dr-pill-accent';
    pillText = '网关已开启';
  }
  if (providerPill) providerPill.className = pillCls;
  if (providerLabel) providerLabel.textContent = pillText;

  // Desktop status pill (only shown in gateway mode)
  if (desktopPill) {
    desktopPill.hidden = !isGateway;
    if (isGateway) {
      if (gw.desktopStatus === 'known') {
        desktopPill.className = 'dr-pill dr-pill-ok';
        if (desktopLabel) desktopLabel.textContent = `桌面目录已读取（${gw.desktopIds?.length ?? 0} 项）`;
      } else {
        desktopPill.className = 'dr-pill dr-pill-warn';
        if (desktopLabel) desktopLabel.textContent = '桌面目录未知';
      }
    }
  }

  // Stale pill
  if (stalePill) {
    stalePill.hidden = !(isGateway && gw.stale && gw.failed);
  }

  // Compact meta line
  if (metaEl) {
    if (isUnconfirmed) {
      metaEl.textContent = '配置来源无法确认 · 已保持原生模式并保留原有偏好';
    } else if (!isGateway) {
      metaEl.textContent = nativeCatalogCount > 0
        ? `原生模式 · 宿主可用模型 ${nativeCatalogCount} 个`
        : '原生模式 · 暂未读取到宿主模型目录';
    } else {
      const validTierCount = EXPLICIT_TIERS.filter((tier) => {
        const d = gw.tierDetails?.[tier];
        return d ? Boolean(d.valid && d.modelId) : Boolean(gw.tiers?.[tier]);
      }).length;
      const parts: string[] = [
        isMagpie ? `Magpie 可选 ${gatewayModelsCount} 项` : `普通自定义网关 · 已知配置模型 ${gatewayModelsCount} 项`,
        gw.desktopStatus === 'known' ? `桌面已列出 ${gw.desktopIds?.length ?? 0} 项` : '桌面目录未知',
        `已绑定档位 ${validTierCount}/3`,
      ];
      if (gw.ambiguous.length > 0) {
        parts.push(`多档冲突 ${gw.ambiguous.length} 项`);
      }
      if (gw.stale && gw.failed) {
        parts.push('已过期');
      }
      const syncTime = formatSyncTime(gw.fetchedAt);
      if (syncTime) parts.push(`同步 ${syncTime}`);
      if (gw.configVersion) parts.push(`版本 ${gw.configVersion.slice(0, 8)}`);
      metaEl.textContent = parts.join(' · ');
    }
  }

  // Tier binding breakdown grid (only in gateway mode)
  if (tiersEl) {
    clearNode(tiersEl);
    tiersEl.hidden = !isGateway;
    if (isGateway) {
      for (const tier of EXPLICIT_TIERS) {
        const detail = gw.tierDetails?.[tier];
        const modelId = detail ? (detail.valid ? detail.modelId : '') : (gw.tiers?.[tier] || '');
        const source = detail?.source && TIER_SOURCE_LABELS[detail.source] ? TIER_SOURCE_LABELS[detail.source] : '';
        const item = document.createElement('div');
        item.className = 'dr-gw-tier-item';
        item.setAttribute('data-tier', tier);

        const top = document.createElement('div');
        top.className = 'dr-gw-tier-top';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'dr-gw-tier-name';
        nameSpan.textContent = tier;
        top.appendChild(nameSpan);
        if (source) {
          top.appendChild(createPill(source, 'dr-pill-muted'));
        }

        const valSpan = document.createElement('span');
        valSpan.className = modelId ? 'dr-gw-tier-val' : 'dr-gw-tier-val is-muted';
        valSpan.textContent = modelId || (detail?.reason && TIER_REASON_LABELS[detail.reason]) || '未绑定';

        const tags = document.createElement('div');
        tags.className = 'dr-gw-tier-tags';
        if (modelId) {
          const binding = resolveBindingStatus(gw, modelId);
          if (binding.status === 'ambiguous') {
            tags.appendChild(createPill(`多档冲突：${binding.tiers.join(' / ')}`, 'dr-pill-danger'));
            tags.appendChild(createPill('暂停派工', 'dr-pill-warn'));
          } else {
            tags.appendChild(createPill('已绑定', 'dr-pill-ok'));
          }
          const desktop = resolveDesktopPresence(gw, modelId);
          if (desktop === 'missing') {
            tags.appendChild(createPill('桌面未列出', 'dr-pill-warn'));
          } else if (desktop === 'unknown') {
            tags.appendChild(createPill('桌面目录未知', 'dr-pill-muted'));
          }
        } else {
          tags.appendChild(createPill('未绑定', 'dr-pill-muted'));
        }

        item.append(top, valSpan, tags);
        tiersEl.appendChild(item);
      }
    }
  }

  // Diagnostic notice (unconfirmed config source)
  if (diagEl) {
    if (isUnconfirmed || gw.diagnostic) {
      diagEl.hidden = false;
      diagEl.setAttribute('data-tone', isUnconfirmed ? 'warn' : 'accent');
      diagEl.textContent = isUnconfirmed
        ? `${gw.diagnostic || '宿主网关配置来源无法确认。'} 已保持原生模式并保留原用户偏好，未覆盖配置或自动生成网关绑定。`
        : gw.diagnostic;
    } else {
      diagEl.hidden = true;
      diagEl.textContent = '';
    }
  }

  // Restart recommended notice
  if (restartEl) {
    if (gw.restartRecommended) {
      restartEl.hidden = false;
      restartEl.setAttribute('data-tone', 'warn');
      restartEl.textContent = '宿主磁盘网关配置已变更（与启动时不一致），必要时请重启 Antigravity 宿主以使宿主采用新配置。';
    } else {
      restartEl.hidden = true;
      restartEl.textContent = '';
    }
  }

  // Catalog stale / initial failed notice (gateway mode only)
  if (alertEl) {
    if (isGateway && gw.stale && gw.failed) {
      alertEl.hidden = false;
      alertEl.setAttribute('data-tone', 'warn');
      alertEl.textContent = '目录刷新失败，当前保留同配置下的旧目录结果（已过期），请检查网关连接后点击「刷新模型目录」重试。';
    } else if (isGateway && gw.failed) {
      alertEl.hidden = false;
      alertEl.setAttribute('data-tone', 'warn');
      alertEl.textContent = '网关模型目录暂不可用，当前仅展示配置中已知模型项，已保留历史选择且绝不自动生成默认绑定。';
    } else {
      alertEl.hidden = true;
      alertEl.textContent = '';
    }
  }
}

export function renderModelRouting(
  root: ShadowRoot,
  quotaGuardOrRouting: QuotaGuardSettings | ModelRouting | undefined,
  catalog: HostModel[],
  gateway?: GatewayState | null,
  options?: RenderRoutingOptions
): RoutingController | undefined {
  const section = root.getElementById('dr-swarm-routing');
  if (!section) return undefined;

  // 兼容直接传入 ModelRouting 或 QuotaGuardSettings
  let quotaGuard: QuotaGuardSettings | undefined;
  if (quotaGuardOrRouting && ('modelRouting' in quotaGuardOrRouting || 'gatewayRouting' in quotaGuardOrRouting || 'nativeRouting' in quotaGuardOrRouting)) {
    quotaGuard = quotaGuardOrRouting as QuotaGuardSettings;
  } else if (quotaGuardOrRouting) {
    quotaGuard = { modelRouting: quotaGuardOrRouting as ModelRouting };
  }

  const sharedRouting = quotaGuard?.modelRouting;
  const nativeRouting = sharedRouting?.gateway === true
    ? (quotaGuard?.nativeRouting || sharedRouting)
    : sharedRouting;

  section.hidden = !sharedRouting;
  if (!sharedRouting || !nativeRouting) return undefined;

  const gw = normalizeGatewayState(gateway);
  const isGatewayMode = gw.active && gw.mode === 'gateway';
  const mode: 'native' | 'gateway' = isGatewayMode ? 'gateway' : 'native';
  const gwRouting: GatewayRouting = {
    roles: { ...(quotaGuard?.gatewayRouting?.roles || {}) },
    researchSubagentModel: quotaGuard?.gatewayRouting?.researchSubagentModel || '',
    workflowModel: typeof quotaGuard?.gatewayRouting?.workflowModel === 'string'
      ? quotaGuard.gatewayRouting.workflowModel
      : '',
  };

  const rolesContainer = root.getElementById('dr-route-roles');
  const targetsContainer = root.getElementById('dr-route-targets');
  const emptyNotice = root.getElementById('dr-routing-empty');
  if (!rolesContainer || !targetsContainer) return undefined;

  clearNode(rolesContainer);
  clearNode(targetsContainer);

  const draft = options?.draft && options.draft.mode === mode ? options.draft : undefined;
  const notifyEdit = () => {
    options?.onUserEdit?.();
  };

  const input = (key: string) => root.getElementById(`dr-opt-${key}`) as HTMLInputElement | null;
  for (const key of SWITCHES) {
    const el = input(key);
    if (el) {
      el.checked = draft ? Boolean(draft.switches[key]) : Boolean(sharedRouting[key]);
    }
  }
  const typesEl = input('readOnlySubagentTypes');
  const baselineTypes = Array.isArray(sharedRouting.readOnlySubagentTypes)
    ? sharedRouting.readOnlySubagentTypes.join(', ')
    : '';
  if (typesEl) {
    typesEl.value = draft ? draft.readOnlySubagentTypesRaw : baselineTypes;
  }

  if (!isGatewayMode) {
    // 原生模式：完整恢复既有原生模型选择视图
    const models = new Map<string, HostModel>();
    const pairs = new Map<string, { id: string; effort: string }>();
    for (const model of catalog) {
      if (!model?.id || !Array.isArray(model.efforts)) continue;
      models.set(model.id, model);
      for (const effort of model.efforts.length ? model.efforts : ['']) {
        pairs.set(nativeModelId(model.id, effort), { id: model.id, effort });
      }
    }

    renderGatewayStatusCard(root, gw, models.size, 0);
    if (emptyNotice) emptyNotice.hidden = models.size > 0;
    section.setAttribute('data-empty', String(models.size === 0));
    section.setAttribute('data-mode', 'native');

    function renderNativeRow(parent: HTMLElement, key: string, title: string, saved: string, initialValue: string) {
      const current = pairs.get(initialValue);
      const row = document.createElement('div');
      row.className = 'dr-route-row';
      const label = document.createElement('label');
      label.className = 'dr-label';
      label.textContent = title;
      const model = document.createElement('select');
      model.className = 'dr-select';
      model.id = `dr-route-model-${key}`;
      model.setAttribute('aria-label', title.endsWith('模型') ? title : `${title}模型`);
      label.htmlFor = model.id;
      const effort = document.createElement('select');
      effort.className = 'dr-select';
      effort.id = `dr-route-effort-${key}`;
      effort.setAttribute('aria-label', `${title}推理强度`);
      const note = document.createElement('span');
      note.className = 'dr-route-note';
      note.id = `dr-route-note-${key}`;
      if (!current) {
        addOption(model, '', '保留原配置');
        note.textContent = models.size ? `${initialValue} 当前不可用，未重新选择时保留原值。` : initialValue;
      }
      for (const item of models.values()) addOption(model, item.id, item.label || item.id);
      model.value = current?.id ?? '';
      model.disabled = models.size === 0;

      function fillEfforts(preferred: string) {
        note.hidden = Boolean(model.value);
        if (note.hidden) model.removeAttribute('aria-describedby');
        else model.setAttribute('aria-describedby', note.id);
        const efforts = models.get(model.value)?.efforts || [];
        clearNode(effort);
        effort.disabled = !efforts.length;
        if (!efforts.length) {
          addOption(effort, '', model.value ? '无强度选项' : '不可用');
          return;
        }
        for (const value of efforts) addOption(effort, value, value);
        effort.value = efforts.includes(preferred) ? preferred : efforts.includes('high') ? 'high' : efforts.at(-1)!;
      }
      fillEfforts(current?.effort || '');
      model.addEventListener('change', () => {
        fillEfforts(effort.value);
        notifyEdit();
      });
      effort.addEventListener('change', notifyEdit);
      row.append(label, model, effort, note);
      parent.appendChild(row);

      return () => {
        if (model.disabled) return initialValue;
        const selected = models.get(model.value);
        if (!selected || (selected.efforts.length && !selected.efforts.includes(effort.value))) return saved;
        return nativeModelId(selected.id, selected.efforts.length ? effort.value : '');
      };
    }

    const roleInputs = Object.entries(ROLES).map(([key, title]) => {
      const savedVal = nativeRouting.roles?.[key] || '';
      const initialVal = draft && Object.hasOwn(draft.roles, key) ? draft.roles[key] : savedVal;
      return {
        key,
        saved: savedVal,
        read: renderNativeRow(rolesContainer, key, title, savedVal, initialVal),
      };
    });
    const savedSubagent = nativeRouting.researchSubagentModel || '';
    const initialSubagent = draft ? draft.researchSubagentModel : savedSubagent;
    const readSubagent = renderNativeRow(
      targetsContainer,
      'researchSubagentModel',
      '子代理固定模型',
      savedSubagent,
      initialSubagent
    );

    const readPatch = (): RoutingSavePatch | undefined => {
      const patch: Partial<ModelRouting> = {};
      const changedRoles: Record<string, string> = {};
      for (const { key, saved, read } of roleInputs) {
        const value = read();
        if (value !== saved) changedRoles[key] = value;
      }
      if (Object.keys(changedRoles).length) patch.roles = changedRoles;
      const subagent = readSubagent();
      if (subagent !== savedSubagent) patch.researchSubagentModel = subagent;
      for (const key of SWITCHES) {
        const el = input(key);
        if (el && el.checked !== Boolean(sharedRouting[key])) patch[key] = el.checked;
      }
      if (typesEl && typesEl.value !== baselineTypes) {
        patch.readOnlySubagentTypes = [...new Set(typesEl.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean))];
      }
      return Object.keys(patch).length ? { mode: 'native', modelRouting: patch } : undefined;
    };

    const readDraft = (): RoutingDraftSnapshot => {
      const roles: Record<string, string> = {};
      for (const { key, read } of roleInputs) roles[key] = read();
      const switches = {} as Record<SwitchKey, boolean>;
      for (const key of SWITCHES) {
        const el = input(key);
        switches[key] = el ? el.checked : Boolean(sharedRouting[key]);
      }
      return {
        mode: 'native',
        roles,
        researchSubagentModel: readSubagent(),
        switches,
        readOnlySubagentTypesRaw: typesEl ? typesEl.value : baselineTypes,
        hasChanges: Boolean(readPatch()),
      };
    };

    return {
      mode: 'native',
      readDraft,
      readPatch,
      hasUnsavedChanges: () => Boolean(readPatch()),
    };
  }

  // 网关模式：仅消费 gw.models（严禁回退原生 catalog）并按精确网关 ID 过滤
  const modelsMap = new Map<string, HostModel>();
  for (const m of gw.models) {
    if (!m?.id || typeof m.id !== 'string' || !isValidGatewayModelId(m.id)) continue;
    modelsMap.set(m.id, {
      id: m.id,
      label: typeof m.label === 'string' && m.label ? m.label : m.id,
      efforts: Array.isArray(m.efforts) ? m.efforts.filter((e) => typeof e === 'string') : [],
    });
  }

  // 统计重名展示标签，仅用于界面消歧；身份比较始终严格按精确 model.id
  const labelCounts = new Map<string, number>();
  for (const item of modelsMap.values()) {
    labelCounts.set(item.label, (labelCounts.get(item.label) || 0) + 1);
  }

  // 仅从全局宿主/网关配置（defaultModelId / tiers / bound / desktopIds）收集共享的无后缀与额外强度，
  // 单角色的历史/非目录选择仅在所属行局部保留，绝不跨行泄漏。
  const knownBareBases = new Set<string>();
  const knownEffortsByBase = new Map<string, Set<string>>();
  const registerKnownId = (fullId: string | undefined) => {
    if (!fullId || !isValidGatewayModelId(fullId)) return;
    const parsed = splitGatewayModelId(fullId);
    if (!parsed.hasEffort) {
      knownBareBases.add(parsed.baseId);
      return;
    }
    let set = knownEffortsByBase.get(parsed.baseId);
    if (!set) {
      set = new Set<string>();
      knownEffortsByBase.set(parsed.baseId, set);
    }
    set.add(parsed.effort);
  };
  registerKnownId(gw.defaultModelId);
  for (const tier of EXPLICIT_TIERS) registerKnownId(gw.tiers?.[tier]);
  for (const boundId of gw.bound) registerKnownId(boundId);
  if (gw.desktopStatus === 'known' && Array.isArray(gw.desktopIds)) {
    for (const id of gw.desktopIds) registerKnownId(id);
  }

  const mergedEffortLabels = { ...DEFAULT_GATEWAY_EFFORT_LABELS, ...(gw.effortLabels || {}) };

  renderGatewayStatusCard(root, gw, 0, modelsMap.size);
  if (emptyNotice) emptyNotice.hidden = true;
  section.setAttribute('data-empty', 'false');
  section.setAttribute('data-mode', 'gateway');

  function renderGatewayRow(parent: HTMLElement, key: string, title: string, saved: string, initialValue: string) {
    const savedParsed = splitGatewayModelId(saved);
    const initialParsed = splitGatewayModelId(initialValue);
    const row = document.createElement('div');
    row.className = 'dr-route-row';
    row.setAttribute('data-role', key);

    const label = document.createElement('label');
    label.className = 'dr-label';
    label.textContent = title;

    const model = document.createElement('select');
    model.className = 'dr-select';
    model.id = `dr-route-model-${key}`;
    model.setAttribute('aria-label', title.endsWith('模型') ? title : `${title}模型`);
    label.htmlFor = model.id;

    const effort = document.createElement('select');
    effort.className = 'dr-select';
    effort.id = `dr-route-effort-${key}`;
    effort.setAttribute('aria-label', `${title}推理强度`);

    const note = document.createElement('div');
    note.className = 'dr-route-note';
    note.id = `dr-route-note-${key}`;
    note.setAttribute('aria-live', 'polite');
    model.setAttribute('aria-describedby', note.id);

    // 保留空选择选项，绝不自动生成默认绑定；仅在所属行保留历史/非目录模型选项
    addOption(model, '', '未选择（暂停派工）');
    const rowOnlyBases = new Set<string>();
    if (initialParsed.baseId && !modelsMap.has(initialParsed.baseId)) {
      rowOnlyBases.add(initialParsed.baseId);
      addOption(model, initialParsed.baseId, `${initialParsed.baseId}（目录未列出）`);
    }
    if (savedParsed.baseId && !modelsMap.has(savedParsed.baseId) && !rowOnlyBases.has(savedParsed.baseId)) {
      rowOnlyBases.add(savedParsed.baseId);
      addOption(model, savedParsed.baseId, `${savedParsed.baseId}（目录未列出）`);
    }
    for (const item of modelsMap.values()) {
      const dup = (labelCounts.get(item.label) || 0) > 1;
      const optionLabel = dup ? `${item.label} (${item.id})` : item.label;
      addOption(model, item.id, optionLabel);
    }
    model.value = initialParsed.baseId;
    model.disabled = modelsMap.size === 0 && rowOnlyBases.size === 0;

    function updateRowStatus(fullId: string) {
      clearNode(note);
      note.hidden = false;
      const binding = resolveBindingStatus(gw, fullId);
      const desktop = resolveDesktopPresence(gw, fullId);
      const inCatalog = isInGatewayCatalog(modelsMap, fullId);
      const isPaused = binding.status !== 'bound';

      row.setAttribute('data-binding-status', binding.status);
      row.setAttribute('data-desktop-status', desktop);
      row.setAttribute('data-paused', String(isPaused));
      row.setAttribute('data-model-id', fullId);
      note.setAttribute('data-binding-status', binding.status);
      note.setAttribute('data-desktop-status', desktop);
      note.setAttribute('data-paused', String(isPaused));

      const summaryParts: string[] = [];

      if (!fullId) {
        note.appendChild(createPill('暂停派工', 'dr-pill-warn'));
        const txt = document.createElement('span');
        txt.className = 'dr-route-note-text';
        txt.textContent = '未选择模型，派工时暂停派工';
        note.appendChild(txt);
        summaryParts.push('暂停派工', '未选择模型，派工时暂停派工');
        note.setAttribute('data-summary', summaryParts.join(' · '));
        return;
      }

      // 1) 档位绑定态
      if (binding.status === 'bound') {
        const boundText = `已绑定 ${binding.tier}`;
        note.appendChild(createPill(boundText, 'dr-pill-ok'));
        summaryParts.push(boundText);
      } else if (binding.status === 'ambiguous') {
        const conflictText = `多档冲突：${binding.tiers.join(' / ')}`;
        note.appendChild(createPill(conflictText, 'dr-pill-danger'));
        note.appendChild(createPill('暂停派工', 'dr-pill-warn'));
        summaryParts.push(conflictText, '暂停派工');
      } else {
        note.appendChild(createPill('暂停派工', 'dr-pill-warn'));
        note.appendChild(createPill('未绑定档位', 'dr-pill-muted'));
        summaryParts.push('暂停派工', '未绑定档位');
      }

      // 2) 桌面目录态（仅 desktopStatus === 'known' 且缺项才标「桌面未列出」）
      if (desktop === 'listed') {
        note.appendChild(createPill('桌面已列出', 'dr-pill-muted'));
        summaryParts.push('桌面已列出');
      } else if (desktop === 'missing') {
        note.appendChild(createPill('桌面未列出', 'dr-pill-warn'));
        summaryParts.push('桌面未列出');
      } else {
        note.appendChild(createPill('桌面目录未知', 'dr-pill-muted'));
        summaryParts.push('桌面目录未知');
      }

      // 3) 目录来源可用态
      if (inCatalog) {
        const catText = gw.providerStatus === 'magpie_confirmed' ? 'Magpie 可选' : '配置已知';
        note.appendChild(createPill(catText, 'dr-pill-muted'));
        summaryParts.push(catText);
      } else {
        note.appendChild(createPill('目录未列出', 'dr-pill-warn'));
        summaryParts.push('目录未列出');
      }

      const idSpan = document.createElement('span');
      idSpan.className = 'dr-route-id dr-mono';
      idSpan.textContent = fullId;
      note.appendChild(idSpan);
      summaryParts.push(fullId);
      note.setAttribute('data-summary', summaryParts.join(' · '));
    }

    function fillGatewayEfforts(preferredEffort: string, isModelChange: boolean) {
      const baseId = model.value;
      clearNode(effort);
      if (!baseId) {
        addOption(effort, '', '请先选模型');
        effort.value = '';
        effort.disabled = true;
        updateRowStatus('');
        return;
      }

      const catalogModel = modelsMap.get(baseId);
      const candidates: Array<{ value: string; inCatalog: boolean }> = [];
      const seen = new Set<string>();
      const pushCandidate = (val: string, inCat: boolean) => {
        if (seen.has(val)) return;
        seen.add(val);
        candidates.push({ value: val, inCatalog: inCat });
      };

      const rowHasBare = (Boolean(initialParsed.baseId) && baseId === initialParsed.baseId && !initialParsed.hasEffort)
        || (Boolean(savedParsed.baseId) && baseId === savedParsed.baseId && !savedParsed.hasEffort);
      const rowExtraEfforts: string[] = [];
      if (baseId === initialParsed.baseId && initialParsed.hasEffort) rowExtraEfforts.push(initialParsed.effort);
      if (baseId === savedParsed.baseId && savedParsed.hasEffort) rowExtraEfforts.push(savedParsed.effort);

      if (catalogModel) {
        if (catalogModel.efforts.length === 0) {
          pushCandidate('', true);
        } else {
          if (knownBareBases.has(baseId) || rowHasBare) {
            pushCandidate('', false);
          }
          for (const eff of catalogModel.efforts) {
            pushCandidate(eff, true);
          }
        }
        const extraEfforts = knownEffortsByBase.get(baseId);
        if (extraEfforts) {
          for (const eff of extraEfforts) {
            pushCandidate(eff, false);
          }
        }
        for (const eff of rowExtraEfforts) {
          pushCandidate(eff, false);
        }
      } else {
        if (rowHasBare) pushCandidate('', false);
        for (const eff of rowExtraEfforts) {
          pushCandidate(eff, false);
        }
      }

      if (!isModelChange && !seen.has(preferredEffort)) {
        pushCandidate(preferredEffort, false);
      }
      if (candidates.length === 0) {
        pushCandidate('', false);
      }

      for (const cand of candidates) {
        const fullId = composeGatewayModelId(baseId, cand.value);
        const effLabel = formatGatewayEffortLabel(cand.value, mergedEffortLabels);
        const binding = resolveBindingStatus(gw, fullId);
        let statusText: string;
        if (binding.status === 'bound') {
          statusText = `已绑定 ${binding.tier}`;
        } else if (binding.status === 'ambiguous') {
          statusText = '多档冲突';
        } else {
          statusText = '未绑定';
        }
        addOption(effort, cand.value, `${effLabel} · ${statusText}`);
      }

      let nextEffort: string;
      if (!isModelChange && seen.has(preferredEffort)) {
        nextEffort = preferredEffort;
      } else {
        const boundCand = candidates.find(
          (c) => resolveBindingStatus(gw, composeGatewayModelId(baseId, c.value)).status === 'bound'
        );
        if (boundCand) {
          nextEffort = boundCand.value;
        } else if (seen.has(preferredEffort)) {
          nextEffort = preferredEffort;
        } else if (seen.has('high')) {
          nextEffort = 'high';
        } else {
          nextEffort = candidates[0].value;
        }
      }

      effort.value = nextEffort;
      effort.disabled = candidates.length === 1 && candidates[0].value === '';
      updateRowStatus(composeGatewayModelId(baseId, effort.value));
    }

    fillGatewayEfforts(initialParsed.hasEffort ? initialParsed.effort : '', false);

    model.addEventListener('change', () => {
      fillGatewayEfforts(effort.value, true);
      notifyEdit();
    });
    effort.addEventListener('change', () => {
      updateRowStatus(composeGatewayModelId(model.value, effort.value));
      notifyEdit();
    });

    row.append(label, model, effort, note);
    parent.appendChild(row);

    return () => {
      if (!model.value) return '';
      const composed = composeGatewayModelId(model.value, effort.value);
      return isValidGatewayModelId(composed) ? composed : saved;
    };
  }

  const roleInputs = Object.entries(ROLES).map(([key, title]) => {
    const savedVal = gwRouting.roles[key] || '';
    const initialVal = draft && Object.hasOwn(draft.roles, key) ? draft.roles[key] : savedVal;
    return {
      key,
      saved: savedVal,
      read: renderGatewayRow(rolesContainer, key, title, savedVal, initialVal),
    };
  });

  const savedSubagent = gwRouting.researchSubagentModel || '';
  const initialSubagent = draft ? draft.researchSubagentModel : savedSubagent;
  const readSubagent = renderGatewayRow(
    targetsContainer,
    'researchSubagentModel',
    '研究/浏览器子代理固定模型',
    savedSubagent,
    initialSubagent
  );

  // 网关态下仅提交 gatewayRouting（原为空串时显式保留 workflowModel: ''，非空时省略不篡改）+ 变更的共享开关，绝不把派生档位写回原生 modelRouting
  const readPatch = (): RoutingSavePatch | undefined => {
    const changedGwRoles: Record<string, string> = {};
    for (const { key, saved, read } of roleInputs) {
      const value = read();
      if (value !== saved) changedGwRoles[key] = value;
    }
    const subagent = readSubagent();
    const subagentChanged = subagent !== savedSubagent;

    let gatewayRoutingPatch: Partial<GatewayRouting> | undefined;
    if (Object.keys(changedGwRoles).length > 0 || subagentChanged) {
      gatewayRoutingPatch = {
        ...(Object.keys(changedGwRoles).length > 0 ? { roles: changedGwRoles } : {}),
        ...(subagentChanged ? { researchSubagentModel: subagent } : {}),
        ...(gwRouting.workflowModel === '' ? { workflowModel: '' } : {}),
      };
    }

    const sharedPatch: Partial<ModelRouting> = {};
    for (const key of SWITCHES) {
      const el = input(key);
      if (el && el.checked !== Boolean(sharedRouting[key])) sharedPatch[key] = el.checked;
    }
    if (typesEl && typesEl.value !== baselineTypes) {
      sharedPatch.readOnlySubagentTypes = [...new Set(typesEl.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean))];
    }

    const hasSharedChanges = Object.keys(sharedPatch).length > 0;
    if (!gatewayRoutingPatch && !hasSharedChanges) return undefined;
    return {
      mode: 'gateway',
      ...(gatewayRoutingPatch ? { gatewayRouting: gatewayRoutingPatch } : {}),
      ...(hasSharedChanges ? { modelRouting: sharedPatch } : {}),
    };
  };

  const readDraft = (): RoutingDraftSnapshot => {
    const roles: Record<string, string> = {};
    for (const { key, read } of roleInputs) roles[key] = read();
    const switches = {} as Record<SwitchKey, boolean>;
    for (const key of SWITCHES) {
      const el = input(key);
      switches[key] = el ? el.checked : Boolean(sharedRouting[key]);
    }
    return {
      mode: 'gateway',
      roles,
      researchSubagentModel: readSubagent(),
      switches,
      readOnlySubagentTypesRaw: typesEl ? typesEl.value : baselineTypes,
      hasChanges: Boolean(readPatch()),
    };
  };

  return {
    mode: 'gateway',
    readDraft,
    readPatch,
    hasUnsavedChanges: () => Boolean(readPatch()),
  };
}
