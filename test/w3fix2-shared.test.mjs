import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { saveMemory } from '../src/core/memory-service.mjs';
import { syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import {
  createInboxProposal, listInboxProposals, listProjectMemories, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { REPO_REL } from '../src/core/repo-tiangong.mjs';

for (const source of ['memory_save', 'legacy', 'override']) {
  for (const side of ['file', 'db', 'both', 'empty']) {
    test('共享新增跨来源拒绝同名，不覆盖首次确认后出现的原件 ' + source + ' ' + side, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'tg-shared-new-'));
      const workspaceRoot = join(dir, 'repo');
      mkdirSync(workspaceRoot);
      const ctx = { dataDir: join(dir, 'data'), appDataDir: join(dir, 'app'), workspaceRoot };
      const bridge = createCdpBridge({ ...ctx, supervisor: {}, portFile: join(dir, 'no-port'), pluginRoot: join(dir, 'plugin') });
      t.after(async () => { await bridge.stop(); rmSync(dir, { recursive: true, force: true }); });
      const hash = workspaceHash(workspaceRoot);
      const title = '团队 约定';
      const original = '保留仓库内容';
      const guidance = '新建议';
      const targetKind = source === 'override' ? 'memory_private' : 'memory_shared';
      const proposalId = source === 'memory_save'
        ? saveMemory({ scope: 'repo', workspaceRoot, title, body: guidance, type: 'lesson', why: '团队操作', howToApply: '每次' }, ctx).proposalId
        : createInboxProposal({ workspaceHash: hash, title, targetKind, draftPayload: { guidance } }, ctx).id;
      assert.ok(proposalId);
      const decide = confirmSharedWrite => bridge.dispatchRpc('evolution.decideProposal',
        { proposalId, workspaceRoot, action: 'approve_shared', confirmSharedWrite });
      assert.ok((await decide(false)).requiresConfirmation);
      const file = join(workspaceRoot, REPO_REL.memory);
      const entries = [{ title: '团队  约定', guidance: original, category: 'general' }];
      if (side === 'file' || side === 'both') {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ version: 1, entries }));
        if (side === 'both') await syncRepoSharedMemories(workspaceRoot, ctx);
      } else if (side === 'db') {
        assert.ok(upsertProjectMemory({ workspaceHash: hash, scope: 'project_shared', title, guidance: original }, ctx).id);
      }
      const bytes = () => existsSync(file) ? readFileSync(file) : null;
      const before = bytes();
      const first = listProjectMemories(ctx)[0];
      if (side === 'empty') assert.equal((await decide(true)).ok, true);
      else {
        await assert.rejects(decide(true), /同名|同步标题|冲突/);
        assert.deepEqual(bytes(), before);
      }
      if (bytes()) await syncRepoSharedMemories(workspaceRoot, ctx);
      const rows = listProjectMemories(ctx);
      assert.equal(rows.length, 1);
      if (first) assert.equal(rows[0].id, first.id);
      assert.equal(rows[0].guidance, side === 'empty' ? guidance : original);
      assert.equal(listInboxProposals(ctx)[0].status, side === 'empty' ? 'approved' : 'pending');
    });
  }
}
