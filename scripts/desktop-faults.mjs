// Windows only. Run from a built, disposable <lab>/plugin with TEMP=TMP=<lab>/tmp.
// node scripts/desktop-faults.mjs <Desktop install directory>
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { fingerprint } from './check-acceptance.mjs';
import { checkDeployment } from './desktop-deployment.mjs';
import { digest } from '../src/dsh/engineering/ledger.mjs';
import { redactTextForOutput } from '../src/dsh/memory/types.mjs';

const plugin = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const lab = dirname(plugin);
assert.ok(process.platform === 'win32' && join(lab, 'plugin') === plugin && !existsSync(join(plugin, '.git')));
assert.equal(realpathSync(tmpdir()), join(lab, 'tmp'));
const desktop = realpathSync(process.argv[2]);
const exe = realpathSync(join(desktop, 'DeepSeek Harness.exe'));
const cli = join(desktop, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const write = (file, data) => writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { flag: 'wx' });
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const lines = file => readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
const tag = value => digest(value).slice(0, 16);
const nonce = process.env.TIANGONG_TEST_NONCE;
if (nonce !== undefined) assert.match(nonce, /^[a-f0-9]{64}$/);
const verifyCandidate = () => checkDeployment(process.env.TIANGONG_RELEASE_ARCHIVE, desktop,
  process.env.TIANGONG_RELEASE_TARGET, process.env.TIANGONG_RELEASE_PLAN, process.env.TIANGONG_DEPLOYMENT_SHA256);
const deployment = nonce ? verifyCandidate() : null;
const source = deployment ? realpathSync(process.env.TIANGONG_RELEASE_TARGET) : plugin;
const report = { signature: fingerprint(), hostBuild: digest(readFileSync(join(source, 'lib/index.js'))),
  level: 'desktop-bundled-host', gui: false, provider: 'offline', approval: 'scripted', rows: [] };
if (deployment) {
  const { artifact, host, client, environment, build } = deployment;
  assert.equal(report.signature, build);
  assert.equal(report.hostBuild, host);
  assert.equal(digest(readFileSync(join(plugin, 'lib/index.js'))), host);
  assert.equal(digest(readFileSync(join(plugin, 'lib/client.js'))), client);
  Object.assign(report, { nonce, artifact, client, environment });
}
let stage;

// Check the envelope independently of the plugin's own ledger reader.
function signedReader(dsh, root) {
  const scope = digest(root.toLowerCase());
  const base = join(dsh, 'tiangong', 'delivery', scope);
  return { read() {
    const { data, tag } = read(base + '.json');
    const key = readFileSync(base + '.key');
    assert.equal(key.length, 32);
    assert.equal(createHmac('sha256', key).update(scope).update(JSON.stringify(data)).digest('hex'), tag);
    assert.equal(data.version, 1);
    return data;
  } };
}

