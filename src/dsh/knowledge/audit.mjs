import { relative } from 'node:path';
import { lstatSync } from 'node:fs';
import { computeMemoryReviewDueMs } from '../../upstream/evolution-contract.mjs';
import { normalizeWorkspaceRoot } from '../../upstream/workspace-key.mjs';
import { digest } from '../memory/asset-ledger.mjs';
import { getMemorySettings } from '../memory/store-access.mjs';
import { externalVersion, knowledgeDecisions } from '../memory/maintenance-store.mjs';
import { inspectLegacySource, readLegacyMemories } from '../memory/legacy-source.mjs';
import { openProposalLedger } from '../memory/proposals.mjs';
import { library } from '../skills/versions.mjs';
import { activeProjectRecords } from './search.mjs';
import { facts, inspectFacts } from './facts.mjs';
import { limits, safePath } from './files.mjs';

function assets(root,home,store,rows,emit,budget,management,counts) {
  const memory=getMemorySettings(store);
  if (memory.enabled && !store.readOnly && !relative(root,normalizeWorkspaceRoot(root))) {
    const records=activeProjectRecords(root,home,store,budget);
    counts.memories=records.length;
    for (const item of records) {
      const path=item.key, hash=item.contentHash;
      const due=computeMemoryReviewDueMs(item.memoryType,item.updatedMs);
      if (due && due<=Date.now()) emit('stale-memory',{path},hash);
      rows.push({path,hash,facts:facts('',item.body??'')});
    }
    const pending=openProposalLedger(home,root).read().filter(p=>p.scope==='project' && p.status==='pending');
    counts.proposals=pending.length;
    for (const p of pending) emit('pending',{path:'review/'+digest(p.id).slice(0,10)},digest(p),false);
    // Mounted records stay out of model results. Only the local management surface can
    // inspect source identifiers, or ask to hide an exact version from future delivery.
    if (management && memory.mountLegacyTiangong===true) {
      const options={legacyPath:String(memory.legacyTiangongPath||''),workspaceRoot:root,budget};
      if (!inspectLegacySource(options).readable) { budget.partial=true; emit('unavailable',{},'',false); }
      else {
        const external=readLegacyMemories(options);
        counts.external=external.length;
        for (const item of external) {
          const id=externalVersion(item);
          const path=safePath(item.fileName)?item.key:item.source+'/'+id.slice(0,10);
          emit('external',{path},id);
        }
      }
    }
  }
  const st=lstatSync(root,{bigint:true});
  const workspace=digest([root,String(st.dev),String(st.ino),String(st.birthtimeNs)]);
  const state=library(home,workspace).read();
  counts.skills=state.versions.length;
  for (const item of state.versions) {
    const failures=state.metrics?.find(m=>m.id===item.id)?.failures;
    const path='skill/'+item.name+'@'+item.id.slice(0,10);
    if (failures>0) emit('skill-failure',{path},[item.id,failures],false);
    if (item.conflicts.length && !state.rejected.includes(item.id)) emit('skill-conflict',{path},item.id,false);
  }
}

// Central review is an overlay. It never edits project files, changes an approval or repairs a skill.
export function audit(options,scan,state=knowledgeDecisions(options.home,options.root).read(),management=false) {
  const {root,home,store,key}=options;
  const {git,rows}=scan.snapshot;
  const budget={left:limits.memoryBytes,entries:limits.memory,partial:false};
  const counts={}, issues=new Map(), sources=rows.slice();
  const stamps=new Map(rows.map(row=>[row.path,row.stamp]));
  const emit=(kind,fields,source,reviewable=true)=>{
    const external=kind==='external';
    const id=external ? source : digest([key,git.branch,kind,fields,source,stamps.get(fields.path),stamps.get(fields.peer)]);
    if (issues.size>=512) { budget.partial=true; return; }
    const done=state[external?'hidden':'reviewed'].includes(id);
    const action=external?(done?'restore':'hide'):(done?'undo':'review');
    issues.set(id,{kind,...fields,id,done,...(reviewable && {action})});
  };
  for (const row of rows) if (row.pending) emit('modified',{path:row.path},[row.hash,row.stamp],!!row.hash);
  try { assets(root,home,store,sources,emit,budget,management,counts); }
  catch { budget.partial=true; emit('unavailable',{},'',false); }
  inspectFacts(sources,emit,!scan.blocked);
  const all=[...issues.values()];
  const open=all.filter(item=>!item.done && item.kind!=='external');
  const partial=scan.budget.partial || budget.partial;
  const items=management?all:open.map(({id,action,done,...fields})=>fields);
  const summary={...scan.summary,...counts,findings:open.length,reviewed:all.filter(r=>r.done).length};
  for (const kind of ['document','source','test']) summary[kind]=rows.filter(row=>row.kind===kind).length;
  return {map:scan.map,summary,items,partial,blocked:scan.blocked || budget.partial,total:items.length};
}
