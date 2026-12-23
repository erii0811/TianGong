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
  MAX_PENDING_CALLS,
  MAX_TOOL_RANGES,
  MAX_TOOL_RANGE_TURNS,
  MAX_TURNS_TRACKED,
  TIANGONG_USAGE_STATE_SCHEMA,
  TIANGONG_USAGE_VIEW_SCHEMA,
  UNSPECIFIED_REASONING_EFFORT,
  USAGE_PROJECTION_KEY,
  USAGE_PROJECTION_VERSION,
  bucketsEqual,
  createZeroBuckets,
  formatLocalDayKey,
  normalizeModelKey,
  normalizeReasoningEffort,
  normalizeReasoningKey,
  normalizeReasoningTokens,
  normalizeValidTimestampMs,
  replaceBuckets,
  sumTotalTokens,
} from './types.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) {
    return null;
  }
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 0) return null;
  return num;
}

function toFiniteTimeMs(value) {
  return normalizeValidTimestampMs(value) ?? 0;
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
  const rawReasoning = toOptionalNonNegativeInt(rawUsage.reasoningTokens
    ?? rawUsage.thinkingTokens
    ?? rawUsage.completionTokensDetails?.reasoningTokens
    ?? rawUsage.completion_tokens_details?.reasoning_tokens);
  return {
    buckets: {
      uncachedInputTokens: toNonNegativeInt(rawUsage.inputTokens ?? rawUsage.uncachedInputTokens, 0),
      outputTokens,
      cacheReadTokens: toNonNegativeInt(rawUsage.cacheReadTokens, 0),
      cacheWriteTokens: toNonNegativeInt(rawUsage.cacheWriteTokens, 0),
    },
    reasoningTokens: normalizeReasoningTokens(rawReasoning, outputTokens),
    unknownReasoningSteps: outputTokens > 0 && rawReasoning === null ? 1 : 0,
    hasOutput: toOptionalNonNegativeInt(rawUsage.outputTokens) !== null,
  };
}

function hasFragment(value) {
  return typeof value === 'string' && value.length > 0;
}

// DSH 的 dt 记录相邻片段的时间差。只读到首个非空片段，避免展开或拼接模型输出。
function extractFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return null;
  for (const record of stream) {
    if (!isPlainRecord(record)) continue;
    if (record.type === 'chunk') {
      const chunk = record.chunk;
      const time = normalizeValidTimestampMs(record.time ?? record.firstTime);
      if (!chunk || time === null) continue;
      if (chunk.type === 'tool-call-delta') {
        if (hasFragment(chunk.name) || hasFragment(chunk.argumentsDelta ?? chunk.delta)) return time;
      } else if (['text-delta', 'reasoning-delta', 'text', 'reasoning'].includes(chunk.type)
        && hasFragment(chunk.text ?? chunk.delta)) {
        return time;
      }
      continue;
    }

    const tool = record.type === 'tool-call-chunks';
    if (!tool && record.type !== 'text-chunks' && record.type !== 'reasoning-chunks') continue;
    const members = tool ? record.args : record.texts;
    if (!Array.isArray(members) || !members.length || !Array.isArray(record.dt)
      || record.dt.length !== members.length - 1 || !Number.isSafeInteger(record.time0)) continue;
    let time = normalizeValidTimestampMs(record.time0);
    if (time === null) continue;
    if (tool && hasFragment(record.name)) return time;
    for (let i = 0; i < members.length; i += 1) {
      if (i > 0) {
        const gap = record.dt[i - 1];
        if (!Number.isSafeInteger(gap)) break;
        time += gap;
        if (!Number.isSafeInteger(time) || normalizeValidTimestampMs(time) === null) break;
      }
      if (hasFragment(members[i])) return time;
    }
  }
  return null;
}

function createZeroReasoningEntry() {
  return {
    ...createZeroBuckets(),
    reasoningTokens: 0,
    unknownReasoningSteps: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
  };
}

