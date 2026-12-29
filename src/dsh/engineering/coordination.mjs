import { randomUUID } from 'node:crypto';
import { resolve, relative } from 'node:path';
import { digest, reject, readStable } from './ledger.mjs';
import { workspaceOf } from './observers.mjs';
import { boundWorkspace } from '../host/workspaces.mjs';
import { evaluate } from './evidence.mjs';
import { inspectProject } from './inspection.mjs';
import { blindBrief, focusFor, priority } from './assurance.mjs';
import { schedule } from './schedule.mjs';
import { createRelay, learningFence, hasPausedTask } from './relay.mjs';
import { jobInventory } from '../shared/job-inventory.mjs';
import { inspectOperation } from './claims.mjs';
import {
  assertPlanWritable, budget, dispatchIntent, entity, freeze, frozen, generation, initial, overview,
  recover, replay, reserveIntent, seal, unresolved,
} from './orchestration.mjs';
import { createTiangongUsageProjectionDefinition } from '../usage/projection.mjs';
import { sumTotalTokens } from '../usage/types.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';

export { assertPlanWritable };

const modes = ['assist', 'orchestrate', 'auto', 'adaptive'];
const roles = ['implement', 'review', 'verify'];
const efforts = ['low', 'medium', 'high'];
const positive = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const clean = value => typeof value === 'string' && value.length > 0 && value.length <= 128
  && stripControlAndBidi(value) === value && !findCredentialsWithBidiCuts(value).length
  && redactSensitiveText(value) === value;
const get = (ctx, key) => typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
const tag = id => digest(id).slice(0, 16);
export const scopeKey = task => digest(JSON.stringify([task.id, task.title, task.files, task.dependsOn, task.command, task.acceptance,
  ...(task.resources?.length || task.liveRequired ? [task.resources ?? [],!!task.liveRequired] : [])]));
const last = (state, id) => state.records.find(r => r.id === id);
const deadline = 10 * 60 * 1000;
const principal = lead => digest(JSON.stringify([lead.id, lead.session.header.createdAt ?? null]));

async function drain(stopping) {
  if (!stopping.length) return;
  let timer;
  try {
    await Promise.race([Promise.allSettled(stopping), new Promise(resolve => {
      timer = setTimeout(resolve, 30000);
      timer.unref?.();
    })]);
  } finally { clearTimeout(timer); }
}

// 只把已开启团队的本地根交给调度器。受限后继仅由独立接力流程创建。
function roots(ctx, root, includeSolo = false) {
  const team = get(ctx, 'agentTeams');
  const sub = get(ctx, 'subagents');
  const agents = get(ctx, 'agents');
  if (!agents?.list) return [];
  const rows = [];
  for (const lead of agents.list()) {
    try {
      if (lead.id !== lead.session.id || lead.session.header.origin === 'subagent'
        || lead.session.header.parentSessionId || lead.session.header.isSeeded
        || (agents.get && (agents.get(lead.id)!==lead || !lead.session.header.createdAt))
        || workspaceOf(ctx, lead.session) !== root || lead.session.header.delegationDepth > 0
        || (sub?.rootOf && sub.rootOf(lead) !== lead)) continue;
      if (!team?.isEnabled?.(lead) || !sub?.rootOf) {
        if (includeSolo && lead.session.header.createdAt && agents.get?.(lead.id) === lead)
          rows.push({ lead, key: tag(lead.id), running:0, limit:0, team:false });
        continue;
      }
      const { running, limit } = sub.capacityOf(lead);
      if (!positive(limit, 100000) || !Number.isSafeInteger(running) || running < 0) continue;
      rows.push({ lead, key: tag(lead.id), running, limit, team:true });
    } catch { /* 已在卸载的会话不参与选择 */ }
  }
  return rows;
}

function allowed(ctx, lead) {
  try {
    const current = lead.model.current();
    const policy = get(ctx, 'subagentModelSelection')?.allowedRoutes?.();
    const routes = Array.isArray(policy) ? policy : policy === undefined ? [current] : [];
    const rows = routes.filter(x => clean(x?.provider) && clean(x?.model))
      .slice(0, 64).map(({ provider, model }) => ({ id: provider + '/' + model, provider, model }));
    return rows.filter(row => rows.filter(x => x.id === row.id).length === 1);
  } catch { return []; }
}

function routeKey(ctx, lead) {
  try {
    const current = lead.model.current();
    const routes = allowed(ctx, lead);
    if (!routes.length) return null;
    return digest(JSON.stringify([current.provider, current.model, current.reasoningEffort,
      routes.map(r => [r.provider, r.model])]));
  } catch { return null; }
}

function inventory(ctx, root, source, state) {
  const facts = { native: null, route: null, jobs: [], unknownJobs: false };
  try {
    if (!source || !roots(ctx, root, true).some(x => x.lead === source.lead && x.team === source.team)
      || state.principal !== principal(source.lead)) return facts;
    const board = source.team ? get(ctx, 'agentTeams').listTasks(source.lead) : [];
    const tracked = state.records.filter(r => r.lead === source.key && r.native);
    const ids = new Set(tracked.map(r => r.native));
    for (const id of ids) {
      const r = tracked.find(r => r.native === id);
      if (['cancel', 'takeover'].includes(r.end)) continue;
      const native = board.find(t => t.id === id);
      if (!native || native.revision !== r.nativeRevision || (native.ownerId && native.ownerId !== r.child)) return facts;
    }
    facts.native = digest(JSON.stringify(board.filter(task => ids.has(task.id))
      .map(t => [t.id, t.revision, t.ownerId, t.status]).sort()));
    facts.route = routeKey(ctx, source.lead);
    // 调度器没有启动后台服务的工具。根会话已有的 Job 只作盘点，绝不按 PID 或端口停止。
    const owners = [source.lead.id, ...new Set(tracked.map(r => r.child).filter(Boolean))];
    const jobs = jobInventory(get(ctx, 'jobs'), owners);
    facts.unknownJobs = jobs.unknown;
    facts.jobs = jobs.live.map(job => ({ id: tag(job.id), status: job.status, managed: false }));
  } catch { facts.unknownJobs = true; }
  return facts;
}

