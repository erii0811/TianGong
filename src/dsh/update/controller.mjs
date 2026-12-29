import { isAbsolute, resolve } from 'node:path';
import { registerTiangongRpc } from '../rpc/carrier.mjs';
import { PACKAGE_NAME } from '../shared/constants.mjs';
import { acquire, ensure, snapshot, stage } from './storage.mjs';
import { fetchUpdate } from './feed.mjs';

const day = 86_400_000;
const invalid = () => ({ ok: false, error: { code: 'tiangong/update-blocked', message: 'Update request blocked.' } });
function matches(row, item) {
  return row?.name === PACKAGE_NAME && row.source?.startsWith('link:') && isAbsolute(row.source.slice(5)) &&
    resolve(row.source.slice(5)) === item.path && row.version === item.version &&
    row.installed && row.removable && row.availability === 'profile' &&
    !Object.keys(row.overrides ?? {}).length;
}

async function installed(manager) {
  const rows = await manager.listBundles({ names: [PACKAGE_NAME] });
  ensure(Array.isArray(rows) && rows.length <= 1 && (!rows.length || rows[0]?.name === PACKAGE_NAME));
  return rows[0];
}

function health(ctx, version) {
  const answers = [];
  ctx.emit('tiangong-dsh/update-ready', answer => answers.push(answer));
  ensure(answers.length === 1 && answers[0].version === version && typeof answers[0].busy === 'boolean');
  return !answers[0].busy;
}

function idle(ctx) {
  const agents = ctx.get('agents')?.list();
  return Array.isArray(agents) && agents.every(a => a?.status === 'idle' &&
    Array.isArray(a.inbox?.nextStep) && Array.isArray(a.inbox?.nextTurn) &&
    !a.inbox.nextStep.length && !a.inbox.nextTurn.length);
}

async function applied(promise) {
  const result = await promise;
  ensure(result?.application === 'applied' && result.changed === true);
}

