import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createUsageAggregator } from '../src/dsh/usage/aggregator.mjs';
import { createZeroBuckets } from '../src/dsh/usage/types.mjs';

const nowMs = new Date(2026, 11, 23, 12).getTime();
const baseHeader = { version: 4, createdAt: nowMs, cwd: '/native', isSeeded: false };

function row(amount) {
  return { ver: 2, seq: 7, val: { totals: { ...createZeroBuckets(), outputTokens: amount } } };
}

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-native-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(join(dir, 'disk.json'), JSON.stringify({
    version: 7, record: {
      identity: { formatVersion: 4, createdAt: nowMs, cwd: '/disk' },
      rows: { tokenUsage: row(999) },
    },
  }));
  return dir;
}

function harness(t, { listen = true, native = true } = {}) {
  const calls = { lists: 0, reads: [], l2: 0 };
  const records = new Map();
  const listeners = new Set();
  const changed = (key, operation = 'put', value = records.get(key)) => {
    for (const fn of listeners) fn({ domain: 'session_projcache', table: 'sessions', key, operation, value });
  };
  function put(id, amount, overrides = {}) {
    const header = { ...baseHeader, id, ...overrides };
    const identity = { ...header, formatVersion: header.version };
    records.set(id, { header, identity, rows: { tokenUsage: row(amount) } });
    changed(id);
  }
  function remove(id) {
    records.delete(id);
    changed(id, 'deleted');
  }
  const services = {
    sessionQuery: {
      async listSessions(signal) {
        signal.throwIfAborted();
        calls.lists++;
        return [...records.values()].map(({ header }) => ({ header }));
      },
    },
    sessionProjectionCache: {
      checkpointRowsForHeader(header) {
        calls.reads.push(header.id);
        const value = records.get(header.id);
        if (value && value.header.createdAt === header.createdAt) return value.rows;
      },
    },
  };
  let notifyService;
  const ctx = {
    get: (name) => native ? services[name] : undefined,
    on: listen ? (name, listener) => {
      if (name === 'internal/service') {
        notifyService = listener;
        return () => { notifyService = undefined; };
      }
      assert.equal(name, 'domain/changed');
      listeners.add(listener);
      return () => listeners.delete(listener);
    } : undefined,
  };
  const agg = createUsageAggregator({
    ctx, projcacheDir: directory(t),
    store: {
      listUsageSummaries() { calls.l2++; return new Map(); },
      async putUsageSummary() { calls.l2++; },
      async deleteUsageSummary() { calls.l2++; },
    },
  });
  t.after(() => agg.dispose());
  const view = (forceRefresh = false) => agg.getOverview({ range: 'all', forceRefresh }, { nowMs });
  const total = async (force) => (await view(force)).summary.totalTokens;
  return { agg, view, total, nativeMode: value => { native = value; }, replace: () => notifyService?.("sessionProjectionCache"), services, calls, records, listeners, put, remove, changed };
}

test('native cold / hot / one / refresh use 3 / 0 / 1 / 3 checkpoint reads and no L2 or file fallback', async (t) => {
  const { agg, total, calls, listeners, records, put, changed } = harness(t);
  put('a', 5);
  put('b', 9);
  put('c', 11);
  assert.equal(await total(), 25);
  assert.deepEqual(calls, { lists: 1, reads: ['a', 'b', 'c'], l2: 0 });
  assert.equal(listeners.size, 1);
  calls.reads.length = 0;
  for (const fn of listeners) {
    fn({ domain: 'other', table: 'sessions', key: 'a', operation: 'deleted' });
    fn({ domain: 'session_projcache', table: 'other', key: 'b', operation: 'deleted' });
  }
  assert.equal((await agg.getToday({ nowMs })).totalTokens, 25);
  assert.equal(await total(), 25);
  assert.deepEqual(calls, { lists: 1, reads: [], l2: 0 });
  put('b', 8);
  put('b', 7);
  changed('b', 'put', { rows: { tokenUsage: row(7000) } });
  assert.equal(await total(), 23);
  assert.deepEqual(calls, { lists: 1, reads: ['b'], l2: 0 });
  records.get('b').rows.tokenUsage = row(1);
  assert.equal(await total(true), 17);
  await agg.flushPersistence();
  assert.deepEqual(calls, { lists: 2, reads: ['b', 'a', 'b', 'c'], l2: 0 });
  agg.dispose();
  agg.dispose();
  assert.equal(listeners.size, 0);
});

