import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, linkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTiangongStore } from '../src/dsh/config/store.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { createMemoryReview } from '../src/dsh/memory/review.mjs';
import { appendProposal } from '../src/dsh/memory/proposals.mjs';
import { MEMORY_ERROR_CODES as ERR } from '../src/dsh/memory/types.mjs';

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-review-'));
  const dshHome = join(root, 'home');
  const workspaceRoot = join(root, 'workspace');
  const other = join(root, 'other');
  for (const dir of [dshHome, workspaceRoot, other]) mkdirSync(dir);
  const store = await openTiangongStore(null, { dshHome, memoryOnly: true });
  let active = workspaceRoot;
  const defaultWorkspaceRoot = () => active;
  const memoryService = createMemoryService({ store, dshHome, defaultWorkspaceRoot });
  const services = [];
  const open = () => {
    const review = createMemoryReview({ store, dshHome, memoryService, defaultWorkspaceRoot });
    services.push(review);
    return review;
  };
  const review = open();
  t.after(async () => {
    for (const service of services) await service.dispose();
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const draft = {
    workspaceRoot, kind: 'experience', scope: 'project', title: 'Offline validation',
    body: 'Use the local test fixture.', reason: 'Avoid network', source: 'Unit tests',
  };
  const decide = (id, action, confirmed = true) => review.decide({ workspaceRoot, id, action, confirmed });
  const correction = item => ({
    workspaceRoot, kind: 'correction', scope: item.scope, key: item.key,
    expectedHash: item.contentHash, body: 'A corrected lesson.',
  });
  const reviews = join(dshHome, 'tiangong', 'reviews');
  const ledger = () => join(reviews, readdirSync(reviews).find(name => name.endsWith('.json')));
  return { workspaceRoot, store, memoryService, review, open, draft, decide, correction, reviews, ledger, other,
    activate(value) { active = value; } };
}

test('只读检查不建目录，提案重启后仍待审，明确批准才创建，撤销删除并清理元数据', async t => {
  const { review, open, store, memoryService, draft, decide, workspaceRoot, reviews } = await setup(t);
  const first = await review.overview();
  assert.equal(first.stats.total, 0);
  assert.ok(first.workspaceRoot);
  assert.equal(existsSync(reviews), false);
  const { proposal } = await review.propose(draft);
  assert.equal((await open().overview()).proposals[0].status, 'pending');
  assert.equal(existsSync(join(workspaceRoot, '.tiangong-dsh')), false);
  await assert.rejects(decide(proposal.id, 'approve', false), { code: ERR.VALIDATION });
  await assert.rejects(review.propose(draft), { code: ERR.DUPLICATE });
  assert.equal((await memoryService.list()).items.length, 0);
  const approved = await decide(proposal.id, 'approve');
  const { item } = await memoryService.get({ key: approved.proposal.key });
  assert.equal(item.body, draft.body);
  assert.equal(item.why, draft.reason);
  assert.equal(item.description, draft.source);
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  assert.equal((await decide(proposal.id, 'undo')).proposal.status, 'undone');
  assert.equal((await memoryService.list()).items.length, 0);
  assert.equal(store.listMemoryMeta().size, 0);
  assert.equal((await open().overview()).proposals[0].status, 'undone');
  assert.equal(existsSync(join(workspaceRoot, '.tiangong')), false);
});

test('全局纠错保留元数据和旧文，批准与撤销均阻止版本冲突', async t => {
  const { memoryService, review, decide, correction } = await setup(t);
  const { item } = await memoryService.save({
    memoryType: 'reference', title: 'Test guide', scope: 'global', body: 'Original', pinned: true,
    triggers: { keywords: ['guide'] },
  });
  const draft = correction(item);
  await assert.rejects(review.propose({ ...draft, expectedHash: '' }), { code: ERR.VALIDATION });
  const { proposal } = await review.propose(draft);
  assert.equal(proposal.previousBody, 'Original');
  assert.equal((await memoryService.get({ key: item.key })).item.body, 'Original');
  await decide(proposal.id, 'approve');
  const updated = (await memoryService.get({ key: item.key })).item;
  assert.equal(updated.body, draft.body);
  assert.equal(updated.pinned, true);
  assert.deepEqual(updated.triggers.keywords, ['guide']);
  await decide(proposal.id, 'undo');
  const restored = (await memoryService.get({ key: item.key })).item;
  assert.equal(restored.body, 'Original');
  const pending = (await review.propose(correction(restored))).proposal;
  await memoryService.update({ key: item.key, patch: { body: 'User edited outside review' } });
  await assert.rejects(decide(pending.id, 'approve'), { code: ERR.CONFLICT });
  assert.equal((await decide(pending.id, 'reject')).proposal.status, 'rejected');
  await assert.rejects(decide(pending.id, 'approve'), { code: ERR.CONFLICT });
  const newer = (await memoryService.get({ key: item.key })).item;
  const final = (await review.propose(correction(newer))).proposal;
  await decide(final.id, 'approve');
  await memoryService.update({ key: item.key, patch: { body: 'Later edit' } });
  await assert.rejects(decide(final.id, 'undo'), { code: ERR.CONFLICT });
  assert.equal((await memoryService.get({ key: item.key })).item.body, 'Later edit');
});

test('并发裁决只生效一次，后续元数据或正文修改阻止撤销新增', async t => {
  const { memoryService, review, draft, decide } = await setup(t);
  const { proposal } = await review.propose(draft);
  const results = await Promise.allSettled([decide(proposal.id, 'approve'), decide(proposal.id, 'approve')]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
  const { key } = results[0].value.proposal;
  await memoryService.pin({ key });
  await assert.rejects(decide(proposal.id, 'undo'), { code: ERR.CONFLICT });
  await memoryService.pin({ key, pinned: false });
  await memoryService.update({ key, patch: { body: 'changed by user' } });
  await assert.rejects(decide(proposal.id, 'undo'), { code: ERR.CONFLICT });
  assert.equal((await memoryService.list()).items.length, 1);
});

test('严格绑定工作区，无工作区仅展示全局，禁用、外部记忆、已关闭实例不可写', async t => {
  const { workspaceRoot, review, memoryService, store, draft, activate, other, decide } = await setup(t);
  await memoryService.save({ ...draft, scope: 'global', memoryType: 'lesson' });
  await assert.rejects(review.propose({ ...draft, workspaceRoot: '' }), { code: ERR.CONFLICT });
  await assert.rejects(review.propose({ ...draft, kind: 'correction', key: 'legacy-global:x.md' }));
  const { proposal } = await review.propose(draft);
  activate(other);
  assert.equal((await review.overview()).proposals.length, 0);
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  activate('');
  const global = await review.overview();
  assert.equal(global.readOnly, true);
  assert.equal(global.workspaceRoot, '');
  assert.equal(global.stats.total, 1);
  activate(workspaceRoot);
  await store.updateSettings({ memory: { enabled: false } });
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.READ_ONLY });
  await review.dispose();
  await assert.rejects(review.overview(), { code: ERR.CANCELLED });
});

