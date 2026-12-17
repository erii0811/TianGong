import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import {
  SCAN_MAX_CLUSTERS, collectClusterEvidence, getReviewTicketDir,
  markWorkspaceEvolveReviewed, scanWorkspaceEvolution
} from '../src/core/evolution-scan.mjs';
import {
  insertFrictionSignals, openEvolutionDb, readWorkspaceMeta
} from '../src/core/evolution-store.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';

const now = Date.parse('2026-10-03T10:00:00Z');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-w2a-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = name => mkdirSync(join(root, name), { recursive: true });
  const ctx = { dataDir: dir('data'), workspaceRoot: dir('ws'), appDataDir: dir('ag'), now };
  const ws = workspaceHash(ctx.workspaceRoot);
  const tickets = getReviewTicketDir(ctx.dataDir);
  const insert = (...signals) => insertFrictionSignals(signals.map(s => ({
    ts: now - 1, workspaceHash: ws, conversationId: 'one', signalType: 'user_feedback',
    payload: { category: 'still_wrong', quote: '需要复核' }, ...s
  })), ctx);
  const scan = (ms = 0) => scanWorkspaceEvolution({ ...ctx, now: now + ms });
  const mark = (review, ms = 1) => markWorkspaceEvolveReviewed({ ...ctx, ...review, now: now + ms });
  const edit = interleavedFailure => ({
    uid: 'edit', signalType: 'repeat_file_edit', fingerprint: 'sample-file',
    payload: { filePath: 'sample.mjs', editCount: 4, interleavedFailure }
  });
  return { ctx, ws, tickets, scan, mark, insert, edit, dir };
}

test('显式会话目录贯穿扫描和审阅确认，后来确认属于提炼的记录不得被标为已审', async t => {
  const { ctx, insert, dir } = fixture(t);
  const appDataDir = dir('separate summaries');
  const home = resolveTiangongHomeForData(ctx.dataDir);
  assert.equal(updateTiangongConfig({ evolve: { projectId: 'evolve-only' } }, home).ok, true);
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,workspace_uris TEXT,project_id TEXT)');
    for (const id of ['one', 'two']) {
      db.prepare("INSERT INTO conversation_summaries VALUES (?, '', ?, 'normal')")
        .run(id, JSON.stringify([pathToFileURL(ctx.workspaceRoot).href]));
    }
    assert.equal(insert({ uid: 'sample-one' }, { uid: 'sample-two', conversationId: 'two' }).inserted, 2);
    const call = async args => {
      let text = '';
      const status = await runEvolutionCli(args, { now, stdout: s => { text += s; } });
      assert.equal(status, 0, text);
      return JSON.parse(text);
    };
    const result = await call(['scan', '--workspace', ctx.workspaceRoot, '--app-data-dir', appDataDir,
      '--data-dir', ctx.dataDir, '--json']);
    assert.equal(result.totals.presentedSignals, 2);
    assert.ok(result.review.command.includes(`--app-data-dir "${appDataDir.replaceAll('\\', '/')}"`));
    db.exec("UPDATE conversation_summaries SET project_id='evolve-only' WHERE conversation_id='one'");
    const args = [...result.review.command.matchAll(/"([^"]*)"|(\S+)/g)].slice(2).map(m => m[1] ?? m[2]);
    assert.equal((await call(args)).marked, 1);
    assert.equal((await call(args)).marked, 0);
    const read = openEvolutionDb({ dataDir: ctx.dataDir, readOnly: true });
    try {
      assert.deepEqual(read.prepare('SELECT processed FROM friction_signals ORDER BY id').all().map(r => r.processed), [0, 1]);
    } finally { read.close(); }
  } finally { db.close(); }
});

test('同批确认重试不消费后来升级的编辑、未来线索，也不刷新最后审阅时间', t => {
  const { ctx, ws, tickets, scan, mark, insert, edit } = fixture(t);
  insert(edit(false), { uid: 'future', ts: now + 100 });
  const first = scan().review;
  insert(edit(true));
  assert.equal(mark(first).marked, 0);
  assert.deepEqual(readdirSync(tickets), []);
  assert.equal(mark(first, 200).marked, 0);
  assert.equal(mark({ cutoffTs: first.cutoffTs, untilId: first.untilId }, 201).marked, 0);
  assert.equal(readWorkspaceMeta(ws, ctx).lastEvolveReviewMs, now + 1);
  assert.equal(scan(202).totals.presentedSignals, 2);
});

