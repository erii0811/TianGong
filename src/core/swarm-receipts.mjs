// A requested model or a successful tool call alone never proves a model ran.
// Dispatch snapshots are frozen at PreToolUse (after hook merge & redaction) and
// never rewritten by later tier rebinds, gateway toggles, or process restarts.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAntigravityRoot, readConversationFamilySummaries } from './antigravity-transcript.mjs';
import {
  SWARM_EVENT_MODES,
  SWARM_EVENT_ROLES,
  SWARM_UNVERIFIABLE_REASONS,
  appendEvent,
} from './events.mjs';
import {
  GATEWAY_EXPLICIT_TIERS,
  GATEWAY_TIERS,
  MODEL_CREDENTIAL_SEG_RE,
  gatewayForRoles,
  isGatewayConfirmed,
  isValidGatewayModelId,
  resolveExplicitTierModel,
} from './gateway-models.mjs';
import {
  isSafeConversationId,
  requirePlainPath,
  unwrapJsonString,
} from './plugin-meta.mjs';
import { detectCredentialLabel, redactCredentialsDeep } from './privacy-redact.mjs';
import { getStateKey, updateStateKey } from './state.mjs';
import { normalize } from './swarm-routing.mjs';
import { classifyToolResult, resultHeader } from './tool-result.mjs';

export const SNAPSHOT_SCHEMA_VERSION = 2;
export const RECEIPT_TIMEOUT_MS = 60 * 60_000;

const MAX_PENDING_ITEMS = 32;
const MAX_SETTLED_ENTRIES = 128;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_DESCRIPTOR_BYTES = 128 * 1024;
const TRANSCRIPT_RECEIPT_WINDOW_MS = 60_000;

const MODE_SET = new Set(SWARM_EVENT_MODES);
const ROLE_SET = new Set(SWARM_EVENT_ROLES);
const TIER_SET = new Set(GATEWAY_TIERS);
const EXPLICIT_TIER_SET = new Set(GATEWAY_EXPLICIT_TIERS);
const UNVERIFIABLE_REASON_SET = new Set(SWARM_UNVERIFIABLE_REASONS);
const INVALID_TIER_DETAIL_REASONS = new Set(['multiple_elements', 'invalid_element', 'not_array', 'invalid_tier']);
const HEX_16_RE = /^[a-f0-9]{16}$/;
const NATIVE_MODEL_RE = /^gemini-[a-z0-9._-]{1,100}$/;
const NATIVE_DISPLAY_STAGE_RE = /\s*\[(?:planner|execution)\]$/i;
const NATIVE_DISPLAY_EFFORT_RE = /\s*\((?:low|medium|high|xhigh|extra[ -]?high|max)\)$/i;
const NATIVE_DISPLAY_BASE_RE = /^gemini(?:\s+[a-z0-9]+(?:\.[a-z0-9]+)*){1,5}$/i;
const NATIVE_ID_BASE_RE = /^gemini[-_][a-z0-9._-]{1,100}$/i;
const UNSAFE_CONTROL_RE = /[\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2066-\u2069]/;
const SAFE_RULE_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const FAILURE_STATUS_RE = /(?:fail|error|cancel|abort|deny|denied|reject|timeout|timed_out)/i;
const CREATE_SUCCESS_STATUS_RE = /^(?:added|created|done|success|succeeded|completed|ok)$/i;
const SWITCH_SUCCESS_STATUS_RE = /^(?:switched|changed|updated|done|success|succeeded|completed|ok)$/i;
const HOOK_CHANGE_BANNER_RE = /^A pre-tool hook changed the arguments of this tool call before it ran\. Changed: [^\n{}]+\r?\n+/i;
const SUBAGENT_BANNER_RE = /^Created the following subagent:\r?\n(\{[\s\S]*?\})(?:\r?\nThe subagent will send you a message[^\n]*)?$/i;
const TEXT_ERROR_RE = /^(?:Encountered error in step execution:|tool call denied\b|permission denied\b|access denied\b|not authorized\b|error(?:\b|:)|failed\b|unable to\b|cannot\b|cancel(?:l)?ed\b|拒绝访问|权限不足|无权访问|工具调用失败|已取消)/i;

const hash = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
const keyFor = (conversationId) => `${hash(conversationId)}::swarmPending`;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeToolName(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function fingerprint(conversationId, toolName, callId) {
  return hash(JSON.stringify([hash(conversationId), normalizeToolName(toolName), String(callId)]));
}

function safeNativeModel(value) {
  return typeof value === 'string'
    && NATIVE_MODEL_RE.test(value)
    && !detectCredentialLabel(value)
    && !MODEL_CREDENTIAL_SEG_RE.test(value)
    ? value
    : '';
}

function scanBoundarySuffixes(text) {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (/[a-zA-Z0-9]/.test(ch)) continue;
    if (ch === '-' && detectCredentialLabel(text.slice(i))) return true;
    if (i + 1 < text.length && detectCredentialLabel(text.slice(i + 1))) return true;
  }
  return false;
}

function hasEmbeddedCredential(trimmed) {
  if (!trimmed) return false;
  if (detectCredentialLabel(trimmed) || MODEL_CREDENTIAL_SEG_RE.test(trimmed)) return true;
  if (/\s/.test(trimmed) || trimmed.includes(':')) {
    if (trimmed.length > 256) return true;
    if (scanBoundarySuffixes(trimmed)) return true;
    if (trimmed.includes('_-')) {
      const detached = trimmed.replace(/_(?=-)/g, ' ');
      if (detectCredentialLabel(detached) || scanBoundarySuffixes(detached)) return true;
    }
  }
  return false;
}

function safeGatewayModel(value) {
  return typeof value === 'string'
    && isValidGatewayModelId(value)
    && !hasEmbeddedCredential(value)
    ? value
    : '';
}

function matchesCatalogDisplayBase(base, catalog) {
  if (!base || !Array.isArray(catalog)) return false;
  const target = base.toLowerCase();
  for (const entry of catalog) {
    if (!isPlainObject(entry) || typeof entry.label !== 'string') continue;
    if (!safeNativeModel(entry.id)) continue;
    const labelBase = entry.label.trim().replace(NATIVE_DISPLAY_EFFORT_RE, '').trim();
    if (!labelBase || UNSAFE_CONTROL_RE.test(labelBase) || hasEmbeddedCredential(labelBase)) continue;
    if (labelBase.toLowerCase() === target) return true;
  }
  return false;
}

function safeNormalizedNativeModel(raw, catalog) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_CONTROL_RE.test(trimmed) || hasEmbeddedCredential(trimmed)) {
    return '';
  }
  if (/\s/.test(trimmed)) {
    const base = trimmed
      .replace(NATIVE_DISPLAY_STAGE_RE, '')
      .replace(NATIVE_DISPLAY_EFFORT_RE, '')
      .trim();
    if (!NATIVE_DISPLAY_BASE_RE.test(base) && !NATIVE_ID_BASE_RE.test(base) && !matchesCatalogDisplayBase(base, catalog)) {
      return '';
    }
  }
  return safeNativeModel(normalize(trimmed, catalog));
}

function safeToolTier(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return TIER_SET.has(trimmed) ? trimmed : '';
}

function safeStrictModel(value, catalog) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || hasEmbeddedCredential(trimmed)) {
    return '';
  }
  if (isValidGatewayModelId(value)) return value;
  const native = safeNativeModel(value);
  if (native) return native;
  return safeNormalizedNativeModel(trimmed, catalog);
}

