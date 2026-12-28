import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import { installSafetyGuards } from '../src/dsh/guards/safety-guard.mjs';
import { installVerification, verificationFailure, verificationLevel } from '../src/dsh/guards/verification.mjs';
import { installContext, scopedVerification } from '../src/dsh/context/hooks.mjs';

const browser = 'npx playwright test';
const t3 = 'npm run check:live';
const passed = (text = '1 passed (2s)', patch = {}) => ({ isError: false, value: {
  kind: 'foreground', timedOut: false, aborted: false, exitCode: 0,
  stdout: { text, truncated: false }, stderr: { text: '', truncated: false }, ...patch,
} });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-evo-g-'));
  const listeners = new Map(), rows = [];
  const session = { id: 'guards', header: { cwd: root } };
  const agent = { session };
  const ctx = {
    workingDirectory: { get: s => s.header.cwd },
    on(key, callback) {
      if (!listeners.has(key)) listeners.set(key, new Set());
      const group = listeners.get(key);
      group.add(callback);
      return () => group.delete(callback);
    },
  };
  const tracker = scopedVerification(ctx, createSessionInputTracker(ctx));
  const auditStore = { record: async row => rows.push(row), isRuleSilenced: () => false };
  const store = { getSettingsSnapshot: () => ({ memory: { enabled: false }, guards: {} }) };
  const options = { sessionInputTracker: tracker, store, auditStore };
  const offContext = installContext(ctx, { tracker, store, dshHome: root, audit: auditStore });
  const offGuard = installVerification(ctx, options);
  const offSafety = installSafetyGuards(ctx, options);
  tracker.noteTurnStart(session, 1);
  t.after(async () => {
    offSafety();
    offGuard();
    await offContext();
    tracker.dispose();
    rmSync(root, { recursive: true, force: true });
    for (const group of listeners.values()) assert.equal(group.size, 0);
  });
  function put(path, content) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const run = (key, args, next) => [...listeners.get(key)].reduceRight(
    (following, listener) => () => listener(...args, following), next)();
  const begin = exec => run('tools/execute', [exec], async () => undefined);
  const post = (exec, result, response = { kind: 'accept' }) =>
    run('tools/post-execute', [exec, result], async () => response);
  const finish = (exec, result) => {
    for (const observer of listeners.get('tools/result')) observer(exec, result);
  };
  async function execute(exec, result, final = result, response) {
    await begin(exec);
    const decision = await post(exec, result, response);
    finish(exec, final);
    return decision;
  }
  const cmd = command => ({ name: 'pwsh', agent, arguments: { command } });
  const pre = command => run('tools/pre-execute', [cmd(command)], async () => ({ kind: 'allow' }));
  const write = () => tracker.recordSubstantiveWrite(session, { path: 'src/main.js', changedLines: 60 });
  const activity = () => tracker.getTurnActivity(session);
  const stop = async () => {
    for (const observer of listeners.get('agent/turn-stopping')) await observer({ agent, turn: 1 });
  };
  const change = () => {
    for (const listener of listeners.get('session/event')) listener(session,{type:'working-directory/change'});
  };
  return { root, put, rows, agent, session, tracker, cmd, pre, begin, post, finish, execute, activity, write, stop, change };
}

test('G61 浏览器和项目入口只能确认本轮同一工作区内的写入', async t => {
  const { root, put, cmd, execute, activity, agent, session, tracker } = fixture(t);
  const other = join(root, 'other');
  for (const dir of ['', 'other/']) put(dir + 'docs/test-tiers.json', JSON.stringify({ tiers: { t3: { entryPoints: [t3] } } }));
  const edit = (path = 'src/main.js') => execute({ agent, name: 'edit', arguments: { path } },
    { isError: false, value: { path, before: 'a', after: 'b' } });
  await edit();
  assert.equal(activity().files, 1);
  session.header.cwd = other;
  for (const command of [browser, t3]) {
    await execute(cmd(command), passed(undefined, { cwd: other }));
    assert.equal(activity().verification, 'none', 'foreign root erased verification debt');
  }
  await edit();
  for (const cwd of [root, other]) {
    session.header.cwd = cwd;
    await execute(cmd(browser), passed(undefined, { cwd }));
    assert.equal(activity().verification, 'none');
  }
  tracker.noteTurnStart(session, 2);
  await edit();
  await execute(cmd(browser), passed(undefined, { cwd: other }));
  assert.equal(activity().verification, 'live');
  await edit('../outside.js');
  await execute(cmd(browser), passed(undefined, { cwd: other }));
  assert.equal(activity().verification, 'none');
});

