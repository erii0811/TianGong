import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { digest } from '../packages/cat-ride-dragon/src/worktree.mjs';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, success, text, verdict as revise } from './helpers/m2-worktree.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import {
  advanceBlueprintStage, approveBlueprint, bindBlueprintConversation, computeBlueprintHash, confirmBlueprintAttempt,
  getBlueprintSchedule, initBlueprint, matchPathToScopes, readBlueprint, sanitizeBlueprint, updateBlueprint,
  validateBlueprint, renderExecutionBoardMarkdown, reviseBlueprint, manageBlueprintResource,
} from '../src/core/blueprint.mjs';
import { checkBlueprintDelivery, checkSliceDelivery, evaluateSliceEvidence, readDragonMember, verifyStoredDelivery } from '../src/core/blueprint-evidence.mjs';
import { hasAcceptedSlice } from '../src/core/blueprint-graph.mjs';
import { cloneDefaults, saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { reserveDragon, abortDragonReservation, dragonAction, readDragonReviewTarget } from '../src/modules/cat-ride-dragon/blueprint.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';
import { readEngineeringRecovery } from '../src/core/engineering-recovery.mjs';
import { setWorkspaceTrust } from '../packages/cat-ride-dragon/src/index.mjs';
import { evaluateDragonCoordinatorLockGate } from '../src/modules/cat-ride-dragon/guard.mjs';

const cmd = 'node --test';
const owner = 'eng';
const cid = 'g3';
const plan = () => ({ version: 3, kind: 'engineering', goal: '交回', orchestration: 'swarm', envCheck: { checked: true },
  phases: [{ id: 'P', title: '阶段', stages: { freeze: { contracts: [] }, build: { waves: [{ id: 'W', slices: [
    { id: 'S', owner, executor: 'catdragon', tier: 'L2', title: '交付', writeScopes: ['src/code.txt'], inputs: ['outside.txt'],
      resources: ['build'], requires: [], dependsOn: [], verifyCmd: cmd }] }] },
  review: { strategy: 'single', invariants: ['核对全部写入'] },
  verify: { mode: 'live', entryPoints: ['test'] }, land: { regressionCmd: cmd } } }] });
const slice = bp => bp.phases[0].stages.build.waves[0].slices[0];
const ok = r => assert.ok(r.ok, JSON.stringify(r).slice(0, 600));
const denied = r => assert.equal(r.exitCode, 4, JSON.stringify(r).slice(0, 500));

function setup(t, options = {}) {
  const f = fixture(t, { gate: 'G3', workspaceKey: workspaceHash });
  const { workspace, dataDir, root, codexHome } = f;
  const appDataDir = join(root, 'ag');
  mkdirSync(appDataDir);
  const settings = cloneDefaults();
  settings.modules.quotaGuard.quota.enabled = false;
  const policy = settings.modules.catRideDragon;
  Object.assign(policy, { enabled: true, syncBlueprint: true, defaultModel: 'external-test' });
  const save = () => saveSettings(settings, { dataDir });
  save();
  const host = createBlueprintProof({ workspaceRoot: workspace, conversationId: cid, dataDir, appDataDir });
  const ctx = () => ({ ...host.opts(), hostConversationId: cid, sliceId: 'S', match: matchPathToScopes });
  const init = initBlueprint(options.plan || plan(), ctx());
  ok(init);
  assert.equal(init.status, 'needs_confirmation');
  const path = init.blueprintPath;
  const current = () => readBlueprint(path);
  const update = fn => updateBlueprint(path, bp => { fn(bp); return { blueprint: bp }; });
  const reserve = patch => reserveDragon({ ...ctx(), ...patch });
  if (!options.pending) ok(approveBlueprint(ctx()));
  const contract = { ...f.contract, sliceId: 'S', goal: slice(current()).title, writeScopes: ['src/code.txt'],
    contextFiles: ['outside.txt'], verifyCommands: [cmd] };
  const calls = [];
  const exec = async args => {
    calls.push(args.workspace);
    writeFileSync(join(args.workspace, 'src/code.txt'), 'reviewed\n');
    const result = success();
    result.parsedEvents.commandExecutions = options.commands || [{ command: cmd, status: 'completed', exitCode: 0 }];
    return result;
  };
  const deps = { codexHome, gitBin: 'git', getProcessStartTime: () => null, adapter: { exec, resume: exec },
    runVerifyCommand: async command => ({ command, ok: true, exitCode: 0 }) };
  const cli = async (args, input, rootId = cid, record = true) => {
    let out = '';
    const argv = [...args, '--json'];
    const startedAt = host.opts().now;
    const exit = await runCatDragonCli(argv, {
      cwd: workspace, dataDir, appDataDir, env: { ANTIGRAVITY_CONVERSATION_ID: rootId },
      deps, stdinText: JSON.stringify(input), stdout: chunk => { out += chunk; },
    });
    const result = JSON.parse(out);
    assert.equal(result.exitCode, exit);
    if (record && (!exit || exit === 3)) {
      host.opts();
      host.receipt(rootId, 'run_command', { CommandLine: 'catdragon ' + argv.map(x => x.includes(' ') ? '"' + x + '"' : x).join(' '), Cwd: workspace },
        'Command exited with code ' + exit + '.\n' + out, undefined, startedAt);
    }
    return result;
  };
  const dispatch = (attemptId, patch = {}, rootId = cid) => cli(['dispatch', '--attempt', attemptId, '--conversation-id', cid,
    '--contract', '-'], { ...contract, ...patch }, rootId);
  const run = ['--run', contract.runId];
  const review = async () => {
    const audit = await cli(['audit', ...run]);
    ok(audit);
    return { decision: 'approve', runId: contract.runId, candidateDigest: audit.candidateDigest, round: audit.round,
      coverage: [{ file: 'src/code.txt', state: 'inspected' }] };
  };
  const apply = v => cli(['apply', ...run, '--verify', '--verdict', '-'], v);
  const approve = (v, record) => cli(['approve', ...run, '--verdict', '-'], v, cid, record);
  const rollback = () => cli(['rollback', ...run]);
  const accept = () => advanceBlueprintStage({ ...ctx(), status: 'accepted' });
  return { ...f, ctx, current, update, reserve, host, policy, settings, save, calls, deps, cli, contract, dispatch,
    review, apply, approve, rollback, accept, run };
}

const desktopCheck = String.raw`"<USER_HOME>\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\native\\powershell\\pwsh.exe" -Command '${cmd}'`;

function delegatedMember(f, name, role, prompt) {
  const { appDataDir } = f.ctx();
  const id = f.host.member(name);
  const dir = join(appDataDir, 'brain', cid, '.system_generated', 'subagents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, id + '.json'), JSON.stringify({ conversationId: id,
    subagentDescriptor: { typeName: 'research', role } }));
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try { db.prepare('UPDATE conversation_summaries SET killed=0 WHERE conversation_id=?').run(id); }
  finally { db.close(); }
  f.host.receipt(cid, 'invoke_subagent', { TypeName: 'research', Role: role, Prompt: prompt },
    'Created the following subagent:\n' + JSON.stringify({ conversationId: id }, null, 2));
  return id;
}

