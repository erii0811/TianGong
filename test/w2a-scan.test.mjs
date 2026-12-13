import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import {
  collectClusterEvidence, deriveSignalCluster, markWorkspaceEvolveReviewed, scanWorkspaceEvolution
} from '../src/core/evolution-scan.mjs';
import {
  backfillDispatchBriefConversations, consumeMemoryFeedbackSignals, createInboxProposal,
  insertFrictionSignals, openEvolutionDb, recordMemoryEvents, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { buildCorrectionProposal } from '../src/core/memory-intent.mjs';
import { extractTranscriptFrictionSignals, sanitizeSessionState } from '../src/core/friction-collector.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const now = Date.parse('2026-06-08T12:00:00Z');
const adopted = now - 120_000;
const secret = 'Sample' + 'Only' + '4829';
const sensitive = 'mysql -p' + secret;
const feedbackKey = 'user_feedback:missing_conclusion';
const cmdKey = 'cmd_fail:pwsh_parser_error';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-w2-scan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = name => mkdirSync(join(dir, name), { recursive: true });
  const ctx = {
    now, workspaceRoot: folder('project'), dataDir: folder('plugin'), appDataDir: folder('ag')
  };
  const hash = workspaceHash(ctx.workspaceRoot);
  const other = workspaceHash(folder('other'));
  let id = 0;
  function signal(signalType, offset, conversationId, payload, ws = hash, fingerprint = '') {
    return {
      uid: 'sample-' + ++id, ts: adopted + offset, signalType, conversationId, workspaceHash: ws,
      fingerprint: fingerprint || 'finger-' + id, target: payload.category || payload.command || '', payload
    };
  }
  function memory(patch = {}) {
    const row = upsertProjectMemory({
      scope: 'global', category: 'shell', title: '样例 ' + ++id, guidance: '检查命令参数', ...patch
    }, { dataDir: ctx.dataDir, now: adopted });
    assert.ok(row.id);
    return row.id;
  }
  function transcript(conv, entries) {
    const path = join(ctx.appDataDir, 'brain', conv, '.system_generated', 'logs');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'transcript.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  }
  return { ctx, hash, other, signal, transcript, memory };
}

test('蓝图属于当前项目不代表相关对话也属于该项目，摘要缺失或变动时只展示阶段事实', t => {
  const { ctx, hash, signal, transcript } = fixture(t);
  const cid = 'blueprint-owner';
  const key = 'degrade_event:missing_device';
  const lines = [
    { type: 'USER_INPUT', ts: adopted + 1, content: '不可跨项目的前问' },
    { type: 'PLANNER_RESPONSE', ts: adopted + 4, content: '不可跨项目的后文' }
  ];
  transcript(cid, lines);
  const fact = {
    source: 'blueprint', category: 'missing_device', quote: '阶段缺少设备',
    verifiedWorkspaceHash: hash, contextSummary: '不可跨项目的旧摘要'
  };
  insertFrictionSignals([signal('degrade_event', 2, cid, fact),
    signal('degrade_event', 3, cid, { ...fact, blueprintConversationVerified: true })], ctx);
  const check = (allowed) => {
    const scan = scanWorkspaceEvolution({ ...ctx, evidenceLimit: 4 });
    const evidence = collectClusterEvidence({ ...ctx, clusterKey: key });
    for (const result of [scan, evidence]) {
      const raw = JSON.stringify(result);
      assert.match(raw, /阶段缺少设备/);
      if (allowed) assert.match(raw, /不可跨项目的前问/);
      else assert.doesNotMatch(raw, /不可跨项目|blueprint-owner/);
    }
    assert.equal(evidence.count, 2);
    assert.ok(evidence.items.every(item => item.focus === '阶段缺少设备'));
    assert.equal(evidence.items.filter(item => item.transcriptFound).length, allowed ? 1 : 0);
  };
  check(false);
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, project_id TEXT, workspace_uris TEXT)');
    const put = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)');
    put.run(cid, 'project', pathToFileURL(ctx.workspaceRoot).href);
    check(true);
    put.run(cid, 'other', pathToFileURL(join(ctx.workspaceRoot, '..', 'other')).href);
    check(false);
    put.run(cid, 'outside-of-project', '');
    check(false);
  } finally { db.close(); }
});

