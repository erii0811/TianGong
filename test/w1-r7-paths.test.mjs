import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureRepoTiangongMigrated } from '../src/core/repo-tiangong.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';

// Windows 下文件系统接受的别名不一定能匹配 Git 的逐字忽略规则。
const win = process.platform === 'win32';
const lower = '.claude/execution-board.md';
const title = win ? '.claude/Execution-Board.md' : lower;
const upper = win ? '.CLAUDE/Execution-Board.md' : lower;
const folder = win ? '.TIANGONG' : '.tiangong';
const target = folder + '/execution-board.md';
const contents = '# 只保留在本机的进度\n';

function repo(t, from, ignore, { fold = false, nested = false, tracked = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'tg-case-rule-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const ws = nested ? join(root, 'lib [A]', '项目') : root;
  const home = join(base, 'tg');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.com',
    '-c', 'core.autocrlf=false', '-c', 'core.quotePath=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  mkdirSync(dirname(join(ws, from)), { recursive: true });
  mkdirSync(join(ws, folder));
  writeFileSync(join(ws, from), contents);
  git('init', '-q');
  git('config', 'core.ignoreCase', String(fold));
  if (tracked) git('add', '--', join(ws, from));
  writeFileSync(join(ws, '.gitignore'), ignore + '\n');
  git('add', '--', join(ws, '.gitignore'));
  git('commit', '-qm', '初始状态');
  const run = () => ensureRepoTiangongMigrated(ws, { tiangongHome: home });
  const changes = () => git('add', '--dry-run', '--all');
  return { ws, run, changes, record: () => Object.values(readMigrationStatus(home).repos)[0] };
}

for (const [label, from, nested, fold] of [
  ['文件名', title, false, false], ['目录和文件名', upper, true, false],
  ['仅目标目录', lower, false, false], ['默认大小写折叠对照', upper, false, true]
]) {
  test('W1R6-02 ' + label + '按磁盘实际拼写核实源和目标的可见性', t => {
    const f = repo(t, from, from, { nested, fold });
    assert.equal(f.changes(), '');
    assert.equal(f.run().state, 'migrated');
    assert.equal(readFileSync(join(f.ws, target), 'utf8'), contents);
    assert.equal(f.changes(), '');
    assert.equal(f.record().needsCommit, false);
    assert.equal(f.run().state, 'nothing');
  });
}

test('W1R6-02 不匹配实际拼写的忽略规则不能让可见源被自动隐藏', t => {
  const f = repo(t, title, win ? lower : '.claude/other.md');
  assert.match(f.changes(), /add .*board\.md/i);
  assert.equal(f.run().state, 'migrated');
  assert.match(f.changes(), /add .*\.tiangong\/execution-board\.md/i);
  assert.equal(f.record().needsCommit, true);
});

test('W1R6-02 目标目录按真实名称被忽略时必须保留跟踪源', t => {
  const f = repo(t, upper, folder + '/', { tracked: true });
  assert.equal(f.run().state, 'partial');
  assert.equal(readFileSync(join(f.ws, upper), 'utf8'), contents);
  assert.equal(existsSync(join(f.ws, target)), false);
  assert.equal(f.changes(), '');
});
