/**
 * 天工 DSH（@erii0811/tiangong-dsh）`tiangongUsage` 自定义会话投影（M2）
 * - 纯同步折叠 DSH 会话事件为按轮（turns）、按日（byDay）、按模型（byModel）与全量（totals）Token/耗时视图
 * - 精确对齐 `@deepseek-ai/dsh-token-meter` 的 `llm/retry-started` 替换语义与流式 usage 提取优先级
 * - 严格保持无关事件与未变更状态引用不变（`Object.is` 门控下游推送），并配置 `wire.summary: false`
 */

import {
  MAX_BY_DAY_ENTRIES,
  MAX_BY_MODEL_ENTRIES,
  MAX_BY_REASONING_ENTRIES,
  MAX_TURNS_TRACKED,
  TIANGONG_USAGE_STATE_SCHEMA,
  TIANGONG_USAGE_VIEW_SCHEMA,
  UNSPECIFIED_REASONING_EFFORT,
  USAGE_PROJECTION_KEY,
  USAGE_PROJECTION_VERSION,
  addBuckets,
  bucketsEqual,
  createZeroBuckets,
  formatLocalDayKey,
  normalizeModelKey,
  normalizeReasoningEffort,
  normalizeReasoningKey,
  normalizeReasoningTokens,
  replaceBuckets,
  sumTotalTokens,
} from './types.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PENDING_CALLS = 256;
const FIRST_TOKEN_CHUNK_TYPES = new Set([
  'text-delta',
  'reasoning-delta',
  'tool-call-delta',
  'text',
  'reasoning',
]);

function getOwn(obj, key) {
  return obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toNonNegativeInt(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.trunc(num);
}

function toOptionalNonNegativeInt(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || !Number.isInteger(num)) return null;
  return num;
}

function toFiniteTimeMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num;
}

function cleanModelName(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().slice(0, 120);
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return '';
  return trimmed;
}

function cleanProviderName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, 64);
}

function safeModelKey(model, provider) {
  const key = normalizeModelKey(model, provider);
  return FORBIDDEN_KEYS.has(key) ? 'unknown' : key;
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

function extractUsageFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type;
  const data = event.data;
  if (!isPlainRecord(data)) return null;

  let rawUsage = null;
  if (type === 'assistant/message' && isPlainRecord(data.usage)) {
    rawUsage = data.usage;
  } else if ((type === 'assistant/message' || type === 'assistant/attempt') && Array.isArray(data.stream)) {
    for (let i = data.stream.length - 1; i >= 0; i -= 1) {
      const record = data.stream[i];
      if (
        record
        && record.type === 'chunk'
        && record.chunk
        && record.chunk.type === 'usage'
        && isPlainRecord(record.chunk.usage)
      ) {
        rawUsage = record.chunk.usage;
        break;
      }
    }
  }

  if (!rawUsage) return null;
  const outputTokens = toNonNegativeInt(rawUsage.outputTokens, 0);
  const rawReasoning = rawUsage.reasoningTokens
    ?? rawUsage.thinkingTokens
    ?? rawUsage.completionTokensDetails?.reasoningTokens
    ?? rawUsage.completion_tokens_details?.reasoning_tokens;
  return {
    buckets: {
      uncachedInputTokens: toNonNegativeInt(rawUsage.inputTokens ?? rawUsage.uncachedInputTokens, 0),
      outputTokens,
      cacheReadTokens: toNonNegativeInt(rawUsage.cacheReadTokens, 0),
      cacheWriteTokens: toNonNegativeInt(rawUsage.cacheWriteTokens, 0),
    },
    reasoningTokens: normalizeReasoningTokens(rawReasoning, outputTokens),
  };
}

function replaceReasoningTokens(total, previous, next) {
  return Math.max(
    0,
    toNonNegativeInt(total, 0) - toNonNegativeInt(previous, 0) + toNonNegativeInt(next, 0),
  );
}

function extractFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return null;
  for (let i = 0; i < stream.length; i += 1) {
    const record = stream[i];
    if (
      record
      && record.type === 'chunk'
      && record.chunk
      && FIRST_TOKEN_CHUNK_TYPES.has(record.chunk.type)
    ) {
      const raw = record.time ?? record.firstTime;
      if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') continue;
      const ts = Number(raw);
      if (Number.isFinite(ts) && ts > 0) return ts;
    }
  }
  return null;
}

function createZeroDayEntry() {
  return {
    ...createZeroBuckets(),
    reasoningTokens: 0,
    steps: 0,
    turns: 0,
    llmMs: 0,
    toolMs: 0,
  };
}

function createZeroReasoningEntry() {
  return {
    ...createZeroBuckets(),
    reasoningTokens: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
  };
}

function createZeroModelEntry(provider = '') {
  return {
    ...createZeroBuckets(),
    reasoningTokens: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    provider: cleanProviderName(provider),
    reasoningEfforts: {},
  };
}

function createZeroTurnEntry(
  turn,
  { model = 'unknown', provider = '', reasoningEffort = '', dayKey = '', startedAt = 0, endedAt = 0 } = {},
) {
  return {
    turn,
    ...createZeroBuckets(),
    reasoningTokens: 0,
    steps: 0,
    retries: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    model,
    provider,
    reasoningEffort: normalizeReasoningEffort(reasoningEffort),
    dayKey,
    startedAt,
    endedAt,
  };
}

function isZeroDayEntry(entry) {
  return (
    sumTotalTokens(entry) === 0
    && toNonNegativeInt(entry?.reasoningTokens, 0) === 0
    && entry.steps === 0
    && entry.turns === 0
    && entry.llmMs === 0
    && entry.toolMs === 0
  );
}

function isZeroModelEntry(entry) {
  return (
    sumTotalTokens(entry) === 0
    && toNonNegativeInt(entry?.reasoningTokens, 0) === 0
    && entry.steps === 0
    && entry.llmMs === 0
    && entry.toolMs === 0
  );
}

function isZeroReasoningEntry(entry) {
  return (
    sumTotalTokens(entry) === 0
    && toNonNegativeInt(entry?.reasoningTokens, 0) === 0
    && entry.steps === 0
    && entry.llmMs === 0
    && entry.toolMs === 0
  );
}

function trimTurnsMap(turnsMap, protectedTurnKey) {
  const keys = Object.keys(turnsMap);
  if (keys.length <= MAX_TURNS_TRACKED) return [];
  keys.sort((a, b) => Number(a) - Number(b));
  let remaining = keys.length;
  const removed = [];
  for (const key of keys) {
    if (remaining <= MAX_TURNS_TRACKED) break;
    if (key === protectedTurnKey) continue;
    delete turnsMap[key];
    removed.push(key);
    remaining -= 1;
  }
  return removed;
}

