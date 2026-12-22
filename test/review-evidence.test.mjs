import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { dailyReviewReceipts, dailyReviewReports, dailyReviewTasks } from '../src/core/dragon-review.mjs';
import { readRegular } from '../packages/cat-ride-dragon/src/candidate.mjs';
import { applyPatchRun, approveRun, auditRun, dispatchRun } from '../packages/cat-ride-dragon/src/index.mjs';
import { evaluateIndependentReviews, validateReviewContract } from '../packages/cat-ride-dragon/src/review.mjs';
import { getRunDir } from '../packages/cat-ride-dragon/src/store.mjs';
import { digest } from '../packages/cat-ride-dragon/src/worktree.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';
import { reviewFixture } from './helpers/dragon-review-fixture.mjs';
import { success } from './helpers/m2-worktree.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dragon-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return reviewFixture({ workspaceRoot: join(root, 'repo'), appDataDir: join(root, 'host'), dataDir: join(root, 'data') });
}

// Simulate only the host's family table, delegations and tool receipts.
// Candidate snapshots, review records and replay decisions use production code.
function host(f, report, reviewer = 'dual') {
  const { conversationId, workspace, appDataDir } = f;
  const dbFile = join(appDataDir, 'conversation_summaries.db');
  const dir = id => join(appDataDir, 'brain', id, '.system_generated');
  const descriptors = join(dir(conversationId), 'subagents');
  mkdirSync(descriptors, { recursive: true });
  function register(id) {
    const db = new DatabaseSync(dbFile);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, ' +
        'parent_conversation_id TEXT, project_id TEXT, status TEXT, workspace_uris TEXT)');
      db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, 'test', 'CASCADE_RUN_STATUS_IDLE', ?)")
        .run(id, id === conversationId ? '' : conversationId, pathToFileURL(workspace).href);
    } finally { db.close(); }
    mkdirSync(join(dir(id), 'logs'), { recursive: true });
  }
  register(conversationId);
  let now = f.now;
  const append = (id, entry) => appendFileSync(join(dir(id), 'logs', 'transcript_full.jsonl'),
    JSON.stringify({ ...entry, created_at: new Date(++now).toISOString() }) + '\n');
  function tool(id, name, args, content, truncated) {
    append(id, { type: 'PLANNER_RESPONSE', model: 'gemini-test', tool_calls: [{ name, args }] });
    if (content !== undefined) append(id, { type: 'GENERIC', status: 'DONE', content,
      ...(truncated && { truncated_fields: ['content'] }) });
  }
  for (const entry of f.entries(report, reviewer)) {
    // Run calls follow a completed handback. Daily calls create their ledger
    // after run_command has already started, so keep the earlier timestamp.
    if (!reviewer) append(conversationId, entry);
    else appendFileSync(join(dir(conversationId), 'logs', 'transcript_full.jsonl'), JSON.stringify(entry) + '\n');
  }
  now += 1;
  return (id, reads, { issue, truncatedReport, prompt = report.geminiPrompt } = {}) => {
    register(id);
    writeFileSync(join(descriptors, id + '.json'), JSON.stringify({ conversationId: id,
      subagentDescriptor: { role: 'M3 Review', typeName: 'research' } }));
    tool(conversationId, 'invoke_subagent', { Role: 'M3 Review', TypeName: 'research', Prompt: prompt },
      JSON.stringify({ conversationId: id }));
    for (const [Path, body, truncated] of reads) tool(id, 'read_file', { Path }, body, truncated);
    const verdict = issue ? 'changes_requested\n' + JSON.stringify([issue]) : 'approve\n已核验当前版本全部变更及其边界条件。';
    tool(id, 'send_message', { Recipient: conversationId, Message: 'M3 ' + report.candidateDigest + ' ' + verdict },
      'Sent.', truncatedReport);
  };
}

