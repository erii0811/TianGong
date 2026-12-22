// Role requests can arrive while the workspace writer is waiting for a model.
// Serialize only the short state commit, never take the writer's lock away.
import { roleReviewWarning } from './doctor.mjs';
import { validHandoffRule } from './instruction.mjs';
import { closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { EXIT_CODES, RUN_STATES } from './constants.mjs';
import { clampContractToPolicy } from './contract.mjs';
import { getLockPath, readLock } from './lock.mjs';
import { readJsonSafe, realpathWithParent } from './path-utils.mjs';
import { appendAuditEvent, getRunDir, isTrustedEntry, readRoundReceipt, readRunContract, readRunState, readVerdict } from './store.mjs';
import { digest, requireCheck, worktreeOwner } from './worktree.mjs';
import { evaluateIndependentReviews, validateReviewContract } from './review.mjs';

export function initialRoles(raw, contract, policy) {
  if (!contract.roleVersion) return {};
  const source = field => Object.hasOwn(raw, field) ? 'task' : 'settings';
  return {
    roleVersion: 1, roleRevision: 0, roleChanges: [],
    handoffRule: contract.handoffRule || null, failureStreak: 0, openIssueCount: 0,
    executor: contract.executor, nextExecutor: null, reviewer: contract.reviewer,
    roleSource: { executor: source('executor'), reviewer: source('reviewer') },
    roleDefaults: { executor: policy.defaultExecutor, reviewer: policy.defaultReviewer },
  };
}

export function requiredReviewers(state) {
  const authors = new Set(state.rounds.filter(r => r.wrote).map(r => r.executor));
  if (authors.size > 1 || state.reviewer === 'dual') return ['gemini', 'gpt'];
  const automatic = authors.has('gemini') || (!authors.size && state.executor === 'gemini') ? 'gpt' : 'gemini';
  const selected = state.reviewer === 'auto' ? automatic : state.reviewer;
  // A new patch clears the old finding only after a fresh review by its source.
  // Renaming the reviewer and making an unrelated edit must not remove it.
  const objectors = Object.values(state.blockedPatches || {}).flatMap(items => items.flatMap(i => i.providers));
  return [...new Set([selected, ...objectors])];
}

export function resetReviews(state) {
  state.reviewStatus = Object.fromEntries(requiredReviewers(state).map(p => [p, 'pending']));
  if (state.openIssueCount) {
    for (const issue of state.reviewBlocks?.issues || []) for (const p of issue.providers) state.reviewStatus[p] = 'failed';
  }
}

export function withRoleLock(runDir, fn) {
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, 'roles.lock');
  let fd;
  // No async calls in the critical section. On an interrupted write, fail closed.
  for (let n = 0; n < 100; n++) {
    try { fd = openSync(path, 'wx'); break; }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  requireCheck(fd !== undefined, 'role_update_busy');
  try { return fn(); }
  finally { closeSync(fd); unlinkSync(path); }
}

export function commitRoleState(dataDir, state, write) {
  const path = getRunDir(dataDir, state.wsHash, state.runId);
  return withRoleLock(path, () => {
    const saved = readRunState(dataDir, state.wsHash, state.runId);
    if (saved?.roleRevision > state.roleRevision) {
      requireCheck(saved.currentRound === state.currentRound && saved.state === RUN_STATES.RUNNING, 'role_request_stale');
      for (const k of ['nextExecutor','reviewer','roleChanges','roleRevision','failureStreak','handoffRule','reviewWarning']) state[k] = saved[k];
      resetReviews(state);
    }
    write();
  });
}

export function validateOwner(ctx, opts, d) {
  const { state, contract, dataDir, wsHash, runId } = ctx;
  requireCheck(contract?.roleVersion === 1 && state.roleVersion === 1 && state.workspaceMode === 'worktree'
    && state.wsHash === wsHash && contract.workspace === state.workspace && runId === contract.runId
    && runId === state.runId && state.conversationId === contract.conversationId
    && opts.workspace && !relative(realpathWithParent(opts.workspace), contract.workspace)
    && opts.conversationId && opts.conversationId === state.conversationId
    && (!d.hostConversationId || d.hostConversationId === state.conversationId)
    && d.workspaceKey(contract.workspace) === wsHash, 'role_owner_mismatch');
  requireCheck(isTrustedEntry(dataDir, wsHash), 'workspace_untrusted');
  const owner = worktreeOwner(dataDir, wsHash);
  requireCheck(owner?.runId === runId && owner.contractDigest === digest(contract), 'worktree_owner_mismatch');
  requireCheck(opts.round === state.currentRound && opts.round > 0, 'role_request_stale');
}

// Replay every ordered request. In particular, deleting the display field or
// editing the last reviewer cannot weaken a previously frozen dual requirement.
const changeKey = (runId, round, index, executor, reviewer, rule) =>
  digest([runId, round, index, executor, reviewer, ...(rule ? [rule] : [])]);

// Recompute the decision from the actual sequence of accepted revise verdicts.
// Count each issue separately so A → A+B → B is never three failures of A.
function transition({ rule, streak, counts, executor, next }, verdict, runId, round) {
  requireCheck(verdict?.runId === runId && verdict.round === round && verdict.decision === 'revise'
    && verdict.findings?.length, 'role_history_mismatch');
  const now = new Map();
  if (rule?.sameIssue) {
    for (const f of verdict.findings) {
      const key = digest([f.file, f.line, f.trigger.trim().replace(/\s+/g,' ')]);
      now.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const failed = rule ? (rule.sameIssue ? Math.max(...now.values()) : streak + 1) : 0;
  const automatic = Boolean(rule && failed >= rule.after && !next);
  const to = next || (automatic ? rule.to : executor);
  return { executor: to, next: null, rule: to === executor ? rule : null, streak: to === executor ? failed : 0,
    counts: now, automatic, failed };
}

export function verifyRoleChoices(state, contract, runDir) {
  requireCheck(Array.isArray(state.roleChanges) && state.roleRevision === state.roleChanges.length,
    'role_history_mismatch');
  let plan = { executor: contract.executor, next: null, rule: contract.handoffRule || null, streak: 0, counts: new Map() };
  let reviewer = contract.reviewer;
  let index = 0;
  const transferring = state.state === RUN_STATES.REVISION_REQUESTED || state.pendingGrant?.round === state.currentRound + 1;
  for (let round = 1; round <= state.currentRound; round++) {
    const row = state.rounds[round - 1];
    requireCheck((row ? row.executor : state.executor) === plan.executor, 'role_history_mismatch');
    while (state.roleChanges[index]?.round === round) {
      const change = state.roleChanges[index];
      requireCheck(change.version === index + 1 && change.key === changeKey(
        state.runId, round, index, change.executor, change.reviewer, change.handoffRule
      ) && (!change.reviewer || reviewer !== 'dual' || change.reviewer === 'dual'), 'role_history_mismatch');
      if (change.executor || change.handoffRule) {
        plan.next = change.executor && change.executor !== plan.executor ? change.executor : null;
        plan.rule = change.handoffRule || null;
        plan.streak = 0;
        plan.counts.clear();
      }
      reviewer = change.reviewer || reviewer;
      index++;
    }
    if (round < state.currentRound || transferring) {
      const verdict = readVerdict(runDir, round);
      const nextRow = state.rounds[round];
      if (nextRow?.revisionDigest) requireCheck(nextRow.revisionDigest === digest(verdict), 'role_history_mismatch');
      plan = transition(plan, verdict, state.runId, round);
    }
  }
  requireCheck(index === state.roleRevision && state.reviewer === reviewer
    && state.nextExecutor === plan.next && plan.executor === state.executor
    && digest(state.handoffRule || null) === digest(plan.rule)
    && (state.failureStreak ?? 0) === plan.streak, 'role_history_mismatch');
  return plan;
}

export function nextRoundPlan(ctx, verdict) {
  const { state, contract, runDir } = ctx;
  return transition(verifyRoleChoices(state, contract, runDir), verdict, state.runId, state.currentRound);
}

export function reviewWarning(state, policy) {
  const needBoth = requiredReviewers(state).length > 1 || state.nextExecutor || state.handoffRule;
  return roleReviewWarning({ executor: state.executor, reviewer: needBoth ? 'dual' : state.reviewer }, policy);
}

export function updateRoles(ctx, opts, d, write) {
  const { dataDir, runDir, wsHash, runId, policy } = ctx;
  const { executor, reviewer, handoffRule } = opts;
  requireCheck((executor !== undefined || reviewer !== undefined || handoffRule !== undefined)
    && (executor === undefined || ['gpt','gemini'].includes(executor))
    && (reviewer === undefined || ['gemini','gpt','dual','auto'].includes(reviewer)), 'invalid_roles');
  return withRoleLock(runDir, () => {
    const state = readRunState(dataDir, wsHash, runId);
    requireCheck(state && digest(readRunContract(runDir)) === digest(ctx.contract), 'role_owner_mismatch');
    validateOwner({ ...ctx, state }, opts, d);
    verifyRoleChoices(state, ctx.contract, runDir);
    requireCheck(handoffRule === undefined || (!executor
      && validHandoffRule(handoffRule, state.executor, ctx.contract.maxRounds - state.currentRound + 1)), 'invalid_handoff_rule');
    requireCheck(policy.roleSwitchEnabled && clampContractToPolicy(ctx.contract, policy).ok, 'role_switch_disabled');
    const lock = readLock(getLockPath(dataDir, wsHash));
    requireCheck([RUN_STATES.RUNNING, RUN_STATES.SNAPSHOTTED, RUN_STATES.IN_REVIEW].includes(state.state)
      && (!lock || (lock.runId === runId && !lock.lifecycle && state.state === RUN_STATES.RUNNING))
      && !state.applied && !state.handoffBlocked, 'role_update_busy');
    const key = changeKey(runId, state.currentRound, opts.version ?? 0, executor, reviewer, handoffRule);
    const previous = state.roleChanges.at(-1);
    const unchanged = previous?.key === key;
    if (!unchanged) {
      requireCheck((opts.version ?? 0) === state.roleRevision, 'role_request_stale');
      requireCheck(!reviewer || state.reviewer !== 'dual' || reviewer === 'dual', 'dual_review_required');
      requireCheck(!executor || executor === state.executor || state.currentRound < ctx.contract.maxRounds, 'max_rounds_reached');
      if (executor || handoffRule) {
        state.nextExecutor = executor && executor !== state.executor ? executor : null;
        state.handoffRule = handoffRule || null;
        state.failureStreak = 0;
      }
      if (reviewer && state.reviewer !== reviewer) {
        state.reviewer = reviewer;
        resetReviews(state);
        if (!state.openIssueCount && state.reason?.startsWith('independent_review_')) state.reason = 'independent_review_pending';
      }
      state.updatedAt = new Date(d.now()).toISOString();
      state.reviewWarning = reviewWarning(state, policy);
      const record = { key, version: ++state.roleRevision, round: state.currentRound, executor, reviewer, handoffRule, at: state.updatedAt };
      state.roleChanges.push(record);
      write(state);
      appendAuditEvent(runDir, { type: 'roles_requested', ...record });
    }
    return { ok: true, exitCode: EXIT_CODES.OK, runId, round: state.currentRound, unchanged,
      handoffRule: state.handoffRule, reviewWarning: state.reviewWarning, version: state.roleRevision, executor: state.executor, nextExecutor: state.nextExecutor, reviewer: state.reviewer };
  });
}

// Validate the entire chain, including rounds whose changes were subsequently
// removed. A display label or an editable last-round summary is insufficient.
export function verifyRoundHistory({ state, contract, runDir }) {
  if (!contract.roleVersion && !state.roleVersion) return;
  requireCheck(contract.roleVersion === 1 && state.roleVersion === 1 && !state.handoffBlocked
    && state.rounds.length === state.currentRound && state.currentRound > 0, 'handoff_unverified');
  verifyRoleChoices(state, contract, runDir);
  const ids = new Set([digest(contract.conversationId)]);
  let before = state.initialFingerprint;
  for (const [index, entry] of state.rounds.entries()) {
    const round = index + 1;
    const receipt = readRoundReceipt(runDir, round);
    const scan = readJsonSafe(join(runDir, 'round-' + round + '-worktree.json')).value;
    requireCheck(entry.round === round && entry.stopped === true && entry.handedBackAt === receipt?.completedAt
      && entry.baseCommit === state.baseCommit && scan?.baseCommit === entry.baseCommit && entry.before === before
      && entry.after === scan.fingerprint && digest(scan) === entry.deltaDigest
      && receipt?.runId === state.runId && receipt.round === round && receipt.beforeFingerprint === before
      && entry.receiptDigest === digest(receipt) && entry.executor === receipt.executor
      && receipt.grantDigest === entry.grantDigest && entry.grantDigest && receipt.stopped
      && entry.wrote === (receipt.changedFiles.length > 0) && digest(receipt.resolvedModel) === digest(entry.model)
      && receipt.threadId && digest(receipt.threadId) === entry.memberId && !ids.has(entry.memberId),
    'handoff_unverified');
    ids.add(entry.memberId);
    before = entry.after;
  }
  requireCheck(before === state.worktreeFingerprint && state.rounds.at(-1).receiptDigest === state.roundReceiptDigest,
    'handoff_unverified');
}

// Changed inputs are already represented by the frozen cumulative patch.
// Reading them again from the source would supply a different version.
export function reviewInputs(contract, files) {
  // Do not silently discard a distinct input on case-sensitive filesystems.
  // Ambiguous aliases must go through the same path checks as the CLI.
  const changed = new Set(files);
  return [...new Set(contract.contextFiles)].filter(path => !changed.has(path));
}

export async function checkIndependentReviews(ctx, candidate, d, base) {
  const { state, contract, policy, runId, dataDir } = ctx;
  verifyRoundHistory(ctx);
  const required = requiredReviewers(state);
  const files = candidate.changes.map(c => c.path);
  const round = state.currentRound;
  const { candidateDigest } = candidate;
  const inputs = reviewInputs(contract, files);
  requireCheck(validateReviewContract({ files, inputs, goal: 'recheck', round, runId, candidateDigest }, policy).ok,
    'invalid_review_contract');
  const query = { dataDir, workspace: contract.workspace, conversationId: contract.conversationId, runId,
    files, candidateDigest, inputs, goal: contract.goal,
    inputFingerprints: Object.fromEntries(base.filter(([p]) => inputs.includes(p)).map(([p,f]) => [p,f])),
    patchSha256: candidate.patchSha256, round, after: Date.parse(state.rounds.at(-1).handedBackAt) };
  let reports = [];
  try {
    const collected = await d.collectRunReviews?.(query);
    if (Array.isArray(collected)) reports = collected;
  } catch { /* unavailable remains pending */ }
  if (!policy.externalReviewEnabled) reports = reports.filter(r => r?.provider !== 'gpt' || r.decision === 'changes_requested');
  const excludedIds = [digest(contract.conversationId), ...state.rounds.map(r => r.memberId)];
  const result = evaluateIndependentReviews({ reports, files, candidateDigest, round, excludedIds, required });
  const history = state.blockedPatches ??= {};
  const previous = history[candidate.patchSha256] || [];
  const issues = new Map(previous.map(i => [i.key, i]));
  for (const issue of result.issues || []) {
    const providers = [...new Set([...(issues.get(issue.key)?.providers || []), ...issue.providers])];
    issues.set(issue.key, { ...issue, providers });
  }
  state.reviewBlocks = { patch: candidate.patchSha256, issues: [...issues.values()] };
  if (issues.size) history[candidate.patchSha256] = state.reviewBlocks.issues;
  state.reviewWarning = reviewWarning(state, policy);
  state.openIssueCount = issues.size;
  const blocked = new Set(state.reviewBlocks.issues.flatMap(i => i.providers));
  state.reviewStatus = Object.fromEntries([...new Set([...required, ...blocked])].map(p => [p,
    blocked.has(p) ? 'failed' : result.passed.includes(p) ? 'passed' : 'pending']));
  return blocked.size ? 'independent_review_blocked' : result.ok ? '' : 'independent_review_pending';
}
