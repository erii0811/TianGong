import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createEngineeringService as createNativeService } from '../src/dsh/engineering/service.mjs';
// 用固定范围独立回归取证与协作。公开入口的 Git 候选另由 autonomy-gates 测试。
const createEngineeringService = (ctx, options) => createNativeService(ctx, options, (_, input) => input);

const command = 'node --test sample.test.mjs';
const task = { id: 'A', title: '验证入口', command, files: ['source.js', 'style.css'], dependsOn: [], acceptance: '读取完成' };
const plan = { revision: 0, title: '工作区范围', tasks: [task] };

function harness(t, { backend = 'json-file' } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'tg-eng-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const other = join(base, 'other');
  const dshHome = join(base, 'profile');
  const change = (path, text) => writeFileSync(join(root, path), text);
  mkdirSync(root);
  mkdirSync(other);
  change('source.js', 'export default 1;');
  change('style.css', 'a {}');
  change('sample.test.mjs', "import { test } from 'node:test'; test('real sample', () => {});");
  const hooks = new Map();
  const off = [];
  const store = { readOnly: false, backend };
  const agent = { id: 'session-one', session: { id: 'session-one', header: { cwd: root } } };
  const ctx = {
    on(name, fn) {
      assert.ok(!hooks.has(name));
      hooks.set(name, fn);
      return () => { hooks.delete(name); off.push(name); };
    },
    agents: { list: () => [agent] },
    workingDirectory: { get: (session) => session.header.cwd },
  };
  const start = (opts = {}) => {
    const service = createEngineeringService(ctx, { dshHome, defaultWorkspaceRoot: root, store, ...opts });
    t.after(() => service.dispose());
    return service;
  };
  const result = (value = {}) => ({
    isError: false, value: {
      kind: 'foreground', exitCode: 0, timedOut: false, aborted: false, signal: null, cwd: root,
      stdout: { text: 'ok 1 - real sample\n# tests 1\n# pass 1\n# fail 0\n', truncated: false },
      stderr: { text: '', truncated: false }, ...value,
    },
  });
  const exec = (cmd = command) => ({ name: 'pwsh', agent, arguments: { command: cmd } });
  const run = async (input = exec(), output = result(), final = output) => {
    let called = 0;
    const value = await hooks.get('tools/execute')(input, async () => { called++; return output; });
    assert.equal(value, output);
    assert.equal(called, 1);
    assert.equal(hooks.get('tools/result')(input, final), undefined);
  };
  return { root, other, dshHome, agent, ctx, hooks, off, start, store, result, exec, run, change };
}

test('DSH foreground test evidence, explicit acceptance, restart, and file-level incremental review', async (t) => {
  const h = harness(t);
  let service = h.start();
  const initial = await service.prepare({ ...plan, tasks: [
    task,
    { ...task, id: 'B', dependsOn: ['A'], files: ['style.css'] },
    { ...task, id: 'C', files: ['style.css'] },
  ] });
  assert.deepEqual(initial.tasks.map((x) => x.status), ['ready', 'blocked', 'ready']);
  await assert.rejects(service.verify({ revision: 1, taskId: 'A', passed: true, receiptId: 'fake' }),
    { code: 'tiangong/evidence-required' });
  const input = h.exec();
  const result = await h.hooks.get('tools/execute')(input, async () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const text = execFileSync(process.execPath, ['--test', 'sample.test.mjs'], { cwd: h.root, encoding: 'utf8', env });
    return h.result({ stdout: { text, truncated: false } });
  });
  assert.equal((await service.overview()).receipts.length, 0);
  h.hooks.get('tools/result')(input, result);
  const view = await service.overview();
  assert.deepEqual(view.tasks.map((x) => x.canVerify), [true, false, true]);
  assert.equal(view.receipts[0].passed, 1);
  await assert.rejects(service.verify({ revision: 1, taskId: 'B' }), { code: 'tiangong/evidence-required' });
  await assert.rejects(service.verify({ revision: 1, taskId: 'A', receiptId: 'fake' }), { code: 'tiangong/conflict' });
  await service.verify({ revision: 1, taskId: 'A', receiptId: view.receipts[0].id });
  await service.verify({ revision: 2, taskId: 'B', receiptId: view.receipts[0].id });
  await service.verify({ revision: 3, taskId: 'C', receiptId: view.receipts[0].id });
  service.dispose();
  service.dispose();
  assert.deepEqual(h.off, ['tools/result', 'tools/execute']);
  assert.equal(h.hooks.size, 0);
  await assert.rejects(service.overview(), { code: 'tiangong/cancelled' });
  service = h.start();
  assert.deepEqual((await service.overview()).tasks.map((x) => x.status), ['verified', 'verified', 'verified']);
  h.change('source.js', 'export default 2;');
  const after = await service.overview();
  assert.deepEqual(after.tasks.map((x) => x.status), ['stale', 'blocked', 'verified']);
  assert.deepEqual(after.tasks[0].changedFiles, ['source.js']);
  assert.deepEqual(after.tasks[0].reusedFiles, ['style.css']);
  assert.deepEqual(after.receipts[0].taskIds, ['C']);
  h.change('sample.test.mjs', 'test changed');
  assert.equal((await service.overview()).receipts[0].valid, false);
});