function safeRecordExpectedModel(record, mode) {
  return mode === 'gateway'
    ? safeGatewayModel(record?.expectedModel)
    : (safeNativeModel(record?.expectedModel) || safeNativeModel(record?.model));
}

function safeRole(value) {
  return typeof value === 'string' && ROLE_SET.has(value) ? value : '';
}

function safeRule(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!SAFE_RULE_RE.test(trimmed) || hasEmbeddedCredential(trimmed)) return '';
  return trimmed;
}

function safeReason(value) {
  return typeof value === 'string' && UNVERIFIABLE_REASON_SET.has(value) ? value : '';
}

function safeConfigVersion(value) {
  return typeof value === 'string' && HEX_16_RE.test(value) ? value : '';
}

function safeAmbiguousTiers(value) {
  if (!Array.isArray(value)) return [];
  const present = new Set();
  for (const item of value) {
    if (typeof item === 'string' && EXPLICIT_TIER_SET.has(item)) present.add(item);
  }
  return GATEWAY_EXPLICIT_TIERS.filter((tier) => present.has(tier));
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return NaN;
  const parsed = Date.parse(raw.trim());
  return Number.isFinite(parsed) ? parsed : NaN;
}

function resolveNow(ctx) {
  if (typeof ctx?.now === 'function') {
    const val = ctx.now();
    if (Number.isFinite(val)) return val;
  }
  return Number.isFinite(ctx?.now) ? ctx.now : Date.now();
}

function readCasePair(obj, upperKey, lowerKey) {
  if (!isPlainObject(obj)) return { present: false, conflict: false, value: '' };
  const hasUpper = Object.hasOwn(obj, upperKey) && obj[upperKey] !== undefined && obj[upperKey] !== null;
  const hasLower = Object.hasOwn(obj, lowerKey) && obj[lowerKey] !== undefined && obj[lowerKey] !== null;
  if (!hasUpper && !hasLower) return { present: false, conflict: false, value: '' };
  const upperVal = hasUpper ? String(unwrapJsonString(obj[upperKey]) ?? '').trim() : '';
  const lowerVal = hasLower ? String(unwrapJsonString(obj[lowerKey]) ?? '').trim() : '';
  if (hasUpper && hasLower && upperVal !== lowerVal) {
    return { present: true, conflict: true, value: '' };
  }
  return { present: true, conflict: false, value: hasUpper ? upperVal : lowerVal };
}

function safeOverwritePatch(rawOverwrite) {
  if (!isPlainObject(rawOverwrite)) return null;
  const checked = redactCredentialsDeep(rawOverwrite);
  if (checked.failed || checked.count) return null;
  if (JSON.stringify(checked.value) !== JSON.stringify(rawOverwrite)) return null;
  return rawOverwrite;
}

function extractFinalModelArg(args, effectiveOverwrite) {
  const fromOverwrite = readCasePair(effectiveOverwrite, 'Model', 'model');
  if (fromOverwrite.present) {
    return { ...fromOverwrite, fromOverwrite: true };
  }
  const fromArgs = readCasePair(args, 'Model', 'model');
  return { ...fromArgs, fromOverwrite: false };
}

function logRouteEvent(ctx, record, action, { ambiguousTiers = [] } = {}) {
  const now = resolveNow(ctx);
  const mode = MODE_SET.has(record.mode) ? record.mode : 'native';
  const tier = mode === 'gateway' ? safeToolTier(record.tier) : '';
  const finalTier = mode === 'gateway' ? safeToolTier(record.finalTier) : '';
  const callerModel = safeStrictModel(record.callerModel, ctx?.catalog);
  const roleSelection = safeStrictModel(record.roleSelection, ctx?.catalog);
  const expectedModel = mode === 'gateway'
    ? safeGatewayModel(record.expectedModel)
    : safeNativeModel(record.expectedModel);
  const requested = mode === 'gateway' ? tier : safeNativeModel(record.requested);
  const routed = mode === 'gateway' ? finalTier : expectedModel;
  const gatewayConfigVersion = safeConfigVersion(record.gatewayConfigVersion);
  const safeAmbiguous = safeAmbiguousTiers(ambiguousTiers);

  appendEvent({
    ts: now,
    event: 'SwarmRoute',
    rule: safeRule(record.rule) || 'explicit',
    action,
    role: safeRole(record.role),
    trace: typeof record.trace === 'string' && HEX_16_RE.test(record.trace) ? record.trace : '',
    mode,
    ...(tier ? { tier } : {}),
    ...(finalTier ? { finalTier } : {}),
    ...(callerModel ? { callerModel } : {}),
    ...(roleSelection ? { roleSelection } : {}),
    ...(expectedModel ? { expectedModel } : {}),
    ...(gatewayConfigVersion ? { gatewayConfigVersion } : {}),
    ...(safeAmbiguous.length ? { ambiguousTiers: safeAmbiguous } : {}),
    requestedModel: requested,
    routedModel: routed,
    actualModel: '',
  }, ctx);
}

function logReceiptEvent(ctx, record, receiptStatus, { observedModel = '', unverifiableReason = '' } = {}) {
  const now = resolveNow(ctx);
  const mode = MODE_SET.has(record.mode) ? record.mode : 'native';
  const expected = safeRecordExpectedModel(record, mode);
  const tier = mode === 'gateway' ? safeToolTier(record.tier) : '';
  const finalTier = mode === 'gateway' ? safeToolTier(record.finalTier) : '';
  const callerModel = safeStrictModel(record.callerModel, ctx?.catalog);
  const roleSelection = safeStrictModel(record.roleSelection, ctx?.catalog);
  const requested = mode === 'gateway'
    ? tier
    : safeNativeModel(record.requested);
  const routed = mode === 'gateway'
    ? finalTier
    : safeNativeModel(expected);
  const validObserved = mode === 'gateway'
    ? safeGatewayModel(observedModel)
    : safeNativeModel(observedModel);
  const reason = receiptStatus === 'unverifiable' ? safeReason(unverifiableReason) : '';
  const gatewayConfigVersion = safeConfigVersion(record.gatewayConfigVersion);

  appendEvent({
    ts: now,
    event: 'SwarmReceipt',
    rule: safeRule(record.rule) || 'explicit',
    action: receiptStatus,
    role: safeRole(record.role),
    trace: typeof record.trace === 'string' && HEX_16_RE.test(record.trace) ? record.trace : '',
    mode,
    ...(tier ? { tier } : {}),
    ...(finalTier ? { finalTier } : {}),
    ...(callerModel ? { callerModel } : {}),
    ...(roleSelection ? { roleSelection } : {}),
    ...(expected ? { expectedModel: expected } : {}),
    ...(validObserved ? { observedModel: validObserved } : {}),
    receiptStatus,
    ...(reason ? { unverifiableReason: reason } : {}),
    ...(gatewayConfigVersion ? { gatewayConfigVersion } : {}),
    requestedModel: requested,
    routedModel: routed,
    actualModel: mode === 'native' ? validObserved : '',
  }, ctx);
  return { mode, finalTier, expectedModel: expected, observedModel: validObserved };
}