function pruneTurnDayCounted(turnDayCounted, removedTurns) {
  if (!removedTurns || removedTurns.length === 0) return turnDayCounted;
  const removedSet = new Set(removedTurns);
  let next = null;
  for (const tdKey of Object.keys(turnDayCounted)) {
    const colonIdx = tdKey.lastIndexOf(':');
    if (colonIdx > 0 && removedSet.has(tdKey.slice(colonIdx + 1))) {
      if (!next) next = { ...turnDayCounted };
      delete next[tdKey];
    }
  }
  return next ?? turnDayCounted;
}

function resolveCappedModelKey(byModel, modelKey) {
  if (Object.hasOwn(byModel, modelKey)) return modelKey;
  const keys = Object.keys(byModel);
  if (keys.length >= MAX_BY_MODEL_ENTRIES) {
    return Object.hasOwn(byModel, 'other') ? 'other' : keys[keys.length - 1];
  }
  if (keys.length >= MAX_BY_MODEL_ENTRIES - 1) {
    return 'other';
  }
  return modelKey;
}

function resolveCappedReasoningKey(byReasoning, effortKey) {
  const safeKey = normalizeReasoningKey(effortKey);
  if (Object.hasOwn(byReasoning, safeKey)) return safeKey;
  const keys = Object.keys(byReasoning);
  if (keys.length >= MAX_BY_REASONING_ENTRIES) {
    return Object.hasOwn(byReasoning, 'other') ? 'other' : keys[keys.length - 1];
  }
  if (keys.length >= MAX_BY_REASONING_ENTRIES - 1) {
    return 'other';
  }
  return safeKey;
}

function deductReasoningSubMap(rawEfforts, effortKey, prevBuckets, prevReasoning) {
  const safeMap = isPlainRecord(rawEfforts) ? { ...rawEfforts } : {};
  if (!effortKey || !Object.hasOwn(safeMap, effortKey)) return safeMap;
  const prevEntry = safeMap[effortKey];
  const deducted = {
    ...prevEntry,
    ...replaceBuckets(prevEntry, prevBuckets, createZeroBuckets()),
    reasoningTokens: replaceReasoningTokens(prevEntry.reasoningTokens, prevReasoning, 0),
  };
  if (isZeroReasoningEntry(deducted)) {
    delete safeMap[effortKey];
  } else {
    safeMap[effortKey] = deducted;
  }
  return safeMap;
}

function upsertReasoningSubMap(
  rawEfforts,
  effortKey,
  prevBuckets,
  prevReasoning,
  nextBuckets,
  nextReasoning,
  { stepDelta = 0, llmDelta = 0, toolDelta = 0 } = {},
) {
  const safeMap = isPlainRecord(rawEfforts) ? { ...rawEfforts } : {};
  const cappedKey = resolveCappedReasoningKey(safeMap, effortKey);
  const curEntry = getOwn(safeMap, cappedKey) ?? createZeroReasoningEntry();
  const updatedBuckets = nextBuckets
    ? replaceBuckets(curEntry, prevBuckets, nextBuckets)
    : {
        uncachedInputTokens: curEntry.uncachedInputTokens,
        outputTokens: curEntry.outputTokens,
        cacheReadTokens: curEntry.cacheReadTokens,
        cacheWriteTokens: curEntry.cacheWriteTokens,
      };
  const updatedReasoning = nextBuckets
    ? replaceReasoningTokens(curEntry.reasoningTokens, prevReasoning, nextReasoning)
    : toNonNegativeInt(curEntry.reasoningTokens, 0);
  safeMap[cappedKey] = {
    ...curEntry,
    ...updatedBuckets,
    reasoningTokens: Math.min(updatedReasoning, updatedBuckets.outputTokens),
    steps: curEntry.steps + stepDelta,
    llmMs: curEntry.llmMs + llmDelta,
    toolMs: curEntry.toolMs + toolDelta,
  };
  return { map: safeMap, effortKey: cappedKey };
}

function mergeDayEntries(target, source) {
  return {
    ...addBuckets(target, source),
    reasoningTokens: toNonNegativeInt(target.reasoningTokens, 0) + toNonNegativeInt(source.reasoningTokens, 0),
    steps: toNonNegativeInt(target.steps, 0) + toNonNegativeInt(source.steps, 0),
    turns: toNonNegativeInt(target.turns, 0) + toNonNegativeInt(source.turns, 0),
    llmMs: (Number(target.llmMs) || 0) + (Number(source.llmMs) || 0),
    toolMs: (Number(target.toolMs) || 0) + (Number(source.toolMs) || 0),
  };
}

function trimByDayMap(byDay, protectedDayKey, lastRef) {
  const keys = Object.keys(byDay);
  if (keys.length <= MAX_BY_DAY_ENTRIES) {
    return { byDay, last: lastRef };
  }
  keys.sort();
  const excessCount = keys.length - MAX_BY_DAY_ENTRIES;
  const toFold = [];
  const kept = [];
  for (const k of keys) {
    if (toFold.length < excessCount && k !== protectedDayKey) {
      toFold.push(k);
    } else {
      kept.push(k);
    }
  }
  if (toFold.length === 0 || kept.length === 0) {
    return { byDay, last: lastRef };
  }
  const targetKey = kept[0];
  let targetEntry = getOwn(byDay, targetKey) ?? createZeroDayEntry();
  const foldedSet = new Set(toFold);
  for (const oldKey of toFold) {
    const oldEntry = getOwn(byDay, oldKey);
    if (oldEntry) {
      targetEntry = mergeDayEntries(targetEntry, oldEntry);
    }
    delete byDay[oldKey];
  }
  byDay[targetKey] = targetEntry;
  let nextLast = lastRef;
  if (lastRef && foldedSet.has(lastRef.dayKey)) {
    nextLast = { ...lastRef, dayKey: targetKey };
  }
  return { byDay, last: nextLast };
}

function resolveModelContext(state, eventData) {
  const dataModel = cleanModelName(eventData?.model);
  const dataProvider = cleanProviderName(eventData?.provider);
  const dataEffort = normalizeReasoningEffort(eventData?.reasoningEffort);
  const currentModel = state.currentModel;
  const pendingModel = state.pendingModel;

  const rawModel = dataModel || currentModel?.model || pendingModel?.model || '';
  const rawProvider = dataModel
    ? dataProvider
    : (dataProvider || (currentModel?.model ? currentModel.provider : pendingModel?.provider) || '');

  let reasoningEffort = dataEffort;
  if (!reasoningEffort) {
    if (!dataModel || dataModel === currentModel?.model) {
      reasoningEffort = normalizeReasoningEffort(currentModel?.reasoningEffort)
        || (pendingModel && (!rawModel || pendingModel.model === rawModel)
          ? normalizeReasoningEffort(pendingModel.reasoningEffort)
          : '');
    } else if (pendingModel?.model === dataModel) {
      reasoningEffort = normalizeReasoningEffort(pendingModel.reasoningEffort);
    }
  }

  return {
    modelKey: safeModelKey(rawModel, rawProvider),
    provider: rawProvider,
    reasoningEffort,
    effortKey: reasoningEffort || UNSPECIFIED_REASONING_EFFORT,
  };
}

