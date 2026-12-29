/**
 * node scripts/verify-rollback.mjs ../followup-base
 * 参数必须是受信任的本地旧版源码。各步重启 Node，真实读写合成数据。
 * 使用 JSON 回退存储和宿主接口桩，不启动 DSH，也不调用外部模型。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(import.meta.url);
const current = realpathSync(dirname(dirname(script)));
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, data, { flag: 'wx' });
const steps = ['baseline', 'upgrade', 'rollback', 'reupgrade', 'beforeStart', 'afterStart', 'recover'];
const interrupted = 73;
const route = { provider: 'tg-test', model: 'offline' };
const task = id => ({ id, title: id, files: [id + '.mjs'], dependsOn: [],
  acceptance: '校验合成样本', command: 'node --test ' + id + '.test.mjs' });
const tasks = ['first', 'second', 'pending'].map(task);
const conflict = { code: 'tiangong/conflict' };

function run(previous) {
  assert.notEqual(previous, current);
  assert.equal(read(join(previous, 'package.json')).name, '@erii0811/tiangong-dsh');
  const temp = realpathSync(tmpdir());
  const lab = mkdtempSync(join(temp, 'tg-rollback-'));
  try {
    const home = join(lab, 'home');
    const tmp = join(lab, 'tmp');
    const workspace = join(lab, 'workspace');
    const profile = join(home, '.dsh');
    for (const directory of [home, tmp, workspace, profile]) mkdirSync(directory);
    for (const { id } of tasks) {
      write(join(workspace, id + '.mjs'), 'export const value = 37;\n');
      write(join(workspace, id + '.test.mjs'), "import { test } from 'node:test'; import assert from 'node:assert/strict';\n"
        + "import { value } from './" + id + ".mjs'; test('sample', () => assert.equal(value, 37));\n");
    }
    const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, DSH_HOME: profile,
      TEMP: tmp, TMP: tmp, TMPDIR: tmp, NODE_DISABLE_COMPILE_CACHE: '1', NO_COLOR: '1' };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    for (const step of steps) {
      const result = spawnSync(process.execPath, [script, previous, step], {
        cwd: lab, env, windowsHide: true, timeout: 30000, encoding: 'utf8',
      });
      const crash = step === 'beforeStart' || step === 'afterStart';
      if (result.status !== (crash ? interrupted : 0)) {
        const line = result.stderr?.match(/^assertion-(\d+)$/m)?.[1];
        throw Error(step + (line ? '-' + line : ''));
      }
    }
  } finally {
    assert.equal(dirname(realpathSync(lab)), temp);
    assert.match(basename(lab), /^tg-rollback-[\w-]{6}$/);
    rmSync(lab, { recursive: true, force: true, maxRetries: 3 });
  }
}

// 只替代宿主服务。故障进程不调用 dispose，恢复进程只能读取磁盘上的真实检查点。
function host(workspace, step) {
  const hooks = new Map();
  const lead = { id: 'lab', session: { id: 'lab', header: { cwd: workspace } }, model: { current: () => route } };
  const board = step === 'recover' ? [read('native.json')] : [];
  const on = (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); };
  const ctx = {
    on, tools: { guard: fn => on('guard', fn) }, agents: { list: () => [lead] },
    llm: { resolveModelInfo: async (provider, id) => ({ provider, id, context: { contextWindow: 32000 } }) },
    agentTeams: {
      isEnabled: () => true, listTasks: () => structuredClone(board),
      async createTask() {
        if (step === 'beforeStart') return new Promise(() => {});
        assert.equal(step, 'afterStart');
        const row = { id: 'native', revision: 1, status: 'pending' };
        board.push(row);
        return { ...row };
      },
      async updateTask(parent, { taskId, expectedRevision, action, owner }) {
        assert.equal(parent, lead);
        assert.equal(taskId, board[0].id);
        assert.equal(expectedRevision, board[0].revision);
        assert.equal(action, 'reassign');
        return Object.assign(board[0], { revision: expectedRevision + 1, ownerId: owner, status: 'in_progress' });
      },
    },
    subagents: {
      rootOf: () => lead, capacityOf: () => ({ running: 0, limit: 2 }), resolveMaxDepth: () => 1,
      getProvider: () => ({ continuable: true, inheritsParentContext: false }),
      listDescendants: async () => [],
      async startActivation({ childId }) {
        ctx.started = (ctx.started ?? 0) + 1;
        return { childId, result: new Promise(() => {}), dispose: async () => {} };
      },
    },
  };
  return { ctx, lead, board, hooks };
}

async function testReceipt(engineering, { hooks, lead }, root, { id, command }) {
  const exec = { name: 'pwsh', agent: lead, arguments: { command } };
  const result = await hooks.get('tools/execute')(exec, async () => {
    const text = execFileSync(process.execPath, ['--test', id + '.test.mjs'],
      { cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true });
    return { isError: false, value: { kind: 'foreground', exitCode: 0, timedOut: false, aborted: false,
      signal: null, cwd: root, stdout: { text, truncated: false }, stderr: { text: '', truncated: false } } };
  });
  hooks.get('tools/result')(exec, result);
  const plan = await engineering.overview();
  const row = plan.tasks.find(x => x.id === id);
  assert.ok(row.canVerify && row.receiptId);
  await engineering.verify({ taskId: id, receiptId: row.receiptId, revision: plan.revision });
  write(id + '.receipt', JSON.stringify(row.receiptId));
}

async function verifyData(engineering, memory, store, count) {
  const plan = await engineering.overview();
  // 降级只读老账本，重新升级继续自己的证明。两个版本都不能沿用对方的回执。
  const selected = plan.board ? (count < 2 ? [] : [tasks[1]]) : [tasks[0]];
  if (plan.board) {
    assert.equal(plan.tasks.find(t => t.id === 'first')?.receiptId ?? null, null);
    assert.ok(plan.board.legacy.some(t=>t.id==='first'));
  }
  for (const { id } of selected) {
    const row = plan.tasks.find(t => t.id === id);
    assert.equal(row.status, 'verified');
    assert.equal(row.receiptId, read(id + '.receipt'));
    assert.ok(plan.receipts.some(r => r.id === row.receiptId && r.valid && r.passed === 1));
  }
  const notes = (await memory.list()).items;
  assert.equal(notes.length, count);
  for (let i = 1; i <= count; i++) {
    const { item } = await memory.get({ key: read(i + '.key') });
    assert.equal(item.scope, i === 2 ? 'global' : 'project');
    assert.equal(item.title, '样本 ' + i);
    assert.equal(item.body.trim(), '测试内容 ' + i);
    assert.equal(item.pinned, true);
    assert.deepEqual(item.triggers.keywords, ['sample' + i]);
  }
  assert.deepEqual(store.getSettings(), read(count + '.settings'));
}

async function checkpoint(engineering, h, step) {
  const { ctx, board, lead } = h;
  const view = () => engineering.coordinate({});
  let state = await view();
  assert.equal(state.mode, 'orchestrate');
  assert.equal(state.tokenBudget, 23000);
  const act = (action, extra = {}) => engineering.coordinate({ action, confirmed: true, revision: state.revision,
    epoch: state.epoch, lead: state.lead, model: state.routes[0], taskId: 'pending',
    binding: state.selection.items.find(x => x.id === 'pending').binding, child: state.records[0]?.child, ...extra });
  if (step === 'reupgrade') {
    assert.equal(state.epoch, read('checkpoint.json').epoch);
    return;
  }
  if (step !== 'beforeStart') {
    const r = state.records[0];
    assert.equal(r.status, 'interrupted');
    assert.equal(r.child, read(step === 'recover' ? 'published.json' : 'intent.json'));
    assert.equal(state.selection.items.find(t => t.id === 'pending').reason, 'active');
    await assert.rejects(act('dispatch'), conflict);
    await assert.rejects(act('dispatch', { binding: undefined }), { code: 'tiangong/not-selected' });
    await assert.rejects(act('checkpoint'), conflict);
    await assert.rejects(act('close'), conflict);
    await assert.rejects(engineering.prepare({ revision: state.revision, title: '覆盖', tasks }), conflict);
    if (step === 'recover') {
      assert.equal(r.started, true);
      assert.equal(board[0].ownerId, r.child);
      await assert.rejects(act('takeover'), conflict);
      const child = { kind: 'child', id: r.child, parentId: lead.id, mode: 'continuable', depth: 1, activity: 'running' };
      ctx.subagents.listDescendants = async () => [child];
      await assert.rejects(act('takeover'), conflict);
      child.activity = 'inactive';
    } else {
      assert.ok(!r.started);
      ctx.subagents.listDescendants = async () => [{ kind: 'diagnostic' }];
      await assert.rejects(act('takeover'), conflict);
      ctx.subagents.listDescendants = async () => [];
    }
    state = await act('takeover');
    assert.equal(state.records[0].status, 'takeover');
    assert.ok(!ctx.started);
    if (step === 'recover') {
      assert.equal(board[0].ownerId, lead.id);
      assert.equal(state.records.length, 2);
      return;
    }
  }
  await act('dispatch');
  await tick();
  const active = (await view()).records[0];
  assert.equal(active.status, 'running');
  if (step === 'afterStart') {
    assert.equal(ctx.started, 1);
    assert.equal(board[0].ownerId, active.child);
    write('native.json', JSON.stringify(board[0]));
    write('published.json', JSON.stringify(active.child));
  } else {
    assert.ok(!ctx.started && !active.started);
    write('intent.json', JSON.stringify(active.child));
  }
  process.exit(interrupted);
}

async function phase(previous, step) {
  const lab = process.cwd();
  assert.match(basename(lab), /^tg-rollback-[\w-]{6}$/);
  const root = realpathSync('workspace');
  const dshHome = realpathSync('home/.dsh');
  assert.equal(root, join(lab, 'workspace'));
  assert.equal(dshHome, join(lab, 'home', '.dsh'));
  assert.equal(process.env.DSH_HOME, dshHome);
  assert.equal(process.env.HOME, dirname(dshHome));
  assert.equal(process.env.USERPROFILE, dirname(dshHome));
  assert.ok(steps.includes(step));
  const legacy = step === 'baseline' || step === 'rollback';
  const load = path => import(pathToFileURL(join(legacy ? previous : current, 'src/dsh', path)).href);
  const { openTiangongStore } = await load('config/store.mjs');
  const { createMemoryService } = await load('memory/service.mjs');
  const { createEngineeringService } = await load('engineering/service.mjs');
  const h = host(root, step);
  const store = await openTiangongStore(h.ctx, { dshHome, forceJsonFallback: true });
  assert.equal(store.backend, 'json-file');
  const options = { store, dshHome, defaultWorkspaceRoot: root };
  const memory = createMemoryService(options);
  const engineering = createEngineeringService(h.ctx, options, (_, input) => input);
  try {
    assert.equal(typeof (legacy ? engineering.save : engineering.prepare), 'function');
    const i = steps.indexOf(step);
    if (i) await verifyData(engineering, memory, store, Math.min(3, i));
    if (i < 3) {
      const n = i + 1;
      const settings = await store.updateSettings({ memory: { maxIndexTokens: 1000 + n * 100 },
        ui: { showTurnTail: n === 2 }, guards: { dangerousGitMaxAskPerTurn: n } });
      assert.equal(settings.memory.maxIndexTokens, 1000 + n * 100);
      write(n + '.settings', JSON.stringify(settings));
      const { item } = await memory.save({ scope: n === 2 ? 'global' : 'project', title: '样本 ' + n,
        memoryType: 'lesson', body: '测试内容 ' + n, pinned: true, triggers: { keywords: ['sample' + n] } });
      write(n + '.key', JSON.stringify(item.key));
      const plan = await engineering.overview();
      if (step === 'baseline') await engineering.save({ revision: plan.revision, title: '旧任务', tasks: tasks.slice(0, 1) });
      if (step === 'upgrade') {
        assert.deepEqual(plan.tasks, []);
        await engineering.boardRecover({workspaceRoot:root,version:plan.board.version,ids:['first'],confirmed:true});
        await engineering.prepare({revision:plan.revision,title:'新候选',tasks});
      }
      if (step === 'rollback') assert.equal(plan.title,'旧任务');
      if (i < 2) await testReceipt(engineering, h, root, tasks[i]);
      await verifyData(engineering, memory, store, n);
      if (step === 'upgrade') {
        const { revision, epoch } = await engineering.coordinate({});
        const saved = await engineering.coordinate({ action: 'checkpoint', revision, epoch, confirmed: true,
          mode: 'orchestrate', limit: 2, tokenBudget: 23000 });
        write('checkpoint.json', JSON.stringify({ epoch: saved.epoch }));
      }
    } else {
      await checkpoint(engineering, h, step);
      await verifyData(engineering, memory, store, 3);
    }
  } finally {
    await engineering.dispose();
    await store.close();
  }
}

try {
  const previous = realpathSync(process.argv[2]);
  if (process.argv[3]) await phase(previous, process.argv[3]);
  else {
    run(previous);
    console.log(JSON.stringify({ rollback: true, reupgrade: true, backend: 'json-file', receipts: 2, memories: 3,
      settings: true, checkpoint: true, interruptedBeforeStart: true, interruptedAfterStart: true,
      automaticReplay: false, explicitTakeover: true, host: 'fixture', cleaned: true }));
  }
} catch (error) {
  const line = error.stack?.match(/verify-rollback\.mjs:(\d+):/)?.[1] ?? '0';
  if (process.argv[3]) console.error('assertion-' + line);
  else console.error(JSON.stringify({ rollback: false, stage: /^(baseline|upgrade|rollback|reupgrade|beforeStart|afterStart|recover)(-\d+)?$/.test(error.message) ? error.message : 'setup-' + line }));
  process.exitCode = 1;
}
