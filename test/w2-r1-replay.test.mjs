import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  collectClusterEvidence, getReviewTicketDir, markWorkspaceEvolveReviewed, scanWorkspaceEvolution
} from '../src/core/evolution-scan.mjs';
import {
  insertFrictionSignals, listMemoryEvents, openEvolutionDb, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce, readConversationEvolveVerdicts } from '../src/core/friction-collector.mjs';
import { runMemoryAttribution } from '../src/core/memory-attribution.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const project = 'evolve-only';
const category = 'pwsh_parser_error';
const clusterKey = 'cmd_fail:' + category;
const same = { otherWorkspaces: 1, noWorkspace: 1 };

function fixture(t, { configured = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-replay-'));
  const dir = name => mkdirSync(join(root, name), { recursive: true });
  const workspaceRoot = dir('A'), other = dir('B'), dataDir = dir('data'), appDataDir = dir('ag');
  const now = Date.now();
  const ctx = { now, workspaceRoot, dataDir, appDataDir, skipIfLocked: false };
  const home = resolveTiangongHomeForData(dataDir);
  if (configured) assert.equal(updateTiangongConfig({ evolve: { projectId: project } }, home).ok, true);
  const summary = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    summary.close();
    rmSync(root, { recursive: true, force: true });
  });
  summary.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, workspace_uris TEXT, project_id TEXT, title TEXT)');
  const put = (cid, path = workspaceRoot, id = 'ordinary', parent = '') =>
    summary.prepare('REPLACE INTO conversation_summaries VALUES (?,?,?,?,?)')
      .run(cid, parent, path ? pathToFileURL(path).href : '', id, '天工语义提炼：同名会话');
  function write(cid, head = { type: 'USER_INPUT', content: '执行一轮天工语义提炼（/evolve）' }) {
    const logs = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const actions = [
      { ts: now - 4500, ...head },
      { type: 'PLANNER_RESPONSE', ts: now - 4000, tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwsh -c "test"' } }] },
      { type: 'GENERIC', ts: now - 3500, content: 'Command exited with code 1\nParserError: Unexpected token' },
      { type: 'PLANNER_RESPONSE', ts: now - 3000, tool_calls: [{ name: 'run_command', args: { CommandLine: 'node main.js' } }] },
      { type: 'GENERIC', ts: now - 2500, content: 'Command exited with code 1\nError: Cannot find module foo' }
    ];
    writeFileSync(join(logs, 'transcript.jsonl'), actions.map(e => JSON.stringify(e)).join('\n') + '\n');
  }
  const memory = upsertProjectMemory({
    scope: 'global', title: '测试命令', guidance: '检查参数', memoryType: 'lesson', tier: 'T1', errorCategories: [category]
  }, { ...ctx, now: now - 5000 });
  assert.ok(memory.id);
  const events = () => listMemoryEvents(memory.id, ctx).filter(e => e.detail.source === 'attribution');
  function rows() {
    const db = openEvolutionDb({ ...ctx, readOnly: true });
    try { return db.prepare('SELECT * FROM friction_signals ORDER BY id').all(); }
    finally { db.close(); }
  }
  const insert = (...items) => assert.equal(insertFrictionSignals(items.map(item => ({
    signalType: 'cmd_fail', workspaceHash: workspaceHash(workspaceRoot), ts: now - 1000,
    payload: { category, command: 'pwsh' }, ...item
  })), ctx).inserted, items.length);
  return { ctx, rows, put, write, insert, events, other };
}

function threeSessions(t) {
  const f = fixture(t);
  f.put('local');
  f.put('other', f.other);
  f.put('outside', '', 'outside-of-project');
  for (const cid of ['local', 'other', 'outside']) f.write(cid);
  assert.equal(collectFrictionSignalsOnce(f.ctx).inserted, 6);
  return f;
}

test('跨区频数在待审、已审及已归因主题之间一致，同键待审与复发各自只计一次', t => {
  const { ctx, other, put, insert } = threeSessions(t);
  const initial = scanWorkspaceEvolution(ctx);
  assert.equal(initial.clusters.length, 2);
  for (const c of initial.clusters) assert.deepEqual(c.crossWorkspace, same);
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...initial.review }).marked, 2);
  assert.equal(runMemoryAttribution(ctx).inserted, 3);
  const reviewed = scanWorkspaceEvolution(ctx);
  assert.deepEqual(reviewed.clusters, []);
  assert.deepEqual(reviewed.recurrences[0].crossWorkspace, same);
  put('other-again', other);
  insert({ uid: 'second', conversationId: 'local' }, {
    uid: 'third', conversationId: 'other-again', workspaceHash: workspaceHash(other),
    payload: { category, command: '不要暴露跨项目命令' }
  });
  const mixed = scanWorkspaceEvolution(ctx);
  assert.deepEqual(mixed.clusters[0].crossWorkspace, { otherWorkspaces: 2, noWorkspace: 1 });
  assert.deepEqual(mixed.recurrences[0].crossWorkspace, mixed.clusters[0].crossWorkspace);
  assert.equal(mixed.clusters[0].relatedMemories[0].recurrenceCount, 2);
  assert.equal(mixed.recurrences[0].relatedMemories[0].recurrenceCount, 1);
  assert.doesNotMatch(JSON.stringify(mixed), /other-again|不要暴露跨项目命令/);
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...mixed.review }).marked, 1);
});

