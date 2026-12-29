import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { createMemoryRpcHandler } from '../src/dsh/rpc/memory-rpc.mjs';
import { installDefaultMemoryRuntime } from '../src/dsh/host/index.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-workspaces-')));
  const dir = id => join(root, id);
  const routes = new Map();
  const tools = new Map();
  const sections = new Map();
  const registry = new Map();
  for (const id of ['A', 'B', 'C']) {
    mkdirSync(dir(id));
    // DSH WorkspaceEntity 的私有 host 指向注册表服务，不能按 Session 的远程主机处理。
    registry.set(id, { id, title: '同名项目', path: dir(id), host: { table: () => registry } });
  }
  const live = ['A', 'B'].map(id => ({ id, header: { cwd: dir(id) } }));
  const ctx = {
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    systemPrompt: { section(def) { sections.set(def.name, def); return () => sections.delete(def.name); } },
    on: () => () => {},
    sessions: { list: () => live, get: id => live.find(s => s.id === id) },
    workingDirectory: { get: s => s.header.cwd, host: s => s.header.host, defaultDirectory: dir('B') },
    workspaceRegistry: { get: id => registry.get(id), list: () => [...registry.values()] },
  };
  const stop = installDefaultMemoryRuntime(ctx, { dshHome: dir('home'), memoryOnly: true });
  t.after(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
    assert.equal(routes.size, 0);
  });
  async function call(method, payload = {}) {
    const channel = method.startsWith('memory.') ? 'memory' : method.startsWith('devServers.') ? 'dev-servers' : 'engineering';
    const route = routes.get('/api/tiangong-dsh/' + channel);
    const res = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', headers: { host: 'localhost', origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method: 'tiangong-dsh/' + channel,
        rpcId: 'fixture', payload: { method, payload } }),
    }));
    assert.equal(res.status, 200);
    return (await res.json()).result;
  }
  return { dir, registry, live, call, tools, sections };
}

const note = { scope: 'project', memoryType: 'lesson', title: 'Rule', body: '主体' };

test('空目标草稿不能在关闭 A 后自动落入 B，全局与旧版省略参数语义独立', async t => {
  const { call, live, dir } = fixture(t);
  const { workspaceRoot } = (await call('memory.list')).value;
  assert.equal(workspaceRoot, '');
  live.shift();
  assert.equal((await call('memory.save', { ...note, workspaceRoot })).error?.code, 'tiangong/workspace-required');
  assert.equal((await call('memory.save', { ...note, workspaceId: null })).ok, false);
  assert.equal(existsSync(dir('B/.tiangong-dsh')), false);
  assert.equal((await call('memory.save', { ...note, scope: 'global', workspaceId: null })).ok, true);
  assert.equal((await call('memory.save', note)).ok, true);
  assert.equal((await call('memory.stats', { workspaceId: null })).value.projectCount, 0);
  assert.equal((await call('memory.stats', { workspaceId: 'B' })).value.projectCount, 1);
});

test('仅带 sessionId 的工具和首轮索引按会话解析，多项目与失效会话不能使用默认目录', async t => {
  const { call, dir, live, tools, sections } = fixture(t);
  const save = tools.get('memory_save');
  const list = tools.get('dev_server_list');
  const exec = { sessionId: 'A' };
  await assert.rejects(save.execute({ ...note, workspaceRoot: '' }, exec), { code: 'tiangong/workspace-required' });
  await assert.rejects(list.execute({ workspaceRoot: '' }, exec), { code: 'tiangong/workspace-required' });
  await save.execute(note, exec);
  assert.equal((await call('memory.stats', { workspaceId: 'A' })).value.projectCount, 1);
  assert.match(sections.get('tiangong:memory-index').text(exec), /Rule/);
  assert.equal(relative(dir('A'), (await list.execute({}, exec)).workspaceRoot), '');
  await assert.rejects(list.execute({}, {}), { code: 'tiangong/workspace-required' });
  live.shift();
  await assert.rejects(save.execute(note, exec), { code: 'tiangong/workspace-required' });
  await assert.rejects(list.execute({}, exec), { code: 'tiangong/workspace-required' });
  assert.equal(existsSync(dir('B/.tiangong-dsh')), false);
});

test('RPC 已解析 ID 后工作区被替换，实际写入前必须再次核对原目录', async t => {
  const { dir, registry } = fixture(t);
  const ctx = { workspaceRegistry: registry };
  const store = { ready() { registry.set('A', { id: 'A', path: dir('B') }); } };
  const memoryService = createMemoryService({ ctx, store, dshHome: dir('home') });
  const call = createMemoryRpcHandler({ ctx, memoryService });
  const result = await call('memory.save', { ...note, workspaceId: 'A' });
  assert.equal(result.error?.code, 'tiangong/workspace-required');
  assert.equal(existsSync(dir('A/.tiangong-dsh')), false);
  assert.equal(existsSync(dir('B/.tiangong-dsh')), false);
});

