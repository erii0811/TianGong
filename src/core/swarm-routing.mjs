/**
 * 原生与网关派工的纯决策。配置、目录和当前成员均由调用方提供，不访问宿主或插件目录，绝不触发 CLI 或网络。
 * 角色边界及原生模型路由沿用 TianGong v1.10.1，另支持 create 与显式的 L1/L2 命名。
 */
import {
  GATEWAY_EFFORT_LABELS,
  GATEWAY_ROLES,
  MODEL_CREDENTIAL_SEG_RE,
  UNBOUND_GATEWAY,
  gatewayForRoles,
  gatewaySelectionForRoles,
  isGatewayConfirmed,
  isValidGatewayModelId,
  isValidGatewayTier,
  resolveExplicitTierModel,
  resolveGatewayTierForModel,
  sanitizeGatewayRouting,
  splitGatewayModelId,
} from './gateway-models.mjs';
import { detectCredentialLabel } from './privacy-redact.mjs';

// 注意：本模块与 gateway-models.mjs 存在循环引用（gateway-models 引用 DEFAULT_ROUTING），
// 模块顶层严禁求值任何来自 gateway-models.mjs 的 const 导出，所有引用均在函数体内延迟访问。
const allEfforts = Object.freeze(['low', 'medium', 'high', 'xhigh']);
export const FALLBACK_CATALOG = Object.freeze([
  Object.freeze({ id: 'gemini-4-neon', label: 'Gemini Neon', efforts: allEfforts }),
  Object.freeze({ id: 'gemini-helium', label: 'Gemini Helium', efforts: allEfforts }),
  Object.freeze({ id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: allEfforts }),
  Object.freeze({ id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: Object.freeze(['low', 'medium', 'high']) }),
]);

export const DEFAULT_ROUTING = Object.freeze({
  requireExplicitSwarmModel: true,
  autoFillModelByRoleName: false,
  enforceMonitorModel: true,
  enforceResearchSubagentFlash: true,
  overrideSubagentFlash: true,
  researchSubagentModel: 'gemini-helium-high',
  workflowModel: '',
  readOnlySubagentTypes: Object.freeze(['research']),
  roles: Object.freeze({
    l1Core: 'gemini-4-neon-xhigh',
    codeReviewer: 'gemini-4-neon-xhigh',
    lightReviewer: 'gemini-helium-xhigh',
    visualReviewer: 'gemini-4-neon-xhigh',
    l2Worker: 'gemini-4-hydrogen-xhigh',
    fixer: 'gemini-4-hydrogen-xhigh',
    monitor: 'gemini-4-hydrogen-low',
  }),
});

const ROLE_LABEL = {
  l1Core: 'L1 攻坚', codeReviewer: '代码终审', lightReviewer: '轻量初审',
  visualReviewer: '视觉审查', l2Worker: 'L2 实施', fixer: '修复员', monitor: 'monitor / narrator',
};
const EFFORT_KEYS = Object.freeze(['effort', 'reasoningEffort', 'reasoning_effort', 'Effort', 'ReasoningEffort']);
const EXPLICIT_GATEWAY_TIERS = new Set(['pro', 'flash', 'flash_lite']);
const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const text = value => typeof value === 'string' ? value.trim() : '';
const hasCatalog = catalog => Array.isArray(catalog) && catalog.length > 0;
const catalogFor = catalog => hasCatalog(catalog) ? catalog : FALLBACK_CATALOG;
const EFFORT = /-(low|medium|high|xhigh|max)$/;
const DISPLAY_EFFORT = /\s*\((low|medium|high|xhigh|extra[ -]?high|max)\)$/i;
const baseLabel = entry => text(entry?.label).replace(DISPLAY_EFFORT, '');

// 宿主的 swarm.model 接受 ID，invoke_subagent.Model 接受显示名，运行记录还可能带阶段后缀。
export function normalize(value, catalog) {
  const raw = text(value).toLowerCase().replace(/\s*\[(?:planner|execution)\]$/, '');
  if (/^(?:auto|default|inherit)$/.test(raw)) return '';
  const label = raw.replace(DISPLAY_EFFORT, '');
  const match = label && !raw.startsWith('gemini-')
    && catalogFor(catalog).find(entry => baseLabel(entry).toLowerCase() === label);
  const input = match ? match.id + raw.slice(label.length) : raw;
  return input.replace(DISPLAY_EFFORT, '-$1')
    .replace(/^gemini_.*$/, id => id.replaceAll('_', '-'))
    .replace(/ +/g, '-')
    .replace(/-(?:extra-high|extrahigh|x-high)$/, '-xhigh')
    .replace(/-tiered(?=-(?:low|medium|high|xhigh|max)$)/, '')
    .replace(/^gemini-(neon|hydrogen|carbon|argon)(?=-(?:low|medium|high|xhigh|max)$)/, 'gemini-4-$1')
    .replace(/^gemini-4-helium(?=-(?:low|medium|high|xhigh|max)$)/, 'gemini-helium');
}

function splitModel(value, catalog) {
  if (typeof value !== 'string' || value.length > 128 || /[\x00-\x1f\x7f]/.test(value)) return null;
  const id = normalize(value, catalog);
  const base = id.replace(EFFORT, '');
  const effort = id.slice(base.length + 1);
  if (!/^gemini-[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(base) || EFFORT.test(base)
    || /orchestrator|claude|gpt|\b(?:3p|opus|sonnet|haiku|o[134]|anthropic|openai)\b/.test(base)) return null;
  return { id, base, effort };
}

function catalogEntry(model, catalog) {
  return catalogFor(catalog).find(entry => entry?.id === model.base
    && Array.isArray(entry.efforts)
    && (model.effort ? entry.efforts.includes(model.effort) : entry.efforts.length === 0));
}

/** 配置变更仅允许当前目录逐项列出的模型与强度，目录缺失时使用内置目录。 */
export function isValidModel(value, catalog) {
  const model = splitModel(value, catalog);
  return Boolean(model && catalogEntry(model, catalog));
}

// 无目录时仍能排除内置模型的非法组合，同时让新型号原样交给宿主。
function explicitModel(value, catalog) {
  const model = splitModel(value, catalog);
  if (!model) return '';
  if (catalogEntry(model, catalog)) return model.id;
  if (hasCatalog(catalog) || FALLBACK_CATALOG.some(entry => entry.id === model.base
    || (!model.effort && model.base.startsWith(entry.id + '-')))) return '';
  return model.id;
}

/** 读取旧配置时只做结构清洗。暂时没有目录不能把用户已选的新型号重置为默认值。 */
export function sanitizeRouting(raw) {
  const out = { ...DEFAULT_ROUTING, roles: { ...DEFAULT_ROUTING.roles } };
  for (const [key, fallback] of Object.entries(DEFAULT_ROUTING)) {
    if (typeof fallback === 'boolean' && typeof raw?.[key] === 'boolean') out[key] = raw[key];
    if (typeof fallback === 'string') out[key] = splitModel(raw?.[key])?.id || fallback;
  }
  for (const role of Object.keys(out.roles)) {
    out.roles[role] = splitModel(raw?.roles?.[role])?.id || out.roles[role];
  }
  const types = Array.isArray(raw?.readOnlySubagentTypes) ? raw.readOnlySubagentTypes : [];
  const cleaned = types.map(type => text(type).toLowerCase())
    .filter(type => /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,79}$/u.test(type));
  out.readOnlySubagentTypes = [...new Set(cleaned.length ? cleaned : DEFAULT_ROUTING.readOnlySubagentTypes)];
  return out;
}