test('G64 工具执行期间切换目录时仅保留写入事实', async t => {
  const { root, put, agent, session, begin, post, finish, activity, tracker, cmd, execute } = fixture(t);
  put('other/file.js', '');
  const exec = { agent, name:'edit', arguments:{ path:'file.js' } };
  const result = { isError:false, value:{ path:'file.js', before:'a', after:'b' } };
  await begin(exec);
  session.header.cwd = join(root, 'other');
  await post(exec, result);
  finish(exec, result);
  assert.equal(activity().files, 1);
  await execute(cmd(browser), passed());
  assert.equal(activity().verification, 'none', 'moving root promoted');
  assert.deepEqual(tracker.recent(session,session.header.cwd), []);
});

test('G62 零用例的 TAP、Node 与 JSON 汇总均保留待验', async t => {
  const { put, cmd, execute, activity, write } = fixture(t);
  put('docs/test-tiers.json', JSON.stringify({ tiers: { t3: { entryPoints: [t3] } } }));
  write();
  for (const text of ['1..0', '1..0\n# tests 0\n# pass 0\n# fail 0\n# skipped 0',
    'ℹ tests 0\nℹ pass 0', '{"tests":0,"passed":0}', '{"numTotalTests":0}']) {
    await execute(cmd(t3), passed(text));
    assert.equal(activity().verification, 'none', 'empty plan counted');
  }
  await execute(cmd(t3), passed('1..1\n# tests 1\n# pass 1\n# fail 0\n# skipped 0'));
  assert.equal(activity().verification, 'live');
});

test('G51 项目入口与浏览器都拒绝嵌套失败、非终态和沙箱拒绝', async t => {
  const { put, cmd, execute, activity, write } = fixture(t);
  put('docs/test-tiers.json', JSON.stringify({ tiers: { t3: { entryPoints: [t3] } } }));
  write();
  for (const command of [t3, browser]) {
    for (const patch of [{ success: false }, { ok: false }, { isError: true }, { error: 'fixture' },
      { status: 'stopping' }, { sandbox: { runnerFailed: true } }, { exitCode: 1 }, { signal: 'SIGTERM' }]) {
      await execute(cmd(command), passed(undefined, patch));
      assert.equal(activity().verification, 'none', 'nested failure granted live');
      assert.doesNotMatch(activity().verificationFailure, /fixture|SIGTERM/);
    }
    await execute(cmd(command), passed());
    assert.equal(activity().verification, 'live');
    assert.equal(activity().verificationFailure, '');
  }
});

test('G52 终态成功摘要不能覆盖单项失败、零用例或 HTTP 错误', () => {
  const exec = { name: 'pwsh', arguments: { command: browser } };
  for (const line of ['not ok 1 - fixture', 'No tests found', '0 passed', 'HTTP/2 500', '{"statusCode":403}',
    '{"ok":false}', 'Error: rejected', '1 skipped', '1 flaky', 'Bail out!']) {
    const result = passed('\x1b[31m' + line + '\x1b[0m\n1 passed (2s)');
    assert.equal(verificationLevel(exec, result), 'none', 'contradictory pass accepted');
    assert.ok(verificationFailure(exec, result));
  }
  assert.equal(verificationLevel(exec, passed('0 failed, 0 skipped\n\x1b[32m1 passed (3.2s)\x1b[0m')), 'live');
  assert.equal(verificationLevel(exec, passed('1 passed (..s)')), 'none');
  assert.equal(verificationLevel(exec, passed('1 passed (1s)', { stderr: { text: 'FAIL fixture', truncated: false } })), 'none');
  assert.equal(verificationLevel(exec, passed('A'.repeat(512 * 1024) + '\n1 passed (3s)')), 'none');
});

