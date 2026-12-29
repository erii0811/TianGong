import { randomUUID } from 'node:crypto';
import { lstatSync, opendirSync } from 'node:fs';
import { setImmediate as yieldNow } from 'node:timers/promises';
import { computeMemoryReviewDueMs } from '../../upstream/evolution-contract.mjs';
import { normalizeWorkspaceRoot } from '../../upstream/workspace-key.mjs';
import { assetLedger, conflict, digest, invalid } from './asset-ledger.mjs';
import { evolutionFor } from './evolution.mjs';
import { explicitIntent, preferenceKey } from './intent.mjs';
import { controlLedger, DAY, deliveryModes, latest, MAX_ROWS, rootKey, scopeLedger, subject } from './maintenance-store.mjs';
import { readNativeRecord } from './markdown-repo.mjs';
import { resolveGlobalMemoryDir, resolveProjectMemoryDir } from './paths.mjs';
import { openProposalLedger } from './proposals.mjs';
import { createMetaReader, getMemorySettings } from './store-access.mjs';
import { normalizeTitleKey, redactTextForOutput } from './types.mjs';

const WEEK=7*DAY, MONTH=30*DAY;
export const limits = Object.freeze({files:128,bytes:1024*1024,ms:1500,changes:16});
const active = (items,scope)=>items.filter(i=>!i.readOnly && i.source===scope && i.scope===scope);
const generation = () => digest(randomUUID());

function evidence(home,root,scope,now) {
  const feedback=evolutionFor(home,root);
  return scope==='global'
    ? digest([feedback.sharedEvidence(now),globalOrigins(home).read()])
    : digest(feedback.summarize().groups.map(g=>g.proof).sort());
}

// 既有 P3 提案按工作区存放。只登记明确全局偏好的凭据摘要，不读取其他工作区的提案。
function globalOrigins(home) {
  return assetLedger(home,'maintenance','origins',()=>[],rows=>{
    if (!Array.isArray(rows) || rows.length>MAX_ROWS || rows.some(r=>!/^[0-9a-f]{64}$/.test(r.token)
      || !Number.isSafeInteger(r.decidedMs) || r.decidedMs<=0)) throw conflict();
  });
}
function originToken(item,identity,version,source) {
  return digest([item.key,item.title,item.body,identity,version,source]);
}
// 只查全局摘要，不遍历其他项目。调用者须先确认当前文件和显式全局偏好。
export function hasGlobalOrigin(home,item,identity) {
  const token=originToken(item,identity,item.contentHash,item.description);
  return globalOrigins(home).read().some(row=>row.token===token);
}
async function registerOrigins(home,root,verify) {
  const proofs=openProposalLedger(home,root).read().filter(r=>r.scope==='global' && r.status==='approved'
    && r.kind==='experience' && !r.transition && /^(用户偏好|用户纠正) · [a-f0-9]{64}$/.test(r.source)
    && explicitIntent('记住，'+r.body)?.scope==='global')
    .map(r=>({token:originToken(r,r.fileIdentity,r.appliedHash,r.source),decidedMs:r.decidedMs}));
  if (!proofs.length) return;
  const ledger=globalOrigins(home),old=ledger.read();
  if (old.length>=MAX_ROWS || proofs.every(p=>old.some(r=>p.token===r.token))) return;
  await ledger.transact((rows,commit)=>{
    for (const p of proofs) {
      if (rows.length<MAX_ROWS && !rows.some(r=>r.token===p.token)) rows.push(p);
    }
    verify();
    commit();
  });
}

function directoryVersion(dir) {
  const st=lstatSync(dir,{bigint:true,throwIfNoEntry:false});
  if (!st) return '';
  if (!st.isDirectory() || st.isSymbolicLink()) throw conflict();
  return [st.dev,st.ino,st.birthtimeNs,st.ctimeNs,st.mtimeNs].join(':');
}