function pruneSettledMap(settled) {
  if (!isPlainObject(settled)) return {};
  const entries = Object.entries(settled).filter(
    ([trace, meta]) => HEX_16_RE.test(trace) && isPlainObject(meta) && Number.isFinite(meta.at)
  );
  if (entries.length <= MAX_SETTLED_ENTRIES) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  return Object.fromEntries(entries.slice(0, MAX_SETTLED_ENTRIES));
}

function isValidSnapshot(record) {
  if (!isPlainObject(record)) return false;
  if (record.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return false;
  if (!MODE_SET.has(record.mode)) return false;
  if (!HEX_16_RE.test(record.trace || '')) return false;
  if (!Number.isFinite(record.dispatchedAt)) return false;
  if (typeof record.expectedModel !== 'string') return false;
  if (record.tool !== 'swarm' && record.tool !== 'invoke_subagent') return false;
  if (record.mode === 'gateway' && record.expectedModel &&
      (!safeGatewayModel(record.expectedModel) || !EXPLICIT_TIER_SET.has(record.finalTier))) return false;
  if (record.mode === 'native' && record.expectedModel && !safeNativeModel(record.expectedModel)) return false;
  return true;
}

/**
 * 记录一次派工决策：
 * - 始终写入脱敏的 SwarmRoute 事件；
 * - 仅当最终决策（所有 Hook 合并与脱敏后）为 allow 时，才落盘不可变待核验快照；
 * - 落盘快照严禁包含请求正文、凭据、原始会话 ID、原始调用 ID 或宿主配置全文。
 */
export function recordDecision(payload, route, ctx = {}, options = {}) {
  try {
    const call = payload?.toolCall;
    const args = call?.args;
    const tool = normalizeToolName(call?.name);
    if (!isPlainObject(args) || (tool !== 'swarm' && tool !== 'invoke_subagent')) {
      return { recorded: false, decision: 'ignored', mode: 'native', trace: '', snapshot: null };
    }

    const action = tool === 'swarm'
      ? String(args.action ?? '').trim().toLowerCase()
      : 'invoke';
    if (tool === 'swarm' && !['add', 'create', 'model'].includes(action)) {
      return { recorded: false, decision: 'ignored', mode: 'native', trace: '', snapshot: null };
    }

    const now = resolveNow(ctx);
    const hasConversationId = isSafeConversationId(payload?.conversationId);
    const hasCallId = call?.id !== undefined && call?.id !== null && String(call.id).length > 0;
    const trace = hasConversationId && hasCallId
      ? fingerprint(payload.conversationId, tool, call.id)
      : hash(JSON.stringify([String(payload?.conversationId || ''), tool, String(call?.id || '')]));

    const trustedGw = options?.gateway
      ?? route?.gateway
      ?? gatewayForRoles(ctx?.settings?.modules?.quotaGuard?.modelRouting?.roles);

    let mode = 'native';
    if (options?.mode === 'gateway' || route?.mode === 'gateway') {
      mode = 'gateway';
    } else if (options?.mode === 'native' || route?.mode === 'native') {
      mode = 'native';
    } else if (isGatewayConfirmed(trustedGw)) {
      mode = 'gateway';
    }

    const explicitFinalResult = options?.finalResult ?? ctx?.finalResult ?? route?.finalResult ?? null;
    const baseResult = explicitFinalResult || route?.result || {};
    const finalDecision = typeof baseResult.decision === 'string' && baseResult.decision
      ? baseResult.decision
      : 'deny';
    const effectiveOverwrite = explicitFinalResult
      ? safeOverwritePatch(explicitFinalResult.overwrite)
      : safeOverwritePatch(route?.result?.overwrite);
    const hasEffectiveOverwrite = Boolean(effectiveOverwrite && Object.keys(effectiveOverwrite).length > 0);

    const requestedPair = readCasePair(args, 'Model', 'model');
    const finalModelPair = extractFinalModelArg(args, effectiveOverwrite);

    const switching = tool === 'swarm' && action === 'model';
    const rawName = tool === 'swarm' && typeof args.name === 'string' ? args.name.trim() : '';
    const self = switching && (!rawName || /^(?:self|coordinator)$/i.test(rawName));
    const forkPair = tool === 'swarm' && (action === 'add' || action === 'create')
      ? readCasePair(args, 'Fork', 'fork')
      : { present: false, conflict: false, value: '' };
    const forked = Boolean(forkPair.conflict || forkPair.value);
    const typePair = tool === 'invoke_subagent'
      ? readCasePair(args, 'TypeName', 'typeName')
      : { present: false, conflict: false, value: '' };
    const subRolePair = tool === 'invoke_subagent'
      ? readCasePair(args, 'Role', 'role')
      : { present: false, conflict: false, value: '' };

    const ambiguousDispatch = Boolean(
      (tool === 'swarm' && (action === 'add' || action === 'create') &&
        (Array.isArray(args.tasks) || Array.isArray(args.Tasks) || Number(args.n) > 1 || Number(args.N) > 1))
      || (switching && /^all$/i.test(rawName))
      || typePair.conflict
      || subRolePair.conflict
    );

    const callerModel = safeStrictModel(
      options?.callerModel ?? route?.callerModel ?? payload?.callerModel ?? payload?.model ?? '',
      ctx?.catalog
    );
    const roleSelection = safeStrictModel(
      options?.roleSelection ?? route?.roleSelection ?? '',
      ctx?.catalog
    );
    const gatewayConfigVersion = mode === 'gateway'
      ? safeConfigVersion(
          options?.gatewayConfigVersion
          ?? route?.gatewayConfigVersion
          ?? trustedGw?.configVersion
          ?? ctx?.settings?.modules?.quotaGuard?.modelRouting?.gatewayConfigVersion
          ?? ''
        )
      : '';

    let tier = '';
    let finalTier = '';
    let requested = '';
    let expectedModel = '';
    let unverifiableReason = '';
    const routeHadModelOverwrite = Boolean(
      isPlainObject(route?.result?.overwrite)
      && (Object.hasOwn(route.result.overwrite, 'model') || Object.hasOwn(route.result.overwrite, 'Model'))
    );

    if (mode === 'gateway') {
      tier = safeToolTier(route?.tier ?? (requestedPair.conflict ? '' : requestedPair.value));

      if (finalDecision === 'allow') {
        const rawFinalTier = finalModelPair.fromOverwrite
          ? (finalModelPair.conflict ? '' : finalModelPair.value)
          : (finalModelPair.conflict
              ? ''
              : (finalModelPair.present && finalModelPair.value !== '' ? finalModelPair.value : 'inherit'));
        finalTier = safeToolTier(rawFinalTier);

        const routeTier = safeToolTier(route?.finalTier);
        const sameTierAsRoute = Boolean(routeTier && routeTier === finalTier);

        if (trustedGw?.sourceStatus === 'unconfirmed' || route?.sourceStatus === 'unconfirmed') {
          expectedModel = '';
          unverifiableReason = 'config_unconfirmed';
        } else if (finalTier === 'inherit') {
          expectedModel = '';
          unverifiableReason = sameTierAsRoute
            ? (safeReason(route?.unverifiableReason) || 'inherit_unknown_caller')
            : 'inherit_unknown_caller';
        } else if (EXPLICIT_TIER_SET.has(finalTier)) {
          if (sameTierAsRoute && safeGatewayModel(route?.expectedModel)) {
            expectedModel = route.expectedModel;
          } else if (sameTierAsRoute && route?.expectedModel === '') {
            expectedModel = '';
            unverifiableReason = safeReason(route?.unverifiableReason) || 'tier_unbound';
          } else if (isGatewayConfirmed(trustedGw)) {
            const resolved = resolveExplicitTierModel(trustedGw, finalTier);
            if (resolved.status === 'bound' && safeGatewayModel(resolved.modelId)) {
              expectedModel = resolved.modelId;
            } else {
              expectedModel = '';
              const mappedReason = resolved.status === 'bound' || INVALID_TIER_DETAIL_REASONS.has(resolved.reason)
                ? 'tier_invalid'
                : 'tier_unbound';
              unverifiableReason = sameTierAsRoute
                ? (safeReason(route?.unverifiableReason) || mappedReason)
                : mappedReason;
            }
          } else if (!routeTier && !finalModelPair.fromOverwrite && !routeHadModelOverwrite && safeGatewayModel(route?.expectedModel)) {
            expectedModel = route.expectedModel;
          } else {
            expectedModel = '';
            unverifiableReason = sameTierAsRoute
              ? (safeReason(route?.unverifiableReason) || 'tier_unbound')
              : 'tier_unbound';
          }
        } else {
          expectedModel = '';
          unverifiableReason = 'tier_invalid';
        }
      }
    } else {
      requested = requestedPair.conflict ? '' : safeNormalizedNativeModel(requestedPair.value, ctx?.catalog);
      if (finalModelPair.fromOverwrite) {
        expectedModel = finalModelPair.conflict
          ? ''
          : safeNormalizedNativeModel(finalModelPair.value, ctx?.catalog);
      } else if (routeHadModelOverwrite) {
        // An earlier overwrite was dropped by hook merge/redaction; fall back to original args.
        expectedModel = requested;
      } else {
        expectedModel = safeNativeModel(route?.expectedModel)
          || safeNativeModel(route?.model)
          || requested;
      }
      if (!expectedModel && safeReason(route?.unverifiableReason)) {
        unverifiableReason = safeReason(route.unverifiableReason);
      }
    }

    const record = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      trace,
      dispatchedAt: now,
      mode,
      callerModel,
      roleSelection,
      tier,
      finalTier,
      requested,
      expectedModel,
      gatewayConfigVersion,
      role: safeRole(route?.role),
      rule: safeRule(route?.rule),
      tool,
      action,
      name: rawName && !self ? hash(rawName) : '',
      typeName: typePair.value ? hash(typePair.value.toLowerCase()) : '',
      subagentRole: subRolePair.value ? hash(subRolePair.value) : '',
      switching,
      self,
      forked,
      ambiguousDispatch,
      ...(unverifiableReason ? { unverifiableReason } : {}),
    };

    const routeAction = finalDecision === 'deny'
      ? 'deny'
      : finalDecision !== 'allow'
        ? finalDecision
        : hasEffectiveOverwrite
          ? 'rewrite'
          : 'allow';
    logRouteEvent(ctx, record, routeAction, {
      ambiguousTiers: safeAmbiguousTiers(route?.ambiguousTiers),
    });

    if (finalDecision !== 'allow' || !hasCallId || !hasConversationId) {
      return { recorded: false, decision: finalDecision, mode, trace, snapshot: record };
    }
    if (mode === 'native' && !expectedModel && !unverifiableReason) {
      return { recorded: false, decision: finalDecision, mode, trace, snapshot: record };
    }

    let enqueued = false;
    const written = updateStateKey(keyFor(payload.conversationId), (prev) => {
      const prevItems = Array.isArray(prev?.items) ? prev.items : [];
      const prevSettled = pruneSettledMap(prev?.settled);
      if (Object.hasOwn(prevSettled, trace) || prevItems.some((item) => item?.trace === trace)) {
        return undefined;
      }
      enqueued = true;
      return {
        items: [...prevItems, record].slice(-MAX_PENDING_ITEMS),
        settled: prevSettled,
      };
    }, { ...ctx, now });

    return { recorded: Boolean(written && enqueued), decision: finalDecision, mode, trace, snapshot: record };
  } catch {
    return { recorded: false, decision: 'error', mode: 'native', trace: '', snapshot: null };
  }
}

