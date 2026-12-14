/**
 * 天工（TianGong）记忆路由表（方案 §2.5）与即时记忆入参校验
 * - 纯函数、零 I/O：即时记忆（MCP memory_*）、兜底补记与演进产出都按这张表决定写到哪里、怎么生效
 * - 回放工具（「记一下」回放、兜底提案核对）直接复用 routeMemory / routeMemorySaveInput
 */

import {
  MAX_MEMORY_BODY_CHARS,
  MAX_MEMORY_DESCRIPTION_CHARS,
  MAX_MEMORY_HOSTS,
  MAX_MEMORY_HOW_CHARS,
  MAX_MEMORY_REASON_CHARS,
  MAX_MEMORY_SAVE_TITLE_CHARS,
  MAX_MEMORY_TRIGGER_VALUE_CHARS,
  MAX_MEMORY_TRIGGER_VALUES,
  MAX_MEMORY_WHY_CHARS,
  MEMORY_BEHAVIOR_CONDITIONS,
  MEMORY_TYPES
} from './evolution-contract.mjs';
import { detectCredentialLabel, findContextualTriggerCredentials, findTriggerCredentials } from './privacy-redact.mjs';
import { isBroadCommandPattern } from './memory-delivery-format.mjs';

const VALID_TYPES = new Set(MEMORY_TYPES);
const HOST_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ERROR_CATEGORY_NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
const MIN_REASON_CHARS = 2;
const RELATIVE_DATE_RE = /(?:今天|昨天|前天|明天|后天|今早|今晚|昨晚|刚才|刚刚|本周|这周|上周|下周|本月|这个月|上个月|下个月|今年|去年|明年|最近几天|近几天|\b(?:today|yesterday|tomorrow|last week|next week|this week)\b)/i;

/**
 * 路由类别（§2.5 路由表逐行）
 * target：project_memory 项目记忆 | global_memory 全局记忆 | repo_shared 仓库共享经验 |
 *         project_rule 项目规则修订提案 | project_doc_pointer 项目文档加项目记忆指针 | skill_draft 技能草案
 * governance：immediate 当场生效（可撤销）| inbox 进收件箱审批
 */
export const MEMORY_ROUTES = Object.freeze({
  project_decision: Object.freeze({
    label: '本项目的决策、约束、进展、外部指针',
    target: 'project_memory',
    scope: 'project_private',
    defaultType: 'project',
    governance: 'immediate'
  }),
  project_feedback: Object.freeze({
    label: '用户对本项目做法的纠正或确认',
    target: 'project_memory',
    scope: 'project_private',
    defaultType: 'feedback',
    governance: 'immediate'
  }),
  cross_project_preference: Object.freeze({
    label: '跨项目的行为偏好与做法',
    target: 'global_memory',
    scope: 'global',
    defaultType: 'feedback',
    governance: 'inbox',
    inboxKind: 'memory_global'
  }),
  host_tool_usage: Object.freeze({
    label: '宿主专属的工具写法',
    target: 'global_memory',
    scope: 'global',
    defaultType: 'lesson',
    governance: 'inbox',
    inboxKind: 'memory_global',
    requiresHosts: true
  }),
  machine_fact: Object.freeze({
    label: '本机环境事实',
    target: 'global_memory',
    scope: 'global',
    defaultType: 'reference',
    governance: 'inbox',
    inboxKind: 'memory_global'
  }),
  repo_pitfall: Object.freeze({
    label: '协作者都会踩的仓库坑',
    target: 'repo_shared',
    scope: 'project_shared',
    defaultType: 'lesson',
    governance: 'inbox',
    inboxKind: 'memory_shared'
  }),
  project_rule_change: Object.freeze({
    label: '项目规则需要修改',
    target: 'project_rule',
    scope: '',
    defaultType: '',
    governance: 'inbox',
    inboxKind: 'rule_patch'
  }),
  project_material: Object.freeze({
    label: '大段项目资料',
    target: 'project_doc_pointer',
    scope: 'project_private',
    defaultType: 'reference',
    governance: 'immediate',
    note: '资料写进项目文档，项目记忆只留指向该文档的 reference 指针'
  }),
  reusable_workflow: Object.freeze({
    label: '可复用流程',
    target: 'skill_draft',
    scope: '',
    defaultType: '',
    governance: 'inbox',
    inboxKind: 'skill_draft'
  })
});

