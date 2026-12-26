import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createGuardAuditStore } from '../src/dsh/guards/audit-store.mjs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import { installSafetyGuards, recheckCommit } from '../src/dsh/guards/safety-guard.mjs';
import { unsupportedGitEnvironment } from '../src/dsh/guards/repo-hygiene.mjs';
import { installVerification } from '../src/dsh/guards/verification.mjs';

const commit = 'git commit -m check';
const bom = '\ufeff{}';
const secret = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');

// 仅初始化临时 Git 夹具。所有受检命令都只是传给 pre-execute 的字符串。
async function fixture(t, { reviewPolicy, guards = {}, beforeCommit } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'tg-guard-policy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
  const git = (...args) => execFileSync('git', args, { cwd, env, stdio: 'pipe', windowsHide: true });
  git('init', '--quiet');
  function write(path, value, stage = true) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), value);
    if (stage) git('add', '--', path);
  }
  const hooks = new Map();
  const ctx = {
    workingDirectory: { get: () => cwd },
    on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); },
  };
  const tracker = createSessionInputTracker(ctx);
  const auditStore = createGuardAuditStore(null, { memoryOnly: true, forceJsonFallback: true, dshHome: cwd });
  await auditStore.ready();
  const options = { store: { getSettingsSnapshot: () => ({ guards }) }, sessionInputTracker: tracker, auditStore, reviewPolicy, beforeCommit };
  const dispose = installSafetyGuards(ctx, options);
  const stop = installVerification(ctx, options);
  t.after(async () => {
    stop();
    dispose();
    tracker.dispose();
    await auditStore.dispose();
    assert.equal(hooks.size, 0);
  });
  const session = { id: 'root', header: { cwd } };
  const agent = { session };
  const event = (type, data) => hooks.get('session/event')(session, { type, data });
  const user = content => event('user/message', { source: { kind: 'user' }, content });
  let id = 0;
  const pre = (command = commit, kind = 'allow', extra = {}) => hooks.get('tools/pre-execute')(
    { agent, name: 'pwsh', callId: 'c' + (++id), arguments: { command }, ...extra }, () => ({ kind }));
  const observe = (name, args, value = {}) => tracker.observeSuccessfulTool(
    { agent, name, arguments: args }, { isError: false, value });
  event('turn/start', { turn: 1 });
  return { cwd, write, git, hooks, tracker, auditStore, session, agent, event, user, pre, observe,
    recheck: previous => recheckCommit(previous.exec, previous, { ctx, ...options }) };
}

test('F01 普通提交不检查无关文件，混合添加与提交须拆分', async t => {
  const { write, pre } = await fixture(t);
  write('x.json', bom, false);
  const empty = await pre();
  write('staged.json', '{}');
  const staged = await pre();
  const mixed = await pre('git add x.json && ' + commit);
  assert.deepEqual([empty.kind, staged.kind, mixed.kind], ['allow', 'allow', 'deny']);
  assert.match(mixed.reason, /分步|拆分/);
});

test('F02 实际静默和重复尝试均不得绕过 BOM 和凭据拒绝，审计不泄漏', async t => {
  const { auditStore, pre, write, user } = await fixture(t);
  await auditStore.setSilence({ durationMs: 3600000 });
  user('#skip-hygiene #skip-review');
  write('x.json', bom);
  const first = await pre();
  write('x.json', '{}');
  write('src.js', 'export const token = "' + secret + '"');
  const second = await pre();
  const third = await pre(commit, 'ask');
  assert.deepEqual([first.kind, second.kind, third.kind], ['deny', 'deny', 'deny']);
  assert.match(first.reason, /BOM/);
  assert.match(second.reason, /凭据/);
  const audit = auditStore.list({ rule: 'repo_hygiene_commit', action: 'deny' });
  assert.equal(audit.total, 3);
  assert.doesNotMatch(JSON.stringify([audit, first, second]), /9a8b7c6d/);
  write('src.js', 'export const token = null');
  assert.equal((await pre()).kind, 'allow');
});

