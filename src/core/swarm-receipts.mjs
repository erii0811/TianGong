// A requested model or a successful tool call alone never proves a model ran.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAntigravityRoot, readConversationFamilySummaries } from './antigravity-transcript.mjs';
import { isSafeConversationId, requirePlainPath, unwrapJsonString } from './plugin-meta.mjs';
import { getStateKey, updateStateKey } from './state.mjs';
import { appendEvent } from './events.mjs';
import { normalize } from './swarm-routing.mjs';
import { resultHeader } from './tool-result.mjs';

const hash = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
const keyFor = id => hash(id) + '::swarmPending';
const safeModel = value => typeof value === 'string' && /^gemini-[a-z0-9._-]{1,100}$/.test(value) ? value : '';
const fingerprint = (p) => hash(JSON.stringify([p.conversationId, p.toolCall.name, p.toolCall.id]));

function log(ctx, record, action, observed = '') {
  appendEvent({ ts: ctx.now, event: observed ? 'SwarmReceipt' : 'SwarmRoute',
    rule: record.rule || 'explicit', action, role: record.role,
    trace: record.trace, requestedModel: record.requested, routedModel: record.model, actualModel: observed }, ctx);
}

export function recordDecision(payload, route, ctx) {
  const call = payload.toolCall;
  const args = call.args;
  const switching = call.name === 'swarm' && String(args.action).trim().toLowerCase() === 'model';
  const record = {
    trace: fingerprint(payload), at: ctx.now, role: route.role, rule: route.rule,
    requested: safeModel(normalize(args.Model ?? args.model, ctx.catalog)),
    model: safeModel(route.model), name: args.name ? hash(args.name) : '',
    switching, tool: call.name,
    self: switching &&
      /^(?:self|coordinator)?$/i.test(String(args.name || '').trim()),
  };
  const result = route.result;
  log(ctx, record, result.decision === 'deny' ? 'deny' : result.overwrite ? 'rewrite' : 'allow');
  if (!record.model || !call.id || !isSafeConversationId(payload.conversationId) || result.decision === 'deny') return;
  updateStateKey(keyFor(payload.conversationId), prev => ({
    items: [...(prev?.items || []).filter(i => i.trace !== record.trace), record].slice(-32),
  }), ctx);
}

export function recordToolCompletion(payload, ctx) {
  if (!payload.toolCall?.id || !isSafeConversationId(payload.conversationId)) return;
  const trace = fingerprint(payload);
  const body = parseResult(payload.result);
  const child = body?.conversation_id || body?.conversationId || body?.member?.conversationId;
  const failed = payload.isError === true || payload.error || body?.error || body?.success === false ||
    body?.isError === true || body?.is_error === true || /fail|error|cancel/i.test(String(payload.status)) ||
    body?.ok === false || (body?.status && !/^(added|created|switched|changed|done|success|completed|ok)$/i.test(body.status));
  updateStateKey(keyFor(payload.conversationId), prev => {
    if (!prev?.items?.some(r => r.trace === trace)) return;
    return { items: prev.items.flatMap(r => {
      if (r.trace !== trace) return [r];
      if (failed) return [];
      const success = body?.success === true || body?.ok === true || Boolean(body?.status);
      return [{ ...r, completed: true, confirmed: success, child: isSafeConversationId(child) ? hash(child) : '' }];
    }) };
  }, ctx);
  verifyPending(payload.conversationId, ctx);
}

// Only read a direct, uniquely identified member's planner events, never the
// coordinator's model as a proxy for a worker or arbitrary paths from tools.
function parseResult(raw) {
  if (typeof raw !== 'string') return raw;
  const first = resultHeader(raw).body.replace(/^A pre-tool hook changed the arguments of this tool call before it ran\. Changed: [^\n{}]+\n/i, '');
  return unwrapJsonString(resultHeader(first).body);
}

