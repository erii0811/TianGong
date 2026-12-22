/**
 * 龙骑士（Dragon Rider）独立只读复核 CLI 子模块
 */

import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { digest } from '../../packages/cat-ride-dragon/src/worktree.mjs';
import { isPathInside, sha256Buffer } from '../../packages/cat-ride-dragon/src/path-utils.mjs';
import { readRegular } from '../../packages/cat-ride-dragon/src/candidate.mjs';
import { readTrustStore } from '../../packages/cat-ride-dragon/src/store.mjs';
import {
  buildGeminiReviewPrompt,
  evaluateIndependentReviews,
  reviewSnapshot,
  runReadOnlyReview,
  validateReviewContract
} from '../../packages/cat-ride-dragon/src/review.mjs';
import { readReviewCandidate } from '../../packages/cat-ride-dragon/src/runner.mjs';
import { issueRecord } from '../core/dragon-proof.mjs';
import { dailyReviewReceipts, dailyReviewReports, dailyReviewTasks, requestDailyReview } from '../core/dragon-review.mjs';

const denied = (reason) => ({
  ok: false,
  exitCode: 4,
  status: 'advisory',
  overallStatus: 'pending',
  reason,
  message: `只读复核未获采信（${reason}），请保留待复核状态。`,
});

function freezeDeletions(dataDir, material, redact) {
  const files = material.filter((f) => f.after === null);
  if (!files.length) return {};
  const patch = files.map(({ file, before }) => {
    const lines = before.split('\n');
    if (!lines.at(-1)) lines.pop();
    return [
      `--- a/${file}`,
      '+++ /dev/null',
      `@@ -1,${lines.length} +0,0 @@`,
      ...lines.map((line) => `-${line}`),
      ...(before && !before.endsWith('\n') ? ['\\ No newline at end of file'] : []),
      '',
    ].join('\n');
  }).join('');
  if (Buffer.byteLength(patch) > 256 * 1024 || redact(patch) !== patch) {
    throw new Error('review_sensitive_or_large');
  }
  const deletionDigest = sha256Buffer(Buffer.from(patch));
  const deletionPatch = `dragon-blueprints/deleted-${deletionDigest}.patch`;
  const dir = join(dataDir, 'dragon-blueprints');
  mkdirSync(dir, { recursive: true });
  if (relative(realpathSync(dir), dir)) throw new Error('review_invalid_path');
  const filePath = join(dataDir, deletionPatch);
  try {
    writeFileSync(filePath, patch, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (sha256Buffer(readRegular(filePath).bytes) !== deletionDigest) {
    throw new Error('review_target_changed');
  }
  return { deletionDigest, deletionPatch };
}

function nativeDelegation({ dataDir, workspace, contract, material, snapshot }, redact) {
  const deleted = freezeDeletions(dataDir, material, redact);
  const geminiPrompt = buildGeminiReviewPrompt({
    ...contract,
    workspace,
    candidateDigest: snapshot,
    patchFile: deleted.deletionPatch && join(dataDir, deleted.deletionPatch),
    deletedFiles: material.filter((f) => f.after === null).map((f) => f.file),
  });
  return { geminiPrompt, proof: { ...deleted, promptDigest: digest(geminiPrompt) } };
}

// A status query never requests a reviewer, closes a task or grants writeback.
function replayDailyReview(target, contract) {
  const { workspace, conversationId } = target;
  const key = digest([...contract.files].sort());
  const task = dailyReviewTasks(target).find(t => t.key === key);
  if (!task || task.scope !== digest([contract.goal, [...contract.inputs].sort()])) return denied('review_scope_mismatch');
  const { snapshot } = reviewSnapshot({ workspace, contract });
  let receipts = [];
  try { receipts = dailyReviewReceipts(target); } catch { /* No transcript means no proof. */ }
  const reports = dailyReviewReports({ ...target, ...task, receipts });
  const result = evaluateIndependentReviews({ ...task, reports, candidateDigest: snapshot, round: contract.round,
    excludedIds: [digest(conversationId)] });
  if (reviewSnapshot({ workspace, contract }).snapshot !== snapshot) return denied('review_target_changed');
  const status = result.blocked.length ? 'changes_requested' : result.ok ? 'approved' : 'pending';
  const reviewStatus = Object.fromEntries(task.required.map(name => [name,
    result.blocked.includes(name) ? 'failed' : result.passed.includes(name) ? 'passed' : 'pending']));
  return { ok: true, exitCode: 0, status, statusScope: 'daily', overallStatus: status, reviewStatus,
    candidateDigest: snapshot, round: contract.round, findings: result.issues || [] };
}

export async function runReviewCli(opts, deps) {
  const { dataDir, workspace, conversationId, hostConversationId, appDataDir, reviewer = '' } = opts;
  if (!dataDir || !workspace || !isAbsolute(workspace) || !conversationId
      || (hostConversationId && conversationId !== hostConversationId)) {
    return denied('review_owner_mismatch');
  }
  try {
    if (relative(workspace, realpathSync(workspace)) || (existsSync(dataDir) && isPathInside(realpathSync(dataDir), workspace))) {
      return denied('review_workspace_invalid');
    }
    const effective = () => deps.resolveEffectivePolicy({ dataDir, workspace });
    const trust = () => readTrustStore(dataDir).workspaces[deps.workspaceKey(workspace)];
    const initial = await effective();
    const policy = initial.catRideDragon;
    const local = reviewer === 'gemini';
    if (!initial.globalEnabled || !policy.enabled) return denied('review_disabled');
    const grant = trust();
    if (!grant) return denied('workspace_untrusted');
    const checked = validateReviewContract(opts.contract, policy);
    if (!checked.ok) return denied(checked.reason);
    const { contract } = checked;
    if (!['', 'gpt', 'gemini', 'dual'].includes(reviewer) || (reviewer && contract.candidateDigest)) {
      return denied('invalid_daily_reviewer');
    }
    if ((reviewer || contract.candidateDigest) && !hostConversationId) return denied('review_owner_mismatch');
    const target = { ...contract, workspace, dataDir, conversationId, hostConversationId, appDataDir };
    const candidate = async () => {
      if (contract.runId) return readReviewCandidate(target, deps);
      if (contract.candidateDigest) {
        return { ok: false, reason: 'blueprint_not_supported_in_standalone' };
      }
      if (deps.isCoordinatorWriteLocked?.({ dataDir, workspaces: [workspace], conversationIds: [conversationId] })) {
        return { ok: false, reason: 'blueprint_required' };
      }
      return null;
    };
    if (opts.statusOnly && (reviewer || contract.candidateDigest || hostConversationId !== conversationId)) {
      return denied('invalid_daily_status');
    }
    const before = await candidate();
    if (before && !before.ok) return denied(before.reason || 'review_candidate_invalid');
    if (contract.runId && (!before.goal || contract.inputs.length !== before.inputs.length ||
        contract.inputs.some((file) => !before.inputs.includes(file)))) {
      return denied('review_candidate_invalid');
    }
    if (opts.statusOnly) return replayDailyReview(target, contract);
    const now = deps.now || Date.now;
    const first = now();
    const preStatus = Object.fromEntries((reviewer === 'dual' ? ['gemini', 'gpt'] : [reviewer || 'gpt']).map((name) => [name, 'pending']));
    if (!local && !policy.externalReviewEnabled) return { ...denied('review_disabled'), reviewStatus: preStatus };
    if ((await deps.checkLowQuota({ dataDir, conversationId })).blocked) return denied('low_quota');
    if (local && deps.redact(contract.goal) !== contract.goal) return denied('review_sensitive_or_large');

    const daily = !contract.candidateDigest && hostConversationId === conversationId;
    // Do not freeze a typo or an unreadable dependency into a new ledger.
    // Validate before persisting, and still capture fresh bytes for delivery.
    if (daily) reviewSnapshot({ workspace, contract });
    const request = daily ? requestDailyReview({ ...target, first, contract, reviewer }) : {};
    const { scope, reviewers } = request;
    const dual = reviewers?.length === 2;
    const reviewStatus = Object.fromEntries((reviewers || ['gpt']).map((name) => [name, 'pending']));
    if (request.locked) {
      return {
        ...denied('review_scope_locked'),
        reviewStatus,
        message: '同一文件仍有未结束的复核。请沿用原任务目标、清单和已指定的复核方。',
      };
    }
    if (local) {
      const { snapshot, material } = reviewSnapshot({ workspace, contract, includeContent: true });
      const { geminiPrompt, proof } = nativeDelegation({ dataDir, workspace, contract, material, snapshot }, deps.redact);
      const evidence = {
        version: 1,
        first,
        at: now(),
        workspace: digest(realpathSync(workspace)),
        root: digest(conversationId),
        trust: digest(grant),
        hostBound: hostConversationId === conversationId,
        target: 'daily',
        reviewer,
        reviewers,
        scope,
        runId: '',
        round: contract.round,
        candidateDigest: snapshot,
        ...proof,
        snapshot,
        files: contract.files,
        inputs: contract.inputs,
      };
      const reviewRef = digest(evidence);
      issueRecord(dataDir, 'review', reviewRef, evidence);
      return {
        ok: true,
        exitCode: 0,
        reviewRef,
        candidateDigest: snapshot,
        round: contract.round,
        status: 'awaiting_gemini',
        overallStatus: 'pending',
        reviewStatus,
        geminiPrompt,
        deletionPatch: proof.deletionPatch,
      };
    }
    const authorized = async () => {
      const current = await effective();
      const live = trust();
      return current.globalEnabled
        && digest(current.catRideDragon) === digest(policy)
        && live
        && digest(live) === digest(grant)
        && digest(await candidate()) === digest(before);
    };
    const { record, findings, material } = await runReadOnlyReview({
      workspace,
      contract,
      candidate: before,
      policy,
      authorized,
    }, deps);
    if (!await authorized() || reviewSnapshot({ workspace, contract, candidate: before }).snapshot !== record.snapshot) {
      return denied('review_target_changed');
    }
    const { geminiPrompt, proof = {} } = dual
      ? nativeDelegation({ dataDir, workspace, contract, material, snapshot: record.snapshot }, deps.redact)
      : {};
    const evidence = {
      ...record,
      ...proof,
      issues: findings,
      first,
      at: now(),
      reviewer,
      reviewers,
      scope,
      workspace: digest(realpathSync(workspace)),
      root: digest(conversationId),
      trust: digest(grant),
      hostBound: hostConversationId === conversationId,
      target: contract.runId ? 'run' : 'daily',
    };
    const reviewRef = digest(evidence);
    issueRecord(dataDir, 'review-session', record.id, reviewRef);
    issueRecord(dataDir, 'review', reviewRef, evidence);
    const approved = record.decision === 'approve';
    reviewStatus.gpt = !evidence.hostBound ? 'pending' : approved ? 'passed' : 'failed';
    return {
      ok: true,
      exitCode: 0,
      reviewRef,
      candidateDigest: record.candidateDigest,
      round: record.round,
      status: !evidence.hostBound ? 'advisory' : !approved ? 'changes_requested' : dual ? 'pending' : 'approved',
      statusScope: dual ? 'daily' : 'provider',
      overallStatus: !approved && evidence.hostBound ? 'changes_requested' : 'pending',
      reviewStatus,
      model: record.model,
      reviewedFiles: record.reviewedFiles.length,
      geminiPrompt: before?.geminiPrompt || geminiPrompt,
      deletionPatch: proof.deletionPatch,
      findings,
    };
  } catch {
    return denied('review_evidence_incomplete');
  }
}