function ensureTurnDayCounted(nextByDay, nextTurnDayCounted, dayKey, turnNum) {
  const tdKey = `${dayKey}:${turnNum}`;
  if (FORBIDDEN_KEYS.has(tdKey) || getOwn(nextTurnDayCounted, tdKey)) {
    return false;
  }
  nextTurnDayCounted[tdKey] = true;
  const prevDay = getOwn(nextByDay, dayKey) ?? createZeroDayEntry();
  nextByDay[dayKey] = {
    ...prevDay,
    turns: prevDay.turns + 1,
  };
  return true;
}

function buildModelRefObj(provider, model, reasoningEffort, reasoningEffortDefaulted = false) {
  return {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(reasoningEffortDefaulted ? { reasoningEffortDefaulted: true } : {}),
  };
}

function sameModelRef(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.model === b.model
    && (a.provider || '') === (b.provider || '')
    && (a.reasoningEffort || '') === (b.reasoningEffort || '')
    && Boolean(a.reasoningEffortDefaulted) === Boolean(b.reasoningEffortDefaulted)
  );
}

function applyRequestHeader(state, event) {
  const config = event.data?.header?.config;
  const model = cleanModelName(config?.model);
  if (!model) return state;
  const provider = cleanProviderName(config?.provider);
  const reasoningEffort = normalizeReasoningEffort(config?.reasoningEffort);
  const adapterDefaults = event.data?.header?.adapterDefaults ?? event.data?.adapterDefaults;
  const reasoningEffortDefaulted = adapterDefaults?.reasoningEffort === true;
  const selectedEffort = reasoningEffortDefaulted ? '' : reasoningEffort;

  const nextCurrent = buildModelRefObj(provider, model, reasoningEffort, reasoningEffortDefaulted);
  const sameCurrent = sameModelRef(state.currentModel, nextCurrent);
  const pendingEffort = normalizeReasoningEffort(state.pendingModel?.reasoningEffort);
  const shouldClearPending = Boolean(
    state.pendingModel
    && state.pendingModel.model === model
    && (!state.pendingModel.provider || !provider || state.pendingModel.provider === provider)
    && (pendingEffort === selectedEffort || pendingEffort === reasoningEffort),
  );

  if (sameCurrent && !shouldClearPending) {
    return state;
  }

  return {
    ...state,
    currentModel: sameCurrent ? state.currentModel : nextCurrent,
    pendingModel: shouldClearPending ? null : state.pendingModel,
  };
}

function applyModelSelection(state, event) {
  const model = cleanModelName(event.data?.model);
  if (!model) return state;
  const provider = cleanProviderName(event.data?.provider);
  const reasoningEffort = normalizeReasoningEffort(event.data?.reasoningEffort);

  const nextPending = buildModelRefObj(provider, model, reasoningEffort, false);
  if (sameModelRef(state.pendingModel, nextPending)) {
    return state;
  }

  return {
    ...state,
    pendingModel: nextPending,
  };
}

function applyRetryStarted(state, event) {
  const turn = toOptionalNonNegativeInt(event.data?.turn);
  const step = toOptionalNonNegativeInt(event.data?.step);
  if (
    state.last === null
    || turn === null
    || step === null
    || state.last.turn !== turn
    || state.last.step !== step
  ) {
    return state;
  }

  const eventTimeInt = Math.trunc(toFiniteTimeMs(event.time));
  const turnKey = String(turn);
  const { modelKey, provider, reasoningEffort } = resolveModelContext(state, event.data);
  const dayKey = formatLocalDayKey(event.time, state.createdAt || Date.now());
  const existingTurn = getOwn(state.turns, turnKey)
    ?? createZeroTurnEntry(turn, {
      model: modelKey,
      provider,
      reasoningEffort,
      dayKey,
      startedAt: eventTimeInt,
      endedAt: eventTimeInt,
    });

  const nextTurns = {
    ...state.turns,
    [turnKey]: {
      ...existingTurn,
      retries: existingTurn.retries + 1,
    },
  };
  const removedTurns = trimTurnsMap(nextTurns, turnKey);
  const nextTurnDayCounted = pruneTurnDayCounted(state.turnDayCounted, removedTurns);

  return {
    ...state,
    turns: nextTurns,
    turnDayCounted: nextTurnDayCounted,
    last: null,
    lastActivityAt: Math.max(state.lastActivityAt || 0, eventTimeInt),
  };
}

function applyStepStart(state, event) {
  const turn = toOptionalNonNegativeInt(event.data?.turn);
  const step = toOptionalNonNegativeInt(event.data?.step);
  if (turn === null || step === null) return state;

  const eventTimeMs = toFiniteTimeMs(event.time);
  const eventTimeInt = Math.trunc(eventTimeMs);
  const dayKey = formatLocalDayKey(event.time, state.createdAt || Date.now());
  const { modelKey, provider, reasoningEffort } = resolveModelContext(state, event.data);
  const turnKey = String(turn);

  const existingTurn = getOwn(state.turns, turnKey);
  const nextTurnEntry = existingTurn
    ? ((existingTurn.startedAt > 0 || eventTimeInt <= 0) && (!reasoningEffort || existingTurn.reasoningEffort)
      ? existingTurn
      : {
          ...existingTurn,
          startedAt: existingTurn.startedAt > 0 ? existingTurn.startedAt : eventTimeInt,
          reasoningEffort: existingTurn.reasoningEffort || reasoningEffort,
        })
    : createZeroTurnEntry(turn, {
        model: modelKey,
        provider,
        reasoningEffort,
        dayKey,
        startedAt: eventTimeInt,
        endedAt: eventTimeInt,
      });

  let nextTurns = state.turns;
  let removedTurns = [];
  if (nextTurnEntry !== existingTurn) {
    nextTurns = { ...state.turns, [turnKey]: nextTurnEntry };
    removedTurns = trimTurnsMap(nextTurns, turnKey);
  }

  const tdKey = `${dayKey}:${turn}`;
  let nextByDay = state.byDay;
  let nextTurnDayCounted = state.turnDayCounted;
  let nextLast = state.last;
  if (!FORBIDDEN_KEYS.has(tdKey) && !getOwn(state.turnDayCounted, tdKey)) {
    nextByDay = { ...state.byDay };
    nextTurnDayCounted = { ...state.turnDayCounted };
    ensureTurnDayCounted(nextByDay, nextTurnDayCounted, dayKey, turn);
    ({ last: nextLast } = trimByDayMap(nextByDay, dayKey, nextLast));
  }
  if (removedTurns.length > 0) {
    nextTurnDayCounted = pruneTurnDayCounted(nextTurnDayCounted, removedTurns);
  }

  return {
    ...state,
    byDay: nextByDay,
    turns: nextTurns,
    last: nextLast,
    turnDayCounted: nextTurnDayCounted,
    lastTurn: state.lastTurn === null ? turn : Math.max(state.lastTurn, turn),
    lastActivityAt: Math.max(state.lastActivityAt || 0, eventTimeInt),
    openStep: {
      turn,
      step,
      startTime: eventTimeMs,
      firstTokenTime: null,
    },
  };
}

