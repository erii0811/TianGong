// B08–09. Production coordinator and signed ledger. Only the Host services are
// fixtures. Session persistence and the effect log outlive every worker.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateScopes as plan } from '../../src/dsh/engineering/scopes.mjs';
import { createCoordination } from '../../src/dsh/engineering/coordination.mjs';
import { digest, workspaceLedger } from '../../src/dsh/engineering/ledger.mjs';
import { entity, initial } from '../../src/dsh/engineering/orchestration.mjs';

const self = fileURLToPath(import.meta.url);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const create = (path, data) => writeFileSync(path, JSON.stringify(data), { flag: 'wx' });
const tag = id => digest(id).slice(0, 16);
const old = tag('original');
const workspaceId = 'isolated';
const route = { provider: 'local', model: 'small', reasoningEffort: 'low' };
const source = 'export default 1;\n';
const conflict = { code: 'tiangong/conflict' };
const line = err => Number(err.stack?.match(/relaycases\.mjs:(\d+)/)?.[1] ?? 0);

// The synchronous stop point is outside the ledger lock. The parent observes
// durable state before it kills this process or runs a competing coordinator.
function hold(point) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + 20000;
  process.send({ point });
  while (!existsSync('release')) {
    if (Date.now() > until) throw Error('timeout');
    Atomics.wait(wait, 0, 0, 5);
  }
}

function host(root, boundary, variant) {
  const record = (op, id) => appendFileSync('effects', JSON.stringify({ op, id }) + '\n');
  const original = { id: 'original', status: 'idle', model: { current: () => route },
    session: { id: 'original', header: { createdAt: 1, cwd: root } } };
  const registry = new Map([[original.id, original]]);
  const sessionPath = id => join('sessions', digest(id));
  const stat = id => existsSync(sessionPath(id)) ? read(sessionPath(id)) : undefined;
  async function open(options, creating) {
    const id = creating ? options.sessionId : options.resumeSessionId;
    if (creating && boundary === 'B08' && variant === 1) hold('before-create');
    record(creating ? 'create' : 'resume', id);
    assert.deepEqual(options.agentOptions, route);
    if (creating) {
      assert.deepEqual(options.meta, { cwd: root, agentPreset: 'standard' });
      create(sessionPath(id), { id, header: { cwd: root, createdAt: Date.now() } });
    }
    const scope = { tools: { restrict: ({ allow }) => { scope.allowed = allow; } } };
    const agent = { id, session: stat(id), ctx: scope, status: 'idle', model: { current: () => options.agentOptions } };
    const setup = await options.setup(scope, agent);
    assert.equal(scope.preset, 'standard');
    assert.deepEqual(scope.allowed, []);
    setup.commit();
    registry.set(id, agent);
    record('register', id);
    if (creating && boundary === 'B08') {
      if (variant === 2 || variant === 4) hold('after-create');
      if (variant === 3) throw Object.assign(Error('lost'), { code: 'lost' });
    }
    return { agent, dispose() { registry.delete(id); record('dispose', id); } };
  }
  const ctx = {
    agents: { get: id => registry.get(id), list: () => [...registry.values()],
      create: options => open(options, true), resume: options => open(options, false) },
    subagents: { rootOf: a => a, capacityOf: () => ({ running: 0, limit: 2 }) },
    agentTeams: {
      isEnabled: a => a === original || existsSync('team') && read('team') === a.id,
      listTasks: () => [],
      setEnabled(a, enabled) {
        assert.equal(enabled, true);
        record('enable', a.id);
        create('team', a.id);
      },
    },
    agentPresets: { mount: (scope, preset) => { scope.preset = preset; } },
    tools: { get: (name, a) => a.ctx?.allowed?.length === 0 ? undefined : name },
    sessionPersistence: {
      flush() {},
      stat(id) { record('stat', id); return stat(id); },
    },
    jobs: { list: () => [] },
    workingDirectory: { get: s => s.header.cwd },
    llm: { resolveModelInfo: async (provider, id) => ({ provider, id, context: { contextWindow: 16384 } }) },
  };
  return { ctx, original, record };
}

