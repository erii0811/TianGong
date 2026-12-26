// B11 / B12. The parent owns the checkpoints and oracle. Only workers import Host code.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const sha = value => createHash('sha256').update(value).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const directories = root => ({
  workspaceRoot: join(root, 'project'), dshHome: join(root, 'home'),
  memory: join(root, 'project', '.tiangong-dsh', 'memory'),
});
const title = 'Fixture guide';
const body = 'Check the final result';
const original = 'Original note';
const conflict = 'tiangong/conflict';
const canonical = path => path.replaceAll('\\', '/').replace(/^[A-Z]:/, drive => drive.toLowerCase());
const name = 'fixture';
const decision = (id, action, extra) => ({ id, action, confirmed: true, ...extra });

// A scoped DSH skills stand-in. Process exit destroys the scope. Explicit disposer
// calls are recorded separately and never manufactured by the parent on exit.
function scopedHost(workspaceRoot, checkpoint, record) {
  const registry = new Map();
  const listeners = new Set();
  const skills = {
    register(item) {
      checkpoint('before');
      if (registry.has(item.name)) throw Error();
      registry.set(item.name, item);
      record('register', item);
      checkpoint('after');
      return () => {
        if (registry.get(item.name) !== item) throw Error();
        registry.delete(item.name);
        record('off', item.metadata.registration);
      };
    },
    get(key, options) {
      assert.equal(options.cwd, workspaceRoot);
      const entry = options.scope === agent ? registry.get(key) : undefined;
      record(options.scope === agent ? 'get' : 'global', entry?.metadata.registration ?? null);
      return entry;
    },
    snapshot() { return { complete: true }; },
  };
  const agent = { id: 'asset-agent', status: 'idle', ctx: { skills },
    session: { id: 'asset-agent', header: { cwd: workspaceRoot } } };
  agent.scope = { ctx: agent.ctx };
  const ctx = {
    agents: { get: id => id === agent.id ? agent : undefined, list: () => [agent] },
    on(event, listener) {
      assert.equal(event, 'session/event');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { ctx, inspect: () => ({ listeners: listeners.size, entries: [...registry.values()] }) };
}

async function worker(boundary) {
  const root = process.cwd();
  const { dshHome, workspaceRoot, memory } = directories(root);
  const options = { dshHome, defaultWorkspaceRoot: workspaceRoot };
  const record = (event, value) => process.send({ event, value });
  let stop;
  const checkpoint = point => {
    if (stop !== point) return;
    process.send({ stopped: point });
    // Halt inside synchronous register / rename as well as at async boundaries.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    process.exit(2);
  };
  const methods = {};
  if (boundary === 'B11') {
    // Count real atomic replacements and deletions, independently of review results.
    for (const api of ['renameSync', 'unlinkSync']) {
      const real = fs[api];
      fs[api] = (...args) => {
        const path = args.at(-1);
        const target = !relative(memory, dirname(path)) && path.endsWith('.md') && basename(path) !== 'MEMORY.md';
        if (target) checkpoint('rawBefore');
        const result = real(...args);
        if (target) {
          record(api === 'renameSync' ? 'write' : 'delete', basename(path));
          checkpoint('raw');
        }
        return result;
      };
    }
    syncBuiltinESMExports();
    const { openTiangongStore } = await import('../../src/dsh/config/store.mjs');
    const { createMemoryService } = await import('../../src/dsh/memory/service.mjs');
    const { createMemoryReview } = await import('../../src/dsh/memory/review.mjs');
    const store = await openTiangongStore(null, { dshHome });
    const memoryService = createMemoryService({ ...options, store });
    for (const method of ['save', 'update', 'forget']) {
      const call = memoryService[method].bind(memoryService);
      memoryService[method] = async (...args) => {
        checkpoint('before');
        const result = await call(...args);
        checkpoint('after');
        return result;
      };
    }
    const review = createMemoryReview({ ...options, store, memoryService,
      checkSource(workspace, task, receipt) {
        const valid = !relative(workspace, workspaceRoot) && task === 'T1' && receipt === 'receipt-1'
          && fs.existsSync(join(root, 'receipt'));
        record('source', valid);
        return valid;
      },
    });
    Object.assign(methods, { ...review, save: memoryService.save,
      async dispose() { await review.dispose(); await store.close(); } });
  } else {
    const { createSkillService } = await import('../../src/dsh/skills/service.mjs');
    const { ctx, inspect } = scopedHost(workspaceRoot, checkpoint, record);
    const service = createSkillService({ ...options, ctx });
    Object.assign(methods, service, { inspect, async dispose() { await service.dispose(); return inspect(); } });
  }
  process.on('message', async ({ method, payload, cut }) => {
    stop = cut;
    try {
      const rpc = boundary === 'B12' && method === 'decide' ? { viaRpc: true } : {};
      const value = await methods[method]({ ...payload, ...rpc, workspaceRoot });
      // Drop the entire application reply. The barrier is only a transport signal.
      checkpoint('lost');
      process.send({ value });
    } catch (error) {
      process.send({ code: error?.code === conflict ? conflict : 'worker-error' });
    }
    if (method === 'dispose') process.disconnect();
  });
}

function launch(root, boundary, events, children) {
  const child = fork(self, ['--worker', boundary], {
    cwd: root, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { HOME: root, USERPROFILE: root, DSH_HOME: directories(root).dshHome,
      TMP: root, TEMP: root, TMPDIR: root, SystemRoot: process.env.SystemRoot },
  });
  children.add(child);
  let pending;
  const closed = new Promise(resolveExit => child.once('exit', (code, signal) => {
    children.delete(child);
    pending?.reject(Error('worker-exit'));
    resolveExit({ code, signal });
  }));
  child.on('error', () => pending?.reject(Error('worker-error')));
  child.on('message', message => {
    if (message.event) events.push({ ...message, pid: child.pid });
    else pending?.resolve(message);
  });
  async function call(method, payload = {}, cut) {
    assert.ok(!pending && children.has(child));
    let timer;
    try {
      const result = await new Promise((resolveCall, reject) => {
        pending = { resolve: resolveCall, reject };
        timer = setTimeout(() => reject(Error('worker-timeout')), 15_000);
        child.send({ method, payload, cut });
      });
      if (cut === 'reject') {
        assert.equal(result.code, conflict, 'rejected');
      } else if (cut) {
        assert.equal(result.stopped, cut, 'barrier');
        assert.ok(child.kill('SIGKILL'));
        const exit = await closed;
        assert.ok(exit.signal === 'SIGKILL' || (process.platform === 'win32' && exit.code !== 0));
      } else {
        assert.equal(result.code, undefined, method);
        if (method === 'dispose') {
          assert.equal((await closed).code, 0);
          if (boundary === 'B12') assert.deepEqual(result.value, { entries: [], listeners: 0 });
        }
      }
      return result.value;
    } finally {
      clearTimeout(timer);
      pending = null;
    }
  }
  return call;
}

function ledger(root, area) {
  const folder = join(directories(root).dshHome, 'tiangong', area);
  const files = fs.readdirSync(folder).filter(file => file.endsWith('.json'));
  assert.equal(files.length, 1);
  const doc = json(join(folder, files[0]));
  if (area === 'reviews') {
    assert.equal(doc.rows.length, 1);
    return doc.rows[0];
  }
  assert.equal(doc.digest, sha(JSON.stringify([area, doc.name, doc.state])));
  return doc.state;
}

function memoryImage(root) {
  const { memory } = directories(root);
  if (!fs.existsSync(memory)) return null;
  const paths = fs.readdirSync(memory).filter(file => file.endsWith('.md') && file !== 'MEMORY.md');
  assert.ok(paths.length <= 1);
  if (!paths.length) return null;
  const path = join(memory, paths[0]);
  const st = fs.lstatSync(path, { bigint: true });
  assert.ok(st.isFile() && st.nlink === 1n);
  const raw = fs.readFileSync(path, 'utf8');
  return { key: 'project:' + paths[0], hash: sha(raw).slice(0, 16), body: raw.split('\n---\n').at(-1).trim(),
    receipt: raw.split('\n---\n')[0].includes('T1 · receipt-1'),
    identity: sha([st.dev, st.ino, st.birthtimeNs, st.mtimeNs].join(':')).slice(0, 16) };
}

async function memoryCase({ root, start, events, facts }, variant, correction, undo, raw = false) {
  let call = start();
  const receipt = join(root, 'receipt');
  fs.writeFileSync(receipt, 'accepted');
  const draft = { scope: 'project', title, body };
  if (correction) {
    await call('save', { ...draft, memoryType: 'lesson', body: original });
    const image = memoryImage(root);
    Object.assign(draft, { kind: 'correction', key: image.key, expectedHash: image.hash });
  } else Object.assign(draft, { kind: 'experience', taskId: 'T1', source: 'receipt-1' });
  const { proposal: { id } } = await call('propose', draft);
  if (undo) await call('decide', decision(id, 'approve'));
  const request = decision(id, undo ? 'undo' : 'approve');
  const before = memoryImage(root);
  const prior = ledger(root, 'reviews');
  assert.equal(prior.status, undo ? 'approved' : 'pending');
  assert.equal(before?.body, undo ? body : correction ? original : undefined);
  if (before) assert.equal(before.identity, undo ? prior.fileIdentity : prior.expectedIdentity);
  if (!correction) {
    const { workspaceRoot } = directories(root);
    const st = fs.lstatSync(workspaceRoot, { bigint: true });
    assert.equal(prior.sourceRoot, sha(JSON.stringify([canonical(workspaceRoot), null, String(st.dev), String(st.ino), String(st.birthtimeNs)])));
    assert.equal(prior.source, 'T1 · receipt-1');
    assert.ok(events.filter(e => e.event === 'source' && e.value).length >= (undo ? 3 : 1));
    if (before) assert.ok(before.receipt);
  }
  const offset = events.length;
  const effects = () => events.slice(offset).filter(e => ['write', 'delete'].includes(e.event));
  if (variant === 4) {
    // A second actor replaces the file by an identical byte image or revokes
    // the receipt after the old reader has selected its proposal.
    const other = start();
    assert.equal((await other('overview')).proposals[0].id, id);
    if (before) {
      const file = join(directories(root).memory, before.key.slice(8));
      const copy = join(root, 'replacement');
      fs.copyFileSync(file, copy);
      fs.renameSync(copy, file);
      const replacement = memoryImage(root);
      assert.equal(replacement.hash, before.hash);
      assert.notEqual(replacement.identity, before.identity);
    } else fs.unlinkSync(receipt);
    const winner = memoryImage(root);
    await call('decide', request, 'reject');
    assert.deepEqual(memoryImage(root), winner);
    assert.deepEqual(ledger(root, 'reviews'), prior);
    assert.equal(effects().length, 0);
    await other('dispose');
    await call('dispose');
    facts.rejected++;
    return;
  }
  if (!variant) await call('decide', request);
  else {
    const cut = raw ? (variant === 1 ? 'rawBefore' : 'raw') : ['control', 'before', 'after', 'lost'][variant];
    await call('decide', request, cut);
    facts.kills++;
    const stopped = ledger(root, 'reviews');
    const actual = memoryImage(root);
    assert.equal(effects().length, variant === 1 ? 0 : 1);
    if (variant === 1) {
      assert.deepEqual(actual, before);
      if (raw && undo && !correction) assert.equal(stopped.stagedDeleted, true);
      else if (raw) {
        const stage = join(directories(root).memory, '.review-' + stopped.id + '.tmp');
        const st = fs.lstatSync(stage, { bigint: true });
        assert.equal(stopped.stagedIdentity, sha([st.dev, st.ino, st.birthtimeNs, st.mtimeNs].join(':')).slice(0, 16));
        assert.equal(stopped.stagedHash, sha(fs.readFileSync(stage)).slice(0, 16));
      }
    }
    else {
      assert.equal(actual?.body, undo ? correction ? original : undefined : body);
      assert.notEqual(actual?.identity, before?.identity);
      assert.equal(effects()[0].event, undo && !correction ? 'delete' : 'write');
      assert.equal('project:' + effects()[0].value, (actual ?? before).key);
    }
    if (variant === 2) {
      if (!actual) assert.equal(stopped.stagedDeleted, true);
      else {
        assert.equal(stopped.stagedIdentity, actual.identity);
        assert.equal(stopped.stagedHash, actual.hash);
        assert.equal(stopped.stagedKey, actual.key);
      }
    }
    assert.equal(stopped.transition, variant === 3 ? '' : request.action);
    call = start();
    const view = (await call('overview')).proposals[0];
    assert.equal(view.interrupted, variant !== 3);
    await call('decide', request, 'reject');
    facts.rejected++;
    assert.deepEqual(memoryImage(root), actual);
    assert.deepEqual(ledger(root, 'reviews'), stopped);
    if (variant !== 3) {
      assert.ok(view.canReconcile, 'canReconcile');
      await call('decide', decision(id, 'reconcile'));
      facts.confirmations++;
      assert.deepEqual(memoryImage(root), actual);
      if (variant === 1) {
        assert.equal(ledger(root, 'reviews').status, prior.status);
        await call('decide', request);
      }
    }
  }
  const row = ledger(root, 'reviews');
  const image = memoryImage(root);
  assert.equal(row.status, undo ? 'undone' : 'approved');
  assert.equal(row.transition, '');
  assert.equal(row.source, prior.source);
  assert.equal(row.sourceRoot, prior.sourceRoot);
  assert.equal(image?.body, undo ? correction ? original : undefined : body);
  if (!undo) {
    assert.equal(row.fileIdentity, image.identity);
    assert.equal(row.appliedHash, image.hash);
    assert.equal(row.key, image.key);
    if (!correction) assert.ok(image.receipt);
  }
  if (!correction && !undo) assert.ok(events.slice(offset).filter(e => e.event === 'source' && e.value).length >= 2);
  assert.deepEqual(effects().map(e => e.event), [undo && !correction ? 'delete' : 'write']);
  const index = fs.readFileSync(join(directories(root).memory, 'MEMORY.md'), 'utf8');
  assert.equal(index.includes(title), Boolean(image));
  facts.effects++;
  await call('dispose');
}

async function skillCase({ root, start, events, facts }, variant, stage) {
  let call = start();
  const current = () => ledger(root, 'skills');
  const registrations = () => events.filter(e => e.event === 'register');
  const draft = async content => (await call('draft', { name, body: content, license: 'MIT' })).version;
  const approve = async (target, entry, action = 'publish') => {
    const view = await target('overview');
    assert.ok(view.target);
    return decision(entry.id, action, { selectedKey: view.target });
  };
  async function verify(entry) {
    const disk = current();
    assert.equal(disk.intent, null);
    assert.equal(disk.bindings.length, 1);
    assert.equal(disk.bindings[0].id, entry.id);
    assert.equal(disk.bindings[0].enabled, true);
    assert.equal(disk.versions.find(v => v.id === entry.id).body, entry.body);
    const { entries, listeners } = await call('inspect');
    assert.equal(listeners, 1);
    assert.equal(entries.length, 1);
    const [actual] = entries;
    assert.equal(actual.name, 'tiangong-' + name);
    assert.equal(actual.content, entry.body);
    assert.equal(actual.metadata.version, entry.id);
    assert.deepEqual(actual.invocation, { modelInvocable: false, userInvocable: true });
    assert.ok(events.some(e => e.event === 'get' && e.value === actual.metadata.registration));
    assert.equal(events.filter(e => e.event === 'global' && e.value !== null).length, 0);
    assert.deepEqual((await call('overview')).versions.filter(v => v.status === 'active').map(v => v.id), [entry.id]);
  }
  const first = await draft('First version');
  const firstRequest = await approve(call, first);
  if (stage > 0) {
    await call('decide', firstRequest);
    await verify(first);
  }
  const second = stage ? await draft('Second version') : null;
  const secondRequest = stage ? await approve(call, second) : null;
  const oldDisable = stage === 2 ? await approve(call, first, 'disable') : null;
  if (stage === 2) {
    await call('decide', secondRequest);
    await verify(second);
  }
  const prior = [null, first, second][stage];
  const next = stage === 1 ? second : first;
  const action = stage === 2 ? 'rollback' : 'publish';
  const request = stage === 2 ? await approve(call, second, action) : stage ? secondRequest : firstRequest;
  const offset = registrations().length;
  if (variant === 4) {
    // Old selection arrives after a sibling publish, an upgrade or a rollback.
    // The rollback case includes delayed delivery of the original upgrade (ABA).
    const old = start();
    const candidate = prior ?? await draft('Competing version');
    const delayed = await approve(old, candidate);
    await call('decide', request);
    await verify(next);
    const winner = current();
    await old('decide', delayed, 'reject');
    await old('dispose');
    facts.rejected++;
    if (stage === 2) {
      await call('decide', secondRequest, 'reject');
      facts.rejected++;
      await call('decide', oldDisable, 'reject');
      facts.rejected++;
    }
    assert.deepEqual(current(), winner);
    assert.equal(registrations().length, offset + 1);
  } else if (!variant) {
    await call('decide', request);
    assert.equal(registrations().length, offset + 1);
  } else {
    await call('decide', request, ['control', 'before', 'after', 'lost'][variant]);
    facts.kills++;
    const stopped = current();
    assert.equal(registrations().length, offset + (variant === 1 ? 0 : 1));
    if (variant !== 1) {
      const { value } = registrations().at(-1);
      assert.equal(value.metadata.version, next.id);
      assert.equal(value.content, next.body);
      assert.equal(events.some(e => e.event === 'get' && e.value === value.metadata.registration), variant === 3);
    }
    if (variant === 3) {
      assert.equal(stopped.bindings[0].id, next.id);
      assert.equal(stopped.intent, null);
    } else {
      assert.equal(stopped.intent.id, next.id);
      assert.equal(stopped.intent.oldId, prior?.id ?? '');
      assert.equal(stopped.intent.action, action);
      assert.equal(stopped.bindings[0]?.id, prior?.id);
    }
    const count = registrations().length;
    call = start();
    const view = await call('overview');
    assert.equal(view.interrupted, variant !== 3);
    assert.ok(!view.versions.some(v => v.status === 'active'));
    await call('decide', request, 'reject');
    facts.rejected++;
    assert.equal(registrations().length, count);
    assert.deepEqual(current(), stopped);
    assert.deepEqual(await call('inspect'), { entries: [], listeners: 0 });
    if (variant !== 3) {
      // Explicitly resolve the interruption, prove the former version still
      // works, and issue a fresh approval in the replacement scope.
      await call('decide', await approve(call, next, 'disable'));
      assert.equal(current().intent, null);
      if (prior) {
        await call('decide', await approve(call, prior));
        await verify(prior);
        facts.oldVerified++;
      }
      await call('decide', await approve(call, stage === 2 ? second : next, action));
      facts.confirmations++;
    }
  }
  if (variant !== 3) await verify(next);
  assert.equal(current().bindings[0].rollbackId, prior?.id ?? '');
  const beforeDispose = registrations().length;
  await call('dispose');
  assert.equal(beforeDispose, registrations().length);
  const released = new Set(events.filter(e => e.event === 'off').map(e => e.value));
  const undisposed = registrations().filter(e => !released.has(e.value.metadata.registration));
  // Only a process killed between register and verify (or after a lost reply)
  // can lose a handle without running the disposer.
  assert.equal(undisposed.length, [2, 3].includes(variant) ? 1 : 0);
  if (undisposed.length) assert.equal(undisposed[0], registrations()[offset]);
  facts.scopeExits += undisposed.length;
  assert.deepEqual(fs.readdirSync(directories(root).workspaceRoot), []);
  facts.effects += registrations().length - offset;
}

async function fixture(boundary, facts, execute) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'tg-assets-')));
  const children = new Set();
  const events = [];
  try {
    fs.mkdirSync(directories(root).workspaceRoot);
    const start = () => launch(root, boundary, events, children);
    await execute({ root, start, events, facts });
    assert.equal(children.size, 0);
    assert.ok(!fs.existsSync(join(root, '.tiangong')));
    assert.ok(!fs.existsSync(join(root, 'home', 'tiangong', 'memory')));
    const residue = fs.readdirSync(root, { recursive: true }).filter(file => /[.](lock|tmp|reap)$/.test(file));
    facts.residue += residue.length;
    assert.deepEqual(residue, []);
    facts.checked++;
  } finally {
    await Promise.all([...children].map(child => new Promise(done => {
      child.once('exit', done);
      child.kill('SIGKILL');
    })));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    finally { facts.cleaned &&= !fs.existsSync(root); }
    assert.ok(facts.cleaned);
  }
}

