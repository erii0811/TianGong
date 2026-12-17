/**
 * 天工（TianGong）验收③④回放逻辑单元测试（合成夹具，不含任何真实会话样本）
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { listInboxProposals, rebuildMemoryIndex, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  alignIntentSignals,
  findTurnMemoryWrites,
  isCommandFailureEntry,
  locateFailureIndex,
  replayMemoryIntents,
  replayRecurrenceDelivery
} from '../scripts/lib/memory-replay.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
  assert.equal(s.sessionStartIncludes, false, '采纳前不模拟送达，避免污染后续情境提醒的去重状态');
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
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T01:00:05Z', tool_calls: [{ name: 'mcp_tiangong_memory_save', args: JSON.stringify({ type: 'feedback', title: '发版说明写进发布信息', body: 'x', why: '便于阅读', howToApply: '发版时', scope: 'project', workspaceRoot: env.ws }) }] },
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

/**
 * 一个父会话派出若干 worker（全部在采纳之后），每个 worker 在 01:10 复发一次
 */
function setupBatchDispatch(parentAdds, workerNames) {
  const env = makeFixture();
  const now = Date.parse('2026-12-12T10:00:00Z');
  const mem = upsertProjectMemory({
    scope: 'global', title: 'PowerShell 内联脚本引号', guidance: '改用临时 .mjs', memoryType: 'lesson', category: 'powershell_quoting',
    hosts: ['antigravity'], errorCategories: ['pwsh_parser_error']
  }, { dataDir: env.dataDir, now });
  rebuildMemoryIndex(env.wsHash, { dataDir: env.dataDir });
  const parentId = 'babababa-3333-4000-8000-000000000001';
  env.addSummary(parentId);
  env.writeTranscript(parentId, [
    { type: 'USER_INPUT', created_at: '2026-12-11T01:00:00Z', content: '开始' },
    ...parentAdds.map((args, i) => ({
      type: 'PLANNER_RESPONSE',
      created_at: `2026-12-11T01:00:0${i + 1}Z`,
      tool_calls: [{ name: 'swarm', args: JSON.stringify({ action: 'add', model: 'gemini-4-hydrogen-high', ...args }) }]
    }))
  ]);
  const events = workerNames.map((name, i) => {
    const id = `cacacaca-3333-4000-8000-${String(i + 10).padStart(12, '0')}`;
    env.addSummary(id, { agentName: name, parent: parentId });
    return { signalId: i + 1, at: '2026-12-11T01:10:00.000Z', workspaceHash: env.wsHash, conversationId: id, childSession: true, category: 'pwsh_parser_error', command: 'node -e "x"' };
  });
  const ctx = { settings: loadSettings({ dataDir: env.dataDir }), dataDir: env.dataDir, appDataDir: env.appDataDir, scratchDir: join(env.root, 'scratch'), now };
  const res = replayRecurrenceDelivery({ sample: { memory: { createdMs: Date.parse('2026-12-11T00:00:00Z') }, events }, memoryId: mem.id, ctx });
  return { res, byName: new Map(res.sessions.map((s) => [s.workerName, s])) };
}

test('W1R2-34 replayRecurrenceDelivery：批量派工（tasks 各带 brief、共用 brief 加 n、分片文本）按线上送达记账展开 worker 名（含 <name>-<序号>），逐个核对它自己那份改写结果', () => {
  const { res, byName } = setupBatchDispatch([
    { tasks: [{ name: 'w-a', brief: '修复样式 A' }, { name: 'w-b', brief: '修复样式 B' }] },
    { name: 'p', n: 3, brief: '批量检查页面布局' },
    { name: 'q', brief: '按分片处理导入', tasks: ['分片一：订单', '分片二：库存'] }
  ], ['w-a', 'w-b', 'p-2', 'q-2', 'w-x']);
  for (const name of ['w-a', 'w-b', 'p-2', 'q-2']) {
    const s = byName.get(name);
    assert.equal(s.ownDispatchFound, true, `${name} 的派工按线上命名找到`);
    assert.equal(s.ownDispatchBeforeRecurrence, true, name);
    assert.equal(s.ownDispatchIncluding, true, `${name} 自己那份改写含该记忆`);
    assert.equal(s.parentSwarmAdds, 3);
    assert.equal(s.parentSwarmAddsIncluding, 3);
    assert.equal(s.parentDispatchedWorkers, 7, '2 + 3 + 2 个 worker');
    assert.ok(s.maxBriefTokens > 0 && s.maxBriefTokens <= 800);
    assert.equal(s.pass, true, name);
  }
  assert.deepEqual(byName.get('w-a').dispatches.map((d) => d.workers.map((w) => w.name)), [['w-a', 'w-b'], ['p-1', 'p-2', 'p-3'], ['q-1', 'q-2']]);
  const missing = byName.get('w-x');
  assert.equal(missing.ownDispatchFound, false, '父会话没有派过的 worker 找不到派工');
  assert.equal(missing.pass, false);
  assert.equal(res.passedSessions, 4);
});

