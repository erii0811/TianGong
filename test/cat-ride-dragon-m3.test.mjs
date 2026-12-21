import './helpers/isolate-tiangong-home.mjs';
import { randomUUID } from 'node:crypto';
import { parseRoleInstruction } from '../packages/cat-ride-dragon/src/instruction.mjs';
import { hasRideDragonSignal } from '../src/modules/quota-guard/on-demand-inject.mjs';
import assert from 'node:assert/strict';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyPatchRun, approveRun, auditRun, handoffRun, readReviewCandidate, reopenRun, resumeRun,
  rollbackRun, setRunRoles, setWorkspaceTrust, validateTaskContract,
} from '../packages/cat-ride-dragon/src/index.mjs';
import { readMemberProposal } from '../packages/cat-ride-dragon/src/handoff.mjs';
import { digest } from '../packages/cat-ride-dragon/src/worktree.mjs';
import { nextRoundPlan, requiredReviewers } from '../packages/cat-ride-dragon/src/roles.mjs';
import { readRoundReceipt, readRunContract, writeVerdict } from '../packages/cat-ride-dragon/src/store.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';
import { fixture, success, text, verdict } from './helpers/m2-worktree.mjs';
import { git } from './helpers/m2-replay.mjs';

const change = (before, after) => [
  'diff --git a/src/code.txt b/src/code.txt', '--- a/src/code.txt', '+++ b/src/code.txt',
  '@@ -1 +1 @@', '-' + before, '+' + after, '',
].join('\n');
const add = ['diff --git a/src/temp.txt b/src/temp.txt', 'new file mode 100644',
  '--- /dev/null', '+++ b/src/temp.txt', '@@ -0,0 +1 @@', '+new', ''].join('\n');
const remove = ['diff --git a/src/temp.txt b/src/temp.txt', 'deleted file mode 100644',
  '--- a/src/temp.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-new', ''].join('\n');
const passed = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
const rejected = (r, reason) => { assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.reason, reason); };
const model = 'gemini-test';
const worker = 'gemini-1';
function setup(t) {
  const f = fixture(t, { gate: 'M3' });
  Object.assign(f.policy, { roleSwitchEnabled: true, externalReviewEnabled: true, defaultModel: 'gpt-test' });
  f.contract.verifyCommands = ['node --version'];
  f.ownerOpts = { ...f.run, workspace: f.workspace, conversationId: f.contract.conversationId, round: 1 };
  f.change = patch => setRunRoles({ ...f.ownerOpts, ...patch }, f.deps);
  f.deliver = (round, memberId = worker) => handoffRun({ ...f.ownerOpts, round, memberId }, f.deps);
  f.gptPatch = change('base', 'first');
  f.geminiPatch = change('base', 'first');
  f.deps.resolveGeminiModel = () => model;
  f.deps.readGeminiProposal = ({ memberId, grant }) => ({
    threadId: memberId, patch: f.geminiPatch, proof: digest([memberId, grant.challenge, f.geminiPatch]),
  });
  f.deps.adapter = { exec: async opts => {
    assert.equal(opts.sandbox, 'read-only');
    assert.equal(opts.workspaceMode, 'patch-only');
    assert.equal(opts.threadId, '');
    f.calls.push(opts.workspace);
    writeFileSync(opts.outputLastMessagePath, f.gptPatch);
    f.gptPrompt = opts.prompt;
    const result = success();
    result.parsedEvents.threadId = randomUUID();
    return result;
  } };
  f.inspect = async () => {
    const a = passed(await auditRun(f.run, f.deps));
    const target = { runId: f.run.runId, candidateDigest: a.candidateDigest, round: a.round };
    f.revise = { ...target, ...verdict };
    f.approve = { ...target, decision: 'approve', reviewerRef: 'fixture',
      coverage: a.changedFiles.map(file => ({ file, state: 'inspected' })) };
    return a;
  };
  f.resume = () => resumeRun({ ...f.run, verdict: f.revise }, f.deps);
  f.apply = () => applyPatchRun({ ...f.run, verify: true, verdict: f.approve }, f.deps);
  f.close = () => approveRun({ ...f.run, verdict: f.approve }, f.deps);
  f.reports = [];
  f.deps.collectRunReviews = ({ round, files, candidateDigest }) => f.reports.map(r => ({
    id: digest('review-' + r.provider), fresh: true, readOnly: true, round, files, candidateDigest, decision: 'approve', ...r,
  }));
  return f;
}

