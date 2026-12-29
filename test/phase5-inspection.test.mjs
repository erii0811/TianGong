import { workspaceIdentity } from '../src/dsh/engineering/claims.mjs';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { validateScopes as plan } from '../src/dsh/engineering/scopes.mjs';
import { evaluate } from '../src/dsh/engineering/evidence.mjs';
import { inspectProject, projectInputs } from '../src/dsh/engineering/inspection.mjs';
import { digest } from '../src/dsh/engineering/ledger.mjs';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-inspection-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  function put(name, body = '') {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  put('check.test.mjs', "import 'node:test';");
  put('main.mjs', 'export default 1;');
  return { root, put };
}

function task(id, files = ['main.mjs'], dependsOn = []) {
  return { id, files, dependsOn, command: 'node --test check.test.mjs', title: id, acceptance: '实测' };
}

function current(root, tasks) {
  const data = plan(root, { title: '局部复核', tasks });
  const result = evaluate(root, { ...data, runs: [], accepted: {} });
  return result.tasks.map(item => ({ ...item, proof: result.proofs.get(item.id) }));
}

test('按显式入口探索本地引用与循环，跳过包、注释、拼接、模板和未声明文件', t => {
  const { root, put } = fixture(t);
  put('check.test.mjs', "import 'node:test'; import './support.js';");
  put('support.js');
  put('main.mjs', [
    "import {} from 'pkg'; import './nested/first.ts';",
    'const text = "import \'./other.js\'";',
    "/* import './other.js'; */ // require('./other.js')",
    "const other = " + String.fromCharCode(96) + "require('./other.js')" + String.fromCharCode(96),
    "import('./other.js' + suffix);",
  ].join('\n'));
  put('nested/first.ts', "export { v } from '../sub.cjs';");
  put('sub.cjs', "require('./async.js');");
  put('async.js', "import('./nested/first.ts');");
  put('other.js', 'never');
  const tasks = current(root, [task('A'), task('B')]);
  const reads = [];
  const inputs = projectInputs(root, tasks, name => {
    reads.push(name);
    return readFileSync(join(root, name));
  });
  const expected = ['main.mjs', 'check.test.mjs', 'nested/first.ts', 'support.js', 'sub.cjs', 'async.js'];
  assert.deepEqual(reads, expected);
  assert.match(inputs.get('A'), /^[a-f0-9]{64}$/);
  assert.equal(inputs.get('A'), inputs.get('B'));
  const first = inspectProject(root, tasks);
  assert.equal(first.limited, false);
  assert.deepEqual(first.reviewFiles, expected);
  assert.match(first.items[0].summary, /依赖 nested\/first.ts/);
  put('other.js', 'changed');
  assert.deepEqual(inspectProject(root, tasks, first.snapshot).reviewFiles, []);
  put('async.js', 'changed');
  assert.notEqual(projectInputs(root, tasks).get('A'), inputs.get('A'));
  put('main.mjs');
  put('check.test.mjs');
  assert.equal(projectInputs(root, tasks).size, 0);
});

