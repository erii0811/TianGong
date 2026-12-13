import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import {
  createInboxProposal, getMemoryRevision, getProjectMemoryById, listInboxProposals,
  openEvolutionDb, readMemoryIndex, rebuildAllMemoryIndexes
} from '../src/core/evolution-store.mjs';
import {
  applyMemoryPatch, materializeMemoryFile, reconcileMemoryFiles, rollbackMemoryRevision
} from '../src/core/memory-service.mjs';
import { getGuardOptions, previewTierChange, syncGuardPermits } from '../src/core/memory-tier-change.mjs';
import { hasGuardPermit, publishGuardPermit, revokeGuardPermit } from '../src/core/command-guard-permit.mjs';
import * as calibration from '../src/core/guard-calibration.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';

const all = calibration.calibratedGuardPatterns();
const read = ['node -e :unchecked_read'];
const other = all.filter(p => !read.includes(p));
const strict = ['python :heredoc'];
const warn = patterns => ({ mode: 'warn', patterns });
const deny = { mode: 'deny', patterns: strict };
const heredoc = "python - << 'END'\nprint(1)\nEND";
const escaped = 'node -e "console.log(\\"demo\\")"';

function fixture(t) {
  const home = mkdtempSync(join(process.env.TIANGONG_HOME, 'tier-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = name => mkdirSync(join(home, name), { recursive: true });
  const ctx = { dataDir: folder('data'), appDataDir: folder('ag') };
  const root = folder('project');
  const second = folder('other');
  let seq = 0;
  function create(workspaceRoot = '') {
    const upsert = {
      title: '合成经验 ' + ++seq, memoryType: 'lesson', guidance: '改用独立脚本',
      scope: workspaceRoot ? 'project_private' : 'global', workspaceHash: workspaceRoot ? workspaceHash(workspaceRoot) : ''
    };
    const row = materializeMemoryFile(0, { upsert, workspaceRoot, actor: 'panel' }, ctx);
    assert.ok(row?.ok && row.filePath, row?.message);
    return row.id;
  }
  const get = id => getProjectMemoryById(id, ctx);
  const options = (memoryId, patterns) => getGuardOptions({ ...ctx, memoryId, patterns });
  const propose = (memoryId, guard, toTier = guard ? 'T3' : 'T1') => {
    const m = get(memoryId);
    const draftPayload = { memoryId, fromTier: m.tier, toTier, reason: '核对使用条件', ...(guard ? { guard } : {}) };
    const res = createInboxProposal({
      workspaceHash: m.workspaceHash, title: '调整 ' + ++seq, targetKind: 'tier_change', draftPayload
    }, ctx);
    assert.ok(res.id);
    return res.id;
  };
  const preview = proposalId => previewTierChange({ ...ctx, proposalId });
  const approve = (proposalId, approvalHash = preview(proposalId).approvalHash) =>
    applyInboxProposalDecision({ ...ctx, proposalId, approvalHash, decision: 'approved' });
  const apply = (id, guard, tier) => {
    const res = approve(propose(id, guard, tier));
    assert.ok(res.ok, res.error);
    assert.equal(res.indexPending, false);
    assert.equal(res.permitPending, false);
    return res.revisionId;
  };
  const undo = id => rollbackMemoryRevision(id, ctx);
  const hook = (lastUserInput = '', command = heredoc, workspaceRoot = root) =>
    dispatchHookEvent('PreToolUse', {
      conversationId: 'session', rootConversationId: 'session', workspaceRoot, lastUserInput,
      toolCall: { name: 'run_command', args: { CommandLine: command } }
    }, ctx);
  return { ctx, home, root, second, create, get, options, propose, preview, approve, apply, undo, hook };
}

test('按各守卫的会话首拦独立重算，重叠的同一次只扣一次，严格与警告分开核验', () => {
  const group = calibration.guardGroupCalibration;
  assert.equal(typeof group, 'function');
  const one = group([warn(all)]);
  assert.equal(one.warnRisk, 58);
  assert.equal(one.total, 6009);
  assert.equal(one.warn, true);
  assert.deepEqual(group([warn(all), warn(all), deny]), one);
  const split = group([warn(read), warn(other), warn(other), deny]);
  assert.equal(split.warnRisk, 67);
  assert.equal(split.warn, false);
  assert.equal(split.denyRisk, 0);
  assert.equal(split.deny, true);
  assert.equal(group([{ mode: 'deny', patterns: all }]).deny, false);
  assert.equal(group([{ mode: 'warn', patterns: ['invalid'] }]), null);
});

test('同项目、全局与项目、项目与全局分别阻止组合超线，审批事务重算预览后的变化', t => {
  const f = fixture(t);
  const a = f.create(f.root);
  const b = f.create(f.root);
  const g = f.create();
  const h = f.create();
  const pending = f.propose(b, warn(other));
  const first = f.preview(pending);
  assert.equal(first.calibration.warn, true);
  f.apply(a, warn(read));
  assert.equal(f.approve(pending, first.approvalHash).ok, false);
  assert.equal(f.get(b).tier, 'T1');
  assert.equal(f.options(b, other).calibration.warnRisk, 67);
  assert.equal(f.options(b, other).calibration.warn, false);
  assert.equal(f.preview(pending).ok, false);
  assert.equal(f.preview(f.propose(g, warn(other))).ok, false);
  const rev = f.apply(g, warn(read));
  assert.equal(f.preview(f.propose(h, warn(other))).ok, false);
  assert.equal(f.options(h, other).calibration.warn, false);
  assert.ok(f.undo(rev).ok);
  f.apply(h, warn(read));
  const c = f.create(f.second);
  assert.equal(f.preview(f.propose(c, warn(other))).ok, false);
  assert.equal(listInboxProposals({ ...f.ctx, status: 'pending' }).some(p => p.id === pending), true);
});

test('不同项目互不叠加，替换先扣旧规则，恢复超线时保留原决定和撤销资格', t => {
  const f = fixture(t);
  const a = f.create(f.root);
  const b = f.create(f.second);
  const c = f.create(f.root);
  f.apply(a, warn(read));
  f.apply(b, warn(other));
  const replaced = f.apply(a, warn(other));
  f.apply(c, warn(other));
  const active = f.options(a).guard;
  assert.equal(f.undo(replaced).ok, false);
  assert.ok(hasGuardPermit(a, active, f.ctx));
  assert.equal(!!getMemoryRevision(replaced, f.ctx).rolledBackMs, false);
  const down = f.apply(c);
  assert.ok(f.undo(replaced).ok);
  assert.equal(hasGuardPermit(a, active, f.ctx), false);
  assert.equal(f.undo(down).ok, false);
  assert.equal(f.get(c).tier, 'T1');
  f.apply(a);
  assert.ok(f.undo(down).ok);
});

test('两个同时看似可通过的提案并发批准时只能生效一个', async t => {
  const f = fixture(t);
  const ids = [f.create(), f.create(f.root)];
  const proposals = ids.map((id, i) => f.preview(f.propose(id, warn(i ? read : other))));
  assert.ok(proposals.every(p => p.ok));
  const start = new Int32Array(new SharedArrayBuffer(4));
  let ready = 0;
  const runs = proposals.map(({ proposalId, approvalHash }) => new Promise((resolve, reject) => {
    const worker = new Worker([
      "const { workerData: d, parentPort } = require('node:worker_threads');",
      "import(d.url).then(m => {",
      "  parentPort.postMessage('ready'); Atomics.wait(d.start, 0, 0, 5000);",
      "  parentPort.postMessage(m.applyInboxProposalDecision(d.params));",
      "});"
    ].join('\n'), { eval: true, workerData: {
      url: new URL('../src/core/evolution-engine.mjs', import.meta.url).href, start,
      params: { ...f.ctx, proposalId, approvalHash, decision: 'approved' }
    } });
    worker.on('error', reject);
    worker.on('message', msg => {
      if (msg !== 'ready') return resolve(msg);
      if (++ready === 2) {
        Atomics.store(start, 0, 1);
        Atomics.notify(start, 0);
      }
    });
  }));
  const results = await Promise.all(runs);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(ids.filter(id => f.get(id).tier === 'T3').length, 1);
  assert.ok(syncGuardPermits(f.ctx));
});

test('旧库已有的超线组合不能被维护任务恢复，过期索引不能继续拦截', t => {
  const f = fixture(t);
  const a = f.create();
  const b = f.create();
  f.apply(a, warn(read));
  f.apply(b, warn(read));
  const old = f.options(b).guard;
  const replacement = { ...old, patterns: other, digest: calibration.guardCalibration(other).digest };
  const db = openEvolutionDb(f.ctx);
  try {
    db.prepare('UPDATE schema_meta SET value=? WHERE key=?').run(JSON.stringify(replacement), 'command_guard:' + b);
  } finally { db.close(); }
  assert.ok(publishGuardPermit(b, replacement, f.ctx));
  rebuildAllMemoryIndexes(f.ctx);
  assert.equal(f.hook('', escaped).decision, 'allow');
  assert.equal(syncGuardPermits(f.ctx), false);
  const first = f.options(a).guard;
  assert.equal(hasGuardPermit(a, first, f.ctx) && hasGuardPermit(b, replacement, f.ctx), false);
  assert.equal(syncGuardPermits(f.ctx), false);
  f.apply(a);
  assert.ok(hasGuardPermit(b, replacement, f.ctx));
  assert.equal(f.hook('', escaped).decision, 'deny');
});

function enabled(t) {
  const f = fixture(t);
  const id = f.create(f.root);
  const rev = f.apply(id, deny);
  const guard = f.options(id).guard;
  const file = f.get(id).filePath;
  const original = readFileSync(file);
  assert.equal(f.hook().decision, 'deny');
  return { ...f, id, rev, guard, file, original };
}

for (const action of ['批准降档', '撤销升档']) {
  test('原件手删后允许' + action + '，保留缺失记录，找回原件前不许恢复守卫', t => {
    const f = enabled(t);
    unlinkSync(f.file);
    assert.equal(reconcileMemoryFiles(f.ctx).removed, 0);
    const withdrawn = action === '批准降档' ? f.approve(f.propose(f.id)) : f.undo(f.rev);
    assert.ok(withdrawn.ok, withdrawn.error || withdrawn.message);
    assert.equal(getMemoryRevision(withdrawn.revisionId, f.ctx).evidence.sourceMissing, true);
    assert.equal(f.get(f.id).tier, 'T1');
    assert.equal(existsSync(f.file), false);
    assert.equal(hasGuardPermit(f.id, f.guard, f.ctx), false);
    assert.equal(f.hook().decision, 'allow');
    assert.equal(readMemoryIndex(workspaceHash(f.root), f.ctx).entries.find(e => e.id === f.id)?.guard, undefined);
    assert.equal(f.undo(withdrawn.revisionId).ok, false);
    assert.equal(f.approve(f.propose(f.id, deny)).ok, false);
    assert.equal(applyMemoryPatch(f.id, { pinned: true }, { actor: 'panel' }, f.ctx).ok, false);
    assert.equal(existsSync(f.file), false);
    writeFileSync(f.file, f.original);
    assert.ok(f.undo(withdrawn.revisionId).ok);
    assert.equal(f.hook().decision, 'deny');
  });
}

test('置顶与重复标记不会复写手删的硬档原件，明确撤下后仍按正常手删流程核对', t => {
  const f = enabled(t);
  unlinkSync(f.file);
  for (const patch of [{ pinned: true }, { duplicateOf: f.create(f.root) }]) {
    assert.equal(applyMemoryPatch(f.id, patch, { actor: 'panel' }, f.ctx).ok, false);
    assert.equal(existsSync(f.file), false);
  }
  assert.ok(f.undo(f.rev).ok);
  assert.equal(reconcileMemoryFiles(f.ctx).removed, 1);
  assert.equal(f.get(f.id), null);
  assert.equal(existsSync(f.file), false);
});

test('原件链接、拒绝读取、内容变化不能当作删除，改名后先对账仍可撤销', t => {
  const f = enabled(t);
  const extra = join(f.home, 'alias');
  linkSync(f.file, extra);
  assert.equal(f.undo(f.rev).ok, false);
  assert.deepEqual(readFileSync(extra), f.original);
  unlinkSync(extra);
  const spy = spyFsPaths([f.file], { throwFor: name => name === 'readFileSync' ? Object.assign(new Error(), { code: 'EACCES' }) : null });
  try { assert.equal(f.undo(f.rev).ok, false); } finally { spy.restore(); }
  writeFileSync(f.file, '临时改动');
  assert.equal(f.undo(f.rev).ok, false);
  assert.ok(hasGuardPermit(f.id, f.guard, f.ctx));
  writeFileSync(f.file, f.original);
  const renamed = join(dirname(f.file), 'renamed.md');
  renameSync(f.file, renamed);
  assert.equal(reconcileMemoryFiles(f.ctx).relinked, 1);
  assert.ok(f.undo(f.rev).ok);
  assert.deepEqual(readFileSync(renamed), f.original);
  assert.equal(existsSync(f.file), false);
});

test('旧许可丢失时维护任务核对原件，不能在文件缺失或被替换后自动恢复拦截', t => {
  const f = enabled(t);
  assert.ok(revokeGuardPermit(f.id, f.ctx));
  unlinkSync(f.file);
  assert.equal(syncGuardPermits(f.ctx), false);
  assert.equal(existsSync(f.file), false);
  assert.equal(f.hook().decision, 'allow');
  writeFileSync(f.file, '不再是原件');
  assert.equal(syncGuardPermits(f.ctx), false);
  assert.equal(f.hook().decision, 'allow');
  writeFileSync(f.file, f.original);
  assert.ok(syncGuardPermits(f.ctx));
  assert.equal(f.hook().decision, 'deny');
});

test('置顶正常硬档只改元数据，不重写原件，不妨碍撤下守卫', t => {
  const f = enabled(t);
  assert.ok(applyMemoryPatch(f.id, { pinned: true }, { actor: 'panel' }, f.ctx).ok);
  assert.deepEqual(readFileSync(f.file), f.original);
  assert.ok(f.undo(f.rev).ok);
  assert.equal(f.get(f.id).pinned, true);
  assert.equal(f.hook().decision, 'allow');
});

test('撤销和恢复同一严格配置后，旧会话的未使用放行票失效', t => {
  const f = enabled(t);
  const ticket = r => r.reason.match(/#allow-guard-[a-f0-9]{16}/)[0];
  const first = ticket(f.hook());
  const down = f.undo(f.rev);
  assert.ok(down.ok && f.undo(down.revisionId).ok);
  const blocked = f.hook(first);
  assert.equal(blocked.decision, 'deny');
  assert.notEqual(ticket(blocked), first);
  assert.equal(f.hook(ticket(blocked)).decision, 'allow');
});

test('连续撤销时恢复原守卫的历史关系，不能复用替换前的票', t => {
  const f = enabled(t);
  const ticket = f.hook().reason.match(/#allow-guard-[a-f0-9]{16}/)[0];
  const changed = f.apply(f.id, warn(read));
  assert.equal(f.hook().decision, 'allow');
  assert.ok(f.undo(changed).ok);
  assert.equal(f.hook(ticket).decision, 'deny');
  assert.ok(f.undo(f.rev).ok);
  assert.equal(f.hook().decision, 'allow');
});

test('多条守卫同时命中时记账争锁有总限，释放后正常记账', t => {
  const f = enabled(t);
  f.apply(f.create(), deny);
  const path = getPendingSignalsPath(f.ctx.dataDir);
  const lock = path + '.lock';
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), nonce: 'synthetic' }));
  const start = performance.now();
  assert.equal(f.hook().decision, 'deny');
  const elapsed = performance.now() - start;
  unlinkSync(lock);
  assert.ok(elapsed < 500, '记账竞争耗时 ' + Math.round(elapsed) + ' ms');
  const prev = readFileSync(path, 'utf8');
  assert.equal(f.hook().decision, 'deny');
  const added = readFileSync(path, 'utf8').slice(prev.length).trim().split('\n');
  assert.equal(added.filter(line => JSON.parse(line).target === 'guard').length, 2);
});