function parseResult(raw) {
  if (raw === undefined || raw === null) {
    return { kind: 'empty', data: null, text: '', completedAt: NaN, failed: false };
  }
  if (isPlainObject(raw)) {
    const failed = isObjectFailure(raw);
    return {
      kind: 'object',
      data: raw,
      text: '',
      completedAt: parseTimestampMs(raw.completedAt ?? raw.completed_at),
      failed,
    };
  }
  if (typeof raw !== 'string') {
    return { kind: 'text', data: null, text: String(raw), completedAt: NaN, failed: false };
  }

  const h1 = resultHeader(raw);
  const stripped = h1.body.replace(HOOK_CHANGE_BANNER_RE, '').trimStart();
  const h2 = resultHeader(stripped);
  const completedAt = parseTimestampMs(h2.completed || h1.completed);
  const bodyText = h2.body.trim();
  if (!bodyText) {
    return { kind: 'empty', data: null, text: '', completedAt, failed: false };
  }

  const unwrapped = unwrapJsonString(bodyText);
  if (isPlainObject(unwrapped)) {
    return {
      kind: 'object',
      data: unwrapped,
      text: bodyText,
      completedAt,
      failed: isObjectFailure(unwrapped),
    };
  }

  const subMatch = SUBAGENT_BANNER_RE.exec(bodyText);
  if (subMatch) {
    try {
      const parsed = JSON.parse(subMatch[1]);
      if (isPlainObject(parsed)) {
        return {
          kind: 'object',
          data: parsed,
          text: bodyText,
          completedAt,
          failed: isObjectFailure(parsed),
        };
      }
    } catch { /* fall through to text handling */ }
  }

  const cls = classifyToolResult({ type: 'GENERIC', status: 'DONE', content: raw });
  const failed = cls === 'failed' || cls === 'cancelled' || TEXT_ERROR_RE.test(bodyText);
  return { kind: 'text', data: null, text: bodyText, completedAt, failed };
}

function isObjectFailure(body) {
  if (!isPlainObject(body)) return false;
  if (body.error || body.success === false || body.ok === false || body.isError === true || body.is_error === true) {
    return true;
  }
  if (typeof body.status === 'string' && body.status.trim()) {
    if (FAILURE_STATUS_RE.test(body.status.trim())) return true;
  }
  return false;
}