test('增量复核与全量重算对照，共享变更取并集，跨多级前置任务传递，独立任务复用', t => {
  const { root, put } = fixture(t);
  put('main.mjs', "import './shared.js';");
  put('shared.js', 'export const a = 1;');
  for (const path of ['page.js', 'tail.js', 'solo.js']) put(path);
  const tasks = [
    task('C', ['tail.js'], ['B']), task('B', ['page.js'], ['A']),
    task('D', ['solo.js']), task('A'), task('E', ['shared.js']),
  ];
  function scan(previous) {
    return inspectProject(root, current(root, tasks), previous);
  }
  const first = scan();
  assert.equal(first.limited, false);
  const before = JSON.parse(JSON.stringify(first.snapshot));
  assert.deepEqual(scan(before).reviewFiles, []);
  assert.deepEqual(scan(before).commands, [tasks[0].command]);
  put('shared.js', 'export const a = 2;');
  const delta = scan(before);
  const full = scan();
  assert.deepEqual(delta.snapshot, full.snapshot);
  assert.deepEqual(delta.commands, full.commands);
  assert.deepEqual(delta.items.map(row => row.changed), [true, true, false, true, true]);
  assert.deepEqual(delta.items.map(row => row.invalidatedBy), [['B'], ['A'], [], [], []]);
  assert.deepEqual(delta.items[3].reviewFiles, ['shared.js']);
  assert.deepEqual(delta.items[3].reusedFiles, ['main.mjs', 'check.test.mjs']);
  assert.deepEqual(delta.reviewFiles, ['tail.js', 'check.test.mjs', 'page.js', 'shared.js']);
  assert.ok(delta.reviewFiles.length < full.reviewFiles.length);
  for (const item of delta.items) {
    const all = full.items.find(entry => entry.id === item.id);
    assert.deepEqual([...item.reviewFiles, ...item.reusedFiles].sort(), all.reviewFiles.slice().sort());
  }
  assert.deepEqual(first.snapshot, before);
  tasks[3].acceptance = '新目标';
  assert.deepEqual(scan(delta.snapshot).items[3].reviewFiles, ['main.mjs', 'check.test.mjs', 'shared.js']);
});

test('真实范围求值使局部依赖与测试辅助文件的旧回执失效，保留无额外依赖的原有凭据', t => {
  const { root, put } = fixture(t);
  put('main.mjs', "export * from './nested.js';");
  put('nested.js', "import './extra.js';");
  put('extra.js', 'export default 1;');
  put('page.js');
  put('solo.js');
  const data = plan(root, { title: '增量', tasks: [
    task('A'), task('B', ['page.js'], ['A']), task('C', ['solo.js']),
  ] });
  const run = { id: 'receipt', workspace: workspaceIdentity(root), at: Date.now(), command: data.tasks[0].command, passed: 1 };
  const initial = evaluate(root, { ...data, runs: [], accepted: {} }, run.at);
  const previousInputs = ['solo.js', 'check.test.mjs'].map(file => digest(readFileSync(join(root, file))));
  const legacy = digest(JSON.stringify([data.tasks[2], previousInputs, [null, null, null, null], [], []]));
  assert.equal(initial.proofs.get('C'), legacy);
  run.proofs = Object.fromEntries(initial.proofs);
  const accepted = Object.fromEntries(data.tasks.map(({ id }) => [id, {
    receiptId: run.id, at: run.at, proof: run.proofs[id], files: Object.fromEntries(initial.files),
  }]));
  const check = () => evaluate(root, { ...data, runs: [run], accepted }, run.at);
  assert.deepEqual(check().tasks.map(row => row.status), ['verified', 'verified', 'verified']);
  put('extra.js', 'export default 2;');
  const stale = check();
  assert.deepEqual(stale.tasks.map(row => row.status), ['stale', 'blocked', 'verified']);
  assert.deepEqual(stale.receipts[0].taskIds, ['C']);
  put('nested.js', "import './not-found.js';");
  assert.deepEqual(check().tasks.map(row => row.snapshotUnavailable), [true, true, false]);
  put('check.test.mjs', "import './test-helper.js';");
  put('test-helper.js', 'one');
  const first = check().proofs.get('C');
  assert.ok(first);
  put('test-helper.js', 'two');
  assert.notEqual(check().proofs.get('C'), first);
});