test('reject command substitution, spurious results, wrong working directory, failure and background', async (t) => {
  const h = harness(t);
  const service = h.start();
  await service.prepare(plan);
  h.hooks.get('tools/result')(h.exec(), h.result());
  for (const name of ['npm test', 'echo # pass 1', command + '; echo OK', 'node --test', command + ' | cat']) {
    await h.run(h.exec(name));
  }
  await h.run({ ...h.exec(), host: { id: 'remote' } });
  await h.run({ ...h.exec(), arguments: { command, run_in_background: true } });
  await h.run({ ...h.exec(), arguments: { command, workdir: h.other } });
  await h.run({ ...h.exec(), signal: { aborted: true } });
  const a = h.exec();
  await h.hooks.get('tools/execute')(a, async () => h.result());
  h.hooks.get('tools/result')({ ...a }, h.result());
  assert.deepEqual((await service.overview()).receipts, []);
  for (const invalid of [
    { cwd: h.other }, { exitCode: 1 }, { exitCode: null }, { kind: 'promoted' }, { signal: 'SIGTERM' },
    { kind: 'background' }, { sandbox: { denied: true } }, { aborted: true }, { timedOut: true },
    { stdout: { text: '# pass 1\n# fail 0\n', truncated: true } },
    { stdout: { text: '# pass 1\n# fail 1\n', truncated: false } },
    { stdout: { text: '# pass 0\n# fail 0\n', truncated: false } },
    { stdout: { text: 'Looks good', truncated: false } },
  ]) {
    await h.run(h.exec(), h.result(invalid));
    assert.equal((await service.overview()).tasks[0].canVerify, false,
      invalid.kind === 'background' ? 'background result issued a receipt' : 'invalid result issued a receipt');
  }
  await h.run(h.exec(), h.result(), { isError: true });
  assert.equal((await service.overview()).tasks[0].canVerify, false);
  await h.run();
  assert.equal((await service.overview()).tasks[0].canVerify, true);
  await h.run(h.exec(), h.result({ exitCode: 1 }));
  assert.equal((await service.overview()).tasks[0].canVerify, false);
});

test('late successful completions cannot override newer failures or changes during execution', async (t) => {
  const h = harness(t);
  const service = h.start();
  await service.prepare(plan);
  const first = h.exec();
  const value = await h.hooks.get('tools/execute')(first, async () => h.result());
  await h.run(h.exec(), h.result({ exitCode: 1 }));
  h.hooks.get('tools/result')(first, value);
  assert.deepEqual((await service.overview()).receipts, []);
  const second = h.exec();
  await h.hooks.get('tools/execute')(second, async () => { h.change('source.js', 'changed'); return value; });
  h.hooks.get('tools/result')(second, value);
  assert.deepEqual((await service.overview()).receipts, []);
  await h.run();
  const updated = await service.prepare({ ...plan, revision: 1, tasks: [{ ...task, acceptance: 'new criterion' }] });
  assert.equal(updated.tasks[0].canVerify, false);
  await assert.rejects(service.prepare(plan), { code: 'tiangong/conflict' });
});