test('日常复核绑定显式只读依赖，忽略未声明的文件，禁止受保护路径与跨 Worktree 重放', async t => {
  const f = fixture(t);
  const input = 'design.md';
  const contract = { ...f.opts.contract, inputs: [input] };
  for (const path of ['.tiangong/design-system.md', '.TIANGONG/swarm-blueprint.json', '.dragon-rider/runtime.json',
    '.git/config', '.agents/rules.md', '.env', '../design.md', f.file]) {
    assert.equal(validateReviewContract({ ...contract, inputs: [path] }).ok, false, path);
  }
  assert.equal(validateReviewContract(contract, { extraDenyReadGlobs: [input] }).ok, false);
  writeFileSync(join(f.workspace, '.gitignore'), '*.md\n');
  const path = join(f.workspace, input);
  assert.equal((await f.review({ reviewer: 'dual', contract: { ...contract, inputs: ['absent.md'] } })).status, 'advisory');
  assert.deepEqual(dailyReviewTasks(f), []);
  writeFileSync(path, 'first\n');
  const result = await f.review({ reviewer: 'dual', contract });
  assert.equal(result.status, 'pending');
  assert.deepEqual(f.issued[0].inputs, [{ file: input, content: 'first\n' }]);
  const member = host(f, result);
  const sourceRead = [f.file, 'Showing lines 1-1 of 1\n1: export const value = 2;'];
  member('missing-input', [sourceRead]);
  assert.deepEqual((await f.review({ contract, statusOnly: true })).reviewStatus, { gemini: 'pending', gpt: 'passed' });
  member('reader', [sourceRead, [input, 'Showing lines 1-1 of 1\n1: first']]);
  assert.equal((await f.review({ contract, statusOnly: true })).overallStatus, 'approved');
  const [task] = dailyReviewTasks(f);
  const collect = patch => dailyReviewReports({ ...f, ...task, receipts: dailyReviewReceipts(f), ...patch });
  assert.deepEqual(collect().map(r => r.provider), ['gpt', 'gemini']);
  assert.deepEqual(collect({ inputs: [input, 'extra.md'] }), []);
  writeFileSync(join(f.workspace, 'unrelated.md'), 'unrelated');
  assert.equal(collect().length, 2);
  const linked = join(f.dataDir, 'linked');
  f.git('worktree', 'add', '--detach', linked, 'HEAD');
  writeFileSync(join(linked, f.file), readFileSync(join(f.workspace, f.file)));
  writeFileSync(join(linked, input), 'first\n');
  assert.deepEqual(dailyReviewTasks({ ...f, workspace: linked }), []);
  assert.deepEqual(collect({ workspace: linked }), []);
  writeFileSync(path, 'second\n');
  assert.deepEqual((await f.review({ contract, statusOnly: true })).reviewStatus, { gemini: 'pending', gpt: 'pending' });
  assert.deepEqual(collect(), []);
  unlinkSync(path);
  assert.deepEqual(collect(), []);
  assert.equal((await f.review({ reviewer: 'dual', contract })).status, 'advisory');
  assert.equal(f.issued.length, 1);
});

test('单个审查员漏读、截断、错版或缺证不连坐，不拼接覆盖，不抹去同版反对', async t => {
  const f = fixture(t);
  const second = 'other.txt';
  const files = [f.file, second];
  writeFileSync(join(f.workspace, second), 'one\r\ntwo\r\n');
  const report = await f.review({ reviewer: 'dual', contract: { ...f.opts.contract, files } });
  const member = host(f, report);
  const [task] = dailyReviewTasks(f);
  const collect = () => dailyReviewReports({ ...f, ...task, receipts: dailyReviewReceipts(f) });
  const evaluate = () => evaluateIndependentReviews({ ...task, reports: collect(), candidateDigest: report.candidateDigest, round: 1 });
  const first = [f.file, 'Showing lines 1-1 of 1\n1: export const value = 2;'];
  const top = [second, 'Showing lines 1-1 of 2\n1: one'];
  const bottom = [second, 'Showing lines 2-2 of 2\n2: two'];
  const issue = { file: f.file, line: 1, message: 'The return value is wrong.' };
  member('partial-top', [first, top]);
  member('partial-bottom', [first, bottom]);
  member('truncated', [first, top, [...bottom, true]]);
  member('missing', [first, top, [second]]);
  member('wrong-bytes', [first, top, [second, 'Showing lines 2-2 of 2\n2: stale']]);
  member('truncated-message', [first, top, bottom], { issue, truncatedReport: true });
  member('unsubstantiated', [], { issue });
  assert.deepEqual(evaluate(), { ok: false, passed: ['gpt'], missing: ['gemini'], blocked: [] });
  member('complete', [first, top, bottom]);
  assert.equal(evaluate().ok, true);
  member('objector', [first], { issue });
  const result = evaluate();
  assert.equal(result.ok, false);
  assert.deepEqual(result.blocked, ['gemini']);
  assert.deepEqual(result.passed, ['gpt']);
  assert.equal(result.issues[0].message, issue.message);
  const records = join(f.dataDir, 'dragon-blueprints');
  unlinkSync(join(records, readdirSync(records).find(name => name.startsWith('review-session-'))));
  const missingGpt = evaluate();
  assert.deepEqual(missingGpt.blocked, ['gemini']);
  assert.deepEqual(missingGpt.passed, []);
});

