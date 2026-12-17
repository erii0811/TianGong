import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { getSkillLibraryDir, getSkillManifestPath } from '../src/core/skill-library.mjs';
import { syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { REPO_REL } from '../src/core/repo-tiangong.mjs';
import {
  listInboxProposals, listProjectMemories, insertFrictionSignals, upsertProjectMemory, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';

const title = '团队约定';
const manual = '保留原有手改';
const drafts = {
  memory_shared: { guidance: '先核实项目目录' },
  hygiene_rule: { pattern: 'new-sample', message: '请核对', severity: 'warn' },
  checklist_item: { heading: '核对', item: '检查工作目录' },
  skill_draft: { name: 'safe-sample', content: '请先检查工作目录' }
};
const content = path => existsSync(path) ? readFileSync(path, 'utf8') : null;
function prepare(t, targetKind, draftPayload = drafts[targetKind]) {
  const root = mkdtempSync(join(tmpdir(), 'tg-file-decision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'repo');
  mkdirSync(workspaceRoot);
  const ctx = { dataDir: join(root, 'data'), appDataDir: join(root, 'app'), workspaceRoot, now: Date.now() };
  const ws = workspaceHash(workspaceRoot);
  insertFrictionSignals([{ uid: 'u', ts: ctx.now - 1000, conversationId: 'synthetic', workspaceHash: ws,
    signalType: 'user_feedback', payload: { category: 'instruction', quote: '补上依据' } }], ctx);
  const round = exportEvolveRound(ctx);
  const run = startEvolutionRun({ ...ctx, kind: 'semantic', workspaceHash: ws, topics: round.topics, runDir: round.runDir });
  assert.ok(run.ok, run.error);
  const { runId } = run;
  assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'sample' }).ok);
  const file = join(round.runDir, 'proposals.json');
  const decisions = [{ topicKey: round.topics[0].topicKey, verdict: 'accepted', reason: '项目约定', proposalIndexes: [0] }];
  writeFileSync(file, JSON.stringify({ runId, decisions, proposals: [{ targetKind, title, draftPayload }] }));
  const result = importEvolutionReport({ ...ctx, runId, file });
  assert.ok(result.ok, result.error);
  const path = {
    memory_shared: join(workspaceRoot, REPO_REL.memory),
    hygiene_rule: join(workspaceRoot, REPO_REL.hygiene),
    checklist_item: join(workspaceRoot, REPO_REL.reviewChecklist),
    skill_draft: join(getSkillLibraryDir(ctx), 'safe-sample', 'SKILL.md')
  }[targetKind];
  const approve = () => applyInboxProposalDecision({ ...ctx, proposalId: listInboxProposals(ctx)[0].id, decision: 'approved' });
  const set = text => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  return { ctx, path, ws, approve, set };
}

for (const which of ['file', 'db', 'rule', 'skill']) {
  test('提炼报告入箱后同名内容不可覆盖 ' + which, t => {
    const { ctx, ws, path, approve, set } = prepare(t, which === 'rule' ? 'hygiene_rule' : which === 'skill' ? 'skill_draft' : 'memory_shared');
    if (which === 'file') set(JSON.stringify({ version: 1, entries: [{ title, guidance: manual }] }));
    if (which === 'db') assert.ok(upsertProjectMemory({ workspaceHash: ws, scope: 'project_shared',
      title, guidance: manual, sourceType: 'native' }, ctx).id);
    if (which === 'rule') set(JSON.stringify({ customRules: [{ ...drafts.hygiene_rule, message: manual, files: ['one.js'] }] }));
    if (which === 'skill') set(manual);
    const before = content(path);
    assert.equal(approve().ok, false);
    assert.equal(content(path), before);
    assert.equal(listInboxProposals(ctx)[0].status, 'pending');
    assert.deepEqual(listProjectMemories(ctx).map(m => m.guidance), which === 'db' ? [manual] : []);
  });
}

for (const key of ['guidance', 'why', 'howToApply']) {
  test('共享经验写入前检查个人路径 ' + key, t => {
    const personal = ['C:', 'Users', 'sample.user', 'Documents', 'work'].join('/');
    const { ctx, path, approve } = prepare(t, 'memory_shared', { ...drafts.memory_shared, [key]: '保存至 ' + personal });
    assert.equal(approve().ok, false);
    assert.equal(content(path), null);
    assert.equal(listProjectMemories(ctx).length, 0);
  });
}

for (const target of Object.keys(drafts)) {
  for (const point of ['update', 'commit']) {
    test('审批回滚保护文件、清单和数据库 ' + target + ' ' + point, t => {
      const { ctx, path, approve, set } = prepare(t, target);
      if (target === 'checklist_item') set('# 团队检查\n' + manual + '\n');
      if (target === 'hygiene_rule') set(JSON.stringify({ customRules: [], other: manual }));
      const before = content(path);
      const manifest = getSkillManifestPath(ctx);
      const prior = content(manifest);
      withEvolutionWriteTransaction(db => {
        db.exec(`CREATE TABLE required_key(id INTEGER PRIMARY KEY);
          CREATE TABLE dependent(id INTEGER REFERENCES required_key(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER block_decision BEFORE UPDATE OF status ON evolution_inbox BEGIN
          ${point === 'update' ? "SELECT RAISE(ABORT,'injected')" : 'INSERT INTO dependent VALUES(7)'}; END;`);
      }, ctx);
      assert.equal(approve().ok, false);
      assert.equal(listInboxProposals(ctx)[0].status, 'pending');
      assert.equal(listProjectMemories(ctx).length, 0);
      assert.equal(content(path), before);
      assert.equal(content(manifest), prior);
      withEvolutionWriteTransaction(db => db.exec('DROP TRIGGER block_decision'), ctx);
      assert.equal(approve().ok, true);
      assert.equal(listInboxProposals(ctx)[0].status, 'approved');
      assert.notEqual(content(path), before);
    });
  }
}

for (const [where, oldTitle, newTitle] of [
  ['file', '评审  流程', '评审 流程'], ['db', '评审 流程', '评审  流程'],
  ['db', '评审\n流程', '评审 流程'], ['synced', '评审 流程', '评审\t流程'],
  ['synced', '评审 流程', '评审\n流程'], ['synced', '评审 流程', '评审  流程']
]) {
  test('共享审批按实际同步标题核对冲突 ' + where + ' ' + JSON.stringify([oldTitle, newTitle]), async t => {
    const { ctx, ws, path, approve, set } = prepare(t, 'memory_shared', { ...drafts.memory_shared, title: newTitle });
    const entry = { title: oldTitle, guidance: manual, category: 'general' };
    if (where !== 'db') set(JSON.stringify({ version: 1, entries: [entry] }));
    else assert.ok(upsertProjectMemory({ ...entry, workspaceHash: ws, scope: 'project_shared', sourceType: 'native' }, ctx).id);
    if (where === 'synced') await syncRepoSharedMemories(ctx.workspaceRoot, ctx);
    const before = content(path);
    const decision = approve();
    if (existsSync(path)) await syncRepoSharedMemories(ctx.workspaceRoot, ctx);
    assert.equal(content(path), before);
    assert.deepEqual(listProjectMemories(ctx).map(m => m.guidance), [manual]);
    assert.equal(decision.ok, false);
    assert.equal(listInboxProposals(ctx)[0].status, 'pending');
  });
}

test('新的共享标题与仓库同步保持一致，重读时不能产生第二条记录', async t => {
  const { ctx, path, approve } = prepare(t, 'memory_shared', { ...drafts.memory_shared, title: '评审  流程' });
  assert.equal(approve().ok, true);
  await syncRepoSharedMemories(ctx.workspaceRoot, ctx);
  assert.equal(JSON.parse(content(path)).entries[0].title, '评审 流程');
  assert.deepEqual(listProjectMemories(ctx).map(m => m.title), ['评审 流程']);
});

test('共享同步取到审批中的快照，取得数据库写锁前文件已撤回时不得导入', async t => {
  const { ctx, set } = prepare(t, 'memory_shared');
  set(JSON.stringify({ version: 1, entries: [{ title, guidance: '尚未提交' }] }));
  const result = await syncRepoSharedMemories(ctx.workspaceRoot, {
    ...ctx,
    upsertMemory(memory, options) {
      set(JSON.stringify({ version: 1, entries: [{ title, guidance: manual }] }));
      return upsertProjectMemory(memory, options);
    }
  });
  assert.equal(result.upsertedCount, 0);
  assert.equal(listProjectMemories(ctx).length, 0);
  assert.equal((await syncRepoSharedMemories(ctx.workspaceRoot, ctx)).upsertedCount, 1);
  assert.deepEqual(listProjectMemories(ctx).map(m => m.guidance), [manual]);
});