test('无会话 C 可选，跨项目同名同键的更新、置顶、停用和删除相互隔离', async t => {
  const { call, live, dir } = fixture(t);
  const save = workspaceId => call('memory.save', { ...note, workspaceId });
  const first = await save('C');
  assert.equal(first.ok, true);
  const { key } = first.value.item;
  assert.equal((await save('A')).value.item.key, key);
  live.shift();
  const c = { workspaceId: 'C', key };
  assert.equal((await call('memory.update', { ...c, patch: { body: '改后' } })).value.item.body, '改后');
  assert.equal((await call('memory.pin', { ...c, pinned: true })).value.item.pinned, true);
  assert.equal((await call('memory.setDisabled', { ...c, disabled: true })).value.item.disabled, true);
  assert.equal((await call('memory.forget', c)).ok, true);
  const a = (await call('memory.get', { workspaceId: 'A', key })).value.item;
  assert.equal(a.body, note.body);
  assert.ok(!a.pinned && !a.disabled);
  assert.equal(existsSync(dir('B/.tiangong-dsh')), false);
});

test('注册表失效、冲突路径、远程和失效会话均不得回落到其他项目', async t => {
  const { call, registry, live, dir } = fixture(t);
  assert.equal(relative(dir('A'), (await call('memory.list', { sessionId: 'A' })).value.workspaceRoot), '');
  live[0].header.host = { id: 'remote', cwd: dir('A') };
  for (const sessionId of ['A', 'gone']) assert.equal((await call('memory.list', { sessionId })).ok, false);
  live.shift();
  registry.delete('A');
  renameSync(dir('C'), dir('moved'));
  for (const p of [{ workspaceId: 'A' }, { workspaceId: 'C' }, { workspaceId: '' },
    { workspaceId: 'B', workspaceRoot: dir('A') }, { workspaceId: 'B', sessionId: 'A' }]) {
    for (const method of ['memory.save', 'devServers.list', 'review.overview', 'engineering.overview']) {
      assert.equal((await call(method, { ...note, ...p })).ok, false, method + ' ' + JSON.stringify(p));
    }
  }
  for (const workspaceRoot of ['', null]) {
    for (const method of ['devServers.list', 'review.overview', 'engineering.overview']) {
      assert.equal((await call(method, { workspaceRoot })).ok, false, method);
    }
  }
  for (const id of ['A', 'B', 'C']) assert.equal(existsSync(dir(id + '/.tiangong-dsh')), false);
});

test('开发服务、评审与看板按显式项目读取并写入，移除注册后拒绝重试', async t => {
  const { call, registry, dir } = fixture(t);
  const target = { workspaceId: 'C' };
  for (const method of ['devServers.list', 'review.overview', 'engineering.overview']) {
    const result = await call(method, target);
    assert.equal(relative(dir('C'), result.value?.workspaceRoot), '', method);
  }
  const { board } = (await call('engineering.overview',target)).value;
  const plan = { ...target, version:board.version, text:'- [ ] 示例' };
  assert.equal((await call('engineering.save', target)).error.code,'tiangong/unknown-method');
  const proposal = { ...target, kind: 'experience', ...note };
  const dev = { ...target, action: 'upsert', server: { id: 'app', command: 'node', args: ['app.js'] } };
  for (const [name, input] of [['engineering.boardWrite', plan], ['review.propose', proposal], ['devServers.configure', dev]]) {
    const r = await call(name, input);
    assert.equal(r.ok, true, name + ' ' + r.error?.message);
  }
  assert.equal(existsSync(dir('C/.tiangong-dsh/launch.json')), true);
  const { id } = (await call('review.overview', target)).value.proposals[0];
  for (const action of ['approve', 'undo']) {
    const result = await call('review.decide', { ...target, id, action, confirmed: true });
    assert.equal(result.ok, true, result.error?.message);
    assert.equal((await call('memory.stats', target)).value.projectCount, action === 'approve' ? 1 : 0);
  }
  assert.equal((await call('engineering.overview', { workspaceId: 'B' })).value.revision, 0);
  assert.equal((await call('review.overview', { workspaceId: 'B' })).value.proposals.length, 0);
  registry.delete('C');
  for (const [name, input] of [['engineering.boardWrite', plan], ['review.propose', proposal], ['devServers.configure', dev]]) {
    assert.equal((await call(name, input)).ok, false);
  }
  assert.equal(existsSync(dir('B/.tiangong-dsh')), false);
});