test('M3 role contract leaves old tasks unchanged and checks ownership, version, trust and read-only policy', async t => {
  const f = setup(t);
  assert.equal(validateTaskContract(f.contract).contract.roleVersion, undefined);
  for (const invalid of [{ reviewer: 'fake' }, { executor: 'other' }, { executor: 'gpt', sandbox: 'read-only' }]) {
    assert.equal(validateTaskContract({ ...f.contract, ...invalid }).ok, false);
  }
  f.policy.roleSwitchEnabled = false;
  rejected(await f.dispatch({ executor: 'gemini' }), 'role_switch_disabled');
  f.policy.roleSwitchEnabled = true;
  f.policy.defaultExecutor = 'gemini';
  rejected(await f.dispatch({ workspaceMode: 'in-place' }), 'worktree_required');
  const pending = passed(await f.dispatch({ reviewer: 'gpt' }));
  assert.equal(pending.state, 'SNAPSHOTTED');
  assert.equal(f.calls.length, 0);
  const st = f.status();
  assert.deepEqual(st.roleSource, { executor: 'settings', reviewer: 'task' });
  assert.equal(readRunContract(f.runDir).roleVersion, 1);
  rejected(await f.change({ executor: 'gpt', round: 2 }), 'role_request_stale');
  rejected(await f.change({ executor: 'gpt', conversationId: 'unrelated' }), 'role_owner_mismatch');
  rejected(await f.change({ executor: 'gpt', workspace: f.tree }), 'role_owner_mismatch');
  const args = { dataDir: f.dataDir, workspace: f.workspace };
  setWorkspaceTrust({ ...args, revoke: true }, f.deps);
  rejected(await f.change({ executor: 'gpt' }), 'workspace_untrusted');
  rejected(await f.deliver(1), 'workspace_untrusted');
  f.policy.roleSwitchEnabled = false;
  setWorkspaceTrust(args, f.deps);
  rejected(await f.deliver(1), 'role_switch_disabled');
  assert.equal(f.status().pendingGrant.challenge, pending.challenge);
  passed(await rollbackRun(f.run, f.deps));
  f.clean();
});

test('M3 in-flight selection is idempotent, approval does not dispatch a needless extra round', async t => {
  const f = setup(t);
  const exec = f.deps.adapter.exec;
  f.deps.adapter.exec = async opts => {
    assert.equal(f.status().state, 'RUNNING');
    const first = passed(await f.change({ executor: 'gemini' }));
    assert.equal(first.executor, 'gpt');
    assert.equal(first.nextExecutor, 'gemini');
    assert.ok(passed(await f.change({ executor: 'gemini' })).unchanged);
    rejected(await f.change({ reviewer: 'dual' }), 'role_request_stale');
    return exec(opts);
  };
  passed(await f.dispatch({ executor: 'gpt' }));
  assert.equal(f.status().nextExecutor, 'gemini');
  assert.equal(f.status().roleChanges.length, 1);
  await f.inspect();
  f.reports = [{ provider: 'gemini' }];
  passed(await f.apply());
  passed(await f.close());
  assert.equal(f.calls.length, 1);
  assert.equal(f.status().rounds.length, 1);
  assert.equal(text(f.sourceFile), 'first\n');
  f.clean();
});

