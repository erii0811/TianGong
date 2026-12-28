/**
 * 天工 DSH（@erii0811/tiangong-dsh）跨会话增量用量聚合引擎（M2）
 * - 优先使用 DSH 会话列表与原生检查点，在缺少原生服务的环境中兼容投影缓存文件。
 * - 严禁解压或读取任何 `.jsonl.zstd` / `.zstd` 文件
 * - 默认仅保留内存摘要。文件兼容模式显式开启 persistSummaries 才预热与写入 L2。
 * - 对无 `tiangongUsage` 的历史会话自动兜底读取 DSH 原生 `tokenUsage` / `sessionStats` / `modelSelection`
 */

import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { resolveDshHome } from '../config/store.mjs';
import {
  REDACTED_MARK_PREFIX,
  REDACTION_ERROR_TEXT,
} from '../../upstream/privacy-redact.mjs';
import {
  findCredentialsWithBidiCuts,
  redactObjectForOutput,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import { estimateByModelCost } from './pricing.mjs';
import { createNativeUsageCache } from './native-cache.mjs';
import {
  HEATMAP_DAYS,
  MAX_FIRST_PROMPT_CHARS,
  MAX_TITLE_CHARS,
  MAX_TURNS_TRACKED,
  UNSPECIFIED_REASONING_EFFORT,
  USAGE_ERROR_CODES,
  USAGE_PROJECTION_VERSION,
  USAGE_SUMMARY_SCHEMA_VERSION,
  addBuckets,
  bucketsEqual,
  buildEmptyOverviewResponse,
  buildEmptyTodayResponse,
  buildRecentDayKeys,
  computeCacheHitRate,
  computeReasoningShare,
  createZeroBuckets,
  formatLocalDayKey,
  isValidUsageSessionId,
  normalizeModelKey,
  normalizeReasoningEffort,
  normalizeReasoningKey,
  normalizeReasoningTokens,
  normalizeSessionDetailQuery,
  normalizeTokenBuckets,
  normalizeUsageOverviewQuery,
  normalizeValidTimestampMs,
  rangeToDays,
  sumPromptTokens,
  sumTotalTokens,
} from './types.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STAT_READ_CONCURRENCY = 64;
const PERSIST_DEBOUNCE_MS = 120;
const PERSIST_CHUNK_SIZE = 20;

// DSH 0.3 的 stateVersion；仅天工的 v1/v2 有明确的历史兼容路径。
const PROJECTION_VERSIONS = Object.freeze({
  tiangongUsage: USAGE_PROJECTION_VERSION, tokenUsage: 2, sessionStats: 1,
  modelSelection: 3, contextPressure: 6, contextBreakdown: 7, title: 1, titleInput: 3,
  turnOutline: 2, workingDirectory: 3, sessionListMetadata: 1, timeContext: 3,
});
const PROJECTION_KEYS = Object.freeze(Object.keys(PROJECTION_VERSIONS));
const SESSION_FORMAT_VERSION = 4;
const CACHE_VERSIONS = new Set([3, 4, 5, 6, 7]);

function isSupportedVersion(key, version) {
  return version === PROJECTION_VERSIONS[key]
    || (key === 'tiangongUsage' && (version === 1 || version === 2));
}

function isCursor(seq) {
  return Number.isSafeInteger(seq) && seq >= -1 && !Object.is(seq, -0);
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toNonNegativeInt(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.trunc(num);
}

function toNonNegativeNumber(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

function resolveValidNowMs(nowMs) {
  const valid = normalizeValidTimestampMs(nowMs);
  return valid !== null ? Math.trunc(valid) : Date.now();
}

function cleanProvider(raw) {
  if (typeof raw !== 'string') return '';
  // 必须先对原始字符串执行 redactTextForOutput（保留 Bidi 切点以识别粘连凭据），再做裁剪与原型键拦截
  const cleaned = stripControlAndBidi(redactTextForOutput(raw)).trim().slice(0, 64);
  return FORBIDDEN_KEYS.has(cleaned) ? '' : cleaned;
}

function safeModelKey(model, provider = '') {
  const safeModel = typeof model === 'string' ? stripControlAndBidi(redactTextForOutput(model)) : '';
  const safeProvider = typeof provider === 'string' ? stripControlAndBidi(redactTextForOutput(provider)) : '';
  const key = normalizeModelKey(safeModel, safeProvider);
  return FORBIDDEN_KEYS.has(key) ? 'unknown' : key;
}

function cleanReasoningEffort(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  if (
    raw.includes(REDACTED_MARK_PREFIX)
    || raw.includes(REDACTION_ERROR_TEXT)
    || /\[REDACTED\b/i.test(raw)
    || findCredentialsWithBidiCuts(raw).length > 0
  ) {
    return '';
  }
  const redacted = redactTextForOutput(raw);
  if (
    redacted.includes(REDACTED_MARK_PREFIX)
    || redacted.includes(REDACTION_ERROR_TEXT)
    || /\[REDACTED\b/i.test(redacted)
  ) {
    return '';
  }
  return normalizeReasoningEffort(stripControlAndBidi(redacted));
}

function sanitizeModelSelectionObj(raw) {
  if (!isPlainRecord(raw)) return null;
  const cleanRef = (ref) => {
    if (!isPlainRecord(ref)) return null;
    const rawModel = typeof ref.model === 'string'
      ? stripControlAndBidi(redactTextForOutput(ref.model)).trim().slice(0, 120)
      : '';
    if (!rawModel || FORBIDDEN_KEYS.has(rawModel)) return null;
    const effort = cleanReasoningEffort(ref.reasoningEffort);
    return {
      provider: cleanProvider(ref.provider),
      model: rawModel,
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(effort && ref.reasoningEffortDefaulted === true ? { reasoningEffortDefaulted: true } : {}),
    };
  };
  const lastUsed = cleanRef(raw.lastUsed);
  const next = cleanRef(raw.next ?? raw.pending) ?? lastUsed;
  return lastUsed || next ? { lastUsed, next } : null;
}

function sanitizePreviewText(raw, maxChars) {
  if (typeof raw !== 'string' || !raw) return '';
  // 先折叠 ASCII 空白保留 Bidi 切点，完成凭据脱敏与 Bidi 清理后再按 Unicode 码点截断
  const collapsed = raw.replace(/[ \t\r\n]+/g, ' ').trim();
  const bounded = collapsed.slice(0, maxChars + 768);
  const redacted = redactTextForOutput(bounded).replace(/\s+/g, ' ').trim();
  if (!redacted) return '';
  const chars = Array.from(redacted);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() : redacted;
}

function sanitizePathText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return redactTextForOutput(raw.slice(0, 1024)).trim().slice(0, 512);
}

function getService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(key);
    } catch {
      return undefined;
    }
  }
  return ctx[key];
}

function resolveProjcacheDir({ dshHome, projcacheDir } = {}) {
  if (typeof projcacheDir === 'string' && projcacheDir.trim()) {
    return resolve(projcacheDir.trim());
  }
  return join(resolveDshHome({ dshHome }), 'storages', 'session_projcache', 'sessions');
}

function validCheckpointIdentity(identity) {
  return isPlainRecord(identity) && Number.isSafeInteger(identity.createdAt) && identity.createdAt >= 0
    && (identity.cwd === undefined || typeof identity.cwd === 'string')
    && (identity.isSeeded === undefined || typeof identity.isSeeded === 'boolean')
    && (identity.inheritedEventCount === undefined
      || (Number.isSafeInteger(identity.inheritedEventCount) && identity.inheritedEventCount >= 0))
    && (identity.isSeeded === true || !identity.inheritedEventCount);
}

function unwrapProjcacheRecord(parsed) {
  if (!isPlainRecord(parsed)) return null;
  if (parsed.version !== undefined && !CACHE_VERSIONS.has(parsed.version)) return null;
  const candidate = isPlainRecord(parsed.record) ? parsed.record : parsed;
  if (!isPlainRecord(candidate.rows)) return null;
  if (parsed.version !== undefined) {
    if (!validCheckpointIdentity(candidate.identity)) return null;
    const entries = Object.values(candidate.rows);
    // 既有离线导出的行全部不含游标。宿主原生检查点必须有可证明的会话格式，
    // storage 域的兼容版本不能代替 Session 格式与各投影单独的版本检查。
    const legacyExport = parsed.version === 7 && entries.every((row) => row?.seq === undefined)
      && [undefined, 1].includes(candidate.identity.formatVersion);
    if (!legacyExport && (candidate.identity.formatVersion !== SESSION_FORMAT_VERSION
        || !entries.every((row) => isPlainRecord(row) && Number.isSafeInteger(row.ver)
          && row.ver >= 0 && isCursor(row.seq) && row.val !== undefined))) return null;
  }
  const rows = {};
  for (const key of PROJECTION_KEYS) {
    const row = candidate.rows[key];
    // 旧导出与注入式 provider 可省略版本和序号，显式给出的字段必须有效。
    if (!isPlainRecord(row) || row.error || row.registered === false
        || (row.ver !== undefined && !isSupportedVersion(key, row.ver))
        || (row.seq !== undefined && !isCursor(row.seq))) continue;
    if (key === 'tiangongUsage' && !hasStrictBuckets(row.val?.totals)) continue;
    if (key === 'tokenUsage' && !hasStrictBuckets(row.val?.totals ?? row.val)) continue;
    rows[key] = row;
  }
  return {
    identity: isPlainRecord(candidate.identity) ? candidate.identity : {},
    rows,
  };
}

function directoryLabel(path) {
  // Never use a later working directory as a label for the initial identity.
  if (typeof path !== 'string' || path.length > 512) return '';
  return sanitizePathText(path).split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 128) || '';
}

function lifecycleOf(identity) {
  if (!Number.isSafeInteger(identity.createdAt)) return null;
  return {
    createdAt: identity.createdAt,
    formatVersion: identity.formatVersion ?? identity.version,
    // 原始 cwd 只用于比较。截断或脱敏后的展示文本不是身份标识，缺失与空串也不同。
    directoryLabel: directoryLabel(identity.cwd),
    cwdFingerprint: typeof identity.cwd === 'string'
      ? createHash('sha256').update(identity.cwd, 'utf16le').digest('hex') : null,
    isSeeded: identity.isSeeded ?? false,
    inheritedEventCount: identity.inheritedEventCount ?? 0,
  };
}

function differsFromLifecycle(summary, identity) {
  const stored = summary?.lifecycle;
  if (!stored || !identity) return false;
  return ['createdAt', 'formatVersion', 'cwdFingerprint', 'isSeeded', 'inheritedEventCount']
    .some((key) => stored[key] !== identity[key]);
}

function extractFirstPromptText(rows) {
  const titleInput = rows?.titleInput?.val;
  if (typeof titleInput?.first?.text === 'string' && titleInput.first.text.trim()) {
    return titleInput.first.text;
  }
  if (typeof titleInput?.text === 'string' && titleInput.text.trim()) {
    return titleInput.text;
  }
  const outlineTurns = rows?.turnOutline?.val?.turns ?? rows?.turnOutline?.val;
  if (Array.isArray(outlineTurns) && typeof outlineTurns[0]?.prompt === 'string') {
    return outlineTurns[0].prompt;
  }
  return '';
}

// 日桶、模型桶和档位桶使用同一套计数，未上报的推理用量不可视为明确的零。
function usageCounters(entry) {
  const buckets = normalizeTokenBuckets(entry);
  return {
    ...buckets,
    reasoningTokens: normalizeReasoningTokens(entry.reasoningTokens, buckets.outputTokens),
    unknownReasoningSteps: toNonNegativeInt(entry.unknownReasoningSteps),
    steps: toNonNegativeInt(entry.steps),
    llmMs: toNonNegativeNumber(entry.llmMs),
    toolMs: toNonNegativeNumber(entry.toolMs),
  };
}

function addCounters(left, right) {
  return {
    ...addBuckets(left, right),
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    unknownReasoningSteps: (left.unknownReasoningSteps ?? 0) + (right.unknownReasoningSteps ?? 0),
    steps: left.steps + right.steps,
    llmMs: left.llmMs + right.llmMs,
    toolMs: left.toolMs + right.toolMs,
  };
}

function sanitizeByDayMap(rawByDay) {
  const out = {};
  if (!isPlainRecord(rawByDay)) return out;
  for (const [dayKey, entry] of Object.entries(rawByDay)) {
    if (!DAY_KEY_RE.test(dayKey) || !isPlainRecord(entry)) continue;
    out[dayKey] = {
      ...usageCounters(entry),
      turns: toNonNegativeInt(entry.turns),
      ...(isPlainRecord(entry.byModel) ? { byModel: sanitizeByModelMap(entry.byModel) } : {}),
    };
  }
  return out;
}

function sanitizeByReasoningMap(rawByReasoning) {
  const out = {};
  if (!isPlainRecord(rawByReasoning)) return out;
  for (const [rawKey, entry] of Object.entries(rawByReasoning)) {
    if (FORBIDDEN_KEYS.has(rawKey) || !isPlainRecord(entry)) continue;
    const effortKey = cleanReasoningEffort(rawKey) || UNSPECIFIED_REASONING_EFFORT;
    const counters = usageCounters(entry);
    out[effortKey] = Object.hasOwn(out, effortKey) ? addCounters(out[effortKey], counters) : counters;
  }
  return out;
}

// 下列两个合并函数只接收已清洗的内部桶。按日合并不能改写 L1 里的日明细。
function mergeReasoningSubMaps(left, right) {
  const out = { ...left };
  for (const [key, entry] of Object.entries(right || {})) {
    out[key] = Object.hasOwn(out, key) ? addCounters(out[key], entry) : entry;
  }
  return out;
}