function resolveTrustedGateway(routing, options) {
  const candidate = options && Object.hasOwn(options, 'gateway') && options.gateway !== undefined
    ? options.gateway
    : gatewayForRoles(routing?.roles);
  if (!isPlainObject(candidate)) return null;
  if (isGatewayConfirmed(candidate)) return candidate;
  if (candidate.sourceStatus === 'unconfirmed') return candidate;
  return null;
}

function sanitizeCallerModel(value) {
  if (typeof value !== 'string' || !value) return '';
  if (MODEL_CREDENTIAL_SEG_RE.test(value) || detectCredentialLabel(value)) return '';
  if (isValidGatewayTier(value)) return value;
  if (isValidGatewayModelId(value)) return value;
  if (/^gemini-[a-z0-9._-]{1,100}$/.test(value)) {
    return value;
  }
  return '';
}

function extractGatewaySelection(routing, options, gatewayState) {
  if (isPlainObject(options?.gatewayRouting)) {
    return sanitizeGatewayRouting(options.gatewayRouting);
  }
  if (isPlainObject(routing?.gatewayRouting)) {
    return sanitizeGatewayRouting(routing.gatewayRouting);
  }
  const confirmed = isGatewayConfirmed(gatewayState);
  const boundGateway = gatewayForRoles(routing?.roles);
  const weakMapMatchesState = Boolean(
    confirmed
    && boundGateway
    && isGatewayConfirmed(boundGateway)
    && boundGateway.configVersion === gatewayState.configVersion
  );
  if (weakMapMatchesState) {
    const boundSelection = gatewaySelectionForRoles(routing?.roles);
    if (isPlainObject(boundSelection)) {
      return sanitizeGatewayRouting(boundSelection);
    }
  }
  const projected = Boolean(
    routing?.gateway === true
    && weakMapMatchesState
    && (!routing.gatewayConfigVersion || routing.gatewayConfigVersion === gatewayState.configVersion)
  );
  const pick = (candidate) => {
    if (isValidGatewayModelId(candidate)) return candidate;
    if (projected && EXPLICIT_GATEWAY_TIERS.has(candidate)) {
      const explicit = resolveExplicitTierModel(gatewayState, candidate);
      if (explicit.status === 'bound') return explicit.modelId;
    }
    return '';
  };
  const roles = {};
  for (const role of GATEWAY_ROLES) {
    const raw = isPlainObject(routing?.roles) ? routing.roles[role] : '';
    roles[role] = pick(raw);
  }
  const researchSubagentModel = pick(routing?.researchSubagentModel);
  const workflowModel = routing?.workflowModel === '' ? '' : pick(routing?.workflowModel);
  return { roles, researchSubagentModel, workflowModel };
}

function describeGatewayEffort(parsed) {
  if (!parsed.hasEffort) return '无后缀（默认，区别于 :none）';
  if (parsed.effort === 'none') return ':none（关闭，区别于无后缀）';
  const label = GATEWAY_EFFORT_LABELS[parsed.effort];
  return label ? `${parsed.effort}（${label}）` : parsed.effort;
}

function formatSelectionBrief(fullId) {
  const parsed = splitGatewayModelId(fullId);
  if (!parsed) return '未选择';
  if (!parsed.hasEffort) return `${parsed.fullId}（无后缀）`;
  if (parsed.effort === 'none') return `${parsed.fullId}（关闭）`;
  return parsed.fullId;
}

function resolveGatewayRoleEntry(roleKey, gatewayState, selection) {
  const label = roleKey === 'subagent' ? '子代理' : (ROLE_LABEL[roleKey] || roleKey);
  const selectedModel = roleKey === 'subagent'
    ? (selection.researchSubagentModel || '')
    : (selection.roles[roleKey] || '');

  if (gatewayState.sourceStatus === 'unconfirmed') {
    return {
      role: roleKey,
      label,
      status: 'unconfirmed',
      tier: '',
      selectedModel,
      expectedModel: '',
      ambiguousTiers: [],
      paused: true,
      unverifiableReason: 'config_unconfirmed',
    };
  }
  if (!selectedModel) {
    return {
      role: roleKey,
      label,
      status: 'unbound',
      tier: '',
      selectedModel: '',
      expectedModel: '',
      ambiguousTiers: [],
      paused: true,
      unverifiableReason: 'tier_unbound',
    };
  }
  const resolved = resolveGatewayTierForModel(gatewayState, selectedModel);
  if (resolved.status === 'bound') {
    return {
      role: roleKey,
      label,
      status: 'bound',
      tier: resolved.tier,
      selectedModel,
      expectedModel: resolved.modelId,
      ambiguousTiers: [],
      paused: false,
      unverifiableReason: '',
    };
  }
  if (resolved.status === 'ambiguous') {
    return {
      role: roleKey,
      label,
      status: 'ambiguous',
      tier: '',
      selectedModel,
      expectedModel: '',
      ambiguousTiers: [...resolved.tiers],
      paused: true,
      unverifiableReason: 'tier_ambiguous',
    };
  }
  return {
    role: roleKey,
    label,
    status: 'unbound',
    tier: '',
    selectedModel,
    expectedModel: '',
    ambiguousTiers: [],
    paused: true,
    unverifiableReason: 'tier_unbound',
  };
}

function buildGatewayUnboundReason(entry, gatewayState) {
  if (entry.status === 'unconfirmed') {
    const diag = gatewayState.diagnostic || '宿主网关配置存在损坏或新旧配置文件冲突，无法确认来源';
    return `【龙骑士】${entry.label} 命中强制路由规则，但网关配置来源未确认（${diag}），已拒绝派工，不回退原生模型、默认主模型或 inherit。`;
  }
  if (entry.status === 'ambiguous') {
    const parsed = splitGatewayModelId(entry.selectedModel);
    const desc = parsed
      ? `模型 ${parsed.baseId}（强度：${describeGatewayEffort(parsed)}，完整 ID：${parsed.fullId}）`
      : (entry.selectedModel || '未选择模型');
    return `【龙骑士】${entry.label} 已选网关${desc}同时绑定在多个宿主档位（${entry.ambiguousTiers.join('、')}），存在歧义已拒绝派工；请在 Magpie 仅保留唯一档位绑定后刷新。`;
  }
  if (!entry.selectedModel) {
    return `【龙骑士】${entry.label} 尚未在网关设置中选择模型（未绑定），无法匹配宿主档位；请在 Magpie 绑定档位并在龙骑士设置中选择对应模型后刷新，不回退主模型、其他强度或 inherit。`;
  }
  const parsed = splitGatewayModelId(entry.selectedModel);
  const desc = parsed
    ? `模型 ${parsed.baseId}（强度：${describeGatewayEffort(parsed)}，完整 ID：${parsed.fullId}）`
    : entry.selectedModel;
  return `【龙骑士】${entry.label} 已选网关${desc}未绑定到任何宿主档位；请在 Magpie 中绑定完全一致的模型和思考强度后刷新，不回退主模型、其他强度或 inherit。`;
}