test('metadata re-enumeration limits reads to new or recreated ids and handles delete plus put in one batch', async (t) => {
  const { agg, total, calls, put, remove, records } = harness(t);
  put('a', 5);
  put('b', 8);
  records.get('a').rows.title = { ver: 1, seq: 7, val: 'Old lifecycle' };
  assert.equal(await total(), 13);
  calls.reads.length = 0;
  remove('a');
  assert.equal(await total(), 8);
  assert.deepEqual(calls.reads, []);
  await assert.rejects(agg.getSessionDetail({ sessionId: 'a' }), { code: 'tiangong/usage-session-not-found' });
  put('a', 3, { createdAt: nowMs + 1 });
  assert.equal(await total(), 11);
  remove('a');
  put('a', 17, { createdAt: nowMs + 2 });
  assert.equal(await total(), 25);
  put('a', 19, { createdAt: nowMs + 3 });
  assert.equal(await total(), 27);
  assert.deepEqual(calls.reads, ['a', 'a', 'a']);
  assert.equal((await agg.getSessionDetail({ sessionId: 'a' })).title, '');
  records.delete('b');
  assert.equal(await total(true), 19);
});

test('invalidations during listing and an in-flight checkpoint survive concurrent callers', async (t) => {
  const { services, put, remove, total, calls } = harness(t);
  put('first', 20);
  put('gone', 50);
  const query = services.sessionQuery;
  const originalList = query.listSessions;
  query.listSessions = async (signal) => {
    const list = await originalList(signal);
    query.listSessions = originalList;
    put('new', 100);
    return list;
  };
  const cache = services.sessionProjectionCache;
  const originalRead = cache.checkpointRowsForHeader;
  cache.checkpointRowsForHeader = async (header) => {
    const old = originalRead(header);
    if (header.id === 'first') {
      cache.checkpointRowsForHeader = originalRead;
      await Promise.resolve();
      put('first', 2);
      remove('gone');
    }
    return old;
  };
  assert.deepEqual(await Promise.all([total(), total(), total()]), [102, 102, 102]);
  const checkCount = calls.reads.length;
  assert.equal(await total(), 102);
  assert.equal(calls.reads.length, checkCount);
});

test('native detail reads just one id, filters incompatible versions and never trusts missing rows from disk', async (t) => {
  const { agg, put, records, calls, total } = harness(t);
  put('one', 12);
  put('two', 21);
  put('future', 100, { version: 5 });
  put('invalid', 29);
  records.get('invalid').rows.tokenUsage.ver = 90;
  assert.equal((await agg.getSessionDetail({ sessionId: 'two' })).totalTokens, 21);
  assert.deepEqual(calls.reads, ['two']);
  await assert.rejects(agg.getSessionDetail({ sessionId: 'disk' }), { code: 'tiangong/usage-session-not-found' });
  assert.equal(await total(), 33);
  assert.ok(!calls.reads.includes('future'));
});

test('an overlapping aggregate cannot hide id reuse from an in-flight detail read', async (t) => {
  const { agg, put, remove, records, total, services } = harness(t);
  put('a', 9);
  records.get('a').rows.title = { seq: 7, ver: 1, val: 'Retired title' };
  assert.equal(await total(), 9);
  const cache = services.sessionProjectionCache;
  const originalRead = cache.checkpointRowsForHeader;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  cache.checkpointRowsForHeader = async (header) => {
    cache.checkpointRowsForHeader = originalRead;
    const previous = originalRead(header);
    started.resolve();
    await release.promise;
    return previous;
  };
  const detail = agg.getSessionDetail({ sessionId: 'a' });
  await started.promise;
  remove('a');
  put('a', 3, { createdAt: nowMs + 3 });
  assert.equal(await total(), 3);
  release.resolve();
  const updated = await detail;
  assert.equal(updated.totalTokens, 3);
  assert.equal(updated.title, '');
});