function extractChildId(body) {
  if (!isPlainObject(body)) return '';
  const candidate = body.conversation_id
    ?? body.conversationId
    ?? body.member?.conversation_id
    ?? body.member?.conversationId
    ?? body.subagent?.conversation_id
    ?? body.subagent?.conversationId
    ?? '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

function isCreateSuccessBody(body, tool) {
  if (!isPlainObject(body) || isObjectFailure(body)) return false;
  if (tool === 'invoke_subagent') {
    return isSafeConversationId(extractChildId(body));
  }
  if (body.status !== undefined && body.status !== null && String(body.status).trim() !== '') {
    return CREATE_SUCCESS_STATUS_RE.test(String(body.status).trim());
  }
  return body.success === true || body.ok === true;
}

function isSwitchSuccessBody(body) {
  if (!isPlainObject(body) || isObjectFailure(body)) return false;
  if (body.status !== undefined && body.status !== null && String(body.status).trim() !== '') {
    return SWITCH_SUCCESS_STATUS_RE.test(String(body.status).trim());
  }
  return body.success === true || body.ok === true;
}

/**
 * 记录工具完成事件（PostToolUse）：
 * - 失败/错误/未确认成功时立即清除待核验单且绝不生成成功回执；
 * - 同一 (父会话, 工具, callId) 重复到达的完成事件完全幂等去重；
 * - 切换模型成功时固化独立核验时间窗起点 confirmedAt。
 */
export function recordToolCompletion(payload, ctx = {}) {
  try {
    const call = payload?.toolCall;
    const tool = normalizeToolName(call?.name);
    if (!call?.id || !isSafeConversationId(payload?.conversationId) || (tool !== 'swarm' && tool !== 'invoke_subagent')) {
      return { status: 'ignored', results: [] };
    }

    const now = resolveNow(ctx);
    const parentId = payload.conversationId;
    const trace = fingerprint(parentId, tool, call.id);
    const hasExplicitResult = payload.result !== undefined && payload.result !== null;
    const parsed = parseResult(payload.result);
    const payloadFailed = payload.isError === true
      || payload.is_error === true
      || Boolean(payload.error)
      || payload.ok === false
      || payload.success === false
      || FAILURE_STATUS_RE.test(String(payload.status || ''))
      || parsed.failed;

    let outcome = 'noop';
    updateStateKey(keyFor(parentId), (prev) => {
      const prevItems = Array.isArray(prev?.items) ? prev.items : [];
      const prevSettled = pruneSettledMap(prev?.settled);
      if (Object.hasOwn(prevSettled, trace)) {
        outcome = 'duplicate';
        return undefined;
      }
      if (!prevItems.some((r) => r?.trace === trace)) {
        outcome = 'missing';
        return undefined;
      }

      let changed = false;
      const nextItems = [];
      for (const r of prevItems) {
        if (r?.trace !== trace) {
          nextItems.push(r);
          continue;
        }
        if (r.completed === true) {
          outcome = 'duplicate';
          nextItems.push(r);
          continue;
        }
        if (payloadFailed) {
          outcome = 'cleared_failed';
          changed = true;
          continue;
        }

        if (!hasExplicitResult) {
          // Older CLI omits result from PostToolUse; defer confirmation to host transcript.
          outcome = 'completed_unconfirmed';
          changed = true;
          nextItems.push({ ...r, completed: true, confirmed: false, confirmedAt: 0, child: '' });
          continue;
        }

        const body = parsed.data;
        if (r.switching) {
          if (!isSwitchSuccessBody(body)) {
            outcome = 'cleared_unconfirmed';
            changed = true;
            continue;
          }
          if (!r.self && typeof body?.name === 'string' && body.name.trim() && r.name &&
              hash(body.name.trim()) !== r.name) {
            outcome = 'cleared_unconfirmed';
            changed = true;
            continue;
          }
          const rawCompletedAt = Number.isFinite(parsed.completedAt)
            ? parsed.completedAt
            : parseTimestampMs(payload.completedAt);
          const confirmedAt = Number.isFinite(rawCompletedAt) && rawCompletedAt >= r.dispatchedAt
            ? rawCompletedAt
            : Math.max(r.dispatchedAt, now);
          const childId = extractChildId(body);
          const child = isSafeConversationId(childId) && childId !== parentId ? hash(childId) : '';
          const multiMembers = Array.isArray(body?.members) && body.members.length > 1;
          outcome = 'confirmed';
          changed = true;
          nextItems.push({
            ...r,
            completed: true,
            confirmed: true,
            confirmedAt,
            child,
            ...(multiMembers ? { ambiguous: true } : {}),
          });
          continue;
        }

        // Creation: swarm(add/create) or invoke_subagent — must confirm success BEFORE handling ambiguity.
        if (!isCreateSuccessBody(body, r.tool)) {
          outcome = 'cleared_unconfirmed';
          changed = true;
          continue;
        }

        if ((r.tool === 'swarm' && Array.isArray(body?.members) && body.members.length > 1) || r.ambiguousDispatch) {
          outcome = 'confirmed';
          changed = true;
          nextItems.push({
            ...r,
            completed: true,
            confirmed: true,
            confirmedAt: Math.max(r.dispatchedAt, now),
            child: '',
            ambiguous: true,
          });
          continue;
        }

        if (r.tool === 'swarm' && typeof body?.name === 'string' && body.name.trim() && r.name &&
            hash(body.name.trim()) !== r.name) {
          outcome = 'cleared_unconfirmed';
          changed = true;
          continue;
        }

        const childId = extractChildId(body);
        if (!isSafeConversationId(childId) || childId === parentId) {
          outcome = 'cleared_unconfirmed';
          changed = true;
          continue;
        }

        const rawCompletedAt = Number.isFinite(parsed.completedAt)
          ? parsed.completedAt
          : parseTimestampMs(payload.completedAt);
        const confirmedAt = Number.isFinite(rawCompletedAt) && rawCompletedAt >= r.dispatchedAt
          ? rawCompletedAt
          : Math.max(r.dispatchedAt, now);

        outcome = 'confirmed';
        changed = true;
        nextItems.push({
          ...r,
          completed: true,
          confirmed: true,
          confirmedAt,
          child: hash(childId),
        });
      }

      if (!changed) return undefined;
      return { items: nextItems, settled: prevSettled };
    }, { ...ctx, now });

    if (outcome === 'duplicate' || outcome === 'missing' || outcome === 'cleared_failed' || outcome === 'cleared_unconfirmed') {
      return { status: outcome, results: [] };
    }
    const results = verifyPending(parentId, ctx);
    return { status: outcome, results };
  } catch {
    return { status: 'error', results: [] };
  }
}

function readTranscriptEntries(conversationId, ctx) {
  if (!isSafeConversationId(conversationId)) return null;
  const file = join(getAntigravityRoot(ctx?.appDataDir), 'brain', conversationId,
    '.system_generated', 'logs', 'transcript_full.jsonl');
  let st;
  try {
    st = requirePlainPath(file, { optional: true });
  } catch {
    return null;
  }
  if (!st || st.size > MAX_TRANSCRIPT_BYTES) return null;
  try {
    const raw = readFileSync(file, 'utf8');
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isPlainObject(parsed)) entries.push(parsed);
      } catch {
        // Ignore a partial/corrupt line instead of discarding the transcript.
      }
    }
    return entries;
  } catch {
    return null;
  }
}

function readSubagentDescriptor(parentId, childId, appDataDir) {
  if (!isSafeConversationId(parentId) || !isSafeConversationId(childId)) {
    return { status: 'invalid', descriptor: null };
  }
  const file = join(getAntigravityRoot(appDataDir), 'brain', parentId,
    '.system_generated', 'subagents', `${childId}.json`);
  let st;
  try {
    st = requirePlainPath(file, { optional: true });
  } catch {
    return { status: 'invalid', descriptor: null };
  }
  if (!st) return { status: 'missing', descriptor: null };
  if (st.size > MAX_DESCRIPTOR_BYTES) return { status: 'invalid', descriptor: null };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed) || parsed.conversationId !== childId || !isPlainObject(parsed.subagentDescriptor)) {
      return { status: 'invalid', descriptor: null };
    }
    return { status: 'ok', descriptor: parsed.subagentDescriptor };
  } catch {
    return { status: 'invalid', descriptor: null };
  }
}

