// B05–07 / B10. The parent owns the Team replica, process handles and observations.
// Children run the real coordinator, scheduling, guards and signed file ledger.
import { execFileSync, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { validateScopes as plan } from '../../src/dsh/engineering/scopes.mjs';
import { createCoordination } from '../../src/dsh/engineering/coordination.mjs';
import { digest, workspaceLedger } from '../../src/dsh/engineering/ledger.mjs';
import { initial } from '../../src/dsh/engineering/orchestration.mjs';

const self = fileURLToPath(import.meta.url);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const owner = digest('lead').slice(0, 16);
const task = { id: 'one', title: 'Check export', files: ['source.js'], dependsOn: [],
  command: 'node --test entry.test.mjs', acceptance: 'Export is present' };
const dispatch = { action: 'dispatch', revision: 1, epoch: 0, generation: 1, lead: owner,
  model: 'local/small', taskId: task.id, role: 'implement', requestId: 'send-one', confirmed: true };
const check = (ok, label) => { if (!ok) throw Error(label); };
const childAgent = (id, root) => ({ id, session: { id, header: { cwd: root, origin: 'subagent' } } });
const edit = agent => ({ name: 'edit', agent, arguments: { file_path: 'source.js' } });
const original = 'export default 1;\n', changed = 'export default 2;\n';

// A synchronous barrier lets the observer stop the worker even on either side of
// ledger.update. The child never releases a production lock or edits ledger bytes.
function bridge() {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let seq = 0;
  return (op, data = {}) => {
    const key = process.pid + '-' + ++seq;
    const until = Date.now() + 20000;
    process.send({ op, data, key });
    while (!existsSync(key)) {
      if (Date.now() > until) throw Error('barrier-timeout');
      Atomics.wait(wait, 0, 0, 4);
    }
    const answer = read(key);
    if (answer.lost) throw Error('lost-reply');
    return answer.value;
  };
}

async function child({ mode, action, target, variant, request, outside }) {
  const root = join(process.cwd(), 'repo');
  const disk = workspaceLedger(process.cwd(), root);
  const rpc = bridge();
  let armed = !!variant;
  const timing = ['control', 'before', 'after', 'lost',
    ['reserve', 'seal'].includes(target) ? 'before' : 'after'][variant];
  function point(name, when) {
    if (!armed || name !== target || when !== timing) return;
    armed = false;
    rpc('barrier', { name, when });
  }
  const ledger = { read: disk.read, update(fn) {
    const before = disk.read().coordination;
    const name = !before.records.length ? 'reserve'
      : ['draining', 'pausing'].includes(before.phase) && before.records[0].end ? 'seal' : null;
    point(name, 'before');
    const result = disk.update(fn);
    point(name, 'after');
    return result;
  } };
  const lead = { id: 'lead', session: { id: 'lead', header: { cwd: root } },
    model: { current: () => ({ provider: 'local', model: 'small' }) } };
  const host = (op, data) => {
    point(op, 'before');
    const answer = rpc(op, data);
    point(op, 'after');
    point(op, 'lost');
    return answer;
  };
  let active;
  const end = Promise.withResolvers();
  const ctx = {
    on: () => () => {}, tools: { guard: () => () => {} }, agents: { list: () => [lead] },
    workingDirectory: { get: session => session.header.cwd },
    llm: { resolveModelInfo: async (provider, id) => ({ provider, id, context: { contextWindow: 16384 } }) },
    subagents: {
      rootOf: () => lead, capacityOf: () => ({ running: 0, limit: 2 }), resolveMaxDepth: () => 1,
      getProvider: () => ({ continuable: true, inheritsParentContext: false }),
      async startActivation({ childId, parent }) {
        host('start', { childId, parent: parent.id });
        active = childAgent(childId, root);
        return { childId, result: end.promise, async dispose() {
          host('stop', { childId });
          end.resolve({ stopReason: 'cancelled' });
        } };
      },
    },
    agentTeams: {
      isEnabled: () => true, listTasks: () => read('board.json'),
      createTask: async (parent, input) => host('create', { parent: parent.id, ...input }),
      updateTask: async (parent, input) => host('assign', { parent: parent.id, ...input }),
    },
    // The sentinel belongs to the lead. DSH never exposes that process to a child session.
    jobs: { list: caller => outside && caller === lead.id ? host('inventory') : [],
      kill: () => rpc('forbidden-stop') },
  };
  const service = createCoordination(ctx, { ledgerFor: () => ledger, writable: () => true });
  const send = input => service.coordinate(root, ledger, input);
  const current = action => ({ ...dispatch, requestId: action + '-' + mode, action,
    epoch: disk.read().coordination.epoch });
  let code, denied = false, dispatchDenied = false;
  try {
    if (mode === 'first') {
      await send(dispatch);
      await turn();
      if (action) {
        const input = current(action);
        write('request.json', input);
        const release = Promise.withResolvers();
        const pending = target === 'seal' ? service.execute(edit(active), async () => {
          await release.promise;
          rpc('writing');
          writeFileSync(join(root, 'source.js'), changed);
        }) : null;
        const finish = send(input);
        await turn();
        release.resolve();
        await pending;
        await finish;
      } else if (active && disk.read().coordination.records[0].assigned) {
        end.resolve({ stopReason: 'completed' });
        await turn();
      }
      if (['reserve', 'seal'].includes(target)) point(target, 'lost');
    } else if (mode === 'newer') {
      await send(target === 'reserve' ? { ...dispatch, requestId: 'new-send' } : current(action || 'finish'));
      await turn();
      if (active) { end.resolve({ stopReason: 'completed' }); await turn(); }
    } else if (mode === 'retry') {
      await send(request);
      await turn();
      if (active) { end.resolve({ stopReason: 'completed' }); await turn(); }
    } else if (mode === 'restore') await send(current('restore'));
  } catch (e) { code = e.code ?? 'unexpected'; }
  const view = await send({});
  const record = view.records[0];
  if (record && mode !== 'first') {
    if (action && (view.orchestration.frozen || mode === 'restore')) {
      try { await send({ ...dispatch, epoch: view.epoch, requestId: 'late-dispatch' }); }
      catch (e) { dispatchDenied = e.code === 'tiangong/conflict'; }
    }
    try {
      await service.execute(edit(childAgent(record.child, root)), () => {
        writeFileSync(join(root, 'source.js'), 'stale');
      });
    } catch (e) { denied = e.code === 'tiangong/conflict'; }
  }
  await service.dispose();
  process.send({ op: 'done', data: { code, denied, dispatchDenied,
    uncertain: record?.disposition === 'uncertain' && record?.lookup === 'native-task-and-child',
    phase: view.orchestration.phase, budget: view.orchestration.budget,
    report: view.orchestration.report, checkpoint: view.orchestration.checkpoint?.id } });
}

function isolatedEnv(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|lang)$/i.test(key)));
  return { ...env, HOME: dir, USERPROFILE: dir, DSH_HOME: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
}