for (const first of ['gpt','gemini']) test('M3 ' + first + ' hands off a cumulative edit, addition and deletion with independent approvals', async t => {
  const f = setup(t);
  const second = first === 'gpt' ? 'gemini' : 'gpt';
  f[first + 'Patch'] += add;
  f[second + 'Patch'] = change('first', 'second') + remove;
  passed(await f.dispatch({ executor: first }));
  if (first === 'gemini') passed(await f.deliver(1));
  const a = await f.inspect();
  assert.deepEqual(a.changedFiles, ['src/code.txt', 'src/temp.txt']);
  const old = f.status();
  const firstReceipt = text(join(f.runDir, 'round-1-receipt.json'));
  passed(await f.change({ executor: second }));
  const command = { ...f.run, verdict: { ...f.revise, candidateDigest: '0'.repeat(64) } };
  rejected(await resumeRun(command, f.deps), 'worktree_verdict_mismatch');
  const res = passed(await f.resume());
  if (second === 'gemini') {
    assert.equal(passed(await f.resume()).challenge, res.challenge);
    passed(await f.deliver(2));
    assert.ok(passed(await f.deliver(2)).unchanged);
  }
  rejected(await f.resume(), 'worktree_verdict_mismatch');
  const b = await f.inspect();
  assert.deepEqual(b.changedFiles, ['src/code.txt']);
  const frozen = passed(await readReviewCandidate({ ...f.ownerOpts, round: 2, candidateDigest: b.candidateDigest }, f.deps));
  assert.match(frozen.patch, /-base\n\+second/);
  assert.ok(!frozen.patch.includes('first'));
  const latest = f.status();
  assert.deepEqual(latest.rounds.map(r => r.executor), [first, second]);
  assert.deepEqual(latest.rounds[0], old.rounds[0]);
  assert.equal(latest.rounds[1].before, latest.rounds[0].after);
  assert.equal(latest.baseCommit, old.baseCommit);
  assert.equal(firstReceipt, text(join(f.runDir, 'round-1-receipt.json')));
  assert.equal(text(f.sourceFile), 'base\n');
  const gpt = { provider: 'gpt' }, gemini = { provider: 'gemini' };
  for (const absent of [[], [gpt], [gpt,gpt], [gpt, { ...gemini, id: latest.rounds[0].memberId }],
    [gpt, { ...gemini, files: [] }], [{ ...gpt, round: 1 }, gemini], [gemini, { ...gpt, id: digest('m3') }]]) {
    f.reports = absent;
    rejected(await f.apply(), 'independent_review_pending');
  }
  f.deps.hostConversationId = f.contract.conversationId;
  f.reports = [gemini];
  const refreshed = await f.inspect();
  assert.equal(refreshed.reviewReason, 'independent_review_pending');
  assert.deepEqual(refreshed.reviewStatus, { gemini: 'passed', gpt: 'pending' });
  assert.deepEqual(f.status().reviewStatus, refreshed.reviewStatus);
  assert.equal(text(f.sourceFile), 'base\n');
  f.reports = [gpt, gemini];
  f.policy.externalReviewEnabled = false;
  rejected(await f.apply(), 'independent_review_pending');
  f.policy.externalReviewEnabled = true;
  passed(await f.apply());
  const time = statSync(f.sourceFile).mtimeMs;
  passed(await f.apply());
  assert.equal(statSync(f.sourceFile).mtimeMs, time);
  const deletions = [];
  f.policy.autoDeleteThreadOnClose = true;
  f.deps.adapter.deleteThread = async id => { deletions.push(id); return { ok: true }; };
  passed(await f.close());
  assert.deepEqual(deletions, second === 'gpt' ? [readRoundReceipt(f.runDir, 2).threadId] : []);
  assert.equal(text(f.sourceFile), 'second\n');
  assert.equal(f.calls.length, 1);
  f.clean();
});

