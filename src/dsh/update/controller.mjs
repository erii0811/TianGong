import { isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { registerTiangongRpc } from '../rpc/carrier.mjs';
import { PACKAGE_NAME } from '../shared/constants.mjs';
import { acquire, ensure, primaryTree, snapshot, stage, verifyInstalled } from './storage.mjs';
import { fetchUpdate } from './feed.mjs';
import { jobInventory } from '../shared/job-inventory.mjs';

const day = 86_400_000;
const invalid = () => ({ ok: false, error: { code: 'tiangong/update-blocked', message: 'Update request blocked.' } });
function sourceId(row) {
  ensure(row?.name === PACKAGE_NAME && row.installed && row.removable && row.availability === 'profile' &&
    !Object.keys(row.overrides ?? {}).length && typeof row.source === 'string' &&
    row.source.startsWith('file:') && isAbsolute(row.source.slice(5)) && row.source.endsWith('.tgz'));
  // The original download can have moved. Never read, remove or reinstall from this path.
  return createHash('sha256').update(resolve(row.source.slice(5))).digest('hex');
}

function matches(row, item, policy) {
  if (row?.name !== PACKAGE_NAME || row.version !== item.version || !row.installed || !row.removable ||
    row.availability !== 'profile' || Object.keys(row.overrides ?? {}).length) return false;
  if (row.source?.startsWith('link:')) {
    return isAbsolute(row.source.slice(5)) && resolve(row.source.slice(5)) === item.path;
  }
  if (!item.sourceId || policy.mode !== 'github' || sourceId(row) !== item.sourceId) return false;
  verifyInstalled(policy.profile, item);
  return true;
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

function busyReason(ctx) {
  try {
    const agents = ctx.get('agents')?.list();
    if (!Array.isArray(agents) || agents.length > 1024) return 'unknown';
    if (!agents.every(a => a?.status === 'idle' &&
      Array.isArray(a.inbox?.nextStep) && Array.isArray(a.inbox?.nextTurn) &&
      !a.inbox.nextStep.length && !a.inbox.nextTurn.length)) return 'agents';
    const jobs = jobInventory(ctx.get('jobs'), agents.map(a => a.id), true);
    return jobs.unknown ? 'unknown' : jobs.live.length ? 'jobs' : null;
  } catch { return 'unknown'; }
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
  let waitingFor, generation = 0;
  const idle = () => {
    waitingFor = busyReason(ctx);
    return !waitingFor;
  };
  const limited = () => state.retryAt > Date.now();
  let status = state.switching ? 'recovery' : !state.enabled ? 'disabled' : state.pending ? 'pending'
    : limited() ? 'limited' : 'idle';
  const save = patch => {
    const next = { ...state, ...patch };
    store.save(next);
    // A complete switch (including rollback) can occur while a tool awaits approval.
    if (next.switching && !state.switching) generation++;
    state = next;
  };
  const view = () => ({ enabled: state.enabled, channel: state.channel, status, current, mode: policy.mode ?? 'signed',
    ...(status === 'pending' && waitingFor ? { waitingFor } : {}),
    target: state.pending?.envelope.statement.version ?? null, lastCheck: state.lastCheck });
  const active = () => snapshot(policy, state.active);
  const trust = () => ({ current, channel: state.channel });
  const fetchRelease = options => fetchUpdate({ ...trust(), ...options, mode: policy.mode,
    keys: policy.keys, request, signal: stop.signal });
  const candidate = () => snapshot(policy, state.pending, trust());
  const ready = async item => {
    const row = await installed(manager);
    ensure(matches(row, item, policy) && row.enabled);
    return health(ctx, item.version);
  };

  // Adopt only an unchanged native tarball installation. Retain an independently
  // verified copy before the first removal, even if Downloads is later emptied.
  async function bootstrap() {
    const row = await installed(manager);
    const id = sourceId(row);
    ensure(row.enabled && typeof row.version === 'string');
    primaryTree(policy.profile);
    health(ctx, row.version);
    current = row.version;
    status = 'checking';
    save({ lastCheck: Date.now(), retryAt: null });
    const base = { current: '0.0.0-alpha.0', channel: 'rc' };
    const result = await fetchRelease({ ...base, baseline: row.version });
    stop.signal.throwIfAborted();
    ensure(result && result.envelope.statement.version === row.version);
    const ref = { ...stage(policy, result, base), sourceId: id };
    await ready(snapshot(policy, ref));
    stop.signal.throwIfAborted();
    save({ active: ref });
  }
  const install = async read => {
    ensure(!await installed(manager));
    const item = read();
    // 主包已移除时仍允许恢复旧版。候选包必须在最后一次异步等待后再检查。
    if (read === candidate) {
      stop.signal.throwIfAborted();
      if (!idle()) return false;
    }
    await applied(manager.installBundle(item.path, { enabled: true }));
    await ready(item);
    return true;
  };

  // 从任一中断点回到已接受的包。只移除能精确绑定到本次事务的候选。
  async function recover(retry = false) {
    status = 'recovery';
    const old = active();
    const row = await installed(manager);
    const previous = row && matches(row, old, policy);
    if (row && !previous) {
      const failed = snapshot(policy, state.pending);
      ensure(matches(row, failed, policy) && idle());
      await applied(manager.removeBundle(PACKAGE_NAME));
    }
    if (!previous) {
      await install(active);
    }
    await ready(active());
    current = old.version;
    if (retry) {
      save({ switching: false });
      status = 'pending';
      return;
    }
    save({ switching: false, rejected: state.pending.envelope.statement.sha256, pending: null });
    status = 'rolled-back';
  }

  async function applyPending(recheck) {
    status = 'pending';
    if (!idle() || !await ready(active()) || !idle()) return;
    if (recheck && policy.mode === 'github') {
      if (limited()) { status = 'limited'; return; }
      status = 'checking';
      const available = await fetchRelease({ recheck: state.pending.envelope });
      stop.signal.throwIfAborted();
      if (!available || available.changed) {
        save({ pending: null });
        status = available ? 'failed' : 'current';
        return;
      }
      status = 'pending';
    }
    const next = candidate();
    stop.signal.throwIfAborted();
    // 同步设置栅栏，随后二次读取 agent、RPC、进程和安装目录，消除等待期间的状态变化。
    save({ switching: true });
    status = 'applying';
    try {
      if (!await ready(active()) || !idle()) {
        save({ switching: false });
        status = 'pending';
        return;
      }
      candidate();
      stop.signal.throwIfAborted();
      await applied(manager.removeBundle(PACKAGE_NAME));
      stop.signal.throwIfAborted();
      if (!await install(candidate)) return recover(true);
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
    if ((!state.pending || policy.mode === 'github') && limited()) { status = 'limited'; return; }
    if (!state.active && !policy.initial) {
      status = 'idle';
      await bootstrap();
    }
    const old = active();
    current = old.version;
    await ready(old);
    const recheck = Boolean(state.pending);
    if (state.pending) {
      try { candidate(); } catch {
        save({ pending: null });
        status = 'failed';
        return;
      }
    } else {
      status = 'checking';
      save({ lastCheck: Date.now(), retryAt: null });
      const result = await fetchRelease();
      stop.signal.throwIfAborted();
      if (!result) { status = 'current'; return; }
      if (result.envelope.statement.sha256 === state.rejected) { status = 'blocked'; return; }
      save({ pending: stage(policy, result, trust()) });
    }
    await applyPending(recheck);
  }

  const arm = delay => {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
    if (!closed && (state.enabled || state.switching)) {
      const wait = !state.switching && (!state.pending || policy.mode === 'github') && limited()
        ? state.retryAt - Date.now() : delay;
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
      if (closed || state.switching) return deny;
      const entered = generation;
      const result = await next?.();
      return (closed || state.switching || entered !== generation) &&
        !['cancel','deny'].includes(result?.kind) ? deny : result;
    }));
    off.push(ctx.on('tiangong-dsh/update-freeze', freeze => { if (state.switching) freeze(); }));
    off.push(registerTiangongRpc(ctx, '/updates', rpc));
    arm(state.switching ? 0 : startup);
    return { run, view, rpc, dispose };
  } catch (error) { void dispose(); throw error; }
}
