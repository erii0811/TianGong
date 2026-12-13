import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { insertFrictionSignals, recordMemoryEvents, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { buildEvolveRoundPrompt, buildEvolveRulesText } from '../src/core/evolve-workspace.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const now = Date.parse('2026-06-04T12:00:00Z');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-review-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const create = suffix => mkdirSync(join(dir, suffix), { recursive: true });
  const workspaceRoot = create('repo');
  const dataDir = create('data');
  const appDataDir = create('fixture');
  const other = workspaceHash(create('second'));
  const hash = workspaceHash(workspaceRoot);
  const ctx = { workspaceRoot, dataDir, appDataDir, now };
  return { ctx, hash, other, dir };
}

function feedback(hash, index, category = 'missing_conclusion') {
  return {
    uid: 'u-' + index, ts: now - 500 + index, conversationId: 'event-' + index, workspaceHash: hash,
    signalType: 'user_feedback', payload: { category, quote: '请补上结论' + index }
  };
}

test('并发回合即便同秒也独占目录，禁止目录联接与误清用户文件', t => {
  const { ctx, dir } = fixture(t);
  const first = exportEvolveRound(ctx);
  assert.ok(first.ok);
  writeFileSync(join(first.runDir, 'proposals.json'), '留待审批');
  const second = exportEvolveRound(ctx);
  assert.ok(second.ok);
  assert.notEqual(first.runDir, second.runDir);
  assert.ok(!existsSync(join(second.runDir, 'proposals.json')));
  writeFileSync(join(first.runDir, 'my-notes.md'), '用户资料');
  for (let i = 1; i <= 22; ++i) assert.ok(exportEvolveRound({ ...ctx, now: now + i * 1000 }).ok);
  assert.equal(readFileSync(join(first.runDir, 'my-notes.md'), 'utf8'), '用户资料');
  const fake = join(dir, 'alias');
  const outside = mkdirSync(join(dir, 'outside'), { recursive: true });
  symlinkSync(outside, fake, 'junction');
  assert.equal(exportEvolveRound({ ...ctx, tiangongHome: join(fake, 'child') }).ok, false);
  assert.equal(existsSync(join(outside, 'child')), false);
});

test('全局汇总项目内外、不标记工作区审阅，反例和凭据隔离', t => {
  const { ctx, hash, other } = fixture(t);
  // EXAMPLE 在项目凭据识别协议中明确是占位串，保留同一输入作反向对照。
  const placeholder = 'Example' + 'Only' + '21988';
  const secret = 'Sample' + 'Only' + '21988';
  const first = feedback(hash, 1);
  first.payload.quote += ' mysql -p' + placeholder + ' ; mysql -p' + secret;
  insertFrictionSignals([first, feedback(other, 2), feedback('', 3)], ctx);
  const round = exportEvolveRound({ ...ctx, kind: 'global', workspaceRoot: undefined });
  assert.equal(round.ok, true, round.error);
  assert.equal(round.workspaceHash, '');
  const scan = read(round.scanFile);
  assert.deepEqual([scan.workspaceCount, scan.noWorkspace, scan.review], [2, 1, null]);
  const [topic] = round.topics;
  assert.equal(topic.signalIds.length, 3);
  assert.deepEqual(topic.allowedTargets, ['memory_global', 'rule_patch']);
  assert.equal(read(round.evidenceFile).clusters[topic.topicKey].items.length, 3);
  assert.ok(!JSON.stringify([scan, read(round.evidenceFile), topic]).includes(secret));
  assert.ok(JSON.stringify(topic).includes(placeholder));
  assert.ok(!JSON.stringify(topic).includes(ctx.workspaceRoot));
});

