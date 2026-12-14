/**
 * 天工 DSH 情境触发提醒层（M1）
 * - 挂载 `tools/post-execute`（报错类别 error_category、路径 path）与 `agent/pre-step`（关键词 keyword）
 * - 同会话 3 类触发共享去重集合（WeakMap<session> + 有界 LRU Map<sessionId>），每条记忆每会话最多提醒 1 次
 * - 命中后异步 Fail-Open 调用 memoryService.recordHits（绝不写 ~/.tiangong）
 */

import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  MEMORY_LIMITS,
  REMINDER_MESSAGE_SOURCE_KIND,
  createDefaultSettings,
} from '../shared/constants.mjs';
import {
  ERROR_SIGNAL_RE,
  classifyErrorCategory,
  isNoiseErrorCategory,
} from '../../upstream/error-fingerprint.mjs';
import { compareMemoryDeliveryPriority } from '../../upstream/evolution-contract.mjs';
import {
  REMINDER_HEADER,
  renderReminderBlock,
} from '../../upstream/memory-delivery-format.mjs';
import { matchGlob, normalizeSlashes } from '../../upstream/path-glob.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { normalizeWorkspaceRoot } from '../../upstream/workspace-key.mjs';
import {
  redactMemoryRecord,
  redactTextForOutput,
  redactTriggerValueListInContext,
  stripControlAndBidi,
} from './types.mjs';

const PATH_ARG_FIELDS = Object.freeze([
  'path',
  'filePath',
  'file_path',
  'target_file',
  'TargetFile',
  'AbsolutePath',
  'files',
  'paths',
]);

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

function safeGetSettings(store) {
  try {
    const raw = store?.getSettings?.();
    if (raw && typeof raw === 'object') return raw;
  } catch {
    // ignore
  }
  return createDefaultSettings();
}

function extractPathString(val) {
  if (typeof val === 'string') {
    return stripControlAndBidi(val).trim();
  }
  if (val && typeof val === 'object') {
    for (const key of ['workspaceRoot', 'cwd', 'path', 'root', 'dir', 'directory']) {
      if (typeof val[key] === 'string' && val[key].trim()) {
        return stripControlAndBidi(val[key]).trim();
      }
    }
  }
  return '';
}

function extractSessionObject(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.session && typeof source.session === 'object') return source.session;
  if (source.agent?.session && typeof source.agent.session === 'object') return source.agent.session;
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
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function readDefaultWorkspaceRoot(defaultWorkspaceRoot) {
  let rawDefault = '';
  try {
    rawDefault = typeof defaultWorkspaceRoot === 'function'
      ? defaultWorkspaceRoot()
      : defaultWorkspaceRoot;
  } catch {
    rawDefault = '';
  }
  return extractPathString(rawDefault);
}

function notifyWorkspaceResolved(onWorkspaceResolved, workspaceRoot) {
  if (workspaceRoot && typeof onWorkspaceResolved === 'function') {
    try {
      onWorkspaceResolved(workspaceRoot);
    } catch {
      // ignore observer error
    }
  }
}

function resolveWorkspaceFromSessionOrExec(ctx, exec, defaultWorkspaceRoot, onWorkspaceResolved) {
  const wdService = getService(ctx, 'workingDirectory');
  const session = exec?.agent?.session ?? exec?.session;
  const sessionId = extractSessionId(exec);

  if (wdService && typeof wdService.get === 'function') {
    if (session !== undefined && session !== null) {
      try {
        const direct = extractPathString(wdService.get(session));
        if (direct) {
          notifyWorkspaceResolved(onWorkspaceResolved, direct);
          return direct;
        }
      } catch {
        // ignore
      }
    }
    if (sessionId) {
      try {
        const byId = extractPathString(wdService.get(sessionId));
        if (byId) {
          notifyWorkspaceResolved(onWorkspaceResolved, byId);
          return byId;
        }
      } catch {
        // ignore
      }
    }
  }

  const fromExec = (
    extractPathString(exec?.cwd)
    || extractPathString(exec?.workspaceRoot)
    || extractPathString(exec?.agent?.cwd)
    || ''
  );
  if (fromExec) {
    notifyWorkspaceResolved(onWorkspaceResolved, fromExec);
    return fromExec;
  }

  return readDefaultWorkspaceRoot(defaultWorkspaceRoot) || '';
}

