/** 收件箱的文件落地在目标文件锁内执行。先核对并暂记审批，写入后若数据库未提交，只撤回自己的字节。 */
import { unlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteFileSync, readFileSyncWithRetry } from './atomic-fs.mjs';
import { assertManagedFile } from './tiangong-home.mjs';
import {
  findMemoryUniqueKeyOwnerInTx, normalizeMemoryWrite, upsertNormalizedMemoryInTx, withEvolutionWriteTransaction
} from './evolution-store.mjs';

const failure = (reason, error) => ({ ok: false, reason, error });
const conflict = () => failure('proposal_changed', '提案或原件已变化，请重新核对后再批准');

function expectBytes(root, path, expected) {
  assertManagedFile(root, path);
  const current = readFileSyncWithRetry(path, { encoding: null });
  if (expected === null ? current !== null : !current?.equals(expected)) throw conflict();
}

export function publishChecked(root, path, before, after) {
  const check = () => expectBytes(root, path, before);
  check();
  if (after === null) unlinkSync(path);
  else atomicWriteFileSync(path, after, { beforeReplace: check });
}

export function approveFiles({ proposal, dataDir, now, memory }, publish) {
  const changed = [];
  let incomplete = false;
  function undo() {
    while (changed.length) {
      const { root, path, before, after } = changed.pop();
      try { publishChecked(root, path, after, before); }
      catch { incomplete = true; }
    }
  }
  try {
    const result = withEvolutionWriteTransaction(db => {
      if (incomplete) throw conflict();
      const row = db.prepare("SELECT * FROM evolution_inbox WHERE id=? AND status='pending'").get(proposal.id);
      if (!row || row.target_kind !== proposal.targetKind || row.workspace_hash !== proposal.workspaceHash ||
          row.title !== proposal.title || row.created_ms !== proposal.createdMs ||
          !isDeepStrictEqual(JSON.parse(row.draft_payload_json), proposal.draftPayload) ||
          !isDeepStrictEqual(JSON.parse(row.evidence_json), proposal.evidence)) throw conflict();
      let memoryId;
      if (memory) {
        const input = normalizeMemoryWrite(memory);
        if (!input || (proposal.evidence.source === 'evolve_report' && findMemoryUniqueKeyOwnerInTx(db, input))) {
          throw failure('duplicate_title', '已有同名共享记忆，请核对原件，不会自动覆盖');
        }
        try { memoryId = upsertNormalizedMemoryInTx(db, input, false, now).id; }
        catch { throw failure('upsert_failed', '共享记忆写入失败，原件已保留'); }
        if (!memoryId) throw failure('upsert_failed', '共享记忆写入失败');
      }
      const decision = db.prepare("UPDATE evolution_inbox SET status='approved', decided_ms=? WHERE id=? AND status='pending'")
        .run(now, proposal.id);
      if (decision.changes !== 1) throw conflict();
      const write = (root, path, before, content) => {
        const after = Buffer.from(content);
        publishChecked(root, path, before, after);
        changed.push({ root, path, before, after });
      };
      publish(write);
      for (const { root, path, after } of changed) expectBytes(root, path, after);
      return { ok: true, memoryId };
    }, { dataDir, now, onRollback: undo });
    return result.skipped ? failure('exclusive_lock', '演进库正在维护，请稍后重试') : result.value;
  } catch (err) {
    if (incomplete) return failure('recovery_required', '提交失败且文件已变化，已停止回写，请核对原件与收件箱');
    return err?.ok === false && err.reason ? err : failure('decide_failed', '文件与审批未能一同提交，未批准提案');
  }
}
