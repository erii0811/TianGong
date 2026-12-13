/**
 * 规则补丁审批与可恢复执行。收件箱处置和持久队列一起提交。执行前另记操作意图，
 * 受管原件先备份。提交档位、修订及最终状态的事务中最后一步才替换文件。
 * 若改名后进程中断，下次只在已记录意图且目标逐字节符合批准结果时补记，绝不盲目重放。
 */
import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import { withFileLockSync } from './atomic-fs.mjs';
import { parseCheckedJson } from './checked-json.mjs';
import {
  insertMemoryEventInTx, insertMemoryRevisionInTx, markRevisionRolledBackInTx, openEvolutionDb,
  readMemorySnapshotInTx, withEvolutionWriteTransaction, writeMemoryHealthInTx
} from './evolution-store.mjs';
import { evaluateHostCacheState } from './host-cache-state.mjs';
import { flushMemoryHealthIndexes, isMemoryHealthFileCurrent } from './memory-service.mjs';
import {
  GLOBAL_TEMPLATE, PATCH_NOTICE, PatchError, backupOriginal, backupPath, buildPatch, changeFile, check,
  destinations, digest, guardFile, readPatchFile, validateRulePatchDraft
} from './rule-patch-files.mjs';
import { residentPathKey } from './rule-file.mjs';
import { loadSettings } from './settings.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';

export { validateRulePatchDraft };

const DDL = `
  CREATE TABLE IF NOT EXISTS rule_patch_jobs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, proposal_id INTEGER NOT NULL UNIQUE, target_hash TEXT NOT NULL,
    status TEXT NOT NULL, approval_hash TEXT NOT NULL, plan_json TEXT NOT NULL, intent INTEGER NOT NULL DEFAULT 0,
    revision_id INTEGER NOT NULL DEFAULT 0, undo_revision_id INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '', created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rule_patch_target ON rule_patch_jobs(target_hash, seq DESC);
  CREATE INDEX IF NOT EXISTS idx_rule_patch_queue ON rule_patch_jobs(status, updated_ms);
  CREATE TABLE IF NOT EXISTS rule_patch_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, proposal_id INTEGER NOT NULL, ts INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT NOT NULL, immediate INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rule_patch_events ON rule_patch_events(proposal_id, id);
`;

const hasQueue = db => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rule_patch_jobs'").get();
const nowOf = opts => Number.isSafeInteger(opts.now) && opts.now > 0 ? opts.now : Date.now();
const keyFor = path => digest(residentPathKey(path));
const hashOf = object => digest(JSON.stringify(object));
const activeStatus = plan => plan.target === 'plugin' ? 'exported' : 'applied';
const pending = row => ['queued', 'undo_queued'].includes(row.status);

function failure(err) {
  return err instanceof PatchError
    ? { ok: false, reason: err.reason, error: err.message }
    : { ok: false, reason: 'patch_unavailable', error: '无法安全处理规则补丁。请查看队列状态并检查文件和数据库。' };
}

function read(opts, fn) {
  const db = openEvolutionDb({ dataDir: opts.dataDir, readOnly: true });
  check(db, 'missing_database', '演进库不可读。');
  try { return fn(db); } finally { db.close(); }
}

function write(opts, fn) {
  const tx = withEvolutionWriteTransaction(fn, { dataDir: opts.dataDir, now: nowOf(opts), skipIfLocked: opts.skipIfLocked });
  check(!tx.skipped, 'exclusive_lock', '演进库正在维护，请稍后重试。');
  return tx.value;
}

function idOf(opts) {
  check(Number.isSafeInteger(opts.proposalId) && opts.proposalId > 0, 'invalid_id', '规则补丁编号无效。');
  return opts.proposalId;
}