function pushContentBlocks(chunks, val) {
  if (typeof val === 'string') {
    if (val) chunks.push(val);
    return;
  }
  if (val instanceof Error) {
    const msg = val.stack || val.message || '';
    if (msg) chunks.push(msg);
    return;
  }
  if (Array.isArray(val)) {
    for (const part of val) {
      if (typeof part === 'string') {
        if (part) chunks.push(part);
      } else if (part && typeof part === 'object' && typeof part.text === 'string' && part.text) {
        chunks.push(part.text);
      }
    }
    return;
  }
  if (val && typeof val === 'object') {
    if (typeof val.message === 'string' && val.message) chunks.push(val.message);
    if (typeof val.text === 'string' && val.text) chunks.push(val.text);
    if (typeof val.stderr === 'string' && val.stderr) chunks.push(val.stderr);
    if (Array.isArray(val.content)) pushContentBlocks(chunks, val.content);
  }
}

function extractToolResultText(result) {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result;
  if (result instanceof Error) return result.stack || result.message || '';
  if (typeof result !== 'object') return String(result);

  const chunks = [];
  for (const field of ['text', 'message', 'stderr', 'stdout', 'output', 'error', 'value', 'result']) {
    pushContentBlocks(chunks, result[field]);
  }
  pushContentBlocks(chunks, result.content);

  if (chunks.length > 0) return chunks.join('\n');
  try {
    return JSON.stringify(result) || '';
  } catch {
    return '';
  }
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof message.text === 'string') return message.text;
  return '';
}

function parseRawToolArguments(rawArgs) {
  if (isPlainRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs);
      return isPlainRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractRawPathsFromArgs(rawArgs) {
  const argsObj = parseRawToolArguments(rawArgs);
  if (!argsObj) return [];
  const candidates = [];

  const pushVal = (val) => {
    if (typeof val === 'string') {
      const clean = stripControlAndBidi(val).trim();
      if (clean && !clean.includes('\0') && !unsafeMemoryPath(clean)) {
        candidates.push(clean);
      }
      return;
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const field of ['path', 'filePath', 'file_path', 'target_file', 'TargetFile', 'AbsolutePath']) {
        if (typeof val[field] === 'string') {
          pushVal(val[field]);
          break;
        }
      }
    }
  };

  for (const field of PATH_ARG_FIELDS) {
    const val = argsObj[field];
    if (val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      for (const item of val) pushVal(item);
    } else {
      pushVal(val);
    }
  }

  return candidates;
}

function isDriveOrPosixAbsolute(p) {
  return isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/');
}

function toWorkspaceRelativePosixPath(rawPath, workspaceRoot) {
  const cleanRaw = stripControlAndBidi(rawPath || '').trim();
  if (!cleanRaw || cleanRaw.includes('\0')) return '';

  const cleanWs = stripControlAndBidi(workspaceRoot || '').trim();
  if (!cleanWs) {
    return normalizeSlashes(cleanRaw);
  }

  const wsAbs = resolve(cleanWs);
  if (!isDriveOrPosixAbsolute(cleanRaw)) {
    const targetAbs = resolve(wsAbs, cleanRaw);
    const rel = relative(wsAbs, targetAbs);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return '';
    }
    return normalizeSlashes(rel);
  }

  const targetAbs = resolve(cleanRaw);
  const rel = relative(wsAbs, targetAbs);
  if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return normalizeSlashes(rel);
  }

  // 回退尝试 worktree 折叠后的主仓根路径（针对跨 worktree 绝对路径场景）
  try {
    const normWs = normalizeWorkspaceRoot(cleanWs, { collapseWorktree: true, requireExists: false });
    const normTarget = normalizeWorkspaceRoot(cleanRaw, { collapseWorktree: false, requireExists: false });
    const normWsPrefix = normWs.endsWith('/') ? normWs : `${normWs}/`;
    const cmpWs = process.platform === 'win32' ? normWsPrefix.toLowerCase() : normWsPrefix;
    const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
    if (cmpTarget.startsWith(cmpWs)) {
      return normalizeSlashes(normTarget.slice(normWsPrefix.length));
    }
  } catch {
    // ignore
  }

  return '';
}

