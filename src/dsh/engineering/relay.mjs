import { randomUUID } from 'node:crypto';
import { boundWorkspace, physicalRoot, workspaceOf } from '../host/workspaces.mjs';
import { digest, reject } from './ledger.mjs';
import { budget, dispatchIntent, entity, frozen, recover } from './orchestration.mjs';

const hash = input => digest(JSON.stringify(input));
const tag = id => digest(id).slice(0,16);
export const controlStamp = s => hash([s?.owner,s?.principal,s?.generation,s?.entity,s?.freezeId,frozen(s),s?.transfer?.state]);
export const hasPausedTask = s => s.records.some(r=>r.end==='paused' && s.records.find(x=>x.id===r.id)===r);
const retired = (s,id) => s?.retired?.includes(id) || s?.records?.some(r=>r.child===id);

// Capture at turn start. Recheck both roots at every asynchronous write boundary.
export function learningFence(ctx,ledgerFor,session,root) {
  const key=tag(session.id);
  const original=physicalRoot(session.header.cwd);
  const read=()=>{
    if (physicalRoot(session.header.cwd)!==original || workspaceOf(ctx,session)!==root) return null;
    const stamps=[];
    for (const path of new Set([root,original].filter(Boolean))) {
      const s=ledgerFor(path).read().coordination;
      const t=s?.transfer;
      if (retired(s,session.id) || (t && (tag(t.target)===key || (t.state==='committed' && t.from===key)))
        || (s?.owner===key && (frozen(s) || s.entity!==entity(path)
          || s.principal!==hash([session.id,session.header.createdAt??null])))) return null;
      stamps.push(controlStamp(s));
    }
    return hash(stamps);
  };
  const before=read();
  return ()=>!!before && before===read();
}
const routeOf = agent => {
  const { provider, model, reasoningEffort } = agent.model.current();
  return { provider, model, reasoningEffort };
};
const conflict = () => reject('conflict');
const service = (ctx, name) => ctx.get ? ctx.get(name) : ctx[name];
function bounded(value,signal) {
  if(signal.aborted) reject('cancelled');
  let cancel;
  const stop=new Promise((_,fail)=>{
    cancel=()=>fail(Object.assign(new Error('cancelled'),{code:'tiangong/cancelled'}));
    signal.addEventListener('abort',cancel,{once:true});
  });
  return Promise.race([value,stop]).finally(()=>signal.removeEventListener('abort',cancel));
}