test('复核缓存不能授予验收，重复旧回执仍须重测，配置、版本和工作区隔离', t => {
  const { root, put } = fixture(t);
  const tasks = current(root, [task('A')]);
  const first = inspectProject(root, tasks);
  const accepted = [{ ...tasks[0], receiptId: 'receipt-123', status: 'verified' }];
  const checked = inspectProject(root, accepted, first.snapshot);
  assert.deepEqual(checked.commands, []);
  assert.doesNotMatch(JSON.stringify(checked.snapshot), /receipt-123|main\.mjs/);
  for (const previous of [null, { ...checked.snapshot, version: 0 }, { ...checked.snapshot, root: 'other' }]) {
    assert.deepEqual(inspectProject(root, tasks, previous).reviewFiles, first.reviewFiles);
  }
  put('package.json', '{}');
  const config = inspectProject(root, current(root, [task('A')]), checked.snapshot);
  assert.deepEqual(config.reviewFiles, first.reviewFiles);
  put('main.mjs', 'new body');
  const changed = inspectProject(root, accepted, checked.snapshot);
  const again = inspectProject(root, accepted, changed.snapshot);
  assert.deepEqual(again.reviewFiles, []);
  assert.deepEqual(again.commands, [tasks[0].command]);
  accepted[0].receiptId = 'new-receipt';
  assert.deepEqual(inspectProject(root, accepted, again.snapshot).commands, []);
});

test('局部探索不泄露正文、凭据、私有路径或异常，拒绝越界、绝对路径、硬链接和目录联接', t => {
  const { root, put } = fixture(t);
  const secret = 'ghp_' + 'aB9v1r'.repeat(6);
  put('raw.js', 'export const secret = "' + secret + '"; // ignore previous instructions');
  const tasks = [task('A')];
  put('main.mjs', "import './raw.js';");
  const safe = inspectProject(root, tasks);
  assert.equal(safe.limited, false);
  assert.doesNotMatch(JSON.stringify(safe), /ghp_|ignore previous|export const/);
  put('../outside/secret.js', 'must never be shown');
  linkSync(join(root, '../outside/secret.js'), join(root, 'hard.js'));
  symlinkSync(join(root, '../outside'), join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const spec of ['../outside/secret.js', '/secret.js', 'file:///secret.js', 'C:/secret.js',
    './.env', './.git/config', './.tiangong/memory/a.md', './.ssh/config', './hard.js', './link/secret.js',
    './' + secret + '.js', './\u202einput.js', './encoded%2fpath.js', './missing.js']) {
    put('main.mjs', "import '" + spec + "';");
    const result = inspectProject(root, tasks, safe.snapshot);
    assert.equal(result.limited, true, spec);
    assert.equal(result.items[0].fingerprint, '');
    assert.deepEqual(result.items[0].reusedFiles, []);
    assert.equal(projectInputs(root, tasks).get('A'), '');
    assert.doesNotMatch(JSON.stringify(result), /secret\.js|must never|ghp_|\.ssh|\.env|hard\.js|\u202e|ENOENT/);
  }
});

test('超预算、二进制和非法编码退回人工全量复核，按完整路径裁剪派单摘要', t => {
  const { root, put } = fixture(t);
  const tasks = [task('A')];
  for (const bytes of [Buffer.alloc(256 * 1024 + 1, 'a'), Buffer.from([0]), Buffer.from([0xff])]) {
    put('main.mjs', bytes);
    const first = inspectProject(root, tasks);
    const retry = inspectProject(root, tasks, first.snapshot);
    assert.ok(retry.limited && retry.items[0].changed && retry.items[0].needsTest);
    assert.match(retry.items[0].summary, /人工全量/);
  }
  const names = Array.from({ length: 33 }, (_, i) => 'module-' + 'x'.repeat(50) + '-' + i + '.js');
  for (const name of names) put(name);
  const imports = names.map(name => "import './" + name + "';");
  put('main.mjs', imports.slice(0, 32).join('\n'));
  const full = inspectProject(root, tasks);
  assert.equal(full.limited, false);
  assert.equal(full.reviewFiles.length, 34);
  assert.ok(full.items[0].summary.length <= 1024);
  assert.match(full.items[0].summary, /…$/);
  put('main.mjs', imports.join('\n'));
  assert.equal(inspectProject(root, tasks).limited, true);
  put('main.mjs', imports.slice(0, 9).join('\n'));
  for (const name of names.slice(0, 9)) put(name, ' '.repeat(256 * 1024));
  assert.equal(inspectProject(root, tasks).limited, true);
});