function prepare(home, id) {
  const root = join(home, 'repo'), dsh = join(home, '.dsh'), extra = join(home, 'extra');
  const profile = join(dsh, 'profiles', 'tgcrash');
  const name = '@erii0811/tiangong-dsh';
  const link = join(profile, 'node_modules', name);
  const scope = { workspaceId: 'workspace-' + randomUUID(), workspaceRoot: root };
  const now = new Date().toISOString();
  for (const path of [join(root, 'src'), extra, dirname(link), join(dsh, 'storages')]) mkdirSync(path, { recursive: true });
  write(join(home, 'fixture-id'), id);
  symlinkSync(source, link, 'junction');
  write(join(profile, 'package.json'), {
    name: 'dsh-profile-tgcrash', private: true, dependencies: { [name]: 'link:' + source.replaceAll('\\', '/') },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } },
  });
  write(join(profile, 'cordis.yml'), '[]\n');
  write(join(profile, 'cordis.patch.yml'),
    '- id: tiangong-dsh\n  config:\n    defaultWorkspaceRoot: ' + JSON.stringify(root.replaceAll('\\', '/')) + '\n');
  write(join(dsh, 'storages', 'workspace.json'), { unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [scope.workspaceId], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { [scope.workspaceId]: { path: root, title: 'fixture', sessionIds: [], createdAt: now, updatedAt: now } } } });
  write(join(extra, 'package.json'), { name: 'tg-desktop-faults', type: 'module', version: '0.0.0' });
  for (const file of ['probe-delivery.mjs', 'probe-faults.mjs']) copyFileSync(join(plugin, 'scripts', file), join(extra, file));
  const probe = join(extra, 'probe-faults.mjs').replaceAll('\\', '/');
  write(join(home, 'probe.yml'), '- insert:\n    - id: tg-desktop-faults\n      name: ' + JSON.stringify(probe) + '\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|programfiles.*|programdata|systemdrive|os|processor_architecture|number_of_processors)$/i.test(key)));
  Object.assign(env, {
    USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home, DSH_HOME: dsh, TMP: home, TEMP: home,
    TG_PROBE_ID: id, TG_PROBE_CORE: pathToFileURL(join(plugin, 'src/dsh/engineering') + '/').href,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Offline', GIT_AUTHOR_EMAIL: 'offline@example.invalid',
    GIT_COMMITTER_NAME: 'Offline', GIT_COMMITTER_EMAIL: 'offline@example.invalid',
  });
  const git = (...args) => execFileSync('git', args, {
    cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  }).trim();
  git('init', '--quiet');
  git('config', 'core.hooksPath', '/dev/null');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  write(join(root, 'fixture.test.mjs'), "import {test} from 'node:test';test('fixture',()=>{});\n");
  git('add', 'fixture.test.mjs');
  git('commit', '-m', 'initial');
  write(join(root, 'src/example.js'), Array.from({ length: 75 }, (_, n) => 'export const n' + n + '=1;\n').join(''));
  git('add', 'src/example.js');
  return { home, id, root, env, scope, link, disk: signedReader(dsh, root), git, original: tag('session-' + id) };
}

async function host({ home, id, env, scope, root, link }, fault, act) {
  if (deployment) assert.deepEqual(verifyCandidate(), deployment);
  assert.equal(realpathSync(link), source);
  const run = randomUUID(), patch = join(home, 'probe.yml');
  const proc = spawn(exe, ['--expose-internals', cli, '--profile', 'tgcrash', '--patch', patch,
    '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', TG_RUN: run, TG_FAULT: fault, TG_PROBE_RESUME: fault === 'restart' ? '1' : '0' },
  });
  const exited = once(proc, 'exit');
  const alive = () => proc.exitCode === null && !proc.signalCode;
  const stop = () => {
    // ChildProcess.kill uses our own open process handle, never a PID obtained from a file.
    assert.ok(proc.pid && proc.spawnfile === exe && proc.spawnargs.includes(patch));
    assert.equal(readFileSync(join(home, 'fixture-id'), 'utf8'), id);
    assert.ok(proc.kill('SIGKILL'));
  };
  const timer = setTimeout(() => { if (alive()) stop(); }, 100000);
  const poll = async (name, get) => {
    stage = name;
    for (let i = 0; i < 600 && alive(); i++) {
      const result = get();
      if (result) return result;
      await wait(30);
    }
    throw Error('Host unavailable or timed out');
  };
  const marker = key => join(home, run + '.' + key);
  try {
    let buffer = '', url;
    const parse = bytes => {
      if (url) return;
      buffer = stripVTControlCharacters(buffer + bytes).slice(-5000);
      const match = buffer.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+(?=\s)/);
      if (match) url = new URL(match[0]);
    };
    proc.stdout.on('data', parse);
    proc.stderr.on('data', parse);
    await poll('startup', () => url && existsSync(marker('ready')));
    const ready = read(marker('ready'));
    assert.ok(ready.pid === proc.pid && ready.ppid === process.pid && realpathSync(ready.exe) === exe);
    report.runtime ??= { node: ready.node, dsh: ready.version };
    assert.deepEqual(report.runtime, { node: ready.node, dsh: ready.version });
    const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(6000) });
    const cookie = login.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
    assert.ok(cookie);
    const rpc = async (method, payload = {}, { marked = false, reject } = {}) => {
      stage = payload.action || method;
      const rpcId = randomUUID(), path = 'tiangong-dsh/engineering';
      const response = await fetch(url.origin + '/api/' + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25000),
        headers: { origin: url.origin, cookie, 'content-type': 'application/json', ...(marked ? { 'x-tg-probe': run } : {}) },
        body: JSON.stringify({ type: 'client-request', rpcId, method: path,
          payload: { method: 'engineering.' + method, payload: { ...scope, ...payload } } }),
      });
      const body = await response.json();
      assert.equal(body.rpcId, rpcId);
      if (reject) {
        assert.equal(body.result.ok, false);
        assert.equal(body.result.error.code, 'tiangong/' + reject);
        return;
      }
      assert.ok(body.result.ok);
      return body.result.value;
    };
    const start = action => write(join(home, action + '.go'), '');
    const step = async action => {
      start(action);
      const path = join(home, action + '.reply');
      await poll(action, () => existsSync(path) && readFileSync(path).length);
      const reply = read(path);
      assert.ok(!reply.error);
      return reply;
    };
    const interrupt = async (point, inspect) => {
      await poll(point, () => existsSync(marker('blocked')));
      assert.deepEqual(read(marker('blocked')), { point, pid: proc.pid });
      inspect(marker);
      stop();
      await exited;
      assert.ok(proc.killed && !alive());
    };
    await act({ rpc, step, start, interrupt, marker });
  } finally {
    clearTimeout(timer);
    if (alive()) stop();
    await exited;
  }
}