function createZeroDayEntry() {
  return { ...createZeroReasoningEntry(), turns: 0, byModel: {} };
}

function createZeroModelEntry(provider = '') {
  return { ...createZeroReasoningEntry(), provider: cleanProviderName(provider), reasoningEfforts: {} };
}

function createZeroTurnEntry(
  turn,
  { model = 'unknown', provider = '', reasoningEffort = '', dayKey = '', startedAt = 0, endedAt = 0 } = {},
) {
  return {
    turn,
    ...createZeroReasoningEntry(),
    toolUnionMs: 0,
    retries: 0,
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

function isEmptyEntry(entry) {
  return sumTotalTokens(entry) === 0
    && !entry.unknownReasoningSteps && !entry.steps && !entry.llmMs && !entry.toolMs && !entry.turns;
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

// 同一份样本同时更新全局、日、模型、档位及交叉桶。替换时先按旧归属撤销，再按新归属加入。
function adjustMetrics(entry, sample, sign) {
  const result = { ...entry };
  if (sample.buckets) {
    const buckets = sign > 0
      ? replaceBuckets(entry, null, sample.buckets)
      : replaceBuckets(entry, sample.buckets, createZeroBuckets());
    Object.assign(result, buckets);
  }
  for (const key of ['reasoningTokens', 'unknownReasoningSteps', 'steps', 'llmMs', 'toolMs']) {
    result[key] = Math.max(0, (entry[key] ?? 0) + sign * (sample[key] ?? 0));
  }
  result.reasoningTokens = Math.min(result.reasoningTokens, result.outputTokens);
  return result;
}

function updateMapEntry(map, key, value, sign) {
  if (sign < 0 && isEmptyEntry(value)) delete map[key];
  else map[key] = value;
}

function adjustEffort(map, sample, sign) {
  const key = sample.effortKey;
  const entry = getOwn(map, key) ?? createZeroReasoningEntry();
  updateMapEntry(map, key, adjustMetrics(entry, sample, sign), sign);
}

function adjustModel(map, sample, sign) {
  const key = sample.modelKey;
  const entry = getOwn(map, key) ?? createZeroModelEntry(sample.provider);
  const next = adjustMetrics(entry, sample, sign);
  next.provider = entry.provider || sample.provider || '';
  next.reasoningEfforts = { ...entry.reasoningEfforts };
  adjustEffort(next.reasoningEfforts, sample, sign);
  updateMapEntry(map, key, next, sign);
}

function copyBreakdowns(state) {
  return {
    byDay: { ...state.byDay },
    byModel: { ...state.byModel },
    byReasoning: { ...state.byReasoning },
  };
}

function adjustBreakdowns({ byDay, byModel, byReasoning }, sample, sign) {
  adjustModel(byModel, sample, sign);
  adjustEffort(byReasoning, sample, sign);
  const day = getOwn(byDay, sample.dayKey) ?? createZeroDayEntry();
  const next = adjustMetrics(day, sample, sign);
  next.byModel = { ...day.byModel };
  adjustModel(next.byModel, sample, sign);
  updateMapEntry(byDay, sample.dayKey, next, sign);
}

function mergeDayEntries(target, source) {
  const next = adjustMetrics(target, { ...source, buckets: source }, 1);
  next.turns = target.turns + source.turns;
  next.byModel = { ...target.byModel };
  for (const [modelKey, model] of Object.entries(source.byModel ?? {})) {
    const current = getOwn(next.byModel, modelKey) ?? createZeroModelEntry(model.provider);
    const merged = adjustMetrics(current, { ...model, buckets: model }, 1);
    merged.reasoningEfforts = { ...current.reasoningEfforts };
    for (const [effortKey, effort] of Object.entries(model.reasoningEfforts ?? {})) {
      adjustEffort(merged.reasoningEfforts, { ...effort, effortKey, buckets: effort }, 1);
    }
    next.byModel[modelKey] = merged;
  }
  return next;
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
  const pendingModel = state.pendingModel;
  const turn = toOptionalNonNegativeInt(eventData?.turn) ?? state.openStep?.turn ?? state.lastTurn;
  // 缺少请求头的旧记录可能只在 step/start 或 attempt 提供模型。
  const currentModel = state.currentModel ?? (pendingModel ? null : getOwn(state.turns, String(turn)));

  const rawModel = dataModel || currentModel?.model || pendingModel?.model || '';
  const rawProvider = dataModel
    ? (dataProvider || (dataModel === currentModel?.model ? currentModel.provider : ''))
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
  if (turn === null || step === null) return state;
  const matchingSample = state.last?.turn === turn && state.last.step === step;
  const open = state.openStep;
  const matchingStep = open?.turn === turn && open.step === step;
  const retryTime = normalizeValidTimestampMs(event.time);
  if (!matchingSample && (!matchingStep || open.retryTime === retryTime)) return state;

  const eventTimeInt = Math.trunc(toFiniteTimeMs(event.time));
  const turnKey = String(turn);
  const { modelKey, provider, reasoningEffort } = resolveModelContext(state, event.data);
  const dayKey = formatLocalDayKey(event.time, state.createdAt || 1);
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
    last: matchingSample ? null : state.last,
    // 重试开启新的计费样本，但首次输出时间属于整步，跨尝试保留。
    openStep: matchingStep ? { ...open, retryTime } : open,
    lastActivityAt: Math.max(state.lastActivityAt || 0, eventTimeInt),
  };
}

function applyStepStart(state, event) {
  const turn = toOptionalNonNegativeInt(event.data?.turn);
  const step = toOptionalNonNegativeInt(event.data?.step);
  if (turn === null || step === null) return state;
  if (state.openStep?.turn === turn && state.openStep.step === step) return state;
  if (state.last?.completed && state.last.turn === turn && state.last.step === step) return state;

  const eventTimeMs = toFiniteTimeMs(event.time);
  const eventTimeInt = Math.trunc(eventTimeMs);
  const dayKey = formatLocalDayKey(event.time, state.createdAt || 1);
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
      retryTime: null,
    },
  };
}