test('F03 超过两次、completed、自述及宿主确认均不能代替独立审查', async t => {
  const { pre, write, observe, tracker, session } = await fixture(t);
  write('staged.json', '{}');
  observe('write', { file_path: 'src/main.js', content: 'x\n'.repeat(61) });
  const kinds = [];
  for (let i = 0; i < 3; i++) kinds.push((await pre()).kind);
  observe('subagent', { prompt: 'review the diff' }, { status: 'completed' });
  kinds.push((await pre()).kind, (await pre(commit, 'ask')).kind);
  assert.deepEqual([...kinds, tracker.getTurnActivity(session).reviewed], [...Array(5).fill('deny'), false]);
});

test('F05 真实用户标记不产生授权，同轮并发、替换参数及重复输入不能重置次数', async t => {
  const { pre, user, event } = await fixture(t);
  user('#allow-danger');
  const results = await Promise.all([pre('git reset --hard'), pre('git reset --hard')]);
  user('#allow-danger');
  results.push(await pre('git push --force'), await pre('cat .env'));
  event('turn/start', { turn: 2 });
  results.push(await pre('git reset --hard'));
  assert.deepEqual(results.map(x => x.kind), ['ask', 'deny', 'deny', 'deny', 'ask']);
});

test('F01 真实暂存树的重命名、删除、路径限定与 -a 读取对应版本', async t => {
  const { pre, git, write } = await fixture(t);
  write('src/old name.txt', bom);
  write('src/data.json', '{}');
  write('src/deleted.js', 'line\n'.repeat(60));
  const tree = git('write-tree').toString().trim();
  const head = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit-tree', tree, '-m', 'fixture').toString().trim();
  git('update-ref', 'HEAD', head);
  git('mv', 'src/old name.txt', 'src/new name.json');
  assert.match((await pre()).reason, /BOM.*new name\.json/);
  write('src/new name.json', '{}', false);
  assert.equal((await pre('git -C src commit --only -m check -- "new name.json"')).kind, 'allow');
  assert.match((await pre(commit + ' --include -- src/data.json')).reason, /BOM/);
  assert.equal((await pre('git commit -am check')).kind, 'allow');
  git('add', '--', 'src/new name.json');
  git('rm', '--quiet', '--', 'src/deleted.js');
  assert.match((await pre()).reason, /独立审查/);
});

test('F01 不确定范围拒绝，承载命令、替换索引和远程均不借本地仓库证明', async t => {
  const { pre, write } = await fixture(t);
  write('src/main.js', 'ok');
  for (const command of [
    'git add .; ' + commit, 'git add .\n' + commit, 'cd sub && ' + commit,
    commit + ' --amend', 'git commit -p', 'git commit --interactive', commit + ' --dry-run --no-dry-run',
    'GIT_INDEX_FILE=another ' + commit, 'git --work-tree=alt commit', 'git --git-dir alt commit',
    commit + ' --pathspec-from-file=files', 'git commit -m x -- $paths',
    'pwsh -c "' + commit + '"',
  ]) assert.equal((await pre(command)).kind, 'deny', command);
  assert.equal((await pre(commit, 'allow', { host: { id: 'remote' } })).kind, 'deny');
  assert.equal((await pre('git commit --dry-run')).kind, 'allow');
  assert.equal((await pre('echo "git commit"')).kind, 'allow');
  write('huge.txt', 'x'.repeat(1024 * 1024 + 1));
  assert.equal((await pre()).kind, 'deny');
});

