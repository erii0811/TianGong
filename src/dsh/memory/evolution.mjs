import { randomUUID } from 'node:crypto';
import { workspaceHash } from '../../upstream/workspace-key.mjs';
import { assertNoSecretsInMemoryInput, stripControlAndBidi } from './types.mjs';
import { assetLedger, conflict, digest, invalid } from './asset-ledger.mjs';

const DAY = 86_400_000;
const WINDOW = 14 * DAY;
const outcomes = ['unknown', 'failure', 'success', 'recurrence'];
const uses = ['unknown', 'accepted', 'dismissed', 'corrected'];
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const failed = row => row.outcome === 'failure' || row.outcome === 'recurrence';
const policy = 'feedback-v1';

function ref(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || value !== stripControlAndBidi(value)) throw invalid();
  assertNoSecretsInMemoryInput(value);
  return hash(value) ? value : digest(value);
}

function validate(rows) {
  if (!Array.isArray(rows) || rows.length > 1000) throw conflict();
  for (const row of rows) {
    if (![row.observationId, row.taskRef, row.sourceEventRef, row.memoryVersion, row.fingerprint].every(hash)
      || (row.recovery !== undefined && !hash(row.recovery))
      || (row.runRef !== undefined && !hash(row.runRef))
      || !/^[0-9a-f]{16}$/.test(row.workspaceRef) || !Number.isSafeInteger(row.observedAt)
      || typeof row.exposure !== 'boolean' || !uses.includes(row.use) || !outcomes.includes(row.outcome)
      || row.policy !== policy || !['unknown', 'explicit', 'observed'].includes(row.confidence)
      || row.observationId !== digest([row.workspaceRef, row.taskRef, row.memoryVersion, row.fingerprint])) throw conflict();
  }
}

function validateGrants(rows) {
  if (!Array.isArray(rows) || rows.length > 1000 || rows.some(row => !hash(row.fingerprint)
    || !hash(row.grant) || !Number.isSafeInteger(row.expires) || !/^[0-9a-f]{16}$/.test(row.workspaceRef))) throw conflict();
}