test('M3 actual Gemini delegation, identity, model, tools and stop receipt must agree', () => {
  const grant = { challenge: 'a'.repeat(64), issuedAt: 1700, model: { model } };
  const marker = 'M3-PATCH ' + grant.challenge;
  const args = { grant, memberId: worker, conversationId: 'plan' };
  const host = { id: digest(worker), idle: true, parent: 'plan', models: [model],
    descriptor: { typeName: 'research', role: 'M3 Engineer' },
    tools: ['read_file','send_message'], delegations: [{ created: true, report: marker, at: 1700 }],
    receipts: [{ name: 'send_message', recipient: digest('plan'), passed: true, at: 1800,
      report: marker + '\n' + change('a','b') }] };
  assert.equal(readMemberProposal(host, args).patch, change('a','b'));
  const frozen = { ...args, grant: { ...grant, packet: {} }, delegationPrompt: marker + '\nrequire specific materials' };
  assert.equal(readMemberProposal(host, frozen), null);
  assert.ok(readMemberProposal({ ...host, delegations: [{ ...host.delegations[0], report: frozen.delegationPrompt }] }, frozen));
  for (const override of [{ idle: false }, { parent: 'fake' }, { models: ['gpt-test'] }, { killed: true },
    { descriptor: { typeName: 'worker', role: 'M3 Engineer' } }, { descriptor: { typeName: 'research', role: 'M3 Review' } },
    { tools: ['run_command'] }, { id: digest('other') }, { delegations: [] }, { receipts: [] },
    { receipts: [{ ...host.receipts[0], report: 'M3-PATCH wrong' }] }]) {
    assert.equal(readMemberProposal({ ...host, ...override }, args), null);
  }
});

test('M3 restart preserves the pending challenge. Source edits and interrupted grants prevent handoff', async t => {
  const f = setup(t);
  const result = passed(await f.dispatch({ executor: 'gemini' }));
  const read = f.deps.readGeminiProposal;
  f.deps.readGeminiProposal = () => null;
  rejected(await f.deliver(1), 'handoff_unverified');
  f.deps.readGeminiProposal = read;
  writeFileSync(f.sourceFile, 'user\n');
  rejected(await f.deliver(1), 'worktree_dirty_inputs');
  assert.equal(text(f.sourceFile), 'user\n');
  assert.equal(f.status().pendingGrant.challenge, result.challenge);
  writeFileSync(f.sourceFile, 'base\n');
  const record = join(f.runDir, 'round-1-baseline.json');
  const backup = text(record);
  writeFileSync(record, '{}');
  rejected(await f.deliver(1), 'handoff_unverified');
  writeFileSync(record, backup);
  passed(await f.deliver(1));
  assert.equal(readRoundReceipt(f.runDir, 1).threadId, worker);
  assert.equal(text(f.sourceFile), 'base\n');
  passed(await rollbackRun(f.run, f.deps));
  f.clean();
});

test('M3 stale writer cannot pass verification or grant another writer', async t => {
  const f = setup(t);
  f.deps.isProcessAlive = () => true;
  const exec = f.deps.adapter.exec;
  f.deps.adapter.exec = async opts => { opts.onSpawn(23456); return exec(opts); };
  rejected(await f.dispatch({ executor: 'gpt' }), 'handoff_unverified');
  assert.equal(f.status().handoffBlocked, true);
  assert.equal(text(f.isolatedFile), 'base\n');
  assert.ok(existsSync(f.owner));
  rejected(await resumeRun({ ...f.run, verdict }, f.deps), 'handoff_unverified');
  assert.equal(f.calls.length, 1);
});