test('W1R2-34 replayRecurrenceDelivery：批量派工里某个 worker 没带上补注（任务没有 brief）时，它自己判不通过，同一父会话的其他 worker 也不算「每次派工都带上」', () => {
  const { byName } = setupBatchDispatch([
    { tasks: [{ name: 'w-a', brief: '修复样式 A' }, { name: 'w-b' }] }
  ], ['w-a', 'w-b']);
  const b = byName.get('w-b');
  assert.equal(b.ownDispatchFound, false, '线上没有给 w-b 记下送达');
  assert.equal(b.ownDispatchUndelivered, 1, '派工参数里有 w-b，但这次派工没给它带上任何记忆');
  assert.equal(b.pass, false);
  const a = byName.get('w-a');
  assert.equal(a.ownDispatchIncluding, true, 'w-a 自己那份含该记忆');
  assert.equal(a.parentSwarmAddsIncluding, 0, '这次派工没有让每个 worker 都带上');
  assert.equal(a.pass, false);
});

test('W1R2-36 replayMemoryIntents：只认本轮成功写入，空闲 10 分钟收口并真实补记，输出原话分类', () => {
  const env = makeFixture();
  const conv1 = 'c1c1c1c1-4444-4000-8000-000000000001';
  const conv2 = 'c2c2c2c2-4444-4000-8000-000000000002';
  const conv3 = 'c3c3c3c3-4444-4000-8000-000000000003';
  for (const c of [conv1, conv2, conv3]) env.addSummary(c);
  const save = (at, args, name = 'mcp_tiangong_memory_save') => ({ type: 'PLANNER_RESPONSE', created_at: at, tool_calls: [{ name, args: JSON.stringify(args) }] });
  const result = (at, content) => ({ type: 'GENERIC', created_at: at, content });
  // 本轮记下一条项目反馈，下一轮另记一条全局记忆：后一条不属于本轮
  env.writeTranscript(conv1, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T01:00:00Z', content: '记一下：发版说明直接写进发布信息' },
    save('2026-12-10T01:00:05Z', { type: 'feedback', title: '发版说明写进发布信息', body: 'x', why: '便于阅读', howToApply: '发版时', workspaceRoot: env.ws }),
    result('2026-12-10T01:00:06Z', '记忆已保存：项目记忆 #3'),
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T05:00:00Z', content: '顺便说一下我的习惯' },
    save('2026-12-10T05:00:05Z', { type: 'user', title: '用户习惯', body: '中文', scope: 'global' }),
    result('2026-12-10T05:00:06Z', '记忆已保存：已进收件箱')
  ], 'transcript.jsonl');
  // 本轮第一次 memory_save 被拒（记忆未保存），第二次经 call_mcp_tool 记下全局 reference；下一轮的写入不算
  env.writeTranscript(conv2, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T02:00:00Z', content: '记一下，测试服务器的端口是 8443' },
    save('2026-12-10T02:00:05Z', { type: 'feedback', title: '端口', body: 'x', workspaceRoot: env.ws }, 'memory_save'),
    result('2026-12-10T02:00:06Z', '记忆未保存：feedback 类记忆必须写清 why（为什么）'),
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T02:00:10Z', tool_calls: [{ name: 'call_mcp_tool', args: JSON.stringify({ ServerName: 'tiangong', ToolName: 'memory_save', Arguments: { type: 'reference', title: '测试服务器端口', body: '8443', scope: 'global' } }) }] },
    result('2026-12-10T02:00:11Z', '记忆已保存：已进收件箱'),
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T03:00:00Z', content: '继续' },
    save('2026-12-10T03:00:05Z', { type: 'feedback', title: '另一条', body: 'x', why: 'y', howToApply: 'z', workspaceRoot: env.ws }),
    result('2026-12-10T03:00:06Z', '记忆已保存：项目记忆 #4')
  ], 'transcript.jsonl');
  // 本轮只回了一句，10 分钟后才有一次 memory_save：那时这一轮已经结束
  env.writeTranscript(conv3, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T04:00:00Z', content: '记一下，构建前先停掉开发服务器' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T04:00:05Z', content: '好的' },
    save('2026-12-10T04:15:00Z', { type: 'feedback', title: '构建前停服务', body: 'x', why: 'y', howToApply: 'z', workspaceRoot: env.ws }),
    result('2026-12-10T04:15:01Z', '记忆已保存：项目记忆 #5')
  ], 'transcript.jsonl');
  const dataDir = join(env.root, 'replay-data-36');
  mkdirSync(dataDir, { recursive: true });
  const res = replayMemoryIntents({
    sample: {
      intents: [
        { conversationId: conv1, at: '2026-12-10T01:00:00Z', text: '记一下：发版说明直接写进发布信息' },
        { conversationId: conv2, at: '2026-12-10T02:00:00Z', text: '记一下，测试服务器的端口是 8443' },
        { conversationId: conv3, at: '2026-12-10T04:00:00Z', text: '记一下，构建前先停掉开发服务器' }
      ]
    },
    appDataDir: env.appDataDir,
    dataDir,
    now: Date.parse('2026-12-11T00:00:00Z')
  });
  const [r1, r2, r3] = res.results;
  assert.equal(r1.saved, true);
  assert.equal(r1.destination, 'project_feedback:project_memory:immediate', '后一轮的全局 memory_save 不计入');
  assert.equal(r1.quoteRoute, 'project_decision', '原话按兜底补记规则归入的类别');
  assert.equal(r1.quoteRouteLabel, '本项目的决策、约束、进展、外部指针');
  assert.equal(r1.routeMatchesQuote, false, '原话类别与实际去向不一致，留给人工对照');
  assert.equal(r1.pass, true);
  assert.equal(r2.destination, 'machine_fact:global_memory:inbox', '只认本轮结果没有失败的那次（含 call_mcp_tool 包装）');
  assert.deepEqual(r2.turnWrites, [{ tool: 'memory_save', status: 'ok' }]);
  assert.equal(r2.pass, true);
  assert.equal(r3.saved, false, '10 分钟无新活动后的 memory_save 不属于本轮');
  assert.equal(r3.destination, 'inbox:memory_private');
  assert.deepEqual(r3.turnWrites, []);
  assert.equal(r3.pass, true);
  assert.equal(listInboxProposals({ dataDir, status: 'pending' }).find((p) => p.id === r3.proposalId).evidence.conversationId, conv3);
  // 本轮写入的提取：同一时间点、下一条用户消息、空闲 10 分钟三种边界
  const entries = [
    { type: 'USER_INPUT', created_at: '2026-12-10T06:00:00Z', content: '记住：先回答再动手' },
    save('2026-12-10T06:00:05Z', { type: 'feedback' }, 'memory_update'),
    result('2026-12-10T06:00:06Z', '记忆已修订：#7'),
    { type: 'USER_INPUT', source: 'SYSTEM_PROMPT', created_at: '2026-12-10T06:01:00Z', content: '系统附加消息不算用户消息' },
    save('2026-12-10T06:01:05Z', { type: 'project' }),
    { type: 'USER_INPUT', created_at: '2026-12-10T06:02:00Z', content: '下一轮' },
    save('2026-12-10T06:02:05Z', { type: 'project' })
  ];
  assert.deepEqual(findTurnMemoryWrites(entries, Date.parse('2026-12-10T06:00:00Z')).map((w) => `${w.tool}:${w.status}`), ['memory_update:ok', 'memory_save:unknown']);
  assert.deepEqual(findTurnMemoryWrites(entries, Date.parse('2026-12-10T07:00:00Z')), [], '对不上意图消息时为空');
});