// 同一重试链只产生一个机会。不存放命令、正文、会话原文或工具输出。
export function evolutionFor(dshHome, root) {
  const workspaceRef = workspaceHash(root, { requireExists: true });
  const events = assetLedger(dshHome, 'observations', workspaceRef, () => [], validate);
  const grants = assetLedger(dshHome, 'observations', 'grants', () => [], validateGrants);

  function observe(payload) {
    const fingerprint = ref(payload.fingerprint);
    const taskRef = ref(payload.taskRef);
    const sourceEventRef = ref(payload.sourceEventRef);
    const runRef = ref(payload.runRef ?? sourceEventRef);
    const memoryVersion = ref(payload.memoryVersion ?? 'unversioned');
    const { exposure = false, use = 'unknown', outcome = 'unknown' } = payload;
    if (!uses.slice(0, 3).includes(use) || !outcomes.includes(outcome) || typeof exposure !== 'boolean') throw invalid();
    const observationId = digest([workspaceRef, taskRef, memoryVersion, fingerprint]);
    return events.transact((rows, commit) => {
      const now = Date.now();
      const previous = rows.find(row => row.observationId === observationId || row.sourceEventRef === sourceEventRef);
      if (previous) return { observationId: previous.observationId, duplicate: true };
      rows.unshift({ observationId, workspaceRef, taskRef, sourceEventRef, runRef, memoryVersion, fingerprint,
        exposure, use, outcome, confidence: use !== 'unknown' ? 'explicit' : outcome !== 'unknown' ? 'observed' : 'unknown',
        policy, observedAt: now });
      while (rows.length > 1000 || rows.at(-1)?.observedAt < now - 30 * DAY) rows.pop();
      commit();
      return { observationId, duplicate: false };
    });
  }

  // 仅供内部收尾绑定真实失败和复测的摘要，不能让单次恢复获得复发或全局资格。
  function recovered(taskRef, fingerprint, source) {
    return events.transact((rows,commit)=>{
      const row = rows.find(r => r.workspaceRef === workspaceRef && r.taskRef === taskRef
        && r.fingerprint === fingerprint && r.observedAt >= Date.now() - WINDOW);
      if (!row || row.use === 'dismissed' || row.recovery) return false;
      row.recovery = ref(source);
      commit();
      return true;
    });
  }
  function recoveryProof(fingerprint, source) {
    const now = Date.now();
    const row = events.read().find(r=>r.workspaceRef === workspaceRef && r.fingerprint === fingerprint
      && r.recovery === ref(source) && r.use !== 'dismissed' && r.observedAt >= now-WINDOW && r.observedAt <= now);
    if (!row) throw conflict();
    return {fingerprint,evidence:digest(['recovered-v1',row.observationId,row.recovery,row.observedAt])};
  }

  function feedback({ action, fingerprint, taskRef }) {
    if (!['correct', 'dismiss', 'accept'].includes(action)) throw invalid();
    const key = ref(fingerprint);
    const task = taskRef === undefined ? undefined : ref(taskRef);
    return events.transact(async (rows, commit) => {
      const row = rows.find(r => r.fingerprint === key && (!task || r.taskRef === task));
      if (!row || row.observedAt < Date.now() - WINDOW || (action === 'accept' && !row.exposure)) throw conflict();
      if (action === 'dismiss') await share({ action: 'revoke', fingerprint: key, confirmed: true });
      row.use = { correct: 'corrected', dismiss: 'dismissed', accept: 'accepted' }[action];
      row.confidence = 'explicit';
      commit();
      return { observationId: row.observationId, use: row.use };
    });
  }

  function summarize() {
    const now = Date.now();
    const rows = events.read().filter(r => r.workspaceRef === workspaceRef && r.observedAt >= now - WINDOW && r.observedAt <= now);
    const shared = grants.read().filter(r => r.expires > now);
    const stats = { opportunities: rows.length, delivered: 0, accepted: 0, improved: 0, unknown: 0,
      recurrences: 0, dismissed: 0, judged: 0, trend: null };
    const groups = new Map();
    for (const row of rows) {
      if (row.exposure) {
        stats.delivered++;
        if (row.use === 'accepted') {
          stats.accepted++;
          if (row.outcome === 'success') stats.improved++;
        }
        if (row.use === 'dismissed') stats.dismissed++;
        if (row.use === 'dismissed' || (row.use === 'accepted' && row.outcome !== 'unknown')) stats.judged++;
      }
      if (row.outcome === 'unknown' || (row.exposure && row.use === 'unknown')) stats.unknown++;
      const { fingerprint } = row;
      if (!groups.has(fingerprint)) groups.set(fingerprint, []);
      const entries = groups.get(fingerprint);
      if (!entries.length || entries[0].memoryVersion === row.memoryVersion) entries.push(row);
    }
    const list = [];
    for (const [fingerprint, entries] of groups) {
      // One failing command may cover multiple tasks. It only establishes one failure.
      const failures=entries.filter(failed);
      const tasks = Math.min(new Set(failures.map(row => row.taskRef)).size,
        new Set(failures.map(row => row.runRef ?? row.sourceEventRef)).size);
      const corrected = entries.some(row => row.use === 'corrected');
      const recurrences = Math.max(0, tasks - 1);
      stats.recurrences += recurrences;
      const eligible = (corrected || tasks >= 2) && !entries.some(row => row.use === 'dismissed');
      const grantsFor = shared.filter(r => r.fingerprint === fingerprint);
      const granted = grantsFor.some(r => r.workspaceRef === workspaceRef);
      const globalEligible = eligible && granted && new Set(grantsFor.map(r => r.workspaceRef)).size >= 2;
      list.push({ fingerprint, tasks, corrected, recurrences, eligible, shared: granted, globalEligible,
        proof: digest([policy, entries]), globalProof: digest([policy, entries, grantsFor]) });
    }
    stats.usefulRate = stats.judged ? stats.improved / stats.judged : null;
    stats.falseAlarmRate = stats.judged ? stats.dismissed / stats.judged : null;
    return { stats, groups: list, shared: shared.filter(r => r.workspaceRef === workspaceRef).length };
  }

  function share({ action, fingerprint, confirmed }) {
    if (!['grant', 'revoke'].includes(action) || confirmed !== true) throw invalid();
    const key = ref(fingerprint);
    return grants.transact((rows, commit) => {
      const now = Date.now();
      const grant = action === 'grant';
      const group = grant && summarize().groups.find(r => r.fingerprint === key && r.eligible);
      if (grant && !group) throw conflict();
      const keep = rows.filter(r => r.expires > now && (r.workspaceRef !== workspaceRef || r.fingerprint !== key));
      if (grant) {
        const dates = events.read().filter(r => r.fingerprint === key && (failed(r) || r.use === 'corrected')
          && r.observedAt >= now - WINDOW).map(r => r.observedAt);
        if (!dates.length) throw conflict();
        keep.push({ workspaceRef, fingerprint: key, grant: digest([group.proof, randomUUID()]),
          expires: Math.min(...dates) + WINDOW });
      }
      rows.splice(0, rows.length, ...keep);
      commit();
      return { fingerprint: key, shared: grant };
    });
  }
  function proof(fingerprint, scope, overview = summarize()) {
    const group = overview.groups.find(r => r.fingerprint === ref(fingerprint));
    if (!group?.eligible || (scope === 'global' && !group.globalEligible)) throw conflict();
    return { fingerprint: group.fingerprint, evidence: scope === 'global' ? group.globalProof : group.proof };
  }
  // 全局窗口绑定有效的共享授权集合，不把当前工作区的私有观测混入全局键。
  function sharedEvidence(now=Date.now()) {
    const groups=new Map();
    for (const row of grants.read()) {
      if (row.expires<=now) continue;
      if (!groups.has(row.fingerprint)) groups.set(row.fingerprint,new Map());
      groups.get(row.fingerprint).set(row.workspaceRef,row.grant);
    }
    return [...groups].filter(([,sources])=>sources.size>=2)
      .map(([key,sources])=>digest([key,[...sources.values()].sort()])).sort();
  }
  return { summarize, observe, feedback, share, proof, recovered, recoveryProof, sharedEvidence };
}
