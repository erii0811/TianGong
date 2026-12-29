import { registerTiangongRpc } from './carrier.mjs';
import { GUARD_RPC_METHODS, RPC_CHANNELS } from '../shared/constants.mjs';
import { redactTextForOutput } from '../memory/types.mjs';
import { officialCatalog } from '../skills/official.mjs';

const error = (code, message) => ({ ok: false, error: { code, message, details: {} } });

function route(methods, isDisposed) {
  return async (method, payload, signal) => {
    if (signal?.aborted || isDisposed()) return error('tiangong/cancelled', '请求已取消');
    if (!Object.hasOwn(methods, method)) return error('tiangong/unknown-method', '未知操作');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return error('tiangong/invalid-argument', '参数须为对象');
    }
    try {
      const value = await methods[method](payload, signal);
      // 已提交的写操作返回真实结果，取消仅在开始提交前生效。
      return { ok: true, value };
    } catch (cause) {
      const code = typeof cause?.code === 'string' && /^tiangong\/[a-z0-9_-]+$/i.test(cause.code)
        ? cause.code : 'tiangong/operation-failed';
      return error(code, code === 'tiangong/operation-failed' ? '操作未完成，请刷新后重试'
        : redactTextForOutput(String(cause?.message || code)).slice(0, 240));
    }
  };
}

export function installWorkbenchRpc(ctx, { audit, engineering, review, skills, knowledge, isDisposed }) {
  const guards = Object.fromEntries([
    [GUARD_RPC_METHODS.auditList, p => ({ ...audit.list(p), backend: audit.backend, readOnly: audit.readOnly })],
    [GUARD_RPC_METHODS.auditClear, p => {
      if (p.confirmed !== true) throw Object.assign(new Error('清空需要明确确认'), { code: 'tiangong/confirmation-required' });
      return audit.clear();
    }],
    [GUARD_RPC_METHODS.silenceStatus, () => audit.getSilenceStatus()],
    [GUARD_RPC_METHODS.silenceSet, p => audit.setSilence(p)],
  ].map(([name, run]) => [name, async (payload, signal) => {
    await audit.ready();
    if (signal?.aborted || isDisposed()) throw Object.assign(new Error('请求已取消'), { code: 'tiangong/cancelled' });
    return run(payload);
  }]));
  const workbench = {
    'skills.catalog': () => ({items:officialCatalog.map(({name,setting,version,origin,license,sha256})=>
      ({name,setting,version,origin,license,sha256}))}),
    'knowledge.audit': (p,signal) => knowledge.audit(p,signal),
    'knowledge.decide': (p,signal) => knowledge.decide(p,signal),
    'skills.overview': (p,signal) => skills.overview(p,signal),
    'skills.manage': (p,signal) => skills.manage(p,signal),
    'skills.draft': (p,signal) => skills.draft(p,signal),
    'skills.decide': (p,signal) => skills.decide({...p,viaRpc:true},signal),
    'engineering.audit': (p,signal) => engineering.audit(p,signal),
    'engineering.previewException': (p,signal) => engineering.previewException(p,signal),
    'engineering.armException': (p,signal) => engineering.armException(p,signal),
    'review.feedback': (p,signal) => review.feedback(p,signal),
    'review.evolve': (p,signal) => review.evolve(p,signal),
    'review.share': (p,signal) => review.share(p,signal),
    'engineering.resources': (p, signal) => engineering.resources(p, signal),
    'engineering.coordinate': (p, signal) => engineering.coordinate(p, signal),
    'engineering.overview': (p, signal) => engineering.overview(p, signal),
    'engineering.prepare': (p, signal) => engineering.prepare(p, signal),
    'engineering.boardWrite': (p, signal) => engineering.boardWrite(p, signal),
    'engineering.boardRecover': (p, signal) => engineering.boardRecover(p, signal),
    'engineering.verify': (p, signal) => engineering.verify(p, signal),
    'review.maintain': (p,signal) => {
      if (!p.workspaceId || !p.workspaceRoot) throw new Error('workspace');
      return review.maintain(p,signal);
    },
    'review.overview': (p, signal) => review.overview(p, signal),
    'review.propose': (p, signal) => review.propose(p, signal),
    'review.decide': (p, signal) => review.decide(p, signal),
  };
  const offAudit = registerTiangongRpc(ctx, RPC_CHANNELS.guards, route(guards, isDisposed));
  let offWorkbench;
  const stop = handle => typeof handle === 'function' ? handle() : handle?.dispose?.();
  try {
    offWorkbench = registerTiangongRpc(ctx, RPC_CHANNELS.engineering, route(workbench, isDisposed));
  } catch (err) {
    stop(offAudit);
    throw err;
  }
  return () => {
    try { stop(offWorkbench); } finally { stop(offAudit); }
  };
}
