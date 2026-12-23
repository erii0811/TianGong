/** 全新合成数据。只写入专用验证目录，拒绝覆盖任何已有记录。 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { zstdCompressSync, constants } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const home = realpathSync(process.env.DSH_HOME);
assert.equal(home, join(dirname(root), 'validation', '.dsh'));
assert.equal(realpathSync(process.env.USERPROFILE), dirname(home));
assert.equal(root, join(dirname(root), 'plugin'));
const count = Number(process.argv[2]);
assert.ok([10, 100, 1000].includes(count));
const rowsDir = join(home, 'storages/session_projcache/sessions');
const logsDir = join(home, 'sessions/_no-cwd');
for (const dir of [logsDir, rowsDir]) {
  mkdirSync(dir, { recursive: true });
  assert.equal(realpathSync(dir), dir);
}
for (let i = 0; i < count; i++) {
  const id = 'session-tgbench-' + count + '-' + i;
  const dir = join(logsDir, id);
  mkdirSync(dir);
  const createdAt = Date.now() - 3600000 + i;
  const header = { type: 'session', version: 4, id, createdAt, isSeeded: false, delegationDepth: 0 };
  const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 };
  const message = {
    role: 'assistant', id: 'msg-' + id, source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    content: [{ type: 'text', text: 'tgbenchsample' }],
  };
  const events = [
    ['turn/start', { turn: 1 }], ['step/start', { turn: 1, step: 1 }],
    ['assistant/message', { turn: 1, step: 1, message, usage }],
    ['step/end', { turn: 1, step: 1 }], ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
  ].map(([type, data], seq) => ({ type, data, seq, time: createdAt + seq + 1,
    ...(type === 'assistant/message' ? { surfaceOp: 'append' } : {}) }));
  const log = [header, ...events].map(e => zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n'),
    { params: { [constants.ZSTD_c_checksumFlag]: 1 } }));
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(log), { flag: 'wx' });
  const identity = { formatVersion: 4, createdAt, isSeeded: false, inheritedEventCount: 0 };
  const totals = { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const rows = { tokenUsage: { ver: 2, seq: 4, val: { totals, last: totals } } };
  writeFileSync(join(rowsDir, id + '.json'), JSON.stringify({ version: 7, record: { identity, rows } }), { flag: 'wx' });
}