test('F03 实际索引触发审查，策略只解除欠审，不能覆盖卫生、宿主决定或危险操作', async t => {
  const calls = [];
  let verdict;
  const { pre, write, cwd, auditStore } = await fixture(t, {
    reviewPolicy(input) {
      calls.push(input);
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
  });
  write('a.js', 'ok');
  assert.equal((await pre()).kind, 'allow');
  assert.equal(calls.length, 0);
  write('b.js', 'ok');
  write('c.js', 'ok');
  for (verdict of [undefined, { approved: 'true' }, Promise.resolve({ approved: true }), new Error('broken')]) {
    assert.equal((await pre()).kind, 'deny');
  }
  verdict = { approved: false, reason: '缺少 src/a.js 行 8–10 的读取凭据' };
  assert.match((await pre()).reason, /8–10/);
  verdict = { approved: true };
  assert.equal((await pre()).kind, 'allow');
  const { activity, selection, cwd: root, exec } = calls.at(-1);
  assert.deepEqual([activity.files, activity.changedLines], [3, 3]);
  assert.deepEqual(selection, { includeTracked: false, include: false, paths: [] });
  assert.equal(root, realpathSync(cwd));
  assert.equal(exec.arguments.command, commit);
  assert.equal((await pre(commit, 'ask')).kind, 'ask');
  const count = calls.length;
  for (const kind of ['cancel', 'deny']) assert.equal((await pre(commit, kind)).kind, kind);
  assert.equal((await pre('cat .env; ' + commit)).kind, 'deny');
  write('secret.js', secret);
  assert.equal((await pre()).kind, 'deny');
  assert.equal(calls.length, count);
  assert.doesNotMatch(JSON.stringify(auditStore.list()), /9a8b7c6d|缺少 src/);
});

test('F03 收尾只记录欠项一次，不伪造用户消息，不拉起续轮，静默后仍可查询', async t => {
  const { hooks, agent, event, user, observe, auditStore, pre } = await fixture(t);
  const stop = hooks.get('agent/turn-stopping');
  let steers = 0;
  agent.steer = () => { steers++; };
  const records = () => auditStore.list({ hook: 'turn-end' }).entries;
  for (const turn of [1, 2]) {
    event('turn/start', { turn });
    if (turn === 2) await auditStore.setSilence({ durationMs: 3600000 });
    user('#skip-review #skip-verify');
    for (const file_path of ['a.js', 'b.js', 'c.js']) observe('write', { file_path, content: 'ok' });
    observe('subagent', { prompt: '独立审查' }, { stopReason: 'completed' });
    const payload = { agent, turn, signal: new AbortController().signal };
    await stop({ ...payload, signal: AbortSignal.abort() });
    await stop({ ...payload, turn: 0 });
    assert.equal(records().length, turn - 1);
    assert.equal(await stop(payload), undefined);
    assert.equal(await stop(payload), undefined);
    assert.equal(records().length, turn);
    assert.match(records()[0].reason, /独立审查.*实机/);
    assert.equal(records()[0].action, turn === 1 ? 'remind' : 'silent_skip');
    assert.equal((await pre()).kind, 'deny');
  }
  assert.equal(steers, 0);
});

test('F01/F05 审批后重查暂存版本、工作树、参数和策略，普通提交不受未暂存修改影响', async t => {
  const saved = [];
  const guards = {};
  const { pre, recheck, write } = await fixture(t, { guards, beforeCommit: capture => saved.push(capture) });
  write('src/a.js', 'one');
  assert.equal((await pre(commit, 'ask')).kind, 'ask');
  assert.equal(saved.length, 1);
  const pending = saved[0];
  assert.equal(recheck(pending).approved, true);
  write('src/a.js', 'two', false);
  assert.equal(recheck(pending).approved, true);
  await pre('git commit -am check');
  const all = saved.at(-1);
  assert.equal(recheck(all).approved, true);
  write('src/a.js', 'three', false);
  assert.equal(recheck(all).approved, false);
  await pre(commit + ' -- src/a.js');
  const selected = saved.at(-1);
  assert.equal(recheck(selected).approved, true);
  write('src/a.js', 'four');
  assert.equal(recheck(selected).approved, false);
  assert.equal(recheck(pending).approved, false);
  await pre();
  saved.at(-1).exec.arguments.command = commit + ' --all';
  assert.equal(recheck(saved.at(-1)).approved, false);
  await pre();
  guards.commitReviewMinFiles = 1;
  assert.equal(recheck(saved.at(-1)).approved, false);
  const count = saved.length;
  assert.equal((await pre()).kind, 'deny');
  write('x.json', bom);
  assert.equal((await pre()).kind, 'deny');
  assert.equal(saved.length, count);
});

test('F01 仓库和索引环境替换一律拒绝，HTTP 与凭据助手不会替换提交对象', () => {
  assert.equal(unsupportedGitEnvironment({ GIT_INDEX_FILE: 'different' }), true);
  assert.equal(unsupportedGitEnvironment({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree' }), true);
  assert.equal(unsupportedGitEnvironment({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper' }), false);
});
