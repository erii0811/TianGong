// Disposable observer, bundled separately from both old and candidate packages.
import {callTiangongRpc} from '../../src/dsh/rpc/carrier.mjs';
export const name='p9-readback';
export const inject=['connection','slots'];
const ids=['tiangong','tiangong-open','@erii0811/tiangong-dsh:context','tiangong-context',
  'tiangong-turn-tail','tiangong-composer-memory','tiangong-session-memory'];
export function apply(ctx){
  ctx.effect(()=>{
    const controller=new AbortController();
    const call=(route,method,payload={})=>callTiangongRpc(ctx.connection,'/'+route,method,payload,
      AbortSignal.any([controller.signal,AbortSignal.timeout(3500)]));
    const report=(step,count=0)=>call('desktop-fixture','record',{step,count});
    async function run(){
      const {value:{steps,enabled}}=await report('client');
      const {version,add,records}=P9_STAGES[steps];
      let stable=0;
      for(let attempt=0;attempt<40 && !controller.signal.aborted;attempt++){
        await new Promise(r=>setTimeout(r,300));
        let count=0,actual;
        function visit(nodes){
          for(const n of nodes){
            if(n.type==='slot')for(const item of n.occupants)if(ids.includes(item.id)||ids.includes(item.key))count++;
            visit(n.children);
          }
        }
        visit(ctx.slots.snapshot());
        try{
          const result=await call('probe','probe.status');
          if(result.ok)actual=result.value.version;
        }catch(e){if([404,405].includes(e?.details?.httpStatus))actual=null;}
        stable=actual===version && count===(enabled?10:0)?stable+1:0;
        if(stable<4)continue;
        if(enabled){
          const item=i=>({scope:'global',memoryType:'lesson',title:'P9 fixture '+i,
            body:i===1?'Check the command before building.':'Read the test summary after building.'});
          async function check(n){
            const result=await call('memory','memory.list',{scope:'global',source:'native'});
            if(!result.ok || result.value.items.length!==n)throw Error('unexpected row count');
            for(let i=1;i<=n;i++){
              const {title,body}=item(i);
              if(result.value.items.filter(x=>x.title===title && x.body===body).length!==1)throw Error('unexpected row');
            }
          }
          await check(records-Number(add));
          if(add && !(await call('memory','memory.save',item(records))).ok)return report('rejected',steps);
          await check(records);
        }
        await report('done',count);
        return;
      }
      await report('unstable',steps);
    }
    void run().catch(()=>report('failed').catch(()=>{}));
    return ()=>controller.abort();
  });
}
