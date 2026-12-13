/**
 * 档位变化只在收件箱批准后生效。T3 的运行许可独立于可短暂滞后的送达索引。
 * 先使旧许可失效，提交成功后才发布新许可。若中途退出，下次维护以库内的决定为准。
 */
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { calibratedGuardPatterns, guardCalibration, guardModeAllowed } from './guard-calibration.mjs';
import { normalizeGuardPatterns, narrowCommandGuard } from './command-guard.mjs';
import { hasGuardPermit, normalizeApprovedGuard, publishGuardPermit, revokeGuardPermit } from './command-guard-permit.mjs';
import {
  insertMemoryEventInTx, insertMemoryRevisionInTx, markRevisionRolledBackInTx, openEvolutionDb,
  readMemorySnapshotInTx, withEvolutionWriteTransaction, writeMemoryHealthInTx
} from './evolution-store.mjs';
import { findCredentials, redactCredentialText } from './privacy-redact.mjs';

const GUARD = 'command_guard:';
const SEEN = 'guard_reviewed:';
const soft = new Set(['T0', 'T1', 'T2']);
const failed = (reason, error) => ({ ok: false, reason, error });
const conflict = () => failed('conflict', '记忆、提案或守卫已变化，请核对最新内容');
const validId = id => Number.isSafeInteger(id) && id > 0;
const json = text => JSON.parse(text || 'null');
const sha = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');

export function validateTierDraft(draft) {
  if (!validId(draft?.memoryId) || ![...soft, 'T3'].includes(draft.toTier) ||
      Object.keys(draft).some(k => !['memoryId', 'toTier', 'fromTier', 'reason', 'guard'].includes(k)) ||
      (draft.fromTier !== undefined && ![...soft, 'T3'].includes(draft.fromTier)) ||
      typeof draft.reason !== 'string' || !draft.reason.trim() || draft.reason.length > 600 ||
      findCredentials(draft.reason).length) {
    return failed('invalid_tier', '请指定记忆编号、目标档位和原因。常驻规则须单独预览并批准补丁。');
  }
  const value = { memoryId: draft.memoryId, toTier: draft.toTier, reason: draft.reason.trim() };
  if (draft.fromTier) value.fromTier = draft.fromTier;
  if (draft.toTier === 'T3') {
    const patterns = normalizeGuardPatterns(draft.guard?.patterns);
    if (!patterns || Object.keys(draft.guard).some(k => !['mode', 'patterns'].includes(k)) ||
        !guardModeAllowed(patterns, draft.guard.mode)) {
      return failed('guard_uncertified', '守卫未通过本版回放校验。持续拦截要求零误拦。');
    }
    value.guard = { mode: draft.guard.mode, patterns };
  } else if (draft.guard !== undefined) {
    return failed('unexpected_guard', '软档位不能启用命令守卫');
  }
  return { ok: true, value };
}

function readGuard(db, id) {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key=?').get(GUARD + id);
  return row ? normalizeApprovedGuard(json(row.value)) : null;
}

function inspect(db, proposalId) {
  if (!validId(proposalId)) return conflict();
  const item = db.prepare("SELECT * FROM evolution_inbox WHERE id=? AND status='pending' AND target_kind='tier_change'").get(proposalId);
  if (!item) return conflict();
  const checked = validateTierDraft(json(item.draft_payload_json));
  if (!checked.ok) return checked;
  const { memoryId, toTier, fromTier, guard } = checked.value;
  const m = readMemorySnapshotInTx(db, memoryId);
  if (!m || m.status !== 'active' || m.sourceType !== 'native' || m.tier === 'T4' ||
      (fromTier && m.tier !== fromTier) || (toTier === m.tier && !guard)) return conflict();
  if (m.scope !== 'global' && (m.scope !== 'project_private' || !m.workspaceHash || m.workspaceHash !== item.workspace_hash)) {
    return failed('scope_mismatch', '只允许在原项目内调整私有记忆，不能借升档改变作用域');
  }
  if (guard && (m.memoryType !== 'lesson' || m.health === 'conflicted' || !m.body.trim() ||
      (m.hosts.length && !m.hosts.includes('antigravity')))) {
    return failed('ineligible', '仅在用、适用于本宿主且无冲突的经验可以设为命令守卫');
  }
  const current = readGuard(db, m.id);
  const approvalHash = sha([proposalId, checked.value, m.id, m.createdMs, m.tier, m.scope, m.workspaceHash,
    m.title, m.body, m.memoryType, m.howToApply, m.hosts, m.contentHash, m.health, current]);
  return {
    ok: true, memory: m, draft: checked.value,
    preview: {
      ok: true, proposalId, approvalHash, memoryId: m.id, fromTier: m.tier, toTier,
      title: redactCredentialText(m.title), reason: checked.value.reason,
      scope: m.scope, workspaceHash: m.workspaceHash, guidance: redactCredentialText(m.body),
      ...(guard ? { guard, calibration: guardCalibration(guard.patterns) } : {}),
      ...(current ? { previousMode: current.mode, previousPatterns: current.patterns } : {})
    }
  };
}

