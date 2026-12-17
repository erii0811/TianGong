import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { updateMemory, forgetMemory } from '../src/core/memory-service.mjs';
import { getRepoMemorySyncStatePath, syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  upsertProjectMemory, getProjectMemoryById, listInboxProposals, createInboxProposal, listMemoryRevisions
} from '../src/core/evolution-store.mjs';

function legacy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-legacy-confirm-'));
  const ctx = { dataDir: join(dir, 'data'), workspaceRoot: join(dir, 'project'),
    pluginRoot: join(dir, 'plugin'), appDataDir: join(dir, 'app'), portFile: join(dir, 'none') };
  mkdirSync(ctx.workspaceRoot);
  const hash = workspaceHash(ctx.workspaceRoot);
  const file = join(ctx.workspaceRoot, '.tiangong', 'memory.json');
  const entry = { title: '输出目录', guidance: '初始内容', category: 'lesson' };
  const set = patch => writeFileSync(file, JSON.stringify({ version: 1, entries: [{ ...entry, ...patch }] }));
  mkdirSync(dirname(file));
  set({});
  const { id } = upsertProjectMemory({ ...entry, scope: 'project_shared', workspaceHash: hash }, ctx);
  const state = getRepoMemorySyncStatePath(hash, ctx.dataDir);
  mkdirSync(dirname(state), { recursive: true });
  const { size, mtimeMs } = statSync(file);
  writeFileSync(state, JSON.stringify({ mtimeMs, size, hash: '1'.repeat(64) }));
  const supervisor = createServerSupervisor(ctx);
  const bridge = createCdpBridge({ ...ctx, supervisor });
  t.after(async () => { await bridge.stop(); await supervisor.stopAll(); rmSync(dir, { recursive: true, force: true }); });
  const rpc = (name, params) => bridge.dispatchRpc('evolution.' + name, { workspaceRoot: ctx.workspaceRoot, ...params });
  const sync = () => syncRepoSharedMemories(ctx.workspaceRoot, ctx);
  const row = () => getProjectMemoryById(id, ctx);
  const bytes = () => existsSync(file) ? readFileSync(file) : null;
  return { ctx, hash, id, bytes, row, rpc, sync, set };
}

for (const action of ['update', 'forget']) {
  test('升级后旧待审项没有原版本，同步手改后拒绝覆盖 ' + action, async t => {
    const f = legacy(t);
    const reason = '旧建议';
    const { id: proposalId } = createInboxProposal({ workspaceHash: f.hash, targetKind: 'memory_update',
      title: reason, evidence: { memoryId: f.id }, draftPayload: { action, memoryId: f.id, reason,
        patch: action === 'update' ? { body: '旧建议正文' } : {} } }, f.ctx);
    const decide = confirmSharedWrite => f.rpc('decideProposal', { proposalId, action: 'approve_private', confirmSharedWrite });
    assert.ok((await decide(false)).requiresConfirmation);
    f.set({ guidance: '手改内容', extra: '用户扩展' });
    await f.sync();
    const before = f.bytes();
    await assert.rejects(decide(true));
    assert.deepEqual(f.bytes(), before);
    assert.equal(f.row().guidance, '手改内容');
    assert.equal(listInboxProposals(f.ctx)[0].status, 'pending');
    assert.equal(listMemoryRevisions(f.id, f.ctx).length, 0);
    assert.ok((await f.rpc('decideProposal', { proposalId, action: 'reject' })).ok);
  });

  test('旧水位不跳过摘要补齐，扩展字段手改后停止编辑 ' + action, async t => {
    const f = legacy(t);
    assert.equal(f.row().contentHash, '');
    await f.sync();
    assert.match(f.row().contentHash, /^[a-f0-9]{64}$/);
    const params = { id: f.id, reason: '已复核' };
    const result = action === 'update' ? updateMemory({ ...params, why: '新原因' }, f.ctx) : forgetMemory(params, f.ctx);
    assert.ok(result.proposalId);
    f.set({ extra: { value: '保留扩展内容' } });
    const before = f.bytes();
    await assert.rejects(f.rpc('decideProposal', { proposalId: result.proposalId, action: 'approve_private', confirmSharedWrite: true }));
    assert.deepEqual(f.bytes(), before);
    assert.equal(f.row().guidance, '初始内容');
    assert.equal(listMemoryRevisions(f.id, f.ctx).length, 0);
  });

  test('旧面板确认不提交版本时拒写，重新读取新版可按当前原件操作 ' + action, async t => {
    const f = legacy(t);
    const args = { id: f.id, ...(action === 'update' ? { why: '新说明' } : {}) };
    const call = more => f.rpc(action === 'update' ? 'editMemory' : 'deleteMemory', { ...args, ...more });
    const question = await call({});
    assert.ok(question.requiresConfirmation);
    f.set({ guidance: '手改内容', more: true });
    await f.sync();
    const before = f.bytes();
    await assert.rejects(call({ confirmSharedWrite: true }));
    await assert.rejects(call({ confirmSharedWrite: true, sharedVersion: question.sharedVersion }));
    assert.deepEqual(f.bytes(), before);
    const detail = await f.rpc('getMemoryDetail', args);
    assert.ok(detail.memory.sharedVersion);
    assert.ok((await call({ confirmSharedWrite: true, sharedVersion: detail.memory.sharedVersion })).ok);
    const entries = JSON.parse(f.bytes()).entries;
    if (action === 'update') assert.ok(entries[0].more && entries[0].guidance === '手改内容');
    else assert.equal(entries.length, 0);
  });
}