export const MEMORY_ROUTE_KINDS = Object.freeze(Object.keys(MEMORY_ROUTES));

/**
 * 按路由类别返回去向（未知类别返回 null）
 */
export function routeMemory(kind) {
  const route = MEMORY_ROUTES[String(kind || '')];
  return route ? { kind: String(kind), ...route } : null;
}

/**
 * 把 memory_save 的 scope 参数归一为 project / global / repo（未传时有工作区按 project，否则按 global）
 */
export function normalizeSaveScope(rawScope, { hasWorkspace = false } = {}) {
  const s = String(rawScope ?? '').trim().toLowerCase();
  if (s === 'project' || s === 'project_private') return 'project';
  if (s === 'global') return 'global';
  if (s === 'repo' || s === 'project_shared' || s === 'shared') return 'repo';
  return hasWorkspace ? 'project' : 'global';
}

/**
 * 由即时记忆入参推断路由类别：
 * project + feedback -> 项目反馈；project 其余类型 -> 项目决策/约束；
 * global + 标注宿主 -> 宿主工具写法；global + reference -> 本机环境事实；global 其余 -> 跨项目偏好；repo -> 仓库坑
 */
export function inferRouteKind({ type, scope, hosts = [], hasWorkspace = false } = {}) {
  const normScope = normalizeSaveScope(scope, { hasWorkspace });
  const t = String(type || '').trim().toLowerCase();
  if (normScope === 'repo') return 'repo_pitfall';
  if (normScope === 'project') return t === 'feedback' ? 'project_feedback' : 'project_decision';
  if (Array.isArray(hosts) && hosts.some((h) => String(h || '').trim())) return 'host_tool_usage';
  if (t === 'reference') return 'machine_fact';
  return 'cross_project_preference';
}

/**
 * 即时记忆入参的路由结论（memory_save 与回放共用）
 */
export function routeMemorySaveInput(input = {}) {
  const hasWorkspace = Boolean(String(input.workspaceRoot || input.workspaceHash || '').trim());
  const kind = inferRouteKind({
    type: input.type ?? input.memoryType,
    scope: input.scope,
    hosts: input.hosts,
    hasWorkspace
  });
  return routeMemory(kind);
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}

function charLength(text) {
  return Array.from(String(text || '')).length;
}

function invalid(code, message, field = '') {
  return { ok: false, code, message, ...(field ? { field } : {}) };
}

function validateStringList(raw, field, {
  maxItems = MAX_MEMORY_TRIGGER_VALUES, maxChars = MAX_MEMORY_TRIGGER_VALUE_CHARS, pattern = null, triggerKind = ''
} = {}) {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return invalid('INVALID_PARAMS', `${field} 必须为字符串数组`, field);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return invalid('INVALID_PARAMS', `${field} 只能包含字符串`, field);
    const v = item.trim();
    if (!v) continue;
    if (v.includes('[已脱敏:')) return invalid('INVALID_PARAMS', `${field} 不能包含脱敏占位符`, field);
    if ((triggerKind ? v.length : charLength(v)) > maxChars) return invalid('TOO_LONG', `${field} 单项不能超过 ${maxChars} 字`, field);
    // 去重、校验和规范化前逐个判断，不能让不同大小写的短选项或标识符绕过拒收。错误仅指出字段。
    const label = triggerKind ? findTriggerCredentials(v)[0]?.label : field === 'hosts' ? detectCredentialLabel(v) : '';
    if (label) {
      const name = triggerKind ? `triggers.${triggerKind}` : field;
      return invalid('SECRET_DETECTED', `检测到疑似${label}（字段 ${name}），记忆里不得保存任何密钥与凭据`, name);
    }
    if (pattern && !pattern.test(v)) return invalid('INVALID_PARAMS', `${field} 含非法取值`, field);
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  if (out.length > maxItems) return invalid('TOO_MANY', `${field} 最多 ${maxItems} 项`, field);
  return { ok: true, value: out };
}

const BEHAVIOR_CONDITION_SET = new Set(MEMORY_BEHAVIOR_CONDITIONS);