test('workspace ownership and native Team/job views exclude unowned, remote and unrelated tasks', async (t) => {
  const h = harness(t);
  const other = { id: 'two', session: { id: 'two', header: { cwd: h.other } } };
  const remote = { id: 'remote', session: { id: 'remote', header: { cwd: h.root } } };
  h.ctx.workingDirectory.host = (s) => s === remote.session ? { id: 'remote' } : undefined;
  h.ctx.agents.list = () => [h.agent, other, remote];
  h.ctx.agentTeams = { listTasks(agent) {
    return [{ id: '1', subject: agent.id + ' subject', status: 'pending', description: 'hidden' }];
  } };
  h.ctx.jobs = { list(owner) {
    return [{ owner, kind: 'bash', id: 'local', label: 'hidden', status: 'completed' },
      { kind: 'unowned', id: 'u', status: 'running' }, { owner: 'ghost', kind: 'other', status: 'running' }];
  } };
  const service = h.start();
  const view = await service.prepare(plan);
  assert.deepEqual(view.teams.map((x) => x.name), ['session-one subject']);
  assert.deepEqual(view.jobs.map((x) => x.name), ['bash']);
  assert.equal(view.receipts.length, 0);
  assert.doesNotMatch(JSON.stringify(view), /hidden/);
  assert.equal((await service.overview({ workspaceRoot: h.other })).revision, 0);
  await assert.rejects(service.overview({ workspaceRoot: h.dshHome }), { code: 'tiangong/workspace-required' });
  h.store.readOnly = true;
  await assert.rejects(service.prepare({ ...plan, revision: 1 }), { code: 'tiangong/read-only' });
  await h.run();
  assert.equal((await service.overview()).receipts.length, 0);
  service.dispose();
  const noWorkspace = h.start({ defaultWorkspaceRoot: () => '' });
  assert.equal((await noWorkspace.overview()).readOnly, true);
  await assert.rejects(noWorkspace.prepare(plan), { code: 'tiangong/workspace-required' });
});

test('reject forged evidence facts, cycles, path traversal, command chains and ledger tampering', async (t) => {
  const h = harness(t);
  const service = h.start();
  for (const tasks of [
    [task, task], [{ ...task, dependsOn: ['missing'] }],
    [{ ...task, dependsOn: ['B'] }, { ...task, id: 'B', dependsOn: ['A'] }],
    [{ ...task, files: ['../other/file'] }], [{ ...task, files: ['.env'] }],
    [{ ...task, command: 'node --test ; exit 0' }], [{ ...task, title: 'ghp_' + 'aB9v1r'.repeat(6) }],
  ]) await assert.rejects(service.prepare({ ...plan, tasks }));
  symlinkSync(h.other, join(h.root, 'link'), 'junction');
  await assert.rejects(service.prepare({ ...plan, tasks: [{ ...task, files: ['link/item.js'] }] }));
  const view = await service.prepare({ ...plan, tasks: [{ ...task, status: 'verified', canVerify: true }], receipts: [{}] });
  assert.equal(view.tasks[0].status, 'ready');
  assert.equal(view.tasks[0].canVerify, false);
  const dir = join(h.dshHome, 'tiangong', 'delivery');
  const file = join(dir, readdirSync(dir).find((item) => item.endsWith('.json')));
  const raw = readFileSync(file, 'utf8');
  assert.equal(raw.includes(h.root), false);
  assert.doesNotMatch(raw, /export default/);
  const tampered = JSON.parse(raw);
  tampered.data.revision = 78;
  writeFileSync(file, JSON.stringify(tampered));
  await assert.rejects(service.overview(), { code: 'tiangong/corrupt-evidence' });
  await assert.rejects(service.prepare({ ...plan, revision: 78 }), { code: 'tiangong/corrupt-evidence' });
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(tampered));
});