function plan(entries,rows,proposals,now,job,maximum,origins) {
  const duplicate = new Map(), titles = new Map(), topics = new Map(), conflicts = new Set();
  const stats={duplicate:0,conflict:0,stale:0};
  function compare(map,key,e) {
    if (!key) return;
    const other=map.get(key);
    if (other && other.item.body!==e.item.body) {
      conflicts.add(other.ref);
      conflicts.add(e.ref);
    } else map.set(key,e);
  }
  for (const e of entries) {
    const {item,meta}=e;
    if (meta?.disabled) continue;
    const due=computeMemoryReviewDueMs(item.memoryType,item.updatedMs);
    if (due && due<=now) stats.stale++;
    compare(titles,normalizeTitleKey(item.title),e);
    compare(topics,preferenceKey(item.body).split('/')[0],e);
    const intent = explicitIntent('记住，'+item.body);
    // 自动来源要同时匹配复核原件、落盘身份、当前正文与版本。手工导入描述不足以授权。
    const origin=item.scope==='global' && origins.find(r=>
      r.token===originToken(item,e.identity,item.contentHash,item.description));
    const proof=origin ? {...origin,source:item.description} : proposals.find(p=>p.key===item.key && p.fileIdentity===e.identity && p.appliedHash===item.contentHash
      && p.scope===item.scope && p.body===item.body && p.title===item.title && p.status==='approved'
      && p.kind==='experience' && !p.transition && p.source===item.description && /^(用户偏好|用户纠正) · [a-f0-9]{64}$/.test(p.source));
    if (proof && intent && intent.scope===item.scope && intent.body===item.body && item.memoryType==='lesson'
      && item.title===(item.scope==='global'?'个人偏好':'项目约定')+' · '+intent.topic
      && !e.protected && !proposals.some(p=>p.key===item.key && (p.transition || p.status==='pending' || p.kind==='correction' && p.status==='approved'))
      && !rows.some(r=>r.ref===e.ref && r.version===e.version && r.undone)) {
      e.proof=proof;
    }
    e.prior=latest(rows,e);
    const same=digest([item.memoryType,item.body,item.howToApply,item.hosts]);
    if (!duplicate.has(same)) duplicate.set(same,[]);
    duplicate.get(same).push(e);
  }
  stats.conflict=conflicts.size;
  const changes=[];
  for (const group of duplicate.values()) {
    stats.duplicate+=group.length-1;
    // 保留手工项或稳定的第一份。冲突和不确定来源仅提示，不拼写新正文。
    group.sort((a,b)=>Number(!!a.proof)-Number(!!b.proof) || a.ref.localeCompare(b.ref));
    const keep=group[0];
    for (const e of group) {
      if (!e.proof || conflicts.has(e.ref) || changes.length>=maximum || rows.length+changes.length>=MAX_ROWS) continue;
      const {ref,version,proof,prior,item,meta}=e;
      const since=Math.max(item.updatedMs,proof.decidedMs,e.mtime,meta?.lastHitMs||0,meta?.updatedMs||0);
      if (!Number.isFinite(since) || since<=0 || since>now) continue;
      const record={id:generation(),job,ref,version,at:now,undone:0,source:digest(proof.source),
        previous:prior?.current ?? 'normal'};
      if (group.length>1) {
        if (e!==keep && !prior && !keep.prior && !conflicts.has(keep.ref)
          && !keep.item.description && !keep.item.why
          && !Object.values(keep.meta?.triggers ?? {}).some(v=>v.length)) {
          changes.push({...record,reason:'duplicate',current:'merged',peer:keep.ref,peerVersion:keep.version});
        }
      } else if (!prior && now-since>=MONTH) {
        changes.push({...record,reason:'unused',current:'demand'});
      } else if (prior?.current==='demand' && now-prior.at>=MONTH && now-since>=2*MONTH) {
        changes.push({...record,reason:'archive',current:'archived'});
      }
    }
  }
  return {changes,stats};
}