function proposal(db, opts, status) {
  const row = db.prepare("SELECT * FROM evolution_inbox WHERE id=? AND target_kind='rule_patch' AND status=?")
    .get(idOf(opts), status);
  check(row, 'proposal_changed', '提案不存在或状态已变化。');
  let draft;
  try { draft = validateRulePatchDraft(parseCheckedJson(row.draft_payload_json)); } catch { /* 草案损坏 */ }
  check(draft?.ok, 'invalid_draft', draft?.reason || '规则补丁草案无效或含敏感内容。');
  const stamp = hashOf([row.id, row.created_ms, row.title, row.workspace_hash, row.rationale,
    row.evidence_json, row.draft_payload_json, row.dedupe_key]);
  return { draft: draft.value, workspaceHash: row.workspace_hash, stamp };
}

function memoryFor(db, ref, opts, undo = false) {
  if (!ref.memoryId) return null;
  const mem = readMemorySnapshotInTx(db, ref.memoryId);
  const match = ref.target === 'global' ? mem?.scope === 'global'
    : mem?.scope === 'project_private' && mem.workspaceHash === ref.workspaceHash;
  check(match && mem.sourceType === 'native' && mem.status === 'active' &&
    (undo ? mem.tier === 'T4' : ['T0', 'T1', 'T2'].includes(mem.tier) && mem.health !== 'conflicted') &&
    isMemoryHealthFileCurrent(db, mem, opts),
  'memory_changed', '关联记忆不属于目标作用域、已进入硬档、已暂停或内容有变化。');
  return mem;
}

function memoryStamp(mem) {
  return mem ? hashOf([mem.id, mem.createdMs, mem.scope, mem.workspaceHash, mem.sourceType, mem.tier, mem.title,
    mem.body, mem.why, mem.howToApply, mem.filePath, mem.contentHash, mem.hosts]) : '';
}

function decode(row) {
  check(row && digest(row.plan_json) === row.approval_hash, 'plan_changed', '规则审批记录已损坏，请核对原件。');
  const plan = parseCheckedJson(row.plan_json);
  check(plan.proposalId === row.proposal_id && Object.hasOwn(PATCH_NOTICE, plan.target) &&
    row.target_hash === keyFor(plan.outputPath || plan.path), 'plan_changed', '规则审批目标不一致。');
  return plan;
}

function job(db, opts, fromPanel = false) {
  const row = hasQueue(db) && db.prepare('SELECT * FROM rule_patch_jobs WHERE proposal_id=?').get(idOf(opts));
  check(row, 'missing_patch', '未找到已审批的补丁。');
  if (fromPanel) {
    check((opts.expectedStatus === undefined || opts.expectedStatus === row.status) &&
      (opts.approvalHash === undefined || opts.approvalHash === row.approval_hash),
    'patch_changed', '补丁状态或内容已改变，请刷新记录。');
  }
  return { row, plan: decode(row) };
}

function view(plan, approvalHash) {
  const { proposalId, target, path, outputPath, diff, memoryId, workspaceHash } = plan;
  return {
    ok: true, proposalId, target, path, outputPath, diff, approvalHash, memoryId, workspaceHash,
    ...(memoryId ? { fromTier: plan.priorTier, toTier: 'T4' } : {}),
    requiresProjectConfirmation: target === 'project', notice: PATCH_NOTICE[target]
  };
}

function describe(db, row) {
  const plan = decode(row);
  const history = db.prepare(
    'SELECT ts, status, reason, immediate FROM rule_patch_events WHERE proposal_id=? ORDER BY id DESC LIMIT 50'
  ).all(row.proposal_id).reverse();
  return {
    ...view(plan, row.approval_hash), status: row.status, reason: row.reason, history,
    createdMs: row.created_ms, updatedMs: row.updated_ms, revisionId: row.revision_id, undoRevisionId: row.undo_revision_id,
    queued: pending(row)
  };
}

function event(db, id, status, reason, opts) {
  db.prepare('INSERT INTO rule_patch_events(proposal_id,ts,status,reason,immediate) VALUES (?,?,?,?,?)')
    .run(id, nowOf(opts), status, reason, opts.immediate === true ? 1 : 0);
}