function extractRelativePaths(rawArgs, workspaceRoot) {
  const rawPaths = extractRawPathsFromArgs(rawArgs);
  const seen = new Set();
  const out = [];
  for (const rawPath of rawPaths) {
    const rel = toWorkspaceRelativePosixPath(rawPath, workspaceRoot);
    if (!rel) continue;
    const dedup = rel.toLowerCase();
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push(rel);
  }
  return out;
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
 * 评估工具执行结果是否命中活跃记忆的 `errorCategories` 触发器。
 */
export function evaluateErrorCategoryTrigger(entries, { result, resultText, excludedKeys } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const text = typeof resultText === 'string' ? resultText : extractToolResultText(result);
  const hasErrorSignal = Boolean(result?.isError) || (text ? ERROR_SIGNAL_RE.test(text) : false);
  if (!hasErrorSignal) return [];

  const category = classifyErrorCategory(text);
  if (!category || category === 'other' || isNoiseErrorCategory(category)) {
    return [];
  }

  const lowerCategory = String(category).toLowerCase();
  const ordered = entries.slice().sort(compareMemoryDeliveryPriority);
  const matched = [];

  for (const entry of ordered) {
    if (!entry || entry.disabled || !entry.key) continue;
    if (excludedKeys?.has(entry.key)) continue;
    const cats = Array.isArray(entry.triggers?.errorCategories) ? entry.triggers.errorCategories : [];
    const hit = cats.some((cat) => String(cat || '').trim().toLowerCase() === lowerCategory);
    if (hit) {
      matched.push({
        entry,
        trigger: { kind: 'error_category', value: category },
      });
    }
  }

  return matched;
}

/**
 * 评估工具路径参数是否命中活跃记忆的 `paths` Glob 触发器。
 */
export function evaluatePathTriggers(
  entries,
  { exec, arguments: directArgs, args, workspaceRoot = '', excludedKeys } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const rawArgs = exec?.arguments ?? exec?.args ?? directArgs ?? args;
  const relPaths = extractRelativePaths(rawArgs, workspaceRoot);
  if (relPaths.length === 0) return [];

  const ordered = entries.slice().sort(compareMemoryDeliveryPriority);
  const matched = [];

  for (const entry of ordered) {
    if (!entry || entry.disabled || !entry.key) continue;
    if (excludedKeys?.has(entry.key)) continue;
    const patterns = Array.isArray(entry.triggers?.paths) ? entry.triggers.paths : [];
    if (patterns.length === 0) continue;

    let hitPath = '';
    for (const pat of patterns) {
      if (typeof pat !== 'string' || !pat.trim()) continue;
      for (const relPath of relPaths) {
        if (matchGlob(pat, relPath)) {
          hitPath = relPath;
          break;
        }
      }
      if (hitPath) break;
    }

    if (hitPath) {
      matched.push({
        entry,
        trigger: { kind: 'path', value: hitPath },
      });
    }
  }

  return matched;
}

/**
 * 评估新用户消息是否命中活跃记忆的 `keywords` 触发器（大小写不敏感子串匹配）。
 */
export function evaluateKeywordTriggers(entries, { messages, text, excludedKeys } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const texts = [];
  if (typeof text === 'string' && text.trim()) {
    texts.push(text);
  }
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg?.source?.kind !== 'user') continue;
      const msgText = extractMessageText(msg);
      if (msgText.trim()) texts.push(msgText);
    }
  }

  const combinedLower = texts.join('\n').toLowerCase();
  if (!combinedLower.trim()) return [];

  const ordered = entries.slice().sort(compareMemoryDeliveryPriority);
  const matched = [];

  for (const entry of ordered) {
    if (!entry || entry.disabled || !entry.key) continue;
    if (excludedKeys?.has(entry.key)) continue;
    const keywords = Array.isArray(entry.triggers?.keywords) ? entry.triggers.keywords : [];
    if (keywords.length === 0) continue;

    let hitKeyword = '';
    for (const kw of keywords) {
      const clean = stripControlAndBidi(kw || '').trim();
      if (!clean) continue;
      if (combinedLower.includes(clean.toLowerCase())) {
        hitKeyword = clean;
        break;
      }
    }

    if (hitKeyword) {
      matched.push({
        entry,
        trigger: { kind: 'keyword', value: hitKeyword },
      });
    }
  }

  return matched;
}