export function previewTierChange({ dataDir, proposalId }) {
  let db;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return conflict();
    const result = inspect(db, proposalId);
    return result.ok ? result.preview : result;
  } catch { return conflict(); }
  finally { db?.close(); }
}

export function getGuardOptions({ dataDir, memoryId, patterns }) {
  let db;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    const m = db && validId(memoryId) && readMemorySnapshotInTx(db, memoryId);
    if (!m || m.sourceType !== 'native') return conflict();
    const guard = m.tier === 'T3' ? readGuard(db, memoryId) : null;
    const options = calibratedGuardPatterns();
    return { ok: true, guard, patterns: options, calibration: guardCalibration(patterns ?? guard?.patterns ?? options) };
  } catch { return conflict(); }
  finally { db?.close(); }
}

function record(db, before, tier, next, { action, actor, reason, now, evidence = {} }, io) {
  const id = before.id;
  const previous = readGuard(db, id);
  if (next && (!normalizeApprovedGuard(next) || next.workspaceHash !== before.workspaceHash || tier !== 'T3')) {
    throw new Error('不支持的守卫');
  }
  if (before.tier === 'T3' || previous) io.revoke(id, previous);
  if (next) db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)').run(GUARD + id, JSON.stringify(next));
  else db.prepare('DELETE FROM schema_meta WHERE key=?').run(GUARD + id);
  const after = writeMemoryHealthInTx(db, before, { ...before, tier }, { now });
  const revisionId = insertMemoryRevisionInTx(db, {
    memoryId: id, action, actor, reason, before, after, now,
    evidence: { ...evidence, beforeGuard: previous, afterGuard: next }
  });
  const eventId = insertMemoryEventInTx(db, {
    memoryId: id, workspaceHash: before.workspaceHash, eventType: 'updated', channel: 'guard',
    detail: { action, revisionId, actor, reason, previousTier: before.tier, tier, ...evidence }
  }, { now });
  if (!revisionId || !eventId) throw new Error('档位变更未能完整记录');
  return { ok: true, memoryId: id, tier, revisionId };
}

/** 只允许在持有写锁时发布当前配置，较早的发布者不能重建已撤销的守卫。 */
export function syncGuardPermits(ctx) {
  try {
    const result = withEvolutionWriteTransaction(db => {
      let pending = 0;
      const rows = db.prepare(`
        SELECT g.key,g.value,m.status,m.tier,m.workspace_hash,m.source_type
        FROM schema_meta g LEFT JOIN project_memories m ON m.id=CAST(substr(g.key,?) AS INTEGER)
        WHERE g.key GLOB 'command_guard:*'`).all(GUARD.length + 1);
      for (const row of rows) {
        const id = Number(row.key.slice(GUARD.length));
        if (!validId(id)) continue;
        let guard;
        try { guard = normalizeApprovedGuard(json(row.value)); } catch { /* 失效时停止拦截 */ }
        const active = guard && row.status === 'active' && row.tier === 'T3' &&
          row.workspace_hash === guard.workspaceHash && row.source_type === 'native';
        if (active ? !(hasGuardPermit(id, guard, ctx) || publishGuardPermit(id, guard, ctx)) :
          !revokeGuardPermit(id, ctx)) pending++;
      }
      return pending;
    }, ctx);
    return !result.skipped && result.value === 0;
  } catch { return false; }
}

