/**
 * 天工 DSH 会话用户输入与轮次写入观测器（Wave 0 冻结共享底座）
 * - 通过 `ctx.on('session/event', ...)` 轻量追踪每个会话的首条用户消息、最近一条用户消息、当前轮次与本轮写入工具观测，
 *   供首轮 taskText 相关度排序、只读路径过滤、冷索引查找边界提示与本轮守卫观察共用。
 * - 使用有界 LRU Map<sessionId>（上限 500）+ WeakMap<sessionObj>，避免内存泄漏并在 dispose() 时全量清空。
 */

import { posix, isAbsolute, relative, resolve } from 'node:path';
import { MEMORY_LIMITS } from '../shared/constants.mjs';
import { failures, toolFailure } from './tool-result.mjs';

const MAX_INPUT_CHARS = 16384;

const WRITE_TOOL_NAME_RE = /(?:^|[_:/.-])(?:write|edit|replace|patch|create_file|delete_file|remove_file|rename_file|save_file|apply_patch|multi_replace|notebook_edit)/i;


const IGNORED_SOURCES = /(?:^|\/)(?:node_modules|dist|docs?|tests?|__tests__|fixtures?|__fixtures__|spec|coverage|\.git|\.tiangong(?:-dsh)?)(?:\/|$)|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|poetry\.lock|go\.sum|composer\.lock|readme|license)$|(?:^|[./_-])(?:tests?|spec)(?:[._-]|$)|\.(?:mdx?|rst|txt|pdf|svg|ico|png|gif|jpe?g|webp|bmp|avif|lock|map|mp[34]|wav|woff2?)$/i;

export function sourceFile(raw, cwd) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const path = raw.replace(/\\/g, '/');
  const root = typeof cwd === 'string' ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const prefix = path.slice(0, root.length + 1);
  const inside = process.platform === 'win32' ? prefix.toLowerCase() === root.toLowerCase() + '/' : prefix === root + '/';
  const normal = posix.normalize(root && inside ? path.slice(root.length + 1) : path);
  if (IGNORED_SOURCES.test(normal) || normal === '.') return '';
  return process.platform === 'win32' ? normal.toLowerCase() : normal;
}

