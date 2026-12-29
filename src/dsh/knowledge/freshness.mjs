import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { readStable } from '../engineering/ledger.mjs';
import { assetLedger, conflict, digest } from '../memory/asset-ledger.mjs';
import { inventory, limits, safePath } from './files.mjs';
import { facts } from './facts.mjs';
import { gitState, revision } from './revision.mjs';

const hex=(value,length)=>typeof value==='string' && value.length===length && /^[a-f0-9]+$/.test(value);
const oid=value=>hex(value,40) || hex(value,64);
function validFacts(facts) {
  const key=v=>hex(v,32);
  const triple=(values,link)=>Array.isArray(values) && values.length<=97 && values.every(row=>
    Array.isArray(row) && row.length===3 && Number.isSafeInteger(row[0]) && row[0]>0 &&
    key(row[1]) && (key(row[2]) || (link && row[2]==='')));
  return facts && Array.isArray(facts.headings) && facts.headings.length<=97 && facts.headings.every(key) &&
    (!facts.body || key(facts.body)) && triple(facts.links,true) && triple(facts.rules,false);
}

function mapLedger(home,key) {
  return assetLedger(home,'knowledge',key,()=>({files:[],ready:false}),state=>{
    if (state?.ready!==true || typeof state.partial!=='boolean' || !Array.isArray(state.files) ||
        state.files.length>limits.files || !state.files.every(f=>['source','test','document'].includes(f.kind) && safePath(f.path)))
      throw conflict();
    // P2 records have no freshness field. They need a complete first pass.
    const s=state.freshness;
    if (s && (s.version!==1 || !hex(s.stamp,64) || (s.baseline!==undefined && !oid(s.baseline)) ||
        !Array.isArray(s.rows) || s.rows.length!==state.files.length ||
        !s.rows.every((row,i)=>row.path===state.files[i].path && typeof row.stamp==='string' &&
          (state.files[i].pointerOnly ? !row.hash : hex(row.hash,64)) &&
          (row.facts===undefined || validFacts(row.facts)) &&
          (row.blob===undefined || oid(row.blob)) && (row.lfBlob===undefined || oid(row.lfBlob))) ||
        !['git','local'].includes(s.git?.kind)))
      throw conflict();
  });
}

async function walk({root,verify,signal},checkGit) {
  const budget={left:limits.bytes,partial:false,stamps:new Map()};
  const files=await inventory(root,budget,verify);
  verify();
  const rev=checkGit ? await revision(root,signal) : {kind:'local'};
  verify();
  const stamp=digest([files,[...budget.stamps].sort(),rev.kind,rev.head,rev.branch,rev.index]);
  return {budget,files,rev,stamp};
}

function summarize(rev,bytes,file,row) {
  row.hash=createHash('sha256').update(bytes).digest('hex');
  if (rev.kind==='git') {
    const blob=data=>createHash(rev.head.length===40?'sha1':'sha256')
      .update('blob '+data.length+'\0').update(data).digest('hex');
    row.blob=blob(bytes);
    // Never assume a clean filter or core.autocrlf. Recognize a possible checkout
    // conversion separately, and keep the exact digest for version-bound review.
    if (bytes.includes('\r\n') && !bytes.includes(0))
      row.lfBlob=blob(Buffer.from(bytes.toString('latin1').replace(/\r\n/g,'\n'),'latin1'));
  }
  if (file.kind==='document') {
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if (text.includes('\0')) throw conflict();
    row.facts=facts(file.path,text);
  }
}

function delta(previous,rows,complete) {
  const changes=[];
  const old=new Map(previous?.rows.map(row=>[row.path,row]));
  const added=new Map(),removed=new Map();
  const count=(list,hash)=>list.filter(row=>row.hash===hash).length;
  for (const row of rows) {
    const prior=old.get(row.path);
    old.delete(row.path);
    if (!prior) { added.set(row.path,row); continue; }
    if ((row.hash??row.stamp)!==(prior.hash??prior.stamp)) {
      const eol=!!(row.blob && prior.blob && (row.lfBlob===prior.blob || prior.lfBlob===row.blob));
      if (!eol || prior.pending) row.pending=true;
      changes.push({kind:eol?'eol':'modified',path:row.path});
    } else if (prior.pending) row.pending=true;
  }
  if (complete) for (const row of old.values()) {
    if (row.hash && count(previous.rows,row.hash)===1 && count(rows,row.hash)===1) {
      const move=[...added.values()].find(item=>item.hash===row.hash);
      if (move) {
        changes.push({kind:'moved',path:move.path,from:row.path});
        if (row.pending) move.pending=true;
        added.delete(move.path);
        continue;
      }
    }
    removed.set(row.path,row);
  }
  for (const path of removed.keys()) changes.push({kind:'deleted',path});
  for (const path of added.keys()) changes.push({kind:'added',path});
  return changes;
}

