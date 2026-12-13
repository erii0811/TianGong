/** 目标锁覆盖审批登记、文件发布与数据库提交。普通异常原地回滚，进程中断后核对指纹再补交。 */
import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { assertManagedFile, resolveTiangongHomeForData } from './tiangong-home.mjs';
import { REPO_REL, resolveReviewChecklistPath } from './repo-tiangong.mjs';
import { workspaceHash } from './workspace-key.mjs';
import {
  draftSkillName, getSkillLibraryDir, getSkillManifestPath, isValidSkillName, rebuildDraftManifest, SKILL_FILENAME
} from './skill-library.mjs';
import { FILE_INTENT_PREFIX, hasInboxFileIntent, readInboxFileIntents } from './inbox-file-intent.mjs';
import {
  findMemoryUniqueKeyOwnerInTx, normalizeMemoryWrite, readWorkspaceMeta,
  upsertNormalizedMemoryInTx, withEvolutionWriteTransaction
} from './evolution-store.mjs';

const failure = (reason, error) => ({ ok: false, reason, error });
const conflict = () => failure('proposal_changed', '提案或原件已变化，请重新核对后再批准');
const unresolved = () => failure('recovery_required', '上次文件审批未完成，请核对原件与收件箱后重试');
const digest = value => value === null ? null : createHash('sha256').update(value).digest('hex');
const pathHash = path => digest(process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
const proposalHash = p => digest(JSON.stringify([p.id, p.createdMs, p.workspaceHash, p.targetKind, p.title, p.draftPayload, p.evidence]));

function currentBytes(root, path) {
  assertManagedFile(root, path);
  return readFileSyncWithRetry(path, { encoding: null });
}

function expectBytes(root, path, expected) {
  const current = currentBytes(root, path);
  if (expected === null ? current !== null : !current?.equals(expected)) throw conflict();
}

export function publishChecked(root, path, before, after, skillBody = false) {
  const stageManifest = skillBody ? getSkillManifestPath({ tiangongHome: root }) : null;
  const check = () => {
    if (stageManifest) assertManagedFile(root, stageManifest);
    expectBytes(root, path, before);
  };
  check();
  if (after === null) unlinkSync(path);
  else atomicWriteFileSync(path, after, { beforeReplace: check, stageDir: stageManifest && dirname(stageManifest) });
}

function checkProposal(db, proposal) {
  const row = db.prepare("SELECT * FROM evolution_inbox WHERE id=? AND status='pending'").get(proposal.id);
  if (!row || row.target_kind !== proposal.targetKind || row.workspace_hash !== proposal.workspaceHash ||
      row.title !== proposal.title || row.created_ms !== proposal.createdMs ||
      !isDeepStrictEqual(JSON.parse(row.draft_payload_json), proposal.draftPayload) ||
      !isDeepStrictEqual(JSON.parse(row.evidence_json), proposal.evidence)) throw conflict();
}

function decide(db, proposal, input, now) {
  let memoryId;
  if (input) {
    if (proposal.evidence.source === 'evolve_report' && findMemoryUniqueKeyOwnerInTx(db, input)) {
      throw failure('duplicate_title', '已有同名共享记忆，请核对原件，不会自动覆盖');
    }
    try { memoryId = upsertNormalizedMemoryInTx(db, input, false, now).id; }
    catch { throw failure('upsert_failed', '共享记忆写入失败，原件已保留'); }
    if (!memoryId) throw failure('upsert_failed', '共享记忆写入失败');
  }
  const decision = db.prepare("UPDATE evolution_inbox SET status='approved', decided_ms=? WHERE id=? AND status='pending'")
    .run(now, proposal.id);
  if (decision.changes !== 1) throw conflict();
  return { ok: true, memoryId };
}

function removeIntent(db, key, value) {
  return db.prepare('DELETE FROM schema_meta WHERE key=? AND value=?').run(key, value).changes === 1;
}

function transaction(opts, fn) {
  const result = withEvolutionWriteTransaction(fn, opts);
  if (result.skipped) throw failure('exclusive_lock', '演进库正在维护，请稍后重试');
  return result.value;
}

export function approveFiles({ proposal, dataDir, now, memory, targetKind, workspaceHash: ws }, publish) {
  const key = FILE_INTENT_PREFIX + proposal.id;
  const files = [];
  const changed = [];
  let registered = '';
  let incomplete = false;
  function undo() {
    while (changed.length) {
      const { root, path, before, after, skillBody } = changed.pop();
      try { publishChecked(root, path, after, before, skillBody); }
      catch { incomplete = true; }
    }
  }
  try {
    const input = memory ? normalizeMemoryWrite(memory) : null;
    if (memory && !input) throw conflict();
    const kind = memory ? 'memory_shared' : targetKind || proposal.targetKind;
    publish((root, path, before, content) => files.push({ root, path, before, after: Buffer.from(content) }));
    const skill = kind === 'skill_draft';
    if (skill) {
      // 清单锁已创建受管 state 目录。临时正文留在技能目录外，避免重启时被误认成附件。
      const index = getSkillManifestPath({ dataDir });
      if (files.length !== 2 || files[1].path !== index) throw conflict();
      files[0].skillBody = true;
    }
    // 未改文件的去重审批仍只需要一个事务。已批准的写入先登记摘要，绝不持久化原文或绝对路径。
    if (files.some(f => !f.before?.equals(f.after))) {
      const hash = skill ? (ws || '') : workspaceHash(files[0].root);
      const value = JSON.stringify({
        kind, workspaceHash: skill && !/^[a-f0-9]{16}$/.test(hash) ? '' : hash,
        approvedMs: now, proposalHash: proposalHash(proposal), memoryHash: input && digest(JSON.stringify(input)),
        files: files.map(f => ({ pathHash: pathHash(f.path), before: digest(f.before), after: digest(f.after) }))
      });
      transaction({ dataDir, now }, db => {
        checkProposal(db, proposal);
        if (hasInboxFileIntent(db, kind, skill ? undefined : hash)) throw unresolved();
        for (const f of files) expectBytes(f.root, f.path, f.before);
        db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)').run(key, value);
      });
      registered = value;
    }
    return transaction({ dataDir, now, onRollback: undo }, db => {
      if (incomplete) throw unresolved();
      checkProposal(db, proposal);
      if (registered && !removeIntent(db, key, registered)) throw conflict();
      if (!registered && db.prepare('SELECT 1 FROM schema_meta WHERE key=?').get(key)) throw unresolved();
      const result = decide(db, proposal, input, now);
      for (const f of files) {
        if (f.before?.equals(f.after)) continue;
        publishChecked(f.root, f.path, f.before, f.after, f.skillBody);
        changed.push(f);
      }
      for (const f of files) expectBytes(f.root, f.path, f.after);
      return result;
    });
  } catch (err) {
    // 完整回滚才释放这次登记。若进程在清理前退出，下一次按发布前指纹清除。
    if (registered && !incomplete) {
      try { transaction({ dataDir, now }, db => removeIntent(db, key, registered)); }
      catch { incomplete = true; }
    }
    if (incomplete) return unresolved();
    return err?.ok === false && err.reason ? err : failure('decide_failed', '文件与审批未能一同提交，未批准提案');
  }
}