function applyAssistantEvent(state, event) {
  const isMessage = event.type === 'assistant/message';
  const rawTurn = toOptionalNonNegativeInt(event.data?.turn);
  const rawStep = toOptionalNonNegativeInt(event.data?.step);
  const turn = rawTurn ?? state.openStep?.turn ?? state.lastTurn ?? null;
  const step = rawStep ?? state.openStep?.step ?? null;

  const streamFirstToken = extractFirstTokenTime(event.data?.stream);
  const matchesOpenStep = Boolean(
    state.openStep
    && turn !== null
    && step !== null
    && state.openStep.turn === turn
    && state.openStep.step === step,
  );

  let nextOpenStep = state.openStep;
  let openStepChanged = false;
  let effectiveFirstToken = matchesOpenStep ? state.openStep.firstTokenTime : null;

  if (matchesOpenStep) {
    if (effectiveFirstToken === null && streamFirstToken !== null) {
      effectiveFirstToken = streamFirstToken;
      if (!isMessage) {
        nextOpenStep = { ...state.openStep, firstTokenTime: streamFirstToken };
        openStepChanged = true;
      }
    }
    if (isMessage) {
      nextOpenStep = null;
      openStepChanged = true;
    }
  }

  const usageExtract = extractUsageFromEvent(event);
  const buckets = usageExtract?.buckets ?? null;
  const reasoningTokens = usageExtract?.reasoningTokens ?? 0;
  const stepCompleted = isMessage && matchesOpenStep;

  const previous = (
    buckets
    && state.last !== null
    && turn !== null
    && step !== null
    && state.last.turn === turn
    && state.last.step === step
  ) ? state.last : null;

  const prevReasoning = previous ? toNonNegativeInt(previous.reasoningTokens, 0) : 0;
  const prevEffortKey = previous ? normalizeReasoningKey(previous.effortKey) : UNSPECIFIED_REASONING_EFFORT;
  const usageChanged = Boolean(
    buckets && (!previous || !bucketsEqual(previous.buckets, buckets) || prevReasoning !== reasoningTokens),
  );
  const dayKey = formatLocalDayKey(event.time, state.createdAt || Date.now());
  const { modelKey, provider, reasoningEffort, effortKey } = resolveModelContext(state, event.data);
  const needsMigration = Boolean(
    isMessage && previous && (
      previous.dayKey !== dayKey
      || previous.modelKey !== modelKey
      || prevEffortKey !== effortKey
    ),
  );

  if (!usageChanged && !stepCompleted && !openStepChanged && !needsMigration) {
    return state;
  }

  // 仅更新 openStep.firstTokenTime（attempt 阶段暂无 usage 变化）
  if (!usageChanged && !stepCompleted && !needsMigration && openStepChanged) {
    return {
      ...state,
      openStep: nextOpenStep,
    };
  }

  const effectiveTurn = turn ?? 0;
  const effectiveStep = step ?? 0;
  const turnKey = String(effectiveTurn);
  const eventTimeMs = toFiniteTimeMs(event.time);
  const eventTimeInt = Math.trunc(eventTimeMs);

  const nextByDay = { ...state.byDay };
  const nextByModel = { ...state.byModel };
  const nextByReasoning = { ...(state.byReasoning || {}) };
  const nextTurnDayCounted = { ...state.turnDayCounted };
  const existingTurn = getOwn(state.turns, turnKey)
    ?? createZeroTurnEntry(effectiveTurn, {
      model: modelKey,
      provider,
      reasoningEffort,
      dayKey,
      startedAt: eventTimeInt,
      endedAt: eventTimeInt,
    });

  let nextTurn = {
    ...existingTurn,
    model: modelKey !== 'unknown' || existingTurn.model === 'unknown' ? modelKey : existingTurn.model,
    provider: provider || existingTurn.provider,
    reasoningEffort: reasoningEffort || existingTurn.reasoningEffort || '',
    dayKey: dayKey || existingTurn.dayKey,
    startedAt: existingTurn.startedAt > 0 ? existingTurn.startedAt : eventTimeInt,
    endedAt: Math.max(existingTurn.endedAt || 0, eventTimeInt),
  };

  let nextTotals = state.totals;
  let nextReasoningTotal = toNonNegativeInt(state.reasoningTokens, 0);
  let nextLast = state.last;
  let effectiveModelKey = modelKey;
  let effectiveEffortKey = effortKey;

  if (usageChanged && buckets) {
    const prevBuckets = previous?.buckets ?? null;
    nextTotals = replaceBuckets(state.totals, prevBuckets, buckets);
    nextReasoningTotal = Math.min(
      replaceReasoningTokens(nextReasoningTotal, prevReasoning, reasoningTokens),
      nextTotals.outputTokens,
    );
    const updatedTurnBuckets = replaceBuckets(nextTurn, prevBuckets, buckets);
    nextTurn = {
      ...nextTurn,
      ...updatedTurnBuckets,
      reasoningTokens: Math.min(
        replaceReasoningTokens(nextTurn.reasoningTokens, prevReasoning, reasoningTokens),
        updatedTurnBuckets.outputTokens,
      ),
    };

    if (previous && previous.dayKey !== dayKey) {
      const prevDayEntry = getOwn(nextByDay, previous.dayKey) ?? createZeroDayEntry();
      const deductedDay = {
        ...prevDayEntry,
        ...replaceBuckets(prevDayEntry, prevBuckets, createZeroBuckets()),
        reasoningTokens: replaceReasoningTokens(prevDayEntry.reasoningTokens, prevReasoning, 0),
      };
      if (isZeroDayEntry(deductedDay)) {
        delete nextByDay[previous.dayKey];
      } else {
        nextByDay[previous.dayKey] = deductedDay;
      }
      const curDayEntry = getOwn(nextByDay, dayKey) ?? createZeroDayEntry();
      const addedDayBuckets = replaceBuckets(curDayEntry, null, buckets);
      nextByDay[dayKey] = {
        ...curDayEntry,
        ...addedDayBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curDayEntry.reasoningTokens, 0, reasoningTokens),
          addedDayBuckets.outputTokens,
        ),
      };
    } else {
      const curDayEntry = getOwn(nextByDay, dayKey) ?? createZeroDayEntry();
      const updDayBuckets = replaceBuckets(curDayEntry, prevBuckets, buckets);
      nextByDay[dayKey] = {
        ...curDayEntry,
        ...updDayBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curDayEntry.reasoningTokens, prevReasoning, reasoningTokens),
          updDayBuckets.outputTokens,
        ),
      };
    }

    if (previous && prevEffortKey !== effortKey) {
      const prevREntry = getOwn(nextByReasoning, prevEffortKey) ?? createZeroReasoningEntry();
      const deductedR = {
        ...prevREntry,
        ...replaceBuckets(prevREntry, prevBuckets, createZeroBuckets()),
        reasoningTokens: replaceReasoningTokens(prevREntry.reasoningTokens, prevReasoning, 0),
      };
      if (isZeroReasoningEntry(deductedR)) {
        delete nextByReasoning[prevEffortKey];
      } else {
        nextByReasoning[prevEffortKey] = deductedR;
      }
      effectiveEffortKey = resolveCappedReasoningKey(nextByReasoning, effortKey);
      const curREntry = getOwn(nextByReasoning, effectiveEffortKey) ?? createZeroReasoningEntry();
      const addedRBuckets = replaceBuckets(curREntry, null, buckets);
      nextByReasoning[effectiveEffortKey] = {
        ...curREntry,
        ...addedRBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curREntry.reasoningTokens, 0, reasoningTokens),
          addedRBuckets.outputTokens,
        ),
      };
    } else {
      effectiveEffortKey = resolveCappedReasoningKey(nextByReasoning, effortKey);
      const curREntry = getOwn(nextByReasoning, effectiveEffortKey) ?? createZeroReasoningEntry();
      const updRBuckets = replaceBuckets(curREntry, prevBuckets, buckets);
      nextByReasoning[effectiveEffortKey] = {
        ...curREntry,
        ...updRBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curREntry.reasoningTokens, prevReasoning, reasoningTokens),
          updRBuckets.outputTokens,
        ),
      };
    }

    if (previous && previous.modelKey !== modelKey) {
      const prevModelEntry = getOwn(nextByModel, previous.modelKey) ?? createZeroModelEntry();
      const deductedModel = {
        ...prevModelEntry,
        ...replaceBuckets(prevModelEntry, prevBuckets, createZeroBuckets()),
        reasoningTokens: replaceReasoningTokens(prevModelEntry.reasoningTokens, prevReasoning, 0),
        reasoningEfforts: deductReasoningSubMap(prevModelEntry.reasoningEfforts, prevEffortKey, prevBuckets, prevReasoning),
      };
      if (isZeroModelEntry(deductedModel)) {
        delete nextByModel[previous.modelKey];
      } else {
        nextByModel[previous.modelKey] = deductedModel;
      }
      effectiveModelKey = resolveCappedModelKey(nextByModel, modelKey);
      const curModelEntry = getOwn(nextByModel, effectiveModelKey) ?? createZeroModelEntry(provider);
      const addedModelBuckets = replaceBuckets(curModelEntry, null, buckets);
      const subRes = upsertReasoningSubMap(
        curModelEntry.reasoningEfforts,
        effectiveEffortKey,
        null,
        0,
        buckets,
        reasoningTokens,
      );
      nextByModel[effectiveModelKey] = {
        ...curModelEntry,
        provider: curModelEntry.provider || provider,
        ...addedModelBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curModelEntry.reasoningTokens, 0, reasoningTokens),
          addedModelBuckets.outputTokens,
        ),
        reasoningEfforts: subRes.map,
      };
    } else {
      effectiveModelKey = resolveCappedModelKey(nextByModel, modelKey);
      const curModelEntry = getOwn(nextByModel, effectiveModelKey) ?? createZeroModelEntry(provider);
      const updModelBuckets = replaceBuckets(curModelEntry, prevBuckets, buckets);
      let nextSubMap = curModelEntry.reasoningEfforts;
      if (previous && prevEffortKey !== effectiveEffortKey) {
        nextSubMap = deductReasoningSubMap(nextSubMap, prevEffortKey, prevBuckets, prevReasoning);
        nextSubMap = upsertReasoningSubMap(nextSubMap, effectiveEffortKey, null, 0, buckets, reasoningTokens).map;
      } else {
        nextSubMap = upsertReasoningSubMap(
          nextSubMap,
          effectiveEffortKey,
          prevBuckets,
          prevReasoning,
          buckets,
          reasoningTokens,
        ).map;
      }
      nextByModel[effectiveModelKey] = {
        ...curModelEntry,
        provider: curModelEntry.provider || provider,
        ...updModelBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curModelEntry.reasoningTokens, prevReasoning, reasoningTokens),
          updModelBuckets.outputTokens,
        ),
        reasoningEfforts: nextSubMap,
      };
    }

    nextLast = (turn !== null && step !== null)
      ? {
          turn,
          step,
          buckets,
          reasoningTokens,
          dayKey,
          modelKey: effectiveModelKey,
          effortKey: effectiveEffortKey,
        }
      : null;
  } else if (
    previous
    && (stepCompleted || isMessage)
    && (previous.dayKey !== dayKey || previous.modelKey !== modelKey || prevEffortKey !== effortKey)
  ) {
    // 若 usage 样本完全一致但 assistant/message 归属到了新日期、更精确的模型名或推理档位，仍保持五方恒等
    if (previous.dayKey !== dayKey) {
      const prevDayEntry = getOwn(nextByDay, previous.dayKey) ?? createZeroDayEntry();
      const deductedDay = {
        ...prevDayEntry,
        ...replaceBuckets(prevDayEntry, previous.buckets, createZeroBuckets()),
        reasoningTokens: replaceReasoningTokens(prevDayEntry.reasoningTokens, prevReasoning, 0),
      };
      if (isZeroDayEntry(deductedDay)) {
        delete nextByDay[previous.dayKey];
      } else {
        nextByDay[previous.dayKey] = deductedDay;
      }
      const curDayEntry = getOwn(nextByDay, dayKey) ?? createZeroDayEntry();
      const addedDayBuckets = replaceBuckets(curDayEntry, null, previous.buckets);
      nextByDay[dayKey] = {
        ...curDayEntry,
        ...addedDayBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curDayEntry.reasoningTokens, 0, prevReasoning),
          addedDayBuckets.outputTokens,
        ),
      };
    }
    if (prevEffortKey !== effortKey) {
      const prevREntry = getOwn(nextByReasoning, prevEffortKey) ?? createZeroReasoningEntry();
      const deductedR = {
        ...prevREntry,
        ...replaceBuckets(prevREntry, previous.buckets, createZeroBuckets()),
        reasoningTokens: replaceReasoningTokens(prevREntry.reasoningTokens, prevReasoning, 0),
      };
      if (isZeroReasoningEntry(deductedR)) {
        delete nextByReasoning[prevEffortKey];
      } else {
        nextByReasoning[prevEffortKey] = deductedR;
      }
      effectiveEffortKey = resolveCappedReasoningKey(nextByReasoning, effortKey);
      const curREntry = getOwn(nextByReasoning, effectiveEffortKey) ?? createZeroReasoningEntry();
      const addedRBuckets = replaceBuckets(curREntry, null, previous.buckets);
      nextByReasoning[effectiveEffortKey] = {
        ...curREntry,
        ...addedRBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curREntry.reasoningTokens, 0, prevReasoning),
          addedRBuckets.outputTokens,
        ),
      };
    } else {
      effectiveEffortKey = resolveCappedReasoningKey(nextByReasoning, effortKey);
    }
    if (previous.modelKey !== modelKey) {
      const prevModelEntry = getOwn(nextByModel, previous.modelKey) ?? createZeroModelEntry();
      const deductedModel = {
        ...prevModelEntry,
        ...replaceBuckets(prevModelEntry, previous.buckets, createZeroBuckets()),
        reasoningTokens: replaceReasoningTokens(prevModelEntry.reasoningTokens, prevReasoning, 0),
        reasoningEfforts: deductReasoningSubMap(prevModelEntry.reasoningEfforts, prevEffortKey, previous.buckets, prevReasoning),
      };
      if (isZeroModelEntry(deductedModel)) {
        delete nextByModel[previous.modelKey];
      } else {
        nextByModel[previous.modelKey] = deductedModel;
      }
      effectiveModelKey = resolveCappedModelKey(nextByModel, modelKey);
      const curModelEntry = getOwn(nextByModel, effectiveModelKey) ?? createZeroModelEntry(provider);
      const addedModelBuckets = replaceBuckets(curModelEntry, null, previous.buckets);
      const subRes = upsertReasoningSubMap(
        curModelEntry.reasoningEfforts,
        effectiveEffortKey,
        null,
        0,
        previous.buckets,
        prevReasoning,
      );
      nextByModel[effectiveModelKey] = {
        ...curModelEntry,
        provider: curModelEntry.provider || provider,
        ...addedModelBuckets,
        reasoningTokens: Math.min(
          replaceReasoningTokens(curModelEntry.reasoningTokens, 0, prevReasoning),
          addedModelBuckets.outputTokens,
        ),
        reasoningEfforts: subRes.map,
      };
    } else {
      effectiveModelKey = resolveCappedModelKey(nextByModel, modelKey);
      if (prevEffortKey !== effectiveEffortKey) {
        const curModelEntry = getOwn(nextByModel, effectiveModelKey) ?? createZeroModelEntry(provider);
        let nextSubMap = deductReasoningSubMap(curModelEntry.reasoningEfforts, prevEffortKey, previous.buckets, prevReasoning);
        nextSubMap = upsertReasoningSubMap(
          nextSubMap,
          effectiveEffortKey,
          null,
          0,
          previous.buckets,
          prevReasoning,
        ).map;
        nextByModel[effectiveModelKey] = {
          ...curModelEntry,
          reasoningEfforts: nextSubMap,
        };
      }
    }
    nextLast = { ...previous, dayKey, modelKey: effectiveModelKey, effortKey: effectiveEffortKey };
  } else {
    effectiveModelKey = resolveCappedModelKey(nextByModel, modelKey);
    effectiveEffortKey = resolveCappedReasoningKey(nextByReasoning, effortKey);
  }

  ensureTurnDayCounted(nextByDay, nextTurnDayCounted, dayKey, effectiveTurn);

  if (stepCompleted) {
    const startTime = state.openStep.startTime || 0;
    const stepLlmMs = startTime > 0 && eventTimeMs > 0 ? Math.max(0, eventTimeMs - startTime) : 0;
    let stepTtftMs = 0;
    let stepTtftSteps = 0;
    let stepDecodeMs = 0;
    let stepDecodeTokens = 0;

    if (effectiveFirstToken !== null && startTime > 0) {
      stepTtftMs = Math.min(stepLlmMs, Math.max(0, effectiveFirstToken - startTime));
      stepTtftSteps = 1;
      stepDecodeMs = Math.max(0, stepLlmMs - stepTtftMs);
      const stepOutTokens = buckets
        ? buckets.outputTokens
        : (state.last && state.last.turn === effectiveTurn && state.last.step === effectiveStep
          ? state.last.buckets.outputTokens
          : 0);
      stepDecodeTokens = stepOutTokens;
    }

    nextTurn = {
      ...nextTurn,
      steps: nextTurn.steps + 1,
      llmMs: nextTurn.llmMs + stepLlmMs,
      ttftMs: nextTurn.ttftMs + stepTtftMs,
      ttftSteps: nextTurn.ttftSteps + stepTtftSteps,
      decodeMs: nextTurn.decodeMs + stepDecodeMs,
      decodeTokens: nextTurn.decodeTokens + stepDecodeTokens,
    };

    const curDayEntry = getOwn(nextByDay, dayKey) ?? createZeroDayEntry();
    nextByDay[dayKey] = {
      ...curDayEntry,
      steps: curDayEntry.steps + 1,
      llmMs: curDayEntry.llmMs + stepLlmMs,
    };

    const curREntry = getOwn(nextByReasoning, effectiveEffortKey) ?? createZeroReasoningEntry();
    nextByReasoning[effectiveEffortKey] = {
      ...curREntry,
      steps: curREntry.steps + 1,
      llmMs: curREntry.llmMs + stepLlmMs,
    };

    const curModelEntry = getOwn(nextByModel, effectiveModelKey) ?? createZeroModelEntry(provider);
    const subStep = upsertReasoningSubMap(
      curModelEntry.reasoningEfforts,
      effectiveEffortKey,
      null,
      0,
      null,
      0,
      { stepDelta: 1, llmDelta: stepLlmMs },
    );
    nextByModel[effectiveModelKey] = {
      ...curModelEntry,
      provider: curModelEntry.provider || provider,
      steps: curModelEntry.steps + 1,
      llmMs: curModelEntry.llmMs + stepLlmMs,
      reasoningEfforts: subStep.map,
    };
  }

  ({ last: nextLast } = trimByDayMap(nextByDay, dayKey, nextLast));
  const nextTurns = { ...state.turns, [turnKey]: nextTurn };
  const removedTurns = trimTurnsMap(nextTurns, turnKey);
  const prunedTurnDayCounted = pruneTurnDayCounted(nextTurnDayCounted, removedTurns);

  return {
    ...state,
    totals: nextTotals,
    reasoningTokens: nextReasoningTotal,
    byDay: nextByDay,
    byModel: nextByModel,
    byReasoning: nextByReasoning,
    turns: nextTurns,
    lastTurn: state.lastTurn === null ? effectiveTurn : Math.max(state.lastTurn, effectiveTurn),
    lastActivityAt: Math.max(state.lastActivityAt || 0, eventTimeInt),
    last: nextLast,
    openStep: nextOpenStep,
    turnDayCounted: prunedTurnDayCounted,
  };
}

