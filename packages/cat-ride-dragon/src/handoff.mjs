// Both sides propose a patch without write access. Only the runner replays it
// while holding the original worktree lock. Neither a prompt nor a caller's
// "stopped" flag can stand in for a completed and identified member.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyUnifiedDiff, extractUnifiedDiff, validatePatchPaths } from './patch.mjs';
import { validateTarget } from './candidate.mjs';
import { digest, requireCheck, inspectSource, inspectWorktree, checkoutGitEnv } from './worktree.mjs';
import { readJsonSafe } from './path-utils.mjs';
import { readLock, updateLockChildPid } from './lock.mjs';

export function makeGrant(ctx, model, baseline, verdict, now, packet) {
  const { state, contract } = ctx;
  const grant = {
    round: state.currentRound, executor: state.executor, model, binding: state.bindingDigest,
    contractDigest: digest(contract), before: state.worktreeFingerprint, baseline: digest(baseline),
    verdict: digest(verdict), ...(packet ? { packet } : {}), issuedAt: now, nonce: randomUUID(),
  };
  return { ...grant, challenge: digest(grant) };
}

export function verifyGrant(ctx, baseline, verdict) {
  const { state, contract } = ctx;
  const { challenge, ...grant } = state.pendingGrant || {};
  requireCheck(challenge && digest(grant) === challenge && grant.round === state.currentRound
    && grant.executor === state.executor && grant.before === state.worktreeFingerprint
    && grant.contractDigest === digest(contract) && grant.binding === state.bindingDigest
    && grant.baseline === digest(baseline) && grant.verdict === digest(verdict)
    && grant.round === state.rounds.length + 1, 'handoff_unverified');
}

export function readMemberProposal(member, { memberId, conversationId, grant, delegationPrompt, replay = false }) {
  const marker = 'M3-PATCH ' + grant.challenge;
  const assigned = member?.delegations?.[0];
  const sent = member?.receipts?.filter(r => r.name === 'send_message') || [];
  const report = sent[0];
  if (member?.descriptor?.typeName !== 'research' || member.descriptor.role !== 'M3 Engineer'
      || !assigned?.created || member.delegations.length !== 1 || assigned.report?.split(/\r?\n/)[0] !== marker
      || (!replay && grant.packet && (!delegationPrompt || assigned.report !== delegationPrompt))
      || !member.idle || (!replay && member.killed) || member.id !== digest(memberId) || member.parent !== conversationId
      || memberId === conversationId || !(assigned.at >= grant.issuedAt - 999)
      || member.models.length !== 1 || member.models[0] !== grant.model.model || !/^gemini-/i.test(member.models[0])
      || member.tools.some(t => !['read_file','list_dir','view_file','grep_search','find_by_name',
        'search_files','update_focus','send_message'].includes(t))
      || sent.length !== 1 || !report.passed || report.recipient !== digest(conversationId)
      || !(report.at >= assigned.at) || !report.report?.replaceAll('\r\n', '\n').startsWith(marker + '\n')) return null;
  return { threadId: memberId, patch: report.report.slice(marker.length).trimStart(),
    proof: digest([member.id, member.models, assigned, report]) };
}