function control(view, action, lead, extra = {}) {
  return { action, lead, confirmed: true, requestId: randomUUID(), epoch: view.epoch,
    revision: view.revision, generation: view.orchestration.generation, ...extra };
}

async function exercise(f, row) {
  const { disk, original, home, root, git } = f;
  const { boundary } = row;
  const commits = () => Number(git('rev-list', '--count', 'HEAD')) - 1;
  const registrations = () => lines(join(home, 'registrations'));
  let transfer, target, before, approved, reviewId;
  const verify = state => {
    const { coordination: c } = disk.read(); // Verifies the HMAC in a separate process.
    const t = c.transfer;
    assert.equal(t.id, digest(transfer.requestId));
    assert.equal(t.from, original);
    assert.equal(t.state, state);
    assert.equal(t.checkpoint, transfer.checkpoint);
    assert.equal(c.generation, transfer.generation + Number(state === 'committed'));
    target ??= tag(t.target);
    assert.equal(tag(t.target), target);
    assert.notEqual(target, original);
    assert.equal(c.owner, state === 'committed' ? target : original);
    assert.equal(c.rootLeases?.length ?? 0, 0);
    if (state === 'committed') {
      assert.equal(c.principal, t.subject);
      assert.equal(t.ack, digest(JSON.stringify([t.id, t.manifest, t.checkpoint, t.generation, t.subject])));
    }
    const entries = registrations();
    assert.equal(entries.filter(e => e.source === 'startup').length, 1);
    assert.ok(entries.every(e => e.subject === t.subject && e.sessions === entries[0].sessions));
    return c;
  };
  await host(f, boundary, async ({ rpc, step, start, interrupt }) => {
    const checks = await step('start');
    assert.ok(checks.approval && checks.idle && checks.persisted && checks.same && checks.duplicate);
    const plan = await rpc('prepare', { revision:0, confirmed:true, command:'node --test fixture.test.mjs' });
    let view = await rpc('coordinate', { lead: original });
    view = await rpc('coordinate', control(view, 'freeze', original));
    view = await rpc('coordinate', control(view, 'restore', original));
    assert.ok((await step('baseline')).wrote);
    assert.equal(readFileSync(join(root, 'baseline.txt'), 'utf8').trim(), 'current');
    row.baselineWrites = 1;
    const preview = await rpc('previewException', { lead: original, taskId:plan.tasks[0].id, revision: plan.revision });
    await rpc('armException', { confirmed: true, id: preview.id, candidate: preview.candidate });
    const tree = git('write-tree');
    if (boundary === 'B04') {
      start('permit');
      await interrupt('spent-before-tool-body', marker => {
        row.approval = read(marker('approval'));
        assert.ok(Number.isSafeInteger(row.approval.asked) && row.approval.decided > row.approval.asked);
        const data = disk.read();
        assert.equal(data.exceptionAudit.length, 1);
        approved = data.exceptionAudit[0];
        assert.ok(approved.id === preview.id && approved.state === 'spent' && approved.effect === 'uncertain');
        assert.equal(commits(), 0);
      });
      assert.equal(git('write-tree'), tree);
      return;
    }
    const result = await step('permit');
    assert.ok(result.logged && result.success && result.decision === 'allowed-once' && result.decisions === 1);
    assert.equal(commits(), 1);
    assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
    writeFileSync(join(root, 'src/example.js'), Array.from({ length: 75 }, (_, n) => 'export const n' + n + '=2;\n').join(''));
    git('add', 'src/example.js');
    const review = await rpc('prepare', { revision:plan.revision, confirmed:true, command:'node --test fixture.test.mjs' });
    reviewId = review.tasks[0].id;
    assert.notEqual(reviewId, plan.tasks[0].id);
    view = await rpc('coordinate', { lead: original });
    view = await rpc('coordinate', control(view, 'freeze', original));
    assert.equal(view.orchestration.transfer.enabled, true);
    transfer = control(view, 'transfer', original, { enableTeam: true, checkpoint: view.orchestration.checkpoint.id });
    const creating = boundary.startsWith('B08');
    const expected = creating ? 'issued' : 'committed';
    if (boundary === 'control') {
      const own = await rpc('coordinate', transfer);
      before = verify(expected);
      assert.equal(own.lead, target);
    } else {
      let settled = false;
      const pending = rpc('coordinate', transfer, { marked: true }).then(() => 'answered', e => e.cause?.code).finally(() => { settled = true; });
      const point = creating ? 'registered-before-create-return' : 'committed-before-http-headers';
      await interrupt(point, () => {
        before = verify(expected);
        assert.equal(settled, false);
      });
      row.transport = await pending;
      assert.ok(['UND_ERR_SOCKET', 'ECONNRESET'].includes(row.transport));
      row.barrier = point;
    }
    row.before = { state: before.transfer.state, generation: before.generation,
      sessions: registrations()[0].sessions, materializedAtRegistration: registrations()[0].materialized };
    if (creating) assert.equal(row.before.materializedAtRegistration, boundary === 'B08-flush');
  });
  row.interrupted = boundary !== 'control';
  if (boundary === 'B04') {
    await host(f, 'restart', async ({ rpc, step }) => {
      assert.ok((await step('restart')).restored);
      const reuse = await step('reuse');
      assert.ok(!reuse.success && reuse.denied && !reuse.asked && !reuse.decisions);
      const data = disk.read();
      assert.deepEqual(data.exceptionAudit, [approved]);
      assert.equal(data.exception.state, 'spent');
      const view = await rpc('coordinate', { lead: original });
      assert.ok(view.orchestration.unresolvedOperations >= 1);
      assert.equal(commits(), 0);
      Object.assign(row, { barrier: 'spent-before-tool-body', commits: commits(), spent: true,
        effect: approved.effect, unresolved: view.orchestration.unresolvedOperations, repeatedApprovals: reuse.asked });
    });
    return;
  }
  assert.deepEqual(disk.read().coordination, before);
  await host(f, 'restart', async ({ rpc, step, marker }) => {
    assert.ok((await step('restart')).restored);
    const persisted = boundary !== 'B08';
    row.lookup = read(marker('lookup'));
    assert.deepEqual(row.lookup, { listed: Number(persisted), persisted, materialized: persisted });
    assert.deepEqual(await step('stale'), { denied: true, unchanged: true });
    assert.deepEqual(verify(before.transfer.state), before);
    if (!persisted) {
      // The original issue was published only in memory. Never infer a
      // successful recovery or try to issue a second native creation.
      await rpc('coordinate', transfer, { reject: 'conflict' });
      await rpc('coordinate', transfer, { reject: 'retry-limit' });
      const view = await rpc('coordinate', { lead: original });
      assert.equal(view.orchestration.frozen, true);
      assert.deepEqual(await step('old'), { denied: true, unchanged: true });
      assert.equal(existsSync(join(root, 'old-write.txt')), false);
      const c = verify('issued');
      assert.equal(c.transfer.lookup, 'native-session-by-id');
      assert.equal(c.transfer.disposition, 'uncertain');
      assert.equal(c.transfer.ack, undefined);
      assert.equal(c.records.length, 0);
      assert.equal(registrations().length, 1);
      assert.equal(commits(), 1);
      Object.assign(row, { generation: c.generation, state: c.transfer.state,
        effect: c.transfer.disposition, replays: 2, commits: commits() });
      return;
    }
    // A committed replay returns the owner but does not recreate a live agent.
    // Reattach its original scope explicitly, just as the user would.
    const replay = await rpc('coordinate', transfer);
    assert.equal(replay.orchestration.owner, target);
    const reconnected = await rpc('coordinate', control(replay, 'reconcileTransfer', target,
      { enableTeam: true, checkpoint: transfer.checkpoint }));
    assert.equal(reconnected.lead, target);
    const same = await rpc('coordinate', transfer);
    assert.equal(same.lead, target);
    assert.equal(same.hosts.length, 2);
    assert.deepEqual(await step('old'), { denied: true, unchanged: true });
    assert.equal(existsSync(join(root, 'old-write.txt')), false);
    const c = verify('committed');
    assert.deepEqual(registrations().map(e => e.source), ['startup', 'resume']);
    Object.assign(row, { generation: c.generation, state: c.transfer.state, signedAck: true, replays: 2 });
    await step('child');
    let work = await rpc('coordinate', control(same, 'dispatch', target, {
      model: 'tg-probe/offline', effort: 'low', role: 'review', taskId:reviewId,
    }));
    for (let i = 0; work.records[0]?.status === 'running' && i < 150; i++) {
      await wait(80);
      work = await rpc('coordinate', { lead: target });
    }
    assert.equal(work.records.length, 1);
    assert.equal(work.records[0].status, 'returned');
    row.childReads = (await step('readback')).reads;
    assert.equal(row.childReads, 1);
    const closed = await rpc('coordinate', control(work, 'finish', target));
    assert.equal(closed.orchestration.phase, 'closed');
    const data = disk.read();
    assert.equal(data.coordination.owner, target);
    assert.equal(data.coordination.phase, 'closed');
    assert.equal(data.exceptionAudit.length, 1);
    assert.equal(data.exceptionAudit[0].effect, 'observed-success');
    assert.equal(commits(), 1);
    row.commits = commits();
    row.outcome = { closed: true, file: digest(readFileSync(join(root, 'src/example.js'))),
      spent: data.coordination.spent, budget: closed.orchestration.budget, childReads: row.childReads };
  });
  const attempts = lines(join(home, 'write-attempts'));
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(x => x.denied && x.conflict));
  const events = registrations();
  Object.assign(row, { creates: events.filter(e => e.source === 'startup').length,
    resumes: events.filter(e => e.source === 'resume').length, oldAttempts: attempts.length,
    forbiddenWrites: Number(existsSync(join(root, 'old-write.txt'))) });
  assert.equal(row.forbiddenWrites, 0);
}

