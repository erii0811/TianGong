import { createTrials } from './trials.mjs';
import { portable } from './recipes.mjs';
import { randomUUID } from 'node:crypto';
import { digest as agentDigest } from '../engineering/ledger.mjs';
import { lstatSync } from 'node:fs';
import { relative } from 'node:path';
import { boundWorkspace, physicalRoot, workspaceOf } from '../host/workspaces.mjs';
import { conflict, digest, invalid } from '../memory/asset-ledger.mjs';
import { evolutionFor } from '../memory/evolution.mjs';
import { createMemoryError, MEMORY_ERROR_CODES as ERR } from '../memory/types.mjs';
import { library, namespace, permissionChange, prepare, version } from './versions.mjs';

function service(ctx, name) {
  try { return ctx?.get?.(name) ?? ctx?.[name]; } catch { return undefined; }
}

function scopeFor(ctx, root, agentId) {
  const agents = service(ctx, 'agents');
  const candidates = agentId ? [agents?.get?.(agentId)] : agents?.list?.() ?? [];
  const available = candidates.filter(agent => {
    try {
      return agent?.id && agent.session?.id === agent.id && (!agentId || agent.id === agentId)
        && agent.session.header && !agent.session.header.parentSessionId && !agent.session.header.isSeeded
        && agent.session.header.origin !== 'subagent' && !(agent.session.header?.delegationDepth > 0)
        && workspaceOf(ctx, agent.session) === root;
    } catch { return false; }
  });
  if (available.length !== 1) return null;
  const agent = available[0];
  // Host 的 register 会进入全局层。只使用 Agent 自己的 Cordis 作用域。
  if (!agent.ctx || agent.ctx === ctx || agent.scope?.ctx !== agent.ctx) return null;
  const skills = service(agent.ctx, 'skills');
  return typeof skills?.get === 'function' && typeof skills.register === 'function' ? { agent, skills } : null;
}

function definition(item) {
  return {
    name: namespace + item.name, description: item.description, content: item.body,
    source: 'tiangong-dsh', provider: 'runtime', invocation: { modelInvocable: false, userInvocable: true },
    metadata: { version: item.id, registration: randomUUID() },
  };
}

async function verify(handle, signal) {
  const { agent, skills, root, entry } = handle;
  const options = { cwd: root, scope: agent, signal };
  if (typeof skills.snapshot === 'function' && !(await skills.snapshot(options))?.complete) throw conflict();
  const actual = await skills.get(entry.name, options);
  if (actual?.name !== entry.name || actual.metadata?.registration !== entry.metadata.registration
    || actual.metadata?.version !== entry.metadata.version || actual.content !== entry.content
    || actual.description !== entry.description || actual.provider !== entry.provider || actual.source !== entry.source
    || actual.invocation?.modelInvocable !== false || actual.invocation?.userInvocable !== true) throw conflict();
  const global = await skills.get(entry.name, { cwd: root, signal });
  if (global?.metadata?.registration === entry.metadata.registration || handle.automatic && global) throw conflict();
}