async function worker({ boundary, variant, first }) {
  const root = join(process.cwd(), 'repo');
  const disk = workspaceLedger(process.cwd(), root);
  const { ctx, original, record } = host(root, boundary, first ? variant : 0);
  const ledger = { read: disk.read, update(change) {
    const cut = first && boundary === 'B09' && disk.read().coordination.transfer?.state === 'acknowledged';
    if (cut && (variant === 1 || variant === 4)) hold('before-commit');
    const result = disk.update(change);
    if (cut && variant === 2) hold('after-commit');
    return result;
  } };
  const service = createCoordination(ctx, {
    ledgerFor: () => ledger, writable: () => true, durable: () => true,
  });
  const send = input => service.coordinate(root, ledger, input);
  const control = (view, action, extra) => ({
    action, workspaceId, confirmed: true, requestId: action + '-' + view.epoch,
    revision: view.revision, epoch: view.epoch, generation: view.orchestration.generation,
    lead: view.orchestration.owner ?? old, ...extra,
  });
  const edit = (agent, label) => {
    record(label, agent.id);
    return service.execute({ agent, name: 'edit', callId: label, arguments: { file_path: 'source.js' } }, () => {
      record(label === 'baseline' ? 'baselineWrite' : 'forbiddenWrite', agent.id);
      writeFileSync(join(root, 'source.js'), label === 'baseline' ? source : 'forbidden');
    });
  };
  try {
    if (first) {
      let view = await send({ lead: old });
      view = await send(control(view, 'freeze'));
      view = await send(control(view, 'restore'));
      // Prove that the exact old identity and execution path can actually write.
      await edit(original, 'baseline');
      view = await send(control(view, 'freeze'));
      assert.equal(view.orchestration.transfer.enabled, true);
      create('request', control(view, 'transfer', { checkpoint: view.orchestration.checkpoint.id, enableTeam: true }));
    }
    const request = read('request');
    if (first && variant === 3) {
      // Host creation response is lost inside open(). For the local commit
      // discard the completed call before delivering it to the caller.
      if (boundary === 'B08') await assert.rejects(send(request), { code: 'lost' });
      else await send(request);
      return 'lost';
    }
    if (first && variant === 4) {
      await assert.rejects(send(request), conflict);
      await assert.rejects(edit(original, 'late'), conflict);
      return 'stale';
    }
    if (!first && boundary === 'B08' && variant === 1) {
      await assert.rejects(send(request), conflict);
      const view = await send({});
      assert.equal(view.orchestration.frozen, true);
      assert.equal(view.orchestration.transfer.disposition, 'uncertain');
      assert.equal(view.orchestration.transfer.lookup, 'native-session-by-id');
      assert.equal(view.orchestration.budget.available, 28800);
      await assert.rejects(send(control(view, 'checkpoint', { limit: 1 })), conflict);
      await assert.rejects(edit(original, 'old'), conflict);
      return 'uncertain';
    }
    let view = await send(request);
    // A committed replay after restart identifies the holder. The explicit
    // reconnect action mounts the existing session without another creation.
    if (view.orchestration.transfer.reconnect) {
      view = await send(control(view, 'reconcileTransfer', { checkpoint: request.checkpoint, enableTeam: true }));
    }
    const owner = view.orchestration.owner;
    assert.equal(view.lead, owner);
    assert.equal(view.hosts.length, 2);
    assert.equal(view.orchestration.generation, request.generation + 1);
    assert.equal(view.orchestration.budget.available, 28800);
    assert.equal(view.orchestration.transfer.reconnect, false);
    const target = ctx.agents.get(disk.read().coordination.transfer.target);
    await assert.rejects(edit(original, 'old'), conflict);
    await assert.rejects(edit(target, 'masked'), conflict);
    await assert.rejects(send(control(view, 'checkpoint', { lead: old, limit: 1 })), conflict);
    // The successor owns scheduling, never an unrestricted root shell.
    const next = await send(control(view, 'checkpoint', { limit: 1 }));
    assert.equal(next.lead, owner);
    assert.equal(next.limit, 1);
    const replay = await send(request);
    assert.equal(replay.epoch, next.epoch);
    assert.equal(replay.lead, owner);
    return 'ready';
  } finally { await service.dispose(); }
}

function fixture(dir) {
  const root = join(dir, 'repo');
  mkdirSync(root);
  mkdirSync(join(dir, 'sessions'));
  writeFileSync(join(root, 'source.js'), 'export default 0;\n');
  writeFileSync(join(root, 'entry.test.mjs'), "import {test} from 'node:test'; test('entry', () => {});\n");
  const disk = workspaceLedger(dir, root);
  disk.update(data => Object.assign(data, plan(root, { title: 'Relay', tasks: [
    { id: 'one', title: 'Check entry', files: ['source.js'], dependsOn: [],
      command: 'node --test entry.test.mjs', acceptance: 'Export exists' },
  ] }), { binding: entity(root, workspaceId), revision: 1, coordination: initial() }), { create: true });
  const folder = join(dir, 'tiangong', 'delivery');
  const file = join(folder, readdirSync(folder).find(name => name.endsWith('.json')));
  return () => {
    const raw = read(file).data;
    assert.deepEqual(raw, disk.read());
    return raw.coordination;
  };
}

