import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, toNamespacedPath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  getProjectMemoryById, listMemoryEvents, rebuildMemoryIndex, recordMemoryEvents, recordMemoryHits,
  updateMemoryContent, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { runMemoryAttribution } from '../src/core/memory-attribution.mjs';
import { runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  evaluateMemoryDeliveryPreInvocation, applyMemoryDeliveryPreToolUse
} from '../src/modules/quota-guard/memory-delivery.mjs';

const at = n => Date.parse('2026-06-08T12:00:00Z') + n * 1000;
const response = (n, content, tool_calls = []) => ({ type: 'PLANNER_RESPONSE', ts: at(n), content, tool_calls });
const user = n => ({ type: 'USER_INPUT', ts: at(n), source: 'USER_EXPLICIT', content: '请继续执行' });
const run = { name: 'run_command', args: { CommandLine: 'node -e "1"' } };
const result = (n, content) => ({ type: 'GENERIC', ts: at(n), content });
const done = response(10, '已完成');
const success = [user(1), response(3, '', [run]), result(4, 'Command exited with code 0'), done];

function fixture(t, patch = {}) {
  const dir = mkdtempSync(join(process.env.TIANGONG_HOME, 'ledger-fix-'));
  const folder = name => mkdirSync(join(dir, name), { recursive: true });
  const dataDir = folder('data'), appDataDir = folder('ag'), workspaceRoot = folder('repo');
  const home = resolveTiangongHomeForData(dataDir);
  const hash = workspaceHash(workspaceRoot);
  const ctx = { dataDir, appDataDir, workspaceRoot, workspaceRoots: new Map([[hash, workspaceRoot]]), now: at(3600) };
  const summaries = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    summaries.close();
    rmSync(dir, { recursive: true, force: true });
  });
  summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, last_modified_time TEXT)');
  const { id } = upsertProjectMemory({
    workspaceHash: hash, scope: 'project_private', title: '合成项目约定', guidance: '执行前请核实环境',
    memoryType: 'project', tier: 'T2', commands: ['node -e'], ...patch
  }, { ...ctx, now: at(0) });
  assert.ok(id);
  function session(cid, lines, { project = 'ordinary', root = workspaceRoot, parent = '', last = 20 } = {}) {
    summaries.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?,?,?)')
      .run(cid, parent, pathToFileURL(root).href, project, 'CASCADE_RUN_STATUS_IDLE', new Date(at(last)).toISOString());
    const logs = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), lines.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  function deliver(conversationId, n = 2, channel = 'session_start', root = workspaceRoot) {
    recordMemoryEvents([{
      eventType: 'delivered', ts: at(n), workspaceHash: workspaceHash(root), memoryId: id, conversationId, channel
    }], ctx);
  }
  function attribute() {
    const result = runMemoryAttribution(ctx);
    assert.equal(result.ok, true);
    return result;
  }
  function adjust() {
    const decision = runMemoryHealthAdjustment(ctx);
    assert.equal(decision.ok && !decision.skipped, true);
    return getProjectMemoryById(id, ctx);
  }
  const events = () => listMemoryEvents(id, ctx).filter(e => e.detail.source === 'attribution').reverse();
  return { ctx, home, hash, id, session, deliver, attribute, adjust, events };
}