test('语义类按类别而非指纹聚合，跨工作区仅计数，覆盖包含其他项目全局待审且审阅不越界', t => {
  const { ctx, hash, other, signal } = fixture(t);
  const fb = {
    category: 'missing_conclusion', quote: '请补结论 ' + sensitive, contextSummary: '上一条 ' + sensitive
  };
  const intent = { trigger: '记一下', saved: true, quote: '记一下这份约定', receipts: [{ status: 'ok', id: 7, scope: 'project_private' }] };
  const degraded = { category: 'missing_device', source: 'stop', reasonCode: 'stop_require_live_verification', quote: '设备未连接' };
  const foreign = { ...fb, quote: '跨项目原文禁止输出' };
  insertFrictionSignals([
    signal('user_feedback', 1, 'one', fb),
    signal('user_feedback', 2, 'two', fb),
    signal('user_feedback', 3, 'other1', foreign, other),
    signal('user_feedback', 4, 'other2', foreign, other),
    signal('user_feedback', 5, 'other3', foreign, ''),
    signal('user_feedback', -8 * 86400_000, 'old', foreign, other),
    signal('user_feedback', 6, 'other4', { ...foreign, category: 'hardcoded' }, other),
    signal('memory_intent', 7, 'one', intent),
    signal('memory_intent', 8, 'two', intent),
    signal('degrade_event', 9, 'one', degraded),
    signal('degrade_event', 10, 'two', { ...degraded, source: 'blueprint' }),
    signal('degrade_event', 11, 'one', { ...degraded, source: 'transcript' })
  ], ctx);
  for (const [kind, title, workspace] of [
    ['memory_global', '共享约定', other], ['memory_private', '禁止输出的项目记录', other],
    ['memory_global', '全局待办', ''], ['memory_private', '本项目待办', hash]
  ]) {
    const p = createInboxProposal({
      workspaceHash: workspace, targetKind: kind, title, rationale: '样例', draftPayload: { guidance: '内容' }
    }, ctx);
    assert.ok(p.id);
  }
  const scan = scanWorkspaceEvolution(ctx);
  const fbCluster = scan.clusters.find(c => c.key === feedbackKey);
  assert.equal(fbCluster?.count, 2);
  assert.deepEqual(fbCluster.crossWorkspace, { otherWorkspaces: 2, noWorkspace: 1 });
  assert.match(fbCluster.samples[0].quote, /请补结论/);
  assert.match(fbCluster.samples[0].contextSummary, /上一条/);
  assert.equal(scan.clusters.find(c => c.key === 'degrade_event:missing_device').count, 3);
  const saved = scan.clusters.find(c => c.key === 'memory_intent:记一下');
  assert.equal(saved.count, 2);
  assert.equal(saved.samples[0].saved, true);
  assert.equal(saved.samples[0].receipts[0].id, 7);
  assert.doesNotMatch(JSON.stringify(scan), new RegExp(secret + '|禁止输出|other[1-4]'));
  assert.deepEqual(scan.coverage.map(row => row.title).sort(), ['全局待办', '本项目待办', '共享约定'].sort());
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...scan.review }).marked, 7);
  const db = openEvolutionDb({ ...ctx, readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM friction_signals WHERE processed = 1 AND workspace_hash <> ?').get(hash).n, 0);
  } finally { db.close(); }
});

