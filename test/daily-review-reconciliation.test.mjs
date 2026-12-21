import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { getDailyReviewStatsPath, readDailyReviewStats, recordDailyReviewIntercept, recordDailyReviewOutcome } from '../src/core/daily-review-stats.mjs';
import { appendEvent, clearEvents, getEventsPath, MAX_EVENTS, readEvents } from '../src/core/events.mjs';
import { readDailyReviewObservation } from '../src/core/runtime-overview.mjs';
import { getContextLedgerPath } from '../src/core/context-ledger.mjs';
import { CONTEXT_LEDGER_VERSION, formatLocalDateKey } from '../src/core/insights-contract.mjs';
import { reviewFixture } from './helpers/dragon-review-fixture.mjs';
import { collectBlueprintReceipts } from '../src/core/blueprint-evidence.mjs';
import { verifiedDragonReviews } from '../src/core/dragon-review.mjs';
import { evaluateIndependentReviews, validateReviewContract } from '../packages/cat-ride-dragon/src/review.mjs';
import { appServerReview } from '../packages/cat-ride-dragon/src/review-transport.mjs';
import { digest } from '../packages/cat-ride-dragon/src/worktree.mjs';

const time = Date.parse('2026-12-10T11:59:50.714+08:00');
const commit = { event: 'PreToolUse', action: 'deny', rule: 'daily_review_before_commit' };
const stop = { event: 'Stop', action: 'continue', rule: 'stop_require_daily_review' };
const snapshot = (dataDir, opts) => readDailyReviewObservation({ dataDir, endMs: time + 9999, ...opts });
const intercept = (dataDir, i, options = {}) => recordDailyReviewIntercept('interceptedCommit', {
  dataDir, now: time + i, version: '0.25.5', conversationId: 'private-conv', batchKey: '/private/workspace',
  attemptId: `call-${i}`, ...options
});
function setup(t) {
  const path = mkdtempSync(join(tmpdir(), 'tg-review-reconcile-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function isolatedReview(t) {
  const root = setup(t);
  return reviewFixture({ workspaceRoot: join(root, 'repo'), dataDir: join(root, 'data'), appDataDir: join(root, 'ag') });
}

test('M3 App Server 只向确认隔离的全新线程投递，拒绝回退、错轮、工具调用、缺失或截断事件', async t => {
  const dir = setup(t);
  const codexPath = join(dir, 'mock.mjs');
  const log = join(dir, 'sent.txt');
  const prompt = 'isolated synthetic review';
  writeFileSync(codexPath, [
    "import { createInterface } from 'node:readline';",
    "import { writeFileSync } from 'node:fs';",
    "import { randomUUID } from 'node:crypto';",
    "import assert from 'node:assert/strict';",
    "const variant = process.env.TEST_REVIEW_CASE;",
    "const threadId = randomUUID(), turnId = randomUUID();",
    "const notify = (method, data = {}) => console.log(JSON.stringify({ method, params: { threadId, turnId, ...data } }));",
    "const item = (type, props) => notify('item/completed', { item: { type, ...props } });",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const { id, method, params } = JSON.parse(line);",
    "  const reply = result => console.log(JSON.stringify({ id, result }));",
    "  if (method === 'initialize') reply({});",
    "  if (method === 'thread/start') {",
    "    assert.ok(params.isolatedDynamicTools && params.ephemeral && !params.allowProviderModelFallback);",
    "    assert.deepEqual(params.dynamicTools, []);",
    "    reply({ cwd: process.cwd(), model: 'gpt-test', modelProvider: 'openai', instructionSources: [], runtimeWorkspaceRoots: [],",
    "      thread: { id: threadId, ephemeral: true, turns: variant === 'old' ? [{}] : [] },",
    "      isolatedDynamicTools: variant !== 'tools', sandbox: { type: 'readOnly', networkAccess: variant === 'network' } });",
    "  }",
    "  if (method === 'turn/start') {",
    "    assert.equal(params.threadId, threadId); assert.equal(params.model, 'gpt-test');",
    "    writeFileSync(process.env.TEST_REVIEW_LOG, params.input[0].text);",
    "    reply({ turn: { id: turnId, status: 'inProgress' } });",
    "    notify('turn/started', { turn: { id: turnId } });",
    "    if (variant === 'rerouted') notify('model/rerouted');",
    "    if (variant === 'tool') item('commandExecution');",
    "    if (variant !== 'missing') item('userMessage', { content: variant === 'partial' ? [] : params.input });",
    "    item('agentMessage', { text: JSON.stringify({ decision: 'approve' }) });",
    "    if (variant === 'exit') process.exit(0);",
    "    notify('turn/completed', { turn: { id: variant === 'wrong' ? randomUUID() : turnId, status: 'completed' } });",
    "  }",
    "}",
  ].join('\n'));
  const review = variant => appServerReview({ prompt, policy: { codexPath, timeoutSec: 10 }, authorized: () => variant !== 'revoked',
    env: { ...process.env, TEST_REVIEW_CASE: variant, TEST_REVIEW_LOG: log } });
  for (const variant of ['old', 'tools', 'network', 'revoked']) await assert.rejects(review(variant));
  assert.throws(() => readFileSync(log), { code: 'ENOENT' });
  for (const variant of ['rerouted', 'wrong', 'tool', 'missing', 'partial', 'exit']) await assert.rejects(review(variant));
  const result = await review('ok');
  assert.equal(result.delivered, digest(prompt));
  assert.equal(readFileSync(log, 'utf8'), prompt);
});

test('M3 日常触发只读复核，复核凭据须与宿主、信任、轮次、内容和当前工作区同时一致', async t => {
  const f = isolatedReview(t);
  const before = f.git('status', '--porcelain');
  const result = await f.review();
  assert.equal(result.status, 'approved', JSON.stringify(result));
  assert.equal(f.git('status', '--porcelain'), before);
  assert.equal(readFileSync(join(f.workspace, f.file), 'utf8'), 'export const value = 2;\n');
  assert.equal(f.issued.length, 1);
  assert.deepEqual(Object.keys(f.issued[0]), ['goal', 'files', 'inputs']);
  assert.match(f.issued[0].files[0].before, /value = 1/);
  assert.match(f.issued[0].files[0].after, /value = 2/);
  assert.doesNotMatch(JSON.stringify(f.issued), /workspace|reviewerRef|transcript|threadId|host-root/);
  const receipts = collectBlueprintReceipts(f.entries(result), f.workspace);
  const reports = patch => verifiedDragonReviews({ ...f, files: [f.file], receipts, ...patch });
  assert.equal(reports().length, 1);
  for (const wrong of [{ receipts: [] }, { conversationId: 'foreign' }, { files: ['other.mjs'] },
    { round: 2 }, { after: f.now + 1 }, { workspace: f.dataDir }, { candidateDigest: result.candidateDigest },
    { receipts: [{ ...receipts[0], at: f.now + 5000, completedAt: f.now + 6000 }] },
    { receipts: collectBlueprintReceipts(f.entries({ ...result, reviewRef: 'f'.repeat(64) }), f.workspace) }]) {
    assert.deepEqual(reports(wrong), []);
  }
  writeFileSync(join(f.workspace, f.file), 'value changed');
  assert.deepEqual(reports(), []);
  writeFileSync(join(f.workspace, f.file), 'export const value = 2;\n');
  f.trust(true);
  assert.deepEqual(reports(), []);
  assert.equal((await f.review()).reason, 'workspace_untrusted');
  assert.equal(f.issued.length, 1);
});

test('M3 已暂存删除后同名文件再出现时，不把工作区内容当作将提交的版本', async t => {
  const f = isolatedReview(t);
  f.git('rm', '--cached', '-f', '--', f.file);
  assert.equal((await f.review()).status, 'advisory');
  assert.equal(f.issued.length, 0);
  rmSync(join(f.workspace, f.file));
  assert.equal((await f.review()).status, 'approved');
  assert.equal(f.issued[0].files[0].after, null);
});

test('M3 只读契约拒绝写权、越界、泄露、伪模型、漏读、未完成及使用同一线程重复签收', async t => {
  const f = isolatedReview(t);
  const contract = f.opts.contract;
  for (const patch of [{ writeScopes: ['*'] }, { files: [] }, { inputs: ['.env'] },
    { inputs: ['../password'] }, { inputs: ['.git/config'] }, { inputs: [f.file] }, { model: 'self' },
    { runId: 'unbound' }, { round: 2 }, { sandbox: 'workspace-write' }]) {
    assert.equal(validateReviewContract({ ...contract, ...patch }).ok, false);
  }
  const blocked = async patch => assert.equal((await f.review(patch)).status, 'advisory');
  await blocked({ conversationId: 'spoofed' });
  await blocked({ contract: { ...contract, goal: 'sk-' + 'z'.repeat(42) } });
  assert.equal(f.issued.length, 0);
  const transport = f.deps.reviewTransport;
  for (const mutate of [r => { delete r.model; }, r => { r.model = 'gemini-test'; },
    r => { r.answer.coverage.pop(); }, r => { r.answer.coverage[0].receipt = 'fake'; },
    r => { r.answer.findings.push({ line: 1, file: f.file, message: 'fail' }); },
    r => { r.delivered = 'other'; }, r => { delete r.turnId; }]) {
    f.deps.reviewTransport = async opts => { const r = await transport(opts); mutate(r); return r; };
    await blocked();
  }
  const threadId = '12345678-1234-4234-8234-123456789abc';
  f.deps.reviewTransport = async opts => ({ ...await transport(opts), threadId });
  assert.equal((await f.review()).status, 'approved');
  await blocked();
  f.deps.reviewTransport = async opts => {
    writeFileSync(join(f.workspace, f.file), 'concurrent edit');
    return transport(opts);
  };
  assert.equal((await f.review()).reason, 'review_target_changed');
});

test('M3 两方复核独立覆盖同一候选，撤换身份、修复成员、错轮、分歧与失联均待复核', () => {
  const files = ['first', 'second'];
  const scope = { candidateDigest: 'f'.repeat(64), files, round: 2 };
  const gemini = { ...scope, id: 'one', provider: 'gemini', fresh: true, readOnly: true, decision: 'approve' };
  const gpt = { ...gemini, id: 'two', provider: 'gpt' };
  const check = (reports, excludedIds) => evaluateIndependentReviews({ ...scope, reports, excludedIds });
  assert.ok(check([gemini, gpt]).ok);
  assert.deepEqual(check([gemini]).missing, ['gpt']);
  assert.equal(check([gemini, gpt], ['two']).ok, false);
  assert.equal(check([{ ...gemini, files: ['first'] }, { ...gpt, files: ['second'] }]).ok, false);
  for (const wrong of [{ provider: 'gemini' }, { id: 'one' }, { fresh: false }, { readOnly: false },
    { decision: 'changes_requested' }, { round: 1 }, { candidateDigest: 'e'.repeat(64) }]) {
    assert.equal(check([gemini, { ...gpt, ...wrong }]).ok, false);
  }
  assert.deepEqual(check([gemini, gpt, { ...gpt, id: 'third', decision: 'changes_requested' }]).blocked, ['gpt']);
});

// 按计划中已复核的相对先后和条数构造，不假造原事件时间、调用号或改动批次。
test('旧版 6 条中安装前 4、之后 2，另有 15 条收尾：时间边界可说明，不能宣称逐笔一致或重建批次', t => {
  const dataDir = setup(t);
  const file = getDailyReviewStatsPath(dataDir);
  const raw = JSON.stringify({ version: 1, interceptedCommit: 2, interceptedStop: 15, passedReviewed: 3, updatedAt: time + 80 });
  writeFileSync(file, raw);
  for (let i = -4; i < 2; i++) appendEvent({ ...commit, ts: time + i }, { dataDir });
  for (let i = 0; i < 15; i++) appendEvent({ ...stop, ts: time + i }, { dataDir });
  const unknown = snapshot(dataDir).reconciliation;
  assert.equal(unknown.startedAt, 0);
  assert.equal(unknown.unverified, 21);
  appendEvent({ ts: time, event: 'AutoUpdate', rule: 'auto_update', action: 'updated', target: 'v0.19.1 -> v0.20.0' }, { dataDir });
  const result = snapshot(dataDir);
  assert.equal(result.interceptedCommit, 2);
  assert.equal(result.interceptedStop, 15);
  assert.equal(result.reconciliation.startedAt, time);
  assert.equal(result.reconciliation.beforeStart, 4);
  assert.equal(result.reconciliation.unsignedCommit, 2);
  assert.equal(result.reconciliation.unsignedStop, 15);
  assert.equal(result.reconciliation.unverified, 17);
  assert.equal(result.reconciliation.status, 'missing');
  assert.equal(result.reconciliation.matched, 0);
  assert.equal(result.reconciliation.batches, 0);
  assert.equal(readFileSync(file, 'utf8'), raw);
  intercept(dataDir, 100);
  const current = snapshot(dataDir, { startMs: time + 100 });
  assert.equal(current.totalIntercepted, 18);
  assert.equal(current.passedReviewed, 3);
  assert.equal(current.reconciliation.legacy, 17);
  assert.equal(current.reconciliation.status, 'matched');
  assert.equal(current.reconciliation.batches, 1);
});

test('相同次数不能掩盖不同事件、批次、时间、版本、会话、出口或重复审计', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1);
  intercept(dataDir, 2, { batchKey: 'other' });
  const [a, b] = readEvents({ dataDir });
  const replace = rows => writeFileSync(getEventsPath(dataDir), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(snapshot(dataDir).reconciliation.batches, 2);
  for (const changes of [{ reviewBatchId: b.reviewBatchId }, { ts: time + 3 }, { reviewVersion: '0.25.6' },
    { conversationId: 'unrelated' }, stop]) {
    replace([{ ...a, ...changes }, b]);
    const r = snapshot(dataDir).reconciliation;
    assert.equal(r.status, 'different');
    assert.equal(r.mismatched, 1);
    assert.equal(r.matched, 1);
  }
  replace([{ ...a, id: 'dr-' + 'b'.repeat(32) }, b]);
  const r = snapshot(dataDir).reconciliation;
  assert.equal(r.statsOnly, 1);
  assert.equal(r.eventsOnly, 1);
  assert.equal(r.status, 'different');
  replace([a, a]);
  assert.equal(snapshot(dataDir).reconciliation.duplicate, 1);
  assert.equal(snapshot(dataDir).reconciliation.statsOnly, 1);
  replace([a, b]);
  assert.equal(snapshot(dataDir, { startMs: time + 1, endMs: time + 2 }).reconciliation.matched, 1);
  assert.doesNotMatch(readFileSync(getDailyReviewStatsPath(dataDir), 'utf8'), /private|call-/);
  assert.doesNotMatch(JSON.stringify(snapshot(dataDir)), /private|call-|dr-[a-f0-9]{32}/);
});

test('缺写入锚点或版本不能报逐笔一致，静默与其他规则不能附带批次字段', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1, { anchored: false });
  intercept(dataDir, 2, { version: 'bad-version' });
  const r = snapshot(dataDir).reconciliation;
  assert.equal(r.missingAnchor, 1);
  assert.equal(r.unverified, 2);
  assert.equal(r.matched, 0);
  assert.equal(r.status, 'missing');
  const [event] = readEvents({ dataDir });
  for (const change of [{ action: 'silent_skip' }, { rule: 'unrelated' }, { reviewBatchId: 'private-workspace' }]) {
    const item = appendEvent({ ...event, ...change }, { dataDir });
    assert.equal(item.reviewBatchId, undefined);
    assert.equal(item.reviewVersion, undefined);
  }
});

