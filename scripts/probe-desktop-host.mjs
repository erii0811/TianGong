// Bundled into a disposable test observer, never installed in the user profile.
import {appendFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {registerTiangongRpc} from '../src/dsh/rpc/carrier.mjs';
export const name='tg-desktop-fixture';
export const inject=['connection','llm','tools','agents','agentPresets','sessionProjections','skills'];
export function apply(ctx) {
  const root=realpathSync(process.env.TG_DESKTOP_BOX);
  if(realpathSync(process.env.DSH_HOME)!==join(root,'home'))throw Error('fixture required');
  const file=join(root,'observations.jsonl');
  const record=(step,count=0,proof={})=>appendFileSync(file,JSON.stringify({step,count,...proof})+'\n');
  ctx.effect(()=>{
    const provider='tg-desktop-test',model='offline';
    const unregister=ctx.llm.registerAdapter([provider],{
      providerInfo:id=>({id,name:id}),providerRetryPolicy:()=>undefined,imageRequestPricing:()=>undefined,
      async listModels(){return [{provider,id:model,name:model,inputModalities:['text']}];},
      async resolveModel(){return {...(await this.listModels())[0],context:{contextWindow:131072},
        reasoning:{efforts:[{id:'low',name:'low'}],defaultEffort:'low'}};},
      async prepareCall(){throw Error('offline');}
    });
    let owner;
    let drains=0,errors=0;
    const off=ctx.on('tiangong-dsh/drain',state=>{if(state.drained)drains++;else errors++;});
    const tools=['memory_save','memory_update','memory_forget','memory_get','memory_search',
      ...['list','configure','start','stop','logs'].map(x=>'dev_server_'+x)];
    const cleanup=registerTiangongRpc(ctx,'/desktop-fixture',async(method,payload)=>{
      if(method!=='record'||!['client','mounted','disposed','unstable','restart','failed','rejected','done'].includes(payload.step)
        || !Number.isSafeInteger(payload.count) || payload.count<0 || payload.count>100)throw Error('invalid observation');
      const proof={};
      if(['mounted','disposed'].includes(payload.step)){
        proof.panelErrors=payload.panelErrors===0?0:1;
        if(payload.step==='mounted'){
          if(JSON.stringify(payload.themes)!=='["light","dark"]')throw Error('theme witness missing');
          proof.themes=payload.themes;
        }
        proof.style=[-1,0,1].includes(payload.style)?payload.style:null;
        proof.drains=drains;
        proof.errors=errors;
        owner??=ctx.agents.create({sessionId:'session-'+randomUUID(),meta:{cwd:root,agentPreset:'standard'},
          setup:async child=>{await ctx.agentPresets.mount(child,'standard');},
          signal:AbortSignal.timeout(8000),agentOptions:{provider,model,reasoningEffort:'low'}});
        const {agent}=await owner;
        proof.tools=tools.filter(name=>ctx.tools.get(name,agent)).length;
        proof.knowledge=!!ctx.tools.get('project_knowledge',agent);
        const available=await agent.ctx.get('skills').list({cwd:root,scope:agent});
        proof.official=available.filter(item=>item.provider==='tiangong-official').map(item=>item.name).sort();
        const {meta,values}=ctx.sessionProjections.getProjections(agent.session,['tiangongUsage']);
        const entry=meta?.tiangongUsage;
        proof.projection=entry?.error?'error':entry?.registered!==false && Object.hasOwn(values,'tiangongUsage');
      }
      record(payload.step,payload.count,proof);
      return {enabled:process.env.TG_ENABLED==='yes',steps:Number(process.env.TG_STEPS)};
    });
    record('host');
    return async()=>{off();cleanup();try{await (await owner)?.dispose();}finally{unregister();record('shutdown');}};
  });
}
