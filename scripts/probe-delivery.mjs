// Disposable, offline Host probe. Never shipped with the plugin.
import {existsSync, readFileSync, writeFileSync, realpathSync, watch} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
export const name='tg-round-two';
export const inject=['agents','tools','agentPresets','llm'];
const provider='tg-probe',model='offline';
const route={provider,model,reasoningEffort:'low'};
const cmd='git commit -m "offline fixture"';
export function apply(ctx) {
  const home=dirname(dirname(fileURLToPath(import.meta.url)));
  const root=join(home,'repo');
  const id=process.env.TG_PROBE_ID;
  assert.match(id,/^[a-f0-9-]{36}$/);
  assert.ok(home===process.env.USERPROFILE && home===process.env.HOME && join(home,'.dsh')===process.env.DSH_HOME
    && realpathSync(root)===root && readFileSync(join(home,'fixture-id'),'utf8')===id);
  let phase='',owner,callId,asked=0,reads=0;
  let fiber;
  const handles=[];
  const check=o=>assert.ok(o.provider===provider&&o.model===model);
  const adapter={
    providerInfo:id=>({id,name:id}),providerRetryPolicy:()=>undefined,imageRequestPricing:()=>undefined,
    async listModels(){return [{provider,id:model,name:model,inputModalities:['text']}];},
    async resolveModel(p,m){check({provider:p,model:m});return {...(await this.listModels())[0],context:{contextWindow:131072},
      reasoning:{efforts:[{id:'low',name:'low'}],defaultEffort:'low'}};},
    async prepareCall(p,m){return {model:await this.resolveModel(p,m),stream:options=>this.stream(options)};},
    async *stream(o){
      check(o);
      if (!['reject','permit','reuse','child'].includes(phase)) throw Error('unexpected model request');
      if (!callId) {
        const name=phase==='child'?'read':'pwsh';
        const args=JSON.stringify(name==='read'?{file_path:join(root,'src','example.js')}:{command:cmd,description:'隔离测试',workdir:root});
        callId='tg-'+randomUUID();
        yield {type:'block-start',index:0,blockType:'tool-call'};
        yield {type:'tool-call-delta',index:0,id:callId,name,argumentsDelta:args};
        yield {type:'block-end',index:0,block:{type:'tool-call',id:callId,name,arguments:args}};
        yield {type:'finish',reason:{kind:'tool-calls'}};
      } else {
        yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'text-delta',index:0,text:'end'};
        yield {type:'block-end',index:0,block:{type:'text',text:'end'}};
        yield {type:'finish',reason:{kind:'stop'}};
      }
    },
  };
  ctx.on('llm/stream',(o,next)=>{check(o);return next();});
  ctx.on('tools/result',(exec,result)=>{
    if(phase==='child'&&exec.name==='read'&&exec.callId===callId&&exec.agent!==owner
      && !result.isError && JSON.stringify(result).includes('n74=2')) reads++;
  });
  ctx.on('approval/request',(req,next)=>{
    if (!owner || req.agent!==owner || req.callId!==callId || req.toolName!=='pwsh'
      || !req.reason?.startsWith('天工紧急放行') || !['permit','reject'].includes(phase)) return next();
    asked++;
    return Promise.resolve(phase==='permit'?'allowed-once':'rejected');
  },{prepend:true});
  const setup=async child=>{await ctx.agentPresets.mount(child,'standard');};
  const create=async(sessionId,setupFn=setup,resume=false)=>{
    const opts={setup:setupFn,signal:AbortSignal.timeout(8000),agentOptions:route};
    const h=await (resume?ctx.agents.resume({...opts,resumeSessionId:sessionId}):
      ctx.agents.create({...opts,sessionId,meta:{cwd:root,agentPreset:'standard'}}));
    handles.push(h);return h;
  };
  const tool=async(agent,command)=>{
    const b=await ctx.tools.execute({agent,signal:AbortSignal.timeout(6000),calls:[{type:'toolCall',name:'pwsh',id:randomUUID(),
      arguments:JSON.stringify({command,description:'隔离测试',workdir:root})}]});
    return b.results[0].result;
  };
  async function run(action){
    phase=action;
    const store=ctx.get('sessionPersistence');
    if(action==='receipt'){
      const core=process.env.TG_PROBE_CORE;
      const {workspaceLedger}=await import(new URL('ledger.mjs',core));
      const {inspectOperation}=await import(new URL('claims.mjs',core));
      const row=workspaceLedger(process.env.DSH_HOME,root).read().exceptionAudit[0];
      return inspectOperation(ctx,root,owner,row);
    }
    if (/^(mount|dispose)\d+$/.test(action)) {
      const tools=['memory_save','memory_update','memory_forget','memory_get','memory_search',
        ...['list','configure','start','stop','logs'].map(x=>'dev_server_'+x)];
      if(!owner)owner=(await create('session-'+randomUUID())).agent;
      const count=()=>tools.filter(name=>ctx.tools.get(name,owner)).length;
      if(action.startsWith('mount')){
        assert.equal(count(),0);
        const mod=await import(process.env.TG_CYCLE_ENTRY);
        fiber=await ctx.plugin({name:mod.name,inject:mod.inject,apply:mod.apply},{defaultWorkspaceRoot:root});
        assert.equal(count(),tools.length);
      }else{
        await fiber.dispose();
        fiber=null;
        assert.equal(count(),0);
      }
      return {tools:count()};
    }
    if(action==='start'||action==='restart'){
      owner=(await create('session-'+id,setup,process.env.TG_PROBE_RESUME==='1')).agent;
      await ctx.get('agentTeams').setEnabled(owner,true,AbortSignal.timeout(4000));
      if(action==='restart')return {restored:owner.status==='idle'};
      const candidate='session-'+randomUUID();
      let published=false, commit=false;
      const restricted=async (c,a)=>{
        await setup(c);
        c.tools.restrict({allow:[]});
        return {commit(){commit=true;published=!!ctx.agents.get(a.id);}};
      };
      const h=await create(candidate,restricted);
      const masked=!ctx.tools.get('pwsh',h.agent);
      const denied=(await tool(h.agent,'Get-Location')).isError;
      await store.flush();
      const stat=await store.stat(candidate);
      const persisted=stat?.header?.cwd===root && stat.header.createdAt===h.agent.session.header.createdAt;
      const identity=h.agent.session.header.createdAt;
      await h.dispose();handles.pop();
      let duplicate=false;
      try{const copy=await create(candidate,restricted);await copy.dispose();handles.pop();}catch{duplicate=true;}
      const restored=await create(candidate,restricted,true);
      const same=restored.agent.session.header.createdAt===identity;
      await restored.dispose();handles.pop();
      return {persisted,commit,published,masked,denied,duplicate,same,approval:!!ctx.get('approval')?.request,
        idle:owner.status==='idle',jobs:!!ctx.get('jobs')?.list};
    }
    if(['reject','permit','reuse'].includes(action)){
      asked=0;callId=null;
      const before=(await owner.session.readEvents()).length;
      owner.followup({id:randomUUID(),role:'user',content:[{type:'text',text:'隔离提交'}],
        source:{kind:'tg-validation',form:'notice',summary:'隔离验证'}});
      await owner.whenIdle();
      await store.flush();
      const h=await store.open(owner.id,'read',{signal:AbortSignal.timeout(4000)});
      try{
        const {events}=await h.read(before,1024);
        const q=events.find(e=>e.type==='approval/asked' && e.data.callId===callId);
        const answers=events.filter(e=>e.type==='approval/decided' && q && e.data.id===q.data.id);
        const result=events.find(e=>e.type==='tool/result' && e.data.message?.source?.callId===callId);
        const body=JSON.stringify(result?.data?.message?.content??'');
        return {asked,logged:!!q,decisions:answers.length,decision:answers[0]?.data.outcome,success:result?.data.message.isError===false,
          denied:/审查|approval|denied|rejected|确认|放行|拒绝|conflict|阻止|confirmation-required/i.test(body)};
      }finally{await h.close();}
    }
    if(action==='child'){callId=null;return {ready:true};}
    if(action==='readback')return {reads};
    if(action==='baseline'){
      const r=await tool(owner,'Set-Content -Path baseline.txt -Value current');
      return {wrote:r.isError===false && existsSync(join(root,'baseline.txt')),
        conflict:/conflict/.test(JSON.stringify(r)),noTicket:/evidence-required/.test(JSON.stringify(r))};
    }
    if(action==='old'||action==='stale'){
      const r=await tool(owner,'Set-Content -Path old-write.txt -Value stale');
      return {denied:r.isError,unchanged:!existsSync(join(root,'old-write.txt'))};
    }
    throw Error('unknown action');
  }
  ctx.effect(()=>{
    const unregister=ctx.llm.registerAdapter([provider],adapter);
    const seen=new Set();
    let work=Promise.resolve();
    const watcher=watch(home,(_,file)=>{
      const action=/^(start|restart|reject|permit|reuse|baseline|old|stale|child|receipt|readback|mount\d+|dispose\d+)\.go$/.exec(file)?.[1];
      if(!action||seen.has(action))return;
      seen.add(action);
      work=work.then(async()=>{
        let reply;
        try{reply=await run(action);}catch(err){
          reply={error:err.name,line:err.stack.match(/index\.mjs:\d+:\d+/)?.[0]??'host'};
        }
        writeFileSync(join(home,action+'.reply'),JSON.stringify(reply),{flag:'wx'});
      });
    });
    return async()=>{watcher.close();await work;while(handles.length)await handles.pop().dispose();unregister();};
  });
}