test('开局送达后执行相关命令，执行后提醒不计误送，日调保留命令触发器', t => {
  const f = fixture(t);
  rebuildMemoryIndex(f.hash, f.ctx);
  const hook = n => ({
    ...f.ctx, now: at(n), perfNow: () => 0, agConfigRoot: join(f.ctx.appDataDir, 'config'),
    settings: { enabled: true, modules: { quotaGuard: { enabled: true, evolution: { enabled: true, memoryRecallEnabled: true } } } }
  });
  for (let i = 0; i < 5; i++) {
    const cid = 'after-' + i;
    const base = { conversationId: cid, rootConversationId: cid, workspacePaths: [f.ctx.workspaceRoot], lastUserInput: user(1).content };
    f.session(cid, success);
    evaluateMemoryDeliveryPreInvocation({ ...base, invocationNum: 0, initialNumSteps: 1 }, hook(2));
    applyMemoryDeliveryPreToolUse({ ...base, toolCall: run }, hook(3));
    evaluateMemoryDeliveryPreInvocation({ ...base, invocationNum: 1, initialNumSteps: 4 }, hook(5));
  }
  collectFrictionSignalsOnce(f.ctx);
  const deliveries = listMemoryEvents(f.id, f.ctx).filter(e => e.eventType === 'delivered');
  assert.equal(deliveries.filter(e => e.channel === 'session_start').length, 5);
  assert.equal(deliveries.filter(e => e.channel === 'context_reminder').length, 5);
  f.attribute();
  const next = f.adjust();
  assert.equal(f.events().filter(e => e.eventType === 'held').length, 5);
  assert.equal(f.events().filter(e => e.eventType === 'misdelivered').length, 0);
  assert.equal(next.health, 'effective');
  assert.equal(next.tier, 'T2');
  assert.deepEqual(next.commands, ['node -e']);
});

test('首次送达晚于相关操作不记用到或误送，迟到的转录能撤销误送，无关提醒保留', t => {
  const f = fixture(t);
  for (const cid of ['early', 'late', 'irrelevant', 'failed']) {
    f.session(cid, cid === 'early' ? success : [user(1), done]);
    f.deliver(cid, 5, 'context_reminder');
  }
  f.session('failed', [user(1), response(3, '', [run]), result(4, 'Command exited with code 1\nSyntaxError: invalid input'), done]);
  collectFrictionSignalsOnce(f.ctx);
  f.attribute();
  f.session('late', success);
  const update = f.attribute();
  assert.equal(update.removed, 1);
  assert.deepEqual(f.events().map(e => [e.conversationId, e.eventType]), [['failed', 'missed'], ['irrelevant', 'misdelivered']]);
  assert.equal(f.attribute().inserted, 0);
});

test('提炼会话及父链、sender 子会话排除，归属未决不作结论，补齐普通项目后才归因', t => {
  const f = fixture(t, { scope: 'global', workspaceHash: '' });
  const project = 'evolve-only';
  assert.equal(updateTiangongConfig({ evolve: { projectId: project } }, f.home).ok, true);
  const parent = '11111111-1111-4111-8111-111111111111';
  f.session(parent, success, { project, root: f.home });
  f.session('child', success, { project: '', parent, root: f.home });
  f.session('sender', [{ type: 'SYSTEM_MESSAGE', ts: at(1), content: 'sender=' + parent }, ...success], { project: '' });
  f.session('pending', success, { project: '', parent: 'not-yet-known', root: f.home });
  for (const cid of [parent, 'child', 'pending']) f.deliver(cid, 2, 'session_start', f.home);
  f.deliver('sender');
  assert.equal(collectFrictionSignalsOnce(f.ctx).scannedSessions, 0);
  f.attribute();
  assert.deepEqual(f.events(), []);
  assert.equal(f.adjust().health, 'observing');
  f.session('pending', success, { project: 'ordinary', root: f.home });
  assert.equal(collectFrictionSignalsOnce(f.ctx).scannedSessions, 1);
  f.attribute();
  assert.deepEqual(f.events().map(e => [e.conversationId, e.eventType]), [['pending', 'used'], ['pending', 'held']]);
});

test('项目编号尚未到达，天工目录的扩展路径与摘要 URI 指向相同位置时继续待判', t => {
  const f = fixture(t, { scope: 'global', workspaceHash: '' });
  f.ctx.dataDir = toNamespacedPath(f.ctx.dataDir);
  assert.equal(updateTiangongConfig({ evolve: { projectId: 'evolve-only' } }, f.home).ok, true);
  f.session('pending', success, { project: '', root: f.home });
  f.deliver('pending', 2, 'session_start', f.home);
  assert.equal(collectFrictionSignalsOnce(f.ctx).scannedSessions, 0);
  f.attribute();
  assert.deepEqual(f.events(), []);
});

