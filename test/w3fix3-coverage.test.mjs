import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import {
  consumeMemoryFeedbackSignals, createInboxProposal, getProjectMemoryById, listInboxProposals, listMemoryEvents,
  listMemoryRevisions, mergePendingSignalsFile, rebuildMemoryIndex, recordMemoryEvents, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { reviewMemories } from '../src/core/memory-review.mjs';
import { applyMemoryPatch, flushMemoryHealthIndexes, rollbackMemoryRevision, saveMemory } from '../src/core/memory-service.mjs';
import { applyGuardCorrections, previewTierChange } from '../src/core/memory-tier-change.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';

const DAY = 86_400_000;
const now = Date.parse('2026-12-10T12:00:00Z');
const node = 'node -e :escaped_quote';
const python = 'python -c :escaped_quote';
const nodeCall = 'node -e "console.log(\\"demo\\")"';
const pythonCall = 'python -c "print(\\"demo\\")"';
const conditional = 'if (Test-Path ./package.json) { ' + nodeCall + ' }';
const body = 'PowerShell 中的 Python 和 Node 内联脚本遇到嵌套引号时，先写成独立文件。';

function fixture(t, commands, keywords) {
  const root = mkdtempSync(join(tmpdir(), 'tg-review-coverage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sub = name => mkdirSync(join(root, name), { recursive: true });
  const ctx = { dataDir: sub('data'), workspaceRoot: sub('repo'), appDataDir: sub('app'), now };
  const hash = workspaceHash(ctx.workspaceRoot);
  function add(title, text, triggers, workspaceRoot = ctx.workspaceRoot) {
    const saved = saveMemory({ type: 'lesson', workspaceRoot, title, body: text, why: '规范参数',
      howToApply: '演示环境', triggers }, { ...ctx, now: now - 40 * DAY });
    assert.ok(saved.ok, saved.message);
    return saved.id;
  }
  const id = add('原提醒', body, commands ? { commands } : keywords ? { keywords } : undefined);
  const reminder = () => getProjectMemoryById(id, ctx);
  assert.equal(reminder().tier, commands || keywords ? 'T2' : 'T1');
  const inbox = kind => listInboxProposals(ctx).find(p => p.targetKind === kind);
  const approve = (proposalId, options = {}) => applyInboxProposalDecision({
    ...ctx, proposalId, decision: 'approved', ...options
  });
  function prepare(memoryId, at, proposalFor) {
    const opts = { ...ctx, now: at };
    const round = exportEvolveRound({ ...opts, kind: 'review' });
    const index = round.topics.findIndex(topic => topic.snapshot.memory.id === memoryId);
    assert.ok(index >= 0);
    const proposal = proposalFor(round.topics[index].snapshot);
    const { runId } = startEvolutionRun({ ...opts, ...round });
    assert.ok(attachEvolutionRun({ ...opts, runId, conversationId: 'review-' + runId }).ok);
    const file = join(round.runDir, 'proposals.json');
    const decisions = round.topics.map(({ topicKey }, i) => i === index
      ? { topicKey, verdict: 'accepted', memoryId, reason: '复核保护', proposalIndexes: [0] }
      : { topicKey, verdict: 'discarded', reason: '保留原件' });
    writeFileSync(file, JSON.stringify({ runId, decisions, proposals: [proposal] }));
    return () => importEvolutionReport({ ...opts, runId, file });
  }
  function guard(patterns = [node], { generated = false, workspaceRoot = ctx.workspaceRoot } = {}) {
    const opts = { ...ctx, now: now - 31 * DAY };
    const gid = add('守卫' + patterns.join(' '), generated ? '内联脚本要避免嵌套引号。' : body, undefined, workspaceRoot);
    let proposalId;
    if (generated) {
      assert.ok(applyMemoryPatch(gid, { body }, { actor: 'panel' }, { ...ctx, now: now - 37 * DAY }).ok);
      const failures = [34, 33].map(days => ({
        memoryId: gid, workspaceHash: hash, eventType: 'failed', ts: now - days * DAY, conversationId: 'failure-' + days,
        detail: { source: 'attribution', signalType: 'cmd_fail', category: 'pwsh_parser_error', command: nodeCall,
          reportedExitCode: 2, deliveredMs: now - days * DAY - 5000 }
      }));
      assert.equal(recordMemoryEvents(failures, ctx).inserted, 2);
      const submit = prepare(gid, opts.now, snapshot => {
        assert.ok(snapshot.promotion.eligible);
        return snapshot.candidates.find(p => p.targetKind === 'tier_change');
      });
      assert.ok(submit().ok);
      proposalId = inbox('tier_change').id;
    } else {
      proposalId = createInboxProposal({
        title: '命令守卫' + gid, targetKind: 'tier_change', workspaceHash: workspaceHash(workspaceRoot),
        draftPayload: { memoryId: gid, toTier: 'T3', reason: '复核保护', guard: { mode: 'warn', patterns } }
      }, opts).id;
    }
    const preview = previewTierChange({ ...opts, proposalId });
    assert.ok(preview.ok, preview.error);
    assert.deepEqual(preview.guard.patterns, patterns);
    const result = approve(proposalId, { now: opts.now, approvalHash: preview.approvalHash });
    assert.ok(result.ok && !result.permitPending && !result.indexPending, result.error);
    return gid;
  }
  function offered(at = now) {
    const review = reviewMemories({ ...ctx, now: at });
    assert.ok(review.ok, review.error);
    return review.topics.some(topic => topic.snapshot.memory.id === id && topic.snapshot.operations.includes('retire'));
  }
  function retire(gid) {
    return prepare(id, now, snapshot => {
      assert.ok(snapshot.operations.includes('retire'));
      assert.deepEqual(snapshot.guardingIds, [gid]);
      assert.deepEqual(snapshot.guardingRevisionIds, [listMemoryRevisions(gid, ctx)[0].id]);
      return { title: '退役原提醒', targetKind: 'memory_update', draftPayload: {
        memoryId: id, action: 'forget', operation: 'retire', reason: '已有守卫', patch: {}
      } };
    });
  }
  function hook(conversationId, command, at = now - DAY) {
    const result = dispatchHookEvent('PreToolUse', {
      conversationId, rootConversationId: conversationId, workspaceRoot: ctx.workspaceRoot,
      toolCall: { name: 'run_command', id: conversationId, args: { CommandLine: command } }
    }, { ...ctx, now: at });
    if (result.decision !== 'deny') return result.decision;
    if (result.reason.includes('天工命令守卫')) return 'T3';
    assert.match(result.reason, /天工记忆提醒·执行前/);
    return 'T2';
  }
  function merge() {
    mergePendingSignalsFile(ctx);
    consumeMemoryFeedbackSignals(ctx);
  }
  return { ctx, id, hash, reminder, guard, offered, retire, inbox: () => inbox('memory_update'), approve, hook, merge, sub };
}

for (const [label, commands, command, expected = 'T2'] of [
  ['同名直接调用', [node], nodeCall, 'T3'],
  ['同名条件块', [node], conditional],
  ['同名赋值括号', [node], '$value = (' + nodeCall + ')'],
  ['同名管道脚本块', [node], 'Get-Content package.json | ForEach-Object { ' + nodeCall + ' }'],
  ['同名带引号参数', [node], 'node "-e" ' + nodeCall.slice('node -e '.length)],
  ['互不重叠', [python], pythonCall],
  ['仅覆盖一项', [python, node], pythonCall]
]) {
  test('两个会话失守后经实际复审升档，保留原命令提醒，' + label, t => {
    const f = fixture(t, commands);
    f.guard([node], { generated: true });
    assert.equal(f.hook('before', command), expected);
    assert.equal(f.hook('guard', nodeCall), 'T3');
    f.merge();
    assert.ok(listMemoryEvents(f.id, f.ctx).some(e => e.conversationId === 'before' &&
      e.eventType === 'delivered' && e.channel === 'context_reminder'));
    assert.equal(f.offered(), false);
    assert.equal(f.reminder().status, 'active');
    assert.deepEqual(f.reminder().commands, commands);
    assert.equal(f.hook('kept', command, now + 1), expected);
  });
}

for (const keywords of [undefined, ['脚本参数']]) {
  test('无命令的' + (keywords ? '关键词提醒' : '开局提示') + '仅可由同项目守卫支持退役，批准与撤销均保留守卫', t => {
    const f = fixture(t, undefined, keywords);
    const original = f.reminder();
    const other = f.sub('other');
    f.guard([node], { workspaceRoot: other });
    assert.equal(f.offered(), false);
    const gid = f.guard([node], { generated: true });
    assert.equal(f.offered(now - DAY - 1), false);
    assert.equal(f.offered(now - DAY), true);
    assert.ok(f.retire(gid)().ok);
    const proposalId = f.inbox().id;
    assert.equal(f.approve(proposalId, { workspaceRoot: other }).ok, false);
    assert.equal(f.inbox().status, 'pending');
    const approved = f.approve(proposalId);
    assert.ok(approved.ok, approved.error);
    assert.equal(f.reminder().status, 'archived');
    assert.equal(f.approve(proposalId).reason, 'already_decided');
    assert.equal(f.hook('after', nodeCall, now + 1), 'T3');
    assert.ok(rollbackMemoryRevision(approved.revisionId, { ...f.ctx, now: now + 2 }).ok);
    assert.equal(f.reminder().status, 'active');
    assert.equal(f.reminder().tier, original.tier);
    assert.deepEqual(f.reminder().triggers, original.triggers);
    assert.equal(f.hook('restored', nodeCall, now + 3), 'T3');
  });
}

for (const [pattern, call] of [[python, pythonCall], ['node -e', 'node -e "console.log(1)"'],
  ['node -e :quoted', 'node -e "console.log(1)"'], ['node * :escaped_quote', 'node -p "(\\"demo\\")"']]) {
  test('手动批准的窄守卫不能代替 ' + pattern, t => {
    const f = fixture(t, [pattern]);
    f.guard();
    assert.equal(f.hook('original', call), 'T2');
    assert.equal(f.hook('guard', nodeCall), 'T3');
    assert.equal(f.offered(), false);
  });
}

test('不能拼接两条不完整的守卫，也不能借用其他项目的完整守卫', t => {
  const f = fixture(t, [node, python]);
  f.guard();
  f.guard([python]);
  f.guard([node, python], { workspaceRoot: f.sub('other') });
  assert.equal(f.offered(), false);
});

for (const spelling of [node, 'Node.EXE  -e :escaped_quote']) {
  test('同文守卫列出全部同名模式仍保留原提醒，兼容 ' + spelling, t => {
    const f = fixture(t, [python, spelling]);
    if (spelling !== node) f.guard([python]);
    f.guard([node, python]);
    assert.equal(f.offered(), false);
    assert.equal(f.hook('wrapped', conditional), 'T2');
    assert.equal(f.hook('node', nodeCall, now + 1), 'T3');
    assert.equal(f.hook('python', pythonCall, now + 2), 'T3');
  });
}

for (const stage of ['入箱', '批准']) {
  for (const [commands, command] of [[[node], conditional], [[node, python], pythonCall]]) {
    test(stage + '时重读新增的命令触发器，不沿用原无命令快照：' + commands, t => {
      const f = fixture(t, undefined, ['脚本参数']);
      const submit = f.retire(f.guard());
      if (stage === '批准') assert.ok(submit().ok);
      const original = f.reminder();
      const bytes = readFileSync(original.filePath);
      const revisions = listMemoryRevisions(f.id, f.ctx);
      const added = upsertProjectMemory({ workspaceHash: f.hash, title: original.title, commands }, f.ctx);
      assert.equal(added.id, f.id);
      rebuildMemoryIndex(f.hash, f.ctx);
      assert.deepEqual(listMemoryRevisions(f.id, f.ctx), revisions);
      const current = f.reminder();
      assert.equal(current.tier, 'T2');
      assert.equal(f.hook('added', command, now), 'T2');
      const result = stage === '批准' ? f.approve(f.inbox().id) : submit();
      assert.equal(result.ok, false);
      assert.equal(result.reason, stage === '批准' ? 'review_conflict' : 'insufficient_evidence');
      assert.match(result.error, /覆盖全部命令/);
      assert.equal(f.inbox()?.status, stage === '批准' ? 'pending' : undefined);
      assert.deepEqual(f.reminder(), current);
      assert.deepEqual(readFileSync(original.filePath), bytes);
      assert.equal(f.hook('retained', command, now + 1), 'T2');
    });
  }
}

test('警告后重试放行保持原范围，误拦收窄排除了真实命令后，即使满三十天仍保留原提醒', t => {
  const f = fixture(t, [node]);
  const gid = f.guard();
  assert.equal(f.hook('same', nodeCall), 'T3');
  assert.equal(f.hook('same', nodeCall, now - DAY + 10), 'allow');
  f.merge();
  assert.equal(f.offered(), false);
  const events = listMemoryEvents(gid, f.ctx);
  const pass = events.find(e => e.eventType === 'guard_pass');
  assert.equal(pass.detail.passKind, 'retry');
  const block = events.find(e => e.eventType === 'guard_block');
  assert.equal(recordMemoryEvents([{
    memoryId: gid, workspaceHash: f.hash, eventType: 'guard_false_block', channel: 'guard', ts: now,
    detail: { ...pass.detail, blockEventId: block.id, passEventId: pass.id, receiptHash: 'f'.repeat(64), exitCode: 0 }
  }], f.ctx).inserted, 1);
  assert.equal(applyGuardCorrections(f.ctx).adjustments.length, 1);
  assert.ok(flushMemoryHealthIndexes(f.ctx));
  const later = now + 31 * DAY;
  assert.equal(f.hook('excluded', nodeCall, later), 'T2');
  assert.equal(f.offered(later), false);
});
