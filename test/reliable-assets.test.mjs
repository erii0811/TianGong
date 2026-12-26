import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeSkillText } from '../src/dsh/skills/merge.mjs';
import { createSkillService } from '../src/dsh/skills/service.mjs';
import { evolutionFor } from '../src/dsh/memory/evolution.mjs';
import { MEMORY_ERROR_CODES as ERR } from '../src/dsh/memory/types.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-skills-'));
  const dshHome = join(root, 'home');
  const workspaceRoot = join(root, 'project');
  mkdirSync(workspaceRoot);
  const registry = new Map();
  const events = new Set();
  const tools = new Set(['read', 'grep']);
  const skills = {
    register(item) {
      if (registry.has(item.name)) return () => {};
      registry.set(item.name, item);
      return () => { if (registry.get(item.name) === item) registry.delete(item.name); };
    },
    async get(name, options) {
      assert.equal(options.cwd, workspaceRoot);
      if (options.scope !== agent) return undefined;
      const actual = registry.get(name);
      return actual && (skills.inspect ? skills.inspect(actual) : actual);
    },
    async snapshot() { return { complete: true }; },
  };
  const agent = { id: 'agent', status: 'idle', session: { id: 'agent', header: { cwd: workspaceRoot } },
    ctx: { skills, tools: { get: tool => tools.has(tool) ? { name: tool } : undefined } } };
  agent.scope = { ctx: agent.ctx };
  const ctx = {
    agents: { list: () => [agent], get: id => id === agent.id ? agent : undefined },
    on(event, fn) {
      assert.equal(event, 'session/event');
      events.add(fn);
      return () => events.delete(fn);
    },
  };
  const services = [];
  function open() {
    const service = createSkillService({ ctx, dshHome, defaultWorkspaceRoot: workspaceRoot });
    services.push(service);
    const draft = async (body = 'first', extra = {}) =>
      (await service.draft({ workspaceRoot, name: 'demo', license: 'MIT', body, ...extra })).version;
    const decide = (id, action = 'publish', extra = {}) => service.decide({ workspaceRoot, id, action, confirmed: true, ...extra });
    return { service, draft, decide };
  }
  t.after(async () => {
    await Promise.all(services.map(service => service.dispose()));
    rmSync(root, { recursive: true, force: true });
  });
  return { ...open(), open, agent, tools, registry, events, skills, ctx, workspaceRoot, dshHome, root };
}

test('F17 多根仅经显式选择挂载，同编号重建不得继承原审批目标',async t=>{
  const h=fixture(t);
  const other={...h.agent,id:'other',session:{...h.agent.session,id:'other'}};
  let candidates=[h.agent,other];
  h.ctx.agents.list=()=>candidates;
  h.ctx.agents.get=id=>candidates.find(a=>a.id===id);
  const options={workspaceRoot:h.workspaceRoot};
  const overview=await h.service.overview(options);
  assert.equal(overview.nativeAvailable,false);
  assert.equal(overview.scopes.length,2);
  const v=await h.draft();
  await assert.rejects(h.decide(v.id));
  const scopeKey=overview.scopes[0].key;
  await h.decide(v.id,'publish',{scopeKey});
  const installed=await h.service.overview({...options,scopeKey});
  assert.equal(installed.versions[0].mountedIn,overview.scopes[0].label);
  await h.decide(v.id,'disable');
  candidates=[{...h.agent},other];
  await assert.rejects(h.decide(v.id,'publish',{scopeKey}));
  assert.equal(h.registry.size,0);
});

test('F17 基于共同祖先合并独立增删，重叠、删除改动、缺祖先和二进制转人工', () => {
  assert.deepEqual(mergeSkillText('a\nb\nc', 'A\nb\nc', 'a\nb\nC'), { body: 'A\nb\nC', conflicts: [] });
  assert.equal(mergeSkillText('a\nb\nc', 'a\nc', 'a\nb\nc\nd').body, 'a\nc\nd');
  for (const inputs of [['a', 'b', 'c'], [null, 'b', 'c'], ['a', null, 'c'], ['a', 'b', 'c\0']]) {
    assert.ok(mergeSkillText(...inputs).conflicts.length);
  }
});

test('本地编辑与来源更新必须先审草案，保留冲突三版，回滚再次验证目标身份', async t => {
  const { draft, decide, service, registry, events, workspaceRoot, open } = fixture(t);
  const first = await draft('a\nb\nc', { revision: 'v1' });
  assert.equal(registry.size, 0);
  await decide(first.id);
  const local = await draft('A\nb\nc', { mode: 'local' });
  await decide(local.id);
  const remote = await draft('a\nb\nC', { revision: 'v2' });
  assert.equal(remote.body, 'A\nb\nC');
  assert.equal(registry.get('tiangong-demo').content, local.body);
  await decide(remote.id);
  const current = (await service.overview()).versions[0];
  assert.equal(current.status, 'active');
  assert.equal(current.rollbackId, local.id);
  const conflict = await draft('Z\nb\nC');
  assert.deepEqual(conflict.preview, { base: 'a\nb\nC', local: 'A\nb\nC', remote: 'Z\nb\nC' });
  await assert.rejects(decide(conflict.id), { code: ERR.CONFLICT });
  assert.equal(registry.get('tiangong-demo').content, remote.body);
  await decide(remote.id, 'rollback');
  assert.equal(registry.get('tiangong-demo').content, local.body);
  assert.equal(registry.get('tiangong-demo').invocation.modelInvocable, false);
  assert.equal(events.size, 1);
  assert.deepEqual(readdirSync(workspaceRoot), []);
  await service.dispose();
  assert.equal(registry.size, 0);
  assert.equal(events.size, 0);
  assert.ok(!(await open().service.overview()).versions.some(row => row.status === 'active'));
});

