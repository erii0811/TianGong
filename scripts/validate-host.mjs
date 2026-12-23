/**
 * Windows DSH 隔离验证。只允许位于同一临时实验目录的独立插件副本和新建 profile。
 * 启动链接只在子进程管道中解析，登录凭据不落到测试报告。
 */
import assert from 'node:assert/strict';
import { fingerprint } from './check-acceptance.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, realpathSync, existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, watch } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { randomUUID } from 'node:crypto';

const [profile, desktop] = process.argv.slice(2);
assert.match(profile, /^tgstage[234567][a-z0-9]*$/);
const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const lab = dirname(root);
const isolated = realpathSync(join(lab, 'validation'));
const home = realpathSync(join(isolated, '.dsh'));
const workspace = realpathSync(join(isolated, 'workspace'));
assert.equal(root, join(lab, 'plugin'));
assert.equal(dirname(isolated), lab);
assert.equal(home, join(isolated, '.dsh'));
assert.equal(workspace, join(isolated, 'workspace'));
assert.ok(!existsSync(join(root, '.git')));
assert.equal(realpathSync(join(home, 'profiles', profile, 'node_modules', '@erii0811', 'tiangong-dsh')), root);
assert.equal(resolve(process.env.DSH_HOME), home);
assert.equal(resolve(process.env.USERPROFILE), isolated);
assert.equal(resolve(process.env.HOME), isolated);
const exercise = process.argv.includes('--exercise');
const withTeam = /^tgstage[567]$/.test(profile) && exercise;
const pauseProbe = withTeam && /^tgstage[67]$/.test(profile);
const compare = withTeam && profile === 'tgstage7';
const run = randomUUID();
const resume = process.argv.find(arg => arg.startsWith('--resume='))?.slice(9);
if (resume) assert.match(resume, /^[a-f0-9-]{36}$/);
if (exercise) {
  assert.match(profile, /^tgstage[4567]$/);
  const source = join(workspace, 'fixture.js');
  assert.equal(realpathSync(source), source);
  assert.ok(lstatSync(source).isFile() && lstatSync(source).nlink === 1);
  assert.equal(readFileSync(source,'utf8').replaceAll('\r\n','\n'), 'export const sample = 1;\n');
  const fixture = join(workspace, 'fixture.test.mjs');
  const program = "import {test} from 'node:test';import assert from 'node:assert/strict';import {sample} from './fixture.js';test('fixture',()=>assert.equal(sample,1));\n";
  if (!existsSync(fixture)) writeFileSync(fixture, program, { flag: 'wx' });
  assert.equal(realpathSync(fixture), fixture);
  assert.ok(lstatSync(fixture).isFile() && lstatSync(fixture).nlink === 1);
  assert.equal(readFileSync(fixture, 'utf8'), program);
  const dir = join(isolated, run);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tg-validation', type: 'module', version: '0.0.0' }));
  copyFileSync(join(root, 'scripts', 'validate-cordis.mjs'), join(dir, 'index.mjs'));
  const plugin = join(dir, 'index.mjs').replaceAll('\\', '/');
  const patch = '- insert:\n    - id: tg-validation\n      name: ' + JSON.stringify(plugin) + '\n';
  writeFileSync(join(isolated, run + '.yml'), patch, { flag: 'wx' });
}
const cli = join(desktop, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const host = spawn(join(desktop, 'DeepSeek Harness.exe'), [
  '--expose-internals', cli, '--profile', profile,
  ...(exercise ? ['--patch', join(isolated, run + '.yml')] : []),
  ...(process.argv.includes('--index') ? ['--patch', join(isolated, 'index.yml')] : []), '--host', '127.0.0.1', '--port', '0', '--no-open',
], {
  cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, ...(exercise ? { TG_VALIDATION_RUN: run, TG_VALIDATION_TEAM: withTeam ? '1' : '0', TG_VALIDATION_PAUSE: pauseProbe ? '1' : '0', TG_VALIDATION_COMPARE: compare ? '1' : '0' } : {}), ELECTRON_RUN_AS_NODE: '1' },
});
const exit = once(host, 'exit');
let log = '';
let origin, cookie;
const calls = [];
const signature = fingerprint();
let linkedReview = false;
async function call(channel, method, payload = {}) {
  const endpoint = 'tiangong-dsh/' + channel;
  const rpcId = randomUUID();
  const response = await fetch(origin + '/api/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin, cookie },
    body: JSON.stringify({ type: 'client-request', method: endpoint, rpcId, payload: { method, payload } }),
    signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  assert.equal(response.status, 200, method + ' HTTP ' + response.status);
  const data = await response.json();
  assert.equal(data.rpcId, rpcId);
  assert.equal(data.result.ok, true, method + ' ' + data.result.error?.code + ' ' + data.result.error?.message);
  calls.push(method);
  return data.result.value;
}

try {
  const link = await new Promise((accept, reject) => {
    const timeout = setTimeout(() => reject(Error('DSH 启动超时')), 45000);
    const onData = chunk => {
      log = stripVTControlCharacters(log + chunk.toString()).slice(-100000);
      const url = log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+(?=\s)/)?.[0];
      if (url) {
        clearTimeout(timeout);
        accept(new URL(url));
      }
    };
    host.stdout.on('data', onData);
    host.stderr.on('data', onData);
    host.once('exit', code => { clearTimeout(timeout); reject(Error('DSH 已退出 ' + code)); });
    host.once('error', err => { clearTimeout(timeout); reject(err); });
  });
  origin = link.origin;
  if (process.argv.includes('--ui')) {
    const { verifyUI } = await import('./validate-ui.mjs');
    linkedReview = await verifyUI(link.href, lab, profile, Boolean(resume));
  }
  const login = await fetch(link, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  assert.ok(cookie, '登录响应 ' + login.status);
  const probe = await call('probe', 'probe.status');
  assert.equal(probe.packageName, '@erii0811/tiangong-dsh');
  assert.equal(probe.projectionVersion, 3);
  const settings = await call('settings', 'settings.get');
  assert.equal(resolve(settings.paths.dshHome), home);
  assert.equal(settings.storageBackend, 'storageDomain');
  const title = '隔离验收 ' + randomUUID();
  const input = { workspaceRoot: workspace };
  const saved = await call('memory', 'memory.save', {
    ...input, scope: 'project', memoryType: 'lesson', title, body: '只在隔离验收中使用的短文。',
  });
  assert.ok((await call('memory', 'memory.list', input)).items.some(x => x.title === title));
  await call('memory', 'memory.forget', { ...input, key: saved.item.key, id: saved.item.id, reason: '验收' });
  assert.ok(!(await call('memory', 'memory.list', input)).items.some(x => x.title === title));
  if (/^tgstage[4567]/.test(profile)) {
    const audit = await call('guards', 'guards.auditList');
    assert.equal(audit.backend, 'storageDomain');
    assert.equal((await call('guards', 'guards.silenceSet', { durationMs: 3600000 })).active, true);
    assert.equal((await call('guards', 'guards.silenceSet', { clear: true })).active, false);
    const read = method => call('engineering', method, input);
    const review = await read('review.overview');
    assert.equal(relative(review.workspaceRoot, workspace), '');
    const { proposal } = await call('engineering', 'review.propose', { ...input, kind: 'experience',
      title: '流程 ' + randomUUID(), scope: 'project', body: '验收时核对预期输出。', reason: '隔离验收', source: 'fixture' });
    for (const action of ['approve', 'undo']) {
      await call('engineering', 'review.decide', { ...input, action, id: proposal.id, confirmed: true });
      const { items } = await call('memory', 'memory.list', input);
      assert.equal(items.some(x => x.title === proposal.title), action === 'approve');
    }
    const plan = await read('engineering.overview');
    assert.equal(relative(plan.workspaceRoot, workspace), '');
    if (resume) {
      const expected = JSON.parse(readFileSync(join(isolated, resume + '.checkpoint'), 'utf8'));
      const prior = plan.tasks.find(task => task.id === expected.taskId);
      assert.equal(plan.revision, expected.revision);
      assert.equal(prior?.receiptId, expected.receiptId);
      assert.equal(prior?.status, 'verified');
      console.log(JSON.stringify({ restored: true, from: resume, revision: plan.revision }));
    }
    const taskId = 'entry-' + run.slice(0, 8);
    const next = await call('engineering', 'engineering.save', { ...input, revision: plan.revision,
      title: '入口测试', tasks: [{ id: taskId, title: '核对工程入口', files: ['fixture.js'],
        dependsOn: [], command: 'node --test --test-isolation=none fixture.test.mjs', acceptance: '测试需要真实执行并且零失败' }] });
    assert.equal(next.revision, plan.revision + 1);
    assert.equal(next.tasks[0].canVerify, false);
    assert.equal((await read('engineering.overview')).revision, next.revision);
    if (exercise) {
      const observer = watch(isolated);
      try {
        await new Promise((done, fail) => {
          const timer = setTimeout(() => fail(Error('Cordis 测试工具未返回')), compare ? 45000 : 20000);
          observer.on('change', (event, path) => {
            if (path === run + '.result' && event === 'change') { clearTimeout(timer); done(); }
          });
          writeFileSync(join(isolated, run + '.request'), '', { flag: 'wx' });
        });
      } finally { observer.close(); }
      const raw = JSON.parse(readFileSync(join(isolated, run + '.result'), 'utf8'));
      console.log(JSON.stringify({ execution: raw }));
      assert.ok(raw.protocol);
      assert.equal(raw.decision, 'deny');
      assert.ok(raw.success && raw.foreground && raw.exit === 0 && raw.summary);
      const coordinate = args => call('engineering','engineering.coordinate', { ...input, ...args });
      let dispatch;
      if (withTeam) {
        assert.deepEqual(raw.team, { enabled: true, spawn: true, model: 'tg-test/offline' });
        if (pauseProbe) {
          const sample = await call('engineering', 'engineering.resources', { ...input, graph:true });
          assert.equal(sample.scopes, 1);
          assert.ok(sample.memory.rss > 0 && sample.memory.heapUsed > 0);
          assert.equal(sample.local.limited, false);
          assert.deepEqual(sample.local.edges, [['fixture.test.mjs','fixture.js']]);
          console.log(JSON.stringify({ resources: sample }));
        }
        const initial = await coordinate({});
        assert.equal(initial.hosts.length, 1);
        assert.equal(initial.routes.includes(raw.team.model), true);
        const opts = { lead: initial.lead, model: raw.team.model, confirmed: true, revision: next.revision };
        const check = await coordinate({ ...opts, epoch: initial.epoch, action: 'checkpoint', mode: 'adaptive', tokenBudget: 100000 });
        assert.equal(check.selection.items[0].selected, false);
        let batch;
        if (compare && process.argv.includes('--ui')) {
          const { verifyUI } = await import('./validate-ui.mjs');
          assert.ok(await verifyUI(link.href,lab,profile,false,taskId));
          batch = await coordinate({});
          assert.equal(batch.records[0].id,taskId);
        } else batch = await coordinate({ ...opts, epoch: check.epoch, taskId, action: 'dispatch', role: 'review' });
        if (pauseProbe) {
          const until = Date.now() + 12000;
          const marker = join(isolated, run + '.waiting');
          let assigned = false;
          while (!assigned && Date.now() < until) {
            batch = await coordinate({});
            if (existsSync(marker)) {
              const tasks = (await read('engineering.overview')).teams;
              assigned = tasks.some(t => t.id.endsWith('/' + batch.records[0].native) && t.status === 'in_progress');
            }
            if (!assigned) await new Promise(done => setTimeout(done, 80));
          }
          assert.ok(assigned);
          const current = batch.records[0];
          const paused = await coordinate({ ...opts, epoch: batch.epoch, taskId, child: current.child, action: 'pause' });
          assert.equal(paused.records[0].status, 'paused');
          const released = (await read('engineering.overview')).teams.find(t => t.id.endsWith('/' + current.native));
          assert.equal(released?.status, 'pending');
          batch = await coordinate({ ...opts, epoch: paused.epoch, taskId, action: 'resume', role:'review' });
          assert.notEqual(batch.records[0].child, current.child);
          assert.equal(batch.records[0].native, current.native);
          console.log(JSON.stringify({ paused: true, reassigned: true, sameTask: true }));
        }
        const limit = Date.now() + 15000;
        while (batch.records[0]?.status === 'running' && Date.now() < limit) {
          await new Promise(resolve => setTimeout(resolve, 75));
          batch = await coordinate({});
        }
        dispatch = batch.records[0];
        console.log(JSON.stringify({ child: dispatch?.status, native: !!dispatch?.native, tokenSample: dispatch?.tokens, reason: dispatch?.failure }));
        assert.equal(dispatch?.status, 'returned');
        assert.ok(dispatch.native && dispatch.role === 'review');
        assert.equal(dispatch.report, 'TG_OFFLINE_OK');
        assert.equal(dispatch.tokens, 30);
        if (compare) {
          for (const group of [raw.comparison.single, raw.comparison.team]) {
            assert.ok(group.success && group.elapsedMs >= 0);
            assert.deepEqual(group.tools,['read']);
            assert.equal(group.result,'TG_OFFLINE_OK');
            assert.equal(group.tokens,30);
            assert.equal(group.requests,2);
          }
          assert.equal(dispatch.tools,1);
          assert.equal(dispatch.requests,2);
          assert.match(dispatch.child, /^[a-f0-9-]{36}$/);
          const observation = JSON.parse(readFileSync(join(isolated, run + '.' + dispatch.child + '.read'), 'utf8'));
          assert.deepEqual(observation,{tools:['read'], requests:2, tokens:30, result:'TG_OFFLINE_OK', success:true});
          console.log(JSON.stringify({ enhanced:{ observation, elapsedMs:dispatch.at-dispatch.start, tokens:dispatch.tokens,
            tools:dispatch.tools, requests:dispatch.requests, success:observation.success } }));
        }
        assert.equal((await read('engineering.overview')).tasks[0].canVerify, false);
        writeFileSync(join(isolated, run + '.retest'), '', { flag: 'wx' });
        const until = Date.now() + 18000;
        const file = join(isolated, run + '.retested');
        while (!existsSync(file) && Date.now() < until) await new Promise(done => setTimeout(done, 100));
        assert.equal(JSON.parse(readFileSync(file, 'utf8')).passed, true);
        console.log(JSON.stringify({ readFixture: true, postDispatchTest: true }));
      }
      const captured = await read('engineering.overview');
      assert.ok(captured.tasks[0].canVerify);
      const verified = await call('engineering', 'engineering.verify', { ...input,
        revision: captured.revision, taskId, receiptId: captured.tasks[0].receiptId });
      assert.equal(verified.tasks[0].status, 'verified');
      if (withTeam) {
        const prior = await coordinate({});
        await coordinate({ action: 'close', taskId, child: dispatch.child, lead: prior.lead, revision: verified.revision, epoch:prior.epoch, confirmed: true });
        const finished = (await read('engineering.overview')).teams.some(t => t.status === 'completed' && t.id.endsWith('/' + dispatch.native));
        assert.ok(finished);
        console.log(JSON.stringify({ nativeComplete: finished, taskId, epoch: prior.epoch }));
      }
      const receiptId = verified.tasks[0].receiptId;
      const lesson = await call('engineering', 'review.propose', { ...input, kind: 'experience', taskId,
        title: '回执校验 ' + run, scope: 'project', body: '核对关联任务。', source: receiptId });
      assert.equal(lesson.proposal.source, taskId + ' · ' + receiptId);
      await call('engineering', 'review.decide', { ...input, action: 'reject', id: lesson.proposal.id, confirmed: true });
      writeFileSync(join(isolated, run + '.checkpoint'), JSON.stringify({ taskId, receiptId, revision: verified.revision }), { flag: 'wx' });
      console.log(JSON.stringify({ checkpoint: run, revision: verified.revision }));
    }
    const decisions = await call('guards', 'guards.auditList');
    if (exercise) assert.ok(decisions.entries.some(x => x.rule === 'safety_fence_secret' && x.action === 'deny'));
    const removed = await call('guards', 'guards.auditClear', { confirmed: true });
    assert.equal(removed.cleared, decisions.entries.length);
    assert.equal((await call('guards', 'guards.auditList')).entries.length, 0);
  }
  const cold = await call('usage', 'usage.overview', { range: '7d' });
  const expected = process.argv.find(arg => arg.startsWith('--tokens='))?.slice(9);
  if (expected) {
    const hot = await call('usage', 'usage.overview', { range: '7d' });
    const tokens = withTeam ? hot.models.filter(m => m.model === 'unknown' || /(?:^|\/)fixture$/.test(m.model)).reduce((n,m) => n + m.totalTokens, 0) : hot.summary.totalTokens;
    console.log(JSON.stringify({ cold: cold.meta, hot: hot.meta, tokens, allTokens: hot.summary.totalTokens }));
    if (withTeam) {
      assert.equal(hot.meta.fallbackSessions, 1010);
      assert.ok(hot.summary.totalTokens >= tokens + 30);
      assert.equal(hot.models.reduce((sum,m)=>sum+m.totalTokens,0),hot.summary.totalTokens);
    }
    assert.equal(tokens, Number(expected));
    assert.equal(hot.summary.totalTokens, cold.summary.totalTokens);
    assert.equal(hot.meta.cacheSource, 'sessionProjectionCache');
    assert.equal(hot.meta.cacheMisses, 0);
  }
  const search = await call('usage', 'usage.search', { query: expected ? 'tgbenchsample' : title });
  if (expected && process.argv.includes('--index')) assert.ok(search.items.some(x => x.sessionId.startsWith('session-tgbench-')));
  if (process.argv.includes('--index')) assert.equal(search.searched, true);
  assert.ok(search.searched || search.reason === 'session_query_disabled');
  const status = await call('probe', 'probe.status');
  assert.equal(status.storageBackend, settings.storageBackend);
  assert.equal(fingerprint(), signature, '运行期间副本已变化');
  console.log(JSON.stringify({ profile, signature, linkedReview, calls, status, search: search.reason || 'active' }));
} catch (error) {
  // 只输出初始化错误的分类及状态，避免输出带登录参数的 URL。
  console.error({ logBytes: log.length, errors: log.split('\n').filter(l => /error|warn|failed/i.test(l)).length });
  console.error('隔离实机验收未通过', error?.stack?.match(/validate-(?:host|ui)\.mjs:\d+:\d+/)?.[0] ?? 'host');
  process.exitCode = 1;
} finally {
  if (host.exitCode === null && host.signalCode === null) host.kill();
  await exit;
}
