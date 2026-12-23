import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createTiangongStoreController } from '../src/dsh/config/store.mjs';
import { installMemoryPromptSection } from '../src/dsh/memory/injection.mjs';
import { installMemoryReminders } from '../src/dsh/memory/reminders.mjs';
import { resolveMemoryMetaKey } from '../src/dsh/memory/paths.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { createSettingsRpcHandler } from '../src/dsh/rpc/memory-rpc.mjs';

async function fixture(t) {
  const base = fs.mkdtempSync(join(tmpdir(), 'tg-delivery-'));
  const dshHome = join(base, 'home');
  const workspaceRoot = join(base, 'one');
  const other = join(base, 'two');
  const legacy = join(base, 'legacy');
  const globalDir = join(legacy, 'memory', 'global');
  for (const dir of [dshHome, workspaceRoot, other, globalDir]) fs.mkdirSync(dir, { recursive: true });
  const store = createTiangongStoreController({}, { memoryOnly: true, dshHome });
  await store.ready();
  const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: workspaceRoot });
  const save = async (title, ws = workspaceRoot) => (await service.save({
    scope: 'project', workspaceRoot: ws, memoryType: 'lesson', title, body: 'Original content',
    triggers: { paths: ['src/' + title + '/**'] },
  })).item;
  const hooks = new Map();
  const ctx = {
    on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); },
    systemPrompt: { section({ text }) { hooks.set('text', text); return () => hooks.delete('text'); } },
  };
  const prompt = installMemoryPromptSection(ctx, { store, dshHome, defaultWorkspaceRoot: workspaceRoot });
  let hit;
  const stop = installMemoryReminders(ctx, {
    store, memoryService: {
      ...service, recordHits(...args) { hit = service.recordHits(...args); return hit; },
    },
  });
  let count = 0;
  const post = async (during = () => {}) => {
    const exec = { sessionId: 'post-' + (++count), cwd: workspaceRoot, arguments: { path: 'src/Guide/main.js' } };
    hit = undefined;
    const result = await hooks.get('tools/post-execute')(exec, { text: 'ok' }, async () => {
      await during(exec);
      return { kind: 'accept' };
    });
    await hit;
    return result.additionalContexts?.[0]?.content?.[0]?.text ?? '';
  };
  t.after(async () => {
    stop();
    prompt.dispose();
    await store.dispose();
    fs.rmSync(base, { force: true, recursive: true });
    assert.equal(hooks.size, 0);
  });
  return { workspaceRoot, other, legacy, globalDir, dshHome, service, store, save, post, prompt, render: hooks.get('text') };
}

// 仅统计本夹具中的真实文件操作。恢复 ESM 绑定，避免影响同进程的其他用例。
async function observeReads(paths, run) {
  const calls = [];
  const saved = new Map();
  try {
    for (const name of ['lstatSync', 'readdirSync', 'readFileSync']) {
      const original = fs[name];
      saved.set(name, original);
      fs[name] = function (path, ...args) {
        if (paths.includes(path)) calls.push({ name, path });
        return original(path, ...args);
      };
    }
    syncBuiltinESMExports();
    await run();
  } finally {
    for (const [name, original] of saved) fs[name] = original;
    syncBuiltinESMExports();
  }
  return calls;
}

test('关闭旧源的读取、更新、重置不检查目录，重新开启才读取真实状态', async t => {
  const { store, dshHome, workspaceRoot, legacy, globalDir } = await fixture(t);
  const rpc = createSettingsRpcHandler({ store, dshHome, defaultWorkspaceRoot: workspaceRoot });
  const memoryDir = dirname(globalDir);
  const calls = await observeReads([legacy, memoryDir, globalDir], async () => {
    const update = await rpc('settings.update', { memory: { legacyTiangongPath: legacy, mountLegacyTiangong: false } });
    const read = await rpc('settings.get', {});
    const reset = await rpc('settings.reset', {});
    for (const result of [update, read, reset]) {
      assert.equal(result.value.legacyStatus.checked, false);
      assert.equal(result.value.legacyStatus.blockedReason, 'not_checked');
      assert.equal(result.value.legacyStatus.readable, false);
      assert.equal(result.value.legacyStatus.exists, false);
      assert.equal(result.value.legacyStatus.globalCount, 0);
    }
    assert.equal(read.value.legacyStatus.legacyMemoryDir, memoryDir);
  });
  assert.deepEqual(calls, []);
  const enabled = await rpc('settings.update', { memory: { legacyTiangongPath: legacy, mountLegacyTiangong: true } });
  assert.equal(enabled.value.legacyStatus.checked, true);
  assert.equal(enabled.value.legacyStatus.readable, true);
  assert.equal(enabled.value.legacyStatus.globalExists, true);
});