test('拒绝超额、明文和混淆凭据，损坏及硬链接记录原样保留', async t => {
  const { draft, review, ledger, other } = await setup(t);
  const secret = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
  for (const name of ['body', 'title', 'source', 'reason']) {
    await assert.rejects(review.propose({ ...draft, [name]: secret.replace('proj', 'pro\u202Ej') }),
      err => err.code === ERR.SECRET_DETECTED && !err.message.includes('9a8b7'));
  }
  await assert.rejects(review.propose({ ...draft, body: 'x'.repeat(4001) }), { code: ERR.VALIDATION });
  await review.propose(draft);
  const path = ledger();
  const original = readFileSync(path);
  const link = join(other, 'copy.json');
  linkSync(path, link);
  await assert.rejects(review.propose({ ...draft, title: 'Other' }), { code: ERR.PATH_VIOLATION });
  assert.deepEqual(readFileSync(link), original);
  rmSync(link);
  writeFileSync(path, '{invalid');
  await assert.rejects(review.propose({ ...draft, title: 'Other' }), { code: ERR.CONFLICT });
  assert.equal(readFileSync(path, 'utf8'), '{invalid');
});

test('健康复核仅陈列证据，不混淆禁用、重复、复核期与实际命中', async t => {
  const { review, memoryService, draft, workspaceRoot } = await setup(t);
  const { item } = await memoryService.save({ ...draft, scope: 'project', memoryType: 'project' });
  const { item: global } = await memoryService.save({ ...draft, scope: 'global', memoryType: 'lesson' });
  await memoryService.recordHits([global.key], { workspaceRoot });
  const body = readFileSync(item.filePath, 'utf8').replace(/^updated: .*$/m, 'updated: 2020-01-01');
  writeFileSync(item.filePath, body);
  const result = await review.overview();
  assert.deepEqual(result.stats, { total: 2, active: 2, disabled: 0, stale: 1, duplicate: 2, unused: 1, pending: 0 });
  assert.equal(result.attribution.find(r => r.key === global.key).hitCount, 1);
  assert.equal(readFileSync(item.filePath, 'utf8'), body);
  await memoryService.setDisabled({ key: global.key, disabled: true });
  const next = await review.overview();
  assert.equal(next.stats.duplicate, 0);
  assert.equal(next.stats.disabled, 1);
});