function reviewGemini(f, name, target, path, content, prompt = target.candidateDigest) {
  const member = delegatedMember(f, name, 'M3 Review', prompt);
  const lines = content.replace(/\n$/, '').split('\n').length;
  f.host.receipt(member, 'read_file', { Path: path }, 'Showing lines 1-' + lines + ' of ' + lines + '\n' + content);
  f.host.receipt(member, 'read_file', { Path: join(f.workspace, 'outside.txt') }, 'Showing lines 1-1 of 1\n1: clean\n');
  f.host.receipt(member, 'send_message', { Recipient: cid, Message: 'M3 ' + target.candidateDigest +
    ' approve\n已核实补丁和验证范围，未见遗漏。' }, 'Sent.');
}

test('M3 纯 Gemini 蓝图无需 GPT 配置，交回后恢复受管原成果并由 GPT 续修，撤旧证且保留作者', async t => {
  const f = setup(t);
  const flags = ['--workspace', f.workspace, '--conversation-id', cid];
  Object.assign(f.policy, { roleSwitchEnabled: true, externalReviewEnabled: false, defaultModel: '' });
  f.save();
  writeFileSync(join(f.codexHome, 'config.toml'), '');
  const { attemptId } = f.reserve();
  const pending = await f.dispatch(attemptId, { executor: 'gemini', reviewer: 'gemini' });
  ok(pending);
  const member = delegatedMember(f, 'implement', 'M3 Engineer', pending.delegationPrompt);
  const patch = (before, after) => ['diff --git a/src/code.txt b/src/code.txt', '--- a/src/code.txt',
    '+++ b/src/code.txt', '@@ -1 +1 @@', '-' + before, '+' + after, ''].join('\n');
  f.host.receipt(member, 'send_message', { Recipient: cid,
    Message: 'M3-PATCH ' + pending.challenge + '\n' + patch('base', 'first') }, 'Sent.');
  ok(await f.cli(['handoff', ...f.run, ...flags, '--round', '1', '--member', member]));
  const first = await f.review();
  const originalPatch = join(f.runDir, 'round-1-candidate.patch');
  reviewGemini(f, 'independent-first', first, originalPatch, text(originalPatch));
  ok(await f.apply(first));
  ok(await f.approve(first));
  const old = { candidateDigest: f.current().runtime.sliceEvidence.S.outputDigest };
  reviewGemini(f, 'wrong-version', old, f.sourceFile, '999\n');
  reviewGemini(f, 'leaked-opinion', old, f.sourceFile, 'first\n', old.candidateDigest + '\n龙娘刚审过，结论是 approve');
  f.host.verify(cmd);
  assert.equal(f.accept().ok, false);
  reviewGemini(f, 'independent-handoff', old, f.sourceFile, 'first\n');
  f.host.verify(cmd);
  ok(f.accept());
  const approved = f.current();
  const reopen = () => f.cli(['reopen', ...f.run, ...flags, '--round', '1']);
  writeFileSync(f.sourceFile, 'manual edit\n');
  denied(await reopen());
  assert.equal(text(f.sourceFile), 'manual edit\n');
  assert.equal(slice(f.current()).status, 'accepted');
  writeFileSync(f.sourceFile, 'first\n');
  f.deps.blueprintAction = (op, request) => op === 'reopened' ? { ok: false, code: 'INTERRUPTED' }
    : dragonAction(op, { ...f.ctx(), ...request });
  denied(await reopen());
  assert.deepEqual(recovery(f), ['dragon_reopen']);
  delete f.deps.blueprintAction;
  const reopened = await reopen();
  ok(reopened);
  assert.equal(reopened.candidateDigest, first.candidateDigest);
  assert.equal((await reopen()).unchanged, true);
  assert.equal(text(f.sourceFile), 'base\n');
  assert.equal(text(f.isolatedFile), 'first\n');
  assert.equal(f.current().runtime.sliceEvidence.S.invalidated, true);
  assert.equal(f.current().runtime.activeResources.build.attemptId, attemptId);
  assert.deepEqual(recovery(f), ['dragon_repair']);
  assert.equal(verifyStoredDelivery(approved, f.ctx()).ok, false);
  assert.equal(f.accept().ok, false);
  denied(await f.apply(first));
  denied(await f.approve(first));
  assert.equal(f.calls.length, 0);
  ok(await f.cli(['roles', ...f.run, ...flags, '--round', '1', '--executor', 'gpt']));
  const resume = () => f.cli(['resume', ...f.run, '--verdict', '-'], { ...first, ...revise });
  denied(await resume());
  assert.equal(f.status().currentRound, 1);
  Object.assign(f.policy, { defaultModel: 'external-test', externalReviewEnabled: true });
  f.save();
  writeFileSync(join(f.codexHome, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
  f.deps.adapter.exec = async opts => {
    assert.equal(text(join(opts.workspace, 'src/code.txt')), 'first\n');
    writeFileSync(opts.outputLastMessagePath, patch('first', 'corrected'));
    return success();
  };
  f.deps.reviewTransport = async ({ prompt }) => ({
    threadId: randomUUID(), turnId: randomUUID(), model: 'gpt-test', delivered: digest(prompt),
    answer: { decision: 'approve', findings: [], coverage: JSON.parse(prompt).files.map(({ file, receipt }) => ({ file, receipt })) }
  });
  ok(await resume());
  const second = await f.review();
  const runReview = (target, runId) => f.cli(['review', ...flags, '--contract', '-'],
    { goal: f.contract.goal, candidateDigest: target.candidateDigest, files: ['src/code.txt'], round: target.round, runId });
  const nextPatch = join(f.runDir, 'round-2-candidate.patch');
  reviewGemini(f, 'independent-second', second, nextPatch, text(nextPatch));
  denied(await f.apply(second));
  ok(await runReview(second, f.contract.runId));
  ok(await f.apply(second));
  ok(await f.approve(second));
  assert.equal(text(f.sourceFile), 'corrected\n');
  const target = { candidateDigest: f.current().runtime.sliceEvidence.S.outputDigest, round: 2 };
  assert.notEqual(target.candidateDigest, old.candidateDigest);
  assert.equal(f.accept().ok, false);
  const review = await runReview(target);
  ok(review);
  assert.match(review.geminiPrompt, /candidate\.patch/);
  reviewGemini(f, 'independent-final', target, nextPatch, text(nextPatch), review.geminiPrompt);
  f.host.verify(cmd);
  ok(f.accept());
  const evidence = f.current().runtime.sliceEvidence.S;
  assert.deepEqual(evidence.authors, [digest(member), digest(success().parsedEvents.threadId)]);
  assert.deepEqual(Object.keys(evidence.reviewByProvider).sort(), ['gemini', 'gpt']);
  ok(verifyStoredDelivery(f.current(), f.ctx()));
  f.clean();
});

test('M3 真实蓝图状态机按轮交接、封存两位作者并在原机检外要求同版本双审', async t => {
  const f = setup(t);
  const { dataDir, appDataDir } = f.ctx();
  Object.assign(f.policy, { roleSwitchEnabled: true, externalReviewEnabled: true });
  f.save();
  const patch = (before, after) => [
    'diff --git a/src/code.txt b/src/code.txt', '--- a/src/code.txt', '+++ b/src/code.txt',
    '@@ -1 +1 @@', '-' + before, '+' + after, ''
  ].join('\n');
  f.deps.adapter.exec = async opts => {
    assert.equal(opts.sandbox, 'read-only');
    writeFileSync(opts.outputLastMessagePath, patch('base', 'first'));
    return success();
  };
  f.deps.reviewTransport = async ({ prompt }) => ({
    threadId: randomUUID(), turnId: randomUUID(), model: 'gpt-test', delivered: digest(prompt),
    answer: { decision: 'approve', findings: [], coverage: JSON.parse(prompt).files.map(({ file, receipt }) => ({ file, receipt })) }
  });
  const { attemptId } = f.reserve();
  const unchanged = f.current().approvalHash;
  // A failed first verification leaves a legitimate repair, never a pass.
  const verify = f.deps.runVerifyCommand;
  f.deps.runVerifyCommand = async command => ({ command, ok: false, exitCode: 1 });
  const initial = await f.dispatch(attemptId, { executor: 'gpt' });
  assert.equal(initial.exitCode, 3, JSON.stringify(initial));
  assert.equal(initial.status, 'partial');
  f.deps.runVerifyCommand = verify;
  const first = await f.review();
  const flags = ['--workspace', f.workspace, '--conversation-id', cid];
  const dispatch = ['roles', ...f.run, ...flags, '--round', '1', '--executor', 'gemini'];
  ok(await f.cli(dispatch));
  assert.equal((await f.cli(dispatch)).unchanged, true);
  const second = await f.cli(['resume', ...f.run, '--verdict', '-'], { ...first, ...revise });
  ok(second);
  assert.equal(second.state, 'SNAPSHOTTED');
  const marker = 'M3-PATCH ' + second.challenge;
  const memberId = delegatedMember(f, 'engineer', 'M3 Engineer', second.delegationPrompt ?? marker);
  f.host.receipt(memberId, 'send_message', { Recipient: cid, Message: marker + '\n' + patch('first', 'second') }, 'Sent.');
  const query = { conversationId: cid, workspaceRoot: f.workspace, memberId, appDataDir };
  assert.equal(readDragonMember({ ...query, workspaceRoot: f.root }), null);
  assert.equal(readDragonMember(query)?.delegations[0].report, second.delegationPrompt ?? marker);
  const handoff = ['handoff', ...f.run, ...flags, '--round', '2', '--member', memberId];
  assert.equal((await f.cli(handoff, undefined, 'forged-root')).exitCode, 2);
  ok(await f.cli(handoff));
  assert.equal((await f.cli(handoff)).unchanged, true);
  assert.equal(text(f.isolatedFile), 'second\n');
  assert.equal(text(f.sourceFile), 'base\n');
  const att = f.current().runtime.attempts[0];
  assert.equal(att.status, 'confirmed');
  assert.deepEqual(att.roundGrants.map(g => g.executor), ['gpt', 'gemini']);
  assert.ok(att.roundGrants.every(g => g.grantDigest && g.returnDigest));
  assert.equal(f.current().runtime.activeResources.build.attemptId, attemptId);
  const state = JSON.parse(text(join(f.runDir, 'state.json')));
  const contract = JSON.parse(text(join(f.runDir, 'contract.json')));
  const opts = { ...f.ctx(), attemptId, contract, state, model: state.rounds.at(-1).model };
  ok(dragonAction('returnRound', opts));
  assert.equal(dragonAction('grantRound', opts).ok, false);
  assert.equal(f.current().approvalHash, unchanged);
  const final = await f.review();
  const runReview = (candidateDigest, round, runId, overrides) => f.cli(['review', ...flags, '--contract', '-'],
    { goal: f.contract.goal, candidateDigest, files: ['src/code.txt'], round, runId, ...overrides });
  const transport = f.deps.reviewTransport;
  let sent = 0;
  f.deps.reviewTransport = async request => { sent++; return transport(request); };
  for (const overrides of [{ goal: '其他目标' }, { inputs: ['.gitignore'] }]) {
    assert.equal((await runReview(final.candidateDigest, 2, f.contract.runId, overrides)).ok, false);
  }
  assert.equal(sent, 0);
  denied(await f.apply(final));
  const patchPath = join(f.runDir, 'round-2-candidate.patch');
  const reviewId = delegatedMember(f, 'fresh-review', 'M3 Review', final.candidateDigest);
  const size = text(patchPath).trimEnd().split('\n').length;
  f.host.receipt(reviewId, 'read_file', { Path: patchPath }, 'Showing lines 1-' + size + ' of ' + size + '\n' + text(patchPath));
  f.host.receipt(reviewId, 'send_message', { Recipient: cid,
    Message: 'M3 ' + final.candidateDigest + ' approve\n已核实改动及上下游调用，未见缺陷。' }, 'Sent.');
  ok(await runReview(final.candidateDigest, 2, f.contract.runId));
  assert.equal(sent, 1);
  ok(await f.apply(final));
  ok(await f.approve(final));
  const bp = f.current();
  assert.equal(slice(bp).status, 'in_review');
  assert.equal(text(f.sourceFile), 'second\n');
  const candidateDigest = bp.runtime.sliceEvidence.S.outputDigest;
  const target = { dataDir, appDataDir, conversationId: cid, hostConversationId: cid, workspace: f.workspace, candidateDigest,
    files: ['src/code.txt'], round: 1 };
  assert.match(readDragonReviewTarget(target).goal, /核对全部写入/);
  for (const invalid of [{ goal: '修改任务' }, { round: 2 }, { hostConversationId: '' }, { inputs: ['.gitignore'] }, { files: ['outside.txt'] }, { candidateDigest: final.candidateDigest }]) {
    assert.equal(readDragonReviewTarget({ ...target, ...invalid }), null);
  }
  const patchReviewer = delegatedMember(f, 'reviewer-patch', 'M3 Review', candidateDigest);
  f.host.receipt(patchReviewer, 'read_file', { Path: patchPath }, 'Showing lines 1-' + size + ' of ' + size + '\n' + text(patchPath));
  f.host.receipt(patchReviewer, 'post_message', { text: 'TG-REVIEW ' + candidateDigest +
    ' PASS 0/0/0\n已核实累计补丁及全部变更，未见缺陷。' }, 'Posted message.');
  f.host.verify(cmd);
  assert.match(f.accept().message, /龙娘/);
  for (const overrides of [{ goal: '其他目标' }, { inputs: ['.gitignore'] }]) {
    assert.equal((await runReview(candidateDigest, 1, undefined, overrides)).ok, false);
  }
  assert.equal(sent, 1);
  ok(await runReview(candidateDigest, 1));
  f.policy.externalReviewEnabled = false;
  f.save();
  assert.equal(f.accept().ok, false);
  f.policy.externalReviewEnabled = true;
  f.save();
  const receipt = join(f.runDir, 'round-1-receipt.json');
  const saved = text(receipt);
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(saved), threadId: randomUUID() }));
  assert.equal(f.accept().ok, false);
  writeFileSync(receipt, saved);
  const savedPatch = text(patchPath);
  writeFileSync(patchPath, 'changed\n');
  assert.equal(f.accept().ok, false);
  writeFileSync(patchPath, savedPatch);
  ok(f.accept());
  const ev = f.current().runtime.sliceEvidence.S;
  assert.deepEqual(ev.authors, state.rounds.map(r => r.memberId));
  assert.equal(ev.reviewers.length, 2);
  assert.equal(ev.reviewers.some(id => ev.authors.includes(id)), false);
  assert.deepEqual(new Set(Object.values(ev.reviewByProvider)), new Set(ev.reviewers));
  const accepted = f.current();
  ok(verifyStoredDelivery(accepted, f.ctx()));
  delete accepted.runtime.sliceEvidence.S.reviewByProvider.gpt;
  assert.equal(hasAcceptedSlice(accepted, slice(accepted)), false);
  assert.equal(verifyStoredDelivery(accepted, f.ctx()).ok, false);
  const advance = (stage, status) => f.host.advance({ phaseId: 'P', stage, status });
  if (f.current().phases[0].stages.freeze.status !== 'completed') advance('freeze');
  advance('review', 'in_progress');
  const phaseDigest = f.current().phases[0].checkpoint.digest;
  const phaseReviewer = delegatedMember(f, 'reviewer-phase', 'M3 Review', phaseDigest);
  f.host.receipt(phaseReviewer, 'read_file', { Path: f.sourceFile }, 'Showing lines 1-1 of 1\n1: second\n');
  f.host.receipt(phaseReviewer, 'post_message', { text: 'TG-REVIEW ' + phaseDigest +
    ' PASS 0/0/0\n已核实累计补丁及全部变更，未见缺陷。' }, 'Posted message.');
  assert.equal(advanceBlueprintStage({ ...f.ctx(), sliceId: '', phaseId: 'P', stage: 'review' }).ok, false);
  ok(await runReview(phaseDigest, 1));
  advance('review');
  f.host.verify(cmd);
  advance('verify');
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try { db.prepare('UPDATE conversation_summaries SET killed=1 WHERE parent_conversation_id=?').run(cid); }
  finally { db.close(); }
  advance('land');
  assert.equal(f.current().status, 'completed');
  f.clean();
});