function addModelEntry(out, key, entry) {
  if (!Object.hasOwn(out, key)) {
    out[key] = entry;
    return;
  }
  const prev = out[key];
  out[key] = {
    ...addCounters(prev, entry),
    provider: prev.provider || entry.provider,
    reasoningEfforts: mergeReasoningSubMaps(prev.reasoningEfforts, entry.reasoningEfforts),
  };
}

function sanitizeByModelMap(rawByModel) {
  const out = {};
  if (!isPlainRecord(rawByModel)) return out;
  for (const [rawKey, entry] of Object.entries(rawByModel)) {
    if (FORBIDDEN_KEYS.has(rawKey) || !isPlainRecord(entry)) continue;
    addModelEntry(out, safeModelKey(rawKey, entry.provider), {
      ...usageCounters(entry),
      provider: cleanProvider(entry.provider),
      reasoningEfforts: sanitizeByReasoningMap(entry.reasoningEfforts),
    });
  }
  return out;
}

function countersMatch(entry, children) {
  const sum = Object.values(children).reduce(addCounters, usageCounters({}));
  return bucketsEqual(entry, sum)
    && entry.reasoningTokens === sum.reasoningTokens
    && entry.unknownReasoningSteps === sum.unknownReasoningSteps
    && entry.steps === sum.steps
    && Math.abs(entry.llmMs - sum.llmMs) < 0.001
    && Math.abs(entry.toolMs - sum.toolMs) < 0.001;
}

function hasCompleteBreakdown(entry) {
  return isPlainRecord(entry.byModel)
    && countersMatch(entry, entry.byModel)
    && Object.values(entry.byModel).every((m) => countersMatch(m, m.reasoningEfforts));
}

function groupEffortsByModel(byModel) {
  let byReasoning = {};
  for (const model of Object.values(byModel)) {
    byReasoning = mergeReasoningSubMaps(byReasoning, model.reasoningEfforts);
  }
  return byReasoning;
}

function mergeDailyModels(days) {
  const out = {};
  for (const day of days) {
    for (const [key, model] of Object.entries(day.byModel)) {
      if (sumTotalTokens(model) || model.steps || model.llmMs || model.toolMs) addModelEntry(out, key, model);
    }
  }
  return out;
}

function sortEffortKeysByTokens(byReasoning) {
  return Object.entries(byReasoning || {})
    .sort((a, b) => {
      const diff = sumTotalTokens(b[1]) - sumTotalTokens(a[1]);
      if (diff !== 0) return diff;
      if (a[0] === UNSPECIFIED_REASONING_EFFORT && b[0] !== UNSPECIFIED_REASONING_EFFORT) return 1;
      if (b[0] === UNSPECIFIED_REASONING_EFFORT && a[0] !== UNSPECIFIED_REASONING_EFFORT) return -1;
      return a[0].localeCompare(b[0]);
    })
    .map(([k]) => k);
}

function pickPrimaryReasoningEffort(effortKeys, fallbackEffort = '') {
  for (const key of effortKeys || []) {
    if (key && key !== UNSPECIFIED_REASONING_EFFORT) return key;
  }
  return cleanReasoningEffort(fallbackEffort);
}

function hasNonZeroBuiltinTokens(tokenUsageVal) {
  if (!isPlainRecord(tokenUsageVal)) return false;
  const raw = isPlainRecord(tokenUsageVal.totals) ? tokenUsageVal.totals : tokenUsageVal;
  return sumTotalTokens(normalizeTokenBuckets(raw)) > 0;
}

function inconsistentTotals(usage) {
  for (const map of [usage.byDay, usage.byModel, usage.byReasoning]) {
    if (!isPlainRecord(map)) continue;
    const rows = Object.values(map);
    if (!rows.length) continue;
    if (rows.some((row) => !hasStrictBuckets(row))
        || !bucketsEqual(rows.reduce(addBuckets, createZeroBuckets()), usage.totals)) return true;
  }
  return false;
}

// sessionStats 在 step/end 才闭合步。若消息先到，将尚未闭合的最后一步从对应桶中扣除。
// 对早期未记录耗时的桶，单桶直接使用已知总量，多桶按已有权重估算并标注。
function reconcileMetric(map, key, target, last) {
  const entries = Object.entries(map ?? {});
  if (!entries.length) return false;
  const delta = target - entries.reduce((sum, [, row]) => sum + row[key], 0);
  if (delta === 0) return false;
  const lastKey = [last.dayKey, last.modelKey, last.effortKey].find((k) => k && Object.hasOwn(map, k));
  const correction = key === 'steps' && delta === -1 && lastKey && map[lastKey].steps > 0;
  let estimated = entries.length > 1 && target > 0 && !correction;
  const allocated = estimated ? allocateIntegerTotal(target, entries.map(([, row]) => row[key] || sumTotalTokens(row))) : [];
  for (const [i, [name, row]] of entries.entries()) {
    row[key] = correction ? row[key] - Number(name === lastKey) : (allocated[i] ?? target);
    if (reconcileMetric(row.byModel ?? row.reasoningEfforts, key, row[key], last)) estimated = true;
  }
  return estimated;
}

// 持久化投影保存 day:turn 对，wire view 只给出有限轮次的起止时间。
// 仅在每一天都对得上日桶计数时，才用这组轮次编号跨日去重。
function dayTurnIds(usage, byDay) {
  const sets = new Map();
  const add = (day, id) => {
    if (!Object.hasOwn(byDay, day) || !Number.isSafeInteger(id) || id < 0) return;
    if (!sets.has(day)) sets.set(day, new Set());
    sets.get(day).add(id);
  };
  for (const [key, counted] of Object.entries(usage.turnDayCounted ?? {})) {
    const parts = /^(\d{4}-\d\d-\d\d):(\d+)$/.exec(key);
    if (counted === true && parts) add(parts[1], Number(parts[2]));
  }
  if (!sets.size) {
    for (const [id, turn] of Object.entries(usage.turns ?? {})) {
      if (!/^\d+$/.test(id)) continue;
      add(turn?.dayKey, Number(id));
      for (const time of [turn?.startedAt, turn?.endedAt]) {
        if (normalizeValidTimestampMs(time)) add(formatLocalDayKey(time), Number(id));
      }
    }
  }
  const result = {};
  for (const [day, ids] of sets) {
    if (ids.size === byDay[day].turns) result[day] = [...ids];
  }
  return result;
}

function extractSessionRecord(sessionId, parsed, { mtimeMs = 0, size = 0 } = {}) {
  const unwrapped = unwrapProjcacheRecord(parsed);
  if (!unwrapped) return null;

  const { identity, rows } = unwrapped;
  if (identity.id !== undefined && identity.id !== sessionId) return null;
  const createdAt = toNonNegativeInt(identity.createdAt, 0);
  const lastPromptAt = toNonNegativeInt(rows.sessionListMetadata?.val?.lastPromptAt, 0);
  const lastMessageTime = toNonNegativeInt(rows.timeContext?.val?.lastMessageTime, 0);

  const cwd = sanitizePathText(
    typeof rows.workingDirectory?.val === 'string' && rows.workingDirectory.val.trim()
      ? rows.workingDirectory.val
      : (typeof identity.cwd === 'string' ? identity.cwd : ''),
  );
  const title = sanitizePreviewText(
    typeof rows.title?.val === 'string' ? rows.title.val : '',
    MAX_TITLE_CHARS,
  );
  const firstPrompt = sanitizePreviewText(extractFirstPromptText(rows), MAX_FIRST_PROMPT_CHARS);

  const statsVal = isPlainRecord(rows.sessionStats?.val) ? rows.sessionStats.val : {};
  // 冷缓存中停在旧前缀的天工行不应盖过已继续前进的 tokenUsage。
  const tuSeq = rows.tiangongUsage?.seq;
  const builtinSeq = rows.tokenUsage?.seq;
  let tuRow = isCursor(builtinSeq) && (!isCursor(tuSeq) || builtinSeq > tuSeq)
    ? undefined : rows.tiangongUsage?.val;
  if (tuRow && rows.tiangongUsage.ver === USAGE_PROJECTION_VERSION && inconsistentTotals(tuRow)) {
    // 无法守恒的日桶或模型桶不可参与窗口折叠。优先同一切面的原生总量。
    tuRow = rows.tokenUsage && builtinSeq === tuSeq ? undefined
      : { totals: tuRow.totals, lastActivityAt: tuRow.lastActivityAt };
  }
  const modelSelection = sanitizeModelSelectionObj(rows.modelSelection?.val)
    ?? sanitizeModelSelectionObj(tuRow?.modelSelection);
  const fallbackModelRaw = modelSelection?.lastUsed?.model || modelSelection?.next?.model || 'unknown';
  const fallbackProviderRaw = modelSelection?.lastUsed?.provider || modelSelection?.next?.provider || '';
  const fallbackEffort = cleanReasoningEffort(
    modelSelection?.lastUsed?.reasoningEffort || modelSelection?.next?.reasoningEffort || '',
  );
  const fallbackEffortKey = fallbackEffort || UNSPECIFIED_REASONING_EFFORT;
  const fallbackModelKey = safeModelKey(fallbackModelRaw, fallbackProviderRaw);
  const fallbackProvider = cleanProvider(fallbackProviderRaw);

  const hasUsableTiangongUsage = Boolean(
    isPlainRecord(tuRow)
    && (
      sumTotalTokens(normalizeTokenBuckets(tuRow.totals)) > 0
      || (isCursor(tuSeq) && isCursor(builtinSeq) && tuSeq > builtinSeq)
      || !hasNonZeroBuiltinTokens(rows.tokenUsage?.val)
    ),
  );

  let source;
  let totals;
  let reasoningTokens;
  let byDay;
  let byModel;
  let byReasoning;
  let turnCount;
  let stepCount;
  let llmMs;
  let toolMs;
  let lastActivityAt;
  let unknownReasoningSteps;
  let usageAttribution;
  let turnIdsByDay = {};
  let timingEstimated = false;

  if (hasUsableTiangongUsage) {
    source = 'tiangongUsage';
    totals = normalizeTokenBuckets(tuRow.totals);
    byDay = sanitizeByDayMap(tuRow.byDay);
    byModel = sanitizeByModelMap(tuRow.byModel);
    byReasoning = sanitizeByReasoningMap(tuRow.byReasoning);
    unknownReasoningSteps = toNonNegativeInt(tuRow.unknownReasoningSteps);
    usageAttribution = rows.tiangongUsage.ver === USAGE_PROJECTION_VERSION ? 'exact' : 'estimated';
    if (!Object.keys(byModel).length && Object.values(byDay).every(hasCompleteBreakdown)) {
      byModel = mergeDailyModels(Object.values(byDay));
    }

    let dayReasoning = 0;
    for (const d of Object.values(byDay)) {
      dayReasoning += toNonNegativeInt(d.reasoningTokens, 0);
    }
    let modelReasoning = 0;
    for (const m of Object.values(byModel)) {
      modelReasoning += toNonNegativeInt(m.reasoningTokens, 0);
    }
    const rawTotalReasoning = toNonNegativeInt(tuRow.reasoningTokens, 0);
    reasoningTokens = normalizeReasoningTokens(
      rawTotalReasoning > 0 ? rawTotalReasoning : Math.max(dayReasoning, modelReasoning),
      totals.outputTokens,
    );

    const tuLastActivity = toNonNegativeInt(tuRow.lastActivityAt, 0);
    lastActivityAt = Math.max(tuLastActivity, lastMessageTime, lastPromptAt, createdAt);
    if (lastActivityAt <= 0) lastActivityAt = Math.trunc(toNonNegativeNumber(mtimeMs, 0));

    let dayTurns = 0;
    let daySteps = 0;
    let dayLlmMs = 0;
    let dayToolMs = 0;
    for (const d of Object.values(byDay)) {
      dayTurns += d.turns;
      daySteps += d.steps;
      dayLlmMs += d.llmMs;
      dayToolMs += d.toolMs;
    }

    let modelSteps = 0;
    let modelLlmMs = 0;
    let modelToolMs = 0;
    for (const m of Object.values(byModel)) {
      modelSteps += m.steps;
      modelLlmMs += m.llmMs;
      modelToolMs += m.toolMs;
    }

    const tuTurnCount = isPlainRecord(tuRow.turns) ? Object.keys(tuRow.turns).length : 0;
    const statsTurns = toNonNegativeInt(statsVal.turns, 0);
    turnCount = tuTurnCount > 0 && tuTurnCount < MAX_TURNS_TRACKED
      ? Math.max(tuTurnCount, statsTurns)
      : Math.max(tuTurnCount, statsTurns, dayTurns);
    stepCount = modelSteps > 0 ? modelSteps : (daySteps > 0 ? daySteps : toNonNegativeInt(statsVal.steps, 0));
    llmMs = modelLlmMs > 0 ? modelLlmMs : (dayLlmMs > 0 ? dayLlmMs : toNonNegativeNumber(statsVal.llmMs, 0));
    toolMs = modelToolMs > 0 ? modelToolMs : (dayToolMs > 0 ? dayToolMs : toNonNegativeNumber(statsVal.toolMs, 0));
    if (isCursor(tuSeq) && tuSeq === rows.sessionStats?.seq) {
      const lastTurn = tuRow.turns?.[tuRow.lastTurn];
      const last = tuRow.last ?? {
        dayKey: lastTurn?.dayKey ?? formatLocalDayKey(lastActivityAt),
        modelKey: lastTurn?.model,
        effortKey: lastTurn?.reasoningEffort,
      };
      stepCount = toNonNegativeInt(statsVal.steps, stepCount);
      const closed = toNonNegativeInt(statsVal.turns, turnCount);
      const lastDay = byDay[last.dayKey] ?? (Object.keys(byDay).length === 1 ? Object.values(byDay)[0] : null);
      if (lastDay && closed < turnCount) lastDay.turns = Math.max(0, lastDay.turns - (turnCount - closed));
      turnCount = closed;
      llmMs = toNonNegativeNumber(statsVal.llmMs, llmMs);
      toolMs = toNonNegativeNumber(statsVal.toolMs, toolMs);
      for (const [metric, value] of Object.entries({ steps: stepCount, llmMs, toolMs })) {
        for (const map of [byDay, byModel, byReasoning]) {
          if (reconcileMetric(map, metric, value, last)) timingEstimated = true;
        }
      }
    }
    turnIdsByDay = dayTurnIds(tuRow, byDay);

    const totalTok = sumTotalTokens(totals);
    const counters = { ...totals, reasoningTokens, unknownReasoningSteps, steps: stepCount, llmMs, toolMs };
    if (usageAttribution === 'exact' && !hasCompleteBreakdown({ ...counters, byModel })) {
      usageAttribution = 'missing';
    }
    if (totalTok > 0 && Object.keys(byDay).length === 0) {
      const fallbackDayKey = formatLocalDayKey(lastActivityAt || createdAt || mtimeMs);
      byDay[fallbackDayKey] = { ...counters, turns: turnCount };
      if (usageAttribution === 'exact') usageAttribution = 'missing';
    }
    if (totalTok > 0 && Object.keys(byModel).length === 0) {
      byModel[fallbackModelKey] = {
        ...counters,
        provider: fallbackProvider,
        reasoningEfforts: { [fallbackEffortKey]: counters },
      };
    }
    // 兼容旧版 v1 `tiangongUsage`（无 byReasoning / reasoningEfforts）与 DSH 原生 `modelSelection` 衔接
    for (const [mKey, mEntry] of Object.entries(byModel)) {
      if (
        (!isPlainRecord(mEntry.reasoningEfforts) || Object.keys(mEntry.reasoningEfforts).length === 0)
        && (sumTotalTokens(mEntry) > 0 || mEntry.steps > 0 || mEntry.llmMs > 0 || mEntry.toolMs > 0)
      ) {
        const effKey = (Object.keys(byModel).length === 1 || mKey === fallbackModelKey)
          ? fallbackEffortKey
          : UNSPECIFIED_REASONING_EFFORT;
        byModel[mKey] = {
          ...mEntry,
          reasoningEfforts: { [effKey]: usageCounters(mEntry) },
        };
      }
    }
    if (!Object.keys(byReasoning).length) {
      byReasoning = groupEffortsByModel(byModel);
      if (!Object.keys(byReasoning).length && (totalTok > 0 || stepCount > 0 || llmMs > 0 || toolMs > 0)) {
        byReasoning[fallbackEffortKey] = counters;
      }
    }
  } else {
    source = 'builtin-fallback';
    const rawTu = rows.tokenUsage?.val;
    usageAttribution = rawTu ? 'estimated' : 'missing';
    unknownReasoningSteps = toNonNegativeInt(rawTu?.unknownReasoningSteps);
    totals = normalizeTokenBuckets(isPlainRecord(rawTu?.totals) ? rawTu.totals : rawTu);
    reasoningTokens = normalizeReasoningTokens(
      rawTu?.totals?.reasoningTokens ?? rawTu?.reasoningTokens,
      totals.outputTokens,
    );
    turnCount = toNonNegativeInt(statsVal.turns, 0);
    stepCount = toNonNegativeInt(statsVal.steps, 0);
    if (totals.outputTokens > 0 && (rawTu?.totals?.reasoningTokens ?? rawTu?.reasoningTokens) == null) {
      unknownReasoningSteps = Math.max(1, stepCount);
    }
    llmMs = toNonNegativeNumber(statsVal.llmMs, 0);
    toolMs = toNonNegativeNumber(statsVal.toolMs, 0);

    lastActivityAt = Math.max(lastMessageTime, lastPromptAt, createdAt);
    if (lastActivityAt <= 0) lastActivityAt = Math.trunc(toNonNegativeNumber(mtimeMs, 0));

    const tsForDay = lastPromptAt || lastMessageTime || createdAt || Math.trunc(toNonNegativeNumber(mtimeMs, 0));
    const dayKey = formatLocalDayKey(tsForDay);
    byDay = {};
    byModel = {};
    byReasoning = {};
    if (sumTotalTokens(totals) > 0 || turnCount > 0 || stepCount > 0 || llmMs > 0 || toolMs > 0) {
      const counters = { ...totals, reasoningTokens, unknownReasoningSteps, steps: stepCount, llmMs, toolMs };
      byDay[dayKey] = { ...counters, turns: turnCount };
      byReasoning[fallbackEffortKey] = counters;
      byModel[fallbackModelKey] = {
        ...counters,
        provider: fallbackProvider,
        reasoningEfforts: { [fallbackEffortKey]: counters },
      };
    }
  }

  const reasoningEfforts = sortEffortKeysByTokens(byReasoning);
  const primaryReasoningEffort = pickPrimaryReasoningEffort(reasoningEfforts, fallbackEffort);

  return {
    summary: {
      sessionId,
      schemaVersion: USAGE_SUMMARY_SCHEMA_VERSION,
      lifecycle: lifecycleOf(identity),
      asOfSeq: (hasUsableTiangongUsage ? tuSeq : builtinSeq) ?? null,
      usageAttribution,
      turnIdsByDay,
      timingEstimated,
      unknownReasoningSteps,
      mtimeMs: toNonNegativeNumber(mtimeMs, 0),
      size: toNonNegativeInt(size, 0),
      createdAt,
      lastActivityAt,
      cwd,
      title,
      firstPrompt,
      source,
      totals,
      reasoningTokens,
      byDay,
      byModel,
      byReasoning,
      primaryReasoningEffort,
      reasoningEfforts,
      modelSelection,
      turnCount,
      stepCount,
      llmMs,
      toolMs,
    },
    rows,
    tuRow: hasUsableTiangongUsage ? tuRow : null,
  };
}