function countChanges(oldText, newText) {
  if (oldText === newText) return 0;
  const lines = (value) => typeof value === 'string' && value.length
    ? value.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const old = lines(oldText);
  const next = lines(newText);
  let start = 0;
  const min = Math.min(old.length, next.length);
  while (start < min && old[start] === next[start]) start++;
  let end = 0;
  while (start + end < min && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  return Math.max(1, Math.max(old.length, next.length) - start - end);
}

// 消费原生提交结果，兼容仅有 meta.diffs 的宿主。每条变动只从一个来源计数。
function writeChanges(name, args, result) {
  const value = result.value;
  const fallback = value?.path ?? args.file_path ?? args.filePath ?? args.path ?? args.target_file;
  const changes = [];
  function add(change, path) {
    if (!change || typeof change !== 'object') return;
    if ('before' in change || 'after' in change) {
      changes.push({ path, changedLines: countChanges(change.before, change.after) });
    } else if ('oldText' in change || 'newText' in change) {
      changes.push({ path, changedLines: countChanges(change.oldText, change.newText) });
    }
  }
  if (name === 'apply_patch') {
    if (value?.phase != null && value.phase !== 'commit') return [];
    if (Array.isArray(value?.operations)) {
      const affected = new Set(Array.isArray(value.affectedPaths) ? value.affectedPaths : []);
      for (const op of value.operations) {
        // DSH can commit the destination and then fail to delete the source of a move.
        if (op?.status === 'failed' && op.kind === 'move' && value.phase === 'commit'
          && op.destination && affected.has(op.destination) && Array.isArray(op.changes)) {
          for (const change of op.changes) {
            if (change?.path === op.destination && Object.hasOwn(change, 'before') && typeof change.after === 'string') {
              add(change, op.destination);
            }
          }
          continue;
        }
        if (!op || op.error || op.cancelled || op.canceled || op.ok === false
          || (op.status != null && !/^(?:applied|committed|completed|success|succeeded|ok)$/i.test(op.status))) continue;
        const start = changes.length;
        if (Array.isArray(op.changes)) {
          for (const change of op.changes) add(change, change?.path ?? op.path);
        }
        if (changes.length === start && Array.isArray(result.meta?.diffs)) {
          for (const diff of result.meta.diffs) {
            if (diff?.path === op.path || (op.destination && diff?.path === op.destination)) add(diff, diff.path);
          }
        }
        if (changes.length === start || op.kind === 'move') {
          for (const path of [op.path, op.destination]) {
            if (path && !changes.slice(start).some(c => c.path === path && c.changedLines)) changes.push({ path });
          }
        }
      }
      return changes;
    }
  }
  if (value && typeof value === 'object') add(value, fallback);
  if (!changes.length && Array.isArray(result.meta?.diffs)) {
    for (const diff of result.meta.diffs) add(diff, diff?.path ?? fallback);
  }
  if (changes.length) return changes;
  if (name === 'apply_patch' && Array.isArray(value?.affectedPaths)) {
    return [...new Set(value.affectedPaths)].map(path => ({ path }));
  }
  const lines = countChanges(args.old_string ?? args.oldText ?? args.old_str,
    args.new_string ?? args.newText ?? args.content ?? args.file_text ?? args.new_str);
  return [{ path: fallback, changedLines: Math.max(1, lines,
    Number.isSafeInteger(result.meta?.changedLines) ? result.meta.changedLines : 0) }];
}

function resetActivity(st) {
  st.stepInput = '';
  st.authorizedInput = '';
  st.files = new Set();
  st.writeRoot = undefined;
  st.changedLines = 0;
  st.verification = 'none';
  st.verificationFailure = '';
  st.latestAttempt = undefined;
  st.gitAskCount = 0;
}

const VERIFICATION = ['none', 'build_or_unit', 'secondary', 'live'];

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

function cleanId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function extractSessionId(source) {
  return cleanId(source)
    || cleanId(source?.sessionId)
    || cleanId(source?.session)
    || cleanId(source?.session?.id)
    || cleanId(source?.session?.sessionId)
    || cleanId(source?.agent?.session?.id)
    || cleanId(source?.agent?.session?.sessionId)
    || cleanId(source?.agent?.sessionId)
    || (isToolOrStepEnvelope(source) ? '' : cleanId(source?.id));
}

function extractTextFromBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && typeof block === 'object' && block.type !== 'text') continue;
    const value = block && typeof block === 'object' ? block.text : block;
    if (typeof value !== 'string' || !value) continue;
    if (text) text += '\n';
    text += value;
  }
  return text;
}

