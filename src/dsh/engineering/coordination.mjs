import { randomUUID } from 'node:crypto';
import { resolve, relative } from 'node:path';
import { digest, reject, readStable } from './ledger.mjs';
import { workspaceOf } from './observers.mjs';
import { evaluate } from './blueprint.mjs';
import { inspectProject } from './inspection.mjs';
import { schedule } from './schedule.mjs';
import { createTiangongUsageProjectionDefinition } from '../usage/projection.mjs';
import { sumTotalTokens } from '../usage/types.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';

const modes = ['assist', 'orchestrate', 'auto', 'adaptive'];
const roles = ['implement', 'review', 'verify'];
const efforts = ['low', 'medium', 'high'];
const initial = () => ({ epoch: 0, mode: 'assist', limit: 2, tokenBudget: 32000, spent: 0, records: [] });
const positive = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const clean = value => typeof value === 'string' && value.length > 0 && value.length <= 128
  && stripControlAndBidi(value) === value && !findCredentialsWithBidiCuts(value).length
  && redactSensitiveText(value) === value;
const get = (ctx, key) => typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
const tag = id => digest(id).slice(0, 16);
export const scopeKey = task => digest(JSON.stringify([task.id, task.title, task.files, task.dependsOn, task.command, task.acceptance]));
const outstanding = record => !record.end;
const last = (state, id) => state.records.find(r => r.id === id);
const deadline = 10 * 60 * 1000;

// 只把当前本地、未委派且已由用户开启团队的根交给调度器。绝不从 RPC 创建父会话或启用团队。
function roots(ctx, root) {
  const team = get(ctx, 'agentTeams');
  const sub = get(ctx, 'subagents');
  const agents = get(ctx, 'agents');
  if (!team?.isEnabled || !sub?.rootOf || !agents?.list) return [];
  const rows = [];
  for (const lead of agents.list()) {
    try {
      if (lead.id !== lead.session.id || lead.session.header.origin === 'subagent'
        || workspaceOf(ctx, lead.session) !== root || sub.rootOf(lead) !== lead || !team.isEnabled(lead)) continue;
      const { running, limit } = sub.capacityOf(lead);
      if (!positive(limit, 100000) || !Number.isSafeInteger(running) || running < 0) continue;
      rows.push({ lead, key: tag(lead.id), running, limit });
    } catch { /* 已在卸载的会话不参与选择 */ }
  }
  return rows;
}

function allowed(ctx, lead) {
  const current = lead.model.current();
  const policy = get(ctx, 'subagentModelSelection')?.allowedRoutes?.();
  const routes = Array.isArray(policy) ? policy : [current];
  return routes.filter(x => clean(x?.provider) && clean(x?.model))
    .slice(0, 64).map(({ provider, model }) => ({ id: provider + '/' + model, provider, model }));
}

// 终点守卫只约束由本实例持有的子会话。宿主沙箱、审批、已有安全围栏仍然有效。
function guard(ctx, live, exec) {
  const job = live.get(exec.agent?.id);
  if (!job) return;
  const deny = '天工协作任务只允许访问明确分配的本地文件。';
  try {
    if (!job.assigned || job.closed || !get(ctx, 'agentTeams')?.isEnabled(job.lead) || exec.host || workspaceOf(ctx, exec.agent.session) !== job.root) return deny;
    const native = get(ctx, 'agentTeams').listTasks(job.lead).find(t => t.id === job.native);
    if (native?.ownerId !== exec.agent.id || native.status !== 'in_progress'
      || native.revision !== job.revision) return deny;
    if (exec.name !== 'read' && !(job.write && exec.name === 'edit')) return deny;
    const name = exec.arguments?.file_path;
    if (!name || typeof name !== 'string' || exec.arguments?.path != null || name.includes('\0')) return deny;
    const file = relative(job.root, resolve(job.root, name)).replaceAll('\\', '/');
    if (!job.files.includes(file) || !readStable(job.root, file, 4 * 1024 * 1024)) return deny;
  } catch { return deny; }
}