function hasStrictBuckets(obj) {
  return isPlainRecord(obj)
    && ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
      .every((k) => typeof obj[k] === 'number' && Number.isInteger(obj[k]) && obj[k] >= 0);
}

function sanitizePersistedSummary(expectedSid, rec) {
  if (!isPlainRecord(rec) || rec.schemaVersion !== USAGE_SUMMARY_SCHEMA_VERSION) return null;
  if (!['exact', 'estimated', 'missing'].includes(rec.usageAttribution)) return null;
  if (rec.asOfSeq !== null && !isCursor(rec.asOfSeq)) return null;
  if (!validCheckpointIdentity(rec.lifecycle) || rec.lifecycle.cwd !== undefined
      || (rec.lifecycle.cwdFingerprint !== null && !/^[0-9a-f]{64}$/.test(rec.lifecycle.cwdFingerprint))) return null;
  if (rec.sessionId !== expectedSid || !isValidUsageSessionId(rec.sessionId)) return null;
  if (!Number.isFinite(rec.mtimeMs) || rec.mtimeMs < 0 || !Number.isFinite(rec.size) || rec.size < 0) return null;
  if (typeof rec.title !== 'string' || typeof rec.firstPrompt !== 'string' || typeof rec.cwd !== 'string') return null;
  if (!hasStrictBuckets(rec.totals) || !isPlainRecord(rec.byDay) || !isPlainRecord(rec.byModel)) return null;
  if (Object.entries(rec.byDay).some(([k, v]) => FORBIDDEN_KEYS.has(k) || !DAY_KEY_RE.test(k) || !hasStrictBuckets(v))) {
    return null;
  }
  if (
    Object.entries(rec.byModel).some(
      ([k, v]) => FORBIDDEN_KEYS.has(k) || FORBIDDEN_KEYS.has(k.trim()) || !k.trim() || !hasStrictBuckets(v),
    )
  ) {
    return null;
  }
  if (rec.byReasoning !== undefined && !isPlainRecord(rec.byReasoning)) {
    return null;
  }
  if (
    isPlainRecord(rec.byReasoning)
    && Object.entries(rec.byReasoning).some(
      ([k, v]) => FORBIDDEN_KEYS.has(k) || FORBIDDEN_KEYS.has(k.trim()) || !k.trim() || !hasStrictBuckets(v),
    )
  ) {
    return null;
  }
  const byReasoning = sanitizeByReasoningMap(rec.byReasoning);
  const modelSelection = sanitizeModelSelectionObj(rec.modelSelection);
  const fallbackEffort = cleanReasoningEffort(
    rec.primaryReasoningEffort
      || modelSelection?.lastUsed?.reasoningEffort
      || modelSelection?.next?.reasoningEffort
      || '',
  );
  const reasoningEfforts = sortEffortKeysByTokens(byReasoning);
  return {
    ...rec,
    lifecycle: { ...rec.lifecycle, directoryLabel: directoryLabel(rec.lifecycle.directoryLabel) },
    unknownReasoningSteps: toNonNegativeInt(rec.unknownReasoningSteps),
    createdAt: toNonNegativeInt(rec.createdAt, 0),
    lastActivityAt: toNonNegativeInt(rec.lastActivityAt, 0),
    reasoningTokens: normalizeReasoningTokens(rec.reasoningTokens, rec.totals.outputTokens),
    turnCount: toNonNegativeInt(rec.turnCount, 0),
    stepCount: toNonNegativeInt(rec.stepCount, 0),
    llmMs: toNonNegativeNumber(rec.llmMs, 0),
    toolMs: toNonNegativeNumber(rec.toolMs, 0),
    byDay: sanitizeByDayMap(rec.byDay),
    byModel: sanitizeByModelMap(rec.byModel),
    byReasoning,
    primaryReasoningEffort: pickPrimaryReasoningEffort(reasoningEfforts, fallbackEffort),
    reasoningEfforts,
    modelSelection,
  };
}

function allocateIntegerTotal(totalInt, weights) {
  const n = weights.length;
  const out = new Array(n).fill(0);
  if (n === 0 || totalInt <= 0) return out;
  const target = Math.trunc(totalInt);
  let sumWeight = 0;
  for (let i = 0; i < n; i += 1) {
    sumWeight += Math.max(0, Number(weights[i]) || 0);
  }
  if (sumWeight <= 0) {
    out[0] = target;
    return out;
  }

  const remainders = new Array(n);
  let allocated = 0;
  for (let i = 0; i < n; i += 1) {
    const w = Math.max(0, Number(weights[i]) || 0);
    const exact = (target * w) / sumWeight;
    const floored = Math.floor(exact);
    out[i] = floored;
    allocated += floored;
    remainders[i] = { idx: i, rem: exact - floored, weight: w };
  }

  const left = target - allocated;
  if (left > 0) {
    remainders.sort((a, b) => (b.rem - a.rem) || (b.weight - a.weight) || (a.idx - b.idx));
    for (let i = 0; i < left; i += 1) {
      out[remainders[i % n].idx] += 1;
    }
  }
  return out;
}

function allocateEffortSubMap(rawEfforts, targetBuckets, targetReasoning, targetSteps, targetLlmMs, targetToolMs) {
  const entries = Object.entries(rawEfforts || {});
  if (entries.length === 0) return {};
  if (entries.length === 1) {
    const [eKey] = entries[0];
    return {
      [eKey]: {
        ...targetBuckets,
        reasoningTokens: normalizeReasoningTokens(targetReasoning, targetBuckets.outputTokens),
        steps: targetSteps,
        llmMs: targetLlmMs,
        toolMs: targetToolMs,
      },
    };
  }
  const totalWeights = entries.map(([, e]) => sumTotalTokens(e));
  const pickWeights = (k) => {
    const spec = entries.map(([, e]) => toNonNegativeInt(e[k], 0));
    return spec.reduce((a, b) => a + b, 0) > 0 ? spec : totalWeights;
  };
  const uncachedAlloc = allocateIntegerTotal(targetBuckets.uncachedInputTokens, pickWeights('uncachedInputTokens'));
  const outputAlloc = allocateIntegerTotal(targetBuckets.outputTokens, pickWeights('outputTokens'));
  const cacheReadAlloc = allocateIntegerTotal(targetBuckets.cacheReadTokens, pickWeights('cacheReadTokens'));
  const cacheWriteAlloc = allocateIntegerTotal(targetBuckets.cacheWriteTokens, pickWeights('cacheWriteTokens'));
  const reasoningAlloc = allocateIntegerTotal(targetReasoning, pickWeights('reasoningTokens'));
  const stepWeights = entries.map(([, e]) => toNonNegativeInt(e.steps, 0));
  const stepsAlloc = allocateIntegerTotal(
    targetSteps,
    stepWeights.reduce((a, b) => a + b, 0) > 0 ? stepWeights : totalWeights,
  );
  const llmW = entries.map(([, e]) => toNonNegativeNumber(e.llmMs, 0));
  const toolW = entries.map(([, e]) => toNonNegativeNumber(e.toolMs, 0));
  const llmAlloc = allocateIntegerTotal(Math.round(targetLlmMs), llmW.reduce((a, b) => a + b, 0) > 0 ? llmW : totalWeights);
  const toolAlloc = allocateIntegerTotal(Math.round(targetToolMs), toolW.reduce((a, b) => a + b, 0) > 0 ? toolW : totalWeights);

  const out = {};
  for (let i = 0; i < entries.length; i += 1) {
    const [eKey] = entries[i];
    const buckets = {
      uncachedInputTokens: uncachedAlloc[i],
      outputTokens: outputAlloc[i],
      cacheReadTokens: cacheReadAlloc[i],
      cacheWriteTokens: cacheWriteAlloc[i],
    };
    const rTok = normalizeReasoningTokens(reasoningAlloc[i], buckets.outputTokens);
    if (sumTotalTokens(buckets) === 0 && rTok === 0 && stepsAlloc[i] === 0 && llmAlloc[i] === 0 && toolAlloc[i] === 0) {
      continue;
    }
    out[eKey] = {
      ...buckets,
      reasoningTokens: rTok,
      steps: stepsAlloc[i],
      llmMs: llmAlloc[i],
      toolMs: toolAlloc[i],
    };
  }
  return out;
}

