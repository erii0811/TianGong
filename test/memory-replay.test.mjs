/**
 * 天工（TianGong）验收③④回放逻辑单元测试（合成夹具，不含任何真实会话样本）
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { listInboxProposals, rebuildMemoryIndex, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  alignIntentSignals,
  isCommandFailureEntry,
  locateFailureIndex,
  replayMemoryIntents,
  replayRecurrenceDelivery
} from '../scripts/lib/memory-replay.mjs';

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tg-replay-'));
  tempDirs.push(root);
  const dataDir = join(root, 'plugin-data');
  const appDataDir = join(root, 'agy');
  const ws = join(root, 'repo');
  for (const d of [dataDir, appDataDir, ws, join(root, 'config')]) mkdirSync(d, { recursive: true });
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', workspace_uris TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '', agent_name TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '',
    last_modified_time TEXT NOT NULL DEFAULT ''
  )`);
  db.close();
  return {
    root,
    dataDir,
    appDataDir,
    ws,
    wsHash: workspaceHash(ws),
    addSummary(id, { agentName = '', parent = '' } = {}) {
      const conn = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      conn.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris, agent_name, parent_conversation_id) VALUES (?, ?, ?, ?)')
        .run(id, JSON.stringify([pathToFileURL(ws).href]), agentName, parent);
      conn.close();
    },
    writeTranscript(id, entries, name = 'transcript_full.jsonl') {
      const dir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    }
  };
}

test('replayRecurrenceDelivery: 主会话按开局补注与报错提醒、worker 按父会话每次 swarm(add) 的改写判定', () => {
  const env = makeFixture();
  const now = Date.parse('2026-12-12T10:00:00Z');
  const mem = upsertProjectMemory({
    scope: 'global',
    title: 'PowerShell 内联脚本引号',
    guidance: '改用临时 .mjs',
    memoryType: 'lesson',
    category: 'powershell_quoting',
    hosts: ['antigravity'],
    errorCategories: ['pwsh_parser_error']
  }, { dataDir: env.dataDir, now });
  rebuildMemoryIndex(env.wsHash, { dataDir: env.dataDir });

  const mainId = 'aaaaaaaa-1111-4000-8000-000000000001';
  const workerId = 'bbbbbbbb-1111-4000-8000-000000000002';
  env.addSummary(mainId);
  env.addSummary(workerId, { agentName: 'fixer-1', parent: mainId });
  const failAt = '2026-12-11T01:00:05.000Z';
  env.writeTranscript(mainId, [
    { type: 'USER_INPUT', created_at: '2026-12-11T01:00:00Z', content: '开始' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-11T01:00:01Z', tool_calls: [{ name: 'swarm', args: JSON.stringify({ action: 'add', name: 'fixer-1', model: 'gemini-4-hydrogen-high', brief: '修复样式' }) }] },
    { type: 'GENERIC', created_at: '2026-12-11T01:00:02Z', content: 'added' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-11T01:00:04Z', tool_calls: [{ name: 'run_command', args: JSON.stringify({ CommandLine: 'git add -A && $x = 1' }) }] },
    { type: 'GENERIC', created_at: failAt, content: "Command exited with code 1.\n\nCommand output:\nParserError: Unexpected token '=' in expression or statement." }
  ]);
  const sample = {
    events: [
      { signalId: 1, at: failAt, workspaceHash: env.wsHash, conversationId: mainId, childSession: false, category: 'pwsh_parser_error', command: 'git add -A && $x = 1' },
      { signalId: 2, at: failAt, workspaceHash: env.wsHash, conversationId: workerId, childSession: true, category: 'inline_script_syntax', command: 'node -e "x"' }
    ]
  };
  const ctx = {
    settings: loadSettings({ dataDir: env.dataDir }),
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    scratchDir: join(env.root, 'scratch'),
    now
  };
  assert.equal(locateFailureIndex(
    [{ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'git add -A && $x = 1' } }] }, { type: 'GENERIC', created_at: failAt, content: 'Command exited with code 1.\nParserError' }],
    sample.events[0]
  ), 1);
  const result = replayRecurrenceDelivery({ sample, memoryId: mem.id, ctx, adoptedMs: Date.parse('2026-12-11T00:00:00Z') });
  assert.equal(result.totalSessions, 2);
  const main = result.sessions.find((s) => s.kind === 'main');
  assert.equal(main.startedAfterAdoption, true);
  assert.equal(main.sessionStartIncludes, true);
  assert.equal(main.reminders[0].located, true);
  assert.equal(main.reminders[0].fired, true);
  assert.ok(main.sessionStartTokens > 0 && main.sessionStartTokens <= 2000);
  const worker = result.sessions.find((s) => s.kind === 'worker');
  assert.equal(worker.parentSwarmAdds, 1);
  assert.equal(worker.parentSwarmAddsIncluding, 1);
  assert.equal(worker.ownDispatchFound, true);
  assert.equal(worker.ownDispatchBeforeRecurrence, true);
  assert.ok(worker.maxBriefTokens > 0 && worker.maxBriefTokens <= 800);
  assert.equal(result.allPassed, true);
});

test('replayRecurrenceDelivery: 会话早于采纳时间时不认开局补注，只认复发之前已触发的情境提醒；晚于采纳时间按开局补注', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  const fail = (at) => ({ type: 'GENERIC', created_at: at, content: "Command exited with code 1.\n\nCommand output:\nParserError: Unexpected token '=' in expression or statement." });
  const cmd = (at) => ({ type: 'PLANNER_RESPONSE', created_at: at, tool_calls: [{ name: 'run_command', args: JSON.stringify({ CommandLine: 'git add -A && $x = 1' }) }] });
  const adoptedMs = Date.parse('2026-12-11T02:00:00Z');
  const earlyId = 'eeeeeeee-1111-4000-8000-000000000005';
  // 每次回放用全新的临时目录（送达状态按会话去重，同一目录重放会被当成已送达）
  const replayEarly = ({ adopted, withMemoryMeta = true }) => {
    const env = makeFixture();
    const mem = upsertProjectMemory({
      scope: 'global', title: 'PowerShell 内联脚本引号', guidance: '改用临时 .mjs', memoryType: 'lesson', category: 'powershell_quoting',
      hosts: ['antigravity'], errorCategories: ['pwsh_parser_error']
    }, { dataDir: env.dataDir, now });
    rebuildMemoryIndex(env.wsHash, { dataDir: env.dataDir });
    // 会话 01:00 开始，两次复发在 02:10、02:20
    env.addSummary(earlyId);
    env.writeTranscript(earlyId, [
      { type: 'USER_INPUT', created_at: '2026-12-11T01:00:00Z', content: '开始' },
      cmd('2026-12-11T02:10:00Z'), fail('2026-12-11T02:10:01Z'),
      cmd('2026-12-11T02:20:00Z'), fail('2026-12-11T02:20:01Z')
    ]);
    const sample = {
      ...(withMemoryMeta ? { memory: { id: String(mem.id), createdMs: adoptedMs } } : {}),
      events: [
        { signalId: 1, at: '2026-12-11T02:10:01.000Z', workspaceHash: env.wsHash, conversationId: earlyId, childSession: false, category: 'pwsh_parser_error', command: 'git add -A && $x = 1' },
        { signalId: 2, at: '2026-12-11T02:20:01.000Z', workspaceHash: env.wsHash, conversationId: earlyId, childSession: false, category: 'pwsh_parser_error', command: 'git add -A && $x = 1' }
      ]
    };
    const ctx = { settings: loadSettings({ dataDir: env.dataDir }), dataDir: env.dataDir, appDataDir: env.appDataDir, scratchDir: join(env.root, 'scratch'), now };
    return { env, mem, ctx, res: replayRecurrenceDelivery({ sample, memoryId: mem.id, ctx, ...(adopted !== undefined ? { adoptedMs: adopted } : {}) }) };
  };

  // 记忆 02:00 才采纳：会话开始早于采纳，开局补注不可能带上它
  const { res } = replayEarly({});
  const s = res.sessions[0];
  assert.equal(res.adoptedMs, adoptedMs, '采纳时间缺省取样本');
  assert.equal(s.startedAfterAdoption, false);
  assert.equal(s.sessionStartIncludes, true, '回放时的开局补注里有这条记忆');
  assert.equal(s.basis, 'reminders_only');
  assert.equal(s.reminders[0].fired, true, '第一次出错后提醒');
  assert.equal(s.reminders[1].fired, false, '同会话只提醒一次');
  assert.equal(s.coveredRecurrences, 1, '第二次复发前已收到提醒，第一次复发前没有任何送达');
  assert.equal(s.pass, false, '会话早于采纳时间：第一次复发前收不到这条记忆，不能按开局补注判通过');
  // 采纳时间晚于全部复发：同样只按提醒判定
  assert.equal(replayEarly({ adopted: Date.parse('2026-12-11T03:00:00Z') }).res.sessions[0].basis, 'reminders_only');
  // 会话晚于采纳时间：开局补注含该记忆即每次复发前都已送达
  const after = replayEarly({ adopted: Date.parse('2026-12-11T00:30:00Z') }).res.sessions[0];
  assert.equal(after.basis, 'session_start');
  assert.equal(after.coveredRecurrences, 2);
  assert.equal(after.pass, true);
  // 采纳时间未知：同样不认开局补注
  const unknown = replayEarly({ withMemoryMeta: false }).res;
  assert.equal(unknown.adoptedMs, 0);
  assert.equal(unknown.sessions[0].basis, 'reminders_only');

  // worker：采纳前的派工不计入；本 worker 的派工晚于首次复发时不通过
  const { env, mem, ctx } = replayEarly({});
  const parentId = 'abababab-1111-4000-8000-000000000007';
  const workerId = 'cdcdcdcd-1111-4000-8000-000000000008';
  env.addSummary(parentId);
  env.addSummary(workerId, { agentName: 'fixer-9', parent: parentId });
  const add = (at, name) => ({ type: 'PLANNER_RESPONSE', created_at: at, tool_calls: [{ name: 'swarm', args: JSON.stringify({ action: 'add', name, model: 'gemini-4-hydrogen-high', brief: '修复样式' }) }] });
  env.writeTranscript(parentId, [
    { type: 'USER_INPUT', created_at: '2026-12-11T01:00:00Z', content: '开始' },
    add('2026-12-11T01:30:00Z', 'early-1'),
    add('2026-12-11T02:40:00Z', 'fixer-9')
  ]);
  const workerSample = { memory: { createdMs: adoptedMs }, events: [{ signalId: 9, at: '2026-12-11T02:30:00.000Z', workspaceHash: env.wsHash, conversationId: workerId, childSession: true, category: 'inline_script_syntax', command: 'node -e "x"' }] };
  const w = replayRecurrenceDelivery({ sample: workerSample, memoryId: mem.id, ctx }).sessions[0];
  assert.equal(w.parentSwarmAdds, 1, '采纳前的派工不计入');
  assert.equal(w.ownDispatchFound, true);
  assert.equal(w.ownDispatchBeforeRecurrence, false, '派工晚于首次复发');
  assert.equal(w.pass, false);
});

test('失败定位与线上同一判定：读文件输出里夹带的「Command exited with code」不算命令失败', () => {
  const failAt = '2026-12-11T01:00:05.000Z';
  const quoted = { type: 'GENERIC', created_at: failAt, content: 'File contents:\n日志里写着 Command exited with code 1 和 error: 旧输出' };
  const real = { type: 'GENERIC', created_at: '2026-12-11T01:00:09Z', content: 'Created At: 2026-12-11T09:00:09+08:00\nCommand exited with code 1.\n\nCommand output:\nError: boom' };
  assert.equal(isCommandFailureEntry(quoted), false);
  assert.equal(isCommandFailureEntry(real), true);
  assert.equal(isCommandFailureEntry({ type: 'GENERIC', content: 'Command exited with code 0.\nok' }), false, '退出码 0 不算');
  const entries = [
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'a.log' } }] },
    quoted,
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
    real
  ];
  assert.equal(locateFailureIndex(entries, { at: failAt, command: '' }), 3, '定位到真实失败而不是读文件输出');
  assert.equal(locateFailureIndex([entries[0], quoted], { at: failAt, command: '' }), -1, '只有读文件输出时定位不到');
});

test('replayMemoryIntents: 识别「记一下」、当轮记下的按路由表核对，没记下的进收件箱', () => {
  const env = makeFixture();
  const savedConv = 'cccccccc-1111-4000-8000-000000000003';
  const missedConv = 'dddddddd-1111-4000-8000-000000000004';
  env.addSummary(savedConv);
  env.addSummary(missedConv);
  env.writeTranscript(savedConv, [
    { type: 'USER_INPUT', created_at: '2026-12-10T01:00:00Z', content: '记一下：发版说明直接写进发布信息' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T01:00:05Z', tool_calls: [{ name: 'mcp_tiangong_memory_save', args: JSON.stringify({ type: 'feedback', title: '发版说明写进发布信息', body: 'x', why: 'y', howToApply: 'z', scope: 'project', workspaceRoot: env.ws }) }] },
    { type: 'GENERIC', created_at: '2026-12-10T01:00:06Z', content: '记忆已保存：项目记忆 #3' }
  ], 'transcript.jsonl');
  env.writeTranscript(missedConv, [
    { type: 'USER_INPUT', created_at: '2026-12-10T02:00:00Z', content: '你记一下，以后别把密钥写进日志' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T02:00:05Z', content: '好的' }
  ], 'transcript.jsonl');
  const dataDir = join(env.root, 'replay-data');
  mkdirSync(dataDir, { recursive: true });
  const res = replayMemoryIntents({
    sample: {
      intents: [
        { conversationId: savedConv, at: '2026-12-10T01:00:00Z', text: '记一下：发版说明直接写进发布信息' },
        { conversationId: missedConv, at: '2026-12-10T02:00:00Z', text: '你记一下，以后别把密钥写进日志' }
      ]
    },
    appDataDir: env.appDataDir,
    dataDir,
    now: Date.parse('2026-12-11T00:00:00Z')
  });
  assert.equal(res.passed, 2);
  assert.equal(res.results[0].saved, true);
  assert.match(res.results[0].destination, /^project_feedback:project_memory:immediate$/);
  assert.equal(res.results[1].saved, false);
  assert.equal(res.results[1].destination, 'inbox:memory_private');
  assert.equal(res.results[1].inbox, 'created', '经真实入库函数写进收件箱');
  assert.equal(listInboxProposals({ dataDir, status: 'pending' }).length, 1);
});

test('replayMemoryIntents: 同一会话两次「记一下」按时间各自对齐到自己的线索，原话开头相同也不配到第一条', () => {
  const env = makeFixture();
  const conv = 'ffffffff-1111-4000-8000-000000000006';
  env.addSummary(conv);
  env.writeTranscript(conv, [
    { type: 'USER_INPUT', created_at: '2026-12-10T01:00:00Z', content: '记一下，以后构建前先停掉开发服务器' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T01:00:05Z', content: '好的' },
    { type: 'USER_INPUT', created_at: '2026-12-10T03:00:00Z', content: '记一下，以后构建前先清理 dist 目录' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T03:00:05Z', content: '好的' }
  ], 'transcript.jsonl');
  const dataDir = join(env.root, 'replay-data-2');
  mkdirSync(dataDir, { recursive: true });
  const res = replayMemoryIntents({
    sample: {
      intents: [
        { conversationId: conv, at: '2026-12-10T01:00:00Z', text: '记一下，以后构建前先停掉开发服务器' },
        { conversationId: conv, at: '2026-12-10T03:00:00Z', text: '记一下，以后构建前先清理 dist 目录' }
      ]
    },
    appDataDir: env.appDataDir,
    dataDir,
    now: Date.parse('2026-12-11T00:00:00Z')
  });
  assert.equal(res.passed, 2);
  assert.deepEqual(res.results.map((r) => r.signalTs), [Date.parse('2026-12-10T01:00:00Z'), Date.parse('2026-12-10T03:00:00Z')]);
  const proposals = listInboxProposals({ dataDir, status: 'pending' });
  assert.equal(proposals.length, 2, '两条各自进收件箱');
  assert.ok(proposals.some((p) => p.draftPayload.guidance.includes('dist')));
  // 对齐只在容差内：样本时间对不上任何线索时判为未识别
  assert.equal(alignIntentSignals([{ at: '2026-12-10T05:00:00Z' }], [{ signalType: 'memory_intent', ts: Date.parse('2026-12-10T01:00:00Z') }])[0], null);
});