function bucketContext(state, context, dayKey) {
  return {
    dayKey,
    modelKey: resolveCappedModelKey(state.byModel, context.modelKey),
    effortKey: resolveCappedReasoningKey(state.byReasoning, context.effortKey),
    provider: context.provider,
  };
}

function applyAssistantEvent(state, event) {
  const isMessage = event.type === 'assistant/message';
  const turn = toOptionalNonNegativeInt(event.data?.turn) ?? state.openStep?.turn ?? state.lastTurn;
  const step = toOptionalNonNegativeInt(event.data?.step) ?? state.openStep?.step ?? null;
  const open = state.openStep?.turn === turn && state.openStep.step === step ? state.openStep : null;
  const completed = Boolean(isMessage && open);
  const eventTime = toFiniteTimeMs(event.time);
  const eventTimeInt = Math.trunc(eventTime);
  const first = open ? (open.firstTokenTime ?? extractFirstTokenTime(event.data?.stream)) : null;
  const usage = extractUsageFromEvent(event);
  const previous = state.last?.turn === turn && state.last.step === step ? state.last : null;
  const sample = usage ?? (isMessage ? previous : null);
  const dayKey = formatLocalDayKey(eventTime, state.createdAt || 1);
  const context = resolveModelContext(state, event.data);
  const target = bucketContext(state, context, dayKey);
  const changed = sample && (!previous
    || !bucketsEqual(previous.buckets, sample.buckets)
    || previous.reasoningTokens !== sample.reasoningTokens
    || previous.unknownReasoningSteps !== sample.unknownReasoningSteps
    || previous.dayKey !== dayKey
    || previous.modelKey !== target.modelKey
    || previous.effortKey !== target.effortKey);

  const openStep = completed ? null : (open && open.firstTokenTime !== first
    ? { ...open, firstTokenTime: first } : state.openStep);
  if (!changed && !completed) {
    return openStep === state.openStep ? state : { ...state, openStep };
  }

  const turnNum = turn ?? 0;
  const key = String(turnNum);
  const existing = getOwn(state.turns, key) ?? createZeroTurnEntry(turnNum, {
    model: context.modelKey, provider: context.provider, reasoningEffort: context.reasoningEffort,
    dayKey, startedAt: eventTimeInt, endedAt: eventTimeInt,
  });

  const timed = completed && open.startTime > 0 && eventTime >= open.startTime;
  const llmMs = timed ? eventTime - open.startTime : 0;
  const hasFirstToken = timed && first !== null && first >= open.startTime && first <= eventTime;
  const decode = hasFirstToken && usage?.hasOutput === true;
  const timedUsage = {
    ...target,
    buckets: sample?.buckets ?? null,
    reasoningTokens: sample?.reasoningTokens ?? 0,
    unknownReasoningSteps: sample?.unknownReasoningSteps ?? 0,
    steps: completed || previous?.completed ? 1 : 0,
    llmMs: completed ? llmMs : (previous?.llmMs ?? 0),
  };
  const breakdowns = copyBreakdowns(state);
  let nextTurn = existing;
  if (previous) {
    const prior = { ...previous, steps: previous.completed ? 1 : 0 };
    nextTurn = adjustMetrics(existing, prior, -1);
    adjustBreakdowns(breakdowns, prior, -1);
  }
  nextTurn = adjustMetrics(nextTurn, timedUsage, 1);
  adjustBreakdowns(breakdowns, timedUsage, 1);
  const nextTurnDayCounted = { ...state.turnDayCounted };
  ensureTurnDayCounted(breakdowns.byDay, nextTurnDayCounted, dayKey, turnNum);

  const model = context.modelKey === 'unknown' ? existing.model : context.modelKey;
  nextTurn = {
    ...nextTurn,
    model,
    provider: context.provider || (model === existing.model ? existing.provider : ''),
    reasoningEffort: context.reasoningEffort,
    dayKey,
    startedAt: existing.startedAt || eventTimeInt,
    endedAt: Math.max(existing.endedAt, eventTimeInt),
    ttftMs: existing.ttftMs + (hasFirstToken ? first - open.startTime : 0),
    ttftSteps: existing.ttftSteps + (hasFirstToken ? 1 : 0),
    decodeMs: existing.decodeMs + (decode ? eventTime - first : 0),
    decodeTokens: existing.decodeTokens + (decode ? usage.buckets.outputTokens : 0)
      + (previous?.decoded ? timedUsage.buckets.outputTokens - previous.buckets.outputTokens : 0),
  };

  const turns = { ...state.turns, [key]: nextTurn };
  const removedTurns = trimTurnsMap(turns, key);
  let last = state.last;
  if (sample) {
    last = turn !== null && step !== null ? {
      turn, step,
      buckets: sample.buckets,
      reasoningTokens: timedUsage.reasoningTokens,
      unknownReasoningSteps: timedUsage.unknownReasoningSteps,
      dayKey,
      modelKey: target.modelKey,
      effortKey: target.effortKey,
      completed: timedUsage.steps > 0,
      llmMs: timedUsage.llmMs,
      decoded: decode || previous?.decoded === true,
    } : null;
  }
  ({ last } = trimByDayMap(breakdowns.byDay, dayKey, last));

  const totals = usage ? replaceBuckets(state.totals, previous?.buckets, usage.buckets) : state.totals;
  return {
    ...state,
    ...breakdowns,
    totals,
    reasoningTokens: Math.min(totals.outputTokens, Math.max(0,
      state.reasoningTokens - (previous?.reasoningTokens ?? 0) + timedUsage.reasoningTokens)),
    unknownReasoningSteps: Math.max(0,
      (state.unknownReasoningSteps ?? 0) - (previous?.unknownReasoningSteps ?? 0) + timedUsage.unknownReasoningSteps),
    turns,
    lastTurn: state.lastTurn === null ? turnNum : Math.max(state.lastTurn, turnNum),
    lastActivityAt: Math.max(state.lastActivityAt || 0, eventTimeInt),
    last,
    openStep,
    turnDayCounted: pruneTurnDayCounted(nextTurnDayCounted, removedTurns),
  };
}

