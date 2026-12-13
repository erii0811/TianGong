import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { computeErrorFingerprint } from '../src/core/error-fingerprint.mjs';
import { legacy0223InsertSignals, legacy0223UpsertMemory, openLegacy0223Db } from './helpers/legacy-0223-db.mjs';

const script = fileURLToPath(new URL('../scripts/replay-memory-evolution.mjs', import.meta.url));
const day = 86400000;
const start = Date.parse('2025-03-19T11:17:00Z');
const command = 'python -c "print(\\"ok\\""';
const error = 'Command exited with code 1.\nSyntaxError: unexpected EOF while parsing';
const fingerprint = computeErrorFingerprint(error);
const credential = 'OnlySynthetic' + '97531';
const key = n => 'aeaeaeae-bbbb-4555-8888-' + String(n).padStart(12, '0');

function fixture(t, { later = false, dispatch = true, forward = false, olderWorker = false, inProgress = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-history-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const source = join(dir, 'source');
  const ag = join(dir, 'ag');
  mkdirSync(ag);
  const id = legacy0223UpsertMemory(source, {
    title: 'PowerShell 行内脚本转义', scope: 'global', nowMs: start, category: 'powershell_cli',
    keywords: ['powershell', 'SyntaxError'], guidance: '这里使用脚本文件'
  });
  const db = openLegacy0223Db(source);
  db.prepare("UPDATE project_memories SET error_signatures_json=? WHERE id=?").run(JSON.stringify([fingerprint]), id);
  db.close();
  const summaries = new DatabaseSync(join(ag, 'conversation_summaries.db'));
  summaries.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,agent_name TEXT,parent_conversation_id TEXT)');
  const sample = { memory: { id, createdMs: start }, events: [] };
  const pool = { sessions: [] };
  const signals = [];
  const add = (i, delta, type = 'cmd_fail') => {
    const ts = start + delta;
    const conversationId = key(i);
    const payload = type === 'cmd_fail' ? { errorSummary: error, command, exitCode: 1 } : { ids: [id] };
    signals.push({ uid: 'entry-' + signals.length, conversationId, ts, signalType: type, payload, fingerprint, processed: 1 });
    if (type === 'cmd_fail' && delta > 0) {
      sample.events.push({
        signalId: signals.length, at: new Date(ts).toISOString(), conversationId,
        childSession: i === 3 || (forward && i >= 4), workspaceHash: '', category: 'inline_script_syntax', command
      });
    }
  };
  add(0, -1000);
  signals[0].payload.note = 'DB_PASSWORD=' + credential;
  add(1, 9000, 'memory_hit');
  add(1, 10000);
  add(1, 15000);
  add(2, 20000);
  add(2, 20000, 'memory_hit');
  add(3, 30000);
  if (forward) { add(4, 50000); add(5, 60000); }
  if (later) { add(4, day + 10000); add(5, day + 30000); }
  legacy0223InsertSignals(source, signals);
  for (let i = 1; i <= (later || forward ? 5 : 3); ++i) {
    const offset = start + (i > 3 ? forward ? 40000 : day : 0);
    const entered = i === 3 && !olderWorker ? 3000 : 1000;
    const rows = [{ ts: inProgress && i > 3 ? start + 1000 : offset + entered, type: 'USER_INPUT', content: '操作' }];
    if (i === 1 && dispatch) rows.push({
      ts: offset + 2000, type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'unit', brief: '校验' } }]
    });
    for (const s of signals.filter(s => s.conversationId === key(i) && s.signalType === 'cmd_fail')) {
      rows.push({ type: 'PLANNER_RESPONSE', ts: s.ts - 500, tool_calls: [{ name: 'run_command', args: { CommandLine: command } }] });
      rows.push({ type: 'GENERIC', ts: s.ts, content: i === 2 && !forward ? 'Command exited with code 0.' : error });
    }
    if (forward && i === 1) rows.push({
      ts: start + 40000, type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'review', n: 2, brief: '校验' } }]
    });
    const agent = i === 3 ? 'unit' : forward && i > 3 ? 'review-' + (i - 3) : '';
    summaries.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run(key(i), agent, agent ? key(1) : '');
    const logs = join(ag, 'brain', key(i), '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript_full.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    pool.sessions.push({ conversationId: key(i), entries: rows });
  }
  summaries.close();
  const snapshot = join(source, 'db', 'evolution.db');
  const samples = join(dir, 'input.json');
  pool.sessions.push({ conversationId: key(0), entries: [{ ts: start - day, type: 'GENERIC', content: '' }] });
  const poolPath = join(dir, 'pool.json');
  writeFileSync(poolPath, JSON.stringify(pool));
  const out = join(dir, 'run');
  const original = readFileSync(snapshot);
  return {
    sample, out,
    run(status, extra = []) {
      writeFileSync(samples, JSON.stringify(sample));
      const proc = spawnSync(process.execPath, [script, '--snapshot', snapshot, '--samples', samples, '--app-data-dir', ag,
        '--pool', poolPath, '--out', out, ...extra], {
        encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir, TIANGONG_HOME: join(dir, 'home'),
          APPDATA: join(dir, 'roam'), LOCALAPPDATA: join(dir, 'local'), PLUGIN_DATA: join(dir, 'data'), CLAUDE_CONFIG_DIR: join(dir, 'absent') }
      });
      assert.equal(proc.status, status, proc.stderr + proc.stdout);
      assert.deepEqual(readFileSync(snapshot), original);
      if (status === 2) return;
      const result = readFileSync(join(out, 'report.json'), 'utf8');
      for (const text of [key(1), command, dir, '行内脚本转义']) assert.ok(!result.includes(text));
      return JSON.parse(result);
    }
  };
}

