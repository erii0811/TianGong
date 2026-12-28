/**
 * 天工 DSH（@erii0811/tiangong-dsh）M2 用量与上下文洞察共享契约（Wave 0 冻结）
 * - 纯 JS、零 Node 专属依赖、零第三方依赖，可同时被 Host 与 Client 安全导入。
 * - 定义 `tiangongUsage` 投影状态/视图 Schema、Token 桶算术、本地日期分桶与 `/api/tiangong-dsh/usage` RPC 契约。
 */

import {
  USAGE_PROJECTION_KEY,
  USAGE_PROJECTION_VERSION,
  createSchema,
} from '../shared/constants.mjs';

export { USAGE_PROJECTION_KEY, USAGE_PROJECTION_VERSION };
export const MAX_TOOL_RANGES = 64;
export const MAX_TOOL_RANGE_TURNS = 16;

/** `/api/tiangong-dsh/usage` RPC 方法契约常量 */
export const USAGE_RPC_METHODS = Object.freeze({
  overview: 'usage.overview',
  today: 'usage.today',
  sessionDetail: 'usage.sessionDetail',
  refresh: 'usage.refresh',
  search: 'usage.search',
  balance: 'usage.balance',
});

export const DEFAULT_SESSION_SEARCH_LIMIT = 20;
export const MAX_SESSION_SEARCH_LIMIT = 50;
export const MAX_SESSION_SEARCH_QUERY_CHARS = 300;
export const MAX_SESSION_SEARCH_CURSOR_CHARS = 1024;

/** 支持的时间窗口与排行排序口径 */
export const USAGE_RANGES = Object.freeze(['1d', '7d', '30d', 'all']);
export const USAGE_SORT_KEYS = Object.freeze(['tokens', 'cost', 'recent', 'turns']);

/** 跨会话聚合摘要与热力图固定参数 */
export const HEATMAP_DAYS = 90;
export const USAGE_SUMMARY_SCHEMA_VERSION = 4;
export const MAX_FIRST_PROMPT_CHARS = 240;
export const MAX_TITLE_CHARS = 180;
export const MAX_RANKING_LIMIT = 200;
export const DEFAULT_RANKING_LIMIT = 50;
export const MAX_TURNS_TRACKED = 2000;
export const MAX_BY_DAY_ENTRIES = 730;
export const MAX_BY_MODEL_ENTRIES = 128;
export const MAX_BY_REASONING_ENTRIES = 64;
export const MAX_PENDING_CALLS = 256;
export const UNSPECIFIED_REASONING_EFFORT = 'unspecified';

