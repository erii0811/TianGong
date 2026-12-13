import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../src/core/events.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { getEvolutionSummary, insertFrictionSignals, openEvolutionDb, recordWorkspaceMeta } from '../src/core/evolution-store.mjs';
import { scanWorkspaceEvolution, collectClusterEvidence } from '../src/core/evolution-scan.mjs';
import { failedTestFile } from '../src/core/evolution-test-failure.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { updateTiangongConfig, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';

const cid = 'session-late';
const now = Date.now();
const day = 86400_000;
const stopRule = 'stop_require_live_verification';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDataDir = join(root, 'app');
  const dataDir = join(root, 'plugin');
  const a = join(root, 'tool');
  const b = join(root, 'home');
  const log = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
  for (const dir of [a, b, log, dataDir]) mkdirSync(dir, { recursive: true });
  const ah = workspaceHash(a), bh = workspaceHash(b);
  const opts = { appDataDir, dataDir, now, instantMemoryEnabled: false };
  return {
    ...opts, a, b, ah, bh,
    transcript(ts = now) {
      const file = join(log, 'transcript.jsonl');
      const entries = [
        { type: 'USER_INPUT', content: 'LocalMarkerAsk 请核验' },
        { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node check.js', cwd: a } }] },
        { type: 'GENERIC', content: 'Command exited with code 1\nTypeError: LocalMarkerError' },
        { type: 'PLANNER_RESPONSE', content: 'BLOCKED：缺少数据库。LocalMarkerReply' },
        { type: 'USER_INPUT', content: '你又忘了输出结论。' },
        { type: 'USER_INPUT', content: '请记一下，这个仓库先验证再构建。' },
        { type: 'USER_INPUT', content: 'LocalMarkerEnd 继续' }
      ];
      writeFileSync(file, entries.map((e, i) => JSON.stringify({ ts: ts - 20 + i, ...e })).join('\n') + '\n');
      utimesSync(file, new Date(ts), new Date(ts));
      assert.ok(appendEvent({ ts: ts - 16, event: 'Stop', action: 'continue', rule: stopRule,
        conversationId: cid, reason: '缺少数据库。LocalMarkerStop' }, opts));
    },
    summary(pid, ws = '') {
      const conn = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      conn.exec('CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, project_id TEXT, workspace_uris TEXT)');
      conn.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?)').run(cid, pid, ws ? pathToFileURL(ws).href : '');
      conn.close();
    },
    run(delta = 0) { return collectFrictionSignalsOnce({ ...opts, now: now + delta }); },
    query(sql) {
      const conn = openEvolutionDb({ dataDir });
      try { return conn.prepare(sql).all(); } finally { conn.close(); }
    },
    hidden() {
      const ctx = { ...opts, workspaceRoot: a, evidenceLimit: 3 };
      const scan = scanWorkspaceEvolution(ctx);
      const evidence = collectClusterEvidence({ ...ctx, clusterKey: 'degrade_event:missing_database' });
      assert.equal(JSON.stringify([scan, evidence]).includes('LocalMarker'), false);
      assert.equal(getEvolutionSummary({ dataDir, workspaceHash: ah }).signalsBreakdown.evolvePending, 0);
    }
  };
}

for (const kind of ['registered', 'git', 'outside', 'archived']) {
  test('语义线索仅按真实摘要定归属，临时工具目录不暴露上下文 ' + kind, (t) => {
    const f = fixture(t);
    if (kind === 'git') mkdirSync(join(f.a, '.git'));
    else recordWorkspaceMeta(f.ah, { ...f, workspaceRoot: f.a });
    const archived = kind === 'archived';
    if (archived) {
      updateTiangongConfig({ evolve: { projectId: 'evolve-fixture' } }, resolveTiangongHomeForData(f.dataDir));
      f.summary('project-b');
    }
    f.transcript(archived ? now - 2 * day : now);
    const first = f.run();
    assert.equal(first.inserted, 0);
    assert.equal(first.heldSignals, archived ? 1 : 5);
    f.hidden();
    assert.equal(f.run(day).inserted, 0);
    f.hidden();
    if (kind === 'outside') f.summary('outside-of-project');
    else f.summary('project-b', f.b);
    assert.equal(f.run(day + 70_000).inserted, archived ? 1 : 5);
    assert.equal(f.run(day * 2).inserted, 0);
    const rows = f.query('SELECT workspace_hash,signal_type,payload_json FROM friction_signals ORDER BY id');
    assert.equal(rows.length, archived ? 1 : 5);
    assert.ok(rows.every(r => r.workspace_hash === (kind === 'outside' ? '' : f.bh)));
    assert.equal(rows.filter(r => r.signal_type === 'degrade_event').length, archived ? 1 : 2);
    assert.ok(rows.some(r => JSON.parse(r.payload_json).quote?.includes('LocalMarkerStop')));
    f.hidden();
  });
}