function applyToolCall(state, event) {
  const callId = event.data?.callId ?? event.data?.id ?? event.data?.toolCallId;
  if (typeof callId !== 'string' || !callId || FORBIDDEN_KEYS.has(callId)) {
    return state;
  }
  const turn = toOptionalNonNegativeInt(event.data?.turn) ?? state.openStep?.turn ?? state.lastTurn ?? 0;
  const timeMs = toFiniteTimeMs(event.time);
  const timeInt = Math.trunc(timeMs);

  const nextPendingCalls = {
    ...state.pendingCalls,
    [callId]: { turn, time: timeMs },
  };
  const pendingKeys = Object.keys(nextPendingCalls);
  if (pendingKeys.length > MAX_PENDING_CALLS) {
    const evictable = pendingKeys.filter((k) => k !== callId);
    evictable.sort((a, b) => {
      const ta = Number(nextPendingCalls[a]?.time) || 0;
      const tb = Number(nextPendingCalls[b]?.time) || 0;
      return (ta - tb) || a.localeCompare(b);
    });
    const excess = pendingKeys.length - MAX_PENDING_CALLS;
    for (let i = 0; i < excess && i < evictable.length; i += 1) {
      delete nextPendingCalls[evictable[i]];
    }
  }

  return {
    ...state,
    lastActivityAt: Math.max(state.lastActivityAt || 0, timeInt),
    pendingCalls: nextPendingCalls,
  };
}

