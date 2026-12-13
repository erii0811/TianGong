import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import { ensureRepoTiangongMigrated, migrateRepoTiangongFiles } from '../src/core/repo-tiangong.mjs';

const source = '.claude/execution-board.md';
const target = '.tiangong/execution-board.md';
const text = '项目进度\n';

function repo(t, { tracked, rules = '', prefix = '', duplicate = false, trackTarget = false }) {
  const base = mkdtempSync(join(tmpdir(), 'tg-repo-visible-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const ws = join(root, prefix);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.email=test@example.com',
    '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
  mkdirSync(join(ws, '.claude'), { recursive: true });
  git('init', '-q');
  const ignore = join(root, '.gitignore');
  writeFileSync(ignore, rules);
  writeFileSync(join(ws, source), text);
  if (duplicate) {
    mkdirSync(join(ws, '.tiangong'));
    writeFileSync(join(ws, target), text);
  }
  git('add', '--', '.gitignore', ...(tracked ? [join(ws, source)] : []), ...(trackTarget ? [join(ws, target)] : []));
  git('commit', '-qm', '初始化');
  const status = () => git('status', '--porcelain', '-uall');
  const run = (now = 1800000000000) => ensureRepoTiangongMigrated(ws, { tiangongHome: home, now });
  const record = () => Object.values(readMigrationStatus(home).repos)[0];
  return { ws, home, ignore, run, status, record };
}

for (const opts of [
  { tracked: true, rules: '.tiangong/\n' },
  { tracked: false, rules: target + '\n' },
  { tracked: true, rules: '**/.tiangong/execution-board.md\n', prefix: '子项目 [1]', duplicate: true },
  { tracked: false, rules: '.tiangong/\n', duplicate: true }
]) {
  test(`W1R4-01 目标已被忽略，保留可见源文件并在解除后复查 ${JSON.stringify(opts)}`, t => {
    const f = repo(t, opts);
    const before = f.status();
    const r = f.run();
    assert.equal(r.state, 'partial');
    assert.deepEqual(r.skipped, [{ from: source, to: target, reason: 'target_ignored' }]);
    assert.deepEqual(r.excludePending, []);
    assert.equal(f.record().needsCommit, false);
    assert.equal(readFileSync(join(f.ws, source), 'utf8'), text);
    assert.equal(existsSync(join(f.ws, target)), Boolean(opts.duplicate));
    assert.equal(readFileSync(f.ignore, 'utf8'), opts.rules);
    assert.equal(f.status(), before);
    writeFileSync(f.ignore, '');
    assert.equal(f.run(1800000600001).state, 'migrated');
    assert.equal(existsSync(join(f.ws, source)), false);
    assert.equal(readFileSync(join(f.ws, target), 'utf8'), text);
    assert.match(f.status(), /\.tiangong\/execution-board\.md/);
    assert.equal(f.record().needsCommit, true);
    assert.deepEqual(f.record().skipped, []);
  });
}

for (const trackTarget of [false, true]) {
  test(`W1R4-18 已跟踪源与目标相同，去重后仍需提交删除，目标跟踪 ${trackTarget}`, t => {
    const f = repo(t, { tracked: true, duplicate: true, trackTarget });
    const r = f.run();
    assert.equal(r.deduplicated.length, 1);
    assert.equal(f.record().needsCommit, true);
    assert.match(f.status(), / D \.claude\/execution-board\.md/);
    assert.equal(readFileSync(join(f.ws, target), 'utf8'), text);
  });
}

test('W1R4-18 未跟踪的可见源与已跟踪目标相同，去重不制造提交提示', t => {
  const f = repo(t, { tracked: false, duplicate: true, trackTarget: true });
  assert.equal(f.run().deduplicated.length, 1);
  assert.equal(f.status(), '');
  assert.equal(f.record().needsCommit, false);
});

test('W1R4-01 可见源与被忽略源同时迁移，按文件处理，不阻塞可安全迁移的文件', t => {
  const f = repo(t, { tracked: true, rules: '.tiangong/\n.claude/tiangong.json\n' });
  writeFileSync(join(f.ws, '.claude/tiangong.json'), '{}');
  const r = f.run();
  assert.equal(r.state, 'partial');
  assert.deepEqual(r.moved.map(m => m.to), ['.tiangong/policy.json']);
  assert.equal(readFileSync(join(f.ws, source), 'utf8'), text);
  assert.equal(readFileSync(join(f.ws, '.tiangong/policy.json'), 'utf8'), '{}');
  assert.equal(f.status(), '');
});

test('W1R4-18 可见但未跟踪的文件迁出后提示提交，区分是否已进索引', t => {
  const f = repo(t, { tracked: false });
  const r = f.run();
  assert.equal(r.moved[0].gitTracked, false);
  assert.equal(f.record().needsCommit, true);
  assert.match(f.status(), /\?\? \.tiangong\/execution-board.md/);
});

test('W1R4-38 同一文件跳过原因改变时刷新面板记录', t => {
  const f = repo(t, { tracked: true, rules: '.tiangong/\n' });
  assert.equal(f.run().skipped[0]?.reason, 'target_ignored');
  writeFileSync(f.ignore, '');
  writeFileSync(join(f.ws, 'other.md'), '保留\n');
  linkSync(join(f.ws, 'other.md'), join(f.ws, target));
  const r = migrateRepoTiangongFiles(f.ws, { tiangongHome: f.home });
  assert.equal(r.skipped[0].reason, 'target_link');
  assert.equal(f.record().skipped[0].reason, 'target_link');
});
