import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { applyInboxProposalDecision, validateProposalInput } from '../src/core/evolution-engine.mjs';
import {
  createInboxProposal, decideInboxProposal, getProjectMemoryById, insertFrictionSignals,
  consumeMemoryFeedbackSignals, listInboxProposals, listMemoryRevisions, openEvolutionDb, readMemoryIndex
} from '../src/core/evolution-store.mjs';
import { saveMemory, updateMemory, applyMemoryPatch, applyMemoryForget, rollbackMemoryRevision } from '../src/core/memory-service.mjs';
import { hasGuardPermit } from '../src/core/command-guard-permit.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-hard-'));
  const ws = join(root, 'project');
  const dataDir = join(root, 'data');
  for (const p of [ws, dataDir]) mkdirSync(p);
  const opts = { dataDir, appDataDir: join(root, 'ag'), pluginRoot: join(root, 'plugin'), portFile: join(root, 'none') };
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({ ...opts, supervisor });
  t.after(async () => {
    await bridge.stop();
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = (method, params = {}) => bridge.dispatchRpc('evolution.' + method, params);
  const hash = workspaceHash(ws);
  const form = { workspaceRoot: ws, type: 'lesson', title: '脚本处理', body: '改用脚本文件', why: '避免转义错误', howToApply: '使用命令解释器时' };
  const saved = saveMemory(form, opts);
  assert.ok(saved.ok, saved.message);
  const memoryId = saved.id;
  const draft = { memoryId, fromTier: 'T1', toTier: 'T3', reason: '同一风险反复出现',
    guard: { mode: 'warn', patterns: ['node -e :escaped_quote'] } };
  const propose = async (body = draft, targetKind = 'tier_change') => {
    const res = await rpc('proposeChange', { memoryId, targetKind, draftPayload: body });
    return res.proposalId;
  };
  const decide = (proposalId, data = {}) => rpc('decideProposal', { proposalId, action: 'approve_private', workspaceRoot: ws, ...data });
  const preview = proposalId => rpc('previewChange', { proposalId, workspaceRoot: ws });
  const get = () => getProjectMemoryById(memoryId, opts);
  const entry = () => readMemoryIndex(hash, opts).entries.find(m => m.id === memoryId);
  return { opts, form, rpc, get, entry, memoryId, ws, hash, draft, propose, preview, decide };
}

test('旧宽命令不得经补关键词或手动调档重新启用，收窄后可正常提醒', async t => {
  const { memoryId, opts, get, propose, preview, entry } = fixture(t);
  const original = { triggers: [{ kind: 'command', value: 'rg *' }] };
  assert.ok(applyMemoryPatch(memoryId, { ...original, tier: 'T1' }, { actor: 'panel' }, opts).ok);
  const attempt = triggers => updateMemory({ id: memoryId, reason: '修订条件', triggers }, opts);
  assert.match(attempt({ keywords: ['演示'] }).message, /过宽/);
  assert.equal(get().tier, 'T1');
  assert.ok(applyMemoryPatch(memoryId, { tier: 'T0' }, { actor: 'panel' }, opts).ok);
  const id = await propose({ memoryId, fromTier: 'T0', toTier: 'T2', reason: '恢复提醒' });
  await assert.rejects(() => preview(id), /过宽/);
  assert.equal(get().tier, 'T0');
  assert.ok(attempt({ commands: ['rg --files'] }).ok);
  const result = await preview(id);
  assert.deepEqual(result.reminderPreview.patterns, ['rg --files']);
  assert.equal(result.reminderPreview.available, false);
  assert.equal(entry(), undefined);
});

test('面板提交的不同守卫不能被相同档位的标题吞掉', async t => {
  const { draft, propose, preview } = fixture(t);
  const strict = await propose({ ...draft, guard: { mode: 'deny', patterns: ['python :heredoc'] } });
  const warn = await propose();
  assert.notEqual(strict, warn);
  assert.equal(await propose(), warn);
  assert.notEqual((await preview(strict)).approvalHash, (await preview(warn)).approvalHash);
});

test('守卫按受审批的模式与原作用域落地，禁止未校验模式、伪造回放或用普通写入绕过', async t => {
  const { rpc, draft, memoryId, propose, preview, decide, get, opts, entry, form } = fixture(t);
  const info = await rpc('getGuardOptions', { memoryId, patterns: draft.guard.patterns });
  assert.equal(info.calibration.warn, true);
  assert.equal(info.calibration.deny, false);
  for (const guard of [
    { ...draft.guard, mode: 'deny' }, { ...draft.guard, certified: true },
    { ...draft.guard, patterns: ['.*'] }, { ...draft.guard, excluded: ['a'.repeat(64)] }
  ]) await assert.rejects(propose({ ...draft, guard }));
  const id = await propose();
  assert.equal(decideInboxProposal(id, 'approved', opts).updated, 0);
  await assert.rejects(decide(id));
  assert.equal(get().tier, 'T1');
  const before = await preview(id);
  assert.equal(before.guidance, form.body);
  assert.equal(before.workspaceHash, workspaceHash(form.workspaceRoot));
  assert.equal(applyMemoryPatch(memoryId, { body: '使用文件执行' }, { actor: 'panel' }, opts).ok, true);
  await assert.rejects(decide(id, { approvalHash: before.approvalHash }));
  const approved = await decide(id, { approvalHash: (await preview(id)).approvalHash });
  assert.ok(approved.ok);
  assert.equal(get().tier, 'T3');
  const old = entry().guard;
  assert.ok(hasGuardPermit(memoryId, old, opts));
  assert.equal(saveMemory(form, opts).ok, false);
  assert.equal(applyMemoryForget(memoryId, {}, opts).ok, false);
  await assert.rejects(rpc('setMemoryTier', { id: memoryId, tier: 'T0' }));
  insertFrictionSignals([{ signalType: 'user_correction', target: '#memory-stale',
    payload: { ids: [memoryId], tag: '#memory-stale' } }], opts);
  consumeMemoryFeedbackSignals(opts);
  assert.equal(get().status, 'active');
  const undo = await rpc('rollbackRevision', { memoryId, revisionId: approved.revisionId });
  assert.ok(undo.ok);
  assert.equal(hasGuardPermit(memoryId, old, opts), false);
  assert.equal(get().tier, 'T1');
  assert.equal(entry().guard, undefined);
  const redo = rollbackMemoryRevision(undo.revisionId, opts);
  assert.ok(redo.ok);
  assert.ok(hasGuardPermit(memoryId, entry().guard, opts));
});

test('守卫降档与修订同事务，审批失败恢复原许可，不能跨项目操作或改写后续档位', async t => {
  const { memoryId, propose, preview, decide, get, opts, entry, draft } = fixture(t);
  const cross = createInboxProposal({ title: '另一个工作区', workspaceHash: 'x', targetKind: 'tier_change', draftPayload: draft }, opts);
  await assert.rejects(preview(cross.id));
  const first = await propose();
  const approved = await decide(first, { approvalHash: (await preview(first)).approvalHash });
  const guard = entry().guard;
  const down = await propose({ memoryId, fromTier: 'T3', toTier: 'T2', reason: '改用普通提醒' });
  const next = await preview(down);
  const db = openEvolutionDb(opts);
  try {
    db.exec("CREATE TRIGGER reject_it BEFORE UPDATE OF status ON evolution_inbox BEGIN SELECT RAISE(ABORT,'busy'); END");
    await assert.rejects(decide(down, { approvalHash: next.approvalHash }));
    assert.ok(hasGuardPermit(memoryId, guard, opts));
    assert.equal(get().tier, 'T3');
    assert.equal(listInboxProposals({ ...opts, status: 'pending' }).some(p => p.id === down), true);
    db.exec('DROP TRIGGER reject_it');
  } finally { db.close(); }
  assert.ok((await decide(down, { approvalHash: next.approvalHash })).ok);
  assert.equal(get().tier, 'T2');
  assert.equal(hasGuardPermit(memoryId, guard, opts), false);
  assert.equal(rollbackMemoryRevision(approved.revisionId, opts).ok, false);
  assert.equal(listMemoryRevisions(memoryId, opts).filter(r => r.action === 'tier_change').length, 2);
});

test('规则补丁在预览、明确确认和撤销时核对内容与项目；过期按钮不能反向操作', async t => {
  const { rpc, opts, ws, memoryId, propose, decide, preview, get } = fixture(t);
  const target = join(ws, '.agents', 'rules', 'tiangong.md');
  const hand = join(ws, 'AGENTS.md');
  writeFileSync(hand, '原规则\n');
  const id = await propose({ memoryId, target: 'project', text: '合并前先核对契约。' }, 'rule_patch');
  const view = await preview(id);
  assert.ok(view.requiresProjectConfirmation);
  assert.match(view.diff, /合并前/);
  assert.equal(existsSync(target), false);
  const approval = { approvalHash: view.approvalHash, immediate: true };
  await assert.rejects(decide(id, approval));
  const result = await decide(id, { ...approval, confirmProject: true });
  assert.equal(result.status, 'applied');
  assert.equal(get().tier, 'T4');
  assert.ok(readFileSync(target, 'utf8').includes('合并前'));
  assert.equal(rollbackMemoryRevision(result.revisionId, opts).code, 'RULE_PATCH');
  const payload = { ...approval, confirmProject: true, proposalId: id };
  await assert.rejects(rpc('undoRulePatch', { ...payload, expectedStatus: 'queued' }));
  const undo = await rpc('undoRulePatch', { ...payload, expectedStatus: 'applied' });
  assert.equal(undo.status, 'undone');
  assert.equal(existsSync(target), false);
  assert.equal(get().tier, 'T1');
  assert.equal(readFileSync(hand, 'utf8'), '原规则\n');
});

test('校准建议只接收允许的当前值与目标，审批后在记忆台逐项撤销', async t => {
  const { rpc, decide, opts } = fixture(t);
  const draftPayload = { settingPath: 'dailyReview.minSubstantiveFiles', currentValue: 3, suggestedValue: 5, reason: '审查反馈' };
  const input = { targetKind: 'tiangong_calibration', title: '调整审查阈值', draftPayload };
  assert.equal(validateProposalInput({ ...input, draftPayload: { ...draftPayload, settingPath: 'enabled' } }).ok, false);
  const id = createInboxProposal(input, opts).id;
  assert.equal(decideInboxProposal(id, 'approved', opts).updated, 0);
  const result = await decide(id);
  assert.ok(result.ok);
  const applied = (await rpc('listCalibrations')).items.find(x => x.settingPath === draftPayload.settingPath);
  assert.equal(applied.after, 5);
  assert.equal((await rpc('undoCalibration', { id: applied.id })).ok, true);
  assert.ok((await rpc('listCalibrations')).items.find(x => x.id === applied.id).undoneMs);
  assert.equal(applyInboxProposalDecision({ ...opts, proposalId: id, decision: 'rejected' }).ok, false);
});
