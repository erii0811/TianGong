/** 原生工具取证和显式协作。日常会话无需创建任务或加入团队。 */
import { boardOverview, writeBoard, recoverBoard } from './board.mjs';
import { indexScope, indexVersion } from './index-scope.mjs';
import { frozen, unresolved } from './orchestration.mjs';
import { createCoordination, recordVerified, scopeKey, assertPlanWritable } from './coordination.mjs';
import { deliveryPolicy, staged, evidenceVersion } from './delivery.mjs';
import { createExceptions } from './exception.mjs';
import { createLiveVerifier } from './live-proof.mjs';
import { workspaceIdentity, needsLive, liveDependencies } from './claims.mjs';
import { resources } from './resources.mjs';
import { resolveDshHome } from '../config/store.mjs';
import { assuranceReport } from './assurance.mjs';
import { evaluate, snapshot } from './evidence.mjs';
import { validateScopes } from './scopes.mjs';
import { digest, reject, workspaceLedger, readHistory } from './ledger.mjs';
import { boundWorkspace } from '../host/workspaces.mjs';
import { installEvidence, observe, resolveWorkspace } from './observers.mjs';

const fileKey = file => file.replaceAll('\\','/').normalize('NFC').toLowerCase();
function protectedBy(data, files) {
  const selected = new Set(files.map(fileKey));
  const required = new Set(data.livePaths ?? []);
  if ([...selected].some(name => required.has(digest(name)))) return true;
  return data.tasks.some(task => needsLive(task) && task.files.some(file => selected.has(fileKey(file))));
}

function transientLedger() {
  let current = { revision: 0, title: '', tasks: [], accepted: {}, runs: [] };
  return {
    read() { return structuredClone(current); },
    update(change) {
      const data = structuredClone(current);
      if (change(data) !== false) current = structuredClone(data);
      return data;
    },
  };
}

