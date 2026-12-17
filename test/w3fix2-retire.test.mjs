import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import {
  createInboxProposal, getMemoryIndexPath, getProjectMemoryById, listInboxProposals, readMemoryIndex,
  updateMemoryContent
} from '../src/core/evolution-store.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { rollbackMemoryRevision, saveMemory } from '../src/core/memory-service.mjs';
import { reviewMemories } from '../src/core/memory-review.mjs';
import { previewTierChange, syncGuardPermits } from '../src/core/memory-tier-change.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const DAY = 86_400_000;
const now = Date.parse('2026-12-10T12:00:00Z');
const month = 30 * DAY;

function fixture(t, { approveGuard = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-retire-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sub = name => mkdirSync(join(root, name), { recursive: true });
  const ctx = { dataDir: sub('data'), workspaceRoot: sub('repo'), appDataDir: sub('app'), now };
  const hash = workspaceHash(ctx.workspaceRoot);
  const add = (title, triggers) => {
    const res = saveMemory({
      type: 'lesson', workspaceRoot: ctx.workspaceRoot, title, body: '改用独立脚本',
      why: '规范参数', howToApply: '演示环境', triggers
    }, { ...ctx, now: now - 40 * DAY });
    assert.ok(res.ok, res.message);
    return res.id;
  };
  const id = add('原提示');
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
  // T1 用于核实退役所需的连续保护。另保留同根因的真实 T2，停用期间仍要提醒。
  function addCommandReminder() {
    const commandId = add('原命令提醒', { commands: ['node -e :escaped_quote'] });
    assert.equal(getProjectMemoryById(commandId, ctx).tier, 'T2');
    return commandId;
  }
  const guardId = add('同根因守卫');
  const permit = join(ctx.dataDir, 'command-guards', guardId + '.json');
  const reminder = () => getProjectMemoryById(id, ctx);
  const inbox = () => listInboxProposals(ctx).find(p => p.targetKind === 'memory_update');
  const tier = (toTier, at) => {
    const opts = { ...ctx, now: at };
    const draftPayload = { memoryId: guardId, toTier, reason: '复核脚本约束' };
    if (toTier === 'T3') draftPayload.guard = { mode: 'warn', patterns: ['node -e :escaped_quote'] };
    const { id: proposalId } = createInboxProposal({
      title: '调整命令守卫', targetKind: 'tier_change', workspaceHash: hash, draftPayload
    }, opts);
    const { approvalHash } = previewTierChange({ ...opts, proposalId });
    const res = applyInboxProposalDecision({ ...opts, proposalId, approvalHash, decision: 'approved' });
    assert.ok(res.ok && !res.permitPending && !res.indexPending, res.error);
    return res.revisionId;
  };
  const first = approveGuard && tier('T3', now - 31 * DAY);
  const offered = (at, memoryId = id) => {
    const review = reviewMemories({ ...ctx, now: at });
    assert.ok(review.ok, review.error);
    return review.topics.some(topic => topic.snapshot.memory.id === memoryId && topic.snapshot.operations.includes('retire'));
  };
  function prepare({ omitProof = false } = {}) {
    const round = exportEvolveRound({ ...ctx, kind: 'review' });
    assert.equal(round.topics.length, 1);
    const topic = round.topics[0];
    assert.deepEqual(topic.snapshot.guardingIds, [guardId]);
    if (omitProof) delete topic.snapshot.guardingIds;
    const { runId } = startEvolutionRun({ ...ctx, ...round });
    assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'retire-' + runId }).ok);
    const file = join(round.runDir, 'proposals.json');
    writeFileSync(file, JSON.stringify({
      runId, decisions: [{ topicKey: topic.topicKey, verdict: 'accepted', reason: '已有守卫', proposalIndexes: [0] }],
      proposals: [{ title: '退役原提醒', targetKind: 'memory_update', draftPayload: {
        memoryId: id, action: 'forget', operation: 'retire', reason: '已获保护', patch: {}
      } }]
    }));
    return at => importEvolutionReport({ ...ctx, now: at, file, runId });
  }
  function request() {
    const submitted = prepare()(now);
    assert.ok(submitted.ok, submitted.error);
    return inbox().id;
  }
  const approve = (proposalId, at) => applyInboxProposalDecision({
    ...ctx, proposalId, decision: 'approved', now: at
  });
  function keep(proposalId, at) {
    const before = reminder();
    const bytes = readFileSync(before.filePath);
    assert.equal(approve(proposalId, at).ok, false);
    assert.equal(inbox().status, 'pending');
    assert.deepEqual(reminder(), before);
    assert.deepEqual(readFileSync(before.filePath), bytes);
  }
  function checkHook(conversationId, at, hard) {
    const action = dispatchHookEvent('PreToolUse', {
      conversationId, rootConversationId: conversationId, workspaceRoot: ctx.workspaceRoot,
      toolCall: { name: 'run_command', id: conversationId, args: { CommandLine: 'node -e "console.log(\\"demo\\")"' } }
    }, { ...ctx, now: at });
    assert.equal(action.decision, 'deny');
    assert.equal(action.reason.includes('天工命令守卫'), hard);
    if (!hard) assert.match(action.reason, /天工记忆提醒·执行前/);
  }
  return { ctx, id, hash, guardId, first, permit, reminder, inbox, tier, offered, prepare, request, approve, keep, checkHook, addCommandReminder };
}