test('memory-only backend, npm script verification and locked input manifest changes', async (t) => {
  const h = harness(t, { backend: 'memory' });
  const service = h.start();
  await service.prepare({ ...plan, tasks: [{ ...task, command: 'npm test' }] });
  h.change('package.json', JSON.stringify({ scripts: { test: 'echo pass' } }));
  await h.run(h.exec('npm test'));
  assert.equal((await service.overview()).tasks[0].canVerify, false);
  mkdirSync(join(h.root, 'test'));
  h.change('test/main.test.mjs', 'import "../sample.test.mjs";');
  h.change('package.json', JSON.stringify({ scripts: { test: 'node --test test/*.test.mjs' } }));
  await h.run(h.exec('npm test'));
  assert.equal((await service.overview()).tasks[0].canVerify, true);
  h.change('package-lock.json', '{}');
  assert.equal((await service.overview()).tasks[0].canVerify, false);
  assert.throws(() => readdirSync(h.dshHome), { code: 'ENOENT' });
});

test('expired receipts are not accepted and disposal during a command cannot seal a new receipt', async (t) => {
  const h = harness(t);
  const service = h.start();
  await service.prepare(plan);
  await h.run();
  const at = (await service.overview()).receipts[0].at;
  const original = Date.now;
  try {
    Date.now = () => at + 86400001;
    assert.equal((await service.overview()).receipts[0].valid, false);
    await assert.rejects(service.verify({ revision: 1, taskId: 'A' }), { code: 'tiangong/evidence-required' });
  } finally {
    Date.now = original;
  }
  const input = h.exec();
  const result = h.hooks.get('tools/result');
  const output = await h.hooks.get('tools/execute')(input, async () => { service.dispose(); return h.result(); });
  result(input, output);
  assert.equal(h.hooks.size, 0);
  assert.deepEqual((await h.start().overview()).receipts, []);
});

test('corrupt storage and observer registration failures cannot block tools or leave a dangling hook', async (t) => {
  const h = harness(t);
  const service = h.start({ logger: { warn() { throw new Error('logger unavailable'); } } });
  await service.prepare(plan);
  const dir = join(h.dshHome, 'tiangong', 'delivery');
  const key = join(dir, readdirSync(dir).find((item) => item.endsWith('.key')));
  writeFileSync(key, 'corrupt');
  await h.run();
  service.dispose();
  const on = h.ctx.on;
  h.ctx.on = (name, fn) => {
    if (name === 'tools/result') throw new Error('unsupported');
    return on(name, fn);
  };
  h.start();
  assert.equal(h.hooks.size, 0);
});

test('自动发现和包脚本锁定入口，重跑需要重新验收，中止排队写不递增版本', async t => {
  const h = harness(t);
  const service = h.start();
  const tasks = ['node --test', 'npm test'].map((command, i) => ({ ...task, command, id: 't' + i }));
  h.change('package.json', JSON.stringify({ scripts: { test: 'node --test sample.test.mjs' } }));
  const signal = new AbortController();
  const waiting = service.prepare({ ...plan, tasks }, signal.signal);
  signal.abort();
  await assert.rejects(waiting, { code: 'tiangong/cancelled' });
  assert.equal((await service.overview()).revision, 0);
  await service.prepare({ ...plan, tasks });
  for (const item of tasks) await h.run(h.exec(item.command));
  assert.ok((await service.overview()).tasks.every(x => x.canVerify));
  await service.verify({ taskId: 't0', revision: 1, receiptId: (await service.overview()).tasks[0].receiptId });
  await h.run(h.exec(tasks[0].command));
  assert.equal((await service.overview()).tasks[0].status, 'stale');
  h.change('sample.test.mjs', 'throw new Error("changed")');
  assert.ok((await service.overview()).tasks.every(x => !x.canVerify));
});

