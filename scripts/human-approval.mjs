/**
 * Windows 隔离夹具。在已构建的 plugin 副本运行，兄弟目录 tmp 供 TEMP、TMP 使用，
 * browser 提供 playwright-core。node scripts/human-approval.mjs "<DSH 安装目录>"
 * 默认仅验证待答卡并撤回。加 --manual 打开隔离 Edge，真人先拒绝再允许一次。
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, existsSync, copyFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { fingerprint } from './check-acceptance.mjs';
import { digest, workspaceLedger } from '../src/dsh/engineering/ledger.mjs';
import { redactObjectForOutput } from '../src/dsh/memory/types.mjs';

const [desktop, mode, ...extraArgs] = process.argv.slice(2);
const manual = mode === '--manual';
const plugin = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const lab = dirname(plugin);
assert.ok(process.platform === 'win32' && desktop && (!mode || manual) && !extraArgs.length);
assert.ok(plugin === join(lab, 'plugin') && !existsSync(join(plugin, '.git')) && realpathSync(tmpdir()) === join(lab, 'tmp'),
  '仅在独立 plugin 副本运行，TEMP 和 TMP 应设为同级 tmp 目录');
// 不允许外部调试开关改变无头模式或打印携带令牌的请求。
delete process.env.PWDEBUG;
delete process.env.DEBUG;
const { chromium } = createRequire(join(lab, 'browser', 'test.cjs'))('playwright-core');
const signature = fingerprint();
const home = mkdtempSync(join(tmpdir(), 'tg-human-'));
const root = join(home, 'repo'), dsh = join(home, '.dsh'), extra = join(home, 'extra');
const profile = join(dsh, 'profiles', 'tghuman'), name = '@erii0811/tiangong-dsh';
const id = randomUUID(), workspaceId = 'workspace-' + randomUUID();
const lead = digest('session-' + id).slice(0, 16);
const output = data => console.log(JSON.stringify(redactObjectForOutput(data)));
const write = (file, data) => writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { flag: 'wx' });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|windir|ComSpec|Path|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramData|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(k))),
  HOME: home, USERPROFILE: home, DSH_HOME: dsh, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home,
  TG_PROBE_ID: id, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: '127.0.0.1,localhost', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Offline', GIT_AUTHOR_EMAIL: 'offline@example.invalid', GIT_COMMITTER_NAME: 'Offline',
  GIT_COMMITTER_EMAIL: 'offline@example.invalid', GIT_TERMINAL_PROMPT: '0',
};
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
const stage = n => {
  writeFileSync(join(root, 'src', 'example.js'), Array.from({ length: 75 }, (_, i) => 'export const n' + i + '=' + n + ';\n').join(''));
  git('add', 'src/example.js');
  return git('write-tree');
};
for (const path of [extra, join(root, 'src'), join(profile, 'node_modules', '@erii0811'), join(dsh, 'storages')]) {
  mkdirSync(path, { recursive: true });
}
write(join(home, 'fixture-id'), id);
const link = join(profile, 'node_modules', name);
symlinkSync(plugin, link, 'junction');
write(join(profile, 'package.json'), { name: 'dsh-profile-tghuman', private: true, dependencies: { [name]: 'link:' + plugin.replaceAll('\\', '/') },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } } });
write(join(profile, 'cordis.yml'), '[]\n');
write(join(profile, 'cordis.patch.yml'), '- id: tiangong-dsh\n  config:\n    defaultWorkspaceRoot: ' + JSON.stringify(root.replaceAll('\\', '/')) + '\n');
const now = new Date().toISOString();
write(join(dsh, 'storages', 'workspace.json'), { unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: [workspaceId], archivedSessionIds: [], pinnedSessionIds: [] },
  tables: { workspaces: { [workspaceId]: { path: root, title: '天工隔离审批', sessionIds: [], createdAt: now, updatedAt: now } } } });
write(join(extra, 'package.json'), { name: 'tg-human-probe', type: 'module', version: '0.0.0' });
copyFileSync(join(plugin, 'scripts', 'probe-human.mjs'), join(extra, 'index.mjs'));
write(join(home, 'probe.yml'), '- insert:\n    - id: tg-human-probe\n      name: ' + JSON.stringify(join(extra, 'index.mjs').replaceAll('\\', '/')) + '\n');
git('init', '--quiet');
assert.equal(realpathSync(git('rev-parse', '--show-toplevel')), root);
git('config', 'core.hooksPath', '/dev/null');
git('config', 'core.autocrlf', 'false');
git('config', 'commit.gpgsign', 'false');
write(join(root, 'fixture.test.mjs'), "import {test} from 'node:test';test('fixture',()=>{});\n");
git('add', 'fixture.test.mjs');
git('commit', '-m', 'initial');
const base = git('rev-parse', 'HEAD'), tree = stage(1);
const count = () => Number(git('rev-list', '--count', 'HEAD')) - 1;
const cli = join(desktop, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const proc = spawn(join(desktop, 'DeepSeek Harness.exe'), ['--expose-internals', cli, '--profile', 'tghuman', '--patch', join(home, 'probe.yml'),
  '--host', '127.0.0.1', '--port', '0', '--no-open'], {
  cwd: root, windowsHide: true, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
});
const exited = once(proc, 'exit').catch(() => []);
let login, browser, page, stageName = 'host', interrupted = false;
const stop = () => { interrupted = true; };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const stream of [proc.stdout, proc.stderr]) {
  let buffer = '';
  stream.on('data', chunk => {
    if (login) return;
    buffer = stripVTControlCharacters(buffer + chunk).slice(-5000);
    const match = buffer.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+(?=\s)/);
    if (match) login = new URL(match[0]);
  });
}
async function until(ready, ms = 20000) {
  const end = Date.now() + ms;
  while (!ready()) {
    assert.ok(!interrupted && !page?.isClosed() && proc.pid && proc.exitCode === null && !proc.signalCode && Date.now() < end);
    await wait(75);
  }
}
function start(action) { write(join(home, action + '.go'), ''); }
async function read(action, ms) {
  const file = join(home, action + '.reply');
  await until(() => existsSync(file), ms);
  const reply = JSON.parse(readFileSync(file, 'utf8'));
  if (reply.error) output({ probeError: action, line: reply.line });
  assert.ok(!reply.error);
  return reply;
}
async function run() {
  await until(() => login, 45000);
  stageName = 'session';
  start('start');
  assert.ok((await read('start')).ready);
  stageName = 'browser';
  browser = await chromium.launch({ channel: 'msedge', headless: !manual, env,
    args: ['--disable-gpu', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1300, height: 820 }, serviceWorkers: 'block' });
  const { origin } = login;
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // 令牌只经过隔离上下文的 HTTP 请求。地址栏、历史、输出均不含登录链接。
  await context.request.get(login.href, { maxRedirects: 0 });
  async function rpc(method, payload) {
    const rpcId = randomUUID(), path = 'tiangong-dsh/engineering';
    const res = await context.request.post(origin + '/api/' + path, { headers: { origin }, maxRedirects: 0,
      data: { type: 'client-request', method: path, rpcId, payload: { method: 'engineering.' + method, payload: { workspaceId, workspaceRoot: root, ...payload } } } });
    const body = await res.json();
    assert.ok(body.rpcId === rpcId && body.result.ok);
    return body.result.value;
  }
  stageName = 'plan';
  const plan = await rpc('save', { title: 'offline', revision: 0, tasks: [{ id: 'sample', title: 'example', files: ['src/example.js'],
    dependsOn: [], acceptance: 'fixture', command: 'node --test fixture.test.mjs' }] });
  let view = await rpc('coordinate', { lead });
  assert.equal(view.lead, lead);
  for (const action of ['freeze', 'restore']) {
    view = await rpc('coordinate', { action, confirmed: true, epoch: view.epoch, generation: view.orchestration.generation,
      revision: view.revision, lead, requestId: randomUUID() });
  }
  stageName = 'navigate';
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const preview = page.getByText('预览版说明', { exact: true });
  const welcome = page.getByText('开始使用', { exact: true });
  await page.addLocatorHandler(preview, () => page.getByText('继续', { exact: true }).click());
  await page.addLocatorHandler(welcome, () => page.keyboard.press('Escape'));
  await page.locator('[data-row-key="session:session-' + id + '"]').click();
  await page.removeLocatorHandler(preview);
  await page.removeLocatorHandler(welcome);

  // 之后不再发送点击或按键。无头模式只等到首张真实卡片出现。
  const calls = [];
  let committed;
  for (const action of ['reject', 'permit', 'reuse']) {
    stageName = action;
    if (action === 'reuse') assert.notEqual(stage(2), tree);
    else {
      const preview = await rpc('previewException', { taskId: 'sample', lead, revision: plan.revision });
      await rpc('armException', { confirmed: true, id: preview.id, candidate: preview.candidate });
    }
    start(action);
    if (action !== 'reuse') {
      const card = page.locator('[data-approval-key]').filter({ hasText: '天工紧急放行' })
        .filter({ hasText: 'git commit -m "offline fixture"' });
      await card.getByRole('button', { name: /拒绝/ }).waitFor();
      await card.getByRole('button', { name: /允许一次/ }).waitFor();
      if (!manual) {
        start('pending');
        const pending = await read('pending');
        assert.ok(pending.asked === 1 && !pending.decisions && !pending.result && count() === 0);
        output({ nativeCard: true, asked: pending.asked, decisions: pending.decisions, commits: count(), human: false });
        return pending;
      }
      output({ nativeCard: true, action, instruction: action === 'reject' ? '请在隔离窗口选择“拒绝”' : '请在隔离窗口选择“允许一次”' });
    }
    const reply = await read(action, action === 'reuse' ? 20000 : 300000);
    const { callHash, ...record } = reply;
    const commits = count();
    output({ action, ...record, commits });
    assert.equal(reply.asked, action === 'reuse' ? 0 : 1);
    assert.equal(reply.decisions, reply.asked);
    assert.equal(reply.decision, action === 'reuse' ? undefined : action === 'permit' ? 'allowed-once' : 'rejected');
    assert.ok(action === 'permit' ? reply.success : reply.failed);
    assert.equal(commits, action === 'reject' ? 0 : 1);
    calls.push(callHash);
    if (action === 'reject') assert.equal(git('rev-parse', 'HEAD'), base);
    if (action === 'permit') {
      committed = git('rev-parse', 'HEAD');
      assert.equal(git('rev-parse', 'HEAD^'), base);
      assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
    }
    if (action === 'reuse') assert.ok(reply.reviewDenied && git('rev-parse', 'HEAD') === committed);
  }
  stageName = 'audit';
  const { exceptionAudit: audit } = workspaceLedger(dsh, root).read();
  assert.equal(new Set(calls).size, 3);
  assert.deepEqual(audit.map(row => [row.state, row.effect, row.call]),
    [['spent', 'observed-success', calls[1]], ['denied', 'not-run', calls[0]]]);
}

try {
  let pending;
  try {
    pending = await run();
  } finally {
    start('stop');
    const closed = await Promise.race([exited, wait(10000, null, { ref: false })]);
    if (!closed) { proc.kill(); await exited; }
    await browser?.close();
    if (realpathSync(link) === plugin) unlinkSync(link);
    output({ shutdown: closed ? 'host' : 'forced', exit: closed?.[0] });
    assert.ok(closed && [0, 130].includes(closed[0]));
  }
  stageName = 'readback';
  assert.equal(fingerprint(), signature);
  if (manual) {
    output({ signature, nativeApproval: true, answerer: 'native-ui', identityVerified: false, commits: [0, 1, 1], reuseDenied: true });
  } else {
    const final = await read('reject');
    assert.ok(final.callHash === pending.callHash && final.question === pending.question && final.decisions === 1
      && final.decision === 'cancelled' && final.failed && count() === 0 && git('rev-parse', 'HEAD') === base);
    output({ signature, human: false, decision: final.decision, call: final.call, question: final.question,
      answer: final.answer, result: final.result, commits: count() });
  }
} catch (error) {
  // Playwright 和 DSH 错误可能包含地址或凭据，不打印原文。
  output({ failed: stageName, line: Number(/human-approval\.mjs:(\d+):/.exec(error.stack)?.[1] ?? 0) });
  process.exitCode = 1;
}
