import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { digest, readStable, reject } from './ledger.mjs';
import { evaluate } from './evidence.mjs';
import { workspaceIdentity, evidenceVersion, needsLive, liveDependencies } from './claims.mjs';
import { handoffInventory } from '../guards/repo-hygiene.mjs';
import { taskBoard, readLocal } from '../context/inputs.mjs';

const hash = value => digest(JSON.stringify(value));
export const unresolved = r => !r.end || r.end === 'uncertain' || !!r.writes?.length || !!r.control;
export const frozen = s => !!s?.phase && !['ready', 'running'].includes(s.phase);
export const generation = s => s?.generation ?? 1;
export const initial = () => ({ epoch: 0, generation: 1, round: 1, phase: 'ready', mode: 'assist',
  limit: 2, tokenBudget: 32000, spent: 0, records: [] });

export function assertPlanWritable(s) {
  if (frozen(s) || s?.records.some(unresolved)) reject('conflict');
}

export const entity = workspaceIdentity;

// 不执行仓库中的命令、钩子和过滤器。特殊 gitdir 或不可读索引只允许人工交接。
function gitState(root) {
  try {
    const dir = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
    if (!dir) return 'none';
    if (!dir.isDirectory()) return null;
    const read = (path, size = 4 * 1024 * 1024) => readStable(root, '.git/' + path, size);
    const head = read('HEAD', 4096)?.toString().trim();
    if (!head) return null;
    const ref = /^ref: (refs\/heads\/[\w./-]+)$/.exec(head)?.[1];
    if (!ref && !/^[0-9a-f]{40,64}$/.test(head)) return null;
    if (ref?.split('/').some(x => !x || x === '..' || x === '.')) return null;
    const base = ref && (read(ref, 4096) ?? read('packed-refs'));
    const index = read('index', 16 * 1024 * 1024);
    return hash([head, base && digest(base), index && digest(index)]);
  } catch { return null; }
}

export function budget(s) {
  const reserve = Math.ceil(s.tokenBudget / 10);
  const committed = s.records.reduce((n, r) => n + (r.committed ?? (unresolved(r) || (r.started && r.tokens == null)
    ? Math.max(r.reserve, r.tokens || 0) : 0)), s.retiredCommitments ?? 0);
  return { reserve, committed, available: s.tokenBudget - s.spent - reserve };
}

// 请求指纹包含确认时的版本。重放先核原意图，再返回同一批子项。未携带请求号的旧客户端沿用 CAS。
export function dispatchIntent(input) {
  if (input.requestId === undefined) return null;
  if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(input.requestId)) reject();
  const fields = ['action', 'revision', 'epoch', 'generation', 'lead', 'model', 'effort', 'role', 'mode',
    'limit', 'tokenBudget', 'costBudget', 'taskId', 'requested', 'binding', 'batch', 'child'];
  return { id: digest(input.requestId), intent: hash(fields.filter(k => input[k] !== undefined).map(k => [k, input[k]])) };
}

export function replay(s, request) {
  if (!request) return false;
  const previous = s.intents?.[request.id];
  if (!previous) return false;
  if (previous.intent !== request.intent || previous.children.some(id => !s.records.some(r => r.child === id))) reject('conflict');
  return true;
}

export function reserveIntent(s, request, records) {
  if (request) {
    const intents = s.intents ??= {};
    // 控制账本有大小上限。不能靠逐出旧请求的防重标记获得更多派工额度。
    if (Object.keys(intents).length >= 512) reject('retry-limit');
    intents[request.id] = { intent: request.intent, children: records.map(r => r.child) };
  }
  const ids = new Set();
  s.records.unshift(...records);
  s.records = s.records.filter((record, i) => {
    const keep = i < 48 || unresolved(record) || !ids.has(record.id);
    ids.add(record.id);
    if (!keep) {
      (s.retired ??= []).push(record.child);
      s.retiredCommitments = (s.retiredCommitments ?? 0) + (record.committed ?? 0);
    }
    return keep;
  });
}

function drift(cp, tasks) {
  return tasks.filter(t => !t.proof || cp.proofs[t.id] !== t.proof
    || cp.receipts[t.id] !== t.receiptId).map(t => t.id);
}

// 看板是只读提示。标题只在本次预览中可见，断点只保留当时的来源与计数。
function boardAt(root) {
  try { return root ? taskBoard(root) : null; }
  catch { return null; }
}

function boardProgress(board, root) {
  return board && { path: board.path, done: board.done, pending: board.pending,
    version: digest(readLocal(root, board.path) ?? '') };
}

export function overview(s, tasks, root) {
  const cp = s.checkpoint;
  const board = boardAt(root);
  const prior = cp?.board;
  // 更换了来源、读取失败或旧断点缺少看板时，不推断进度变化。
  const changed = prior?.version && prior.path === board?.path
    ? prior.version !== boardProgress(board,root).version : null;
  return {
    phase: s.phase ?? 'ready', generation: generation(s), owner: s.owner ?? null, frozen: frozen(s),
    board,
    checkpoint: cp ? { id: cp.id, at: cp.at, reason: cp.reason, drift: drift(cp, tasks),
      board: prior ? { path:prior.path,done:prior.done,pending:prior.pending, changed } : null } : null,
    report: s.report ?? null, budget: budget(s),
    // Only a live Host with the required public services can enable transfer.
    transfer: { enabled: false, reason: 'host-unavailable' },
  };
}