test('采纳后的复发逐条比对实际送达和会话编号，派工前后、旧版命中、同刻、迟到及不同记忆互不污染', t => {
  const { ctx, hash, other, signal, memory } = fixture(t);
  const errorCategories = ['pwsh_parser_error'];
  const id = memory({ errorCategories });
  const narrower = memory({ commands: ['node -e *'] });
  const fp = 'f'.repeat(16);
  const exact = memory({ errorSignatures: [fp] });
  memory({ scope: 'project_private', workspaceHash: other, errorCategories });
  memory({ errorCategories, hosts: ['another-host'] });
  memory({ status: 'archived', errorCategories });
  const fail = (i, conv, command = 'python -c x', f) =>
    signal('cmd_fail', i, conv, { command, errorSummary: 'ParserError: unexpected token' }, hash, f);
  insertFrictionSignals([
    fail(-1, 'parent'), fail(0, 'parent'),
    fail(5, 'parent'), fail(10, 'child'), fail(15, 'child', 'node -e x'),
    fail(19, 'child2'), fail(20, 'parent'), fail(25, 'parent', 'node -e x', fp),
    signal('memory_hit', 11, 'parent', { ids: [id] }),
    signal('memory_delivery', 10, '', {
      channel: 'dispatch_brief', ids: [id], workerName: 'worker', isSubsession: true, parentConversationId: 'parent'
    })
  ], ctx);
  consumeMemoryFeedbackSignals(ctx);
  recordMemoryEvents([
    { eventType: 'delivered', memoryId: id, ts: adopted - 2, conversationId: 'parent', channel: 'session_start' },
    { eventType: 'delivered', memoryId: id, ts: adopted + 20, conversationId: 'child2', isSubsession: true, channel: 'memory_get' },
    { eventType: 'delivered', memoryId: narrower, ts: adopted + 16, conversationId: 'parent', channel: 'context_reminder' },
    { eventType: 'used', memoryId: exact, ts: adopted + 10, conversationId: 'parent' }
  ], ctx);
  const read = () => scanWorkspaceEvolution(ctx).clusters.find(c => c.key === cmdKey).relatedMemories;
  const find = (all, key) => all.find(m => m.memoryId === key);
  const first = read();
  assert.equal(first.length, 3);
  assert.equal(find(first, id).deliveredCount, 2);
  const backfill = backfillDispatchBriefConversations({
    ...ctx, resolveChildren: () => [{ conversationId: 'child', agentName: 'worker' }]
  });
  assert.equal(backfill.updated, 1);
  const related = read();
  const root = find(related, id);
  assert.equal(root.adoptedMs, adopted);
  assert.equal(root.recurrenceCount, 6);
  assert.equal(root.sessionCount, 3);
  assert.equal(root.childSessionCount, 2);
  assert.equal(root.deliveredCount, 3);
  assert.deepEqual(root.recurrences.map(r => [r.ts - adopted, r.delivered]), [
    [5, false], [10, false], [15, true], [19, false], [20, true], [25, true]
  ]);
  assert.equal(root.recurrences[2].channel, 'dispatch_brief');
  assert.deepEqual(find(related, narrower).recurrences.map(r => r.delivered), [false, true]);
  assert.deepEqual(find(related, exact).recurrences.map(r => r.delivered), [false]);
});

