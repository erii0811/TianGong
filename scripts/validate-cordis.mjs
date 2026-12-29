// 只供隔离实机测试的附加 Cordis 插件。不打包，无路由，只接受固定的本地测试夹具。
import { lstatSync, watch, realpathSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const name = 'tg-validation';
export const inject = ['agents', 'tools', 'agentPresets', 'systemPrompt'];

const route = { provider: 'tg-test', model: 'offline' };
const modelInfo = { provider: route.provider, id: route.model, name: 'Offline fixture', inputModalities: ['text'] };
function assertOffline({ provider, model }) {
  if (provider !== route.provider || model !== route.model) throw Error('offline-only');
}

// 只提供可重放的文本响应，不读取请求内容，也不连接模型服务。
let waiting = false;
let comparing = false;
let testing = false, saveOnce = false, recoveryRuns = 0;
const learning = process.env.TG_VALIDATION_LEARNING === '1';
const positive = process.env.TG_VALIDATION_PROOF === '1';
const offlineAdapter = {
  providerInfo: id => ({ id, name: id }),
  providerRetryPolicy: () => undefined,
  imageRequestPricing: () => undefined,
  async listModels() { return [modelInfo]; },
  async resolveModel(provider, model, signal) {
    signal?.throwIfAborted();
    assertOffline({ provider, model });
    return {
      ...modelInfo, context: { contextWindow: 131072 },
      reasoning: { efforts: ['low', 'medium', 'high'].map(id => ({ id, name: id })), defaultEffort: 'medium' },
    };
  },
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) };
  },
  async *stream(options) {
    assertOffline(options);
    if (!comparing && process.env.TG_VALIDATION_PAUSE === '1' && !waiting) {
      waiting = true;
      const marker = join(process.env.HOME, process.env.TG_VALIDATION_RUN + '.waiting');
      writeFileSync(marker, '', { flag: 'wx' });
      const cancel = AbortSignal.any([options.signal, AbortSignal.timeout(15000)].filter(Boolean));
      if (!cancel.aborted) await new Promise(done => cancel.addEventListener('abort',done,{once:true}));
      cancel.throwIfAborted();
    }
    if (learning) {
      if (saveOnce || recoveryRuns) {
        saveOnce = false;
        const id='tg-learn-'+randomUUID(), name=recoveryRuns?'pwsh':'memory_save';
        if (recoveryRuns) recoveryRuns--;
        const args=JSON.stringify(name==='pwsh'
          ? {description:'固定重试夹具',command:'node --test --test-isolation=none recovery.test.mjs'}
          : {scope:'project',memoryType:'lesson',title:'工具已保存',body:'本项目的格式化工具为 Prettier。'});
        yield {type:'block-start',index:0,blockType:'tool-call'};
        yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
        yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};
        yield {type:'finish',reason:{kind:'tool-calls'}};
        return;
      }
      yield {type:'block-start',index:0,blockType:'text'};
      yield {type:'text-delta',index:0,text:'ok'};
      yield {type:'block-end',index:0,block:{type:'text',text:'ok'}};
      yield {type:'finish',reason:{kind:'stop'}};
      return;
    }
    const hasResult = options.messages?.some(m => m.role === 'tool' || m.content?.some?.(b => b.type === 'tool-result'));
    if (!hasResult) {
      const id = (testing ? 'tg-test-' : 'tg-read-') + randomUUID();
      const name = testing ? 'pwsh' : 'read';
      const args = JSON.stringify(testing
        ? {description:'固定离线夹具',command:'node --test --test-isolation=none fixture.test.mjs'}
        : { file_path: 'fixture.js' });
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    const tool = options.messages.filter(m => m.role === 'tool' || m.content?.some?.(b => b.type === 'tool-result')).at(-1);
    const text = testing ? 'TG_TEST_FINISHED'
      : !tool?.isError && !tool?.error && !tool?.content?.some?.(b => b.isError || b.type === 'error')
        && JSON.stringify(tool).includes('tg-read-') && JSON.stringify(tool).includes('export const sample = 1;')
        ? (positive && !comparing ? 'TG_REVIEW_PASS' : 'TG_OFFLINE_OK') : 'TG_READ_MISSING';
    for (const chunk of [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]) {
      options.signal?.throwIfAborted();
      yield chunk;
    }
  },
};