export function isRelativeTriggerPath(value) {
  const path = value.replace(/\\/g, '/');
  return Boolean(path && !path.startsWith('/') && !path.includes('\0') &&
    !/^(?:\.\/+)*[A-Za-z]:/.test(path) && !path.split('/').includes('..') && path.replace(/^\.\/+/, ''));
}

function checkCommandPatterns(triggers) {
  if (triggers?.some(t => t.kind === 'command' && isBroadCommandPattern(t.value))) {
    return invalid('INVALID_PARAMS', '命令触发器过宽，请限定程序及具体参数', 'triggers.commands');
  }
}
const TRIGGER_FIELDS = [
  ['errorCategories', 'error_category', { pattern: ERROR_CATEGORY_NAME_RE }],
  ['commands', 'command', {}],
  ['paths', 'path', {}],
  ['keywords', 'keyword', {}],
  ['behaviors', 'behavior', {}]
];

/**
 * 校验触发器参数：{ errorCategories, commands, paths, keywords, behaviors }
 * 返回 { ok, value: 触发器数组, kinds: 入参里出现过的类别（含空数组，表示清空该类）}；
 * 修订时只替换 kinds 列出的类别，{} 视为不改（见 evolution-store 的 mergeTriggerUpdate）
 */
export function validateTriggerParams(raw, { from = 'memory_save', rejectSecrets = false } = {}) {
  if (raw === undefined) return { ok: true, value: [], kinds: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => !TRIGGER_FIELDS.some(([field]) => field === key))) {
    return invalid('INVALID_PARAMS', 'triggers 只接受 errorCategories、commands、paths、keywords、behaviors 分组', 'triggers');
  }
  const out = [];
  const kinds = [];
  for (const [field, kind, opts] of TRIGGER_FIELDS) {
    if (raw[field] === null || (Array.isArray(raw[field]) && raw[field].some(v => typeof v === 'string' && !v.trim()))) {
      return invalid('INVALID_PARAMS', `triggers.${field} 请用非空字符串，清空该类别用空数组`, 'triggers.' + field);
    }
    const res = validateStringList(raw[field], `triggers.${field}`, { ...opts, triggerKind: rejectSecrets ? kind : '' });
    if (!res.ok) return res;
    if (raw[field] !== undefined && raw[field] !== null) kinds.push(kind);
    for (const value of res.value) {
      let clean = value;
      if (kind === 'path' && !isRelativeTriggerPath(value)) {
        return invalid('INVALID_PARAMS', 'triggers.paths 仅接受工作区内的相对路径', 'triggers.paths');
      }
      if (kind === 'error_category') clean = value.toLowerCase();
      if (kind === 'behavior') {
        clean = value.toLowerCase();
        if (!BEHAVIOR_CONDITION_SET.has(clean)) {
          return invalid('INVALID_PARAMS', `triggers.behaviors 只支持：${MEMORY_BEHAVIOR_CONDITIONS.join('、')}`, 'triggers.behaviors');
        }
      }
      out.push({ kind, value: clean, evidence: { from } });
    }
  }
  return { ok: true, value: out, kinds };
}

/** 新建兼容 MCP 的分组写法。修订按显式类别合并，禁止模型提交内部证据与指纹。 */
export function normalizeProposalTriggers(raw, { patch = false, internal = false, triggerKinds, title, body } = {}) {
  const bad = { ok: false, reason: '请核对触发器格式、类别和取值' };
  const grouped = {};
  if (Array.isArray(raw)) {
    for (const t of raw) {
      if (!t || typeof t !== 'object' || typeof t.value !== 'string') return bad;
      const spec = TRIGGER_FIELDS.find(([, kind]) => t.kind === kind);
      if (!spec || Object.keys(t).some(k => k !== 'kind' && k !== 'value' &&
          !(internal && k === 'evidence' && typeof t.evidence?.from === 'string' && Object.keys(t.evidence).length === 1))) return bad;
      (grouped[spec[0]] ??= []).push(t.value);
    }
  } else if (patch) return bad;
  const result = validateTriggerParams(Array.isArray(raw) ? grouped : raw, { rejectSecrets: true });
  if (!result.ok || scanTriggerContext(result.value, { title, body })) return bad;
  const broad = checkCommandPatterns(result.value);
  if (broad) return { ...bad, reason: broad.message, broad: true };
  // 复审批准时逐项比对原件。分组只用于校验，不能改变旧版合法数组顺序。
  let value = result.value.map(({ kind, value }) => ({ kind, value }));
  if (Array.isArray(raw)) {
    const key = t => t.kind + '\0' + t.value.trim().toLowerCase();
    const normalized = new Map(value.map(t => [key(t), t]));
    value = [...new Set(raw.map(key))].map(k => normalized.get(k));
  }
  const kinds = triggerKinds === undefined ? [...new Set(value.map(t => t.kind))] : triggerKinds;
  if (!Array.isArray(kinds) || kinds.some(k => !TRIGGER_FIELDS.some(([, kind]) => k === kind)) ||
      result.kinds.some(k => !kinds.includes(k))) return bad;
  return { ok: true, value, kinds: [...new Set(kinds)] };
}