/**
 * 隔离运行回放命令：用户目录、天工目录、插件数据目录都在临时目录，Claude 配置目录指向不存在的路径，关闭后台任务与 CDP
 */
function runReplayCli(args, base) {
  const home = join(base, 'home');
  const tmp = join(base, 'tmp');
  for (const d of [home, tmp]) mkdirSync(d, { recursive: true });
  const env = { ...process.env };
  for (const k of ['NODE_OPTIONS', 'TIANGONG_HOME_PER_DATA_DIR', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN']) delete env[k];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    TIANGONG_HOME: join(base, 'tiangong-home'),
    PLUGIN_DATA: join(base, 'plugin-data'),
    CLAUDE_CONFIG_DIR: join(base, 'no-claude-config'),
    ANTIGRAVITY_CDP_PORT_FILE: join(base, 'missing-port'),
    TIANGONG_DISABLE_BG_UPDATER: '1',
    TIANGONG_DISABLE_QUOTA_SAMPLER: '1',
    TIANGONG_DISABLE_PRICING_SYNC: '1',
    TIANGONG_DISABLE_CACHE_MONITOR: '1',
    TIANGONG_DISABLE_CONTEXT_LEDGER: '1',
    TIANGONG_SIDECAR_NO_AUTOSTART: '1'
  });
  return spawnSync(process.execPath, [join(ROOT, 'scripts', 'replay-memory.mjs'), ...args], { env, encoding: 'utf8', timeout: 60000 });
}