function transcript(id, ctx) {
  const file = join(getAntigravityRoot(ctx.appDataDir), 'brain', id,
    '.system_generated', 'logs', 'transcript_full.jsonl');
  if (requirePlainPath(file).size > 4 * 1024 * 1024) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
}

// Older CLI PostToolUse has no result. Require a matching adjacent tool
// receipt, not just a matching name (an old worker may have the same name).
function createdMember(entries, record) {
  const ids = [];
  for (let i = 1; i < entries.length; i++) {
    const request = entries[i - 1], receipt = entries[i];
    if (request.type !== 'PLANNER_RESPONSE' || request.tool_calls?.length !== 1 ||
      receipt.type !== 'GENERIC' || receipt.status !== 'DONE' || receipt.truncated_fields?.length) continue;
    const call = request.tool_calls[0];
    if ([call.id, call.tool_call_id, receipt.tool_call_id, receipt.toolCallId].some(callId => callId &&
        hash(JSON.stringify([record.parent, record.tool, callId])) !== record.trace)) continue;
    if (call.name !== record.tool || !['add', 'create'].includes(call.args?.action) ||
        hash(call.args.name) !== record.name) continue;
    const body = parseResult(receipt.content);
    const completed = Date.parse(resultHeader(receipt.content).completed);
    if (body?.status === 'added' && body.success !== false && body.ok !== false && !body.error &&
        hash(body.name) === record.name && isSafeConversationId(body.conversation_id) &&
        completed >= record.at - 999 && completed <= record.at + 60_000) ids.push(hash(body.conversation_id));
  }
  return ids.length === 1 ? ids[0] : '';
}

function firstModel(row, record, ctx) {
  try {
    for (const event of transcript(row.conversationId, ctx)) {
      const time = Date.parse(event.created_at);
      // CLI 1.5.16 rounds created_at down to seconds. A new member can
      // already have finished in that second. Never round down a self switch.
      const floor = record.switching ? record.at : Math.floor(record.at / 1000) * 1000;
      if (event.type === 'PLANNER_RESPONSE' && event.status === 'DONE') {
        if (record.switching && time < floor) continue;
        if (!(time >= floor && time <= ctx.now)) return '';
        return safeModel(normalize(event.model, ctx.catalog));
      }
    }
    return '';
  } catch { return ''; }
}

export function verifyPending(id, ctx) {
  if (!isSafeConversationId(id)) return;
  const key = keyFor(id);
  const pending = getStateKey(key, ctx)?.items;
  if (!pending?.length) return;
  const family = readConversationFamilySummaries(id, { appDataDir: ctx.appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
  const parent = family.find(row => row.conversationId === id);
  const done = new Map();
  let entries;
  for (const r of pending) {
    if (ctx.now - r.at > 60 * 60_000) { done.set(r.trace, ''); continue; }
    if (!r.completed || !parent?.projectId) continue;
    let child = r.child;
    if (!r.switching && !child && r.tool === 'swarm') {
      try { child = createdMember(entries ??= transcript(id, ctx), { ...r, parent: id }); } catch { continue; }
    }
    if (r.switching ? !r.confirmed : !child) continue;
    const candidates = family.filter(row => row.projectId === parent.projectId && !row.isForked &&
      isSafeConversationId(row.conversationId) && (r.self ? row === parent :
        row.parentConversationId === id && (!r.name || hash(row.agentName) === r.name) &&
          (!child || hash(row.conversationId) === child)));
    if (candidates.length !== 1) continue;
    const actual = firstModel(candidates[0], r, ctx);
    if (actual) done.set(r.trace, actual);
  }
  if (!done.size) return;
  const confirmed = [];
  const written = updateStateKey(key, prev => ({ items: (prev?.items || []).filter(r => {
    if (!done.has(r.trace)) return true;
    if (done.get(r.trace)) confirmed.push(r);
    return false;
  }) }), ctx);
  if (written) for (const r of confirmed) {
    const actual = done.get(r.trace);
    log(ctx, r, actual === r.model ? 'verified' : 'mismatch', actual);
  }
}
