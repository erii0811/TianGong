/** 真实文件系统与原子落盘计量。每次新建临时树，统计传给文件写入接口的字节，非硬件写放大。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const home = fs.mkdtempSync(join(tmpdir(), 'tg-disk-'));
const dir = join(home, 'storages/session_projcache/sessions');
fs.mkdirSync(dir, { recursive: true });
const size = 1000;
function seed(i, delta) {
  const identity = { formatVersion: 4, createdAt: 1730000000000, cwd: 'fixture', isSeeded: false, inheritedEventCount: 0 };
  const val = { uncachedInputTokens: 400 + delta, outputTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 0 };
  const rows = { tokenUsage: { ver: 2, seq: 77 + delta, val } };
  const path = join(dir, 's' + i + '.json');
  fs.writeFileSync(path, JSON.stringify({ version: 7, record: { identity, rows } }));
  fs.utimesSync(path, 1730000000 + delta, 1730000000 + delta);
}

const write = fs.writeFileSync;
const stat = fs.promises.stat;
const read = fs.promises.readFile;
let counts;
let enabled = false;
let store, agg;
try {
  for (let i = 0; i < size; i++) seed(i, 0);
  fs.writeFileSync = (...args) => {
    const result = write(...args);
    if (enabled) {
      counts.bytes += Buffer.byteLength(args[1]);
      counts.writes++;
    }
    return result;
  };
  fs.promises.stat = (...args) => {
    if (enabled) counts.checks++;
    return stat(...args);
  };
  fs.promises.readFile = (...args) => {
    if (enabled) counts.reads++;
    return read(...args);
  };
  syncBuiltinESMExports();
  const { createTiangongStoreController } = await import('../src/dsh/config/store.mjs');
  const { createUsageAggregator } = await import('../src/dsh/usage/aggregator.mjs');
  store = createTiangongStoreController(null, { dshHome: home, forceJsonFallback: true });
  await store.ready();
  assert.equal(store.backend, 'json-file');
  agg = createUsageAggregator({ dshHome: home, store });
  for (const mode of ['cold', 'hot', 'one', 'refresh', 'settings']) {
    if (mode === 'one') seed(0, 1);
    counts = { bytes: 0, writes: 0, checks: 0, reads: 0 };
    enabled = true;
    const started = performance.now();
    const cpu = process.cpuUsage();
    if (mode === 'settings') {
      await store.updateSettings({ ui: { showTurnTail: false } });
    } else {
      const overview = await agg.getOverview({ range: 'all', forceRefresh: mode === 'refresh' });
      assert.equal(overview.summary.totalTokens, size * 1600 + Number(mode === 'one' || mode === 'refresh'));
      await agg.flushPersistence();
    }
    enabled = false;
    const elapsed = performance.now() - started;
    const usage = process.cpuUsage(cpu);
    const saved = join(home, 'tiangong', 'store.json');
    const data = fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, 'utf8')) : null;
    const rows = Object.keys(data?.tables?.usageSummary ?? {}).length;
    if (mode === 'settings') assert.equal(data.global.ui.showTurnTail, false);
    assert.ok(rows === 0 || rows === size);
    console.log(JSON.stringify({
      mode, size, ...counts, rows, ms: +elapsed.toFixed(2), cpuMs: (usage.user + usage.system) / 1000,
      peakRSSKiB: process.resourceUsage().maxRSS,
    }));
  }
} finally {
  agg?.dispose();
  await store?.dispose();
  fs.writeFileSync = write;
  fs.promises.stat = stat;
  fs.promises.readFile = read;
  syncBuiltinESMExports();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
