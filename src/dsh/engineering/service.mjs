/**
 * 工程蓝图是工作区级人工验收清单。仅凭本机宿主的真实测试终态开放验收，
 * 团队派工另经显式确认，不运行蓝图中的命令，也不把团队状态当作测试通过。
 */
import { createCoordination, recordVerified, scopeKey, assertPlanWritable } from './coordination.mjs';
import { deliveryPolicy, staged, evidenceVersion } from './delivery.mjs';
import { createExceptions } from './exception.mjs';
import { createLiveVerifier } from './live-proof.mjs';
import { workspaceIdentity, needsLive, liveDependencies } from './claims.mjs';
import { resources } from './resources.mjs';
import { resolveDshHome } from '../config/store.mjs';
import { evaluate, plan } from './blueprint.mjs';
import { reject, workspaceLedger } from './ledger.mjs';
import { boundWorkspace } from '../host/workspaces.mjs';
import { installEvidence, observe, resolveWorkspace } from './observers.mjs';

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

export function createEngineeringService(ctx, { store, defaultWorkspaceRoot, dshHome, logger, feedback, finalCheck, getActiveTurn, liveAuthority } = {}) {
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
    }, feedback, finalCheck });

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

    // 保存和验收使用同一乐观版本，原生回执不改写用户编辑版本。
    let data;
    if (method === 'save') {
      const next = plan(root, payload);
      data = ledger.update((state) => {
        assertPlanWritable(state.coordination);
        if (state.binding && state.binding !== identity) reject('workspace-required');
        if (payload.workspaceId) state.binding = identity;
        if (state.revision !== payload.revision) reject('conflict');
        if (state.coordination?.records.some(r => !r.end || r.end === 'uncertain')) reject('conflict');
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
    return { workspaceRoot: root, revision: data.revision, title: data.title, tasks, receipts, readOnly, ...observe(ctx, root) };
  }

  return {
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
      const selected=new Set(files.map(file=>file.toLowerCase()));
      return ledgerFor(root).read().tasks.some(task=>needsLive(task)
        && task.files.some(file=>selected.has(file.toLowerCase())));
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
    save: (payload, signal) => perform('save', payload, signal),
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