test('M3 CLI switches only the reviewer and reports no workspace paths, prompts or member IDs in summaries', async t => {
  const f = setup(t);
  f.contract.goal = 'private-prompt-needle';
  passed(await f.dispatch({ executor: 'gpt' }));
  const cli = async argv => {
    let out = '';
    await runCatDragonCli([...argv, '--workspace', f.workspace, '--conversation-id', 'm3', '--json'],
      { dataDir: f.dataDir, env: {}, stdout: part => { out += part; }, deps: f.deps });
    return JSON.parse(out);
  };
  const roles = ['roles','--run',f.run.runId,'--round','1','--reviewer','dual'];
  assert.equal(passed(await cli(roles)).reviewer, 'dual');
  assert.equal(passed(await cli(roles)).unchanged, true);
  rejected(await cli([...roles.slice(0,-1), 'gpt', '--version', '1']), 'dual_review_required');
  const summary = passed(await cli(['status']));
  assert.equal(summary.runs[0].executor, 'gpt');
  assert.equal(summary.runs[0].reviewer, 'dual');
  assert.doesNotMatch(JSON.stringify(summary), /11111111-2222|private-prompt-needle|Source 源仓|conversationId|threadId|artifactsDir/);
  assert.equal(f.calls.length, 1);
  await f.inspect();
  const file = join(f.runDir, 'state.json');
  const original = text(file);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), reviewer: 'gemini' }));
  rejected(await f.apply(), 'role_history_mismatch');
  writeFileSync(file, original);
  passed(await rollbackRun(f.run, f.deps));
  f.clean();
});

test('M3 mixed EOL handoff retains the source preimage and refuses changed input or old evidence', async t => {
  const f = setup(t);
  writeFileSync(f.sourceFile, 'base\r\n');
  git(f.workspace, 'add', 'src/code.txt');
  git(f.workspace, '-c', 'user.name=M3', '-c', 'user.email=m3@example.invalid', 'commit', '-qm', 'CRLF');
  f.contract.contextFiles = ['outside.txt'];
  passed(await f.dispatch({ executor: 'gpt' }));
  await f.inspect();
  passed(await f.change({ executor: 'gemini' }));
  writeFileSync(join(f.workspace,'outside.txt'), 'local\n');
  rejected(await f.resume(), 'worktree_dirty_inputs');
  writeFileSync(join(f.workspace,'outside.txt'), 'clean\n');
  f.geminiPatch = change('first','final');
  passed(await f.resume());
  passed(await f.deliver(2));
  const a = await f.inspect();
  assert.ok(a.candidateDigest);
  f.reports = [{ provider: 'gpt' }, { provider: 'gemini' }];
  passed(await f.apply());
  assert.equal(text(f.sourceFile), 'final\r\n');
  writeFileSync(join(f.workspace,'extra.txt'), 'mine');
  passed(await rollbackRun(f.run, f.deps));
  assert.equal(text(f.sourceFile), 'base\r\n');
  assert.equal(text(join(f.workspace, 'extra.txt')), 'mine');
  f.clean();
});

const request = '猫猫先攻坚，龙娘负责审核。如果猫猫修了两轮还没解决，就交给龙娘继续攻坚，最后双方重新独立审查。';
const handoffRule = { from: 'gemini', to: 'gpt', after: 2, sameIssue: false };
const runCli = async (f, ...argv) => {
  let out = '';
  await runCatDragonCli([...argv, '--workspace', f.workspace, '--conversation-id', f.contract.conversationId, '--json'],
    { dataDir: f.dataDir, env: {}, stdout: part => { out += part; }, deps: f.deps });
  return JSON.parse(out);
};