function scanSecrets(fields) {
  for (const [name, value] of fields) {
    const label = detectCredentialLabel(value);
    if (label) return { field: name, label };
  }
  return null;
}

const CONTEXT_TRIGGER_KIND_ORDER = Object.freeze({ command: 0, keyword: 1, path: 2 });

/**
 * 除逐条校验（含无命令名的孤立短参数）外，再将同一条记忆的触发器、标题和正文合并校验，
 * 与记忆写入、库内扫描清洗同一口径。返回 { field, label } 或 null
 */
function scanTriggerContext(triggers, { title = '', body = '' } = {}) {
  const items = (Array.isArray(triggers) ? triggers : [])
    .filter((t) => t && t.kind in CONTEXT_TRIGGER_KIND_ORDER)
    .map((t, i) => ({ ...t, order: i }))
    .sort((a, b) => (CONTEXT_TRIGGER_KIND_ORDER[a.kind] - CONTEXT_TRIGGER_KIND_ORDER[b.kind]) || (a.order - b.order));
  if (items.length === 0) return null;
  const spans = findContextualTriggerCredentials({ title, body }, items.map((t) => String(t.value ?? '')));
  const hit = spans.findIndex((s) => s.length > 0);
  return hit >= 0 ? { field: `triggers.${items[hit].kind}`, label: spans[hit][0].label } : null;
}

/**
 * 校验 memory_save 入参：类型与长度上限、检测到密钥即拒绝、feedback 与 project 必须写清为什么与适用条件
 * 返回 { ok: true, value, warnings } 或 { ok: false, code, message, field }
 */
