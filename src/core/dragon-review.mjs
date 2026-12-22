// External review reports are only locators. Rejoin host delegation and
// completion, immutable per-session records, current trust and live bytes.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectDragonReceipts,
  getAntigravityRoot,
  readConversationFamilySummaries,
  readDragonMember
} from './antigravity-transcript.mjs';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { issueRecord, readRecord } from './dragon-proof.mjs';
import { requirePlainPath } from './plugin-meta.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { resolveEffectivePolicy } from './project-policy.mjs';
import { loadSettings } from './settings.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { readRegular } from '../../packages/cat-ride-dragon/src/candidate.mjs';
import { resolveReviewRole } from '../../packages/cat-ride-dragon/src/instruction.mjs';
import { sha256Buffer } from '../../packages/cat-ride-dragon/src/path-utils.mjs';
import { buildGeminiReviewPrompt, reviewSnapshot, validateReviewContract } from '../../packages/cat-ride-dragon/src/review.mjs';
import { getRunDir, readTrustStore } from '../../packages/cat-ride-dragon/src/store.mjs';
import { digest } from '../../packages/cat-ride-dragon/src/worktree.mjs';

const isDigest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const dual = r => r.reviewer === 'dual' || r.reviewers?.length === 2;
const status = r => r.reviewer === 'gemini' ? 'awaiting_gemini' : r.decision !== 'approve' ? 'changes_requested'
  : dual(r) ? 'pending' : 'approved';

// Explicit requirements belong to the host root and the touched file set.
// Conversation summaries, sliding transcript tails and retry counters are not
// authoritative for this ledger. It can require review, never grant approval.
function taskPath({ workspace, dataDir, conversationId }) {
  const key = workspaceHash(workspace, { collapseWorktree: false, requireExists: false });
  return join(dataDir, 'dragon-blueprints', 'daily-' + digest([key, conversationId]) + '.json');
}

// An atomic pointer is a lookup hint only. Replay any newer host records if
// a crash, deletion or rollback left the pointer behind the committed ledger.
function readDailyLedger(opts) {
  const empty = { tasks: [], version: 0 };
  if (!existsSync(join(opts.dataDir, 'dragon-blueprints'))) return empty;
  const file = taskPath(opts);
  const key = basename(file);
  const { bytes } = readRegular(file, 1024);
  let current = empty;
  if (bytes) {
    const { version, checksum } = JSON.parse(bytes.toString('utf8'));
    if (!Number.isSafeInteger(version) || version < 1) throw Error('review_state_invalid');
    current = readRecord(opts.dataDir, 'review-history', [key, version]);
    if (current.version !== version || digest(current) !== checksum) throw Error('review_state_invalid');
  }
  for (;;) {
    const version = current.version + 1;
    try {
      const next = readRecord(opts.dataDir, 'review-history', [key, version]);
      if (next.version !== version || next.previous !== digest(current)) throw Error('review_state_invalid');
      current = next;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      break;
    }
  }
  const { tasks } = current;
  if (!Array.isArray(tasks) || !tasks.every(t =>
      t.key === digest(t.files) && Array.isArray(t.files) && t.files.length && isDigest(t.scope) && Array.isArray(t.inputs) &&
      Number.isFinite(t.after) && Array.isArray(t.required) && t.required.length &&
      t.required.every(p => ['gemini', 'gpt'].includes(p)))) throw Error('review_state_invalid');
  return current;
}

export function dailyReviewTasks(opts) {
  return readDailyLedger(opts).tasks;
}

function changeDailyTasks(opts, change) {
  const file = taskPath(opts);
  mkdirSync(dirname(file), { recursive: true });
  if (relative(realpathSync(dirname(file)), dirname(file))) throw Error('review_state_invalid');
  return withFileLockSync(file + '.lock', () => {
    const ledger = readDailyLedger(opts);
    const changed = change([...ledger.tasks]);
    if (!changed || digest(changed) === digest(ledger.tasks)) return;
    const version = ledger.version + 1;
    const next = { version, previous: digest(ledger), tasks: changed };
    issueRecord(opts.dataDir, 'review-history', [basename(file), version], next);
    atomicWriteFileSync(file, JSON.stringify({ version, checksum: digest(next) }));
  });
}

