/** A preview and an explicit UI confirmation can only arm the native question.
 * No grant survives a process change. Only the native decision for this exact
 * tool call can consume the armed request. The signed ledger fences races. */
import { randomUUID } from 'node:crypto';
import { boundWorkspace, workspaceOf } from '../host/workspaces.mjs';
import { digest, reject } from './ledger.mjs';
import { evaluate } from './blueprint.mjs';
import { assertPlanWritable } from './orchestration.mjs';
import { workspaceIdentity, needsLive } from './claims.mjs';

const hash = x => digest(JSON.stringify(x));
const windowMs=300000;
const rule='daily-review-before-local-commit';
const keyOf = exec => hash([exec.agent?.id,exec.name,exec.callId,exec.arguments]);
const safeFile = f => /^(?:src|test|tests|docs)\/[a-z0-9_./-]+\.(?:[cm]?[jt]sx?|css|md)$/i.test(f)
  && !/(?:guard|auth|permiss|deploy|rpc|privac|credential|secret|token|config|secur|migrat|payment|release|hook|workflow|\.env|\.git|dsh\/host)/i.test(f);

export function createExceptions(ctx,ledgerFor,writable,staged,getActiveTurn) {
  const previews=new Map(), armed=new Map(), pending=new WeakMap();
  const lifecycle=new AbortController();
  const api=name=>ctx.get?ctx.get(name):ctx[name];
  const checkTime = entry => {
    const now=Date.now();
    if (!entry || now<entry.at || now>=entry.expires || lifecycle.signal.aborted || !writable()) reject('conflict');
  };
  function describe(root,scope,data) {
    const s=data.coordination;
    assertPlanWritable(s);
    if (!scope.workspaceId || boundWorkspace(ctx,{workspaceId:scope.workspaceId})!==root
      || data.binding!==workspaceIdentity(root,scope.workspaceId) || data.revision!==scope.revision
      || !s?.owner || s.owner!==scope.lead || !s.generation || !s.principal || !api('approval')?.request)
      reject('evidence-required');
    const task=data.tasks.find(t=>t.id===scope.taskId);
    if (!task || needsLive(task) || task.resources?.length || task.files.length>2
      || !task.files.every(safeFile)) reject('evidence-required');
    const {proofs,files,tasks}=evaluate(root,data);
    const proof=proofs.get(task.id);
    const current=tasks.find(t=>t.id===task.id);
    if (!proof || current.blockedBy.length || current.sharedWith.length) reject('evidence-required');
    const index=staged(root);
    if (!index.items.length || !index.items.every(([name,body])=>task.files.includes(name)&&files.get(name)===body))
      reject('conflict');
    const candidate=hash([rule,data.binding,data.revision,s.owner,s.principal,s.generation,s.epoch,task.id,proof,index]);
    return {candidate,principal:s.principal,generation:s.generation,files:index.items.map(([f])=>f)};
  }
  function preview(root,{workspaceId,taskId,lead,revision}) {
    const scope={workspaceId,taskId,lead,revision};
    const info=describe(root,scope,ledgerFor(root).read());
    const at=Date.now(), id=randomUUID();
    if (previews.size>=32) previews.delete(previews.keys().next().value);
    previews.set(id,{root,id,...info,scope,at,expires:at+windowMs});
    return {id,rule,files:info.files,lead,taskId,candidate:info.candidate,expires:at+windowMs};
  }
  function arm(root,{id,candidate,confirmed,workspaceId}) {
    const entry=previews.get(id);
    checkTime(entry);
    if (confirmed!==true || candidate!==entry.candidate || root!==entry.root || workspaceId!==entry.scope.workspaceId) reject('conflict');
    previews.delete(id);
    ledgerFor(root).update(data=>{
      if (describe(root,entry.scope,data).candidate!==candidate) reject('conflict');
      data.exception={id,candidate,rule,until:entry.expires,state:'armed',at:entry.at,reason:'urgent-local-fix'};
    });
    armed.set(root,entry);
    return {armed:true,expires:entry.expires};
  }
  function match(root,exec,entry,data) {
    checkTime(entry);
    const agent=exec.agent, session=agent?.session;
    if (agent?.id!==session?.id || !agent?.id || session.header?.origin==='subagent' || exec.host
        || exec.signal?.aborted || !exec.callId || workspaceOf(ctx,session)!==root || api('agents')?.get(agent.id)!==agent
        || hash([agent.id,session.header?.createdAt??null])!==entry.principal
        || data.exception?.id!==entry.id || data.exception?.state!=='armed'
        || !['pwsh','bash'].includes(exec.name) || exec.arguments?.run_in_background
        || !/^git commit -m "[\p{L}\p{N} ._/-]{1,100}"$/u.test(exec.arguments?.command??'')
        || describe(root,entry.scope,data).candidate!==entry.candidate) reject('conflict');
  }
  function reserve({exec,cwd,selection}) {
    const entry=armed.get(cwd);
    if (!entry || !selection || selection.include || selection.includeTracked || selection.paths?.length) return false;
    const turn=getActiveTurn?.(exec.agent?.session);
    if (!Number.isSafeInteger(turn) || turn<0) return false;
    try {match(cwd,exec,entry,ledgerFor(cwd).read());} catch {return false;}
    armed.delete(cwd);
    pending.set(exec,{entry,operation:keyOf(exec),turn});
    return true;
  }
  async function consume(exec) {
    const request=pending.get(exec);
    if (!request) return;
    if (request.used) reject('conflict');
    request.used=true;
    const {entry,operation,turn}=request;
    if (getActiveTurn(exec.agent?.session)!==turn) reject('conflict');
    const ledger=ledgerFor(entry.root);
    match(entry.root,exec,entry,ledger.read());
    const signal=AbortSignal.any([lifecycle.signal,exec.signal,AbortSignal.timeout(Math.max(1,entry.expires-Date.now()))].filter(Boolean));
    let allowed=false;
    try {
      const result=await api('approval').request({agent:exec.agent,callId:exec.callId,toolName:exec.name,signal,
        reason:'天工紧急放行 · 仅限本次本地提交，仍欠独立复核，不授予验收或发布权限。操作 '+operation.slice(0,12)});
      allowed=result==='allowed-once' && !signal.aborted;
    } finally {
      ledger.update(data=>{
        match(entry.root,exec,entry,data);
        if (keyOf(exec)!==operation || getActiveTurn(exec.agent?.session)!==turn) reject('conflict');
        const spent={...data.exception,operation,turn,actor:entry.principal,generation:entry.generation,
          effect:allowed?'uncertain':'not-run',lookup:'session-tool-result',call:digest(exec.callId),
          state:allowed?'spent':'denied',decidedAt:Date.now()};
        data.exception=spent;
        data.exceptionAudit=[spent,...(data.exceptionAudit??[])].filter((row,i)=>i<128 || row.effect==='uncertain');
      });
    }
    if (!allowed) reject('confirmation-required');
  }
  function finalize(exec,result) {
    const request=pending.get(exec);
    if (!request?.used || request.finalized || lifecycle.signal.aborted || !writable()) return;
    request.finalized=true;
    const {entry,operation}=request;
    const v=result?.value;
    if (keyOf(exec)!==operation || v?.kind!=='foreground' || v.aborted!==false || v.timedOut!==false || v.signal!=null
        || !Number.isSafeInteger(v.exitCode) || result.error || result.cancelled || exec.signal?.aborted) return;
    ledgerFor(entry.root).update(data=>{
      const row=data.exceptionAudit?.find(r=>r.id===entry.id && r.operation===operation);
      if (row?.state!=='spent' || row.effect!=='uncertain' || row.generation!==data.coordination?.generation
          || row.actor!==data.coordination?.principal) return false;
      row.effect=result.isError===false && v.exitCode===0?'observed-success':'observed-failure';
      row.observedAt=Date.now();
      if(data.exception?.id===row.id)data.exception={...row};
    });
  }
  return {preview,arm,reserve,consume,finalize,dispose(){lifecycle.abort();armed.clear();previews.clear();}};
}