/**
 * 构造对齐 DSH 原生消息结构的只读冻结提醒消息。
 */
export function buildReminderMessage(matchedItems, { maxCharsPerBlock } = {}) {
  const list = (Array.isArray(matchedItems) ? matchedItems : [])
    .map((item) => (item?.entry ? item : { entry: item, trigger: null }))
    .filter((item) => Boolean(item.entry));

  if (list.length === 0) return null;

  const safeList = list.map(({ entry, trigger }) => {
    const safeEntry = redactMemoryRecord(entry);
    const safeTrigger = trigger && typeof trigger === 'object'
      ? {
          ...trigger,
          value: trigger.value !== undefined
            ? redactTriggerValueListInContext([String(trigger.value)], {
                title: safeEntry.title,
                body: safeEntry.body,
                rawTitle: String(entry?.title ?? ''),
                rawBody: String(entry?.body ?? ''),
              })[0]
            : trigger.value,
        }
      : trigger;
    return {
      entry: safeEntry,
      trigger: safeTrigger,
    };
  });

  const blocks = safeList.map(({ entry, trigger }) => {
    const adaptedEntry = {
      ...entry,
      scope: entry.scope === 'project' ? 'project_private' : entry.scope,
    };
    return renderReminderBlock(
      adaptedEntry,
      {
        body: entry.body,
        why: entry.why,
        howToApply: entry.howToApply,
      },
      {
        trigger,
        maxChars: maxCharsPerBlock,
      },
    );
  });

  const text = redactTextForOutput([REMINDER_HEADER, ...blocks].join('\n\n'));
  const titleSummary = safeList
    .map(({ entry }) => `#${entry.id ?? '?'} ${String(entry.title || '').trim()}`.trim())
    .join('；');
  const rawSummary = `天工记忆提醒（${safeList.length} 条）：${titleSummary}`;
  const safeSummary = redactTextForOutput(rawSummary);
  const summary = Array.from(safeSummary).slice(0, 180).join('');

  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([
      Object.freeze({
        type: 'text',
        text,
      }),
    ]),
    source: Object.freeze({
      kind: REMINDER_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary,
    }),
  });
}

function recordNativeHitsAsync(memoryService, matched, workspaceRoot, logger) {
  if (typeof memoryService?.recordHits !== 'function') return;
  const nativeKeys = [];
  for (const item of matched) {
    const entry = item?.entry;
    if (!entry || entry.readOnly) continue;
    if (entry.source !== 'project' && entry.source !== 'global') continue;
    if (entry.key) nativeKeys.push(entry.key);
  }
  if (nativeKeys.length === 0) return;
  Promise.resolve(memoryService.recordHits(nativeKeys, { workspaceRoot })).catch((err) => {
    logger?.warn?.(`[tiangong-reminders] Failed to record memory hits: ${err?.message ?? err}`);
  });
}

/**
 * 在 DSH Host 上挂载 3 类情境触发提醒（tools/post-execute 与 agent/pre-step）。
 * 返回幂等清理函数，卸载时自动移除监听并清空会话去重状态。
 */
