/**
 * 送达后的操作证据。只对有送达、且会话库确认仍属于本项目的会话读取转录。
 * 不持久化成功命令、模型正文或工具输出，保留时间和可核对的条目摘要。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { assertManagedFile } from './tiangong-home.mjs';
import {
  extractToolCallsFromEntry, pendingToolBatch, extractCommandOutcome, transcriptEntryHash
} from './friction-collector.mjs';
import { displayPathForWorkspace, entryTsMs, readTranscriptEntries } from './evolution-scan.mjs';
import { cleanUserInputText } from './memory-intent.mjs';
import { isQuestionMessage, isLikelyMutatingCommand, matchCommandPattern } from './memory-delivery-format.mjs';
import { matchGlob } from './path-glob.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { scoreKeywordHit } from '../modules/quota-guard/memory-delivery.mjs';
import { triggersAt } from './evolution-attribution.mjs';

const IDLE_MS = 10 * 60_000;
const cache = new Map();

function relevantAction(call, memory, root, behavior) {
  if (call.command && memory.commands.some(p => matchCommandPattern(p, call.command))) return 'command';
  if (behavior && memory.behaviors.has('answer_before_act')) return 'behavior';
  for (const file of call.editPaths) {
    const path = displayPathForWorkspace(file, root);
    if (memory.paths.some(p => matchGlob(p, path))) return 'path';
  }
  return '';
}

function successful(call, entry) {
  if (entry.is_error || entry.isError || entry.error) return false;
  if (call.kind === 'command') {
    const outcome = extractCommandOutcome(entry.content);
    // extractCommandOutcome 对没有退出码的普通文本兼容旧配对。此处只认有正面依据的成功。
    return outcome.kind === 'success' && /^Command exited with code 0\b/i.test(outcome.cleanText);
  }
  const text = String(entry.content || '').replace(/^(?:Created At|Completed At):[^\n]*\n/gim, '').trim();
  if (call.kind === 'read') return Boolean(text) && !/^(?:error|failed|tool call denied|no such file)/i.test(text);
  return /^(?:applied edits to |success(?:fully)?\b|file (?:written|edited|updated|created)\b|已(?:成功|应用|写入|编辑))/i.test(text);
}

function inspect(entries, participants, scope, nowMs, proof) {
  let batch = pendingToolBatch([]);
  let answered = false;
  let question = false;
  let last = 0;
  let closing = false;
  let future = false;
  const uses = new Map();
  const uncertain = new Map();
  const incomplete = () => {
    for (const call of batch.remaining) {
      for (const item of call.actions) uncertain.set(item.id, Math.max(uncertain.get(item.id) || 0, item.ts));
    }
  };
  function remember(id, ts, relation, entry) {
    if (!uses.has(id)) uses.set(id, []);
    uses.get(id).push({ ts, relation, entryHash: transcriptEntryHash(entry) });
  }
  for (const entry of entries) {
    const ts = entryTsMs(entry);
    if (!(ts > 0) || entry.type === 'TRANSCRIPT_GAP') {
      proof.complete = false;
      batch.discardUnnumbered();
      continue;
    }
    if (ts > nowMs) { future = true; continue; }
    last = Math.max(last, ts);
    const type = String(entry.type || '').toUpperCase();
    if (type === 'GENERIC') {
      const call = batch.take(entry);
      if (!call?.actions.length) continue;
      const ok = ts >= call.ts && successful(call, entry);
      for (const item of call.actions) {
        if (ok && item.relation !== 'unanswered') remember(item.id, ts, item.relation, entry);
        else uncertain.set(item.id, Math.max(uncertain.get(item.id) || 0, ts));
      }
      continue;
    }
    if (type === 'USER_INPUT') {
      incomplete();
      batch = pendingToolBatch([]);
      closing = answered = question = false;
      if (entry.source && entry.source !== 'USER_EXPLICIT') continue;
      const text = cleanUserInputText(entry.content);
      question = isQuestionMessage(text);
      for (const { id, first, memory } of participants) {
        if (first.ts >= ts || !memory.keywords.length) continue;
        if (scoreKeywordHit(triggersAt(memory, ts), text)) remember(id, ts, 'keyword', entry);
      }
      continue;
    }
    if (type !== 'PLANNER_RESPONSE') continue;
    const text = typeof entry.content === 'string' ? redactCredentialText(entry.content).trim() : '';
    const calls = extractToolCallsFromEntry(entry, { traceReads: true });
    closing = Boolean(text) && !calls.length;
    if (text.length >= 30) answered = true;
    const refs = new Set([...text.matchAll(/(?:天工)?记忆\s*[#＃]\s*(\d+)\b/gu)].map(x => Number(x[1])));
    for (const { id, first } of participants) {
      if (first.ts < ts && refs.has(id)) remember(id, ts, 'citation', entry);
    }
    if (!calls.length) continue;
    incomplete();
    for (const call of calls) {
      call.actions = [];
      call.ts = ts;
      if (call.kind !== 'command' && call.kind !== 'edit' && !call.readPath) continue;
      const behavior = question && (call.editPaths.length || (call.command && isLikelyMutatingCommand(call.command)));
      for (const { id, first, memory } of participants) {
        if (first.ts >= ts) continue;
        let relation = call.readPath
          ? (memory.filePath && call.readPath === memory.filePath.replace(/\\/g, '/') ? 'memory_file' : '')
          : relevantAction(call, triggersAt(memory, ts), scope.workspaceRoot, behavior);
        if (relation === 'behavior' && !answered) relation = 'unanswered';
        if (relation) call.actions.push({ id, ts, relation });
      }
    }
    batch = pendingToolBatch(calls);
  }
  incomplete();
  return { uses, uncertain, last, closing, complete: proof.complete && !future, future };
}

export function inspectDeliveredConversation({ root, cid, scope, summary, participants, nowMs }) {
  if (!summary || !scope || scope.pending || !participants.length) return null;
  try {
    const file = join(root, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    const st = assertManagedFile(root, file, { bigint: true });
    if (!st || !st.size) return null;
    // 缓存仅存匹配结果，无命令或对话。会话续写、替换、跨项目、触发器变化、补送都需重算。
    const stamp = createHash('sha256').update(JSON.stringify([file, String(st.ino), String(st.mtimeNs),
      String(st.ctimeNs), String(st.size), scope.workspaceHash,
      participants.map(p => [p.id, p.first.ts, p.memory.triggers, p.memory.filePath])])).digest('hex');
    let facts = cache.get(stamp);
    if (!facts || facts.last > nowMs) {
      const proof = {};
      const entries = readTranscriptEntries(root, file, proof);
      if (!entries.length) return null;
      facts = inspect(entries, participants, scope, nowMs, proof);
      if (!facts.future && facts.complete) {
        if (cache.size >= 256) cache.delete(cache.keys().next().value);
        cache.set(stamp, facts);
      }
    }
    const last = Math.max(facts.last, Number(summary.lastModifiedMs) || 0);
    // IDLE 也可能只是用户回合的边界。要求有真实收尾且等待补记窗口关闭，恢复活动后撤销结论。
    const ended = facts.complete && facts.closing && !summary.isRunning && !summary.killed &&
      summary.status === 'CASCADE_RUN_STATUS_IDLE' && last > 0 && last + IDLE_MS <= nowMs;
    return { ...facts, ended, last };
  } catch { return null; }
}