export function validateMemorySaveInput(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('INVALID_PARAMS', '参数必须为对象');
  const type = cleanText(raw.type).toLowerCase();
  if (!VALID_TYPES.has(type)) {
    return invalid('INVALID_TYPE', `type 必须为 ${MEMORY_TYPES.join(' / ')} 之一`, 'type');
  }
  const title = cleanText(raw.title).replace(/\s+/g, ' ');
  if (!title) return invalid('MISSING_FIELD', 'title 不能为空', 'title');
  if (charLength(title) > MAX_MEMORY_SAVE_TITLE_CHARS) {
    return invalid('TOO_LONG', `title 不能超过 ${MAX_MEMORY_SAVE_TITLE_CHARS} 字`, 'title');
  }
  const body = cleanText(raw.body);
  if (!body) return invalid('MISSING_FIELD', 'body 不能为空', 'body');
  if (charLength(body) > MAX_MEMORY_BODY_CHARS) {
    return invalid('TOO_LONG', `body 不能超过 ${MAX_MEMORY_BODY_CHARS} 字（大段资料请写进项目文档，记忆里只留指针）`, 'body');
  }
  const why = cleanText(raw.why);
  if (charLength(why) > MAX_MEMORY_WHY_CHARS) return invalid('TOO_LONG', `why 不能超过 ${MAX_MEMORY_WHY_CHARS} 字`, 'why');
  const howToApply = cleanText(raw.howToApply);
  if (charLength(howToApply) > MAX_MEMORY_HOW_CHARS) {
    return invalid('TOO_LONG', `howToApply 不能超过 ${MAX_MEMORY_HOW_CHARS} 字`, 'howToApply');
  }
  if (type === 'feedback' || type === 'project') {
    if (charLength(why) < MIN_REASON_CHARS) {
      return invalid('MISSING_WHY', `${type} 类记忆必须写清 why（为什么）`, 'why');
    }
    if (charLength(howToApply) < MIN_REASON_CHARS) {
      return invalid('MISSING_HOW_TO_APPLY', `${type} 类记忆必须写清 howToApply（适用条件）`, 'howToApply');
    }
  }
  const description = cleanText(raw.description).replace(/\s+/g, ' ');
  if (charLength(description) > MAX_MEMORY_DESCRIPTION_CHARS) {
    return invalid('TOO_LONG', `description 不能超过 ${MAX_MEMORY_DESCRIPTION_CHARS} 字`, 'description');
  }
  const hostsRes = validateStringList(raw.hosts, 'hosts', { maxItems: MAX_MEMORY_HOSTS, maxChars: 32, pattern: HOST_NAME_RE });
  if (!hostsRes.ok) return hostsRes;
  const triggersRes = validateTriggerParams(raw.triggers, { rejectSecrets: true });
  if (!triggersRes.ok) return triggersRes;

  let supersedes = [];
  if (raw.supersedes !== undefined && raw.supersedes !== null) {
    if (!Array.isArray(raw.supersedes)) return invalid('INVALID_PARAMS', 'supersedes 必须为记忆编号数组', 'supersedes');
    supersedes = [...new Set(raw.supersedes.map((v) => Math.trunc(Number(v))).filter((v) => Number.isInteger(v) && v > 0))];
    if (supersedes.length > 10) return invalid('TOO_MANY', 'supersedes 最多 10 项', 'supersedes');
  }

  const secret = scanSecrets([
    ['title', title],
    ['body', body],
    ['why', why],
    ['howToApply', howToApply],
    ['description', description],
    ['workspaceRoot', cleanText(raw.workspaceRoot)]
  ]) || scanTriggerContext(triggersRes.value, { title, body });
  if (secret) {
    return invalid('SECRET_DETECTED', `检测到疑似${secret.label}（字段 ${secret.field}），记忆里不得保存任何密钥与凭据`, secret.field);
  }

  const broad = checkCommandPatterns(triggersRes.value);
  if (broad) return broad;
  const warnings = [];
  if ((type === 'project' || type === 'feedback') && [body, why, howToApply].some((t) => RELATIVE_DATE_RE.test(t))) {
    warnings.push('内容里有相对日期（如「今天」「下周」），请改写成绝对日期后用 memory_update 修订');
  }
  const scope = normalizeSaveScope(raw.scope, { hasWorkspace: Boolean(cleanText(raw.workspaceRoot)) });
  if (scope === 'global' && type === 'project') {
    warnings.push('project 类记忆通常属于具体项目，确认是否应以 scope=project 记到项目记忆');
  }

  return {
    ok: true,
    value: {
      type,
      title,
      body,
      why,
      howToApply,
      description,
      hosts: hostsRes.value.map((h) => h.toLowerCase()),
      triggers: triggersRes.value,
      triggerKinds: triggersRes.kinds,
      supersedes,
      scope,
      workspaceRoot: cleanText(raw.workspaceRoot)
    },
    warnings
  };
}

/**
 * 校验 memory_update 的修订补丁（至少一项；与 memory_save 同样的长度、密钥与必填约束；reason 必填）。
 * currentTitle / currentBody 为修订前的标题与正文：补丁里的触发器连同（修订后的）标题、正文合并校验
 */
