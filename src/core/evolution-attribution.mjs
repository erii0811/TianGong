/**
 * scan 的只读归因（§7.2）。触发器决定某一条线索是否相关，不能让同主题的其他线索
 * 借用这条关联。送达另查实际账本，当前触发器能命中不等于当时已经送达。
 */
import { join } from 'node:path';
import { getAntigravityRoot, readConversationSummaries } from './antigravity-db.mjs';
import { readMemoryIndex, readMemorySnapshotInTx } from './evolution-store.mjs';
import { hostAllows, matchCommandPattern } from './memory-delivery-format.mjs';
import { matchGlob } from './path-glob.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { assertManagedFile, readImportEnabledForDelivery } from './tiangong-home.mjs';
import { scoreKeywordHit } from '../modules/quota-guard/memory-delivery.mjs';

const DELIVERY_CHANNELS = new Set(['session_start', 'dispatch_brief', 'context_reminder', 'guard', 'memory_get']);

function parseObject(value) {
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

// 仅读取本项目有效记忆与可跨项目使用的记忆。技术栈以已发布到本项目的索引为准。
// 快照沿用送达层的凭据检查，停用的外部记忆连标题也不展示。
export function readScanMemories(db, { dataDir, wsHash, nowMs }) {
  const memories = new Map();
  const rows = db.prepare(`
    SELECT id, scope, source_type FROM project_memories
    WHERE status = 'active' AND created_ms <= ?
      AND (source_type <> 'external' OR external_state = 'active')
      AND ((workspace_hash = ? AND workspace_hash <> '' AND scope IN ('project_private', 'project_shared'))
        OR scope IN ('global', 'stack'))
    ORDER BY updated_ms DESC, id DESC
  `).all(nowMs, wsHash);
  const stackIds = rows.some(r => r.scope === 'stack')
    ? new Set(readMemoryIndex(wsHash, { dataDir })?.entries?.filter(e => e.scope === 'stack').map(e => e.id)) : null;
  const approved = db.prepare("SELECT decided_ms FROM evolution_inbox WHERE id = ? AND status = 'approved'");
  const importEnabled = new Map();
  for (const row of rows) {
    if (row.scope === 'stack' && !stackIds.has(row.id)) continue;
    const m = readMemorySnapshotInTx(db, row.id);
    if (!m || !hostAllows(m)) continue;
    const e = m.sourceEvidence;
    if (row.source_type === 'external') {
      if (!e.importer) continue;
      if (!importEnabled.has(e.importer)) {
        importEnabled.set(e.importer, readImportEnabledForDelivery(e.importer, { dataDir }) === true);
      }
      if (!importEnabled.get(e.importer)) continue;
    }
    const proposalId = Number.isSafeInteger(e.proposalId) && e.proposalId > 0 ? e.proposalId : null;
    const decision = proposalId ? approved.get(proposalId) : null;
    const adoptedMs = Math.max(m.createdMs, Number(decision?.decided_ms) || 0);
    if (adoptedMs > nowMs) continue;
    const topics = new Set([e.topicKey, e.clusterKey, e.cluster, e.clusters, e.topicKeys].flat()
      .filter(v => typeof v === 'string' && v));
    for (const rule of [e.rule, e.rules].flat()) {
      if (typeof rule === 'string' && rule) topics.add('gate_intercept:' + rule);
    }
    if (e.source === 'correction_fallback' && e.category) topics.add('user_feedback:' + e.category);
    if (e.source === 'degrade_event' && e.category) topics.add('degrade_event:' + e.category);
    const values = kind => m.triggers.filter(t => t.kind === kind).map(t => t.value);
    memories.set(m.id, {
      memoryId: m.id, title: redactCredentialText(m.title), scope: m.scope, adoptedMs, topics,
      codeAnchors: m.workspaceHash === wsHash ? m.codeAnchors : [],
      proposalId: decision ? proposalId : null,
      fingerprints: new Set(values('fingerprint')), categories: new Set(values('error_category')),
      commands: values('command'), paths: values('path'), keywords: values('keyword'),
      behaviors: new Set(values('behavior'))
    });
  }
  // 明确的已采纳、已合并主题才建立关联。剔除、被改判的记录不产生关联。
  for (const d of db.prepare(`
    SELECT topic_key, memory_id FROM evolve_decisions
    WHERE memory_id IS NOT NULL AND verdict IN ('accepted', 'merged')
      AND overturned_ms IS NULL AND created_ms <= ?
  `).iterate(nowMs)) {
    memories.get(d.memory_id)?.topics.add(d.topic_key);
  }
  return memories;
}

/** 供归因回路与 scan 共用。入参是逐条完成脱敏和类别判定的线索。 */
export function signalMemoryRelation(memory, topic, { row, payload, relativePath }) {
  if (memory.topics.has(topic.key)) return 'topic';
  if (topic.type === 'cmd_fail') {
    if (row.fingerprint && memory.fingerprints.has(row.fingerprint.toLowerCase())) return 'fingerprint';
    if (memory.categories.has(topic.category)) return 'error_category';
    const command = payload.command || row.target;
    if (command && memory.commands.some(p => matchCommandPattern(p, command))) return 'command';
  }
  if (topic.type === 'repeat_file_edit' && relativePath && memory.paths.some(p => matchGlob(p, relativePath))) return 'path';
  if (topic.key === 'user_feedback:acted_before_answer' && memory.behaviors.has('answer_before_act')) return 'behavior';
  if (topic.type === 'memory_intent' || topic.type === 'user_feedback') {
    if (Array.isArray(payload.receipts) && payload.receipts.some(r => r?.status === 'ok' &&
      (r.id === memory.memoryId || (memory.proposalId && r.proposalId === memory.proposalId)))) return 'receipt';
    if (topic.type === 'memory_intent' && memory.keywords.length && scoreKeywordHit(memory, payload.quote)) return 'keyword';
  }
  return '';
}

// 分批按会话编号查，不按扫描窗口截断送达时间。开局补注可能早于近 N 天窗口。
// 同会话取采纳后最早一次实际送达，未回填的派工、无会话的全文读取不推断给父会话。
export function readSignalHistory(db, memories, conversationIds, { untilId, nowMs, wsHash }) {
  const deliveries = new Map();
  const evidence = new Map();
  const children = new Set();
  function remember(cid, memoryId, ts, channel) {
    const memory = memories.get(memoryId);
    if (!memory || !(ts > memory.adoptedMs)) return;
    if (!deliveries.has(cid)) deliveries.set(cid, new Map());
    const byMemory = deliveries.get(cid);
    if (!byMemory.has(memoryId) || byMemory.get(memoryId).ts > ts) {
      byMemory.set(memoryId, { ts, channel });
    }
  }
  for (let i = 0; i < conversationIds.length; i += 400) {
    const batch = conversationIds.slice(i, i + 400);
    const where = `conversation_id IN (${batch.map(() => '?').join(',')}) AND ts <= ?
      AND (workspace_hash = ? OR workspace_hash = '')`;
    const events = db.prepare(`SELECT conversation_id, memory_id, ts, channel, is_subsession, parent_conversation_id,
        event_type, detail_json FROM memory_events WHERE ${where}
        AND event_type IN ('delivered', 'failed', 'missed', 'corrected', 'used')`);
    for (const e of events.iterate(...batch, nowMs, wsHash)) {
      const cid = e.conversation_id;
      if (e.event_type !== 'delivered') {
        // 账本里的关联只对原线索生效，不能把同会话、同类别的其他失败一并归给这条记忆。
        const { signalId } = parseObject(e.detail_json);
        if (!Number.isSafeInteger(signalId) || signalId < 1 || !memories.has(e.memory_id)) continue;
        if (!evidence.has(signalId)) evidence.set(signalId, new Map());
        evidence.get(signalId).set(e.memory_id, cid);
        if (e.is_subsession) children.add(cid);
        continue;
      }
      if (!DELIVERY_CHANNELS.has(e.channel)) continue;
      if (e.channel === 'dispatch_brief' && cid === e.parent_conversation_id) continue;
      if (e.is_subsession || e.channel === 'dispatch_brief' || (e.parent_conversation_id && e.parent_conversation_id !== cid)) {
        children.add(cid);
      }
      remember(cid, e.memory_id, e.ts, e.channel);
    }
    // v0.22 的命中只有原线索，没有 delivered 事件。新版尚未归并的送达也有明确的会话编号。
    const signals = db.prepare(`SELECT conversation_id, ts, signal_type, target, payload_json
      FROM friction_signals WHERE ${where} AND id <= ?
        AND (signal_type = 'memory_hit' OR (signal_type = 'memory_delivery' AND processed = 0))`);
    for (const s of signals.iterate(...batch, nowMs, wsHash, untilId)) {
      const p = parseObject(s.payload_json);
      const channel = s.signal_type === 'memory_hit' ? 'memory_hit' : p.channel || s.target;
      if (s.signal_type === 'memory_delivery' && (!DELIVERY_CHANNELS.has(channel) || channel === 'dispatch_brief')) continue;
      if (p.isSubsession === true) children.add(s.conversation_id);
      const ids = p.ids ?? p.memoryIds;
      if (Array.isArray(ids)) for (const id of ids) remember(s.conversation_id, id, s.ts, channel);
    }
  }
  return { deliveries, children, evidence };
}

function addChildSessions(children, ids, appDataDir) {
  if (!ids.length) return;
  try {
    const root = getAntigravityRoot(appDataDir);
    if (!assertManagedFile(root, join(root, 'conversation_summaries.db'))) return;
    for (const summary of readConversationSummaries({ appDataDir, conversationIds: ids })) {
      if (summary.parentConversationId && summary.parentConversationId !== summary.conversationId) {
        children.add(summary.conversationId);
      }
    }
  } catch { /* 摘要暂不可用时仅采用线索和账本中已知的父子关系 */ }
}

/**
 * 为每个主题独立按记忆聚合。已有审阅标记的复发仍算证据，但不重复加入本次审阅票据。
 * 一个会话可能多次复发，每次都要按当时的时间点判定。
 */
export function annotateRecurrences(db, topics, memories, opts) {
  const conversations = new Set();
  for (const topic of topics) {
    topic.relatedMemories = [];
    for (const { row } of topic.rows) if (row.conversation_id) conversations.add(row.conversation_id);
  }
  if (!memories.size) return;
  const { deliveries, children, evidence } = readSignalHistory(db, memories, [...conversations], opts);
  for (const topic of topics) {
    for (const { row, payload } of topic.rows) {
      if (payload.isChild === true || (payload.parentConversationId && payload.parentConversationId !== row.conversation_id)) {
        children.add(row.conversation_id);
      }
    }
  }
  addChildSessions(children, [...conversations].filter(cid => !children.has(cid)), opts.appDataDir);
  for (const topic of topics) {
    for (const memory of memories.values()) {
      const { memoryId, title, scope, adoptedMs } = memory;
      const sessions = new Set();
      const recurrences = [];
      let related = false;
      for (const input of topic.rows) {
        const { row } = input;
        const conv = row.conversation_id;
        const via = conv && evidence.get(row.id)?.get(memoryId) === conv
          ? 'ledger' : signalMemoryRelation(memory, topic, input);
        if (!via) continue;
        related = true;
        if (!(adoptedMs > 0 && row.ts > adoptedMs)) continue;
        if (conv) sessions.add(conv);
        const delivery = deliveries.get(conv)?.get(memoryId);
        const delivered = Boolean(delivery && delivery.ts < row.ts);
        recurrences.push({
          signalId: row.id, ts: row.ts, conv, via, isChild: Boolean(conv && children.has(conv)), delivered,
          ...(delivered ? { deliveredMs: delivery.ts, channel: delivery.channel } : {})
        });
      }
      if (related) topic.relatedMemories.push({
        memoryId, title, scope, adoptedMs, recurrenceCount: recurrences.length, sessionCount: sessions.size,
        childSessionCount: [...sessions].filter(cid => children.has(cid)).length,
        deliveredCount: recurrences.filter(r => r.delivered).length, recurrences
      });
    }
  }
}
