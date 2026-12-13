import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { insertFrictionSignals, listMemoryEvents, recordMemoryEvents, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { runMemoryAttribution } from '../src/core/memory-attribution.mjs';
import { getMemories } from '../src/core/memory-service.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const at = n => Date.parse('2026-06-08T12:00:00Z') + n * 1000;
const user = (n, content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', ts: at(n), content });
const response = (n, content, tool_calls = []) => ({ type: 'PLANNER_RESPONSE', ts: at(n), content, tool_calls });
const result = (n, content, fields) => ({ type: 'GENERIC', ts: at(n), content, ...fields });
const read = (ids, id) => ({ name: 'memory_get', args: { ids }, id });
const title = id => '#' + id + ' [lesson] 合成条目';
const failure = n => [
  response(n, '', [{ name: 'run_command', args: { CommandLine: 'node -e "1"' } }]),
  result(n + 1, 'Command exited with code 1\nSyntaxError: invalid input')
];
const done = response(10, '处理完成');

function setup(t) {
  const home = mkdtempSync(join(process.env.TIANGONG_HOME, 'delivery-'));
  const dir = name => mkdirSync(join(home, name), { recursive: true });
  const workspaceRoot = dir('repo');
  const hash = workspaceHash(workspaceRoot);
  const ctx = { now: at(3600), workspaceRoot, workspaceRoots: new Map([[hash, workspaceRoot]]),
    dataDir: dir('plugin'), appDataDir: dir('ag') };
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, last_modified_time TEXT, agent_name TEXT)');
  const summary = (cid, parent = '', last = 20, name = '') =>
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?,?,?,?)')
      .run(cid, parent, pathToFileURL(workspaceRoot).href, 'project', 'CASCADE_RUN_STATUS_IDLE', new Date(at(last)).toISOString(), name);
  const transcript = (cid, rows, mtime = 20) => {
    const logs = join(ctx.appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const path = join(logs, 'transcript.jsonl');
    writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    utimesSync(path, new Date(at(mtime)), new Date(at(mtime)));
  };
  let next = 0;
  const memory = () => {
    const entry = upsertProjectMemory({ scope: 'project_private', workspaceHash: hash, memoryType: 'lesson',
      title: '合成条目' + ++next, guidance: '请核实环境后再操作', commands: ['node -e'], tier: 'T2' }, { ...ctx, now: at(0) });
    assert.ok(entry.id);
    return entry.id;
  };
  const dispatch = (ts, ids) => {
    const res = insertFrictionSignals([{
      uid: 'd-' + ++next, signalType: 'memory_delivery', conversationId: '', workspaceHash: hash, ts: at(ts),
      payload: { channel: 'dispatch_brief', workerName: 'dev-a', ids, parentConversationId: 'parent', isSubsession: true }
    }], ctx);
    assert.equal(res.inserted, 1);
  };
  const deliver = (n, ids) => assert.deepEqual(getMemories({ ids }, { ...ctx, now: at(n) }).items.map(it => it.id), ids);
  const collect = opts => collectFrictionSignalsOnce({ ...ctx, ...opts }).deliveryBackfill;
  const owners = id => listMemoryEvents(id, ctx).filter(e => e.eventType === 'delivered').reverse().map(e => e.conversationId);
  const decisions = async id => {
    assert.equal((await runMemoryAttribution(ctx)).ok, true);
    return listMemoryEvents(id, ctx).filter(e => e.detail.source === 'attribution').map(e => [e.conversationId, e.eventType]).sort();
  };
  return { ctx, summary, transcript, memory, dispatch, deliver, collect, owners, decisions };
}

test('全文调用被拒绝，不能认领稍后其他会话的送达，也不能判为用到或守住', async t => {
  const f = setup(t), id = f.memory();
  f.summary('stale');
  f.transcript('stale', [user(1, '进行操作'), response(2, '', [read([id])]), result(3, 'Tool call denied', { is_error: true }), done]);
  f.deliver(5, [id]);
  assert.equal(f.collect().memoryGet, 0);
  assert.deepEqual(f.owners(id), ['']);
  assert.deepEqual(await f.decisions(id), []);
});

test('同编号两个会话只有一次成功，拒绝回执不能抢占成功会话的实际送达', async t => {
  const f = setup(t), id = f.memory();
  f.summary('denied');
  f.summary('ok');
  f.transcript('denied', [user(1, '读取'), response(5, '', [read([id])]), result(6, 'Tool call denied', { is_error: true }), done], 8);
  f.transcript('ok', [user(1, '读取'), response(2, '', [read([id])]), result(4, title(id)), ...failure(7), done], 9);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['ok']);
  assert.deepEqual(await f.decisions(id), [['ok', 'failed'], ['ok', 'used']]);
});