const points = {
  B08: [null, 'before-create', 'after-create', null, 'after-create'],
  B09: [null, 'before-commit', 'after-commit', null, 'before-commit'],
};

async function scenario(dir, boundary, variant, facts) {
  const state = fixture(dir);
  const path = name => join(dir, name);
  const events = () => readFileSync(path('effects'), 'utf8').trim().split('\n').map(row => JSON.parse(row));
  const unknown = boundary === 'B08' && variant === 1;
  const sessions = () => readdirSync(path('sessions'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|lang)$/i.test(key)));
  Object.assign(env, { HOME: dir, USERPROFILE: dir, DSH_HOME: dir, TEMP: dir, TMP: dir, TMPDIR: dir });
  let prior, winner;
  function observe() {
    const s = state(), t = s.transfer, request = read(path('request'));
    const committed = boundary === 'B09' && [2, 3].includes(variant);
    prior = t.target;
    facts.interruptedState = t.state;
    assert.equal(t.id, digest(request.requestId));
    assert.equal(t.state, boundary === 'B08' ? 'issued' : committed ? 'committed' : 'acknowledged');
    assert.equal(!!t.ack, boundary === 'B09');
    assert.equal(s.phase, committed ? 'running' : 'transferring');
    assert.equal(s.owner, committed ? tag(prior) : old);
    assert.equal(s.generation, request.generation + Number(committed));
    const log = events();
    assert.equal(log.filter(x => x.op === 'create').length, Number(!unknown));
    assert.equal(log.filter(x => x.op === 'register').length, Number(!unknown));
    assert.deepEqual(sessions(), unknown ? [] : [digest(prior)]);
  }
  function launch(first) {
    return new Promise((resolve, reject) => {
      const proc = fork(self, ['--worker', JSON.stringify({ first, boundary, variant })], {
        cwd: dir, env, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let outcome, failure, killed = false;
      const fail = err => { failure = err; proc.kill('SIGKILL'); };
      const timer = setTimeout(() => fail(Error('timeout')), 25000);
      proc.on('error', fail);
      proc.on('message', async ({ point, result, error }) => {
        try {
          if (error) { facts.workerLine = error; throw Error('worker'); }
          if (!point) { outcome = result; return; }
          assert.ok(first && !facts.point);
          assert.equal(point, points[boundary][variant]);
          facts.point = point;
          observe();
          if (variant !== 4) { killed = proc.kill('SIGKILL'); return; }
          assert.equal(await launch(false), 'ready');
          winner = state();
          assert.equal(winner.limit, 1);
          writeFileSync(path('release'), '');
        } catch (err) { fail(err); }
      });
      proc.on('close', (code, signal) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (killed && !outcome && (code !== 0 || signal)) resolve('killed');
        else if (code === 0 && outcome) resolve(outcome);
        else reject(Error('worker-exit'));
      });
    });
  }
  const first = await launch(true);
  facts.killed = first === 'killed';
  assert.equal(first, ['ready', 'killed', 'killed', 'lost', 'stale'][variant]);
  if (variant === 3) observe();
  if ([1, 2, 3].includes(variant)) assert.equal(await launch(false), unknown ? 'uncertain' : 'ready');
  if (variant === 4) assert.deepEqual(state(), winner);
  const s = state(), t = s.transfer, request = read(path('request'));
  const target = t.target;
  const effects = events();
  const count = op => effects.filter(row => row.op === op).length;
  Object.assign(facts, { creates: count('create'), resumes: count('resume'), registrations: count('register'),
    lookups: count('stat'), sessions: sessions().length, oldAttempts: count('old') + count('late'),
    baselineWrites: count('baselineWrite'), forbiddenWrites: count('forbiddenWrite'),
    initialGeneration: request.generation, generation: s.generation, state: t.state, disposition: t.disposition,
    lookup: t.lookup, owner: s.owner === old ? 'original' : s.owner === tag(target) ? 'target' : 'other',
    limit: s.limit, spent: s.spent, available: s.tokenBudget - s.spent - 3200 });
  assert.equal(t.id, digest(request.requestId));
  assert.equal(t.from, old);
  assert.equal(t.checkpoint, request.checkpoint);
  if (variant) assert.equal(target, prior);
  assert.equal(s.generation, request.generation + Number(!unknown));
  assert.equal(s.spent, 0);
  assert.equal(s.tokenBudget, 32000);
  assert.equal(s.records.length, 0);
  assert.ok(!s.rootLeases?.length);
  assert.equal(facts.creates, Number(!unknown));
  assert.equal(facts.resumes, Number(!unknown && !!variant));
  assert.equal(facts.registrations, facts.creates + facts.resumes);
  assert.equal(count('enable'), Number(!unknown));
  assert.equal(facts.oldAttempts, variant === 4 ? 2 : 1);
  assert.equal(count('baseline'), 1);
  assert.equal(count('masked'), Number(!unknown));
  assert.equal(facts.baselineWrites, 1);
  assert.equal(facts.forbiddenWrites, 0);
  for (const { op, id } of effects) {
    assert.equal(id, ['baseline', 'baselineWrite', 'old', 'late'].includes(op) ? 'original' : target);
  }
  assert.equal(readFileSync(path('repo/source.js'), 'utf8'), source);
  assert.deepEqual(sessions(), unknown ? [] : [digest(target)]);
  if (unknown) {
    assert.equal(s.phase, 'transferring');
    assert.equal(s.owner, old);
    assert.equal(t.state, 'issued');
    assert.equal(t.disposition, 'uncertain');
    assert.equal(t.lookup, 'native-session-by-id');
    assert.equal(facts.lookups, 1);
    assert.equal(s.checkpoint.id, request.checkpoint);
    assert.equal(s.limit, 2);
    assert.ok(!t.ack && !t.committedAt);
  } else {
    const session = read(path('sessions/' + digest(target)));
    assert.equal(session.header.cwd, path('repo'));
    assert.equal(session.id, target);
    assert.equal(read(path('team')), target);
    assert.equal(s.phase, 'running');
    assert.equal(s.owner, tag(target));
    assert.notEqual(s.owner, old);
    assert.equal(s.principal, digest(JSON.stringify([target, session.header.createdAt])));
    assert.equal(t.subject, s.principal);
    assert.equal(t.state, 'committed');
    assert.equal(t.ack, digest(JSON.stringify([t.id, t.manifest, t.checkpoint, t.generation, t.subject])));
    assert.ok(!t.lookup && t.disposition !== 'uncertain');
    assert.equal(s.limit, 1);
    assert.equal(s.epoch, t.epoch + 1);
  }
}