function formatGatewayRoleEntry(entry) {
  if (entry.status === 'bound') {
    return `${entry.label} ${entry.tier}（${entry.selectedModel}）`;
  }
  if (entry.status === 'ambiguous') {
    return `${entry.label} 暂停（多档冲突：${entry.ambiguousTiers.join('、')}，已选 ${formatSelectionBrief(entry.selectedModel)}）`;
  }
  if (entry.status === 'unconfirmed') {
    return `${entry.label} 暂停（来源未确认）`;
  }
  if (entry.selectedModel) {
    return `${entry.label} 暂停（${UNBOUND_GATEWAY}：${formatSelectionBrief(entry.selectedModel)}）`;
  }
  return `${entry.label} 暂停（${UNBOUND_GATEWAY}）`;
}

/**
 * 网关模式下按与派工完全一致的决策计算全部角色与子代理的可下发状态（非网关态返回 null）。
 */
export function resolveGatewayRoleStatuses(routing, options = {}) {
  const gatewayState = resolveTrustedGateway(routing, options);
  if (!gatewayState) return null;
  const selection = extractGatewaySelection(routing, options, gatewayState);
  const roles = {};
  const pausedRoles = [];
  for (const roleKey of [...GATEWAY_ROLES, 'subagent']) {
    const entry = resolveGatewayRoleEntry(roleKey, gatewayState, selection);
    roles[roleKey] = entry;
    if (entry.paused) pausedRoles.push(roleKey);
  }
  return {
    mode: 'gateway',
    sourceStatus: gatewayState.sourceStatus,
    gatewayConfigVersion: typeof gatewayState.configVersion === 'string' ? gatewayState.configVersion : '',
    diagnostic: gatewayState.diagnostic || '',
    allowedTiers: ['pro', 'flash', 'flash_lite', 'inherit'],
    roles,
    pausedRoles,
  };
}

export function formatRoleTable(routing, options = {}) {
  const statusTable = resolveGatewayRoleStatuses(routing, options);
  if (!statusTable) {
    const config = sanitizeRouting(routing);
    const rows = Object.entries(config.roles).map(([key, id]) => `${ROLE_LABEL[key]} ${id}`);
    return [...rows, `子代理 ${config.researchSubagentModel}`].join(' | ');
  }
  const rows = [...GATEWAY_ROLES, 'subagent'].map((key) => formatGatewayRoleEntry(statusTable.roles[key]));
  if (statusTable.sourceStatus === 'unconfirmed') {
    const diag = statusTable.diagnostic || '配置文件损坏或新旧配置文件冲突';
    return `网关配置来源未确认（${diag}），强制角色路由已暂停（仅保留未命中强制规则的普通宿主操作）。\n${rows.join(' | ')}`;
  }
  return `网关模式仅允许下发档位：pro、flash、flash_lite、inherit\n${rows.join(' | ')}`;
}

function roleFor(name) {
  if (/^(?:L1\s*)?攻坚工程师$/i.test(name)) return 'l1Core';
  if (/^(?:L2\s*)?实施工程师$/i.test(name)) return 'l2Worker';
  if (/^(?:独立)?代码(?:复核|终审)$/.test(name)) return 'codeReviewer';
  if (/^(?:独立)?代码初审$/.test(name)) return 'lightReviewer';
  if (/^(?:独立)?视觉审查$/.test(name)) return 'visualReviewer';
  if (/^(?:fixer\s*)?替补接管$/i.test(name)) return 'fixer';
  if (/^(?:monitor\s*)?看门狗$/i.test(name)) return 'monitor';
  if (/^(?:swarm[-_])?(?:monitor|narrator)(?:[-_]?\d+)?$/i.test(name)) return 'monitor';
  if (/(?:^|[-_])fix(?:er)?(?:$|[-_\d])/i.test(name)) return 'fixer';
  if (/^visual(?:$|[-_\d])|(?:^|[-_])visual[-_]?review(?:er)?(?:$|[-_\d])/i.test(name)) return 'visualReviewer';
  if (/^(?:light|l2)[-_]?review(?:er)?(?:$|[-_\d])/i.test(name)) return 'lightReviewer';
  if (/(?:^|[-_])(?:reviewer|auditor)(?:$|[-_\d])|(?:^|[-_])audit(?:[-_]?\d+)?$|^codereviewer(?:$|[-_\d])/i.test(name)) return 'codeReviewer';
  if (/(?:^|[-_])review(?:$|[-_\d])/i.test(name)
    && !/(?:^|[-_])(?:page|panel|form|view|ui|impl|cli|writer|component|modal|drawer)(?:$|[-_\d])/i.test(name)) return 'codeReviewer';
  if (/(?:^|[-_])(?:gate|verifier)(?:$|[-_\d])|^verify(?:$|[-_\d])/i.test(name)) return 'l2Worker';
  if (/^l1(?:core)?(?:$|[-_\d])/i.test(name)) return 'l1Core';
  if (/^(?:l2(?:worker)?|worker)(?:$|[-_\d])/i.test(name)) return 'l2Worker';
  return '';
}

function allow(role, model, rule = '', overwrite, reason) {
  const result = { decision: 'allow' };
  if (overwrite) result.overwrite = overwrite;
  if (reason) result.reason = reason;
  return { result, role, rule, model };
}

function deny(role, model, rule, reason) {
  return { result: { decision: 'deny', reason }, role, rule, model };
}

function routeSwarm(args, action, config, catalog, selfName) {
  const switching = action === 'model';
  const name = text(args.name);
  const self = switching && (!name || /^(?:coordinator|self)$/i.test(name));
  const role = roleFor(self ? text(selfName) : name);
  const requested = text(args.model);
  const model = normalize(requested, catalog);
  if (switching && !requested) return allow(role, '');
  const locked = config.enforceMonitorModel && role === 'monitor';
  const missing = !requested || /^(auto|inherit|default)$/i.test(requested);
  const fill = !switching && missing && config.requireExplicitSwarmModel && config.autoFillModelByRoleName
    && role && role !== 'monitor';
  if (locked || fill) {
    const target = config.roles[role];
    if (!isValidModel(target, catalog)) {
      return deny(role, target, 'invalid_swarm_model', `【龙骑士】请在模型设置中重新选择${ROLE_LABEL[role]}的模型和强度。`);
    }
    if (target === model) return allow(role, target);
    if (switching) {
      return deny(role, model, 'enforce_monitor_model', `【龙骑士】monitor / narrator 的模型已锁定为 ${target}。`);
    }
    return allow(role, target, locked ? 'enforce_monitor_model' : 'autofill_swarm_model',
      { model: target }, `【龙骑士】已按${ROLE_LABEL[role]}的配置选用 ${target}。`);
  }
  if (missing) {
    if (switching || !config.requireExplicitSwarmModel) return allow(role, '');
    return deny(role, '', 'require_explicit_swarm_model', `【龙骑士】新建成员需要显式指定 model。当前配置如下。\n${formatRoleTable(config)}`);
  }
  if (!explicitModel(requested, catalog)) {
    return deny(role, '', 'invalid_swarm_model', '【龙骑士】模型与强度不匹配，请从可用目录选择完整的 model。');
  }
  return allow(role, model);
}

function hostLabel(model, catalog) {
  const parsed = splitModel(model, catalog);
  const entry = parsed && catalogEntry(parsed, catalog);
  if (!entry) return '';
  const base = baseLabel(entry);
  if (!base || /[\x00-\x1f\x7f]/.test(base)) return '';
  const effort = parsed.effort;
  if (!effort) return base;
  return `${base} (${effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1)})`;
}