export function validateMemoryPatch(raw = {}, { currentType = '', currentTitle = '', currentBody = '' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('INVALID_PARAMS', '参数必须为对象');
  const reason = cleanText(raw.reason);
  if (charLength(reason) < MIN_REASON_CHARS) return invalid('MISSING_REASON', '修订必须写明原因 reason', 'reason');
  if (charLength(reason) > MAX_MEMORY_REASON_CHARS) return invalid('TOO_LONG', `reason 不能超过 ${MAX_MEMORY_REASON_CHARS} 字`, 'reason');
  const patch = {};
  if (raw.type !== undefined) {
    const t = cleanText(raw.type).toLowerCase();
    if (!VALID_TYPES.has(t)) return invalid('INVALID_TYPE', `type 必须为 ${MEMORY_TYPES.join(' / ')} 之一`, 'type');
    patch.memoryType = t;
  }
  if (raw.title !== undefined) {
    const title = cleanText(raw.title).replace(/\s+/g, ' ');
    if (!title) return invalid('MISSING_FIELD', 'title 不能为空', 'title');
    if (charLength(title) > MAX_MEMORY_SAVE_TITLE_CHARS) return invalid('TOO_LONG', `title 不能超过 ${MAX_MEMORY_SAVE_TITLE_CHARS} 字`, 'title');
    patch.title = title;
  }
  if (raw.body !== undefined) {
    const body = cleanText(raw.body);
    if (!body) return invalid('MISSING_FIELD', 'body 不能为空', 'body');
    if (charLength(body) > MAX_MEMORY_BODY_CHARS) return invalid('TOO_LONG', `body 不能超过 ${MAX_MEMORY_BODY_CHARS} 字`, 'body');
    patch.body = body;
  }
  if (raw.why !== undefined) {
    const why = cleanText(raw.why);
    if (charLength(why) > MAX_MEMORY_WHY_CHARS) return invalid('TOO_LONG', `why 不能超过 ${MAX_MEMORY_WHY_CHARS} 字`, 'why');
    patch.why = why;
  }
  if (raw.howToApply !== undefined) {
    const how = cleanText(raw.howToApply);
    if (charLength(how) > MAX_MEMORY_HOW_CHARS) return invalid('TOO_LONG', `howToApply 不能超过 ${MAX_MEMORY_HOW_CHARS} 字`, 'howToApply');
    patch.howToApply = how;
  }
  if (raw.description !== undefined) {
    const d = cleanText(raw.description).replace(/\s+/g, ' ');
    if (charLength(d) > MAX_MEMORY_DESCRIPTION_CHARS) return invalid('TOO_LONG', `description 不能超过 ${MAX_MEMORY_DESCRIPTION_CHARS} 字`, 'description');
    patch.description = d;
  }
  if (raw.hosts !== undefined) {
    const hostsRes = validateStringList(raw.hosts, 'hosts', { maxItems: MAX_MEMORY_HOSTS, maxChars: 32, pattern: HOST_NAME_RE });
    if (!hostsRes.ok) return hostsRes;
    patch.hosts = hostsRes.value.map((h) => h.toLowerCase());
  }
  if (raw.triggers !== undefined) {
    const trig = validateTriggerParams(raw.triggers, { from: 'memory_update', rejectSecrets: true });
    if (!trig.ok) return trig;
    // 只替换入参里出现的类别；{} 视为不改，精确指纹等未出现的类别与原有证据都保留
    if (trig.kinds.length > 0) {
      patch.triggers = trig.value;
      patch.triggerKinds = trig.kinds;
    }
  }
  const changedKeys = Object.keys(patch);
  if (changedKeys.length === 0) return invalid('EMPTY_PATCH', '至少提供一项要修订的字段');
  const effectiveType = patch.memoryType || String(currentType || '');
  if ((effectiveType === 'feedback' || effectiveType === 'project')) {
    if (patch.why !== undefined && charLength(patch.why) < MIN_REASON_CHARS) {
      return invalid('MISSING_WHY', `${effectiveType} 类记忆的 why 不能为空`, 'why');
    }
    if (patch.howToApply !== undefined && charLength(patch.howToApply) < MIN_REASON_CHARS) {
      return invalid('MISSING_HOW_TO_APPLY', `${effectiveType} 类记忆的 howToApply 不能为空`, 'howToApply');
    }
  }
  const secret = scanSecrets([
    ...['title', 'body', 'why', 'howToApply', 'description'].filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]]),
    ['reason', reason]
  ]) || scanTriggerContext(patch.triggers || [], {
    title: patch.title !== undefined ? patch.title : String(currentTitle || ''),
    body: patch.body !== undefined ? patch.body : String(currentBody || '')
  });
  if (secret) {
    return invalid('SECRET_DETECTED', `检测到疑似${secret.label}（字段 ${secret.field}），记忆里不得保存任何密钥与凭据`, secret.field);
  }
  const broad = checkCommandPatterns(patch.triggers);
  if (broad) return broad;
  return { ok: true, value: { patch, reason } };
}