test('实际纠正提案批准后按类别关联，补记来源不算复发，导出与 CLI 的子会话识别使用指定摘要库', async t => {
  const { ctx, hash, signal } = fixture(t);
  const feedback = { category: 'missing_conclusion', quote: '请补上结论', saved: false };
  const proposal = createInboxProposal(buildCorrectionProposal({
    conversationId: 'initial', workspaceHash: hash, ts: adopted - 20, ...feedback
  }), { ...ctx, now: adopted - 15 });
  const approved = applyInboxProposalDecision({ ...ctx, proposalId: proposal.id, decision: 'approved', now: adopted });
  assert.equal(approved.ok, true);
  insertFrictionSignals([
    signal('user_feedback', -20, 'initial', feedback),
    signal('user_feedback', 5, 'worker', feedback),
    signal('user_feedback', 10, 'main', { ...feedback, category: 'still_wrong' })
  ], ctx);
  const summaries = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  try {
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT); INSERT INTO conversation_summaries VALUES ('worker','main')");
  } finally { summaries.close(); }
  const round = exportEvolveRound(ctx);
  assert.equal(round.ok, true);
  const scan = JSON.parse(readFileSync(round.scanFile, 'utf8'));
  const rel = scan.clusters.find(c => c.key === feedbackKey)?.relatedMemories;
  assert.equal(rel?.length, 1);
  assert.equal(rel[0].memoryId, approved.memoryId);
  assert.equal(rel[0].recurrenceCount, 1);
  assert.equal(rel[0].childSessionCount, 1);
  assert.deepEqual(scan.clusters.find(c => c.category === 'still_wrong').relatedMemories, []);
  let stdout;
  const exit = await runEvolutionCli(['scan', '--workspace', ctx.workspaceRoot, '--app-data-dir', ctx.appDataDir], {
    dataDir: ctx.dataDir, now, stdout: s => { stdout = s; }
  });
  assert.equal(exit, 0);
  assert.equal(JSON.parse(stdout).clusters.find(c => c.key === feedbackKey).relatedMemories[0].childSessionCount, 1);
});