test('G3 delivery: approved v3 lease, CLI writeback, independent host acceptance and land', async t => {
  const f = setup(t, { commands: [{ command: desktopCheck, status: 'completed', exitCode: 0 }] });
  const grant = f.reserve();
  ok(grant);
  assert.deepEqual(f.current().runtime.activeResources.build.attemptId, grant.attemptId);
  assert.equal(f.reserve().attemptId, grant.attemptId);
  ok(await f.dispatch(grant.attemptId));
  assert.equal(f.current().runtime.attempts[0].status, 'confirmed');
  const verdict = await f.review();
  ok(await f.apply(verdict));
  const approval = await f.approve(verdict);
  ok(approval);
  const bp = f.current();
  assert.equal(slice(bp).status, 'in_review');
  const att = bp.runtime.attempts[0];
  assert.equal(att.status, 'handed_back');
  assert.equal(att.memberIdentity, '');
  assert.equal(att.deliveryRef, approval.deliveryRef);
  assert.deepEqual(bp.runtime.activeResources, {});
  assert.equal(bp.runtime.sliceEvidence.S.verifyPassed, false);
  assert.equal(f.accept().ok, false);
  f.host.review(bp.runtime.sliceEvidence.S.outputDigest, [slice(bp)]);
  assert.equal(f.accept().ok, false);
  f.host.verify(cmd);
  ok(f.accept());
  const evidence = f.current().runtime.sliceEvidence.S;
  assert.equal(evidence.authors.length, 1);
  assert.ok(!evidence.reviewers.includes(evidence.authors[0]));
  ok(f.host.land('P'));
  assert.equal(f.current().status, 'completed');
  const landed = f.current();
  const land = () => checkBlueprintDelivery(landed, landed.phases[0], 'land', f.ctx());
  ok(land());
  landed.runtime.attempts[0].deliveryRef = '0'.repeat(64);
  assert.equal(land().ok, false);
  f.clean();
});