test('审批绑定已展示版本，外部修改提案后旧确认失效', async t => {
  const { review, draft, decide, ledger, memoryService } = await setup(t);
  const { proposal } = await review.propose(draft);
  const file = ledger();
  const record = JSON.parse(readFileSync(file, 'utf8'));
  record.rows[0].body = 'Text changed after the confirmation dialog opened';
  writeFileSync(file, JSON.stringify(record));
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.NOT_FOUND });
  assert.equal((await memoryService.list()).items.length, 0);
  assert.notEqual((await review.overview()).proposals[0].id, proposal.id);
});

test('写入中断必须显式标识，重启不自动重放或报告成功', async t => {
  const { draft, memoryService, review, decide, open, reviews } = await setup(t);
  const { proposal } = await review.propose(draft);
  const save = memoryService.save;
  memoryService.save = async args => {
    await save(args);
    throw Object.assign(new Error('simulated storage outage'), { code: 'ENOSPC' });
  };
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  const reopened = open();
  const result = await reopened.overview();
  assert.equal(result.proposals[0].interrupted, true);
  assert.notEqual(result.proposals[0].status, 'approved');
  assert.equal(result.stats.total, 1);
  await assert.rejects(decide(proposal.id, 'approve'), { code: ERR.CONFLICT });
  assert.equal(readdirSync(reviews).length, 1);
});

test('提案达到限额时保留待裁决和待撤销数据', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: i, status: i % 2 ? 'pending' : 'approved' }));
  assert.throws(() => appendProposal(rows, {}), { code: ERR.CONFLICT });
  assert.equal(rows.length, 100);
  rows[8].status = 'rejected';
  appendProposal(rows, { id: 200 });
  assert.equal(rows.length, 100);
  assert.equal(rows[0].id, 200);
  assert.ok(!rows.some(row => row.id === 8));
});

test('同名同内容的文件被外部重建，旧批准记录也不能删除新文件', async t => {
  const { draft, review, decide, memoryService } = await setup(t);
  const { proposal } = await review.propose(draft);
  const approved = await decide(proposal.id, 'approve');
  const { item } = await memoryService.get({ key: approved.proposal.key });
  const original = readFileSync(item.filePath);
  const replacement = item.filePath + '.replacement';
  writeFileSync(replacement, original);
  renameSync(replacement, item.filePath);
  await assert.rejects(decide(proposal.id, 'undo'), { code: ERR.CONFLICT });
  assert.deepEqual(readFileSync(item.filePath), original);
});

test('裁决在排队期间取消且不会保存，撤销重新检查队列内元数据', async t => {
  const { review, draft, memoryService, decide, workspaceRoot } = await setup(t);
  const { proposal } = await review.propose(draft);
  const controller = new AbortController();
  const waiting = review.decide({ id: proposal.id, action: 'approve', confirmed: true, workspaceRoot }, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { code: ERR.CANCELLED });
  assert.equal((await review.overview()).stats.pending, 1);
  await decide(proposal.id, 'approve');
  const get = memoryService.get.bind(memoryService);
  memoryService.get = async input => {
    const result = await get(input);
    await memoryService.update({ key: input.key, workspaceRoot, patch: { pinned: true } });
    return result;
  };
  await assert.rejects(decide(proposal.id, 'undo'), { code: ERR.CONFLICT });
  assert.equal((await memoryService.list({ workspaceRoot })).items[0].pinned, true);
});