test('按线索号定位同刻的原始对话，去掉宿主元数据，拒绝已改写或路径重定向的转录', async t => {
  const { ctx, hash, transcript } = fixture(t);
  const conv = 'reviewer';
  const user = text => ({ ts: adopted, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>' + text + '</USER_REQUEST>' });
  const answer = content => ({ ts: adopted, type: 'PLANNER_RESPONSE', content });
  const entries = [
    user('查看报告'), answer('第一版 ' + sensitive),
    user('你没有给我结论。<ADDITIONAL_METADATA>隐藏路径</ADDITIONAL_METADATA>'),
    answer('第二版 ' + sensitive),
    user('你没有给我结论。请补发最后一段。'), answer('第三版'),
    user('继续')
  ];
  transcript(conv, entries);
  const signals = extractTranscriptFrictionSignals(entries, sanitizeSessionState({}, conv), { conversationId: conv, workspaceHash: hash, now });
  insertFrictionSignals(signals, ctx);
  const scan = scanWorkspaceEvolution(ctx);
  const cluster = scan.clusters.find(c => c.key === feedbackKey);
  assert.equal(cluster?.count, 2);
  const sample = cluster.samples.find(s => s.quote.includes('请补发'));
  const args = ['evidence', '--workspace', ctx.workspaceRoot, '--cluster', feedbackKey, '--signal-id', String(sample.signalId)];
  let stdout;
  const code = await runEvolutionCli(args, { ...ctx, stdout: s => { stdout = s; } });
  assert.equal(code, 0);
  const ev = JSON.parse(stdout);
  assert.equal(ev.items.length, 1);
  const item = ev.items[0];
  assert.equal(item.signalId, sample.signalId);
  assert.match(item.before.join(' '), /第二版/);
  assert.match(item.focus, /请补发/);
  assert.match(item.after.join(' '), /第三版/);
  assert.doesNotMatch(stdout, new RegExp(secret + '|隐藏路径'));
  transcript(conv, entries.slice(0, 4));
  const get = () => collectClusterEvidence({ ...ctx, clusterKey: feedbackKey, signalId: sample.signalId });
  assert.equal(get().items[0].focus, undefined);
  const logs = join(ctx.appDataDir, 'brain', conv, '.system_generated', 'logs');
  const external = join(ctx.appDataDir, 'outside');
  mkdirSync(external);
  writeFileSync(join(external, 'transcript.jsonl'), entries.map(e => JSON.stringify(e)).join('\n'));
  rmSync(logs, { recursive: true });
  symlinkSync(external, logs, 'junction');
  assert.equal(get().items[0].transcriptFound, false);
});

test('单会话无交替只计数，不吞跨会话或有交替编辑；测试类优先按采集结果合并', t => {
  const { ctx, signal, hash, other } = fixture(t);
  const edit = (conv, fp, interleavedFailure, ws = hash) => signal('repeat_file_edit', 1, conv, {
    interleavedFailure, editCount: 4, filePath: 'src/' + fp + '.js'
  }, ws, fp);
  insertFrictionSignals([
    edit('a', 'one', false), edit('b', 'one', false, other),
    edit('a', 'two', false), edit('b', 'two', false), edit('a', 'three', true)
  ], ctx);
  const scan = scanWorkspaceEvolution(ctx);
  assert.equal(scan.totals.noiseSignals, 1);
  assert.deepEqual(scan.clusters.map(c => c.key), ['repeat_file_edit:two', 'repeat_file_edit:three']);
  const key = deriveSignalCluster({ signal_type: 'cmd_fail' }, {
    category: 'test_failure', testFile: 'check.spec.ts', errorSummary: 'Cannot find module X', command: 'npm test'
  }).key;
  assert.equal(key, 'cmd_fail:test_failure:check.spec.ts');
  assert.equal(deriveSignalCluster({
    signal_type: 'cmd_fail', target: 'npm run lint', fingerprint: 'fp-err-1'
  }).key, 'cmd_fail:npm:fp:fp-err-1');
});

test('审阅期间同一行升级或其他会话出现时，不把已转为有效的重复编辑当成噪声消费', t => {
  const { ctx, hash, signal } = fixture(t);
  const edit = (name, conv) => signal('repeat_file_edit', 1, conv, {
    filePath: name, editCount: 4, interleavedFailure: false
  }, hash, name);
  const first = edit('single', 'one');
  insertFrictionSignals([first, edit('paired', 'one'), edit('quiet', 'one')], ctx);
  const scan = scanWorkspaceEvolution(ctx);
  assert.equal(scan.totals.noiseSignals, 3);
  insertFrictionSignals([
    { ...first, payload: { ...first.payload, interleavedFailure: true } },
    edit('paired', 'two')
  ], ctx);
  const reviewed = markWorkspaceEvolveReviewed({ ...ctx, ...scan.review });
  assert.equal(reviewed.marked, 1);
  assert.equal(reviewed.noiseSignals, 1);
  assert.deepEqual(scanWorkspaceEvolution(ctx).clusters.map(c => c.count), [2, 1]);
});

test('按已采纳主题、门禁证据和逐条账本关联，保留同窗已审阅复发且不串用同类其他记录', t => {
  const { ctx, signal, memory, hash } = fixture(t);
  const linked = memory({ sourceEvidence: { cluster: 'degrade_event:missing_device' } });
  const gate = memory({ sourceEvidence: { rules: ['verify_before_commit'] } });
  const issue = memory();
  const fromLedger = memory();
  const rejected = memory();
  const different = memory({ sourceEvidence: { cluster: 'degrade_event:site_unavailable' } });
  const item = { category: 'missing_device', source: 'stop', quote: '设备不可用' };
  insertFrictionSignals([signal('degrade_event', 1, 'one', item)], ctx);
  const previous = scanWorkspaceEvolution(ctx);
  const oldId = previous.clusters[0].samples[0].signalId;
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...previous.review }).marked, 1);
  insertFrictionSignals([
    signal('degrade_event', 2, 'two', item), signal('gate_intercept', 3, 'three', { rule: 'verify_before_commit' })
  ], ctx);
  const db = openEvolutionDb(ctx);
  try {
    const stmt = db.prepare('INSERT INTO evolve_decisions (run_id,topic_key,memory_id,verdict,created_ms,overturned_ms) VALUES (?,?,?,?,?,?)');
    stmt.run(1, 'degrade_event:missing_device', issue, 'accepted', adopted, null);
    stmt.run(1, 'degrade_event:missing_device', rejected, 'rejected', adopted, null);
    stmt.run(1, 'degrade_event:missing_device', different, 'merged', adopted, adopted + 1);
  } finally { db.close(); }
  recordMemoryEvents([
    { memoryId: fromLedger, eventType: 'missed', conversationId: 'one', ts: adopted + 1, workspaceHash: hash, detail: { signalId: oldId } },
    { memoryId: different, eventType: 'failed', conversationId: 'two', ts: adopted + 1, workspaceHash: hash, detail: { signalId: oldId } }
  ], ctx);
  const scan = scanWorkspaceEvolution(ctx);
  const stop = scan.clusters.find(c => c.type === 'degrade_event');
  assert.equal(stop.count, 1);
  assert.deepEqual(stop.relatedMemories.map(m => [m.memoryId, m.recurrenceCount]).sort((a, b) => a[0] - b[0]),
    [[linked, 2], [issue, 2], [fromLedger, 1]]);
  assert.deepEqual(scan.clusters.find(c => c.type === 'gate_intercept').relatedMemories.map(m => m.memoryId), [gate]);
  assert.equal(collectClusterEvidence({ ...ctx, clusterKey: stop.key, signalId: oldId }).items[0].conv, 'one');
  assert.equal(collectClusterEvidence({ ...ctx, clusterKey: feedbackKey, signalId: oldId }).found, false);
});

