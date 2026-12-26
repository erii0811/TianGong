import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { workspaceLedger } from '../src/dsh/engineering/ledger.mjs';
import {
  assertPlanWritable, budget, dispatchIntent, freeze, initial, recover, replay, reserveIntent, seal,
} from '../src/dsh/engineering/orchestration.mjs';

const facts = { native: 'board', route: 'route', jobs: [], unknownJobs: false };
const conflict = { code: 'tiangong/conflict' };

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tg-state-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  mkdirSync(root);
  return { root, ledger: workspaceLedger(dir, root) };
}

test('B10 封存落盘前中断，重读仍为排空中，同一冻结号可以完成封存', t => {
  const { root, ledger } = fixture(t);
  const data = ledger.update(data => {
    data.coordination = initial();
    freeze(data.coordination, root, 'lead', 'finish');
  }, { create: true });
  const id = data.coordination.freezeId;
  assert.throws(() => ledger.update(data => {
    seal(data, root, id, facts);
    throw new Error('abort');
  }), /abort/);
  const prior = ledger.read().coordination;
  assert.equal(prior.phase, 'draining');
  assert.equal(prior.report, undefined);
  assert.throws(() => assertPlanWritable(prior), conflict);
  ledger.update(data => seal(data, root, id, facts));
  assert.equal(ledger.read().coordination.phase, 'closed');
});

test('B05 旧记录裁剪后保留请求防重、尚未结算的额度与未决项', () => {
  const s = initial();
  const request = id => dispatchIntent({ action: 'dispatch', requestId: 'key-' + id, epoch: id });
  for (let i = 0; i < 60; ++i) {
    const item = { id: 'task', child: String(i), reserve: 10, committed: 10, end: i === 1 ? 'uncertain' : 'returned' };
    reserveIntent(s, request(i), [item]);
    s.spent += item.reserve;
  }
  assert.equal(replay(s, request(59)), true);
  assert.throws(() => replay(s, request(0)), conflict);
  assert.ok(s.retired.includes('0'));
  assert.ok(s.records.some(r => r.child === '1'));
  assert.equal(budget(s).committed, s.spent);
});

test('B07/B10 100 个固定种子各 50 次动作，冻结回调不能复活，未决不封存，恢复才换代', t => {
  const { root } = fixture(t);
  for (let seed = 1; seed <= 100; seed++) {
    let random = seed;
    const data = { tasks: [], runs: [], accepted: {}, revision: 1, coordination: initial() };
    const s = data.coordination;
    let expected = 1;
    const delayed = [];
    for (let step = 0; step < 50; ++step) {
      random = (Math.imul(1664525, random) + 1013904223) >>> 0;
      const label = seed + '/' + step;
      if (['closed', 'paused'].includes(s.phase)) {
        const action = s.phase === 'closed' ? 'reopen' : 'restore';
        if (random & 4) {
          assert.throws(() => recover(s, data, root, action, { ...facts, route: 'other' }), conflict, label);
        } else {
          recover(s, data, root, action, facts);
          expected++;
        }
      } else if (['draining', 'pausing'].includes(s.phase)) {
        if (random & 8) delayed.push(s.freezeId);
        if ((random & 16) && s.phase === 'pausing') freeze(s, root, 'lead', 'finish');
        const pending = !!(random & 32);
        s.records = pending ? [{ id: 'one', child: label, end: 'uncertain', reserve: 1 }] : [];
        const closing = s.phase === 'draining';
        seal(data, root, s.freezeId, facts);
        assert.equal(s.phase, closing ? pending ? 'pending' : 'closed' : pending ? 'reconciling' : 'paused', label);
        if (pending && closing) assert.deepEqual(s.report.unknown, [label], label);
      } else {
        freeze(s, root, 'lead', s.phase === 'pending' || (random & 64) ? 'finish' : 'freeze');
      }
      for (const id of delayed) assert.equal(seal(data, root, id, facts), false, label);
      if (s.phase !== 'ready' && s.phase !== 'running') assert.throws(() => assertPlanWritable(s), conflict, label);
      assert.equal(s.generation, expected, label);
    }
  }
});