function toolCallId(data) {
  const message = data?.message;
  const id = message?.source?.callId ?? message?.source?.toolCallId ?? message?.toolCallId
    ?? data?.callId ?? data?.toolCallId ?? data?.id;
  return typeof id === 'string' && id.trim() && !FORBIDDEN_KEYS.has(id) ? id : null;
}

// 仅保留尚未结束的轮次。丢失配对或时间反向时，不能再将已知部分当作整轮并集。
function retireToolRanges(state, incomplete, through = null) {
  let { turns, toolRanges } = state;
  for (const key of incomplete) {
    const row = getOwn(turns, key);
    if (!row || row.toolUnionMs != null) {
      if (turns === state.turns) turns = { ...turns };
      // 截断历史可能先收到一对反向计时。保留未知标记，不增加步骤和计费。
      turns[key] = { ...(row ?? createZeroTurnEntry(Number(key))), toolUnionMs: null };
      if (!row) {
        const removed = trimTurnsMap(turns, String(key));
        const turnDayCounted = pruneTurnDayCounted(state.turnDayCounted, removed);
        if (turnDayCounted !== state.turnDayCounted) state = { ...state, turnDayCounted };
      }
    }
  }
  for (const key of Object.keys(toolRanges ?? {})) {
    if ((through !== null && Number(key) <= through) || turns[key]?.toolUnionMs == null) {
      if (toolRanges === state.toolRanges) toolRanges = { ...toolRanges };
      delete toolRanges[key];
    }
  }
  return turns === state.turns && toolRanges === state.toolRanges ? state : { ...state, turns, toolRanges };
}

