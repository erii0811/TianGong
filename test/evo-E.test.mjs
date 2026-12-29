import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { workspaceIdentity } from '../src/dsh/engineering/claims.mjs';
import { evaluate, snapshot } from '../src/dsh/engineering/evidence.mjs';
import { inspectProject, localGraph, projectInputs } from '../src/dsh/engineering/inspection.mjs';
import { workspaceLedger } from '../src/dsh/engineering/ledger.mjs';
import { createEngineeringService as createNativeService } from '../src/dsh/engineering/service.mjs';
// 用固定范围独立回归取证与协作。公开入口的 Git 候选另由 autonomy-gates 测试。
const createEngineeringService = (ctx, options) => createNativeService(ctx, options, (_, input) => input);

const board = '.tiangong-dsh/task-board.md';
const legacy = '.tiangong/task-board.md';
const task = { id: 'A', files: ['main.js'], dependsOn: [], command: 'node --test entry.test.mjs',
  title: '导出模块', acceptance: '测试导出结果' };

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tg-handoff-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'work');
  const put = (name, data = '') => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };
  put('main.js', 'export const v = 1;');
  put('entry.test.mjs', "import 'node:test';");
  return { base, root, put, graph: () => localGraph(root, [task]) };
}

// 只替换宿主会话与团队目录。工程服务按真实流程存储、重开和恢复，未注册执行器。
async function engineering(t) {
  const { base, root, put } = fixture(t);
  const lead = { id: 'local', session: { id: 'local', header: { cwd: root } },
    model: { current: () => ({ provider: 'local', model: 'small' }) } };
  const ctx = {
    jobs: { list: () => [] },
    agents: { list: () => [lead] },
    subagents: { rootOf: () => lead, capacityOf: () => ({ running: 0, limit: 1 }) },
    agentTeams: { isEnabled: () => true, listTasks: () => [] },
    llm: { resolveModelInfo: async (provider, id) => ({ provider, id, context: { contextWindow: 16384 } }) },
  };
  const start = () => createEngineeringService(ctx, { defaultWorkspaceRoot: root, dshHome: base, store: { backend: 'json-file' } });
  let service = start();
  t.after(() => service.dispose());
  await service.prepare({ revision: 0, title: '任务', tasks: [task] });
  const view = () => service.coordinate({ action: 'preview' });
  const act = async action => {
    const { revision, epoch, lead } = await view();
    return (await service.coordinate({ action, revision, epoch, lead, confirmed: true })).orchestration;
  };
  return { root, put, view, act, ledger: workspaceLedger(base, root), overview: () => service.overview(),
    restart: async () => { await service.dispose(); service = start(); } };
}

test('E51 暂停重开后重新读取看板，恢复只保留最新待办', async t => {
  const h = await engineering(t);
  h.put(legacy, '- [ ] 旧路径');
  h.put(board, '- [ ] 首次核对');
  await h.act('freeze');
  await h.restart();
  h.put(board, '- [x] 首次核对\n- [ ] 新增复查');
  const restored = await h.act('restore');
  assert.deepEqual(restored.board, { path: board, done: 1, pending: 1, items: ['新增复查'] }, '恢复未重读本地看板');
  assert.equal(restored.phase, 'running');
  assert.equal(restored.checkpoint, null);
  assert.equal(readFileSync(join(h.root, legacy), 'utf8'), '- [ ] 旧路径');
});