export function recover(s, data, root, action, facts) {
  const cp = s.checkpoint;
  if (action === 'reopen' ? s.phase !== 'closed' : s.phase !== 'paused') reject('conflict');
  if (!cp || cp.schema !== 1 || cp.revision !== data.revision || cp.generation !== s.generation
    || cp.owner !== s.owner || s.entity !== entity(root) || s.records.some(unresolved) || s.rootLeases?.length
    || facts.unknownJobs || !facts.native || facts.native !== cp.native || !facts.route || facts.route !== cp.route
    || (action === 'restore' && s.route && facts.route !== s.route)) reject('conflict');
  if (action === 'restore') {
    const review = evaluate(root, data);
    const tasks = review.tasks.map(t => ({ ...t, proof: review.proofs.get(t.id) }));
    if (facts.jobs?.length || !cp.git || cp.git !== gitState(root) || drift(cp, tasks).length) reject('conflict');
  }
  s.generation++;
  if (action === 'reopen') s.round = (s.round ?? 1) + 1;
  // 保留核查依据，旧轮放行不得随新代恢复。
  for (const claim of Object.values(data.claims ?? {})) {
    claim.accepted = false;
    claim.eligible = false;
  }
  s.route = facts.route;
  s.phase = action === 'restore' ? 'running' : 'ready';
  s.solo = null;
  s.checkpoint = null;
  s.report = null;
  s.successes = 0;
}

export function freeze(s, root, owner, action) {
  if (s.phase==='transferring') {
    if (action!=='finish') reject('conflict');
    if (s.transfer.state!=='reserved') Object.assign(s.transfer,{needsDrain:true,
      disposition:'uncertain',lookup:'native-session-by-id'});
    s.transfer.state='cancelled';
  }
  if (s.phase === 'closed' || (action === 'freeze' && ['draining', 'pending', 'paused'].includes(s.phase))) reject('conflict');
  s.owner ??= owner;
  s.entity ??= entity(root);
  s.generation ??= 1;
  s.phase = action === 'finish' ? 'draining' : 'pausing';
  s.freezeId = randomUUID();
  s.solo = null;
}

// 停止、清点和断点写入分开。旧冻结回调不得覆盖新一轮收工或已恢复的代次。
export function seal(data, root, id, facts, liveCurrent) {
  const s = data.coordination;
  if (s?.freezeId !== id || !['pausing', 'draining'].includes(s.phase)) return false;
  const now = Date.now();
  const closing = s.phase === 'draining';
  const review = evaluate(root, data);
  const unknown = s.records.filter(unresolved).map(r => r.child);
  if (s.transfer?.needsDrain) unknown.push(s.transfer.id);
  for (const lease of s.rootLeases??[]) unknown.push(lease.id);
  for (const row of data.exceptionAudit??[]) if (row.effect==='uncertain') unknown.push(row.id);
  const inventory=closing ? handoffInventory(root,new Set(data.tasks.flatMap(t=>t.files)),readStable) : null;
  const pending = unknown.length || !facts.native || !facts.route || facts.unknownJobs || inventory?.kind==='unknown';
  s.checkpoint = {
    schema: 1, id, at: now, owner: s.owner, generation: s.generation, revision: data.revision,
    board: boardProgress(boardAt(root),root),
    reason: closing ? 'finish' : 'freeze', git: gitState(root), native: facts.native, route: facts.route,
    proofs: Object.fromEntries(review.proofs), receipts: Object.fromEntries(review.tasks.map(t => [t.id, t.receiptId])),
  };
  if (closing) {
    const done = [], returned = [], unfinished = [], localOnly=[];
    const evidence = [];
    for (const task of review.tasks) {
      const cert=data.claims?.[task.id];
      if (task.status === 'verified' && cert?.accepted && cert.eligible && cert.policy===1
        && (!needsLive(task) || liveCurrent?.(data,task,cert)===true)
        && liveDependencies(data,task,review.proofs,liveCurrent)
        && cert.workspace===data.binding && cert.sources===evidenceVersion(data,task)
        && cert.candidate===review.proofs.get(task.id) && cert.at<=now && cert.expiresAt>now) {
        done.push(task.id);
        evidence.push(task.receiptId);
      } else {
        if (task.status==='verified') localOnly.push(task.id);
        const r = s.records.find(item => item.id === task.id);
        if (r?.end === 'returned' && r.returnProof && r.returnProof === review.proofs.get(task.id)) returned.push(task.id);
        unfinished.push(task.id);
      }
    }
    s.report = { at: now, generation: s.generation, owner: s.owner, done, evidence, returned, unfinished, localOnly, inventory,
      unknown, jobs: facts.jobs, unknownJobs: facts.unknownJobs, budget: budget(s), spent: s.spent,
      inventoryComplete: !s.transfer?.needsDrain && !!facts.native && !!facts.route && !facts.unknownJobs && inventory.kind!=='unknown',
      changed: review.tasks.filter(t => t.changedFiles.length).map(t => t.id) };
  }
  s.phase = closing ? pending ? 'pending' : 'closed' : pending ? 'reconciling' : 'paused';
  s.epoch++;
}