function transition(db, row, status, reason, opts, intent = 0) {
  db.prepare('UPDATE rule_patch_jobs SET status=?, reason=?, intent=?, updated_ms=? WHERE proposal_id=?')
    .run(status, reason, intent, nowOf(opts), row.proposal_id);
  if (status !== row.status || reason !== row.reason || intent !== row.intent) {
    event(db, row.proposal_id, status, reason, opts);
  }
  return describe(db, job(db, opts).row);
}

function assertOwner(db, path, source, target, undoId = 0) {
  const latest = hasQueue(db) && db.prepare(
    "SELECT * FROM rule_patch_jobs WHERE target_hash=? AND status IN ('applied','undo_queued','undo_conflict','exported') ORDER BY seq DESC LIMIT 1"
  ).get(keyFor(path));
  if (latest) {
    const owner = decode(latest);
    check(owner.afterHash === source.hash && (!undoId || latest.proposal_id === undoId),
      'file_changed', '原件有手工改动或较新的补丁，请先核实并按相反顺序撤销。');
  } else {
    check(!undoId && (!source.hash || (target === 'global' && source.text === GLOBAL_TEMPLATE)),
      'unmanaged_file', '目标是未经天工登记的原件，不能接管。可改为只读修订建议。');
  }
}

function makePlan(db, opts) {
  const { draft, workspaceHash, stamp } = proposal(db, opts, 'pending');
  const proposalId = idOf(opts);
  const location = destinations(draft.target, proposalId, workspaceHash, opts);
  const patch = buildPatch(draft, location);
  if (location.outputPath === location.path) assertOwner(db, location.path, patch.source, draft.target);
  const mem = memoryFor(db, { ...draft, workspaceHash }, opts);
  return {
    proposalId, target: draft.target, ...location, workspaceHash, stamp,
    sourceHash: patch.sourceHash, beforeHash: patch.beforeHash, afterHash: patch.afterHash, diff: patch.diff,
    memoryId: draft.memoryId || 0, memoryStamp: memoryStamp(mem), priorTier: mem?.tier || '', memoryCreatedMs: mem?.createdMs || 0
  };
}

function confirm(plan, opts) {
  check(plan.target !== 'project' || opts.confirmProject === true, 'confirmation_required', '请再次确认项目文件的改动。');
}

function assertVacant(db, plan) {
  if (!plan.outputPath) return;
  const busy = db.prepare("SELECT 1 FROM rule_patch_jobs WHERE target_hash=? AND status IN ('queued','undo_queued')")
    .get(keyFor(plan.outputPath));
  check(!busy, 'patch_pending', '同一规则文件仍有待执行的补丁，请完成或取消后再预览。');
}

export function previewRulePatch(opts = {}) {
  try {
    return read(opts, db => {
      const plan = makePlan(db, opts);
      return view(plan, hashOf(plan));
    });
  } catch (err) { return failure(err); }
}

export function listRulePatches(opts = {}) {
  try {
    return read(opts, db => {
      if (!hasQueue(db)) return [];
      const rows = opts.proposalId !== undefined
        ? db.prepare('SELECT * FROM rule_patch_jobs WHERE proposal_id=?').all(idOf(opts))
        : db.prepare('SELECT * FROM rule_patch_jobs ORDER BY updated_ms DESC, seq DESC LIMIT ?')
          .all(Number.isSafeInteger(opts.limit) && opts.limit > 0 ? Math.min(500, opts.limit) : 100);
      return rows.map(row => {
        try { return describe(db, row); }
        catch { return { ok: false, proposalId: row.proposal_id, status: 'conflict', reason: 'plan_changed' }; }
      });
    });
  } catch { return []; }
}

