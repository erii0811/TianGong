/** 同刻意图、工具回执与复发时序。合成记录经真实采集器、临时库及线上送达函数核对。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { listInboxProposals, openEvolutionDb, rebuildMemoryIndex, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce, extractTranscriptFrictionSignals, sanitizeSessionState } from '../src/core/friction-collector.mjs';
import { buildIntentProposal, memoryWriteReceipt } from '../src/core/memory-intent.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { locateFailureIndex, replayMemoryIntents, replayRecurrenceDelivery, transcriptPaths } from '../scripts/lib/memory-replay.mjs';

const cid = 'aaaaaaaa-1111-4000-8000-000000000001';
const t0 = Date.now();
const stamp = (ms) => new Date(t0 + ms).toISOString();
const user = (content, ms = 0) => ({ type: 'USER_INPUT', created_at: stamp(ms), content });
const batch = (ms, ...tool_calls) => ({ type: 'PLANNER_RESPONSE', created_at: stamp(ms), tool_calls });
const result = (ms, content, tool_call_id) => ({ type: 'GENERIC', created_at: stamp(ms), content, tool_call_id });
const first = user('记一下本项目上线前确认报表');
const second = user('记一下以后都使用中文回复');
const end = user('继续', 90000);
const save = { name: 'memory_save', args: { type: 'user', title: '工作习惯', scope: 'global', body: '中文回复' } };
const ok = '记忆已保存为待批提案 #3（全局记忆，批准后生效）';
const fail = '记忆未保存：无法写入';
const read = { name: 'read_file', args: { Path: 'test.md' } };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-trace-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'ag');
  const ws = join(root, 'workspace');
  const paths = transcriptPaths(appDataDir, cid);
  for (const dir of [dataDir, ws, dirname(paths.plain)]) mkdirSync(dir, { recursive: true });
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, APPDATA: join(root, 'roam'), LOCALAPPDATA: join(root, 'local'),
    PLUGIN_DATA: dataDir, TIANGONG_HOME: join(root, 'tg'), CLAUDE_CONFIG_DIR: join(root, 'no-claude'),
    ANTIGRAVITY_CDP_PORT_FILE: join(root, 'no-port'), TIANGONG_SIDECAR_NO_AUTOSTART: '1'
  });
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  for (const k of ['BG_UPDATER', 'QUOTA_SAMPLER', 'PRICING_SYNC', 'CACHE_MONITOR', 'CONTEXT_LEDGER', 'EVOLUTION', 'SESSION_SEARCH', 'REMINDER_ENGINE', 'PRODUCT_MIGRATION']) {
    process.env['TIANGONG_DISABLE_' + k] = '1';
  }
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ modules: { devServers: { autoEnableCdp: false } } }));
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT DEFAULT '', workspace_uris TEXT DEFAULT '', project_id TEXT DEFAULT 'normal', agent_name TEXT DEFAULT '', parent_conversation_id TEXT DEFAULT '', last_modified_time TEXT DEFAULT '')");
    db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)').run(cid, JSON.stringify([pathToFileURL(ws).href]));
  } finally {
    db.close();
  }
  const ctx = { dataDir, appDataDir, agConfigRoot: join(root, 'config'), scratchDir: join(root, 'scratch'), now: t0 + 3600000, settings: loadSettings({ dataDir }) };
  const jsonl = (entries) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  return {
    paths, ws,
    write: (...entries) => writeFileSync(paths.plain, jsonl(entries)),
    append: (...entries) => appendFileSync(paths.plain, jsonl(entries)),
    collect: () => collectFrictionSignalsOnce({ dataDir, appDataDir, now: t0 + 100000, skipIfLocked: false, instantMemoryEnabled: true }),
    proposals: () => listInboxProposals({ dataDir, status: 'pending' }).sort((x, y) => x.id - y.id),
    ids() {
      const conn = openEvolutionDb({ dataDir });
      try { return conn.prepare("SELECT uid FROM friction_signals WHERE signal_type='memory_intent' ORDER BY id").all().map((s) => s.uid); }
      finally { conn.close(); }
    },
    replay(...inputs) {
      const intents = inputs.map((e) => ({ conversationId: cid, at: e.created_at, text: e.content }));
      return replayMemoryIntents({ appDataDir, dataDir, sample: { intents }, now: ctx.now }).results;
    },
    delivery(entries, times) {
      writeFileSync(paths.full, jsonl(entries));
      const mem = upsertProjectMemory({
        scope: 'global', title: '脚本检查', guidance: '先检查脚本', memoryType: 'lesson', tier: 'T2',
        keywords: ['脚本转义'], hosts: ['antigravity'], errorCategories: ['pwsh_parser_error']
      }, ctx);
      const hash = workspaceHash(ws);
      rebuildMemoryIndex(hash, { dataDir });
      const events = times.map((n, signalId) => ({ signalId, at: stamp(n), workspaceHash: hash, conversationId: cid, command: cmd, category: 'pwsh_parser_error' }));
      return replayRecurrenceDelivery({ sample: { events }, memoryId: mem.id, ctx, adoptedMs: t0 + 10000 }).sessions[0];
    }
  };
}

test('W1R4-07 同刻分批采集保留每轮线索、草稿和证据，重读不重复', (t) => {
  const f = fixture(t);
  const edit = (path) => batch(0, { name: 'write_file', args: { Path: path } });
  const entries = [first, edit('a.md'), second, edit('b.md'), second, edit('c.md'), end];
  f.write(...entries.slice(0, 3));
  assert.equal(f.collect().inserted, 1);
  f.append(...entries.slice(3));
  assert.equal(f.collect().inserted, 2);
  const ids = f.ids();
  assert.equal(new Set(ids).size, 3);
  const proposals = f.proposals();
  assert.deepEqual(proposals.map((p) => [p.evidence.quote, p.evidence.writes, p.draftPayload.why]), [first, second, second].map((e, i) => [e.content, ['abc'[i] + '.md'], '用户原话：' + e.content]));
  assert.deepEqual(f.replay(first, second, second).map((r) => r.proposalId), proposals.map((p) => p.id));
  f.write(...entries.slice(0, -1));
  assert.equal(f.collect().inserted, 0);
  f.append(end);
  assert.equal(f.collect().inserted, 0);
  assert.deepEqual(f.ids(), ids);
  assert.deepEqual(f.proposals(), proposals);
});

test('W1R4-07 同刻保存和修订逐轮配对，按脱敏原话消除同刻样本顺序歧义', (t) => {
  const f = fixture(t);
  const update = { name: 'memory_update', args: { id: 7, reason: '流程变化', body: '先确认报表' } };
  f.write({ ...first, step_index: 1 }, batch(0, update), result(0, '记忆已修订：项目记忆 #7 已修订'),
    { ...second, step_index: 4 }, batch(0, save), result(1, ok), end);
  const rows = f.replay(second, first);
  assert.deepEqual(rows.map((r) => [r.destination, r.turnWrites.length, r.pass]), [
    ['cross_project_preference:global_memory:inbox', 1, true],
    ['memory_update:project_private:immediate', 1, true]
  ]);
});

test('W1R4-07 同刻缺回执的轮次继续待核，成功回执仅属于自己一轮', (t) => {
  const f = fixture(t);
  f.write(first, batch(0, save), second, batch(0, save), result(1, ok), end);
  const rows = f.replay(first, second);
  assert.deepEqual(rows.map((r) => [r.saved, r.turnWrites.map((w) => w.status), r.pass]), [[false, ['unknown'], false], [true, ['ok'], true]]);
});

test('W1R4-07 时间戳回退时同刻意图仍有独立编号，按轮次读取原写入', (t) => {
  const f = fixture(t);
  const middle = user('记一下发布时更新清单', 1);
  f.write(first, middle);
  f.collect();
  f.append(second, batch(1, save), result(2, ok), end);
  f.collect();
  assert.equal(f.ids().length, 3);
  assert.deepEqual(f.replay(first, middle, second).map((r) => [r.saved, r.turnWrites.length]), [[false, 0], [false, 0], [true, 1]]);
});

test('W1R4-07 重读同刻意图所在的日志尾部不受之前普通轮次数量影响', () => {
  const ids = (entries) => extractTranscriptFrictionSignals(entries, sanitizeSessionState(null, cid), { conversationId: cid }).map((s) => s.uid);
  const tail = [first, second, second, end];
  assert.equal(new Set(ids(tail)).size, 3);
  assert.deepEqual(ids([user('开始', -1), ...tail]), ids(tail));
});

for (const [size, slot, success] of [[33, 1, false], [33, 1, true], [80, 0, true], [80, 48, false]]) {
  test(`W1R4-23 无编号 ${size} 项第 ${slot + 1} 项${success ? '成功' : '失败'}，保留原始回执位置`, (t) => {
    const f = fixture(t);
    const calls = Array.from({ length: size }, (_, i) => i === slot ? save : read);
    const replies = calls.map((_, i) => result(i + 1, i === slot ? (success ? ok : fail) : (success ? '普通文件' : ok)));
    const head = [first, batch(0, ...calls)];
    f.write(...head, ...replies, end);
    const state = sanitizeSessionState(null, cid);
    extractTranscriptFrictionSignals(head, state, { conversationId: cid, now: t0 });
    const resumed = sanitizeSessionState(JSON.parse(JSON.stringify(state)), cid);
    const [sig] = extractTranscriptFrictionSignals([...replies, end], resumed, { conversationId: cid });
    f.collect();
    const liveCount = f.proposals().length;
    const [row] = f.replay(first);
    assert.deepEqual([sig.payload.saved, liveCount, row.saved, row.pass], [success, success ? 0 : 1, success, true]);
  });
}

test('W1R4-23 回执内容像命令输出时也不能消耗下一次命令的槽位', (t) => {
  const f = fixture(t);
  f.write(first, batch(0, read, run('node test.js'), save), result(1, failure), result(2, 'Command exited with code 0.'), result(3, ok), end);
  assert.equal(f.replay(first)[0].saved, true);
});

test('W1R4-23 缺工具名或非文本结果仍占原槽位，不挪用下一条回执', () => {
  const inputs = [
    [batch(0, { args: {} }, save), result(1, ok), result(2, fail)],
    [batch(0, save, read), result(1, null), result(2, ok)],
    [batch(0, read, save), result(1, null), result(2, ok)]
  ];
  assert.deepEqual(inputs.map((entries) => {
    const [sig] = extractTranscriptFrictionSignals([first, ...entries, end], sanitizeSessionState(null, cid));
    return sig.payload.saved;
  }), [false, false, true]);
});

test('W1R4-40 无效的项目和提案编号保留兜底，旧版无编号回执仍可用', (t) => {
  const f = fixture(t);
  f.write(first, batch(0, save), result(1, '记忆已保存为待批提案 #0'), end);
  f.collect();
  const [row] = f.replay(first);
  assert.deepEqual([row.saved, row.pass, row.inbox, row.turnWrites[0].status], [false, false, 'merged', 'unknown']);
  for (const id of ['0', '-1', '1.5', '9007199254740992', '12a', '', '9'.repeat(5000)]) {
    for (const [name, body] of [
      ['memory_save', '记忆已保存：项目记忆 #'], ['memory_save', '记忆已保存为待批提案 #'],
      ['memory_update', '记忆已修订：项目记忆 #'], ['memory_update', '记忆已修订：全局记忆的修订已提交为提案 #'],
      ['memory_update', '记忆已修订：#']
    ]) assert.equal(memoryWriteReceipt(name, body + id).status, 'unknown');
  }
  assert.equal(memoryWriteReceipt('memory_save', '记忆已保存：已进收件箱').status, 'ok');
  assert.equal(memoryWriteReceipt('memory_save', '记忆已保存：项目记忆 #9007199254740991').id, Number.MAX_SAFE_INTEGER);
});

const cmd = 'node check.js';
const run = (CommandLine, id) => ({ name: 'run_command', id, args: { CommandLine } });
const failure = 'Command exited with code 1.\nParserError: Unexpected token';
const group = [batch(30000, run(cmd, 'a'), run('node other.js', 'b')), result(31000, failure, 'a'), result(32000, 'Command exited with code 0.', 'b')];

test('W1R4-39 多命令按编号或顺序定位，不借用远处、错号或读文件的结果', () => {
  const event = { at: stamp(31000), command: cmd };
  const cases = [
    group, [group[0], group[2], group[1]], [batch(30000, run(cmd), run('node other.js')), result(31000, failure)],
    [batch(90000, run(cmd)), result(91000, failure)], [group[0], result(31000, failure, 'other')],
    [batch(30000, read), result(31000, failure)]
  ];
  assert.deepEqual(cases.map((entries) => locateFailureIndex(entries, event)), [1, 2, 1, -1, -1, -1]);
});

test('W1R4-39 同批首项失败前已收到提醒，后续重试不得倒算或重复认领', (t) => {
  const lead = user('开始');
  const early = fixture(t).delivery([lead, user('核实脚本转义', 20000), ...group], [31000]);
  const retry = fixture(t).delivery([lead, ...group, batch(90000, run(cmd)), result(91000, failure)], [31000, 91000]);
  const once = fixture(t).delivery([lead, user('核实脚本转义', 20000), batch(30000, run(cmd)), result(31000, failure)], [31000, 31000]);
  assert.deepEqual([early, retry, once].map((s) => [s.coveredRecurrences, s.pass]), [[1, true], [1, false], [1, false]]);
});

test('W1R4-39 送达不早于样本或实际出错时点均不算覆盖', (t) => {
  const rows = [31000, 31001].map((n) => fixture(t).delivery([user('开始'), user('核实脚本转义', 31000), batch(n, run(cmd)), result(n, failure)], [31000]));
  assert.deepEqual(rows.map((r) => r.pass), [false, false]);
});

test('W1R4-39 开局提醒须按实际注入的用户输入时点核对', (t) => {
  const metadata = { type: 'USER_INPUT', source: 'SYSTEM_PROMPT', created_at: stamp(20000), content: '系统信息' };
  const session = fixture(t).delivery([metadata, user('开始', 31000), batch(31000, run(cmd)), result(31000, failure)], [31000]);
  assert.equal(session.sessionStartIncludes, true);
  assert.equal(session.pass, false);
});

test('W1R4-41 直接 UNC 工作区及已登记候选忽略大小写，POSIX 仍区分', () => {
  const root = '//server/share/Project';
  const writes = ['\\\\SERVER\\SHARE\\PROJECT\\note.md'];
  const opts = { workspaceRoot: root, writes, workspaceHash: 'aaa', quote: first.content };
  const local = buildIntentProposal(opts);
  const other = buildIntentProposal({ ...opts, workspaceRoot: 'D:/else', knownWorkspaces: [{ workspaceRoot: root, workspaceHash: 'bbb' }] });
  const posix = buildIntentProposal({ ...opts, workspaceRoot: '/srv/Project', writes: ['/srv/project/note.md'] });
  assert.deepEqual([local.targetKind, local.evidence.writesAt, other.evidence.routePending, other.workspaceHash, posix.evidence.writesAt],
    ['memory_private', 'inside', true, 'bbb', 'outside']);
});