function options(input, state) {
  const mode = input.mode ?? state.mode;
  const limit = input.limit ?? state.limit;
  const tokenBudget = input.tokenBudget ?? state.tokenBudget;
  if (input.costBudget !== undefined) reject('unsupported-budget');
  if (!modes.includes(mode) || !positive(limit, 8) || !positive(tokenBudget, 10000000)
    || (input.role && !roles.includes(input.role)) || (input.effort && !efforts.includes(input.effort))) reject();
  return { mode, limit, tokenBudget };
}

export function createCoordination(ctx, { writable, priceTable = () => ({}) }) {
  const live = new Map();
  // dispose 拒绝不代表子会话已停止。保留终点拒绝，直至看到终态或由宿主确认已不活动。
  const quarantine = new Set();
  const projection = createTiangongUsageProjectionDefinition();
  let closed = false;
  let offGuard, offEvents;
  function install() {
    if (offGuard) return;
    const tools = get(ctx, 'tools');
    if (!tools?.guard || !ctx.on) reject('host-unavailable');
    offGuard = tools.guard(exec => quarantine.has(exec.agent?.id)
      ? '天工协作任务终态未知，禁止使用工具。' : guard(ctx, live, exec));
    if (typeof offGuard !== 'function') reject('host-unavailable');
    offEvents = ctx.on('session/event', (session, event) => {
      const job = live.get(session.id);
      if (!job) return;
      if (event?.type === 'tool/call') job.tools++;
      if (event?.type === 'assistant/message') job.requests++;
      job.usage = projection.apply(job.usage ?? projection.init(session.header), event);
      if (sumTotalTokens(job.usage.totals) >= job.reserve) void job.stop('budget').catch(() => {});
    });
  }
  function release() {
    if (live.size || quarantine.size) return;
    offEvents?.();
    offGuard?.();
    offGuard = offEvents = undefined;
  }
  const check = signal => {
    if (closed || signal?.aborted) reject('cancelled');
    if (!writable()) reject('read-only');
  };

  // 账本仅保存发送意图、关联 ID、限额和阶段证据。执行状态实时来自宿主及当前句柄。
  function update(ledger, payload, signal, fn) {
    check(signal);
    return ledger.update(data => {
      const state = data.coordination ??= initial();
      if (data.revision !== payload.revision || state.epoch !== payload.epoch) reject('conflict');
      fn(state, data);
      state.epoch++;
    });
  }

  async function launch(root, ledger, lead, task, row, record, signal) {
    const sub = get(ctx, 'subagents');
    const team = get(ctx, 'agentTeams');
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, signal].filter(Boolean));
    let handle, timer, reason, failure, starting = false, text = '', final;
    let disposal;
    const failedStop = Promise.withResolvers();
    const stopHandle = () => disposal ??= Promise.resolve().then(() => handle.dispose()).catch(() => {
      reason = 'uncertain';
      quarantine.add(record.child);
      failedStop.resolve(null);
      const clear = () => {
        if (quarantine.delete(record.child)) release();
      };
      Promise.resolve(handle.result).then(clear, clear);
    });
    const job = { root, lead, tools: 0, requests: 0, write: row.role === 'implement', files: task.files, reserve: row.estimatedTokens,
      async stop(why) {
        if (!reason) {
          reason = why;
          job.closed = true;
          controller.abort();
          if (handle) await stopHandle();
        }
        await job.finished;
      } };
    live.set(record.child, job);
    const save = change => ledger.update(data => {
      const state = data.coordination;
      const r = state?.records.find(item => item.child === record.child);
      if (!r || r.end) return false;
      change(r, state);
      state.epoch++;
    });
    const settle = result => {
      if (final) return;
      final = true;
      clearTimeout(timer);
      live.delete(record.child);
      try {
        const tokens = job.usage ? sumTotalTokens(job.usage.totals) : 0;
        const blocks = result?.output?.filter(x => x.type === 'text' && typeof x.text === 'string').map(x => x.text);
        if (blocks?.length && blocks.length <= 64 && blocks.reduce((n, x) => n + x.length, 0) <= 16384) {
          const response = blocks.join('\n');
          if ([response, blocks.join('')].every(s => !findCredentialsWithBidiCuts(s).length && redactSensitiveText(s) === s)) {
            text = redactSensitiveText(stripControlAndBidi(response));
          }
        }
        save((r, state) => {
          r.end = reason || (result?.stopReason === 'completed' ? 'returned' : 'failed');
          if (failure) r.failure = failure;
          r.at = Date.now();
          if (r.end === 'returned') r.returnProof = evaluate(root, ledger.read()).proofs.get(r.id) || '';
          r.tokens = tokens || null;
          r.tools = job.tools;
          r.requests = job.requests;
          if (tokens || !starting) state.spent += tokens - r.reserve;
          if (text) r.report = text.slice(0, 1200);
        });
      } finally { release(); }
    };
    // 先记意图。发布中断或落盘失败时，未闭合意图禁止自动重发。
    job.finished = (async () => {
      try {
        check(combined);
        const existing = record.native && team.listTasks(lead).find(t => t.id === record.native);
        const native = existing || await team.createTask(lead, {
          subject: task.title, description: task.acceptance, writeScopes: task.files,
        }, combined);
        save(r => { r.native = native.id; });
        check(combined);
        if (native.status === 'completed' || (native.ownerId && native.ownerId !== record.previous)
          || roots(ctx, root).find(x => x.lead === lead)?.lead !== lead) reject('conflict');
        const route = allowed(ctx, lead).find(x => x.id === row.model);
        const provider = sub.getProvider('spawn');
        if (!route || provider?.continuable !== true || provider.inheritsParentContext !== false) reject('host-unavailable');
        const livePlan = evaluate(root, ledger.read());
        const current = livePlan.tasks.find(x => x.id === task.id);
        if (!current || current.status === 'blocked' || current.status === 'verified'
          || livePlan.proofs.get(task.id) !== record.proof) reject('conflict');
        const prompt = ['本地协作任务，禁止越出声明文件，不得另派智能体。', row.role, task.title, task.acceptance,
          '允许文件 ' + JSON.stringify(task.files), record.summary, row.role === 'verify' ? '复查已有回执 ' + task.receiptId + '，该回执不能用于本次验收' : '', '报告实际交付与待验证项，验收由用户完成。'].join('\n');
        timer = setTimeout(() => { void job.stop('stalled').catch(() => {}); }, deadline);
        timer.unref?.();
        const admitted = save(r => { r.started = true; });
        if (last(admitted.coordination, task.id)?.child !== record.child || !last(admitted.coordination, task.id)?.started || last(admitted.coordination, task.id).end) reject('conflict');
        starting = true;
        handle = await sub.startActivation({ provider: 'spawn', parent: lead, childId: record.child,
          label: task.title.slice(0, 80), prompt: [{ type: 'text', text: prompt }], delivery: 'caller',
          signal: combined, maxDepth: sub.resolveMaxDepth(), agentOptions: { provider: route.provider,
            model: route.model, ...(row.supportsEffort ? { reasoningEffort: row.effort } : {}) } });
        if (combined.aborted || handle.childId !== record.child) reject('cancelled');
        const assigned = await team.updateTask(lead, { taskId: native.id, expectedRevision: native.revision,
          action: 'reassign', owner: record.child }, combined);
        check(combined);
        if (assigned.ownerId !== record.child || assigned.status !== 'in_progress') reject('conflict');
        job.native = native.id;
        job.revision = assigned.revision;
        job.assigned = true;
        const result = await Promise.race([handle.result, failedStop.promise]);
        if (disposal) await disposal;
        settle(result);
      } catch (error) {
        failure = ['tiangong/conflict', 'tiangong/cancelled', 'tiangong/host-unavailable', 'tiangong/read-only']
          .includes(error?.code) ? error.code : 'host';
        if (handle && !final) {
          job.closed = true;
          await stopHandle();
          if (reason !== 'uncertain') {
            try { await handle.result; } catch { reason = 'uncertain'; }
          }
        }
        settle(null);
      }
    })();
    await job.finished;
  }

  async function coordinate(root, ledger, input, signal) {
    const action = input.action ?? 'preview';
    const data = ledger.read();
    const state = data.coordination ?? initial();
    const review = evaluate(root, data);
    const tasks = review.tasks.map(t => ({ ...t, proof: review.proofs.get(t.id) }));
    const hosts = roots(ctx, root);
    const source = hosts.find(x => x.key === input.lead) ?? (!input.lead && hosts.length === 1 ? hosts[0] : null);
    const lead = source?.lead;
    const task = tasks.find(t => t.id === input.taskId);
    let prior = task && last(state, task.id);
    const config = options(input, state);
    const inspect = () => inspectProject(root, tasks, state.snapshot);
    const view = () => coordinate(root, ledger, { lead: input.lead }, signal);
    const ss = get(ctx, 'subagents');
    const team = get(ctx, 'agentTeams');
    if (action !== 'preview') {
      check(signal);
      if (data.revision !== input.revision || state.epoch !== input.epoch) reject('conflict');
      if (input.confirmed !== true) reject('confirmation-required');
    }

    if (action === 'checkpoint') {
      const { snapshot } = inspect();
      update(ledger, input, signal, s => {
        if (s.records.some(outstanding) || config.tokenBudget < s.spent) reject('conflict');
        Object.assign(s, config, { snapshot });
      });
      return view();
    }
    if (action === 'solo') {
      if (!task || task.status !== 'ready' || !task.proof || state.records.some(outstanding)) reject('conflict');
      update(ledger, input, signal, s => { s.solo = { id: task.id, key: scopeKey(task), proof: task.proof, start: Date.now() }; });
      return view();
    }
    if (['pause', 'cancel', 'takeover', 'close'].includes(action)) {
      if (!prior || !task || prior.key !== scopeKey(task) || prior.child !== input.child || prior.lead !== input.lead) reject('conflict');
      if (!lead && !(live.has(prior.child) && action !== 'close')) reject('conflict');
      const job = live.get(prior.child);
      if (job) {
        if (action === 'close') reject('evidence-required');
        await job.stop(action === 'pause' ? 'paused' : action);
        prior = last(ledger.read().coordination, task.id);
        if (!prior || prior.child !== input.child || !prior.end || prior.end === 'uncertain') reject('conflict');
      } else if (outstanding(prior) || prior.end === 'uncertain') {
        // 进程外的旧句柄不可假定已停止。只有宿主确认同一子项已不活动，才允许人工接管。
        if (action !== 'takeover') reject('conflict');
        const children = await ss.listDescendants(lead.id, signal);
        const child = children.find(c => c.id === prior.child && c.parentId === lead.id);
        if (child ? child.activity !== 'inactive' : prior.started || children.some(c => c.kind === 'diagnostic')) reject('conflict');
        update(ledger, input, signal, s => { Object.assign(last(s, task.id), { end: 'takeover', at: Date.now() }); });
        if (quarantine.delete(prior.child)) release();
      } else if (!['close', 'takeover', 'cancel'].includes(action)) reject('conflict');
      if (!job && prior.end && prior.end !== 'uncertain' && ['cancel','takeover'].includes(action)) {
        update(ledger, input, signal, s => { Object.assign(last(s, task.id), { end: action, at: Date.now() }); });
      }
      if (!lead) return view();
      if (action === 'close' && (prior.end !== 'returned' || !prior.verified || !prior.native)) reject('evidence-required');
      if (prior.native) {
        const t = team.listTasks(lead).find(t => t.id === prior.native);
        if (!t && action === 'close') reject('conflict');
        if (t && t.status !== 'completed') {
          if (t.ownerId && ![prior.child, lead.id].includes(t.ownerId)) reject('conflict');
          const op = action === 'close' ? 'complete' : action === 'cancel' ? 'delete'
            : action === 'takeover' ? 'reassign' : 'release';
          if (op === 'complete') {
            const current = ledger.read();
            const verified = evaluate(root, current).tasks.find(x => x.id === task.id);
            if (current.revision !== data.revision || verified?.status !== 'verified'
              || scopeKey(verified) !== prior.key || prior.receipt !== verified.receiptId
              || prior.returnProof !== review.proofs.get(task.id) || t.ownerId !== prior.child) reject('evidence-required');
          }
          check(signal);
          if (op !== 'release' || t.status === 'in_progress') {
            await team.updateTask(lead, { taskId: t.id, action: op, expectedRevision: t.revision,
              ...(op === 'reassign' ? { owner: lead.id } : {}) }, signal);
          }
        }
      }
      return view();
    }
    if (!['preview', 'dispatch', 'resume'].includes(action)) reject();
    const routes = lead ? allowed(ctx, lead) : [];
    const route = routes.find(x => x.id === input.model) ?? (!input.model ? routes[0] : null);
    const models = [];
    let supportsEffort = false;
    if (route) {
      try {
        const info = await get(ctx, 'llm').resolveModelInfo(route.provider, route.model, signal);
        const available = info.reasoning?.efforts?.map(x => typeof x === 'string' ? x : x.id);
        supportsEffort = !!available?.length;
        if (info.provider === route.provider && info.id === route.model) {
          models.push({ id: route.id, contextWindow: info.context?.contextWindow,
            efforts: supportsEffort ? available : input.effort ? [] : ['medium'] });
        }
      } catch { /* 模型元数据不可确定时禁止派发 */ }
    }
    const { snapshot, ...inspection } = inspect();
    const active = state.records.filter(r => !r.end || r.end === 'uncertain');
    const history = state.records.filter(r => tasks.some(t =>
      t.id === r.id && r.key === scopeKey(t) && r.proof === t.proof)).map(r => ({
        ...r, success: r.end === 'returned' && !!r.verified && !!r.soloMs, elapsedMs: r.verified - r.start, overheadMs: 0,
      }));
    // 单项、显式列表与自动选中集必须只有一个来源，不能替换用户确认过的目标。
    if (input.taskId !== undefined && input.requested !== undefined) reject('conflict');
    if (input.batch !== undefined && (input.taskId !== undefined || input.requested !== undefined || input.binding !== undefined)) reject('conflict');
    const requested = input.requested ?? (input.taskId !== undefined ? [input.taskId] : undefined);
    if (requested !== undefined && (!Array.isArray(requested) || !requested.length || new Set(requested).size !== requested.length
      || requested.some(id => !tasks.some(t => t.id === id)))) reject();
    const selection = schedule(tasks.map(t => ({ ...t, role: input.role || 'review',
      requiredTools: input.role === 'verify' && !t.canVerify ? ['missing-receipt'] : [] })), {
      ...config, models, requested, effort: input.effort || undefined, history, spentTokens: state.spent,
      priceTable: priceTable(), tools: ['read', 'write', 'test'],
      active, limit: source ? Math.min(config.limit, active.length + Math.max(0, source.limit - source.running)) : 0,
    });
    // 预览不授予额外名额。并发、路由、档位、输入或回执改变后要求重新确认。
    for (const row of selection.items) {
      const task = tasks.find(t => t.id === row.id);
      row.binding = digest(JSON.stringify([source?.key, row.id, row.model, row.role, row.effort, row.estimatedTokens,
        task.proof, task.receiptId, config.tokenBudget, config.limit]));
    }
    const batch = digest(JSON.stringify(selection.items.filter(x => x.selected).map(x => x.binding)));
    if (action === 'preview') {
      const linked = new Map();
      for (const host of hosts) {
        for (const task of team.listTasks(host.lead)) linked.set(host.key + '/' + task.id, task.status);
      }
      const keys = new Map(tasks.map(t => [t.id, scopeKey(t)]));
      const records = state.records.map(({ proof, returnProof, summary, key, previous, ...r }) => ({ ...r,
        current: keys.get(r.id) === key && last(state, r.id)?.child === r.child,
        nativeStatus: linked.get(r.lead + '/' + r.native),
        status: r.end || (live.has(r.child) ? 'running' : 'interrupted') }));
      return { ...config, revision: data.revision, epoch: state.epoch, spent: state.spent, selection, batch, inspection, records,
        hosts: hosts.map(({ lead, ...h }) => h), lead: source?.key, routes: routes.map(x => x.id),
        solo: state.solo && keys.get(state.solo.id) === state.solo.key ? state.solo.id : undefined, readOnly: !writable() };
    }
    if (!lead || !route || !input.lead || !input.model || source.key !== input.lead) reject('host-unavailable');
    if (action === 'resume' && (prior?.end !== 'paused' || prior.key !== scopeKey(task) || requested?.length !== 1
      || requested[0] !== task.id)) reject('conflict');
    const selected = selection.items.filter(x => x.selected);
    if (!requested && (input.batch !== undefined || selected.length) && input.batch !== batch) reject('conflict');
    if (input.binding !== undefined && (selected.length !== 1 || selected[0].binding !== input.binding)) reject('conflict');
    if (!selected.length || (requested && requested.length !== selected.length)) reject('not-selected');
    if (!requested && (config.mode !== state.mode || !['auto','adaptive'].includes(config.mode))) reject('confirmation-required');
    if (config.tokenBudget !== state.tokenBudget || config.limit !== state.limit) reject('conflict');
    const plans = selected.map(row => {
      const t = tasks.find(t => t.id === row.id);
      const info = inspection.items.find(x => x.id === row.id);
      const old = last(state, row.id);
      if (!info.complete || !t.proof || (old && old.end === 'uncertain')) reject('evidence-required');
      const repeat = old && !old.verified && old.proof === t.proof && old.lead === source.key;
      if (old?.end === 'paused' && old.key === scopeKey(t) && action !== 'resume') reject('conflict');
      if (repeat && !requested && (old.attempt >= 2 || !['failed','stalled'].includes(old.end))) reject('retry-limit');
      const record = { id: t.id, lead: source.key, child: randomUUID(), role: row.role, model: row.model, effort: row.effort,
        reserve: row.estimatedTokens, serial: row.serial, files: t.files, key: scopeKey(t), proof: t.proof, summary: info.summary,
        start: Date.now(), attempt: repeat ? old.attempt + 1 : 1 };
      if (old && old.lead === record.lead && old.key === record.key && !['cancel','takeover'].includes(old.end)) {
        const native = old.native && team.listTasks(lead).find(t => t.id === old.native);
        if (native && native.status !== 'completed') {
          if (native.ownerId && native.ownerId !== old.child) reject('conflict');
          record.native = old.native;
          record.previous = old.child;
        }
      }
      return { row: { ...row, supportsEffort }, record, t };
    });
    try {
      install();
      update(ledger, input, signal, (s, current) => {
        const now = evaluate(root, current);
        if (plans.some(({ t }) => now.proofs.get(t.id) !== t.proof || now.tasks.find(x => x.id === t.id).status !== t.status)) reject('conflict');
        for (const run of current.runs) {
          for (const p of plans) if (run.proofs) delete run.proofs[p.t.id];
        }
        s.snapshot = snapshot;
        s.spent += selection.estimatedTokens;
        s.solo = null;
        s.records.unshift(...plans.map(p => p.record));
        s.records = s.records.filter((r, i) => i < 48 || !r.end || r.end === 'uncertain');
      });
      for (const { t, row, record } of plans) void launch(root, ledger, lead, t, row, record, signal).catch(() => {});
    } finally { release(); }
    return view();
  }
  return { coordinate, async dispose() {
    closed = true;
    await Promise.allSettled([...live.values()].map(job => job.stop('paused')));
    quarantine.clear();
    release();
  } };
}

// 同一输入下，使用从人工起点至真实验收的总时长作对照，已含启动、通信及返工。
export function recordVerified(data, task, proof) {
  const s = data.coordination;
  if (!s) return;
  const now = Date.now();
  const run = data.runs.find(x => x.id === task.receiptId);
  const recent = last(s, task.id);
  if (recent && recent.key === scopeKey(task) && (!recent.end || recent.end === 'uncertain'
    || !run?.startedAt || run.startedAt <= recent.at)) reject('evidence-required');
  if (s.solo?.id === task.id && run?.startedAt > s.solo.start && s.solo.key === scopeKey(task)) {
    s.baseline = { ...s.solo, ms: now - s.solo.start };
    s.solo = null;
  } else {
    const r = last(s, task.id);
    if (r?.end === 'returned' && r.key === scopeKey(task) && proof && r.returnProof === proof) {
      r.receipt = task.receiptId;
      r.verified ??= now;
      if (s.baseline?.proof === r.proof && s.baseline.key === r.key && r.tokens) r.soloMs = s.baseline.ms;
    }
  }
  s.epoch++;
}
