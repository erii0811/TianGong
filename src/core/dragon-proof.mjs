// Host-owned records live outside both the business workspace and the executor's
// checkout. Blueprint runtime fields are locators, never author credentials.
import { mkdirSync, readFileSync, writeFileSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { getPluginDataDir } from './settings.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { getRunDir, readRoundReceipt, readRunContract, readRunState, readVerdict } from '../../packages/cat-ride-dragon/src/store.mjs';
import { isSafeRunId, isPathInside, readJsonSafe } from '../../packages/cat-ride-dragon/src/path-utils.mjs';
import { candidateId, readRegular, validateTarget } from '../../packages/cat-ride-dragon/src/candidate.mjs';
import { latestCommandReceipts } from '../../packages/cat-ride-dragon/src/command-receipts.mjs';
import { digest } from '../../packages/cat-ride-dragon/src/worktree.mjs';
import { verifyRoundHistory } from '../../packages/cat-ride-dragon/src/roles.mjs';
import { buildGeminiReviewPrompt } from '../../packages/cat-ride-dragon/src/review.mjs';
import { readMemberProposal } from '../../packages/cat-ride-dragon/src/handoff.mjs';

export function insist(condition, code = 'DRAGON_PROOF_REQUIRED') {
  if (!condition) throw new Error(code);
}

function recordPath(dataDir, type, key) {
  return join(getPluginDataDir(dataDir), 'dragon-blueprints', type + '-' + digest(key) + '.json');
}

export function readRecord(dataDir, type, key) {
  const path = recordPath(dataDir, type, key);
  const info = lstatSync(path);
  insist(info.isFile() && info.nlink === 1 && info.size <= 4 * 1024 * 1024 && !relative(realpathSync(path), path));
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function issueRecord(dataDir, type, key, value) {
  const dir = join(getPluginDataDir(dataDir), 'dragon-blueprints');
  mkdirSync(dir, { recursive: true });
  insist(!relative(realpathSync(dir), dir));
  const file = recordPath(dataDir, type, key);
  try {
    writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  insist(digest(readRecord(dataDir, type, key)) === digest(value), 'DRAGON_RECORD_CONFLICT');
}

const planKey = bp => [bp.workspaceRoot, bp.id, bp.createdAt, bp.approvalHash];

export function recordDragonApproval(bp, { dataDir }) {
  if (!bp.phases.some(p => p.stages.build.waves.some(w => w.slices.some(s => s.executor === 'catdragon')))) return true;
  try {
    insist(!isPathInside(realpathSync(getPluginDataDir(dataDir)), realpathSync(bp.workspaceRoot)), 'DRAGON_DATA_LOCATION');
    issueRecord(dataDir, 'approval', planKey(bp), planKey(bp));
    return true;
  } catch { return false; }
}

export function approvedPlan(bp, dataDir) {
  return digest(readRecord(dataDir, 'approval', planKey(bp))) === digest(planKey(bp));
}

export function reservation(bp, slice, att) {
  return {
    version: 1, plan: planKey({ ...bp, approvalHash: att.approvalHash }), attemptId: att.attemptId,
    root: att.rootConversationId, generation: att.generation,
    requestedAt: att.requestedAt, phaseId: att.phaseId, sliceId: slice.id, owner: slice.owner,
    executor: slice.executor, scopes: slice.writeScopes, inputs: slice.inputs, resources: slice.resources,
    verifyCmd: slice.verifyCmd, model: att.model,
  };
}

export function checkReservation(bp, slice, att, dataDir) {
  // An approved amendment to another, unopened slice preserves completed
  // history. Active write rights must always match the current plan exactly.
  const original = { ...bp, approvalHash: att.approvalHash };
  insist(att?.executor === 'catdragon' && slice.executor === att.executor && att.mode === 'implement'
    && (att.approvalHash === bp.approvalHash || att.status === 'handed_back' && approvedPlan(original, dataDir))
    && att.sliceId === slice.id && att.plannedOwner === slice.owner
    && !att.memberName && !att.memberIdentity && att.requestedAt >= bp.createdAt
    && ['writeScopes', 'resources', 'inputs'].every(k => digest(att[k]) === digest(slice[k]))
    && digest(readRecord(dataDir, 'grant', att.attemptId)) === digest(reservation(bp, slice, att)), 'DRAGON_GRANT_MISMATCH');
}

export function boundRun(dataDir, att) {
  const binding = readRecord(dataDir, 'binding', att.attemptId);
  insist(isSafeRunId(att.runId) && !att.runId.endsWith('.') && binding.runId === att.runId
    && binding.attemptId === att.attemptId, 'DRAGON_RUN_MISMATCH');
  return binding;
}

export function hasBinding(dataDir, attemptId) {
  return existsSync(recordPath(dataDir, 'binding', attemptId));
}

// Compare normalized contract paths verbatim. A read-only scope is still an
// input, and a second verification command can execute arbitrary code.
export function checkDragonContract(slice, contract, projectGoal, legacy = false) {
  const samePaths = (a, b) => digest([...a].sort()) === digest([...b].sort());
  insist(contract.sliceId === slice.id && contract.workspaceMode === 'worktree' && contract.sandbox === 'workspace-write'
    && samePaths(contract.writeScopes, slice.writeScopes)
    && samePaths([...contract.contextFiles, ...contract.readOnlyScopes], slice.inputs)
    && contract.verifyCommands.length === 1 && contract.verifyCommands[0] === slice.verifyCmd
    && (legacy || contract.goal === (slice.goalVersion === 1 ? slice.title : projectGoal)
      && !contract.constraints.length && !contract.acceptanceCriteria.length),
  'DRAGON_CONTRACT_MISMATCH');
}

// A round grant authorizes only its own sealed input. The blueprint contains
// references, never model logs, thread identifiers or editable author lists.
function roundGrant(bp, slice, att, binding, state, round, executor, model, before, challenge) {
  return {
    reservation: digest(reservation(bp, slice, att)), binding: digest(binding),
    checkout: state.bindingDigest, baseCommit: state.baseCommit, round, before, challenge,
    executor, model, previous: round === 1 ? '' : att.roundGrants[round - 2].returnDigest,
  };
}

function replayRounds(bp, slice, att, binding, state, contract, dataDir, count, closing = false) {
  const runDir = getRunDir(dataDir, workspaceHash(bp.workspaceRoot), att.runId);
  const history = [];
  // The runner freezes the lease during the final synchronous receipt commit.
  if (count) verifyRoundHistory({ runDir, contract, state: { ...state, currentRound: count,
    handoffBlocked: !closing && state.handoffBlocked } });
  const excluded = new Set([bp.activeConversationId, ...bp.runtime.previousRoots].map(digest));
  let checkout, reopenedRound;
  for (let i = 0; i < count; ++i) {
    const round = i + 1;
    const key = [att.attemptId, round];
    const ref = att.roundGrants[i];
    const row = state.rounds[i];
    const receipt = readRoundReceipt(runDir, round);
    const scan = readJsonSafe(join(runDir, 'round-' + round + '-worktree.json')).value;
    const grant = readRecord(dataDir, 'round-grant', key);
    checkout ??= grant.checkout;
    insist(row?.round === round && ref?.round === round && row.executor === ref.executor &&
      row.grantDigest === ref.grantDigest && digest(grant) === ref.grantDigest &&
      digest(roundGrant(bp, slice, att, binding, { ...state, bindingDigest: checkout }, round,
        row.executor, receipt.resolvedModel, row.before, row.challenge)) === ref.grantDigest &&
      Number.isFinite(Date.parse(row.handedBackAt)) && receipt.processExitCode === 0 && !excluded.has(row.memberId) &&
      receipt.scopeViolations.length === 0 && !receipt.commandReceiptDiscrepancy, 'DRAGON_ROUND_MISMATCH');
    const check = { contract, globs: [] };
    for (const change of scan.changes) validateTarget(check, change.path);
    const commands = latestCommandReceipts(receipt.commandReceipts);
    insist(contract.verifyCommands.every(cmd => commands.has(cmd.trim())), 'DRAGON_COMMAND_MISSING');
    const returned = { grant: ref.grantDigest, row: digest(row), scan: digest(scan) };
    if (closing && round === count && !ref.returnDigest) {
      issueRecord(dataDir, 'round-return', key, returned);
      ref.returnDigest = digest(returned);
      ref.wrote = row.wrote;
    }
    insist(ref.wrote === row.wrote && ref.returnDigest === digest(returned) &&
      digest(readRecord(dataDir, 'round-return', key)) === ref.returnDigest,
      'DRAGON_ROUND_MISMATCH');
    // Only a host-sealed reopen may replace a retired worktree identity. Never
    // rewrite an earlier grant or accept a new checkout from mutable run state.
    let reopened;
    if (existsSync(recordPath(dataDir, 'reopen', key))) {
      const source = readRecord(dataDir, 'reopen', key);
      insist(source.before === checkout && source.returnDigest === ref.returnDigest && source.runId === att.runId,
        'DRAGON_ROUND_MISMATCH');
      if (count === round && state.applied && att.status === 'confirmed') {
        insist(state.blueprintDelivery === source.deliveryRef, 'DRAGON_REOPEN_PENDING');
      } else {
        const target = readRecord(dataDir, 'reopened', key);
        insist(target.source === digest(source) && target.after, 'DRAGON_ROUND_MISMATCH');
        checkout = target.after;
        reopenedRound = round;
        reopened = source.deliveryRef;
      }
    }
    history.push({ ...ref, ...(reopened ? { reopened } : {}), memberId: row.memberId, model: grant.model.model, status: receipt.status,
      challenge: row.challenge, issuedAt: row.issuedAt, proposalProof: receipt.proposalProof });
  }
  insist((!count || checkout === state.bindingDigest) && reopenedRound === state.reopenedRound,
    'DRAGON_ROUND_MISMATCH');
  return history;
}

export function updateDragonRound(bp, slice, att, { state, contract, dataDir, model }, closing) {
  const binding = boundRun(dataDir, att);
  const round = state.currentRound;
  const refs = att.roundGrants ??= [];
  const count = closing ? round : round - 1;
  insist(binding.roleVersion === 1 && state.roleVersion === 1 && contract.roleVersion === 1 &&
    !state.applied && !att.undoPending && ['gemini','gpt'].includes(state.executor) &&
    Number.isSafeInteger(round) && round > 0 && round <= contract.maxRounds &&
    state.rounds.length === count && refs.length === count && state.baseCommit && state.bindingDigest &&
    (count === 0 || state.rounds.at(-1).after === state.worktreeFingerprint), 'DRAGON_STALE_ROUND');
  const unchanged = closing && Boolean(refs.at(-1).returnDigest);
  replayRounds(bp, slice, att, binding, state, contract, dataDir, count, closing);
  if (closing) {
    insist(refs.at(-1).executor === state.executor && state.rounds.at(-1).receiptDigest === state.roundReceiptDigest,
      'DRAGON_ROUND_MISMATCH');
    return { ok: true, unchanged, returnDigest: refs.at(-1).returnDigest };
  }
  const key = [att.attemptId, round];
  insist(!existsSync(recordPath(dataDir, 'round-return', key)), 'DRAGON_STALE_ROUND');
  const grant = roundGrant(bp, slice, att, binding, state, round, state.executor, model, state.worktreeFingerprint,
    state.pendingGrant.challenge);
  issueRecord(dataDir, 'round-grant', key, grant);
  const grantDigest = digest(grant);
  refs.push({ round, executor: state.executor, grantDigest, returnDigest: '' });
  return { ok: true, grantDigest };
}

export function checkDragonRound(bp, slice, att, { state, contract, dataDir }) {
  const binding = boundRun(dataDir, att);
  const count = state.currentRound;
  if (state.pendingGrant) {
    const grant = readRecord(dataDir, 'round-grant', [att.attemptId, count]);
    const ref = att.roundGrants?.at(-1);
    insist(ref?.round === count && !ref.returnDigest && !existsSync(recordPath(dataDir, 'round-return', [att.attemptId, count]))
      && ref.grantDigest === state.grantDigest && digest(grant) === ref.grantDigest &&
      digest(roundGrant(bp, slice, att, binding, state, count, state.executor, state.pendingGrant.model,
        state.worktreeFingerprint, state.pendingGrant.challenge)) === ref.grantDigest, 'DRAGON_STALE_ROUND');
  } else {
    insist(count === (att.roundGrants?.length || 0), 'DRAGON_STALE_ROUND');
    replayRounds(bp, slice, att, binding, state, contract, dataDir, count);
  }
}

export function proofKey(att, proof) {
  return proof.rounds?.some(row => row.reopened) ? [att.attemptId, proof.round] : att.attemptId;
}

export function reopenDragonRound(bp, slice, att, ctx, opts, completing) {
  const { state, contract } = opts;
  const { dataDir } = ctx;
  const round = state.currentRound;
  const key = [att.attemptId, round];
  insist(state.roleVersion === 1 && round < contract.maxRounds && ctx.policy.roleSwitchEnabled &&
    !att.undoPending && state.cleanupStatus === (completing ? 'retained' : 'cleaned'), 'DRAGON_STALE_ROUND');
  if (att.status === 'handed_back') {
    insist(!completing && att.deliveryRef === state.blueprintDelivery);
    const proof = buildDragonProof(bp, slice, att, ctx, true);
    insist(proof.round === round && digest(proof) === att.deliveryRef &&
      digest(readRecord(dataDir, 'proof', proofKey(att, proof))) === att.deliveryRef);
    const source = { runId: att.runId, before: state.bindingDigest, returnDigest: att.roundGrants.at(-1).returnDigest,
      deliveryRef: att.deliveryRef, patchFingerprint: proof.patch.fingerprint };
    issueRecord(dataDir, 'reopen', key, source);
    return { ok: true, patchFingerprint: source.patchFingerprint };
  }
  const source = readRecord(dataDir, 'reopen', key);
  insist(att.status === 'confirmed' && source.runId === att.runId && source.returnDigest === att.roundGrants.at(-1).returnDigest
    && att.reopenedRound === round && slice.status === 'in_progress', 'DRAGON_STALE_ROUND');
  if (!completing) {
    insist(state.applied && state.blueprintDelivery === source.deliveryRef && state.bindingDigest === source.before);
    return { ok: true, unchanged: true, patchFingerprint: source.patchFingerprint };
  }
  const runDir = getRunDir(dataDir, workspaceHash(bp.workspaceRoot), att.runId);
  insist(!state.applied && state.reopenedRound === round && state.state === 'IN_REVIEW' &&
    state.bindingDigest === digest(readJsonSafe(join(runDir, 'worktree.json')).value) &&
    state.bindingDigest !== source.before && state.worktreeFingerprint === state.rounds.at(-1).after);
  issueRecord(dataDir, 'reopened', key, { source: digest(source), after: state.bindingDigest });
  checkDragonRound(bp, slice, att, opts);
  return { ok: true, unchanged: true };
}

// Independently reconstruct both verification chains and the complete set of
// physical writes. Never accept a ReviewVerdict, a PID or a caller's file list
// in place of the runner's journal.
export function buildDragonProof(bp, slice, att, { dataDir, match }, replay = false) {
  dataDir = getPluginDataDir(dataDir);
  const binding = boundRun(dataDir, att);
  const wsHash = workspaceHash(bp.workspaceRoot);
  const { runId } = att;
  const runDir = getRunDir(dataDir, wsHash, runId);
  const state = readRunState(dataDir, wsHash, runId);
  const contract = readRunContract(runDir);
  checkDragonContract(slice, contract, bp.goal, !binding.roleVersion && !binding.strictScope);
  const read = name => readJsonSafe(join(runDir, name)).value;
  insist(state?.state === (replay ? 'APPROVED' : 'APPLIED') && state.applied && state.sourceVerified
    && state.runId === runId && state.wsHash === wsHash && state.blueprint?.attemptId === att.attemptId
    && state.blueprint.approvalHash === att.approvalHash && state.blueprint.generation === att.generation
    && state.blueprint.id === bp.id && state.blueprint.sliceId === slice.id
    && state.workspace === contract.workspace && !relative(bp.workspaceRoot, realpathSync(contract.workspace))
    && contract.workspaceMode === 'worktree' && contract.sandbox === 'workspace-write'
    && contract.sliceId === slice.id && contract.conversationId === att.rootConversationId
    && contract.runId === runId && binding.contractDigest === digest(contract)
    && contract.verifyCommands.includes(slice.verifyCmd) && digest(contract.blueprint) === digest(state.blueprint));
  if (replay) insist(state.blueprintDelivery === att.deliveryRef);
  const tx = read('writeback.json');
  const round = state.currentRound;
  const receipt = readRoundReceipt(runDir, round);
  const verification = read('source-verification.json');
  const review = read('writeback-review.json');
  const candidate = state.writebackDigest;
  const ctx = { contract, state, runId, globs: [] };
  const multi = binding.roleVersion === 1;
  insist(multi === (contract.roleVersion === 1) && multi === (state.roleVersion === 1) &&
    (multi ? round > 0 && state.rounds.length === round && att.roundGrants?.length === round &&
      state.rounds.at(-1).after === state.worktreeFingerprint : !att.roundGrants), 'DRAGON_ROUND_MISMATCH');
  const rounds = multi ? replayRounds(bp, slice, att, binding, state, contract, dataDir, round) : null;
  insist(!multi || (!existsSync(recordPath(dataDir, 'reopen', [att.attemptId, round])) &&
    (!att.reopenedRound || round > att.reopenedRound &&
      state.rounds[att.reopenedRound - 1].after !== state.worktreeFingerprint)), 'DRAGON_REPAIR_REQUIRED');
  // A deletion cannot be read back from the source. Bind the same cumulative
  // patch the runner just verified, then recheck its exact bytes on replay.
  let patch;
  if (multi) {
    const path = join(runDir, 'round-' + round + '-candidate.patch');
    const { bytes, fingerprint } = readRegular(path);
    insist(bytes?.length);
    patch = { fileDigest: digest(resolve(path)), fingerprint, lines: bytes.toString('utf8').replace(/\n$/, '').split('\n').length };
  }
  insist(tx?.phase === 'applied' && tx.changes.length && tx.written === tx.changes.length
    && candidate === tx.candidateDigest && candidateId(ctx, tx.changes) === candidate
    && receipt?.runId === runId && receipt.round === round && receipt.status === 'completed'
    && receipt.processExitCode === 0 && receipt.scopeViolations.length === 0 && !receipt.commandReceiptDiscrepancy
    && digest(receipt) === state.roundReceiptDigest && (multi || receipt.resolvedModel.model === binding.model
    && receipt.resolvedModel.reasoningEffort === binding.effort)
    && review?.decision === 'approve' && review.candidateDigest === candidate && review.runId === runId && review.round === round
    && verification?.runId === runId && verification.round === round && verification.candidateDigest === candidate
    && digest(verification) === state.verificationDigest && verification.results.length === contract.verifyCommands.length);
  const latest = latestCommandReceipts(receipt.commandReceipts);
  for (const [i, cmd] of contract.verifyCommands.entries()) {
    const actual = latest.get(cmd.trim());
    const result = verification.results[i];
    insist(actual?.ok && actual.exitCode === 0 && actual.status === 'completed'
      && result.command === cmd && result.ok && result.exitCode === 0);
  }
  for (const change of tx.changes) {
    validateTarget(ctx, change.path);
    insist(match(change.path, slice.writeScopes) && readRegular(join(bp.workspaceRoot, change.path)).fingerprint === change.after);
    insist(review.coverage.some(c => c.file === change.path && ['inspected','inapplicable'].includes(c.state)));
  }
  const verdict = readVerdict(runDir, round);
  insist(verdict?.decision === 'approve' && verdict.runId === runId && verdict.round === round &&
    verdict.candidateDigest === candidate && digest(verdict) === state.blueprintHandoff);
  const grant = digest(reservation(bp, slice, att));
  return {
    version: multi ? 2 : 1, grant, binding, author: digest(['catdragon', grant, binding]), round, candidate,
    ...(multi ? { rounds, reviewer: state.reviewer, patch } : {}),
    baseCommit: state.baseCommit, model: receipt.resolvedModel, roundReceipt: digest(receipt),
    sourceVerification: digest(verification), review: digest(review), verdict: digest(verdict),
    before: digest(tx.changes.map(c => [c.path, c.before])), after: digest(tx.changes.map(c => [c.path, c.after])),
    changes: tx.changes,
  };
}

// Accept only one direct CLI command. Wrapper scripts, chained commands, user
// text printed with echo and batch checks do not identify the caller.
export function dragonInvocation(command) {
  const raw = String(command || '').trim();
  if (!raw || /[\r\n;&|<>$\x60]/.test(raw)) return null;
  const tokens = raw.match(/"[^"]*"|'[^']*'|[^\s"']+/g)?.map(s => s.replace(/^(['"])(.*)\1$/, '$2')) || [];
  const base = s => s?.split(/[\\/]/).at(-1)?.toLowerCase();
  if (['node','node.exe'].includes(base(tokens[0]))) {
    if (base(tokens[1]) !== 'catdragon-cli.mjs') return null;
    tokens.splice(0, 2);
  } else if (base(tokens.shift()) !== 'catdragon') return null;
  const operation = tokens.shift();
  if (!['dispatch','resume','apply','approve','rollback','review','roles','handoff','reopen'].includes(operation)) return null;
  const flags = Object.create(null);
  while (tokens.length) {
    const flag = tokens.shift();
    if (Object.hasOwn(flags, flag)) return null;
    if (['--json','--verify','--fresh'].includes(flag)) flags[flag] = true;
    else if (['--attempt','--run','--contract','--verdict','--conversation-id','--workspace','--round',
      '--executor','--reviewer','--member','--version','--instruction'].includes(flag)
      && tokens[0] && !tokens[0].startsWith('--')) flags[flag] = tokens.shift();
    else return null;
  }
  return { operation, flags };
}

export function dragonCommandReceipt(command, body, exitCode = 0) {
  const parsed = dragonInvocation(command);
  if (!parsed?.flags['--json']) return {};
  const json = String(body).replace(/^Command exited with code [03]\.?\s*(?:Output:\s*)?/i, '');
  try {
    const result = JSON.parse(json);
    // A failed check can lead to a repair. Its receipt never acts as a clean
    // verification or as a successful dispatch for the last round.
    if (result.exitCode !== exitCode) return {};
    if (exitCode === 3 && result.ok === false && result.status === 'partial' && result.state === 'IN_REVIEW' &&
        ['dispatch', 'resume', 'handoff'].includes(parsed.operation) && isSafeRunId(result.runId)) {
      return { dragon: { ...parsed, runId: result.runId, round: result.round, state: result.state, repairPending: true } };
    }
    if (result.ok !== true || exitCode !== 0) return {};
    if (parsed.operation === 'review') {
      if (!/^[a-f0-9]{64}$/.test(result.reviewRef)) return {};
      return { dragon: { ...parsed, reviewRef: result.reviewRef, round: result.round, status: result.status } };
    }
    if (!isSafeRunId(result.runId)) return {};
    return { dragon: { ...parsed, runId: result.runId, state: result.state,
      round: result.round, candidate: result.candidateDigest, ref: result.deliveryRef } };
  } catch { return {}; }
}

function hostCalls(bp, att, proof, members, readMember) {
  const root = members.find(m => m.id === digest(att.rootConversationId));
  const calls = root?.receipts.filter(r => r.name === 'run_command' && r.dragon && !r.skipped
    && (r.passed || r.dragon.repairPending && r.dragon.round < proof.round &&
      proof.rounds?.[r.dragon.round - 1]?.status === 'partial')
    && r.at >= att.requestedAt - 999 && r.dragon.runId === att.runId
    && (!r.cwd || !relative(bp.workspaceRoot, resolve(bp.workspaceRoot, r.cwd)))) || [];
  const dispatch = calls.find(r => r.dragon.operation === 'dispatch' &&
    (proof.rounds || r.dragon.state === 'IN_REVIEW') &&
    r.dragon.flags['--attempt'] === att.attemptId
    && r.dragon.flags['--conversation-id'] === att.rootConversationId && r.dragon.flags['--contract']);
  if (!dispatch) return false;
  let last = dispatch;
  for (const row of proof.rounds || []) {
    const launch = row.round === 1 ? dispatch : calls.find(r => r.at >= last.at &&
      r.dragon.operation === 'resume' && r.dragon.flags['--run'] === att.runId &&
      r.dragon.flags['--verdict'] && r.dragon.round === row.round);
    if (launch?.dragon.round !== row.round) return false;
    if (row.executor === 'gemini') {
      const child = members.find(m => m.id === row.memberId);
      if (launch.dragon.state !== 'SNAPSHOTTED' || !child?.idle || child.parent !== att.rootConversationId ||
          child.models.length !== 1 || child.models[0] !== row.model) return false;
      last = calls.find(r => r.at >= launch.at && r.dragon.operation === 'handoff' &&
        r.dragon.flags['--run'] === att.runId && r.dragon.flags['--round'] === String(row.round) &&
        r.dragon.flags['--conversation-id'] === att.rootConversationId && r.dragon.flags['--member'] &&
        digest(r.dragon.flags['--member']) === row.memberId && r.dragon.round === row.round);
      const memberId = last?.dragon.flags['--member'];
      const conversationId = att.rootConversationId;
      const proposal = memberId && readMemberProposal(readMember(conversationId, memberId), {
        memberId, conversationId, replay: true,
        grant: { issuedAt: row.issuedAt, challenge: row.challenge, model: { model: row.model } }
      });
      if (!proposal || proposal.proof !== row.proposalProof) return false;
    } else {
      if (members.some(m => m.id === row.memberId)) return false;
      last = launch;
    }
    if (last?.dragon.state !== 'IN_REVIEW') return false;
    if (row.reopened) {
      const approved = calls.find(r => r.at >= last.at && r.dragon.operation === 'approve'
        && r.dragon.state === 'APPROVED' && r.dragon.flags['--run'] === att.runId && r.dragon.ref === row.reopened);
      last = calls.find(r => r.at >= approved?.at && r.dragon.operation === 'reopen' &&
        r.dragon.state === 'IN_REVIEW' && r.dragon.flags['--run'] === att.runId && r.dragon.round === row.round &&
        r.dragon.flags['--round'] === String(row.round) && r.dragon.flags['--conversation-id'] === att.rootConversationId);
      if (!last) return false;
    }
  }
  const apply = calls.find(r => r.at >= last.at && r.dragon.operation === 'apply' && r.dragon.state === 'APPLIED'
    && r.dragon.candidate === proof.candidate && r.dragon.flags['--run'] === att.runId && r.dragon.flags['--verify']
    && r.dragon.flags['--verdict']);
  return calls.some(r => r.at >= apply?.at && r.dragon.operation === 'approve' && r.dragon.state === 'APPROVED'
    && r.dragon.flags['--run'] === att.runId && r.dragon.flags['--verdict'] && r.dragon.ref === att.deliveryRef);
}

export function blueprintReviewPrompt(author, candidateDigest) {
  return buildGeminiReviewPrompt({ goal: author.goal, files: author.files, inputs: author.inputs,
    workspace: author.workspace, patchFile: author.patchPath, candidateDigest });
}

export function dragonAuthors(bp, phase, slices, options, members) {
  const verified = new Map();
  for (const slice of slices.filter(s => s.executor)) {
    const matches = bp.runtime.attempts.filter(a => a.sliceId === slice.id && a.status !== 'aborted');
    const [att] = matches;
    insist(matches.length === 1 && att.phaseId === phase.id && att.status === 'handed_back' && att.deliveryRef
      && !att.undoPending && !att.needsReconciliation && approvedPlan(bp, options.dataDir));
    insist(att.generation === bp.runtime.generation ? att.rootConversationId === bp.activeConversationId
      : att.generation < bp.runtime.generation && bp.runtime.previousRoots.includes(att.rootConversationId));
    checkReservation(bp, slice, att, options.dataDir);
    const proof = buildDragonProof(bp, slice, att, options, true);
    insist(digest(proof) === att.deliveryRef && digest(readRecord(options.dataDir, 'proof', proofKey(att, proof))) === att.deliveryRef
      && !existsSync(recordPath(options.dataDir, 'revoked', att.attemptId)));
    if (members) insist(hostCalls(bp, att, proof, members, options.readMember), 'DRAGON_HOST_RECEIPT_MISSING');
    verified.set(slice.id, { id: proof.author, files: proof.changes.map(c => c.path),
      ...(proof.rounds ? { rounds: proof.rounds, reviewer: proof.reviewer, baseCommit: proof.baseCommit, patch: proof.patch,
        goal: [bp.goal, phase.title, slice.goalVersion === 1 && slice.title, ...phase.stages.review.invariants].filter(Boolean).join('\n'),
        inputs: slice.inputs, workspace: bp.workspaceRoot,
        patchPath: join(getRunDir(options.dataDir, workspaceHash(bp.workspaceRoot), att.runId),
          'round-' + proof.round + '-candidate.patch'),
        expected: new Map(proof.changes.map(c => [c.path, c.after])) } : {}) });
  }
  return verified;
}
