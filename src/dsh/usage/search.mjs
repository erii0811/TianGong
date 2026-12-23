/**
 * 天工 DSH 跨会话全文检索适配器（W2-S2）
 * - 接入宿主 `sessionQuery` 服务（`search` / `searchSessions`），严格使用 `ctx.get` 避免 Cordis 告警
 * - 明确区分「未检索（空查询, searched: false）」「不支持（supported: false）」与「检索 0 命中（searched: true, items: []）」
 * - 归一化命中 DTO 并对用户文本字段直接走 `redactTextForOutput`（绝不先 stripControlAndBidi 再脱敏）
 */

import { redactTextForOutput } from '../memory/types.mjs';
import { USAGE_ERROR_CODES, normalizeSessionSearchQuery } from './types.mjs';

const MAX_SNIPPET_CHARS = 4000;

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function createAbortError() {
  const err = new Error('Session search cancelled.');
  err.name = 'AbortError';
  err.code = USAGE_ERROR_CODES.CANCELLED;
  return err;
}

function createUnavailableError(cause) {
  const rawMessage = cause instanceof Error ? cause.message : String(cause || 'Session search failed.');
  const safeMessage = redactTextForOutput(rawMessage || 'Session search failed.');
  const err = new Error(safeMessage || 'Session search failed.');
  err.code = USAGE_ERROR_CODES.UNAVAILABLE;
  err.details = {};
  return err;
}

function safeText(raw) {
  if (raw === null || raw === undefined) return '';
  const text = typeof raw === 'string' ? raw : String(raw);
  return redactTextForOutput(text);
}

function safeBoundedText(raw, maxChars) {
  const redacted = safeText(raw);
  if (!redacted) return '';
  const chars = Array.from(redacted);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : redacted;
}

function normalizeTimestamp(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 0) return Math.trunc(asNum);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return 0;
}

function normalizeOptionalSeq(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
  }
  return null;
}

/**
 * 将宿主返回的原始会话检索命中归一化为稳定 DTO，并对用户文本字段执行 Bidi 切点感知的凭据脱敏。
 * @param {unknown} rawItem
 * @returns {object | null}
 */
export function normalizeSessionSearchHit(rawItem) {
  if (!isPlainRecord(rawItem)) return null;
  const header = isPlainRecord(rawItem.header) ? rawItem.header : {};
  const rawMatch = isPlainRecord(rawItem.bestMatch)
    ? rawItem.bestMatch
    : (isPlainRecord(rawItem.match)
      ? rawItem.match
      : (typeof rawItem.snippet === 'string' ? rawItem : null));

  const sessionId = safeText(rawItem.sessionId ?? header.id ?? rawItem.id ?? rawMatch?.sessionId).trim();
  const bestMatch = rawMatch
    ? {
        seq: normalizeOptionalSeq(rawMatch.seq),
        type: safeText(rawMatch.type).trim(),
        time: normalizeTimestamp(rawMatch.time),
        surface: safeText(rawMatch.surface).trim(),
        snippet: safeBoundedText(rawMatch.snippet, MAX_SNIPPET_CHARS),
      }
    : null;

  return {
    sessionId,
    createdAt: normalizeTimestamp(rawItem.createdAt ?? header.createdAt),
    cwd: safeText(rawItem.cwd ?? header.cwd).trim(),
    parentSession: safeText(rawItem.parentSession ?? header.parentSession).trim(),
    origin: safeText(rawItem.origin ?? header.origin).trim(),
    live: Boolean(rawItem.live),
    persisted: Boolean(rawItem.persisted),
    formatStatus: safeText(rawItem.formatStatus).trim(),
    bestMatch,
  };
}

function extractSearchPage(rawResult) {
  if (Array.isArray(rawResult)) {
    return { rawItems: rawResult, nextCursor: null };
  }
  if (!isPlainRecord(rawResult)) {
    return { rawItems: [], nextCursor: null };
  }
  const rawItems = Array.isArray(rawResult.items)
    ? rawResult.items
    : (Array.isArray(rawResult.hits)
      ? rawResult.hits
      : (Array.isArray(rawResult.results) ? rawResult.results : []));
  const rawCursor = rawResult.nextCursor ?? rawResult.cursor ?? null;
  const nextCursor = typeof rawCursor === 'string' && rawCursor.length > 0 ? rawCursor : null;
  return { rawItems, nextCursor };
}

/**
 * 跨会话全文检索（接入 DSH Host `sessionQuery` 服务）。
 * @param {object} ctx - DSH Host Cordis Context
 * @param {object} [payload]
 * @param {{ signal?: AbortSignal, logger?: object }} [options]
 */
export async function searchSessions(ctx, payload = {}, { signal, logger } = {}) {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const { query, limit, cursor } = normalizeSessionSearchQuery(payload);
  const safeQuery = redactTextForOutput(query).trim();

  const service = getService(ctx, 'sessionQuery');
  const native = typeof service?.searchSessions === 'function';
  const searchMethod = native ? service.searchSessions : (typeof service?.search === 'function' ? service.search : null);

  if (!searchMethod) {
    return {
      supported: false,
      searched: false,
      query: safeQuery,
      items: [],
      nextCursor: null,
      reason: 'session_query_unavailable',
    };
  }

  if (!query || !safeQuery) {
    return {
      supported: true,
      searched: false,
      query: '',
      items: [],
      nextCursor: null,
      reason: '',
    };
  }

  const requestArgs = {
    query,
    limit,
    ...(cursor !== null ? { cursor } : {}),
  };

  let rawResult;
  try {
    rawResult = signal
      ? await searchMethod.call(service, requestArgs, native ? { signal } : signal)
      : await searchMethod.call(service, requestArgs);
  } catch (err) {
    if (signal?.aborted || err?.code === 'SESSION_QUERY_ABORTED') throw createAbortError();
    if (err?.code === 'SESSION_QUERY_SEARCH_DISABLED') {
      return { supported: false, searched: false, query: safeQuery, items: [], nextCursor: null, reason: 'session_query_disabled' };
    }
    if (err?.name === 'AbortError' || err?.code === USAGE_ERROR_CODES.CANCELLED) {
      throw err;
    }
    const unavailableErr = createUnavailableError(err);
    logger?.warn?.(`[tiangong-search] sessionQuery failed: ${unavailableErr.message}`);
    throw unavailableErr;
  }

  if (signal?.aborted) {
    throw createAbortError();
  }

  const { rawItems, nextCursor } = extractSearchPage(rawResult);
  const items = [];
  for (const rawItem of rawItems) {
    const normalized = normalizeSessionSearchHit(rawItem);
    if (normalized) {
      items.push(normalized);
    }
  }

  return {
    supported: true,
    searched: true,
    query: safeQuery,
    items,
    nextCursor,
    reason: '',
  };
}
