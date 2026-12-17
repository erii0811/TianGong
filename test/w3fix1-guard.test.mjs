import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { guardPermitBatch } from '../src/core/command-guard-permit.mjs';
import { guardCommandHash } from '../src/core/command-guard.mjs';
import { reviewCommandGuardResults } from '../src/core/command-guard-review.mjs';
import { applyGuardCorrections, previewTierChange, syncGuardPermits } from '../src/core/memory-tier-change.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import {
  consumeMemoryFeedbackSignals, createInboxProposal, getMemoryRevision, listMemoryEvents, mergePendingSignalsFile,
  openEvolutionDb, readMemoryIndex, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { flushMemoryHealthIndexes, rollbackMemoryRevision } from '../src/core/memory-service.mjs';

const time = n => Date.parse('2026-12-08T03:00:00Z') + n * 1000;
const line = "python - <<'EOF'\nprint(2)\nEOF";
const tool = (id, command, cwd) => ({ id, name: 'run_command', args: { CommandLine: command, Cwd: cwd } });
const strict = { mode: 'deny', patterns: ['python :heredoc'] };

function fixture(t, guard = strict) {
  const root = mkdtempSync(join(process.env.TIANGONG_HOME, 'permit-'));
  const dir = name => mkdirSync(join(root, name), { recursive: true });
  const ctx = { dataDir: dir('data'), appDataDir: dir('ag'), now: time(0) };
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT,project_id TEXT)');
  const { id } = upsertProjectMemory({
    title: '脚本参数', scope: 'global', memoryType: 'lesson', hosts: ['antigravity'], guidance: '改用独立脚本'
  }, ctx);
  const pending = getPendingSignalsPath(ctx.dataDir);
  const file = join(ctx.dataDir, 'command-guards', id + '.json');
  const active = () => readMemoryIndex('_global', ctx).entries.find(m => m.id === id)?.guard;
  const batch = () => guardPermitBatch(id, active(), ctx);
  function approve(up) {
    const draftPayload = { memoryId: id, reason: '核实执行方式', ...(up ? { toTier: 'T3', guard } : { toTier: 'T1' }) };
    const { id: proposalId } = createInboxProposal({ targetKind: 'tier_change', title: '调整档位', draftPayload }, ctx);
    const { approvalHash } = previewTierChange({ ...ctx, proposalId });
    const res = applyInboxProposalDecision({ ...ctx, proposalId, approvalHash, decision: 'approved' });
    assert.ok(res.ok && !res.indexPending && !res.permitPending, res.error);
    return res.revisionId;
  }
  const approval = approve(true);
  function invoke(cid, n, input = '', command = line, cwd = 'demo', callId = 'block') {
    return dispatchHookEvent('PreToolUse', { conversationId: cid, rootConversationId: cid, lastUserInput: input,
      toolCall: tool(callId, command, cwd) }, { ...ctx, now: time(n) });
  }
  function block(cid, n, command = line) {
    const response = invoke(cid, n, '', command);
    assert.equal(response.decision, 'deny');
    const ticket = response.reason.match(/#allow-guard-[a-f0-9]{16}/)?.[0];
    assert.ok(ticket);
    return ticket;
  }
  function send(cid, command = line, n = 1) {
    const ticket = block(cid, n, command);
    assert.equal(invoke(cid, n + 2, guard.mode === 'warn' ? '' : ticket, command, 'demo', 'pass').decision, 'allow');
    db.prepare("INSERT INTO conversation_summaries VALUES (?,'','')").run(cid);
    const logs = join(ctx.appDataDir, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const rows = [
      { type: 'PLANNER_RESPONSE', ts: time(n + 1), tool_calls: [tool('pass', command, 'demo')] },
      { type: 'GENERIC', ts: time(n + 3), tool_call_id: 'pass', content: 'Command exited with code 0\n完成' }
    ];
    writeFileSync(join(logs, 'transcript.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  const undo = revisionId => {
    const res = rollbackMemoryRevision(revisionId, ctx);
    assert.ok(res.ok, res.message);
    return res.revisionId;
  };
  function review() {
    const { inserted } = mergePendingSignalsFile(ctx);
    assert.equal(consumeMemoryFeedbackSignals(ctx).deliveryEvents, inserted);
    const proof = reviewCommandGuardResults(ctx);
    assert.ok(proof.ok && !proof.skipped);
    return proof.inserted;
  }
  function correct() {
    const correction = applyGuardCorrections(ctx);
    assert.ok(correction.ok && !correction.permitPending, correction.error);
    assert.ok(flushMemoryHealthIndexes(ctx));
    return correction.adjustments.map(item => item.revisionId);
  }
  return { ctx, id, pending, file, active, batch, approve, approval, invoke, block, send, undo, review, correct };
}

for (const mode of ['撤销后恢复', '降档后重批', '遗失后重签']) {
  test(mode + '时，旧放行票及迟到的成功回执不放宽严格守卫', t => {
    const f = fixture(t);
    const original = f.batch(), originalId = f.active().guardId;
    f.send('probe');
    const ticket = f.block('unspent', 5);
    f.ctx.now = time(6);
    if (mode === '撤销后恢复') {
      const down = f.undo(f.approval);
      assert.equal(f.invoke('probe', 6).decision, 'allow');
      f.ctx.now = time(7);
      f.undo(down);
    } else if (mode === '降档后重批') {
      f.approve(false);
      f.approve(true);
    } else {
      // 核实成功后、真正收窄前丢失许可，写事务里仍须重新核实。
      assert.equal(f.review(), 1);
      unlinkSync(f.file);
      assert.ok(syncGuardPermits(f.ctx));
    }
    assert.ok(f.batch() && f.batch() !== original);
    assert.equal(f.active().guardId === originalId, mode !== '降档后重批');
    assert.equal(f.invoke('unspent', 8, ticket).decision, 'deny');
    f.ctx.now = time(10);
    assert.equal(f.review(), mode === '遗失后重签' ? 0 : 1);
    assert.deepEqual(f.correct(), []);
    assert.equal(f.invoke('new', 11).decision, 'deny');
    assert.deepEqual(f.active().excluded, []);
    f.send('current', line, 12);
    f.ctx.now = time(20);
    assert.equal(f.review(), 1);
    assert.equal(f.correct().length, 1);
    assert.equal(f.invoke('after', 21).decision, 'allow');
  });
}

test('拦截和放行分属两次签发时，丢失新拦截日志不能借用同会话的旧记录', t => {
  const f = fixture(t);
  f.block('mix', 1);
  unlinkSync(f.file);
  assert.ok(syncGuardPermits(f.ctx));
  f.send('mix', line, 2);
  const rows = readFileSync(f.pending, 'utf8').trim().split('\n');
  assert.equal(rows.length, 3);
  writeFileSync(f.pending, [rows[0], rows[2], ''].join('\n'));
  f.ctx.now = time(10);
  assert.equal(f.review(), 0);
  assert.deepEqual(f.correct(), []);
  assert.equal(f.invoke('new', 11).decision, 'deny');
});

test('旧库缺批次的误拦不收窄，未归并的旧送达仍保留审计', t => {
  const f = fixture(t);
  f.send('old');
  f.ctx.now = time(10);
  assert.equal(f.review(), 1);
  const db = openEvolutionDb(f.ctx);
  try {
    db.exec("UPDATE memory_events SET detail_json=json_remove(detail_json,'$.permitHash') WHERE channel='guard'");
  } finally { db.close(); }
  f.send('legacy', line, 12);
  const rows = readFileSync(f.pending, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  for (const row of rows) delete row.payload.permitHash;
  writeFileSync(f.pending, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  f.ctx.now = time(20);
  assert.equal(f.review(), 0);
  assert.equal(listMemoryEvents(f.id, f.ctx).filter(e => e.eventType === 'guard_pass').length, 2);
  assert.deepEqual(f.correct(), []);
  assert.equal(f.invoke('new', 21).decision, 'deny');
});

test('多条误拦回执按摘要逆序到达时，旧版收窄修订仍可逐次撤销', t => {
  const f = fixture(t);
  const commands = [line, line.replace('2', '4')].sort((a, b) =>
    guardCommandHash(a, 'demo', '') < guardCommandHash(b, 'demo', '') ? 1 : -1);
  f.send('one', commands[0]);
  f.send('two', commands[1]);
  f.ctx.now = time(10);
  assert.equal(f.review(), 2);
  const [change] = f.correct();
  assert.equal(f.active().excluded.length, 2);
  f.undo(change);
  assert.deepEqual(f.active().excluded, []);
  f.undo(f.approval);
  assert.equal(f.invoke('revoked', 11).decision, 'allow');
});

for (const mode of ['deny', 'warn']) {
  test(mode + ' 同批多个有效回执只收窄相同命令与目录，撤销不重放且原审批仍可撤销', t => {
    const f = fixture(t, { ...strict, mode });
    const raw = JSON.parse(readFileSync(f.file, 'utf8'));
    f.send('first');
    f.send('second', line.replace('2', '4'));
    const pending = readFileSync(f.pending, 'utf8');
    const hashes = pending.trim().split('\n').map(row => JSON.parse(row).payload.permitHash);
    assert.match(hashes[0], /^[a-f0-9]{64}$/);
    assert.equal(new Set(hashes).size, 1);
    f.ctx.now = time(10);
    assert.equal(f.review(), 2);
    const events = listMemoryEvents(f.id, f.ctx).filter(e => e.eventType !== 'updated');
    assert.equal(events.length, 10);
    assert.ok(events.every(e => e.detail.permitHash === hashes[0]));
    for (const value of [raw.approval, raw.batch, 'print(2)', 'demo']) {
      assert.equal((pending + JSON.stringify(events)).includes(value), false);
    }
    const changes = f.correct();
    assert.equal(changes.length, 1);
    assert.equal(getMemoryRevision(changes[0], f.ctx).evidence.eventIds.length, 2);
    assert.equal(f.active().excluded.length, 2);
    assert.equal(f.invoke('same', 11).decision, 'allow');
    assert.equal(f.invoke('other', 11, '', line, 'elsewhere').decision, 'deny');
    assert.equal(f.invoke('changed', 11, '', line.replace('2', '3')).decision, 'deny');
    f.ctx.now = time(12);
    f.undo(changes[0]);
    assert.deepEqual(f.correct(), []);
    assert.equal(f.invoke('restored', 13).decision, 'deny');
    f.undo(f.approval);
    assert.equal(f.invoke('revoked', 14).decision, 'allow');
  });
}