function seed(f) {
  const rows = ['degrade_event', 'degrade_event', 'memory_intent', 'user_feedback'].map((signalType, i) => ({
    uid: 'old-' + i, ts: now - 3 * day + i, conversationId: cid, workspaceHash: i === 1 ? '' : f.ah,
    signalType, processed: i % 2, payload: {
      quote: 'LocalMarkerHistory' + i, saved: false, category: 'missing_database', entryHash: 'a'.repeat(64),
      source: i === 1 ? 'stop' : 'transcript'
    }
  }));
  rows.push({ uid: 'manual', signalType: 'user_feedback', conversationId: cid, workspaceHash: f.ah,
    payload: { source: 'manual', quote: '人工记录' }, processed: 1 });
  assert.equal(insertFrictionSignals(rows, f).inserted, 5);
}

test('历史错投未确认先转待判，跨月后保留编号、审阅状态，无重复提案或人工记录迁移', (t) => {
  const f = fixture(t);
  seed(f);
  const before = f.query('SELECT id,uid,processed,payload_json FROM friction_signals ORDER BY id');
  assert.equal(f.run().heldSignals, 4);
  assert.equal(f.run(45 * day).heldSignals, 4);
  assert.equal(f.query('SELECT uid FROM friction_signals')[0].uid, 'manual');
  f.hidden();
  f.summary('proj-b', f.b);
  const res = collectFrictionSignalsOnce({ ...f, instantMemoryEnabled: true, now: now + 46 * day });
  assert.equal(res.heldSignals, 0);
  assert.deepEqual(f.query('SELECT id,uid,processed,payload_json FROM friction_signals ORDER BY id'), before);
  assert.equal(f.query('SELECT count(*) c FROM evolution_inbox')[0].c, 0);
  assert.equal(f.query("SELECT count(*) c FROM friction_signals WHERE workspace_hash = '" + f.bh + "'")[0].c, 4);
  f.hidden();
});

test('历史转移与标志一起提交，失败保留原件；原编号被占用时不覆盖、不丢待判', (t) => {
  const f = fixture(t);
  seed(f);
  f.query("CREATE TRIGGER fail_move BEFORE DELETE ON friction_signals BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.equal(f.run().reason, 'route_recheck_failed');
  assert.equal(f.query('SELECT count(*) c FROM friction_signals')[0].c, 5);
  f.query('DROP TRIGGER fail_move');
  assert.equal(f.run().heldSignals, 4);
  f.query("INSERT INTO friction_signals(id,uid,ts,signal_type) VALUES (1,'unrelated',1,'inject')");
  f.summary('proj-b', f.b);
  assert.equal(f.run().heldSignals, 1);
  assert.equal(f.query('SELECT uid FROM friction_signals WHERE id=1')[0].uid, 'unrelated');
  f.query('DELETE FROM friction_signals WHERE id=1');
  assert.equal(f.run().heldSignals, 0);
  assert.equal(f.query('SELECT uid FROM friction_signals WHERE id=1')[0].uid, 'old-0');
});

test('真实工作区已知时原位纠正，保留手工记录和旧版已确认来源', (t) => {
  const f = fixture(t);
  seed(f);
  const previous = [
    { uid: 'bridge', signalType: 'memory_intent', payload: { source: 'bridge', saved: true, quote: '外部来源' } },
    { uid: 'old-w1', signalType: 'user_feedback', payload: { quote: '早期反馈', saved: false } },
    { uid: 'inject', signalType: 'inject', payload: { channel: 'fixture' } }
  ].map(r => ({ ...r, conversationId: 'unavailable', workspaceHash: f.ah, processed: 1, ts: now }));
  assert.equal(insertFrictionSignals(previous, f).inserted, 3);
  const before = f.query('SELECT id,uid,processed,payload_json FROM friction_signals ORDER BY id');
  f.summary('proj-b', f.b);
  assert.equal(f.run().heldSignals, 0);
  assert.deepEqual(f.query('SELECT id,uid,processed,payload_json FROM friction_signals ORDER BY id'), before);
  assert.deepEqual(f.query('SELECT workspace_hash FROM friction_signals ORDER BY id').map(r => r.workspace_hash),
    [f.bh, f.bh, f.bh, f.bh, f.ah, f.ah, f.ah, f.ah]);
});

test('待判区恢复提交失败保留整批，独立重试不会多写或重建提案', (t) => {
  const f = fixture(t);
  seed(f);
  assert.equal(f.run().heldSignals, 4);
  f.summary('proj-b', f.b);
  f.query("CREATE TRIGGER fail_restore BEFORE DELETE ON evolve_pending_signals BEGIN SELECT RAISE(ABORT,'stop'); END");
  f.run(1);
  assert.equal(f.query('SELECT count(*) n FROM evolve_pending_signals')[0].n, 4);
  assert.equal(f.query('SELECT count(*) n FROM friction_signals')[0].n, 1);
  f.query('DROP TRIGGER fail_restore');
  assert.equal(f.run(2).heldSignals, 0);
  assert.equal(f.run(3).inserted, 0);
  assert.equal(f.query('SELECT count(*) n FROM friction_signals')[0].n, 5);
});

test('相同测试文件的命令和失败行路径相合时保留子包目录，异包同名文件分开', () => {
  for (const pkg of ['a', 'b']) {
    const path = 'packages/' + pkg + '/test/common.test.mjs';
    const command = 'node --test ' + path;
    assert.equal(failedTestFile(command, 'test at /repo/' + path + ':22:3'), path);
    assert.equal(failedTestFile(command, 'Error: early termination'), path);
  }
});