function applyToolResult(state, event) {
  const callId = event.data?.callId ?? event.data?.id ?? event.data?.toolCallId;
  if (
    typeof callId !== 'string'
    || !callId
    || FORBIDDEN_KEYS.has(callId)
    || !Object.hasOwn(state.pendingCalls, callId)
  ) {
    return state;
  }

  const start = state.pendingCalls[callId];
  const nextPendingCalls = { ...state.pendingCalls };
  delete nextPendingCalls[callId];

  const eventTimeMs = toFiniteTimeMs(event.time);
  const eventTimeInt = Math.trunc(eventTimeMs);
  const startTimeMs = Number(start?.time) || 0;
  const deltaToolMs = startTimeMs > 0 && eventTimeMs > 0 ? Math.max(0, eventTimeMs - startTimeMs) : 0;
  const turn = toOptionalNonNegativeInt(event.data?.turn) ?? toNonNegativeInt(start?.turn, 0);
  const turnKey = String(turn);
  const dayKey = formatLocalDayKey(event.time, state.createdAt || Date.now());

  const existingTurn = getOwn(state.turns, turnKey);
  const fallbackModel = resolveModelContext(state, event.data);
  const turnModel = existingTurn?.model && existingTurn.model !== 'unknown'
    ? existingTurn.model
    : fallbackModel.modelKey;
  const turnProvider = existingTurn?.provider || fallbackModel.provider;
  const turnEffort = existingTurn?.reasoningEffort || fallbackModel.reasoningEffort || '';
  const turnEffortKey = turnEffort || UNSPECIFIED_REASONING_EFFORT;

  const baseTurn = existingTurn ?? createZeroTurnEntry(turn, {
    model: turnModel,
    provider: turnProvider,
    reasoningEffort: turnEffort,
    dayKey,
    startedAt: Math.trunc(startTimeMs) || eventTimeInt,
    endedAt: eventTimeInt,
  });

  const nextTurns = {
    ...state.turns,
    [turnKey]: {
      ...baseTurn,
      toolMs: baseTurn.toolMs + deltaToolMs,
      endedAt: Math.max(baseTurn.endedAt || 0, eventTimeInt),
    },
  };
  const removedTurns = trimTurnsMap(nextTurns, turnKey);

  const nextByDay = { ...state.byDay };
  const nextTurnDayCounted = { ...state.turnDayCounted };
  ensureTurnDayCounted(nextByDay, nextTurnDayCounted, dayKey, turn);
  const curDayEntry = getOwn(nextByDay, dayKey) ?? createZeroDayEntry();
  nextByDay[dayKey] = {
    ...curDayEntry,
    toolMs: curDayEntry.toolMs + deltaToolMs,
  };
  const { last: nextLast } = trimByDayMap(nextByDay, dayKey, state.last);
  const prunedTurnDayCounted = pruneTurnDayCounted(nextTurnDayCounted, removedTurns);

  const prevByReasoning = state.byReasoning || {};
  const cappedToolEffort = resolveCappedReasoningKey(prevByReasoning, turnEffortKey);
  const curREntry = getOwn(prevByReasoning, cappedToolEffort) ?? createZeroReasoningEntry();
  const nextByReasoning = {
    ...prevByReasoning,
    [cappedToolEffort]: {
      ...curREntry,
      toolMs: curREntry.toolMs + deltaToolMs,
    },
  };

  const cappedToolModel = resolveCappedModelKey(state.byModel, turnModel);
  const curModelEntry = getOwn(state.byModel, cappedToolModel) ?? createZeroModelEntry(turnProvider);
  const subTool = upsertReasoningSubMap(
    curModelEntry.reasoningEfforts,
    cappedToolEffort,
    null,
    0,
    null,
    0,
    { toolDelta: deltaToolMs },
  );
  const nextByModel = {
    ...state.byModel,
    [cappedToolModel]: {
      ...curModelEntry,
      provider: curModelEntry.provider || turnProvider,
      toolMs: curModelEntry.toolMs + deltaToolMs,
      reasoningEfforts: subTool.map,
    },
  };

  return {
    ...state,
    byDay: nextByDay,
    byModel: nextByModel,
    byReasoning: nextByReasoning,
    turns: nextTurns,
    last: nextLast,
    pendingCalls: nextPendingCalls,
    turnDayCounted: prunedTurnDayCounted,
    lastActivityAt: Math.max(state.lastActivityAt || 0, eventTimeInt),
  };
}

