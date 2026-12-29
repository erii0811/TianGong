// Synthetic Cordis client for the isolated Desktop profile only. No DOM access.
import { callTiangongRpc } from '../src/dsh/rpc/carrier.mjs';
export const name='tg-desktop-observer';
export const inject=['slots','connection','remote','remote.pluginManager'];
const target='@erii0811/tiangong-dsh';
const entries=['tiangong','tiangong-open',target+':context','tiangong-context',
  'tiangong-turn-tail','tiangong-composer-memory','tiangong-session-memory'];

export function apply(ctx){
  ctx.effect(()=>{
    const scope=new AbortController();
    const {signal}=scope;
    let style,panel=false,mounts=0;
    let panelErrors=0;
    const offError=ctx.slots.onEntryError(()=>{panelErrors++;});
    const offPanel=ctx.on('tiangong-dsh/panel',mounted=>{panel=mounted;if(mounted)mounts++;});
    const themes=[];
    const off=ctx.on('tiangong-dsh/styles',state=>{
      style=state.mounts===0 && !state.connected ? 0 : state.mounts===1 && state.connected ? 1 : -1;
    });
    let timer;
    const sleep=()=>new Promise(done=>{timer=setTimeout(done,300);});
    const report=(step,count=0)=>callTiangongRpc(ctx.connection,'/desktop-fixture','record',{step,count,style,themes,panelErrors},signal);
    async function checkThemes(ctx){
      const original=ctx.theme.getTheme().preference;
      async function observePanel(open) {
        const key=open?'tiangong':null;
        ctx.layout.selectPanel(key);
        for(let n=0;n<15 && !signal.aborted;n++){
          await sleep();
          if(panel===open && ctx.layout.panelInfo.getSnapshot().activePanelId===key)return;
        }
        throw Error('panel-'+(open?1:0)+'-'+Number(panel)+'-'+Number(ctx.layout.panelInfo.getSnapshot().activePanelId===key));
      }
      try{
        if(panel)await observePanel(false);
        for(const scheme of ['light','dark']){
          const before=mounts;
          ctx.theme.setTheme(scheme);
          await observePanel(true);
          await sleep();
          const view=ctx.theme.getTheme();
          const fault=[!panel,mounts<=before,style!==1,view.preference!==scheme,view.active.colorScheme!==scheme].indexOf(true);
          if(fault!==-1)throw Error('theme-'+(20+fault+themes.length*5));
          themes.push(scheme);
          await observePanel(false);
        }
      } finally {ctx.theme.setTheme(original);}
    }
    async function sample() {
      let count=0;
      function visit(nodes) {
        for (const node of nodes) {
          if(node.type==='slot')for (const o of node.occupants) if(entries.includes(o.id) || entries.includes(o.key)) count++;
          visit(node.children);
        }
      }
      visit(ctx.slots.snapshot());
      let rpc=false;
      try {
        const result=await callTiangongRpc(ctx.connection,'/probe','probe.status',{},AbortSignal.timeout(1500));
        rpc=result?.ok===true;
      } catch (error) {
        if(![404,405].includes(error?.details?.httpStatus))return {count,rpc:null};
      }
      return {count,rpc};
    }
    async function run(ui){
      const mode=await report('client');
      if(!mode?.ok)return;
      let enabled=mode.value.enabled;
      for(let i=0;i<=mode.value.steps && !signal.aborted;i++){
        let stable=0,last=-1;
        for(let n=0;n<50 && !signal.aborted;n++){
          await sleep();
          if(signal.aborted)return;
          const {count,rpc}=await sample();
          stable=last===count && (enabled?count>=4 && rpc:count===0 && rpc===false)?stable+1:0;
          last=count;
          if(stable===3)break;
        }
        if(signal.aborted)return;
        if(stable!==3)return report('unstable',Math.max(0,last));
        themes.length=0;
        if(enabled)await checkThemes(ui);
        await report(enabled?'mounted':'disposed',last);
        if(i===mode.value.steps || signal.aborted)break;
        enabled=!enabled;
        const result=await ctx.remote.pluginManager.setBundleEnabled(target,enabled);
        if(!result.ok)return report('rejected');
        if(result.value.application!=='applied')return report('restart');
      }
      if(!signal.aborted)await report('done');
    }
    const detach=ctx.inject(['theme','layout'],ui=>{run(ui).catch(err=>{
      if(!signal.aborted)report('failed',/^panel-[01]-[01]-[01]$/.test(err.message)?10+parseInt(err.message.replace(/\D/g,''),2):/^theme-2\d$/.test(err.message)?Number(err.message.slice(-2)):9).catch(()=>{});
    });});
    return ()=>{scope.abort();clearTimeout(timer);detach();offError();offPanel();off();};
  });
}
