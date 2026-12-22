/**
 * 原生派工的纯决策。配置、目录和当前成员均由调用方提供，不访问宿主或插件目录。
 * 角色边界及模型路由沿用 TianGong v1.10.1，另支持 create 与显式的 L1/L2 命名。
 */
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

export function formatRoleTable(routing) {
  const config = sanitizeRouting(routing);
  const rows = Object.entries(config.roles).map(([key, id]) => `${ROLE_LABEL[key]} ${id}`);
  return [...rows, `子代理 ${config.researchSubagentModel}`].join(' | ');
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

/** result.overwrite 是宿主所需的参数补丁，未改写的字段由宿主保留。 */
export function routeTool(payload, routing, { catalog = [], selfName = '' } = {}) {
  const tool = text(payload?.toolCall?.name).toLowerCase();
  const args = payload?.toolCall?.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const action = text(args.action).toLowerCase();
  if (tool !== 'invoke_subagent' && (tool !== 'swarm' || !['add', 'create', 'model'].includes(action))) return null;
  const routed = tool === 'invoke_subagent' ? routeSubagent(args, routing, catalog) :
    routeSwarm(args, action, sanitizeRouting(routing), catalog, selfName);
  // Native IDs include the effort. A contradictory separate effort would
  // otherwise survive the host's shallow overwrite of the model alone.
  const efforts = ['effort', 'reasoningEffort', 'reasoning_effort', 'Effort', 'ReasoningEffort'];
  const supplied = efforts.filter(key => Object.hasOwn(args, key));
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