export function createSkillService({ ctx, store, dshHome, defaultWorkspaceRoot, now=Date.now, enabled=()=>true } = {}) {
  const active = new Map();
  // Do not expose session IDs or reuse an approval for a replacement agent with the same ID.
  const scopeIds = new WeakMap();
  const approvalKey = (state, agent, workspace) => digest([workspace, scopeIds.get(agent),
    state.bindings.map(b => [b.name, b.id, b.operation, b.enabled]), state.intent?.operation ?? null]);
  function targets(root) {
    const result=[];
    for (const agent of service(ctx,'agents')?.list?.() ?? []) {
      if (!agent?.id || agent.status!=='idle' || scopeFor(ctx,root,agent.id)?.agent!==agent) continue;
      if (!scopeIds.has(agent)) scopeIds.set(agent,randomUUID());
      result.push({key:scopeIds.get(agent),label:agentDigest(agent.id).slice(0,16),agent});
    }
    return result;
  }
  function selected(root,payload) {
    if (payload.scopeKey === undefined) return scopeFor(ctx,root,payload.agentId);
    if (payload.agentId !== undefined) throw conflict();
    const row=targets(root).find(x=>x.key===payload.scopeKey);
    return row ? scopeFor(ctx,root,row.agent.id) : null;
  }
  const lifecycle = new AbortController();
  let queue = Promise.resolve();

  function project(payload, signal, write, internal=false) {
    if (signal.aborted) throw createMemoryError(ERR.CANCELLED, '技能操作已取消。');
    const root = boundWorkspace(ctx, payload, {allowSession:internal}) ?? physicalRoot(
      typeof defaultWorkspaceRoot === 'function' ? defaultWorkspaceRoot() : defaultWorkspaceRoot);
    if (payload.workspaceRoot !== undefined && root !== payload.workspaceRoot
      && (!root || !payload.workspaceRoot || relative(root, payload.workspaceRoot))) throw conflict();
    const readOnly = !root || Boolean(store?.readOnly) || store?.backend === 'initializing';
    if (write && (readOnly || (!payload.workspaceRoot && !payload.workspaceId))) {
      throw createMemoryError(ERR.READ_ONLY, '技能库为只读或工作区不可用。');
    }
    if (!root) return { root, readOnly };
    const st = lstatSync(root, { bigint: true });
    const workspace = digest([root, String(st.dev), String(st.ino), String(st.birthtimeNs)]);
    return { root, workspace, readOnly };
  }

  function release(key) {
    const handle = active.get(key);
    if (!handle) return;
    handle.off();
    active.delete(key);
    handle.unsubscribe?.();
  }

  // 安装后从目标作用域读回完整定义及本次注册随机标识，空 disposer 不能冒充成功。
  async function mount(key, target, root, item, signal) {
    const entry = definition(item);
    const off = target.skills.register(structuredClone(entry));
    if (typeof off !== 'function') throw conflict();
    const handle = { ...target, entry, root, off, grant:item.recipe?.grant, automatic:!!item.recipe };
    active.set(key, handle);
    try {
      handle.unsubscribe = ctx.on('session/event', (session, event) => {
        if (session?.id === handle.agent.id && ['workspace-root/change', 'working-directory/change'].includes(event?.type)
          && active.get(key) === handle) release(key);
      });
      if (typeof handle.unsubscribe !== 'function') throw conflict();
      await verify(handle, signal);
      if (active.get(key) !== handle) throw conflict();
    } catch (error) {
      if (active.get(key) === handle) release(key);
      throw error;
    }
  }

  // 宿主回读会让出执行权。其他 Host 可以在等待期间撤回授权或切换绑定。
  // 在最后一次 await 后复验整批挂载，避免先核实的条目在后续回读时过期。
  function stillMounted(key,handle,signal) {
    if (active.get(key)!==handle) return false;
    try {
      if (scopeFor(ctx,handle.root,handle.agent.id)?.agent!==handle.agent) throw conflict();
      const info=project({workspaceRoot:handle.root,sessionId:handle.agent.id},signal,true,true);
      if (!key.startsWith(info.workspace+':')) throw conflict();
      const state=library(dshHome,info.workspace).read();
      const item=version(state,handle.entry.metadata.version);
      if (!item || !state.bindings.some(b=>b.enabled && b.id===item.id)
          || (handle.automatic && !trials.allowed(state,item))) throw conflict();
      const tools=service(handle.agent.ctx,'tools');
      if (item.tools.some(name=>!tools?.get?.(name,handle.agent))) throw conflict();
      return true;
    } catch {
      if (active.get(key)===handle) release(key);
      return false;
    }
  }

  async function overview(state, projectInfo, payload, signal) {
    const { root, workspace, readOnly } = projectInfo;
    const target = selected(root,payload);
    const scopes=targets(root).map(({key,label})=>({key,label}));
    const verified = new Set(), checked=[];
    for (const binding of state.bindings) {
      const key = workspace + ':' + binding.name;
      const handle = active.get(key);
      if (!handle) continue;
      try {
        const item=version(state,binding.id);
        if (item?.recipe && (!trials.allowed(state,item) || readOnly)) throw conflict();
        if (handle.entry.metadata.version !== binding.id || !binding.enabled
          || scopeFor(ctx, root, handle.agent.id)?.agent !== handle.agent) throw conflict();
        await verify(handle, signal);
        checked.push({key,handle,id:binding.id});
      } catch {
        if (active.get(key)===handle) release(key);
        if (signal.aborted) throw conflict();
      }
    }
    for (const {key,handle,id} of checked) {
      if (stillMounted(key,handle,signal)) verified.add(id);
    }
    const versions = state.versions.map(entry => {
      const binding = state.bindings.find(row => row.name === entry.name);
      const current = binding?.id === entry.id;
      const status = state.rejected.includes(entry.id) ? 'rejected' : !entry.licensed ? 'unlicensed'
        : entry.conflicts.length ? 'conflict' : verified.has(entry.id) ? 'active'
          : current || state.bindings.some(row => row.rollbackId === entry.id) ? 'inactive'
            : entry.parentId !== (binding?.id ?? '') ? 'conflict' : 'draft';
      const { upstream, recipe, ...rest } = entry;
      const mounted=verified.has(entry.id) && active.get(workspace+':'+entry.name);
      return { ...rest, status, current, portable:portable(entry),
        ...(recipe && {auto:trials.status(state,entry,current,!!mounted,!!mounted && target?.agent===mounted.agent)}), rollbackId: current ? binding.rollbackId : '',
        mountedIn: mounted ? agentDigest(mounted.agent.id).slice(0,16) : null,
        conflicts: status === 'conflict' && !entry.conflicts.length ? ['changed-parent'] : entry.conflicts,
        interrupted: state.intent?.id === entry.id };
    });
    return { workspaceRoot: root, readOnly, versions, scopes,
      automation:trials.automation(state,projectInfo,approvalKey(state,target?.agent,workspace)),
      activeScope: target && scopeIds.get(target.agent),
      target: approvalKey(state, target?.agent, workspace),
      nativeAvailable: Boolean(target && target.agent.status==='idle' && typeof ctx?.on === 'function'),
      interrupted: Boolean(state.intent) };
  }

  async function decide(state, commit, unchanged, info, payload, signal, guard) {
    const { root, workspace } = info;
    const { id, action } = payload;
    const row = version(state, id);
    if (!row || payload.confirmed !== true || !['publish', 'rollback', 'disable', 'reject'].includes(action)) throw invalid();
    const { name } = row;
    const binding = state.bindings.find(item => item.name === name);
    const prior = version(state, binding?.id);
    const key = workspace + ':' + name;
    if (state.intent && (action !== 'disable' || state.intent.name !== name)) throw conflict();
    if (payload.viaRpc && (action === 'disable' || action === 'reject')
      && approvalKey(state, selected(root,payload)?.agent, workspace)!==payload.selectedKey) throw conflict();
    if (action === 'reject') {
      if (binding?.id === id || binding?.rollbackId === id || state.rejected.includes(id)) throw conflict();
      state.rejected.push(id);
      commit();
      return { id, status: 'rejected' };
    }
    if (action === 'disable') {
      if (binding?.id !== id && state.intent?.id !== id) throw conflict();
      release(key);
      if (binding) Object.assign(binding, { enabled: false, operation: randomUUID() });
      state.intent = null;
      commit();
      if (row.recipe) await trials.withdraw(workspace,id);
      return { id, status: 'inactive' };
    }
    const rollback = action === 'rollback';
    const next = rollback ? version(state, binding?.rollbackId) : row;
    if ((next?.recipe || prior?.recipe) && !guard) throw conflict();
    if (!next?.licensed || next.conflicts.length || state.rejected.includes(next.id)
      || (rollback ? binding?.id !== id : id !== binding?.id && row.parentId !== (binding?.id ?? ''))) throw conflict();
    if (permissionChange(prior, next) && payload.confirmPermissions !== true) throw invalid();
    const target = selected(root,payload);
    if (!target || typeof ctx.on !== 'function'
      || ((payload.viaRpc || payload.selectedKey!==undefined)
        && (!scopeIds.has(target.agent) || approvalKey(state,target.agent,workspace)!==payload.selectedKey))) throw conflict();
    const check = item => {
      unchanged();
      guard?.(item);
      if (project(guard?{...payload,sessionId:target.agent.id}:payload, signal, true, !!guard).workspace !== workspace || target.agent.status !== 'idle'
        || selected(root,payload)?.agent !== target.agent) throw conflict();
      const registry = service(target.agent.ctx, 'tools');
      if (item.tools.some(tool => !registry?.get?.(tool, target.agent))) throw conflict();
      if (item.feedbackProof) {
        const proof = evolutionFor(dshHome, root).proof(item.feedbackProof.fingerprint, 'project');
        if (proof.evidence !== item.feedbackProof.evidence) throw conflict();
      }
    };
    check(next);
    const previous = active.get(key);
    if (previous) {
      if (previous.agent !== target.agent || previous.entry.metadata.version !== prior?.id) throw conflict();
      await verify(previous, signal);
      check(next);
      if (next.id === prior.id) return { id, status: 'active' };
    } else if (await target.skills.get(namespace + name, { cwd: root, scope: target.agent, signal })) throw conflict();
    check(next);
    state.intent = { operation: randomUUID(), name, id: next.id, oldId: prior?.id ?? '', action };
    commit();
    try {
      // DSH 只提供逐项注销/注册。切换期间短暂不可用，空闲范围之外禁止切换。
      if (previous) release(key);
      check(next);
      await mount(key, target, root, next, signal);
      check(next);
      state.bindings = state.bindings.filter(item => item.name !== name);
      state.bindings.push({ name, id: next.id, enabled: true, agent: digest(target.agent.id),
        rollbackId: next.id === prior?.id ? binding.rollbackId : prior?.id ?? '',
        approvedAt: Date.now(), operation: state.intent.operation });
      state.intent = null;
      if (state.pendingTrial===next.id) delete state.pendingTrial;
      commit();
      return { id: next.id, status: 'active' };
    } catch {
      release(key);
      // 未确认落盘时只认仍匹配的旧清单，绝不通过回滚绕过已经收紧的工具权限。
      if (state.intent) {
        if (previous) {
          check(prior);
          await mount(key, target, root, prior, signal);
          try { check(prior); } catch (error) { release(key); throw error; }
        }
        state.intent = null;
        commit();
      }
      throw conflict();
    }
  }

  const trials=createTrials({dshHome,now,enabled,active,release,verify,selected,project,decide,approvalKey});
  function suspend(agent) {
    for (const [key,h] of active) {
      if (agent ? h.agent===agent : h.automatic) release(key);
    }
  }
  // skills/change 是目录失效信号。排在当前挂载事务之后，合并同批重复通知。
  let refreshing;
  function refresh() {
    if (refreshing || lifecycle.signal.aborted) return refreshing;
    refreshing=queue.then(async()=>{
      refreshing=undefined;
      const signal=AbortSignal.any([lifecycle.signal,AbortSignal.timeout(10000)]);
      const checked=[];
      for (const [key,h] of [...active]) {
        if (!stillMounted(key,h,signal)) continue;
        try {
          await verify(h,signal);
          checked.push([key,h]);
        } catch { if (active.get(key)===h) release(key); }
      }
      for (const [key,h] of checked) stillMounted(key,h,signal);
    }).catch(()=>{});
    queue=refreshing;
    return refreshing;
  }
  function run(method, payload = {}, callerSignal) {
    const perform = async () => {
      const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10_000), ...(callerSignal ? [callerSignal] : [])]);
      await store?.ready?.();
      const internal=['observe','reconcile','hint','inspect'].includes(method);
      const input=internal?{workspaceRoot:payload.workspaceRoot,sessionId:payload.session.id}:payload;
      const info = project(input, signal, method !== 'overview',internal);
      const check=()=>{
        if (signal.aborted || internal && !payload.check() ||
          project(input,signal,true,internal).workspace!==info.workspace) throw conflict();
      };
      if (!info.root) return { workspaceRoot: '', readOnly: true, versions: [], nativeAvailable: false };
      const ledger = library(dshHome, info.workspace);
      if (method==='inspect') {
        check();
        return trials.inspect(ledger.read(),info,payload.session);
      }
      if (method === 'overview') return overview(ledger.read(), info, payload, signal);
      if (method==='hint') {
        check();
        const state=ledger.read();
        return trials.hint({state,info,payload,signal,check:()=>{
          check();
          if (digest(state)!==digest(ledger.read())) throw conflict();
        }});
      }
      if (method==='reconcile') {
        const state=ledger.read();
        if (!state.pendingTrial && !state.samples?.length && !state.bindings.some(b=>b.enabled)) return;
      }
      return ledger.transact((state, commit, unchanged) => {
        if (internal || method==='manage') {
          check();
          return trials[method]({state,info,payload,commit,unchanged,signal,check:()=>{unchanged();check();}});
        }
        if (method === 'decide') return decide(state, commit, unchanged, info, payload, signal);
        const evidence = payload.fingerprint === undefined ? null
          : evolutionFor(dshHome, info.root).proof(payload.fingerprint, 'project');
        const entry = prepare(state, payload, evidence);
        if (state.versions.some(v=>v.recipe && v.name===entry.name)) throw conflict();
        state.versions.unshift(entry);
        commit();
        return { version: entry };
      });
    };
    const result = queue.then(perform).catch(error => {
      if (Object.values(ERR).includes(error?.code)) throw error;
      throw conflict();
    });
    queue = result.catch(() => {});
    return result;
  }

  return {
    overview: (payload, signal) => run('overview', payload, signal),
    draft: (payload, signal) => run('draft', payload, signal),
    decide: (payload, signal) => run('decide', payload, signal),
    manage: (p,s) => run('manage',p,s),
    observe: (p,s) => run('observe',p,s),
    inspect: (p,s) => run('inspect',p,s),
    reconcile: (p,s) => run('reconcile',p,s),
    hint: (p,s) => [...active.values()].some(h=>h.automatic && h.agent.session===p.session)
      ? run('hint',p,s).catch(()=>{
        for (const [key,h] of active) if (h.automatic && h.agent.session===p.session) release(key);
        return '';
      }) : '',
    suspend,refresh,
    async dispose() {
      lifecycle.abort();
      for (const key of [...active.keys()].reverse()) {
        try { release(key); } catch { /* 继续清理其余作用域 */ }
      }
      await queue;
      if (active.size) throw conflict();
    },
  };
}