// 策略在构建独立控制器时固定。测试可替换传输，不存在网络、路径或信任配置 RPC。
export function controller(ctx, policy, { request, startup = 5000, schedule = setTimeout, cancel = clearTimeout } = {}) {
  // 插件管理器可能在当前 Cordis 插件之后才挂载。一次事务使用同一服务实例。
  let manager;
  const stop = new AbortController();
  const store = acquire(policy);
  let state = store.state, current = null, running, timer, closed = false;
  const limited = () => state.retryAt > Date.now();
  let status = state.switching ? 'recovery' : !state.enabled ? 'disabled' : state.pending ? 'pending'
    : limited() ? 'limited' : 'idle';
  const save = patch => {
    const next = { ...state, ...patch };
    store.save(next);
    state = next;
  };
  const view = () => ({ enabled: state.enabled, channel: state.channel, status, current,
    target: state.pending?.envelope.statement.version ?? null, lastCheck: state.lastCheck });
  const active = () => snapshot(policy, state.active);
  const trust = () => ({ current, channel: state.channel });
  const candidate = () => snapshot(policy, state.pending, trust());
  const ready = async item => {
    const row = await installed(manager);
    ensure(matches(row, item) && row.enabled);
    return health(ctx, item.version);
  };
  const install = async read => {
    ensure(!await installed(manager));
    const item = read();
    await applied(manager.installBundle(item.path, { enabled: true }));
    await ready(item);
  };

  // 从任一中断点回到已接受的包。只移除能精确绑定到本次事务的候选。
  async function recover() {
    status = 'recovery';
    const old = active();
    const row = await installed(manager);
    if (row && !matches(row, old)) {
      const failed = snapshot(policy, state.pending);
      ensure(matches(row, failed) && idle(ctx));
      await applied(manager.removeBundle(PACKAGE_NAME));
    }
    if (!row || !matches(row, old)) {
      await install(active);
    }
    await ready(active());
    current = old.version;
    save({ switching: false, rejected: state.pending.envelope.statement.sha256, pending: null });
    status = 'rolled-back';
  }

  async function applyPending() {
    status = 'pending';
    if (!idle(ctx) || !await ready(active())) return;
    const next = candidate();
    stop.signal.throwIfAborted();
    // 同步设置栅栏，随后二次读取 agent、RPC、进程和安装目录，消除等待期间的状态变化。
    save({ switching: true });
    status = 'applying';
    try {
      if (!await ready(active()) || !idle(ctx)) {
        save({ switching: false });
        status = 'pending';
        return;
      }
      candidate();
      stop.signal.throwIfAborted();
      await applied(manager.removeBundle(PACKAGE_NAME));
      stop.signal.throwIfAborted();
      ensure(idle(ctx));
      await install(candidate);
      stop.signal.throwIfAborted();
      candidate();
      save({ active: state.pending, pending: null, switching: false, rejected: null });
      current = next.version;
      status = 'updated';
    } catch {
      await recover();
    }
  }

  async function tick() {
    manager = ctx.get('pluginManager');
    ensure(manager && ctx.get('hmr') && typeof ctx.emit === 'function');
    if (state.switching) return recover();
    if (!state.enabled) return;
    if (!state.pending && limited()) { status = 'limited'; return; }
    const old = active();
    current = old.version;
    await ready(old);
    if (state.pending) {
      try { candidate(); } catch {
        save({ pending: null });
        status = 'failed';
        return;
      }
    } else {
      status = 'checking';
      save({ lastCheck: Date.now(), retryAt: null });
      const result = await fetchUpdate({ ...trust(), keys: policy.keys, request, signal: stop.signal });
      stop.signal.throwIfAborted();
      if (!result) { status = 'current'; return; }
      if (result.envelope.statement.sha256 === state.rejected) { status = 'blocked'; return; }
      save({ pending: stage(policy, result, trust()) });
    }
    await applyPending();
  }

  const arm = delay => {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
    if (!closed && (state.enabled || state.switching)) {
      const wait = !state.switching && !state.pending && limited() ? state.retryAt - Date.now() : delay;
      timer = schedule(run, Math.min(day, Math.max(0, wait)));
      timer?.unref?.();
    }
  };
  function run() {
    if (closed || running) return running;
    running = Promise.resolve().then(tick).catch(error => {
      if (status === 'checking' && error?.code === 'UPDATE_LIMIT' && Number.isSafeInteger(error.retryAt)) {
        status = 'limited';
        try { save({ retryAt: error.retryAt }); } catch { status = 'failed'; }
        return;
      }
      status = state.switching ? 'recovery' : status === 'checking' ? 'failed' : 'blocked';
    }).finally(() => {
      running = undefined;
      arm(status === 'pending' || status === 'recovery' ? 60_000 : day);
    });
    return running;
  }

  function rpc(method, payload, signal) {
    if (closed || !payload || typeof payload !== 'object' || Array.isArray(payload) || signal?.aborted) return invalid();
    const count = Object.keys(payload).length;
    if (method === 'updates.status' && !count) return view();
    if (running || state.switching || payload.confirmed !== true) return invalid();
    if (method === 'updates.configure' && count === 3 && typeof payload.enabled === 'boolean'
      && ['stable','rc'].includes(payload.channel)) {
      save({ enabled: payload.enabled, channel: payload.channel, pending: null });
      status = !state.enabled ? 'disabled' : limited() ? 'limited' : 'idle';
      arm(startup);
    } else if (method === 'updates.check' && count === 1 && state.enabled) {
      if (limited()) return view();
      status = 'checking';
      run();
    } else return invalid();
    return view();
  }

  const off = [];
  async function dispose() {
    if (closed) return;
    closed = true;
    stop.abort();
    arm(0);
    try { await running; }
    finally {
      for (const remove of off.reverse()) {
        try { typeof remove === 'function' ? remove() : remove?.dispose?.(); } catch { /* continue cleanup */ }
      }
      store.close();
    }
  }
  try {
    off.push(ctx.on('tools/pre-execute', async (_, next) => {
      const deny = { kind: 'deny', reason: '天工正在切换版本或恢复，工具已暂停。' };
      if (state.switching) return deny;
      const result = await next?.();
      return state.switching && !['cancel','deny'].includes(result?.kind) ? deny : result;
    }));
    off.push(ctx.on('tiangong-dsh/update-freeze', freeze => { if (state.switching) freeze(); }));
    off.push(registerTiangongRpc(ctx, '/updates', rpc));
    arm(state.switching ? 0 : startup);
    return { run, view, rpc, dispose };
  } catch (error) { void dispose(); throw error; }
}