const cases = { control: 'control', B08: 'uncertain', 'B08-flush': 'recover', B09: 'recover', B04: 'uncertain' };
for (const [boundary, kind] of Object.entries(cases)) {
  const start = Date.now(), id = randomUUID();
  const row = { boundary, kind, status: 'NOT-RUN' };
  report.rows.push(row);
  if (boundary !== 'control' && report.rows[0].status !== 'PASS') { row.status = 'BLOCKED'; continue; }
  stage = 'prepare';
  try {
    const home = mkdtempSync(join(tmpdir(), 'tg-crash-'));
    const f = prepare(home, id);
    await exercise(f, row);
    row.signedLedger = true;
    if (kind === 'uncertain') assert.equal(row.effect, 'uncertain');
    else assert.deepEqual(row.outcome, report.rows[0].outcome);
    stage = 'cleanup';
    assert.ok(dirname(realpathSync(home)) === join(lab, 'tmp') && readFileSync(join(home, 'fixture-id'), 'utf8') === id);
    assert.equal(realpathSync(f.link), source);
    unlinkSync(f.link);
    rmSync(home, { recursive: true, maxRetries: 4 });
    assert.ok(!existsSync(home));
    row.cleaned = true;
    row.status = 'PASS';
  } catch (error) {
    row.status = 'FAIL';
    row.stage = stage;
    row.line = Number(error.stack?.match(/desktop-faults\.mjs:(\d+)/)?.[1]);
  }
  row.elapsedMs = Date.now() - start;
}
report.stable = report.signature === fingerprint();
if (deployment) assert.deepEqual(verifyCandidate(), deployment);
report.ok = report.stable && report.rows.every(row => row.status === 'PASS');
const passed = report.rows.filter(row => row.status === 'PASS');
report.summary = { controls: passed.filter(row => row.kind === 'control').length,
  interruptions: passed.filter(row => row.interrupted).length,
  recovered: passed.filter(row => row.kind === 'recover').length,
  uncertain: passed.filter(row => row.kind === 'uncertain').length };
console.log(redactTextForOutput(JSON.stringify(report, null, 2)));
if (!report.ok) process.exitCode = 1;