test('G53 并发验证中晚到的旧成功不能覆盖新失败，恢复后可清除欠验', async t => {
  const { cmd, write, activity, begin, post, finish, execute, stop, rows } = fixture(t);
  write();
  const early = cmd(browser);
  await begin(early);
  await post(early, passed());
  await execute(cmd(browser), passed('HTTP 500\ninternal-note\n1 passed (1s)'));
  finish(early, passed());
  assert.equal(activity().verification, 'none', 'old success won race');
  assert.match(activity().verificationFailure, /HTTP/);
  await stop();
  assert.match(rows.at(-1).reason, /实机入口验证.*HTTP/);
  assert.doesNotMatch(JSON.stringify(rows), /internal-note/);
  await execute(cmd(browser), passed());
  assert.equal(activity().verification, 'live');
  assert.equal(activity().verificationFailure, '');
});

test('G54 复跑遇到替换、前后矛盾或取消时撤销旧成功', async t => {
  const { cmd, write, activity, execute } = fixture(t);
  write();
  for (const [raw, final, response] of [
    [passed(), passed(), { kind: 'accept', content: [] }],
    [passed(), passed(), { kind: 'accept', value: {} }],
    [passed(), passed(), { kind: 'block', feedback: [] }],
    [passed('1 failed'), passed()],
    [passed(), passed(undefined, { cancelled: true })],
    [passed(), passed('unconfirmed')],
  ]) {
    await execute(cmd(browser), passed());
    assert.equal(activity().verification, 'live');
    await execute(cmd(browser), raw, final, response);
    assert.equal(activity().verification, 'none', 'invalid retry retained success');
    assert.ok(activity().verificationFailure);
  }
});

test('G55 提交单一路径的命令成功不能抹去其余写入的欠审或欠验', async t => {
  const { cmd, write, execute, stop, rows } = fixture(t);
  write();
  await execute(cmd('git commit -m partial -- docs/guide.md'), passed('done'));
  await stop();
  assert.match(rows.at(-1)?.reason ?? '', /独立审查.*实机入口验证/, 'partial commit erased debt');
});