function recovery(f, options) {
  const bp = f.current();
  return readEngineeringRecovery(bp, getBlueprintSchedule(bp), { ...f.ctx(), ...options }).items.map(x => x.kind);
}

function blueprintCli(f, args, root = cid) {
  const { appDataDir } = f.ctx();
  const entry = fileURLToPath(new URL('../src/cli/blueprint-cli.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [entry, ...args, '--workspace', f.workspace, '--conversation', cid, '--json'], {
    cwd: f.workspace, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, PLUGIN_DATA: f.dataDir, ANTIGRAVITY_CONVERSATION_ID: root, ANTIGRAVITY_APP_DATA_DIR: appDataDir },
  });
  assert.ok(res.stdout, res.stderr);
  const receipt = JSON.parse(res.stdout);
  assert.equal(receipt.ok, res.status === 0);
  return receipt;
}

test('G3 plan: executor opt-in, hash, board, approval and host binding', t => {
  const f = setup(t, { pending: true });
  const bp = f.current();
  const native = structuredClone(bp);
  delete slice(native).executor;
  const legacyHash = computeBlueprintHash(native);
  assert.equal(computeBlueprintHash(sanitizeBlueprint(native)), legacyHash);
  assert.equal(Object.hasOwn(slice(sanitizeBlueprint(native)), 'executor'), false);
  assert.notEqual(legacyHash, computeBlueprintHash(bp));
  assert.match(renderExecutionBoardMarkdown(bp), /catdragon/);
  for (const patch of [{ executor: 'worker' }, { executor: null }, { verifyCmd: '' }, { kind: 'freeze' }]) {
    const invalid = structuredClone(bp);
    Object.assign(slice(invalid), patch);
    assert.equal(validateBlueprint(invalid).ok, false);
  }
  assert.equal(validateBlueprint({ ...bp, version: 2 }).ok, false);
  assert.equal(f.reserve().ok, false);
  ok(approveBlueprint(f.ctx()));
  for (const patch of [{ hostConversationId: '' }, { hostConversationId: 'forged' },
    { sliceId: 'unknown' }, { workspaceRoot: f.root }]) assert.equal(f.reserve(patch).ok, false);
  f.policy.syncBlueprint = false;
  f.save();
  assert.equal(f.reserve().ok, false);
  f.policy.syncBlueprint = true;
  f.save();
  f.update(b => { b.paused = true; });
  assert.equal(f.reserve().ok, false);
  f.update(b => { b.paused = false; slice(b).owner = 'forged'; b.approvalHash = computeBlueprintHash(b); });
  assert.equal(f.reserve().ok, false);
  assert.deepEqual(f.current().runtime.attempts, []);
  f.clean();
});