function lruGet(map, key) {
  const val = map.get(key);
  if (!val) return undefined;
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
  let attempts = new WeakMap();
  let observed = new WeakMap();
  let disposed = false;
  let nextAnchor = 0;

  const getOrCreateState = (source) => {
    const sObj = extractSessionObject(source);
    const sid = extractSessionId(source);

    const st = sObj && byObj.get(sObj);
    if (st) {
      if (sid && !byId.has(sid)) {
        lruSet(byId, sid, st, maxEntries);
      }
      return st;
    }
    const known = sid && lruGet(byId, sid);
    if (known) {
      if (sObj) byObj.set(sObj, known);
      return known;
    }
    if (!sObj && !sid) return null;

    const fresh = {
      firstInput: '',
      latestInput: '',
      turn: 0,
      writeTurn: -1,
      coldNoticeSent: false,
      writeSeq: 0,
      writeAnchor: '',
    };
    resetActivity(fresh);
    if (sObj) byObj.set(sObj, fresh);
    if (sid) lruSet(byId, sid, fresh, maxEntries);
    return fresh;
  };

  const peekState = (source) => {
    const sObj = extractSessionObject(source);
    const tracked = sObj && byObj.get(sObj);
    if (tracked) return tracked;
    const sid = extractSessionId(source);
    return sid ? lruGet(byId, sid) ?? null : null;
  };

  const recordUserInput = (source, rawText, { turn, trusted = false } = {}) => {
    if (disposed || typeof rawText !== 'string') return;
    const text = rawText.slice(0, MAX_INPUT_CHARS).trim();
    if (!text) return;
    const st = getOrCreateState(source);
    if (!st) return;
    const parsedTurn = toOptionalNonNegativeInt(turn);
    if (parsedTurn !== undefined && parsedTurn !== st.turn) {
      resetActivity(st);
      st.turn = parsedTurn;
      st.writeTurn = -1;
    }
    // 同一轮可插入多条消息，不能因此抹除欠审或重置危险 Git 的确认次数。
    if (!st.firstInput) st.firstInput = text;
    st.latestInput = text;
    st.authorizedInput = trusted && rawText.length <= MAX_INPUT_CHARS ? text : '';
  };

  const noteTurnStart = (source, turn) => {
    if (disposed) return;
    const st = getOrCreateState(source);
    if (!st) return;
    const parsedTurn = toOptionalNonNegativeInt(turn);
    const nextTurn = parsedTurn !== undefined ? parsedTurn : st.turn + 1;
    st.activeTurn = nextTurn;
    if (nextTurn !== st.turn) {
      resetActivity(st);
      st.latestInput = '';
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


  const recordSubstantiveWrite = (source, { path, changedLines = 1 } = {}) => {
    if (disposed) return false;
    const session = extractSessionObject(source);
    let cwd = session?.header?.cwd ?? session?.cwd;
    try {
      const service = ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory;
      cwd = service?.get?.(session) || cwd;
    } catch {
      // 尚未绑定目录的会话仍可跟踪相对路径。
    }
    const file = sourceFile(path, cwd);
    if (!file || !Number.isFinite(changedLines) || changedLines <= 0) return false;
    const st = getOrCreateState(source);
    if (!st) return false;
    // A whole-turn verification cannot cover a mixture of workspaces, even after switching back.
    const root = !source?.host && typeof cwd === 'string' && isAbsolute(cwd) ? resolve(cwd) : '';
    const rel = root && relative(root, resolve(root, path));
    const inside = rel && !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
    if (!inside || (st.writeRoot !== undefined && st.writeRoot !== root)) st.writeRoot = '';
    else st.writeRoot = root;
    st.writeTurn = st.turn;
    if (st.files.size < 2048) st.files.add(file);
    st.changedLines += Math.ceil(changedLines);
    st.writeSeq++;
    st.writeAnchor = String(++nextAnchor);
    st.verification = 'none';
    st.verificationFailure = '';
    st.latestAttempt = undefined;
    return true;
  };

  const observeSuccessfulTool = (exec, result, stable = true) => {
    observed.delete(exec);
    if (disposed || !exec || toolFailure(exec, result)) return false;
    const name = exec.name || exec.toolName || exec.tool?.name || '';
    const args = exec?.arguments ?? exec?.args ?? {};
    if (!isWriteToolName(name) || (name === 'str_replace_editor'
      && !['create', 'str_replace', 'insert'].includes(args.command))) return false;
    const changes = writeChanges(name, args, result);
    if (!changes.length) return false;
    recordWriteToolInTurn(exec, name);
    const paths = new Set();
    let changed = false;
    for (const change of changes) {
      if (recordSubstantiveWrite(exec, change)) {
        changed = true;
        if (paths.size < 24 && change.path.length <= 1024) paths.add(change.path);
      }
    }
    if (changed && !stable) peekState(exec).writeRoot = '';
    if (changed && stable) observed.set(exec, [...paths]);
    return changed;
  };

  // 只对已识别的实机入口登记重试。旧请求无论先返回还是后返回，均不能覆盖最新尝试。
  const beginVerification = (exec) => {
    const st = !disposed && peekState(exec);
    if (!exec || typeof exec !== 'object' || !st?.files.size) return;
    st.latestAttempt = Symbol();
    attempts.set(exec, st.latestAttempt);
    st.verification = 'none';
    st.verificationFailure = failures.pending;
  };

  const recordVerificationFailure = (source, reason) => {
    const st = !disposed && peekState(source);
    if (!st?.files.size || attempts.get(source) !== st.latestAttempt || !Object.values(failures).includes(reason)) return false;
    st.verification = 'none';
    st.verificationFailure = reason;
    return true;
  };

  const recordVerification = (source, level) => {
    const st = !disposed && peekState(source);
    if (!st?.files?.size || VERIFICATION.indexOf(level) <= VERIFICATION.indexOf(st.verification)) return false;
    if (level === 'live' && attempts.get(source) !== st.latestAttempt) return false;
    if (level === 'live') st.verificationFailure = '';
    st.verification = level;
    return true;
  };

  const getTurnActivity = (source) => {
    const st = !disposed && peekState(source);
    return {
      files: st?.files?.size || 0,
      changedLines: st?.changedLines || 0,
      writeSeq: st?.files?.size ? st.writeSeq : 0,
      writeAnchor: st?.files?.size ? st.writeAnchor : '',
      // 兼容旧调用者。完成通知与子代理自述不构成独立审查证明。
      reviewed: false,
      verification: st?.verification || 'none',
      verificationFailure: st?.verificationFailure || '',
      gitAskCount: st?.gitAskCount || 0,
    };
  };

  const claimGitAsk = (source, limit) => {
    const st = !disposed && getOrCreateState(source);
    if (!st) return limit > 0;
    if (st.gitAskCount >= limit) return false;
    st.gitAskCount++;
    return true;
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
    const st = peekState(source);
    return st?.latestInput || st?.stepInput || '';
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
            noteTurnStart(session, event.data?.turn);
            return;
          }
          if (event.type === 'turn/end') {
            const st = peekState(session);
            if (st) delete st.activeTurn;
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
            const text = extractTextFromBlocks(event.data?.content ?? event.data?.message?.content ?? event.data?.text).trim();
            const msgTurn = toOptionalNonNegativeInt(event.data?.turn);
            if (text) {
              recordUserInput(session, text, {
                turn: msgTurn,
                trusted: kind === 'user' && [event.data?.role, event.data?.message?.role].every(role => !role || role === 'user'),
              });
            } else {
              const st = peekState(session);
              if (st) {
                st.latestInput = '';
                st.authorizedInput = '';
                st.stepInput = '';
                if (msgTurn !== undefined && msgTurn !== st.turn) {
                  resetActivity(st);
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
    observed = new WeakMap();
    attempts = new WeakMap();
  };

  return {
    recordUserInput,
    noteTurnStart,
    recordWriteToolInTurn,
    recordSubstantiveWrite,
    coversWrites(source, root) {
      const written = peekState(source)?.writeRoot;
      return !!written && relative(written, root) === '';
    },
    observeSuccessfulTool,
    observedPaths: exec => [...(observed.get(exec) ?? [])],
    beginVerification,
    recordVerificationFailure,
    recordVerification,
    getTurnActivity,
    claimGitAsk,
    hasWriteToolInTurn,
    getFirstUserInput,
    getLatestUserInput,
    // 预步上下文可能包含旧消息或其他插件合成内容，仅供匹配记忆。
    observeStepInput(source, text, changed) {
      if (disposed || typeof text !== 'string') return;
      const st = getOrCreateState(source);
      if (!st) return;
      if (changed && !st.latestInput) st.writeTurn = -1;
      st.stepInput = text.slice(0, MAX_INPUT_CHARS).trim();
    },
    getAuthorizedUserInput(source) {
      return disposed ? '' : peekState(source)?.authorizedInput || '';
    },
    getCurrentTurn,
    getActiveTurn(source) {
      const st = !disposed && peekState(source);
      return st && st.activeTurn === st.turn ? st.turn : undefined;
    },
    markColdNoticeSent,
    dispose,
  };
}
