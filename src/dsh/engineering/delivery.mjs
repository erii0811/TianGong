import { execFileSync } from 'node:child_process';
import { unsupportedGitEnvironment } from '../guards/repo-hygiene.mjs';
import { digest, reject } from './ledger.mjs';
import { evaluate } from './blueprint.mjs';
import { workspaceIdentity, inspectReview, inspectTest, gate, evidenceVersion, needsLive, liveDependencies } from './claims.mjs';
export { evidenceVersion };
import { assertPlanWritable } from './orchestration.mjs';
import { boundWorkspace, workspaceOf } from '../host/workspaces.mjs';

const key = values => digest(JSON.stringify(values));
const candidateHead = root => {
  try { return git(root,['rev-parse','--verify','HEAD']).toString('ascii').trim(); }
  catch { return null; }
};
function git(root,args) {
  if (unsupportedGitEnvironment()) reject('conflict');
  return execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=','-C',root,...args],
    {windowsHide:true,timeout:2000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','ignore'],env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
}

// Narrow path for automatic review credit: plain index, regular files and exact bytes only.
// No clean/smudge filter, rename interpretation or path guessing.
export function staged(root) {
  const head = candidateHead(root);
  if (!head || git(root,['rev-parse','--show-prefix']).toString().trim()) reject('conflict');
  const raw = new TextDecoder('utf-8',{fatal:true}).decode(git(root,['diff','--cached',head,'--raw','-z','--no-abbrev',
    '--no-renames','--no-textconv','--no-ext-diff','--'])).split('\0');
  if (raw.pop()!=='' || !raw.length || raw.length>128 || raw.length%2) reject('conflict');
  const items=[];
  for (let i=0;i<raw.length;i+=2) {
    const m=/^:(000000|100644|100755) (100644|100755) [a-f0-9]{40,64} ([a-f0-9]{40,64}) [AM]$/.exec(raw[i]);
    if (!m || (m[1]!=='000000' && m[1]!==m[2]) || m[2]==='100755') reject('conflict');
    items.push([raw[i+1],digest(git(root,['cat-file','blob',m[3]]))]);
  }
  return {head,items};
}

function latest(data,id) {
  const record=data.coordination?.records.find(r=>r.id===id);
  if (!data.coordination?.generation || record?.generation!==data.coordination.generation) return;
  return record;
}
function revisionOf(data,task,proof) {
  const r=latest(data,task.id);
  const run=data.runs.find(x=>x.command===task.command);
  return key([data.revision,data.coordination?.epoch,r?.child,r?.end,run?.id,run?.at,proof]);
}

// Explicitly checking a task does not grant permission to commit or publish anything.
export function deliveryPolicy(ctx,ledgerFor,writable,verifier) {
  const pending=new WeakMap();
  const audits=new Map();

  async function audit(root,payload,signal) {
    if (!writable()) reject('read-only');
    const ledger=ledgerFor(root);
    const data=ledger.read();
    const task=data.tasks.find(t=>t.id===payload.taskId);
    if (!task || data.revision!==payload.revision) reject('conflict');
    const workspace=workspaceIdentity(root,payload.workspaceId);
    if (!payload.workspaceId || data.binding!==workspace) reject('workspace-required');
    assertPlanWritable(data.coordination);
    const state=evaluate(root,data);
    const proof=state.proofs.get(task.id);
    const token=revisionOf(data,task,proof);
    const record=latest(data,task.id);
    const run=data.runs.find(r=>r.command===task.command);
    const local=state.tasks.find(t=>t.id===task.id);
    const review=await inspectReview(ctx,root,task,proof,record,signal);
    const test=run?.workspace===workspaceIdentity(root)
      ? await inspectTest(ctx,root,task,proof,run,signal) : {valid:false,reason:'workspace'};
    const liveRequired=needsLive(task);
    const sources = evidenceVersion(data,task);
    const previous=data.claims?.[task.id];
    const blocked=!!local.blockedBy.length || !liveDependencies(data,task,state.proofs,verifier?.current);
    const live=liveRequired ? blocked ? {valid:false,reason:'stale'} :
      verifier?.inspect(data,task,{candidate:proof,workspace,sources,review,test},
        previous?.live,local.status==='verified' && !payload.accept) ?? {valid:false,reason:'unconfigured'} : undefined;
    const decision=gate({review,test,liveRequired,live,local:local.status==='verified',
      blocked});
    const contract = key([task,proof,review.actor,test.actor,sources,...(liveRequired?[live.ref??null]:[])]);
    const expiresAt=Math.min(review.expiresAt||0,test.expiresAt||0,live?.expiresAt??Infinity);
    const claim={schema:2,policy:1,workspace,taskId:task.id,candidate:proof,contract,review,test,
      ...(liveRequired?{live}:{}),
      ...decision,sources,at:Date.now(),expiresAt,accepted:false};
    if (signal?.aborted || !writable() || boundWorkspace(ctx,payload)!==root) reject('cancelled');
    ledger.update(current=>{
      assertPlanWritable(current.coordination);
      const {proofs}=evaluate(root,current);
      if (current.binding!==workspace || workspaceIdentity(root,payload.workspaceId)!==workspace
        || sources!==evidenceVersion(current,task)
        || (claim.eligible && !liveDependencies(current,task,proofs,verifier?.current))
        || token!==revisionOf(current,task,proofs.get(task.id))) reject('conflict');
      current.claims??={};
      const prior=current.claims[task.id];
      if (liveRequired && (prior?.live?.request?.nonce!==previous?.live?.request?.nonce
        || (live.valid && !verifier.current(current,task,claim)))) reject('conflict');
      if (payload.accept===true) {
        if (!claim.eligible || claim.expiresAt<=Date.now() || payload.confirmed!==true
          || !prior?.eligible || payload.contract!==contract || prior.contract!==contract) reject('evidence-required');
        claim.accepted=true;
        current.revision++;
      } else claim.accepted=!!(claim.eligible && prior?.accepted && prior.contract===contract);
      current.claims[task.id]=claim;
    });
    if (review.valid) {
      if (audits.size>=64) audits.delete(audits.keys().next().value);
      audits.set(root,{workspaceId:payload.workspaceId,workspace,until:Date.now()+5*60*1000});
    }
    return claim;
  }

  function check(root,actor) {
    const recent=audits.get(root);
    if (!writable() || !recent || Date.now()>recent.until || boundWorkspace(ctx,recent)!==root
      || workspaceIdentity(root,recent.workspaceId)!==recent.workspace) reject('evidence-required');
    const data=ledgerFor(root).read();
    assertPlanWritable(data.coordination);
    if (data.binding!==recent.workspace) reject('conflict');
    const {proofs,files}=evaluate(root,data);
    const index=staged(root);
    const sources=new Map();
    for (const [name,hash] of index.items) {
      if (files.get(name)!==hash) reject('conflict');
      const protectedTasks=data.tasks.filter(t=>needsLive(t) && t.files.some(file=>file.toLowerCase()===name.toLowerCase()));
      if (protectedTasks.length>1) reject('conflict');
      const task=(protectedTasks.length ? protectedTasks : data.tasks).find(t=>{
        if (!t.files.includes(name)) return false;
        const cert=data.claims?.[t.id];
        const record=latest(data,t.id);
        return cert?.policy===1 && cert.workspace===data.binding && cert.review.valid
          && liveDependencies(data,t,proofs,verifier?.current)
          && (!needsLive(t) || (cert.accepted && cert.eligible && cert.expiresAt>Date.now() && verifier?.current(data,t,cert)))
          && cert.review.expiresAt>Date.now() && cert.review.at<=Date.now() && cert.review.actor!==digest(actor)
          && cert.candidate===proofs.get(t.id) && cert.sources===evidenceVersion(data,t)
          && record?.end==='returned' && record.role==='review'
          && digest(record.child)===cert.review.actor && record.lead===digest(actor).slice(0,16);
      });
      if (!task) reject('evidence-required');
      sources.set(task.id,{task,proof:proofs.get(task.id),record:latest(data,task.id)});
    }
    return {fingerprint:key([recent.workspace,index,[...sources].map(([id,s])=>[id,s.proof,s.record.child])]),sources};
  }
  function reviewPolicy({exec,cwd,selection}) {
    const actor=exec.agent?.session?.id;
    if (!actor || !selection || selection.paths?.length || selection.includeTracked || selection.include
      || workspaceOf(ctx,exec.agent.session)!==cwd || !exec.callId || !audits.has(cwd)) return {approved:false};
    try {
      const {fingerprint}=check(cwd,actor);
      pending.set(exec,{root:cwd,actor,fingerprint,cmd:key([exec.name,exec.callId,exec.arguments])});
      return {approved:true};
    } catch {return {approved:false};}
  }
  async function beforeDispatch(exec) {
    const item=pending.get(exec);
    if (!item) return;
    pending.delete(exec);
    const {actor,root,fingerprint,cmd}=item;
    const current=check(root,actor);
    if (current.fingerprint!==fingerprint) reject('conflict');
    for (const {task,proof,record} of current.sources.values()) {
      if (!(await inspectReview(ctx,root,task,proof,record,exec.signal)).valid) reject('evidence-required');
    }
    if (exec.signal?.aborted || exec.agent?.session?.id!==actor || workspaceOf(ctx,exec.agent.session)!==root
      || key([exec.name,exec.callId,exec.arguments])!==cmd || check(root,actor).fingerprint!==fingerprint) reject('conflict');
  }
  return {audit,reviewPolicy,beforeDispatch,dispose:()=>audits.clear()};
}