test('结构化降级用事件作焦点，收尾用实际模型消息；只导出定点用户与模型对话', t => {
  const { ctx, hash, signal, transcript } = fixture(t);
  const quote = 'BLOCKED 当前没有设备。';
  const exposed = '不会出现在对话里的工具内容';
  transcript('talk', [
    { type: 'USER_INPUT', ts: adopted + 1, content: '请确认运行效果' },
    { type: 'PLANNER_RESPONSE', ts: adopted + 2, content: '正在检查' },
    { type: 'GENERIC', ts: adopted + 3, content: exposed },
    { type: 'PLANNER_RESPONSE', ts: adopted + 4, content: quote },
    { type: 'USER_INPUT', ts: adopted + 5, content: '换台设备' },
    { type: 'USER_INPUT', ts: adopted + 6, source: 'AGENT', content: exposed }
  ]);
  // 同项目对话要有采集和取证两次独立的归属证明。
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, project_id TEXT, workspace_uris TEXT)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
      .run('talk', 'project', pathToFileURL(ctx.workspaceRoot).href);
  } finally { db.close(); }
  insertFrictionSignals([
    signal('degrade_event', 3, 'talk', {
      category: 'missing_device', source: 'blueprint', quote: '未找到设备 ' + sensitive,
      verifiedWorkspaceHash: hash, blueprintConversationVerified: true
    }),
    signal('degrade_event', 4, 'talk', { category: 'missing_device', source: 'transcript', quote })
  ], ctx);
  const key = 'degrade_event:missing_device';
  const ev = collectClusterEvidence({ ...ctx, clusterKey: key });
  assert.equal(ev.items.length, 2);
  assert.equal(ev.items[0].focus, quote);
  assert.match(ev.items[0].after[0], /换台设备/);
  assert.match(ev.items[1].focus, /未找到设备/);
  assert.match(ev.items[1].before.join(' '), /正在检查/);
  assert.match(ev.items[1].after.join(' '), /BLOCKED/);
  const round = exportEvolveRound(ctx);
  assert.equal(round.ok, true);
  assert.doesNotMatch(readFileSync(round.evidenceFile, 'utf8'), new RegExp(exposed + '|' + secret));
});

test('导出证据与票据取同一批线索，导出中途写入同主题不得挤掉已展示的样本', t => {
  const { ctx, signal } = fixture(t);
  const saved = { category: 'missing_conclusion', quote: '初始证据' };
  insertFrictionSignals([signal('user_feedback', 1, 'old', saved)], ctx);
  const round = exportEvolveRound({
    ...ctx, reviewCommandFor: () => {
      insertFrictionSignals([signal('user_feedback', 2, 'new', { ...saved, quote: '迟到证据' })], ctx);
      return 'mark-reviewed';
    }
  });
  assert.equal(round.ok, true);
  const doc = JSON.parse(readFileSync(round.evidenceFile, 'utf8'));
  assert.deepEqual(doc.clusters[feedbackKey].items.map(i => i.quote), ['初始证据']);
  assert.equal(markWorkspaceEvolveReviewed({ ...ctx, ...round.review }).marked, 1);
  assert.equal(scanWorkspaceEvolution(ctx).clusters[0].samples[0].quote, '迟到证据');
});

