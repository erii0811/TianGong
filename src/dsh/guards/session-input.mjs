/**
 * 天工 DSH 会话用户输入与轮次写入观测器（Wave 0 冻结共享底座）
 * - 通过 `ctx.on('session/event', ...)` 轻量追踪每个会话的首条用户消息、最近一条用户消息、当前轮次与本轮写入工具观测，
 *   供首轮 taskText 相关度排序、只读路径过滤、冷索引查找边界提示与 P3 事中安全围栏放行标记共用。
 * - 使用有界 LRU Map<sessionId>（上限 500）+ WeakMap<sessionObj>，避免内存泄漏并在 dispose() 时全量清空。
 */

import { posix } from 'node:path';
import { MEMORY_LIMITS } from '../shared/constants.mjs';

const MAX_INPUT_CHARS = 16384;

const WRITE_TOOL_NAME_RE = /(?:^|[_:/.-])(?:write|edit|replace|patch|create_file|delete_file|remove_file|rename_file|save_file|apply_patch|multi_replace|notebook_edit)/i;


const REVIEW_TOOLS = /^(?:task|subagent|spawn_agent|fork_agent|delegate|code_review|review_agent)$/i;
const REVIEW_TASK = /\b(?:review(?:er|ing)?|audit|inspect the diff)\b|审查|评审|审阅|复核|代码审计/i;
const IGNORED_SOURCES = /(?:^|\/)(?:node_modules|dist|docs?|tests?|__tests__|fixtures?|__fixtures__|spec|coverage|\.git|\.tiangong(?:-dsh)?)(?:\/|$)|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|poetry\.lock|go\.sum|composer\.lock|readme|license)$|(?:^|[./_-])(?:tests?|spec)(?:[._-]|$)|\.(?:mdx?|rst|txt|pdf|svg|ico|png|gif|jpe?g|webp|bmp|avif|lock|map|mp[34]|wav|woff2?)$/i;

function sourceFile(raw, cwd) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const path = raw.replace(/\\/g, '/');
  const root = typeof cwd === 'string' ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const normal = posix.normalize(root && path.startsWith(root + '/') ? path.slice(root.length + 1) : path);
  if (IGNORED_SOURCES.test(normal) || normal === '.') return '';
  return process.platform === 'win32' ? normal.toLowerCase() : normal;
}