test('复审由全局与项目反例驱动，重复漏送和失守给出有条件升档与三种写法的改写候选', t => {
  const { ctx, hash, other } = fixture(t);
  const id = upsertProjectMemory({
    scope: 'global', category: 'shell', title: '内联脚本', guidance: '注意 node -e 的引号', memoryType: 'lesson'
  }, { ...ctx, now: now - 3000 }).id;
  const id2 = upsertProjectMemory({
    scope: 'project_private', workspaceHash: hash, category: 'project', title: '迁移', memoryType: 'project',
    guidance: '维护窗口等待确认', reviewDueMs: now - 100
  }, { ...ctx, now: now - 3000 }).id;
  const commands = ['node -e "print(\\\"a\\\")"', 'python -c "print(\\\"b\\\")"', 'rg "foo\\\"bar"'];
  const events = commands.map((command, i) => ({
    memoryId: id, ts: now - 1000 + i, eventType: i ? 'missed' : 'failed', conversationId: 'sample' + i,
    workspaceHash: i ? hash : other, isSubsession: !!i, detail: { source: 'attribution', command, signalType: 'cmd_fail',
      reportedExitCode: 1, category: 'pwsh_parser_error' }
  }));
  assert.equal(recordMemoryEvents(events, ctx).inserted, 3);
  const round = exportEvolveRound({ ...ctx, kind: 'review', workspaceRoot: undefined });
  assert.equal(round.ok, true, round.error);
  assert.equal(round.topics.length, 2);
  const topic = round.topics.find(topic => topic.memoryIds.includes(id));
  assert.equal(topic.eventIds.length, 3);
  const { candidates, counts } = topic.snapshot;
  assert.deepEqual([counts.failed, counts.missed], [1, 2]);
  const rewrite = candidates.find(p => p.targetKind === 'memory_update');
  const escalation = candidates.find(p => p.targetKind === 'tier_change');
  for (const text of ['node -e', 'python -c', 'rg']) assert.ok(rewrite.draftPayload.patch.body.includes(text));
  assert.equal(escalation.draftPayload.toTier, 'T3');
  assert.equal(escalation.draftPayload.guard.mode, 'warn');
  assert.equal(escalation.draftPayload.guard.patterns.length, 3);
  assert.match(escalation.draftPayload.reason, /改写后/);
  assert.equal(topic.snapshot.promotion.eligible, false);
  const due = round.topics.find(t => t.memoryIds.includes(id2));
  assert.deepEqual(due.snapshot.operations, ['verify']);
  assert.equal(due.workspaceHash, hash);
  assert.equal(read(round.scanFile).review, null);
});

test('强模型协议只读当轮导出，带回合号导入，非项目轮禁用审阅票据和工作区路径', t => {
  const { ctx } = fixture(t);
  const runDir = join(ctx.dataDir, 'evolve-runs', 'example');
  const opts = { ...ctx, cliPath: 'C:/plugins/cli.mjs', runId: 7, runDir };
  const prompt = buildEvolveRoundPrompt(opts);
  assert.match(prompt, /import-proposals --workspace ".+" --run-id 7 --file/);
  for (const kind of ['review', 'global', 'reconsider']) {
    const text = buildEvolveRoundPrompt({ ...opts, kind });
    assert.match(text, /import-proposals --run-id 7 --file/);
    assert.doesNotMatch(text, /review.command|--workspace/);
    assert.ok(!text.includes(ctx.workspaceRoot.replaceAll('\\', '/')));
  }
  for (const bad of ['bad"\nnode other', 'bad$([int]3)', 'bad' + String.fromCharCode(96) + 'x']) {
    assert.equal(buildEvolveRoundPrompt({ ...opts, dataDir: bad }), '');
  }
  const rules = buildEvolveRulesText();
  for (const word of ['gemini-4-neon-xhigh', 'flash', 'inherit', 'discarded', 'proposalIndexes', 'memory_update']) {
    assert.ok(rules.includes(word), word);
  }
});

test('改判只重放原题，拒绝猜测未获许可的结论', t => {
  const { ctx, hash } = fixture(t);
  insertFrictionSignals([feedback(hash, 1), feedback(hash, 2, 'hardcoded')], ctx);
  const source = exportEvolveRound(ctx);
  assert.equal(source.ok, true);
  const topic = source.topics[0];
  const decision = {
    ok: true, report: { kind: 'semantic' },
    decision: { id: 3, topicKey: topic.topicKey, canReconsider: true, verdict: 'discarded', reason: '仅偶发' }, topic
  };
  const retry = exportEvolveRound({ ...ctx, kind: 'reconsider', decision, workspaceRoot: undefined });
  assert.equal(retry.ok, true, retry.error);
  assert.deepEqual(retry.topics, [topic]);
  assert.deepEqual(Object.keys(read(retry.evidenceFile).clusters), [topic.topicKey]);
  assert.ok(!read(retry.scanFile).review);
  assert.match(basename(retry.runDir), /^[A-Za-z0-9_-]+$/);
  decision.decision.canReconsider = false;
  assert.equal(exportEvolveRound({ ...ctx, kind: 'reconsider', decision }).ok, false);
});
