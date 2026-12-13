/** W1R6-03 报错首发。实时时间另用冷进程矩阵核对，这里固定测文件访问和提交边界。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { getStateKey, getStatePath } from '../src/core/state.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  clearMemoryIndexHookCache, evaluateMemoryDeliveryPreInvocation, getMemoryIndexPathForHook, readMemoryIndexForHook
} from '../src/modules/quota-guard/memory-delivery.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'tg-r7-latency-'));
  t.after(() => {
    clearMemoryIndexHookCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const ws = join(root, 'workspace');
  const appDataDir = join(root, 'app');
  const cid = 'cold';
  const key = cid + '::memoryDelivery';
  const transcriptPath = join(appDataDir, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  const state = getStatePath(dataDir, key);
  for (const dir of [ws, dirname(transcriptPath), dirname(state)]) fs.mkdirSync(dir, { recursive: true });
  const ctx = { dataDir, appDataDir, settings: loadSettings({ dataDir }), now: Date.now() };
  const hash = workspaceHash(ws);
  const index = getMemoryIndexPathForHook(hash, ctx);
  fs.mkdirSync(dirname(index), { recursive: true });
  const filePath = join(root, 'lesson.md');
  fs.writeFileSync(filePath, '---\nname: 语法检查\n---\n请检查括号。\n**为什么：**解析失败\n**适用条件：**运行脚本');
  const entries = [{ id: 1, tier: 'T2', title: '语法检查', filePath, errorCategories: ['pwsh_parser_error'] }];
  fs.writeFileSync(index, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, workspaceHash: hash, entries }));
  fs.writeFileSync(transcriptPath, [
    { type: 'USER_INPUT', content: '看下项目' },
    { type: 'PLANNER_RESPONSE', content: '' },
    { type: 'GENERIC', content: "Command exited with code 1.\n\nCommand output:\nParserError: Missing closing ')' in expression." }
  ].map(e => JSON.stringify(e)).join('\n'));
  const before = JSON.stringify({ keys: { [key]: { ts: ctx.now, root: cid, startAt: ctx.now, startIds: ['1'], reminded: [] } } });
  fs.writeFileSync(state, before);
  const payload = { conversationId: cid, rootConversationId: cid, workspacePaths: [ws], invocationNum: 1, transcriptPath };
  const run = (nowPerf = () => 0) => evaluateMemoryDeliveryPreInvocation(payload, ctx, { nowPerf });
  return { root, dataDir, index, hash, key, state, transcriptPath, before, payload, ctx, run };
}

function watchFiles(t, observe) {
  for (const name of ['existsSync', 'lstatSync', 'statSync', 'readFileSync', 'openSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (path, ...args) => {
      observe(name, path);
      return original(path, ...args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test('报错首发索引和直接转录各查一次文件信息，状态原字节仍在锁外锁内各读一次', t => {
  const f = fixture(t);
  const calls = [];
  watchFiles(t, (name, path) => calls.push({ name, path }));
  const result = f.run();
  assert.match(JSON.stringify(result), /请检查括号。/);
  const metadata = path => calls.filter(c => c.path === path && ['existsSync', 'lstatSync', 'statSync'].includes(c.name));
  assert.deepEqual([metadata(f.index).length, metadata(f.transcriptPath).length], [1, 1]);
  assert.equal(calls.filter(c => c.path === f.state && c.name === 'readFileSync').length, 2);
  assert.deepEqual(getStateKey(f.key, f.ctx).reminded, ['1']);
  assert.deepEqual(f.run(), {});
});

test('锁内复核超时不记送达，下一次仍有相同证据时只送一次', t => {
  const f = fixture(t);
  let elapsed = 0;
  watchFiles(t, (name, path) => {
    if (path === f.state && name === 'readFileSync' && fs.existsSync(f.state + '.lock')) elapsed = 8.001;
  });
  assert.deepEqual(f.run(() => elapsed), {});
  assert.equal(elapsed, 8.001);
  assert.equal(fs.readFileSync(f.state, 'utf8'), f.before);
  assert.equal(fs.existsSync(f.state + '.lock'), false);
  assert.equal(fs.existsSync(getPendingSignalsPath(f.dataDir)), false);
  assert.match(JSON.stringify(f.run()), /#1 \[lesson\]/);
  assert.deepEqual(f.run(), {});
});

test('排他创建后锁记录短写，不进入临界区，也不留下空锁', t => {
  const f = fixture(t);
  let count = 0;
  t.mock.method(fs, 'writeSync', () => { count++; return 0; });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(f.run(), {});
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(count, 1);
  assert.equal(fs.readFileSync(f.state, 'utf8'), f.before);
  assert.equal(fs.existsSync(f.state + '.lock'), false);
  assert.equal(fs.existsSync(getPendingSignalsPath(f.dataDir)), false);
});

test('直接转录不存在时仍读会话默认转录，已存在的空转录不能回退到旧证据', t => {
  const f = fixture(t);
  f.payload.transcriptPath = join(f.root, 'direct.jsonl');
  fs.writeFileSync(f.payload.transcriptPath, '');
  assert.deepEqual(f.run(), {});
  fs.unlinkSync(f.payload.transcriptPath);
  assert.match(JSON.stringify(f.run()), /#1 \[lesson\]/);
});

test('索引命中缓存后新增硬链接、准备提交时状态新增硬链接均放弃送达', t => {
  const f = fixture(t);
  assert.equal(readMemoryIndexForHook(f.hash, f.ctx).entries.length, 1);
  const alias = join(f.root, 'other');
  fs.linkSync(f.index, alias);
  assert.deepEqual(f.run(), {});
  fs.unlinkSync(alias);
  f.ctx.prepareSystemMessage = text => {
    fs.linkSync(f.state, alias);
    return { systemMessage: { systemMessage: text } };
  };
  assert.deepEqual(f.run(), {});
  assert.equal(fs.readFileSync(alias, 'utf8'), f.before);
  assert.equal(fs.readFileSync(f.state, 'utf8'), f.before);
});