test('同刻同水位的第二轮可确认被截断主题，旧命令重发不能冒用第二轮票据', t => {
  const { scan, mark, insert, tickets } = fixture(t);
  insert(...Array.from({ length: SCAN_MAX_CLUSTERS }, (_, i) => ({
    uid: 'gate-' + i, signalType: 'gate_intercept', ts: now, payload: { rule: 'event-' + i }
  })), { uid: 'later' });
  const first = scan().review;
  assert.equal(mark(first).marked, SCAN_MAX_CLUSTERS);
  assert.equal(mark(first, 2).marked, 0);
  const second = scan();
  assert.equal(second.totals.presentedSignals, 1);
  assert.equal(second.review.untilId, first.untilId);
  assert.equal(second.review.cutoffTs, first.cutoffTs);
  assert.notEqual(second.review.batchId, first.batchId);
  assert.equal(mark(first, 3).marked, 0);
  assert.equal(mark({ cutoffTs: first.cutoffTs, untilId: first.untilId }, 4).marked, 0);
  assert.equal(readdirSync(tickets).length, 1);
  assert.equal(mark(second.review, 5).marked, 1);
  assert.deepEqual(readdirSync(tickets), []);
});

test('同刻两次扫描内容不同时分别保留票据，命令行透传批次编号，旧格式的歧义请求拒绝重算', async t => {
  const { ctx, insert, edit, scan, mark, tickets } = fixture(t);
  insert(edit(false));
  const a = scan().review;
  assert.deepEqual(scan().review, a);
  insert(edit(true));
  let stdout = '';
  const exit = await runEvolutionCli(['scan', '--workspace', ctx.workspaceRoot], {
    ...ctx, stdout: s => { stdout += s; }
  });
  assert.equal(exit, 0);
  const b = JSON.parse(stdout).review;
  assert.notEqual(a.batchId, b.batchId);
  assert.ok(b.command.includes('--batch-id ' + b.batchId));
  assert.equal(readdirSync(tickets).length, 2);
  assert.throws(() => mark({ cutoffTs: a.cutoffTs, untilId: a.untilId }), /多批|重新扫描/);
  assert.equal(mark(a).marked, 0);
  assert.equal(mark(a, 2).marked, 0);
  const args = ['mark-reviewed', '--workspace', ctx.workspaceRoot, '--until-id', String(b.untilId),
    '--cutoff-ts', String(b.cutoffTs), '--batch-id', b.batchId];
  for (const marked of [1, 0]) {
    let out = '';
    const status = await runEvolutionCli(args, { ...ctx, stdout: s => { out += s; } });
    assert.equal(status, 0);
    assert.equal(JSON.parse(out).marked, marked);
  }
  assert.deepEqual(readdirSync(tickets), []);
});

test('首轮缺票按原扫描时间重算，集合变化则拒绝，重算成功后重试同样幂等', t => {
  const { scan, mark, insert, edit, tickets } = fixture(t);
  insert(edit(false), { uid: 'feedback' }, { uid: 'future', ts: now + 10 });
  const a = scan().review;
  rmSync(tickets, { recursive: true });
  insert(edit(true));
  assert.throws(() => mark(a, 20), /重新扫描/);
  const b = scan(1).review;
  rmSync(tickets, { recursive: true });
  const result = mark(b, 20);
  assert.equal(result.source, 'recompute');
  assert.equal(result.marked, 2);
  assert.equal(mark(b, 21).marked, 0);
  assert.equal(scan(22).totals.presentedSignals, 1);
});

test('完成记录与消费在同一事务中，落账失败后票据仍可用', t => {
  const { scan, mark, insert, ctx, tickets } = fixture(t);
  insert({ uid: 'one' });
  const a = scan().review;
  const db = openEvolutionDb(ctx);
  try {
    db.exec("CREATE TRIGGER reject_review BEFORE INSERT ON schema_meta WHEN NEW.key LIKE 'evolve_review_acked:%' BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END");
    assert.throws(() => mark(a), /receipt unavailable/);
    assert.equal(db.prepare('SELECT processed FROM friction_signals').get().processed, 0);
    assert.equal(readdirSync(tickets).length, 1);
    db.exec('DROP TRIGGER reject_review');
    assert.equal(mark(a, 2).marked, 1);
    assert.equal(mark(a, 3).marked, 0);
    assert.deepEqual(readdirSync(tickets), []);
  } finally { db.close(); }
});