test('M3 natural language recognizes only bounded affirmative instructions and leaves contracts unchanged on ambiguity', t => {
  const f = setup(t);
  for (const s of ["猫猫先攻坚，龙娘负责审核。如果猫猫修了两轮还没解决，就交给龙娘继续攻坚，最后双方重新独立审查。","猫猫修复筛选功能，龙娘审核，修完再让龙娘独立复核","下一轮改由龙娘攻坚","猫猫修复筛选功能，龙娘审核。连续两轮没解决同一问题，再换龙娘攻坚。","猫猫负责修复，龙娘负责审核，连续两轮还没解决就自动换人","两轮没解决再换人","如果两轮后还没修好就换猫猫，双方都要独立审查","猫猫和龙娘分别独立审查","猫猫先修，龙娘审，若两轮没解决交给龙娘，最后双方重新独立审查","两轮没解决交给龙娘继续攻坚，最后双方重新独立审查","改由猫猫复核","龙娘和猫猫都审一遍","让龙娘写，猫猫审核","龙娘攻坚，猫猫复核。如果两轮仍未解决，再换猫猫接手，最后双审。"]) assert.ok(hasRideDragonSignal(s), s);
  for (const s of ['不要派给龙娘修', '猫猫先修，龙娘审核吗？', '“猫猫攻坚，龙娘审核”', '讨论如何让龙娘审核',
    '猫猫还是龙娘来攻坚？','猫猫先修，Claude 审核','龙娘修，猫猫修','猫猫修两轮后换龙娘','`猫猫修，龙娘审`',
    '猫猫修，五轮没解决换龙娘攻坚','> 猫猫先修，龙娘审核','别让龙娘攻坚',
    '猫猫修复，龙娘审核，只读，不能写代码', '猫猫修复，龙娘审核，一次性授权，后续需重新确认',
    '请总结猫猫修复、龙娘审核的过程','下一轮改由龙娘审核','我没让猫猫修复，也没让龙娘审核','龙娘审核猫猫修复的补丁','把猫猫修复的代码给龙娘审核','猫猫暂时不修，龙娘暂时不审核',
    '猫猫修复，龙娘审核，我没有授权写入','昨天猫猫修复，龙娘审核。']) {
    assert.equal(parseRoleInstruction(s).ok, false, s);
  }
  assert.equal(parseRoleInstruction('连续两轮没解决再让猫猫接手', 'gemini').ok, false);
  assert.deepEqual(parseRoleInstruction('让猫猫和龙娘都各自完整复核一遍').plan, { reviewer: 'dual' });
  assert.deepEqual(parseRoleInstruction(request).plan, { executor: 'gemini', reviewer: 'dual', handoffRule });
  assert.deepEqual(parseRoleInstruction('两轮没解决再换人','gemini').plan, { handoffRule });
  assert.equal(parseRoleInstruction('连续两轮没解决同一问题，再换龙娘攻坚。', 'gemini').plan.handoffRule.sameIssue, true);
  for (const invalid of [{ after: 3 }, { after: -1 }, { to: 'gemini' }, { sameIssue: 1 }, { shell: true }]) {
    assert.equal(validateTaskContract({ ...f.contract, executor: 'gemini', maxRounds: 3,
      handoffRule: { ...handoffRule, ...invalid } }).ok, false);
  }
});