test('failed native reads are retried without accepting stale totals or leaking the underlying error', async (t) => {
  const { total, view, services, put } = harness(t);
  put('first', 3);
  put('second', 4);
  assert.equal(await total(), 7);
  const cache = services.sessionProjectionCache;
  const read = cache.checkpointRowsForHeader;
  cache.checkpointRowsForHeader = () => { throw new Error('private data'); };
  put('second', 5);
  const degraded = await view();
  assert.equal(degraded.summary.totalTokens, 3);
  assert.equal(degraded.meta.cacheErrors, 1);
  assert.doesNotMatch(JSON.stringify(degraded), /private data/);
  cache.checkpointRowsForHeader = read;
  assert.equal(await total(), 8);
  const query = services.sessionQuery;
  const list = query.listSessions;
  query.listSessions = async () => { throw new Error('private data'); };
  assert.equal((await view(true)).meta.cacheErrors, 1);
  query.listSessions = list;
  assert.equal(await total(), 8);
});

test('no event service revalidates each query and legacy files stay memory-only by default', async (t) => {
  const inert = harness(t, { listen: false });
  inert.put('a', 17);
  assert.equal(await inert.total(), 17);
  inert.put('a', 19);
  assert.equal(await inert.total(), 19);
  assert.equal(inert.calls.lists, 2);
  const legacy = harness(t, { native: false });
  assert.equal(await legacy.total(), 999);
  assert.equal(await legacy.total(true), 999);
  await legacy.agg.flushPersistence();
  assert.equal(legacy.calls.l2, 0);
  assert.equal(legacy.listeners.size, 0);
});

test('disposing cancels a pending list and releases its subscription without starting late reads', async (t) => {
  const { agg, total, listeners, calls, services } = harness(t);
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  services.sessionQuery.listSessions = (signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started();
  });
  const pending = total();
  await waiting;
  agg.dispose();
  assert.equal(await pending, 0);
  assert.equal(listeners.size, 0);
  assert.deepEqual(calls.reads, []);
  assert.equal(await total(), 0);
  assert.equal(listeners.size, 0);
});

test('服务替换后不跨代沿用旧通知缓存', async t => {
  const h = harness(t);
  h.put('a', 42);
  assert.equal(await h.total(), 42);
  h.services.sessionProjectionCache = { checkpointRowsForHeader: () => ({ tokenUsage: row(11) }) };
  h.replace();
  assert.equal(await h.total(), 11);
  assert.equal(h.calls.lists, 2);
});

test('更换服务期间在途的详情与强刷不返回旧检查点', async t => {
  for (const detail of [true, false]) {
    const h = harness(t);
    h.put('one', 42);
    await h.total();
    const start = Promise.withResolvers();
    const end = Promise.withResolvers();
    h.services.sessionProjectionCache.checkpointRowsForHeader = () => {
      start.resolve();
      return end.promise;
    };
    const pending = detail ? h.agg.getSessionDetail({ sessionId: 'one' }) : h.total(true);
    await start.promise;
    h.services.sessionProjectionCache = { checkpointRowsForHeader: () => ({ tokenUsage: row(11) }) };
    h.changed('one', 'deleted');
    h.replace();
    end.resolve({ tokenUsage: row(42) });
    assert.equal(detail ? (await pending).totalTokens : await pending, 11);
    assert.equal(await h.total(), 11);
  }
});

test('乱序删除和暂缺行从宿主恢复', async t => {
  const h = harness(t);
  h.put('one', 12);
  assert.equal(await h.total(), 12);
  h.changed('one', 'deleted');
  assert.equal(await h.total(), 12);
  const original = h.services.sessionProjectionCache.checkpointRowsForHeader;
  h.services.sessionProjectionCache.checkpointRowsForHeader = () => undefined;
  h.changed('one');
  assert.equal(await h.total(), 0);
  h.services.sessionProjectionCache.checkpointRowsForHeader = original;
  assert.equal(await h.total(), 12);
});

test('原生服务撤销后重新校验文件，不复用上一代文件指纹', async t => {
  const h = harness(t, { native: false });
  assert.equal(await h.total(), 999);
  h.nativeMode(true);
  h.put('disk', 11);
  assert.equal(await h.total(), 11);
  h.nativeMode(false);
  const result = await h.view();
  assert.equal(result.meta.cacheMisses, 1);
  assert.equal(result.summary.totalTokens, 999);
});

test('详情发现漏发更新后修正下一次热汇总', async t => {
  const h = harness(t);
  h.put('a', 42);
  assert.equal(await h.total(), 42);
  h.records.get('a').rows.tokenUsage = row(11);
  assert.equal((await h.agg.getSessionDetail({ sessionId: 'a' })).totalTokens, 11);
  assert.equal(await h.total(), 11);
});