function matchesSwarmWorkerRole(descRole, expectedNameHash) {
  if (typeof descRole !== 'string') return false;
  const match = /^Swarm Worker \((.+)\)$/.exec(descRole.trim());
  if (!match) return false;
  return !expectedNameHash || hash(match[1].trim()) === expectedNameHash;
}

function iterMatchedTranscriptPairs(entries, parentId, record) {
  const pairs = [];
  let singleCall = null;
  let singleConsumed = false;
  let keyedCalls = null;

  for (const entry of entries) {
    if (entry.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (calls.length === 1) {
        singleCall = calls[0];
        singleConsumed = false;
        keyedCalls = null;
      } else if (calls.length > 1) {
        singleCall = null;
        singleConsumed = true;
        keyedCalls = new Map();
        for (const call of calls) {
          const cid = call?.id ?? call?.tool_call_id;
          if (cid !== undefined && cid !== null && String(cid) !== '') {
            const key = String(cid);
            keyedCalls.set(key, keyedCalls.has(key) ? null : call);
          }
        }
      } else {
        singleCall = null;
        singleConsumed = true;
        keyedCalls = null;
      }
      continue;
    }

    if (entry.type !== 'GENERIC') continue;
    const receiptId = entry.tool_call_id ?? entry.toolCallId;
    const hasReceiptId = receiptId !== undefined && receiptId !== null && String(receiptId) !== '';

    let matchedCall = null;
    let isSingleTurn = false;
    if (singleCall && !singleConsumed) {
      const callId = singleCall.id ?? singleCall.tool_call_id;
      const hasCallId = callId !== undefined && callId !== null && String(callId) !== '';
      if (!hasReceiptId || !hasCallId || String(receiptId) === String(callId)) {
        matchedCall = singleCall;
        singleConsumed = true;
        isSingleTurn = true;
      }
    } else if (keyedCalls && hasReceiptId) {
      const key = String(receiptId);
      const found = keyedCalls.get(key);
      if (found) {
        matchedCall = found;
        keyedCalls.delete(key);
      }
    }
    if (!matchedCall) continue;

    const callTool = normalizeToolName(matchedCall.name);
    if (callTool !== record.tool) continue;

    const ids = [matchedCall.id, matchedCall.tool_call_id, entry.tool_call_id, entry.toolCallId]
      .filter((v) => v !== undefined && v !== null && String(v) !== '');
    if (ids.length > 0) {
      if (ids.some((cid) => fingerprint(parentId, callTool, cid) !== record.trace)) continue;
    } else if (!isSingleTurn) {
      continue;
    }

    pairs.push({ call: matchedCall, receipt: entry, exactIdMatch: ids.length > 0 });
  }
  return pairs;
}

function resolveTranscriptReceipt(entries, parentId, record) {
  if (!Array.isArray(entries)) return { status: 'none' };
  const pairs = iterMatchedTranscriptPairs(entries, parentId, record);
  const matches = [];
  let sawFailed = false;
  let sawAmbiguous = false;

  for (const { call, receipt, exactIdMatch } of pairs) {
    if (receipt.truncated_fields?.length) continue;
    const receiptStatus = String(receipt.status || '').trim().toUpperCase();
    if (receipt.is_error === true || receipt.isError === true || FAILURE_STATUS_RE.test(receiptStatus)) {
      if (exactIdMatch) sawFailed = true;
      continue;
    }
    if (receiptStatus !== 'DONE') continue;

    const args = isPlainObject(call.args) ? call.args : {};
    const parsed = parseResult(receipt.content);
    if (parsed.failed) {
      if (exactIdMatch) sawFailed = true;
      continue;
    }

    const completedAt = Number.isFinite(parsed.completedAt)
      ? parsed.completedAt
      : parseTimestampMs(receipt.created_at);
    if (!Number.isFinite(completedAt) ||
        completedAt < record.dispatchedAt - 999 ||
        completedAt > record.dispatchedAt + TRANSCRIPT_RECEIPT_WINDOW_MS) {
      continue;
    }

    if (record.switching) {
      if (String(args.action ?? '').trim().toLowerCase() !== 'model') continue;
      const callName = typeof args.name === 'string' ? args.name.trim() : '';
      if (record.self) {
        if (callName && !/^(?:self|coordinator)$/i.test(callName)) continue;
      } else if (record.name && hash(callName) !== record.name) {
        continue;
      }
      if (!isSwitchSuccessBody(parsed.data)) {
        if (exactIdMatch) sawFailed = true;
        continue;
      }
      if (!record.self && typeof parsed.data?.name === 'string' && parsed.data.name.trim() && record.name &&
          hash(parsed.data.name.trim()) !== record.name) {
        if (exactIdMatch) sawFailed = true;
        continue;
      }
      if (record.ambiguousDispatch || (Array.isArray(parsed.data?.members) && parsed.data.members.length > 1)) {
        sawAmbiguous = true;
        continue;
      }
      const childId = extractChildId(parsed.data);
      matches.push({
        confirmed: true,
        confirmedAt: Math.max(record.dispatchedAt, completedAt),
        child: isSafeConversationId(childId) && childId !== parentId ? hash(childId) : '',
      });
      continue;
    }

    if (record.tool === 'swarm') {
      const callAction = String(args.action ?? '').trim().toLowerCase();
      if (callAction !== 'add' && callAction !== 'create') continue;
      const callName = typeof args.name === 'string' ? args.name.trim() : '';
      if (record.name && hash(callName) !== record.name) continue;
      if (!isCreateSuccessBody(parsed.data, 'swarm')) {
        if (exactIdMatch) sawFailed = true;
        continue;
      }
      if (Array.isArray(args.tasks) || Array.isArray(args.Tasks) || Number(args.n) > 1 || Number(args.N) > 1 ||
          (Array.isArray(parsed.data?.members) && parsed.data.members.length > 1)) {
        sawAmbiguous = true;
        continue;
      }
      if (typeof parsed.data.name === 'string' && parsed.data.name.trim() && record.name &&
          hash(parsed.data.name.trim()) !== record.name) {
        continue;
      }
      const childId = extractChildId(parsed.data);
      if (isSafeConversationId(childId) && childId !== parentId) {
        matches.push({ child: hash(childId), confirmedAt: Math.max(record.dispatchedAt, completedAt) });
      }
      continue;
    }

    // invoke_subagent
    const typePair = readCasePair(args, 'TypeName', 'typeName');
    const rolePair = readCasePair(args, 'Role', 'role');
    if (!isCreateSuccessBody(parsed.data, 'invoke_subagent')) {
      if (exactIdMatch) sawFailed = true;
      continue;
    }
    if (typePair.conflict || rolePair.conflict) {
      sawAmbiguous = true;
      continue;
    }
    if (record.typeName && hash(typePair.value.toLowerCase()) !== record.typeName) continue;
    if (record.subagentRole && hash(rolePair.value) !== record.subagentRole) continue;
    const childId = extractChildId(parsed.data);
    if (isSafeConversationId(childId) && childId !== parentId) {
      matches.push({ child: hash(childId), confirmedAt: Math.max(record.dispatchedAt, completedAt) });
    }
  }

  if (sawAmbiguous || matches.length > 1) return { status: 'ambiguous' };
  if (matches.length === 1) return { status: 'matched', ...matches[0] };
  if (sawFailed) return { status: 'failed' };
  return { status: 'none' };
}

