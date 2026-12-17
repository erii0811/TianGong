import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { appendEvent, getEventsPath } from '../src/core/events.mjs';
import { openEvolutionDb } from '../src/core/evolution-store.mjs';
import {
  collectFrictionSignalsOnce, getFrictionCollectorStatePath, extractTranscriptFrictionSignals,
  readConversationWorkspaceScopes, sanitizeSessionState
} from '../src/core/friction-collector.mjs';
import { updateTiangongConfig, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const cid = 'fixture-outside';
const now = Date.now();
const user = (ts, content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', ts, content });
const reply = (ts, content, tool_calls = []) => ({ type: 'PLANNER_RESPONSE', ts, content, tool_calls });
const call = (ts, command, cwd) => reply(ts, '', [{ name: 'run_command', args: { CommandLine: command, cwd } }]);
const fail = (ts, text) => ({ type: 'GENERIC', ts, content: 'Command exited with code 1\n' + text });

function makeFixture(t, entries) {
  const root = mkdtempSync(join(tmpdir(), 'tg-collect-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDataDir = join(root, 'app');
  const dataDir = join(root, 'plugin');
  const dir = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(dataDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const statePath = getFrictionCollectorStatePath(dataDir);
  return {
    appDataDir, dataDir, statePath,
    collect() { return collectFrictionSignalsOnce({ dataDir, appDataDir, instantMemoryEnabled: false, now }); },
    query(sql) {
      const db = openEvolutionDb({ dataDir });
      try { return db.prepare(sql).all(); } finally { db.close(); }
    }
  };
}

function summaries(f, rows) {
  const db = new DatabaseSync(join(f.appDataDir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT DEFAULT '', project_id TEXT DEFAULT '',
    parent_conversation_id TEXT DEFAULT '', agent_name TEXT DEFAULT '', last_modified_time TEXT DEFAULT '',
    workspace_uris TEXT DEFAULT ''
  )`);
  const add = db.prepare(`INSERT OR REPLACE INTO conversation_summaries
    (conversation_id, project_id, parent_conversation_id, workspace_uris) VALUES (?, ?, ?, ?)`);
  for (const [id, project, parent = '', workspace = ''] of rows) add.run(id, project, parent, workspace);
  db.close();
}

test('AG 明确项目之外的会话不能被永久暂存，也不能按命令工作目录改投项目', (t) => {
  const f = makeFixture(t, [
    user(now - 100, '检查一下'), call(now - 95, 'node ./run.js', tmpdir()), fail(now - 90, 'TypeError: invalid'),
    reply(now - 85, 'BLOCKED：缺少真实入口。'), user(now - 80, '请记一下，后续都先写测试。'),
    user(now - 70, '继续')
  ]);
  updateTiangongConfig({ evolve: { projectId: 'evolve-synthetic' } }, resolveTiangongHomeForData(f.dataDir));
  summaries(f, [[cid, 'outside-of-project']]);
  assert.equal(f.collect().inserted, 3);
  const rows = f.query('SELECT signal_type,workspace_hash FROM friction_signals ORDER BY id');
  assert.deepEqual(rows.map(r => r.signal_type), ['cmd_fail', 'degrade_event', 'memory_intent']);
  assert.ok(rows.every(r => r.workspace_hash === ''));
});

test('无工作区只接受同号完整父链；断链、异项目、成环、常规项目缺 URI 继续等待', (t) => {
  const f = makeFixture(t, [reply(now - 10, 'BLOCKED：缺少真实入口。')]);
  const outside = 'outside-of-project';
  const uri = pathToFileURL(f.appDataDir).href;
  const rows = [
    [cid, outside, 'late-parent'], ['mixed', outside, 'other'], ['other', 'project-other', '', uri],
    ['cycle', outside, 'cycle'], ['normal', 'normal-project'], ['attached', outside, '', uri]
  ];
  summaries(f, rows);
  const scopes = readConversationWorkspaceScopes(rows.map(r => r[0]), f);
  assert.deepEqual([cid, 'mixed', 'cycle', 'normal'].map(id => scopes.get(id).pending), [true, true, true, true]);
  assert.equal(scopes.get('attached').workspaceHash, workspaceHash(f.appDataDir));
  assert.equal(f.collect().inserted, 0);
  assert.equal(JSON.parse(readFileSync(f.statePath)).sessions[cid].evolvePending.reason, 'workspace_gap');
  summaries(f, [['late-parent', outside]]);
  assert.equal(f.collect().inserted, 1);
  const row = f.query('SELECT workspace_hash, payload_json FROM friction_signals')[0];
  assert.equal(row.workspace_hash, '');
  assert.equal(JSON.parse(row.payload_json).isChild, true);
  assert.equal(JSON.parse(row.payload_json).parentConversationId, 'late-parent');
  summaries(f, [[cid, 'project-other', '', uri]]);
  assert.equal(readConversationWorkspaceScopes([cid], f).get(cid).workspaceHash, workspaceHash(f.appDataDir));
  const later = collectFrictionSignalsOnce({ ...f, now: now + 7 * 3600_000 });
  assert.equal(later.backfilledWorkspaceSignals, 1);
  assert.equal(f.query('SELECT workspace_hash FROM friction_signals')[0].workspace_hash, workspaceHash(f.appDataDir));
});

test('旧版事件进度回读一次，Stop 上文选事件发生前的最近一条，写库失败可重试', (t) => {
  const first = '已复查第一组';
  const f = makeFixture(t, [reply(now - 10, first), reply(now - 1, '更晚的结束语')]);
  summaries(f, [[cid, 'outside-of-project']]);
  appendEvent({ ts: now - 5, event: 'Stop', rule: 'stop_require_daily_review', action: 'continue',
    conversationId: cid, reason: '还需要独立审查' }, f);
  writeFileSync(f.statePath, JSON.stringify({ version: 3, eventsOffset: readFileSync(join(f.dataDir, 'events.jsonl')).length }));
  f.query("CREATE TRIGGER force_fail BEFORE INSERT ON friction_signals BEGIN SELECT RAISE(ABORT,'test failure'); END");
  assert.equal(f.collect().ok, false);
  assert.equal(JSON.parse(readFileSync(f.statePath)).version, 3);
  f.query('DROP TRIGGER force_fail');
  assert.equal(f.collect().inserted, 1);
  assert.equal(f.collect().signalsByType.degrade_event, 0);
  const payload = JSON.parse(f.query('SELECT payload_json FROM friction_signals')[0].payload_json);
  assert.equal(payload.contextSummary, first);
});

test('收尾后段的降级说明应出现在脱敏引文，不截成开头已通过的部分', () => {
  const [s] = extractTranscriptFrictionSignals([
    reply(1, '已完成验证。'.repeat(200) + '\nBLOCKED：缺少数据库，未能完成实机验证。')
  ], sanitizeSessionState({}, cid), { conversationId: cid });
  assert.equal(s.target, 'missing_database');
  assert.match(s.payload.quote, /BLOCKED/);
});

test('混合命令里前置构建或 Shell 先失败时，不能仅凭后段出现测试命令改写原类别', () => {
  const rows = extractTranscriptFrictionSignals([
    call(1, 'dotnet build && dotnet test'), fail(2, 'error CS1001: identifier expected'),
    call(3, 'npm run build && npm test'), fail(4, 'ParserError: invalid shell input'),
    call(5, 'dotnet test'), fail(6, 'error CS1001: identifier expected'),
    call(7, 'npm run build && npm test'), fail(8, 'FAIL tests/output.spec.js\nTypeError: invalid'),
    call(9, 'test -e index.html'), fail(10, 'not found')
  ], sanitizeSessionState({}, cid), { conversationId: cid });
  assert.deepEqual(rows.map(r => r.payload.category), ['build_error', 'pwsh_parser_error', 'test_failure', 'test_failure']);
});

test('超过 2 KiB 的事件首行等长轮转也重读，长口令在入库和保存进度前清理', (t) => {
  const f = makeFixture(t, [user(now - 10, '准备核验')]);
  summaries(f, [[cid, 'outside-of-project']]);
  const marker = 'SecretSample012'.repeat(80);
  const event = n => ({
    event: 'Stop', ts: now, conversationId: cid, id: 'roll-' + n, action: 'continue',
    target: 'demo/'.repeat(600), reason: '缺少数据库。 sqlcmd -P ' + marker,
    rule: 'stop_require_live_verification'
  });
  const file = getEventsPath(f.dataDir);
  const store = n => writeFileSync(file, JSON.stringify(event(n)) + '\n');
  store(1);
  assert.equal(f.collect().inserted, 1);
  store(2);
  assert.equal(f.collect().inserted, 1);
  assert.equal(f.collect().inserted, 0);
  const rows = f.query('SELECT * FROM friction_signals');
  assert.equal(rows.length, 2);
  assert.equal((JSON.stringify(rows) + readFileSync(f.statePath, 'utf8')).includes('SecretSample012'), false);
});