test('逐个切分穷举，只有实际部署后的派工才计入后段，保留原日程的失败', t => {
  const report = fixture(t, { forward: true }).run(1, ['--forward']);
  assert.equal(report.acceptance.bothHealthStates, false);
  const { runs, eligible, passed } = report.forward;
  assert.equal(runs.length, 6);
  assert.equal(eligible, 1);
  assert.equal(passed, true);
  const split = runs[3];
  assert.equal(split.firstTick, start + 30000);
  assert.equal(split.priorMissed, 2);
  assert.equal(split.futureWorkers, 2);
  assert.equal(split.verifiedWorkers, 2);
  assert.deepEqual(split.report.timeline.map(d => d.health), ['under_delivered', 'not_holding']);
  assert.deepEqual(split.report.timeline.map(d => d.ts), [split.firstTick, split.firstTick + day]);
  assert.deepEqual(split.report.rows.map(r => r.event), ['failed','failed','missed','missed','failed','failed']);
  assert.equal(runs[4].futureWorkers, 0);
  const none = fixture(t).run(1, ['--forward']);
  assert.equal(none.forward.eligible, 0);
  assert.equal(none.forward.passed, false);
});

test('逐笔核对旧命中，保留转录差异，同刻不算提前送达，按会话数判断健康', t => {
  const env = fixture(t);
  const report = env.run(1);
  assert.deepEqual(report.observed.rows.map(r => r.event), ['failed', 'failed', 'missed', 'missed']);
  assert.deepEqual(report.observed.rows.map(r => r.confirmed), [true, true, false, true]);
  assert.equal(report.observed.failedSessions, 1);
  assert.equal(report.observed.missedSessions, 2);
  assert.equal(report.observed.rows[0].channel, 'memory_hit');
  assert.equal(report.observed.rows[3].child, true);
  assert.equal(report.observed.deployAfter, null);
  assert.equal(report.scheduled.timeline[0].ts, start + day);
  assert.equal(report.scheduled.deployAfter, start + day);
  assert.equal(report.scheduled.timeline[0].health, 'under_delivered');
  assert.equal(report.scheduled.timeline[0].beyondWindow, true);
  assert.deepEqual(report.scheduled.rows, report.observed.rows);
  assert.equal(report.scheduled.audit.length, 1);
  assert.ok(report.scheduled.audit.every(a => a.logged && a.visible && a.rolledBack && a.restored));
  assert.equal(report.counterfactual.rows[3].channel, 'dispatch_brief');
  assert.ok(report.acceptance.attribution);
  assert.equal(report.counterfactual.rows[3].history[0].verified, true);
  assert.equal(report.counterfactual.rows[3].history[0].via, 'PreToolUse');
  assert.equal(report.counterfactual.rows[3].commandHook.reason, 'parent_dispatch_only');
  assert.equal(report.counterfactual.rows[0].commandHook.executed, true);
  assert.equal(report.counterfactual.rows[0].history[0].via, 'PreInvocation');
  assert.equal(report.counterfactual.rows[2].commandHook.reason, 'no_matching_failure');
  assert.equal(report.counterfactual.initialHealth, report.scheduled.timeline.at(-1).health);
  assert.ok(report.triggers.added.every(t => t.createdMs === report.counterfactual.trainedAt));
  assert.equal(report.counterfactual.rows[0].channel, 'session_start');
  assert.equal(report.counterfactual.failedSessions, 3);
  assert.equal(report.counterfactual.rows[0].wouldBlock, true);
  assert.equal(report.counterfactual.rows[3].wouldBlock, false);
  assert.equal(report.counterfactual.timeline[0].health, 'not_holding');
  assert.equal(report.acceptance.bothHealthStates, false);
  assert.equal(report.calibration.calls, 4);
  assert.equal(report.calibration.matched, 4);
  assert.equal(report.calibration.matchedSessions, 3);
  assert.equal(report.calibration.all.failures, 3);
  for (const file of readdirSync(env.out, { withFileTypes: true, recursive: true })) {
    if (file.isFile()) assert.equal(readFileSync(join(file.parentPath, file.name)).includes(credential), false);
  }
  env.run(2);
});