function findSelfSwitchSkipIndex(entries, parentId, record, floor) {
  let skipThrough = -1;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.type !== 'PLANNER_RESPONSE') continue;
    const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
    const entryTime = parseTimestampMs(entry.created_at);
    const hasMatchingSwitchCall = calls.some((call) => {
      if (normalizeToolName(call?.name) !== 'swarm') return false;
      if (String(call?.args?.action ?? '').trim().toLowerCase() !== 'model') return false;
      const cid = call?.id ?? call?.tool_call_id;
      if (cid !== undefined && cid !== null && String(cid) !== '') {
        return fingerprint(parentId, 'swarm', cid) === record.trace;
      }
      return Number.isFinite(entryTime) && entryTime <= floor;
    });
    if (hasMatchingSwitchCall) {
      skipThrough = i;
      if (entries[i + 1]?.type === 'GENERIC') {
        skipThrough = i + 1;
      }
    }
  }
  return skipThrough;
}

function observeFirstModel(row, record, parentId, ctx, now) {
  const entries = readTranscriptEntries(row.conversationId, ctx);
  if (entries === null) return { status: 'missing_transcript', model: '' };

  // CLI rounds created_at down to seconds for newly spawned members; never round down switches.
  const floor = record.switching
    ? (Number.isFinite(record.confirmedAt) && record.confirmedAt >= record.dispatchedAt
        ? record.confirmedAt
        : record.dispatchedAt)
    : Math.floor(record.dispatchedAt / 1000) * 1000;

  const isSelfTarget = record.switching && row.conversationId === parentId;
  const skipIdx = isSelfTarget ? findSelfSwitchSkipIndex(entries, parentId, record, floor) : -1;
  const startIdx = skipIdx + 1;

  for (let i = startIdx; i < entries.length; i += 1) {
    const event = entries[i];
    if (event.type !== 'PLANNER_RESPONSE' || event.status !== 'DONE') continue;
    const time = parseTimestampMs(event.created_at);
    if (!Number.isFinite(time)) continue;

    if (record.switching) {
      if (isSelfTarget && skipIdx < 0 ? time <= floor : time < floor) continue;
      if (time > now) return { status: 'no_response', model: '' };
    } else {
      if (time < floor) return { status: 'pre_dispatch', model: '' };
      if (time > now) return { status: 'no_response', model: '' };
    }

    if (record.mode === 'gateway') {
      const validGateway = safeGatewayModel(event.model);
      if (validGateway) {
        return { status: 'observed', model: validGateway };
      }
      return { status: 'invalid_model', model: '' };
    }

    const nativeModel = safeNormalizedNativeModel(event.model, ctx?.catalog);
    if (nativeModel) {
      return { status: 'observed', model: nativeModel };
    }
    return { status: 'invalid_model', model: '' };
  }

  return { status: 'no_response', model: '' };
}

function evaluateCandidateMember(record, parent, family, parentId, effectiveChild, ctx) {
  if (record.switching) {
    if (record.self) {
      if (parent.isForked || !isSafeConversationId(parent.conversationId)) {
        return { status: 'unmatched', row: null };
      }
      return { status: 'matched', row: parent };
    }

    const matchingChildren = family.filter((row) =>
      row.conversationId !== parentId
      && row.parentConversationId === parentId
      && row.projectId === parent.projectId
      && !row.isForked
      && isSafeConversationId(row.conversationId)
      && (!effectiveChild || hash(row.conversationId) === effectiveChild)
      && (!record.name || hash(row.agentName) === record.name)
    );
    if (matchingChildren.length > 1) return { status: 'ambiguous', row: null };
    if (matchingChildren.length === 1) return { status: 'matched', row: matchingChildren[0] };

    // Allow a worker to switch itself by its own agentName when no child owns that name.
    if (!effectiveChild && record.name && parent.agentName && hash(parent.agentName) === record.name && !parent.isForked) {
      return { status: 'matched', row: parent };
    }

    if (effectiveChild) {
      const wrongById = family.find((row) => hash(row.conversationId) === effectiveChild);
      if (wrongById) return { status: 'unmatched', row: null };
    }
    return { status: 'pending', row: null };
  }

  // Creation requires a unique child hash from a verified creation receipt and non-fork status.
  if (record.forked) return { status: 'unmatched', row: null };
  if (!effectiveChild) return { status: 'pending', row: null };

  const byChildId = family.filter((row) => hash(row.conversationId) === effectiveChild);
  if (byChildId.length > 1) return { status: 'ambiguous', row: null };
  if (byChildId.length === 0) return { status: 'pending', row: null };

  const row = byChildId[0];
  if (
    row.conversationId === parentId
    || row.parentConversationId !== parentId
    || row.projectId !== parent.projectId
    || row.isForked
    || !isSafeConversationId(row.conversationId)
  ) {
    return { status: 'unmatched', row: null };
  }

  if (record.tool === 'swarm') {
    if (record.name && hash(row.agentName) !== record.name) {
      return { status: 'unmatched', row: null };
    }
    const desc = readSubagentDescriptor(parentId, row.conversationId, ctx?.appDataDir);
    if (desc.status === 'invalid') return { status: 'unmatched', row: null };
    if (desc.status === 'ok') {
      if (String(desc.descriptor.typeName || '').trim().toLowerCase() !== 'worker' ||
          !matchesSwarmWorkerRole(desc.descriptor.role, record.name)) {
        return { status: 'unmatched', row: null };
      }
    }
    return { status: 'matched', row };
  }

  // invoke_subagent: verify descriptor role/typeName strictly
  const desc = readSubagentDescriptor(parentId, row.conversationId, ctx?.appDataDir);
  if (desc.status === 'invalid') return { status: 'unmatched', row: null };
  if (desc.status === 'missing') {
    if (record.typeName || record.subagentRole) {
      return { status: 'pending', row: null };
    }
    return { status: 'matched', row };
  }

  const descType = String(desc.descriptor.typeName || '').trim().toLowerCase();
  const descRole = String(desc.descriptor.role || '').trim();
  if (record.typeName && hash(descType) !== record.typeName) {
    return { status: 'unmatched', row: null };
  }
  if (record.subagentRole && hash(descRole) !== record.subagentRole) {
    return { status: 'unmatched', row: null };
  }
  if (row.agentName) {
    const matchesType = record.typeName && hash(row.agentName.trim().toLowerCase()) === record.typeName;
    const matchesRole = record.subagentRole && hash(row.agentName.trim()) === record.subagentRole;
    if ((record.typeName || record.subagentRole) && !matchesType && !matchesRole) {
      return { status: 'unmatched', row: null };
    }
  }
  return { status: 'matched', row };
}

function defaultNoExpectedReason(record) {
  const existing = safeReason(record.unverifiableReason);
  if (existing) return existing;
  if (record.finalTier === 'inherit') return 'inherit_unknown_caller';
  if (EXPLICIT_TIER_SET.has(record.finalTier)) return 'tier_unbound';
  return 'tier_invalid';
}

/**
 * 核验当前父会话下全部待核验派工快照：
 * - 绝不读取当前网关配置来回填或改写旧单；
 * - 四态精确判定：verified / mismatch / pending / unverifiable（附 SWARM_UNVERIFIABLE_REASONS）；
 * - 结案即清除待核验单并记录去重指纹，防重复通知或并发重复记账。
 */