test('首次缺票重算时同样复核扫描后新会话的编辑，保留两条待审证据', t => {
  const { scan, mark, insert, edit, tickets } = fixture(t);
  insert(edit(false));
  const review = scan().review;
  rmSync(tickets, { recursive: true });
  insert({ ...edit(false), uid: 'other', conversationId: 'other' });
  const result = mark(review);
  assert.equal(result.source, 'recompute');
  assert.equal(result.marked, 0);
  assert.equal(mark(review, 2).marked, 0);
  assert.equal(scan(3).totals.presentedSignals, 2);
});

test('兼容 W1 迁移票据，确认后清理和重试均不影响未展示的另一行', t => {
  const { ws, scan, mark, insert, tickets } = fixture(t);
  insert({ uid: 'one' }, { uid: 'two' });
  const review = { untilId: 2, cutoffTs: now - 7 * 86400_000 };
  mkdirSync(tickets, { recursive: true });
  writeFileSync(join(tickets, ws + '-2-' + review.cutoffTs + '.json'), JSON.stringify({
    schemaVersion: 1, workspaceHash: ws, ...review, createdMs: now, truncatedClusters: 0,
    presentedIds: [1], noiseIds: [], expiredIds: []
  }));
  const first = mark(review);
  assert.equal(first.source, 'ticket');
  assert.equal(first.marked, 1);
  assert.deepEqual(readdirSync(tickets), []);
  assert.equal(mark(review, 2).marked, 0);
  assert.equal(scan(3).totals.presentedSignals, 1);
});

test('批次编号不能跨工作区或越界定位票据', t => {
  const { ctx, dir, scan, mark, insert } = fixture(t);
  insert({ uid: 'one' });
  const a = scan().review;
  assert.throws(() => mark({ ...a, batchId: '../ticket' }), /batch-id/);
  assert.throws(() => markWorkspaceEvolveReviewed({ ...ctx, ...a, workspaceRoot: dir('other') }), /重新扫描/);
  assert.equal(mark(a).marked, 1);
});

test('工作区来源不明或与实时摘要冲突的门禁只展示事件，确认同项目才取邻近转录', t => {
  const { ctx, insert, dir, ws } = fixture(t);
  const other = dir('other');
  const log = join(ctx.appDataDir, 'brain', 'one', '.system_generated', 'logs');
  mkdirSync(log, { recursive: true });
  writeFileSync(join(log, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE', ts: now - 1, content: '邻近会话正文'
  }) + '\n');
  insert({ uid: 'gate', signalType: 'gate_intercept', payload: { rule: 'test_rule', reason: '事件依据' } });
  const item = () => collectClusterEvidence({ ...ctx, clusterKey: 'gate_intercept:test_rule' }).items[0];
  assert.equal(item().reason, '事件依据');
  assert.equal(item().transcriptFound, false);
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, project_id TEXT)');
    const assign = path => db.prepare("REPLACE INTO conversation_summaries VALUES ('one', ?, 'project')")
      .run(JSON.stringify([pathToFileURL(path).href]));
    assign(ctx.workspaceRoot);
    assert.match(item().focus, /邻近会话正文/);
    insert({ uid: 'gate-next', ts: now, signalType: 'gate_intercept',
      payload: { rule: 'test_rule', reason: '本轮事件', verifiedWorkspaceHash: ws } });
    assign(other);
    assert.doesNotMatch(JSON.stringify(item()), /邻近会话正文/);
    db.exec('ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT');
    db.exec("UPDATE conversation_summaries SET workspace_uris='[]', parent_conversation_id='parent' WHERE conversation_id='one'");
    const parent = path => db.prepare("REPLACE INTO conversation_summaries VALUES ('parent', ?, 'project', '')")
      .run(JSON.stringify([pathToFileURL(path).href]));
    parent(other);
    assert.doesNotMatch(JSON.stringify(item()), /邻近会话正文/);
    parent(ctx.workspaceRoot);
    assert.match(item().focus, /邻近会话正文/);
  } finally { db.close(); }
});