function applyTurnOrStepEnd(state, event) {
  const turn = toOptionalNonNegativeInt(event.data?.turn) ?? state.openStep?.turn ?? state.lastTurn;
  const step = toOptionalNonNegativeInt(event.data?.step);
  const eventTimeInt = Math.trunc(toFiniteTimeMs(event.time));

  const shouldCloseOpenStep = Boolean(
    event.type === 'step/end'
    && state.openStep
    && (turn === null || state.openStep.turn === turn)
    && (step === null || state.openStep.step === step),
  );

  const turnKey = turn !== null ? String(turn) : '';
  const existingTurn = turnKey ? (getOwn(state.turns, turnKey) ?? null) : null;
  const turnChanged = Boolean(existingTurn && eventTimeInt > (existingTurn.endedAt || 0));
  const activityChanged = eventTimeInt > (state.lastActivityAt || 0);

  let nextPendingCalls = state.pendingCalls;
  let pendingChanged = false;
  if (event.type === 'turn/end' && turn !== null && isPlainRecord(state.pendingCalls)) {
    for (const [callId, rec] of Object.entries(state.pendingCalls)) {
      if (FORBIDDEN_KEYS.has(callId)) continue;
      if (toNonNegativeInt(rec?.turn, 0) <= turn) {
        if (!pendingChanged) {
          nextPendingCalls = { ...state.pendingCalls };
          pendingChanged = true;
        }
        delete nextPendingCalls[callId];
      }
    }
  }

  if (!shouldCloseOpenStep && !turnChanged && !activityChanged && !pendingChanged) {
    return state;
  }

  const nextTurns = turnChanged
    ? {
        ...state.turns,
        [turnKey]: {
          ...existingTurn,
          endedAt: eventTimeInt,
        },
      }
    : state.turns;

  return {
    ...state,
    turns: nextTurns,
    pendingCalls: nextPendingCalls,
    openStep: shouldCloseOpenStep ? null : state.openStep,
    lastActivityAt: Math.max(state.lastActivityAt || 0, eventTimeInt),
  };
}