// 沿用上游标记，使与天工并用及重复调用都不会给同一委派追加两次提示。
const DELEGATE_MARKER = '【天工胶水委派】';
const DELEGATE_FOOTER = `\n${DELEGATE_MARKER}仅修改约定写范围，严禁执行 git add/commit 或再派可写子代理，不得自审放行；完成后仅回报改动文件、最小验证结果与未决风险。`;

function routeSubagent(args, routing, catalog) {
  const config = sanitizeRouting(routing);
  const type = text(args.TypeName ?? args.typeName).toLowerCase();
  const current = text(args.Model ?? args.model).toLowerCase();
  const prompt = args.Prompt ?? args.prompt;
  const delegate = type === 'self' && /^\[delegate\][ \t]*\r?\n\S/.test(text(prompt));
  const inherited = !current || current === 'inherit';
  const role = delegate ? 'l2Worker' : 'subagent';
  const abstract = inherited || /^(?:auto|default|pro|flash|flash_lite)$/.test(current);
  const explicit = abstract ? normalize(current).replace('_', '-') : explicitModel(current, catalog);
  if (!abstract && !explicit) {
    return deny(role, '', 'invalid_subagent_model', '【龙骑士】子代理的模型与强度不匹配，请选择可用组合。');
  }
  const flash = current === 'flash' && config.overrideSubagentFlash;
  const readOnly = type !== 'self' && config.enforceResearchSubagentFlash
    && config.readOnlySubagentTypes.includes(type);
  const patch = {};
  if (delegate && !prompt.includes(DELEGATE_MARKER)) {
    patch['prompt' in args && !('Prompt' in args) ? 'prompt' : 'Prompt'] = prompt + DELEGATE_FOOTER;
  }
  if (flash || (inherited && (delegate || readOnly))) {
    // 原始配置也可能由调用方直接传入。遇到无效目标时不把另一型号当作用户配置下发。
    const l2 = routing?.roles?.l2Worker ?? config.roles.l2Worker;
    const target = delegate && isValidModel(l2, catalog) ? l2
      : routing?.researchSubagentModel ?? config.researchSubagentModel;
    const model = splitModel(target, catalog)?.id;
    const label = hostLabel(model, catalog);
    if (label) {
      patch['model' in args && !('Model' in args) ? 'model' : 'Model'] = label;
      const rule = delegate ? 'route_delegate_subagent_model'
        : flash ? 'override_subagent_flash' : 'enforce_research_subagent_model';
      return allow(role, model, rule, patch, `【龙骑士】已按${delegate ? 'L2 实施' : '子代理'}配置选用 ${label}。`);
    }
  }
  return allow(role, explicit, '', Object.keys(patch).length ? patch : undefined);
}

function inspectModelKeys(obj, defaultKey) {
  const hasUpper = Object.hasOwn(obj, 'Model') && obj.Model !== undefined;
  const hasLower = Object.hasOwn(obj, 'model') && obj.model !== undefined;
  if (hasUpper && hasLower && obj.Model !== obj.model) {
    return { conflict: true, present: true, rawValue: '', keys: ['Model', 'model'] };
  }
  if (hasUpper && hasLower) {
    return { conflict: false, present: true, rawValue: obj.Model, keys: ['Model', 'model'] };
  }
  if (hasUpper) {
    return { conflict: false, present: true, rawValue: obj.Model, keys: ['Model'] };
  }
  if (hasLower) {
    return { conflict: false, present: true, rawValue: obj.model, keys: ['model'] };
  }
  return { conflict: false, present: false, rawValue: '', keys: [defaultKey] };
}

function assignModelKeys(target, keys, value) {
  for (const key of keys) target[key] = value;
  return target;
}

function hasNonEmptyEffortParam(obj) {
  for (const key of EFFORT_KEYS) {
    if (!Object.hasOwn(obj, key)) continue;
    const val = obj[key];
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' && val.trim() === '') continue;
    return key;
  }
  return '';
}

function buildGatewayEnvelope(ctx, {
  result,
  role,
  rule = '',
  model = '',
  roleSelection = '',
  finalTier = '',
  expectedModel = '',
  ambiguousTiers = [],
  unverifiableReason = '',
}) {
  const gatewayConfigVersion = typeof ctx.gatewayState?.configVersion === 'string'
    ? ctx.gatewayState.configVersion
    : '';
  const meta = {
    mode: 'gateway',
    callerModel: ctx.callerModel,
    roleSelection,
    finalTier,
    expectedModel,
    gatewayConfigVersion,
    role,
    rule,
  };
  if (ambiguousTiers.length > 0) meta.ambiguousTiers = [...ambiguousTiers];
  if (unverifiableReason) meta.unverifiableReason = unverifiableReason;

  const out = {
    result,
    role,
    rule,
    model,
    mode: 'gateway',
    callerModel: ctx.callerModel,
    roleSelection,
    finalTier,
    expectedModel,
    gatewayConfigVersion,
    meta,
  };
  if (ambiguousTiers.length > 0) out.ambiguousTiers = [...ambiguousTiers];
  if (unverifiableReason) out.unverifiableReason = unverifiableReason;
  if (ctx.gatewayState?.sourceStatus === 'unconfirmed') {
    out.sourceStatus = 'unconfirmed';
    out.diagnostic = ctx.gatewayState.diagnostic || '';
  }
  return out;
}

function gatewayAllow(ctx, {
  role,
  rule = '',
  model = '',
  overwrite,
  reason,
  roleSelection = '',
  finalTier = '',
  expectedModel = '',
  unverifiableReason = '',
}) {
  const result = { decision: 'allow' };
  if (overwrite && Object.keys(overwrite).length > 0) result.overwrite = overwrite;
  if (reason) result.reason = reason;
  return buildGatewayEnvelope(ctx, {
    result,
    role,
    rule,
    model,
    roleSelection,
    finalTier,
    expectedModel,
    unverifiableReason,
  });
}

function gatewayDeny(ctx, {
  role,
  model = '',
  rule,
  reason,
  roleSelection = '',
  ambiguousTiers = [],
  unverifiableReason = '',
}) {
  return buildGatewayEnvelope(ctx, {
    result: { decision: 'deny', reason },
    role,
    rule,
    model,
    roleSelection,
    finalTier: '',
    expectedModel: '',
    ambiguousTiers,
    unverifiableReason,
  });
}

