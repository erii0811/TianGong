// Offline validation inside a disposable DSH Desktop Host. Never part of the published plugin.
import { readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

export const name = 'tg-skills-probe';
export const inject = ['agents','tools','agentPresets','llm','skills'];
const fresh=process.env.TG_MODE==='freshness';
const assurance=process.env.TG_MODE==='assurance';
const continuity=process.env.TG_MODE==='continuity';
const cycle=process.env.TG_MODE==='cycle' || assurance || continuity;
const provider = 'tg-probe', model = 'offline', kb = fresh || process.env.TG_MODE === 'knowledge';
let key = fresh?'tg-kb-sync':kb ? 'tg-kb-init' : 'tg-test-craft';
let marker = fresh?'刷新私有项目索引':kb ? '建立和使用项目知识地图' : '余额只变化一次';
const route = { provider, model, reasoningEffort: 'low' };

export function apply(ctx) {
  const home = dirname(dirname(fileURLToPath(import.meta.url)));
  const root = join(home, 'repo'), id = process.env.TG_PROBE_ID;
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.ok(home === process.env.USERPROFILE && home === process.env.HOME && join(home,'.dsh') === process.env.DSH_HOME
    && realpathSync(root) === root && readFileSync(join(home,'fixture-id'),'utf8') === id);
  const report = { mode: process.env.TG_MODE, calls: 0, auxiliary: 0, tools: [], phases: {} };
  let phase, turn, callId, fiber, handle, steps=[];
  const record = (file, data) => writeFileSync(join(home, file), JSON.stringify(data), { flag: 'wx' });
  const check = o => assert.ok(o.provider === provider && o.model === model);
  const adapter = {
    providerInfo: id => ({ id, name:id }), providerRetryPolicy: () => undefined, imageRequestPricing: () => undefined,
    async listModels() { return [{ provider, id:model, name:model, inputModalities:['text'] }]; },
    async resolveModel(p,m) {
      check({provider:p,model:m});
      return { ...(await this.listModels())[0], context:{contextWindow:131072},
        reasoning:{efforts:[{id:'low',name:'low'}],defaultEffort:'low'} };
    },
    async prepareCall(p,m) { return {model:await this.resolveModel(p,m),stream:options=>this.stream(options)}; },
    async *stream(o) {
      check(o);
      report.calls++;
      assert.ok(report.calls <= (cycle?48:24));
      const messages = JSON.stringify(o.messages);
      const view = { catalog:messages.includes(key), body:messages.includes(marker),
        bytes:Buffer.byteLength(messages), skillTool:JSON.stringify(o.tools ?? []).includes('"skill"') };
      if (view.skillTool) turn.push(view);
      else report.auxiliary++;
      const init = kb && messages.includes(fresh ? (phase==='auto'?'刷新当前项目知识':'检查知识冲突') : '建立这个项目的知识地图');
      const ask = kb && messages.includes('定位退款幂等的规则和测试');
      const load = !callId && view.catalog && !view.body && (init || (!kb && messages.includes('设计退款幂等测试')));
      const lookup = kb && view.catalog && JSON.stringify(o.tools ?? []).includes('project_knowledge') &&
        ((init && view.body && turn.length===2) || (ask && turn.length===1));
      const scripted=cycle && view.skillTool && steps.shift();
      if (scripted || view.skillTool && (load || lookup)) {
        const name = scripted ? scripted.name : load ? 'skill' : 'project_knowledge';
        const args = JSON.stringify(scripted ? scripted.args : load ? {name:key} : fresh ? {action:phase==='auto'?'sync':'audit'}
          : init ? {action:'init'} : {query:'退款幂等',level:3});
        callId = randomUUID();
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
    report.tools.push({ phase, name:exec.name, matched:exec.callId === callId, success:!result.isError,
      ...(cycle && exec.name==='pwsh' && {exitCode:result.value?.exitCode,
        complete:result.value?.kind==='foreground' && result.value?.stdout?.truncated===false &&
          result.value?.stderr?.truncated===false && !result.value?.timedOut && !result.value?.aborted,
        failedTests:/(?:^|\n)[ℹ#] fail [1-9]/m.test(result.value?.stdout?.text??''),
        passedTests:/(?:^|\n)[ℹ#] pass 1\b/m.test(result.value?.stdout?.text??'')}),
      body:JSON.stringify(result).includes(marker) });
  });
  async function checkRegistry(agent) {
    const {jobInventory} = await import(pathToFileURL(join(process.env.TG_TEST_PACKAGE,'src','dsh','shared','job-inventory.mjs')).href);
    const jobs = ctx.get('jobs'), owner = agent.id, done = Promise.withResolvers();
    const local = jobs.start({owner,kind:'tgprobe',label:'isolated',run:()=>({done:done.promise,cancel(){}})});
    let shared;
    const status = (scope, unowned, id) => {
      const observed = jobInventory(jobs,scope,unowned);
      assert.ok(!observed.unknown);
      return observed.live.find(job=>job.id === id)?.status ?? 'absent';
    };
    try {
      try { shared = jobs.start({kind:'tgprobe',label:'isolated',run:()=>({done:done.promise,cancel(){}})}); }
      catch (err) { report.unownedError = err.code ?? err.name; }
      report.inventory = { local:status([owner],false,local), hidden:status([],true,local) };
      if (shared) Object.assign(report.inventory,{shared:status([],true,shared),scoped:status([owner],false,shared)});
      // Only this fixture's own promise. No process is spawned or terminated.
      jobs.kill(local,owner);
      report.inventory.afterCancel = status([owner],true,local);
    } finally { done.resolve({status:'completed'}); }
    await wait(50);
    report.inventory.settled = jobInventory(jobs,[owner],true).live.length;
    const registry = agent.ctx.get('skills'), options = {cwd:root,scope:agent};
    const remove = registry.register({name:key,source:'probe',description:'Manual fixture',
      invocation:{modelInvocable:false,userInvocable:true},content:'probe only'});
    try {
      const shadow = await registry.get(key,options);
      report.shadow = shadow?.provider === 'runtime' && shadow.content === 'probe only' &&
        shadow.invocation.modelInvocable === false && !shadow.metadata?.sha256;
    } finally { remove(); }
    report.restored = (await registry.list(options)).find(s=>s.name === key)?.provider === 'tiangong-official';
  }
  async function exercise(label, text, kind='user') {
    phase = label;
    const start = performance.now();
    const setup = async child => { await ctx.agentPresets.mount(child,'standard'); };
    handle = await ctx.agents.create({ sessionId:'session-'+randomUUID(), setup, signal:AbortSignal.timeout(10000),
      agentOptions:route, meta:{cwd:root,agentPreset:'standard'} });
    const agent = handle.agent;
    if (kb && label==='auto') {
      const result=await ctx.tools.execute({agent,signal:AbortSignal.timeout(5000),calls:[
        {type:'toolCall',name:'memory_save',id:randomUUID(),arguments:JSON.stringify({
          scope:'project',memoryType:'lesson',title:'退款幂等约束',body:'沿用原始请求号 Q77。'})}]});
      report.memorySaved=!result.results[0].result.isError;
    }
    const entry = (await agent.ctx.get('skills').list({cwd:root,scope:agent})).find(s=>s.name === key);
    turn = [];
    const result = report.phases[label] = { provider:entry?.provider, summaryOnly:!entry?.content, turn };
    callId = null;
    agent.followup({ id:randomUUID(),role:'user',content:[{type:'text',text}],source:{kind} });
    await agent.whenIdle();
    const events = await agent.session.readEvents();
    if (kb && callId) {
      const rows = events.filter(e=>e.type==='tool/result' && e.data.message?.source?.callId===callId && !e.data.message.isError);
      const payload = JSON.stringify(rows.map(e=>e.data.message.content));
      const checks=fresh?(label==='auto'?['refreshed']:['conflict','missing-link','modified']):label==='auto'?['initialized']:
        ['current','docs/billing.md','同一请求只入账一次','Q77','src/refund.ts','applyRefund','test/refund.test.ts'];
      result.missing=checks.filter(word=>!payload.includes(word));
      result.verified = rows.length===1 && !result.missing.length && !payload.includes('NEVER_SHOW');
    }
    result.manual = events.filter(e=>e.type==='user/message' && (e.data.message ?? e.data).source?.kind==='skill-invocation').length;
    result.receipts = events.filter(e=>e.type==='tool/result' && callId && e.data.message?.source?.callId === callId
      && e.data.message?.isError === false && JSON.stringify(e.data.message.content).includes(marker)).length;
    result.ms = Math.round(performance.now()-start);
    if (label === 'irrelevant' && report.mode === 'candidate') await checkRegistry(agent);
    await handle.dispose();
    if (label === 'irrelevant' && report.mode === 'candidate') {
      try { report.disposedJobs = ctx.get('jobs').list(agent.id).length; }
      catch (err) { report.disposedJobs = err.code ?? err.name; }
    }
    handle = turn = null;
  }
  async function exerciseCycle() {
    const setup=async child=>{await ctx.agentPresets.mount(child,'standard');};
    const create=()=>ctx.agents.create({sessionId:'session-'+randomUUID(),setup,agentOptions:route,
      meta:{cwd:root,agentPreset:'standard'}});
    const test={name:'pwsh',args:{description:'固定离线测试',command:'node --test --test-isolation=none cycle.test.mjs'}};
    const send=async(a,label,text,calls=[])=>{
      phase=label;
      steps=[...calls];turn=[];callId=null;
      const before=(await a.session.readEvents()).length;
      a.followup({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]});
      await a.whenIdle();
      const events=(await a.session.readEvents()).slice(before);
      const replies=events.filter(e=>e.type==='tool/result').map(e=>e.data.message);
      const summary=report.phases[label]={requests:turn.length,results:replies.map(r=>!r.isError),
        notice:JSON.stringify(events).includes('项目技能 · 仅复核已有')};
      assert.equal(steps.length,0);
      assert.equal(replies.length,calls.length);
      if (calls.length) assert.equal(replies.at(-1).source?.callId,callId);
      return {summary,payload:JSON.stringify(replies.at(-1)?.content??[])};
    };
    let main=await create();
    try {
      let agent=main.agent,registry=agent.ctx.get('skills'),view={cwd:root,scope:agent};
      const trial=()=>registry.get('tiangong-check-node-file',view);
      report.catalog=(await registry.list(view)).filter(s=>s.provider==='tiangong-official').map(s=>s.name).sort();
      if (assurance || continuity) {
        for (const step of [...(assurance?['prepare']:[]),'disabled','enabled']) {
          record(step+'.request',{});
          for(let i=0;i<200 && !existsSync(join(home,step+'.go'));i++) await wait(50);
          assert.ok(existsSync(join(home,step+'.go')));
          report[step]=(await registry.list(view)).filter(s=>s.provider==='tiangong-official').length;
          if (step==='disabled') {
            const off=await send(agent,'off','核对关闭状态',[{name:'project_knowledge',args:{action:continuity?'handoff':'review'}}]);
            report.rejected=off.summary.results[0]===false;
          }
        }
        if (continuity) {
          for (const [action,title] of [['pause','安全暂停'],['resume','检查点恢复'],['handoff','跨会话接力']]) {
            key='tg-'+action;
            marker=title;
            const result=await send(agent,action,'查看工程状态 '+action,[{name:'skill',args:{name:key}},
              {name:'project_knowledge',args:{action}}]);
            const payload=result.payload.replaceAll('\\"','"');
            result.summary.missing=['"action":"'+action+'"','"executed":false','"confirmationRequired":true',
              '"generation":1','"phase":"ready"','"budget":','"blockers":'].filter(term=>!payload.includes(term));
            assert.ok(!payload.includes(agent.id));
          }
          await ctx.get('agentTeams').setEnabled(agent,true);
          record('control.request',{});
          for(let i=0;i<450 && !existsSync(join(home,'control.go'));i++) await wait(50);
          assert.ok(existsSync(join(home,'control.go')));
          const blocked=await send(agent,'oldOwner','检查过期负责人',[{name:'project_knowledge',args:{action:'resume'}}]);
          report.fenced=blocked.summary.results[0]===false;
          return;
        }
        await send(agent,'test','执行固定夹具测试',[test]);
        let same;
        for (const [action,title,expected] of [
          ['review','独立盲审与增量复核',['correctness','access','ui','all-declared-lines']],
          ['test-craft','余额只变化一次',['unit','integration','end-to-end']],
          ['ui-craft','核对真实界面和可访问性',['keyboard','accessibility','responsive']]]) {
          key='tg-'+action;
          marker=title;
          const result=await send(agent,action,'查看候选 '+action,[{name:'skill',args:{name:key}},
            {name:'project_knowledge',args:{action}}]);
          const payload=result.payload.replaceAll('\\"','"');
          result.summary.missing=[...expected,'"test":true','"review":false','"uiVerified":false','"release":false']
            .filter(term=>!payload.includes(term));
          const candidate=payload.match(/"candidate":"([a-f0-9]{64})"/)?.[1];
          assert.ok(candidate && (!same || same===candidate) && !payload.includes('NEVER_SHOW'));
          same=candidate;
        }
        report.current=!!same;
        writeFileSync(join(root,'panel.js'),'// post-review drift\n',{flag:'a'});
        const changed=await send(agent,'changed','再次核对',[{name:'project_knowledge',args:{action:'review'}}]);
        report.stale=changed.payload.includes('stale') && !changed.payload.includes(same);
        return;
      }
      await send(agent,'control','检查第一个工程改动',[test]);
      const second=await create();
      try {await send(second.agent,'independent','检查第二个工程改动',[test]);}
      finally {await second.dispose();}
      const start=Date.now(),calls=report.calls;
      for (let i=0;i<48 && !await trial();i++) await wait(500);
      const entry=await trial();
      report.idle={wait:Date.now()-start,calls:report.calls-calls,mounted:!!entry,
        global:!!await registry.get('tiangong-check-node-file',{cwd:root}),model:entry?.invocation?.modelInvocable};
      const first=entry?.metadata.version;
      assert.ok(first);
      const until=async(label,predicate)=>{
        const time=Date.now(),streams=report.calls;
        let matched;
        for (let i=0;i<46;i++) {
          const current=await trial();
          if (current && predicate(current)) {matched=current;break;}
          await wait(500);
        }
        report[label]={ms:Date.now()-time,extraCalls:report.calls-streams,matched:!!matched};
        assert.ok(matched);
        return matched;
      };
      await send(agent,'use1','核验 Node.js 文件测试结果',[test]);
      await main.dispose();
      main=await create();
      agent=main.agent;
      registry=agent.ctx.get('skills');
      view={cwd:root,scope:agent};
      await until('restored',s=>s.metadata.version===first);
      await send(agent,'use2','复核 Node.js 文件测试报告',[test]);
      const next=await until('upgrade',s=>s.metadata.version!==first);
      assert.ok(next.content.includes('注明重复尝试'));
      writeFileSync(join(root,'trigger-failure'),'1',{flag:'wx'});
      await send(agent,'retry','Review Node.js file test results',[test,test]);
      report.withdrawn=!await trial();
      await until('rollback',s=>s.metadata.version===first && s.content===entry.content);
      const cmd='/repo-watch local example/fixture@'+'a'.repeat(40)+'...'+'b'.repeat(40);
      await send(agent,'comparison',cmd);
      const markers={evolve:'核对本项目学习结果','skill-craft':'复核项目技能的试用条件','repo-watch':'查阅已授权的来源比较'};
      for (const [action,expected] of [['evolve',['pending','experience']],['skill-craft',['failed','stable','holdout']],
        ['repo-watch',['local-unverified','example/fixture']]]) {
        key='tg-'+action;
        marker=markers[action];
        const result=await send(agent,action,'查看项目记录 '+action,[{name:'skill',args:{name:key}},
          {name:'project_knowledge',args:{action}}]);
        result.summary.missing=expected.filter(term=>!result.payload.includes(term));
      }
      for (const name of ['disabled','enabled']) {
        record(name+'.request',{});
        for (let i=0;i<150 && !existsSync(join(home,name+'.go'));i++) await wait(50);
        assert.ok(existsSync(join(home,name+'.go')));
        report[name]=(await registry.list(view)).filter(s=>s.provider==='tiangong-official').length;
      }
    } finally { await main.dispose(); }
  }
  async function run() {
    const mod = await import(pathToFileURL(join(process.env.TG_TEST_PACKAGE,'lib','index.js')).href);
    const mount = async () => {
      fiber = await ctx.plugin({name:mod.name,inject:mod.inject,apply:mod.apply},{defaultWorkspaceRoot:root});
      await wait(500);
    };
    const found = async () => (await ctx.skills.list({cwd:root})).filter(s=>s.name === key).length;
    report.jobs = typeof ctx.get('jobs')?.list === 'function';
    await mount();
    report.idleCalls = report.calls;
    report.mounted = await found();
    await exercise('irrelevant','解释颜色搭配');
    if (cycle) {
      await exerciseCycle();
      await fiber.dispose();
      report.unmounted=(await ctx.skills.list({cwd:root})).filter(s=>s.provider==='tiangong-official').length;
      await mount();
      report.remounted=(await ctx.skills.list({cwd:root})).filter(s=>s.provider==='tiangong-official').length;
      await fiber.dispose();
      report.final=(await ctx.skills.list({cwd:root})).filter(s=>s.provider==='tiangong-official').length;
      report.toolResidual=!!ctx.tools.get('project_knowledge');
      report.peakMiB=Math.round(process.resourceUsage().maxRSS/1024);
      return;
    }
    await exercise('auto',fresh?'刷新当前项目知识':kb?'请建立这个项目的知识地图':'请帮我设计退款幂等测试');
    if (fresh) {
      report.syncMounted=await found();
      writeFileSync(join(root,'docs','billing.md'),'\n重试次数：三次\n[失效](gone.md)\n',{flag:'a'});
      key='tg-kb-audit';
      marker='联合检查项目知识';
      await exercise('lookup','检查知识冲突');
      record('review.request',{});
      for (let i=0;i<300 && !existsSync(join(home,'review.go'));i++) await wait(50);
      assert.ok(existsSync(join(home,'review.go')));
      report.review=true;
    } else if (kb) await exercise('lookup','定位退款幂等的规则和测试');
    if (report.mode === 'candidate' || kb) {
      await exercise('manual','/'+key+' /'+key);
      await exercise('forged','/'+key,'tg-validation');
      for (const on of [false,true]) {
        const step = on ? 'enabled' : 'disabled';
        record(step+'.request',{});
        for (let i=0;i<150 && !existsSync(join(home,step+'.go'));i++) await wait(50);
        assert.ok(existsSync(join(home,step+'.go')));
        report[step] = await found();
        if (fresh) report[step+'Sync']=(await ctx.skills.list({cwd:root})).filter(s=>s.name==='tg-kb-sync').length;
        if (!on) {
          await exercise(step,'请帮我设计退款幂等测试');
          await fiber.dispose();
          await mount();
          report.disabledAfterReload = await found();
        }
      }
    }
    await fiber.dispose();
    report.unmounted = await found();
    await mount();
    report.remounted = await found();
    await fiber.dispose();
    report.final = await found();
    if (fresh) report.syncFinal=(await ctx.skills.list({cwd:root})).filter(s=>s.name==='tg-kb-sync').length;
    if (kb) report.toolResidual = !!ctx.tools.get('project_knowledge');
    report.rssMiB = Math.round(process.memoryUsage().rss/1048576);
    report.peakMiB = Math.round(process.resourceUsage().maxRSS/1024);
  }
  ctx.effect(()=>{
    const off = ctx.llm.registerAdapter([provider],adapter);
    const timer = setTimeout(()=>run().catch(err=>{
      report.error = err.name;
      report.code = err.code;
      report.line = err.stack?.match(/index\.mjs:\d+:\d+/)?.[0] ?? 'host';
    }).finally(()=>record('result.json',report)),1200);
    return () => { clearTimeout(timer); off(); };
  });
}
