import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { activation, hookWorkspaces, clientWorkspaces } from '../src/core/activation.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';
import { createDragonBridgeDeps } from '../src/modules/cat-ride-dragon/bridge.mjs';
import { fixture, success, text } from './helpers/m2-worktree.mjs';
import { rollbackRun } from '../packages/cat-ride-dragon/src/index.mjs';

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'dr-switch-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = join(base, 'config');
  const dataDir = join(base, 'data');
  const workspace = join(base, 'ws');
  for (const dir of [workspace, configDir, dataDir]) mkdirSync(dir);
  const config = join(configDir, 'config.json');
  const set = enabled => writeFileSync(config, JSON.stringify({ plugins: { tiangong: { enabled } } }));
  return { config, configDir, dataDir, workspace, set, roots: [workspace] };
}
function install(configDir, folder = 'tiangong') {
  const dir = join(configDir, 'plugins', folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'tiangong' }));
}

test('主备状态独立于另一客户端，遵守安装目录开关、旧格式不确定态和用户选择', t => {
  const f = setup(t);
  assert.equal(activation(f).reason, 'tiangong_absent');
  install(f.configDir);
  assert.equal(activation({ env: { PLUGIN_ROOT: join(f.configDir, 'plugins/dragon-rider') } }).reason, 'tiangong_enabled');
  assert.equal(activation({ env: { AGY_CONFIG_DIR: join(f.workspace, 'missing') } }).reason, 'unknown');
  f.set(false);
  assert.equal(activation(f).reason, 'tiangong_disabled');
  assert.equal(activation({ ...f, settings: { enabled: false } }).reason, 'user_disabled');
  const opts = { ...f, settings: { enabled: true } };
  for (const bad of ['{', '{"plugins":[]}', '{"plugins":{"tiangong":{"enabled":"false"}}}',
    '{"plugins":{},"plugins":{}}','{"disabledPlugins":["tiangong"]}']) {
    writeFileSync(f.config, bad);
    assert.equal(activation(opts).reason, 'unknown');
  }
  writeFileSync(f.config, '{"plugins":{"dragon-rider":{"enabled":false},"tiangong":{"enabled":false}}}');
  assert.equal(activation(f).reason, 'host_disabled');
  writeFileSync(join(f.dataDir, 'settings.json'), '{');
  assert.equal(loadSettings(f).enabled, false);
  assert.throws(() => saveSettings({ geminiModel: 'gemini-helium-high' }, f));
});

test('嵌套工作区、重命名清单、并发根、缺省路径及子会话不能覆盖父会话的待命范围', t => {
  const f = setup(t);
  const a = join(f.workspace, 'a'), b = join(f.workspace, 'b');
  mkdirSync(a); mkdirSync(b);
  install(join(a, '.agents'), 'tg-copy/.antigravity-plugin');
  const payload = { conversationId: 'a', workspacePaths: [pathToFileURL(join(a, 'child')).href, b] };
  const check = p => activation({ ...f, roots: hookWorkspaces(p, f.dataDir) }).active;
  assert.equal(check(payload), false);
  assert.equal(check({ conversationId: 'b', workspaceRoot: b }), true);
  assert.equal(check({ conversationId: 'child', rootConversationId: 'a', workspaceRoot: b }), false);
  assert.equal(check({ conversationId: 'a' }), false);
  assert.equal(activation({ ...f, roots: clientWorkspaces(f.dataDir) }).active, false);
});

test('天工接管期间不调用任何业务钩子，开关切回后按原设置恢复', t => {
  const f = setup(t);
  install(f.configDir);
  let runs = 0;
  const handlers = Object.fromEntries(['PreToolUse', 'PostToolUse', 'PreInvocation', 'Stop'].map(key =>
    [key, () => { runs++; return { decision: 'deny' }; }]));
  const call = event => dispatchHookEvent(event, { workspaceRoot: f.workspace }, { ...f, modules: [{ handlers }] });
  f.set(true);
  const original = text(f.config);
  for (const event of Object.keys(handlers)) assert.deepEqual(call(event), event === 'PreToolUse' ? { decision: 'allow' } : {});
  assert.equal(text(f.config), original);
  assert.equal(runs, 0);
  f.set(false);
  assert.equal(call('PreToolUse').decision, 'deny');
  saveSettings({ enabled: false }, f);
  f.set(true); f.set(false);
  assert.equal(call('PreToolUse').decision, 'allow');
  assert.equal(runs, 1);
  assert.equal(loadSettings(f).enabled, false);
});

test('侧栏在让位时只卸载一次，HTTP 和 CDP 一致停用，排空完成才允许挂回', async t => {
  const f = setup(t);
  install(f.configDir);
  let release, rpc;
  const calls = [];
  const sidecar = await startSidecar({ ...f, workspaceRoots: f.roots, registerSignals: false, watchSettings: false,
    activationPollMs: 60_000, bridgeFactory: options => {
      rpc = options.onRpc;
      return { start: () => calls.push('start'), getStatus: () => ({}), stop: () => {
        calls.push('stop');
        if (calls.length === 2) return new Promise(resolve => { release = resolve; });
      } };
    } });
  t.after(sidecar.shutdown);
  assert.deepEqual(calls, []);
  f.set(false); await sidecar.reconcile();
  f.set(true);
  const pending = sidecar.reconcile();
  assert.throws(() => rpc('panel.trustWorkspace', { workspace: f.workspace }), { code: 'PASSIVE' });
  const res = await fetch('http://127.0.0.1:' + sidecar.port + '/rpc', {
    method: 'POST', headers: { Authorization: 'Bearer ' + sidecar.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'panel.trustWorkspace', params: { workspace: f.workspace } }),
  });
  assert.equal(res.status, 409);
  f.set(false); await sidecar.reconcile();
  assert.deepEqual(calls, ['start', 'stop']);
  release(); await pending; await sidecar.reconcile();
  assert.deepEqual(calls, ['start', 'stop', 'start']);
  saveSettings({ enabled: false }, f);
  await sidecar.reconcile();
  assert.deepEqual(calls, ['start', 'stop', 'start', 'stop']);
});

test('在途 Codex 保留隔离候选与回执，新派工及应用暂停，允许原任务显式回滚', async t => {
  const f = fixture(t, { gate: 'drain' });
  const { dataDir, workspace } = f;
  const local = join(workspace, '.agents');
  const bridge = createDragonBridgeDeps({ dataDir });
  f.deps.resolveEffectivePolicy = async request => ({
    globalEnabled: (await bridge.resolveEffectivePolicy(request)).globalEnabled, catRideDragon: f.policy,
  });
  let calls = 0;
  f.deps.adapter.exec = async () => {
    calls++;
    install(local);
    writeFileSync(f.isolatedFile, 'review me\n');
    return success();
  };
  const result = await f.dispatch();
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(text(f.sourceFile), 'base\n');
  assert.equal(text(f.isolatedFile), 'review me\n');
  assert.equal((await f.dispatch({ runId: 'run-next' })).exitCode, 4);
  assert.equal(calls, 1);
  for (const command of ['apply', 'resume', 'review', 'roles', 'dispatch', 'handoff', 'approve']) {
    let body = '';
    assert.equal(await runCatDragonCli([command, '--workspace', workspace, '--json'], { dataDir, stdout: s => { body += s; } }), 4);
    assert.equal(JSON.parse(body).reason, 'tiangong_enabled');
  }
  const closed = await rollbackRun(f.run, f.deps);
  assert.ok(closed.ok, JSON.stringify(closed));
  f.clean();
});