function validateGatewayTasks(args, invalidRule, role, ctx, roleSelection = '') {
  const taskTiers = [];
  for (const list of [args.tasks, args.Tasks]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') continue;
      if (!isPlainObject(item)) {
        return {
          denied: gatewayDeny(ctx, {
            role,
            rule: invalidRule,
            reason: '【龙骑士】批量任务（tasks）包含非法条目格式（仅允许任务文本或任务对象），已拒绝整批派工。',
            roleSelection,
            unverifiableReason: 'tier_invalid',
          }),
        };
      }
      const modelInfo = inspectModelKeys(item, 'model');
      if (modelInfo.conflict) {
        return {
          denied: gatewayDeny(ctx, {
            role,
            rule: invalidRule,
            reason: '【龙骑士】批量任务（tasks）中同时存在不一致的 Model 与 model 参数，已拒绝整批派工。',
            roleSelection,
            unverifiableReason: 'tier_invalid',
          }),
        };
      }
      const isOmitted = !modelInfo.present || modelInfo.rawValue === '' || modelInfo.rawValue === null;
      if (!isOmitted) {
        if (typeof modelInfo.rawValue !== 'string' || !isValidGatewayTier(modelInfo.rawValue)) {
          return {
            denied: gatewayDeny(ctx, {
              role,
              rule: invalidRule,
              reason: '【龙骑士】批量任务（tasks）包含非法模型参数，网关模式仅接受 pro、flash、flash_lite、inherit，已拒绝整批派工。',
              roleSelection,
              unverifiableReason: 'tier_invalid',
            }),
          };
        }
        taskTiers.push(modelInfo.rawValue);
      }
      if (hasNonEmptyEffortParam(item)) {
        return {
          denied: gatewayDeny(ctx, {
            role,
            rule: 'invalid_effort',
            reason: '【龙骑士】批量任务（tasks）包含独立思考强度参数，网关模式下禁止通过参数指定强度，已拒绝整批派工。',
            roleSelection,
            unverifiableReason: 'tier_invalid',
          }),
        };
      }
    }
  }
  return { denied: null, taskTiers };
}

function resolveExplicitGatewayTier(gatewayState, tier, taskTiers) {
  const explicitRes = resolveExplicitTierModel(gatewayState, tier);
  if (explicitRes.status === 'bound') {
    if (taskTiers.some(itemTier => itemTier !== tier)) {
      return { expectedModel: '', unverifiableReason: 'tier_ambiguous' };
    }
    return { expectedModel: explicitRes.modelId, unverifiableReason: '' };
  }
  const invalidReason = ['multiple_elements', 'invalid_element', 'not_array', 'invalid_tier'].includes(explicitRes.reason);
  return { expectedModel: '', unverifiableReason: invalidReason ? 'tier_invalid' : 'tier_unbound' };
}

function routeGatewaySwarm(args, action, config, ctx) {
  const switching = action === 'model';
  const name = text(args.name);
  const self = switching && (!name || /^(?:coordinator|self)$/i.test(name));
  const role = roleFor(self ? text(ctx.selfName) : name);
  const roleSelectionForMeta = role ? (ctx.selection.roles[role] || '') : '';

  const modelInfo = inspectModelKeys(args, 'model');
  if (modelInfo.conflict) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_swarm_model',
      reason: '【龙骑士】同时传入了不一致的 Model 与 model 参数，请仅保留一个有效网关档位。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'tier_invalid',
    });
  }
  const isOmitted = !modelInfo.present || modelInfo.rawValue === '' || modelInfo.rawValue === null;
  if (!isOmitted && (typeof modelInfo.rawValue !== 'string' || !isValidGatewayTier(modelInfo.rawValue))) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_swarm_model',
      reason: '【龙骑士】网关模式下仅接受宿主档位 pro、flash、flash_lite、inherit，禁止直接传入显示名、原生模型 ID 或供应商完整模型 ID。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'tier_invalid',
    });
  }
  if (hasNonEmptyEffortParam(args)) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_effort',
      reason: '【龙骑士】网关模式下禁止传入独立思考强度参数，请通过 Magpie 档位绑定配置思考强度。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'tier_invalid',
    });
  }
  const taskCheck = validateGatewayTasks(args, 'invalid_swarm_model', role, ctx, roleSelectionForMeta);
  if (taskCheck.denied) return taskCheck.denied;
  const { taskTiers } = taskCheck;

  if (switching && isOmitted) {
    return gatewayAllow(ctx, {
      role,
      roleSelection: roleSelectionForMeta,
      finalTier: '',
      expectedModel: '',
      unverifiableReason: 'inherit_unknown_caller',
    });
  }

  const requested = isOmitted ? '' : modelInfo.rawValue;
  const locked = config.enforceMonitorModel && role === 'monitor';
  const missing = !requested || requested === 'inherit';
  const fill = !switching && missing && config.requireExplicitSwarmModel && config.autoFillModelByRoleName
    && Boolean(role) && role !== 'monitor';

  if (locked || fill) {
    const entry = resolveGatewayRoleEntry(role, ctx.gatewayState, ctx.selection);
    if (entry.status !== 'bound') {
      return gatewayDeny(ctx, {
        role,
        rule: 'gateway_model_unbound',
        reason: buildGatewayUnboundReason(entry, ctx.gatewayState),
        roleSelection: entry.selectedModel,
        ambiguousTiers: entry.ambiguousTiers,
        unverifiableReason: entry.unverifiableReason,
      });
    }
    const targetTier = entry.tier;
    if (locked && taskTiers.some(itemTier => itemTier !== targetTier)) {
      return gatewayDeny(ctx, {
        role,
        model: requested,
        rule: 'enforce_monitor_model',
        reason: `【龙骑士】monitor / narrator 的网关档位已锁定为 ${targetTier}（${entry.selectedModel}），批量任务不得指定其他档位。`,
        roleSelection: entry.selectedModel,
      });
    }
    if (!switching && !locked && config.requireExplicitSwarmModel && taskTiers.includes('inherit')) {
      const table = formatRoleTable(ctx.routing, { gateway: ctx.gatewayState, gatewayRouting: ctx.selection });
      return gatewayDeny(ctx, {
        role,
        rule: 'require_explicit_swarm_model',
        reason: `【龙骑士】批量任务（tasks）不得使用 inherit，新建成员需要显式指定网关档位（pro / flash / flash_lite）。当前配置如下。\n${table}`,
        roleSelection: entry.selectedModel,
      });
    }
    const heterogeneous = taskTiers.some(itemTier => itemTier !== targetTier);
    if (targetTier === requested) {
      return gatewayAllow(ctx, {
        role,
        model: targetTier,
        roleSelection: entry.selectedModel,
        finalTier: targetTier,
        expectedModel: heterogeneous ? '' : entry.expectedModel,
        unverifiableReason: heterogeneous ? 'tier_ambiguous' : '',
      });
    }
    if (switching) {
      return gatewayDeny(ctx, {
        role,
        model: requested,
        rule: 'enforce_monitor_model',
        reason: `【龙骑士】monitor / narrator 的网关档位已锁定为 ${targetTier}（${entry.selectedModel}）。`,
        roleSelection: entry.selectedModel,
      });
    }
    const overwrite = assignModelKeys({}, modelInfo.keys, targetTier);
    const rule = locked ? 'enforce_monitor_model' : 'autofill_swarm_model';
    return gatewayAllow(ctx, {
      role,
      rule,
      model: targetTier,
      overwrite,
      reason: `【龙骑士】已按${entry.label}的网关配置选用档位 ${targetTier}（${entry.selectedModel}）。`,
      roleSelection: entry.selectedModel,
      finalTier: targetTier,
      expectedModel: heterogeneous ? '' : entry.expectedModel,
      unverifiableReason: heterogeneous ? 'tier_ambiguous' : '',
    });
  }

  if (missing) {
    if (switching || !config.requireExplicitSwarmModel) {
      return gatewayAllow(ctx, {
        role,
        model: requested,
        roleSelection: roleSelectionForMeta,
        finalTier: requested,
        expectedModel: '',
        unverifiableReason: 'inherit_unknown_caller',
      });
    }
    const table = formatRoleTable(ctx.routing, { gateway: ctx.gatewayState, gatewayRouting: ctx.selection });
    return gatewayDeny(ctx, {
      role,
      rule: 'require_explicit_swarm_model',
      reason: `【龙骑士】新建成员需要显式指定网关档位（pro / flash / flash_lite）。当前配置如下。\n${table}`,
      roleSelection: roleSelectionForMeta,
    });
  }

  if (!switching && config.requireExplicitSwarmModel && taskTiers.includes('inherit')) {
    const table = formatRoleTable(ctx.routing, { gateway: ctx.gatewayState, gatewayRouting: ctx.selection });
    return gatewayDeny(ctx, {
      role,
      rule: 'require_explicit_swarm_model',
      reason: `【龙骑士】批量任务（tasks）不得使用 inherit，新建成员需要显式指定网关档位（pro / flash / flash_lite）。当前配置如下。\n${table}`,
      roleSelection: roleSelectionForMeta,
    });
  }

  const explicitCheck = resolveExplicitGatewayTier(ctx.gatewayState, requested, taskTiers);
  return gatewayAllow(ctx, {
    role,
    model: requested,
    roleSelection: roleSelectionForMeta,
    finalTier: requested,
    expectedModel: explicitCheck.expectedModel,
    unverifiableReason: explicitCheck.unverifiableReason,
  });
}