export function approveRulePatch(opts = {}) {
  try {
    const accepted = write(opts, db => {
      db.exec(DDL);
      const plan = makePlan(db, opts);
      const hash = hashOf(plan);
      check(hash === opts.approvalHash, 'preview_changed', '目标、差异或关联记忆已变化，请重新预览后批准。');
      confirm(plan, opts);
      assertVacant(db, plan);
      const ts = nowOf(opts);
      const status = plan.outputPath ? 'queued' : 'suggested';
      const decided = db.prepare("UPDATE evolution_inbox SET status='approved', decided_ms=? WHERE id=? AND status='pending'")
        .run(ts, plan.proposalId);
      check(decided.changes === 1, 'proposal_changed', '提案已处理。');
      db.prepare('INSERT INTO rule_patch_jobs(proposal_id,target_hash,status,approval_hash,plan_json,created_ms,updated_ms) VALUES (?,?,?,?,?,?,?)')
        .run(plan.proposalId, keyFor(plan.outputPath || plan.path), status, hash, JSON.stringify(plan), ts, ts);
      event(db, plan.proposalId, status, '', opts);
      return describe(db, job(db, opts).row);
    });
    return accepted.queued ? execute(opts, 'queued') : accepted;
  } catch (err) { return failure(err); }
}

export function undoRulePatch(opts = {}) {
  try {
    write(opts, db => {
      const { row, plan } = job(db, opts, true);
      check([activeStatus(plan), 'undo_conflict'].includes(row.status), 'not_applied', '补丁尚未落地或已撤销。');
      confirm(plan, opts);
      assertVacant(db, plan);
      transition(db, row, 'undo_queued', '', opts);
    });
    return execute(opts, 'undo_queued');
  } catch (err) { return failure(err); }
}

// 一次立即执行只用于本次调用，绝不写进下次自动重试的许可。
export function applyPendingRulePatchNow(opts = {}) {
  try {
    const status = read(opts, db => {
      const { row, plan } = job(db, opts, true);
      check(pending(row), 'not_pending', '补丁不在队列中。');
      confirm(plan, opts);
      return row.status;
    });
    return execute({ ...opts, immediate: true }, status);
  } catch (err) { return failure(err); }
}

export function cancelPendingRulePatch(opts = {}) {
  try {
    return write(opts, db => {
      const { row, plan } = job(db, opts, true);
      check(pending(row), 'not_pending', '补丁不在队列中。');
      if (row.intent) {
        verifyLocation(plan, opts);
        const expected = row.status === 'queued' ? plan.beforeHash : plan.afterHash;
        check(readPatchFile(plan.outputPath).hash === expected, 'recovery_required', '写入结果尚待核对，请先恢复队列。');
      }
      return transition(db, row, row.status === 'queued' ? 'cancelled' : activeStatus(plan), 'cancelled', opts);
    });
  } catch (err) { return failure(err); }
}

export function processPendingRulePatches(opts = {}) {
  try {
    const rows = read(opts, db => hasQueue(db)
      ? db.prepare("SELECT proposal_id,status FROM rule_patch_jobs WHERE status IN ('queued','undo_queued') ORDER BY updated_ms,seq LIMIT 16").all()
      : []);
    const results = rows.map(row => execute({ ...opts, proposalId: row.proposal_id, immediate: false }, row.status));
    return { ok: results.every(r => r.ok), results };
  } catch (err) { return { ...failure(err), results: [] }; }
}

function verifyLocation(plan, opts) {
  const location = destinations(plan.target, plan.proposalId, plan.workspaceHash, { ...opts, workspaceRoot: plan.root });
  check(location.outputPath && plan.outputPath === location.outputPath && plan.path === location.path,
    'path_changed', '受管文件路径已变化，拒绝重定向写入。');
  return location;
}

function ensureCold(opts, plan) {
  if (opts.immediate === true || plan.target === 'plugin') return;
  let reason;
  try {
    const settings = opts.settings || loadSettings({ dataDir: opts.dataDir, throwOnIoError: true });
    const state = (opts.cacheStateFn || evaluateHostCacheState)({ appDataDir: opts.appDataDir, settings, now: nowOf(opts) });
    if (state?.cold === true) return;
    reason = ['warm', 'running'].includes(state?.reason) ? state.reason : 'read_failed';
  } catch { reason = 'read_failed'; }
  throw new PatchError(reason, '宿主仍有热缓存或无法确认缓存状态，已保留在队列。');
}