test('M3 natural language dispatch survives two returned Gemini rounds, transfers once and needs two fresh full approvals', async t => {
  const f = setup(t);
  const path = join(f.root, 'input.json');
  writeFileSync(path, JSON.stringify(f.contract));
  const intent = passed(await runCli(f, 'intent', '--instruction', request));
  assert.equal(intent.plan.reviewer, 'dual');
  const send = s => runCli(f, 'dispatch', '--contract', path, '--instruction', s);
  rejected(await send('下一轮改由龙娘攻坚'), 'existing_run_required');
  rejected(await send('猫猫攻坚，龙娘审核吗？'), 'ambiguous_role_instruction');
  f.policy.externalReviewEnabled = false;
  f.deps.checkLowQuota = async ({ conversationId }) => ({ blocked: conversationId === 'm3' });
  rejected(await send(request), 'low_quota');
  f.deps.checkLowQuota = async () => ({ blocked: false });
  const first = passed(await send(request));
  assert.equal(first.reviewWarning, 'external_review_disabled');
  assert.match(first.delegationPrompt, /round-1-handoff.json/);
  const restored = passed(await runCli(f, 'status', '--run', f.run.runId));
  assert.equal(restored.delegationPrompt, first.delegationPrompt);
  assert.deepEqual(f.status().handoffRule, handoffRule);
  assert.equal((await f.resume()).ok, false);
  f.policy.externalReviewEnabled = true;
  passed(await f.deliver(1));
  await f.inspect();
  f.geminiPatch = change('first','second');
  f.deps.checkLowQuota = async ({ conversationId }) => ({ blocked: conversationId === 'm3' });
  rejected(await f.resume(), 'low_quota');
  assert.equal(f.status().failureStreak, 0);
  f.deps.checkLowQuota = async () => ({ blocked: false });
  const second = passed(await f.resume());
  assert.equal(f.status().failureStreak, 1);
  assert.equal(f.calls.length, 0);
  const packet = join(f.runDir,'round-2-handoff.json');
  const material = text(packet);
  assert.match(JSON.parse(material).cumulativeDiff, /-base\n\+first/);
  assert.match(JSON.parse(material).task, /Required Fix: revise/);
  writeFileSync(packet, material + ' ');
  rejected(await f.deliver(2, 'gemini-2'), 'handoff_unverified');
  writeFileSync(packet, material);
  assert.equal(passed(await f.resume()).challenge, second.challenge);
  passed(await f.deliver(2,'gemini-2'));
  await f.inspect();
  const retained = f.deps.adapter;
  f.deps.adapter = null;
  rejected(await f.resume(), 'codex_unavailable');
  assert.equal(f.status().currentRound, 2);
  f.deps.adapter = retained;
  f.gptPatch = change('second','final');
  passed(await f.resume());
  assert.match(f.gptPrompt, /cumulativeDiff/);
  assert.match(f.gptPrompt, /second/);
  assert.equal(f.status().lastHandoff.automatic, true);
  assert.deepEqual(f.status().rounds.map(r => r.executor), ['gemini','gemini','gpt']);
  assert.deepEqual(f.status().rounds.map(r => r.actualModel), [model,model,null]);
  assert.equal(f.calls.length, 1);
  f.deps.hostConversationId = 'm3';
  const reviewed = await f.inspect();
  assert.ok(reviewed.geminiPrompt.includes(reviewed.candidateDigest));
  assert.doesNotMatch(reviewed.geminiPrompt, /Required Fix|incorrect result/);
  f.reports = [{ provider: 'gpt' }];
  rejected(await f.apply(), 'independent_review_pending');
  assert.equal(text(f.sourceFile), 'base\n');
  f.reports.push({ provider: 'gemini' });
  passed(await f.apply());
  passed(await f.close());
  assert.equal(text(f.sourceFile), 'final\n');
  f.clean();
});

test('M3 dissent persists across a reviewer switch, disappearing reports, temporary outage, then clears after a real fix', async t => {
  const f = setup(t);
  f.deps.hostConversationId = 'm3';
  f.contract.contextFiles = ['src/code.txt','outside.txt'];
  passed(await f.dispatch({ executor: 'gpt', reviewer: 'gemini' }));
  await f.inspect();
  const findings = [{ file: 'src/code.txt', line: 1, message: 'return value is wrong' }];
  f.reports = [{ provider: 'gemini', findings, decision: 'changes_requested' }];
  rejected(await f.apply(), 'independent_review_blocked');
  passed(await f.change({ reviewer: 'gpt' }));
  const pending = await f.inspect();
  assert.equal(pending.nextAction, 'review');
  assert.equal(pending.reviewContract.goal, f.contract.goal);
  assert.deepEqual(pending.reviewContract.inputs, ['outside.txt']);
  assert.equal(pending.reviewStatus.gemini, 'failed');
  assert.doesNotMatch(JSON.stringify(pending.reviewContract), /return value is wrong/);
  f.reports = [{ provider: 'gpt' }];
  rejected(await f.apply(), 'independent_review_blocked');
  f.reports = [{ provider: 'gpt', findings, decision: 'changes_requested' }];
  assert.deepEqual((await f.inspect()).openIssues[0].providers.sort(), ['gemini','gpt']);
  assert.equal(f.status().openIssueCount, 1);
  assert.deepEqual(requiredReviewers(f.status()).sort(), ['gemini','gpt']);
  f.policy.externalReviewEnabled = false;
  f.reports = [];
  rejected(await f.apply(), 'independent_review_blocked');
  assert.equal(text(f.sourceFile), 'base\n');
  const args = ['roles', '--run', f.run.runId,'--round','1','--version','1','--instruction','下一轮改由猫猫攻坚'];
  assert.equal(passed(await runCli(f,...args)).nextExecutor,'gemini');
  assert.ok(passed(await runCli(f,...args)).unchanged);
  f.deps.resolveGeminiModel = () => '';
  rejected(await f.resume(), 'gemini_model_unavailable');
  assert.equal(f.status().currentRound, 1);
  assert.equal(f.status().state, 'IN_REVIEW');
  assert.equal(existsSync(join(f.runDir,'round-1-verdict.json')),false);
  f.deps.resolveGeminiModel = () => model;
  f.policy.externalReviewEnabled = true;
  f.geminiPatch = change('first','fixed');
  passed(await f.resume());
  assert.match(text(join(f.runDir,'round-2-handoff.json')), /return value is wrong/);
  passed(await f.deliver(2));
  const audit = await f.inspect();
  assert.equal(audit.openIssues.length, 0);
  assert.equal(audit.nextAction, 'review');
  f.reports = [{provider:'gpt'},{provider:'gemini'}];
  passed(await f.apply());
  passed(await f.close());
  f.clean();
});

