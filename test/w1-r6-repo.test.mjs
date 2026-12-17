import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureRepoTiangongMigrated, reconcileRepoMigrationRecords } from '../src/core/repo-tiangong.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';

const to = '.tiangong/execution-board.md';
const board = '# 进度\n';
function fixture(t, { tracked, duplicate, hideTarget, nested }) {
  const base = mkdtempSync(join(tmpdir(), 'tg-git-visibility-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const ws = nested ? join(root, 'part [A]') : root;
  const home = join(base, 'home');
  const from = tracked && process.platform === 'win32' ? '.CLAUDE/Execution-Board.md' : '.claude/execution-board.md';
  const put = path => {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), board);
  };
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=test',
    '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
  put(from);
  git('init', '-q');
  if (tracked) git('add', '--', join(ws, from));
  if (duplicate) put(to);
  if (duplicate === 'tracked') git('add', '--', join(ws, to));
  writeFileSync(join(root, '.gitignore'), '.claude/\n' + (hideTarget ? '.tiangong/\n' : ''));
  git('add', '--', '.gitignore');
  git('commit', '-qm', '初始索引');
  const status = () => git('status', '--porcelain', '-uall');
  const exclude = () => readFileSync(join(root, '.git/info/exclude'));
  const run = now => ensureRepoTiangongMigrated(ws, { tiangongHome: home, now });
  const record = () => Object.values(readMigrationStatus(home).repos)[0];
  return { root, ws, home, from, git, status, exclude, run, record, put };
}

for (const nested of [false, true]) {
  test('W1R5-01 跟踪后忽略旧目录，按索引真实拼写迁移 ' + nested, t => {
    const f = fixture(t, { tracked: true, nested });
    const r = f.run();
    assert.equal(r.state, 'migrated');
    assert.equal(r.moved[0].gitTracked, true);
    assert.equal(f.record().needsCommit, true);
    assert.match(f.git('add', '--dry-run', '--all'), /add .*\.tiangong\/execution-board\.md/);
    assert.equal(readFileSync(join(f.ws, to), 'utf8'), board);
  });
}

test('W1R5-01 大小写不同的跟踪源不能迁入已忽略的目标', t => {
  const f = fixture(t, { tracked: true, hideTarget: true });
  assert.equal(f.run().state, 'partial');
  assert.equal(readFileSync(join(f.ws, f.from), 'utf8'), board);
  assert.equal(existsSync(join(f.ws, to)), false);
  assert.equal(f.status(), '');
});

test('W1R5-01 跟踪源去重仍须提交删除', t => {
  const f = fixture(t, { tracked: true, duplicate: 'tracked' });
  assert.equal(f.run().deduplicated.length, 1);
  assert.equal(f.record().needsCommit, true);
  assert.match(f.status(), /^ D /);
});

for (const duplicate of ['visible', 'tracked']) {
  test('W1R5-02 已忽略的源和同内容可见目标不能自动合并 ' + duplicate, t => {
    const f = fixture(t, { duplicate });
    const before = f.status();
    const rules = f.exclude();
    for (const at of [1800000000000, 1800000720000]) {
      const result = f.run(at);
      assert.equal(result.state, 'partial');
      assert.equal(result.skipped[0].reason, 'target_visible');
      assert.deepEqual(result.excludePending, []);
      assert.equal(readFileSync(join(f.ws, f.from), 'utf8'), board);
      assert.equal(readFileSync(join(f.ws, to), 'utf8'), board);
      assert.deepEqual(f.exclude(), rules);
      assert.equal(f.status(), before);
    }
  });
}

test('W1R5-02 两端均忽略、内容相同允许去重', t => {
  const f = fixture(t, { duplicate: 'ignored', hideTarget: true });
  assert.equal(f.run().deduplicated.length, 1);
  assert.equal(f.record().needsCommit, false);
  assert.equal(f.status(), '');
});

test('W1R5-02 重试排除前复核后来出现的可见目标，保留两端', t => {
  const f = fixture(t, {});
  const original = f.exclude();
  const config = join(f.root, '.git/info/exclude');
  writeFileSync(config, Buffer.from([0xff, 0xfe, 35, 0]));
  assert.deepEqual(f.run().excludePending, [to]);
  writeFileSync(config, original);
  f.put(to);
  const before = f.status();
  assert.match(before, /\?\? \.tiangong/);
  reconcileRepoMigrationRecords(f.home);
  f.run(Date.now() + 720000);
  assert.deepEqual(f.exclude(), original);
  assert.equal(f.status(), before);
  assert.equal(readFileSync(join(f.ws, f.from), 'utf8'), board);
  assert.equal(f.record().skipped[0].reason, 'target_visible');
  assert.equal(f.record().excludePending, undefined);
});
