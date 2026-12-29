import { randomUUID } from 'node:crypto';
import { conflict, digest, invalid } from '../memory/asset-ledger.mjs';
import { library, namespace, prepare, version } from './versions.mjs';
import { verifyTransfer } from './replay.mjs';
import { candidate, catalog, choose, discoveries, familyOf, grant, metric, nameFor,
  observeStep, permitted, shared, track, unpack } from './recipes.mjs';

const bindingOf=(state,name)=>state.bindings.find(row=>row.name===name);
const keyOf=(info,name)=>info.workspace+':'+name;
const stamp=(state,grants,target)=>digest([state,grants,target]);

export function createTrials({dshHome,now,enabled,active,release,verify,selected,decide,approvalKey}) {
  const grants=catalog(dshHome), deliveries=new WeakMap();
  function validGrant(g) {
    try {
      const owner=library(dshHome,g.owner).read();
      const source=version(owner,g.version);
      const binding=bindingOf(owner,source.name);
      return !source.recipe.grant && source.recipe.family===g.family && source.recipe.level===g.level
        && (binding?.id===source.id || binding?.rollbackId===source.id) && binding.enabled
        && metric(owner,source.id)?.hits.length>0 && permitted(owner,source,{rows:[]},now());
    } catch { return false; }
  }
  async function withdraw(workspace,id) {
    const matches=g=>g.owner===workspace && (!id || g.version===id);
    const ids=new Set(grants.read().rows.filter(matches).map(g=>g.id));
    if (!ids.size) return;
    for (const [key,h] of active) if (ids.has(h.grant)) release(key);
    await grants.transact((book,save)=>{
      book.rows=book.rows.filter(g=>!ids.has(g.id));
      book.generation=randomUUID();
      save();
    });
  }
  function allowed(state,item) {
    try {
      const rows=item.recipe?.grant ? grants.read().rows.filter(g=>g.id===item.recipe.grant && validGrant(g)) : [];
      return enabled() && permitted(state,item,{rows},now());
    }
    catch { return false; }
  }
  function automation(state,info,target) {
    const list=grants.read();
    return {enabled:state.automatic!==false,version:stamp(state,list,target),
      observed:discoveries(state,now()).reduce((n,g)=>n+g.proof.length,0),
      shared:list.rows.filter(g=>g.owner===info.workspace || validGrant(g)).map(g=>shared(g,info.workspace))};
  }
  // Read-only projection. Re-run the holdout without granting tools or attaching a skill.
  function inspect(state,info,session) {
    const items=[], groups=discoveries(state,now());
    const automatic=enabled() && state.automatic!==false;
    for (const group of groups) {
      if (state.versions.some(v=>v.name===nameFor(group.family))) continue;
      const eligible=group.proof.length>=2;
      const item=eligible && candidate(state,{...group,proof:group.proof.slice(0,2)});
      items.push({kind:'discovery',family:group.family,independent:group.proof.length,
        stage:!automatic?'disabled':!eligible?'collecting':allowed(state,item)?'awaiting-idle':'blocked',
        ...(item && {replay:item.evaluation.assisted,control:item.evaluation.baseline,
          holdout:verifyTransfer(group.family,q=>choose(item,q))})});
    }
    for (const item of state.versions) {
      if (!item.recipe) continue;
      const binding=bindingOf(state,item.name),handle=active.get(keyOf(info,item.name));
      const mounted=handle?.agent.session===session && handle.entry.metadata.version===item.id;
      const {stage,successes,failures}=status(state,item,binding?.id===item.id,mounted,false);
      const family=item.recipe.family;
      items.push({kind:'recipe',family,version:item.id.slice(0,12),stage,successes,failures,
        independent:item.recipe.proof.length,holdout:verifyTransfer(family,q=>choose(item,q)),
        rollback:!!(binding?.id===item.id && binding.rollbackId)});
    }
    return {summary:{automatic,observed:groups.reduce((n,g)=>n+g.proof.length,0)},items};
  }
  function status(state,item,current,mounted,selected=true) {
    const stats=metric(state,item.id), binding=bindingOf(state,item.name);
    const successes=stats?.hits.length??0, failures=stats?.failures??0;
    const {positive,negative,baseline,assisted}=item.evaluation;
    const stage=failures?'failed':!current || !binding.enabled || state.automatic===false?'disabled'
      :!mounted || !allowed(state,item)?'blocked':successes?'stable':'trial';
    return {stage,successes,failures,positive,negative,baseline,assisted,observations:item.recipe.proof.length,
      promotable:selected && stage==='stable' && !item.recipe.grant && !grants.read().rows.some(g=>g.version===item.id)};
  }
  function stop(state,info,binding) {
    release(keyOf(info,binding.name));
    Object.assign(binding,{enabled:false,operation:randomUUID()});
  }
  function fail(state,info,binding) {
    stop(state,info,binding);
    track(state,binding.id).failures++;
    const prior=version(state,binding.rollbackId);
    // 只将原已验证、稳定的候选重新列入待挂载队列。空闲时还要再次校验。
    if (prior?.recipe && metric(state,prior.id)?.hits.length && allowed(state,prior)) {
      Object.assign(binding,{id:prior.id,enabled:true,rollbackId:''});
    }
  }
  async function activate(tx,item,target) {
    const {state,info,commit,unchanged,signal,check}=tx;
    const guard=entry=>{
      check();
      if (!entry?.recipe || !allowed(state,entry) || target.agent.status!=='idle'
        || selected(info.root,{agentId:target.agent.id})?.agent!==target.agent) throw conflict();
    };
    guard(item);
    const key=keyOf(info,item.name);
    const previous=active.get(key);
    if (previous && previous.agent!==target.agent) {
      if (selected(info.root,{agentId:previous.agent.id})?.agent===previous.agent) throw conflict();
      release(key);
    }
    if (!active.has(key) && await target.skills.get(namespace+item.name,{cwd:info.root,scope:target.agent,signal})) throw conflict();
    guard(item);
    return decide(state,commit,unchanged,info,{workspaceRoot:info.root,agentId:target.agent.id,
      id:item.id,action:'publish',confirmed:true},signal,guard);
  }
  async function create(tx,recipe,target) {
    const {state,commit,check}=tx;
    const item=candidate(state,recipe);
    if (!allowed(state,item)) throw conflict();
    check();
    state.versions.unshift(item);
    track(state,item.id);
    // 将临时候选标记和本次版本一同持久化，确认生效时由 decide 原子清除。
    state.pendingTrial=item.id;
    commit();
    return activate(tx,item,target);
  }
  async function reconcile(tx) {
    const {state,info,payload,commit,check}=tx;
    const target=selected(info.root,{agentId:payload.session.id});
    if (!target || target.agent.session!==payload.session || target.agent.status!=='idle') throw conflict();
    if (state.intent) {
      if (!version(state,state.intent.id)?.recipe) return;
      // 中断的切换不视为成功。旧绑定保持原样，新候选只可在后续重新验证。
      release(keyOf(info,state.intent.name));
      check();
      state.intent=null;
      commit();
    }
    if (state.pendingTrial) {
      const id=state.pendingTrial, pending=version(state,id);
      if (!pending?.recipe || state.bindings.some(b=>b.id===id || b.rollbackId===id)) throw conflict();
      check();
      state.versions=state.versions.filter(v=>v.id!==id);
      state.metrics=state.metrics.filter(m=>m.id!==id);
      state.rejected=state.rejected.filter(v=>v!==id);
      delete state.pendingTrial;
      commit();
    }
    if (state.automatic===false || !enabled()) return;
    const groups=discoveries(state,now()).filter(g=>g.proof.length>=2);
    for (const binding of [...state.bindings]) {
      const current=version(state,binding.id);
      if (!current.recipe || !binding.enabled) continue;
      check();
      if (!allowed(state,current)) {
        fail(state,info,binding);
        commit();
        await withdraw(info.workspace,current.id);
        if (!binding.enabled) continue;
      }
      const valid=version(state,binding.id);
      try { await activate(tx,valid,target); }
      catch (error) {
        const key=keyOf(info,valid.name);
        if (active.get(key)?.agent===target.agent) release(key);
        throw error;
      }
      const group=groups.find(g=>g.flow===valid.recipe.flow);
      if (!group || valid.recipe.grant || valid.recipe.level!==1 || metric(state,valid.id)?.hits.length<2
        || state.versions.some(v=>v.name===valid.name && v.id!==valid.id)) continue;
      const improved={...group,level:2,proof:group.proof.slice(0,2)};
      const test=candidate(state,improved);
      if (test.evaluation.assisted>valid.evaluation.assisted) return create(tx,improved,target);
    }
    for (const group of groups) {
      const name=nameFor(group.family);
      if (state.versions.some(v=>v.name===name)
        || await target.skills.get(namespace+name,{cwd:info.root,scope:target.agent,signal:tx.signal})) continue;
      return create(tx,{...group,proof:group.proof.slice(0,2)},target);
    }
  }
  async function observe({state,info,payload:p,commit,check}) {
    const session=p.session;
    if (!enabled() || state.automatic===false || selected(info.root,{agentId:session.id})?.agent.session!==session) return;
    check();
    if (!observeStep(state,p,now())) return;
    const hit=deliveries.get(session);
    const binding=bindingOf(state,nameFor(familyOf(p.command)));
    const item=version(state,binding?.id);
    if (item?.recipe && binding.enabled && hit?.id===item.id && hit.message===p.messageId
      && hit.text===p.textDigest && hit.operation===binding.operation
      && (item.recipe.grant || item.recipe.flow===digest(p.command))) {
      deliveries.delete(session);
      if (!state.samples[0].success || !allowed(state,item)) fail(state,info,binding);
      else if (!item.recipe.proof.some(sample=>sample.task===p.taskRef)) {
        const stats=track(state,item.id);
        const tasks=stats.tasks??=[];
        if (!stats.hits.includes(p.runRef) && !tasks.includes(p.taskRef) && stats.hits.length<32) {
          stats.hits.push(p.runRef);
          tasks.push(p.taskRef);
        }
      }
    }
    check();
    commit();
    if (item?.recipe && metric(state,item.id)?.failures) await withdraw(info.workspace,item.id);
  }
  async function hint({state,info,payload:p,signal,check}) {
    deliveries.delete(p.session);
    for (const b of state.bindings) {
      const item=version(state,b.id), key=keyOf(info,b.name), handle=active.get(key);
      if (!item.recipe || !handle || handle.agent.session!==p.session) continue;
      try {
        if (!b.enabled || handle.entry.metadata.version!==item.id || !allowed(state,item)) throw conflict();
        const text=choose(item,p.query);
        if (!text) continue;
        await verify(handle,signal);
        check();
        if (!allowed(state,item) || active.get(key)!==handle ||
          selected(info.root,{agentId:p.session.id})?.agent!==handle.agent) throw conflict();
        if (p.accept && !p.accept(b.id)) return '';
        deliveries.set(p.session,{id:b.id,operation:b.operation,message:p.messageId,text:digest(p.query)});
        return '项目技能 · '+text;
      } catch { release(key); }
    }
    return '';
  }
  async function manage(tx) {
    const {state,info,payload:p,commit,check,signal}=tx;
    const {action,id}=p;
    const target=selected(info.root,p);
    const key=approvalKey(state,target?.agent,info.workspace);
    const list=grants.read();
    if (!p.workspaceId || p.agentId!==undefined || !p.workspaceRoot || p.confirmed!==true ||
      p.selectedKey!==key || p.version!==stamp(state,list,key) || state.intent) throw conflict();
    check();
    if (action==='enable' || action==='disable') {
      if ((state.automatic!==false)===(action==='enable')) throw conflict();
      state.automatic=action==='enable';
      state.generation=randomUUID();
      if (!state.automatic) for (const row of state.bindings) {
        if (version(state,row.id)?.recipe) release(keyOf(info,row.name));
      }
    } else if (action==='import') {
      const input=unpack(p.text);
      const item=prepare(state,input);
      if (!item.licensed || state.versions.some(v=>v.manifest===item.manifest || v.recipe && v.name===item.name)) throw conflict();
      state.versions.unshift(item);
    } else if (action==='adopt') {
      if (state.pendingTrial) throw conflict();
      const g=list.rows.find(row=>row.id===id);
      if (!target || target.agent.status!=='idle' || !g || g.owner===info.workspace
        || !validGrant(g) || state.versions.some(v=>v.name===nameFor(g.family)
          && (!v.recipe?.grant || list.rows.some(saved=>saved.id===v.recipe.grant)))) throw conflict();
      return create(tx,{family:g.family,level:g.level,proof:[],grant:g.id},target);
    } else if (action==='promote' || action==='revoke') {
      const item=version(state,id);
      if (action==='promote') {
        const handle=item && active.get(keyOf(info,item.name));
        if (!target || target.agent.status!=='idle' || !item?.recipe || !handle || handle.agent!==target.agent
          || handle.entry.metadata.version!==id || !status(state,item,bindingOf(state,item.name)?.id===id,true).promotable) throw conflict();
        await verify(handle,signal);
      }
      return grants.transact((book,save)=>{
        check();
        if (stamp(state,book,key)!==p.version) throw conflict();
        if (action==='promote') {
          if (!allowed(state,item) || selected(info.root,p)?.agent!==target.agent || target.agent.status!=='idle'
            || active.get(keyOf(info,item.name))?.entry.metadata.version!==id) throw conflict();
          book.rows.push(grant(info.workspace,item,now()));
        } else {
          const entry=book.rows.find(g=>g.id===id && g.owner===info.workspace);
          if (!entry) throw conflict();
          book.rows=book.rows.filter(g=>g!==entry);
        }
        book.generation=randomUUID();
        save();
        if (action==='revoke') for (const [key,h] of active) if (h.grant===id) release(key);
        return {changed:true};
      });
    } else if (action==='degrade') {
      const item=version(state,id), b=item && bindingOf(state,item.name);
      if (!item?.recipe || b?.id!==id || !b.enabled) throw conflict();
      fail(state,info,b);
      commit();
      await withdraw(info.workspace,id);
      if (b.enabled && target?.agent.status==='idle') await activate(tx,version(state,b.id),target);
      return {changed:true};
    } else throw invalid();
    check();
    commit();
    if (action==='disable') await withdraw(info.workspace);
    return {changed:true};
  }
  return {withdraw,status,automation,allowed,observe,hint,reconcile,manage,inspect};
}