export function requestDailyReview(opts) {
  const { reviewer, first, contract } = opts;
  if (!reviewer && !dailyReviewTasks(opts).length) return {};
  const files = [...contract.files].sort();
  const key = digest(files);
  const scope = digest([contract.goal, [...contract.inputs].sort()]);
  const requested = reviewer === 'dual' ? ['gemini', 'gpt'] : [reviewer || 'gpt'];
  let result = {};
  changeDailyTasks(opts, tasks => {
    const keyFor = p => process.platform === 'win32' ? p.normalize('NFC').toLowerCase() : p;
    const paths = new Set(files.map(keyFor));
    const overlapping = tasks.filter(t => t.files.some(p => paths.has(keyFor(p))));
    if (!reviewer && !overlapping.length) return;
    const reviewers = [...new Set([...overlapping.flatMap(t => t.required), ...requested])];
    result = { reviewers, scope };
    // A new goal or a changed checklist must not detach a pending objection
    // or reframe a frozen review. Reuse the original scope until it closes.
    if (overlapping.some(t => t.scope !== scope)) {
      result.locked = true;
      return;
    }
    const old = tasks.find(t => t.key === key);
    return [...tasks.filter(t => t.key !== key), {
      key, scope, files, inputs: contract.inputs, after: old?.after ?? first, required: reviewers,
    }];
  });
  return result;
}

export function updateDailyReviewTask(opts, task, changes) {
  changeDailyTasks(opts, tasks => {
    const index = tasks.findIndex(t => t.key === task.key && digest(t) === digest(task));
    if (index < 0) return;
    if (!changes) tasks.splice(index, 1);
    else tasks[index] = { ...task, ...changes };
    return tasks;
  });
}