function currentRecord(state, job) {
  const r = state && last(state, job.record.id);
  if (!r || r.child !== job.record.child || r.end || r.control || frozen(state)
    || state.generation !== r.generation || r.generation !== job.record.generation
    || state.owner !== r.lead || r.lead !== tag(job.lead.id) || state.principal !== principal(job.lead)
    || entity(job.root) !== state.entity) reject('conflict');
  return r;
}

// 审批返回后的同步守卫与最终执行端共用校验。过期的内存句柄不能充当权限。
function guard(ctx, live, exec) {
  const job = live.get(exec.agent?.id);
  if (!job) return;
  const deny = '天工协作任务只允许访问明确分配的本地文件。';
  try {
    if (!job.assigned || job.closed || !job.writable() || exec.signal?.aborted
      || exec.agent.session.id !== exec.agent.id || !get(ctx, 'agentTeams')?.isEnabled(job.lead)
      || get(ctx, 'subagents').rootOf(exec.agent) !== job.lead || !roots(ctx, job.root).some(x => x.lead === job.lead)
      || exec.host || workspaceOf(ctx, exec.agent.session) !== job.root || workspaceOf(ctx, job.lead.session) !== job.root) return deny;
    const state = job.ledger.read().coordination;
    const record = currentRecord(state, job);
    if (record.native !== job.native || record.nativeRevision !== job.revision
      || state.route !== routeKey(ctx, job.lead)) return deny;
    const actual = exec.agent.model?.current?.();
    if (actual && actual.provider + '/' + actual.model !== record.model) return deny;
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

export function createCoordination(ctx, { writable, ledgerFor, durable, liveCurrent, priceTable = () => ({}) }) {
  const relay=createRelay(ctx,{ledgerFor,durable,check:signal=>check(signal),principal,routeKey,roots,inventory});
  const live = new Map();
  const managed = new Set();
  const controls = new Set();
  // dispose 拒绝不代表子会话已停止。保留终点拒绝，直至看到终态或由宿主确认已不活动。
  const quarantine = new Set();
  const projection = createTiangongUsageProjectionDefinition();
  let closed = false;
  let offGuard, offEvents, offPrepare;
  // Cordis can mount agents and presets after the plugin's own startup.
  const nativePre=!!(ctx.on && (typeof ctx.get==='function' || ctx.agents?.resume));
  function install() {
    if (offGuard) return;
    const tools = get(ctx, 'tools');
    if (!tools?.guard || !ctx.on) reject('host-unavailable');
    offGuard = tools.guard(exec => quarantine.has(exec.agent?.id) || (managed.has(exec.agent?.id) && !live.has(exec.agent.id))
      ? '天工协作任务终态未知，禁止使用工具。' : guard(ctx, live, exec));
    if (typeof offGuard !== 'function') reject('host-unavailable');
    // A fast child can reach its first tool before the native assignment round trip.
    // Wait at the async policy boundary, then let the synchronous guard recheck ownership.
    if (!nativePre) offPrepare = ctx.on('tools/pre-execute', prepare);
    installEvents();
  }
  async function prepare(exec,next) {
      const job = live.get(exec.agent?.id);
      if (!job) relay.prepare(exec);
      if (!job || job.assigned) return next();
      const signal = exec.signal;
      if (signal?.aborted || job.closed) return {kind:'cancel'};
      let timer, cancel;
      const stop = new Promise(resolve => {
        cancel = () => resolve(false);
        timer = setTimeout(cancel,5000);
        signal?.addEventListener('abort',cancel,{once:true});
      });
      try {
        const ready = await Promise.race([job.assignment.promise,stop]);
        if (!ready || closed || job.closed || signal?.aborted || live.get(exec.agent.id)!==job) return {kind:'cancel'};
        return next();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort',cancel);
      }
  }
  function installEvents() {
    offEvents = ctx.on('session/event', (session, event) => {
      const job = live.get(session.id);
      if (!job) return;
      if (event?.type === 'tool/call') job.tools++;
      if (event?.type === 'assistant/message') {
        const id = event.data?.requestId ?? event.seq ?? [event.data?.turn, event.data?.step].join('/');
        if (job.seen.has(id)) return;
        job.seen.add(id);
        job.requests++;
      }
      job.usage = projection.apply(job.usage ?? projection.init(session.header), event);
      if (sumTotalTokens(job.usage.totals) >= job.reserve) void job.stop('budget').catch(() => {});
    });
  }
  function release() {
    if (live.size || quarantine.size) return;
    offEvents?.();
    offPrepare?.();
    offGuard?.();
    offGuard = offEvents = offPrepare = undefined;
  }
  const check = signal => {
    if (closed || signal?.aborted) reject('cancelled');
    if (!writable()) reject('read-only');
  };

  async function execute(exec, next) {
    const id = exec.agent?.id;
    const job = live.get(id);
    if (!job) {
      if (managed.has(id) || quarantine.has(id)) reject('conflict');
      return relay.execute(exec,next);
    }
    check(exec.signal);
    if (guard(ctx, live, exec)) reject('conflict');
    if (exec.name !== 'edit') return next();
    const lease = randomUUID();
    job.ledger.update(data => {
      const r = currentRecord(data.coordination, job);
      if (r.writes?.length) reject('conflict');
      r.writes = [lease];
    });
    const pending = Promise.withResolvers();
    job.writes.add(pending.promise);
    try {
      return await next();
    } finally {
      try {
        job.ledger.update(data => {
          const r = data.coordination?.records.find(r => r.child === id);
          if (!r?.writes?.includes(lease) || r.generation !== job.record.generation) return false;
          delete r.writes;
        });
      } finally {
        pending.resolve();
        job.writes.delete(pending.promise);
      }
    }
  }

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
    let handle, timer, reason, failure, starting = false, publishing = false, text = '', final;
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
    const job = { root, lead, ledger, record, writable, seen: new Set(), writes: new Set(),
      assignment: Promise.withResolvers(),
      tools: 0, requests: 0, write: row.role === 'implement', files: task.files, reserve: row.estimatedTokens,
      async stop(why) {
        clearTimeout(timer);
        if (!reason) {
          reason = why;
          job.closed = true;
          job.assignment.resolve(false);
          controller.abort();
          if (handle) await stopHandle();
        }
        await job.finished;
      } };
    managed.add(record.child);
    live.set(record.child, job);
    const save = change => ledger.update(data => {
      const state = data.coordination;
      const r = state?.records.find(item => item.child === record.child);
      if (!r || r.end || r.generation !== record.generation || state.generation !== record.generation) return false;
      change(r, state);
      state.epoch++;
    });
    const settle = async result => {
      if (final) return;
      final = true;
      job.closed = true;
      job.assignment.resolve(false);
      clearTimeout(timer);
      await Promise.allSettled(job.writes);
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
          r.end = r.writes?.length ? 'uncertain' : reason || (result?.stopReason === 'completed' ? 'returned' : 'failed');
          if (failure) r.failure = failure;
          r.at = Date.now();
          if (r.end === 'returned') {
            const result = evaluate(root, ledger.read());
            r.returnProof = result.proofs.get(r.id) || '';
            const local = result.tasks.find(t => t.id === r.id);
            if (row.role === 'review' && local?.status === 'verified' && r.returnProof && r.returnProof === r.proof) {
              r.receipt = local.receiptId;
              r.verified = r.at;
            }
          }
          if (r.end === 'paused') r.pauseProof = evaluate(root, ledger.read()).proofs.get(r.id) || '';
          r.tokens = tokens || null;
          r.tools = job.tools;
          r.requests = job.requests;
          r.committed = r.end === 'uncertain' || (starting && !tokens) ? Math.max(tokens, r.reserve) : 0;
          state.spent += (r.committed || tokens) - r.reserve;
          if (r.end !== 'returned') state.successes = 0;
          if (text) r.report = text.slice(0, 1200);
        });
      } finally { release(); }
    };
    // 先记意图。发布中断或落盘失败时，未闭合意图禁止自动重发。
    job.finished = (async () => {
      try {
        check(combined);
        const state = ledger.read().coordination;
        currentRecord(state, job);
        if (routeKey(ctx, lead) !== state.route) reject('conflict');
        const existing = record.native && team.listTasks(lead).find(t => t.id === record.native);
        if (record.native && !existing) reject('conflict');
        publishing = true;
        const native = existing || await team.createTask(lead, {
          subject: task.title, description: task.acceptance, writeScopes: task.files,
        }, combined);
        if (!clean(native?.id) || !Number.isSafeInteger(native.revision)) { reason = 'uncertain'; reject('conflict'); }
        save(r => { r.native = native.id; r.nativeRevision = native.revision; });
        publishing = false;
        check(combined);
        const currentRoot = roots(ctx, root).find(x => x.lead === lead);
        if (native.status === 'completed' || (native.ownerId && native.ownerId !== record.previous)
          || !currentRoot || currentRoot.running >= currentRoot.limit) reject('conflict');
        const route = allowed(ctx, lead).find(x => x.id === row.model);
        const provider = sub.getProvider('spawn');
        if (!route || provider?.continuable !== true || provider.inheritsParentContext !== false) reject('host-unavailable');
        const currentData = ledger.read();
        currentRecord(currentData.coordination, job);
        const livePlan = evaluate(root, currentData);
        const current = livePlan.tasks.find(x => x.id === task.id);
        if (!current || current.status === 'blocked' || (current.status === 'verified' && row.role !== 'review')
          || livePlan.proofs.get(task.id) !== record.proof) reject('conflict');
        const prompt = row.role==='review'
          ? blindBrief(task,focusFor(root,task,currentData.reviewScope?.head),priority(currentData,task,livePlan))
          : ['本地协作任务，禁止越出声明文件，不得另派智能体。', row.role, task.title, task.acceptance,
          '允许文件 ' + JSON.stringify(task.files), record.summary, row.role === 'verify' ? '复查已有回执 ' + task.receiptId + '，该回执不能用于本次验收' : '', '报告实际交付与待验证项，验收由用户完成。'].join('\n');
        timer = setTimeout(() => { void job.stop('stalled').catch(() => {}); }, deadline);
        timer.unref?.();
        const admitted = save((r, s) => {
          currentRecord(s, job);
          if (routeKey(ctx, lead) !== s.route || s.spent > s.tokenBudget - budget(s).reserve) reject('conflict');
          r.started = true;
          if (row.role==='review') r.brief=digest(prompt);
        });
        if (last(admitted.coordination, task.id)?.child !== record.child || !last(admitted.coordination, task.id)?.started || last(admitted.coordination, task.id).end) reject('conflict');
        starting = true;
        handle = await sub.startActivation({ provider: 'spawn', parent: lead, childId: record.child,
          label: row.role==='review'?'独立只读复核':task.title.slice(0, 80), prompt: [{ type: 'text', text: prompt }], delivery: 'caller',
          signal: combined, maxDepth: sub.resolveMaxDepth(), agentOptions: { provider: route.provider,
            model: route.model, ...(row.supportsEffort ? { reasoningEffort: row.effort } : {}) } });
        if (combined.aborted || handle.childId !== record.child) reject('cancelled');
        currentRecord(ledger.read().coordination, job);
        publishing = true;
        const assigned = await team.updateTask(lead, { taskId: native.id, expectedRevision: native.revision,
          action: 'reassign', owner: record.child }, combined);
        check(combined);
        const bound = team.listTasks(lead).find(t => t.id === native.id);
        if (assigned.id !== native.id || assigned.ownerId !== record.child || assigned.status !== 'in_progress'
          || bound?.revision !== assigned.revision || bound.ownerId !== record.child || bound.status !== 'in_progress'
          || !Number.isSafeInteger(assigned.revision) || assigned.revision <= native.revision) reject('conflict');
        save((r, s) => {
          currentRecord(s, job);
          if (routeKey(ctx, lead) !== s.route) reject('conflict');
          r.nativeRevision = assigned.revision;
          r.assigned = true;
        });
        publishing = false;
        job.native = native.id;
        job.revision = assigned.revision;
        job.assigned = true;
        job.assignment.resolve(true);
        const result = await Promise.race([handle.result, failedStop.promise]);
        if (disposal) await disposal;
        await settle(result);
      } catch (error) {
        job.assignment.resolve(false);
        failure = ['tiangong/conflict', 'tiangong/cancelled', 'tiangong/host-unavailable', 'tiangong/read-only']
          .includes(error?.code) ? error.code : 'host';
        if (publishing || (starting && !handle)) reason = 'uncertain';
        if (handle && !final) {
          job.closed = true;
          await stopHandle();
          if (reason !== 'uncertain') {
            try { await handle.result; } catch { reason = 'uncertain'; }
          }
        }
        await settle(null);
      }
    })();
    await job.finished;
  }

  // Shared, advisory view. No model lookup, Team creation or mutation. The real
  // transaction rechecks all preconditions after the user confirms.
  function inspectControl(root,data,state,tasks,source,refresh=true) {
    const flow=overview(state,tasks,root);
    const active=state.records.filter(unresolved);
    const owner=source && (!state.owner || (source.key===state.owner && state.principal===principal(source.lead)));
    // Implicit replies to dispatch/stop must not start another inventory, or
    // observe a job before the stop transaction has actually reached its barrier.
    const facts=owner && (refresh || flow.phase==='paused')
      ? inventory(ctx,root,source,{...state,principal:principal(source.lead)}) : null;
    const unknown=!facts?.native || !facts.route || facts.unknownJobs;
    const jobs=facts?.jobs.length??0;
    const busy=source?.lead.status!==undefined && source.lead.status!=='idle';
    const operations=(state.rootLeases?.length??0)+(data.exceptionAudit??[]).filter(r=>r.effect==='uncertain').length;
    const transfer=relay.describe(state);
    const paused=hasPausedTask(state);
    let valid=false;
    if (flow.phase==='paused' && owner && !unknown && !jobs && !operations) {
      try {
        recover({...state},{...data,claims:{}},root,'restore',facts);
        valid=true;
      } catch { /* Git, receipts, routing or native state have changed. */ }
    }
    const blockers=[];
    if (!owner) blockers.push('owner');
    if (unknown) blockers.push('inventory');
    if (jobs) blockers.push('jobs');
    if (busy) blockers.push('busy');
    if (operations) blockers.push('operations');
    if (active.length) blockers.push('children');
    if (flow.phase==='paused' && !valid && !unknown && !jobs && !operations) blockers.push('drift');
    if (paused) blockers.push('pausedTasks');
    if (flow.budget.available<=0) blockers.push('budget');
    if (!source?.team || !data.binding || transfer.reason) blockers.push('team');
    if (source?.running) blockers.push('capacity');
    if (state.transfer && !transfer.reconnect) blockers.push('existing');
    transfer.enabled=transfer.enabled && valid && !blockers.length;
    const resources=new Set(tasks.filter(t=>active.some(r=>r.id===t.id)).flatMap(t=>t.resources??[]));
    return {...flow, transfer, unresolvedOperations:operations, control:{
      valid, canRestore:valid && !busy, jobs, unknown, resources:resources.size, active:active.length,
      blockers, paused, limit:state.limit, spent:state.spent, tokenBudget:state.tokenBudget,
    }};
  }

  function continuity({action,limit},{root,verify},session) {
    verify();
    const data=ledgerFor(root).read(),s=data.coordination??initial();
    const registry=data.reviewScope?.registry??s.registry;
    if (registry && (boundWorkspace(ctx,{workspaceId:registry,workspaceRoot:root})!==root
      || entity(root,registry)!==data.binding)) reject('conflict');
    if (s.entity && s.entity!==entity(root)) reject('conflict');
    const hosts=roots(ctx,root,true);
    const caller=hosts.find(row=>row.lead.session===session);
    if (!caller || s.transfer?.from===caller.key && s.transfer.state==='committed') reject('conflict');
    const source=s.owner ? hosts.find(row=>row.key===s.owner) : caller;
    const review=evaluate(root,data);
    const tasks=review.tasks.map(t=>({...t,proof:review.proofs.get(t.id)}));
    const {phase,generation,checkpoint,transfer,budget,control}=inspectControl(root,data,s,tasks,source);
    const role=!s.owner?'unassigned':source===caller && principal(caller.lead)===s.principal?'owner':'observer';
    const next=transfer.reconnect || phase==='transferring' ? 'reconcileTransfer'
      : ['pending','reconciling'].includes(phase) ? 'reconcile'
      : phase==='paused' ? action==='resume' && control.canRestore ? 'restore'
        : action==='handoff' && transfer.enabled ? 'transfer' : 'inspect'
      : ['ready','running'].includes(phase) && action!=='resume' ? 'freeze' : 'inspect';
    // Numbered positions preserve dependency links without returning titles, paths, IDs or raw resource names.
    const index=new Map(tasks.map((t,i)=>[t.id,i+1]));
    const items=tasks.slice(0,limit).map(t=>{
      const r=last(s,t.id);
      return {task:index.get(t.id),status:t.status,role:r?.role??null,paused:r?.end==='paused',
        resources:t.resources?.length??0,blockedBy:t.blockedBy.slice(0,8).map(id=>index.get(id))};
    });
    verify();
    return {level:1,map:'continuity',total:tasks.length,items,
      partial:control.unknown || items.length<tasks.length || tasks.some(t=>t.blockedBy.length>8),
      counts:{blocked:tasks.filter(t=>t.blockedBy.length).length,operations:s.rootLeases?.length??0},
      summary:{action,role,phase,generation,budget,...control,checkpointAt:checkpoint?.at??null,
        drift:checkpoint?.drift.length??0,transfer:transfer.state??'none',canTransfer:transfer.enabled,
        next,confirmationRequired:true,executed:false}};
  }

  async function coordinate(root, ledger, input, signal) {
    const action = input.action ?? 'preview';
    const data = ledger.read();
    const state = data.coordination ?? initial();
    const review = evaluate(root, data);
    const tasks = review.tasks.map(t => ({ ...t, proof: review.proofs.get(t.id) }));
    const hosts = roots(ctx, root, true);
    const chosen=input.lead ?? (state.transfer?.state==='committed' ? state.owner : undefined);
    const source = hosts.find(x => x.key === chosen) ?? (!chosen && hosts.length === 1 ? hosts[0] : null);
    const lead = source?.lead;
    const task = tasks.find(t => t.id === input.taskId);
    let prior = task && last(state, task.id);
    const config = options(input, state);
    const inspect = () => inspectProject(root, tasks, state.snapshot);
    const view = () => coordinate(root, ledger, { lead: input.lead }, signal);
    const ss = get(ctx, 'subagents');
    const team = get(ctx, 'agentTeams');
    const request = ['dispatch', 'resume'].includes(action) && dispatchIntent(input);
    const stopIntent=['freeze','finish'].includes(action) && dispatchIntent(input);
    const retry=stopIntent && state.stops?.[stopIntent.id];
    if (action !== 'preview') {
      check(signal);
      if (input.confirmed !== true) reject('confirmation-required');
      if (source?.team === false && !['freeze','finish','restore','reopen','reconcileOperations'].includes(action)) reject('host-unavailable');
      if (['transfer','reconcileTransfer'].includes(action)) {
        const owner=await relay.run(root,ledger,input,source,signal);
        return coordinate(root,ledger,{lead:owner},signal);
      }
      if (state.phase==='transferring' && action!=='finish') reject('conflict');
      if (retry) {
        if (!lead || retry.intent!==stopIntent.intent || state.owner!==input.lead || state.generation!==retry.generation
          || state.entity!==entity(root) || state.freezeId!==retry.id || state.principal!==principal(lead)) reject('conflict');
        if (['pausing','draining'].includes(state.phase) && !state.records.some(r => live.has(r.child))) {
          ledger.update(current=>seal(current,root,retry.id,inventory(ctx,root,source,current.coordination),liveCurrent));
        }
        return view();
      }
      if (replay(state, request)) return view();
      if (data.revision !== input.revision || state.epoch !== input.epoch
        || (input.generation !== undefined && input.generation !== generation(state))
        || (state.entity && state.entity !== entity(root))) reject('conflict');
      if (action==='ackTransfer') reject('host-unavailable');
      if (state.transfer?.state==='committed' && input.lead!==state.owner) reject('conflict');
      if ((state.owner && input.lead && state.owner !== input.lead)
        || (state.principal && lead && state.principal !== principal(lead))) reject('conflict');
      if (frozen(state) && !['freeze', 'restore', 'finish', 'reopen','reconcileOperations'].includes(action)
        && !(action === 'takeover' && ['reconciling', 'pending'].includes(state.phase))) reject('conflict');
    }

    if (action==='reconcileOperations') {
      if (!lead || lead.status!=='idle' || state.owner!==input.lead || principal(lead)!==state.principal
        || !['pending','reconciling'].includes(state.phase)) reject('conflict');
      const pending=[...(state.rootLeases??[]),...(data.exceptionAudit??[]).filter(r=>r.effect==='uncertain')];
      const refs=new Map();
      for (const row of pending.slice(0,16)) {
        if (row.generation!==state.generation || row.actor!==state.principal) continue;
        const ref=await inspectOperation(ctx,root,lead,row,signal);
        if (ref.valid) refs.set(row.id,ref);
      }
      if (!refs.size) reject('evidence-required');
      ledger.update(current=>{
        check(signal);
        const s=current.coordination;
        if (s.epoch!==state.epoch || s.principal!==principal(lead) || lead.status!=='idle'
          || s.entity!==entity(root) || s.generation!==state.generation || s.phase!==state.phase) reject('conflict');
        s.rootLeases=(s.rootLeases??[]).filter(r=>!refs.has(r.id));
        for (const row of current.exceptionAudit??[]) if (refs.has(row.id) && row.effect==='uncertain') {
          Object.assign(row,{effect:'observed-success',ref:refs.get(row.id),observedAt:Date.now()});
          if (current.exception?.id===row.id) current.exception={...row};
        }
        s.phase=state.phase==='pending'?'draining':'pausing';
        return seal(current,root,s.freezeId,inventory(ctx,root,source,s),liveCurrent);
      });
      return view();
    }
    if (['freeze', 'finish'].includes(action)) {
      if (!input.lead || (!lead && state.owner !== input.lead)) reject('host-unavailable');
      const saved = update(ledger, input, signal, (s,current) => {
        // A project without an engineering candidate can still be suspended.
        // Bind only a pristine ledger to the authenticated workspace on first freeze.
        if (!current.binding && !current.revision && !current.tasks.length && input.workspaceId
          && action==='freeze' && get(ctx,'workspaceRegistry') && boundWorkspace(ctx,input)===root) {
          current.binding=entity(root,input.workspaceId);
          s.registry=input.workspaceId;
        }
        if (lead) s.principal ??= principal(lead);
        freeze(s, root, input.lead, action);
        if (stopIntent) {
          s.stops??={};
          if (Object.keys(s.stops).length>=512) reject('retry-limit');
          s.stops[stopIntent.id]={id:s.freezeId,intent:stopIntent.intent,generation:s.generation};
        }
      });
      const id = saved.coordination.freezeId;
      const stopping = saved.coordination.records.filter(unresolved)
        .map(r => live.get(r.child)).filter(Boolean).map(job => job.stop('paused'));
      if (saved.coordination.transfer?.needsDrain) stopping.push(relay.retire(ledger,saved.coordination.transfer));
      await drain(stopping);
      check(signal);
      ledger.update(current => seal(current, root, id, inventory(ctx, root, source, current.coordination),liveCurrent));
      return view();
    }
    if (['restore', 'reopen'].includes(action)) {
      if (!lead || !state.owner || input.lead !== state.owner
        || (action==='restore' && lead.status!==undefined && lead.status!=='idle')
        || (input.checkpoint!==undefined && input.checkpoint!==state.checkpoint?.id)) reject('conflict');
      update(ledger, input, signal, (s, current) => recover(s, current, root, action, inventory(ctx, root, source, s)));
      return view();
    }

    if (action === 'checkpoint') {
      const { snapshot } = inspect();
      update(ledger, input, signal, s => {
        assertPlanWritable(s);
        if (config.tokenBudget < s.spent) reject('conflict');
        if (s.owner && source?.key === s.owner && input.lead === s.owner) s.route = routeKey(ctx, lead);
        Object.assign(s, config, { snapshot });
      });
      return view();
    }
    if (action === 'solo') {
      if (!task || task.status !== 'ready' || !task.proof || state.records.some(unresolved)) reject('conflict');
      update(ledger, input, signal, s => { s.solo = { id: task.id, key: scopeKey(task), proof: task.proof, start: Date.now() }; });
      return view();
    }
    if (['pause', 'cancel', 'takeover', 'close'].includes(action)) {
      if (!prior || prior.key !== scopeKey(task) || prior.child !== input.child || prior.lead !== input.lead) reject('conflict');
      const job = live.get(prior.child);
      if (!lead && !(job && action !== 'close')) reject('conflict');
      if (prior.control && (job || controls.has(prior.control.token) || action!=='takeover')) reject('conflict');
      if (!job && unresolved(prior)) {
        // 进程外的旧句柄不可假定已停止。只有宿主确认同一子项已不活动，才允许人工接管。
        if (action !== 'takeover' || prior.writes?.length || !ss?.listDescendants) reject('conflict');
        const children = await ss.listDescendants(lead.id, signal);
        const child = children.find(c => c.id === prior.child && c.parentId === lead.id);
        if (children.some(c => c.kind === 'diagnostic' || (c.id === prior.child && c.parentId !== lead.id))
          || (child ? child.activity !== 'inactive' : prior.started)
          || (!prior.native && team.listTasks(lead).some(t => t.subject === task.title || t.ownerId === prior.child))) reject('conflict');
      } else if (!job && action === 'pause') reject('conflict');
      const native = r => lead && r.native && team.listTasks(lead).find(t => t.id === r.native);
      const before = native(prior);
      // A crashed controller may already have completed the requested CAS.
      // Acknowledge a terminal postimage only after the inactive-child check.
      if (!job && action==='takeover' && prior.control && prior.native
        && ((prior.control.action==='cancel' && !before)
          || (prior.control.action==='close' && before?.status==='completed' && prior.verified
            && prior.receipt===task.receiptId && prior.returnProof===task.proof))) {
        update(ledger,input,signal,s=>{
          const r=last(s,task.id), current=native(r);
          if (r.control?.token!==prior.control.token || current?.revision!==before?.revision
            || current?.status!==before?.status) reject('conflict');
          r.end=before ? 'returned':'cancel';
          if (before) r.nativeRevision=before.revision;
          delete r.control;
        });
        return view();
      }
      if (action === 'close') {
        if (prior.end !== 'returned' || !prior.verified || !prior.native || task.status !== 'verified'
          || prior.receipt !== task.receiptId || prior.returnProof !== task.proof) reject('evidence-required');
        if (!before || before.ownerId !== prior.child || before.revision !== prior.nativeRevision) reject('conflict');
      }
      if (before?.ownerId && ![prior.child, lead.id].includes(before.ownerId)) reject('conflict');
      // 先锁住控制意图。终态与原生 release/reassign/delete 读回之间不能派下一次。
      const token = randomUUID();
      update(ledger, input, signal, s => { last(s, task.id).control = { token, action }; });
      controls.add(token);
      const finishControl = (change) => ledger.update(current => {
        const s = current.coordination;
        const r = last(s, task.id);
        if (r?.child !== input.child || r.control?.token !== token) reject('conflict');
        change(r);
        s.epoch++;
      });
      try {
        if (job) await job.stop(action === 'pause' ? 'paused' : action);
        const latest = ledger.read();
        prior = last(latest.coordination, task.id);
        if (!prior || prior.child !== input.child || prior.control?.token !== token || prior.writes?.length
          || (job && (!prior.end || prior.end === 'uncertain'))) reject('conflict');
        check(signal);
        const t = native(prior);
        if (t && t.status !== 'completed') {
          if (t.ownerId && ![prior.child, lead.id].includes(t.ownerId)) reject('conflict');
          if (prior.nativeRevision != null && prior.nativeRevision !== t.revision && action !== 'takeover') reject('conflict');
          const op = action === 'close' ? 'complete' : action === 'cancel' ? 'delete'
            : action === 'takeover' ? 'reassign' : 'release';
          if (op === 'complete') {
            const verified = evaluate(root, latest).tasks.find(x => x.id === task.id);
            if (latest.revision !== data.revision || verified?.status !== 'verified' || prior.receipt !== verified.receiptId
              || scopeKey(verified) !== prior.key || t.ownerId !== prior.child) reject('evidence-required');
          }
          if ((op !== 'release' || t.status === 'in_progress') && !(op==='reassign' && t.ownerId===lead.id)) {
            await team.updateTask(lead, { taskId: t.id, action: op, expectedRevision: t.revision,
              ...(op === 'reassign' ? { owner: lead.id } : {}) }, signal);
          }
        }
        const after = native(prior);
        if (prior.native && (!lead || (action === 'close' && after?.status !== 'completed')
          || (action === 'pause' && after?.status !== 'pending')
          || (action === 'takeover' && after?.ownerId !== lead.id)
          || (action === 'cancel' && after))) reject('conflict');
        finishControl(r => {
          if (action !== 'close') {
            r.end = action === 'pause' ? 'paused' : action;
            r.at = Date.now();
          }
          if (after) r.nativeRevision = after.revision;
          delete r.control;
        });
        if (quarantine.delete(prior.child)) release();
      } catch (error) {
        finishControl(r => { r.control.uncertain = true; r.end = 'uncertain'; });
        throw error;
      } finally { controls.delete(token); }
      return view();
    }
    if (!['preview', 'dispatch', 'resume'].includes(action)) reject();
    const workspace = entity(root);
    const subject = lead && principal(lead);
    const policy = lead && routeKey(ctx, lead);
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
    const active = state.records.filter(unresolved);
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
    const safeLimit = (state.successes ?? 0) >= 2 ? 2 : 1;
    const canStart = !frozen(state) && source?.team && policy && (!state.owner || state.owner === source.key)
      && (!state.route || policy === state.route) && (!state.entity || state.entity === workspace)
      && (!state.principal || state.principal === subject)
      && !active.some(r => !live.has(r.child) || live.get(r.child).closed || r.end === 'uncertain' || r.control);
    const reads = new Map(inspection.items.map(item => [item.id, [...item.reviewFiles, ...item.reusedFiles]]));
    const selection = schedule(tasks.map(t => ({ ...t, readFiles: reads.get(t.id), role: input.role || 'review',
      requiredTools: input.role === 'verify' && !t.canVerify ? ['missing-receipt'] : [] })), {
      ...config, models, requested, effort: input.effort || undefined, history,
      spentTokens: state.spent + Math.ceil(config.tokenBudget / 10),
      priceTable: priceTable(), tools: ['read', 'write', 'test'],
      active, limit: canStart ? Math.min(safeLimit, config.limit, active.length + Math.max(0, source.limit - source.running)) : 0,
    });
    // 预览不授予额外名额。并发、路由、档位、输入或回执改变后要求重新确认。
    for (const row of selection.items) {
      const task = tasks.find(t => t.id === row.id);
      row.binding = digest(JSON.stringify([source?.key, row.id, row.model, row.role, row.effort, row.estimatedTokens,
        task.proof, task.receiptId, config.tokenBudget, config.limit, generation(state), policy, models, workspace, subject]));
    }
    const batch = digest(JSON.stringify(selection.items.filter(x => x.selected).map(x => x.binding)));
    if (action === 'preview') {
      const linked = new Map();
      for (const host of hosts) {
        if (!host.team) continue;
        try {
          for (const task of team.listTasks(host.lead)) linked.set(host.key + '/' + task.id, task.status);
        } catch { /* 无法核对的原生状态不展示为已完成。 */ }
      }
      const keys = new Map(tasks.map(t => [t.id, scopeKey(t)]));
      const records = state.records.map(({ proof, returnProof, pauseProof, summary, key, previous, writes, control, readFiles, intentDigest, ...r }) => ({ ...r,
        current: keys.get(r.id) === key && last(state, r.id)?.child === r.child,
        nativeStatus: linked.get(r.lead + '/' + r.native),
        ...(!live.has(r.child) && (!r.end || r.end==='uncertain' || control || writes?.length)
          ? {disposition:'uncertain',lookup:'native-task-and-child'}:{}),
        status: live.has(r.child) ? 'running' : control ? 'uncertain' : r.end || 'interrupted' }));
      const orchestration = inspectControl(root,data,state,tasks,source,input.action==='preview');
      if (!orchestration.frozen && active.some(r => !live.has(r.child))) {
        orchestration.phase = 'reconciling';
        orchestration.frozen = true;
      }
      return { ...config, revision: data.revision, epoch: state.epoch, spent: state.spent, selection, batch, inspection, records,
        orchestration,
        hosts: hosts.map(({ lead, ...h }) => h), lead: source?.key, routes: routes.map(x => x.id),
        solo: state.solo && keys.get(state.solo.id) === state.solo.key ? state.solo.id : undefined, readOnly: !writable() };
    }
    if (!lead || !route || !input.lead || !input.model || source.key !== input.lead) reject('host-unavailable');
    if (action === 'resume' && (prior?.end !== 'paused' || prior.lead !== source.key || prior.key !== scopeKey(task) || requested?.length !== 1
      || prior.role !== (input.role || 'review') || prior.pauseProof !== task.proof || prior.model !== route.id || requested[0] !== task.id)) reject('conflict');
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
      const repeat = old && !old.verified && old.key === scopeKey(t) && old.lead === source.key
        && (old.round ?? 1) === (state.round ?? 1);
      if (old?.end === 'paused' && old.key === scopeKey(t) && action !== 'resume') reject('conflict');
      if (repeat && (old.attempt >= 2 || (!requested && !['failed','stalled'].includes(old.end)))) reject('retry-limit');
      if (!requested && row.role === 'implement') reject('confirmation-required');
      const record = { id: t.id, lead: source.key, child: randomUUID(), role: row.role, model: row.model, effort: row.effort,
        reserve: row.estimatedTokens, serial: row.serial, files: t.files, readFiles: reads.get(t.id),resources:t.resources,
        key: scopeKey(t), proof: t.proof, summary: info.summary,
        round: state.round ?? 1, generation: generation(state), start: Date.now(), attempt: repeat ? old.attempt + 1 : 1 };
      record.requestKey = digest(JSON.stringify([workspace, subject, record.generation, record.id, record.key,
        record.attempt, action, data.revision, state.epoch]));
      record.intentDigest = request?.intent ?? row.binding;
      if (old && old.lead === record.lead && old.key === record.key && !['cancel','takeover'].includes(old.end)) {
        const native = old.native && team.listTasks(lead).find(t => t.id === old.native);
        if (action === 'resume' && (!native || native.status === 'completed' || native.revision !== old.nativeRevision)) reject('conflict');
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
      let duplicate = false;
      ledger.update(current => {
        check(signal);
        const s = current.coordination ??= initial();
        if (replay(s, request)) { duplicate = true; return false; }
        const fresh = roots(ctx, root).find(x => x.lead === lead);
        if (current.revision !== input.revision || s.epoch !== input.epoch || frozen(s)
          || !fresh || fresh.limit - fresh.running < plans.length || subject !== principal(lead)
          || workspace !== entity(root) || routeKey(ctx, lead) !== policy
          || s.spent + selection.estimatedTokens > s.tokenBudget - budget(s).reserve) reject('conflict');
        const now = evaluate(root, current);
        if (plans.some(({ t }) => now.proofs.get(t.id) !== t.proof || now.tasks.find(x => x.id === t.id).status !== t.status)) reject('conflict');
        for (const run of current.runs) {
          for (const p of plans) if (run.proofs && !(p.row.role === 'review' && p.t.status === 'verified')) delete run.proofs[p.t.id];
        }
        s.snapshot = snapshot;
        s.spent += selection.estimatedTokens;
        s.solo = null;
        s.owner ??= source.key;
        s.principal ??= subject;
        s.entity ??= workspace;
        s.generation ??= 1;
        s.route ??= policy;
        s.phase = 'running';
        reserveIntent(s, request, plans.map(p => p.record));
        s.epoch++;
      });
      if (duplicate) return view();
      for (const { t, row, record } of plans) void launch(root, ledger, lead, t, row, record, signal).catch(() => {});
    } finally { release(); }
    return view();
  }
  const fence=(session,root)=>learningFence(ctx,ledgerFor,session,root);
  return { coordinate, execute, fence, continuity, prepare:nativePre ? prepare : undefined, async dispose() {
    closed = true;
    await drain([...live.values()].map(job => job.stop('paused')));
    live.clear();
    quarantine.clear();
    try { release(); } finally { await relay.dispose(); }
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
      if (!r.verified && r.generation === generation(s)) s.successes = Math.min(2, (s.successes ?? 0) + 1);
      r.verified ??= now;
      if (s.baseline?.proof === r.proof && s.baseline.key === r.key && r.tokens) r.soloMs = s.baseline.ms;
    }
  }
  s.epoch++;
}