async function scan(dir,scope,readMeta,check,budget,pause) {
  const entries=[];
  const st=lstatSync(dir,{throwIfNoEntry:false});
  if (!st) return entries;
  if (!st.isDirectory() || st.isSymbolicLink()) throw conflict();
  const handle=opendirSync(dir);
  try {
    for (let entry;(entry=handle.readSync());) {
      check();
      if (--budget.files<0) throw conflict();
      if (budget.files%4===0) { await pause(); check(); }
      const item=readNativeRecord(dir,scope,entry.name,bytes=>{
        if ((budget.bytes-=bytes)<0) throw conflict();
      });
      if (!item) continue;
      const meta=readMeta(item);
      entries.push({...subject(item,meta),item,meta,mtime:Math.ceil(lstatSync(item.filePath).mtimeMs)});
    }
  } finally { handle.closeSync(); }
  return entries;
}

// 不持有跨 await 的文件锁。租约占位与结果分别原子提交，过期执行者不能再发布。
export function createMaintenance({dshHome:home,store,now=Date.now,pause=yieldNow,budget=limits}={}) {
  const control=controlLedger(home);
  let lifecycle;
  const permitted=()=>!store.readOnly && getMemorySettings(store).enabled!==false;
  const readControl=()=>control.read();
  const enabled=()=>permitted() && readControl().enabled;

  async function run(workspace,signal,idle) {
    await store.ready?.();
    if (!enabled() || signal.aborted || !idle()) return;
    const root=normalizeWorkspaceRoot(workspace,{collapseWorktree:true,requireExists:true});
    const identity=rootKey(root), before=readControl().generation;
    const remaining={...limits,...budget}, deadline=performance.now()+remaining.ms;
    function check() {
      if (signal.aborted || !idle() || performance.now()>=deadline || !permitted()) throw conflict();
    }
    function verify() {
      check();
      if (!enabled() || readControl().generation!==before || rootKey(root)!==identity
        || normalizeWorkspaceRoot(workspace,{collapseWorktree:true,requireExists:true})!==root) throw conflict();
    }
    for (const scope of ['project','global']) {
      verify();
      const ledger=scopeLedger(home,root,scope);
      const start=now(), prev=ledger.read(), old=prev.job;
      if (start<prev.lastRun || start<prev.reviewed || (old && start<old.until)) continue;
      const cadence=scope==='global'?WEEK:DAY;
      if (scope==='global') await registerOrigins(home,root,verify);
      const signalKey=evidence(home,root,scope,start);
      const refresh=!prev.reviewed || start-prev.reviewed>=WEEK || prev.signal!==signalKey;
      const due=!prev.lastRun || start-prev.lastRun>=cadence || (scope==='global' && refresh);
      if (!due && !refresh) continue;
      const dir=scope==='project'?resolveProjectMemoryDir(root):resolveGlobalMemoryDir({dshHome:home});
      if (!lstatSync(dir,{throwIfNoEntry:false}) && !prev.rows.length) continue;
      const resume=old && start-old.start<cadence;
      if (resume && old.attempt>=3) continue;
      const job={id:resume?old.id:digest([identity,scope,start,signalKey]),start:resume?old.start:start,
        lease:generation(),attempt:resume?old.attempt+1:1,until:start+60000};
      await ledger.transact((state,commit)=>{
        verify();
        if (digest(state)!==digest(prev)) throw conflict();
        state.job=job;
        commit();
      });
      try {
        await pause();
        verify();
        const readMeta=createMetaReader(store,root);
        const stamp=directoryVersion(dir);
        const entries=await scan(dir,scope,readMeta,check,remaining,pause);
        const proposals=openProposalLedger(home,root).read();
        const {changes,stats}=plan(entries,prev.rows,proposals,start,job.id,due?remaining.changes:0,
          scope==='global'?globalOrigins(home).read():[]);
        await pause();
        await ledger.transact((state,commit)=>{
          verify();
          if (state.job?.lease!==job.lease || now()<start || now()>=job.until || state.lastRun!==prev.lastRun
            || digest(state.rows)!==digest(prev.rows) || signalKey!==evidence(home,root,scope,now()) || stamp!==directoryVersion(dir)
            || digest(proposals)!==digest(openProposalLedger(home,root).read())) throw conflict();
          for (const entry of entries) {
            if (entry.version!==subject(entry.item,readMeta(entry.item))?.version) throw conflict();
          }
          if (due) state.lastRun=now();
          if (refresh) state.reviewed=now();
          state.signal=signalKey;
          state.stats=stats;
          state.rows.unshift(...changes);
          remaining.changes-=changes.length;
          state.job=null;
          verify();
          commit();
        });
      } catch (error) {
        // 取消、只读及超预算后禁止补写清理记录。未完成的租约按时过期。
        try {
          verify();
          await ledger.transact((state,commit)=>{
            verify();
            if (state.job?.lease===job.lease) {
              state.job.until=now()+60000*2**(job.attempt-1);
              commit();
            }
          });
        } catch { /* 等待原租约自然过期。 */ }
        throw error;
      }
    }
  }

  function overview(root,items) {
    if (!root) return;
    const controlState=readControl();
    const modes=deliveryModes(home,root,items,store);
    const stats={duplicate:0,conflict:0,stale:0,onDemand:0,archived:0};
    const adjustments=[], versions=[];
    const readMeta=createMetaReader(store,root);
    let lastRunMs=0;
    for (const scope of ['project','global']) {
      const state=scopeLedger(home,root,scope).read();
      versions.push(digest(state));
      lastRunMs=Math.max(lastRunMs,state.lastRun);
      for (const key of ['duplicate','conflict','stale']) stats[key]+=state.stats[key];
      const byRef=new Map(active(items,scope).map(i=>[digest(i.key),i]));
      for (const row of state.rows) {
        const item=byRef.get(row.ref);
        if (!item || row.undone) continue;
        const mode=modes.get(item.key);
        const canUndo=mode===row.current && row.version===subject(item,readMeta(item))?.version;
        if (canUndo && mode==='demand') stats.onDemand++;
        if (canUndo && mode==='archived') stats.archived++;
        adjustments.push({id:row.id,title:redactTextForOutput(item.title),scope,reason:row.reason,
          previous:row.previous,current:row.current,at:row.at,canUndo});
      }
    }
    const version=digest([rootKey(root),controlState,versions,adjustments]);
    return {enabled:controlState.enabled,available:!!lifecycle?.available(),version,lastRunMs,stats,
      adjustments:adjustments.sort((a,b)=>b.at-a.at)};
  }

  async function decide(payload,root,items,check) {
    const {action,confirmed,version,id}=payload;
    if (confirmed!==true || !['enable','disable','undo'].includes(action) || !root) throw invalid();
    check();
    const current=overview(root,items);
    if (version!==current.version || !permitted()) throw conflict();
    if (action!=='undo') {
      const next=action==='enable';
      if (current.enabled===next || (next && !current.available)) throw conflict();
      await control.transact((state,commit)=>{
        check();
        if (overview(root,items).version!==version) throw conflict();
        state.enabled=next;
        state.generation++;
        commit();
      });
      lifecycle?.change();
    } else {
      const selected=current.adjustments.find(row=>row.id===id && row.canUndo);
      if (!selected) throw conflict();
      await scopeLedger(home,root,selected.scope).transact((state,commit)=>{
        check();
        if (overview(root,items).version!==version) throw conflict();
        const row=state.rows.find(r=>r.id===id);
        if (!row || row.undone || row.at>now()) throw conflict();
        row.undone=now();
        commit();
      });
    }
    return {changed:true};
  }

  return {enabled,run,overview,decide,now,
    foreground:()=>lifecycle?.hold?.(),
    workspaceChanged:()=>lifecycle?.change(),
    attach(controller) { lifecycle=controller; }};
}
