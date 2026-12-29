/** 原生回合内只暂存判断所需的信息。工作区变化、停用和撤销均不重放用户消息。 */
import { resolve } from 'node:path';
import { workspaceOf, physicalRoot } from '../host/workspaces.mjs';
import { testCommand } from '../engineering/evidence.mjs';
import { passingCount } from '../engineering/observers.mjs';
import { getMemorySettings } from './store-access.mjs';
import { assetLedger, digest, conflict } from './asset-ledger.mjs';
import { sourceRoot } from './review.mjs';
import { explicitIntent, userText } from './intent.mjs';

const hash = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const transient = new Set(['EBUSY','EAGAIN','EMFILE','ENFILE']);
function verify(rows) {
  if (!Array.isArray(rows) || rows.length > 1024 || rows.some(row =>
    !hash(row.event) || !hash(row.version) || !['project','global'].includes(row.scope)
    || !['saved','known','protected','pending','blocked','tool'].includes(row.result))) throw conflict();
}
function service(ctx,name) {
  try { return ctx.get ? ctx.get(name) : ctx[name]; } catch { return null; }
}

function local(ctx, session) {
  if (!session?.id || !session.header || session.header.delegationDepth || session.header.origin === 'subagent'
    || session.header.parentSessionId || session.header.isSeeded) return '';
  const sessions = service(ctx,'sessions'), agents = service(ctx,'agents');
  const registered = agents?.get?.(session.id)?.session ?? sessions?.get?.(session.id);
  return registered === session ? workspaceOf(ctx,session) : '';
}