test('累计凭据封顶，淘汰只移动对账边界，已越界重送不重计', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1);
  const path = getDailyReviewStatsPath(dataDir);
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const [first] = state.recent;
  for (let i = 2; i <= MAX_EVENTS; i++) {
    state.recent.push({ ...first, id: 'dr-' + i.toString(16).padStart(32, '0'), ts: time + i });
  }
  state.interceptedCommit = MAX_EVENTS;
  writeFileSync(path, JSON.stringify(state));
  intercept(dataDir, MAX_EVENTS + 1);
  intercept(dataDir, 1, { retry: true });
  const bounded = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(bounded.recent.length, MAX_EVENTS);
  assert.equal(bounded.interceptedCommit, MAX_EVENTS + 1);
  assert.equal(bounded.droppedThrough, first.ts);
  const r = snapshot(dataDir, { startMs: time + MAX_EVENTS + 1 }).reconciliation;
  assert.equal(r.status, 'matched');
  assert.equal(r.truncated, true);
  assert.equal(r.matched, 1);
});

test('首笔累计锁失败后下一笔正常，首笔带签名的审计仍能揭示累计缺失', t => {
  const dataDir = setup(t);
  const lock = `${getDailyReviewStatsPath(dataDir)}.lock`;
  mkdirSync(lock);
  assert.equal(intercept(dataDir, 1), null);
  rmSync(lock, { recursive: true });
  intercept(dataDir, 2);
  const stats = snapshot(dataDir);
  assert.equal(stats.totalIntercepted, 1);
  assert.equal(stats.startedAt, time + 2);
  const r = stats.reconciliation;
  assert.equal(r.eventsOnly, 1);
  assert.equal(r.beforeTracking, 0);
  assert.equal(r.matched, 1);
  assert.equal(r.status, 'different');
  assert.equal(r.startMs, time + 1);
  const later = snapshot(dataDir, { startMs: time + 2 }).reconciliation;
  assert.equal(later.eventsOnly, 0);
  assert.equal(later.status, 'matched');
  const earlier = snapshot(dataDir, { endMs: time + 2 }).reconciliation;
  assert.equal(earlier.eventsOnly, 1);
  assert.equal(earlier.matched, 0);
});

