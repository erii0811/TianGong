import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { saveMemory, updateMemory, forgetMemory } from '../src/core/memory-service.mjs';
import { syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { listProjectMemories, listInboxProposals, listMemoryRevisions } from '../src/core/evolution-store.mjs';
import { REPO_REL } from '../src/core/repo-tiangong.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-edit-shared-'));
  const ctx = {
    workspaceRoot: join(root, 'repo'), dataDir: join(root, 'data'), appDataDir: join(root, 'app'),
    pluginRoot: join(root, 'plugin'), portFile: join(root, 'none')
  };
  mkdirSync(ctx.workspaceRoot);
  const supervisor = createServerSupervisor(ctx);
  const bridge = createCdpBridge({ ...ctx, supervisor });
  t.after(async () => {
    await bridge.stop();
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = (method, args) => bridge.dispatchRpc('evolution.' + method, { ...args, workspaceRoot: ctx.workspaceRoot });
  const first = saveMemory({
    workspaceRoot: ctx.workspaceRoot, scope: 'repo', title: '输出目录', body: '保留原目录',
    why: '兼容', howToApply: '打包时', type: 'lesson'
  }, ctx);
  assert.ok((await rpc('decideProposal', { proposalId: first.proposalId, action: 'approve_shared', confirmSharedWrite: true })).ok);
  const sync = () => syncRepoSharedMemories(ctx.workspaceRoot, ctx);
  await sync();
  const [mem] = listProjectMemories(ctx);
  const file = join(ctx.workspaceRoot, REPO_REL.memory);
  const get = () => existsSync(file) ? readFileSync(file) : null;
  const set = doc => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(doc));
  };
  return { ctx, rpc, file, get, set, sync, id: mem.id };
}

test('路径确认期间已同步手改，旧页面不可覆盖。刷新后修改仅写入目标字段，保留扩展信息', async t => {
  const { ctx, rpc, get, set, id, sync } = await fixture(t);
  const edit = sharedVersion => rpc('editMemory', {
    id, why: '用户核对后的原因', sharedVersion, confirmSharedWrite: true
  });
  const prompt = await rpc('editMemory', { id, why: '修改原因' });
  assert.ok(prompt.sharedVersion);
  const doc = JSON.parse(get());
  doc.entries[0].why = '刚手动调整';
  doc.entries[0].extra = { nested: '不应丢弃' };
  set(doc);
  await sync();
  const raw = get();
  await assert.rejects(edit(prompt.sharedVersion));
  assert.deepEqual(get(), raw);
  const { memory } = await rpc('getMemoryDetail', { id });
  assert.equal(memory.why, '刚手动调整');
  assert.notEqual(memory.sharedVersion, prompt.sharedVersion);
  assert.ok((await edit(memory.sharedVersion)).ok);
  const latest = JSON.parse(get());
  assert.deepEqual(latest.entries[0], { ...doc.entries[0], why: '用户核对后的原因' });
  assert.equal(listMemoryRevisions(id, ctx).length, 1);
});

for (const via of ['panel', 'proposal']) {
  for (const [change, op] of [
    ['body', 'why'], ['body', 'rename'], ['body', 'delete'], ['why', 'why'], ['hosts', 'why'],
    ['missing', 'why'], ['removed', 'why'], ['renamed', 'why'], ['duplicate', 'delete'],
    ['ok', 'why'], ['ok', 'rename'], ['ok', 'delete']
  ]) {
    test('共享经验核对实际原件 ' + [via, change, op].join('/'), async t => {
      const { ctx, rpc, get, set, file, sync, id } = await fixture(t);
      const reason = '调整说明';
      const patch = op === 'why' ? { why: '支持两种模式' } : { title: '新目录' };
      const sharedVersion = (await rpc('getMemoryDetail', { id })).memory.sharedVersion;
      assert.ok(sharedVersion);
      const proposal = via === 'panel' ? null : op === 'delete'
        ? forgetMemory({ id, reason }, ctx) : updateMemory({ id, reason, ...patch }, ctx);
      const decide = confirmSharedWrite => proposal
        ? rpc('decideProposal', { proposalId: proposal.proposalId, action: 'approve_private', confirmSharedWrite })
        : rpc(op === 'delete' ? 'deleteMemory' : 'editMemory', { id, reason, ...patch, sharedVersion, confirmSharedWrite });
      const prompt = await decide(false);
      assert.equal(prompt.requiresConfirmation, true);
      const doc = JSON.parse(get());
      const entry = doc.entries[0];
      if (change === 'body') entry.guidance = '已手工迁移目录';
      if (change === 'why') entry.why = '用户重新说明';
      if (change === 'hosts') entry.hosts = ['antigravity', 'other'];
      if (change === 'removed') doc.entries = [];
      if (change === 'renamed') entry.title = '由用户更名';
      if (change === 'duplicate') doc.entries.push({ ...entry, guidance: '用户另一条' });
      if (change === 'missing') unlinkSync(file);
      else if (change !== 'ok') set(doc);
      const before = get();
      if (change === 'ok') {
        assert.ok((await decide(true)).ok);
        await sync();
        assert.equal(listMemoryRevisions(id, ctx).length, 1);
        const entries = JSON.parse(get()).entries;
        if (op === 'delete') assert.equal(entries.length, 0);
        else assert.equal(entries[0][op === 'rename' ? 'title' : 'why'], op === 'rename' ? patch.title : patch.why);
      } else {
        await assert.rejects(decide(true));
        assert.deepEqual(get(), before);
        assert.equal(listMemoryRevisions(id, ctx).length, 0);
        if (proposal) assert.equal(listInboxProposals(ctx).find(p => p.id === proposal.proposalId).status, 'pending');
        if (change === 'body') {
          await sync();
          assert.equal(listProjectMemories(ctx)[0].guidance, entry.guidance);
          if (proposal) await assert.rejects(decide(true));
          assert.deepEqual(get(), before);
        }
      }
    });
  }
}