const descriptions = {
  B11: ['新增、纠错与两类撤销的正文、身份和索引一致', '写前强停，人工核对前像并重新确认，目标各变更一次',
    '写后强停，人工核对后像，无重写', '丢应答后重发被拒，终态与原文件未变', '失效来源或同内容替换文件阻断旧请求'],
  B12: ['模拟作用域注册、升级、回滚后均读回唯一有效版本并清理', '注册前强停，旧选择拒绝，显式清除意图并重批',
    '注册后核对前强停，旧选择拒绝，显式重批并复核旧版', '丢应答后旧选择重送被拒，无重复注册',
    '新版本生效及回滚后拒绝迟到的发布和停用请求'],
};

export async function run() {
  const rows = [];
  for (const boundary of ['B11', 'B12']) {
    for (const variant of [0, 1, 2, 3, 4]) {
      const facts = { checked: 0, kills: 0, rejected: 0, effects: 0, confirmations: 0, oldVerified: 0,
        residue: 0, scopeExits: 0, failures: 0, cleaned: true };
      const kind = ['recover', 'uncertain', 'uncertain', 'reject', 'reject'][variant];
      let detail = descriptions[boundary][variant];
      const runCase = async execute => {
        try { await fixture(boundary, facts, execute); }
        catch (err) {
          facts.failures++;
          // Only emit a line number, never assertion operands, paths or user data.
          const line = err.stack?.match(/assetcases\.mjs:(\d+)/)?.[1] ?? '0';
          detail = '独立断言或注入屏障失败，脚本行 ' + line;
        }
      };
      if (boundary === 'B11') {
        for (const raw of [1, 2].includes(variant) ? [false, true] : [false]) {
          for (const correction of [false, true]) {
            for (const undo of [false, true]) await runCase(env => memoryCase(env, variant, correction, undo, raw));
          }
        }
      } else {
        for (const stage of [0, 1, 2]) await runCase(env => skillCase(env, variant, stage));
      }
      const controlFailed = variant > 0 && rows.find(row => row.boundary === boundary && !row.variant).status !== 'PASS';
      const status = facts.failures ? 'FAIL' : controlFailed ? 'BLOCKED' : 'PASS';
      if (status === 'BLOCKED') detail = '正常对照失败';
      rows.push({ boundary, variant, status, kind, detail, facts });
    }
  }
  return rows;
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  if (process.argv[2] === '--worker' && process.send) await worker(process.argv[3]);
  else {
    const rows = await run();
    console.log(JSON.stringify(rows));
    if (rows.some(row => row.status !== 'PASS')) process.exitCode = 1;
  }
}
