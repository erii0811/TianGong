/**
 * 天工 DSH（@erii0811/tiangong-dsh）跨会话增量用量聚合引擎（M2）
 * - 数据源严格限定为 `<dshHome>/storages/session_projcache/sessions/*.json` 与内存活跃会话叠加
 * - 严禁解压或读取任何 `.jsonl.zstd` / `.zstd` 文件
 * - L1 内存 Map + L2 `store.usageSummary` 预热与非阻塞防抖落盘；基于 `(mtimeMs, size)` 增量命中，1000 会话首屏 < 300ms
 * - 对无 `tiangongUsage` 的历史会话自动兜底读取 DSH 原生 `tokenUsage` / `sessionStats` / `modelSelection`
 */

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
import {
  HEATMAP_DAYS,
  MAX_FIRST_PROMPT_CHARS,
  MAX_TITLE_CHARS,
  MAX_TURNS_TRACKED,
  UNSPECIFIED_REASONING_EFFORT,
  USAGE_ERROR_CODES,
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
  normalizeModelSelectionView,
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

function unwrapProjcacheRecord(parsed) {
  if (!isPlainRecord(parsed)) return null;
  const candidate = isPlainRecord(parsed.record) ? parsed.record : parsed;
  if (!isPlainRecord(candidate) || !isPlainRecord(candidate.rows)) return null;
  return {
    identity: isPlainRecord(candidate.identity) ? candidate.identity : {},
    rows: candidate.rows,
  };
}

function extractFirstPromptText(rows) {
  const titleInput = rows?.titleInput?.val;
  if (typeof titleInput?.first?.text === 'string' && titleInput.first.text.trim()) {
    return titleInput.first.text;
  }
  if (typeof titleInput?.text === 'string' && titleInput.text.trim()) {
    return titleInput.text;
  }
  const outlineTurns = rows?.turnOutline?.val?.turns;
  if (Array.isArray(outlineTurns) && typeof outlineTurns[0]?.prompt === 'string') {
    return outlineTurns[0].prompt;
  }
  return '';
}

function sanitizeByDayMap(rawByDay) {
  const out = {};
  if (!isPlainRecord(rawByDay)) return out;
  for (const [dayKey, entry] of Object.entries(rawByDay)) {
    if (FORBIDDEN_KEYS.has(dayKey) || !DAY_KEY_RE.test(dayKey) || !isPlainRecord(entry)) continue;
    const buckets = normalizeTokenBuckets(entry);
    out[dayKey] = {
      ...buckets,
      reasoningTokens: normalizeReasoningTokens(entry.reasoningTokens, buckets.outputTokens),
      steps: toNonNegativeInt(entry.steps, 0),
      turns: toNonNegativeInt(entry.turns, 0),
      llmMs: toNonNegativeNumber(entry.llmMs, 0),
      toolMs: toNonNegativeNumber(entry.toolMs, 0),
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
    const buckets = normalizeTokenBuckets(entry);
    const reasoningTokens = normalizeReasoningTokens(entry.reasoningTokens, buckets.outputTokens);
    const prev = Object.hasOwn(out, effortKey) ? out[effortKey] : undefined;
    if (prev) {
      const mergedBuckets = addBuckets(prev, buckets);
      out[effortKey] = {
        ...mergedBuckets,
        reasoningTokens: Math.min(prev.reasoningTokens + reasoningTokens, mergedBuckets.outputTokens),
        steps: prev.steps + toNonNegativeInt(entry.steps, 0),
        llmMs: prev.llmMs + toNonNegativeNumber(entry.llmMs, 0),
        toolMs: prev.toolMs + toNonNegativeNumber(entry.toolMs, 0),
      };
    } else {
      out[effortKey] = {
        ...buckets,
        reasoningTokens,
        steps: toNonNegativeInt(entry.steps, 0),
        llmMs: toNonNegativeNumber(entry.llmMs, 0),
        toolMs: toNonNegativeNumber(entry.toolMs, 0),
      };
    }
  }
  return out;
}

function mergeReasoningSubMaps(leftMap, rightMap) {
  const out = {};
  for (const src of [leftMap, rightMap]) {
    if (!isPlainRecord(src)) continue;
    for (const [effortKey, entry] of Object.entries(src)) {
      if (FORBIDDEN_KEYS.has(effortKey) || !isPlainRecord(entry)) continue;
      const safeKey = cleanReasoningEffort(effortKey) || UNSPECIFIED_REASONING_EFFORT;
      const buckets = normalizeTokenBuckets(entry);
      const reasoningTokens = normalizeReasoningTokens(entry.reasoningTokens, buckets.outputTokens);
      const prev = Object.hasOwn(out, safeKey) ? out[safeKey] : undefined;
      if (prev) {
        const merged = addBuckets(prev, buckets);
        out[safeKey] = {
          ...merged,
          reasoningTokens: Math.min(prev.reasoningTokens + reasoningTokens, merged.outputTokens),
          steps: prev.steps + toNonNegativeInt(entry.steps, 0),
          llmMs: prev.llmMs + toNonNegativeNumber(entry.llmMs, 0),
          toolMs: prev.toolMs + toNonNegativeNumber(entry.toolMs, 0),
        };
      } else {
        out[safeKey] = {
          ...buckets,
          reasoningTokens,
          steps: toNonNegativeInt(entry.steps, 0),
          llmMs: toNonNegativeNumber(entry.llmMs, 0),
          toolMs: toNonNegativeNumber(entry.toolMs, 0),
        };
      }
    }
  }
  return out;
}

function sanitizeByModelMap(rawByModel) {
  const out = {};
  if (!isPlainRecord(rawByModel)) return out;
  for (const [rawKey, entry] of Object.entries(rawByModel)) {
    if (FORBIDDEN_KEYS.has(rawKey) || !isPlainRecord(entry)) continue;
    const modelKey = safeModelKey(rawKey, entry.provider);
    const buckets = normalizeTokenBuckets(entry);
    const reasoningTokens = normalizeReasoningTokens(entry.reasoningTokens, buckets.outputTokens);
    const efforts = sanitizeByReasoningMap(entry.reasoningEfforts);
    const prev = Object.hasOwn(out, modelKey) ? out[modelKey] : undefined;
    if (prev) {
      const mergedBuckets = addBuckets(prev, buckets);
      out[modelKey] = {
        ...mergedBuckets,
        reasoningTokens: Math.min(prev.reasoningTokens + reasoningTokens, mergedBuckets.outputTokens),
        steps: prev.steps + toNonNegativeInt(entry.steps, 0),
        llmMs: prev.llmMs + toNonNegativeNumber(entry.llmMs, 0),
        toolMs: prev.toolMs + toNonNegativeNumber(entry.toolMs, 0),
        provider: prev.provider || cleanProvider(entry.provider),
        reasoningEfforts: mergeReasoningSubMaps(prev.reasoningEfforts, efforts),
      };
    } else {
      out[modelKey] = {
        ...buckets,
        reasoningTokens,
        steps: toNonNegativeInt(entry.steps, 0),
        llmMs: toNonNegativeNumber(entry.llmMs, 0),
        toolMs: toNonNegativeNumber(entry.toolMs, 0),
        provider: cleanProvider(entry.provider),
        reasoningEfforts: efforts,
      };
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

function extractSessionRecord(sessionId, parsed, { mtimeMs = 0, size = 0 } = {}) {
  const unwrapped = unwrapProjcacheRecord(parsed);
  if (!unwrapped) return null;

  const { identity, rows } = unwrapped;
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
  const tuRow = rows.tiangongUsage?.val;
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

  if (hasUsableTiangongUsage) {
    source = 'tiangongUsage';
    totals = normalizeTokenBuckets(tuRow.totals);
    byDay = sanitizeByDayMap(tuRow.byDay);
    byModel = sanitizeByModelMap(tuRow.byModel);
    byReasoning = sanitizeByReasoningMap(tuRow.byReasoning);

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

    const totalTok = sumTotalTokens(totals);
    if (totalTok > 0 && Object.keys(byDay).length === 0) {
      const fallbackDayKey = formatLocalDayKey(lastActivityAt || createdAt || mtimeMs);
      byDay[fallbackDayKey] = {
        ...totals,
        reasoningTokens,
        steps: stepCount,
        turns: turnCount,
        llmMs,
        toolMs,
      };
    }
    if (totalTok > 0 && Object.keys(byModel).length === 0) {
      byModel[fallbackModelKey] = {
        ...totals,
        reasoningTokens,
        steps: stepCount,
        llmMs,
        toolMs,
        provider: fallbackProvider,
        reasoningEfforts: {
          [fallbackEffortKey]: {
            ...totals,
            reasoningTokens,
            steps: stepCount,
            llmMs,
            toolMs,
          },
        },
      };
    }
    // 兼容旧版 v1 `tiangongUsage`（无 byReasoning / reasoningEfforts）与 DSH 原生 `modelSelection` 衔接
    if ((totalTok > 0 || stepCount > 0 || llmMs > 0 || toolMs > 0) && Object.keys(byReasoning).length === 0) {
      byReasoning[fallbackEffortKey] = {
        ...totals,
        reasoningTokens,
        steps: stepCount,
        llmMs,
        toolMs,
      };
    }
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
          reasoningEfforts: {
            [effKey]: {
              uncachedInputTokens: mEntry.uncachedInputTokens,
              outputTokens: mEntry.outputTokens,
              cacheReadTokens: mEntry.cacheReadTokens,
              cacheWriteTokens: mEntry.cacheWriteTokens,
              reasoningTokens: mEntry.reasoningTokens,
              steps: mEntry.steps,
              llmMs: mEntry.llmMs,
              toolMs: mEntry.toolMs,
            },
          },
        };
      }
    }
  } else {
    source = 'builtin-fallback';
    const rawTu = rows.tokenUsage?.val;
    totals = normalizeTokenBuckets(isPlainRecord(rawTu?.totals) ? rawTu.totals : rawTu);
    reasoningTokens = normalizeReasoningTokens(
      rawTu?.totals?.reasoningTokens ?? rawTu?.reasoningTokens,
      totals.outputTokens,
    );
    turnCount = toNonNegativeInt(statsVal.turns, 0);
    stepCount = toNonNegativeInt(statsVal.steps, 0);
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
      byDay[dayKey] = {
        ...totals,
        reasoningTokens,
        steps: stepCount,
        turns: turnCount,
        llmMs,
        toolMs,
      };
      byReasoning[fallbackEffortKey] = {
        ...totals,
        reasoningTokens,
        steps: stepCount,
        llmMs,
        toolMs,
      };
      byModel[fallbackModelKey] = {
        ...totals,
        reasoningTokens,
        steps: stepCount,
        llmMs,
        toolMs,
        provider: fallbackProvider,
        reasoningEfforts: {
          [fallbackEffortKey]: {
            ...totals,
            reasoningTokens,
            steps: stepCount,
            llmMs,
            toolMs,
          },
        },
      };
    }
  }

  const reasoningEfforts = sortEffortKeysByTokens(byReasoning);
  const primaryReasoningEffort = pickPrimaryReasoningEffort(reasoningEfforts, fallbackEffort);

  return {
    summary: {
      sessionId,
      schemaVersion: USAGE_SUMMARY_SCHEMA_VERSION,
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

  return {
    days,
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

function buildRowsFromLiveEntry(entry, sessionProjections) {
  if (!isPlainRecord(entry)) return null;
  if (isPlainRecord(entry.rows)) {
    return {
      identity: isPlainRecord(entry.identity) ? entry.identity : { createdAt: entry.createdAt, cwd: entry.cwd },
      rows: entry.rows,
    };
  }

  const sessionId = typeof entry.sessionId === 'string'
    ? entry.sessionId.trim()
    : (typeof entry.id === 'string' ? entry.id.trim() : '');
  if (!isValidUsageSessionId(sessionId)) return null;

  let projTu = isPlainRecord(entry.tiangongUsage) ? entry.tiangongUsage : null;
  let projTokenUsage = isPlainRecord(entry.tokenUsage) ? entry.tokenUsage : null;
  let projStats = isPlainRecord(entry.sessionStats) ? entry.sessionStats : null;
  let projModel = isPlainRecord(entry.modelSelection) ? entry.modelSelection : null;
  let projPressure = isPlainRecord(entry.contextPressure) ? entry.contextPressure : null;
  let projBreakdown = isPlainRecord(entry.contextBreakdown) ? entry.contextBreakdown : null;

  let projTitle = typeof entry.title === 'string' && entry.title.trim() ? entry.title : null;
  let projTitleInput = isPlainRecord(entry.titleInput)
    ? entry.titleInput
    : (typeof entry.firstPrompt === 'string' && entry.firstPrompt.trim() ? { first: { text: entry.firstPrompt } } : null);
  let projTurnOutline = isPlainRecord(entry.turnOutline) ? entry.turnOutline : null;
  let projWorkingDirectory = typeof entry.workingDirectory === 'string' && entry.workingDirectory.trim()
    ? entry.workingDirectory
    : (typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd : null);
  let projSessionListMetadata = isPlainRecord(entry.sessionListMetadata) ? entry.sessionListMetadata : null;
  let projTimeContext = isPlainRecord(entry.timeContext) ? entry.timeContext : null;

  let snapCreatedAt = 0;
  let snapCwd = '';

  if (sessionProjections && typeof sessionProjections === 'object') {
    let cachedSnap;
    let snapLoaded = false;
    const getSnap = () => {
      if (!snapLoaded) {
        snapLoaded = true;
        cachedSnap = typeof sessionProjections.getSnapshot === 'function'
          ? sessionProjections.getSnapshot(sessionId)
          : null;
      }
      return cachedSnap;
    };

    const readProjWith = (projKey, guard) => {
      try {
        if (typeof sessionProjections.getSnapshot === 'function') {
          const snap = getSnap();
          if (guard(snap?.rows?.[projKey]?.val)) return snap.rows[projKey].val;
          if (guard(snap?.[projKey])) return snap[projKey];
        }
        if (typeof sessionProjections.getState === 'function') {
          const st = sessionProjections.getState(sessionId, projKey);
          if (guard(st)) return st;
        }
        if (typeof sessionProjections.read === 'function') {
          const val = sessionProjections.read(sessionId, projKey);
          if (guard(val)) return val;
        }
      } catch {
        // 忽略探测异常，不阻断静态磁盘数据
      }
      return null;
    };

    const readProj = (projKey) => readProjWith(projKey, isPlainRecord);
    const readProjAny = (projKey) => readProjWith(projKey, isNonEmptyProjValue);

    try {
      const snap = getSnap();
      snapCreatedAt = toNonNegativeInt(snap?.identity?.createdAt, 0);
      snapCwd = typeof snap?.identity?.cwd === 'string' ? snap.identity.cwd : '';
    } catch {
      // 忽略探测异常
    }

    projTu = projTu ?? readProj('tiangongUsage');
    projTokenUsage = projTokenUsage ?? readProj('tokenUsage');
    projStats = projStats ?? readProj('sessionStats');
    projModel = projModel ?? readProj('modelSelection');
    projPressure = projPressure ?? readProj('contextPressure');
    projBreakdown = projBreakdown ?? readProj('contextBreakdown');

    projTitle = projTitle ?? readProjAny('title');
    projTitleInput = projTitleInput ?? readProjAny('titleInput');
    projTurnOutline = projTurnOutline ?? readProjAny('turnOutline');
    projWorkingDirectory = projWorkingDirectory ?? readProjAny('workingDirectory');
    projSessionListMetadata = projSessionListMetadata ?? readProjAny('sessionListMetadata');
    projTimeContext = projTimeContext ?? readProjAny('timeContext');
  }

  if (!projTu && !projTokenUsage && !projStats && !projPressure && !projBreakdown) {
    return null;
  }

  if (entry.lastActivityAt) {
    const entryLastAt = toNonNegativeInt(entry.lastActivityAt, 0);
    if (entryLastAt > 0) {
      if (isPlainRecord(projSessionListMetadata)) {
        const projLastAt = toNonNegativeInt(projSessionListMetadata.lastPromptAt, 0);
        if (entryLastAt > projLastAt) {
          projSessionListMetadata = { ...projSessionListMetadata, lastPromptAt: entryLastAt };
        }
      } else {
        projSessionListMetadata = { lastPromptAt: entryLastAt };
      }
    }
  }

  const rows = {};
  if (projTu) rows.tiangongUsage = { val: projTu };
  if (projTokenUsage) rows.tokenUsage = { val: projTokenUsage };
  if (projStats) rows.sessionStats = { val: projStats };
  if (projModel) rows.modelSelection = { val: projModel };
  if (projPressure) rows.contextPressure = { val: projPressure };
  if (projBreakdown) rows.contextBreakdown = { val: projBreakdown };
  if (projTitle !== null) rows.title = { val: projTitle };
  if (projTitleInput !== null) rows.titleInput = { val: projTitleInput };
  if (projTurnOutline !== null) rows.turnOutline = { val: projTurnOutline };
  if (projWorkingDirectory !== null) rows.workingDirectory = { val: projWorkingDirectory };
  if (projSessionListMetadata !== null) rows.sessionListMetadata = { val: projSessionListMetadata };
  if (projTimeContext !== null) rows.timeContext = { val: projTimeContext };

  return {
    sessionId,
    identity: {
      createdAt: toNonNegativeInt(entry.createdAt, 0) || snapCreatedAt,
      cwd: (typeof entry.cwd === 'string' && entry.cwd.trim()) ? entry.cwd : snapCwd,
    },
    rows,
  };
}

function shouldOverlayLiveSummary(diskSummary, liveSummary) {
  if (!diskSummary) return true;
  const liveTok = sumTotalTokens(liveSummary.totals);
  const diskTok = sumTotalTokens(diskSummary.totals);
  if (liveTok < diskTok) return false;
  if (liveTok > diskTok) return true;
  if (liveSummary.source === 'tiangongUsage' && diskSummary.source !== 'tiangongUsage') {
    return true;
  }
  return (liveSummary.lastActivityAt || 0) > (diskSummary.lastActivityAt || 0);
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
    const raw = store?.getSettings?.()?.usage;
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
} = {}) {
  const sessionsDir = resolveProjcacheDir({ dshHome, projcacheDir });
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
        if (disposed || !store || typeof store.listUsageSummaries !== 'function') return;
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
    if (disposed || !store) return;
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
    activeFlushPromise = (async () => {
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
              await store.deleteUsageSummary(nextId).catch(() => false);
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
              await store.putUsageSummary(nextId, summary).catch(() => null);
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
    })();
    await activeFlushPromise;
  };

  const schedulePersistence = () => {
    if (disposed || !store || persistTimer) return;
    if (pendingDirtyIds.size === 0 && pendingDeleteIds.size === 0) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void flushPersistence();
    }, PERSIST_DEBOUNCE_MS);
    persistTimer.unref?.();
  };

  const runSync = async ({ forceRefresh = false } = {}) => {
    await ensureHydrated();
    if (disposed) {
      return { cacheHits: 0, cacheMisses: 0 };
    }

    let entries = [];
    try {
      entries = await readdir(sessionsDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        for (const existingId of [...diskCache.keys()]) {
          diskCache.delete(existingId);
          pendingDirtyIds.delete(existingId);
          pendingDeleteIds.add(existingId);
        }
        schedulePersistence();
        return { cacheHits: 0, cacheMisses: 0 };
      }
      throw err;
    }

    const candidates = [];
    const seenIds = new Set();
    for (const entry of entries) {
      const name = entry.name;
      if (typeof name !== 'string' || !name.endsWith('.json')) continue;
      const sessionId = name.slice(0, -5);
      if (!isValidUsageSessionId(sessionId)) continue;
      seenIds.add(sessionId);
      candidates.push({
        sessionId,
        filePath: join(sessionsDir, name),
      });
    }

    for (const existingId of [...diskCache.keys()]) {
      if (!seenIds.has(existingId)) {
        diskCache.delete(existingId);
        pendingDirtyIds.delete(existingId);
        pendingDeleteIds.add(existingId);
      }
    }

    let cacheHits = 0;
    let cacheMisses = 0;

    await runWithConcurrency(candidates, STAT_READ_CONCURRENCY, async ({ sessionId, filePath }) => {
      if (disposed) return;
      let st;
      try {
        st = await stat(filePath);
      } catch {
        diskCache.delete(sessionId);
        pendingDirtyIds.delete(sessionId);
        pendingDeleteIds.add(sessionId);
        return;
      }
      if (!st.isFile()) return;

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
      let rawText;
      try {
        rawText = await readFile(filePath, 'utf8');
      } catch {
        return;
      }
      if (!rawText || !rawText.trim()) return;

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return;
      }

      const extracted = extractSessionRecord(sessionId, parsed, {
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
      if (!extracted) return;

      diskCache.set(sessionId, extracted.summary);
      pendingDeleteIds.delete(sessionId);
      pendingDirtyIds.add(sessionId);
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

  const collectLiveOverlay = async () => {
    const liveSummaries = new Map();
    const liveDetails = new Map();
    const sessionProjections = getService(ctx, 'sessionProjections');

    const ingestRawEntry = (rawEntry) => {
      if (!isPlainRecord(rawEntry)) return;
      const sessionId = typeof rawEntry.sessionId === 'string'
        ? rawEntry.sessionId.trim()
        : (typeof rawEntry.id === 'string' ? rawEntry.id.trim() : '');
      if (!isValidUsageSessionId(sessionId)) return;

      const built = buildRowsFromLiveEntry(rawEntry, sessionProjections);
      if (!built) return;
      const extracted = extractSessionRecord(sessionId, built, { mtimeMs: 0, size: 0 });
      if (!extracted) return;

      const hasUsageMetrics = Boolean(
        isPlainRecord(built.rows?.tiangongUsage?.val)
        || isPlainRecord(built.rows?.tokenUsage?.val)
        || isPlainRecord(built.rows?.sessionStats?.val),
      );
      if (!hasUsageMetrics) {
        const existingDetail = liveDetails.get(sessionId);
        if (!existingDetail) {
          liveDetails.set(sessionId, {
            extracted,
            identity: built.identity,
            rows: built.rows,
            pressureOnly: true,
          });
        } else {
          const mergedRows = { ...(existingDetail.rows || {}) };
          if (isPlainRecord(built.rows?.contextPressure?.val)) {
            mergedRows.contextPressure = built.rows.contextPressure;
          }
          if (isPlainRecord(built.rows?.contextBreakdown?.val)) {
            mergedRows.contextBreakdown = built.rows.contextBreakdown;
          }
          if (isPlainRecord(built.rows?.modelSelection?.val) && !isPlainRecord(mergedRows.modelSelection?.val)) {
            mergedRows.modelSelection = built.rows.modelSelection;
          }
          existingDetail.rows = mergedRows;
        }
        return;
      }

      const baseline = liveSummaries.get(sessionId) ?? diskCache.get(sessionId);
      if (shouldOverlayLiveSummary(baseline, extracted.summary)) {
        const prevDetail = liveDetails.get(sessionId);
        const nextRows = { ...built.rows };
        if (!isPlainRecord(nextRows.contextPressure?.val) && isPlainRecord(prevDetail?.rows?.contextPressure?.val)) {
          nextRows.contextPressure = prevDetail.rows.contextPressure;
        }
        if (!isPlainRecord(nextRows.contextBreakdown?.val) && isPlainRecord(prevDetail?.rows?.contextBreakdown?.val)) {
          nextRows.contextBreakdown = prevDetail.rows.contextBreakdown;
        }
        if (!isPlainRecord(nextRows.modelSelection?.val) && isPlainRecord(prevDetail?.rows?.modelSelection?.val)) {
          nextRows.modelSelection = prevDetail.rows.modelSelection;
        }
        let mergedSummary = mergeSummaryMetadata(extracted.summary, liveSummaries.get(sessionId));
        mergedSummary = mergeSummaryMetadata(mergedSummary, prevDetail?.extracted?.summary);
        mergedSummary = mergeSummaryMetadata(mergedSummary, diskCache.get(sessionId));
        liveSummaries.set(sessionId, mergedSummary);
        liveDetails.set(sessionId, {
          extracted: { ...extracted, summary: mergedSummary },
          identity: built.identity,
          rows: nextRows,
          pressureOnly: false,
        });
      }
    };

    if (liveSessionsProvider) {
      try {
        const rawProvided = typeof liveSessionsProvider === 'function'
          ? await liveSessionsProvider()
          : (typeof liveSessionsProvider.list === 'function'
            ? await liveSessionsProvider.list()
            : (typeof liveSessionsProvider.getAll === 'function' ? await liveSessionsProvider.getAll() : null));
        for (const item of toSyncEntries(rawProvided)) {
          ingestRawEntry(item);
        }
      } catch (err) {
        logger?.warn?.(`[tiangong-usage] liveSessionsProvider failed: ${err?.message ?? err}`);
      }
    }

    const sessionsSvc = getService(ctx, 'sessions');
    if (sessionsSvc && typeof sessionsSvc === 'object') {
      for (const methodName of ['list', 'active', 'getAll']) {
        if (typeof sessionsSvc[methodName] !== 'function') continue;
        try {
          const list = sessionsSvc[methodName]();
          for (const item of toSyncEntries(list)) {
            ingestRawEntry(item);
          }
        } catch {
          // 忽略活跃列表探测异常
        }
      }
      for (const single of [sessionsSvc.current, sessionsSvc.activeSession]) {
        if (single) ingestRawEntry(single);
      }
    }

    return { liveSummaries, liveDetails };
  };

  const getMergedSummaries = async ({ forceRefresh = false } = {}) => {
    const syncStats = await syncIncremental({ forceRefresh });
    const { liveSummaries } = await collectLiveOverlay();
    const merged = new Map(diskCache);
    for (const [sid, liveSummary] of liveSummaries.entries()) {
      merged.set(sid, mergeSummaryMetadata(liveSummary, diskCache.get(sid)));
    }
    return {
      summaries: [...merged.values()],
      syncStats,
    };
  };

  const computeTodayFromSummaries = (summaries, nowMs) => {
    const usageSettings = getUsageSettings(store);
    const todayKey = formatLocalDayKey(nowMs);
    let totals = createZeroBuckets();
    let reasoningTokens = 0;
    let sessionCount = 0;
    let turnCount = 0;
    let stepCount = 0;
    const todayByModelMap = new Map();

    for (const sess of summaries) {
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
      sessionCount += 1;
      turnCount += toNonNegativeInt(dayEntry.turns, 0);
      stepCount += toNonNegativeInt(dayEntry.steps, 0);

      const perModel = allocateByModelForRange(
        sess,
        dayBuckets,
        toNonNegativeInt(dayEntry.steps, 0),
        toNonNegativeNumber(dayEntry.llmMs, 0),
        toNonNegativeNumber(dayEntry.toolMs, 0),
        dayReasoning,
      );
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

  const getOverview = async (rawQuery = {}, { nowMs } = {}) => {
    const t0 = performance.now();
    const now = resolveValidNowMs(nowMs);
    const q = normalizeUsageOverviewQuery(rawQuery);

    const { summaries, syncStats } = await getMergedSummaries({ forceRefresh: q.forceRefresh });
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

    const aggregatedByModel = new Map();
    const aggregatedByReasoning = new Map();
    const sessionsInRange = [];

    for (const sess of summaries) {
      let rangeBuckets;
      let rangeReasoningTokens;
      let rangeSteps;
      let rangeLlmMs;
      let rangeToolMs;
      let rangeTurns;

      if (!windowDaySet) {
        rangeBuckets = sess.totals;
        rangeReasoningTokens = normalizeReasoningTokens(sess.reasoningTokens, sess.totals.outputTokens);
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
        let matchedDays = 0;
        const allDays = Object.entries(sess.byDay || {});

        for (const [dk, d] of allDays) {
          if (!windowDaySet.has(dk)) continue;
          matchedDays += 1;
          accBuckets = addBuckets(accBuckets, d);
          accReasoning += normalizeReasoningTokens(d.reasoningTokens, d.outputTokens);
          accSteps += toNonNegativeInt(d.steps, 0);
          accLlmMs += toNonNegativeNumber(d.llmMs, 0);
          accToolMs += toNonNegativeNumber(d.toolMs, 0);
          accDayTurns += toNonNegativeInt(d.turns, 0);
        }

        if (matchedDays === 0) continue;
        rangeBuckets = accBuckets;
        rangeReasoningTokens = Math.min(accReasoning, accBuckets.outputTokens);
        rangeSteps = accSteps;
        rangeLlmMs = accLlmMs;
        rangeToolMs = accToolMs;
        rangeTurns = matchedDays === allDays.length
          ? sess.turnCount
          : (sess.turnCount > 0 ? Math.min(sess.turnCount, accDayTurns) : accDayTurns);
      }

      const rangeTokens = sumTotalTokens(rangeBuckets);
      if (rangeTokens <= 0 && rangeTurns <= 0 && rangeSteps <= 0) {
        continue;
      }

      if (rangeTokens > 0) activeSessionCount += 1;
      if (sess.source === 'builtin-fallback') fallbackSessions += 1;

      summaryTotals = addBuckets(summaryTotals, rangeBuckets);
      summaryReasoningTokens += rangeReasoningTokens;
      summaryTurns += rangeTurns;
      summarySteps += rangeSteps;
      summaryLlmMs += rangeLlmMs;
      summaryToolMs += rangeToolMs;

      const rangeByModel = allocateByModelForRange(
        sess,
        rangeBuckets,
        rangeSteps,
        rangeLlmMs,
        rangeToolMs,
        rangeReasoningTokens,
      );
      const rangeByReasoning = allocateByReasoningForRange(
        sess,
        rangeBuckets,
        rangeSteps,
        rangeLlmMs,
        rangeToolMs,
        rangeReasoningTokens,
      );

      for (const [mKey, mEntry] of Object.entries(rangeByModel)) {
        const mReasoning = normalizeReasoningTokens(mEntry.reasoningTokens, mEntry.outputTokens);
        const prev = aggregatedByModel.get(mKey);
        if (prev) {
          prev.totals = addBuckets(prev.totals, mEntry);
          prev.reasoningTokens = Math.min(prev.reasoningTokens + mReasoning, prev.totals.outputTokens);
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
            steps: toNonNegativeInt(mEntry.steps, 0),
            llmMs: toNonNegativeNumber(mEntry.llmMs, 0),
            toolMs: toNonNegativeNumber(mEntry.toolMs, 0),
            reasoningEfforts: sanitizeByReasoningMap(mEntry.reasoningEfforts),
          });
        }
      }

      const modelNames = Object.entries(rangeByModel)
        .sort((a, b) => (sumTotalTokens(b[1]) - sumTotalTokens(a[1])) || a[0].localeCompare(b[0]))
        .map(([k]) => k);

      for (const [eKey, rEntry] of Object.entries(rangeByReasoning)) {
        const rTok = normalizeReasoningTokens(rEntry.reasoningTokens, rEntry.outputTokens);
        const prev = aggregatedByReasoning.get(eKey);
        if (prev) {
          prev.totals = addBuckets(prev.totals, rEntry);
          prev.reasoningTokens = Math.min(prev.reasoningTokens + rTok, prev.totals.outputTokens);
          prev.steps += toNonNegativeInt(rEntry.steps, 0);
          prev.llmMs += toNonNegativeNumber(rEntry.llmMs, 0);
          prev.toolMs += toNonNegativeNumber(rEntry.toolMs, 0);
          for (const mName of modelNames) prev.models.add(mName);
        } else {
          aggregatedByReasoning.set(eKey, {
            effort: eKey,
            totals: normalizeTokenBuckets(rEntry),
            reasoningTokens: rTok,
            steps: toNonNegativeInt(rEntry.steps, 0),
            llmMs: toNonNegativeNumber(rEntry.llmMs, 0),
            toolMs: toNonNegativeNumber(rEntry.toolMs, 0),
            models: new Set(modelNames),
          });
        }
      }

      const effortKeys = sortEffortKeysByTokens(rangeByReasoning);
      const primaryEffort = pickPrimaryReasoningEffort(effortKeys, sess.primaryReasoningEffort);
      const sessCost = estimateByModelCost(rangeByModel, usageSettings);

      sessionsInRange.push({
        sessionId: sess.sessionId,
        title: sess.title,
        firstPrompt: sess.firstPrompt,
        createdAt: sess.createdAt,
        lastActivityAt: sess.lastActivityAt,
        cwd: sess.cwd,
        source: sess.source,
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
        reasoningShare: computeReasoningShare(clampedSummaryReasoning, summaryTotals.outputTokens),
        sessionCount: sessionsInRange.length,
        activeSessionCount,
        totalIndexedSessions: summaries.length,
        turnCount: summaryTurns,
        stepCount: summarySteps,
        llmMs: summaryLlmMs,
        toolMs: summaryToolMs,
        cacheHitRate: computeCacheHitRate(summaryTotals),
        cost: normalizeCostSummary(overallCost),
      },
      dailySeries,
      heatmap,
      models,
      reasoningEfforts,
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
        fallbackSessions,
      },
    };
  };

  const getToday = async ({ nowMs, _skipSync = false } = {}) => {
    const now = resolveValidNowMs(nowMs);
    if (_skipSync) {
      if (!hydrated && store && typeof store.ready === 'function') {
        await store.ready().catch(() => null);
      }
      const { liveSummaries } = await collectLiveOverlay();
      const merged = new Map(diskCache);
      for (const [sid, s] of liveSummaries.entries()) {
        merged.set(sid, mergeSummaryMetadata(s, diskCache.get(sid)));
      }
      return computeTodayFromSummaries([...merged.values()], now);
    }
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

    const { liveDetails } = await collectLiveOverlay();
    const liveHit = liveDetails.get(sessionId);

    let diskHit = null;
    const targetPath = resolve(sessionsDir, `${sessionId}.json`);
    if (dirname(targetPath) === resolve(sessionsDir)) {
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
            }
          }
        }
      } catch {
        // 未命中磁盘或文件不可读，转查活跃会话叠加层
      }
    }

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
      totals: s.totals,
      totalTokens: sumTotalTokens(s.totals),
      promptTokens: sumPromptTokens(s.totals),
      reasoningTokens: detailReasoningTokens,
      reasoningShare: computeReasoningShare(detailReasoningTokens, s.totals.outputTokens),
      cacheHitRate: computeCacheHitRate(s.totals),
      turnCount: s.turnCount,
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
    const overview = await getOverview({ ...query, forceRefresh: true }, { nowMs });
    const today = await getToday({ nowMs, _skipSync: true });
    return {
      ...overview,
      today,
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
