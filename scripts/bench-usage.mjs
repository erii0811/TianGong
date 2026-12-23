/**
 * 可重放的投影摘要负载。内存夹具替代物理盘，真实调用聚合器、版本判断、序列化及刷新。
 * 写入字节按同一紧凑 JSON 表的完整替换计算，不含宿主原本就写的投影，不代表物理磁盘吞吐。
 */
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

const files = new Map();
const dir = join(tmpdir(), 'tiangong-bench-virtual');
let stats;
const listeners = new Set();
const count = () => ({ lists: 0, checks: 0, reads: 0, writes: 0, bytes: 0 });
const originals = { readdir: fs.readdir, stat: fs.stat, readFile: fs.readFile };
fs.readdir = async (path, ...args) => {
  if (path !== dir) return originals.readdir(path, ...args);
  stats.lists++;
  return [...files.keys()].map(id => ({ name: id + '.json', isFile: () => true }));
};
fs.stat = async (path, ...args) => {
  if (typeof path !== 'string' || !path.startsWith(dir)) return originals.stat(path, ...args);
  stats.checks++;
  const data = files.get(basename(path, '.json'));
  return { mtimeMs: data.mtimeMs, size: data.text.length, isFile: () => true };
};
fs.readFile = async (path, ...args) => {
  if (typeof path !== 'string' || !path.startsWith(dir)) return originals.readFile(path, ...args);
  stats.reads++;
  return files.get(basename(path, '.json')).text;
};
syncBuiltinESMExports();
const { createUsageAggregator } = await import('../src/dsh/usage/aggregator.mjs');
const fixture = (id, increment = 0) => {
  const header = { id, createdAt: 1730000000000, cwd: 'fixture', version: 4, isSeeded: false };
  const identity = { formatVersion: 4, createdAt: header.createdAt, cwd: header.cwd, inheritedEventCount: 0, isSeeded: false };
  const seq = 77 + increment;
  const rows = {
    sessionStats: { ver: 1, seq, val: { turns: 2, steps: 8, llmMs: 4534, toolMs: 201 } },
    tokenUsage: { ver: 2, seq, val: { uncachedInputTokens: 400 + increment, outputTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 0 } },
  };
  const record = { identity, rows };
  files.set(id, { header, mtimeMs: header.createdAt + increment, text: JSON.stringify({ version: 7, record }), record });
  for (const callback of listeners) callback({ domain: 'session_projcache', table: 'sessions', key: id, operation: 'put', value: record });
};

async function run(size, native) {
  files.clear();
  for (let i = 0; i < size; i++) fixture('s' + i);
  let tableBytes = 2;
  const lengths = new Map();
  const store = {
    async ready() {},
    listUsageSummaries: () => new Map(),
    async putUsageSummary(id, value) {
      const bytes = Buffer.byteLength(JSON.stringify(id) + ':' + JSON.stringify(value));
      tableBytes += bytes - (lengths.get(id) ?? (lengths.size ? -1 : 0));
      lengths.set(id, bytes);
      stats.writes++;
      stats.bytes += tableBytes;
    },
  };
  const ctx = {
    sessionQuery: { async listSessions() {
      stats.lists++;
      return [...files.values()].map(({ header }) => ({ header }));
    } },
    sessionProjectionCache: { async checkpointRowsForHeader(header) {
      stats.checks++;
      stats.reads++;
      return files.get(header.id)?.record.rows;
    } },
    on(name, fn) {
      if (name === 'domain/changed') listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const agg = createUsageAggregator({ store, ctx: native ? ctx : undefined, projcacheDir: dir });
  for (const mode of ['cold', 'hot', 'one', 'refresh']) {
    stats = count();
    const start = performance.now();
    const cpu = process.cpuUsage();
    if (mode === 'one' && size) fixture('s0', 1);
    const result = await agg.getOverview({ range: 'all', forceRefresh: mode === 'refresh' });
    await agg.flushPersistence();
    const elapsed = performance.now() - start;
    const used = process.cpuUsage(cpu);
    const expected = size * 1600 + Number(size > 0 && ['one', 'refresh'].includes(mode));
    assert.equal(result.summary.totalTokens, expected);
    console.log(JSON.stringify({
      size, native, mode, ...stats, ms: +elapsed.toFixed(2),
      cpuMs: (used.user + used.system) / 1000, tokens: expected,
    }));
  }
  agg.dispose();
  assert.equal(listeners.size, 0);
}
try {
  for (const n of [0, 10, 100, 1000, 10000]) {
    await run(n, true);
    if (n === 1000) await run(n, false);
  }
} finally {
  Object.assign(fs, originals);
  syncBuiltinESMExports();
}
