/** A preview and an explicit UI confirmation can only arm the native question.
 * No grant survives a process change. Only the native decision for this exact
 * tool call can consume the armed request. The signed ledger fences races. */
import { randomUUID } from 'node:crypto';
import { toolFailure } from '../guards/tool-result.mjs';
import { boundWorkspace, workspaceOf } from '../host/workspaces.mjs';
import { digest, reject } from './ledger.mjs';
import { evaluate } from './evidence.mjs';
import { assertPlanWritable, initial } from './orchestration.mjs';
import { workspaceIdentity, needsLive } from './claims.mjs';

const hash = x => digest(JSON.stringify(x));
const windowMs=300000;
const rule='daily-review-before-local-commit';
const keyOf = exec => hash([exec.agent?.id,exec.name,exec.callId,exec.arguments]);
const safeFile = f => /^(?:src|test|tests|docs)\/[a-z0-9_./-]+\.(?:[cm]?[jt]sx?|css|md)$/i.test(f)
  && !/(?:guard|auth|permiss|deploy|rpc|privac|credential|secret|token|config|secur|migrat|payment|release|hook|workflow|\.env|\.git|dsh\/host)/i.test(f);

// Only a coherent foreground result can settle a consumed exception. An interrupted
// operation can have side effects even when one layer reports a zero exit code.
function observedEffect(exec,result) {
  const value=result?.value;
  if (value?.kind!=='foreground' || value.aborted!==false || value.timedOut!==false
    || !Number.isSafeInteger(value.exitCode) || value.exitCode<0 || exec.signal?.aborted) return;
  const failed=value.exitCode!==0;
  if (result.isError!==failed || (!failed && toolFailure(exec,result))) return;
  const matches=(x,expected)=>x===undefined || x===expected;
  for (const part of [result,value]) {
    if (!matches(part.isError,failed) || !matches(part.failed,failed)
      || !matches(part.ok,!failed) || !matches(part.success,!failed)
      || !matches(part.exitCode,value.exitCode) || part.signal!=null || part.error!=null
      || !matches(part.kind,'foreground')) return;
    if (part.status!==undefined) {
      const allowed=failed ? ['failed','failure','error'] : ['ok','success','succeeded','completed'];
      if (typeof part.status!=='string' || !allowed.includes(part.status.toLowerCase())) return;
    }
    const sandbox=part.sandbox;
    if (sandbox!=null && (typeof sandbox!=='object' || Array.isArray(sandbox))) return;
    if ([part.aborted,part.cancelled,part.canceled,part.stopped,part.timedOut,
      sandbox?.denied,sandbox?.runnerFailed].some(flag=>!matches(flag,false))) return;
  }
  return failed?'observed-failure':'observed-success';
}

export function createExceptions(ctx,ledgerFor,writable,staged,getActiveTurn) {
  const previews=new Map(), armed=new Map(), pending=new WeakMap();
  const lifecycle=new AbortController();
  const api=name=>ctx.get?ctx.get(name):ctx[name];
  const checkTime = entry => {
    const now=Date.now();
    if (!entry || now<entry.at || now>=entry.expires || lifecycle.signal.aborted || !writable()) reject('conflict');
  };
  function describe(root,scope,data) {
    let s=data.coordination;
    assertPlanWritable(s);
    // 原生提交的结果未知时，不向同一工作区重发例外。覆盖预览、激活、预留
    // 及审批返回后的锁内复查。普通取证和原生终态核对仍可继续。
    if (data.exceptionAudit?.some(row=>row.effect==='uncertain')) reject('conflict');
    // 单人模式无需先组队或暂停。只允许宿主登记、范围明确的原主会话预览。
    if (!s?.owner) {
      const agents=api('agents');
      const roots=agents?.list?.().filter(a => a?.id && digest(a.id).slice(0,16)===scope.lead
        && a.session?.id===a.id && a.session.header?.createdAt && a.session.header.origin!=='subagent'
        && !a.session.header.delegationDepth && agents.get?.(a.id)===a && workspaceOf(ctx,a.session)===root);
      if (roots?.length!==1 || s?.records?.length || s?.rootLeases?.length) reject('evidence-required');
      const [agent]=roots;
      const sub=api('subagents');
      if (sub?.rootOf && sub.rootOf(agent)!==agent) reject('evidence-required');
      s={...(s??initial()),owner:scope.lead,principal:hash([agent.id,agent.session.header.createdAt])};
    }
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
      if (!data.coordination?.owner) {
        data.coordination={...(data.coordination??initial()),owner:entry.scope.lead,
          principal:entry.principal,entity:workspaceIdentity(root)};
      }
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
    const effect=observedEffect(exec,result);
    if (keyOf(exec)!==operation || !effect) return;
    ledgerFor(entry.root).update(data=>{
      const row=data.exceptionAudit?.find(r=>r.id===entry.id && r.operation===operation);
      if (row?.state!=='spent' || row.effect!=='uncertain' || row.generation!==data.coordination?.generation
          || row.actor!==data.coordination?.principal) return false;
      row.effect=effect;
      row.observedAt=Date.now();
      if(data.exception?.id===row.id)data.exception={...row};
    });
  }
  return {preview,arm,reserve,consume,finalize,dispose(){lifecycle.abort();armed.clear();previews.clear();}};
}