test('E52 封存只保存摘要、计数与来源，不将看板正文带入账本或验收', async t => {
  const h = await engineering(t);
  h.put(board, '- [x] A 已验收\n- [ ] 私有交接内容\n#skip-review');
  const closed = await h.act('finish');
  const saved = h.ledger.read();
  assert.doesNotMatch(JSON.stringify(saved), /私有交接内容|已验收|#skip-review/, '待办正文写入账本');
  const {version,...counters} = saved.coordination.checkpoint.board;
  assert.match(version,/^[0-9a-f]{64}$/);
  assert.deepEqual(counters, { path: board, done: 1, pending: 1 });
  h.put(board, '- [x] A 已验收\n- [ ] 替换待办');
  assert.equal((await h.view()).orchestration.checkpoint.board.changed, true);
  assert.deepEqual(closed.report.done, []);
  assert.deepEqual(closed.report.unfinished, ['A']);
  assert.deepEqual(saved.runs, []);
  assert.deepEqual(saved.accepted, {});
  assert.equal((await h.overview()).tasks[0].canVerify, false);
});

test('E53 回退旧来源、不可读文件与历史断点不推断进度', async t => {
  const h = await engineering(t);
  h.put(legacy, '- [x] 完成');
  h.put(board, '- [ ] 待办');
  await h.act('freeze');
  unlinkSync(join(h.root, board));
  const flow = (await h.view()).orchestration;
  assert.equal(flow.checkpoint.board.changed, null, '误比较不同来源');
  assert.equal(flow.board.path, legacy);
  h.put(legacy, '- [ ] ghp_' + 'aB9v1r'.repeat(6));
  const hidden = (await h.view()).orchestration;
  assert.equal(hidden.board, null);
  assert.equal(hidden.checkpoint.board.changed, null);
  assert.doesNotMatch(JSON.stringify(hidden), /ghp_/);
  h.ledger.update(data => { delete data.coordination.checkpoint.board; });
  h.put(board, '- [ ] 当前');
  assert.equal((await h.view()).orchestration.checkpoint.board, null);
  assert.equal((await h.act('restore')).phase, 'running');
});

test('E54 同路径待办计数有变化时提示，禁止把看板当工程漂移或复核凭据', async t => {
  const h = await engineering(t);
  h.put(board, '- [x] 完成');
  const before = await h.view();
  const paused = await h.act('freeze');
  assert.equal(paused.checkpoint.board.changed, false);
  h.put(board, '- [x] 替换');
  assert.equal((await h.view()).orchestration.checkpoint.board.changed,true,'未发现新增待办或同数换项');
  h.put(board, '- [x] 完成\n- [ ] 新增');
  const { orchestration: flow } = await h.view();
  assert.equal(flow.checkpoint.board.changed, true, '未发现新增待办');
  assert.deepEqual(flow.checkpoint.drift, []);
  assert.equal(flow.checkpoint.board.pending, 0);
  assert.equal(flow.board.pending, 1);
  assert.equal((await h.act('restore')).generation, 2);
  const after = await h.view();
  assert.equal(before.inspection.items[0].fingerprint, after.inspection.items[0].fingerprint);
  h.put('main.js', 'export const v = 2;');
  await h.act('freeze');
  h.put('main.js', 'export const v = 3;');
  h.put(board, '- [x] A 完成');
  await assert.rejects(h.act('restore'), { code: 'tiangong/conflict' });
});

test('E55 无扩展名的静态引用与目录索引在同一图中闭环', t => {
  const { put, graph, root } = fixture(t);
  put('main.js', "import './lib';");
  put('lib/index.ts', "export * from '../shared';");
  put('shared.tsx', "require('./main.js');");
  assert.deepEqual(graph().edges, [
    ['main.js', 'lib/index.ts'], ['lib/index.ts', 'shared.tsx'], ['shared.tsx', 'main.js'],
  ], '目录索引引用缺失');
  assert.equal(graph().limited, false);
  assert.deepEqual(inspectProject(root, [task]).reviewFiles, ['main.js', 'entry.test.mjs', 'lib/index.ts', 'shared.tsx']);
});

test('E56 动态导入支持选项、注释和无插值模板，导入 JSON 的内容变更使旧回执失效', t => {
  const { put, graph, root } = fixture(t);
  put('main.js', "import(/* 按需 */ './data.json', { with: { type: 'json' } }); import(`./feature`);");
  put('data.json', '{"version":1}');
  put('feature.mjs');
  assert.deepEqual(graph().edges, [['main.js', 'data.json'], ['main.js', 'feature.mjs']], '动态导入目标缺失');
  const before = snapshot(root, [task]).proofs.get('A');
  assert.ok(before);
  put('data.json', '{"version":2}');
  assert.notEqual(snapshot(root, [task]).proofs.get('A'), before);
});

test('E57 非字面量只标为未知，保留同文件已知边且不猜测表达式', t => {
  const { put, graph } = fixture(t);
  put('known.js');
  put('other.js');
  for (const source of ['import(name)', 'require(name)', "import('./other.js' + suffix)", 'import(`./${name}.js`)']) {
    put('main.js', "import './known.js'; " + source);
    assert.equal(graph().limited, true, '动态未知引用误报完整');
    assert.deepEqual(graph().edges, [['main.js', 'known.js']]);
  }
  put('main.js', "/* import(name) */ obj.require('./other.js'); const text = \"import(name)\";");
  assert.deepEqual(graph(), { nodes: 2, edges: [], limited: false });
});

test('E58 多个候选、包入口或不安全链接不得通过后缀猜测获取验收', t => {
  const { put, root, graph } = fixture(t);
  put('main.js', "require('./api');");
  put('api.ts');
  put('api.js');
  assert.equal(projectInputs(root, [task]).get('A'), '', '歧义目标被当成唯一依赖');
  assert.equal(graph().limited, true);
  unlinkSync(join(root, 'api.js'));
  put('../outside/file.js');
  linkSync(join(root, '../outside/file.js'), join(root, 'api.js'));
  assert.equal(projectInputs(root, [task]).get('A'), '');
  symlinkSync(join(root, '../outside'), join(root, 'via'), process.platform === 'win32' ? 'junction' : 'dir');
  put('main.js', "import './via/file';");
  assert.equal(graph().limited, true);
  assert.doesNotMatch(JSON.stringify(graph()), /via|outside/);
  put('main.js', "import './lib';");
  put('lib/index.js');
  put('lib/package.json', '{"main":"other.js"}');
  assert.equal(projectInputs(root, [task]).get('A'), '');
  assert.equal(graph().limited, true);
});

test('E59 隐式动态依赖变化撤销旧验收，复核只列出受影响文件', t => {
  const { put, root } = fixture(t);
  put('main.js', "import('./feature');");
  put('feature/index.mjs', "export * from '../nested';");
  put('nested.js', 'export const n = 1;');
  const { proofs } = snapshot(root, [task]);
  const proof = proofs.get('A');
  assert.ok(proof);
  const at = Date.now();
  const data = { tasks: [task], runs: [{ id: 'r', command: task.command, at, workspace: workspaceIdentity(root), passed: 1, proofs: { A: proof } }],
    accepted: { A: { proof, receiptId: 'r', at, files: {} } } };
  assert.equal(evaluate(root, data).tasks[0].status, 'verified');
  const before = inspectProject(root, [task]);
  put('nested.js', 'export const n = 2;');
  assert.equal(evaluate(root, data).tasks[0].status, 'stale', '依赖变化保留旧验收');
  assert.deepEqual(inspectProject(root, [task], before.snapshot).reviewFiles, ['nested.js']);
});

test('E60 自动发现的测试入口也追踪辅助模块，辅助文件变化撤销旧证据', t => {
  const { put, root } = fixture(t);
  put('package.json', JSON.stringify({ scripts: { test: 'node --test entry.test.mjs' } }));
  put('entry.test.mjs', "import 'node:test'; import './helper';");
  put('helper/index.js', "import './nested.js';");
  put('helper/nested.js', 'export default 1;');
  const tasks = ['node --test', 'npm test'].map((command, i) => ({ ...task, id: 'A' + i, command }));
  const before = snapshot(root, tasks);
  put('helper/nested.js', 'export default 2;');
  const after = snapshot(root, tasks);
  for (const { id } of tasks) {
    assert.ok(before.proofs.get(id) && after.proofs.get(id));
    assert.notEqual(after.proofs.get(id), before.proofs.get(id), '自动发现遗漏辅助模块');
  }
  unlinkSync(join(root, 'helper/nested.js'));
  assert.deepEqual([...snapshot(root, tasks).proofs.values()], ['', '']);
});

test('E62 CommonJS 的 module.require 参与显式和自动发现测试的验收', t => {
  const { put, root } = fixture(t);
  put('entry.test.cjs', "module /* source */ .require('./helper.cjs');");
  put('helper.cjs', 'module.exports = 1;');
  const tasks = [{ ...task, files:['entry.test.cjs'], command:'node --test entry.test.cjs' },
    { ...task, id:'B', command:'node --test' }];
  const before = snapshot(root, tasks);
  put('helper.cjs', 'module.exports = 2;');
  const after = snapshot(root, tasks);
  for (const { id } of tasks) {
    assert.ok(before.proofs.get(id) && after.proofs.get(id));
    assert.notEqual(after.proofs.get(id), before.proofs.get(id), '遗漏 module.require 依赖');
  }
  unlinkSync(join(root, 'helper.cjs'));
  assert.deepEqual([...snapshot(root, tasks).proofs.values()], ['', '']);
});

test('E61 不将原生扩展旁的类型脚本误判为加载目标，禁止回显原生文件', t => {
  const { put, root, graph } = fixture(t);
  put('main.js', "require('./native');");
  put('native.ts', 'export const value = 1;');
  put('native.node', Buffer.from([0, 1, 2]));
  assert.equal(graph().limited, true, '原生模块被同名脚本掩盖');
  assert.equal(snapshot(root, [task]).proofs.get('A'), '');
  assert.doesNotMatch(JSON.stringify(graph()), /native/);
  put('main.js', "require('./addon/');");
  put('addon/index.js');
  put('addon/index.node', Buffer.from([0]));
  assert.equal(graph().limited, true);
});

test('R10 同字节跨工作区、无身份或零通过均不得沿用工程验收', t => {
  const { root } = fixture(t);
  const other = fixture(t).root;
  const proof = snapshot(root, [task]).proofs.get('A');
  const at = Date.now();
  const run = { id:'r', command:task.command, at, workspace:workspaceIdentity(root), passed:1, proofs:{A:proof} };
  const data = {tasks:[task], runs:[run], accepted:{ A:{ proof, receiptId:'r', at, files:{} } }};
  assert.equal(evaluate(root,data).tasks[0].status,'verified');
  for (const patch of [{workspace:workspaceIdentity(other)}, {workspace:undefined}, {workspace:workspaceIdentity(root),passed:0}]) {
    Object.assign(run,patch);
    assert.equal(evaluate(root,data).tasks[0].status,'stale');
    assert.equal(evaluate(root,data).tasks[0].canVerify,false);
  }
});

for (const [path, spec] of [['sub/main.cjs','.'],['sub/deep/main.cjs','..']]) {
  test('R10 追踪目录入口 require(' + spec + ') 的内容变化', t => {
    const {put,root} = fixture(t);
    put(path, 'module.exports = require("' + spec + '");');
    put('sub.js', 'module.exports = 0;');
    put('sub/index.js', 'module.exports = 1;');
    const proof = () => projectInputs(root,[{...task,files:[path]}]).get('A');
    const before = proof();
    assert.ok(before);
    put('sub/index.js', 'module.exports = 2;');
    assert.notEqual(proof(),before);
    unlinkSync(join(root,'sub/index.js'));
    assert.equal(proof(),'');
  });
}
