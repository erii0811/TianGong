import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { buildEvolveRulesText, getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import {
  attachEvolutionRun, failEvolutionRun, getEvolutionDecision, getEvolutionReport, importEvolutionReport,
  listEvolutionReports, startEvolutionRun
} from '../src/core/evolution-reports.mjs';
import {
  acquireExclusiveLock, createInboxProposal, createInboxProposalInTx, insertFrictionSignals, listInboxProposals, openEvolutionDb,
  recordMemoryEvents, releaseExclusiveLock, upsertProjectMemory, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import { calibratedGuardPatterns } from '../src/core/guard-calibration.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-reports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'repo');
  mkdirSync(dataDir);
  mkdirSync(workspace);
  const ws = workspaceHash(workspace);
  const other = workspaceHash(root);
  const ctx = { dataDir, now: Date.now() };
  const events = ['instruction', 'tests', 'instruction', 'instruction'].map((category, i) => ({
    uid: 'sample-' + i, ts: ctx.now - i, workspaceHash: [ws, ws, other, ''][i],
    signalType: 'user_feedback', conversationId: 'sample-' + i, payload: { category }
  }));
  assert.equal(insertFrictionSignals(events, ctx).inserted, events.length);
  const topics = events.slice(0, 2).map((e, i) => ({
    topicKey: e.signalType + ':' + e.payload.category, workspaceHash: ws, signalIds: [i + 1],
    allowedTargets: ['memory_private', 'memory_global', 'rule_patch'], snapshot: { category: e.payload.category }
  }));
  const proposal = { targetKind: 'memory_private', title: '检查构建', draftPayload: { guidance: '先核对项目构建脚本。' } };
  const decisions = [
    { topicKey: topics[0].topicKey, verdict: 'accepted', reason: '有明确纠正', proposalIndexes: [0] },
    { topicKey: topics[1].topicKey, verdict: 'discarded', reason: '单次试验' }
  ];
  let n = 0;
  function start(extra = {}) {
    const runDir = join(getEvolveRunsRoot(ctx), 'round-' + ++n);
    mkdirSync(runDir, { recursive: true });
    const args = { ...ctx, runDir, kind: 'semantic', workspaceHash: ws, topics, ...extra };
    const result = startEvolutionRun(args);
    const { runId } = result;
    const file = join(runDir, 'proposals.json');
    const call = { ...ctx, runId, file };
    const attach = (conversationId = 'strong-' + runId) => attachEvolutionRun({ ...call, conversationId });
    const save = (values = {}) => writeFileSync(file, JSON.stringify({ runId, decisions, proposals: [proposal], ...values }));
    const submit = (values, options) => { save(values); return importEvolutionReport({ ...call, ...options }); };
    return { ...result, args, file, call, attach, save, submit };
  }
  async function cli(...args) {
    let output = '';
    const code = await runEvolutionCli([...args, '--data-dir', dataDir, '--json'], {
      stdout: text => { output += text; }
    });
    return { code, result: JSON.parse(output) };
  }
  const inbox = () => listInboxProposals(ctx);
  return { ctx, cli, ws, workspace, other, start, inbox, topics, proposal, decisions };
}

test('提炼回合绑定强模型会话，CLI 整批导入，重复调用、跨回合去重与报告查询', async t => {
  const { ctx, cli, workspace, start, inbox, proposal } = fixture(t);
  const run = start({ automatic: true });
  assert.equal(run.ok, true, run.error);
  assert.equal(startEvolutionRun(run.args).reason, 'directory_reused');
  assert.equal(run.submit().reason, 'not_attached');
  assert.equal(run.attach().ok, true);
  assert.equal(run.attach('other').ok, false);
  const command = ['import-proposals', '--workspace', workspace, '--run-id', String(run.runId), '--file', run.file];
  const first = await cli(...command);
  assert.equal(first.code, 0, first.result.error);
  assert.equal(first.result.accepted, 1);
  assert.equal(inbox()[0].status, 'pending');
  assert.deepEqual(inbox()[0].evidence.sessions, ['sample-0']);
  assert.deepEqual(inbox()[0].evidence.topicKeys, ['user_feedback:instruction']);
  assert.equal((await cli(...command)).result.replayed, true);
  assert.equal(inbox()[0].evidence.count, 1);
  assert.equal(run.submit({ proposals: [{ ...proposal, title: '改写' }] }).reason, 'result_conflict');
  assert.equal(failEvolutionRun(run.call).reason, 'run_closed');
  const { result: detail } = await cli('report', '--run-id', String(run.runId));
  assert.equal(detail.report.status, 'completed');
  assert.equal(detail.report.summary.automatic, true);
  assert.equal(detail.report.summary.accepted, 1);
  assert.equal(detail.report.summary.discarded, 1);
  assert.deepEqual(detail.decisions[0].proposalIds, [inbox()[0].id]);
  assert.equal(detail.decisions[0].model, detail.report.model);
  assert.equal(detail.decisions[1].canReconsider, true);
  const { result: one } = await cli('report', '--decision-id', String(detail.decisions[1].id));
  assert.equal(one.topic.snapshot.category, 'tests');
  const next = start();
  assert.equal(next.attach(detail.report.conversationId).reason, 'invalid_conversation');
  assert.equal(next.attach().ok, true);
  assert.equal(next.submit().deduplicated, 1);
  assert.equal(inbox().length, 1);
  assert.equal(inbox()[0].evidence.count, 2);
  const page = await cli('report', '--workspace', workspace, '--limit', '1');
  assert.equal(page.result.reports[0].id, next.runId);
  assert.equal(listEvolutionReports({ ...ctx, beforeId: next.runId }).reports[0].id, run.runId);
  assert.equal((await cli('report', '--run-id', '1', '--decision-id', '2')).code, 1);
});

test('旧提案不能伪造回合身份或覆盖已绑定的报告证据', t => {
  const { start, ctx, inbox, proposal, ws } = fixture(t);
  const run = start();
  assert.ok(run.attach().ok && run.submit().ok);
  const before = inbox()[0];
  const other = { ...proposal, workspaceHash: ws, evidence: { source: 'panel' } };
  assert.equal(createInboxProposal(other, ctx).reason, 'dedupe_conflict');
  assert.deepEqual(inbox()[0], before);
  assert.equal(createInboxProposal({ ...other, title: '伪造来源', evidence: before.evidence }, ctx).reason, 'invalid_source');
  assert.equal(inbox().length, 1);
});

for (const variant of ['workspace', 'kind', 'collision']) {
  test('提炼入箱后不能越过登记范围或覆盖后写记忆 ' + variant, t => {
    const { start, ctx, inbox, workspace, ws } = fixture(t);
    const run = start();
    assert.ok(run.attach().ok && run.submit().ok);
    const item = inbox()[0];
    if (variant === 'collision') {
      const other = upsertProjectMemory({ workspaceHash: ws, scope: 'project_private', sourceType: 'native',
        title: item.draftPayload.title, guidance: '事后重新确认的内容', category: 'lesson' }, ctx);
      assert.ok(other.id);
    }
    const decision = applyInboxProposalDecision({
      ...ctx, proposalId: item.id, decision: 'approved',
      workspaceRoot: variant === 'workspace' ? join(workspace, '..') : workspace,
      ...(variant === 'kind' ? { targetKind: 'memory_global' } : {})
    });
    assert.equal(decision.ok, false);
    assert.equal(inbox()[0].status, 'pending');
    const db = openEvolutionDb({ ...ctx, readOnly: true });
    try {
      const rows = db.prepare('SELECT guidance FROM project_memories').all();
      assert.deepEqual(rows.map(row => row.guidance), variant === 'collision' ? ['事后重新确认的内容'] : []);
    } finally { db.close(); }
  });
}

test('旧申请无事务时不得直写，事务内去重校验项目、目标和草稿', t => {
  const { ctx, proposal, ws, other, inbox } = fixture(t);
  const item = { ...proposal, dedupeKey: 'case', workspaceHash: ws };
  const db = openEvolutionDb(ctx);
  try { assert.throws(() => createInboxProposalInTx(db, item), /事务/); }
  finally { db.close(); }
  withEvolutionWriteTransaction(db => {
    const first = createInboxProposalInTx(db, item);
    assert.ok(first.id);
    assert.equal(createInboxProposalInTx(db, item).id, first.id);
    for (const overrides of [{ workspaceHash: other }, { targetKind: 'memory_global' }, { draftPayload: { guidance: '另一条' } }]) {
      assert.equal(createInboxProposalInTx(db, { ...item, ...overrides }).reason, 'dedupe_conflict');
    }
  }, ctx);
  assert.equal(inbox().length, 1);
});

test('容量不足、去重冲突与数据库中断均整批回滚，修复后同轮可重试', t => {
  const { ctx, start, inbox, proposal, decisions } = fixture(t);
  const run = start();
  assert.ok(run.attach().ok);
  const two = {
    decisions: [decisions[0], { ...decisions[1], verdict: 'accepted', proposalIndexes: [1] }],
    proposals: [proposal, { ...proposal, title: '复核类型' }]
  };
  assert.equal(run.submit(two, { inboxSoftCap: 1 }).reason, 'inbox_full');
  assert.equal(inbox().length, 0);
  assert.equal(run.submit({ ...two, proposals: [proposal, { ...proposal, draftPayload: { guidance: '其他' } }] }).reason,
    'dedupe_conflict');
  assert.equal(inbox().length, 0);
  const lock = acquireExclusiveLock(ctx);
  try { assert.equal(run.submit(two).ok, false); }
  finally { releaseExclusiveLock(lock); }
  withEvolutionWriteTransaction(db => db.exec("CREATE TRIGGER interrupt BEFORE UPDATE OF status ON evolve_runs " +
    "BEGIN SELECT RAISE(ABORT,'stop'); END"), ctx);
  assert.equal(run.submit(two).ok, false);
  assert.equal(inbox().length, 0);
  assert.deepEqual(getEvolutionReport(run.call).decisions, []);
  assert.equal(getEvolutionReport(run.call).report.status, 'running');
  withEvolutionWriteTransaction(db => db.exec('DROP TRIGGER interrupt'), ctx);
  assert.equal(run.submit(two).accepted, 2);
});

test('拒绝伪造主题、会话、回合文件、证据、结论或提案范围，不泄漏拒绝内容', t => {
  const { start, topics, proposal, decisions, other, inbox } = fixture(t);
  assert.equal(start({ model: 'flash' }).reason, 'invalid_run');
  assert.equal(start({ topics: [] }).reason, 'insufficient_evidence');
  assert.equal(start({ topics: [{ ...topics[0], signalIds: [3] }] }).reason, 'scope_mismatch');
  assert.equal(start({ topics: [{ ...topics[0], signalIds: [2] }] }).reason, 'insufficient_evidence');
  const run = start();
  assert.ok(run.attach().ok);
  assert.equal(run.submit({}, { workspaceHash: other }).reason, 'scope_mismatch');
  assert.equal(run.submit({}, { file: start().file }).reason, 'invalid_file');
  for (const values of [
    { runId: run.runId + 1 }, { model: 'flash' }, { decisions: [] }, { proposals: [] }, { proposals: [proposal, proposal] },
    ...[{ topicKey: 'unknown' }, { topicKey: topics[1].topicKey }, { verdict: 'pass' }, { reason: '' }, { proposalIndexes: [] },
      { proposalIndexes: [1] }, { memoryId: 1 }, { signalIds: [2] }, { proposalIndexes: [0, 0] }, { verdict: 'discarded' }]
      .map(change => ({ decisions: [{ ...decisions[0], ...change }, decisions[1]] })),
    ...[{ targetKind: 'memory_shared' }, { workspaceHash: other }, { evidence: { sessions: ['fake'] } },
      { draftPayload: { guidance: '新内容', supersedes: [1] } }, { title: 'token=abcdef01234567890123456789' }]
      .map(change => ({ proposals: [{ ...proposal, ...change }] }))
  ]) {
    const outcome = run.submit(values);
    assert.equal(outcome.ok, false);
    assert.doesNotMatch(JSON.stringify(outcome), /abcdef0/);
    assert.equal(inbox().length, 0);
  }
  assert.equal(run.submit({ decisions: [decisions[0], { ...decisions[1], verdict: 'merged', proposalIndexes: [0] }] }).ok, true);
  assert.equal(inbox().length, 1);
  assert.deepEqual(inbox()[0].evidence.topicKeys, topics.map(t => t.topicKey));
});

test('全局主题兼容跨项目及项目外证据，不得越权生成项目提案或补丁', t => {
  const { start, topics, proposal, decisions, inbox } = fixture(t);
  const run = start({ workspaceHash: '', kind: 'global', topics: [{ ...topics[0], workspaceHash: '', signalIds: [1, 3, 4] }] });
  assert.ok(run.attach().ok);
  const submit = p => run.submit({ decisions: [decisions[0]], proposals: [p] });
  assert.equal(submit(proposal).reason, 'scope_mismatch');
  assert.equal(submit({ ...proposal, targetKind: 'rule_patch', draftPayload: { target: 'project', text: '先检查' } }).reason, 'scope_mismatch');
  assert.equal(submit({ ...proposal, targetKind: 'memory_global' }).ok, true);
  assert.deepEqual(inbox()[0].evidence.signalIds, [1, 3, 4]);
  assert.equal(inbox()[0].workspaceHash, '');
});

test('仅原剔除项可独立定点重审，启动失败可重试，实际改判才记账', t => {
  const { ctx, start, decisions, topics, proposal } = fixture(t);
  const run = start();
  assert.ok(run.attach().ok);
  assert.ok(run.submit().ok);
  const [yes, no] = getEvolutionReport(run.call).decisions;
  const ref = { ...ctx, decisionId: no.id };
  const retry = (overrides = {}) => start({ kind: 'reconsider', topics: undefined, decisionId: no.id, ...overrides });
  assert.equal(retry({ decisionId: yes.id }).reason, 'not_discarded');
  assert.equal(retry({ topics }).reason, 'scope_mismatch');
  assert.equal(retry({ automatic: true }).reason, 'scope_mismatch');
  const failed = retry();
  assert.equal(failed.ok, true);
  assert.equal(retry().reason, 'already_reconsidered');
  assert.equal(failEvolutionRun({ ...failed.call, reason: 'launch_failed' }).ok, true);
  assert.equal(failed.attach().ok, false);
  const next = retry();
  assert.ok(next.attach().ok);
  assert.equal(next.submit().ok, false);
  assert.equal(getEvolutionDecision(ref).decision.overturnedMs, null);
  assert.equal(next.submit({
    decisions: [{ ...decisions[0], topicKey: topics[1].topicKey }], proposals: [{ ...proposal, title: '新证据' }]
  }).ok, true);
  const { decision } = getEvolutionDecision(ref);
  assert.equal(decision.overturnedMs, ctx.now);
  assert.equal(decision.canReconsider, false);
  assert.equal(getEvolutionReport(next.call).report.summary.decisionId, no.id);
  assert.equal(retry().ok, false);
});

test('重审不采纳保留原判，证据缺失时不发起，原判断仍能查回', t => {
  const { ctx, start, decisions } = fixture(t);
  const discard = decisions.map(d => ({ topicKey: d.topicKey, reason: '待核实', verdict: 'discarded' }));
  const run = start();
  assert.ok(run.attach().ok);
  assert.ok(run.submit({ decisions: discard, proposals: [] }).ok);
  const [first, second] = getEvolutionReport(run.call).decisions;
  const retry = id => start({ kind: 'reconsider', decisionId: id, topics: undefined });
  const again = retry(first.id);
  assert.ok(again.attach().ok);
  assert.ok(again.submit({ decisions: [discard[0]], proposals: [] }).ok);
  assert.equal(getEvolutionDecision({ ...ctx, decisionId: first.id }).decision.overturnedMs, null);
  assert.equal(retry(first.id).reason, 'already_reconsidered');
  withEvolutionWriteTransaction(db => db.exec('DELETE FROM friction_signals'), ctx);
  assert.equal(retry(second.id).reason, 'insufficient_evidence');
  const detail = getEvolutionDecision({ ...ctx, decisionId: second.id });
  assert.equal(detail.decision.reconsiderReason, 'insufficient_evidence');
  assert.equal(detail.decision.reason, '待核实');
});

test('具名复审提示明确触发器格式和保留项，拒绝时指出提案下标而不回显输入', async t => {
  const { ctx, ws, start, inbox, cli } = fixture(t);
  const { id } = upsertProjectMemory({ workspaceHash: ws, title: '合成条目', guidance: '检查参数' }, ctx);
  const topic = { topicKey: 'review:' + id, memoryIds: [id], allowedTargets: ['memory_update'] };
  const run = start({ kind: 'review', topics: [topic] });
  assert.ok(run.attach().ok);
  const marker = 'never-echo-this-input';
  const submit = triggers => {
    const patch = { body: '先核对参数', ...(triggers !== undefined ? { triggers } : {}) };
    const proposals = [{ targetKind: 'memory_update', title: '补充检查方法',
      draftPayload: { memoryId: id, operation: 'rewrite', action: 'update', reason: '补充', patch } }];
    run.save({ decisions: [{ topicKey: topic.topicKey, verdict: 'accepted', reason: '核对', proposalIndexes: [0] }], proposals });
    return cli('import-proposals', '--run-id', String(run.runId), '--file', run.file);
  };
  for (const shape of [{ keywords: [marker] }, [{ kind: 'fingerprint', value: marker }]]) {
    const { result, code } = await submit(shape);
    assert.equal(code, 1);
    assert.equal(result.reason, 'invalid_proposal');
    assert.match(result.error, /proposals\[0\]\.draftPayload\.patch\.triggers/);
    assert.match(result.error, /数组/);
    assert.match(result.error, /fingerprint/);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
    assert.deepEqual(inbox(), []);
    assert.equal(getEvolutionReport(run.call).decisions.length, 0);
  }
  assert.equal((await submit(undefined)).code, 0);
  assert.equal(inbox().length, 1);
  assert.equal(inbox()[0].status, 'pending');
  const text = buildEvolveRulesText();
  assert.match(text, /patch\.triggers.*省略/);
  assert.match(text, /数组.*kind.*value/);
  assert.match(text, /不得.*fingerprint/);
});

test('记忆复审核对事件主体和升档校准，一条判断可同时提交内容修订与命令守卫', t => {
  const { ctx, ws, start, inbox } = fixture(t);
  const { id } = upsertProjectMemory({ workspaceHash: ws, title: '检查调用', guidance: '核对参数' }, ctx);
  const other = upsertProjectMemory({ workspaceHash: ws, title: '另一条', guidance: '核对作用域' }, ctx);
  assert.equal(recordMemoryEvents(['a', 'b'].map(conversationId => ({
    memoryId: id, workspaceHash: ws, eventType: 'failed', conversationId
  })), ctx).inserted, 2);
  const topic = { topicKey: 'review:' + id, eventIds: [1, 2], memoryIds: [id], allowedTargets: ['memory_update', 'tier_change'] };
  assert.equal(start({ kind: 'review', topics: [{ ...topic, memoryIds: [other.id] }] }).reason, 'insufficient_evidence');
  const run = start({ kind: 'review', topics: [topic] });
  assert.ok(run.attach().ok);
  const submit = (mode, memoryId = id) => run.submit({
    decisions: [{ topicKey: topic.topicKey, memoryId: id, verdict: 'accepted', reason: '反例增加', proposalIndexes: [0, 1] }],
    proposals: [
      { targetKind: 'memory_update', title: '扩充', draftPayload: { memoryId, action: 'update', patch: { body: '检查全部参数' }, reason: '改写' } },
      { targetKind: 'tier_change', title: '升档', draftPayload: { memoryId: id, toTier: 'T3',
        guard: { mode, patterns: calibratedGuardPatterns() }, reason: '再次出错' } }
    ]
  });
  assert.equal(submit('warn', other.id).reason, 'scope_mismatch');
  assert.equal(submit('deny').reason, 'invalid_proposal');
  assert.equal(inbox().length, 0);
  assert.equal(submit('warn').accepted, 2);
  assert.equal(getEvolutionReport(run.call).decisions[0].proposalIds.length, 2);
  assert.ok(inbox().every(p => p.status === 'pending'));
});