test('冻结按 Session、工作区和创建时间隔离，切换同 ID 不会转交旧索引', async t => {
  const { workspaceRoot: cwd, other, save, render, prompt } = await fixture(t);
  await save('First');
  await save('Second', other);
  const a = { id: 's', header: { cwd, createdAt: 1 } };
  const b = { id: 's', header: { cwd: other, createdAt: 2 } };
  const first = render({ session: a });
  assert.match(first, /First/);
  await save('Added');
  assert.equal(render({ session: a }), first);
  assert.equal(prompt.getFrozenIndexForSession(b), undefined);
  const next = render({ session: b });
  assert.match(next, /Second/);
  assert.doesNotMatch(next, /First/);
  a.header.createdAt++;
  assert.match(render({ session: a }), /Added/);
  a.header.cwd = other;
  assert.equal(render({ session: a }), next);
  assert.equal(render({ session: a, host: { id: 'remote' } }), '');
  assert.match(render({ sessionId: 'old-shape', cwd }), /First/);
  assert.doesNotMatch(render({ sessionId: 'old-shape', cwd: other }), /First/);
});

test('关闭挂载后同一会话立即丢弃已冻结的外部索引', async t => {
  const { store, legacy, globalDir, save, render } = await fixture(t);
  const item = await save('Local');
  const original = fs.readFileSync(item.filePath, 'utf8');
  fs.writeFileSync(join(globalDir, 'external.md'), original.replaceAll('Local', 'External'));
  await store.updateSettings({ memory: { legacyTiangongPath: legacy, mountLegacyTiangong: true } });
  const session = { id: 'frozen' };
  assert.match(render({ session }), /External/);
  await store.updateSettings({ memory: { mountLegacyTiangong: false } });
  assert.doesNotMatch(render({ session }), /External/);
});

test('路径提醒加计数只枚举一次，复查与写队列只读命中项', async t => {
  const { save, post, store, workspaceRoot } = await fixture(t);
  const guide = await save('Guide');
  const unrelated = await save('Other');
  const paths = [dirname(guide.filePath), guide.filePath, unrelated.filePath];
  const reads = await observeReads(paths, async () => assert.match(await post(), /Original content/));
  const count = (name, path) => reads.filter(x => x.name === name && x.path === path).length;
  assert.equal(count('readdirSync', dirname(guide.filePath)), 1);
  assert.equal(count('readFileSync', unrelated.filePath), 1);
  assert.equal(count('readFileSync', guide.filePath), 3);
  assert.equal(store.getMemoryMeta(resolveMemoryMetaKey(guide.key, workspaceRoot)).hitCount, 1);
});

test('下游改写同尺寸同时间文件、改变工作区、修改触发器或删除文件时停止交付', async t => {
  const { post, save, other, store, workspaceRoot } = await fixture(t);
  const item = await save('Guide');
  const metaKey = resolveMemoryMetaKey(item.key, workspaceRoot);
  const raw = fs.readFileSync(item.filePath, 'utf8');
  const stamp = new Date(2026, 0, 1);
  fs.utimesSync(item.filePath, stamp, stamp);
  assert.equal(await post(() => {
    fs.writeFileSync(item.filePath, raw.replace('Original content', 'Modified content'));
    fs.utimesSync(item.filePath, stamp, stamp);
  }), '');
  assert.equal(await post(exec => { exec.cwd = other; }), '');
  assert.equal(await post(() => store.putMemoryMeta(metaKey, { triggers: { paths: ['other/**'] } })), '');
  await store.putMemoryMeta(metaKey, { triggers: { paths: ['src/Guide/**'] } });
  assert.equal(await post(() => fs.unlinkSync(item.filePath)), '');
  assert.equal(store.getMemoryMeta(metaKey).hitCount, 0);
});

test('计数重查外部内容、禁用状态和链接，不使用已过期的命中版本', async t => {
  const { save, service, store, workspaceRoot, other } = await fixture(t);
  const item = await save('Guide');
  const key = resolveMemoryMetaKey(item.key, workspaceRoot);
  const options = { workspaceRoot, expectedByKey: new Map([[item.key, item]]) };
  const raw = fs.readFileSync(item.filePath, 'utf8');
  fs.writeFileSync(item.filePath, raw.replace('Original content', 'Modified content'));
  assert.equal((await service.recordHits([item.key], options)).count, 0);
  fs.writeFileSync(item.filePath, raw);
  await store.putMemoryMeta(key, { disabled: true });
  assert.equal((await service.recordHits([item.key], options)).count, 0);
  await store.putMemoryMeta(key, { disabled: false });
  fs.linkSync(item.filePath, join(other, 'link.md'));
  assert.equal((await service.recordHits([item.key, 'project:MEMORY.md', 'project:../bad.md'], options)).count, 0);
  assert.deepEqual(await service.recheckForDelivery([item], { workspaceRoot }), []);
  assert.equal(store.getMemoryMeta(key).hitCount, 0);
});