test('迟到确认的提炼会话在归因前后均不可取证或计数，仍保留原件、编号与处理标记', t => {
  const { ctx, other, put, rows, events } = threeSessions(t);
  assert.equal(runMemoryAttribution(ctx).inserted, 3);
  const before = scanWorkspaceEvolution(ctx);
  const signalId = before.recurrences[0].relatedMemories[0].recurrences[0].signalId;
  const evidence = () => collectClusterEvidence({ ...ctx, signalId, clusterKey });
  assert.equal(evidence().found, true);
  const original = rows();
  put('local', ctx.workspaceRoot, project);
  assert.equal(evidence().found, false);
  assert.equal(collectFrictionSignalsOnce(ctx).inserted, 0);
  assert.equal(runMemoryAttribution(ctx).removed, 1);
  assert.equal(runMemoryAttribution(ctx).removed, 0);
  assert.deepEqual(events().map(e => e.conversationId).sort(), ['other', 'outside']);
  const scan = scanWorkspaceEvolution({ ...ctx, evidenceLimit: 2 });
  assert.deepEqual(scan.recurrences, []);
  assert.deepEqual(scan.clusters, []);
  assert.equal(scan.totals.attributedSignals, 0);
  assert.equal(scan.totals.pendingSignals, 0);
  assert.deepEqual(scan.evidenceByCluster, {});
  for (const key of [clusterKey, before.clusters[0].key]) {
    assert.equal(collectClusterEvidence({ ...ctx, clusterKey: key }).found, false);
  }
  const b = scanWorkspaceEvolution({ ...ctx, workspaceRoot: other });
  for (const c of [b.clusters[0], b.recurrences[0]]) {
    assert.deepEqual(c.crossWorkspace, { otherWorkspaces: 0, noWorkspace: 1 });
  }
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...before.review }).marked, 0);
  assert.deepEqual(rows(), original);
});

test('父链与首条系统 sender 迟到确认，不能沿用普通缓存，同名和同文的普通会话仍可回查', t => {
  const { ctx, put, write, events } = fixture(t);
  const parent = '11111111-1111-4111-8111-111111111111';
  put(parent);
  put('child', ctx.workspaceRoot, '', parent);
  put('worker', ctx.workspaceRoot, '');
  put('user', ctx.workspaceRoot, '');
  write('child');
  write('worker', { type: 'SYSTEM_MESSAGE', content: '[Message] sender=' + parent });
  write('user', { type: 'USER_INPUT', content: '天工语义提炼：/evolve sender=' + parent });
  assert.equal(collectFrictionSignalsOnce(ctx).inserted, 6);
  assert.equal(runMemoryAttribution(ctx).inserted, 3);
  put(parent, ctx.workspaceRoot, project);
  assert.deepEqual([...readConversationEvolveVerdicts(['child', 'worker', 'user'], ctx).values()], [true, true, false]);
  assert.equal(runMemoryAttribution(ctx).removed, 2);
  assert.deepEqual(events().map(e => e.conversationId), ['user']);
  const scan = scanWorkspaceEvolution(ctx);
  assert.equal(scan.clusters[0].count, 1);
  const related = scan.recurrences[0].relatedMemories[0];
  assert.equal(related.recurrenceCount, 1);
  assert.equal(related.recurrences[0].conv, 'user');
  assert.equal(related.recurrences[0].via, 'ledger');
  const signalId = related.recurrences[0].signalId;
  assert.equal(collectClusterEvidence({ ...ctx, signalId, clusterKey }).items[0].transcriptFound, true);
});

