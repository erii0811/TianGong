/** B06 supplement. A real staged candidate, a durable Team fixture and a separate
 * observer process. Interrupt the activation between task creation and assignment. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';
import {setImmediate as tick} from 'node:timers/promises';
import {createEngineeringService} from '../src/dsh/engineering/service.mjs';
import {workspaceLedger} from '../src/dsh/engineering/ledger.mjs';
import {fingerprint} from './check-acceptance.mjs';

const load=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data));
const scope={workspaceId:'sample'};
async function host(mode) {
  assert.match(basename(process.cwd()),/^tg-active-[\w-]{6}$/);
  const root=join(process.cwd(),'repo'),home=join(process.cwd(),'profile');
  const read=()=>workspaceLedger(home,root).read().coordination;
  const lead={id:'lead',session:{id:'lead',header:{cwd:root,createdAt:1}},model:{current:()=>({provider:'test',model:'offline'})}};
  const record=k=>fs.appendFileSync('trace',k+'\n');
  const ctx={
    on:()=>()=>{},tools:{guard:()=>()=>{}},jobs:{list:()=>[]},workingDirectory:{get:()=>root},
    agents:{list:()=>[lead],get:id=>id===lead.id?lead:null},
    workspaceRegistry:{get:id=>id===scope.workspaceId?{id,path:root}:null},
    llm:{resolveModelInfo:async(provider,id)=>({provider,id,context:{contextWindow:16384}})},
    agentTeams:{
      isEnabled:()=>true,listTasks:()=>fs.existsSync('task')?[load('task')]:[],
      async createTask(parent,input) {
        record('create');
        const task={...input,id:'local',status:'pending',revision:1};
        write('task',task);
        return task;
      },
      async updateTask(parent,input) {
        record('assign');
        const task={...load('task'),ownerId:input.owner,status:'in_progress',revision:input.expectedRevision+1};
        write('task',task);
        return task;
      }
    },
    subagents:{
      rootOf:()=>lead,capacityOf:()=>({running:0,limit:1}),resolveMaxDepth:()=>1,
      getProvider:()=>({continuable:true,inheritsParentContext:false}),
      async startActivation({childId,parent}) {
        const entry=read().records[0];
        assert.ok(entry.started && entry.child===childId && parent===lead && !entry.assigned);
        record('reached');
        if (mode==='before') process.kill(process.pid,'SIGKILL');
        record('start');
        write('child',{id:childId});
        if (mode==='after') process.kill(process.pid,'SIGKILL');
        if (mode==='lost') throw Error('host response lost');
        if (mode==='race') {
          const state=read(),request=load('request');
          // A second Host seals the ledger before the first Host sees the activation result.
          const rival=createEngineeringService(ctx,{dshHome:home,defaultWorkspaceRoot:root});
          try {await rival.coordinate({...scope,action:'finish',confirmed:true,epoch:state.epoch,
            revision:request.revision,lead:request.lead,requestId:'stop-during-start'});}
          finally {await rival.dispose();}
          record('drain');
        }
        return {childId,result:Promise.resolve({stopReason:'completed',output:[]}),dispose(){record('dispose')}};
      },
    },
  };
  const service=createEngineeringService(ctx,{dshHome:home,defaultWorkspaceRoot:root});
  try {
    let dispatch;
    if (mode==='retry') dispatch=load('request');
    else {
      const plan=await service.prepare({...scope,revision:0,confirmed:true,command:'node --test sample.test.mjs'});
      assert.equal(plan.tasks.length,1);
      const taskId=plan.tasks[0].id;
      assert.match(taskId,/^git-[a-f0-9]{24}$/);
      const p=await service.coordinate({...scope,taskId,role:'review'});
      dispatch={...scope,taskId,role:'review',model:p.routes[0],lead:p.lead,epoch:p.epoch,revision:p.revision,
        binding:p.selection.items[0].binding,confirmed:true,requestId:'only-once',action:'dispatch'};
      write('request',dispatch);
    }
    await service.coordinate(dispatch);
    await tick();
    if (mode==='retry') {
      const view=await service.coordinate({...scope,action:'preview'});
      const {phase,budget,frozen}=view.orchestration;
      const {disposition,lookup}=view.records[0];
      write('readback',{phase,frozen,committed:budget.committed,available:budget.available,disposition,lookup});
    }
  } finally {await service.dispose();}
}

function inspect(mode) {
  const dir=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'tg-active-')));
  const root=join(dir,'repo'),home=join(dir,'profile');
  const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|pathext|systemroot|windir|comspec|lang)$/i.test(k))),
    HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,DSH_HOME:home,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'};
  try {
    fs.mkdirSync(join(root,'src'),{recursive:true});fs.mkdirSync(home);
    const git=(...args)=>execFileSync('git',args,{cwd:root,env,windowsHide:true,stdio:'pipe'});
    git('init','--quiet');
    git('-c','core.hooksPath=','-c','user.name=TG','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','base');
    fs.writeFileSync(join(root,'src','a.js'),'export const a=1;\n');
    fs.writeFileSync(join(root,'sample.test.mjs'),"import 'node:test';\n");
    git('add','--','src/a.js');
    const run=step=>spawnSync(process.execPath,[import.meta.filename,'--worker',step],
      {cwd:dir,env,windowsHide:true,timeout:20000,encoding:'utf8'});
    const state=()=>workspaceLedger(home,root).read().coordination;
    const killed=['before','after'].includes(mode);
    const result=run(mode);
    if (result.error || (result.status===0)===killed || result.stderr) throw Error('activation '+mode+' failed '+result.stderr.slice(-500));
    const first=state(),child=first.records[0].child;
    assert.equal(first.records.length,1);
    const retry=run('retry');
    assert.equal(retry.status,0,retry.stderr);
    const final=state(),r=final.records[0];
    assert.equal(final.records.length,1);
    assert.equal(r.child,child);
    const lines=fs.readFileSync(join(dir,'trace'),'utf8').trim().split('\n');
    const count=name=>lines.filter(v=>v===name).length;
    assert.equal(count('dispose'),mode==='race'?1:0);assert.equal(count('create'),1);assert.equal(count('reached'),1);
    assert.equal(count('start'),mode==='before'?0:1);
    assert.equal(count('assign'),mode==='control'?1:0);
    if (count('start')) assert.equal(load(join(dir,'child')).id,child);
    const task=load(join(dir,'task'));
    assert.equal(task.status,mode==='control'?'in_progress':'pending');
    assert.equal(task.ownerId,mode==='control'?child:undefined);
    const snapshot=load(join(dir,'readback'));
    assert.equal(final.phase,mode==='race'?'pending':'running');
    assert.ok(r.reserve===2048 && snapshot.available>=0 && snapshot.committed===r.reserve && final.spent===r.reserve && final.spent===first.spent);
    assert.equal(snapshot.available,28800-r.reserve);
    const unknown=final.report?.unknown?.includes(child)??false;
    if(mode==='race') assert.ok(unknown && count('drain')===1 && final.phase==='pending' && snapshot.frozen && r.end==='failed');
    else if (mode==='control') assert.equal(r.end,'returned');
    else {
      assert.ok(!r.end || r.end==='uncertain');
      assert.equal(snapshot.disposition,'uncertain');
      assert.equal(snapshot.lookup,'native-task-and-child');
      assert.ok(snapshot.frozen && ['pending','reconciling'].includes(snapshot.phase));
    }
    return {mode,killed,created:1,started:count('start'),assigned:count('assign'),phase:final.phase,
      end:r.end??null,snapshot,unknown,spent:final.spent,reserve:r.reserve,clean:true};
  } finally {
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
    assert.ok(!fs.existsSync(dir));
  }
}
if(process.argv[2]==='--worker') await host(process.argv[3]);
else {
  const signature=fingerprint();
  const rows=['control','before','after','lost','race'].map(inspect);
  assert.equal(fingerprint(),signature);
  console.log(JSON.stringify({signature,rows},null,2));
}