function testResult(exec, root, command, result) {
  const v = result?.value;
  if (exec.signal?.aborted || exec.host || exec.arguments?.run_in_background
    || testCommand(exec.arguments?.command) !== command
    || (exec.arguments.workdir && physicalRoot(resolve(root,exec.arguments.workdir)) !== root)
    || !v || v.kind !== 'foreground' || v.timedOut !== false || v.aborted !== false || v.signal != null
    || v.stopped || v.sandbox?.denied || v.sandbox?.runnerFailed || physicalRoot(v.cwd) !== root
    || result.cancelled || result.error || v.stdout?.truncated !== false || v.stderr?.truncated !== false) return '';
  if (typeof v.stdout.text !== 'string' || typeof v.stderr.text !== 'string'
    || v.stdout.text.length+v.stderr.text.length > 524288) return '';
  if (passingCount(command,root,result)>0) return 'success';
  if (Number.isSafeInteger(v.exitCode) && v.exitCode>0 && v.exitCode<126
    && /(?:^|\n)(?:[ℹ#] fail [1-9]|not ok \d|FAIL\b|FAILED\b|test result: FAILED)|\b[1-9]\d* failed\b/m
      .test([v.stdout.text,v.stderr.text].join('\n').slice(0,524288))) return 'failure';
  return '';
}

function resultDigest({value}) {
  return digest([value.exitCode,value.stdout.text,value.stderr.text]);
}

export function createLearning(ctx,{store,dshHome,review,logger,tracker,onStep,fence}) {
  const active = new WeakMap(), calls = new WeakMap(), pending = new Set();
  const lifetime = new AbortController();
  const tails = new Map();
  const enabled = () => !lifetime.signal.aborted && !store?.readOnly && getMemorySettings(store).enabled !== false;
  const current = state => enabled() && active.get(state.session) === state
    && state.turn === tracker.getActiveTurn(state.session) && (!state.fence || state.fence())
    && state.root === local(ctx,state.session) && state.identity === sourceRoot({workspaceRoot:state.root});
  const forExec = exec => {
    const session = exec?.agent?.session ?? exec?.session ?? service(ctx,'sessions')?.get?.(exec?.sessionId);
    return active.get(session);
  };

  function event(session,entry) {
    if (!entry || !session) return;
    if (['turn/end','workspace-root/change','working-directory/change'].includes(entry.type)) {
      active.delete(session);
      return;
    }
    if (entry.type === 'turn/start') {
      active.delete(session);
      const turn = entry.data?.turn;
      if (!enabled() || !Number.isSafeInteger(turn) || turn<0) return;
      const root = local(ctx,session);
      if (root) active.set(session,{ session,root,turn,fence:fence?.(session,root),identity:sourceRoot({workspaceRoot:root}),
        tests:new Map(), attempts:new Map(), running:new Set(), overlap:new Set(), seen:new Set(), save:'', sealed:false });
      return;
    }
    const state = active.get(session);
    if (!state || state.sealed || entry.type !== 'user/message') return;
    const text = userText(entry,state.turn);
    if (!text || !current(state)) return;
    const message = entry.data.message ?? entry.data;
    const event = digest([state.identity,session.id,session.header.createdAt,message.id]);
    const version = digest(text);
    if (state.event && (event !== state.event || state.version !== version)) {
      // 同轮多条输入可能撤销前文。无可靠边界时不选择其中一条。
      state.ambiguous = true;
      state.intent = null;
    } else if (!state.event) {
      Object.assign(state,{ event,version,messageId:message.id,intent:explicitIntent(text) });
    }
  }

  // 晚到或重投的回执不能改变另一个项目或回合的补记。预执行拒绝没有 begin，
  // 仍要在首次看到该执行对象时绑定当时的回合，保留拒绝即停止的语义。
  const saveOwners = new WeakMap();
  function saveOwner(exec) {
    const state = forExec(exec);
    if (!saveOwners.has(exec)) saveOwners.set(exec,state);
    return saveOwners.get(exec)===state ? state : undefined;
  }
  function saveResult(exec,code) {
    const state = saveOwner(exec);
    if (!state || state.sealed || state.save === 'blocked' || state.save === 'tool') return;
    if (code === 'saved') { state.save = 'tool'; return; }
    state.save = transient.has(code) && state.save === 'attempt' && state.attempt === exec
      && state.callId === exec.callId && !exec.signal?.aborted ? 'transient' : 'blocked';
  }

  function begin(exec) {
    const state = exec?.name==='memory_save' ? saveOwner(exec) : forExec(exec);
    if (!state || !state.event || state.sealed || !current(state)) return;
    if (exec.name === 'memory_save') {
      if ((!state.save || state.save === 'retry') && exec.callId) {
        Object.assign(state,{save:'attempt',attempt:exec,callId:exec.callId});
      } else if (state.save !== 'tool') state.save = 'blocked';
      return;
    }
    if (!['bash','pwsh'].includes(exec.name) || !exec.callId || exec.host || exec.signal?.aborted
        || exec.arguments?.run_in_background || state.seen.size >= 16 || state.seen.has(exec.callId)) return;
    const command = testCommand(exec.arguments?.command);
    if (!command || exec.arguments.workdir && physicalRoot(resolve(state.root,exec.arguments.workdir)) !== state.root) return;
    if (state.running.has(command)) {
      state.overlap.add(command);
      state.tests.delete(command);
    }
    state.attempts.set(command,(state.attempts.get(command)??0)+1);
    state.running.add(command);
    state.seen.add(exec.callId);
    calls.set(exec,{state,command,callId:exec.callId,name:exec.name});
  }

  function capture(exec,result) {
    const call = calls.get(exec);
    if (!call) return;
    call.outcome = testResult(exec,call.state.root,call.command,result);
    if (call.outcome) call.summary = resultDigest(result);
  }

  function final(exec,result) {
    if (exec?.name === 'memory_save') {
      const state = saveOwner(exec);
      if (!state || state.sealed || state.save==='tool' || state.save==='blocked') return;
      // 预执行拒绝不经过 execute。只有同一次真实瞬态错误的终态才允许补记。
      const retry = state.save==='transient' && exec===state.attempt && exec.callId===state.callId
        && result?.isError===true && !exec.signal?.aborted && !result.cancelled
        && !result.error?.info && !result.value?.saved;
      state.save = retry ? 'retry' : 'blocked';
      delete state.attempt;
      return;
    }
    const call = calls.get(exec);
    calls.delete(exec);
    if (!call) return;
    call.state.running.delete(call.command);
    if (!call.outcome || call.state.overlap.has(call.command)) return;
    const {state,command,callId,name,outcome} = call;
    if (state.sealed || state !== forExec(exec) || exec.callId !== callId || name !== exec.name
      || !current(state) || outcome !== testResult(exec,state.root,command,result)
      || call.summary !== resultDigest(result)) return;
    const chain = state.tests.get(command) ?? {attempts:0};
    delete chain.bound;
    chain.attempts++;
    if (outcome === 'failure') chain.failed = callId;
    Object.assign(chain,{outcome,callId});
    state.tests.set(command,chain);
    return chain;
  }

  async function settle({agent,turn,signal}) {
    const state = active.get(agent?.session);
    if (!state || state.sealed || agent.id !== state.session.id || !state.event || turn !== state.turn
      || signal?.aborted || !current(state)) return;
    state.sealed = true;
    const abort = signal ? AbortSignal.any([signal,lifetime.signal]) : lifetime.signal;
    const check = () => !abort.aborted && current(state);
    await store.ready?.();
    if (!check()) return;
    const {root:workspaceRoot,identity,event,intent} = state;
    if (intent && !state.ambiguous) {
      const ledger = assetLedger(dshHome,'learning',identity,()=>[],verify);
      await ledger.transact(async (rows,commit) => {
        if (!check() || rows.some(row=>row.event === event)) return;
        const {scope,topic,body,correction} = intent;
        const version = digest([scope,topic,body]);
        let result = state.save === 'tool' ? 'tool' : 'blocked';
        if (!state.save || state.save === 'retry') {
          result = await review.remember({workspaceRoot,identity,...intent,check,
            source:(correction?'用户纠正':'用户偏好')+' · '+digest([event,version])},abort);
        }
        if (!check()) return;
        rows.unshift({event,scope,version,result});
        rows.length = Math.min(rows.length,1024);
        commit();
      });
    }
    for (const [command,chain] of state.tests) {
      if (!check()) break;
      if (state.running.has(command) || state.overlap.has(command)) continue;
      // 无工程任务编号时用同会话标识约束独立性，另用用户事件保留跨轮观测。
      const step={workspaceRoot,check,taskRef:digest([event,command]),runRef:digest([identity,state.session.id,command]),
        sourceEventRef:digest([event,chain.failed,chain.callId]),command,...chain};
      // A locked proposal ledger must not suppress a failed trial. Never count success
      // when collection was incomplete. Keep other commands in the turn independent.
      let recorded=false;
      try { await review.recordStep(step,abort); recorded=true; }
      catch { safe(()=>logger?.warn?.('[tiangong] Test observation unavailable.'))(); }
      const attempts=state.attempts.get(command);
      if (onStep && check() && !state.ambiguous && (recorded || attempts!==1 || chain.outcome==='failure')) {
        try {
          await onStep({...step,session:state.session,taskRef:chain.bound??step.taskRef,attempts,
            messageId:state.messageId,textDigest:state.version},abort);
        } catch { safe(()=>logger?.warn?.('[tiangong] Trial observation unavailable.'))(); }
      }
    }
  }

  function safe(fn) {
    return (...args) => { try { return fn(...args); } catch { /* 缺证不学习，原工具照常返回。 */ } };
  }
  return {
    event:safe(event),
    prepare:safe(exec=>{if (exec?.name==='memory_save') saveOwner(exec);}),
    begin:safe(begin), capture:safe(capture), final:safe(final), saveResult:safe(saveResult),
    end(input) {
      const state = active.get(input?.agent?.session);
      if (!state || state.sealed || (!state.intent && !state.tests.size)) return;
      // 同一项目多个主会话可以同时结束。按物理根排序，不能让第二个回合在文件锁上静默失败。
      const key = state.identity;
      const task = (tails.get(key) ?? Promise.resolve()).then(()=>settle(input))
        .catch(()=>{
          if (!lifetime.signal.aborted) safe(()=>logger?.warn?.('[tiangong] Memory observation could not be recorded.'))();
        }).finally(()=>{
          if (tails.get(key) === task) tails.delete(key);
          pending.delete(task);
        });
      tails.set(key,task);
      pending.add(task);
      return task;
    },
    dispose() {
      lifetime.abort();
      return Promise.allSettled([...pending]);
    },
  };
}