export function readObservation(expected = 'TG_OFFLINE_OK') {
  const tools = [];
  let requests = 0, tokens = 0, result = '', callId, read = false, completed = false, results = 0;
  const observe = ({type, data}) => {
    if (type === 'tool/call') {
      tools.push(data.name);
      if (data.name === 'read' && data.arguments === JSON.stringify({ file_path: 'fixture.js' })) callId = data.callId;
    } else if (type === 'tool/result' && callId && data.message?.source?.callId === callId) {
      results++;
      read = !data.error && !data.message.isError && JSON.stringify(data.message.content).includes('export const sample = 1;');
    } else if (type === 'assistant/message') {
      requests++;
      tokens += data.usage?.totalTokens ?? ((data.usage?.inputTokens ?? 0) + (data.usage?.outputTokens ?? 0));
      result = data.message.content.some(b => b.type === 'text' && b.text === expected)
        ? expected : 'TG_READ_MISSING';
    } else if (type === 'turn/end') completed = data.reason.kind === 'completed';
  };
  const summary = () => ({tools, requests, tokens, result,
    success: completed && results === 1 && read && tools.length === 1 && requests === 2 && tokens === 30 && result === expected });
  return {observe,summary};
}

// A 与 B 都从已就绪的本机主会话开始计时。B 计入建单、启动及指派，完成标记与清理另计。
// 只记录当前目标会话已提交的回执和离线用量，不把模型输出当作工具成功的证据。
async function compareRead(ctx, agent, asTeam, shutdown) {
  assertOffline(agent.model.current());
  const teams = ctx.get('agentTeams');
  const sub = ctx.get('subagents');
  if (teams.isEnabled(agent) !== asTeam) throw Error('comparison-mode');
  const target = asTeam ? randomUUID() : agent.id;
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(6000)]);
  const prompt = [{ type: 'text', text: '只读 fixture.js，核对导出值并报告结果。' }];
  const record = readObservation();
  const off = ctx.on('session/event', (session, event) => {
    if (session.id === target) record.observe(event);
  });
  let task, activation, disposal;
  const stop = () => {
    if (!asTeam) agent.cancel({ kind: 'hook', reason: 'validation-stop' });
    else if (activation) disposal ??= activation.dispose().then(() => true, () => false);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const start = performance.now();
    if (!asTeam) {
      agent.followup({ id: randomUUID(), role: 'user', content: prompt,
        source: { kind: 'tg-validation', form: 'notice', summary: '离线单会话对照' } });
      await agent.whenIdle();
    } else {
      task = await teams.createTask(agent, { subject: '核对工程入口', description: prompt[0].text, writeScopes: ['fixture.js'] }, signal);
      activation = await sub.startActivation({ provider: 'spawn', parent: agent, childId: target, label: task.subject,
        prompt, delivery: 'caller', signal, maxDepth: sub.resolveMaxDepth(), agentOptions: { ...route, reasoningEffort: 'low' } });
      if (activation.childId !== target) throw Error('comparison-child');
      task = await teams.updateTask(agent, { taskId: task.id, expectedRevision: task.revision, action: 'reassign', owner: target }, signal);
      if (task.ownerId !== target || task.status !== 'in_progress') throw Error('comparison-owner');
      const response = await activation.result;
      if (response.stopReason !== 'completed' || !response.output.some(b => b.type === 'text' && b.text === record.summary().result)) throw Error('comparison-output');
    }
    const elapsedMs = performance.now() - start;
    signal.throwIfAborted();
    const { success } = record.summary();
    if (task && success) {
      task = await teams.updateTask(agent, { taskId: task.id, expectedRevision: task.revision, action: 'complete' }, signal);
      if (task.status !== 'completed') throw Error('comparison-complete');
    }
    return { elapsedMs, ...record.summary() };
  } finally {
    signal.removeEventListener('abort', stop);
    off();
    try {
      if (activation) {
        stop();
        if (!await disposal) throw Error('comparison-dispose');
      }
    } finally {
      if (task) await teams.updateTask(agent, { taskId: task.id, expectedRevision: task.revision, action: 'delete' }, AbortSignal.timeout(2000));
    }
  }
}