function allocateByModelForRange(sess, rangeBuckets, rangeSteps, rangeLlmMs, rangeToolMs, rangeReasoningTokens = 0) {
  const entries = Object.entries(sess.byModel || {});
  const safeRangeReasoning = normalizeReasoningTokens(rangeReasoningTokens, rangeBuckets.outputTokens);
  if (entries.length === 0) {
    if (sumTotalTokens(rangeBuckets) > 0 || rangeSteps > 0 || rangeLlmMs > 0 || rangeToolMs > 0) {
      const effKey = normalizeReasoningKey(sess.primaryReasoningEffort);
      return {
        unknown: {
          ...rangeBuckets,
          reasoningTokens: safeRangeReasoning,
          steps: rangeSteps,
          llmMs: rangeLlmMs,
          toolMs: rangeToolMs,
          provider: '',
          reasoningEfforts: {
            [effKey]: {
              ...rangeBuckets,
              reasoningTokens: safeRangeReasoning,
              steps: rangeSteps,
              llmMs: rangeLlmMs,
              toolMs: rangeToolMs,
            },
          },
        },
      };
    }
    return {};
  }

  if (entries.length === 1) {
    const [mKey, mVal] = entries[0];
    const isFullSingle = (
      bucketsEqual(rangeBuckets, sess.totals)
      && safeRangeReasoning === toNonNegativeInt(sess.reasoningTokens, 0)
      && rangeSteps === sess.stepCount
      && Math.round(rangeLlmMs) === Math.round(sess.llmMs)
      && Math.round(rangeToolMs) === Math.round(sess.toolMs)
    );
    return {
      [mKey]: {
        ...rangeBuckets,
        reasoningTokens: safeRangeReasoning,
        steps: rangeSteps,
        llmMs: rangeLlmMs,
        toolMs: rangeToolMs,
        provider: mVal.provider || '',
        reasoningEfforts: isFullSingle
          ? (mVal.reasoningEfforts || {})
          : allocateEffortSubMap(mVal.reasoningEfforts, rangeBuckets, safeRangeReasoning, rangeSteps, rangeLlmMs, rangeToolMs),
      },
    };
  }

  if (
    bucketsEqual(rangeBuckets, sess.totals)
    && safeRangeReasoning === toNonNegativeInt(sess.reasoningTokens, 0)
    && rangeSteps === sess.stepCount
    && Math.round(rangeLlmMs) === Math.round(sess.llmMs)
    && Math.round(rangeToolMs) === Math.round(sess.toolMs)
  ) {
    return sess.byModel;
  }

  const totalWeights = entries.map(([, m]) => sumTotalTokens(m));
  const pickWeights = (bucketKey) => {
    const specific = entries.map(([, m]) => toNonNegativeInt(m[bucketKey], 0));
    const sumSpec = specific.reduce((a, b) => a + b, 0);
    return sumSpec > 0 ? specific : totalWeights;
  };

  const uncachedAlloc = allocateIntegerTotal(rangeBuckets.uncachedInputTokens, pickWeights('uncachedInputTokens'));
  const outputAlloc = allocateIntegerTotal(rangeBuckets.outputTokens, pickWeights('outputTokens'));
  const cacheReadAlloc = allocateIntegerTotal(rangeBuckets.cacheReadTokens, pickWeights('cacheReadTokens'));
  const cacheWriteAlloc = allocateIntegerTotal(rangeBuckets.cacheWriteTokens, pickWeights('cacheWriteTokens'));
  const reasoningAlloc = allocateIntegerTotal(safeRangeReasoning, pickWeights('reasoningTokens'));
  const stepWeights = entries.map(([, m]) => toNonNegativeInt(m.steps, 0));
  const stepsAlloc = allocateIntegerTotal(
    rangeSteps,
    stepWeights.reduce((a, b) => a + b, 0) > 0 ? stepWeights : totalWeights,
  );

  const llmW = entries.map(([, m]) => toNonNegativeNumber(m.llmMs, 0));
  const toolW = entries.map(([, m]) => toNonNegativeNumber(m.toolMs, 0));
  const llmAlloc = allocateIntegerTotal(
    Math.round(rangeLlmMs),
    llmW.reduce((a, b) => a + b, 0) > 0 ? llmW : totalWeights,
  );
  const toolAlloc = allocateIntegerTotal(
    Math.round(rangeToolMs),
    toolW.reduce((a, b) => a + b, 0) > 0 ? toolW : totalWeights,
  );

  const out = {};
  for (let i = 0; i < entries.length; i += 1) {
    const [mKey, mVal] = entries[i];
    const buckets = {
      uncachedInputTokens: uncachedAlloc[i],
      outputTokens: outputAlloc[i],
      cacheReadTokens: cacheReadAlloc[i],
      cacheWriteTokens: cacheWriteAlloc[i],
    };
    const rTok = normalizeReasoningTokens(reasoningAlloc[i], buckets.outputTokens);
    if (sumTotalTokens(buckets) === 0 && rTok === 0 && stepsAlloc[i] === 0 && llmAlloc[i] === 0 && toolAlloc[i] === 0) {
      continue;
    }
    out[mKey] = {
      ...buckets,
      reasoningTokens: rTok,
      steps: stepsAlloc[i],
      llmMs: llmAlloc[i],
      toolMs: toolAlloc[i],
      provider: mVal.provider || '',
      reasoningEfforts: allocateEffortSubMap(
        mVal.reasoningEfforts,
        buckets,
        rTok,
        stepsAlloc[i],
        llmAlloc[i],
        toolAlloc[i],
      ),
    };
  }
  return out;
}

function allocateByReasoningForRange(sess, rangeBuckets, rangeSteps, rangeLlmMs, rangeToolMs, rangeReasoningTokens = 0) {
  const entries = Object.entries(sess.byReasoning || {});
  const safeRangeReasoning = normalizeReasoningTokens(rangeReasoningTokens, rangeBuckets.outputTokens);
  if (entries.length === 0) {
    if (sumTotalTokens(rangeBuckets) > 0 || rangeSteps > 0 || rangeLlmMs > 0 || rangeToolMs > 0) {
      const effKey = normalizeReasoningKey(sess.primaryReasoningEffort);
      return {
        [effKey]: {
          ...rangeBuckets,
          reasoningTokens: safeRangeReasoning,
          steps: rangeSteps,
          llmMs: rangeLlmMs,
          toolMs: rangeToolMs,
        },
      };
    }
    return {};
  }

  if (entries.length === 1) {
    const [eKey] = entries[0];
    return {
      [eKey]: {
        ...rangeBuckets,
        reasoningTokens: safeRangeReasoning,
        steps: rangeSteps,
        llmMs: rangeLlmMs,
        toolMs: rangeToolMs,
      },
    };
  }

  if (
    bucketsEqual(rangeBuckets, sess.totals)
    && safeRangeReasoning === toNonNegativeInt(sess.reasoningTokens, 0)
    && rangeSteps === sess.stepCount
    && Math.round(rangeLlmMs) === Math.round(sess.llmMs)
    && Math.round(rangeToolMs) === Math.round(sess.toolMs)
  ) {
    return sess.byReasoning;
  }

  return allocateEffortSubMap(sess.byReasoning, rangeBuckets, safeRangeReasoning, rangeSteps, rangeLlmMs, rangeToolMs);
}

function rangeBreakdown(sess, days, counters) {
  const { steps, llmMs, toolMs, reasoningTokens } = counters;
  const totals = normalizeTokenBuckets(counters);
  if (days && (sess.usageAttribution !== 'estimated' || days.every(hasCompleteBreakdown))) {
    // v3 直接折叠命中日期里的联合桶。缺少明细的日期单独标为未知，
    // 不能用窗口外的模型/档位去分摊，也不能污染同窗口其他日期的已知归属。
    const complete = [];
    const missing = [];
    for (const day of days) {
      (hasCompleteBreakdown(day) ? complete : missing).push(day);
    }
    const byModel = mergeDailyModels(complete);
    if (missing.length) {
      const unknown = missing.reduce(addCounters, usageCounters({}));
      addModelEntry(byModel, 'unknown', {
        ...unknown, provider: '', reasoningEfforts: { [UNSPECIFIED_REASONING_EFFORT]: unknown },
      });
    }
    return {
      byModel,
      byReasoning: groupEffortsByModel(byModel),
      usageAttribution: missing.length ? 'missing' : 'exact',
    };
  }
  if (!days && sess.usageAttribution === 'exact') {
    return { byModel: sess.byModel, byReasoning: groupEffortsByModel(sess.byModel), usageAttribution: 'exact' };
  }
  // Legacy windows can only assign missing reasoning counts unambiguously to a sole bucket.
  // Clone before adjustment: full-range allocation may return the cached record itself.
  const withUnknown = (map, models = false) => {
    const keys = Object.keys(map);
    if (keys.length !== 1) return map;
    const key = keys[0];
    const entry = { ...map[key], unknownReasoningSteps: counters.unknownReasoningSteps };
    if (models) entry.reasoningEfforts = withUnknown(entry.reasoningEfforts ?? {});
    return { [key]: entry };
  };
  return {
    byModel: withUnknown(allocateByModelForRange(sess, totals, steps, llmMs, toolMs, reasoningTokens), true),
    byReasoning: withUnknown(allocateByReasoningForRange(sess, totals, steps, llmMs, toolMs, reasoningTokens)),
    usageAttribution: sess.usageAttribution,
  };
}

function computeHeatmapLevel(tokens, minTok, q1, q2, q3, maxTok) {
  if (tokens <= 0) return 0;
  if (maxTok <= minTok) return 4;
  if (tokens > q3 || tokens >= maxTok) return 4;
  if (tokens > q2) return 3;
  if (tokens > q1) return 2;
  return 1;
}

function summarizeHeatmap(summariesList, nowMs) {
  const dayKeys = buildRecentDayKeys(HEATMAP_DAYS, nowMs);
  const bucketMap = new Map();
  for (const dk of dayKeys) {
    bucketMap.set(dk, {
      dayKey: dk,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      unknownReasoningSteps: 0,
      totalTokens: 0,
      sessionCount: 0,
      level: 0,
    });
  }

  for (const sess of summariesList) {
    for (const [dk, dayEntry] of Object.entries(sess.byDay || {})) {
      const target = bucketMap.get(dk);
      if (!target) continue;
      const dayTokens = sumTotalTokens(dayEntry);
      target.uncachedInputTokens += toNonNegativeInt(dayEntry.uncachedInputTokens, 0);
      target.outputTokens += toNonNegativeInt(dayEntry.outputTokens, 0);
      target.cacheReadTokens += toNonNegativeInt(dayEntry.cacheReadTokens, 0);
      target.cacheWriteTokens += toNonNegativeInt(dayEntry.cacheWriteTokens, 0);
      target.reasoningTokens += normalizeReasoningTokens(dayEntry.reasoningTokens, dayEntry.outputTokens);
      target.unknownReasoningSteps += dayEntry.unknownReasoningSteps;
      target.totalTokens += dayTokens;
      if (dayTokens > 0 || dayEntry.turns > 0 || dayEntry.steps > 0) {
        target.sessionCount += 1;
      }
    }
  }

  const days = [...bucketMap.values()];
  const nonZero = days.map((d) => d.totalTokens).filter((v) => v > 0).sort((a, b) => a - b);
  let maxTokens = 0;
  let totalTokens = 0;
  let activeDays = 0;

  if (nonZero.length > 0) {
    const minTok = nonZero[0];
    maxTokens = nonZero[nonZero.length - 1];
    const q1 = nonZero[Math.floor((nonZero.length - 1) * 0.25)];
    const q2 = nonZero[Math.floor((nonZero.length - 1) * 0.50)];
    const q3 = nonZero[Math.floor((nonZero.length - 1) * 0.75)];
    for (const day of days) {
      totalTokens += day.totalTokens;
      if (day.totalTokens > 0) {
        activeDays += 1;
      }
      day.level = computeHeatmapLevel(day.totalTokens, minTok, q1, q2, q3, maxTokens);
    }
  }

  const maxSessions = days.reduce((peak, day) => Math.max(peak, day.sessionCount), 0);
  let previous=null;
  for (const day of days) {
    day.sessionLevel = maxSessions ? Math.ceil(4 * day.sessionCount / maxSessions) : 0;
    const rate=computeCacheHitRate(day);
    day.hitRate=rate;
    day.changeFromYesterday=rate==null || previous==null ? null : rate-previous;
    previous=rate;
  }
  return {
    days,
    maxSessions,
    sessionDays: days.filter(d => d.sessionCount > 0).length,
    maxTokens,
    totalTokens,
    activeDays,
  };
}