function buildModelSelectionViewFromState(currentModel, pendingModel) {
  const lastUsed = currentModel && typeof currentModel.model === 'string' && currentModel.model
    ? {
        provider: currentModel.provider || '',
        model: currentModel.model,
        ...(currentModel.reasoningEffort ? { reasoningEffort: currentModel.reasoningEffort } : {}),
        ...(currentModel.reasoningEffortDefaulted ? { reasoningEffortDefaulted: true } : {}),
      }
    : null;
  const nextSrc = pendingModel ?? currentModel;
  const next = nextSrc && typeof nextSrc.model === 'string' && nextSrc.model
    ? {
        provider: nextSrc.provider || '',
        model: nextSrc.model,
        ...(nextSrc.reasoningEffort ? { reasoningEffort: nextSrc.reasoningEffort } : {}),
        ...(nextSrc === currentModel && currentModel.reasoningEffortDefaulted ? { reasoningEffortDefaulted: true } : {}),
      }
    : null;
  if (!lastUsed && !next) return null;
  return { lastUsed, next };
}

/**
 * 构造 `tiangongUsage` 自定义投影定义，符合 DSH `ProjectionDefinition` 契约。
 */
export function createTiangongUsageProjectionDefinition() {
  const stateViewCache = new WeakMap();
  const turnsViewCache = new WeakMap();

  return {
    key: USAGE_PROJECTION_KEY,
    stateVersion: USAGE_PROJECTION_VERSION,
    stateSchema: TIANGONG_USAGE_STATE_SCHEMA,
    init(header, _inheritedEventCount) {
      const createdAt = toNonNegativeInt(header?.createdAt, 0);
      return {
        createdAt,
        totals: createZeroBuckets(),
        reasoningTokens: 0,
        byDay: {},
        byModel: {},
        byReasoning: {},
        turns: {},
        lastTurn: null,
        lastActivityAt: createdAt,
        last: null,
        openStep: null,
        pendingCalls: {},
        currentModel: null,
        pendingModel: null,
        turnDayCounted: {},
      };
    },
    apply(state, event) {
      if (!state || typeof state !== 'object' || !event || typeof event !== 'object') {
        return state;
      }
      switch (event.type) {
        case 'request/header':
          return applyRequestHeader(state, event);
        case 'model/selection':
          return applyModelSelection(state, event);
        case 'step/start':
          return applyStepStart(state, event);
        case 'assistant/attempt':
        case 'assistant/message':
          return applyAssistantEvent(state, event);
        case 'llm/retry-started':
          return applyRetryStarted(state, event);
        case 'tool/call':
          return applyToolCall(state, event);
        case 'tool/result':
          return applyToolResult(state, event);
        case 'step/end':
        case 'turn/end':
          return applyTurnOrStepEnd(state, event);
        default:
          return state;
      }
    },
    wire: {
      viewSchema: TIANGONG_USAGE_VIEW_SCHEMA,
      summary: false,
      view(state) {
        if (!state || typeof state !== 'object') {
          return {
            totals: createZeroBuckets(),
            reasoningTokens: 0,
            byDay: {},
            byModel: {},
            byReasoning: {},
            turns: {},
            modelSelection: null,
            lastTurn: null,
            lastActivityAt: 0,
          };
        }
        const byState = stateViewCache.get(state);
        if (byState) return byState;

        const stateReasoningTokens = toNonNegativeInt(state.reasoningTokens, 0);
        const stateByReasoning = state.byReasoning || {};

        if (state.turns && typeof state.turns === 'object') {
          const cached = turnsViewCache.get(state.turns);
          if (
            cached
            && cached.view.totals === state.totals
            && cached.view.reasoningTokens === stateReasoningTokens
            && cached.view.byDay === state.byDay
            && cached.view.byModel === state.byModel
            && cached.view.byReasoning === stateByReasoning
            && cached.view.turns === state.turns
            && cached.view.lastTurn === state.lastTurn
            && cached.view.lastActivityAt === state.lastActivityAt
            && cached.currentModel === state.currentModel
            && cached.pendingModel === state.pendingModel
          ) {
            stateViewCache.set(state, cached.view);
            return cached.view;
          }
        }

        const viewObj = {
          totals: state.totals,
          reasoningTokens: stateReasoningTokens,
          byDay: state.byDay,
          byModel: state.byModel,
          byReasoning: stateByReasoning,
          turns: state.turns,
          modelSelection: buildModelSelectionViewFromState(state.currentModel, state.pendingModel),
          lastTurn: state.lastTurn,
          lastActivityAt: state.lastActivityAt,
        };
        stateViewCache.set(state, viewObj);
        if (state.turns && typeof state.turns === 'object') {
          turnsViewCache.set(state.turns, {
            view: viewObj,
            currentModel: state.currentModel,
            pendingModel: state.pendingModel,
          });
        }
        return viewObj;
      },
    },
  };
}

export const tiangongUsageProjectionDefinition = createTiangongUsageProjectionDefinition();

function disposeProjectionHandle(handle) {
  if (!handle) return;
  if (typeof handle === 'function') {
    handle();
  } else if (typeof handle.dispose === 'function') {
    handle.dispose();
  } else if (typeof handle.unregister === 'function') {
    handle.unregister();
  }
}

/**
 * 向 DSH Host `sessionProjections` 服务注册 `tiangongUsage` 投影。
 * 兼容同步返回 disposer 与异步返回 `Promise<ProjectionHandle>`，并在早退清理时自动回收。
 */
export function installTiangongUsageProjection(ctx, options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const logger = safeOptions.logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-usage-proj') : ctx?.logger);
  const sessionProjections = getService(ctx, 'sessionProjections');

  if (!sessionProjections || typeof sessionProjections.register !== 'function') {
    logger?.warn?.('[tiangong-usage] DSH sessionProjections service is unavailable; skipping projection registration.');
    return () => {};
  }

  const definition = safeOptions.definition ?? createTiangongUsageProjectionDefinition();
  let disposed = false;
  let syncHandle = null;

  try {
    const regResult = sessionProjections.register(definition);
    if (regResult && typeof regResult.then === 'function') {
      void regResult
        .then((resolvedHandle) => {
          if (disposed) {
            disposeProjectionHandle(resolvedHandle);
            return;
          }
          syncHandle = resolvedHandle;
        })
        .catch((err) => {
          logger?.warn?.(`[tiangong-usage] Failed to register tiangongUsage projection: ${err?.message ?? err}`);
        });
    } else {
      syncHandle = regResult;
    }
  } catch (err) {
    logger?.warn?.(`[tiangong-usage] sessionProjections.register threw: ${err?.message ?? err}`);
    return () => {};
  }

  return () => {
    if (disposed) return;
    disposed = true;
    const handle = syncHandle;
    syncHandle = null;
    try {
      disposeProjectionHandle(handle);
    } catch {
      // 卸载清理尽力而为
    }
  };
}
