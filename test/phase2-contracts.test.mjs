import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchSessions } from '../src/dsh/usage/search.mjs';
import { measureTurnTime } from '../src/dsh/usage/pricing.mjs';
import { registerTiangongRpc } from '../src/dsh/rpc/carrier.mjs';
import { installMemoryPromptSection } from '../src/dsh/memory/injection.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';

test('宿主检索收到取消选项，禁用索引时明确不支持', async () => {
  const { signal } = new AbortController();
  const sessionQuery = {
    search() { assert.fail('不能优先使用旧接口'); },
    async searchSessions(query, opts) {
      assert.equal(opts.signal, signal);
      throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' });
    },
  };
  const result = await searchSessions({ sessionQuery }, { query: 'zero' }, { signal });
  assert.equal(result.supported, false);
  assert.equal(result.searched, false);
  assert.equal(result.reason, 'session_query_disabled');
  sessionQuery.searchSessions = async () => { throw Object.assign(new Error(), { code: 'SESSION_QUERY_ABORTED' }); };
  await assert.rejects(searchSessions({ sessionQuery }, { query: 'one' }), { name: 'AbortError' });
});

test('并发工具累计时长与经过时间分离', () => {
  const turn = { startedAt: 100, endedAt: 220, llmMs: 40, toolMs: 150 };
  assert.deepEqual(measureTurnTime(turn), { ms: 120, key: 'turnTail.duration' });
  assert.deepEqual(measureTurnTime({ ...turn, startedAt: 0 }), { ms: 190, key: 'turnTail.cumulative' });
});

test('管理接口无法通过旧配置关闭本机请求校验', async () => {
  let route;
  const ctx = { connection: { fetch: { register(r) { route = r; } } } };
  registerTiangongRpc(ctx, '/probe', () => assert.fail(), { loopbackOnly: false });
  for (const headers of [{ host: 'other.invalid' }, { host: 'localhost', origin: 'https://other.invalid' }]) {
    assert.equal((await route.fetch(new Request('http://localhost/', { method: 'POST', headers }))).status, 403);
  }
});

test('只读恢复期间拒绝 Markdown 写入', async () => {
  const service = createMemoryService({ store: { readOnly: true, async ready() {} } });
  await assert.rejects(service.save({ title: '只读', scope: 'global', memoryType: 'user', body: '内容' }),
    { code: 'tiangong/memory-readonly' });
});

test('存储未就绪或只读时不自动交付记忆', async () => {
  const store = { readOnly: true, getSettings() { assert.fail('不读取默认设置'); } };
  let render;
  const ctx = { systemPrompt: { section({ text }) { render = text; return () => {}; } } };
  const prompt = installMemoryPromptSection(ctx, { store });
  assert.equal(render({}), '');
  assert.deepEqual(await createMemoryService({ store }).listActiveForDelivery(), []);
  prompt.dispose();
});