// 结果可乱序到达。只归并本轮已配对的半开区间，绝不从累计时长推算历史并集。
function addToolRange(state, row, start, end) {
  const key = String(row.turn);
  const previous = row.toolUnionMs > 0 ? getOwn(state.toolRanges, key) : undefined;
  if (row.toolUnionMs == null || (row.toolUnionMs > 0 && !previous)) {
    return retireToolRanges(state, [key]);
  }
  if (start === end) return state;
  const ranges = previous?.slice() ?? [];
  let first = 0;
  while (first < ranges.length && ranges[first + 1] < start) first += 2;
  let after = first;
  while (after < ranges.length && ranges[after] <= end) {
    start = Math.min(start, ranges[after]);
    end = Math.max(end, ranges[after + 1]);
    after += 2;
  }
  ranges.splice(first, after - first, start, end);
  if (ranges.length > MAX_TOOL_RANGES * 2) return retireToolRanges(state, [key]);
  let duration = 0;
  for (let i = 0; i < ranges.length; i += 2) duration += ranges[i + 1] - ranges[i];
  const toolRanges = { ...state.toolRanges, [key]: ranges };
  const keys = Object.keys(toolRanges);
  if (keys.length > MAX_TOOL_RANGE_TURNS) {
    const oldest = Math.min(...keys.filter(k => k !== key).map(Number));
    delete toolRanges[oldest];
  }
  // row 是 recordStepOrTool 刚创建的本轮副本，旧状态与已发出的视图均保持不变。
  row.toolUnionMs = duration;
  return { ...state, toolRanges };
}