function sentinel(dir) {
  const proc = spawn(process.execPath, ['-e', 'process.stdin.resume()'],
    { cwd: dir, env: isolatedEnv(dir), windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(proc, 'exit');
  return { pid: proc.pid, alive: () => proc.exitCode === null && proc.signalCode === null,
    async stop() { proc.stdin.end(); await exited; } };
}

function fixture(dir, action) {
  const root = join(dir, 'repo');
  mkdirSync(root);
  writeFileSync(join(root, 'source.js'), original);
  writeFileSync(join(root, 'entry.test.mjs'), "import {test} from 'node:test'; test('export', () => {});\n");
  const git = (...args) => execFileSync('git', args, { cwd: root, env: isolatedEnv(dir),
    windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
  if (action === 'finish') {
    git('init', '-q');
    git('add', '--', 'source.js');
  }
  const disk = workspaceLedger(dir, root);
  disk.update(data => {
    Object.assign(data, plan(root, { title: 'Trial', tasks: [task] }), { revision: 1, coordination: initial() });
  }, { create: true });
  const folder = join(dir, 'tiangong', 'delivery');
  const file = join(folder, readdirSync(folder).find(name => name.endsWith('.json')));
  const board = join(dir, 'board.json');
  write(board, []);
  return { root, board, git, state() {
    const raw = read(file).data;
    check(JSON.stringify(raw) === JSON.stringify(disk.read()), '签名账本读回不一致');
    return raw.coordination;
  } };
}

async function scenario(target, variant, action, facts) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tg-team-')));
  let managed, outside, state, board;
  const calls = [], workers = new Set();
  const count = name => calls.filter(c => c.op === name).length;
  const cases = {};
  const cut = variant === 1 || variant === 2;
  const unknown = (target === 'reserve' && variant === 2) ||
    (['create', 'assign', 'stop'].includes(target) && [1, 2, 3].includes(variant));
  const lostInventory = target === 'inventory' && variant === 3;
  let reached = false;
  try {
    const f = fixture(dir, action);
    ({ board, state } = f);
    if (action === 'finish') outside = sentinel(dir);

    async function observe(op, data) {
      calls.push({ op, data });
      const s = state(), r = s.records[0];
      const rows = read(board);
      if (op === 'create') {
        check(data.parent === 'lead' && data.writeScopes.join() === 'source.js', '创建范围不符');
        check(s.spent === r.reserve && r.reserve > 0 && !r.native && r.lead === owner &&
          r.files.join() === 'source.js' && Object.values(s.intents)[0].children[0] === r.child, '未预留即创建');
        const item = { ...data, id: 'native-' + (rows.length + 1), status: 'pending', revision: 1 };
        write(board, [...rows, item]);
        return item;
      }
      if (op === 'start') {
        check(data.parent === 'lead' && r.child === data.childId && r.started && !managed, '子项归属或数量错误');
        if (action === 'finish') managed = sentinel(dir);
      } else if (op === 'assign') {
        const item = rows.find(x => x.id === data.taskId);
        check(data.parent === 'lead' && data.action === 'reassign' && data.owner === r.child &&
          item?.revision === data.expectedRevision && r.native === item.id, '原生指派冲突');
        Object.assign(item, { revision: item.revision + 1, ownerId: data.owner, status: 'in_progress' });
        write(board, rows);
        return item;
      } else if (op === 'stop') {
        check(data.childId === r.child && count('stop') === 1, '错停或重复停止');
        if (managed) {
          check(managed.alive() && managed.pid !== outside.pid, '受管进程身份错误');
          await managed.stop();
        }
      } else if (op === 'inventory') {
        check(outside.alive(), '外部作业被提前停止');
        return [{ id: String(outside.pid), owner: 'lead', status: 'running' }];
      } else if (op === 'writing') {
        check(r.writes?.length === 1 && !r.end && !s.checkpoint && !s.report &&
          s.phase === (action === 'finish' ? 'draining' : 'pausing'), '旧写在途时提前封存');
      } else throw Error('未授权宿主操作');
    }

    async function barrier(data) {
      check(!reached && data.name === target, '屏障错误');
      reached = true;
      const s = state(), r = s.records[0];
      if (target === 'reserve') {
        check((variant === 1 || variant === 4) ? !r && !s.spent && !s.intents :
          !!r && s.spent === r.reserve && (variant === 3 || !count('create')), '预留提交点错误');
      } else if (target === 'seal') {
        check(r.end === 'paused' && !r.writes && count('writing') === 1, '排空未完成');
        check((variant === 1 || variant === 4) ? !s.checkpoint && !s.report &&
          s.phase === (action === 'finish' ? 'draining' : 'pausing') :
          s.checkpoint?.id === s.freezeId && s.phase === (action === 'finish' ? 'closed' : 'paused'), '检查点时序错误');
      } else {
        check(count(target) === (variant === 1 ? 0 : 1), '宿主边界时序错误');
        if (target === 'create') check(!r.native, '创建提前绑定');
        if (target === 'assign') check(r.nativeRevision === 1 && !r.assigned, '指派提前绑定');
        if (target === 'stop') check(s.phase === 'draining' && !r.end && !s.report, '停止前已封存');
        if (target === 'inventory') check(r.end === 'paused' && s.phase === 'draining' && !s.report,
          '进程清点前已封存');
      }
      if (variant === 4) {
        if (target === 'inventory') {
          // jobs.list runs inside the seal transaction. A competing writer must
          // lose the lock, then lose the epoch check when delivered again.
          cases.stale = { ...dispatch, action: 'finish', requestId: 'other-finish', epoch: s.epoch };
          const concurrent = await worker('retry', cases.stale);
          check(concurrent.code === 'ELOCKTIMEOUT', '清点锁被抢占');
          return;
        }
        const newer = await worker('newer');
        check(!newer.code, '新版本请求失败');
        const next = state();
        cases.newEpoch = next.epoch;
        cases.newFreeze = next.freezeId;
        cases.newPhase = next.phase;
        check(next.epoch > s.epoch, '旧版本未形成竞争');
      }
    }

    function worker(mode, request) {
      return new Promise((resolve, reject) => {
        const args = { mode, request, action, target, variant: mode === 'first' ? variant : 0, outside: outside?.pid };
        const proc = fork(self, ['--worker', JSON.stringify(args)], { cwd: dir, env: isolatedEnv(dir),
          execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        workers.add(proc);
        let done, failure, killed = false;
        const timer = setTimeout(() => { failure = Error('子进程超时'); proc.kill('SIGKILL'); }, 25000);
        proc.on('error', e => { failure = e; });
        proc.on('message', async ({ op, key, data }) => {
          try {
            if (op === 'done') { done = data; return; }
            if (op === 'barrier') {
              await barrier(data);
              if (cut) { killed = proc.kill('SIGKILL'); return; }
            }
            const value = op === 'barrier' ? undefined : await observe(op, data);
            const lost = op === 'barrier' && variant === 3 && !['reserve', 'seal'].includes(target);
            const path = join(dir, key);
            write(path + '.part', { value, lost });
            renameSync(path + '.part', path);
          } catch (error) { failure = error; proc.kill('SIGKILL'); }
        });
        proc.on('close', (code, signal) => {
          clearTimeout(timer);
          workers.delete(proc);
          if (failure) reject(failure);
          else if (killed && !done && (code !== 0 || signal)) resolve({ killed });
          else if (code !== 0 || !done) reject(Error('子进程未完成验证'));
          else resolve(mode === 'first' && variant === 3 ? {} : done);
        });
      });
    }

    const first = await worker('first');
    check(!variant || reached, '未触达屏障');
    check(!cut || first.killed, '未强停');
    if (variant === 4 && target === 'reserve') check(first.code === 'tiangong/conflict', '旧预约未拒绝');
    else check(!first.code, '首次请求失败');
    if (cases.stale) {
      const late = await worker('retry', cases.stale);
      check(late.code === 'tiangong/conflict', '旧清点请求覆盖封存结果');
    } else if (variant === 4) {
      check(cases.newFreeze === state().freezeId && cases.newPhase === state().phase, '迟到回调覆盖新状态');
      if (target === 'seal') check(cases.newEpoch === state().epoch, '旧回调重写新检查点');
    }
    const saved = state();
    const request = action ? read(join(dir, 'request.json')) : dispatch;
    const result = variant && variant !== 4 ? await worker('retry', request) : await worker('read');
    const s = state(), r = s.records[0];
    facts[target + 'Spent'] = s.spent;
    facts[target + 'Available'] = result.budget.available;
    facts[target + 'Committed'] = result.budget.committed;
    facts[target + 'Denied'] = result.denied;
    facts[target + 'Killed'] = !!first.killed;
    facts[target + 'UnknownCount'] = s.report?.unknown?.length ?? 0;
    const rows = read(board);
    const expectedCreated = target === 'reserve' && variant === 2 || target === 'create' && variant === 1 ? 0 : 1;
    const expectedStarted = target === 'create' && variant ? 0 : expectedCreated;
    const expectedAssigned = target === 'assign' && variant === 1 ? 0 : expectedStarted;
    check(rows.length === expectedCreated && count('create') === expectedCreated &&
      count('start') === expectedStarted && count('assign') === expectedAssigned, '外部副作用次数不符');
    check(!expectedAssigned || rows[0].ownerId === r.child, '原生归属漂移');
    check(s.records.length === 1 && r.lead === owner && s.owner === owner && r.files.join() === 'source.js'
      && r.attempt === 1 && Object.values(s.intents).length === 1 && Object.values(s.intents)[0].children[0] === r.child,
    '控制记录不唯一');
    check(result.denied && (!saved.records.length || saved.records[0].child === r.child), '旧项重新获权或身份变化');
    if (action) check(result.dispatchDenied, '冻结后仍可派工');
    check(!result.code, '原请求重送失败');
    if (unknown) {
      check(!r.end || r.end === 'uncertain', '未知结果被当作终态');
      check(result.uncertain, '缺失未决标志或回查入口');
      check(['reconciling', 'pending'].includes(result.phase), '重启后未隔离');
      check(s.spent === r.reserve && result.budget.committed === r.reserve, '未决额度丢失');
    }
    check(result.budget.available === 32000 - 3200 - s.spent && result.budget.reserve === 3200 &&
      r.reserve > 0 && s.spent >= 0 && s.spent <= r.reserve, '预算不守恒');
    if (!action && !unknown && !(variant === 4 && target !== 'reserve')) {
      check(r.end === 'returned' && r.assigned && r.nativeRevision === rows[0].revision &&
        s.spent === r.reserve && r.committed === r.reserve, '派工未完整返回');
    }
    if (variant === 4 && ['create', 'assign', 'stop'].includes(target)) {
      check(s.phase === 'pending' && s.report.unknown.includes(r.child), '旧回调抹去未决清单');
    }
    if (target === 'seal' || target === 'inventory' || (target === 'stop' && !variant)) {
      check(count('stop') === 1 && r.end === 'paused' && s.checkpoint?.owner === owner &&
        s.checkpoint.id === result.checkpoint && s.generation === 1 && !r.writes, '检查点未恢复');
      if (saved.checkpoint) check(saved.checkpoint.id === s.checkpoint.id, '重送创建额外检查点');
      if (action === 'freeze') {
        check(s.phase === 'paused' && !s.report, '错误暂停状态');
        const restored = await worker('restore');
        check(!restored.code && restored.denied && restored.dispatchDenied && state().generation === 2 &&
          state().phase === 'running' && state().owner === owner, '同根恢复或旧写拒绝失败');
      } else check(s.phase === (lostInventory ? 'pending' : 'closed') && !s.report.unknown.length,
        '封存结果不完整');
    }
    if (action === 'finish') {
      const report = s.report;
      check(outside.alive() && managed.alive() === (variant === 1 && target === 'stop') &&
        count('stop') === (managed.alive() ? 0 : 1), '进程存活与停止记录不符');
      const jobsOk = lostInventory ? report?.unknownJobs && !report.inventoryComplete && !report.jobs.length
        : report?.jobs.length === 1 && report.jobs[0].id === digest(String(outside.pid)).slice(0, 16) &&
          report.jobs[0].managed === false && !report.unknownJobs;
      check(jobsOk && !report.done.length && report.unfinished.join() === task.id && report.owner === owner &&
        report.generation === 1 && report.spent === s.spent &&
        JSON.stringify(report) === JSON.stringify(result.report), '收工报告或外部进程清点错误');
      if (unknown) check(s.phase === 'pending' && report.unknown.includes(r.child), '停止失联却封存');
      check(report.inventory.kind === 'scoped' && report.inventory.staged === 1 && report.inventory.untracked === 1 &&
        report.inventory.changed === Number(target === 'seal') && f.git('show', ':source.js') === original &&
        f.git('ls-files', '--others', '--exclude-standard').trim() === 'entry.test.mjs', 'Git 清点错误');
    }
    check(readFileSync(join(f.root, 'source.js'), 'utf8') === (target === 'seal' ? changed : original), '工作树发生额外写入');
    facts[target + 'Pass'] = true;
  } finally {
    for (const proc of workers) proc.kill('SIGKILL');
    await Promise.all([...workers].map(proc => once(proc, 'close')));
    for (const proc of [managed, outside]) if (proc?.alive()) await proc.stop();
    facts[target + 'Uncertain'] = unknown || lostInventory;
    facts[target + 'Reached'] = reached;
    for (const op of ['create', 'start', 'assign', 'writing', 'stop', 'inventory']) facts[target + '_' + op] = count(op);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    facts[target + 'Cleaned'] = !existsSync(dir);
    check(facts[target + 'Cleaned'], '临时目录未清理');
  }
}

const groups = [
  ['B05', ['reserve'], null, [
    '派工一次，写域与额度一致', '预留前强停，重送仅一项', '预留后强停，未派发且额度待核',
    '应答丢失，原意图和额度只记一次', '新版先提交，旧请求未重复预留',
  ]],
  ['B06', ['create', 'assign'], null, [
    '创建和指派各一次，归属与绑定一致', '创建前和指派前分别强停，未决未重放',
    '创建后和指派后分别强停，未决未重放', '两类应答分别丢失，额度保留且无重发',
    '收工先于旧回调，未决清单保留且旧写被拒',
  ]],
  ['B07', ['seal'], 'freeze', [
    '在途写一次，排空后同根恢复', '检查点前强停，未虚报暂停，重送后同根恢复',
    '检查点后强停，重送沿用同一断点', '丢应答重送，旧代不能写入或派工',
    '新冻结先完成，旧回调不能覆盖检查点',
  ]],
  ['B10', ['stop', 'inventory', 'seal'], 'finish', [
    '仅停受管进程，Git 差异与外部作业可回读', '调用前强停，停止待核，清点与封存可恢复',
    '调用后强停，停止未重放，清点与封存可恢复', '应答丢失，停止与作业清点待核，封存不重复',
    '旧回调和清点锁竞争均未覆盖报告',
  ]],
];

export async function run() {
  const rows = [];
  for (const [boundary, targets, action, details] of groups) {
    for (const variant of [0, 1, 2, 3, 4]) {
      const facts = {}, errors = [];
      for (const target of targets) {
        try { await scenario(target, variant, action, facts); }
        catch (e) {
          const reason = /^[\u4e00-\u9fffA-Za-z 、]+$/u.test(e.message) ? e.message : '夹具或运行时异常';
          errors.push(target + ' ' + reason);
        }
      }
      const kind = variant === 4 ? 'reject' : targets.some(t => facts[t + 'Uncertain']) ? 'uncertain' : 'recover';
      const blocked = variant && rows.find(row => row.boundary === boundary && !row.variant).status !== 'PASS';
      rows.push({ boundary, variant, status: errors.length ? 'FAIL' : blocked ? 'BLOCKED' : 'PASS', kind,
        detail: errors.length ? errors.join('，') : blocked ? '正常对照失败' : details[variant], facts });
    }
  }
  return rows;
}

if (process.argv[1] === self) {
  if (process.argv[2] === '--worker' && process.send) {
    await child(JSON.parse(process.argv[3]));
  } else {
    const rows = await run();
    console.log(JSON.stringify(rows));
    if (rows.some(r => r.status !== 'PASS')) process.exitCode = 1;
  }
}