function summarizeDailySeries(summariesList, range, nowMs) {
  const daysCount = rangeToDays(range);
  let seriesKeys;

  if (daysCount !== null) {
    seriesKeys = buildRecentDayKeys(daysCount, nowMs);
  } else {
    const recent90 = buildRecentDayKeys(HEATMAP_DAYS, nowMs);
    const earliestRecent = recent90[0];
    const latestRecent = recent90[recent90.length - 1];
    const earlierSet = new Set();
    const laterSet = new Set();
    let hasAnyDay = false;
    for (const sess of summariesList) {
      for (const [dk, d] of Object.entries(sess.byDay || {})) {
        if (sumTotalTokens(d) > 0 || d.turns > 0 || d.steps > 0) {
          hasAnyDay = true;
          if (dk < earliestRecent) earlierSet.add(dk);
          else if (dk > latestRecent) laterSet.add(dk);
        }
      }
    }
    if (!hasAnyDay) return [];
    const earlierSorted = [...earlierSet].sort();
    const laterSorted = [...laterSet].sort();
    seriesKeys = [...earlierSorted, ...recent90, ...laterSorted];
  }

  const seriesMap = new Map();
  for (const dk of seriesKeys) {
    seriesMap.set(dk, {
      dayKey: dk,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      unknownReasoningSteps: 0,
      totalTokens: 0,
      sessionCount: 0,
      turns: 0,
      steps: 0,
      llmMs: 0,
      toolMs: 0,
    });
  }

  for (const sess of summariesList) {
    for (const [dk, d] of Object.entries(sess.byDay || {})) {
      const target = seriesMap.get(dk);
      if (!target) continue;
      const tok = sumTotalTokens(d);
      target.uncachedInputTokens += toNonNegativeInt(d.uncachedInputTokens, 0);
      target.outputTokens += toNonNegativeInt(d.outputTokens, 0);
      target.cacheReadTokens += toNonNegativeInt(d.cacheReadTokens, 0);
      target.cacheWriteTokens += toNonNegativeInt(d.cacheWriteTokens, 0);
      target.reasoningTokens += normalizeReasoningTokens(d.reasoningTokens, d.outputTokens);
      target.unknownReasoningSteps += d.unknownReasoningSteps;
      target.totalTokens += tok;
      if (tok > 0 || d.turns > 0 || d.steps > 0) {
        target.sessionCount += 1;
      }
      target.turns += toNonNegativeInt(d.turns, 0);
      target.steps += toNonNegativeInt(d.steps, 0);
      target.llmMs += toNonNegativeNumber(d.llmMs, 0);
      target.toolMs += toNonNegativeNumber(d.toolMs, 0);
    }
  }

  return [...seriesMap.values()];
}

async function runWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) return;
  let index = 0;
  const workerCount = Math.min(concurrency, items.length);
  const runners = new Array(workerCount);
  for (let i = 0; i < workerCount; i += 1) {
    runners[i] = (async () => {
      while (index < items.length) {
        const cur = index;
        index += 1;
        await worker(items[cur]);
      }
    })();
  }
  await Promise.all(runners);
}

function toSyncEntries(raw) {
  if (!raw || typeof raw.then === 'function') return [];
  if (Array.isArray(raw)) return raw;
  if (raw instanceof Map) return [...raw.values()];
  if (raw instanceof Set) return [...raw];
  if (typeof raw[Symbol.iterator] === 'function') {
    try {
      return [...raw];
    } catch {
      return [];
    }
  }
  return [];
}

function isNonEmptyProjValue(value) {
  return isPlainRecord(value) || (typeof value === 'string' && value.trim().length > 0);
}

function mergeSummaryMetadata(live, base) {
  if (!base) return live;
  return {
    ...live,
    createdAt: live.createdAt || base.createdAt || 0,
    cwd: live.cwd || base.cwd || '',
    title: live.title || base.title || '',
    firstPrompt: live.firstPrompt || base.firstPrompt || '',
    modelSelection: live.modelSelection ?? base.modelSelection ?? null,
    primaryReasoningEffort: live.primaryReasoningEffort || base.primaryReasoningEffort || '',
  };
}

function liveSessionId(entry) {
  const id = entry?.id ?? entry?.sessionId ?? entry?.header?.id;
  return typeof id === 'string' ? id.trim() : '';
}

// DSH 的 values 是 wire view，不是磁盘的 state。失败的 key 仍会出现在 values，
// 其 seq 可能停在错误前缀。只保留可证明与本次快照同一切面的行。
function readLiveSnapshot(session, service) {
  const snapshot = service.getProjections(session, PROJECTION_KEYS);
  const { values, meta, asOfSeq } = snapshot ?? {};
  if (!isPlainRecord(values) || !isPlainRecord(meta) || !isCursor(asOfSeq)) return {};
  if (Number.isSafeInteger(session.seq) && asOfSeq !== session.seq - 1) return {};
  if (snapshot.error && !Object.values(meta).some((entry) => entry?.error)) return {};

  const rows = {};
  for (const key of PROJECTION_KEYS) {
    const status = meta[key];
    if (!Object.hasOwn(values, key) || !status || status.error || status.registered === false
        || status.seq !== asOfSeq || !isSupportedVersion(key, status.stateVersion)) continue;
    rows[key] = { val: values[key], ver: status.stateVersion, seq: status.seq };
  }
  return rows;
}

// 兼容仅提供导出行或旧同步快照的调用方。正式接口失败时不可改用旧快照冒充最新值。
function buildRowsFromLiveEntry(entry, sessionProjections) {
  const sessionId = liveSessionId(entry);
  const header = entry.header ?? entry.identity;
  const identity = {
    ...header,
    createdAt: header?.createdAt ?? entry.createdAt,
    cwd: header?.cwd ?? entry.cwd,
    inheritedEventCount: entry.inheritedEventCount ?? header?.inheritedEventCount,
  };
  if (typeof sessionProjections?.getProjections === 'function') {
    return { identity, rows: readLiveSnapshot(entry, sessionProjections) };
  }
  if (isPlainRecord(entry.rows)) return { identity, rows: entry.rows };

  let snapshot;
  try {
    snapshot = sessionProjections?.getSnapshot?.(sessionId);
  } catch {
    // 旧快照不可用时允许读取显式提供的字段。
  }
  const rows = {};
  for (const key of PROJECTION_KEYS) {
    const direct = entry[key];
    if (isNonEmptyProjValue(direct)) {
      rows[key] = { val: direct };
      continue;
    }
    if (snapshot?.rows?.[key]) {
      rows[key] = snapshot.rows[key];
      continue;
    }
    try {
      const val = snapshot?.[key] ?? sessionProjections?.getState?.(sessionId, key)
        ?? sessionProjections?.read?.(sessionId, key);
      if (isNonEmptyProjValue(val)) rows[key] = { val };
    } catch {
      // 旧接口逐 key 读取，单项失效不影响其余数据。
    }
  }
  if (!rows.titleInput && typeof entry.firstPrompt === 'string') {
    rows.titleInput = { val: { first: { text: entry.firstPrompt } } };
  }
  if (entry.lastActivityAt > (rows.sessionListMetadata?.val?.lastPromptAt ?? 0)) {
    rows.sessionListMetadata = { val: { lastPromptAt: entry.lastActivityAt } };
  }
  identity.createdAt ??= snapshot?.identity?.createdAt;
  identity.cwd ??= snapshot?.identity?.cwd;
  return { identity, rows };
}

function shouldOverlayLiveSummary(diskSummary, liveSummary) {
  if (!diskSummary || differsFromLifecycle(diskSummary, liveSummary.lifecycle)) return true;
  // 同一轮 usage 的替换可令 token 减少乃至归零。只有两边都没有序号时才沿用旧启发式。
  if (isCursor(liveSummary.asOfSeq) || isCursor(diskSummary.asOfSeq)) {
    if (liveSummary.asOfSeq !== diskSummary.asOfSeq) {
      return (liveSummary.asOfSeq ?? -2) > (diskSummary.asOfSeq ?? -2);
    }
    return liveSummary.source === 'tiangongUsage' || diskSummary.source !== 'tiangongUsage';
  }
  const liveTok = sumTotalTokens(liveSummary.totals);
  const diskTok = sumTotalTokens(diskSummary.totals);
  if (liveTok !== diskTok) return liveTok > diskTok;
  if (liveSummary.source === 'tiangongUsage' && diskSummary.source !== 'tiangongUsage') return true;
  return liveSummary.lastActivityAt > diskSummary.lastActivityAt;
}

function normalizeCostSummary(costResult) {
  return {
    enabled: Boolean(costResult?.enabled),
    currency: String(costResult?.currency || 'CNY'),
    estimated: Boolean(costResult?.estimated),
    partial: Boolean(costResult?.partial),
    totalCost: costResult?.totalCost ?? null,
    pricedTokens: toNonNegativeInt(costResult?.pricedTokens, 0),
    unpricedTokens: toNonNegativeInt(costResult?.unpricedTokens, 0),
    unpricedModels: Array.isArray(costResult?.unpricedModels) ? costResult.unpricedModels : [],
  };
}

function getUsageSettings(store) {
  try {
    const raw = (store?.getSettingsSnapshot?.() ?? store?.getSettings?.())?.usage;
    if (isPlainRecord(raw)) {
      return {
        costEnabled: Boolean(raw.costEnabled),
        currency: typeof raw.currency === 'string' && raw.currency.trim()
          ? raw.currency.trim().toUpperCase()
          : 'CNY',
        priceTable: isPlainRecord(raw.priceTable) ? raw.priceTable : {},
      };
    }
  } catch {
    // 回退关闭成本估算的安全默认态
  }
  return {
    costEnabled: false,
    currency: 'CNY',
    priceTable: {},
  };
}

/**
 * 创建跨会话用量增量聚合引擎实例。
 */