function routeGatewaySubagent(args, config, ctx) {
  const type = text(args.TypeName ?? args.typeName).toLowerCase();
  const prompt = args.Prompt ?? args.prompt;
  const delegate = type === 'self' && /^\[delegate\][ \t]*\r?\n\S/.test(text(prompt));
  const role = delegate ? 'l2Worker' : 'subagent';
  const roleSelectionForMeta = delegate
    ? (ctx.selection.roles.l2Worker || '')
    : (ctx.selection.researchSubagentModel || '');

  const modelInfo = inspectModelKeys(args, 'Model');
  if (modelInfo.conflict) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_subagent_model',
      reason: '【龙骑士】子代理同时传入了不一致的 Model 与 model 参数，请仅保留一个有效网关档位。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'tier_invalid',
    });
  }
  const isOmitted = !modelInfo.present || modelInfo.rawValue === '' || modelInfo.rawValue === null;
  if (!isOmitted && (typeof modelInfo.rawValue !== 'string' || !isValidGatewayTier(modelInfo.rawValue))) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_subagent_model',
      reason: '【龙骑士】网关模式下子代理仅接受宿主档位 pro、flash、flash_lite、inherit，禁止直接传入显示名、原生模型 ID 或供应商完整模型 ID。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'tier_invalid',
    });
  }
  if (hasNonEmptyEffortParam(args)) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_effort',
      reason: '【龙骑士】网关模式下禁止传入独立思考强度参数，请通过 Magpie 档位绑定配置思考强度。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'tier_invalid',
    });
  }
  const taskCheck = validateGatewayTasks(args, 'invalid_subagent_model', role, ctx, roleSelectionForMeta);
  if (taskCheck.denied) return taskCheck.denied;
  const { taskTiers } = taskCheck;

  const requested = isOmitted ? '' : modelInfo.rawValue;
  const inherited = !requested || requested === 'inherit';
  const flash = requested === 'flash' && config.overrideSubagentFlash;
  const readOnly = type !== 'self' && config.enforceResearchSubagentFlash
    && config.readOnlySubagentTypes.includes(type);

  const patch = {};
  if (delegate && typeof prompt === 'string' && !prompt.includes(DELEGATE_MARKER)) {
    patch['prompt' in args && !('Prompt' in args) ? 'prompt' : 'Prompt'] = prompt + DELEGATE_FOOTER;
  }

  if (flash || (inherited && (delegate || readOnly))) {
    const targetRoleKey = delegate ? 'l2Worker' : 'subagent';
    const entry = resolveGatewayRoleEntry(targetRoleKey, ctx.gatewayState, ctx.selection);
    if (entry.status !== 'bound') {
      return gatewayDeny(ctx, {
        role,
        rule: 'gateway_model_unbound',
        reason: buildGatewayUnboundReason(entry, ctx.gatewayState),
        roleSelection: entry.selectedModel,
        ambiguousTiers: entry.ambiguousTiers,
        unverifiableReason: entry.unverifiableReason,
      });
    }
    const targetTier = entry.tier;
    const heterogeneous = taskTiers.some(itemTier => itemTier !== targetTier);
    if (targetTier === requested) {
      return gatewayAllow(ctx, {
        role,
        model: targetTier,
        overwrite: Object.keys(patch).length ? patch : undefined,
        roleSelection: entry.selectedModel,
        finalTier: targetTier,
        expectedModel: heterogeneous ? '' : entry.expectedModel,
        unverifiableReason: heterogeneous ? 'tier_ambiguous' : '',
      });
    }
    assignModelKeys(patch, modelInfo.keys, targetTier);
    const rule = delegate ? 'route_delegate_subagent_model'
      : flash ? 'override_subagent_flash' : 'enforce_research_subagent_model';
    return gatewayAllow(ctx, {
      role,
      rule,
      model: targetTier,
      overwrite: patch,
      reason: `【龙骑士】已按${delegate ? 'L2 实施' : '子代理'}网关配置选用档位 ${targetTier}（${entry.selectedModel}）。`,
      roleSelection: entry.selectedModel,
      finalTier: targetTier,
      expectedModel: heterogeneous ? '' : entry.expectedModel,
      unverifiableReason: heterogeneous ? 'tier_ambiguous' : '',
    });
  }

  if (inherited) {
    return gatewayAllow(ctx, {
      role,
      model: requested,
      overwrite: Object.keys(patch).length ? patch : undefined,
      roleSelection: roleSelectionForMeta,
      finalTier: requested,
      expectedModel: '',
      unverifiableReason: 'inherit_unknown_caller',
    });
  }

  const explicitCheck = resolveExplicitGatewayTier(ctx.gatewayState, requested, taskTiers);
  return gatewayAllow(ctx, {
    role,
    model: requested,
    overwrite: Object.keys(patch).length ? patch : undefined,
    roleSelection: roleSelectionForMeta,
    finalTier: requested,
    expectedModel: explicitCheck.expectedModel,
    unverifiableReason: explicitCheck.unverifiableReason,
  });
}