export function dailyReviewReceipts({ workspace, appDataDir, conversationId }) {
  if (!/^[\w-]+$/.test(conversationId)) return [];
  const transcript = join(getAntigravityRoot(appDataDir), 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  requirePlainPath(transcript);
  if (statSync(transcript).size > 32 * 1024 * 1024) return [];
  const entries = readFileSync(transcript, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
  return collectDragonReceipts(entries, workspace);
}

// The host either numbers every line or returns a verbatim range. Check one
// complete representation, never trim individual lines or accept a preview.
export function matchesReviewRead(receipt, bytes) {
  if (!receipt?.passed || !Array.isArray(receipt.range) || receipt.range.length !== 3 ||
      typeof receipt.readBody !== 'string' || !Buffer.isBuffer(bytes)) return false;
  const [from, to, total] = receipt.range;
  if (!receipt.range.every(Number.isSafeInteger) || from < 1 || from > to || to > total) return false;
  const text = bytes.toString('utf8');
  if (text.includes('\0') || !Buffer.from(text).equals(bytes)) return false;
  const normalize = s => s.replaceAll('\r\n', '\n').replace(/\n$/, '');
  const lines = normalize(text).split('\n');
  if (lines.length !== total) return false;
  const actual = normalize(receipt.readBody);
  const slice = lines.slice(from - 1, to);
  return actual === slice.join('\n') || actual === slice.map((line, i) => (from + i) + ': ' + line).join('\n');
}

function verifiedGptSession(dataDir, item, reviewRef) {
  try {
    const reviewed = item.reviewedFiles ?? item.files;
    if (!Array.isArray(reviewed) || !reviewed.length || new Set(reviewed).size !== reviewed.length ||
        !reviewed.every(file => item.files.includes(file)) ||
        (item.decision === 'approve' ? reviewed.length !== item.files.length :
          item.decision !== 'changes_requested' || !item.issues?.length ||
          !item.issues.every(issue => reviewed.includes(issue.file)))) return false;
    return isDigest(item.id) && isDigest(item.turn) && isDigest(item.delivered) && /^gpt-[\w.-]+$/i.test(item.model) &&
      Array.isArray(item.coverage) && item.coverage.length === reviewed.length && item.coverage.every(isDigest) &&
      digest(item.issues || []) === item.findings && readRecord(dataDir, 'review-session', item.id) === reviewRef;
  } catch { return false; }
}

function verifiedRecords({
  receipts, dataDir, workspace, conversationId, files, inputs, candidateDigest, patchSha256, round = 1, runId = '',
  after = 0, capturedAfter = after, scope,
}) {
  const reports = [];
  if (!workspace || !dataDir || !conversationId || !files?.length || !Number.isFinite(after) ||
      !Array.isArray(receipts)) return reports;
  const calls = receipts.filter(r => r?.name === 'run_command' && r.passed && !r.skipped && r.at >= after
    && r.dragon?.operation === 'review' && isDigest(r.dragon.reviewRef));
  if (!calls.length) return reports;
  const settings = resolveEffectivePolicy(loadSettings({ dataDir }), workspace, { dataDir, emitEvents: false }).settings;
  const policy = settings?.modules?.catRideDragon;
  const trust = readTrustStore(dataDir).workspaces[workspaceHash(workspace)];
  if (!trust || !settings.enabled || !policy?.enabled) return reports;
  const target = runId ? 'run' : candidateDigest ? 'blueprint' : 'daily';
  const seen = new Set();
  for (const r of calls) {
    try {
      const { reviewRef, flags } = r.dragon;
      if (!flags['--json'] || !flags['--contract'] || flags['--conversation-id'] !== conversationId ||
          !flags['--workspace'] || relative(workspace, resolve(workspace, flags['--workspace'])) ||
          (r.cwd && relative(workspace, resolve(workspace, r.cwd))) || !Number.isFinite(r.completedAt)) continue;
      const expectedRole = resolveReviewRole({ reviewer: flags['--reviewer'], instruction: flags['--instruction'] });
      const item = readRecord(dataDir, 'review', reviewRef);
      if (!expectedRole.ok || digest(item) !== reviewRef || item.version !== 1 || !item.hostBound ||
          item.reviewer !== expectedRole.reviewer ||
          item.root !== digest(conversationId) || item.id === item.root || item.workspace !== digest(realpathSync(workspace)) ||
          item.trust !== digest(trust) || item.target !== target || item.runId !== runId ||
          (scope && item.scope !== scope) ||
          item.round !== round || r.dragon.round !== round || r.dragon.status !== status(item) ||
          !(item.first >= r.at - 999 && item.first >= capturedAfter && item.at >= item.first && item.at <= r.completedAt + 999) ||
          item.candidateDigest !== (candidateDigest || item.snapshot) ||
          (inputs && (inputs.length !== item.inputs.length || !item.inputs.every(file => inputs.includes(file)))) ||
          (runId && files.length !== item.files.length) ||
          !files.every(file => item.files.includes(file))) continue;
      // A dual delegation can still identify a valid native report when the
      // independent external session receipt is unavailable (and vice versa).
      const native = target === 'daily' && (dual(item) || item.reviewer === 'gemini');
      const gpt = item.reviewer !== 'gemini' && !seen.has(item.id) && verifiedGptSession(dataDir, item, reviewRef);
      if (!gpt && !native) continue;
      const checked = validateReviewContract({
        goal: 'recheck', files: item.files, inputs: item.inputs, round, runId, candidateDigest,
      }, policy);
      const captured = native ? new Map() : undefined;
      if (!checked.ok) continue;
      const { snapshot, legacySnapshot } = reviewSnapshot({ workspace, contract: checked.contract, captured,
        candidate: { patchSha256 } });
      if (snapshot !== item.snapshot && (!legacySnapshot || legacySnapshot !== item.snapshot)) continue;
      if (gpt) seen.add(item.id);
      reports.push({ item, reviewRef, captured, gpt, current: candidateDigest || snapshot,
        externalEnabled: policy.externalReviewEnabled });
    } catch { /* A missing or stale local receipt never authenticates another. */ }
  }
  return reports;
}

function asGpt({ item, reviewRef, current }) {
  return { id: item.id, provider: 'gpt', files: item.reviewedFiles || item.files, round: item.round, candidateDigest: current,
    first: item.first, at: item.at, fresh: true, readOnly: true, decision: item.decision, reviewRef,
    findings: item.issues || [] };
}

const eligibleGpt = r => r.gpt && (r.externalEnabled || r.item.decision === 'changes_requested');

export function verifiedDragonReviews(opts) {
  return verifiedRecords(opts).filter(eligibleGpt).map(asGpt);
}

function nativeFindings(body, files) {
  try {
    const items = JSON.parse(body);
    if (Array.isArray(items) && items.length > 0 && items.length <= 50 && items.every(issue =>
      files.includes(issue.file) && Number.isSafeInteger(issue.line) && issue.line > 0 &&
      typeof issue.message === 'string' && issue.message.trim())) {
      return items.map(({ file, line, message }) => ({ file, line, message: redactCredentialText(message).slice(0, 400) }));
    }
  } catch { /* Legacy prose still blocks; do not invent a source location. */ }
  return [{ message: redactCredentialText(body).slice(0, 400) }];
}

function geminiReport(member, opts, expectedFiles) {
  const { conversationId, candidateDigest, files, round, after } = opts;
  if (!member || member.killed || !(member.first >= after) || member.delegations.length !== 1 ||
      member.models.length !== 1 || !/^gemini-[\w.-]+$/i.test(member.models[0]) ||
      member.descriptor.typeName !== 'research' || member.descriptor.role !== 'M3 Review' ||
      (member.delegations[0].report !== candidateDigest &&
        ![opts.promptDigest, opts.legacyPromptDigest].includes(digest(member.delegations[0].report))) ||
      member.delegations[0].at < after ||
      member.tools.length !== member.receipts.length ||
      member.tools.some(t => !['read_file', 'send_message'].includes(t))) return null;
  const messages = member.receipts.filter(r => r.name === 'send_message');
  if (messages.length !== 1 || !messages[0].passed || messages[0].recipient !== digest(conversationId)) return null;
  const message = messages[0];
  if (!(message.at >= member.first && message.completedAt >= message.at)) return null;
  const [header, ...lines] = message.report.trim().split(/\r?\n/);
  const decision = header.split(' ').at(-1);
  if (!['approve', 'changes_requested'].includes(decision) || header !== 'M3 ' + candidateDigest + ' ' + decision ||
      (decision === 'approve' && lines.join('').trim().length < 10)) return null;
  const reads = member.receipts.filter(r => r.name === 'read_file');
  const through = new Map();
  let readTarget = false;
  for (const receipt of reads.sort((a, b) => a.range?.[0] - b.range?.[0])) {
    const file = receipt.fileDigest;
    const end = through.get(file) || 0;
    const expected = expectedFiles.get(file);
    if (!expected || !(receipt.at >= member.first && receipt.completedAt >= receipt.at && receipt.completedAt <= message.at) ||
        !matchesReviewRead(receipt, expected.bytes)) return null;
    const [from, to] = receipt.range;
    if (expected.required) readTarget = true;
    if (decision === 'approve' && from > end + 1) return null;
    through.set(file, Math.max(end, to));
  }
  // A reviewer may find a blocker before reaching the final file. Only
  // approval requires complete coverage by this individual reviewer.
  if (!readTarget) return null;
  if (decision === 'approve') {
    for (const [file, { bytes }] of expectedFiles) if (through.get(file) !== lineCount(bytes)) return null;
  }
  return { id: member.id, first: member.first, at: message.completedAt, files, round, candidateDigest,
    fresh: true, readOnly: true, provider: 'gemini', decision,
    findings: decision === 'approve' ? [] : nativeFindings(lines.join('\n'), files) };
}

function nativeReports(opts, expectedFiles, family) {
  const { conversationId, appDataDir, receipts, workspace, after } = opts;
  const candidates = new Set(receipts.filter(r => r?.created?.role === 'M3 Review' && r.at >= after)
    .map(r => r.created.id));
  if (!candidates.size) return [];
  family ??= readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
  const reports = [];
  for (const row of family) {
    if (!candidates.has(digest(row.conversationId))) continue;
    try {
      const member = readDragonMember({ conversationId, memberId: row.conversationId, workspaceRoot: workspace, appDataDir });
      const report = geminiReport(member, opts, expectedFiles);
      if (report) reports.push(report);
    } catch { /* A malformed member cannot discard another member's report. */ }
  }
  return reports;
}

const lineCount = bytes => bytes.toString('utf8').replace(/\n$/, '').split('\n').length;

export function dailyReviewReports(opts) {
  // The CLI opens the ledger *during* its first host command. The start
  // time of that command precedes the task. Require a fresh capture instead.
  const records = verifiedRecords({ ...opts, after: 0, capturedAfter: opts.after });
  const reports = records.filter(eligibleGpt).map(asGpt);
  if (!opts.required.includes('gemini')) return reports;
  for (const { item, captured, current } of records) {
    if (!captured) continue;
    const expected = new Map();
    for (const path of item.files) {
      const file = join(opts.workspace, path);
      const bytes = captured.get(path);
      if (bytes) expected.set(digest(file), { bytes, required: true });
    }
    if (expected.size !== item.files.length) {
      if (!isDigest(item.deletionDigest)) continue;
      const patch = join(opts.dataDir, 'dragon-blueprints', 'deleted-' + item.deletionDigest + '.patch');
      try {
        const { bytes } = readRegular(patch);
        if (!bytes || sha256Buffer(bytes) !== item.deletionDigest) continue;
        expected.set(digest(patch), { bytes, required: true });
      } catch { continue; }
    }
    for (const path of item.inputs) expected.set(digest(join(opts.workspace, path)), { bytes: captured.get(path) });
    reports.push(...nativeReports({ ...opts, round: item.round, candidateDigest: item.candidateDigest,
      promptDigest: item.promptDigest, after: item.first }, expected)
      .map(report => ({ ...report, candidateDigest: current })));
  }
  return reports;
}

export function collectRunReviews(opts) {
  const { dataDir, appDataDir, workspace, conversationId, runId, round, after, patchSha256 } = opts;
  const result = [];
  try {
    if (!/^[\w-]+$/.test(conversationId) || !Number.isFinite(after)) return result;
    const family = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
    const root = family.find(m => m.conversationId === conversationId);
    if (!root || root.killed || root.parentConversationId || root.isForked || root.workspaceUris.length !== 1 ||
        relative(workspace, fileURLToPath(root.workspaceUris[0]))) return result;
    const { inputs = [], files, candidateDigest, inputFingerprints = {} } = opts;
    const settings = resolveEffectivePolicy(loadSettings({ dataDir }), workspace, { dataDir, emitEvents: false }).settings;
    const policy = settings?.modules?.catRideDragon;
    if (!runId || !settings?.enabled || !policy?.enabled ||
        !validateReviewContract({ files, inputs, goal: 'recheck', round, runId, candidateDigest }, policy).ok ||
        Object.keys(inputFingerprints).length !== inputs.length || !inputs.every(p => Object.hasOwn(inputFingerprints, p))) return result;
    const key = workspaceHash(workspace);
    if (!readTrustStore(dataDir).workspaces[key]) return result;
    const receipts = dailyReviewReceipts(opts);
    const patch = join(getRunDir(dataDir, key, runId), 'round-' + round + '-candidate.patch');
    const { bytes } = readRegular(patch);
    if (!bytes?.length || sha256Buffer(bytes) !== patchSha256) return result;
    const expected = new Map([[digest(patch), { bytes, required: true }]]);
    // Both providers must see the dispatch version of every declared input.
    // A fresh review of edited source bytes cannot rebase a frozen Worktree.
    for (const path of inputs) {
      const file = join(workspace, path);
      const input = readRegular(file, 256 * 1024);
      if (!input.bytes || input.fingerprint !== inputFingerprints[path]) return result;
      expected.set(digest(file), { bytes: input.bytes });
    }
    result.push(...verifiedDragonReviews({ ...opts, inputs, receipts }));
    // Recognize an outstanding v0.4.0 delegation, but still verify all its reads.
    const prompt = { ...opts, patchFile: patch };
    const promptDigest = opts.goal && digest(buildGeminiReviewPrompt(prompt));
    const legacyPromptDigest = opts.goal && digest(buildGeminiReviewPrompt(prompt, { legacy: true }));
    result.push(...nativeReports({ ...opts, receipts, promptDigest, legacyPromptDigest }, expected, family));
  } catch { /* Missing host proof keeps every affected provider pending. */ }
  return result;
}