export function createUsageAggregator({
  store,
  dshHome,
  ctx,
  logger,
  projcacheDir,
  liveSessionsProvider,
  persistSummaries = false,
} = {}) {
  const sessionsDir = resolveProjcacheDir({ dshHome, projcacheDir });
  // Scope keys are opaque and local to this host. Display paths can be truncated
  // or redacted, so never group sessions by their visible labels.
  const directorySalt = randomUUID();
  const directoryIds = new WeakMap();
  const diskCache = new Map();
  const pendingDirtyIds = new Set();
  const pendingDeleteIds = new Set();

  let hydrated = false;
  let hydratePromise = null;
  let activeSyncPromise = null;
  let activeForceSyncPromise = null;
  let persistTimer = null;
  let activeFlushPromise = null;
  let disposed = false;
  let nativeCache;

  const nativeServices = () => {
    if (disposed) return null;
    const query = getService(ctx, 'sessionQuery');
    const cache = getService(ctx, 'sessionProjectionCache');
    if (typeof query?.listSessions !== 'function' || typeof cache?.checkpointRowsForHeader !== 'function') {
      // 重新进入文件兼容模式时，不复用上个服务周期的文件指纹。
      if (nativeCache) {
        diskCache.clear();
        pendingDirtyIds.clear();
        pendingDeleteIds.clear();
        nativeCache.dispose();
      }
      nativeCache = null;
      return null;
    }
    nativeCache ??= createNativeUsageCache({
      ctx,
      runWithConcurrency,
      validHeader: (header) => isValidUsageSessionId(header?.id)
        && header.version === SESSION_FORMAT_VERSION && validCheckpointIdentity(header),
      decode: (header, rows) => extractSessionRecord(header.id, {
        version: 7, record: { identity: { ...header, formatVersion: header.version }, rows },
      }),
    });
    return { query, cache };
  };

  const ensureHydrated = async () => {
    if (hydrated || disposed) return;
    if (hydratePromise) {
      await hydratePromise;
      return;
    }
    hydratePromise = (async () => {
      try {
        if (store && typeof store.ready === 'function') {
          await store.ready().catch(() => null);
        }
        if (disposed || nativeCache || persistSummaries !== true || typeof store?.listUsageSummaries !== 'function') return;
        const storedMap = store.listUsageSummaries();
        if (storedMap instanceof Map) {
          for (const [sid, rec] of storedMap.entries()) {
            if (!diskCache.has(sid)) {
              const clean = sanitizePersistedSummary(sid, rec);
              if (clean) {
                diskCache.set(sid, clean);
              }
            }
          }
        }
      } catch (err) {
        logger?.warn?.(`[tiangong-usage] Failed to hydrate L2 summary cache: ${err?.message ?? err}`);
      } finally {
        hydrated = true;
      }
    })();
    await hydratePromise;
  };

  const flushPersistence = async () => {
    if (disposed || !store || persistSummaries !== true) return;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    while (activeFlushPromise) {
      await activeFlushPromise;
      if (disposed || (pendingDeleteIds.size === 0 && pendingDirtyIds.size === 0)) return;
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
    }
    // 先将 promise 绑定到活动槽，再运行可能同步完成的空队列或裸 store。
    activeFlushPromise = Promise.resolve().then(async () => {
      try {
        if (typeof store.ready === 'function') {
          await store.ready().catch(() => null);
        }
        let processed = 0;

        while (!disposed && (pendingDeleteIds.size > 0 || pendingDirtyIds.size > 0)) {
          while (!disposed && pendingDeleteIds.size > 0) {
            const nextId = pendingDeleteIds.values().next().value;
            pendingDeleteIds.delete(nextId);
            if (typeof store.deleteUsageSummary === 'function') {
              await Promise.resolve().then(() => store.deleteUsageSummary(nextId)).catch(() => false);
            }
            processed += 1;
            if (processed % PERSIST_CHUNK_SIZE === 0 && !disposed) {
              await new Promise((r) => setTimeout(r, 0));
            }
          }

          while (!disposed && pendingDirtyIds.size > 0) {
            if (pendingDeleteIds.size > 0) break;
            const nextId = pendingDirtyIds.values().next().value;
            pendingDirtyIds.delete(nextId);
            const summary = diskCache.get(nextId);
            if (!summary) continue;
            if (typeof store.putUsageSummary === 'function') {
              await Promise.resolve().then(() => store.putUsageSummary(nextId, summary)).catch(() => null);
            }
            processed += 1;
            if (processed % PERSIST_CHUNK_SIZE === 0 && !disposed) {
              await new Promise((r) => setTimeout(r, 0));
            }
          }
        }
      } finally {
        activeFlushPromise = null;
      }
    });
    await activeFlushPromise;
  };

  const schedulePersistence = () => {
    if (disposed || !store || persistSummaries !== true || persistTimer) return;
    if (pendingDirtyIds.size === 0 && pendingDeleteIds.size === 0) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void flushPersistence();
    }, PERSIST_DEBOUNCE_MS);
    persistTimer.unref?.();
  };

  const forgetCached = (sessionId) => {
    if (disposed || !diskCache.delete(sessionId) || persistSummaries !== true) return;
    pendingDirtyIds.delete(sessionId);
    pendingDeleteIds.add(sessionId);
  };

  const runSync = async ({ forceRefresh = false } = {}) => {
    // 配置就绪后才读取成本参数。不要跨越等待点保留服务引用。
    if (!hydrated) {
      nativeServices();
      await ensureHydrated();
    }
    const services = nativeServices();
    if (disposed) {
      return { cacheHits: 0, cacheMisses: 0 };
    }

    if (services && nativeCache) return nativeCache.sync(services, forceRefresh);
    let entries = [];
    try {
      entries = await readdir(sessionsDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        for (const existingId of diskCache.keys()) forgetCached(existingId);
        schedulePersistence();
        return { cacheHits: 0, cacheMisses: 0 };
      }
      throw err;
    }

    const candidates = [];
    const seenIds = new Set();
    for (const entry of entries) {
      const name = entry.name;
      if (!entry.isFile() || typeof name !== 'string' || !name.endsWith('.json')) continue;
      const sessionId = name.slice(0, -5);
      if (!isValidUsageSessionId(sessionId)) continue;
      seenIds.add(sessionId);
      candidates.push({
        sessionId,
        filePath: join(sessionsDir, name),
      });
    }

    for (const existingId of diskCache.keys()) {
      if (!seenIds.has(existingId)) forgetCached(existingId);
    }

    let cacheHits = 0;
    let cacheMisses = 0;

    await runWithConcurrency(candidates, STAT_READ_CONCURRENCY, async ({ sessionId, filePath }) => {
      if (disposed) return;
      let st;
      try {
        st = await stat(filePath);
      } catch {
        return forgetCached(sessionId);
      }
      if (!st.isFile()) return forgetCached(sessionId);

      const cached = diskCache.get(sessionId);
      if (
        !forceRefresh
        && cached
        && cached.schemaVersion === USAGE_SUMMARY_SCHEMA_VERSION
        && cached.mtimeMs === st.mtimeMs
        && cached.size === st.size
      ) {
        cacheHits += 1;
        return;
      }

      cacheMisses += 1;
      let extracted;
      try {
        const parsed = JSON.parse(await readFile(filePath, 'utf8'));
        extracted = extractSessionRecord(sessionId, parsed, { mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        return forgetCached(sessionId);
      }
      if (!extracted) return forgetCached(sessionId);
      if (disposed) return;
      diskCache.set(sessionId, extracted.summary);
      if (persistSummaries === true) {
        pendingDeleteIds.delete(sessionId);
        pendingDirtyIds.add(sessionId);
      }
    });

    schedulePersistence();
    return { cacheHits, cacheMisses };
  };

  const syncIncremental = async ({ forceRefresh = false } = {}) => {
    if (forceRefresh) {
      if (activeForceSyncPromise) return activeForceSyncPromise;
      const waitPrev = activeSyncPromise ? activeSyncPromise.catch(() => null) : Promise.resolve();
      activeForceSyncPromise = waitPrev.then(() => runSync({ forceRefresh: true })).finally(() => {
        activeForceSyncPromise = null;
      });
      return activeForceSyncPromise;
    }

    if (activeForceSyncPromise) return activeForceSyncPromise;
    if (activeSyncPromise) return activeSyncPromise;
    activeSyncPromise = runSync({ forceRefresh: false }).finally(() => {
      activeSyncPromise = null;
    });
    return activeSyncPromise;
  };

  const collectLiveOverlay = async (onlyId) => {
    const liveDetails = new Map();
    const sessionProjections = getService(ctx, 'sessionProjections');
    const sessionsSvc = getService(ctx, 'sessions');
    const seen = new Set();

    const ingest = (entry, service = sessionProjections) => {
      if (disposed || !isPlainRecord(entry) || seen.has(entry)) return;
      const sessionId = liveSessionId(entry);
      if (!isValidUsageSessionId(sessionId) || (onlyId && sessionId !== onlyId)) return;
      seen.add(entry);
      let built;
      try {
        built = buildRowsFromLiveEntry(entry, service);
      } catch {
        // 单个 Session 被释放或某个投影读取失败，不能中断其他会话，也不能泄露宿主错误。
        built = { identity: entry.header, rows: {} };
      }
      const extracted = extractSessionRecord(sessionId, built);
      if (!extracted) return;
      const { rows, summary } = extracted;
      const pressureOnly = !rows.tiangongUsage && !rows.tokenUsage;
      const previous = liveDetails.get(sessionId);
      const compatible = previous && !differsFromLifecycle(previous.extracted.summary, summary.lifecycle);
      if (compatible && !previous.pressureOnly && (pressureOnly
          || !shouldOverlayLiveSummary(previous.extracted.summary, summary))) {
        if (pressureOnly) {
          for (const key of ['contextPressure', 'contextBreakdown']) {
            if (rows[key]) previous.rows[key] = rows[key];
          }
        }
        return;
      }
      if (compatible) {
        extracted.summary = mergeSummaryMetadata(summary, previous.extracted.summary);
        for (const key of ['contextPressure', 'contextBreakdown', 'modelSelection']) {
          if (!rows[key] && previous.rows[key]) rows[key] = previous.rows[key];
        }
      }
      liveDetails.set(sessionId, { extracted, rows, pressureOnly });
    };

    if (liveSessionsProvider) {
      try {
        const rawProvided = typeof liveSessionsProvider === 'function'
          ? await liveSessionsProvider()
          : (typeof liveSessionsProvider.list === 'function'
            ? await liveSessionsProvider.list()
            : (typeof liveSessionsProvider.getAll === 'function' ? await liveSessionsProvider.getAll() : null));
        for (const item of toSyncEntries(rawProvided)) ingest(item, null);
      } catch {
        logger?.warn?.('[tiangong-usage] liveSessionsProvider unavailable');
      }
    }

    if (sessionsSvc && !disposed) {
      // sessions.list() 与 sessions.get(id) 均返回真正的 Session，引擎按对象身份查找状态。
      if (onlyId && typeof sessionsSvc.get === 'function') {
        try {
          const session = sessionsSvc.get(onlyId);
          if (session) {
            ingest(session);
            return liveDetails;
          }
        } catch {
          // 兼容只有枚举能力的宿主。
        }
      }
      for (const method of ['list', 'active', 'getAll']) {
        if (typeof sessionsSvc[method] !== 'function') continue;
        try {
          for (const item of toSyncEntries(await sessionsSvc[method]())) ingest(item);
          break;
        } catch {
          // 旧接口不可用时仍可读冷缓存。
        }
      }
      for (const single of [sessionsSvc.current, sessionsSvc.activeSession]) ingest(single);
    }
    return liveDetails;
  };

  const mergeLiveSummaries = (liveDetails, baseSummaries) => {
    if (!liveDetails.size) return [...baseSummaries.values()];
    const merged = new Map(baseSummaries);
    for (const [sid, { extracted, pressureOnly }] of liveDetails) {
      const base = baseSummaries.get(sid);
      const live = extracted.summary;
      if (!base || differsFromLifecycle(base, live.lifecycle)) {
        merged.set(sid, live);
      } else if (!pressureOnly && shouldOverlayLiveSummary(base, live)) {
        merged.set(sid, mergeSummaryMetadata(live, base));
      }
    }
    return [...merged.values()];
  };

  const getMergedSummaries = async ({ forceRefresh = false } = {}) => {
    const syncStats = await syncIncremental({ forceRefresh });
    const summaries = mergeLiveSummaries(await collectLiveOverlay(), syncStats.summaries ?? diskCache);
    return { summaries, syncStats };
  };

  const computeTodayFromSummaries = (summaries, nowMs) => {
    const usageSettings = getUsageSettings(store);
    const todayKey = formatLocalDayKey(nowMs);
    let totals = createZeroBuckets();
    let reasoningTokens = 0;
    let unknownReasoningSteps = 0;
    let estimatedSessions = 0;
    let missingSessions = 0;
    let sessionCount = 0;
    let turnCount = 0;
    let stepCount = 0;
    const todayByModelMap = new Map();

    for (const sess of summaries) {
      if (sess.usageAttribution === 'missing' && !Object.keys(sess.byDay).length) {
        missingSessions += 1;
        continue;
      }
      const dayEntry = isPlainRecord(sess.byDay) && Object.hasOwn(sess.byDay, todayKey)
        ? sess.byDay[todayKey]
        : undefined;
      if (!dayEntry) continue;
      const dayBuckets = normalizeTokenBuckets(dayEntry);
      const dayTokens = sumTotalTokens(dayBuckets);
      if (dayTokens <= 0 && dayEntry.turns <= 0 && dayEntry.steps <= 0) continue;

      const dayReasoning = normalizeReasoningTokens(dayEntry.reasoningTokens, dayBuckets.outputTokens);
      totals = addBuckets(totals, dayBuckets);
      reasoningTokens += dayReasoning;
      unknownReasoningSteps += dayEntry.unknownReasoningSteps;
      sessionCount += 1;
      turnCount += toNonNegativeInt(dayEntry.turns, 0);
      stepCount += toNonNegativeInt(dayEntry.steps, 0);

      const { byModel: perModel, usageAttribution } = rangeBreakdown(sess, [dayEntry], dayEntry);
      if (usageAttribution === 'estimated') estimatedSessions += 1;
      if (usageAttribution === 'missing') missingSessions += 1;
      for (const [mKey, mVal] of Object.entries(perModel)) {
        if (FORBIDDEN_KEYS.has(mKey)) continue;
        const prev = todayByModelMap.get(mKey) ?? createZeroBuckets();
        todayByModelMap.set(mKey, addBuckets(prev, mVal));
      }
    }

    const todayByModel = Object.fromEntries(todayByModelMap);
    const costEval = estimateByModelCost(todayByModel, usageSettings);
    const emptyBase = buildEmptyTodayResponse({
      dayKey: todayKey,
      costEnabled: usageSettings.costEnabled,
      currency: usageSettings.currency,
    });

    return {
      ...emptyBase,
      dayKey: todayKey,
      totals,
      totalTokens: sumTotalTokens(totals),
      reasoningTokens: Math.min(reasoningTokens, totals.outputTokens),
      unknownReasoningSteps,
      meta: { estimatedSessions, missingSessions },
      sessionCount,
      turnCount,
      stepCount,
      cacheHitRate: computeCacheHitRate(totals),
      cost: {
        enabled: Boolean(costEval.enabled),
        currency: costEval.currency,
        estimated: Boolean(costEval.estimated),
        partial: Boolean(costEval.partial),
        totalCost: costEval.totalCost,
        unpricedModels: costEval.unpricedModels,
      },
      generatedAt: nowMs,
    };
  };

  const getOverview = async (rawQuery = {}, { nowMs, includeToday = false } = {}) => {
    const t0 = performance.now();
    const now = resolveValidNowMs(nowMs);
    const q = normalizeUsageOverviewQuery(rawQuery);

    const { summaries: allSummaries, syncStats } = await getMergedSummaries({ forceRefresh: q.forceRefresh });
    const directoryMap = new Map();
    const summaries = [];
    for (const sess of allSummaries) {
      const key = sess.lifecycle?.cwdFingerprint || '';
      let directory = directoryMap.get(key);
      if (!directory) {
        let id = key ? directoryIds.get(sess.lifecycle) : 'unassigned';
        if (!id) {
          id = createHash('sha256').update(directorySalt).update(key).digest('hex');
          directoryIds.set(sess.lifecycle, id);
        }
        const label = key ? sess.lifecycle.directoryLabel : '';
        directory = { id, label, count: 0 };
        directoryMap.set(key, directory);
      }
      directory.count++;
      if (!q.directoryId || directory.id === q.directoryId) summaries.push(sess);
    }
    const usageSettings = getUsageSettings(store);

    const daysCount = rangeToDays(q.range);
    const windowDaySet = daysCount !== null ? new Set(buildRecentDayKeys(daysCount, now)) : null;

    let summaryTotals = createZeroBuckets();
    let summaryReasoningTokens = 0;
    let summaryTurns = 0;
    let summarySteps = 0;
    let summaryLlmMs = 0;
    let summaryToolMs = 0;
    let activeSessionCount = 0;
    let fallbackSessions = 0;
    let estimatedSessions = 0;
    let missingSessions = 0;
    let summaryUnknownReasoningSteps = 0;
    let estimatedTurnSessions = 0;
    let estimatedTimingSessions = 0;

    const aggregatedByModel = new Map();
    const aggregatedByReasoning = new Map();
    const sessionsInRange = [];
    const matchingPairs = new Set();

    for (const sess of summaries) {
      if (sess.usageAttribution === 'missing' && !Object.keys(sess.byDay).length) {
        missingSessions += 1;
        continue;
      }
      let rangeBuckets;
      let rangeReasoningTokens;
      let rangeUnknownReasoningSteps = 0;
      const selectedDays = windowDaySet ? [] : null;
      let rangeSteps;
      let rangeLlmMs;
      let rangeToolMs;
      let rangeTurns;
      let turnCountEstimated = false;

      if (!windowDaySet) {
        rangeBuckets = sess.totals;
        rangeReasoningTokens = normalizeReasoningTokens(sess.reasoningTokens, sess.totals.outputTokens);
        rangeUnknownReasoningSteps = sess.unknownReasoningSteps;
        rangeSteps = sess.stepCount;
        rangeLlmMs = sess.llmMs;
        rangeToolMs = sess.toolMs;
        rangeTurns = sess.turnCount;
      } else {
        let accBuckets = createZeroBuckets();
        let accReasoning = 0;
        let accSteps = 0;
        let accLlmMs = 0;
        let accToolMs = 0;
        let accDayTurns = 0;
        let hasAllTurnIds = true;
        const turnIds = new Set();
        const allDays = Object.entries(sess.byDay || {});

        for (const [dk, d] of allDays) {
          if (!windowDaySet.has(dk)) continue;
          selectedDays.push(d);
          rangeUnknownReasoningSteps += d.unknownReasoningSteps;
          accBuckets = addBuckets(accBuckets, d);
          accReasoning += normalizeReasoningTokens(d.reasoningTokens, d.outputTokens);
          accSteps += toNonNegativeInt(d.steps, 0);
          accLlmMs += toNonNegativeNumber(d.llmMs, 0);
          accToolMs += toNonNegativeNumber(d.toolMs, 0);
          accDayTurns += toNonNegativeInt(d.turns, 0);
          const ids = sess.turnIdsByDay?.[dk];
          if (Array.isArray(ids) && ids.length === d.turns) {
            for (const id of ids) turnIds.add(id);
          } else if (d.turns > 0) {
            hasAllTurnIds = false;
          }
        }

        if (selectedDays.length === 0) continue;
        rangeBuckets = accBuckets;
        rangeReasoningTokens = Math.min(accReasoning, accBuckets.outputTokens);
        rangeSteps = accSteps;
        rangeLlmMs = accLlmMs;
        rangeToolMs = accToolMs;
        if (selectedDays.length === allDays.length) {
          rangeTurns = sess.turnCount;
        } else if (hasAllTurnIds) {
          rangeTurns = turnIds.size;
        } else {
          rangeTurns = sess.turnCount > 0 ? Math.min(sess.turnCount, accDayTurns) : accDayTurns;
          turnCountEstimated = selectedDays.length > 1;
        }
      }

      const rangeTokens = sumTotalTokens(rangeBuckets);
      if (rangeTokens <= 0 && rangeTurns <= 0 && rangeSteps <= 0) {
        continue;
      }

      if (rangeTokens > 0) activeSessionCount += 1;
      if (turnCountEstimated) estimatedTurnSessions += 1;
      if (sess.timingEstimated) estimatedTimingSessions += 1;
      if (sess.source === 'builtin-fallback') fallbackSessions += 1;

      summaryTotals = addBuckets(summaryTotals, rangeBuckets);
      summaryReasoningTokens += rangeReasoningTokens;
      summaryUnknownReasoningSteps += rangeUnknownReasoningSteps;
      summaryTurns += rangeTurns;
      summarySteps += rangeSteps;
      summaryLlmMs += rangeLlmMs;
      summaryToolMs += rangeToolMs;

      const { byModel: rangeByModel, byReasoning: rangeByReasoning, usageAttribution } =
        rangeBreakdown(sess, selectedDays, {
          ...rangeBuckets, steps: rangeSteps, llmMs: rangeLlmMs, toolMs: rangeToolMs,
          reasoningTokens: rangeReasoningTokens, unknownReasoningSteps: rangeUnknownReasoningSteps,
        });
      if (usageAttribution === 'estimated') estimatedSessions += 1;
      if (usageAttribution === 'missing') missingSessions += 1;

      for (const [mKey, mEntry] of Object.entries(rangeByModel)) {
        const mReasoning = normalizeReasoningTokens(mEntry.reasoningTokens, mEntry.outputTokens);
        const prev = aggregatedByModel.get(mKey);
        if (prev) {
          prev.totals = addBuckets(prev.totals, mEntry);
          prev.reasoningTokens = Math.min(prev.reasoningTokens + mReasoning, prev.totals.outputTokens);
          prev.unknownReasoningSteps += mEntry.unknownReasoningSteps ?? 0;
          prev.steps += toNonNegativeInt(mEntry.steps, 0);
          prev.llmMs += toNonNegativeNumber(mEntry.llmMs, 0);
          prev.toolMs += toNonNegativeNumber(mEntry.toolMs, 0);
          if (!prev.provider && mEntry.provider) prev.provider = mEntry.provider;
          prev.reasoningEfforts = mergeReasoningSubMaps(prev.reasoningEfforts, mEntry.reasoningEfforts);
        } else {
          aggregatedByModel.set(mKey, {
            model: mKey,
            provider: mEntry.provider || '',
            totals: normalizeTokenBuckets(mEntry),
            reasoningTokens: mReasoning,
            unknownReasoningSteps: mEntry.unknownReasoningSteps ?? 0,
            steps: toNonNegativeInt(mEntry.steps, 0),
            llmMs: toNonNegativeNumber(mEntry.llmMs, 0),
            toolMs: toNonNegativeNumber(mEntry.toolMs, 0),
            reasoningEfforts: mEntry.reasoningEfforts || {},
          });
        }
      }

      const modelNames = Object.entries(rangeByModel)
        .sort((a, b) => (sumTotalTokens(b[1]) - sumTotalTokens(a[1])) || a[0].localeCompare(b[0]))
        .map(([k]) => k);

      for (const [eKey, rEntry] of Object.entries(rangeByReasoning)) {
        const matchingModels = modelNames.filter((key) => Object.hasOwn(rangeByModel[key].reasoningEfforts, eKey));
        const rTok = normalizeReasoningTokens(rEntry.reasoningTokens, rEntry.outputTokens);
        const prev = aggregatedByReasoning.get(eKey);
        if (prev) {
          prev.totals = addBuckets(prev.totals, rEntry);
          prev.reasoningTokens = Math.min(prev.reasoningTokens + rTok, prev.totals.outputTokens);
          prev.unknownReasoningSteps += rEntry.unknownReasoningSteps ?? 0;
          prev.steps += toNonNegativeInt(rEntry.steps, 0);
          prev.llmMs += toNonNegativeNumber(rEntry.llmMs, 0);
          prev.toolMs += toNonNegativeNumber(rEntry.toolMs, 0);
          for (const mName of matchingModels) prev.models.add(mName);
        } else {
          aggregatedByReasoning.set(eKey, {
            effort: eKey,
            totals: normalizeTokenBuckets(rEntry),
            reasoningTokens: rTok,
            unknownReasoningSteps: rEntry.unknownReasoningSteps ?? 0,
            steps: toNonNegativeInt(rEntry.steps, 0),
            llmMs: toNonNegativeNumber(rEntry.llmMs, 0),
            toolMs: toNonNegativeNumber(rEntry.toolMs, 0),
            models: new Set(matchingModels),
          });
        }
      }

      const effortKeys = sortEffortKeysByTokens(rangeByReasoning);
      if (q.model && q.reasoningEffort && Object.hasOwn(rangeByModel, q.model)
          && Object.hasOwn(rangeByModel[q.model].reasoningEfforts, q.reasoningEffort)) {
        matchingPairs.add(sess.sessionId);
      }
      const primaryEffort = pickPrimaryReasoningEffort(effortKeys,
        usageAttribution === 'estimated' ? sess.primaryReasoningEffort : '');
      const sessCost = estimateByModelCost(rangeByModel, usageSettings);

      sessionsInRange.push({
        sessionId: sess.sessionId,
        title: sess.title,
        firstPrompt: sess.firstPrompt,
        createdAt: sess.createdAt,
        lastActivityAt: sess.lastActivityAt,
        cwd: sess.cwd,
        source: sess.source,
        usageAttribution,
        asOfSeq: sess.asOfSeq,
        unknownReasoningSteps: rangeUnknownReasoningSteps,
        primaryModel: modelNames[0] || 'unknown',
        models: modelNames,
        primaryReasoningEffort: primaryEffort,
        reasoningEfforts: effortKeys,
        modelSelection: sess.modelSelection ?? null,
        totals: rangeBuckets,
        totalTokens: rangeTokens,
        reasoningTokens: rangeReasoningTokens,
        cacheHitRate: computeCacheHitRate(rangeBuckets),
        turnCount: rangeTurns,
        turnCountEstimated,
        timingEstimated: Boolean(sess.timingEstimated),
        stepCount: rangeSteps,
        llmMs: rangeLlmMs,
        toolMs: rangeToolMs,
        cost: usageSettings.costEnabled ? sessCost.totalCost : null,
        costPartial: usageSettings.costEnabled ? Boolean(sessCost.partial) : false,
      });
    }

    const summaryTotalTokens = sumTotalTokens(summaryTotals);
    const summaryPromptTokens = sumPromptTokens(summaryTotals);
    const clampedSummaryReasoning = Math.min(summaryReasoningTokens, summaryTotals.outputTokens);
    const summaryByModelBuckets = {};
    for (const [mKey, entry] of aggregatedByModel.entries()) {
      summaryByModelBuckets[mKey] = entry.totals;
    }
    const overallCost = estimateByModelCost(summaryByModelBuckets, usageSettings);

    const models = [...aggregatedByModel.values()]
      .map((entry) => {
        const totalTokens = sumTotalTokens(entry.totals);
        const costInfo = overallCost.byModelCost?.[entry.model];
        const effortBreakdown = Object.entries(entry.reasoningEfforts || {})
          .map(([effort, effData]) => {
            const effTokens = sumTotalTokens(effData);
            return {
              effort,
              totalTokens: effTokens,
              reasoningTokens: normalizeReasoningTokens(effData.reasoningTokens, effData.outputTokens),
              unknownReasoningSteps: effData.unknownReasoningSteps ?? 0,
              share: totalTokens > 0 ? effTokens / totalTokens : 0,
              steps: toNonNegativeInt(effData.steps, 0),
            };
          })
          .sort((a, b) => {
            const diff = b.totalTokens - a.totalTokens;
            if (diff !== 0) return diff;
            if (a.effort === UNSPECIFIED_REASONING_EFFORT && b.effort !== UNSPECIFIED_REASONING_EFFORT) return 1;
            if (b.effort === UNSPECIFIED_REASONING_EFFORT && a.effort !== UNSPECIFIED_REASONING_EFFORT) return -1;
            return a.effort.localeCompare(b.effort);
          });
        return {
          model: entry.model,
          provider: entry.provider,
          totals: entry.totals,
          totalTokens,
          reasoningTokens: entry.reasoningTokens,
          unknownReasoningSteps: entry.unknownReasoningSteps,
          reasoningEfforts: effortBreakdown,
          share: summaryTotalTokens > 0 ? totalTokens / summaryTotalTokens : 0,
          cacheHitRate: computeCacheHitRate(entry.totals),
          steps: entry.steps,
          llmMs: entry.llmMs,
          toolMs: entry.toolMs,
          cost: usageSettings.costEnabled ? (costInfo?.cost ?? null) : null,
          priced: usageSettings.costEnabled ? Boolean(costInfo?.priced) : false,
        };
      })
      .sort((a, b) => (b.totalTokens - a.totalTokens) || a.model.localeCompare(b.model));

    const reasoningEfforts = [...aggregatedByReasoning.values()]
      .map((entry) => {
        const totalTokens = sumTotalTokens(entry.totals);
        return {
          effort: entry.effort,
          totals: entry.totals,
          totalTokens,
          reasoningTokens: entry.reasoningTokens,
          unknownReasoningSteps: entry.unknownReasoningSteps,
          reasoningShare: computeReasoningShare(entry.reasoningTokens, entry.totals.outputTokens),
          share: summaryTotalTokens > 0 ? totalTokens / summaryTotalTokens : 0,
          cacheHitRate: computeCacheHitRate(entry.totals),
          steps: entry.steps,
          llmMs: entry.llmMs,
          toolMs: entry.toolMs,
          models: [...entry.models].sort(),
        };
      })
      .sort((a, b) => {
        const diff = b.totalTokens - a.totalTokens;
        if (diff !== 0) return diff;
        if (a.effort === UNSPECIFIED_REASONING_EFFORT && b.effort !== UNSPECIFIED_REASONING_EFFORT) return 1;
        if (b.effort === UNSPECIFIED_REASONING_EFFORT && a.effort !== UNSPECIFIED_REASONING_EFFORT) return -1;
        return a.effort.localeCompare(b.effort);
      });

    const qLower = q.query.toLowerCase();
    const filteredSessions = sessionsInRange.filter((item) => {
      if (q.model && q.reasoningEffort && !matchingPairs.has(item.sessionId)) return false;
      if (q.model && !item.models.includes(q.model)) {
        return false;
      }
      if (q.reasoningEffort) {
        const efforts = Array.isArray(item.reasoningEfforts) ? item.reasoningEfforts : [];
        if (q.reasoningEffort === UNSPECIFIED_REASONING_EFFORT) {
          if (efforts.length > 0 && !efforts.includes(UNSPECIFIED_REASONING_EFFORT)) {
            return false;
          }
        } else if (!efforts.includes(q.reasoningEffort)) {
          return false;
        }
      }
      if (qLower) {
        const matched = (
          item.title.toLowerCase().includes(qLower)
          || item.firstPrompt.toLowerCase().includes(qLower)
          || item.sessionId.toLowerCase().includes(qLower)
          || item.models.some((m) => m.toLowerCase().includes(qLower))
          || (item.reasoningEfforts || []).some((e) => e.toLowerCase().includes(qLower))
        );
        if (!matched) return false;
      }
      return true;
    });

    filteredSessions.sort((a, b) => {
      if (q.sortBy === 'cost') {
        const aCost = a.cost ?? -1;
        const bCost = b.cost ?? -1;
        return (bCost - aCost) || (b.totalTokens - a.totalTokens) || (b.lastActivityAt - a.lastActivityAt) || a.sessionId.localeCompare(b.sessionId);
      }
      if (q.sortBy === 'recent') {
        return (b.lastActivityAt - a.lastActivityAt) || (b.totalTokens - a.totalTokens) || a.sessionId.localeCompare(b.sessionId);
      }
      if (q.sortBy === 'turns') {
        return (b.turnCount - a.turnCount) || (b.totalTokens - a.totalTokens) || (b.lastActivityAt - a.lastActivityAt) || a.sessionId.localeCompare(b.sessionId);
      }
      return (b.totalTokens - a.totalTokens) || (b.lastActivityAt - a.lastActivityAt) || a.sessionId.localeCompare(b.sessionId);
    });

    const pagedItems = filteredSessions.slice(q.offset, q.offset + q.limit);
    const heatmap = summarizeHeatmap(summaries, now);
    const dailySeries = summarizeDailySeries(summaries, q.range, now);
    const elapsedMs = Math.max(0, Math.round((performance.now() - t0) * 100) / 100);

    return {
      ...buildEmptyOverviewResponse({
        range: q.range,
        sortBy: q.sortBy,
        query: redactTextForOutput(q.query),
        model: redactTextForOutput(q.model),
        reasoningEffort: cleanReasoningEffort(q.reasoningEffort),
        costEnabled: usageSettings.costEnabled,
        currency: usageSettings.currency,
        nowMs: now,
      }),
      summary: {
        totals: summaryTotals,
        totalTokens: summaryTotalTokens,
        promptTokens: summaryPromptTokens,
        reasoningTokens: clampedSummaryReasoning,
        unknownReasoningSteps: summaryUnknownReasoningSteps,
        reasoningShare: computeReasoningShare(clampedSummaryReasoning, summaryTotals.outputTokens),
        sessionCount: sessionsInRange.length,
        activeSessionCount,
        totalIndexedSessions: summaries.length,
        turnCount: summaryTurns,
        turnCountEstimated: estimatedTurnSessions > 0,
        timingEstimated: estimatedTimingSessions > 0,
        stepCount: summarySteps,
        llmMs: summaryLlmMs,
        toolMs: summaryToolMs,
        cacheHitRate: computeCacheHitRate(summaryTotals),
        cost: normalizeCostSummary(overallCost),
      },
      dailySeries,
      heatmap,
      directoryId: q.directoryId || '',
      directories: [...directoryMap.values()].sort((a,b) => b.count - a.count || a.id.localeCompare(b.id)),
      models,
      reasoningEfforts,
      ...(includeToday ? { today: computeTodayFromSummaries(summaries, now) } : {}),
      sessions: {
        items: pagedItems,
        totalMatched: filteredSessions.length,
        totalInRange: sessionsInRange.length,
        offset: q.offset,
        limit: q.limit,
      },
      meta: {
        generatedAt: now,
        elapsedMs,
        cacheHits: syncStats.cacheHits,
        cacheMisses: syncStats.cacheMisses,
        cacheErrors: syncStats.cacheErrors ?? 0,
        cacheSource: syncStats.summaries ? 'sessionProjectionCache' : 'files',
        fallbackSessions,
        estimatedSessions,
        missingSessions,
        estimatedTurnSessions,
        estimatedTimingSessions,
      },
    };
  };

  const getToday = async ({ nowMs } = {}) => {
    const now = resolveValidNowMs(nowMs);
    const { summaries } = await getMergedSummaries({ forceRefresh: false });
    return computeTodayFromSummaries(summaries, now);
  };

  const getSessionDetail = async (rawQuery = {}, { nowMs } = {}) => {
    const now = resolveValidNowMs(nowMs);
    const { sessionId } = normalizeSessionDetailQuery(rawQuery);
    if (store && typeof store.ready === 'function') {
      await store.ready().catch(() => null);
    }
    const usageSettings = getUsageSettings(store);

    let diskHit = null;
    const services = nativeServices();
    const targetPath = resolve(sessionsDir, `${sessionId}.json`);
    if (services) {
      try {
        diskHit = await nativeCache.detail(services, sessionId);
      } catch {
        // 宿主检查点暂时不可用时，仍可读取当前 Session 的实时投影。
      }
    } else if (!disposed && dirname(targetPath) === resolve(sessionsDir)) {
      try {
        const [st, rawText] = await Promise.all([stat(targetPath), readFile(targetPath, 'utf8')]);
        if (st.isFile() && rawText && rawText.trim()) {
          const parsed = JSON.parse(rawText);
          const extracted = extractSessionRecord(sessionId, parsed, {
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
          if (extracted) {
            diskHit = extracted;
            if (!disposed) {
              diskCache.set(sessionId, extracted.summary);
              if (persistSummaries === true) {
                pendingDeleteIds.delete(sessionId);
                pendingDirtyIds.add(sessionId);
              }
            }
          }
        }
      } catch {
        // 未命中磁盘或文件不可读，转查活跃会话叠加层
      }
    }

    if (!services && !diskHit) forgetCached(sessionId);
    schedulePersistence();
    const liveDetails = await collectLiveOverlay(sessionId);
    const liveHit = liveDetails.get(sessionId);
    if (differsFromLifecycle(diskHit?.summary, liveHit?.extracted?.summary.lifecycle)) diskHit = null;
    const useLive = Boolean(
      liveHit
      && !liveHit.pressureOnly
      && (!diskHit || shouldOverlayLiveSummary(diskHit.summary, liveHit.extracted.summary)),
    );
    let chosen = useLive
      ? { extracted: liveHit.extracted, rows: liveHit.rows }
      : (diskHit ? { extracted: diskHit, rows: diskHit.rows } : (liveHit ? { extracted: liveHit.extracted, rows: liveHit.rows } : null));
    if (chosen && useLive && diskHit) {
      const mergedRows = { ...(chosen.rows || {}) };
      if (!isPlainRecord(mergedRows.contextPressure?.val) && isPlainRecord(diskHit.rows?.contextPressure?.val)) {
        mergedRows.contextPressure = diskHit.rows.contextPressure;
      }
      if (!isPlainRecord(mergedRows.contextBreakdown?.val) && isPlainRecord(diskHit.rows?.contextBreakdown?.val)) {
        mergedRows.contextBreakdown = diskHit.rows.contextBreakdown;
      }
      if (!isPlainRecord(mergedRows.modelSelection?.val) && isPlainRecord(diskHit.rows?.modelSelection?.val)) {
        mergedRows.modelSelection = diskHit.rows.modelSelection;
      }
      chosen = {
        extracted: {
          ...chosen.extracted,
          summary: mergeSummaryMetadata(chosen.extracted.summary, diskHit.summary),
        },
        rows: mergedRows,
      };
    } else if (chosen && !useLive && liveHit) {
      const mergedRows = { ...(chosen.rows || {}) };
      if (isPlainRecord(liveHit.rows?.contextPressure?.val) && (liveHit.pressureOnly || !isPlainRecord(mergedRows.contextPressure?.val))) {
        mergedRows.contextPressure = liveHit.rows.contextPressure;
      }
      if (isPlainRecord(liveHit.rows?.contextBreakdown?.val) && (liveHit.pressureOnly || !isPlainRecord(mergedRows.contextBreakdown?.val))) {
        mergedRows.contextBreakdown = liveHit.rows.contextBreakdown;
      }
      chosen = { extracted: chosen.extracted, rows: mergedRows };
    }

    if (!chosen) {
      const err = new Error(`Usage session not found: ${sessionId}`);
      err.code = USAGE_ERROR_CODES.NOT_FOUND;
      err.details = { sessionId };
      throw err;
    }

    const { extracted, rows } = chosen;
    const s = extracted.summary;
    const rawTurns = isPlainRecord(extracted.tuRow?.turns) ? extracted.tuRow.turns : {};
    const sanitizedTurns = redactObjectForOutput(rawTurns);

    const rawPressure = rows?.contextPressure?.val;
    const contextPressure = isPlainRecord(rawPressure)
      ? {
          surfaceTokens: toNonNegativeInt(rawPressure.surfaceTokens, 0),
          contextWindow: Number.isFinite(Number(rawPressure.contextWindow)) && Number(rawPressure.contextWindow) > 0
            ? Math.trunc(Number(rawPressure.contextWindow))
            : null,
          pressureTokens: toNonNegativeInt(rawPressure.pressureTokens, 0),
          ...(Number.isFinite(rawPressure.projectedTokens)
            ? { projectedTokens: toNonNegativeInt(rawPressure.projectedTokens) } : {}),
          sampledSurfaceTokens: toNonNegativeInt(rawPressure.sampledSurfaceTokens, 0),
        }
      : null;

    const rawBreakdown = rows?.contextBreakdown?.val;
    const bdInner = isPlainRecord(rawBreakdown?.breakdown) ? rawBreakdown.breakdown : rawBreakdown;
    const contextBreakdown = isPlainRecord(bdInner)
      ? {
          systemTokens: toNonNegativeInt(bdInner.systemTokens, 0),
          toolsTokens: toNonNegativeInt(bdInner.toolsTokens, 0),
          messageTokens: toNonNegativeInt(bdInner.messageTokens, 0),
          surfaceTokens: toNonNegativeInt(rawBreakdown?.surfaceTokens, 0),
          breakdown: {
            systemTokens: toNonNegativeInt(bdInner.systemTokens, 0),
            toolsTokens: toNonNegativeInt(bdInner.toolsTokens, 0),
            messageTokens: toNonNegativeInt(bdInner.messageTokens, 0),
          },
        }
      : null;

    const rawStats = rows?.sessionStats?.val;
    const sessionStats = isPlainRecord(rawStats)
      ? {
          turns: toNonNegativeInt(rawStats.turns, s.turnCount),
          steps: toNonNegativeInt(rawStats.steps, s.stepCount),
          llmMs: toNonNegativeNumber(rawStats.llmMs, s.llmMs),
          toolMs: toNonNegativeNumber(rawStats.toolMs, s.toolMs),
          ttftMs: toNonNegativeNumber(rawStats.ttftMs, 0),
          ttftSteps: toNonNegativeInt(rawStats.ttftSteps, 0),
          decodeMs: toNonNegativeNumber(rawStats.decodeMs, 0),
          decodeTokens: toNonNegativeInt(rawStats.decodeTokens, 0),
        }
      : {
          turns: s.turnCount,
          steps: s.stepCount,
          llmMs: s.llmMs,
          toolMs: s.toolMs,
          ttftMs: 0,
          ttftSteps: 0,
          decodeMs: 0,
          decodeTokens: 0,
        };

    const modelSelection = isPlainRecord(rows?.modelSelection?.val)
      ? redactObjectForOutput(rows.modelSelection.val)
      : (s.modelSelection ?? null);

    const cost = estimateByModelCost(s.byModel, usageSettings);
    const detailReasoningTokens = normalizeReasoningTokens(s.reasoningTokens, s.totals.outputTokens);

    return {
      sessionId: s.sessionId,
      title: s.title,
      firstPrompt: s.firstPrompt,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      cwd: s.cwd,
      source: s.source,
      usageAttribution: s.usageAttribution,
      asOfSeq: s.asOfSeq,
      unknownReasoningSteps: s.unknownReasoningSteps,
      totals: s.totals,
      totalTokens: sumTotalTokens(s.totals),
      promptTokens: sumPromptTokens(s.totals),
      reasoningTokens: detailReasoningTokens,
      reasoningShare: computeReasoningShare(detailReasoningTokens, s.totals.outputTokens),
      cacheHitRate: computeCacheHitRate(s.totals),
      turnCount: s.turnCount,
      timingEstimated: Boolean(s.timingEstimated),
      stepCount: s.stepCount,
      llmMs: s.llmMs,
      toolMs: s.toolMs,
      byDay: s.byDay,
      byModel: s.byModel,
      byReasoning: s.byReasoning || {},
      primaryReasoningEffort: s.primaryReasoningEffort || '',
      reasoningEfforts: Array.isArray(s.reasoningEfforts) ? s.reasoningEfforts : [],
      turns: sanitizedTurns,
      contextPressure,
      contextBreakdown,
      sessionStats,
      modelSelection,
      cost,
      generatedAt: now,
    };
  };

  const refresh = async (arg1 = {}, arg2 = {}) => {
    const nowMs = arg2?.nowMs ?? arg1?.nowMs;
    const hasOverviewFields = isPlainRecord(arg1) && (
      'range' in arg1
      || 'sortBy' in arg1
      || 'query' in arg1
      || 'model' in arg1
      || 'reasoningEffort' in arg1
      || 'limit' in arg1
      || 'offset' in arg1
    );
    const query = hasOverviewFields ? arg1 : {};
    // 同一次刷新中的角标和面板共享一份实时快照，避免流式更新造成的短暂差异。
    const overview = await getOverview({ ...query, forceRefresh: true }, { nowMs, includeToday: true });
    return {
      ...overview,
      refreshed: true,
    };
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    pendingDirtyIds.clear();
    pendingDeleteIds.clear();
    diskCache.clear();
    nativeCache?.dispose();
    nativeCache = null;
  };

  return {
    projcacheDir: sessionsDir,
    getOverview,
    getToday,
    getSessionDetail,
    refresh,
    flushPersistence,
    dispose,
  };
}
