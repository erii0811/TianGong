import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendGitInfoExclude, ensureRepoTiangongMigrated, reconcileRepoMigrationRecords,
  resetRepoMigrationCheckCache
} from '../src/core/repo-tiangong.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';

const from = '.claude/execution-board.md';
const to = '.tiangong/execution-board.md';
function fixture(t, prefix, rules = '.claude/\n') {
  const base = mkdtempSync(join(tmpdir(), 'tg-repo-exclude-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const ws = join(root, prefix);
  const home = join(base, 'tg');
  mkdirSync(join(ws, '.claude'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  const ignore = join(root, '.gitignore');
  writeFileSync(ignore, rules);
  writeFileSync(join(ws, from), '保留原件\n');
  git('check-ignore', '-q', '--', join(ws, from));
  const exclude = join(root, '.git', 'info', 'exclude');
  const run = () => ensureRepoTiangongMigrated(ws, { tiangongHome: home });
  const status = () => git('status', '--porcelain', '-uall');
  const record = () => Object.values(readMigrationStatus(home).repos)[0];
  return { ws, root, home, ignore, exclude, run, status, record, git };
}

for (const prefix of ['pkg', 'space [abc]/子目录']) {
  test('W1R3-02 子工作区按工作树根写入精确排除 ' + prefix, t => {
    const { ws, root, run, git, status } = fixture(t, prefix);
    const result = run();
    assert.equal(result.state, 'migrated');
    assert.equal(readFileSync(join(ws, to), 'utf8'), '保留原件\n');
    assert.doesNotMatch(status(), /execution-board/);
    git('check-ignore', '-q', '--', join(ws, to));
    for (const other of ['', 'space a/子目录']) {
      mkdirSync(join(root, other, '.tiangong'), { recursive: true });
      writeFileSync(join(root, other, to), '对照');
      assert.throws(() => git('check-ignore', '-q', '--', join(root, other, to)), { status: 1 });
    }
    assert.equal(run().state, 'nothing');
  });
}

test('W1R3-02 反向规则覆盖排除时不迁出原件；重试不误报，解除后恢复', t => {
  const rules = '.claude/\n!/' + to + '\n';
  const { ws, home, ignore, exclude, run, record, status } = fixture(t, '', rules);
  const result = run();
  assert.equal(result.state, 'partial');
  assert.deepEqual(result.excludePending, [to]);
  assert.equal(result.moved.length, 0);
  assert.equal(existsSync(join(ws, to)), false);
  assert.equal(readFileSync(join(ws, from), 'utf8'), '保留原件\n');
  assert.equal(readFileSync(ignore, 'utf8'), rules);
  const before = readFileSync(exclude);
  resetRepoMigrationCheckCache();
  reconcileRepoMigrationRecords(home);
  run();
  assert.deepEqual(record().excludePending, [to]);
  assert.deepEqual(readFileSync(exclude), before);
  assert.doesNotMatch(status(), /execution-board/);
  writeFileSync(ignore, '.claude/\n');
  resetRepoMigrationCheckCache();
  // 反向规则仍生效时的重试有一分钟限频。
  ensureRepoTiangongMigrated(ws, { tiangongHome: home, now: Date.now() + 61_000 });
  assert.equal(record().state, 'migrated');
  assert.equal(record().excludePending, undefined);
  assert.equal(existsSync(join(ws, from)), false);
  assert.equal(readFileSync(join(ws, to), 'utf8'), '保留原件\n');
  assert.doesNotMatch(status(), /execution-board/);
});

test('W1R3-02 排除不可写时保留原件，补写后再移动', t => {
  const { ws, home, exclude, run, record, status } = fixture(t, '');
  const before = readFileSync(exclude);
  writeFileSync(exclude, Buffer.from([0xff, 0xfe, 35, 0]));
  const first = run();
  assert.deepEqual(first.excludePending, [to]);
  assert.equal(existsSync(join(ws, from)), true);
  assert.equal(existsSync(join(ws, to)), false);
  assert.doesNotMatch(status(), /execution-board/);
  writeFileSync(exclude, before);
  reconcileRepoMigrationRecords(home);
  assert.notEqual(record().state, 'migrated');
  run();
  assert.equal(record().state, 'migrated');
  assert.doesNotMatch(status(), /execution-board/);
  assert.equal(readFileSync(join(ws, to), 'utf8'), '保留原件\n');
});

test('W1R3-02 用户新增的反向规则优先，已有排除条目不能作为忽略证据', t => {
  const { ws, ignore } = fixture(t, '');
  assert.equal(appendGitInfoExclude(ws, [to]).ok, true);
  writeFileSync(ignore, '.claude/\n!/' + to + '\n');
  assert.equal(appendGitInfoExclude(ws, [to]).ok, false);
});