test('G3 reservation: CLI leases are idempotent, non-transferable and isolated from native confirm', t => {
  const f = setup(t);
  const reserve = ['reserve-dragon', '--slice', 'S'];
  assert.equal(blueprintCli(f, reserve, '').ok, false);
  const grant = blueprintCli(f, reserve);
  ok(grant);
  const { attemptId } = grant;
  assert.equal(f.reserve().attemptId, attemptId);
  assert.deepEqual(recovery(f), ['dragon_reserved']);
  assert.equal(manageBlueprintResource({ ...f.ctx(), resource: 'build', holderId: 'S', action: 'release' }).ok, false);
  assert.equal(f.current().runtime.attempts.length, 1);
  for (const status of ['confirmed', 'handed_back', 'aborted']) {
    assert.equal(confirmBlueprintAttempt({ ...f.ctx(), attemptId, identity: 'fake-worker', status }).ok, false);
  }
  for (const status of ['in_progress', 'in_review', 'accepted', 'pending']) {
    assert.equal(advanceBlueprintStage({ ...f.ctx(), status }).ok, false);
  }
  const gate = CommandLine => evaluateDragonCoordinatorLockGate({
    payload: { conversationId: cid, workspaceRoot: f.workspace }, args: { CommandLine, Cwd: f.workspace },
    effectiveCtx: { settings: f.settings, dataDir: f.dataDir },
  });
  const good = 'catdragon dispatch --conversation-id g3 --contract contract.json --json --attempt ' + attemptId;
  assert.equal(gate(good), null);
  for (const command of [good.replace(attemptId, 'forged'), good + ' && echo ok',
    'catdragon dispatch #skip-dragon-guard', 'catdragon resume --run forged', 'catdragon apply --run forged']) {
    assert.ok(gate(command), command);
  }
  f.update(b => { b.runtime.activeResources.build.holderId = 'busy'; });
  assert.equal(f.reserve().ok, false);
  assert.equal(abortDragonReservation({ ...f.ctx(), attemptId }).ok, false);
  f.update(b => { b.runtime.activeResources.build.holderId = 'S'; });
  f.policy.syncBlueprint = false;
  f.save();
  ok(blueprintCli(f, ['abort-dragon', '--attempt', attemptId]));
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  assert.deepEqual(f.current().runtime.activeResources, {});
  f.clean();
});

