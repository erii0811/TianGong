import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import * as engine from '../src/core/evolution-engine.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { getSkillLibraryDir, getSkillManifestPath, resolveSkillHostRoot, syncSkillLibrary } from '../src/core/skill-library.mjs';
import { REPO_REL } from '../src/core/repo-tiangong.mjs';
import { syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { loadProjectHygieneConfig } from '../src/core/repo-hygiene-audit.mjs';
import {
  listInboxProposals, listProjectMemories, insertFrictionSignals, decideInboxProposal, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';

const self = fileURLToPath(import.meta.url);
const name = 'approval-test';
const drafts = {
  memory_shared: { guidance: '先核实项目目录' },
  hygiene_rule: { pattern: 'approval-sample', message: '请核对', severity: 'warn' },
  checklist_item: { heading: '核对', item: '检查工作目录' },
  skill_draft: { name, content: '请先检查工作目录' }
};
const read = path => fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null;
const write = (path, text) => {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text);
};
const approve = (a, decision = 'approved') => engine.applyInboxProposalDecision({ ...a.ctx, proposalId: a.id, decision });
const status = a => listInboxProposals(a.ctx).find(p => p.id === a.id).status;
const generate = a => syncSkillLibrary({ ...a.ctx, cacheStateFn: () => ({ cold: true }) });
function waitFor(file) {
  const stop = Date.now() + 15000;
  while (!fs.existsSync(file)) {
    if (Date.now() > stop) throw Error('等待审批进程超时');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

// 只在子进程注入中止或普通提交错误。父进程走真实的审批、重开库和消费入口。
if (process.argv[2] === 'child') {
  const a = JSON.parse(process.argv[3]);
  const step = process.argv[4];
  let published = false;
  const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (step === 'before' && to === a.path) process.exit(86);
    rename(from, to);
    if (to !== a.path) return;
    if (step === 'partial') process.exit(88);
    published = true;
  };
  syncBuiltinESMExports();
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (published && /^COMMIT/i.test(sql) && (step === 'dbOffline' || fs.existsSync(a.path))) {
      if (step === 'after') process.exit(87);
      write(a.ready, 'ready');
      waitFor(a.resume);
      if (step !== 'commit') throw Error('模拟提交失败');
    }
    return exec.call(this, sql, ...args);
  };
  const result = approve(a);
  process.exit(result.ok === (step === 'commit') ? 0 : 89);
}

function prepare(t, targetKind) {
  const root = fs.mkdtempSync(join(tmpdir(), 'tg-inbox-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'repo');
  fs.mkdirSync(workspaceRoot);
  const ctx = { dataDir: join(root, 'data'), appDataDir: join(root, 'app'), configRoot: join(root, 'config'),
    workspaceRoot, now: Date.now() };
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
  const proposals = [{ targetKind, title: '团队约定', draftPayload: drafts[targetKind] }];
  write(file, JSON.stringify({ runId, decisions, proposals }));
  const result = importEvolutionReport({ ...ctx, runId, file });
  assert.ok(result.ok, result.error);
  const path = {
    memory_shared: join(workspaceRoot, REPO_REL.memory),
    hygiene_rule: join(workspaceRoot, REPO_REL.hygiene),
    checklist_item: join(workspaceRoot, REPO_REL.reviewChecklist),
    skill_draft: join(getSkillLibraryDir(ctx), name, 'SKILL.md')
  }[targetKind];
  return { ctx, path, id: listInboxProposals(ctx)[0].id, manifest: getSkillManifestPath(ctx),
    host: join(resolveSkillHostRoot('antigravity', ctx), name, 'SKILL.md'), ready: join(root, 'ready'), resume: join(root, 'go') };
}

function interrupt(a, step = 'after') {
  const p = spawnSync(process.execPath, [self, 'child', JSON.stringify(a), step], { timeout: 25000 });
  assert.equal(p.status, { after: 87, before: 86, partial: 88 }[step], p.stderr?.toString());
  assert.equal(status(a), 'pending');
}

for (const kind of Object.keys(drafts)) {
  test('文件发布后进程中断，不能误报驳回，补记后只生效一次 ' + kind, async t => {
    const a = prepare(t, kind);
    interrupt(a);
    const published = read(a.path);
    assert.ok(published);
    assert.equal(approve(a, 'rejected').ok, false);
    assert.equal(status(a), 'approved');
    assert.ok(approve(a).ok);
    assert.equal(read(a.path), published);
    if (kind === 'memory_shared') {
      assert.equal(listProjectMemories(a.ctx).length, 1);
      assert.ok((await syncRepoSharedMemories(a.ctx.workspaceRoot, a.ctx)).ok);
      assert.deepEqual(listProjectMemories(a.ctx).map(m => m.guidance), [drafts[kind].guidance]);
    } else if (kind === 'hygiene_rule') {
      assert.equal(loadProjectHygieneConfig(a.ctx.workspaceRoot).customRules.length, 1);
    } else if (kind === 'checklist_item') {
      assert.equal(published.split(drafts[kind].item).length, 2);
    } else {
      assert.equal(generate(a).written, 1);
      assert.equal(read(a.host), published);
    }
  });

  test('文件发布前中断仍可驳回，未写入新内容 ' + kind, t => {
    const a = prepare(t, kind);
    interrupt(a, 'before');
    assert.equal(read(a.path), null);
    assert.ok(approve(a, 'rejected').ok);
    assert.equal(status(a), 'rejected');
    assert.equal(read(a.path), null);
    assert.equal(read(a.manifest), null);
    assert.equal(listProjectMemories(a.ctx).length, 0);
  });

  test('中断后手改保护与恢复 ' + kind, t => {
    const a = prepare(t, kind);
    interrupt(a);
    const original = read(a.path);
    write(a.path, original + '\n手动保留\n');
    assert.equal(approve(a).ok, false);
    assert.equal(approve(a, 'rejected').ok, false);
    assert.equal(status(a), 'pending');
    assert.equal(read(a.path), original + '\n手动保留\n');
    if (kind === 'skill_draft') assert.equal(generate(a).written, 0);
    write(a.path, original);
    assert.ok(approve(a).ok);
    assert.equal(status(a), 'approved');
  });
}

test('技能发布前中止不污染库目录，重试时不会把暂存内容当作附件', t => {
  const a = prepare(t, 'skill_draft');
  interrupt(a, 'before');
  assert.ok(approve(a).ok);
  assert.equal(generate(a).written, 1);
  for (const path of [a.path, a.host]) assert.deepEqual(fs.readdirSync(dirname(path)), ['SKILL.md']);
});

test('技能只写正文就退出，核实原清单后才能补交', t => {
  const a = prepare(t, 'skill_draft');
  const original = '{"version":1,"library":{"other":{"note":"保留用户说明"}}}';
  write(a.manifest, original);
  interrupt(a, 'partial');
  assert.equal(read(a.manifest), original);
  const body = read(a.path);
  assert.equal(generate(a).written, 0);
  assert.equal(read(a.host), null);
  write(a.manifest, original + '\n');
  assert.equal(approve(a, 'rejected').ok, false);
  assert.equal(read(a.manifest), original + '\n');
  write(a.manifest, original);
  const result = engine.recoverInboxFileApprovals({ dataDir: a.ctx.dataDir });
  assert.ok(result.ok);
  assert.equal(result.recovered, 1);
  assert.equal(status(a), 'approved');
  assert.equal(read(a.path), body);
  const { library } = JSON.parse(read(a.manifest));
  assert.equal(library[name].proposalId, a.id);
  assert.equal(library.other.note, '保留用户说明');
  assert.equal(generate(a).written, 1);
});

test('中断时只登记摘要，底层驳回受保护，按已登记项目补交', t => {
  const a = prepare(t, 'checklist_item');
  write(a.path, '# 既有手写清单\n- 需要保留的原文\n');
  interrupt(a);
  assert.equal(decideInboxProposal(a.id, 'rejected', a.ctx).updated, 0);
  const records = withEvolutionWriteTransaction(db =>
    db.prepare("SELECT value FROM schema_meta WHERE key GLOB 'inbox_file_intent:*'").all(), a.ctx).value;
  assert.equal(records.length, 1);
  assert.doesNotMatch(records[0].value, /手写清单|需要保留|检查工作目录|tg-inbox-restart/);
  assert.equal(engine.recoverInboxFileApprovals({ dataDir: a.ctx.dataDir }).recovered, 1);
  assert.equal(engine.recoverInboxFileApprovals({ dataDir: a.ctx.dataDir }).recovered, 0);
  assert.equal(status(a), 'approved');
});

test('中断后清单补交遇到提交错误，原件保留，移除故障后可继续', t => {
  const a = prepare(t, 'skill_draft');
  const original = '{"version":1,"library":{"other":{"note":"已有内容"}}}';
  write(a.manifest, original);
  interrupt(a, 'partial');
  const body = read(a.path);
  withEvolutionWriteTransaction(db => db.exec(
    'CREATE TABLE parent(id INTEGER PRIMARY KEY);' +
    'CREATE TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);' +
    'CREATE TRIGGER stop_commit AFTER UPDATE OF status ON evolution_inbox BEGIN INSERT INTO child VALUES(1); END;'
  ), a.ctx);
  assert.equal(approve(a).ok, false);
  assert.equal(status(a), 'pending');
  assert.equal(read(a.manifest), original);
  assert.equal(read(a.path), body);
  assert.equal(generate(a).written, 0);
  withEvolutionWriteTransaction(db => db.exec('DROP TRIGGER stop_commit'), a.ctx);
  assert.ok(approve(a).ok);
  assert.equal(JSON.parse(read(a.manifest)).library[name].proposalId, a.id);
});

test('恢复核验项目与路径摘要，登记内容无法指定写入位置', t => {
  const a = prepare(t, 'skill_draft');
  interrupt(a, 'partial');
  const other = join(a.ctx.workspaceRoot, 'existing.md');
  write(other, '保留原件');
  withEvolutionWriteTransaction(db => {
    const key = 'inbox_file_intent:' + a.id;
    const record = JSON.parse(db.prepare('SELECT value FROM schema_meta WHERE key=?').get(key).value);
    record.files[1].pathHash = '0'.repeat(64);
    record.files[1].path = other;
    db.prepare('UPDATE schema_meta SET value=? WHERE key=?').run(JSON.stringify(record), key);
  }, a.ctx);
  assert.equal(approve(a).ok, false);
  assert.equal(read(other), '保留原件');
  assert.equal(read(a.manifest), null);
  assert.equal(status(a), 'pending');
});

test('中断的共享审批先禁止镜像回写，恢复只报告实际受影响的工作区', async t => {
  const a = prepare(t, 'memory_shared');
  interrupt(a);
  await syncRepoSharedMemories(a.ctx.workspaceRoot, a.ctx);
  assert.equal(listProjectMemories(a.ctx).length, 0);
  const recover = () => engine.recoverInboxFileApprovals({ dataDir: a.ctx.dataDir });
  assert.deepEqual(recover().recoveredWorkspaceHashes, [workspaceHash(a.ctx.workspaceRoot)]);
  assert.deepEqual(recover().recoveredWorkspaceHashes, []);
  assert.equal(listProjectMemories(a.ctx).length, 1);
});

for (const step of ['rollback', 'commit', 'dbOffline']) {
  test('另一进程在审批锁内等待提交，技能生成读取最终结果 ' + step, async t => {
    const a = prepare(t, 'skill_draft');
    const sub = spawn(process.execPath, [self, 'child', JSON.stringify(a), step], { stdio: 'ignore' });
    const done = new Promise(resolve => sub.once('exit', resolve));
    const open = fs.openSync;
    let result;
    try {
      waitFor(a.ready);
      fs.openSync = function (path, ...rest) {
        if (path === a.manifest + '.lock' && !fs.existsSync(a.resume)) write(a.resume, 'go');
        return open.call(this, path, ...rest);
      };
      syncBuiltinESMExports();
      result = generate(a);
    } finally {
      fs.openSync = open;
      syncBuiltinESMExports();
      if (!fs.existsSync(a.resume)) write(a.resume, 'go');
      assert.equal(await done, 0);
    }
    // 连清理登记的事务也提交失败时，生成须先暂停，下一次批准先查明两边都未发布。
    assert.equal(result.ok, step !== 'dbOffline');
    assert.equal(status(a), step === 'commit' ? 'approved' : 'pending');
    assert.equal(result.written, step === 'commit' ? 1 : 0);
    assert.equal(read(a.host), read(a.path));
    if (step !== 'commit') {
      assert.equal(read(a.manifest), null);
      assert.ok(approve(a).ok);
    }
  });
}

for (const path of ['path', 'manifest']) {
  test('冷热判定期间手改不发布过时的技能 ' + path, t => {
    const a = prepare(t, 'skill_draft');
    assert.ok(approve(a).ok);
    const edited = read(a[path]) + '\n';
    const result = syncSkillLibrary({ ...a.ctx, cacheStateFn: () => {
      write(a[path], edited);
      return { cold: true };
    } });
    assert.equal(result.written, 0);
    assert.equal(read(a.host), null);
    assert.equal(read(a[path]), edited);
  });
}