export function verifyPending(id, ctx = {}) {
  try {
    if (!isSafeConversationId(id)) return [];
    const now = resolveNow(ctx);
    const key = keyFor(id);
    const state = getStateKey(key, { ...ctx, now });
    const pending = Array.isArray(state?.items) ? state.items : [];
    if (!pending.length) return [];

    const timeoutMs = Number.isFinite(ctx?.receiptTimeoutMs) && ctx.receiptTimeoutMs > 0
      ? ctx.receiptTimeoutMs
      : RECEIPT_TIMEOUT_MS;
    const family = readConversationFamilySummaries(id, {
      appDataDir: ctx?.appDataDir,
      maxAncestorHops: 0,
      maxDescendantDepth: 1,
    });
    const parent = family.find((row) => row.conversationId === id) || null;

    const resolutions = new Map();
    let parentEntriesLoaded = false;
    let parentEntries = null;
    const getParentEntries = () => {
      if (!parentEntriesLoaded) {
        parentEntriesLoaded = true;
        parentEntries = readTranscriptEntries(id, ctx);
      }
      return parentEntries;
    };

    for (const r of pending) {
      if (!isPlainObject(r) || typeof r.trace !== 'string' || !HEX_16_RE.test(r.trace)) continue;

      // 1. Legacy record missing immutable v2 snapshot -> never backfill, settle unverifiable.
      if (!isValidSnapshot(r)) {
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: '',
          unverifiableReason: 'config_unconfirmed',
        });
        continue;
      }

      // 2. Timeout check (based on switch confirmation time if switched, else dispatch time).
      const origin = r.switching && Number.isFinite(r.confirmedAt) && r.confirmedAt >= r.dispatchedAt
        ? r.confirmedAt
        : r.dispatchedAt;
      if (now - origin > timeoutMs) {
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: '',
          unverifiableReason: 'receipt_expired',
        });
        continue;
      }

      // 3. Must wait for tool completion first.
      if (!r.completed) continue;

      // 4. Resolve host transcript confirmation when PostToolUse omitted result (older CLI)
      //    BEFORE settling ambiguous dispatches, so failed/unconfirmed calls never emit a receipt.
      let effectiveConfirmed = Boolean(r.confirmed);
      let effectiveChild = typeof r.child === 'string' && HEX_16_RE.test(r.child) ? r.child : '';
      let effectiveRecord = r;
      const needsTranscript = !effectiveConfirmed || (!r.switching && !r.ambiguousDispatch && !r.ambiguous && !effectiveChild);

      if (needsTranscript) {
        const transcriptRes = resolveTranscriptReceipt(getParentEntries(), id, r);
        if (transcriptRes.status === 'failed') {
          resolutions.set(r.trace, { action: 'drop' });
          continue;
        }
        if (transcriptRes.status === 'ambiguous') {
          resolutions.set(r.trace, {
            action: 'settle',
            receiptStatus: 'unverifiable',
            observedModel: '',
            unverifiableReason: 'receipt_ambiguous',
          });
          continue;
        }
        if (transcriptRes.status === 'matched') {
          effectiveConfirmed = true;
          if (transcriptRes.child) effectiveChild = transcriptRes.child;
          if (Number.isFinite(transcriptRes.confirmedAt)) {
            effectiveRecord = { ...r, confirmedAt: transcriptRes.confirmedAt };
          }
        }
      }

      if (!effectiveConfirmed) {
        continue;
      }

      // 5. Batch / ambiguous dispatch or ambiguous completion (only after confirmed success).
      if (r.ambiguousDispatch || r.ambiguous) {
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: '',
          unverifiableReason: 'receipt_ambiguous',
        });
        continue;
      }

      if (!r.switching && !effectiveChild) {
        continue;
      }

      // 6. Dispatch had no unique expected model snapshot (e.g. inherit / unbound explicit tier / unconfirmed config).
      if (!r.expectedModel) {
        let observed = '';
        if (parent?.projectId) {
          const cand = evaluateCandidateMember(effectiveRecord, parent, family, id, effectiveChild, ctx);
          if (cand.status === 'matched' && cand.row) {
            const obs = observeFirstModel(cand.row, effectiveRecord, id, ctx, now);
            if (obs.status === 'observed') observed = obs.model;
          }
        }
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: observed,
          unverifiableReason: defaultNoExpectedReason(r),
        });
        continue;
      }

      if (!parent?.projectId) continue;

      // 7. Match candidate member strictly (parent-child, projectId, non-fork, name/descriptor).
      const candidate = evaluateCandidateMember(effectiveRecord, parent, family, id, effectiveChild, ctx);
      if (candidate.status === 'pending') continue;
      if (candidate.status === 'ambiguous') {
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: '',
          unverifiableReason: 'receipt_ambiguous',
        });
        continue;
      }
      if (candidate.status === 'unmatched' || !candidate.row) {
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: '',
          unverifiableReason: 'member_unmatched',
        });
        continue;
      }

      // 8. Observe first completed PLANNER_RESPONSE in the independent verification window.
      const obs = observeFirstModel(candidate.row, effectiveRecord, id, ctx, now);
      if (obs.status === 'missing_transcript' || obs.status === 'no_response') {
        continue;
      }
      if (obs.status === 'pre_dispatch') {
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: '',
          unverifiableReason: 'member_unmatched',
        });
        continue;
      }
      if (obs.status === 'invalid_model') {
        resolutions.set(r.trace, {
          action: 'settle',
          receiptStatus: 'unverifiable',
          observedModel: '',
          unverifiableReason: 'observed_model_invalid',
        });
        continue;
      }

      const receiptStatus = obs.model === r.expectedModel ? 'verified' : 'mismatch';
      resolutions.set(r.trace, {
        action: 'settle',
        receiptStatus,
        observedModel: obs.model,
        unverifiableReason: '',
      });
    }

    if (!resolutions.size) return [];

    const toEmit = [];
    const written = updateStateKey(key, (prev) => {
      const prevItems = Array.isArray(prev?.items) ? prev.items : [];
      const prevSettled = pruneSettledMap(prev?.settled);
      const nextSettled = { ...prevSettled };
      let changed = false;

      const remaining = [];
      for (const item of prevItems) {
        const res = item && typeof item.trace === 'string' ? resolutions.get(item.trace) : null;
        if (!res) {
          remaining.push(item);
          continue;
        }
        changed = true;
        if (res.action === 'settle' && !Object.hasOwn(nextSettled, item.trace)) {
          nextSettled[item.trace] = { at: now, status: res.receiptStatus };
          toEmit.push({ record: item, resolution: res });
        }
      }

      if (!changed) return undefined;
      return {
        items: remaining,
        settled: pruneSettledMap(nextSettled),
      };
    }, { ...ctx, now });

    if (!written || !toEmit.length) return [];

    const emitted = [];
    for (const { record, resolution } of toEmit) {
      const logged = logReceiptEvent(ctx, record, resolution.receiptStatus, {
        observedModel: resolution.observedModel,
        unverifiableReason: resolution.unverifiableReason,
      });
      emitted.push({
        trace: record.trace,
        mode: logged.mode,
        finalTier: logged.finalTier,
        expectedModel: logged.expectedModel,
        observedModel: logged.observedModel,
        receiptStatus: resolution.receiptStatus,
        unverifiableReason: resolution.unverifiableReason,
      });
    }
    return emitted;
  } catch {
    return [];
  }
}
