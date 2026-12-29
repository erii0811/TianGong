import { randomUUID } from 'node:crypto';
import { boundWorkspace } from '../host/workspaces.mjs';
import { conflict, digest, invalid } from '../memory/asset-ledger.mjs';
import { knowledgeDecisions, rootKey } from '../memory/maintenance-store.mjs';
import { limits } from './files.mjs';
import { checkRoot } from './tool.mjs';
import { scan } from './freshness.mjs';
import { audit } from './audit.mjs';

// Tickets live only in the Host. Neither the tool nor skill text receives a decision capability.
export function createKnowledgeReview(ctx,{store,dshHome:home}) {
  const tickets=new Map(),active=new Set();
  let disposed=false,epoch=0;
  function invalidate() { epoch++; tickets.clear(); }
  const off=store.onSettingsChange?.(invalidate);
  async function run(p,signal,write) {
    if (!p.workspaceId || !p.workspaceRoot || Object.keys(p).some(k=>
      !['workspaceId','workspaceRoot',...(write?['ticket','action','confirmed']:[])].includes(k))) throw invalid();
    const ticket=tickets.get(p.ticket);
    if (write) {
      if (!ticket || p.confirmed!==true || p.action!==ticket.action || p.workspaceId!==ticket.workspaceId) throw conflict();
      tickets.delete(p.ticket);
    }
    await store.ready();
    const root=checkRoot(boundWorkspace(ctx,p),home),key=rootKey(root);
    const version=epoch,deadline=performance.now()+limits.ms;
    function verify() {
      if (disposed || epoch!==version || signal?.aborted || performance.now()>deadline ||
        store.getSettingsSnapshot().officialSkills?.kbAudit!==true || boundWorkspace(ctx,p)!==root ||
        rootKey(root)!==key || (write && (store.readOnly || ticket.key!==key || ticket.version!==epoch ||
          ticket.until<performance.now()))) throw conflict();
    }
    verify();
    if (active.has(key) || active.size>=2) throw conflict();
    active.add(key);
    try {
      const options={root,key,home,store,verify,signal};
      const ledger=knowledgeDecisions(home,root);
      const snapshot=await scan(options,'audit');
      const binding=(state,item)=>digest([key,snapshot.snapshot.stamp,state.revision,item]);
      const state=ledger.read(),report=audit(options,snapshot,state,true);
      verify();
      if (!write) {
        const readOnly=!!store.readOnly || report.blocked;
        const items=report.items.map(item=>{
          const {id,action,...view}=item;
          if (!action || readOnly) return view;
          const token=randomUUID();
          tickets.set(token,{key,workspaceId:p.workspaceId,version,action,id,binding:binding(state,item),
            until:performance.now()+300000});
          while (tickets.size>2048) tickets.delete(tickets.keys().next().value);
          return {...view,action,ticket:token};
        });
        return {...report,items,readOnly};
      }
      if (report.blocked) throw conflict();
      await snapshot.recheck();
      return await ledger.transact((current,commit)=>{
        verify();
        const live=audit(options,snapshot,current,true);
        const row=live.items.find(item=>item.id===ticket.id);
        if (live.blocked || !row || row.action!==ticket.action || binding(current,row)!==ticket.binding) throw conflict();
        const list=current[row.kind==='external'?'hidden':'reviewed'];
        if (row.done) list.splice(list.indexOf(row.id),1);
        else list.push(row.id);
        current.revision++;
        verify();
        commit();
        return {applied:true};
      });
    } finally { active.delete(key); }
  }
  return {audit:(p,s)=>run(p,s,false),decide:(p,s)=>run(p,s,true),
    dispose(){disposed=true;invalidate();off?.();}};
}