export function installMemoryReminders(
  ctx,
  { store, memoryService, defaultWorkspaceRoot = '', onWorkspaceResolved, logger } = {},
) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-reminders') : ctx?.logger);
  let sessionObjMap = new WeakMap();
  const sessionIdMap = new Map();
  let disposed = false;

  const getRemindedSet = (source) => {
    const sessionObj = extractSessionObject(source);
    const sessionId = extractSessionId(source);

    if (sessionObj && sessionObjMap.has(sessionObj)) {
      const set = sessionObjMap.get(sessionObj);
      if (sessionId && !sessionIdMap.has(sessionId)) {
        const sessionRef = typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
        lruSet(sessionIdMap, sessionId, { set, sessionRef }, MEMORY_LIMITS.maxSessionCacheEntries);
      }
      return set;
    }

    if (sessionId && sessionIdMap.has(sessionId)) {
      const entry = lruGet(sessionIdMap, sessionId);
      if (entry?.set) {
        if (sessionObj) {
          sessionObjMap.set(sessionObj, entry.set);
        }
        return entry.set;
      }
    }

    const fresh = new Set();
    if (sessionObj) {
      sessionObjMap.set(sessionObj, fresh);
    }
    if (sessionId) {
      const sessionRef = sessionObj && typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
      lruSet(sessionIdMap, sessionId, { set: fresh, sessionRef }, MEMORY_LIMITS.maxSessionCacheEntries);
    }
    return fresh;
  };

  const clearSessionState = () => {
    sessionObjMap = new WeakMap();
    sessionIdMap.clear();
  };

  if (typeof ctx?.on !== 'function' || !memoryService || typeof memoryService.listActiveForDelivery !== 'function') {
    activeLogger?.warn?.('[tiangong-reminders] ctx.on or memoryService is unavailable; skipping reminder hooks.');
    const noop = () => {
      clearSessionState();
    };
    noop.clearSessionState = clearSessionState;
    return noop;
  }

  const onPostExecute = async (exec, result, next) => {
    const runNext = () => (typeof next === 'function' ? next() : result);
    if (disposed || exec?.signal?.aborted) {
      return runNext();
    }

    const settings = safeGetSettings(store);
    if (settings?.memory?.enabled === false || settings?.memory?.remindersEnabled === false) {
      return runNext();
    }

    const resultText = extractToolResultText(result);
    const hasErrorSignal = Boolean(result?.isError) || (resultText ? ERROR_SIGNAL_RE.test(resultText) : false);
    const rawPathCandidates = extractRawPathsFromArgs(exec?.arguments ?? exec?.args);
    if (!hasErrorSignal && rawPathCandidates.length === 0) {
      return runNext();
    }

    const workspaceRoot = resolveWorkspaceFromSessionOrExec(ctx, exec, defaultWorkspaceRoot, onWorkspaceResolved);
    let activeEntries = [];
    try {
      activeEntries = await memoryService.listActiveForDelivery({ workspaceRoot });
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-reminders] Failed to load active memories on tools/post-execute: ${err?.message ?? err}`);
      return runNext();
    }

    const latestSettings = safeGetSettings(store);
    if (
      disposed
      || exec?.signal?.aborted
      || latestSettings?.memory?.enabled === false
      || latestSettings?.memory?.remindersEnabled === false
      || !Array.isArray(activeEntries)
      || activeEntries.length === 0
    ) {
      return runNext();
    }

    const remindedSet = getRemindedSet(exec);
    const errorMatches = hasErrorSignal
      ? evaluateErrorCategoryTrigger(activeEntries, { result, resultText, excludedKeys: remindedSet })
      : [];

    const excludedForPath = new Set(remindedSet);
    for (const m of errorMatches) {
      if (m.entry?.key) excludedForPath.add(m.entry.key);
    }

    const pathMatches = rawPathCandidates.length > 0
      ? evaluatePathTriggers(activeEntries, { exec, workspaceRoot, excludedKeys: excludedForPath })
      : [];

    const matched = [...errorMatches, ...pathMatches];
    if (matched.length === 0) {
      return runNext();
    }

    const downstream = await runNext();
    if (disposed) return downstream;

    // 并发场景下再次复核去重，避免同会话并发工具调用重复提醒同一条记忆
    const freshMatched = matched.filter((m) => m.entry?.key && !remindedSet.has(m.entry.key));
    if (freshMatched.length === 0) {
      return downstream;
    }

    const reminderMsg = buildReminderMessage(freshMatched);
    if (!reminderMsg) {
      return downstream;
    }

    for (const m of freshMatched) {
      remindedSet.add(m.entry.key);
    }
    recordNativeHitsAsync(memoryService, freshMatched, workspaceRoot, activeLogger);

    const base = downstream && typeof downstream === 'object' ? downstream : {};
    const prevContexts = Array.isArray(base.additionalContexts) ? base.additionalContexts : [];
    return {
      ...base,
      additionalContexts: [...prevContexts, reminderMsg],
    };
  };

  const onPreStep = async (payload, next) => {
    const decision = typeof next === 'function' ? await next() : undefined;
    if (
      disposed
      || payload?.signal?.aborted
      || !decision
      || decision.kind === 'reject'
      || !Array.isArray(decision.messages)
    ) {
      return decision;
    }

    const settings = safeGetSettings(store);
    if (settings?.memory?.enabled === false || settings?.memory?.remindersEnabled === false) {
      return decision;
    }

    const candidateMessages = decision.messages.length > 0
      ? decision.messages
      : (Array.isArray(payload?.messages) ? payload.messages : []);
    const userMessages = candidateMessages.filter((m) => m?.source?.kind === 'user');
    if (userMessages.length === 0) {
      return decision;
    }

    const workspaceRoot = resolveWorkspaceFromSessionOrExec(ctx, payload, defaultWorkspaceRoot, onWorkspaceResolved);
    let activeEntries = [];
    try {
      activeEntries = await memoryService.listActiveForDelivery({ workspaceRoot });
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-reminders] Failed to load active memories on agent/pre-step: ${err?.message ?? err}`);
      return decision;
    }

    const latestSettings = safeGetSettings(store);
    if (
      disposed
      || payload?.signal?.aborted
      || latestSettings?.memory?.enabled === false
      || latestSettings?.memory?.remindersEnabled === false
      || !Array.isArray(activeEntries)
      || activeEntries.length === 0
    ) {
      return decision;
    }

    const remindedSet = getRemindedSet(payload);
    const matched = evaluateKeywordTriggers(activeEntries, {
      messages: userMessages,
      excludedKeys: remindedSet,
    });
    if (matched.length === 0) {
      return decision;
    }

    const reminderMsg = buildReminderMessage(matched);
    if (!reminderMsg) {
      return decision;
    }

    for (const m of matched) {
      if (m.entry?.key) remindedSet.add(m.entry.key);
    }
    recordNativeHitsAsync(memoryService, matched, workspaceRoot, activeLogger);

    return {
      ...decision,
      messages: [...decision.messages, reminderMsg],
    };
  };

  const unsubscribers = [];
  const registerHook = (eventName, fn) => {
    const off = ctx.on(eventName, fn);
    unsubscribers.push(() => {
      if (typeof off === 'function') {
        off();
      } else if (typeof off?.dispose === 'function') {
        off.dispose();
      } else if (typeof ctx?.off === 'function') {
        ctx.off(eventName, fn);
      }
    });
  };

  try {
    registerHook('tools/post-execute', onPostExecute);
    registerHook('agent/pre-step', onPreStep);
  } catch (err) {
    while (unsubscribers.length > 0) {
      const fn = unsubscribers.pop();
      try {
        fn();
      } catch {
        // ignore rollback error
      }
    }
    clearSessionState();
    throw err;
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    while (unsubscribers.length > 0) {
      const fn = unsubscribers.pop();
      try {
        fn();
      } catch {
        // ignore cleanup error
      }
    }
    clearSessionState();
  };
  dispose.clearSessionState = clearSessionState;

  return dispose;
}