function validateUnconfirmedTasks(
  args,
  invalidRule,
  role,
  ctx,
  roleSelection = '',
  { recognizeImplicitSwarm = false } = {}
) {
  let hasImplicitTaskModel = false;
  for (const list of [args.tasks, args.Tasks]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') continue;
      if (!isPlainObject(item)) {
        return {
          denied: gatewayDeny(ctx, {
            role,
            rule: invalidRule,
            reason: '【龙骑士】批量任务（tasks）包含非法条目格式（仅允许任务文本或任务对象），已拒绝整批派工。',
            roleSelection,
            unverifiableReason: 'config_unconfirmed',
          }),
          hasImplicitTaskModel: false,
        };
      }
      const modelInfo = inspectModelKeys(item, 'model');
      if (modelInfo.conflict) {
        return {
          denied: gatewayDeny(ctx, {
            role,
            rule: invalidRule,
            reason: '【龙骑士】批量任务（tasks）中同时存在不一致的 Model 与 model 参数，已拒绝整批派工。',
            roleSelection,
            unverifiableReason: 'config_unconfirmed',
          }),
          hasImplicitTaskModel: false,
        };
      }
      const isOmitted = !modelInfo.present || modelInfo.rawValue === '' || modelInfo.rawValue === null;
      if (isOmitted) {
        if (hasNonEmptyEffortParam(item)) {
          return {
            denied: gatewayDeny(ctx, {
              role,
              rule: 'invalid_effort',
              reason: '【龙骑士】批量任务（tasks）包含独立思考强度参数，已拒绝整批派工。',
              roleSelection,
              unverifiableReason: 'config_unconfirmed',
            }),
            hasImplicitTaskModel: false,
          };
        }
        continue;
      }

      const raw = typeof modelInfo.rawValue === 'string' ? modelInfo.rawValue : '';
      const trimmedLower = text(raw).toLowerCase();
      const isImplicit = recognizeImplicitSwarm && /^(?:auto|inherit|default)$/.test(trimmedLower);
      const isTier = Boolean(raw) && isValidGatewayTier(raw);
      const nativeId = (isTier || isImplicit) ? '' : explicitModel(raw, ctx.catalog);
      if (!isTier && !nativeId && !isImplicit) {
        return {
          denied: gatewayDeny(ctx, {
            role,
            rule: invalidRule,
            reason: '【龙骑士】批量任务（tasks）包含非法模型参数，已拒绝整批派工。',
            roleSelection,
            unverifiableReason: 'config_unconfirmed',
          }),
          hasImplicitTaskModel: false,
        };
      }
      if ((isTier || isImplicit) && hasNonEmptyEffortParam(item)) {
        return {
          denied: gatewayDeny(ctx, {
            role,
            rule: 'invalid_effort',
            reason: '【龙骑士】批量任务（tasks）包含独立思考强度参数，网关档位不得附加独立强度参数。',
            roleSelection,
            unverifiableReason: 'config_unconfirmed',
          }),
          hasImplicitTaskModel: false,
        };
      }
      if (nativeId) {
        const supplied = EFFORT_KEYS.filter(key => Object.hasOwn(item, key));
        const expected = splitModel(nativeId, ctx.catalog)?.effort;
        if (supplied.length && supplied.some(key => text(item[key]).toLowerCase() !== expected)) {
          return {
            denied: gatewayDeny(ctx, {
              role,
              rule: 'invalid_effort',
              reason: '【龙骑士】批量任务（tasks）中的思考强度与原生模型不一致。',
              roleSelection,
              unverifiableReason: 'config_unconfirmed',
            }),
            hasImplicitTaskModel: false,
          };
        }
      }
      if (isImplicit) hasImplicitTaskModel = true;
    }
  }
  return { denied: null, hasImplicitTaskModel };
}