function listTree(dir) {
  const out = [];
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(`${p.slice(dir.length)}:${statSync(p).size}:${statSync(p).mtimeMs}`);
    }
  };
  walk(dir);
  return out.sort();
}

test('W1R2-35 回放命令：--work-dir 不是空目录时拒绝运行、工作目录与上次结果都不动；不传时每次新建临时目录', () => {
  const env = makeFixture();
  const conv = 'abcdabcd-5555-4000-8000-000000000001';
  env.addSummary(conv);
  env.writeTranscript(conv, [
    { type: 'USER_INPUT', created_at: '2026-12-10T01:00:00Z', content: '记一下，以后构建前先停掉开发服务器' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T01:00:05Z', content: '好的' }
  ], 'transcript.jsonl');
  const samples = join(env.root, 'intents.json');
  writeFileSync(samples, JSON.stringify({ intents: [{ conversationId: conv, at: '2026-12-10T01:00:00Z', text: '记一下，以后构建前先停掉开发服务器' }] }), 'utf8');
  const out = join(env.root, 'out');
  const workDir = join(env.root, 'work');
  const base = ['intents', '--samples', samples, '--out', out, '--app-data-dir', env.appDataDir];
  const first = runReplayCli([...base, '--work-dir', workDir], join(env.root, 'cli-1'));
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /intents: 1\/1 通过/);
  assert.equal(JSON.parse(readFileSync(join(out, 'w1b-replay-intents.json'), 'utf8')).workDir, resolve(workDir));
  const treeBefore = listTree(workDir);
  const resultBefore = statSync(join(out, 'w1b-replay-intents.json')).mtimeMs;
  assert.ok(treeBefore.length > 0, '第一次回放在工作目录里写下了收件箱与状态');

  const second = runReplayCli([...base, '--work-dir', workDir], join(env.root, 'cli-2'));
  assert.equal(second.status, 2, '工作目录不是空目录时拒绝运行');
  assert.match(second.stderr, /--work-dir 不是空目录，拒绝回放/);
  assert.deepEqual(listTree(workDir), treeBefore, '拒绝时工作目录里什么都不写');
  assert.equal(statSync(join(out, 'w1b-replay-intents.json')).mtimeMs, resultBefore, '拒绝时不覆盖上次的结果');
  // recurrence 同样在读样本库之前拒绝
  const rec = runReplayCli(['recurrence', '--snapshot', join(env.root, 'no-such.db'), '--samples', samples, '--out', join(env.root, 'out-rec'), '--app-data-dir', env.appDataDir, '--work-dir', workDir], join(env.root, 'cli-3'));
  assert.equal(rec.status, 2);
  assert.match(rec.stderr, /--work-dir 不是空目录，拒绝回放/);
  assert.equal(existsSync(join(env.root, 'out-rec')), false);

  // 空目录可以用；不传 --work-dir 时每次新建唯一的临时目录
  const emptyDir = join(env.root, 'empty-work');
  mkdirSync(emptyDir, { recursive: true });
  assert.equal(runReplayCli([...base, '--work-dir', emptyDir], join(env.root, 'cli-4')).status, 0);
  const workDirs = [];
  for (const n of [5, 6]) {
    const r = runReplayCli([...base], join(env.root, `cli-${n}`));
    assert.equal(r.status, 0, r.stderr);
    workDirs.push(JSON.parse(readFileSync(join(out, 'w1b-replay-intents.json'), 'utf8')).workDir);
  }
  assert.notEqual(workDirs[0], workDirs[1], '每次新建临时目录');
  for (const d of workDirs) assert.ok(resolve(d).startsWith(resolve(env.root)), '临时工作目录建在本测试的临时目录里');
});