const details = {
  B08: ['创建一次，持久会话与新持有人一致', '调用前强停，查无目标，保留原编号和冻结状态待核',
    '创建后强停，按原编号恢复，未重复创建', '创建应答丢失，重送只恢复原会话',
    '新进程恢复后，迟到创建回调和旧写均被拒绝'],
  B09: ['确认后换代一次，新持有人可调整调度', '换代前强停，恢复同一确认并换代',
    '换代后强停，重连原会话，代次不再增加', '提交应答丢失，重送和重连未再次换代',
    '新进程先提交，旧提交和旧写均未改变结果'],
};

export async function run() {
  const rows = [];
  for (const [boundary, labels] of Object.entries(details)) {
    for (const [variant, detail] of labels.entries()) {
      const kind = variant === 4 ? 'reject' : boundary === 'B08' && variant === 1 ? 'uncertain' : 'recover';
      const row = { boundary, variant, status: 'PASS', kind, detail, facts: {} };
      let dir;
      try {
        dir = realpathSync(mkdtempSync(join(tmpdir(), 'tg-relay-')));
        await scenario(dir, boundary, variant, row.facts);
        if (variant && rows.find(r => r.boundary === boundary && !r.variant).status !== 'PASS') {
          row.status = 'BLOCKED';
          row.detail = '正常对照失败';
        }
      } catch (err) {
        row.status = 'FAIL';
        row.detail = '独立核验失败，脚本行 ' + (row.facts.workerLine || line(err));
      } finally {
        if (dir) {
          try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
          catch { row.status = 'FAIL'; }
          row.facts.cleaned = !existsSync(dir);
          if (!row.facts.cleaned) { row.status = 'FAIL'; row.detail = '隔离目录清理失败'; }
        }
      }
      rows.push(row);
    }
  }
  return rows;
}

if (import.meta.main) {
  if (process.argv[2] === '--worker' && process.send) {
    try { process.send({ result: await worker(JSON.parse(process.argv[3])) }); }
    catch (err) { process.send({ error: line(err) || -1 }); }
  } else {
    const rows = await run();
    console.log(JSON.stringify(rows));
    if (rows.some(row => row.status !== 'PASS')) process.exitCode = 1;
  }
}