function verifyMemory(db, plan, opts, undo) {
  const mem = memoryFor(db, plan, opts, undo);
  check(!mem || (undo ? mem.createdMs === plan.memoryCreatedMs : memoryStamp(mem) === plan.memoryStamp),
    'memory_changed', '关联记忆已经变化，请重新核对。');
  return mem;
}

function recordTier(db, row, plan, opts, mem, undo) {
  if (!mem) return;
  const now = nowOf(opts);
  const tier = undo ? plan.priorTier : 'T4';
  check(!undo || (['T0', 'T1', 'T2'].includes(tier) && db.prepare(
    "SELECT 1 FROM memory_revisions WHERE id=? AND memory_id=? AND action='rule_patch' AND rolled_back_ms IS NULL"
  ).get(row.revision_id, mem.id) && markRevisionRolledBackInTx(db, row.revision_id, now)),
  'revision_changed', '原升档修订已变化，无法安全撤销。');
  const after = writeMemoryHealthInTx(db, mem, { ...mem, tier }, { now });
  const action = undo ? 'rule_patch_undo' : 'rule_patch';
  const evidence = { proposalId: plan.proposalId, target: plan.target, approvalHash: row.approval_hash };
  const id = insertMemoryRevisionInTx(db, {
    memoryId: mem.id, action, actor: 'approval', reason: undo ? '撤销常驻规则补丁' : '批准常驻规则补丁',
    before: mem, after, evidence, now
  });
  insertMemoryEventInTx(db, {
    memoryId: mem.id, eventType: action, channel: 'rule_patch', workspaceHash: mem.workspaceHash, detail: { ...evidence, revisionId: id }
  }, { now });
  const column = undo ? 'undo_revision_id' : 'revision_id';
  db.prepare('UPDATE rule_patch_jobs SET ' + column + '=? WHERE proposal_id=?').run(id, plan.proposalId);
}

// 每次尝试都从收件箱和原件重建实际写入内容，不执行外部传入或记录里拼出的任意文件操作。
function prepareFile(db, row, plan, opts, undo) {
  const location = verifyLocation(plan, opts);
  const { draft, stamp } = proposal(db, opts, 'approved');
  check(stamp === plan.stamp, 'proposal_changed', '提案已变化。');
  const current = readPatchFile(plan.outputPath);
  const expected = undo ? plan.afterHash : plan.beforeHash;
  const finalHash = undo ? plan.beforeHash : plan.afterHash;
  if (row.intent && current.hash === finalHash) return { recovered: true, expected, finalHash };
  check(current.hash === expected, 'file_changed', '规则文件已变化，请核对原件。');
  assertOwner(db, plan.outputPath, current, plan.target, undo ? plan.proposalId : 0);
  if (undo) {
    if (!plan.beforeHash) return { expected, finalHash, text: null };
    const saved = readPatchFile(backupPath(plan, row.approval_hash, opts));
    check(saved.hash === finalHash, 'backup_changed', '原件备份缺失或已变化，不能撤销。');
    return { expected, finalHash, text: saved.text };
  }
  const built = buildPatch(draft, location);
  check(built.sourceHash === plan.sourceHash && built.afterHash === plan.afterHash && built.diff === plan.diff,
    'file_changed', '实际差异与已批准版本不一致。');
  backupOriginal(plan, row.approval_hash, current.text, opts);
  return { expected, finalHash, text: built.output };
}