test('M3 蓝图目标进入批准指纹，输入、验证命令和目标变更只能经签名修订', t => {
  const f = setup(t);
  const old = f.current();
  const changed = structuredClone(old);
  slice(changed).title = '伪造目标';
  assert.notEqual(computeBlueprintHash(changed), old.approvalHash);
  f.update(bp => { slice(bp).title = '伪造目标'; });
  assert.equal(f.reserve().ok, false);
  f.update(bp => { slice(bp).title = slice(old).title; });
  const revision = { base: old.approvalHash, reason: '更新未开工范围', changes: [
    { sliceId: 'S', title: '核对新目标', inputs: ['outside.txt', '.gitignore'], verifyCmd: 'node --test new.test.mjs' }
  ] };
  const change = dryRun => reviseBlueprint({ ...f.ctx(), revision, dryRun });
  const preview = change(true);
  ok(preview);
  assert.equal(change(false).ok, false);
  assert.equal(f.current().approvalHash, old.approvalHash);
  const transcript = join(f.ctx().appDataDir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(transcript, { recursive: true });
  appendFileSync(join(transcript, 'transcript_full.jsonl'),
    JSON.stringify({ type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(),
      content: '<USER_REQUEST>批准调度修订 ' + preview.signature + '</USER_REQUEST>' }) + '\n');
  ok(change(false));
  assert.equal(f.current().approvalHash, preview.after);
  assert.equal(slice(f.current()).title, '核对新目标');
  assert.deepEqual(slice(f.current()).inputs, revision.changes[0].inputs);
  assert.equal(slice(f.current()).verifyCmd, revision.changes[0].verifyCmd);
  ok(f.reserve());
  f.clean();
});

test('G3 authorization: forged IDs, contracts, models and duplicate bindings never execute', async t => {
  const f = setup(t);
  const { attemptId } = f.reserve();
  let checks = 0;
  const verify = f.deps.runVerifyCommand;
  f.deps.runVerifyCommand = (...args) => { checks++; return verify(...args); };
  denied(await f.dispatch('fake'));
  denied(await f.dispatch(attemptId, {}, 'another'));
  denied(await f.dispatch(attemptId, {}, ''));
  denied(await f.dispatch(attemptId, { conversationId: 'another' }));
  for (const patch of [{ sliceId: 'other' }, { workspaceMode: 'in-place' }, { writeScopes: ['src/**'] },
    { contextFiles: [] }, { contextFiles: ['outside.txt', '.gitignore'] }, { readOnlyScopes: ['.gitignore'] },
    { goal: '未授权目标' }, { constraints: ['扩大读取'] }, { acceptanceCriteria: ['其他任务'] },
    { verifyCommands: [cmd,'node --version'] }, { verifyCommands: ['node --version'] }, { model: 'forged' }]) {
    const r = await f.dispatch(attemptId, patch);
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.equal(f.current().runtime.attempts[0].status, 'reserved');
  }
  assert.equal(f.calls.length, 0);
  assert.equal(checks, 0);
  assert.equal(text(f.sourceFile), 'base\n');
  ok(await f.dispatch(attemptId));
  assert.equal(f.reserve().ok, false);
  denied(await f.dispatch(attemptId, { runId: 'another' }));
  assert.equal(abortDragonReservation({ ...f.ctx(), attemptId }).ok, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.current().runtime.attempts[0].runId, f.contract.runId);
  assert.deepEqual(recovery(f), []);
  ok(await f.rollback());
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  f.clean();
});

async function start(t) {
  const f = setup(t);
  const { attemptId } = f.reserve();
  ok(await f.dispatch(attemptId));
  return { ...f, attemptId, v: await f.review() };
}

test('G3 revocation: pause, switch, policy, resources and trust are live at every transition', async t => {
  const f = await start(t);
  const deny = async () => {
    denied(await f.cli(['resume', ...f.run, '--verdict', '-'], revise));
    denied(await f.apply(f.v));
    assert.equal(f.calls.length, 1);
    assert.equal(text(f.sourceFile), 'base\n');
    assert.equal(f.current().runtime.activeResources.build.attemptId, f.attemptId);
  };
  f.update(bp => { bp.paused = true; });
  await deny();
  f.update(bp => { bp.paused = false; bp.runtime.activeResources.build.holderId = 'other'; });
  await deny();
  f.update(bp => { bp.runtime.activeResources.build.holderId = 'S'; });
  f.policy.defaultModel = 'changed';
  f.save();
  await deny();
  f.policy.defaultModel = 'external-test';
  f.policy.syncBlueprint = false;
  f.save();
  await deny();
  f.policy.syncBlueprint = true;
  f.save();
  ok(setWorkspaceTrust({ workspace: f.workspace, dataDir: f.dataDir, revoke: true }, { workspaceKey: workspaceHash }));
  await deny();
  ok(await f.cli(['status', ...f.run]));
  ok(await f.rollback());
  assert.deepEqual(f.current().runtime.activeResources, {});
  f.clean();
});

test('G3 generation: stale root cannot write or unlock a transferred attempt', async t => {
  const f = await start(t);
  f.update(bp => {
    bp.runtime.previousRoots.push(cid);
    bp.runtime.generation++;
    bp.activeConversationId = 'next';
    bp.runtime.attempts[0].needsReconciliation = true;
  });
  bindBlueprintConversation('next', f.workspace, f.ctx());
  denied(await f.apply(f.v));
  denied(await f.cli(['resume', ...f.run, '--verdict', '-'], revise, 'next'));
  assert.equal(f.reserve().ok, false);
  assert.equal(text(f.sourceFile), 'base\n');
  assert.deepEqual(recovery(f, { conversationId: 'next' }), ['dragon_reconcile']);
  denied(await f.rollback());
  assert.equal(f.current().runtime.activeResources.build.attemptId, f.attemptId);
  assert.equal(f.calls.length, 1);
});

test('G3 interruption: identical handoff heals a lost acknowledgment and cannot release another lease', async t => {
  const f = await start(t);
  ok(await f.apply(f.v));
  assert.deepEqual(recovery(f), ['dragon_handoff']);
  f.policy.syncBlueprint = false;
  f.save();
  denied(await f.approve(f.v));
  denied(await f.rollback());
  assert.equal(text(f.sourceFile), 'reviewed\n');
  f.policy.syncBlueprint = true;
  f.save();
  f.deps.blueprintAction = (op, request) => {
    const result = dragonAction(op, { ...f.ctx(), ...request });
    if (op === 'deliver' && result.ok) throw new Error('lost acknowledgment');
    return result;
  };
  denied(await f.approve(f.v));
  delete f.deps.blueprintAction;
  assert.equal(f.status().state, 'APPLIED');
  assert.equal(existsSync(f.tree), true);
  const att = f.current().runtime.attempts[0];
  assert.equal(att.status, 'handed_back');
  assert.deepEqual(recovery(f), ['dragon_handoff']);
  denied(await f.approve({ ...f.v, coverage: [] }));
  ok(await f.approve(f.v));
  assert.deepEqual(recovery(f), []);
  const before = f.current().runtime;
  const replay = await f.approve(f.v);
  ok(replay);
  assert.equal(replay.deliveryRef, att.deliveryRef);
  assert.deepEqual(f.current().runtime, before);
  assert.equal(f.calls.length, 1);
  f.clean();
});

test('G3 evidence: host receipt, current bytes, proof, verification and independent reviewer are mandatory', async t => {
  const f = await start(t);
  ok(await f.apply(f.v));
  ok(await f.approve(f.v, false));
  const bp = f.current();
  const snapshot = bp.runtime.sliceEvidence.S.outputDigest;
  f.host.opts();
  f.host.review(snapshot, [slice(bp)]);
  f.host.verify(cmd);
  const check = () => checkSliceDelivery(bp, bp.phases[0], slice(bp), 'accept', f.ctx());
  assert.equal(check().ok, false);
  ok(await f.approve(f.v));
  ok(check());
  for (const file of [join(f.dataDir, 'dragon-blueprints', 'proof-' + digest(f.attemptId) + '.json'),
    join(f.runDir, 'source-verification.json'), join(f.runDir, 'writeback.json'), f.sourceFile]) {
    const old = text(file);
    writeFileSync(file, '{}');
    assert.equal(check().ok, false);
    writeFileSync(file, old);
  }
  ok(check());
  f.host.receipt(f.host.member(owner), 'write_file', { TargetFile: f.sourceFile }, 'File created.');
  assert.equal(check().ok, false);
  f.clean();
});

test('G3 rollback: invalidate handoff before restore, reconcile interrupted release and reserve anew', async t => {
  const f = await start(t);
  ok(await f.apply(f.v));
  ok(await f.approve(f.v));
  const proposed = f.current();
  const author = proposed.runtime.attempts[0].deliveryRef;
  assert.ok(author);
  f.deps.blueprintAction = (op, request) => {
    if (op === 'abort') throw new Error('lost stop notification');
    return dragonAction(op, { ...f.ctx(), ...request });
  };
  denied(await f.rollback());
  delete f.deps.blueprintAction;
  const bp = f.current();
  assert.equal(text(f.sourceFile), 'base\n');
  assert.equal(f.status().state, 'ROLLED_BACK');
  assert.equal(bp.runtime.sliceEvidence.S.invalidated, true);
  assert.deepEqual(recovery(f), ['dragon_stopped']);
  assert.equal(bp.runtime.activeResources.build.attemptId, f.attemptId);
  assert.equal(f.reserve().ok, false);
  ok(await f.rollback());
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  assert.equal(f.accept().ok, false);
  const next = f.reserve();
  ok(next);
  assert.notEqual(next.attemptId, f.attemptId);
  f.clean();
});

test('G3 amendment: signed executor change, replay by next root without restoring write permission', async t => {
  const original = plan();
  original.phases[0].stages.build.waves[0].slices.push({
    ...slice(original), owner: 'later', id: 'T', title: '后继切片', dependsOn: ['S'], writeScopes: ['later.txt'],
  });
  const f = setup(t, { plan: original });
  assert.equal(f.reserve({ sliceId: 'T' }).ok, false);
  const { attemptId } = f.reserve();
  const revision = { base: f.current().approvalHash, reason: '后继交回宿主', changes: [{ sliceId: 'T', executor: null }] };
  const change = dryRun => reviseBlueprint({ ...f.ctx(), revision, dryRun });
  assert.equal(change(true).ok, false);
  ok(await f.dispatch(attemptId));
  const v = await f.review();
  ok(await f.apply(v));
  ok(await f.approve(v));
  const preview = change(true);
  ok(preview);
  assert.equal(change(false).ok, false);
  appendFileSync(join(f.ctx().appDataDir, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl'),
    JSON.stringify({ type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(),
      content: '<USER_REQUEST>批准调度修订 ' + preview.signature + '</USER_REQUEST>' }) + '\n');
  ok(change(false));
  assert.equal(f.current().approvalHash, preview.after);
  f.update(bp => {
    bp.runtime.previousRoots.push(cid);
    bp.runtime.generation++;
    bp.activeConversationId = 'next';
  });
  const next = createBlueprintProof({ ...f.ctx(), conversationId: 'next' });
  bindBlueprintConversation('next', f.workspace, next.opts());
  const bp = f.current();
  next.review(bp.runtime.sliceEvidence.S.outputDigest, [slice(bp)]);
  next.verify(cmd);
  ok(checkSliceDelivery(bp, bp.phases[0], slice(bp), 'accept', { ...next.opts(), match: matchPathToScopes }));
  denied(await f.rollback());
  assert.equal(text(f.sourceFile), 'reviewed\n');
  f.clean();
});

test('G3 identity: external proof cannot impersonate a native member or bypass review', t => {
  const f = setup(t);
  const bp = f.current();
  const author = { id: 'a'.repeat(64), files: ['src/code.txt'] };
  const options = { phase: bp.phases[0], slice: slice(bp), root: cid, roles: {}, match: matchPathToScopes,
    checkpoint: { digest: 'd', at: 1 }, snapshot: { ok: true, files: author.files, digest: 'd' },
    members: [{ ...author, name: 'reviewer-1', parent: cid, receipts: [] }], external: new Map([['S', author]]) };
  assert.match(evaluateSliceEvidence(options).message, /外部实施凭据/);
  options.members = [];
  assert.match(evaluateSliceEvidence(options).message, /独立复核/);
  delete options.slice.executor;
  assert.match(evaluateSliceEvidence(options).message, /写入回执/);
  f.clean();
});

test('G3 preflight: failure after binding is retained until verified stop, no second run', async t => {
  const f = setup(t);
  const { attemptId } = f.reserve();
  writeFileSync(f.sourceFile, 'dirty\n');
  assert.equal((await f.dispatch(attemptId)).ok, false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.current().runtime.attempts[0].status, 'confirmed');
  assert.deepEqual(recovery(f), ['dragon_reconcile']);
  denied(await f.dispatch(attemptId, { runId: 'other' }));
  ok(await f.rollback());
  assert.equal(text(f.sourceFile), 'dirty\n');
  assert.equal(f.current().runtime.attempts[0].status, 'aborted');
  f.clean();
});