test('真实空 Node 文件、非终态与缺少用例名的汇总不能验收', async t => {
  const h = harness(t);
  const service = h.start();
  await service.prepare(plan);
  h.change('sample.test.mjs', '// empty\n');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (const reporter of ['spec', 'tap']) {
    const text = execFileSync(process.execPath, ['--test', '--test-reporter=' + reporter, 'sample.test.mjs'],
      { cwd: h.root, encoding: 'utf8', windowsHide: true, env });
    assert.match(text, /sample\.test\.mjs/);
    await h.run(h.exec(), h.result({ stdout: { text, truncated: false } }));
    assert.equal((await service.overview()).tasks[0].canVerify, false);
  }
  h.change('sample.test.mts', '// empty');
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    const text = execFileSync(process.execPath, ['--test'], { cwd: h.root, encoding: 'utf8', windowsHide: true, env });
    assert.match(text, /sample\.test\.mts/);
    await service.prepare({ ...plan, revision: 1, tasks: [{ ...task, command: 'node --test' }] });
    await h.run(h.exec('node --test'), h.result({ stdout: { text, truncated: false } }));
    assert.equal((await service.overview()).tasks[0].canVerify, false);
    await service.prepare({ ...plan, revision: 2 });
  }
  for (const flags of [{ status: 'running' }, { cancelled: true }, { ok: false }, { aborted: true }]) {
    await h.run(h.exec(), { ...h.result(), ...flags });
    assert.equal((await service.overview()).tasks[0].canVerify, false);
  }
  await h.run(h.exec(), h.result({ stdout: { text: '# tests 1\n# pass 1\n# fail 0\n', truncated: false } }));
  assert.equal((await service.overview()).tasks[0].canVerify, false);
});

test('同一回执逐任务验收，旧草稿、缺失回执和过期重跑不能借用其他任务', async t => {
  const h = harness(t);
  const service = h.start();
  await service.prepare({ ...plan, tasks: [task, { ...task, id: 'B', files: ['style.css'] },
    { ...task, id: 'C', dependsOn: ['A','B'] }] });
  await h.run();
  const { tasks } = await service.overview();
  assert.deepEqual(tasks.map(item => item.sharedWith), [['B'], ['A'], []]);
  const receiptId = tasks[0].receiptId;
  await assert.rejects(service.verify({ revision: 1, taskId: 'A' }), { code: 'tiangong/conflict' });
  await service.verify({ revision: 1, taskId: 'A', receiptId });
  await service.verify({ revision: 2, taskId: 'B', receiptId });
  service.checkSource(h.root, 'A', receiptId);
  h.change('source.js', 'export default 2;');
  assert.throws(() => service.checkSource(h.root, 'A', receiptId), { code: 'tiangong/evidence-required' });
  service.checkSource(h.root, 'B', receiptId);
  await h.run();
  await assert.rejects(service.verify({ revision: 3, taskId: 'A', receiptId }), { code: 'tiangong/conflict' });
  h.change('source.js', Buffer.alloc(4 * 1024 * 1024 + 1));
  const after = (await service.overview()).tasks;
  assert.equal(after[0].snapshotUnavailable, true);
  assert.equal(after[1].snapshotUnavailable, false);
  assert.deepEqual(after[0].reusedFiles, ['style.css']);
});

test('Jest 和 Vitest 的根配置改变时使已经确认的回执失效', async t => {
  for (const [runner, file] of [['jest','jest.config.js'], ['vitest run','vitest.config.ts']]) {
    const h = harness(t);
    const service = h.start();
    h.change('package.json', JSON.stringify({ scripts: { test: runner } }));
    await service.prepare({ ...plan, tasks: [{ ...task, command: 'npm test' }] });
    await h.run(h.exec('npm test'), h.result({ stdout: { text: 'Tests: 1 passed, 1 total', truncated: false } }));
    const { tasks } = await service.overview();
    await service.verify({ revision: 1, taskId: 'A', receiptId: tasks[0].receiptId });
    h.change(file, 'export default {}');
    assert.equal((await service.overview()).tasks[0].status, 'stale');
  }
});

test('Node 自动发现包含 target 内实际执行的测试文件，修改后不得重用', async t => {
  const h = harness(t);
  mkdirSync(join(h.root, 'target'));
  const entry = 'target/second.test.mjs';
  h.change(entry, "import {test} from 'node:test'; test('nested sample', () => {});");
  const service = h.start();
  await service.prepare({ ...plan, tasks: [{ ...task, command: 'node --test' }] });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const text = execFileSync(process.execPath, ['--test'], { env, cwd: h.root, encoding: 'utf8', windowsHide: true });
  assert.match(text, /nested sample/);
  await h.run(h.exec('node --test'), h.result({ stdout: { text, truncated: false } }));
  const { tasks } = await service.overview();
  await service.verify({ revision: 1, taskId: 'A', receiptId: tasks[0].receiptId });
  h.change(entry, 'throw new Error("changed")');
  assert.equal((await service.overview()).tasks[0].status, 'stale');
});