function execute(opts, status) {
  const undo = status === 'undo_queued';
  let attempt = 0, published = false;
  try {
    const prepared = write(opts, db => {
      const { row, plan } = job(db, opts);
      if (row.status !== status) return { result: describe(db, row) };
      if (!row.intent) ensureCold(opts, plan);
      verifyMemory(db, plan, opts, undo);
      const file = prepareFile(db, row, plan, opts, undo);
      if (file.recovered) {
        published = true;
        attempt = row.intent;
      } else {
        // 并发消费者只能完成自己这一轮准备的操作，不能用前一次的立即写入许可接管后一次。
        if (row.intent) ensureCold(opts, plan);
        attempt = randomInt(1, 2 ** 46);
        transition(db, row, status, 'prepared', opts, attempt);
      }
      return { file, plan };
    });
    if (prepared.result) return prepared.result;
    const { file, plan } = prepared;
    const finish = () => write(opts, db => {
      const { row } = job(db, opts);
      if (row.status !== status || row.intent !== attempt) return describe(db, row);
      check(row.approval_hash === hashOf(plan), 'plan_changed', '批准的补丁记录已变化。');
      const mem = verifyMemory(db, plan, opts, undo);
      verifyLocation(plan, opts);
      check(proposal(db, opts, 'approved').stamp === plan.stamp, 'proposal_changed', '提案已变化。');
      const current = readPatchFile(plan.outputPath);
      const recovered = file.recovered && current.hash === file.finalHash;
      check(recovered || (!file.recovered && current.hash === file.expected), 'file_changed', '规则文件已变化。');
      if (!recovered) {
        assertOwner(db, plan.outputPath, current, plan.target, undo ? plan.proposalId : 0);
        if (plan.beforeHash) {
          check(readPatchFile(backupPath(plan, row.approval_hash, opts)).hash === plan.beforeHash,
            'backup_changed', '原件备份缺失或已变化。');
        }
      }
      recordTier(db, row, plan, opts, mem, undo);
      const result = transition(db, row, undo ? 'undone' : activeStatus(plan), recovered ? 'recovered' : '', opts);
      if (!recovered) {
        changeFile(plan.outputPath, file.expected, file.text, () => {
          if (mem) check(isMemoryHealthFileCurrent(db, mem, opts), 'memory_changed', '记忆文件有未同步的变化。');
          if (plan.target === 'plugin' && !undo) {
            check(readPatchFile(plan.path, undefined, false).hash === plan.sourceHash, 'file_changed', '插件规则已变化。');
          }
          ensureCold(opts, plan);
        });
        published = true;
      }
      return result;
    });
    let result;
    if (plan.target === 'global') {
      // 与一次性接入串行，避免首次接入和补丁同时创建全局文件。
      const lock = join(resolveTiangongHomeForData(opts), 'state', 'resident-rules.json.lock');
      guardFile(lock);
      result = withFileLockSync(lock, finish, { timeoutMs: 250 });
    } else {
      result = finish();
    }
    if (result.memoryId && !result.queued) result.indexPending = !flushMemoryHealthIndexes(opts);
    return result;
  } catch (err) {
    const error = failure(err);
    const warm = ['warm', 'running', 'read_failed'].includes(error.reason);
    try {
      return write(opts, db => {
        const { row } = job(db, opts);
        if (row.status !== status) return describe(db, row);
        if (attempt && row.intent !== attempt) return describe(db, row);
        // 临时 I/O 或提交失败保留操作意图，下轮核对原始字节后继续。内容冲突停在可见状态。
        const retry = warm || !(err instanceof PatchError);
        const next = retry ? status : undo ? 'undo_conflict' : 'conflict';
        // 最终检查转热或发布前失败时已明确没有动过文件，撤销本次操作意图。
        // 否则下次可能把用户后来创建的同内容原件误认为天工在提交前中断的产物。
        const keepIntent = retry && (published || !attempt);
        const result = transition(db, row, next, error.reason, opts, keepIntent ? row.intent : 0);
        return warm ? result : { ...result, ...error };
      });
    } catch { return { proposalId: opts.proposalId, ...error }; }
  }
}