export function createEngineeringService(ctx, { store, defaultWorkspaceRoot, dshHome, logger, feedback, learning, finalCheck, getActiveTurn, liveAuthority } = {}, candidateSource = indexScope) {
  let disposed = false;
  const home = resolveDshHome({ dshHome });
  const ephemeral = new Map();
  function ledgerFor(root) {
    if (store?.backend !== 'memory') return workspaceLedger(home, root);
    if (!ephemeral.has(root)) ephemeral.set(root, transientLedger());
    return ephemeral.get(root);
  }
  const writable = () => !disposed && store?.backend !== 'initializing' && !store?.readOnly;
  const verifier=createLiveVerifier(home,liveAuthority);
  const coordination = createCoordination(ctx, { writable, ledgerFor, liveCurrent:verifier.current,
    durable:()=>cleanup.registered && store?.backend!=='memory', priceTable() {
    const usage = store?.getSettingsSnapshot?.()?.usage;
    return usage?.costEnabled ? usage.priceTable ?? {} : {};
  } });
  const delivery = deliveryPolicy(ctx,ledgerFor,writable,verifier);
  const exceptions = createExceptions(ctx,ledgerFor,writable,staged,getActiveTurn);
  const cleanup = installEvidence(ctx, { ledgerFor, writable, logger, coordination,
    observeResult:exceptions.finalize,
    async beforeDispatch(exec) {
      await delivery.beforeDispatch(exec);
      await exceptions.consume(exec);
    }, feedback, learning, finalCheck });

  async function perform(method, payload = {}, signal) {
    if (disposed || signal?.aborted) reject('cancelled');
    await store?.ready?.();
    if (disposed || signal?.aborted) reject('cancelled');
    const root = boundWorkspace(ctx, payload) ?? resolveWorkspace(ctx, defaultWorkspaceRoot, payload.workspaceRoot);
    if (!root) {
      if (method !== 'overview') reject('workspace-required');
      return { workspaceRoot: '', revision: 0, title: '', tasks: [], teams: [], jobs: [], receipts: [], readOnly: true };
    }
    const ledger = ledgerFor(root);
    const identity = workspaceIdentity(root,payload.workspaceId);
    const existing = ledger.read();
    if (!cleanup.registered && (['previewException','armException','audit'].includes(method)
      || (method==='coordinate' && ['dispatch','resume','transfer','reconcileTransfer'].includes(payload.action)))) reject('host-unavailable');
    if (existing.binding && existing.binding !== identity && method !== 'overview' && method !== 'resources') reject('workspace-required');
    if (method === 'audit') return delivery.audit(root,payload,signal);
    if (method === 'previewException') return exceptions.preview(root,payload);
    if (method === 'armException') return exceptions.arm(root,payload);
    if (method === 'resources') return resources(ctx, root, ledger.read().tasks, payload.graph === true, payload.lead);
    if (method === 'coordinate') return coordination.coordinate(root, ledger, payload, signal);
    if (method !== 'overview' && !writable()) reject('read-only');

    const history = () => {
      const old = readHistory(home, root);
      if (old.binding && old.binding !== identity) reject('workspace-required');
      return old;
    };
    function legacyRows() {
      const old = history();
      if (!old.tasks.length) return [];
      const { tasks } = validateScopes(root, old);
      return tasks.filter(({id}) => !old.claims?.[id]?.accepted || old.coordination?.records.some(r =>
        r.id === id && (unresolved(r) || r.end === 'paused'))).map(({id,title,dependsOn}) => {
        const record = old.coordination?.records.find(row => row.id === id);
        const status = record?.end === 'paused' || frozen(old.coordination) ? 'paused'
          : (record && unresolved(record)) || dependsOn.length ? 'blocked' : 'pending';
        return {id,title,dependsOn,status,source:'engineering',revision:old.revision};
      });
    }
    const busy = state => frozen(state.coordination) || state.coordination?.records.some(unresolved)
      || state.coordination?.rootLeases?.length;
    if (method === 'boardWrite' || method === 'boardRecover') {
      const rows = legacyRows();
      const recheck = () => {
        const state = ledger.read();
        if (signal?.aborted || !writable() || busy(state) || (state.binding && state.binding !== identity)
          || workspaceIdentity(root,payload.workspaceId) !== identity
          || (boundWorkspace(ctx,payload) ?? resolveWorkspace(ctx,defaultWorkspaceRoot,payload.workspaceRoot)) !== root
          || JSON.stringify(legacyRows()) !== JSON.stringify(rows)) reject('conflict');
      };
      if (!payload.workspaceId && !payload.workspaceRoot) reject('workspace-required');
      return (method === 'boardWrite' ? writeBoard : recoverBoard)(root,payload,rows,home,recheck);
    }
    // 一个显式请求绑定一个真实提交候选。日常工作和 Markdown 看板无需生成证据记录。
    let data;
    if (method === 'prepare') {
      const source = candidateSource(root, payload);
      const next = validateScopes(root, source);
      if (source.index) {
        const scope = next.tasks[0];
        scope.indexVersion = indexVersion(source.index);
        if (protectedBy(history(),scope.files) || protectedBy(existing,scope.files)) scope.liveRequired = true;
        if (!snapshot(root,next.tasks).proofs.get(scope.id)) reject('evidence-unavailable');
      }
      data = ledger.update((state) => {
        assertPlanWritable(state.coordination);
        if (state.coordination?.rootLeases?.length) reject('conflict');
        if (source.index && indexVersion(staged(root)) !== next.tasks[0].indexVersion) reject('conflict');
        if (state.binding && state.binding !== identity) reject('workspace-required');
        if (payload.workspaceId) state.binding = identity;
        if (source.index && payload.workspaceId) state.reviewScope={registry:payload.workspaceId,head:source.index.head};
        else delete state.reviewScope;
        if (state.revision !== payload.revision) reject('conflict');
        if (state.coordination?.records.some(r => !r.end || r.end === 'uncertain')) reject('conflict');
        // 显式加严按文件单独保留。更换候选、取消勾选或重启均不代表撤销。
        // 只记显式选择的范围，避免继承要求扩散至同批次的无关文件。
        if (source.index && payload.liveRequired === true) {
          const paths = new Set(state.livePaths ?? []);
          for (const file of next.tasks[0].files) paths.add(digest(fileKey(file)));
          state.livePaths = [...paths].sort();
        }
        const keys = new Map(next.tasks.map(task => [task.id, scopeKey(task)]));
        // 修改或移除暂停项前先接管或取消，避免原生任务失去控制入口。
        const control = state.coordination;
        if (control) {
          for (const old of state.tasks) {
            const prior = control.records.find(r => r.id === old.id);
            if (prior?.end === 'paused' && scopeKey(old) === prior.key && keys.get(old.id) !== prior.key) reject('conflict');
          }
          if (control.solo && keys.get(control.solo.id) !== control.solo.key) control.solo = null;
        }
        const ids = new Set(keys.keys());
        for (const id of Object.keys(state.claims ?? {})) if (!ids.has(id)) delete state.claims[id];
        const commands = new Set(next.tasks.map((task) => task.command));
        state.runs = state.runs.filter((run) => commands.has(run.command));
        for (const id of Object.keys(state.accepted)) if (!ids.has(id)) delete state.accepted[id];
        for (const run of state.runs) {
          if (run.proofs) for (const id of Object.keys(run.proofs)) if (!ids.has(id)) delete run.proofs[id];
        }
        Object.assign(state, next);
        state.revision++;
      }, { create: true });
    } else if (method === 'verify') {
      data = ledger.update((state) => {
        if (state.binding && state.binding !== identity) reject('workspace-required');
        if (state.revision !== payload.revision) reject('conflict');
        const review = evaluate(root, state);
        const task = review.tasks.find((item) => item.id === payload.taskId);
        if (!task?.canVerify) reject('evidence-required');
        assertPlanWritable(state.coordination);
        if (payload.receiptId !== task.receiptId) reject('conflict');
        recordVerified(state, task, review.proofs.get(task.id));
        state.accepted[task.id] = {
          at: Date.now(), proof: review.proofs.get(task.id), receiptId: task.receiptId,
          files: Object.fromEntries(task.files.map((file) => [file, review.files.get(file)])),
        };
        state.revision++;
      });
    } else {
      data = ledger.read();
    }
    const { tasks, receipts, proofs } = evaluate(root, data);
    const readOnly = !writable() || Boolean(data.binding && data.binding !== identity);
    for (const task of tasks) {
      const claim = data.claims?.[task.id];
      if (!claim || claim.workspace !== identity) continue;
      const stale = claim.candidate!==proofs.get(task.id) || claim.policy!==1 || claim.at>Date.now()
        || (claim.eligible && (!verifier.current(data,task,claim) || !liveDependencies(data,task,proofs,verifier.current)))
        || claim.sources!==evidenceVersion(data,task) || data.binding!==identity
        || (claim.expiresAt && claim.expiresAt<=Date.now()) || (claim.eligible && task.status!=='verified');
      task.delivery = {contract:claim.contract,at:claim.at,stale:!!stale,
        accepted:claim.accepted&&!stale,eligible:claim.eligible&&!stale,reasons:claim.reasons,
        live:claim.live && {status:stale?'stale':claim.live.valid?'valid':claim.live.reason,
          request:claim.live.request?.nonce,issuer:claim.live.issuer?.slice(0,12),expires:claim.live.request?.expiresAt},
        coverage:claim.review.files,reviewReason:claim.review.reason,testReason:claim.test.reason};
    }
    if (readOnly) for (const task of tasks) task.canVerify = false;
    let board;
    try {
      board = boardOverview(root,legacyRows());
      if (readOnly || busy(data)) {
        board.readOnly = true;
        board.reason ||= readOnly ? 'read-only' : 'busy';
      }
    } catch {
      board = {text:'',checks:[],legacy:[],version:'',reason:'unsafe',readOnly:true};
    }
    return { workspaceRoot: root, revision: data.revision, title: data.title, tasks, receipts, readOnly, board, ...observe(ctx, root) };
  }

  return {
    fence:coordination.fence,
    continuity(input,options,session) {
      if (disposed) reject('cancelled');
      return coordination.continuity(input,options,session);
    },
    assurance(input,options) {
      if (disposed) reject('cancelled');
      return assuranceReport(ctx,ledgerFor(options.root),verifier,input,options);
    },
    checkSource(requested, taskId, receiptId, workspaceId) {
      const root = boundWorkspace(ctx, { workspaceId, workspaceRoot: requested })
        ?? resolveWorkspace(ctx, defaultWorkspaceRoot, requested);
      if (!root || !taskId || !receiptId || !writable()) reject('evidence-required');
      const current = evaluate(root, ledgerFor(root).read());
      if (!current.tasks.some(item => item.status === 'verified' && item.id === taskId && item.receiptId === receiptId)) {
        reject('evidence-required');
      }
    },
    requiresLive(root,files) {
      if (needsLive({files})) return true;
      return protectedBy(ledgerFor(root).read(), files) || protectedBy(readHistory(home, root), files);
    },
    reviewPolicy(input) {
      if (!cleanup.registered || !writable()) return {approved:false};
      const result=delivery.reviewPolicy(input);
      if (!result.approved && exceptions.reserve(input)) return {nativeApprovalPending:true};
      return result;
    },
    previewException:(payload,signal) => perform('previewException',payload,signal),
    armException:(payload,signal) => perform('armException',payload,signal),
    audit: (payload, signal) => perform('audit', payload, signal),
    resources: (payload, signal) => perform('resources', payload, signal),
    coordinate: (payload, signal) => perform('coordinate', payload, signal),
    overview: (payload, signal) => perform('overview', payload, signal),
    prepare: (payload, signal) => perform('prepare', payload, signal),
    boardWrite: (payload, signal) => perform('boardWrite', payload, signal),
    boardRecover: (payload, signal) => perform('boardRecover', payload, signal),
    verify: (payload, signal) => perform('verify', payload, signal),
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanup();
      delivery.dispose();
      exceptions.dispose();
      ephemeral.clear();
      return coordination.dispose();
    },
  };
}