export function apply(ctx) {
  const lab = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const home = join(lab, 'validation');
  const work = join(home, 'workspace');
  function checkFiles() {
    for (const name of ['fixture.js', 'fixture.test.mjs']) {
      const file = join(work, name);
      const info = lstatSync(file);
      if (!info.isFile() || info.nlink !== 1 || realpathSync(file) !== file || info.size > 1024) throw Error('fixture');
    }
    if (readFileSync(join(work, 'fixture.js'), 'utf8').replaceAll('\r\n','\n') !== 'export const sample = 1;\n') throw Error('fixture');
  }
  const key = process.env.TG_VALIDATION_RUN;
  if (!/^[\da-f-]{36}$/.test(key) || process.env.HOME !== home || process.env.USERPROFILE !== home
    || process.env.DSH_HOME !== join(home, '.dsh') || realpathSync(work) !== work
    || existsSync(join(lab, 'plugin', '.git'))) throw Error('非隔离目录');
  const team = process.env.TG_VALIDATION_TEAM === '1';
  let unregister;
  if (team || learning) ctx.on('llm/stream', (options, next) => {
    if (!unregister) throw Error('offline-unavailable');
    assertOffline(options);
    return next();
  });
  ctx.effect(() => {
    let task, parent, offRead;
    const observations = new Map();
    const shutdown = new AbortController();
    const observe = async () => {
      let handle, phase = 'fixture';
      const data = { created: false };
      try {
        checkFiles();
        if (readFileSync(join(work, 'fixture.test.mjs'), 'utf8') !== "import {test} from 'node:test';import assert from 'node:assert/strict';import {sample} from './fixture.js';test('fixture',()=>assert.equal(sample,1));\n") {
          throw Error('fixture');
        }
        if (team || learning) {
          phase = 'adapter';
          unregister = ctx.get('llm').registerAdapter([route.provider], offlineAdapter);
        }
        phase = 'parent';
        const rootRun = process.env.TG_VALIDATION_ROOT || key;
        if (!/^[a-f0-9-]{36}$/.test(rootRun)) throw Error('root');
        const sessionId = 'session-tgcheck-' + (team ? rootRun : randomUUID());
        const setup = async target => { await ctx.agentPresets.mount(target, 'standard'); };
        handle = team && rootRun !== key
          ? await ctx.agents.resume({resumeSessionId:sessionId,agentOptions:route,setup})
          : await ctx.agents.create({sessionId,meta:{cwd:work,agentPreset:'standard'},...(team || learning?{agentOptions:route}:{}),setup});
        if (handle.agent.id!==sessionId) throw Error('wrong-root');
        data.created = true;
        const agent = handle.agent;
        if (learning) {
          phase = 'learning';
          assertOffline(agent.model.current());
          // 在隔离宿主核对公开的状态、收件箱和授权能力，绝不请求账户余额或额外推理。
          const native = name=>{try{return ctx.get(name)}catch{return null}};
          const available = (svc,names)=>names.filter(name=>typeof svc?.[name]==='function');
          const idle = ()=>ctx.agents.list().every(a=>a.status==='idle'
            && a.inbox.nextTurn.length===0 && a.inbox.nextStep.length===0);
          const cancel = new AbortController();
          const probe = data.idleProbe = {listed:ctx.agents.list().includes(agent),before:idle(),
            running:0,idle:0,queued:0,cancelled:false,invalidIdle:0,
            quotaServices:['budget','quota','modelBudget'].filter(k=>native(k)!=null),
            quotas:available(native('llm'),['getBudget','remainingBudget','getQuota','getAuthorizedBudget']),
            schedule:available(native('schedule'),['run','cancel','list']),
            llm:available(native('llm'),['stream','complete','invoke'])};
          const off = ctx.on('agent/status',({agent:a,status})=>{
            if (a!==agent) return;
            if (status==='running') {
              probe.running++;
              if (idle()) probe.invalidIdle++;
              cancel.abort();
            }
            if (status==='idle') probe.idle++;
          });
          const offInput = ctx.on('agent/inbox/inserted',({agent:a})=>{if (a===agent) probe.queued++});
          const registry=agent.ctx.get('skills'), label='tiangong-probe-'+key.slice(0,8);
          const view={cwd:work,scope:agent,signal:shutdown.signal};
          const before=await registry.snapshot(view);
          const def={name:label,description:'隔离核对',content:'仅检查文本可见性。',source:'tiangong-dsh',
            provider:'runtime',invocation:{userInvocable:true,modelInvocable:false},metadata:{registration:randomUUID()}};
          const remove=registry.register(def);
          try {
            const duplicate=registry.register({...def,content:'重复项'});
            duplicate();
            const local=await registry.get(label,view);
            const capabilities=ctx.tools.getAll(agent).map(tool=>tool.name);
            data.skillProbe={isolated:agent.ctx!==ctx && agent.scope?.ctx===agent.ctx,
              complete:before.complete,scoped:local?.metadata?.registration===def.metadata.registration && local?.content===def.content,
              global:!!await registry.get(label,{cwd:work,signal:shutdown.signal}),
              user:local?.invocation?.userInvocable,model:local?.invocation?.modelInvocable,
              image:capabilities.some(n=>['generate_image','image_generate','text_to_image'].includes(n)),
              model3d:capabilities.some(n=>['generate_3d','text_to_3d','image_to_3d'].includes(n))};
          } finally { remove(); }
          data.skillProbe.cleaned=!await registry.get(label,view);
          const inputs = new Set();
          try {
            const messages = ['记住，本项目使用 pnpm 管理依赖。','纠正一下，今后本项目的测试统一使用 vitest。',
              '以后都用中文写本项目的提交说明。','仅这一次用英文总结。','记住，本项目使用 yarn 管理依赖。',
              '记住，本项目使用 Prettier 统一格式化。','对隔离夹具运行两次前台测试。'];
            for (const [i,text] of messages.entries()) {
              saveOnce = i === 5;
              recoveryRuns = i === 6 ? 2 : 0;
              const id = randomUUID();
              inputs.add(id);
              agent.followup({id,role:'user',content:[{type:'text',text}],
                source:i===4?{kind:'tg-validation',form:'notice',summary:'隔离通知'}:{kind:'user'}});
              await agent.whenIdle();
            }
          } finally { offInput(); off(); }
          Object.assign(probe,{after:idle(),cancelled:cancel.signal.aborted,agentCount:ctx.agents.list().length});
          if (process.env.TG_VALIDATE_MAINTENANCE==='1') {
            const duplicate=await ctx.tools.execute({agent,signal:AbortSignal.timeout(5000),
              calls:[{type:'toolCall',id:randomUUID(),name:'memory_save',arguments:JSON.stringify({
                scope:'project',memoryType:'lesson',title:'隔离人工副本',body:'本项目使用 pnpm 管理依赖。'})}]});
            if (duplicate.results[0].result.isError) throw Error('duplicate');
            probe.quietSince=Date.now();
            let streams=0,created=0;
            const offStreams=ctx.on('llm/stream',(options,next)=>{streams++;return next()});
            const offCreated=ctx.on('agent/created',()=>{created++});
            try {
              await new Promise(done=>setTimeout(done,18000));
              Object.assign(probe,{streams,created,stillIdle:idle()});
            } finally { offStreams(); offCreated(); }
          }
          const logs = await agent.session.readEvents();
          data.learning = {users:logs.filter(e=>e.type==='user/message' && inputs.has((e.data.message ?? e.data).id)).length,
            native:logs.filter(e=>e.type==='user/message' && inputs.has((e.data.message ?? e.data).id) && (e.data.message ?? e.data).source?.kind==='user').length,
            runs:logs.filter(e=>e.type==='tool/call' && e.data.name==='pwsh').length,
            saves:logs.filter(e=>e.type==='tool/call' && e.data.name==='memory_save').length,
            turns:logs.filter(e=>e.type==='turn/end').length};
        }
        if (learning && process.env.TG_VALIDATE_TRIALS==='1') {
          phase='skill-trial';
          const send=async a=>{
            assertOffline(a.model.current());
            const before=(await a.session.readEvents()).length;
            recoveryRuns=1;
            a.followup({id:randomUUID(),role:'user',content:[{type:'text',text:'核验 Node.js 文件测试结果'}],
              source:{kind:'user'}});
            await a.whenIdle();
            const events=(await a.session.readEvents()).slice(before);
            const calls=events.filter(e=>e.type==='tool/call');
            return {advice:JSON.stringify(events).includes('项目技能 · 仅复核已有'),
              success:calls.length===1 && calls[0].data.name==='pwsh' && events.some(e=>e.type==='tool/result'
                && e.data.message.source?.callId===calls[0].data.callId && e.data.message.isError===false)};
          };
          const name='tiangong-check-node-file', registry=agent.ctx.get('skills');
          const view={cwd:work,scope:agent,signal:shutdown.signal};
          const control=await send(agent);
          const other=await ctx.agents.create({sessionId:'session-tgflows-'+randomUUID(),
            meta:{cwd:work,agentPreset:'standard'},agentOptions:route,setup});
          try { await send(other.agent); } finally { await other.dispose(); }
          let streams=0,created=0;
          const stop=ctx.on('llm/stream',(opts,next)=>{streams++;return next()});
          const detach=ctx.on('agent/created',()=>{created++});
          const start=Date.now();
          try {
            for (let i=0;i<44 && !await registry.get(name,view);i++) await new Promise(done=>setTimeout(done,500));
          } finally { stop();detach(); }
          const skill=await registry.get(name,view);
          data.trial={streams,created,wait:Date.now()-start,mounted:!!skill,model:skill?.invocation?.modelInvocable,
            global:!!await registry.get(name,{cwd:work,signal:shutdown.signal})};
          data.trial.control=control;
          data.trial.assisted=await send(agent);
          if (process.env.TG_VALIDATE_RELEVANCE==='1') {
            const ask=async text=>{
              const before=(await agent.session.readEvents()).length;
              agent.followup({id:randomUUID(),role:'user',content:[{type:'text',text}],source:{kind:'user'}});
              await agent.whenIdle();
              return (await agent.session.readEvents()).slice(before)
                .filter(e=>e.type==='user/message').map(e=>e.data.message??e.data)
                .filter(m=>m.source?.kind==='plugin:tiangong-dsh' && m.source.form==='notice');
            };
            const counts=data.relevance={};
            counts.repeated=(await ask('帮我复查一下 Node.js 单文件的测试报告')).length;
            counts.quiet=(await ask('本会话别再提醒我')).length;
            counts.muted=(await ask('帮我装一下依赖包')).length;
            counts.resumed=(await ask('恢复本会话提醒')).length;
            const advice=await ask('帮我装一下依赖包');
            counts.preference=advice.length;
            counts.correct=JSON.stringify(advice).includes('pnpm') && !JSON.stringify(advice).includes('vitest');
            counts.feedback=(await ask('这条提醒有用')).length;
            counts.duplicate=(await ask('安装依赖')).length;
            counts.quote=(await ask('示例“单元测试”')).length;
            const stats=JSON.stringify(await ask('/tiangong stats'));
            counts.stats=stats.includes('已核实送达') && stats.includes('明确反馈有用 1 次');
          }
        }
        phase = 'prompt';
        const prompt = await ctx.systemPrompt.assemble({ scope: agent, modelSelection: team ? route : { model: 'offline-fixture' }, session: agent.session });
        data.protocol = JSON.stringify(prompt).includes('【天工工程约定】');
        if (process.env.TG_VERIFY_CONTEXT === '1') {
          phase = 'context-tools';
          const batch = await ctx.tools.execute({agent,signal:AbortSignal.timeout(10000),
            calls:[{type:'toolCall',id:randomUUID(),name:'memory_search',arguments:JSON.stringify({query:'ZQK',scope:'all'})}]});
          const result = batch.results[0].result;
          const items = result.value?.items;
          const messages=[{id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:'/review fast'}]}];
          const first = await agent.ctx.waterfall('agent/pre-step',{agent,session:agent.session,
            signal:AbortSignal.timeout(3000),messages},async()=>({kind:'continue',messages}));
          const text = JSON.stringify(first.messages);
          if (process.env.TG_VERIFY_GAPS==='1') {
            const hint=async query=>{
              const messages=[{id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:query}]}];
              const decision=await agent.ctx.waterfall('agent/pre-step',{agent,session:agent.session,
                signal:AbortSignal.timeout(3000),messages},async()=>({kind:'continue',messages}));
              return JSON.stringify(decision.messages);
            };
            const audit=await hint('/personal-audit'),recall=await hint('ZQK');
            const comparison=await hint('/repo-watch local example/fixture@'+'a'.repeat(40)+'...'+'b'.repeat(40));
            const skills=await hint('/skill-craft audit');
            data.gapCheck={
              audit:audit.includes('个人规则只读体检') && audit.includes('KiB'),
              recall:recall.includes('示例规则正文') && recall.includes('personal:'),
              environmentHidden:!(audit+recall).includes('禁止送达的正文'),
              localComparison:comparison.includes('本地比较文件') && comparison.includes('命中 1 个文件'),
              skillLinks:skills.includes('本地文件链接不可用 1 处'),
            };
          }
          data.contextCheck={
            search:result.isError===false && items?.length===2 && items.every(item=>item.readOnly && item.source==='personal'),
            pointer:JSON.stringify(result).includes('示例规则正文') && !JSON.stringify(result).includes('禁止送达的正文'),
            initial:text.includes('规则示例') && !text.includes('示例规则正文') && !text.includes('禁止送达的正文')
              && text.includes('单人快速复核') && text.includes('docs/DESIGN.md'),
          };
        }
        // 只触发策略决策，终点固定返回 allow，不调用任何文件读取工具。
        phase = 'guard';
        const decision = await agent.ctx.waterfall('tools/pre-execute',
          { agent, name: 'read', arguments: { file_path: '.env' }, signal: AbortSignal.timeout(5000), callId: randomUUID() },
          async () => ({ kind: 'allow' }));
        data.decision = decision.kind;
        phase = 'execution';
        const batch = await ctx.tools.execute({ agent: handle.agent, signal: AbortSignal.timeout(12000),
          calls: [{ type: 'toolCall', id: randomUUID(), name: 'pwsh',
            arguments: JSON.stringify({ description: '运行隔离样例测试', command: 'node --test --test-isolation=none fixture.test.mjs', workdir: work }) }] });
        const { result } = batch.results[0];
        data.success = result.isError === false;
        data.code = result.error?.info?.code;
        data.exit = result.value?.exitCode;
        data.foreground = result.value?.kind === 'foreground';
        if (learning && process.env.TG_VALIDATE_TRIALS==='1') parent=handle;
        data.summary = /(?:ℹ|#) pass 1/.test(result.value?.stdout?.text ?? '');
        if (team) {
          phase = 'team';
          assertOffline(agent.model.current());
          const teams = ctx.get('agentTeams');
          const spawn = ctx.get('subagents').getProvider('spawn');
          await teams.setEnabled(agent, true, AbortSignal.timeout(5000));
          data.team = { enabled: teams.isEnabled(agent),
            spawn: spawn?.continuable === true && spawn.inheritsParentContext === false,
            model: route.provider + '/' + route.model };
          parent = handle;
          if (process.env.TG_VALIDATION_COMPARE === '1') {
            comparing = true;
            try {
              phase = 'single';
              const solo = await ctx.agents.create({ sessionId: 'session-tgsolo-' + key, signal: shutdown.signal,
                meta: { cwd: work, agentPreset: 'standard' }, agentOptions: { ...route, reasoningEffort: 'low' },
                setup: async target => { await ctx.agentPresets.mount(target, 'standard'); } });
              try {
                data.comparison = { single: await compareRead(ctx, solo.agent, false, shutdown.signal) };
              } finally { await solo.dispose(); }
              phase = 'native-team';
              data.comparison.team = await compareRead(ctx, agent, true, shutdown.signal);
            } finally { comparing = false; }
            // C 组同样核对 DSH 原生日志里的读操作及完成事件。只在独立夹具内持有计数。
            offRead = ctx.on('session/event', (session, event) => {
              if (session.id === agent.id || !/^[a-f0-9-]{36}$/.test(session.id)) return;
              if (!observations.has(session.id)) observations.set(session.id,readObservation(positive?'TG_REVIEW_PASS':'TG_OFFLINE_OK'));
              const record = observations.get(session.id);
              record.observe(event);
              if (event.type === 'turn/end' && record.summary().success) {
                writeFileSync(join(home, key + '.' + session.id + '.read'), JSON.stringify(record.summary()), {flag:'wx'});
              }
            });
          }
        }
      } catch (e) { data.error = team ? phase : e.name; }
      finally {
        if (!parent) {
          try { await handle?.dispose(); }
          catch { data.error ??= 'cleanup'; }
        }
        writeFileSync(join(home, key + '.result'), JSON.stringify(data), { flag: 'wx' });
      }
    };
    async function verifyAgain() {
      const done = { passed: false };
      try {
        checkFiles();
        if (readFileSync(join(work, 'fixture.test.mjs'), 'utf8') !== "import {test} from 'node:test';import assert from 'node:assert/strict';import {sample} from './fixture.js';test('fixture',()=>assert.equal(sample,1));\n") throw Error('fixture');
        const batch = await ctx.tools.execute({ agent: parent.agent, signal: AbortSignal.timeout(12000),
          calls: [{ type: 'toolCall', id: randomUUID(), name: 'pwsh',
            arguments: JSON.stringify({ description: '派单后复核', command: 'node --test --test-isolation=none fixture.test.mjs', workdir: work }) }] });
        const { result } = batch.results[0];
        done.passed = !result.isError && result.value?.exitCode === 0 && result.value?.kind === 'foreground'
          && /(?:ℹ|#) pass 1/.test(result.value.stdout.text);
        if (process.env.TG_VALIDATION_COMPARE === '1') {
          // 只核本次合成子项。直接工具调用与代理回合分开计数，不输出路径、会话号或正文。
          const persistence = ctx.get('sessionPersistence');
          const target = [...observations].find(([,entry]) => entry.summary().success)?.[0];
          const facts = done.facts = { persistence: !!persistence, child: false, paired: false,
            numbered: false, meta: false, directLogged: false };
          try {
            const signal = AbortSignal.timeout(3000);
            if (persistence && target) {
              const handle = await persistence.open(target,'read',{signal});
              try {
                const {events} = await handle.read(0,128,{signal});
                const probe = readObservation(positive?'TG_REVIEW_PASS':'TG_OFFLINE_OK');
                for (const e of events) probe.observe(e);
                facts.child = handle.id === target;
                facts.paired = probe.summary().success;
                const row = events.find(e=>e.type==='tool/result')?.data;
                facts.numbered = row?.message?.content?.[0]?.text?.includes('1: export const sample = 1;') === true;
                facts.meta = Array.isArray(row?.meta?.lines);
              } finally { await handle.close(); }
            }
            const own = await parent.agent.session.readEvents();
            facts.directLogged = own.some(e => e.type === 'tool/call' && e.data.name === 'pwsh');
          } catch { facts.unavailable = true; }
          // A separate real agent turn is required for a durable test receipt.
          if (positive) {
            const signal=AbortSignal.any([shutdown.signal,AbortSignal.timeout(10000)]);
            const tester=await ctx.agents.create({sessionId:'session-tgtest-'+key,signal,
              meta:{cwd:work,agentPreset:'standard'},agentOptions:{...route,reasoningEffort:'low'},
              setup:async target=>{await ctx.agentPresets.mount(target,'standard');}});
            const cancel=()=>tester.agent.cancel({kind:'hook',reason:'validation-stop'});
            signal.addEventListener('abort',cancel,{once:true});
            try {
              testing=true;
              assertOffline(tester.agent.model.current());
              checkFiles();
              tester.agent.followup({id:randomUUID(),role:'user',content:[{type:'text',text:'执行隔离测试'}],
                source:{kind:'tg-validation',form:'notice',summary:'隔离测试'}});
              await tester.agent.whenIdle();
              signal.throwIfAborted();
              const events=await tester.agent.session.readEvents();
              const calls=events.filter(e=>e.type==='tool/call');
              facts.loggedTest=calls.length===1 && calls[0].data.name==='pwsh'
                && events.some(e=>e.type==='tool/result' && e.data.message.source?.callId===calls[0].data.callId
                  && e.data.message.isError===false);
            } finally {
              testing=false;
              signal.removeEventListener('abort',cancel);
              await tester.dispose();
            }
            const report=await ctx.tools.execute({agent:parent.agent,signal:AbortSignal.timeout(8000),
              calls:[{type:'toolCall',id:randomUUID(),name:'project_knowledge',arguments:JSON.stringify({action:'review'})}]});
            const summary=report.results[0]?.result?.value?.summary;
            facts.assurance=!!(summary?.review && summary.test && !summary.release);
            if (facts.assurance) facts.candidate=summary.candidate;
          }
        }
      } finally { writeFileSync(join(home, key + '.retested'), JSON.stringify(done), { flag: 'wx' }); }
    }
    let retest;
    const observer = watch(home, (_event, file) => {
      if (team && file === key + '.retest' && parent && !retest) retest = verifyAgain();
      if (file === key + '.request' && !task) task = observe();
    });
    return async () => {
      observer.close();
      shutdown.abort();
      try { await task; await retest; }
      finally {
        offRead?.();
        try { await parent?.dispose(); }
        finally { unregister?.(); unregister = undefined; }
      }
    };
  });
}