function routeUnconfirmedSwarm(args, action, config, ctx) {
  const switching = action === 'model';
  const name = text(args.name);
  const self = switching && (!name || /^(?:coordinator|self)$/i.test(name));
  const role = roleFor(self ? text(ctx.selfName) : name);
  const roleSelectionForMeta = role ? (ctx.selection.roles[role] || '') : '';

  const modelInfo = inspectModelKeys(args, 'model');
  if (modelInfo.conflict) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_swarm_model',
      reason: '【龙骑士】同时传入了不一致的 Model 与 model 参数，请仅保留一个参数。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }

  const taskCheck = validateUnconfirmedTasks(args, 'invalid_swarm_model', role, ctx, roleSelectionForMeta, {
    recognizeImplicitSwarm: true,
  });
  if (taskCheck.denied) return taskCheck.denied;

  const isOmitted = !modelInfo.present || modelInfo.rawValue === '' || modelInfo.rawValue === null;
  if (switching && isOmitted) {
    if (hasNonEmptyEffortParam(args)) {
      return gatewayDeny(ctx, {
        role,
        rule: 'invalid_effort',
        reason: '【龙骑士】来源未确认时禁止附加独立思考强度参数。',
        roleSelection: roleSelectionForMeta,
        unverifiableReason: 'config_unconfirmed',
      });
    }
    return gatewayAllow(ctx, {
      role,
      roleSelection: roleSelectionForMeta,
      finalTier: '',
      expectedModel: '',
      unverifiableReason: 'config_unconfirmed',
    });
  }

  const raw = !isOmitted && typeof modelInfo.rawValue === 'string' ? modelInfo.rawValue : '';
  const trimmedLower = text(raw).toLowerCase();
  const locked = config.enforceMonitorModel && role === 'monitor';
  const missing = isOmitted || /^(?:auto|inherit|default)$/.test(trimmedLower);
  const fill = !switching && missing && config.requireExplicitSwarmModel && config.autoFillModelByRoleName
    && Boolean(role) && role !== 'monitor';

  if (locked || fill) {
    const entry = resolveGatewayRoleEntry(role, ctx.gatewayState, ctx.selection);
    return gatewayDeny(ctx, {
      role,
      rule: 'gateway_model_unbound',
      reason: buildGatewayUnboundReason(entry, ctx.gatewayState),
      roleSelection: entry.selectedModel,
      unverifiableReason: 'config_unconfirmed',
    });
  }

  if (missing) {
    if (switching || !config.requireExplicitSwarmModel) {
      if (hasNonEmptyEffortParam(args)) {
        return gatewayDeny(ctx, {
          role,
          rule: 'invalid_effort',
          reason: '【龙骑士】来源未确认时禁止附加独立思考强度参数。',
          roleSelection: roleSelectionForMeta,
          unverifiableReason: 'config_unconfirmed',
        });
      }
      const tier = isValidGatewayTier(raw) ? raw : '';
      return gatewayAllow(ctx, {
        role,
        model: tier,
        roleSelection: roleSelectionForMeta,
        finalTier: tier,
        expectedModel: '',
        unverifiableReason: 'config_unconfirmed',
      });
    }
    const table = formatRoleTable(ctx.routing, { gateway: ctx.gatewayState, gatewayRouting: ctx.selection });
    return gatewayDeny(ctx, {
      role,
      rule: 'require_explicit_swarm_model',
      reason: `【龙骑士】新建成员需要显式指定 model。当前状态如下。\n${table}`,
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }

  if (!switching && config.requireExplicitSwarmModel && taskCheck.hasImplicitTaskModel) {
    const table = formatRoleTable(ctx.routing, { gateway: ctx.gatewayState, gatewayRouting: ctx.selection });
    return gatewayDeny(ctx, {
      role,
      rule: 'require_explicit_swarm_model',
      reason: `【龙骑士】批量任务（tasks）不得使用 inherit / auto / default，新建成员需要显式指定 model。当前状态如下。\n${table}`,
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }

  const isTier = Boolean(raw) && isValidGatewayTier(raw);
  const nativeId = isTier ? '' : explicitModel(raw, ctx.catalog);
  if (!isTier && !nativeId) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_swarm_model',
      reason: '【龙骑士】模型参数无效，禁止直接传入供应商完整 ID 或不受支持的模型。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }
  if (isTier && hasNonEmptyEffortParam(args)) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_effort',
      reason: '【龙骑士】网关档位不得附加独立思考强度参数。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }
  if (nativeId) {
    const supplied = EFFORT_KEYS.filter(key => Object.hasOwn(args, key));
    const expected = splitModel(nativeId, ctx.catalog)?.effort;
    if (supplied.length && supplied.some(key => text(args[key]).toLowerCase() !== expected)) {
      return gatewayDeny(ctx, {
        role,
        model: nativeId,
        rule: 'invalid_effort',
        reason: '【龙骑士】思考强度与原生模型不一致，请使用完整型号。',
        roleSelection: roleSelectionForMeta,
        unverifiableReason: 'config_unconfirmed',
      });
    }
  }
  return gatewayAllow(ctx, {
    role,
    model: isTier ? raw : nativeId,
    roleSelection: roleSelectionForMeta,
    finalTier: isTier ? raw : '',
    expectedModel: '',
    unverifiableReason: 'config_unconfirmed',
  });
}

function routeUnconfirmedSubagent(args, config, ctx) {
  const type = text(args.TypeName ?? args.typeName).toLowerCase();
  const prompt = args.Prompt ?? args.prompt;
  const delegate = type === 'self' && /^\[delegate\][ \t]*\r?\n\S/.test(text(prompt));
  const role = delegate ? 'l2Worker' : 'subagent';
  const roleSelectionForMeta = delegate
    ? (ctx.selection.roles.l2Worker || '')
    : (ctx.selection.researchSubagentModel || '');

  const modelInfo = inspectModelKeys(args, 'Model');
  if (modelInfo.conflict) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_subagent_model',
      reason: '【龙骑士】子代理同时传入了不一致的 Model 与 model 参数，请仅保留一个参数。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }

  const isOmitted = !modelInfo.present || modelInfo.rawValue === '' || modelInfo.rawValue === null;
  const raw = !isOmitted && typeof modelInfo.rawValue === 'string' ? modelInfo.rawValue : '';
  const trimmedLower = text(raw).toLowerCase();
  const inherited = isOmitted || trimmedLower === 'inherit';
  const flash = trimmedLower === 'flash' && config.overrideSubagentFlash;
  const readOnly = type !== 'self' && config.enforceResearchSubagentFlash
    && config.readOnlySubagentTypes.includes(type);

  if (flash || (inherited && (delegate || readOnly))) {
    const targetRoleKey = delegate ? 'l2Worker' : 'subagent';
    const entry = resolveGatewayRoleEntry(targetRoleKey, ctx.gatewayState, ctx.selection);
    return gatewayDeny(ctx, {
      role,
      rule: 'gateway_model_unbound',
      reason: buildGatewayUnboundReason(entry, ctx.gatewayState),
      roleSelection: entry.selectedModel,
      unverifiableReason: 'config_unconfirmed',
    });
  }

  const taskCheck = validateUnconfirmedTasks(args, 'invalid_subagent_model', role, ctx, roleSelectionForMeta);
  if (taskCheck.denied) return taskCheck.denied;

  const patch = {};
  if (delegate && typeof prompt === 'string' && !prompt.includes(DELEGATE_MARKER)) {
    patch['prompt' in args && !('Prompt' in args) ? 'prompt' : 'Prompt'] = prompt + DELEGATE_FOOTER;
  }

  if (isOmitted) {
    if (hasNonEmptyEffortParam(args)) {
      return gatewayDeny(ctx, {
        role,
        rule: 'invalid_effort',
        reason: '【龙骑士】来源未确认时禁止附加独立思考强度参数。',
        roleSelection: roleSelectionForMeta,
        unverifiableReason: 'config_unconfirmed',
      });
    }
    return gatewayAllow(ctx, {
      role,
      model: '',
      overwrite: Object.keys(patch).length ? patch : undefined,
      roleSelection: roleSelectionForMeta,
      finalTier: '',
      expectedModel: '',
      unverifiableReason: 'config_unconfirmed',
    });
  }

  const isTier = Boolean(raw) && isValidGatewayTier(raw);
  const nativeId = isTier ? '' : explicitModel(raw, ctx.catalog);
  if (!isTier && !nativeId) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_subagent_model',
      reason: '【龙骑士】子代理模型参数无效，禁止直接传入供应商完整 ID 或不受支持的模型。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }
  if (isTier && hasNonEmptyEffortParam(args)) {
    return gatewayDeny(ctx, {
      role,
      rule: 'invalid_effort',
      reason: '【龙骑士】网关档位不得附加独立思考强度参数。',
      roleSelection: roleSelectionForMeta,
      unverifiableReason: 'config_unconfirmed',
    });
  }
  if (nativeId) {
    const supplied = EFFORT_KEYS.filter(key => Object.hasOwn(args, key));
    const expected = splitModel(nativeId, ctx.catalog)?.effort;
    if (supplied.length && supplied.some(key => text(args[key]).toLowerCase() !== expected)) {
      return gatewayDeny(ctx, {
        role,
        model: nativeId,
        rule: 'invalid_effort',
        reason: '【龙骑士】思考强度与原生模型不一致，请使用完整型号。',
        roleSelection: roleSelectionForMeta,
        unverifiableReason: 'config_unconfirmed',
      });
    }
  }
  return gatewayAllow(ctx, {
    role,
    model: isTier ? raw : nativeId,
    overwrite: Object.keys(patch).length ? patch : undefined,
    roleSelection: roleSelectionForMeta,
    finalTier: isTier ? raw : '',
    expectedModel: '',
    unverifiableReason: 'config_unconfirmed',
  });
}

/** result.overwrite 是宿主所需的参数补丁，未改写的字段由宿主保留。 */
export function routeTool(payload, routing, options = {}) {
  const { catalog = [], selfName = '', callerModel = '' } = options || {};
  const tool = text(payload?.toolCall?.name).toLowerCase();
  const args = payload?.toolCall?.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const action = text(args.action).toLowerCase();
  if (tool !== 'invoke_subagent' && (tool !== 'swarm' || !['add', 'create', 'model'].includes(action))) return null;

  const gatewayState = resolveTrustedGateway(routing, options);
  if (gatewayState) {
    const config = sanitizeRouting(routing);
    const ctx = {
      routing,
      gatewayState,
      selection: extractGatewaySelection(routing, options, gatewayState),
      catalog,
      selfName,
      callerModel: sanitizeCallerModel(callerModel),
    };
    if (gatewayState.sourceStatus === 'unconfirmed') {
      return tool === 'invoke_subagent'
        ? routeUnconfirmedSubagent(args, config, ctx)
        : routeUnconfirmedSwarm(args, action, config, ctx);
    }
    return tool === 'invoke_subagent'
      ? routeGatewaySubagent(args, config, ctx)
      : routeGatewaySwarm(args, action, config, ctx);
  }

  const routed = tool === 'invoke_subagent' ? routeSubagent(args, routing, catalog) :
    routeSwarm(args, action, sanitizeRouting(routing), catalog, selfName);
  // Native IDs include the effort. A contradictory separate effort would
  // otherwise survive the host's shallow overwrite of the model alone.
  const supplied = EFFORT_KEYS.filter(key => Object.hasOwn(args, key));
  if (routed.result.decision === 'allow' && routed.model && supplied.length) {
    const expected = splitModel(routed.model, catalog)?.effort;
    if (supplied.some(key => text(args[key]).toLowerCase() !== expected)) {
      if (routed.rule === 'enforce_monitor_model' && expected) {
        for (const key of supplied) routed.result.overwrite[key] = expected;
      } else {
        return deny(routed.role, routed.model, 'invalid_effort', '【龙骑士】思考强度与原生模型不一致，请使用完整型号。');
      }
    }
  }
  return routed;
}
