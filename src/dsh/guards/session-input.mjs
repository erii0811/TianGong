/**
 * 天工 DSH 会话用户输入与轮次写入观测器（Wave 0 冻结共享底座）
 * - 通过 `ctx.on('session/event', ...)` 轻量追踪每个会话的首条用户消息、最近一条用户消息、当前轮次与本轮写入工具观测，
 *   供首轮 taskText 相关度排序、只读路径过滤、冷索引查找边界提示与 P3 事中安全围栏放行标记共用。
 * - 使用有界 LRU Map<sessionId>（上限 500）+ WeakMap<sessionObj>，避免内存泄漏并在 dispose() 时全量清空。
 */

import { MEMORY_LIMITS } from '../shared/constants.mjs';

const MAX_INPUT_CHARS = 16384;

const WRITE_TOOL_NAME_RE = /(?:^|[_:/.-])(?:write|edit|replace|patch|create_file|delete_file|remove_file|rename_file|save_file|apply_patch|multi_replace|notebook_edit)/i;

function isToolOrStepEnvelope(source) {
  if (!source || typeof source !== 'object') return false;
  return (
    'toolName' in source
    || 'arguments' in source
    || 'args' in source
    || 'toolCall' in source
    || 'callId' in source
    || 'toolCallId' in source
    || 'messages' in source
  );
}

function toOptionalNonNegativeInt(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

function extractSessionObject(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.session && typeof source.session === 'object') return source.session;
  if (source.agent?.session && typeof source.agent.session === 'object') return source.agent.session;
  if (!('session' in source) && !('sessionId' in source) && !('agent' in source) && !isToolOrStepEnvelope(source)) {
    if (typeof source.id === 'string' && source.id.trim()) return source;
  }
  return null;
}