export const USAGE_ERROR_CODES = Object.freeze({
  VALIDATION: 'tiangong/usage-invalid-argument',
  NOT_FOUND: 'tiangong/usage-session-not-found',
  UNAVAILABLE: 'tiangong/usage-unavailable',
  UNKNOWN_METHOD: 'tiangong/unknown-method',
  CANCELLED: 'tiangong/cancelled',
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const MAX_DAY_TS_MS = 253402300800000; // 9999-12-31T23:59:59Z 附近上界
const INVALID_SESSION_ID_RE = /[\u0000-\u001f\u007f/\\:\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** 校验会话 ID 是否为合法安全的纯标识（拒绝路径遍历、盘符别名、ADS 冒号、控制/Bidi 与原型污染键） */
export function isValidUsageSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) return false;
  if (sessionId === '.' || sessionId === '..' || sessionId.includes('..')) return false;
  if (FORBIDDEN_KEYS.has(sessionId) || INVALID_SESSION_ID_RE.test(sessionId)) return false;
  return true;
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

/** 创建全零 Token 桶（字段名与 DSH 内置 `tokenUsage` 100% 一致） */
export function createZeroBuckets() {
  return {
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

/** 归一化 Token 桶对象 */
export function normalizeTokenBuckets(raw) {
  if (!isPlainRecord(raw)) return createZeroBuckets();
  return {
    uncachedInputTokens: toNonNegativeInt(raw.uncachedInputTokens ?? raw.inputTokens, 0),
    outputTokens: toNonNegativeInt(raw.outputTokens, 0),
    cacheReadTokens: toNonNegativeInt(raw.cacheReadTokens, 0),
    cacheWriteTokens: toNonNegativeInt(raw.cacheWriteTokens, 0),
  };
}

/** 比较两个 Token 桶是否逐字段相等 */
export function bucketsEqual(left, right) {
  if (!left || !right) return false;
  return left.uncachedInputTokens === right.uncachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens;
}

/** 累加两个 Token 桶并返回新对象 */
export function addBuckets(base, delta) {
  const a = base ?? createZeroBuckets();
  const b = delta ?? createZeroBuckets();
  return {
    uncachedInputTokens: Math.max(0, a.uncachedInputTokens + b.uncachedInputTokens),
    outputTokens: Math.max(0, a.outputTokens + b.outputTokens),
    cacheReadTokens: Math.max(0, a.cacheReadTokens + b.cacheReadTokens),
    cacheWriteTokens: Math.max(0, a.cacheWriteTokens + b.cacheWriteTokens),
  };
}

/**
 * 差量替换 Token 桶（对齐 `@deepseek-ai/dsh-token-meter` `addReplacing` 语义）。
 * 当同一 (turn, step) 在未发生 `llm/retry-started` 前收到更新的 usage 样本时替换旧样本。
 */
export function replaceBuckets(totals, previous, next) {
  const cur = totals ?? createZeroBuckets();
  const prev = previous ?? null;
  return {
    uncachedInputTokens: Math.max(
      0,
      cur.uncachedInputTokens - (prev?.uncachedInputTokens ?? 0) + next.uncachedInputTokens,
    ),
    outputTokens: Math.max(
      0,
      cur.outputTokens - (prev?.outputTokens ?? 0) + next.outputTokens,
    ),
    cacheReadTokens: Math.max(
      0,
      cur.cacheReadTokens - (prev?.cacheReadTokens ?? 0) + next.cacheReadTokens,
    ),
    cacheWriteTokens: Math.max(
      0,
      cur.cacheWriteTokens - (prev?.cacheWriteTokens ?? 0) + next.cacheWriteTokens,
    ),
  };
}

/** 计算总 Prompt 侧输入 Token（含未命中输入 + 缓存读 + 缓存写） */
export function sumPromptTokens(buckets) {
  if (!buckets) return 0;
  return toNonNegativeInt(buckets.uncachedInputTokens)
    + toNonNegativeInt(buckets.cacheReadTokens)
    + toNonNegativeInt(buckets.cacheWriteTokens);
}

/** 计算全量 Token（Prompt 输入 + 缓存读写 + Output 输出） */
export function sumTotalTokens(buckets) {
  if (!buckets) return 0;
  return sumPromptTokens(buckets) + toNonNegativeInt(buckets.outputTokens);
}

/**
 * 计算缓存命中率（0..1，Prompt 输入为 0 时返回 null）。
 * 与 DSH `dsh-experimental-client-ui-stats` 口径一致：cacheRead / (uncachedInput + cacheRead + cacheWrite)。
 */
export function computeCacheHitRate(buckets) {
  const prompt = sumPromptTokens(buckets);
  if (prompt <= 0) return null;
  const read = toNonNegativeInt(buckets?.cacheReadTokens, 0);
  return Math.min(1, Math.max(0, read / prompt));
}

/**
 * 计算推理 Token 在总输出 Token 中的占比（0..1，无推理样本或输出为 0 时返回 null）。
 * 对齐 DSH `TokenUsage` 语义：`reasoningTokens` 为 `outputTokens` 的子集（0 <= reasoningTokens <= outputTokens）。
 */
export function computeReasoningShare(reasoningTokens, outputTokens) {
  const out = toNonNegativeInt(outputTokens, 0);
  const reasoning = toNonNegativeInt(reasoningTokens, 0);
  if (out <= 0 || reasoning <= 0) return null;
  return Math.min(1, Math.max(0, reasoning / out));
}

/**
 * 归一化推理 Token 计数（严格限定在 `[0, outputTokens]` 范围内，不重复计入总 Token）。
 */
export function normalizeReasoningTokens(rawReasoning, outputTokens = null) {
  const r = toNonNegativeInt(rawReasoning, 0);
  if (outputTokens === null || outputTokens === undefined) return r;
  const out = toNonNegativeInt(outputTokens, 0);
  return Math.min(r, out);
}

/**
 * 归一化 DSH 推理强度档位标识（`ReasoningEffortId`，如 `low` / `medium` / `high` / `xhigh` / `max` / `none`）。
 * 缺失或非法返回空串 `''`。
 */
export function normalizeReasoningEffort(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(CONTROL_BIDI_RE, '').trim().toLowerCase().slice(0, 64);
  if (!cleaned || FORBIDDEN_KEYS.has(cleaned)) return '';
  return cleaned;
}

/**
 * 归一化推理分桶键（空缺时回落为 `UNSPECIFIED_REASONING_EFFORT`）。
 */
export function normalizeReasoningKey(value) {
  const norm = normalizeReasoningEffort(value);
  return norm || UNSPECIFIED_REASONING_EFFORT;
}

/**
 * 归一化单个 DSH `ModelSelection` 对象（`{ provider, model, reasoningEffort?, reasoningEffortDefaulted? }`）。
 */
export function normalizeModelSelectionRef(raw) {
  if (!isPlainRecord(raw)) return null;
  const model = typeof raw.model === 'string'
    ? raw.model.replace(CONTROL_BIDI_RE, '').trim().slice(0, 120)
    : '';
  if (!model || FORBIDDEN_KEYS.has(model)) return null;
  const rawProvider = typeof raw.provider === 'string'
    ? raw.provider.replace(CONTROL_BIDI_RE, '').trim().slice(0, 64)
    : '';
  const provider = rawProvider && !FORBIDDEN_KEYS.has(rawProvider) ? rawProvider : '';
  const reasoningEffort = normalizeReasoningEffort(raw.reasoningEffort);
  return {
    provider,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(raw.reasoningEffortDefaulted === true ? { reasoningEffortDefaulted: true } : {}),
  };
}

/**
 * 归一化 DSH `modelSelection` 视图（兼容磁盘 `{ lastUsed, pending }` 与 Wire `{ lastUsed, next }`）。
 */
export function normalizeModelSelectionView(raw) {
  if (!isPlainRecord(raw)) return null;
  const lastUsed = normalizeModelSelectionRef(raw.lastUsed);
  const next = normalizeModelSelectionRef(raw.next ?? raw.pending) ?? lastUsed;
  if (!lastUsed && !next) return null;
  return { lastUsed, next };
}

/**
 * 校验并返回有效毫秒时间戳（拒绝布尔值、null/undefined、空串及超过 9999 年的越界值），非法返回 `null`。
 */
export function normalizeValidTimestampMs(value) {
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n >= MAX_DAY_TS_MS) return null;
  const yr = new Date(n).getFullYear();
  return Number.isInteger(yr) && yr >= 0 && yr <= 9999 ? n : null;
}

/**
 * 将时间戳格式化为本地时区日键 `YYYY-MM-DD`。
 * 若时间戳无效则回退为 `fallbackMs`（默认 `Date.now()`）。
 */
export function formatLocalDayKey(timestampMs, fallbackMs = Date.now()) {
  const ts = normalizeValidTimestampMs(timestampMs)
    ?? normalizeValidTimestampMs(fallbackMs)
    ?? Date.now();
  const date = new Date(ts);
  const y = String(date.getFullYear()).padStart(4, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 生成以 `nowMs` 所在本地日期为终点、向前连续 `days` 天的日键升序列表。
 */
export function buildRecentDayKeys(days, nowMs = Date.now()) {
  const count = Math.max(1, Math.min(366, Math.trunc(Number(days) || 1)));
  const validNow = normalizeValidTimestampMs(nowMs) ?? Date.now();
  const anchor = new Date(validNow);
  anchor.setHours(12, 0, 0, 0); // 中午锚点规避夏令时 23/25 小时跨日漂移
  const keys = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(anchor.getTime());
    d.setDate(anchor.getDate() - i);
    const y = String(d.getFullYear()).padStart(4, '0');
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    keys.push(`${y}-${m}-${day}`);
  }
  return keys;
}

/** 计算给定时间窗口对应的天数（`'all'` 返回 `null`） */
export function rangeToDays(range) {
  if (range === '1d') return 1;
  if (range === '7d') return 7;
  if (range === '30d') return 30;
  return null;
}

/** 归一化模型键（保留干净字符串，缺省为 `'unknown'`） */
export function normalizeModelKey(model, provider = '') {
  const m = typeof model === 'string' ? model.trim().slice(0, 120) : '';
  if (m && !FORBIDDEN_KEYS.has(m)) return m;
  const p = typeof provider === 'string' ? provider.trim().slice(0, 64) : '';
  if (p && !FORBIDDEN_KEYS.has(p)) return `${p}:unknown`.slice(0, 120);
  return 'unknown';
}

function validateBuckets(raw) {
  if (!isPlainRecord(raw)) return { ok: false, error: 'buckets must be an object' };
  const keys = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
  const out = {};
  for (const k of keys) {
    const n = raw[k];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
      return { ok: false, error: `buckets.${k} must be a non-negative integer` };
    }
    out[k] = n;
  }
  return { ok: true, value: out };
}

// 保留已知的推理 Token 小计。缺失的 usage 明细单独计数，显式 0 是有效样本。
function reasoningFields(raw, outputTokens) {
  return {
    reasoningTokens: normalizeReasoningTokens(raw.reasoningTokens, outputTokens),
    unknownReasoningSteps: toNonNegativeInt(raw.unknownReasoningSteps,
      raw.reasoningTokens == null && outputTokens > 0 ? 1 : 0),
  };
}

function validateTurnRecord(raw) {
  if (!isPlainRecord(raw)) return { ok: false, error: 'turn entry must be an object' };
  if (typeof raw.turn !== 'number' || !Number.isInteger(raw.turn) || raw.turn < 0) {
    return { ok: false, error: 'turn.turn must be a non-negative integer' };
  }
  const b = validateBuckets(raw);
  if (!b.ok) return b;
  const steps = toNonNegativeInt(raw.steps, 0);
  const retries = toNonNegativeInt(raw.retries, 0);
  const llmMs = toNonNegativeNumber(raw.llmMs, 0);
  const toolMs = toNonNegativeNumber(raw.toolMs, 0);
  const ttftMs = toNonNegativeNumber(raw.ttftMs, 0);
  const ttftSteps = toNonNegativeInt(raw.ttftSteps, 0);
  const decodeMs = toNonNegativeNumber(raw.decodeMs, 0);
  const decodeTokens = toNonNegativeInt(raw.decodeTokens, 0);
  const rawModel = typeof raw.model === 'string' ? raw.model.trim().slice(0, 120) : '';
  const model = rawModel && !FORBIDDEN_KEYS.has(rawModel) ? rawModel : 'unknown';
  const provider = typeof raw.provider === 'string' ? raw.provider.trim().slice(0, 64) : '';
  const reasoningEffort = normalizeReasoningEffort(raw.reasoningEffort);
  const dayKey = typeof raw.dayKey === 'string' && DAY_KEY_RE.test(raw.dayKey) ? raw.dayKey : '';
  const startedAt = toNonNegativeInt(raw.startedAt, 0);
  const endedAt = toNonNegativeInt(raw.endedAt, 0);

  return {
    ok: true,
    value: {
      turn: raw.turn,
      ...b.value,
      ...reasoningFields(raw, b.value.outputTokens),
      steps,
      retries,
      llmMs,
      toolMs,
      toolUnionMs: Number.isFinite(raw.toolUnionMs) && raw.toolUnionMs >= 0 && raw.toolUnionMs <= toolMs ? raw.toolUnionMs : null,
      ttftMs,
      ttftSteps,
      decodeMs,
      decodeTokens,
      model,
      provider,
      reasoningEffort,
      dayKey,
      startedAt,
      endedAt,
    },
  };
}

function validateDayMap(raw) {
  if (!isPlainRecord(raw)) return { ok: false, error: 'byDay must be an object' };
  const entries = Object.entries(raw);
  if (entries.length > MAX_BY_DAY_ENTRIES) {
    return { ok: false, error: `byDay exceeds maximum of ${MAX_BY_DAY_ENTRIES} entries` };
  }
  const out = {};
  for (const [dayKey, entry] of entries) {
    if (FORBIDDEN_KEYS.has(dayKey) || !DAY_KEY_RE.test(dayKey)) {
      return { ok: false, error: `invalid day key: ${dayKey}` };
    }
    const b = validateBuckets(entry);
    if (!b.ok) return b;
    // v1/v2 旧快照没有交叉桶。保留缺失标记，避免聚合层将其误认作精确空桶。
    const models = entry.byModel === undefined ? null : validateModelMap(entry.byModel);
    if (models && !models.ok) return models;
    out[dayKey] = {
      ...b.value,
      ...reasoningFields(entry, b.value.outputTokens),
      ...(models ? { byModel: models.value } : {}),
      steps: toNonNegativeInt(entry.steps, 0),
      turns: toNonNegativeInt(entry.turns, 0),
      llmMs: toNonNegativeNumber(entry.llmMs, 0),
      toolMs: toNonNegativeNumber(entry.toolMs, 0),
    };
  }
  return { ok: true, value: out };
}

function validateReasoningMap(raw, label = 'byReasoning') {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (!isPlainRecord(raw)) return { ok: false, error: `${label} must be an object` };
  const entries = Object.entries(raw);
  if (entries.length > MAX_BY_REASONING_ENTRIES) {
    return { ok: false, error: `${label} exceeds maximum of ${MAX_BY_REASONING_ENTRIES} entries` };
  }
  const out = {};
  for (const [rawKey, entry] of entries) {
    const cleanKey = normalizeReasoningEffort(rawKey);
    if (!cleanKey || FORBIDDEN_KEYS.has(rawKey)) {
      return { ok: false, error: `invalid reasoning effort key: ${rawKey}` };
    }
    const b = validateBuckets(entry);
    if (!b.ok) return b;
    out[cleanKey] = {
      ...b.value,
      ...reasoningFields(entry, b.value.outputTokens),
      steps: toNonNegativeInt(entry.steps, 0),
      llmMs: toNonNegativeNumber(entry.llmMs, 0),
      toolMs: toNonNegativeNumber(entry.toolMs, 0),
    };
  }
  return { ok: true, value: out };
}

function validateModelMap(raw) {
  if (!isPlainRecord(raw)) return { ok: false, error: 'byModel must be an object' };
  const entries = Object.entries(raw);
  if (entries.length > MAX_BY_MODEL_ENTRIES) {
    return { ok: false, error: `byModel exceeds maximum of ${MAX_BY_MODEL_ENTRIES} entries` };
  }
  const out = {};
  for (const [modelKey, entry] of entries) {
    const trimmedKey = modelKey.trim();
    if (!trimmedKey || FORBIDDEN_KEYS.has(modelKey) || FORBIDDEN_KEYS.has(trimmedKey)) {
      return { ok: false, error: `invalid model key: ${modelKey}` };
    }
    const b = validateBuckets(entry);
    if (!b.ok) return b;
    const efforts = validateReasoningMap(entry.reasoningEfforts, `byModel[${modelKey}].reasoningEfforts`);
    if (!efforts.ok) return efforts;
    out[modelKey] = {
      ...b.value,
      ...reasoningFields(entry, b.value.outputTokens),
      steps: toNonNegativeInt(entry.steps, 0),
      llmMs: toNonNegativeNumber(entry.llmMs, 0),
      toolMs: toNonNegativeNumber(entry.toolMs, 0),
      provider: typeof entry.provider === 'string' ? entry.provider.trim().slice(0, 64) : '',
      reasoningEfforts: efforts.value,
    };
  }
  return { ok: true, value: out };
}

function validateTurnsMap(raw) {
  if (!isPlainRecord(raw)) return { ok: false, error: 'turns must be an object' };
  const entries = Object.entries(raw);
  if (entries.length > MAX_TURNS_TRACKED) {
    return { ok: false, error: `turns exceeds maximum of ${MAX_TURNS_TRACKED} entries` };
  }
  const out = {};
  for (const [turnKey, entry] of entries) {
    if (FORBIDDEN_KEYS.has(turnKey) || !/^\d+$/.test(turnKey)) {
      return { ok: false, error: `invalid turn key: ${turnKey}` };
    }
    const checked = validateTurnRecord(entry);
    if (!checked.ok) return checked;
    out[turnKey] = checked.value;
  }
  return { ok: true, value: out };
}

function validateModelRef(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const trimmedModel = isPlainRecord(raw) && typeof raw.model === 'string'
    ? raw.model.trim().slice(0, 120)
    : '';
  if (!trimmedModel || FORBIDDEN_KEYS.has(trimmedModel)) {
    return { ok: false, error: 'modelRef must be null or { provider, model, reasoningEffort? }' };
  }
  const reasoningEffort = normalizeReasoningEffort(raw.reasoningEffort);
  return {
    ok: true,
    value: {
      provider: typeof raw.provider === 'string' ? raw.provider.trim().slice(0, 64) : '',
      model: trimmedModel,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(raw.reasoningEffortDefaulted === true ? { reasoningEffortDefaulted: true } : {}),
    },
  };
}

/**
 * `tiangongUsage` 投影客户端 Wire View Schema（校验 `wire.view(state)` 输出）。
 * 声明 `summary: false`，仅随打开的单会话完整快照推送给 Client `useProjection('tiangongUsage')`。
 */
export const TIANGONG_USAGE_VIEW_SCHEMA = createSchema((input) => {
  if (!isPlainRecord(input)) {
    return { ok: false, error: 'tiangongUsage view must be an object' };
  }
  const totals = validateBuckets(input.totals);
  if (!totals.ok) return totals;
  const byDay = validateDayMap(input.byDay);
  if (!byDay.ok) return byDay;
  const byModel = validateModelMap(input.byModel);
  if (!byModel.ok) return byModel;
  const byReasoning = validateReasoningMap(input.byReasoning, 'byReasoning');
  if (!byReasoning.ok) return byReasoning;
  const turns = validateTurnsMap(input.turns);
  if (!turns.ok) return turns;

  return {
    ok: true,
    value: {
      totals: totals.value,
      ...reasoningFields(input, totals.value.outputTokens),
      byDay: byDay.value,
      byModel: byModel.value,
      byReasoning: byReasoning.value,
      turns: turns.value,
      modelSelection: input.modelSelection === undefined || input.modelSelection === null
        ? null
        : normalizeModelSelectionView(input.modelSelection),
      lastTurn: input.lastTurn === null || input.lastTurn === undefined
        ? null
        : toNonNegativeInt(input.lastTurn, 0),
      lastActivityAt: toNonNegativeInt(input.lastActivityAt, 0),
    },
  };
}, 'tiangongUsage view');

/**
 * `tiangongUsage` 投影持久化 State Schema（校验 `sessionProjectionCache` 落盘恢复行）。
 */
export const TIANGONG_USAGE_STATE_SCHEMA = createSchema((input) => {
  const baseView = TIANGONG_USAGE_VIEW_SCHEMA.safeParse(input);
  if (!baseView.success) {
    return { ok: false, error: baseView.error?.message || 'invalid tiangongUsage base fields' };
  }
  if (input.lastAppliedSeq != null && (!Number.isSafeInteger(input.lastAppliedSeq) || input.lastAppliedSeq < 0)) {
    return { ok: false, error: 'state.lastAppliedSeq must be null or a non-negative sequence number' };
  }

  let last = null;
  if (input.last !== null && input.last !== undefined) {
    if (!isPlainRecord(input.last)) return { ok: false, error: 'state.last must be null or object' };
    const b = validateBuckets(input.last.buckets);
    if (!b.ok) return b;
    if (
      typeof input.last.turn !== 'number' || !Number.isInteger(input.last.turn) || input.last.turn < 0
      || typeof input.last.step !== 'number' || !Number.isInteger(input.last.step) || input.last.step < 0
    ) {
      return { ok: false, error: 'state.last turn/step must be non-negative integers' };
    }
    if (typeof input.last.dayKey !== 'string' || !DAY_KEY_RE.test(input.last.dayKey)) {
      return { ok: false, error: 'state.last.dayKey must be YYYY-MM-DD' };
    }
    const lastModelKey = typeof input.last.modelKey === 'string'
      ? input.last.modelKey.trim().slice(0, 120)
      : '';
    if (!lastModelKey || FORBIDDEN_KEYS.has(lastModelKey)) {
      return { ok: false, error: 'state.last.modelKey must be non-empty valid string' };
    }
    const lastEffortKey = normalizeReasoningKey(input.last.effortKey);
    last = {
      turn: input.last.turn,
      step: input.last.step,
      buckets: b.value,
      ...reasoningFields(input.last, b.value.outputTokens),
      completed: input.last.completed === true,
      llmMs: toNonNegativeNumber(input.last.llmMs),
      decoded: input.last.decoded === true,
      dayKey: input.last.dayKey,
      modelKey: lastModelKey,
      effortKey: lastEffortKey,
    };
  }

  let openStep = null;
  if (input.openStep !== null && input.openStep !== undefined) {
    if (!isPlainRecord(input.openStep)) return { ok: false, error: 'state.openStep must be null or object' };
    openStep = {
      turn: toNonNegativeInt(input.openStep.turn, 0),
      step: toNonNegativeInt(input.openStep.step, 0),
      startTime: normalizeValidTimestampMs(input.openStep.startTime) ?? 0,
      firstTokenTime: normalizeValidTimestampMs(input.openStep.firstTokenTime),
      retryTime: normalizeValidTimestampMs(input.openStep.retryTime),
    };
  }

  // 区间只用于恢复增量折叠。无可靠区间的旧检查点仍保留累计时长。
  const toolRanges = {};
  if (isPlainRecord(input.toolRanges) && Object.keys(input.toolRanges).length <= MAX_TOOL_RANGE_TURNS) {
    for (const [key, times] of Object.entries(input.toolRanges)) {
      if (!/^(?:0|[1-9]\d*)$/.test(key) || !Number.isSafeInteger(Number(key))) continue;
      const duration = baseView.data.turns[key]?.toolUnionMs;
      if (!(duration > 0) || !Array.isArray(times) || !times.length
          || times.length % 2 || times.length > MAX_TOOL_RANGES * 2) continue;
      let sum = 0;
      for (let i = 0; i < times.length; i++) {
        if (!(times[i] > (times[i - 1] ?? 0)) || normalizeValidTimestampMs(times[i]) !== times[i]) {
          sum = -1;
          break;
        }
        if (i % 2) sum += times[i] - times[i - 1];
      }
      if (sum === duration) toolRanges[key] = times.slice();
    }
  }

  const pendingCalls = {};
  if (isPlainRecord(input.pendingCalls)) {
    if (Object.keys(input.pendingCalls).length > MAX_PENDING_CALLS) {
      return { ok: false, error: 'too many pending tool calls' };
    }
    for (const [callId, rec] of Object.entries(input.pendingCalls)) {
      if (FORBIDDEN_KEYS.has(callId) || !callId) continue;
      if (isPlainRecord(rec)) {
        pendingCalls[callId] = {
          turn: toNonNegativeInt(rec.turn, 0),
          step: rec.step == null ? null : toNonNegativeInt(rec.step),
          time: normalizeValidTimestampMs(rec.time) ?? 0,
          model: normalizeModelKey(rec.model, rec.provider),
          provider: typeof rec.provider === 'string' ? rec.provider.trim().slice(0, 64) : '',
          reasoningEffort: normalizeReasoningEffort(rec.reasoningEffort),
        };
      }
    }
  }

  const currentModel = validateModelRef(input.currentModel);
  if (!currentModel.ok) return currentModel;
  const pendingModel = validateModelRef(input.pendingModel);
  if (!pendingModel.ok) return pendingModel;

  const turnDayCounted = {};
  if (isPlainRecord(input.turnDayCounted)) {
    for (const [k, v] of Object.entries(input.turnDayCounted)) {
      if (FORBIDDEN_KEYS.has(k) || !k) continue;
      if (v === true) turnDayCounted[k] = true;
    }
  }

  return {
    ok: true,
    value: {
      ...baseView.data,
      createdAt: toNonNegativeInt(input.createdAt, 0),
      lastAppliedSeq: input.lastAppliedSeq ?? null,
      last,
      openStep,
      pendingCalls,
      toolRanges,
      currentModel: currentModel.value,
      pendingModel: pendingModel.value,
      turnDayCounted,
    },
  };
}, 'tiangongUsage state');

/**
 * 归一化 `usage.overview` RPC 请求入参。
 */
export function normalizeUsageOverviewQuery(payload) {
  const p = isPlainRecord(payload) ? payload : {};
  const range = USAGE_RANGES.includes(p.range) ? p.range : '7d';
  const sortBy = USAGE_SORT_KEYS.includes(p.sortBy) ? p.sortBy : 'tokens';
  const query = typeof p.query === 'string' ? p.query.trim().slice(0, 200) : '';
  const model = typeof p.model === 'string' ? p.model.trim().slice(0, 120) : '';
  const reasoningEffort = normalizeReasoningEffort(p.reasoningEffort);
  const rawLimit = Number(p.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(MAX_RANKING_LIMIT, Math.max(1, Math.trunc(rawLimit)))
    : DEFAULT_RANKING_LIMIT;
  const rawOffset = Number(p.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.trunc(rawOffset) : 0;
  const forceRefresh = Boolean(p.forceRefresh);
  if (p.directoryId !== undefined && (typeof p.directoryId !== 'string'
      || !/^(?:|unassigned|[a-f0-9]{64})$/.test(p.directoryId))) {
    const err = new Error('Invalid session directory filter.');
    err.code = USAGE_ERROR_CODES.VALIDATION;
    throw err;
  }
  return {
    range,
    sortBy,
    ...(p.directoryId ? { directoryId: p.directoryId } : {}),
    query,
    model,
    reasoningEffort,
    limit,
    offset,
    forceRefresh,
  };
}

/**
 * 归一化 `usage.sessionDetail` RPC 请求入参。
 */
export function normalizeSessionDetailQuery(payload) {
  const p = isPlainRecord(payload) ? payload : {};
  const sessionId = typeof p.sessionId === 'string' ? p.sessionId.trim() : '';
  if (!isValidUsageSessionId(sessionId)) {
    const err = new Error('A valid sessionId is required.');
    err.code = USAGE_ERROR_CODES.VALIDATION;
    throw err;
  }
  return { sessionId };
}

/**
 * 归一化 `usage.search` RPC 请求入参（游标保持不透明字符串原样透传）。
 */
export function normalizeSessionSearchQuery(payload) {
  const p = isPlainRecord(payload) ? payload : {};
  const query = typeof p.query === 'string' ? p.query.trim().slice(0, MAX_SESSION_SEARCH_QUERY_CHARS) : '';
  const rawLimit = Number(p.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(MAX_SESSION_SEARCH_LIMIT, Math.max(1, Math.trunc(rawLimit)))
    : DEFAULT_SESSION_SEARCH_LIMIT;
  const cursor = typeof p.cursor === 'string' && p.cursor.length > 0 && p.cursor.length <= MAX_SESSION_SEARCH_CURSOR_CHARS
    ? p.cursor
    : null;
  return { query, limit, cursor };
}

/**
 * 构造空的 `usage.today` 响应（供无数据兜底与 Client 初始态使用）。
 */
export function buildEmptyTodayResponse({
  dayKey = formatLocalDayKey(Date.now()),
  costEnabled = false,
  currency = 'CNY',
} = {}) {
  return {
    dayKey,
    totals: createZeroBuckets(),
    totalTokens: 0,
    reasoningTokens: 0,
    unknownReasoningSteps: 0,
    sessionCount: 0,
    turnCount: 0,
    stepCount: 0,
    cacheHitRate: null,
    cost: {
      enabled: Boolean(costEnabled),
      currency: String(currency || 'CNY'),
      estimated: Boolean(costEnabled),
      partial: false,
      totalCost: costEnabled ? 0 : null,
      unpricedModels: [],
    },
    generatedAt: Date.now(),
  };
}

/**
 * 构造空的 `usage.overview` 响应骨架。
 */
export function buildEmptyOverviewResponse({
  range = '7d',
  sortBy = 'tokens',
  query = '',
  model = '',
  reasoningEffort = '',
  costEnabled = false,
  currency = 'CNY',
  nowMs = Date.now(),
} = {}) {
  const safeNowMs = Math.trunc(normalizeValidTimestampMs(nowMs) ?? Date.now());
  const heatmapDays = buildRecentDayKeys(HEATMAP_DAYS, safeNowMs).map((dayKey) => ({
    dayKey,
    totalTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    unknownReasoningSteps: 0,
    sessionCount: 0,
    level: 0,
  }));

  return {
    range,
    sortBy,
    query,
    model,
    reasoningEffort: normalizeReasoningEffort(reasoningEffort),
    currency: String(currency || 'CNY'),
    costEnabled: Boolean(costEnabled),
    summary: {
      totals: createZeroBuckets(),
      totalTokens: 0,
      promptTokens: 0,
      reasoningTokens: 0,
      unknownReasoningSteps: 0,
      reasoningShare: null,
      sessionCount: 0,
      activeSessionCount: 0,
      totalIndexedSessions: 0,
      turnCount: 0,
      stepCount: 0,
      llmMs: 0,
      toolMs: 0,
      cacheHitRate: null,
      cost: {
        enabled: Boolean(costEnabled),
        currency: String(currency || 'CNY'),
        estimated: Boolean(costEnabled),
        partial: false,
        totalCost: costEnabled ? 0 : null,
        pricedTokens: 0,
        unpricedTokens: 0,
        unpricedModels: [],
      },
    },
    dailySeries: [],
    heatmap: {
      days: heatmapDays,
      maxTokens: 0,
      totalTokens: 0,
      activeDays: 0,
    },
    models: [],
    reasoningEfforts: [],
    sessions: {
      items: [],
      totalMatched: 0,
      totalInRange: 0,
      offset: 0,
      limit: DEFAULT_RANKING_LIMIT,
    },
    meta: {
      generatedAt: safeNowMs,
      elapsedMs: 0,
      cacheHits: 0,
      cacheMisses: 0,
      fallbackSessions: 0,
    },
  };
}