test('F17 仅名称、同名空注册、遮蔽和不完整目录均不能成功发布', async t => {
  const { draft, decide, registry, events, skills, service } = fixture(t);
  const row = await draft();
  const other = { name: 'tiangong-demo', content: 'unrelated' };
  registry.set(other.name, other);
  await assert.rejects(decide(row.id), { code: ERR.CONFLICT });
  assert.equal(registry.get(other.name), other);
  registry.clear();
  const install = skills.register;
  skills.register = () => () => {};
  await assert.rejects(decide(row.id), { code: ERR.CONFLICT });
  skills.register = install;
  for (const inspect of [actual => ({ name: actual.name }), actual => ({ ...actual, content: 'shadow' })]) {
    skills.inspect = inspect;
    await assert.rejects(decide(row.id), { code: ERR.CONFLICT });
    assert.equal(registry.size, 0);
    assert.equal(events.size, 0);
  }
  skills.snapshot = async () => ({ complete: false });
  await assert.rejects(decide(row.id));
  assert.equal((await service.overview()).versions[0].status, 'draft');
});

test('B12 升级后回读失败清理本次注册并复核旧版，切换工作区立即注销', async t => {
  const { draft, decide, registry, skills, agent, events, service } = fixture(t);
  const first = await draft();
  await decide(first.id);
  const next = await draft('updated');
  skills.inspect = item => item.content === 'updated' ? undefined : item;
  await assert.rejects(decide(next.id));
  assert.equal(registry.get('tiangong-demo').metadata.version, first.id);
  assert.equal((await service.overview()).versions.find(v => v.id === first.id).status, 'active');
  for (const listener of events) listener(agent.session, { type: 'workspace-root/change' });
  assert.equal(registry.size, 0);
  assert.equal(events.size, 0);
});

test('权限须另批，回退不能恢复已撤销工具，脚本或同名异源不得覆盖', async t => {
  const { draft, decide, tools, registry, agent } = fixture(t);
  const first = await draft('inspect', { tools: ['read'] });
  await assert.rejects(decide(first.id), { code: ERR.VALIDATION });
  agent.status = 'running';
  await assert.rejects(decide(first.id, 'publish', { confirmPermissions: true }));
  agent.status = 'idle';
  await decide(first.id, 'publish', { confirmPermissions: true });
  const second = await draft('no tool', { tools: [] });
  await decide(second.id, 'publish', { confirmPermissions: true });
  tools.delete('read');
  await assert.rejects(decide(second.id, 'rollback', { confirmPermissions: true }), { code: ERR.CONFLICT });
  assert.equal(registry.get('tiangong-demo').metadata.version, second.id);
  for (const entry of [await draft('new', { tools: ['bash'] }), await draft('new', { source: 'elsewhere' }),
    await draft('#!/bin/sh\necho text')]) {
    await assert.rejects(decide(entry.id, 'publish', { confirmPermissions: true }));
  }
  await decide(second.id, 'disable');
  assert.equal(registry.size, 0);
});

test('F18 无许可仅元数据，凭据不落盘，外部目录和硬链接拒写，目录查询无副作用', async t => {
  const { service, draft, root, workspaceRoot, dshHome } = fixture(t);
  await service.overview();
  assert.equal(existsSync(dshHome), false);
  const unlicensed = await draft('do not persist', { license: '' });
  assert.equal(unlicensed.body, '');
  await assert.rejects(draft(['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-')), { code: ERR.SECRET_DETECTED });
  const dir = join(dshHome, 'tiangong', 'skills');
  const file = join(dir, readdirSync(dir)[0]);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /do not persist|9a8b7c6/);
  linkSync(file, join(root, 'linked'));
  await assert.rejects(draft(), { code: ERR.PATH_VIOLATION });
  const home = join(root, '.tiangong');
  const bad = createSkillService({ dshHome: home, defaultWorkspaceRoot: workspaceRoot });
  await assert.rejects(bad.draft({ workspaceRoot, name: 'demo', body: 'example', license: 'MIT' }), { code: ERR.PATH_VIOLATION });
  assert.equal(existsSync(home), false);
  await bad.dispose();
});

test('F18 重复挂载只按明确审批恢复，二十轮注销均无技能、监听或临时文件残留', async t => {
  const { draft, service, registry, events, dshHome, open } = fixture(t);
  const { id } = await draft();
  await service.dispose();
  for (let i = 0; i < 20; i++) {
    const next = open();
    assert.ok(!(await next.service.overview()).versions.some(v => v.status === 'active'));
    await next.decide(id);
    assert.equal(registry.size, 1);
    await next.service.dispose();
    assert.equal(registry.size, 0);
    assert.equal(events.size, 0);
  }
  assert.equal(readdirSync(join(dshHome, 'tiangong', 'skills')).length, 1);
});

test('反馈支持的草案不会自启用，批准前必须重查原证据', async t => {
  const { draft, decide, registry, workspaceRoot, dshHome } = fixture(t);
  const feedback = evolutionFor(dshHome, workspaceRoot);
  const fingerprint = 'test-case';
  await feedback.observe({ fingerprint, taskRef: 'task', sourceEventRef: 'event', outcome: 'failure' });
  await assert.rejects(draft('check result', { fingerprint }));
  await feedback.feedback({ fingerprint, action: 'correct' });
  const entry = await draft('check result', { fingerprint });
  assert.equal(registry.size, 0);
  await feedback.feedback({ fingerprint, action: 'dismiss' });
  await assert.rejects(decide(entry.id), { code: ERR.CONFLICT });
  assert.equal(registry.size, 0);
});
