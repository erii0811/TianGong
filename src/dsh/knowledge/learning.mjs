import { relative } from 'node:path';
import { normalizeWorkspaceRoot } from '../../upstream/workspace-key.mjs';
import { conflict } from '../memory/asset-ledger.mjs';
import { controlLedger, scopeLedger } from '../memory/maintenance-store.mjs';
import { getMemorySettings } from '../memory/store-access.mjs';
import { evolutionFor } from '../memory/evolution.mjs';
import { openProposalLedger } from '../memory/proposals.mjs';
import { referenceHistory } from '../context/references.mjs';
import { limits } from './files.mjs';

export const settings=Object.freeze({evolve:'evolve','skill-craft':'skillCraft','repo-watch':'repoWatch'});

function evolution(root,home) {
  // Do not turn a linked checkout into permission to inspect its parent project.
  if (relative(root,normalizeWorkspaceRoot(root))) throw conflict();
  const ledger=evolutionFor(home,root), data=ledger.summarize();
  const {opportunities,recurrences,unknown,delivered,accepted,improved,judged}=data.stats;
  const proposals=openProposalLedger(home,root).read().filter(p=>p.scope==='project' && p.status==='pending');
  const maintenance=scopeLedger(home,root,'project').read();
  const items=proposals.map(p=>{
    let stale=false;
    if (p.evidence) try {
      const actual=p.source.startsWith('复测记录 · ')
        ? ledger.recoveryProof(p.fingerprint,p.source.slice('复测记录 · '.length))
        : ledger.proof(p.fingerprint,'project');
      stale=p.evidence!==actual.evidence;
    } catch { stale=true; }
    return {kind:p.kind,stage:stale?'stale':p.transition?'interrupted':'pending'};
  });
  return {summary:{opportunities,recurrences,unknown,delivered,accepted,improved,judged,
    pending:items.length,maintenance:controlLedger(home).read().enabled,reviewedAt:maintenance.reviewed,
    lastRun:maintenance.lastRun},items};
}

export async function learningReport({action,limit},{root,home,signal,verify,store},session,skills) {
  function check() {
    verify();
    if (store.readOnly || (action!=='repo-watch' && getMemorySettings(store).enabled!==true)) throw conflict();
    return true;
  }
  check();
  let data;
  if (action==='evolve') data=evolution(root,home);
  if (action==='skill-craft') data=await skills.inspect({workspaceRoot:root,session,check},signal);
  if (action==='repo-watch') data={summary:{network:false,baselineAdvanced:false},items:referenceHistory(root,home)};
  check();
  const total=data.items.length;
  const result={level:1,map:'not-applicable',counts:{records:total},summary:data.summary,
    total,items:data.items.slice(0,limit),partial:total>limit};
  if (Buffer.byteLength(JSON.stringify(result))>limits.output) throw conflict();
  return result;
}