export async function applyProposal(ctx, { d, adapter, adapterOpts, proposal, authorize, verify }) {
  const { state, contract, runDir, runId, lockPath } = ctx;
  const grant = state.pendingGrant;
  const checkLock = () => {
    const lock = readLock(lockPath);
    requireCheck(lock?.runId === runId && lock.runnerPid === process.pid
      && (!lock.childPid || !d.isProcessAlive(lock.childPid)) && !existsSync(join(runDir, 'cancel.flag')),
    'handoff_unverified');
  };
  if (state.executor === 'gpt') {
    const result = await adapter.exec({ ...adapterOpts, threadId: '', workspaceMode: 'patch-only',
      sandbox: 'read-only', disableCodexMcp: true, outputSchemaPath: '' });
    const events = result.parsedEvents;
    requireCheck(result.exitCode === 0 && !result.spawnError && !result.timedOut && !result.cancelled
      && events?.turnCompleted && !events.turnFailed && !events.fileChanges?.length && !events.malformedLines
      && events.threadId && !events.errors?.length, 'handoff_unverified');
    const patch = readFileSync(adapterOpts.outputLastMessagePath, 'utf8');
    proposal = { threadId: events.threadId, patch, proof: digest([events.threadId, grant.challenge, patch]) };
  }
  checkLock();
  requireCheck(proposal?.threadId && proposal.proof && proposal.threadId !== contract.conversationId
    && !state.rounds.some(r => r.memberId === digest(proposal.threadId)), 'handoff_unverified');
  const diff = extractUnifiedDiff(proposal.patch);
  requireCheck(diff.ok && Buffer.byteLength(diff.patch) <= 8 * 1024 * 1024, 'invalid_patch_output');
  const params = { patchText: diff.patch, workspace: adapterOpts.workspace, gitBin: ctx.gitBin,
    writeScopes: contract.writeScopes, extraDenyReadGlobs: ctx.globs, strict: true };
  const paths = validatePatchPaths(diff.patch, params);
  requireCheck(paths.ok && paths.files.length <= (contract.maxDiffFiles ?? ctx.policy.maxDiffFiles), 'invalid_patch_path');
  for (const path of paths.files) validateTarget(ctx, path);
  await authorize();
  inspectSource(ctx, new Set());
  inspectWorktree(ctx, { resume: true });
  checkLock();
  requireCheck(applyUnifiedDiff(params).ok, 'handoff_patch_conflict');
  const applied = inspectWorktree(ctx, { afterRun: true });
  const commands = [];
  for (const command of contract.verifyCommands) {
    await authorize();
    checkLock();
    const result = await verify(command, {
      workspace: applied.root, env: { ...checkoutGitEnv(), GIT_OPTIONAL_LOCKS: '0' },
      timeoutMs: Math.min(120000, contract.timeoutSec * 1000),
      onSpawn: childPid => updateLockChildPid(lockPath, { runId, childPid }),
    });
    checkLock();
    updateLockChildPid(lockPath, { runId, childPid: null });
    requireCheck(result?.command === command && Number.isInteger(result.exitCode), 'handoff_verification_interrupted');
    commands.push({ command, exitCode: result.exitCode, status: result.ok ? 'completed' : 'failed',
      output: result.outputExcerpt || '' });
  }
  await authorize();
  checkLock();
  const after = inspectWorktree(ctx, { afterRun: true });
  requireCheck(!after.busy && after.fingerprint === applied.fingerprint, 'handoff_unverified');
  inspectSource(ctx, new Set());
  return { exitCode: 0, stopped: true, proposalProof: proposal.proof,
    parsedEvents: { threadId: proposal.threadId, commandExecutions: commands, turnCompleted: true } };
}

export function roundRecord(ctx, receipt) {
  const { state, runDir } = ctx;
  const scan = readJsonSafe(join(runDir, 'round-' + receipt.round + '-worktree.json')).value;
  return {
    executor: state.executor, plannedModel: receipt.plannedModel, actualModel: receipt.actualModel,
    ...(receipt.round > 1 && { revisionDigest: state.pendingGrant.verdict }), memberId: digest(receipt.threadId), model: receipt.resolvedModel,
    baseCommit: state.baseCommit, before: receipt.beforeFingerprint, after: state.worktreeFingerprint,
    deltaDigest: digest(scan ?? null), receiptDigest: digest(receipt), handedBackAt: receipt.completedAt,
    grantDigest: receipt.grantDigest, wrote: receipt.changedFiles.length > 0, stopped: receipt.stopped,
    challenge: state.pendingGrant.challenge, issuedAt: state.pendingGrant.issuedAt,
  };
}