test('采集切在全文调用与送达之间，跨轮成功回执补记一次，后续失败归到实际取到全文的子会话', async t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('late', 'parent');
  const before = [user(1, '查阅'), response(2, '', [read([id])])];
  f.transcript('late', before);
  assert.equal(f.collect({ now: at(3) }).memoryGet, 0);
  f.deliver(4, [id]);
  f.transcript('late', [...before, result(5, '成功'), ...failure(6), done]);
  assert.equal(f.collect().memoryGet, 1);
  assert.equal(f.collect().memoryGet, 0);
  const [event] = listMemoryEvents(id, f.ctx);
  assert.deepEqual([event.conversationId, event.parentConversationId, event.isSubsession], ['late', 'parent', true]);
  assert.deepEqual(await f.decisions(id), [['late', 'failed'], ['late', 'used']]);
});

test('同父同名的首批 worker 已结束，后续补注和失守属于新 worker', async t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('old', 'parent', 5, 'dev-a');
  f.summary('new', 'parent', 30, 'dev-a');
  f.transcript('old', [user(1, '第一组'), response(4, '已完成')]);
  f.transcript('new', [user(11, '第二组'), ...failure(13), response(16, '已处理')]);
  f.dispatch(10, [id]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.deepEqual(f.owners(id), ['new']);
  assert.deepEqual(await f.decisions(id), [['new', 'failed']]);
});

test('全文送达已写入仍要等同一调用的成功回执，坏回执、轮次变化与交叉编号不能拿走送达', t => {
  const f = setup(t), id = f.memory();
  const other = f.memory();
  const samples = [
    result(4, title(id), { is_error: true }), result(4, title(id), { isError: true }),
    result(4, title(other)), result(4, '未找到：#' + id), result(4, 'Tool call denied'),
    result(4, title(id), { tool_call_id: 'other' }), result(4, '未知'), result(4, '读取失败\n' + title(id)),
    { ...result(4, title(id)), ts: undefined }
  ];
  for (const [i, receipt] of samples.entries()) {
    const cid = 'invalid-' + i;
    f.summary(cid);
    f.transcript(cid, [response(2, '', [read([id])]), receipt]);
  }
  f.summary('turn');
  f.transcript('turn', [response(2, '', [read([id])]), user(3, '下一轮'), result(4, title(id))]);
  f.summary('waiting');
  f.transcript('waiting', [response(2, '', [read([id])])]);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 0);
  f.transcript('waiting', [response(2, '', [read([id])]), result(4, title(id))]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['waiting']);
});

test('跨轮批量工具调用用编号匹配乱序回执，只认成功返回的编号，不取未找到条目', t => {
  const f = setup(t), id = f.memory(), other = f.memory();
  f.summary('batch');
  const calls = [read([id, other], 'a'), ...Array.from({ length: 35 }, (_, i) => ({ name: 'other', id: String(i) }))];
  const request = response(2, '', calls);
  f.transcript('batch', [request]);
  f.collect({ now: at(2) });
  f.deliver(3, [id]);
  f.deliver(4, [other]);
  f.transcript('batch', [request, result(5, title(other), { tool_call_id: '1' }),
    result(6, 'Created At: test\nCompleted At: test\n' + title(id) + '\n\n未找到：#' + other, { tool_call_id: 'a' })]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['batch']);
  assert.deepEqual(f.owners(other), ['']);
});

