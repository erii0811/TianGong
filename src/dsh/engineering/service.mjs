/**
 * 工程蓝图是工作区级人工验收清单。仅凭本机宿主的真实测试终态开放验收，
 * 团队派工另经显式确认，不运行蓝图中的命令，也不把团队状态当作测试通过。
 */
import { createCoordination, recordVerified, scopeKey } from './coordination.mjs';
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

export function createEngineeringService(ctx, { store, defaultWorkspaceRoot, dshHome, logger } = {}) {
  let disposed = false;
  const home = resolveDshHome({ dshHome });
  const ephemeral = new Map();
  function ledgerFor(root) {
    if (store?.backend !== 'memory') return workspaceLedger(home, root);
    if (!ephemeral.has(root)) ephemeral.set(root, transientLedger());
    return ephemeral.get(root);
  }
  const writable = () => !disposed && store?.backend !== 'initializing' && !store?.readOnly;
  const coordination = createCoordination(ctx, { writable, priceTable() {
    const usage = store?.getSettingsSnapshot?.()?.usage;
    return usage?.costEnabled ? usage.priceTable ?? {} : {};
  } });
  const cleanup = installEvidence(ctx, { ledgerFor, writable, logger });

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
    if (method === 'resources') return resources(ctx, root, ledger.read().tasks, payload.graph === true);
    if (method === 'coordinate') return coordination.coordinate(root, ledger, payload, signal);
    if (method !== 'overview' && !writable()) reject('read-only');

    // 保存和验收使用同一乐观版本，原生回执不改写用户编辑版本。
    let data;
    if (method === 'save') {
      const next = plan(root, payload);
      data = ledger.update((state) => {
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
        if (state.revision !== payload.revision) reject('conflict');
        const review = evaluate(root, state);
        const task = review.tasks.find((item) => item.id === payload.taskId);
        if (!task?.canVerify) reject('evidence-required');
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
    const { tasks, receipts } = evaluate(root, data);
    const readOnly = !writable();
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
    resources: (payload, signal) => perform('resources', payload, signal),
    coordinate: (payload, signal) => perform('coordinate', payload, signal),
    overview: (payload, signal) => perform('overview', payload, signal),
    save: (payload, signal) => perform('save', payload, signal),
    verify: (payload, signal) => perform('verify', payload, signal),
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanup();
      ephemeral.clear();
      return coordination.dispose();
    },
  };
}