test('提炼父会话迟到确认后，新增子会话调用不再入库', t => {
  const { ctx, put, write, rows } = fixture(t);
  put('parent');
  put('child', ctx.workspaceRoot, '', 'parent');
  write('child');
  assert.equal(collectFrictionSignalsOnce(ctx).inserted, 2);
  const initial = rows();
  put('parent', ctx.workspaceRoot, project);
  appendFileSync(join(ctx.appDataDir, 'brain', 'child', '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'PLANNER_RESPONSE', ts: ctx.now - 500, tool_calls: [{ name: 'run_command', args: { CommandLine: 'node lost.js' } }] },
    { type: 'GENERIC', ts: ctx.now - 400, content: 'Command exited with code 1\nError: Cannot find module lost' }
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  assert.equal(collectFrictionSignalsOnce(ctx).inserted, 0);
  assert.deepEqual(rows(), initial);
});

test('旧票据只消费仍有效的呈现、噪声与过期行，缺票重算不越过批次摘要', t => {
  for (const missing of [false, true]) {
    const { ctx, put, rows, insert } = fixture(t);
    for (const conversationId of ['keep', 'drop']) {
      put(conversationId);
      insert({ conversationId, uid: conversationId, signalType: 'gate_intercept', payload: { rule: 'check' } },
        { conversationId, uid: conversationId + '-expired', ts: ctx.now - 8 * 86400000 },
        { conversationId, uid: conversationId + '-noise', signalType: 'repeat_file_edit',
          fingerprint: conversationId, payload: { interleavedFailure: false, filePath: 'a.js' } });
    }
    const before = scanWorkspaceEvolution(ctx);
    assert.equal(before.totals.pendingSignals, 6);
    put('drop', ctx.workspaceRoot, project);
    const mark = review => markWorkspaceEvolveReviewed({ ...ctx, ...review });
    if (missing) {
      rmSync(getReviewTicketDir(ctx.dataDir), { recursive: true });
      assert.throws(() => mark(before.review), /重新扫描/);
      assert.ok(rows().every(r => r.processed === 0));
    }
    const after = scanWorkspaceEvolution(ctx);
    assert.equal(after.totals.pendingSignals, 3);
    const id = rows().find(r => r.uid === 'drop').id;
    assert.equal(collectClusterEvidence({ ...ctx, signalId: id, clusterKey: 'gate_intercept:check' }).found, false);
    const valid = missing ? after.review : before.review;
    const ack = mark(valid);
    assert.deepEqual([ack.marked, ack.presentedSignals, ack.noiseSignals, ack.expiredSignals], [3, 1, 1, 1]);
    assert.equal(mark(valid).source, 'replay');
    for (const r of rows()) assert.equal(r.processed, Number(r.conversation_id === 'keep'));
  }
});

test('还未创建提炼项目时，空哈希保留缺摘要的旧行，排除待回填与已知普通项目', t => {
  const { ctx, put, insert, other } = fixture(t, { configured: false });
  put('keep');
  put('waiting', '', 'ordinary');
  put('outside', '', 'outside-of-project');
  put('routed', other);
  insert({ uid: 'keep', conversationId: 'keep' },
    ...['waiting', 'outside', 'routed', 'legacy'].map(cid => ({ uid: cid, conversationId: cid, workspaceHash: '' })));
  const count = () => scanWorkspaceEvolution(ctx).clusters[0].crossWorkspace;
  assert.deepEqual(count(), { otherWorkspaces: 0, noWorkspace: 2 });
  put('waiting', '', 'outside-of-project');
  assert.deepEqual(count(), { otherWorkspaces: 0, noWorkspace: 3 });
});

test('同指纹的修复示例与重复编辑排除提炼证据，未决行不当作无项目，身份确认后再参与', t => {
  const { ctx, put, insert } = fixture(t);
  put('keep');
  put('drop', ctx.workspaceRoot, project);
  put('waiting', '', 'ordinary');
  const edit = { signalType: 'repeat_file_edit', fingerprint: 'a', payload: { filePath: 'a.js', interleavedFailure: false } };
  insert({ conversationId: 'keep', uid: 'one', fingerprint: 'fp' },
    { conversationId: 'drop', uid: 'fix', fingerprint: 'fp', signalType: 'cmd_fail_then_fix',
      payload: { failedCommand: 'pwsh', successCommand: '不应展示的修复' } },
    { conversationId: 'drop', uid: 'old', ...edit }, { conversationId: 'keep', uid: 'new', ...edit },
    { conversationId: 'unknown', uid: 'later' },
    { conversationId: 'waiting', uid: 'waiting', workspaceHash: '' },
    { conversationId: '', uid: 'stage', signalType: 'degrade_event', payload: { source: 'blueprint', category: 'missing_device' } });
  const scan = scanWorkspaceEvolution(ctx);
  assert.doesNotMatch(JSON.stringify(scan), /不应展示的修复|unknown|drop/);
  assert.equal(scan.totals.noiseSignals, 1);
  assert.equal(scan.totals.presentedSignals, 2);
  assert.deepEqual(scan.clusters.find(c => c.key === clusterKey).crossWorkspace, { otherWorkspaces: 0, noWorkspace: 0 });
  put('unknown');
  put('waiting', '', 'outside-of-project');
  const later = scanWorkspaceEvolution(ctx).clusters.find(c => c.key === clusterKey);
  assert.equal(later.count, 2);
  assert.deepEqual(later.crossWorkspace, { otherWorkspaces: 0, noWorkspace: 1 });
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...scan.review }).marked, 3);
});