test('回执已到但送达记录迟到，无新转录时仍回填，不用前一笔或后一笔代替', t => {
  const f = setup(t), id = f.memory();
  f.summary('later');
  f.transcript('later', [response(2, '', [read([id])]), result(4, title(id))]);
  f.deliver(1, [id]);
  f.deliver(5, [id]);
  assert.equal(f.collect().memoryGet, 0);
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 1);
  assert.deepEqual(f.owners(id), ['', 'later', '']);
  assert.equal(f.collect().memoryGet, 0);
});

test('并发全文读取只有一条可用送达，时间和编号无法辨别时不按发现顺序抢占', t => {
  const f = setup(t), id = f.memory();
  for (const cid of ['one', 'two']) {
    f.summary(cid);
    f.transcript(cid, [response(2, '', [read([id])]), result(4, title(id))]);
  }
  f.deliver(3, [id]);
  assert.equal(f.collect().memoryGet, 0);
  assert.equal(f.collect().memoryGet, 0);
  assert.deepEqual(f.owners(id), ['']);
});

test('同窗读取部分重叠，按实际返回的一组编号核对同一笔送达', t => {
  const f = setup(t), a = f.memory(), b = f.memory();
  f.summary('one');
  f.summary('two');
  f.transcript('one', [response(1, '', [read([a])]), result(3, title(a))], 9);
  f.transcript('two', [response(1, '', [read([a, b])]), result(5, '', {
    structuredContent: { ok: true, items: [{ id: a }, { id: b }] }
  })], 8);
  f.deliver(2, [a]);
  f.deliver(4, [a, b]);
  assert.equal(f.collect().memoryGet, 3);
  assert.deepEqual(f.owners(a), ['one', 'two']);
  assert.deepEqual(f.owners(b), ['two']);
});

test('迟到的是新批的转录，只有摘要也应排除更早已结束的同名 worker', t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('old', 'parent', 5, 'dev-a');
  f.summary('new', 'parent', 30, 'dev-a');
  f.dispatch(10, [id]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.deepEqual(f.owners(id), ['new']);
});

test('新批的 worker 摘要先到，旧批转录晚到且结束更晚，同批的多条记忆不串批', t => {
  const f = setup(t), one = f.memory(), two = f.memory();
  f.summary('parent');
  f.summary('second', 'parent', 20, 'dev-a');
  f.transcript('second', [user(12, '第二批'), response(15, '完成')]);
  f.dispatch(1, [one]);
  f.dispatch(10, [one, two]);
  assert.equal(f.collect().dispatchBrief, 2);
  assert.deepEqual(f.owners(one), ['', 'second']);
  f.summary('first', 'parent', 30, 'dev-a');
  f.transcript('first', [user(2, '第一批'), response(25, '完成')]);
  assert.equal(f.collect().dispatchBrief, 1);
  f.dispatch(1, [two]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.deepEqual(f.owners(one), ['first', 'second']);
  assert.deepEqual(f.owners(two), ['first', 'second']);
  assert.equal(f.collect().dispatchBrief, 0);
});

test('超过单页的无归属补注不能持续挡住下一批可验证的 worker', t => {
  const f = setup(t), id = f.memory();
  f.summary('parent');
  f.summary('late', 'parent', 30, 'dev-a');
  f.transcript('late', [user(11, '后一批')]);
  const rows = Array.from({ length: 500 }, (_, i) => ({
    eventType: 'delivered', channel: 'dispatch_brief', memoryId: id, ts: at(1) + i, parentConversationId: 'parent',
    isSubsession: true, detail: { workerName: 'other' }
  }));
  assert.equal(recordMemoryEvents(rows, f.ctx).inserted, rows.length);
  f.dispatch(10, [id]);
  assert.equal(f.collect().dispatchBrief, 1);
  assert.equal(f.owners(id).at(-1), 'late');
});
