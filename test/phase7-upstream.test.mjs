import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkInheritance, compareSnapshots } from '../scripts/check-inheritance.mjs';

// 纯内存对象，测试不依赖某个工作站的裸仓库，不运行任何被分析的文本。
function tree(source, pkg = {}) {
  const texts = new Map(Object.entries({
    'package.json': JSON.stringify({ name: 'tiangong', version: '1.0.0', ...pkg }),
    ...source,
  }));
  return { texts, files: new Map([...texts].map(([path, text]) => [path, '100644:' + text])) };
}
const rows = new Map([
  ['Q01', { upstream: 'src/main.mjs', target: 'guards/safety-guard', tests: ['危险操作'], scenario: '拦截' }],
  ['M01', { upstream: 'src/core/old.mjs', target: 'memory', tests: ['旧记忆'], scenario: '读取' }],
  ['P01', { upstream: 'src/unchanged.mjs', target: 'host', tests: ['启动'], scenario: '加载' }],
]);
const whitelist = new Set(['src/core/a.mjs', 'src/core/b.mjs']);
const modules = {
  'src/main.mjs': "export * from './core/a.mjs';",
  'src/core/a.mjs': "import { a } from './b.mjs';",
  'src/core/b.mjs': "import './a.mjs'; export const a = 1;",
  'src/unchanged.mjs': 'export const same = true;',
};

test('离线继承对比沿引用传递影响，保留删除场景和未分配新增入口，静态结果不代替行为实测', () => {
  const before = tree({ ...modules, 'src/core/old.mjs': 'export const old = 1;' });
  const after = tree({
    ...modules,
    'src/core/b.mjs': "/** @deprecated */ import './a.mjs'; export const a = 2;",
    'src/tool.mjs': "throw Error('untrusted program');",
  });
  const result = compareSnapshots(before, after, rows, whitelist);
  assert.deepEqual(result.stats, { M: 1, D: 1, A: 1 });
  assert.deepEqual(result.deprecationSignals.added, ['src/core/b.mjs']);
  assert.deepEqual(result.scenarios.map(row => [row.id, row.change]), [['Q01', 'dependency'], ['M01', 'removed']]);
  assert.deepEqual(result.scenarios[0].tests, ['危险操作']);
  assert.ok(result.unmapped.includes('src/tool.mjs'));
  assert.deepEqual(result.closure.issues, []);
  assert.match(result.behavior, /未验证/);
  assert.doesNotMatch(JSON.stringify(result), /untrusted program/);
  assert.deepEqual(compareSnapshots(after, after, rows, whitelist).scenarios, []);
});

test('离线接口检测区分工具名、同名实现、CLI、存储版本、依赖与脚本，不回显命令正文', () => {
  const before = tree({
    'src/mcp/server.mjs': "server.registerTool('old', {}); server.registerTool('keep', { v: 1 });",
    'src/cli/task.mjs': "if (command === 'run') return;",
    'src/settings.mjs': 'export const STORE_VERSION = 1;',
    'hooks.json': JSON.stringify({ tiangong: { Stop: [] } }),
  }, { dependencies: { sdk: '1' } });
  const after = tree({
    'src/mcp/server.mjs': "server.registerTool('next', {}); server.registerTool('keep', { v: 2 });",
    'src/cli/task.mjs': "if (command === 'pause') return;",
    'src/settings.mjs': 'export const STORE_VERSION = 2;',
    'hooks.json': JSON.stringify({ tiangong: { Stop: [{ command: 'must-never-run' }] } }),
  }, { version: '1.2.0', dependencies: { sdk: '2' }, scripts: { test: 'must-never-run' } });
  const { interfaces } = compareSnapshots(before, after, new Map(), new Set());
  assert.deepEqual(interfaces.tools, { added: ['next'], removed: ['old'], modified: ['keep'] });
  assert.deepEqual(interfaces.cli.added, ['src/cli/task.mjs#pause']);
  assert.deepEqual(interfaces.dependencies.modified, ['sdk']);
  assert.deepEqual(interfaces.scripts.added, ['test']);
  assert.deepEqual(interfaces.schemas.modified, ['src/settings.mjs#STORE_VERSION']);
  assert.deepEqual(interfaces.hooks.modified, ['Stop']);
  assert.doesNotMatch(JSON.stringify(interfaces), /must-never-run/);
});

test('白名单依赖闭包识别越界、动态加载、第三方、伪造内置模块和缺失文件', () => {
  const parser = tree({ ...modules, 'src/core/a.mjs': "if (/^import (?:a|b)$/.test(text)) return; const re = /require(?:['/])/;" });
  assert.deepEqual(compareSnapshots(parser, parser, rows, whitelist).closure.issues, []);
  for (const [statement, reason] of [
    ["export * from '../other.mjs';", 'outside-whitelist'],
    ["import('./missing.mjs')", 'outside-whitelist'],
    ["import tool from 'third-party';", 'external'],
    ["const re = ok && /['\"]/; import bad from 'third-party';", 'external'],
    ["const re = () => /['\"]/; import('third-party');", 'external'],
    ["import {createRequire} from 'node:module'; const loader = createRequire(import.meta.url);", 'dynamic'],
    ["import 'node:unavailable_builtin';", 'external'],
    ["const lib = require('third-party');", 'external'],
    ['import(name)', 'dynamic'],
    ["require('./b.mjs' + suffix)", 'dynamic'],
  ]) {
    const result = compareSnapshots(tree(modules), tree({ ...modules, 'src/core/a.mjs': statement }), rows, whitelist);
    assert.deepEqual(result.closure.issues, [{ file: 'src/core/a.mjs', reason }]);
  }
  const clean = tree({ 'src/core/a.mjs': "import 'node:fs'; /* import 'bad'; */ const s = \"require('ignored')\";" });
  assert.deepEqual(compareSnapshots(clean, clean, rows, whitelist).closure.issues,
    [{ file: 'src/core/b.mjs', reason: 'missing' }]);
});

test('离线继承拒绝多余参数、分支、短提交、非裸仓库、异常清单和重名接口', () => {
  for (const args of [[], ['.', 'HEAD'], ['.', '96a54ed'], ['.', '-p'], ['.', 'a'.repeat(40), '--extra'], ['.']]) {
    assert.throws(() => checkInheritance(args));
  }
  for (const bad of [
    tree({}, { name: 'other' }), tree({}, { version: 'bad' }), tree({}, { dependencies: [] }),
    tree({ 'src/mcp/server.mjs': "server.registerTool('x',{});server.registerTool('x',{});" }),
  ]) assert.throws(() => compareSnapshots(tree({}), bad, rows, new Set()));
});