test('旧时间审计迟到不拉低滚动下界，已滚走的累计不误报缺写', t => {
  const dataDir = setup(t);
  const path = getEventsPath(dataDir);
  mkdirSync(`${path}.lock`);
  intercept(dataDir, 1);
  rmSync(`${path}.lock`, { recursive: true });
  intercept(dataDir, 2);
  // 批量追加填充行，最后一次走真实追加和裁剪；第二笔已从文件消失。
  const fill = (count, ts) => {
    const filler = { event: 'Other', ts, reason: 'x'.repeat(400) };
    writeFileSync(path, readFileSync(path, 'utf8') + (JSON.stringify(filler) + '\n').repeat(count - 1));
    assert.ok(appendEvent(filler, { dataDir }));
  };
  fill(MAX_EVENTS, time + 3);
  assert.equal(readEvents({ dataDir, rule: commit.rule }).length, 0);
  intercept(dataDir, 1, { retry: true });
  const stats = snapshot(dataDir);
  assert.equal(stats.totalIntercepted, 2);
  assert.equal(stats.reconciliation.statsOnly, 0);
  assert.equal(stats.reconciliation.truncated, true);
  assert.equal(stats.reconciliation.startMs, time + 4);
  assert.equal(stats.reconciliation.matched, 0);
  assert.equal(stats.reconciliation.status, 'unavailable');
  // 迟到行滚到文件首行时，前次已经裁掉的历史也不能重新算进同窗。
  fill(MAX_EVENTS - 1, time + 4);
  const shifted = snapshot(dataDir).reconciliation;
  assert.ok(shifted.startMs >= time + 4);
  assert.equal(shifted.statsOnly, 0);
  assert.equal(shifted.matched, 0);
  intercept(dataDir, 5);
  const current = snapshot(dataDir).reconciliation;
  assert.equal(current.status, 'matched');
  assert.equal(current.matched, 1);
  assert.equal(current.attempts, 1);
});