function extractSessionId(source) {
  const candidates = [
    typeof source === 'string' ? source : '',
    source?.sessionId,
    typeof source?.session === 'string' ? source.session : '',
    source?.session?.id,
    source?.session?.sessionId,
    source?.agent?.session?.id,
    source?.agent?.session?.sessionId,
    source?.agent?.sessionId,
  ];
  if (!isToolOrStepEnvelope(source)) {
    candidates.push(source?.id);
  }
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function extractTextFromBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, val, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

/**
 * 判断工具名是否属于会修改工作区文件的写操作工具。
 * @param {string} toolName
 * @returns {boolean}
 */
export function isWriteToolName(toolName) {
  if (typeof toolName !== 'string' || !toolName.trim()) return false;
  return WRITE_TOOL_NAME_RE.test(toolName.trim());
}

/**
 * 创建并挂载 DSH 会话用户输入追踪器。
 * @param {object} ctx
 * @param {{ maxEntries?: number, logger?: object }} [options]
 */
export function createSessionInputTracker(ctx, { maxEntries = MEMORY_LIMITS.maxSessionCacheEntries, logger } = {}) {
  const byId = new Map();
  let byObj = new WeakMap();
  let disposed = false;

  const getOrCreateState = (source) => {
    const sObj = extractSessionObject(source);
    const sid = extractSessionId(source);

    if (sObj && byObj.has(sObj)) {
      const st = byObj.get(sObj);
      if (sid && !byId.has(sid)) {
        lruSet(byId, sid, st, maxEntries);
      }
      return st;
    }
    if (sid && byId.has(sid)) {
      const st = lruGet(byId, sid);
      if (sObj) byObj.set(sObj, st);
      return st;
    }
    if (!sObj && !sid) return null;

    const fresh = {
      firstInput: '',
      latestInput: '',
      turn: 0,
      writeTurn: -1,
      coldNoticeSent: false,
    };
    if (sObj) byObj.set(sObj, fresh);
    if (sid) lruSet(byId, sid, fresh, maxEntries);
    return fresh;
  };

  const peekState = (source) => {
    const sObj = extractSessionObject(source);
    const sid = extractSessionId(source);
    if (sObj && byObj.has(sObj)) return byObj.get(sObj);
    if (sid && byId.has(sid)) return lruGet(byId, sid);
    return null;
  };

  const recordUserInput = (source, rawText, { turn } = {}) => {
    if (disposed || typeof rawText !== 'string') return;
    const text = rawText.slice(0, MAX_INPUT_CHARS).trim();
    if (!text) return;
    const st = getOrCreateState(source);
    if (!st) return;
    if (!st.firstInput) st.firstInput = text;
    st.latestInput = text;
    const parsedTurn = toOptionalNonNegativeInt(turn);
    if (parsedTurn !== undefined && parsedTurn !== st.turn) {
      st.turn = parsedTurn;
      st.writeTurn = -1;
    }
  };

  const noteTurnStart = (source, turn) => {
    if (disposed) return;
    const st = getOrCreateState(source);
    if (!st) return;
    const parsedTurn = toOptionalNonNegativeInt(turn);
    const nextTurn = parsedTurn !== undefined ? parsedTurn : st.turn + 1;
    if (nextTurn !== st.turn) {
      st.turn = nextTurn;
      st.writeTurn = -1;
    }
  };

  const recordWriteToolInTurn = (source, toolName) => {
    if (disposed || !isWriteToolName(toolName)) return;
    const st = getOrCreateState(source);
    if (!st) return;
    st.writeTurn = st.turn;
  };

  const hasWriteToolInTurn = (source) => {
    if (disposed) return false;
    const st = peekState(source);
    if (!st) return false;
    return st.writeTurn === st.turn;
  };

  const getFirstUserInput = (source) => {
    if (disposed) return '';
    return peekState(source)?.firstInput || '';
  };

  const getLatestUserInput = (source) => {
    if (disposed) return '';
    return peekState(source)?.latestInput || '';
  };

  const getCurrentTurn = (source) => {
    if (disposed) return 0;
    return peekState(source)?.turn || 0;
  };

  const markColdNoticeSent = (source) => {
    if (disposed) return false;
    const st = getOrCreateState(source);
    if (!st) return false;
    if (st.coldNoticeSent) return false;
    st.coldNoticeSent = true;
    return true;
  };

  let offSessionEvent = null;
  if (typeof ctx?.on === 'function') {
    try {
      const cleanup = ctx.on('session/event', (session, event) => {
        if (disposed || !event || typeof event !== 'object') return;
        try {
          if (event.type === 'turn/start') {
            noteTurnStart(session, toOptionalNonNegativeInt(event.data?.turn));
            return;
          }
          if (event.type === 'user/message') {
            const source = event.data?.source ?? event.data?.message?.source;
            const kind = source?.kind;
            const form = source?.form;
            if (
              (typeof kind === 'string' && kind.trim() && kind.trim() !== 'user')
              || (typeof form === 'string' && form.trim().toLowerCase() === 'notice')
            ) {
              return;
            }
            const text = extractTextFromBlocks(event.data?.content ?? event.data?.text).trim();
            const msgTurn = toOptionalNonNegativeInt(event.data?.turn);
            if (text) {
              recordUserInput(session, text, {
                turn: msgTurn,
              });
            } else {
              const st = peekState(session);
              if (st) {
                st.latestInput = '';
                if (msgTurn !== undefined && msgTurn !== st.turn) {
                  st.turn = msgTurn;
                  st.writeTurn = -1;
                }
              }
            }
          }
        } catch (err) {
          logger?.warn?.(`[tiangong-session-input] session/event error: ${err?.message ?? err}`);
        }
      });
      if (typeof cleanup === 'function') {
        offSessionEvent = cleanup;
      } else if (typeof cleanup?.dispose === 'function') {
        offSessionEvent = () => cleanup.dispose();
      }
    } catch (err) {
      logger?.warn?.(`[tiangong-session-input] failed to subscribe session/event: ${err?.message ?? err}`);
    }
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const off = offSessionEvent;
    offSessionEvent = null;
    try {
      off?.();
    } catch {
      // ignore cleanup error
    }
    byId.clear();
    byObj = new WeakMap();
  };

  return {
    recordUserInput,
    noteTurnStart,
    recordWriteToolInTurn,
    hasWriteToolInTurn,
    getFirstUserInput,
    getLatestUserInput,
    getCurrentTurn,
    markColdNoticeSent,
    dispose,
  };
}