test('日常 CLI 按同一清单重放，GPT 已核实的局部反对不能被重新排序或后到的通过抵消', async t => {
  const f = fixture(t);
  const second = 'a.md';
  const inputs = ['z.txt', 'b.txt'];
  for (const file of [second, ...inputs]) writeFileSync(join(f.workspace, file), 'abc\n');
  const contract = { ...f.opts.contract, files: [f.file, second], inputs };
  const reordered = { ...contract, files: contract.files.toReversed(), inputs: inputs.toReversed() };
  const original = f.deps.reviewTransport;
  const review = () => f.review({ reviewer: 'gpt', contract });
  const finding = { file: f.file, line: 1, message: '1 skipped test means the new behavior has no coverage.' };
  for (const [coverage, findings] of [
    [list => list.slice(0, 1), []],
    [list => list.slice(0, 1), [{ ...finding, file: second }]],
    [list => [list[0], list[0]], [finding]],
    [list => [{ ...list[0], receipt: 'invalid' }], [finding]],
    [() => [], [finding]],
  ]) {
    f.deps.reviewTransport = async opts => {
      const reply = await original(opts);
      reply.answer = { coverage: coverage(reply.answer.coverage), findings,
        decision: findings.length ? 'changes_requested' : 'approve' };
      return reply;
    };
    assert.equal((await review()).status, 'advisory');
  }
  f.deps.reviewTransport = async opts => {
    const reply = await original(opts);
    reply.answer = { coverage: reply.answer.coverage.slice(0, 1), findings: [finding], decision: 'changes_requested' };
    return reply;
  };
  const objection = await review();
  assert.equal(objection.status, 'changes_requested');
  assert.equal(objection.reviewedFiles, 1);
  host(f, objection, 'gpt');
  assert.equal(dailyReviewReceipts(f)[0].skipped, false);
  f.deps.reviewTransport = original;
  const approval = await f.review({ reviewer: 'gpt', contract: reordered });
  assert.equal(approval.candidateDigest, objection.candidateDigest);
  const log = join(f.appDataDir, 'brain', f.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  for (const [i, row] of f.entries(approval, 'gpt').entries()) {
    appendFileSync(log, JSON.stringify({ ...row, created_at: new Date(f.now + 4 + i).toISOString() }) + '\n');
  }
  const before = f.issued.length;
  const path = join(f.dataDir, 'contract.json');
  writeFileSync(path, JSON.stringify(reordered));
  let output = '';
  const code = await runCatDragonCli(['review', '--status', '--workspace', f.workspace, '--contract', path,
    '--conversation-id', f.conversationId, '--json'], { ...f, cwd: f.workspace, env: { ANTIGRAVITY_CONVERSATION_ID: f.conversationId },
    stdout: chunk => { output += chunk; } });
  assert.equal(code, 0, output);
  const result = JSON.parse(output);
  assert.equal(result.overallStatus, 'changes_requested', output);
  assert.deepEqual(result.reviewStatus, { gpt: 'failed' });
  assert.equal(result.findings[0].file, f.file);
  assert.equal(f.issued.length, before);
  assert.equal((await f.review({ statusOnly: true, contract, hostConversationId: '' })).status, 'advisory');
});

test('删除补丁不可读时只撤销依赖它的审查员，独立 GPT 证据不受影响', async t => {
  const f = fixture(t);
  unlinkSync(join(f.workspace, f.file));
  const report = await f.review({ reviewer: 'dual' });
  assert.equal(report.status, 'pending', JSON.stringify(report));
  const member = host(f, report);
  const path = join(f.dataDir, report.deletionPatch);
  const body = readFileSync(path, 'utf8');
  const lines = body.trimEnd().split('\n').length;
  member('deleted', [[path, 'Showing lines 1-' + lines + ' of ' + lines + '\n' + body]]);
  const [task] = dailyReviewTasks(f);
  const collect = () => dailyReviewReports({ ...f, ...task, receipts: dailyReviewReceipts(f) }).map(r => r.provider);
  assert.deepEqual(collect(), ['gpt', 'gemini']);
  unlinkSync(path);
  mkdirSync(path);
  assert.deepEqual(collect(), ['gpt']);
});

test('独立双审拒绝主会话或执行者自审、跨身份复用、错轮以及跨审查员拼接', () => {
  const scope = { files: ['a', 'b'], round: 2, candidateDigest: digest('current'), excludedIds: ['root', 'writer'] };
  const first = { id: 'reader', provider: 'gemini', files: scope.files, round: 2, candidateDigest: scope.candidateDigest,
    fresh: true, readOnly: true, decision: 'approve' };
  const second = { ...first, id: 'external', provider: 'gpt' };
  const check = (...reports) => evaluateIndependentReviews({ ...scope, reports });
  assert.equal(check(first, second).ok, true);
  for (const invalid of [{ id: 'root' }, { id: 'writer' }, { id: first.id }, { round: 1 },
    { candidateDigest: digest('old') }, { readOnly: false }, { fresh: false }]) {
    assert.equal(check(first, { ...second, ...invalid }).ok, false);
  }
  assert.equal(check(first, { ...second, files: ['a'] }, { ...second, id: 'third', files: ['b'] }).ok, false);
  const dissent = { ...second, id: 'objector', files: ['a'], decision: 'changes_requested' };
  assert.deepEqual(check(first, second, dissent).blocked, ['gpt']);
  assert.equal(check(first, second, { ...dissent, id: 'writer' }).ok, true);
});

test('Worktree 双审须完整绑定基线依赖，在写回前后重放同一冻结补丁', async t => {
  const f = fixture(t);
  const { workspace, dataDir, file, conversationId, deps, now } = f;
  const runId = 'run-evidence';
  const run = { runId, dataDir };
  const input = 'spec.md';
  const path = join(workspace, input);
  const source = join(workspace, file);
  const before = 'export const value = 1;\n';
  const after = 'export const value = 2;\n';
  writeFileSync(source, before);
  writeFileSync(path, 'version 1\n');
  f.git('add', '--', input);
  f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'input');
  Object.assign(f.settings.modules.catRideDragon, { roleSwitchEnabled: true, defaultModel: 'gpt-test' });
  f.save();
  deps.codexHome = join(dataDir, 'fake-codex');
  mkdirSync(deps.codexHome);
  writeFileSync(join(deps.codexHome, 'config.toml'), '[windows]\nsandbox = "elevated"\n');
  deps.adapter = { exec: async args => {
    writeFileSync(args.outputLastMessagePath, 'diff --git a/function.mjs b/function.mjs\n' +
      '--- a/function.mjs\n+++ b/function.mjs\n@@ -1 +1 @@\n-' + before + '+' + after);
    return success();
  } };
  deps.runVerifyCommand = async command => ({ command, ok: true, exitCode: 0 });
  const dispatched = await dispatchRun({ dataDir, contract: { runId, workspace, conversationId,
    workspaceMode: 'worktree', goal: 'Use the new value.', contextFiles: [file, input], writeScopes: [file],
    reviewer: 'dual', verifyCommands: ['node --version'] } }, deps);
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  const audit = await auditRun(run, deps);
  assert.equal(audit.ok, true, JSON.stringify(audit));
  const { reviewContract, geminiPrompt, candidateDigest, round, patchFile, patchSha256 } = audit;
  assert.deepEqual(reviewContract.inputs, [input]);
  assert.equal((await f.review({ contract: { ...reviewContract, inputs: [] } })).status, 'advisory');
  assert.equal(f.issued.length, 0);
  const report = await f.review({ contract: reviewContract });
  assert.equal(report.status, 'approved', JSON.stringify(report));
  assert.deepEqual(f.issued[0].inputs, [{ file: input, content: 'version 1\n' }]);
  const member = host(f, { ...report, geminiPrompt }, '');
  const patch = join(getRunDir(dataDir, deps.workspaceKey(workspace), runId), patchFile);
  const body = readFileSync(patch, 'utf8');
  const total = body.replace(/\n$/, '').split('\n').length;
  const full = [[patch, 'Showing lines 1-' + total + ' of ' + total + '\n' + body],
    [input, 'Showing lines 1-1 of 1\n1: version 1']];
  const legacy = geminiPrompt.replace('完整读取 read 和 inputs 中的材料。', '完整读取 read 中的材料，可按需读取 inputs。');
  assert.notEqual(legacy, geminiPrompt);
  member('incomplete', [full[0]], { prompt: legacy });
  member('complete', full, { prompt: legacy });
  const inputFingerprints = { [input]: readRegular(path).fingerprint };
  const collect = patch => deps.collectRunReviews({ ...run, ...reviewContract, workspace, conversationId, patchSha256,
    after: now, inputFingerprints, ...patch }).map(r => r.provider);
  assert.deepEqual(collect(), ['gpt', 'gemini']);
  assert.deepEqual(collect({ inputs: [] }), []);
  assert.deepEqual(collect({ inputFingerprints: {} }), []);
  assert.deepEqual(collect({ inputFingerprints: { [input]: 'stale' } }), []);
  writeFileSync(path, 'version 2\n');
  assert.deepEqual(collect(), []);
  writeFileSync(path, 'version 1\n');
  const verdict = { runId, round, candidateDigest, decision: 'approve', coverage: [{ file, state: 'inspected' }] };
  assert.equal(readFileSync(source, 'utf8'), before);
  const applied = await applyPatchRun({ ...run, verify: true, verdict }, deps);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(readFileSync(source, 'utf8'), after);
  assert.deepEqual(collect(), ['gpt', 'gemini']);
  const approved = await approveRun({ ...run, verdict }, deps);
  assert.equal(approved.ok, true, JSON.stringify(approved));
});
