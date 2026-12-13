import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyGuardCorrections, approveTierChange, previewTierChange } from '../src/core/memory-tier-change.mjs';
import { flushMemoryHealthIndexes, isMemoryHealthFileCurrent, rollbackMemoryRevision } from '../src/core/memory-service.mjs';
import { reviewCommandGuardResults } from '../src/core/command-guard-review.mjs';
import { narrowCommandGuard } from '../src/core/command-guard.mjs';
import {
  consumeMemoryFeedbackSignals, createInboxProposal, listMemoryEvents, mergePendingSignalsFile, readMemoryIndex, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';

const start = Date.parse('2026-10-11T10:00:00Z');
const time = n => start + n * 1000;
const command = "python - << 'END'\nprint(1)\nEND";
const call = (id = 'mine', line = command) => ({
  id, name: 'run_command', args: { CommandLine: line, Cwd: 'demo' }
});
const plan = (...tool_calls) => ({ type: 'PLANNER_RESPONSE', ts: time(4), tool_calls });
const result = (content, id = 'mine') => ({ type: 'GENERIC', ts: time(6), tool_call_id: id, content });
const success = 'Command exited with code 0\nsynthetic output';

function fixture(t, { global = false } = {}) {
  const home = mkdtempSync(join(process.env.TIANGONG_HOME, 't3-review-'));
  const folder = name => mkdirSync(join(home, name), { recursive: true });
  const ctx = { dataDir: folder('plugin'), appDataDir: folder('ag'), now: time(20) };
  const repo = folder('repo');
  const ws = global ? '' : workspaceHash(repo);
  const summaries = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    summaries.close();
    rmSync(home, { recursive: true, force: true });
  });
  summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, project_id TEXT)');
  function summary(cid, project = global ? '' : 'test-project', root = global ? '' : repo) {
    summaries.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?)')
      .run(cid, root ? pathToFileURL(root).href : '', project);
  }
  function write(cid, rows) {
    const logs = join(ctx.appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  const patterns = ['python :heredoc'];
  // 从一条普通经验出发，预览、批准、发布、调度、写账、转录复核和自动收窄均走正式入口。
  const { id } = upsertProjectMemory({
    scope: global ? 'global' : 'project_private', workspaceHash: ws, title: '脚本执行方式',
    hosts: ['antigravity'], memoryType: 'lesson', guidance: '改写为脚本文件'
  }, { ...ctx, now: start });
  assert.ok(id);
  const draftPayload = { memoryId: id, toTier: 'T3', reason: '核实脚本执行方式', guard: { mode: 'deny', patterns } };
  const proposal = createInboxProposal({ workspaceHash: ws, targetKind: 'tier_change', title: '脚本守卫', draftPayload },
    { ...ctx, now: start });
  const preview = previewTierChange({ ...ctx, proposalId: proposal.id });
  assert.equal(preview.ok, true);
  const approval = approveTierChange({ ...ctx, proposalId: proposal.id, now: time(1),
    approvalHash: preview.approvalHash }, isMemoryHealthFileCurrent);
  assert.equal(approval.ok, true);
  assert.equal(flushMemoryHealthIndexes(ctx), true);
  const currentGuard = () => readMemoryIndex(ws || '_global', ctx).entries[0].guard;
  const guard = currentGuard();
  assert.ok(guard);
  const check = () => dispatchHookEvent('PreToolUse', { conversationId: 'check', rootConversationId: 'check',
    workspaceRoot: global ? '' : repo, toolCall: call() }, ctx);
  function send(cid, callId = 'mine') {
    summary(cid);
    const payload = { conversationId: cid, rootConversationId: cid, workspaceRoot: global ? '' : repo };
    const block = dispatchHookEvent('PreToolUse', { ...payload, toolCall: call('first') }, { ...ctx, now: time(2) });
    assert.equal(block.decision, 'deny');
    const lastUserInput = block.reason.match(/#allow-guard-[a-f0-9]{16}/)?.[0];
    assert.ok(lastUserInput);
    const pass = dispatchHookEvent('PreToolUse', { ...payload, toolCall: call(callId), lastUserInput }, { ...ctx, now: time(5) });
    assert.equal(pass.decision, 'allow');
  }
  const merge = () => {
    const { inserted } = mergePendingSignalsFile(ctx);
    assert.equal(consumeMemoryFeedbackSignals(ctx).deliveryEvents, inserted);
    return inserted;
  };
  const events = () => listMemoryEvents(id, { ...ctx, limit: 1000 }).filter(e => e.eventType !== 'updated');
  const review = () => reviewCommandGuardResults(ctx);
  return { ctx, home, guard, summary, write, send, merge, events, review, currentGuard, check };
}

test('从真实派发到归并再到独立复核，乱序回执用调用编号配对，迟到后只补一次误拦', t => {
  const f = fixture(t);
  f.send('positive');
  assert.equal(f.merge(), 2);
  const initial = f.events();
  assert.deepEqual(initial.map(x => x.eventType), ['guard_pass', 'delivered', 'guard_block', 'delivered']);
  assert.equal(initial[0].detail.deliveryId, initial[1].id);
  assert.equal(initial[0].detail.passKind, 'once');
  assert.equal(f.review().inserted, 0);
  const planner = plan(call('other', 'node script.js'), call());
  f.write('positive', [planner, result('Created At: demo\nCompleted At: demo\n' + success), result('Command exited with code 1', 'other')]);
  assert.deepEqual(f.review(), { ok: true, skipped: false, checked: 1, inserted: 1 });
  assert.equal(f.review().inserted, 0);
  assert.equal(f.merge(), 0);
  const [fact] = f.events();
  assert.equal(fact.eventType, 'guard_false_block');
  assert.equal(fact.detail.passEventId, initial[0].id);
  assert.equal(fact.detail.blockEventId, initial[2].id);
  assert.deepEqual(narrowCommandGuard(f.guard, fact).excluded, [initial[0].detail.commandHash]);
  assert.doesNotMatch(JSON.stringify(f.events()), /print\(1\)|synthetic output|demo/);
  const correction = applyGuardCorrections(f.ctx);
  assert.equal(correction.ok, true);
  assert.equal(correction.adjustments.length, 1);
  assert.equal(flushMemoryHealthIndexes(f.ctx), true);
  assert.deepEqual(f.currentGuard().excluded, [initial[0].detail.commandHash]);
  assert.equal(f.check().decision, 'allow');
  const undo = rollbackMemoryRevision(correction.adjustments[0].revisionId, f.ctx);
  assert.equal(undo.ok, true);
  assert.equal(undo.indexPending, false);
  assert.deepEqual(f.currentGuard(), f.guard);
  assert.equal(f.check().decision, 'deny');
  assert.deepEqual(applyGuardCorrections(f.ctx).adjustments, []);
});

test('未知、非零、错误标记、错命令、错目录、错编号、回执缺口和时间倒挂都不算误拦', t => {
  const f = fixture(t);
  const candidates = [
    [plan(call()), result('done')], [plan(call()), result('Command exited with code 1\n' + success)],
    [plan(call()), { ...result(success), is_error: true }], [plan(call()), result(success, 'wrong')],
    [plan(call('mine', 'node file.js')), result(success)],
    [plan({ ...call(), args: { CommandLine: command, Cwd: 'elsewhere' } }), result(success)],
    [plan(call()), { type: 'TRANSCRIPT_GAP' }, result(success)],
    [plan(call()), { ...result(success), ts: time(3) }],
    [plan(call()), { ...result(success), ts: time(21) }],
    [plan(call('other'), call()), result(success, 'other'), result('Command exited with code 1')],
    [plan(call(), call()), result(success)],
    [plan({ ...call(), name: 'run_checks' }), result(success)]
  ];
  candidates.forEach((rows, i) => {
    f.send('neg-' + i);
    f.write('neg-' + i, rows);
  });
  assert.equal(f.merge(), candidates.length * 2);
  assert.deepEqual(f.review(), { ok: true, skipped: false, checked: candidates.length, inserted: 0 });
  assert.equal(f.events().some(e => e.eventType === 'guard_false_block'), false);
});

test('项目外无编号单调用可核实，多调用不能猜测；错项目与提炼会话排除', t => {
  const f = fixture(t, { global: true });
  f.send('alone', '');
  f.send('ambiguous', '');
  f.write('alone', [plan(call('')), result(success, '')]);
  f.write('ambiguous', [plan(call(''), call('', 'node script.mjs')), result(success, '')]);
  assert.equal(f.merge(), 4);
  assert.equal(f.review().inserted, 1);
  assert.equal(f.events()[0].conversationId, 'alone');
  const g = fixture(t);
  g.send('different');
  g.send('review');
  g.summary('different', 'other', g.home);
  g.summary('review', 'synthetic-evolve');
  writeFileSync(join(resolveTiangongHomeForData(g.ctx), 'config.json'), JSON.stringify({ evolve: { projectId: 'synthetic-evolve' } }));
  for (const cid of ['different', 'review']) g.write(cid, [plan(call()), result(success)]);
  assert.equal(g.merge(), 4);
  assert.deepEqual(g.review(), { ok: true, skipped: false, checked: 2, inserted: 0 });
});