// 仅从可信目录、当前仓库策略与原提案派生目标。登记中的哈希只用来比对，不能指定读写位置。
function recoveryTargets(intent, proposal, { dataDir, workspaceRoot }) {
  const { kind, workspaceHash: hash } = intent;
  if (kind !== proposal.targetKind && (proposal.evidence.source === 'evolve_report' ||
      kind !== 'memory_shared' || !['memory_private', 'memory_global', 'memory_stack'].includes(proposal.targetKind))) throw conflict();
  if (kind === 'skill_draft') {
    const name = draftSkillName(proposal.draftPayload.name);
    if (!isValidSkillName(name)) throw conflict();
    const root = resolveTiangongHomeForData(dataDir);
    const paths = [join(getSkillLibraryDir({ dataDir }), name, SKILL_FILENAME), getSkillManifestPath({ dataDir })];
    return { root, paths, name };
  }
  if (!/^[a-f0-9]{16}$/.test(hash)) throw conflict();
  let root = workspaceRoot;
  if (!root || workspaceHash(root, { requireExists: false }) !== hash) {
    root = readWorkspaceMeta(hash, { dataDir })?.workspaceRoot;
  }
  if (!root || !isAbsolute(root) || workspaceHash(root) !== hash) throw conflict();
  if (kind === 'memory_shared') return { root, paths: [join(root, REPO_REL.memory)] };
  if (kind === 'hygiene_rule') return { root, paths: [join(root, REPO_REL.hygiene)] };
  if (kind === 'checklist_item') {
    assertManagedFile(root, join(root, REPO_REL.policy));
    return { root, paths: [resolveReviewChecklistPath(root, { forWrite: true }).path] };
  }
  throw conflict();
}