function change(ctx, fn) {
  const revoked = new Map();
  const io = {
    revoke(id, guard) {
      if (!revokeGuardPermit(id, ctx)) throw new Error('旧许可无法撤销');
      if (guard) revoked.set(id, guard);
    }
  };
  try {
    const lock = withEvolutionWriteTransaction(db => fn(db, io), {
      ...ctx, onRollback() {
        for (const [id, guard] of revoked) publishGuardPermit(id, guard, ctx);
        revoked.clear();
      }
    });
    if (lock.skipped) return failed(lock.reason, '演进库正被占用，请稍后再试');
    const result = lock.value;
    if (!result.ok) return result;
    return { ...result, permitPending: !syncGuardPermits(ctx) };
  } catch { return failed('guard_write_failed', '守卫或修订写入失败，未批准本次变更'); }
}

export function approveTierChange({ dataDir, proposalId, approvalHash, now = Date.now(), skipIfLocked = true }, isCurrent) {
  const ctx = { dataDir, now, skipIfLocked };
  return change(ctx, (db, io) => {
    const check = inspect(db, proposalId);
    if (!check.ok) return check;
    const { memory: m, draft, preview } = check;
    if (approvalHash !== preview.approvalHash || !isCurrent(db, m, ctx)) return conflict();
    const next = draft.guard ? normalizeApprovedGuard({
      ...draft.guard, guardId: randomBytes(16).toString('hex'), workspaceHash: m.workspaceHash,
      version: preview.calibration.version, digest: preview.calibration.digest
    }) : null;
    if (draft.guard && !next) return conflict();
    const result = record(db, m, draft.toTier, next, {
      action: 'tier_change', actor: 'approval', reason: draft.reason, now, evidence: { proposalId }
    }, io);
    if (db.prepare("UPDATE evolution_inbox SET status='approved',decided_ms=? WHERE id=? AND status='pending'")
      .run(now, proposalId).changes !== 1) throw new Error('提案已变化');
    return result;
  });
}

export function rollbackTierChange(rev, ctx, isCurrent) {
  const now = Number(ctx.now || Date.now());
  return change({ ...ctx, now }, (db, io) => {
    const current = readMemorySnapshotInTx(db, rev.memoryId);
    const expected = rev.after;
    if (!current || !rev.before || !expected || current.status !== 'active' ||
        ['id','sourceType','scope','workspaceHash','title','body','contentHash','tier'].some(k => current[k] !== expected[k]) ||
        !isDeepStrictEqual(readGuard(db, current.id), rev.evidence?.afterGuard || null) || !isCurrent(db, current, ctx)) return conflict();
    const next = rev.evidence?.beforeGuard ? normalizeApprovedGuard(rev.evidence.beforeGuard) : null;
    if (rev.before.tier === 'T3' && (!next || current.health === 'conflicted')) return conflict();
    if (!markRevisionRolledBackInTx(db, rev.id, now)) return conflict();
    return record(db, current, rev.before.tier, next, {
      action: 'tier_rollback', actor: 'panel', reason: '还原档位修订 #' + rev.id, now, evidence: { rollbackOf: rev.id }
    }, io);
  });
}

/** 已核实的误拦只对完全相同的工作区、目录和命令收窄。撤销后不会因同一条证据反复生效。 */
export function applyGuardCorrections({ dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  return change({ dataDir, now, skipIfLocked }, (db, io) => {
    const result = [];
    const ids = db.prepare("SELECT id FROM project_memories WHERE tier='T3' AND status='active' AND source_type='native'").all();
    for (const { id } of ids) {
      const m = readMemorySnapshotInTx(db, id);
      const guard = readGuard(db, id);
      if (!guard) continue;
      const at = Number(db.prepare('SELECT value FROM schema_meta WHERE key=?').get(SEEN + id)?.value || 0);
      const events = db.prepare(`SELECT id, detail_json FROM memory_events
        WHERE memory_id=? AND event_type='guard_false_block' AND id>? AND ts<=? ORDER BY id LIMIT 256`).all(id, at, now);
      let next = guard;
      const eventIds = [];
      for (const e of events) {
        const update = narrowCommandGuard(next, { eventType: 'guard_false_block', detail: json(e.detail_json) });
        if (update) { next = update; eventIds.push(e.id); }
      }
      if (events.length) db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)').run(SEEN + id, String(events.at(-1).id));
      if (eventIds.length) result.push(record(db, m, m.tier, next, {
        actor: 'auto', action: 'guard_narrow', now, evidence: { eventIds },
        reason: '按已确认的误拦收窄 ' + eventIds.length + ' 个命令上下文'
      }, io));
    }
    return { ok: true, adjustments: result };
  });
}