test('CLI 多次复发的聚类结果仍逐行可读且全部回读', async t => {
  const { ctx, memory, signal } = fixture(t);
  memory({ errorCategories: ['pwsh_parser_error'] });
  insertFrictionSignals(Array.from({ length: 100 }, (_, i) =>
    signal('cmd_fail', i + 1, 'case-' + i, { category: 'pwsh_parser_error', command: 'node -e x' })), ctx);
  let output = '';
  const exit = await runEvolutionCli(['scan', '--workspace', ctx.workspaceRoot], {
    ...ctx, stdout: text => { output += text; }
  });
  assert.equal(exit, 0);
  assert.equal(JSON.parse(output).clusters[0].relatedMemories[0].recurrences.length, 100);
  assert.ok(output.split('\n').every(line => Buffer.byteLength(line) < 8192));
});

test('关闭外部导入时，不把缓存标题或锚点泄漏到 scan 与导出，启用的项目记录仍可核验', t => {
  const { ctx, hash, signal, memory } = fixture(t);
  const category = 'pwsh_parser_error';
  const errorCategories = [category];
  const anchors = [{ file: 'src/missing.js', snippet: 'some code', line: 1 }];
  const local = memory({ scope: 'project_private', workspaceHash: hash, codeAnchors: anchors, errorCategories });
  memory({
    scope: 'project_private', workspaceHash: hash, title: '不应送达的外部标题',
    sourceType: 'external', externalRef: 'private.md', sourceEvidence: { importer: 'claude' },
    externalState: 'active', codeAnchors: anchors, errorCategories
  });
  insertFrictionSignals([signal('cmd_fail', 1, 'main', { category, command: 'node -e x' })], ctx);
  const scan = scanWorkspaceEvolution(ctx);
  assert.deepEqual(scan.clusters[0].relatedMemories.map(m => m.memoryId), [local]);
  assert.deepEqual(scan.staleAnchors.map(m => m.memoryId), [local]);
  assert.doesNotMatch(JSON.stringify(scan), /不应送达的外部标题/);
});

test('采集器和数据库行按同一入口判断类别，已有记录的聚类键可直接回查', t => {
  const { ctx, signal } = fixture(t);
  const fail = signal('cmd_fail', 1, 'one', {
    category: 'test_failure', testFile: 'packages/api/check.spec.ts', command: 'npm test', errorSummary: 'Cannot find module X'
  });
  insertFrictionSignals([fail], ctx);
  const scan = scanWorkspaceEvolution(ctx);
  assert.equal(scan.clusters[0].key, 'cmd_fail:test_failure:packages/api/check.spec.ts');
  assert.equal(deriveSignalCluster(fail).key, scan.clusters[0].key);
});

test('旧失败线索在同刻有多个工具输出时定位唯一失败，不把时间相邻的无关内容作为焦点', t => {
  const { ctx, signal, transcript } = fixture(t);
  insertFrictionSignals([signal('cmd_fail', 1, 'old', {
    command: 'node -e x', errorSummary: 'ParserError: invalid input', exitCode: 1
  })], ctx);
  const other = { type: 'GENERIC', ts: adopted + 1, content: '其他工具输出' };
  const failed = { ...other, content: 'Command exited with code 1.\nCommand output:\nParserError: invalid input' };
  const read = () => collectClusterEvidence({ ...ctx, clusterKey: cmdKey }).items[0];
  transcript('old', [other, failed]);
  assert.match(read().focus, /ParserError/);
  transcript('old', [{ ...other, ts: adopted + 2 }]);
  assert.equal(read().focus, undefined);
});