test('两侧分别锁失败可识别，重试仅补一侧，损坏或未来版累计不被空账覆盖', t => {
  const dataDir = setup(t);
  const path = getDailyReviewStatsPath(dataDir);
  const eventLock = `${getEventsPath(dataDir)}.lock`;
  mkdirSync(eventLock);
  intercept(dataDir, 1);
  rmSync(eventLock, { recursive: true });
  const failed = snapshot(dataDir).reconciliation;
  assert.equal(failed.writeFailures, 1);
  assert.equal(failed.statsOnly, 1);
  intercept(dataDir, 1, { retry: true });
  mkdirSync(`${path}.lock`);
  assert.equal(intercept(dataDir, 2), null);
  rmSync(`${path}.lock`, { recursive: true });
  assert.equal(snapshot(dataDir).reconciliation.eventsOnly, 1);
  intercept(dataDir, 2, { retry: true });
  intercept(dataDir, 2, { retry: true });
  assert.equal(readEvents({ dataDir }).length, 2);
  assert.equal(snapshot(dataDir).reconciliation.status, 'matched');
  assert.equal(snapshot(dataDir).interceptedCommit, 2);
  for (const raw of ['{', '{"version":100,"interceptedCommit":77}', '{}']) {
    writeFileSync(path, raw);
    assert.equal(recordDailyReviewOutcome('passedReviewed', { dataDir }), null);
    assert.equal(readDailyReviewStats({ dataDir }).unavailable, true);
    assert.equal(readFileSync(path, 'utf8'), raw);
  }
});