// A relay never sends a model turn. The new root owns the scheduler only.
// Its own tools stay masked, even after commit. Children need separate leases.
export function createRelay(ctx, { ledgerFor, durable, check, principal, routeKey, roots, inventory }) {
  const get = name => service(ctx,name);
  const lifecycle = new AbortController();
  const owned = new Map();
  const active = new Map();
  const scopes = new WeakMap();
  const prepared = new WeakMap();
  const stamp = controlStamp;
  const endpoints = (a,lead) => new Set([workspaceOf(ctx,a.session),physicalRoot(a.session.header?.cwd),
    physicalRoot(lead.session?.header?.cwd),workspaceOf(ctx,lead.session)].filter(Boolean));
  function prepare(exec) {
    const a=exec.agent;
    if (!a?.session?.id || !ledgerFor) return;
    const lead=get('subagents')?.rootOf?.(a) ?? a;
    const rows=new Map();
    for (const root of endpoints(a,lead)) rows.set(root,stamp(ledgerFor(root).read().coordination));
    prepared.set(exec,rows);
  }
  const queries = new Map();
  const supported = () => Boolean(durable?.() && get('agents')?.create && get('agents')?.resume &&
    get('agents')?.get && get('agentPresets')?.mount && get('sessionPersistence')?.stat &&
    get('sessionPersistence')?.flush && get('tools')?.get && get('agentTeams')?.setEnabled && get('jobs')?.list);
  function describe(s) {
    const t=s.transfer;
    return { enabled: !t && s.phase==='paused' && supported() && budget(s).available>0,
      state: t?.state, target:t && tag(t.target), checkpoint:t?.checkpoint, expiresAt:t?.expiresAt, lookup:t?.lookup,
      disposition:t?.lookup ? 'uncertain' : t?.state,
      reconnect: t?.state==='committed' && !get('agents')?.get?.(t.target),
      reason: supported() ? undefined : 'host-unavailable' };
  }

  // Check the original session root as well as the current CWD. Keep the
  // admission record until the native operation returns, including on errors.
  async function execute(exec,next) {
    const a=exec.agent;
    if ((!a?.session?.id && (exec.session?.id || exec.sessionId))
      || (a?.session?.id && ((a.id && a.id!==a.session.id) || (exec.sessionId && exec.sessionId!==a.session.id)
        || (exec.session?.id && exec.session.id!==a.session.id)))) conflict();
    if (!a?.session?.id || !ledgerFor) return next();
    // Observer-only adapters have neither a session identity nor an agent registry.
    if (!a.session.header?.createdAt && !get('agents')?.get && !get('subagents')?.rootOf) return next();
    const lead=get('subagents')?.rootOf?.(a) ?? a;
    const keys=new Set([a.id,a.session.id,lead.id,lead.session?.id,a.session.header?.parentSessionId].filter(Boolean).map(tag));
    const locations=endpoints(a,lead);
    const ticket=prepared.get(exec);
    prepared.delete(exec);
    if (ticket && (locations.size!==ticket.size || [...locations].some(root=>!ticket.has(root)))) conflict();
    const held=[];
    try {
      for (const root of locations) {
        const ledger=ledgerFor(root);
        const gate = s => {
          if (!s) return false;
          if (retired(s,a.session.id)) conflict();
          const t=s.transfer;
          if (t && (keys.has(tag(t.target)) || (keys.has(t.from) && t.state==='committed'))) conflict();
          if (!keys.has(s.owner)) return false;
          if (!ticket && supported() && ctx.on) reject('evidence-required');
          if (ticket && ticket.get(root)!==stamp(s)) conflict();
          if (frozen(s) || principal(lead)!==s.principal || s.entity!==entity(root)) conflict();
          return true;
        };
        const snapshot=ledger.read().coordination;
        if (!gate(snapshot)) continue;
        check(exec.signal);
        const id=randomUUID();
        ledger.update(data=>{
          const s=data.coordination;
          if (!gate(s) || s.generation!==snapshot.generation) conflict();
          (s.rootLeases??=[]).push({id, generation:s.generation, actor:principal(a), at:Date.now(),
            operation:hash([a.id,exec.name,exec.callId,exec.arguments]),call:digest(String(exec.callId))});
        });
        held.push({ledger,id});
      }
      return await next();
    } finally {
      for (const {ledger,id} of held.reverse()) ledger.update(data=>{
        const leases=data.coordination?.rootLeases;
        const index=leases?.findIndex(x=>x.id===id);
        if (!(index>=0)) return false;
        leases.splice(index,1);
      });
    }
  }

  async function run(root,ledger,input,source,outer) {
    if (!supported()) reject('host-unavailable');
    if (input.confirmed!==true || input.enableTeam!==true || !input.workspaceId ||
      input.target!==undefined || input.ack!==undefined) conflict();
    const binding=entity(root,input.workspaceId);
    const agents=get('agents'), store=get('sessionPersistence'), team=get('agentTeams');
    const initial=ledger.read();
    const s=initial.coordination;
    if (!s || initial.binding!==binding) conflict();
    const request=dispatchIntent(input);
    const retry=input.action==='reconcileTransfer';
    const intent=hash([request?.intent,input.checkpoint,binding]);
    if (!retry && (!request || (s.transfer && (s.transfer.id!==request.id || s.transfer.intent!==intent)))) conflict();
    if (retry && (!s.transfer || input.epoch!==s.epoch || input.generation!==s.generation ||
      input.revision!==initial.revision || input.lead!==s.owner || input.checkpoint!==s.transfer.checkpoint)) conflict();
    if (s.transfer?.state==='committed' && !retry) return s.owner;
    const reconnect=s.transfer?.state==='committed';
    const id=s.transfer?.id ?? request.id;
    if (active.has(id)) conflict();
    const cancel=new AbortController();
    const signal=AbortSignal.any([outer,lifecycle.signal,cancel.signal,AbortSignal.timeout(60000)].filter(Boolean));
    const manifest=(state,data)=>hash([binding,state.checkpoint,state.principal,state.entity,state.owner,
      state.generation,data.revision,state.spent,state.tokenBudget,state.limit,state.mode,budget(state)]);
    function validate(data,t) {
      check(signal);
      if (get('workspaceRegistry') && boundWorkspace(ctx,input)!==root) conflict();
      const state=data.coordination;
      if (!state || data.binding!==binding || entity(root,input.workspaceId)!==binding || state.entity!==entity(root)) conflict();
      if (t && (t.id!==id || t.project!==binding || t.state==='cancelled')) conflict();
      if (reconnect) {
        if (t?.state!=='committed' || state.owner!==tag(t.target) || t.subject!==state.principal ||
          state.route!==t.route || state.generation<t.generation+1) conflict();
        return;
      }
      if (!source || source.lead.status!=='idle' || source.key!==state.owner || principal(source.lead)!==state.principal
        || agents.get(source.lead.id)!==source.lead || source.key!==input.lead || state.rootLeases?.length
        || !source.lead.session.header.createdAt || physicalRoot(source.lead.session.header.cwd)!==root
        || get('subagents').capacityOf(source.lead).running!==0 || hasPausedTask(state)
        || budget(state).available<=0 || data.exceptionAudit?.some(r=>r.effect==='uncertain')) conflict();
      if (t && (Date.now()<t.at || Date.now()>=t.expiresAt || state.phase!=='transferring'
        || t.manifest!==manifest(state,data) || t.epoch!==state.epoch || t.checkpoint!==input.checkpoint)) conflict();
      const facts=inventory(ctx,root,source,state);
      if (facts.unknownJobs || facts.jobs.length) conflict();
      recover({...state,phase:'paused'}, {...data,claims:{}},root,'restore',facts);
      return facts;
    }
    async function advance() {
      let t=s.transfer;
      if (!t) {
        const at=Date.now();
        t=ledger.update(data=>{
          const state=data.coordination;
          if (state.transfer || state.phase!=='paused' || input.epoch!==state.epoch || input.generation!==state.generation ||
            input.revision!==data.revision || input.checkpoint!==state.checkpoint?.id) conflict();
          const facts=validate(data);
          state.phase='transferring';
          state.transfer={id,intent,project:binding,state:'reserved',at,expiresAt:at+60000,
            generation:state.generation,from:state.owner,checkpoint:state.checkpoint.id,route:facts.route,
            model:routeOf(source.lead),
            target:'session-'+randomUUID(),manifest:manifest(state,data),epoch:++state.epoch};
          if (data.exception?.state==='armed') data.exception.state='expired';
        }).coordination.transfer;
      }
      const transition=(from,to,apply)=>{
        const saved=ledger.update(data=>{
          const state=data.coordination, current=state.transfer;
          if (current?.state!==from || current.target!==t.target || current.id!==id) conflict();
          const facts=validate(data,current);
          apply?.(current,state,data,facts);
          current.state=to;
          delete current.lookup;
          delete current.disposition;
          current.epoch=++state.epoch;
        });
        t=saved.coordination.transfer;
      };
      const checkCurrent=()=>{
        const data=ledger.read();
        const current=data.coordination.transfer;
        if (current?.target!==t.target || current.state!==t.state) conflict();
        validate(data,current);
      };
      checkCurrent();
      const create=t.state==='reserved';
      if (create) transition('reserved','issued');
      else if (!reconnect) {
        const last=queries.get(id);
        if (last && Date.now()-last<5000) reject('retry-limit');
        queries.set(id,Date.now());
      }
      const setup=async (child,agent)=>{
        await bounded(get('agentPresets').mount(child,'standard'),signal);
        child.tools.restrict({allow:[]});
        return {commit(){
          checkCurrent();
          if (agent.id!==t.target || agent.session.id!==t.target || agents.get(t.target)
            || get('tools').get('pwsh',agent) || get('tools').get('edit',agent)) conflict();
          if (create) ledger.update(data=>{
            const current=data.coordination.transfer;
            validate(data,current);
            if (current.state!=='issued' || current.target!==agent.id || !agent.session.header.createdAt) conflict();
            current.subject=principal(agent);
          });
          // This closure can only be obtained from this exact native scope.
          scopes.set(agent,record=>{
            if (agent.ctx!==child || agents.get(agent.id)!==agent || agent.status!=='idle'
              || record.id!==id || record.target!==agent.id || record.manifest!==t.manifest
              || !agent.session.header.createdAt || workspaceOf(ctx,agent.session)!==root
              || get('subagents').rootOf(agent)!==agent || get('tools').get('pwsh',agent)
              || get('tools').get('edit',agent) || routeKey(ctx,agent)!==record.route) conflict();
            return hash([record.id,record.manifest,record.checkpoint,record.generation,principal(agent)]);
          });
        }};
      };
      let agent=agents.get(t.target);
      if (!agent) {
        const options={signal,setup,agentOptions:t.model};
        if (!create) {
          const stat=await bounded(store.stat(t.target),signal);
          if (!stat || physicalRoot(stat.header?.cwd)!==root || !stat.header.createdAt ||
            (t.subject && t.subject!==principal({id:t.target,session:stat}))) conflict();
          checkCurrent();
        }
        const opening=Promise.resolve(create ? agents.create({...options,sessionId:t.target,meta:{cwd:root,agentPreset:'standard'}})
          : agents.resume({...options,resumeSessionId:t.target}));
        let handle;
        try { handle=await bounded(opening,signal); }
        catch(error) {
          void opening.then(async late=>{
            await late.dispose();
            if (!lifecycle.signal.aborted) recordRetired(ledger,t,late.agent);
          }).catch(()=>{});
          throw error;
        }
        agent=handle.agent;
        if (lifecycle.signal.aborted) { await handle.dispose(); conflict(); }
        owned.set(agent,handle);
      } else if (create) conflict();
      const attest=record=>{
        const ack=scopes.get(agent)?.(record);
        if (!ack || (record.subject && record.subject!==principal(agent)) || (record.ack && record.ack!==ack)) conflict();
        return ack;
      };
      checkCurrent();
      attest(t);
      if (!team.isEnabled(agent)) await bounded(team.setEnabled(agent,true,signal),signal);
      await bounded(store.flush(),signal);
      const stat=await bounded(store.stat(t.target),signal);
      if (!stat || physicalRoot(stat.header?.cwd)!==root || stat.header.createdAt!==agent.session.header.createdAt) conflict();
      const ready=record=>{
        if (!roots(ctx,root).some(x=>x.lead===agent && !x.running) || team.listTasks(agent).length && !reconnect) conflict();
        return attest(record);
      };
      checkCurrent();
      if (reconnect) { ready(t); return tag(t.target); }
      if (t.state==='issued') transition('issued','awaitingAck',current=>{
        ready(current);
        current.subject=principal(agent);
      });
      if (t.state==='awaitingAck') transition('awaitingAck','acknowledged',current=>{
        current.ack=ready(current);
      });
      transition('acknowledged','committed',(current,state,data,facts)=>{
        if (!current.ack || current.ack!==ready(current)) conflict();
        state.phase='paused';
        recover(state,data,root,'restore',facts);
        state.owner=tag(current.target);
        state.principal=current.subject;
        current.committedAt=Date.now();
      });
      return tag(t.target);
    }
    const work=Promise.resolve().then(advance);
    active.set(id,{work,cancel});
    try { return await work; }
    catch (error) {
      if (!lifecycle.signal.aborted && !reconnect) ledger.update(data=>{
        const current=data.coordination?.transfer;
        if (current?.id!==id || data.coordination.phase!=='transferring') return false;
        current.lookup='native-session-by-id';
        current.disposition='uncertain';
      });
      throw error;
    } finally { active.delete(id); }
  }
  async function retire(ledger,t) {
    if (!t?.needsDrain || t.state!=='cancelled') return;
    const pending=active.get(t.id);
    pending?.cancel.abort();
    await pending?.work.catch(()=>{});
    const agent=get('agents')?.get?.(t.target);
    const handle=owned.get(agent);
    if (!agent || !handle || !scopes.has(agent) || agent.status!=='idle' || principal(agent)!==t.subject) return;
    await bounded(handle.dispose(),AbortSignal.timeout(5000));
    owned.delete(agent);
    recordRetired(ledger,t,agent);
  }
  function recordRetired(ledger,t,agent) {
    if (!agent || agent.id!==t.target || !scopes.has(agent)) return;
    if (get('agents').get(t.target)) return;
    ledger.update(data=>{
      const current=data.coordination?.transfer;
      if (current?.state!=='cancelled' || current.id!==t.id || current.subject!==principal(agent)) return false;
      current.retiredAt=Date.now();
      delete current.needsDrain;
      delete current.lookup;
      delete current.disposition;
    });
  }
  return { describe, run, execute, prepare, retire, async dispose(){
    lifecycle.abort();
    await Promise.allSettled([...active.values()].map(x=>x.work));
    const errors=[];
    for (const handle of [...owned.values()].reverse()) {
      try { await bounded(handle.dispose(),AbortSignal.timeout(5000)); } catch(error) { errors.push(error); }
    }
    owned.clear();
    queries.clear();
    if (errors.length) throw new AggregateError(errors,'Relay cleanup incomplete');
  } };
}