test('仅伪造 T3 数据库档位及升档时间，不具备退役所需的执行许可', t => {
  const f = fixture(t, { approveGuard: false });
  assert.ok(updateMemoryContent(f.guardId, { tier: 'T3' }, {
    ...f.ctx, now: now - 31 * DAY, action: 'tier_change'
  }).ok);
  assert.equal(f.offered(now), false);
});

for (const action of ['撤销原批准', '降档后撤销', '降档后重批', '遗失后补签']) {
  test(action + '从恢复实际生效开始重新计算三十天，不能追溯停用期', t => {
    const f = fixture(t);
    const proposal = f.request();
    const commandId = f.addCommandReminder();
    f.checkHook('before', now, true);
    const restored = now + 10 * DAY;
    const missing = action === '遗失后补签';
    const undo = (revisionId, at) => {
      const result = rollbackMemoryRevision(revisionId, { ...f.ctx, now: at });
      assert.ok(result.ok, result.message);
      return result.revisionId;
    };
    let down;
    if (missing) unlinkSync(f.permit);
    else if (action === '撤销原批准') down = undo(f.first, now + 1);
    else down = f.tier('T1', now + 1);
    f.checkHook('during', now + DAY, false);
    if (missing) assert.ok(syncGuardPermits({ ...f.ctx, now: restored }));
    else if (action === '降档后重批') f.tier('T3', restored);
    else undo(down, restored);
    f.checkHook('after', restored + 1, true);
    f.keep(proposal, restored + 2);
    assert.equal(f.offered(restored + month - 1), false);
    assert.equal(f.offered(restored + month), true);
    assert.equal(f.offered(restored + month, commandId), false);
  });
}

for (const fault of ['许可缺失', '许可破损', '签发时刻被改', '送达索引缺失', '守卫原件被改']) {
  test(fault + '时复审不再出题，待审退役保留原件和审核记录', t => {
    const f = fixture(t);
    const proposal = f.request();
    f.addCommandReminder();
    const raw = JSON.parse(readFileSync(f.permit, 'utf8'));
    if (fault === '许可缺失') unlinkSync(f.permit);
    if (fault === '许可破损') writeFileSync(f.permit, '{"malformed":true}');
    if (fault === '签发时刻被改') {
      writeFileSync(f.permit, JSON.stringify({ ...raw, issuedMs: now - 35 * DAY }, null, 2) + '\n');
    }
    if (fault === '送达索引缺失') unlinkSync(getMemoryIndexPath(f.hash, f.ctx.dataDir));
    if (fault === '守卫原件被改') writeFileSync(getProjectMemoryById(f.guardId, f.ctx).filePath, '暂缓执行');
    if (fault === '许可破损' || fault === '签发时刻被改') {
      const damaged = readFileSync(f.permit);
      assert.equal(syncGuardPermits({ ...f.ctx, now: now + 1 }), false);
      assert.deepEqual(readFileSync(f.permit), damaged);
      f.checkHook('soft', now + 2, false);
    }
    f.keep(proposal, now + 3);
    assert.equal(f.offered(now + 4), false);
  });
}

for (const omitProof of [false, true]) {
  test((omitProof ? '缺守卫编号的复审主题' : '出题后许可失效') + '不能提交退役提案', t => {
    const f = fixture(t);
    const submit = f.prepare({ omitProof });
    if (!omitProof) unlinkSync(f.permit);
    assert.equal(submit(now + 1).ok, false);
    assert.equal(f.inbox(), undefined);
    assert.equal(f.reminder().status, 'active');
  });
}

for (const schemaVersion of [1, 2]) {
  test('旧格式许可 v' + schemaVersion + ' 还能拦截，但不能证明已连续生效三十天', t => {
    const f = fixture(t);
    const proposal = f.request();
    const { guard } = readMemoryIndex(f.hash, f.ctx).entries.find(e => e.id === f.guardId);
    const fields = [f.guardId, guard];
    const record = { schemaVersion };
    if (schemaVersion === 2) fields.push(record.batch = 'a'.repeat(32));
    record.approval = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    writeFileSync(f.permit, JSON.stringify(record, null, 2) + '\n');
    f.checkHook('legacy', now + 1, true);
    f.keep(proposal, now + 2);
    assert.equal(f.offered(now + 3), false);
  });
}

test('同一条记忆重批后满三十天可以重新出题，但旧提案不能换用另一条守卫审批', t => {
  const f = fixture(t);
  const old = f.request();
  f.tier('T3', now + 1);
  assert.equal(f.offered(now + month + 1), true);
  f.keep(old, now + month + 2);
});
