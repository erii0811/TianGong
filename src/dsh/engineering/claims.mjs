/** Strong claims can only be derived from a scoped native execution and a durable readback.
 * The ledger stores references and counts, never tool bodies or copies of session history. */
import { lstatSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { digest, readStable, reject } from './ledger.mjs';
import { physicalRoot } from '../host/workspaces.mjs';

const DAY = 86400000;
const current = at => Number.isSafeInteger(at) && Date.now() >= at && Date.now() - at <= DAY;
const missing = reason => ({ valid:false, reason });
export function evidenceVersion(data,task) {
  const s=data.coordination;
  const latest=s?.records.find(item=>item.id===task.id);
  const r=s?.generation && latest?.generation===s.generation ? latest : null;
  const run=data.runs.find(item=>item.command===task.command);
  // Identical file contents do not imply identical upstream acceptance. Bind
  // every protected ancestor, including those behind ordinary dependencies.
  const ancestors=[],seen=new Set();
  function visit(id) {
    if(seen.has(id))return;
    seen.add(id);
    const dep=data.tasks?.find(t=>t.id===id);
    if(!dep)return;
    if(needsLive(dep)){
      const cert=data.claims?.[id];
      ancestors.push([id,cert?.contract,cert?.live?.ref]);
    }
    dep.dependsOn?.forEach(visit);
  }
  task.dependsOn?.forEach(visit);
  return digest(JSON.stringify([data.binding,s?.generation,s?.principal,
    r?.child,r?.start,r?.at,r?.end,r?.returnProof,run?.id,run?.at,run?.outputDigest,...ancestors]));
}
export function workspaceIdentity(root, registry) {
  const st = lstatSync(root, { bigint:true });
  if (!st.isDirectory() || st.isSymbolicLink() || !st.ino) reject('workspace-required');
  return digest(JSON.stringify([registry ?? null,root,String(st.dev),String(st.ino),String(st.birthtimeNs)]));
}

async function stored(ctx, root, id, inspect, abort) {
  if (typeof id !== 'string' || !id) return missing('identity');
  const signal = AbortSignal.timeout(5000);
  const options = { signal: abort ? AbortSignal.any([signal,abort]) : signal };
  try {
    const store = ctx.get ? ctx.get('sessionPersistence') : ctx.sessionPersistence;
    if (!store?.open) return missing('persistence');
    const handle = await store.open(id,'read',options);
    try {
      if (handle.id !== id || physicalRoot(handle.header?.cwd) !== root) return missing('workspace');
      // Never accept a fork's inherited history. Bound work and fail closed on oversize logs.
      const start = handle.inheritedEventCount ?? 0;
      const {events} = await handle.read(start,4097,options);
      if (!events.length || events.length > 4096 || events.some((e,i) => !Number.isSafeInteger(e.seq)
          || e.seq < start || (i && events[i-1].seq + 1 !== e.seq))) return missing('incomplete-log');
      options.signal.throwIfAborted();
      return inspect(events,handle.header);
    } finally { await handle.close(); }
  } catch { return missing('unavailable'); }
}

function paired(events,call) {
  const id = call.data.callId;
  const rows = events.filter(e => e.type === 'tool/result' && e.data.message?.source?.callId === id);
  const row = rows[0];
  if (!id || rows.length !== 1 || row.seq <= call.seq || row.data.message.isError !== false || row.data.error
    || !Number.isSafeInteger(call.data.turn) || !Number.isSafeInteger(call.data.step)
    || row.data.turn !== call.data.turn || row.data.step !== call.data.step) return;
  return row;
}

export async function inspectReview(ctx,root,task,proof,record,signal) {
  if (!proof || record?.id !== task.id || !record.started || !record.native || record.role !== 'review'
    || record.end !== 'returned' || !current(record.at) || !current(record.start) || record.at < record.start
    || record.proof !== proof || record.returnProof !== proof || !record.lead || !record.child
    || digest(record.child).slice(0,16) === record.lead) return missing('independent-review');
  return stored(ctx,root,record.child,events => {
    const last = events.findLast(e=>e.type === 'turn/end');
    if (last?.data.reason?.kind !== 'completed') return missing('unfinished');
    const final = events.findLast(e=>e.type === 'assistant/message');
    const answer = final?.data.message.content.filter(x=>x.type==='text').map(x=>x.text).join('\n').trim();
    const reads = events.filter(e=>e.type==='tool/call');
    if (!reads.length || reads.length>256 || reads.some(e=>e.data.name!=='read')
      || new Set(reads.map(e=>e.data.callId)).size!==reads.length) return missing('read-only');
    const paths = new Map();
    const refs = [];
    let bytesLeft = 8*1024*1024;
    for (const call of reads) {
      const result = paired(events,call);
      if (!result || !final || result.seq >= final.seq || final.seq >= last.seq
        || call.data.turn !== last.data.turn || final.data.turn !== last.data.turn) return missing('read-result');
      const {meta,message}=result.data;
      const arg = JSON.parse(call.data.arguments);
      const file = relative(root,resolve(root,arg.file_path)).replaceAll('\\','/');
      if (!task.files.includes(file) || !meta || relative(resolve(root,arg.file_path),meta.path)
        || !Array.isArray(meta.lines) || !meta.lines.length || message.content.length!==1
        || message.content[0].type!=='text') return missing('range');
      if (!paths.has(file)) {
        const raw = readStable(root,file,Math.min(bytesLeft,4*1024*1024));
        if (!raw || !raw.length || raw.includes(0)) return missing('unsupported-file');
        bytesLeft-=raw.length;
        const lines = new TextDecoder('utf-8',{fatal:true}).decode(raw).replace(/\r\n/g,'\n').split('\n');
        if (lines.at(-1)==='') lines.pop();
        paths.set(file,{lines,seen:new Set()});
      }
      const {lines,seen}=paths.get(file);
      const match=/^<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/u.exec(message.content[0].text);
      const delivered=match?.[1].split('\n');
      if (!delivered || meta.totalLines!==lines.length || meta.offset!==(arg.offset??1)) return missing('truncated');
      for (let i=0;i<meta.lines.length;i++) {
        const {number,text}=meta.lines[i];
        if (!Number.isSafeInteger(number) || number<1 || number!==meta.offset+i || typeof text!=='string'
          || text!==lines[number-1] || delivered[i]!==number+': '+text) return missing('content-mismatch');
        seen.add(number);
      }
      refs.push({call:call.seq,result:result.seq,from:meta.offset,to:meta.lines.at(-1).number,file:task.files.indexOf(file)});
    }
    const files=task.files.map((name,index)=>({index,covered:paths.get(name)?.seen.size??0,total:paths.get(name)?.lines.length??null}));
    const complete = files.every(f=>f.total && f.covered===f.total);
    const approved = answer?.split('\n').at(-1)==='TG_REVIEW_PASS' && record.report?.trim()===answer;
    return {valid:Boolean(complete && approved), reason:!complete?'coverage':!approved?'verdict':null,
      kind:'independentReview', level:'isolated-agent',candidate:proof, actor:digest(record.child), generation:record.generation,
      at:record.at,expiresAt:record.at+DAY,files,refs};
  },signal);
}

export async function inspectTest(ctx,root,task,proof,run,signal) {
  if (!proof || !run?.actor || !run.callId || !run.outputDigest || !current(run.at)
    || run.proofs?.[task.id]!==proof || run.command!==task.command || !run.passed) return missing('test-run');
  return stored(ctx,root,run.actor,events=>{
    const calls = events.filter(e=>e.type==='tool/call' && e.data.callId===run.callId);
    if (calls.length!==1 || calls[0].data.name!==run.tool) return missing('test-call');
    const args = JSON.parse(calls[0].data.arguments);
    const result = paired(events,calls[0]);
    if (args.command?.trim()!==run.command || args.run_in_background || !result
      || digest(JSON.stringify(result.data.message.content))!==run.outputDigest) return missing('test-result');
    return {valid:true,kind:'testRun',actor:digest(run.actor),candidate:proof,at:run.at,expiresAt:run.at+DAY,
      passed:run.passed,call:calls[0].seq,result:result.seq};
  },signal);
}

export const needsLive = task => task.liveRequired===true || task.files.some(file=>
  /^(?:src\/dsh\/(?:client|host|rpc|guards|engineering|memory|skills|context|config|shared)\/|scripts\/|(?:package|plugin)\.json$|cordis\.patch\.yml$)/i.test(file.replaceAll('\\','/').normalize('NFC')));

// Local verification permits scheduling. Delivery also requires every high-risk
// ancestor to retain its own accepted, current environment proof.
export function liveDependencies(data,task,proofs,current) {
  const seen=new Set();
  const visit=id=>{
    if (seen.has(id)) return true;
    seen.add(id);
    const dep=data.tasks.find(row=>row.id===id);
    if (!dep) return false;
    if (needsLive(dep)) {
      const cert=data.claims?.[id], now=Date.now();
      if (!cert?.accepted || !cert.eligible || cert.policy!==1 || cert.workspace!==data.binding
        || cert.candidate!==proofs.get(id) || cert.sources!==evidenceVersion(data,dep)
        || !(cert.at<=now && now<cert.expiresAt) || current?.(data,dep,cert)!==true) return false;
    }
    return (dep.dependsOn??[]).every(visit);
  };
  return (task.dependsOn??[]).every(visit);
}

// Only an exact, completed foreground operation can discharge an orphan lease.
// The result is a reference to native history. It never grants a new approval.
export function inspectOperation(ctx,root,lead,row,signal) {
  return stored(ctx,root,lead.id,(events,header)=>{
    const actor=digest(JSON.stringify([lead.id,header.createdAt]));
    if (!header.createdAt || header.createdAt!==lead.session.header.createdAt || actor!==row.actor) return missing('identity');
    const calls=events.filter(e=>e.type==='tool/call' && typeof e.data.callId==='string' && digest(e.data.callId)===row.call);
    if (calls.length!==1) return missing('call');
    const call=calls[0], d=call.data, args=JSON.parse(d.arguments);
    if (args.run_in_background || (row.turn!=null && d.turn!==row.turn)
      || row.operation!==digest(JSON.stringify([lead.id,d.name,d.callId,args]))) return missing('operation');
    const result=paired(events,call);
    if (!result) return missing('result');
    if (row.state==='spent') {
      const questions=events.filter(e=>e.type==='approval/asked' && e.data.callId===d.callId && e.seq>call.seq && e.seq<result.seq);
      if (!questions.length) return missing('approval');
      const decisions=events.filter(e=>e.type==='approval/decided' && e.data.id===questions.at(-1).data.id
        && e.seq>questions.at(-1).seq && e.seq<result.seq);
      if (decisions.length!==1 || decisions[0].data.outcome!=='allowed-once') return missing('approval');
    }
    return {valid:true,call:call.seq,result:result.seq};
  },signal);
}

// No public RPC can manufacture a live environment proof or a release authorization.
export function gate({local,review,test,blocked,liveRequired,live}) {
  const reasons=[];
  if (blocked) reasons.push('blocked');
  if (!local) reasons.push('local');
  if (!review?.valid) reasons.push('review');
  if (!test?.valid) reasons.push('test');
  if (review?.actor && review.actor===test?.actor) reasons.push('separation');
  if (liveRequired && !live?.valid) reasons.push('live');
  return {eligible:reasons.length===0,reasons,release:false};
}