test('提炼项目编号格式异常时等待，摘要确认提炼后只撤回派生结论', t => {
  const f = fixture(t);
  f.session('recheck', success);
  f.deliver('recheck');
  assert.equal(updateTiangongConfig({ evolve: { projectId: 'short' } }, f.home).ok, true);
  f.attribute();
  assert.deepEqual(f.events(), []);
  const project = 'evolve-only';
  assert.equal(updateTiangongConfig({ evolve: { projectId: project } }, f.home).ok, true);
  f.attribute();
  assert.deepEqual(f.events().map(e => e.eventType), ['used', 'held']);
  f.session('recheck', success, { project });
  assert.equal(f.attribute().removed, 2);
  assert.deepEqual(f.events(), []);
  assert.equal(listMemoryEvents(f.id, f.ctx).filter(e => e.eventType === 'delivered').length, 1);
  assert.equal(f.attribute().removed, 0);
});

test('会话续写出现非零退出、拒绝和缺回执时，分轮与单轮归因一致，撤销旧守住', t => {
  for (const phased of [true, false]) {
    const f = fixture(t);
    const tails = [[result(4003, 'Command exited with code 1')], [result(4003, 'Tool call denied')], []];
    for (const i of tails.keys()) {
      f.deliver('again-' + i);
      if (phased) f.session('again-' + i, success);
    }
    if (phased) {
      collectFrictionSignalsOnce(f.ctx);
      f.attribute();
      assert.equal(f.events().filter(e => e.eventType === 'held').length, 3);
    }
    for (const [i, results] of tails.entries()) {
      f.session('again-' + i, [...success, user(4001), response(4002, '', [run]), ...results, response(4004, '待核对')], { last: 4020 });
    }
    f.ctx.now = at(6000);
    assert.equal(collectFrictionSignalsOnce(f.ctx).signalsByType.cmd_fail, 0);
    const r = f.attribute();
    assert.equal(r.removed, phased ? 3 : 0);
    assert.deepEqual(f.events().map(e => e.eventType), ['used', 'used', 'used']);
    assert.equal(f.adjust().health, 'observing');
    assert.deepEqual(f.attribute(), { ok: true, inserted: 0, updated: 0, removed: 0, attributed: 0 });
  }
});

test('正文修订后重新核验相同事实，仍失效保留过时，日调与重复归因均不重复记账', t => {
  const f = fixture(t, { sourceEvidence: { facts: [{ file: 'settings.json' }, { file: 'rules.txt' }] } });
  writeFileSync(join(f.ctx.workspaceRoot, 'rules.txt'), 'ok');
  assert.equal(f.attribute().inserted, 2);
  assert.equal(f.adjust().health, 'outdated');
  assert.equal(recordMemoryHits([f.id], { ...f.ctx, now: at(3650) }).updated, 1);
  f.ctx.now = at(3700);
  assert.equal(f.attribute().inserted, 0);
  assert.equal(updateMemoryContent(f.id, { body: '更新的合成正文' }, { ...f.ctx, actor: 'panel' }).ok, true);
  f.ctx.now = at(90000);
  f.attribute();
  assert.equal(f.adjust().health, 'outdated');
  assert.deepEqual(f.events().filter(e => e.ts === at(90000)).map(e => e.eventType).sort(), ['anchor_broken', 'anchor_verified']);
  f.ctx.now = at(90100);
  assert.equal(f.attribute().inserted, 0);
  writeFileSync(join(f.ctx.workspaceRoot, 'settings.json'), '{}');
  f.ctx.now = at(176400);
  assert.equal(f.attribute().inserted, 1);
  assert.equal(f.adjust().health, 'observing');
});