function applyToolCall(state, event) {
  const callId = toolCallId(event.data);
  if (!callId || Object.hasOwn(state.pendingCalls, callId)) return state;
  const turn = toOptionalNonNegativeInt(event.data?.turn) ?? state.openStep?.turn ?? state.lastTurn ?? 0;
  const step = toOptionalNonNegativeInt(event.data?.step) ?? state.openStep?.step ?? null;
  const timeMs = toFiniteTimeMs(event.time);
  if (!timeMs) return retireToolRanges(state, [turn]);
  const timeInt = Math.trunc(timeMs);

  // 工具在提交时绑定请求的模型和档位，异步返回时可能已经切换模型或跨日。
  const current = resolveModelContext(state, event.data);
  const activeTurn = getOwn(state.turns, String(turn));
  const useTurn = !event.data?.model && activeTurn && activeTurn.model !== 'unknown'
    && (step === null || (state.last?.turn === turn && state.last.step === step));
  const nextPendingCalls = {
    ...state.pendingCalls,
    [callId]: {
      turn, step, time: timeMs,
      model: useTurn ? activeTurn.model : current.modelKey,
      provider: useTurn ? activeTurn.provider : current.provider,
      reasoningEffort: useTurn ? activeTurn.reasoningEffort : current.reasoningEffort,
    },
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
    const incomplete = new Set();
    for (let i = 0; i < excess && i < evictable.length; i += 1) {
      incomplete.add(nextPendingCalls[evictable[i]].turn);
      delete nextPendingCalls[evictable[i]];
    }
    state = retireToolRanges(state, incomplete);
  }

  return {
    ...state,
    lastActivityAt: Math.max(state.lastActivityAt || 0, timeInt),
    pendingCalls: nextPendingCalls,
  };
}

function recordStepOrTool(state, turn, time, context, metrics) {
  const key = String(turn);
  const dayKey = formatLocalDayKey(time, state.createdAt || 1);
  const end = Math.trunc(time);
  const prior = getOwn(state.turns, key) ?? createZeroTurnEntry(turn, {
    model: context.modelKey, provider: context.provider, reasoningEffort: context.reasoningEffort,
    dayKey, startedAt: Math.trunc(context.startTime) || end,
  });
  const next = adjustMetrics(prior, metrics, 1);
  if (metrics.steps) {
    next.model = context.modelKey;
    next.provider = context.provider;
    next.reasoningEffort = context.reasoningEffort;
  } else if (context.startTime > 0) {
    next.startedAt = Math.min(next.startedAt || end, Math.trunc(context.startTime));
  }
  next.endedAt = Math.max(next.endedAt, end);
  const turns = { ...state.turns, [key]: next };
  const removedTurns = trimTurnsMap(turns, key);
  const breakdowns = copyBreakdowns(state);
  adjustBreakdowns(breakdowns, { ...bucketContext(state, context, dayKey), ...metrics }, 1);
  const turnDayCounted = { ...state.turnDayCounted };
  ensureTurnDayCounted(breakdowns.byDay, turnDayCounted, dayKey, turn);
  const { last } = trimByDayMap(breakdowns.byDay, dayKey, state.last);
  const updated = {
    ...state,
    ...breakdowns,
    turns,
    last,
    turnDayCounted: pruneTurnDayCounted(turnDayCounted, removedTurns),
    lastActivityAt: Math.max(state.lastActivityAt, end),
  };
  return metrics.toolMs == null ? updated : addToolRange(updated, next, context.startTime, time);
}

function applyToolResult(state, event) {
  const callId = toolCallId(event.data);
  const start = callId && getOwn(state.pendingCalls, callId);
  if (!start) return state;
  const turn = toOptionalNonNegativeInt(event.data?.turn);
  const step = toOptionalNonNegativeInt(event.data?.step);
  if ((turn !== null && turn !== start.turn)
    || (step !== null && start.step != null && step !== start.step)) return state;

  const pendingCalls = { ...state.pendingCalls };
  delete pendingCalls[callId];
  const end = toFiniteTimeMs(event.time);
  if (!start.time || end < start.time) return retireToolRanges({ ...state, pendingCalls }, [start.turn]);
  const context = {
    modelKey: start.model,
    provider: start.provider,
    reasoningEffort: start.reasoningEffort,
    effortKey: normalizeReasoningKey(start.reasoningEffort),
    startTime: start.time,
  };
  return recordStepOrTool({ ...state, pendingCalls }, start.turn, end, context, { toolMs: end - start.time });
}

