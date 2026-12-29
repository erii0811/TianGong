import { workspaceOf } from '../host/workspaces.mjs';
import { rootKey } from './maintenance-store.mjs';

function agents(ctx) {
  try { return typeof ctx.get==='function'?ctx.get('agents'):ctx.agents; }
  catch { return null; }
}

function snapshot(ctx) {
  try {
    const list=agents(ctx)?.list();
    if (!Array.isArray(list) || !list.length) return [];
    // 缺状态、缺收件箱、任何前台工作都视为忙。只让本地非派生会话提供维护范围。
    if (list.some(a=>a?.status!=='idle' || !Array.isArray(a.inbox?.nextStep)
      || !Array.isArray(a.inbox?.nextTurn) || a.inbox.nextStep.length || a.inbox.nextTurn.length)) return [];
    const roots=new Map();
    for (const agent of list) {
      const {session}=agent, header=session?.header;
      if (!header || !session.id || session.id!==agent.id || header.origin==='subagent'
        || header.delegationDepth || header.parentSessionId || header.isSeeded) continue;
      const root=workspaceOf(ctx,session);
      if (root) roots.set(root,{root,session,identity:rootKey(root)});
    }
    return [...roots.values()];
  } catch { return []; }
}

// 原生 schedule 会把任务投递到 Agent，此处只订阅状态并安排插件自己的可取消本地工作。
export function installIdleMaintenance(ctx,{store,maintenance,logger,skills,quietMs=15000,
  setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  const off=[];
  let closed=false,timer,current,task,epoch=0,foreground=0;
  const available=()=>!closed && typeof agents(ctx)?.list==='function' && off.length>0;
  const enabled=()=>{try{return maintenance.enabled()}catch{return false}};
  const stop=()=>{
    ++epoch;
    if (timer!=null) clearTimer(timer);
    timer=null;
    current?.abort();
  };
  function arm(ms=quietMs) {
    if (closed || foreground || timer!=null || !available()) return;
    const generation=epoch;
    timer=setTimer(()=>{
      timer=null;
      if (closed || generation!==epoch || !enabled()) return;
      if (task) { arm(); return; }
      const targets=snapshot(ctx);
      if (!targets.length) return;
      const controller=current=new AbortController();
      const idle=target=>!controller.signal.aborted && !closed && epoch===generation &&
        snapshot(ctx).some(a=>a.session===target.session && a.identity===target.identity);
      let wait=60*60000;
      task=(async()=>{
        for (const target of targets) {
          if (!idle(target)) break;
          try {
            await maintenance.run(target.root,controller.signal,()=>idle(target));
            if (idle(target) && enabled()) await skills?.reconcile({workspaceRoot:target.root,session:target.session,
              check:()=>idle(target) && enabled()},controller.signal);
          } catch {
            if (controller.signal.aborted) break;
            wait=60000;
            logger?.warn?.('[tiangong] Local memory maintenance deferred.');
          }
        }
      })().catch(()=>{}).finally(()=>{
        task=null;
        current=null;
        if (!closed && generation===epoch && enabled()) arm(wait);
      });
      return task;
    },ms);
    timer?.unref?.();
  }
  function change() {
    stop();
    if (skills && !enabled()) skills.suspend();
    if (!closed) arm();
  }
  function dispose() {
    closed=true;
    stop();
    while (off.length) { try { off.pop()(); } catch { /* 继续释放剩余监听器 */ } }
    return task;
  }
  function hold() {
    foreground++;
    stop();
    return ()=>{
      foreground--;
      if (!foreground) arm();
    };
  }
  maintenance.attach({available,change,hold});
  // connection 可早于 agents 注册。Agent 到达后的事件重新检查公开服务。
  if (typeof ctx.on!=='function' || (!ctx.get && !ctx.agents)) return dispose;
  try {
    for (const name of ['agent/status','agent/created','agent/disposed','agent/inbox/inserted',
      'agent/inbox/discarded','agent/inbox/claimed']) {
      const handler=name==='agent/disposed' && skills ? e=>{skills.suspend(e?.agent??e);change();}:change;
      const cleanup=ctx.on(name,handler);
      off.push(typeof cleanup==='function'?cleanup:()=>cleanup?.dispose?cleanup.dispose():ctx.off?.(name,handler));
    }
    if (skills?.refresh) {
      const listener=()=>{void skills.refresh();};
      const cleanup=ctx.on('skills/change',listener);
      off.push(typeof cleanup==='function'?cleanup:()=>cleanup?.dispose?cleanup.dispose():ctx.off?.('skills/change',listener));
    }
    const unsubscribe=store.onSettingsChange?.(change);
    if (typeof unsubscribe==='function') off.push(unsubscribe);
    arm();
  } catch { dispose(); }
  return dispose;
}