test('并发尝试与同事件重送共用文件锁，明细和累计都按唯一调用计数', async t => {
  const dataDir = setup(t);
  const moduleUrl = new URL('../src/core/daily-review-stats.mjs', import.meta.url).href;
  const src = `import { workerData } from 'node:worker_threads';
    import { recordDailyReviewIntercept } from '${moduleUrl}';
    for (let i = 0; i < 6; i++) {
      const attemptId = i === 0 ? 'shared' : workerData.index + '-' + i;
      recordDailyReviewIntercept('interceptedStop', {dataDir: workerData.dataDir, now: ${time},
        version: '0.25.5', conversationId: 'one', batchKey: 'batch', attemptId });
    }`;
  await Promise.all([1, 2, 3, 4].map(async index => {
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(src)), { workerData: { dataDir, index } });
    assert.deepEqual(await once(worker, 'exit'), [0]);
  }));
  const stats = snapshot(dataDir);
  assert.equal(stats.interceptedStop, 21);
  assert.equal(stats.reconciliation.batches, 1);
  assert.equal(stats.reconciliation.matched, 21);
  assert.equal(stats.reconciliation.status, 'matched');
  assert.equal(readEvents({ dataDir }).length, 21);
});

test('滚动保留与时间边界取交集，清空日志不重置累计、不让旧调用重送重建历史', t => {
  const dataDir = setup(t);
  intercept(dataDir, 1);
  // 触发事件文件真实滚动；边界毫秒同一时刻可能有缺口，不能混入核实数。
  const filler = { event: 'Other', ts: time + 2, reason: 'x'.repeat(400) };
  writeFileSync(getEventsPath(dataDir), readFileSync(getEventsPath(dataDir), 'utf8') + (JSON.stringify(filler) + '\n').repeat(MAX_EVENTS));
  intercept(dataDir, 2);
  intercept(dataDir, 3);
  const stats = snapshot(dataDir);
  assert.equal(stats.totalIntercepted, 3);
  assert.equal(stats.reconciliation.truncated, true);
  assert.equal(stats.reconciliation.matched, 1);
  assert.equal(stats.reconciliation.statsOnly, 0);
  assert.equal(stats.reconciliation.status, 'matched');
  assert.equal(clearEvents({ dataDir }), true);
  intercept(dataDir, 3, { retry: true });
  assert.equal(snapshot(dataDir).reconciliation.status, 'missing');
  assert.equal(snapshot(dataDir).totalIntercepted, 3);
  assert.equal(readEvents({ dataDir }).length, 0);
});

test('复用上下文日切片，按已核实批次分主子、接力和提炼，错日及缺转录单列', t => {
  const dataDir = setup(t);
  const conversations = {};
  for (let i = 1; i <= 6; i++) {
    const conversationId = `private-${i}`;
    intercept(dataDir, i, { conversationId, relay: i === 3 });
    if (i === 4) appendEvent({ event: 'Sidecar', rule: 'evolution_semantic_evolve_launch', action: 'launch', conversationId, ts: time }, { dataDir });
    const day = formatLocalDateKey(time - (i === 5 ? 86400000 : 0));
    conversations[conversationId] = { conversationId, isChild: i === 2, lastTranscriptOffset: i === 6 ? 0 : 20, dailySlices: { [day]: { stepsCount: 1 } } };
  }
  const file = getContextLedgerPath(dataDir);
  assert.equal(snapshot(dataDir).reconciliation.groups.missing, 6);
  writeFileSync(file, JSON.stringify({ version: CONTEXT_LEDGER_VERSION, conversations }));
  const result = snapshot(dataDir);
  assert.deepEqual(result.reconciliation.groups, { main: 1, child: 1, relay: 1, evolution: 1, missing: 2 });
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