function countChanges(oldText, newText) {
  const lines = (value) => typeof value === 'string' && value.length
    ? value.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const old = lines(oldText);
  const next = lines(newText);
  let start = 0;
  const min = Math.min(old.length, next.length);
  while (start < min && old[start] === next[start]) start++;
  let end = 0;
  while (start + end < min && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  return Math.max(old.length, next.length) - start - end;
}

function resetActivity(st) {
  st.stepInput = '';
  st.authorizedInput = '';
  st.files = new Set();
  st.changedLines = 0;
  st.reviewed = false;
  st.pendingReviews = new Map();
  st.verification = 'none';
  st.gitAskCount = 0;
  st.reviewAsks = 0;
  st.hygiene = new Map();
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
    resetActivity(st);
    if (!st.firstInput) st.firstInput = text;
    st.latestInput = text;
    st.authorizedInput = trusted && rawText.length <= MAX_INPUT_CHARS ? text : '';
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
    st.writeTurn = st.turn;
    if (st.files.size < 2048) st.files.add(file);
    st.changedLines += Math.ceil(changedLines);
    st.writeSeq++;
    st.writeAnchor = String(++nextAnchor);
    st.reviewed = false;
    st.reviewAsks = 0;
    st.pendingReviews.clear();
    st.verification = 'none';
    return true;
  };

  const recordReviewSubagent = (source) => {
    const st = !disposed && peekState(source);
    if (!st?.files?.size) return false;
    st.reviewed = true;
    return true;
  };

  const observeSuccessfulTool = (exec, result) => {
    if (disposed || !result || exec?.signal?.aborted || result.isError || result.error || result.ok === false
      || result.aborted || result.cancelled || result.canceled
      || /^(?:error|failed|failure|abort(?:ed)?|cancelled|canceled|timed_out|refusal)$/i.test(result.status || '')) return false;
    const name = exec?.toolName || exec?.name || exec?.tool?.name || '';
    const args = exec?.arguments ?? exec?.args ?? {};
    if (REVIEW_TOOLS.test(name)) {
      const purpose = [name, args.subagent_type, args.agentPreset, args.description, args.prompt, args.task].join(' ').replace(/_/g, ' ');
      if (!REVIEW_TASK.test(purpose) || /\b(?:do not|don't|skip) review\b|无需审查|不做审查/i.test(purpose)) return false;
      const value = result?.value;
      const status = value?.stopReason ?? value?.status ?? result?.status;
      if (value?.kind === 'activation' || status === 'running' || status === 'started') {
        const st = peekState(exec);
        if (st?.files.size && typeof value?.name === 'string' && value.name) {
          lruSet(st.pendingReviews, value.name, st.writeSeq, 32);
        }
        return false;
      }
      if (/^(?:spawn_agent|fork_agent)$/i.test(name) && !status) return false;
      return (typeof status === 'string' && /^(?:completed|success|succeeded|done)$/i.test(status)) && recordReviewSubagent(exec);
    }
    if (!isWriteToolName(name)) return false;
    if (/^(?:started|pending|running|queued|failed|aborted|canceled|cancelled|error)$/i.test(result.status ?? result.value?.status ?? '')) return false;
    recordWriteToolInTurn(exec, name);
    const diffs = result?.meta?.diffs;
    if (Array.isArray(diffs)) {
      let changed = false;
      for (const diff of diffs) {
        const wrote = recordSubstantiveWrite(exec, {
          path: diff?.path ?? args.file_path,
          changedLines: countChanges(diff?.oldText, diff?.newText),
        });
        changed ||= wrote;
      }
      return changed;
    }
    const lines = result?.meta?.changedLines ?? args.changedLines
      ?? (countChanges(args.old_string ?? args.oldText, args.new_string ?? args.newText ?? args.content) || 1);
    return recordSubstantiveWrite(exec, {
      path: args.file_path ?? args.filePath ?? args.path ?? args.target_file ?? result?.value?.path,
      changedLines: lines,
    });
  };

  const recordVerification = (source, level) => {
    const st = !disposed && peekState(source);
    if (!st?.files?.size || VERIFICATION.indexOf(level) <= VERIFICATION.indexOf(st.verification)) return false;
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
      reviewed: Boolean(st?.reviewed),
      verification: st?.verification || 'none',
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

  const claimReviewAsk = (source) => {
    const st = !disposed && peekState(source);
    if (!st) return true;
    if (st.reviewAsks >= 2) return false;
    st.reviewAsks++;
    return true;
  };

  const noteHygiene = (source, root, fingerprint) => {
    const st = !disposed && getOrCreateState(source);
    if (!st) return true;
    if (!fingerprint) return st.hygiene.delete(root);
    if (st.hygiene.get(root) === fingerprint) return false;
    lruSet(st.hygiene, root, fingerprint, 16);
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
          if (event.type === 'user/message') {
            const source = event.data?.source ?? event.data?.message?.source;
            const kind = source?.kind;
            const form = source?.form;
            // 宿主 activation 仅表示启动。只认本轮最后写入后登记、且宿主报告成功的子代理。
            if (kind === 'subagent-settled' && form === 'notice') {
              const name = /^Background subagent ([a-z0-9-]+)\s/i.exec(source.summary || '')?.[1];
              const st = peekState(session);
              if (name && st && st.pendingReviews.get(name) === st.writeSeq) {
                st.pendingReviews.delete(name);
                if (source.stopReason === 'completed') recordReviewSubagent(session);
              }
              return;
            }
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
                resetActivity(st);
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
    recordSubstantiveWrite,
    recordReviewSubagent,
    observeSuccessfulTool,
    recordVerification,
    getTurnActivity,
    claimGitAsk,
    claimReviewAsk,
    noteHygiene,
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
    markColdNoticeSent,
    dispose,
  };
}