export async function scan(options,action) {
  const {home,key,root,verify,store}=options;
  const ledger=mapLedger(home,key), record=ledger.read(), prior=record.freshness;
  const detail=['init','sync','audit'].includes(action);
  const {files,budget,rev,stamp}=await walk(options,detail || record.ready);
  const priorState=!record.ready?'absent':budget.partial || rev.kind==='unknown'?'partial':
    prior?.stamp!==stamp?'changed':record.partial?'partial':
    prior.git.kind==='git' && (!prior.git.head || prior.git.staged || prior.git.modified)?'dirty':
    prior.git.eol?'eol':'current';
  if (!detail) return {files,budget,map:priorState};
  const old=new Map(prior?.rows.map(row=>[row.path,row]));
  const rows=[];
  let reused=0,read=0,limited=0;
  for (const file of files) {
    if (rows.length%16===0) { await yieldTurn(); verify(); }
    const row={path:file.path,stamp:budget.stamps.get(file.path)};
    const cached=old.get(row.path);
    if (file.pointerOnly) limited++;
    else if (cached?.hash && cached.stamp===row.stamp && (rev.kind!=='git' || cached.blob?.length===rev.head.length)) {
      Object.assign(row,cached);
      reused++;
    } else {
      try {
        const bytes=readStable(root,join(root,file.path),Math.min(budget.left,limits.file));
        budget.left-=bytes.length;
        summarize(rev,bytes,file,row);
        read++;
      } catch { delete row.hash; delete row.blob; budget.partial=true; }
    }
    if (row.facts?.limited) limited++;
    rows.push(row);
  }
  const git=gitState(rev,rows);
  const changes=delta(prior,rows,!budget.partial);
  const branchChanged=!!prior && prior.git.branch!==git.branch;
  const headChanged=!!prior && prior.git.head!==git.head;
  const status=budget.partial || limited || git.kind==='unknown'?'partial':
    git.kind==='local'?'local':!git.head || git.modified || git.staged?'dirty':git.eol?'eol':'clean';
  const baseline=status==='clean'?git.head:prior?.baseline;
  const snapshot={version:1,stamp,git,rows,...(baseline && {baseline})};
  const next={files,ready:true,partial:status==='partial',freshness:snapshot};
  const blocked=budget.partial || git.kind==='unknown' || Buffer.byteLength(JSON.stringify(next))>1000000;
  budget.partial=next.partial || blocked;
  const summary={status:blocked?'partial':status,branchChanged,headChanged,read,reused,limited,
    ...(git.kind==='git' && {staged:git.staged,modified:git.modified,eol:git.eol,head:git.head.slice(0,12)}),
    ...(baseline && {lastClean:baseline.slice(0,12)}),pending:rows.filter(row=>row.pending).length};
  const recheck=async()=>{
    const live=await walk(options,true);
    if (live.stamp!==stamp || live.budget.partial || rev.kind==='unknown') throw conflict();
    verify();
  };
  let map=priorState;
  if (action==='init' || action==='sync') {
    if (store.readOnly) throw conflict();
    if (blocked || (next.partial && record.ready && !record.partial)) map='partial';
    else if (digest(record)===digest(next)) map='unchanged';
    else {
      await recheck();
      await ledger.transact((current,commit)=>{
        verify();
        if (store.readOnly || digest(current)!==digest(record)) throw conflict();
        Object.assign(current,next);
        commit();
        map=action==='init'?'initialized':'refreshed';
      });
    }
  }
  return {files,budget,map,summary,changes,snapshot,recheck,blocked};
}
