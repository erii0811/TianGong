import { resolveModelPrice } from '../usage/pricing.mjs';

const ROLES = { implement: ['read', 'write'], review: ['read'], verify: ['read', 'test'] };
const EFFORTS = ['low', 'medium', 'high'];
const OVERHEAD = ['startupMs', 'copyMs', 'inferenceMs', 'communicationMs', 'conflictMs', 'mergeVerifyMs'];
const count = value => Number.isSafeInteger(value) && value >= 0;
const amount = value => Number.isFinite(value) && value >= 0;
const allows = (list, value) => list === undefined || (Array.isArray(list) && list.includes(value));

// 输入为证据范围已校验的工作区相对路径。保守合并 Windows 大小写、分隔符和 Unicode 别名。
function scope(files) {
  if (!Array.isArray(files) || !files.length) return null;
  const paths = new Set();
  for (const file of files) {
    if (typeof file !== 'string' || /[<>:"|?*\x00-\x1f]/.test(file)) return null;
    const path = file.replaceAll('\\', '/').normalize().toLowerCase();
    if (path.split('/').some(part => !part || /[ .]$/.test(part))) return null;
    paths.add(path);
  }
  return paths;
}

// files 是证据范围允许的最大范围，仅经调度器判为只读的角色才可共享它。
function occupancy(task, role) {
  const declared = scope(task?.files);
  const reads = task?.readFiles ?? [];
  const resources = task?.resources ?? [];
  if (!declared || !Array.isArray(reads) || !Array.isArray(resources)
    || resources.some(key => typeof key !== 'string' || !/^[\w.-]+:[\w./-]{1,128}$/.test(key))) return null;
  const extra = reads.length ? scope(reads) : new Set();
  if (!extra) return null;
  return {
    files: new Set([...declared, ...extra]),
    writes: role === 'review' || role === 'verify' ? new Set() : declared,
    resources: new Set(resources.map(key => key.toLowerCase())),
  };
}

function conflicts(a, b) {
  if (!a || !b) return true;
  for (const key of a.resources) if (b.resources.has(key)) return true;
  for (const [writers, readers] of [[a.writes, b.files], [b.writes, a.files]]) {
    for (const file of writers) for (const path of readers) {
      if (file === path || file.startsWith(path + '/') || path.startsWith(file + '/')) return true;
    }
  }
  return false;
}

function profile(task, override = {}) {
  const role = override.role ?? task.role ?? (task.canVerify || /^(?:验收|验证|verify\b)/i.test(task.title)
    ? 'verify' : /^(?:审查|复核|review\b)/i.test(task.title) ? 'review' : 'implement');
  const size = task.changedFiles?.length || task.files?.length || 0;
  const critical = Array.isArray(task.files) && task.files.some(path =>
    /(?:^|[\/\\])(?:security|auth|permissions?|migrations?|deploy|\.github|package(?:-lock)?\.json)(?:[\/\\.]|$)/i.test(path));
  const risk = critical || task.snapshotUnavailable || task.risk === 'high' || size > 6 ? 'high'
    : task.status === 'stale' || size > 2 || task.risk === 'medium' ? 'medium' : 'low';
  const effort = risk === 'high' ? 'high' : risk === 'low' && role !== 'implement' ? 'low' : 'medium';
  return { role, risk, effort, size };
}

// 仅接收宿主提供的同任务、同配置对照。elapsedMs 为并行关键路径，六类增量耗时另计。
// 不拿别的任务的收益填空，不因失败或缺失成本而只保留成功样本。
function comparison(history, id, model, role, effort) {
  const rows = history.filter(row => row?.id === id && row.model === model && row.role === role && row.effort === effort);
  let total = 0;
  let peak = 0;
  let valid = rows.length > 0;
  let failures = 0;
  for (const row of rows) {
    if (count(row.tokens)) peak = Math.max(peak, row.tokens);
    if (row.success === false) failures++;
    const overhead = OVERHEAD.every(key => amount(row[key]))
      ? OVERHEAD.reduce((sum, key) => sum + row[key], 0) : row.overheadMs;
    const rework = row.avoidedReworkMs ?? 0;
    if (row.success !== true || !amount(row.soloMs) || !row.soloMs || !amount(row.elapsedMs)
      || !row.elapsedMs || !amount(rework) || !amount(overhead)) valid = false;
    else total += row.soloMs - row.elapsedMs + rework - overhead;
  }
  const netGainMs = valid && Number.isFinite(total) ? Math.floor(total / rows.length) : null;
  return { netGainMs, samples: rows.length, failures, peak };
}

function rateFor(model, priceTable) {
  if (amount(model.costPerMillion) && model.costPerMillion <= 1e6) return model.costPerMillion;
  const spec = resolveModelPrice(model.id, priceTable)?.spec;
  // 无输入/输出分桶时按价格上界预留。未知价格不得记为免费。
  return spec ? Math.max(...Object.values(spec)) : null;
}

// 如 0.03 - 0.01 比 0.02 略小，仅容忍浮点尾数误差。
function overCost(required, available) {
  return available !== Infinity && (required === null || required - available > required * Number.EPSILON);
}

function route(task, options, remainingTokens, remainingCost) {
  const override = options.overrides?.[task.id] ?? {};
  const { role, risk, effort: preferred, size } = profile(task, override);
  const pinned = override.model ?? options.model;
  const fixed = override.effort ?? options.effort;
  const base = { id: task.id, role, risk, selected: false, conflicts: [], model: '', effort: fixed || preferred,
    estimatedTokens: 0, estimatedCost: null, netGainMs: null };
  if (typeof role !== 'string' || !Object.hasOwn(ROLES, role)
    || (task.requiredTools !== undefined && !Array.isArray(task.requiredTools))) return { ...base, reason: 'permissions' };
  const tools = [...ROLES[role], ...(task.requiredTools ?? [])];
  if (!tools.every(tool => allows(options.tools, tool))) return { ...base, reason: 'permissions' };
  const models = options.models.filter(model => typeof model?.id === 'string' && model.id.trim() && model.available !== false
    && (!pinned || pinned === model.id) && allows(model.roles, role));
  if (!models.length) return { ...base, reason: 'model-unavailable' };
  const routes = [];
  let reason = 'permissions';
  for (const model of models) {
    if (!tools.every(tool => allows(model.tools, tool))) continue;
    reason = 'effort-unavailable';
    const efforts = EFFORTS.filter(value => (!fixed || fixed === value)
      && allows(model.efforts, value) && allows(options.efforts, value));
    const rate = rateFor(model, options.priceTable);
    for (const effort of efforts) {
      const { peak, ...record } = comparison(options.history, task.id, model.id, role, effort);
      // 推理与文件读取的保守规划值，仅用于预算预留，不作为收益或实际消耗的证据。
      const output = { low: 512, medium: 1024, high: 2048 }[effort];
      const work = task.estimatedTokens ?? (512 + size * 512 + output);
      const context = options.contextTokens ?? 0;
      const estimatedTokens = count(work) && work && count(context) ? Math.max(context + work, peak) : 0;
      const estimatedCost = rate === null ? null : estimatedTokens * rate / 1e6;
      const reason = !estimatedTokens || !count(model.contextWindow) || estimatedTokens > model.contextWindow ? 'context'
        : estimatedTokens > remainingTokens ? 'budget'
        : overCost(estimatedCost, remainingCost) ? 'cost-budget' : '';
      routes.push({ ...base, ...record, model: model.id, effort, estimatedTokens, estimatedCost, reason,
        distance: Math.abs(EFFORTS.indexOf(preferred) - EFFORTS.indexOf(effort)),
        pressure: estimatedTokens / model.contextWindow });
    }
  }
  if (!routes.length) return { ...base, reason };
  routes.sort((a, b) => Boolean(a.reason) - Boolean(b.reason)
    || Math.max(0, b.netGainMs) - Math.max(0, a.netGainMs)
    || a.distance - b.distance || a.failures - b.failures
    || (a.estimatedCost ?? Infinity) - (b.estimatedCost ?? Infinity) || a.pressure - b.pressure);
  const { pressure, distance, ...best } = routes[0];
  return { ...best, serial: risk === 'high' || pressure >= 0.8 };
}

function exclusion(item, task, paths, { byId, active, mode, requested, serial, limit }) {
  const recheck = task.status === 'verified' && item.role === 'review' && requested?.includes(task.id);
  if (task.status === 'verified' && !recheck) return 'verified';
  if ((!recheck && !['ready', 'stale'].includes(task.status)) || task.blockedBy?.length
    || task.dependsOn?.some(id => byId.get(id)?.status !== 'verified' || active.some(job => job.id === id))) return 'blocked';
  if (!paths) return 'scope';
  if (item.conflicts.includes(item.id)) return 'active';
  if (item.conflicts.length) return 'conflict';
  if (requested && !requested.includes(item.id)) return 'requested-only';
  if (item.reason) return item.reason;
  if (!requested) {
    if (mode === 'assist') return 'assist';
    if (mode === 'orchestrate') return 'manual-required';
    if (task.snapshotUnavailable || item.netGainMs === null) return 'no-evidence';
    if (item.netGainMs <= 0) return 'no-gain';
  }
  if (serial || active.length >= limit || (item.serial && active.length)) return 'concurrency';
  return '';
}

/**
 * 对 evaluate().tasks 生成单轮建议，无派发、写盘或授权副作用。requested 一旦给出就是
 * 本轮唯一手动候选列表。预算扣除已发生及调用方已预留的部分后，再逐项预留本轮消耗。
 */
export function schedule(tasks, options = {}) {
  const mode = ['orchestrate', 'auto', 'adaptive'].includes(options.mode) ? options.mode : 'assist';
  const requested = options.requested === undefined ? null : Array.isArray(options.requested) ? options.requested : [];
  const jobs = options.active === undefined ? [] : Array.isArray(options.active) ? options.active : [null];
  const active = jobs.map(job => ({ id: job?.id, paths: occupancy(job, job?.role) }));
  const byId = new Map(tasks.map(task => [task.id, task]));
  const limit = options.limit === undefined ? 2 : count(options.limit) ? Math.min(64, options.limit) : 0;
  const remaining = (budget, spent, valid) => budget === undefined ? Infinity
    : valid(budget) && valid(spent) ? Math.max(0, budget - spent) : 0;
  let tokens = remaining(options.tokenBudget, options.spentTokens ?? 0, count);
  let cost = remaining(options.costBudget, options.spentCost ?? 0, amount);
  let estimatedTokens = 0;
  let estimatedCost = 0;
  let serial = jobs.some(job => !job || job.serial || profile(job).risk === 'high'
    || (byId.has(job.id) && profile(byId.get(job.id)).risk === 'high'));
  const routing = { ...options, models: Array.isArray(options.models) ? options.models : [],
    history: Array.isArray(options.history) ? options.history : [] };
  const items = tasks.map(task => route(task, routing, tokens, cost));
  const order = [...items].sort((a, b) => requested ? requested.indexOf(a.id) - requested.indexOf(b.id)
    : (b.netGainMs ?? 0) - (a.netGainMs ?? 0));
  for (const item of order) {
    const task = byId.get(item.id);
    const paths = occupancy(task, item.role);
    // 前项预留之后可能只剩低开销配置可用，重选时仍保留手动锁定和同配置收益门槛。
    if (!item.reason && (item.estimatedTokens > tokens || overCost(item.estimatedCost, cost))) {
      Object.assign(item, route(task, routing, tokens, cost));
    }
    item.conflicts = active.filter(job => job.id === item.id || conflicts(paths, job.paths)).map(job => job.id);
    item.reason = exclusion(item, task, paths, { byId, active, mode, requested, serial, limit });
    if (item.reason) continue;
    item.reason = requested ? 'manual' : 'positive-gain';
    item.selected = true;
    active.push({ id: item.id, paths });
    serial = item.serial;
    tokens -= item.estimatedTokens;
    cost = Math.max(0, cost - (item.estimatedCost ?? 0));
    estimatedTokens += item.estimatedTokens;
    estimatedCost = item.estimatedCost === null || estimatedCost === null ? null : estimatedCost + item.estimatedCost;
  }
  const effectiveMode = mode === 'adaptive' ? requested ? 'orchestrate' : estimatedTokens ? 'auto' : 'assist' : mode;
  return { mode, effectiveMode, items, limit, availableSlots: serial ? 0 : Math.max(0, limit - active.length),
    estimatedTokens, estimatedCost, remainingTokens: tokens === Infinity ? null : tokens,
    remainingCost: cost === Infinity ? null : cost };
}