function recoverOne({ key, value }, opts) {
  const id = Number(key.slice(FILE_INTENT_PREFIX.length));
  const intent = JSON.parse(value);
  const p = opts.getProposal(id);
  if (!p || !Number.isSafeInteger(id) || id <= 0 || key !== FILE_INTENT_PREFIX + p.id ||
      intent.proposalHash !== proposalHash(p) || !Number.isSafeInteger(intent.approvedMs) || intent.approvedMs <= 0) throw conflict();
  const { root, paths, name } = recoveryTargets(intent, p, opts);
  const { files, approvedMs, workspaceHash: ws } = intent;
  if (!Array.isArray(files) || files.length !== paths.length ||
      paths.some((path, i) => pathHash(path) !== files[i].pathHash)) throw conflict();
  const lock = paths.at(-1) + '.lock';
  assertManagedFile(root, lock);
  let undoManifest;
  const onRollback = () => {
    const undo = undoManifest;
    undoManifest = undefined;
    undo?.();
  };
  return withFileLockSync(lock, () => transaction({ ...opts, onRollback }, db => {
    // 取锁期间可能已经由原进程、重试或另一恢复进程处理。删除与补交同一事务，失败保留登记。
    if (!removeIntent(db, key, value)) return false;
    checkProposal(db, p);
    const current = paths.map(path => currentBytes(root, path));
    const hashes = current.map(digest);
    if (files.every((f, i) => f.before === hashes[i])) return false;
    if (!files.every((f, i) => f.after === hashes[i])) {
      // 技能先发正文再发清单。仅正文完全匹配且原清单未动，才按原审批参数补齐清单。
      if (!name || hashes[0] !== files[0].after || hashes[1] !== files[1].before) throw conflict();
      const bytes = rebuildDraftManifest(opts, { name, proposalId: id, workspaceHash: p.workspaceHash || ws }, approvedMs);
      if (digest(bytes) !== files[1].after) throw conflict();
      expectBytes(root, paths[0], current[0]);
      publishChecked(root, paths[1], current[1], bytes);
      undoManifest = () => publishChecked(root, paths[1], bytes, current[1]);
    }
    let input = null;
    if (intent.kind === 'memory_shared') {
      input = normalizeMemoryWrite(opts.buildMemory(p, ws, approvedMs));
      if (!input || digest(JSON.stringify(input)) !== intent.memoryHash) throw conflict();
    }
    decide(db, p, input, approvedMs);
    for (let i = 0; i < paths.length; i++) {
      if (digest(currentBytes(root, paths[i])) !== files[i].after) throw conflict();
    }
    return { workspaceHash: input?.workspaceHash };
  }));
}

/** 启动时逐项恢复，手改冲突仅阻止关联项；审批入口只核对收到的提案编号。 */
export function recoverInboxFileApprovals(opts = {}) {
  let recovered = 0;
  let failed = 0;
  const affected = new Set();
  try {
    for (const row of readInboxFileIntents(opts.dataDir, opts.proposalId)) {
      try {
        const result = recoverOne(row, opts);
        if (result) {
          recovered++;
          if (result.workspaceHash) affected.add(result.workspaceHash);
        }
      } catch { failed++; }
    }
  } catch { failed++; }
  return { ...(failed ? { ...unresolved(), failed } : { ok: true }), recovered, recoveredWorkspaceHashes: [...affected] };
}