test('转录早于派工的旧 worker 不认领后续同名补注', t => {
  const report = fixture(t, { olderWorker: true }).run(1);
  assert.equal(report.counterfactual.rows[3].event, 'missed');
  assert.equal(report.counterfactual.rows[3].channel, null);
});

test('旧信号缺 commandTs 时按转录核实动作，不能用同刻的命令提醒认领更晚的报错', t => {
  const report = fixture(t, { later: true, dispatch: false, inProgress: true }).run(1);
  for (const row of report.scheduled.rows.slice(4)) {
    assert.equal(row.confirmed, true);
    assert.equal(row.wouldBlock, true);
    assert.equal(row.event, 'missed');
    assert.equal(row.actionMs, row.ts - 500);
    assert.equal(row.correct, true);
    assert.equal(row.channel, null);
  }
});

test('下一天才使用调整后的送达，worker 不能靠主会话或自己的 Hook 获得送达', t => {
  const report = fixture(t, { later: true, dispatch: false }).run(0);
  assert.equal(report.counterfactual.rows[3].event, 'missed');
  assert.equal(report.observed.failedSessions, 1);
  assert.equal(report.scheduled.failedSessions, 3);
  assert.equal(report.scheduled.rows[4].channel, 'session_start');
  assert.equal(report.scheduled.rows[3].event, 'missed');
  assert.equal(report.acceptance.bothHealthStates, true);
  assert.equal(report.scheduled.indexVerified, true);
  assert.equal(report.triggers.beforeCommand, report.total);
  assert.ok(report.triggers.added.every(t => t.signalIds.length && t.eventIds.length));
  assert.deepEqual(report.scheduled.timeline.map(t => t.ts), [start + day, start + day * 2]);
});

test('拒绝缺失的信号、重复认领、篡改的采纳时间、会话或摘要关系和样本总数', t => {
  for (const change of [
    s => { s.events[0].signalId = 999; },
    s => { s.events.push(s.events[0]); },
    s => { s.memory.createdMs += 1; },
    s => { s.events[0].conversationId = key(2); },
    s => { s.events[0].command += 'extra'; },
    s => { s.events[0].childSession = true; },
    s => { s.total = 999; }
  ]) {
    const env = fixture(t);
    change(env.sample);
    env.run(2);
  }
});
