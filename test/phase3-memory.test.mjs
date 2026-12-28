import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTiangongStoreController } from '../src/dsh/config/store.mjs';
import { buildSessionMemoryIndexText } from '../src/dsh/memory/injection.mjs';
import { resolveMemoryMetaKey } from '../src/dsh/memory/paths.mjs';
import { installMemoryReminders } from '../src/dsh/memory/reminders.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { STORAGE_TABLES } from '../src/dsh/shared/constants.mjs';

async function fixture(t, ctx = null) {
  const root = mkdtempSync(join(tmpdir(), 'tg-p3-memory-'));
  const dshHome = join(root, 'home');
  const workspaceRoot = join(root, 'project-a');
  const other = join(root, 'project-b');
  for (const dir of [dshHome, workspaceRoot, other]) mkdirSync(dir);
  const store = createTiangongStoreController(ctx, { dshHome, memoryOnly: true });
  await store.ready();
  const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: workspaceRoot });
  const hooks = new Map();
  const counts = { clones: 0, lists: 0, loads: 0, hits: [] };
  const readSettings = store.getSettings;
  const listMeta = store.listMemoryMeta;
  store.getSettings = () => { counts.clones++; return readSettings(); };
  store.listMemoryMeta = () => { counts.lists++; return listMeta(); };
  const dispose = installMemoryReminders({
    on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); },
  }, {
    store,
    memoryService: {
      ...service,
      listActiveForDelivery(options) {
        counts.loads++;
        return service.listActiveForDelivery(options);
      },
      async recordHits(keys) { counts.hits.push(...keys); },
    },
  });
  t.after(async () => {
    dispose();
    await store.dispose();
    rmSync(root, { recursive: true, force: true });
    assert.equal(hooks.size, 0);
    assert.equal(counts.clones, 0);
    assert.equal(counts.lists, 0);
  });

  const pre = async (text, cwd = workspaceRoot, sessionId = 's') => {
    const result = await hooks.get('agent/pre-step')({ sessionId, cwd }, () => ({
      kind: 'continue',
      messages: [{ source: { kind: 'user' }, content: text }],
    }));
    return result.messages[1]?.content[0]?.text ?? '';
  };
  const post = async ({ error = false, path = '', sessionId = 's', next, raw } = {}) => {
    const result = await hooks.get('tools/post-execute')(
      { sessionId, cwd: workspaceRoot, arguments: { path } },
      raw ?? (error ? { isError: true, text: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module' } : { text: 'ok' }),
      next ?? (() => ({ ok: true })),
    );
    return result.additionalContexts?.[0]?.content[0]?.text ?? '';
  };
  const index = () => buildSessionMemoryIndexText({ store, dshHome, workspaceRoot });
  const save = async (title, triggers, scope = 'project') => (await service.save({
    title, triggers, scope, body: 'Original rule', memoryType: 'lesson',
  })).item;
  return { store, service, workspaceRoot, other, counts, pre, post, index, save };
}

test('346 次空提醒不请求正文，未配置触发器的记忆仍进入首轮索引', async (t) => {
  const { pre, post, index, counts, save, service } = await fixture(t);
  for (let i = 0; i < 173; i++) {
    assert.equal(await pre('release'), '');
    assert.equal(await post({ path: 'src/a.js', error: true }), '');
  }
  const item = await save('Index only');
  assert.equal(await pre('release'), '');
  assert.equal(await post({ path: 'src/a.js', error: true }), '');
  assert.equal(counts.loads, 0);
  assert.match(index(), /Index only/);
  assert.equal((await service.listActiveForDelivery())[0].key, item.key);
});

test('按触发器筛选正文时避免推测冲突编号，完整列表仍有稳定编号',async t=>{
  const {workspaceRoot,save,post,service}=await fixture(t);
  await save('Other rule',{keywords:['publish']});
  const expected=await save('Path rule',{paths:['src/**']});
  const partial=await service.listActiveForDelivery({workspaceRoot,reminderFields:['paths']});
  assert.deepEqual(partial.map(entry=>entry.key),[expected.key]);
  assert.equal(partial[0].id,null);
  const message=await post({path:'src/a.js'});
  assert.match(message,/Path rule/);
  assert.doesNotMatch(message,/#(null|undefined|\d+)|Other rule/);
  const full=await service.listActiveForDelivery({workspaceRoot});
  assert.equal(full.length,2);
  assert.equal(full.find(entry=>entry.key===expected.key).id,expected.id);
});

test('按作用域和类别预筛，启停、删除和已提交触发器变更即时生效', async (t) => {
  const { pre, post, store, workspaceRoot, other, counts, save, index } = await fixture(t);
  const item = await save('Project rule', { keywords: ['release'] });
  const key = resolveMemoryMetaKey(item.key, workspaceRoot);
  const copy = store.getMemoryMeta(key);
  copy.triggers.keywords.length = 0;
  assert.equal(await pre('release', other), '');
  assert.equal(await post({ path: 'src/a.js', error: true }), '');
  assert.equal(counts.loads, 0);
  assert.match(await pre('release'), /Project rule/);
  assert.equal(await pre('release'), '');
  await store.putMemoryMeta(key, { triggers: { keywords: ['publish'] } });
  assert.match(await pre('publish'), /Project rule/);
  await store.putMemoryMeta(key, { disabled: true });
  assert.equal(await pre('publish', workspaceRoot, 'new'), '');
  assert.equal(counts.loads, 3);
  assert.doesNotMatch(index(), /Project rule/);
  await store.putMemoryMeta(key, { disabled: false });
  assert.match(await pre('publish', workspaceRoot, 'new'), /Project rule/);
  await store.deleteMemoryMeta(key);
  assert.equal(await pre('publish', workspaceRoot, 'another'), '');
  assert.equal(counts.loads, 4);
  assert.deepEqual(counts.hits, [item.key, item.key, item.key]);
});

test('错误和路径可同时命中，全局触发器跨工作区可见，关闭提醒后不记命中', async (t) => {
  const { store, pre, post, other, counts, save } = await fixture(t);
  const err = await save('Error rule', { errorCategories: ['module_not_found'] });
  const path = await save('Path rule', { paths: ['src/**'], keywords: ['release'] }, 'global');
  const text = await post({ path: 'src/a.js', error: true });
  assert.match(text, /Error rule/);
  assert.match(text, /Path rule/);
  assert.equal(await post({ path: 'src/a.js', error: true }), '');
  assert.match(await pre('release', other, 'global'), /Path rule/);
  assert.equal(await post({
    path: 'src/a.js',
    sessionId: 'switch',
    next: async () => {
      await store.updateSettings({ memory: { remindersEnabled: false } });
      return { ok: true };
    },
  }), '');
  assert.equal(await pre('release', other, 'disabled'), '');
  assert.deepEqual(counts.hits, [err.key, path.key, path.key]);
  await store.updateSettings({ memory: { remindersEnabled: true } });
  assert.match(await post({ path: 'src/a.js', sessionId: 'switch' }), /Path rule/);
});

test('外部改写即使保留长度和时间也更新提醒，始终脱敏并复核故障保护', async (t) => {
  const { store, save, pre, index, workspaceRoot } = await fixture(t);
  const item = await save('Editable', { keywords: ['check'] });
  const original = readFileSync(item.filePath, 'utf8');
  const stamp = new Date('2026-01-01T00:00:00Z');
  utimesSync(item.filePath, stamp, stamp);
  assert.match(await pre('check'), /Original rule/);
  writeFileSync(item.filePath, original.replace('Original rule', 'Modified rule'));
  utimesSync(item.filePath, stamp, stamp);
  assert.match(await pre('check'), /Modified rule/);
  const credential = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
  writeFileSync(item.filePath, original.replace('Original rule', 'Retain ' + credential));
  const notice = await pre('check');
  assert.match(notice, /Retain/);
  assert.ok(!notice.includes(credential));
  assert.ok(!index().includes(credential));

  store.hasMemoryTriggers = () => { throw new Error('failed prefilter'); };
  assert.match(await pre('check', workspaceRoot, 'fallback'), /Editable/);
  store.getMemoryMeta = () => { throw new Error('metadata unavailable'); };
  assert.equal(await pre('check', workspaceRoot, 'failed'), '');
  assert.equal(index(), '');
});

test('读取配置失败时不使用默认启用状态，恢复正常后重新读取', async (t) => {
  const { store, save, pre, index, counts } = await fixture(t);
  await save('Settings rule', { keywords: ['check'] });
  const snapshot = store.getSettingsSnapshot;
  store.getSettingsSnapshot = () => { throw new Error('configuration unavailable'); };
  assert.equal(await pre('check'), '');
  assert.equal(index(), '');
  assert.equal(counts.loads, 0);
  store.getSettingsSnapshot = snapshot;
  assert.match(await pre('check'), /Settings rule/);
});

test('共享原生域中其他持有者直接替换同行，预筛立即可见且不依赖表大小', async (t) => {
  const rows = new Map();
  const ctx = {
    storageDomain: {
      async open(spec) {
        return {
          global: { get: () => spec.global.initial },
          table(name) {
            assert.ok(Object.hasOwn(spec.tables, name));
            if (name !== STORAGE_TABLES.memoryMeta) return {};
            return {
              get: (key) => rows.get(key),
              entries: () => rows.entries(),
              put: async (key, row) => { rows.set(key, row); },
            };
          },
        };
      },
    },
  };
  const { save, pre, counts, store } = await fixture(t, ctx);
  assert.equal(store.backend, 'storageDomain');
  const item = await save('Shared', {}, 'global');
  assert.equal(await pre('release'), '');
  const original = rows.get(item.key);
  rows.set(item.key, { ...original, triggers: { keywords: ['release'] } });
  assert.match(await pre('release'), /Shared/);
  rows.set(item.key, original);
  assert.equal(await pre('release'), '');
  assert.equal(counts.loads, 1);
});

test('等待下游时禁用单条命中项，禁止交付并停止计数', async t => {
  const { service, save, post, counts } = await fixture(t);
  const item = await save('撤销测试', { paths: ['src/**'] });
  assert.equal(await post({ path: 'src/a.js', next: async () => {
    await service.setDisabled({ key: item.key, disabled: true });
    return { ok: true };
  } }), '');
  assert.deepEqual(counts.hits, []);
  assert.equal((await service.recordHits([item.key])).count, 0);
});

test('R10 拒绝、取消和被替换的回显不送达路径记忆，也不消耗去重', async t => {
  const {save,post,counts} = await fixture(t);
  await save('Path rule',{paths:['src/**']});
  const path='src/demo.mjs';
  for (const params of [
    {raw:{isError:true,error:{info:{name:'ApprovalError',code:'rejected'},message:'denied'}}},
    {raw:{cancelled:true}}, {raw:{value:{aborted:true}}}, {raw:{value:{sandbox:{denied:true}}}},
    {next:()=>({kind:'block'})}, {next:()=>({kind:'accept',content:[]})},
  ]) assert.equal(await post({path,...params}),'');
  assert.equal(counts.hits.length,0);
  assert.match(await post({path}),/Original rule/);
  assert.equal(counts.hits.length,1);
});
