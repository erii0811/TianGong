// Reopen only the current, verified delivery under the existing lifecycle lock.
// Original round receipts and baselines remain immutable. The host separately
// seals the retired and replacement checkout identities for history replay.
import { existsSync, renameSync } from 'node:fs';
import { join, relative } from 'node:path';
import { buildCandidate, readRegular } from './candidate.mjs';
import { EXIT_CODES, RUN_STATES } from './constants.mjs';
import { applyUnifiedDiff } from './patch.mjs';
import { atomicWriteJsonSync, readJsonSafe, realpathWithParent } from './path-utils.mjs';
import { resetReviews, verifyRoundHistory } from './roles.mjs';
import { appendAuditEvent, readVerdict } from './store.mjs';
import { createWorktree, digest, inspectSource, inspectWorktree, requireCheck, worktreeOwner } from './worktree.mjs';
import { readTransaction, rollbackWriteback } from './writeback.mjs';

export function reopenCheckout(ctx, opts, d, { blueprintCall, persistStateAndIndex }) {
  const { state, contract, runId, runDir, dataDir, wsHash } = ctx;
  const round = state.currentRound;
  requireCheck(state.blueprint && state.roleVersion === 1 && contract.roleVersion === 1 && ctx.policy.roleSwitchEnabled
    && opts.workspace && !relative(realpathWithParent(opts.workspace), contract.workspace)
    && opts.conversationId && opts.conversationId === contract.conversationId && state.conversationId === opts.conversationId
    && (!d.hostConversationId || d.hostConversationId === opts.conversationId), 'role_owner_mismatch');
  requireCheck(opts.round === round && round > 0, 'role_request_stale');
  verifyRoundHistory(ctx);
  if (state.state === RUN_STATES.IN_REVIEW && state.reopenedRound === round) {
    inspectWorktree(ctx, { resume: true });
    return { ok: true, exitCode: EXIT_CODES.OK, runId, round, state: state.state, unchanged: true };
  }
  requireCheck(round < contract.maxRounds, 'max_rounds_reached');
  requireCheck(state.state === RUN_STATES.APPROVED && state.applied && state.sourceVerified && state.blueprintDelivery
    && state.cleanupStatus === 'cleaned', 'worktree_not_reopenable');
  const archivePath = join(runDir, 'reopen-' + round + '.json');
  const journal = join(runDir, 'writeback.json');
  const restored = join(runDir, 'reopen-' + round + '-restored.json');
  const metadata = join(runDir, 'worktree.json');
  const call = (op, target = ctx) => {
    const result = blueprintCall(d, op, target);
    requireCheck(result.ok, result.reason);
    return result;
  };
  // rollbackWriteback validates every backup and every source file *before*
  // revoking approval. A concurrent human edit must leave both untouched.
  let grant;
  const prepare = () => {
    grant = call('prepareReopen');
    if (!state.reopeningRound) {
      state.reopeningRound = round;
      state.reason = 'blueprint_reopen_pending';
      persistStateAndIndex(dataDir, state);
    }
  };
  if (!state.reopeningRound) {
    const original = readJsonSafe(metadata).value;
    const tx = readTransaction(ctx);
    requireCheck(tx.phase === 'applied' && digest(original) === state.bindingDigest, 'worktree_binding_mismatch');
    atomicWriteJsonSync(archivePath, { original, tx, delivery: state.blueprintDelivery, verdict: readVerdict(runDir, round),
      review: readJsonSafe(join(runDir, 'writeback-review.json')).value,
      verification: readJsonSafe(join(runDir, 'source-verification.json')).value });
  }
  const archive = readJsonSafe(archivePath).value;
  requireCheck(archive?.delivery === state.blueprintDelivery && archive.tx.candidateDigest === state.writebackDigest
    && digest(archive.original) === state.bindingDigest, 'worktree_binding_mismatch');
  const tx = existsSync(journal) ? readTransaction(ctx) : readJsonSafe(restored).value;
  if (tx?.phase !== 'restored') {
    const undo = rollbackWriteback(ctx, ctx.authorize, prepare);
    requireCheck(!undo.partialFiles.length, 'worktree_restore_incomplete');
  } else {
    requireCheck(state.reopeningRound === round && tx.id === archive.tx.id, 'worktree_journal_mismatch');
    prepare();
  }
  ctx.authorize();
  const patch = readRegular(join(runDir, 'round-' + round + '-candidate.patch'));
  requireCheck(patch.bytes && patch.fingerprint === grant.patchFingerprint, 'worktree_file_changed');
  // A retry may see a newly registered, clean checkout or the exact original
  // candidate. Never overwrite an intermediate or manually edited tree.
  if (!worktreeOwner(dataDir, wsHash)) {
    inspectSource(ctx, new Set());
    const next = createWorktree(ctx);
    requireCheck(next.fingerprint === state.initialFingerprint, 'worktree_source_changed');
  }
  const current = readJsonSafe(metadata).value;
  for (const key of ['sourceIdentity', 'sourceParents', 'contractDigest', 'base']) {
    requireCheck(digest(archive.original[key]) === digest(current[key]), 'worktree_source_changed');
  }
  const next = { ...state, bindingDigest: digest(current), cleanupStatus: 'retained', reopenedRound: round,
    state: RUN_STATES.IN_REVIEW, applied: false, sourceVerified: false, reason: 'blueprint_repair_required',
    updatedAt: new Date(d.now()).toISOString() };
  for (const key of ['reopeningRound','blueprintDelivery','blueprintHandoff','appliedAt','approvedAt',
    'writebackDigest','verificationDigest','reviewerRef']) delete next[key];
  resetReviews(next);
  const resumed = { ...ctx, state: next };
  const start = inspectWorktree(resumed, { afterRun: true, resume: true });
  if (start.fingerprint === state.initialFingerprint) {
    ctx.authorize();
    requireCheck(applyUnifiedDiff({ patchText: patch.bytes.toString('utf8'), workspace: start.root,
      writeScopes: contract.writeScopes, extraDenyReadGlobs: ctx.globs, gitBin: ctx.gitBin, strict: true }).ok,
    'worktree_patch_conflict');
  }
  const candidate = buildCandidate(resumed, inspectWorktree(resumed, { resume: true }));
  requireCheck(candidate.candidateDigest === state.writebackDigest && candidate.patch === patch.bytes.toString('utf8'),
    'worktree_restore_mismatch');
  inspectSource(resumed, new Set());
  ctx.authorize();
  call('reopened', resumed);
  if (existsSync(journal)) renameSync(journal, restored);
  persistStateAndIndex(dataDir, next);
  appendAuditEvent(runDir, { type: 'blueprint_reopened', round, deliveryRef: state.blueprintDelivery,
    candidateDigest: candidate.candidateDigest });
  return { ok: true, exitCode: EXIT_CODES.OK, runId, round, state: next.state, candidateDigest: candidate.candidateDigest };
}