function applyTurnOrStepEnd(state, event) {
  const turn = toOptionalNonNegativeInt(event.data?.turn) ?? state.openStep?.turn ?? state.lastTurn;
  const step = toOptionalNonNegativeInt(event.data?.step);
  const time = toFiniteTimeMs(event.time);
  const eventTimeInt = Math.trunc(time);
  const endTurn = event.type === 'turn/end';
  const closes = state.openStep && state.openStep.turn === turn
    && (endTurn || step === null || state.openStep.step === step);

  // 已组装消息的步骤已计入，取消/失败的未组装步骤只按 step/end 记一次，不推算耗时。
  let next = state;
  if (closes && !endTurn) {
    next = recordStepOrTool(state, turn, time, resolveModelContext(state, event.data), { steps: 1 });
  }

  let pendingCalls = state.pendingCalls;
  const incomplete = new Set();
  for (const [id, call] of Object.entries(state.pendingCalls)) {
    if (endTurn ? turn !== null && call.turn <= turn : call.turn === turn && call.step === step) {
      if (pendingCalls === state.pendingCalls) pendingCalls = { ...state.pendingCalls };
      incomplete.add(call.turn);
      delete pendingCalls[id];
    }
  }
  if (incomplete.size || endTurn) next = retireToolRanges(next, incomplete, endTurn ? turn : null);
  let turns = next.turns;
  const existing = getOwn(turns, String(turn));
  if (existing && eventTimeInt > existing.endedAt) {
    turns = { ...turns, [turn]: { ...existing, endedAt: eventTimeInt } };
  }
  if (!closes && next === state && turns === state.turns && pendingCalls === state.pendingCalls
    && eventTimeInt <= state.lastActivityAt) return state;
  return {
    ...next,
    turns,
    pendingCalls,
    openStep: closes ? null : state.openStep,
    lastActivityAt: Math.max(state.lastActivityAt, eventTimeInt),
  };
}

function applyUsageEvent(state, event) {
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
      const createdAt = Math.trunc(toFiniteTimeMs(header?.createdAt));
      return {
        createdAt,
        totals: createZeroBuckets(),
        reasoningTokens: 0,
        unknownReasoningSteps: 0,
        byDay: {},
        byModel: {},
        byReasoning: {},
        turns: {},
        lastTurn: null,
        lastActivityAt: createdAt,
        lastAppliedSeq: null,
        last: null,
        openStep: null,
        pendingCalls: {},
        toolRanges: {},
        currentModel: null,
        pendingModel: null,
        turnDayCounted: {},
      };
    },
    apply(state, event) {
      if (!state || typeof state !== 'object' || !event || typeof event !== 'object') {
        return state;
      }
      const hasSequence = Number.isSafeInteger(event.seq) && event.seq >= 0;
      if (hasSequence && state.lastAppliedSeq != null && event.seq <= state.lastAppliedSeq) return state;
      const next = applyUsageEvent(state, event);
      // 同步重放时按宿主单调 seq 去重，无关事件仍返回原引用，不触发 Wire 刷新。
      return hasSequence && next !== state ? { ...next, lastAppliedSeq: event.seq } : next;
    },
    wire: {
      viewSchema: TIANGONG_USAGE_VIEW_SCHEMA,
      summary: false,
      view(state) {
        if (!state || typeof state !== 'object') {
          return {
            totals: createZeroBuckets(),
            reasoningTokens: 0,
            unknownReasoningSteps: 0,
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
        const unknownReasoningSteps = toNonNegativeInt(state.unknownReasoningSteps);
        const stateByReasoning = state.byReasoning || {};

        if (state.turns && typeof state.turns === 'object') {
          const cached = turnsViewCache.get(state.turns);
          if (
            cached
            && cached.view.totals === state.totals
            && cached.view.reasoningTokens === stateReasoningTokens
            && cached.view.unknownReasoningSteps === unknownReasoningSteps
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
          unknownReasoningSteps,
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
