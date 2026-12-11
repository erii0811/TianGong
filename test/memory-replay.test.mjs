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

import { rebuildMemoryIndex, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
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
  const result = replayRecurrenceDelivery({ sample, memoryId: mem.id, ctx });
  assert.equal(result.totalSessions, 2);
  const main = result.sessions.find((s) => s.kind === 'main');
  assert.equal(main.sessionStartIncludes, true);
  assert.equal(main.reminders[0].located, true);
  assert.equal(main.reminders[0].fired, true);
  assert.ok(main.sessionStartTokens > 0 && main.sessionStartTokens <= 2000);
  const worker = result.sessions.find((s) => s.kind === 'worker');
  assert.equal(worker.parentSwarmAdds, 1);
  assert.equal(worker.parentSwarmAddsIncluding, 1);
  assert.equal(worker.ownDispatchFound, true);
  assert.ok(worker.maxBriefTokens > 0 && worker.maxBriefTokens <= 800);
  assert.equal(result.allPassed, true);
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
  const res = replayMemoryIntents({
    sample: {
      intents: [
        { conversationId: savedConv, at: '2026-12-10T01:00:00Z', text: '记一下：发版说明直接写进发布信息' },
        { conversationId: missedConv, at: '2026-12-10T02:00:00Z', text: '你记一下，以后别把密钥写进日志' }
      ]
    },
    appDataDir: env.appDataDir,
    now: Date.parse('2026-12-11T00:00:00Z')
  });
  assert.equal(res.passed, 2);
  assert.equal(res.results[0].saved, true);
  assert.match(res.results[0].destination, /^project_feedback:project_memory:immediate$/);
  assert.equal(res.results[1].saved, false);
  assert.equal(res.results[1].destination, 'inbox:memory_private');
});