test('G56 原生补丁按有效操作收集多包验证技能并剔除未提交的失败路径', async t => {
  const { put, root, tracker, session, agent, activity, cmd, execute } = fixture(t);
  for (const path of ['web', 'api', 'failed']) put(path + '/.agents/skills/verify/SKILL.md', 'ref');
  put('docs/SECURITY.md', 'principle');
  const operation = (path, status) => ({ kind: 'add', path, status, changes: [{ path, before: null, after: 'x\n'.repeat(30) }] });
  const patch = { name: 'apply_patch', agent, arguments: { input: 'fixture' } };
  const decision = await execute(patch, { isError: false, value: { phase: 'commit', cancelled: false,
    operations: [operation('failed/src/a.js', 'failed'), operation('web/src/a.js', 'applied'), operation('api/src/b.js', 'applied')] } });
  assert.deepEqual([activity().files, activity().changedLines], [2, 60], 'patch scope drift');
  assert.match(JSON.stringify(decision.additionalContexts), /docs\/SECURITY.md/);
  assert.deepEqual(tracker.recent(session, root), ['web/src/a.js', 'api/src/b.js']);
  const hint = JSON.stringify((await execute(cmd('npm test'), passed('ok'))).additionalContexts);
  assert.match(hint, /web\/\.agents\/skills\/verify\/SKILL.md/);
  assert.match(hint, /api\/\.agents\/skills\/verify\/SKILL.md/);
  assert.doesNotMatch(hint, /failed\//);
});

test('G63 移动部分失败仅记录已写入目标，旧实测结果失效', async t => {
  const { agent, activity, tracker, execute, cmd, write } = fixture(t);
  write();
  await execute(cmd(browser), passed());
  assert.equal(activity().verification, 'live');
  const exec = { name:'apply_patch', agent, arguments:{} };
  const destination = 'src/b.js';
  const op = { kind:'move', path:'src/a.js', destination, status:'failed',
    changes:[{path:destination, before:null, after:'written'}] };
  const value = { phase:'commit', cancelled:false, operations:[op], affectedPaths:[] };
  await execute(exec, { isError:false, value });
  assert.equal(activity().verification, 'live');
  value.affectedPaths.push(destination);
  await execute(exec, { isError:false, value });
  assert.equal(activity().verification, 'none', 'partial move kept live');
  assert.deepEqual(tracker.observedPaths(exec), [destination]);
  assert.equal(activity().files, 2);
});

test('G57 移动的源和目标都计入，回执和元数据不重复计算', t => {
  const { tracker, activity, agent } = fixture(t);
  const exec = { name: 'apply_patch', agent, arguments: {} };
  const op = { kind: 'move', path: 'src/a.js', destination: 'pkg/b.js', status: 'applied',
    changes: [{ path: 'pkg/b.js', before: 'a', after: 'b\nc' }] };
  const result = { isError: false, value: { phase: 'commit', operations: [op] },
    meta: { diffs: [{ path: 'pkg/b.js', oldText: 'a', newText: 'b\nc' }] } };
  assert.ok(tracker.observeSuccessfulTool(exec, result));
  assert.deepEqual(tracker.observedPaths(exec).sort(), ['pkg/b.js', 'src/a.js'], 'move source forgotten');
  assert.equal(activity().changedLines, 3);
  result.value.cancelled = true;
  assert.equal(tracker.observeSuccessfulTool(exec, result), false);
  assert.deepEqual(tracker.observedPaths(exec), []);
  assert.equal(activity().changedLines, 3);
});

test('G58 实际写入结果优先于请求路径、行数和空元数据，失败与只读不计入', t => {
  const { tracker, agent, activity } = fixture(t);
  const edit = { agent, name: 'edit', arguments: { file_path: 'docs/decoy.md', changedLines: 0 } };
  const result = { isError: false, meta: { diffs: [] }, value: { path: 'src/a.js', before: 'a', after: 'b\nc' } };
  tracker.observeSuccessfulTool(edit, result);
  assert.deepEqual([activity().files, activity().changedLines], [1, 2], 'actual write ignored');
  assert.deepEqual(tracker.observedPaths(edit), ['src/a.js']);
  for (const patch of [{ error: 'hidden' }, { status: 'pending' }, { aborted: true }, { after: 'a' }]) {
    assert.equal(tracker.observeSuccessfulTool(edit, { ...result, value: { ...result.value, ...patch } }), false);
  }
  assert.equal(tracker.observeSuccessfulTool({ ...edit, name: 'str_replace_editor', arguments: { command: 'view' } }, result), false);
  assert.equal(activity().changedLines, 2);
});

// 只在临时仓库中初始化、暂存、移出索引。提交命令只送往 pre-execute 的决策函数。
function repository(t) {
  const f = fixture(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' });
  const git = (...args) => execFileSync('git', args, { cwd: f.root, env, stdio: 'pipe', windowsHide: true });
  git('init', '--quiet');
  const stage = (path, data) => { f.put(path, data); git('add', '--', path); };
  return { ...f, git, stage };
}

test('G59 同一轮逐次比较真实暂存候选，同样行数的修改仍需独立复核', async t => {
  const { put, pre, git, stage, tracker, session } = repository(t);
  const command = 'git commit -m sample';
  put('docs/PRODUCT.md', 'ref');
  put('DESIGN.md', 'ref');
  put('docs/SECURITY.md', 'ref');
  stage('src/a.js', 'one\n'.repeat(60));
  stage('src/removed.js', 'removed');
  const first = await pre(command);
  assert.equal(first.kind, 'deny');
  assert.match(first.reason, /docs\/PRODUCT.md.*DESIGN.md.*docs\/SECURITY.md/, 'principles missing');
  assert.doesNotMatch(first.reason, /与本轮上次/);
  put('src/a.js', 'two\n'.repeat(60));
  assert.match((await pre(command)).reason, /候选一致/);
  git('add', '--', 'src/a.js');
  git('rm', '--cached', '--quiet', '--', 'src/removed.js');
  stage('src/new.js', 'new');
  const changed = await pre(command);
  assert.equal(changed.kind, 'deny');
  assert.match(changed.reason, /新增 1、修改 1、移出 1/, 'staged delta lost');
  assert.match(changed.reason, /src\/new.js.*src\/a.js/);
  assert.equal(tracker.getTurnActivity(session).reviewed, false);
  tracker.noteTurnStart(session, 2);
  assert.doesNotMatch((await pre(command)).reason, /与(?:本轮)?上次/, 'review baseline crossed turns');
});

test('G60 指定路径复审使用工作树实际字节，变更选择范围后回退完整候选', async t => {
  const { pre, put, stage } = repository(t);
  // 两次都保留未暂存差异，使 raw diff 的目标对象均未知，只能靠工作树字节识别内容变化。
  stage('src/a.js', 'old\n'.repeat(60));
  put('src/a.js', 'one\n'.repeat(60));
  const command = 'git commit -m sample -- src/a.js';
  assert.equal((await pre(command)).kind, 'deny');
  put('src/a.js', 'two\n'.repeat(60));
  const delta = await pre(command);
  assert.equal(delta.kind, 'deny');
  assert.match(delta.reason, /新增 0、修改 1、移出 0/, 'working bytes ignored');
  assert.doesNotMatch((await pre('git commit -m sample')).reason, /与(?:本轮)?上次/, 'candidate scope reused');
});

test('R10 替换写入回显不抹去磁盘修改，原始异根结果不能升级验证等级', async t => {
  const { agent, cmd, execute, activity, write, begin, finish } = fixture(t);
  write();
  const missing = cmd(browser);
  await begin(missing);
  finish(missing, passed());
  assert.equal(activity().verification, 'none', '缺少原始回调');
  await execute(cmd(browser), passed());
  assert.equal(activity().verification, 'live');
  const path = 'src/main.js';
  const response = { kind:'accept', content:[] };
  const seq = activity().writeSeq;
  const raw = { isError:false, value:{ path, before:'a', after:'b' } };
  assert.equal(await execute({ agent, name:'edit', arguments:{path} }, raw, raw, response), response);
  assert.ok(activity().writeSeq > seq);
  assert.equal(activity().verification, 'none');
});

for (const check of [browser, t3]) test('R10 post 异根，final 改回同根仍拒绝 ' + check, async t => {
  const { root, put, cmd, execute, activity, write } = fixture(t);
  put('docs/test-tiers.json', JSON.stringify({ tiers: { t3: { entryPoints: [t3] } } }));
  write();
  await execute(cmd(check), passed(undefined, {cwd:join(root,'other')}), passed(undefined, {cwd:root}));
  assert.equal(activity().verification, 'none');
});

test('R10 工作区切走再切回不能接受旧浏览器回调', async t => {
  const {root,session,change,begin,post,finish,write,cmd,activity} = fixture(t);
  write();
  const exec = cmd(browser);
  await begin(exec);
  for (const cwd of [dirname(root),root]) {
    session.header.cwd = cwd;
    change();
  }
  const raw = passed();
  await post(exec,raw);
  finish(exec,raw);
  assert.equal(activity().verification,'none');
});