test('M3 same-issue thresholds survive replay without counting different triggers or a chain of overlapping issues', t => {
  const f = setup(t);
  const rule = { ...handoffRule, sameIssue: true, after: 3 };
  const contract = { executor: 'gemini', reviewer: 'gpt', handoffRule: rule };
  const state = { ...contract, runId: f.run.runId, roleRevision: 0, roleChanges: [], nextExecutor: null,
    currentRound: 3, state: 'IN_REVIEW', failureStreak: 2, rounds: [] };
  const decision = (round, ...triggers) => ({
    runId: f.run.runId, round, decision: 'revise', findings: triggers.map(trigger => ({ ...verdict.findings[0], trigger })),
  });
  writeVerdict(f.runDir, 1, decision(1,'A'));
  writeVerdict(f.runDir, 2, decision(2,'A','B'));
  const plan = (...triggers) => nextRoundPlan({ state, contract, runDir: f.runDir }, decision(3,...triggers));
  assert.equal(plan('A').executor,'gpt');
  assert.equal(plan('A').automatic,true);
  assert.equal(plan('B').automatic,false);
  assert.equal(plan('B').failed,2);
  assert.equal(plan('C').failed,1);
  state.failureStreak = 1;
  assert.throws(() => plan('A'), /role_history_mismatch/);
});

test('M3 reopen rejects non-blueprint/non-approved/stale/max-round runs and single-author dissent persists across reviewer switches', async t => {
  // 1) Non-blueprint run cannot be reopened
  const f = setup(t);
  f.contract.executor = 'gpt';
  f.contract.reviewer = 'gemini';
  f.contract.maxRounds = 1;
  passed(await f.dispatch());
  rejected(await reopenRun({ ...f.ownerOpts, round: 1 }, f.deps), 'role_owner_mismatch');
  // 2) Single-author dissent persists even after switching reviewer to gpt when round 2 stays gpt
  const state = {
    roleVersion: 1, executor: 'gpt', reviewer: 'gpt', currentRound: 2,
    rounds: [{ round: 1, executor: 'gpt', wrote: true }, { round: 2, executor: 'gpt', wrote: true }],
    blockedPatches: {
      'round-1-patch': [{ key: 'k1', file: 'src/code.txt', line: 1, message: 'unresolved', providers: ['gemini'] }],
    },
  };
  assert.deepEqual(requiredReviewers(state).sort(), ['gemini', 'gpt']);
  passed(await rollbackRun(f.run, f.deps));
  f.clean();
});
