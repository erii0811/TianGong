import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTiangongStore, createTiangongStoreController, TIANGONG_STORAGE_SPEC } from '../src/dsh/config/store.mjs';
import { createGuardAuditStore, GUARD_STORAGE_SPEC } from '../src/dsh/guards/audit-store.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { createDefaultSettings } from '../src/dsh/shared/constants.mjs';

function isolated(t, legacy, name = 'store.json') {
  const dshHome = mkdtempSync(join(tmpdir(), 'tg-store-'));
  t.after(() => rmSync(dshHome, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(join(dshHome, 'tiangong'));
  const file = join(dshHome, 'tiangong', name);
  if (legacy !== undefined) writeFileSync(file, typeof legacy === 'string' ? legacy : JSON.stringify(legacy));
  return { dshHome, file, receipt: file + '.migration-v1.json' };
}

function oldConfig() {
  return {
    version: 1,
    global: { memory: { enabled: false }, guards: { protocolInjectEnabled: false } },
    tables: {
      memoryMeta: {
        'global:1.md': { key: 'global:1.md', pinned: true, triggers: { keywords: ['one'] } },
        'global:2.md': { hitCount: 7 },
      },
      usageSummary: { abc: { sessionId: 'abc', totalTokens: 77 } },
    },
  };
}

// 只模拟故障与幂等重试，真实宿主格式另由隔离 DSH 探针验收。
function host(spec) {
  const tables = new Map(Object.keys(spec.tables).map((name) => [name, new Map()]));
  const state = {
    global: structuredClone(spec.global.initial), writes: [], closes: 0, fail: '',
    write(key) {
      if (key === this.fail) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      this.writes.push(key);
    },
    domain: {
      global: {
        get: () => state.global,
        async set(value) {
          state.write('global');
          state.global = structuredClone(value);
        },
      },
      table(name) {
        const rows = tables.get(name);
        assert.ok(rows);
        return {
          get: (key) => rows.get(key),
          keys: () => rows.keys(),
          entries: () => rows.entries(),
          get size() { return rows.size; },
          async put(key, row) {
            state.write(key);
            rows.set(key, structuredClone(row));
          },
          async delete(key) {
            state.write(key);
            return rows.delete(key);
          },
          async deleteMany(keys) {
            state.write('deleteMany');
            for (const key of keys) rows.delete(key);
          },
        };
      },
      async close() { state.closes++; },
    },
    storageDomain: {
      async open(actual) {
        assert.equal(actual.version, 1);
        assert.equal(actual.name, spec.name);
        for (const name of [actual.name, ...Object.keys(actual.tables)]) assert.match(name, /^[a-z][a-z0-9_]*$/);
        return state.domain;
      },
    },
  };
  return state;
}

test('v1 JSON remains readable for rollback, imports authoritative data once, never resurrects deletes', async (t) => {
  const options = isolated(t, oldConfig());
  const original = readFileSync(options.file);
  const staleWriter = await openTiangongStore(null, options);
  const native = host(TIANGONG_STORAGE_SPEC);
  const store = await openTiangongStore(native, options);
  assert.equal(store.backend, 'storageDomain');
  assert.equal(staleWriter.readOnly, true);
  const memory = createMemoryService({ store: staleWriter, dshHome: options.dshHome });
  await assert.rejects(memory.save({ scope: 'global', memoryType: 'user', title: '过期句柄', body: '拒绝' }),
    { code: 'tiangong/memory-readonly' });
  assert.equal(existsSync(join(options.dshHome, 'tiangong', 'memory')), false);
  await assert.rejects(staleWriter.resetSettings(), { code: 'tiangong/store-read-only' });
  await staleWriter.close();
  assert.equal(store.getSettings().memory.enabled, false);
  assert.equal(store.getSettings().guards.protocolInjectEnabled, false);
  assert.equal(store.getMemoryMeta('global:1.md').pinned, true);
  assert.deepEqual(store.getMemoryMeta('global:1.md').triggers.keywords, ['one']);
  assert.equal(store.getMemoryMeta('global:2.md').hitCount, 7);
  assert.equal(store.getUsageSummary('abc'), null);
  assert.deepEqual(native.writes, ['global:1.md', 'global:2.md', 'global']);
  assert.equal(JSON.parse(readFileSync(options.receipt, 'utf8')).status, 'complete');
  await store.deleteMemoryMeta('global:1.md');
  await store.resetSettings();
  await store.close();

  const writes = native.writes.length;
  const next = await openTiangongStore(native, options);
  assert.equal(next.getMemoryMeta('global:1.md'), null);
  assert.equal(next.getSettings().memory.enabled, true);
  assert.equal(native.writes.length, writes);
  await next.close();
  assert.deepEqual(readFileSync(options.file), original);
  const rollback = await openTiangongStore(null, options);
  assert.equal(rollback.getMemoryMeta('global:1.md').pinned, true);
  assert.equal(rollback.getUsageSummary('abc').totalTokens, 77);
  await assert.rejects(rollback.resetSettings(), { code: 'tiangong/store-read-only' });
  await rollback.close();

  const changed = oldConfig();
  changed.tables.memoryMeta['global:2.md'].hitCount++;
  writeFileSync(options.file, JSON.stringify(changed));
  const conflict = await openTiangongStore(native, options);
  assert.equal(conflict.readOnly, true);
  await assert.rejects(conflict.putMemoryMeta('global:2.md', { pinned: true }));
  assert.equal(native.writes.length, writes);
  assert.deepEqual(JSON.parse(readFileSync(options.file)), changed);
  await conflict.close();
});

test('partial import after ENOSPC resumes at missing rows and never modifies legacy bytes', async (t) => {
  const options = isolated(t, oldConfig());
  const original = readFileSync(options.file);
  const native = host(TIANGONG_STORAGE_SPEC);
  native.fail = 'global:2.md';
  const first = await openTiangongStore(native, options);
  assert.equal(first.readOnly, true);
  assert.equal(native.closes, 1);
  assert.equal(JSON.parse(readFileSync(options.receipt)).status, 'pending');
  await assert.rejects(first.updateSettings({ ui: { showTurnTail: false } }));
  await first.close();
  native.fail = '';
  const second = await openTiangongStore(native, options);
  assert.equal(second.backend, 'storageDomain');
  assert.equal(second.getMemoryMeta('global:2.md').hitCount, 7);
  assert.deepEqual(native.writes, ['global:1.md', 'global:2.md', 'global']);
  assert.deepEqual(readFileSync(options.file), original);
  assert.equal(JSON.parse(readFileSync(options.receipt)).status, 'complete');
  await second.close();
});

test('conflicting native and legacy values stop before any writes, including preceding valid rows', async (t) => {
  const options = isolated(t, oldConfig());
  const native = host(TIANGONG_STORAGE_SPEC);
  const table = native.domain.table('memory_meta');
  await table.put('global:2.md', { key: 'global:2.md', hitCount: 500 });
  const store = await openTiangongStore(native, options);
  assert.equal(store.readOnly, true);
  await assert.rejects(store.resetSettings());
  assert.equal(table.get('global:2.md').hitCount, 500);
  assert.deepEqual(native.writes, ['global:2.md']);
  assert.equal(existsSync(options.receipt), false);
  await store.close();
});

test('invalid v1 JSON and conflicting aliases block writes without exposing raw input', async (t) => {
  for (const bytes of [
    '', '{corrupt', '{"version":1,"version":1,"global":{},"tables":{}}',
    '{"version":2,"global":{},"tables":{}}',
    '{"version":1,"global":{"memory":"broken"},"tables":{}}',
    '{"version":1,"global":{},"tables":{"memoryMeta":{"x":null}}}',
    '{"version":1,"global":{},"tables":{"memoryMeta":{"a":{"pinned":true}},"memory_meta":{"a":{"pinned":false}}}}',
    '{"version":1,"global":{},"tables":{"unknown":{}}}',
    '{"version":1,"global":{},"tables":{"memoryMeta":{"x":{"key":"y"}}}}',
  ]) {
    const opts = isolated(t, bytes);
    const native = host(TIANGONG_STORAGE_SPEC);
    const store = await openTiangongStore(native, opts);
    assert.equal(store.readOnly, true);
    await assert.rejects(store.updateSettings({}), { code: 'tiangong/store-read-only' });
    assert.deepEqual(native.writes, []);
    assert.equal(readFileSync(opts.file, 'utf8'), bytes);
    await store.close();
  }
});

test('fallback failures do not leak failed changes into later writes, settings snapshots invalidate on commit', async (t) => {
  const opts = isolated(t);
  const store = createTiangongStoreController(null, opts);
  await store.ready();
  const initial = store.getSettingsSnapshot();
  assert.equal(initial, store.getSettingsSnapshot());
  assert.throws(() => { initial.usage.priceTable['deepseek-chat'].outputPer1M = 999; });
  store.getSettings().memory.enabled = false;
  assert.equal(store.getSettingsSnapshot().memory.enabled, true);
  const events = [];
  store.onSettingsChange((settings) => events.push(settings));
  await store.putMemoryMeta('x', { pinned: true });
  const lock = opts.file + '.lock';
  mkdirSync(lock);
  await assert.rejects(store.updateSettings({ memory: { enabled: false } }));
  await assert.rejects(store.putMemoryMeta('x', { pinned: false }));
  await assert.rejects(store.deleteMemoryMeta('x'));
  await assert.rejects(store.putUsageSummary('s', {}));
  assert.equal(store.getSettingsSnapshot(), initial);
  assert.equal(events.length, 0);
  assert.equal(store.getMemoryMeta('x').pinned, true);
  assert.equal(store.getUsageSummary('s'), null);
  rmSync(lock, { recursive: true });
  await store.updateSettings({ ui: { showTurnTail: false } });
  assert.notEqual(store.getSettingsSnapshot(), initial);
  assert.equal(events.length, 1);
  await store.dispose();
  const persisted = JSON.parse(readFileSync(opts.file));
  assert.equal(persisted.tables.memoryMeta.x.pinned, true);
  assert.deepEqual(persisted.tables.usageSummary, {});
  assert.equal(persisted.global.memory.enabled, true);
  assert.equal(persisted.global.ui.showTurnTail, false);
});

test('concurrent JSON writers detect externally replaced data and keep the last committed state', async (t) => {
  const opts = isolated(t);
  const a = await openTiangongStore(null, opts);
  const b = await openTiangongStore(null, opts);
  await a.updateSettings({ ui: { showTurnTail: false } });
  await assert.rejects(b.updateSettings({ memory: { enabled: false } }), { code: 'tiangong/store-changed' });
  assert.deepEqual(b.getSettings(), createDefaultSettings());
  assert.deepEqual(a.getSettings(), JSON.parse(readFileSync(opts.file)).global);
  await a.close();
  await b.close();
});

test('legacy guard arrays migrate after redaction, and failed clear/silence requests preserve committed state', async (t) => {
  const event = { id: 'a', ts: 1, hook: 'pre-execute', rule: 'safety_fence_fs', action: 'deny', target: 'C:/Users/realalice/example' };
  const opts = isolated(t, {
    version: 1, global: { silentUntilMs: 6000 }, tables: { auditEntries: [event] },
  }, 'guards-audit.json');
  const native = host(GUARD_STORAGE_SPEC);
  const store = createGuardAuditStore(native, { ...opts, now: () => 1000 });
  await store.ready();
  assert.equal(store.backend, 'storageDomain');
  assert.equal(store.getSilenceStatus().remainingMs, 5000);
  assert.doesNotMatch(native.domain.table('audit_entries').get('a').target, /alice/);
  native.fail = 'global';
  await assert.rejects(store.setSilence({ clear: true }), { code: 'ENOSPC' });
  assert.equal(store.getSilenceStatus().remainingMs, 5000);
  native.fail = 'deleteMany';
  await assert.rejects(store.clear(), { code: 'ENOSPC' });
  assert.equal(store.list().total, 1);
  native.fail = 'b';
  assert.equal((await store.record({ ...event, id: 'b' })).persisted, false);
  assert.equal(store.list().entries.find((item) => item.id === 'b').persisted, false);
  assert.equal(store.list().entries.find((item) => item.id === 'a').persisted, true);
  native.fail = '';
  await store.setSilence({ clear: true });
  assert.equal(native.domain.table('audit_entries').get('b'), undefined);
  await store.clear();
  await store.dispose();
  const next = createGuardAuditStore(native, { ...opts, now: () => 1000 });
  await next.ready();
  assert.equal(next.getSilenceStatus().active, false);
  assert.equal(next.list().total, 0);
  await next.dispose();
});

test('同毫秒更新已有审计 id 后内存和磁盘淘汰同一条记录', async (t) => {
  const native = host(GUARD_STORAGE_SPEC);
  const store = createGuardAuditStore(native, isolated(t));
  await store.ready();
  const write = id => store.record({ id, ts: 42, hook: 'pre-execute', rule: 'safety_fence_fs', action: 'deny' });
  for (let i = 0; i < 200; i++) await write('s' + i);
  await write('s0');
  await write('s200');
  const table = native.domain.table('audit_entries');
  assert.equal(table.get('s1'), undefined);
  assert.ok(table.get('s0'));
  await store.dispose();
});
