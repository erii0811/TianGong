/**
 * 天工 DSH 情境触发提醒层（M1）
 * - 挂载 `tools/post-execute`（报错类别 error_category、路径 path）与 `agent/pre-step`（关键词 keyword）
 * - 同会话 3 类触发共享去重集合（WeakMap<session> + 有界 LRU Map<sessionId>），每条记忆每会话最多提醒 1 次
 * - 命中后异步 Fail-Open 调用 memoryService.recordHits（绝不写 ~/.tiangong）
 */

import { sessionWorkspaceById } from '../host/workspaces.mjs';
import { classify, identity, learnedTrigger, relevance } from '../context/relevance.mjs';
import { userText } from './intent.mjs';
import { remoteWorkspace } from '../shared/workspace.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  MEMORY_LIMITS,
  REMINDER_MESSAGE_SOURCE_KIND,
} from '../shared/constants.mjs';
import { getMemorySettings } from './store-access.mjs';
import { isReadOnlyQuestionPrompt } from '../guards/escape-hatch.mjs';
import { isWriteToolName } from '../guards/session-input.mjs';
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
  parsePositiveInt,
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

const WRITE_HOW_TO_APPLY_RE = /(?:更新|改造|编辑|修改|重构|编写)/;
const READ_HOW_TO_APPLY_RE = /(?:阅读|查阅|分析|检查|查看|只读)/;
const MEMORY_GET_TOOL_RE = /(?:^|[_:/.-])memory_get(?:$|[_:/.-])/i;
const MAX_READ_BODIES_PER_TURN = 50;
const CREATED_COMPLETED_HEADER_RE = /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?/i;
const TASK_COMPLETION_HEADER_RE =
  /^Task id "[^"\r\n]+" finished with result:\r?\n(?:Duration:[^\r\n]*\r?\n)?/i;
const STARTED_NOISE_RE =
  /^(?:Command running in background|Started background command|Background command ID|Tool is running as a background task|(?:Command|Task) (?:has been )?started (?:in (?:the )?background|with (?:task )?id))\b/i;
const CANCELLED_SIGNAL_RE =
  /^(?:(?:tool (?:call|execution)|operation|command|task|request) (?:was )?cancel(?:l)?ed\b|cancel(?:l)?ed\b|已取消|用户取消)/i;
const TIMER_WAKEUP_RE = /^(?:\[(?:monitor|timer|schedule|cron)\]|Timer\s+(?:fired|wakeup)\b)/i;

function stripResultEnvelope(rawText) {
  const trimmed = stripControlAndBidi(String(rawText ?? '')).trim();
  if (!trimmed) return '';
  const afterCreated = trimmed.replace(CREATED_COMPLETED_HEADER_RE, '').trimStart();
  return afterCreated.replace(TASK_COMPLETION_HEADER_RE, '').trimStart();
}

function isNonTerminalNoiseResult(result, strippedText) {
  if (result && typeof result === 'object') {
    if (result.cancelled || result.canceled || result.aborted) return true;
    const status = String(result.status || '').trim().toUpperCase();
    if (/^(?:CANCELED|CANCELLED|ABORTED|PENDING|REQUESTED|QUEUED|RUNNING|STARTED|IN_PROGRESS|EXECUTING)$/.test(status)) {
      return true;
    }
  }
  if (!strippedText) return false;
  if (STARTED_NOISE_RE.test(strippedText) || CANCELLED_SIGNAL_RE.test(strippedText)) {
    return true;
  }
  const hasExplicitExitOrError = Boolean(
    (result && typeof result === 'object' && (
      result.isError === true
      || result.is_error === true
      || result.ok === false
      || Number.isInteger(result.exitCode)
      || Number.isInteger(result.exit_code)
      || Number.isInteger(result.code)
      || Number.isInteger(result.statusCode)
    ))
    || /^command exited with code \d+\b/i.test(strippedText),
  );
  return !hasExplicitExitOrError && TIMER_WAKEUP_RE.test(strippedText);
}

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

function remindersEnabled(store) {
  if (store?.readOnly) return false;
  const memory = getMemorySettings(store);
  return memory.enabled !== false && memory.remindersEnabled !== false;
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
  if (remoteWorkspace(wdService, exec)) throw new Error('远程工作区不提供本地记忆。');
  const session = exec?.agent?.session ?? exec?.session;
  if (!session || typeof session === 'string') {
    const root = sessionWorkspaceById(ctx, extractSessionId(exec));
    if (root) {
      notifyWorkspaceResolved(onWorkspaceResolved, root);
      return root;
    }
  }

  if (session && typeof session === 'object' && typeof wdService?.get === 'function') {
    try {
      const direct = extractPathString(wdService.get(session));
      if (direct) {
        notifyWorkspaceResolved(onWorkspaceResolved, direct);
        return direct;
      }
    } catch { /* fail closed below */ }
    throw new Error('当前工作区不可用。');
  }

  const fromExec = (
    extractPathString(exec?.cwd)
    || extractPathString(exec?.workspaceRoot)
    || extractPathString(exec?.agent?.cwd)
    || extractPathString(session?.header?.cwd)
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

function oneLineText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function isTruncatedText(text) {
  const trimmed = String(text ?? '').trimEnd();
  if (!trimmed) return false;
  if (trimmed.endsWith('…')) return true;
  if (/(?:\[truncated\]|\.\.\.\s*\(?truncated\)?|（已截断）)$/i.test(trimmed)) return true;
  return false;
}

function parseDetailLines(detail) {
  const lines = String(detail ?? '').split('\n');
  let howToApply = '';
  let why = '';
  if (lines.length > 0 && lines[lines.length - 1].startsWith('适用条件：')) {
    howToApply = oneLineText(lines.pop().slice('适用条件：'.length));
  }
  if (lines.length > 0 && lines[lines.length - 1].startsWith('为什么：')) {
    why = oneLineText(lines.pop().slice('为什么：'.length));
  }
  return {
    body: lines.join('\n').trim(),
    why,
    howToApply,
  };
}

function parseFullMemorySection(section) {
  const firstLine = section.split('\n', 1)[0] || '';
  const idMatch = /^#([1-9]\d*)\b/.exec(firstLine);
  const keyMatch = /\bkey=([^\s,)]+)/.exec(firstLine);
  const bodyMatch = /(?:^|\n)Body:\n([\s\S]*?)(?=\n(?:Why|How to apply|Triggers): |\s*$)/.exec(section);
  const whyMatch = /(?:^|\n)Why: ([\s\S]*?)(?=\n(?:How to apply|Triggers): |\s*$)/.exec(section);
  const howMatch = /(?:^|\n)How to apply: ([\s\S]*?)(?=\nTriggers: |\s*$)/.exec(section);
  return {
    id: idMatch ? parsePositiveInt(idMatch[1]) : null,
    key: keyMatch ? keyMatch[1].trim() : '',
    hasFullBlockLabels: Boolean(bodyMatch || whyMatch || howMatch),
    body: bodyMatch ? bodyMatch[1].trim() : '',
    why: whyMatch ? oneLineText(whyMatch[1]) : '',
    howToApply: howMatch ? oneLineText(howMatch[1]) : '',
  };
}

function matchesDetailInPlainText(readStr, detail) {
  let idx = readStr.indexOf(detail);
  while (idx >= 0) {
    const atLineStart = idx === 0 || readStr[idx - 1] === '\n';
    const afterIdx = idx + detail.length;
    const lineEnd = readStr.indexOf('\n', afterIdx);
    const tailOnLine = (lineEnd >= 0 ? readStr.slice(afterIdx, lineEnd) : readStr.slice(afterIdx)).trim();
    if (atLineStart && tailOnLine === '') {
      return true;
    }
    idx = readStr.indexOf(detail, afterIdx);
  }
  return false;
}

function sanitizeMatchedItem(entry, trigger) {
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
  return { entry: safeEntry, trigger: safeTrigger };
}

function renderMatchedReminderBlock(safeEntry, safeTrigger, maxCharsPerBlock) {
  const adaptedEntry = {
    ...safeEntry,
    scope: safeEntry.scope === 'project' ? 'project_private' : safeEntry.scope,
  };
  const rendered = renderReminderBlock(
    adaptedEntry,
    {
      body: safeEntry.body,
      why: safeEntry.why,
      howToApply: safeEntry.howToApply,
    },
    {
      trigger: safeTrigger,
      maxChars: maxCharsPerBlock,
    },
  );
  return safeEntry.id == null ? rendered.replace(/^#(?:null|undefined) /,'') : rendered;
}

function normalizeTriggerSignaturePart(triggers) {
  if (!triggers || typeof triggers !== 'object') return '';
  const norm = (arr, lower = false) => [...new Set(
    (Array.isArray(arr) ? arr : [])
      .map((v) => stripControlAndBidi(String(v ?? '')).replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .map((v) => (lower ? v.toLowerCase() : v)),
  )].sort();
  const errorCategories = norm(triggers.errorCategories ?? triggers.error_categories, true);
  const paths = norm(triggers.paths, false);
  const keywords = norm(triggers.keywords, false);
  if (errorCategories.length === 0 && paths.length === 0 && keywords.length === 0) return '';
  return createHash('sha256')
    .update(JSON.stringify([errorCategories, paths, keywords]))
    .digest('hex')
    .slice(0, 12);
}

/**
 * 计算单条记忆的内容版本指纹（updatedMs + contentHash + 规范化触发器摘要；均缺失时退化为 `'static'`）。
 */
export function memoryRevisionToken(entry) {
  if (!entry || typeof entry !== 'object') return 'static';
  const rawUpdated = Number(entry.updatedMs);
  const updatedPart = Number.isFinite(rawUpdated) && rawUpdated > 0 ? String(Math.trunc(rawUpdated)) : '';
  const hashPart = typeof entry.contentHash === 'string' && entry.contentHash.trim()
    ? entry.contentHash.trim()
    : '';
  const trigPart = normalizeTriggerSignaturePart(entry.triggers);
  if (!updatedPart && !hashPart && !trigPart) return 'static';
  const base = updatedPart || hashPart ? `${updatedPart}:${hashPart}` : 'static';
  return trigPart ? `${base}:t=${trigPart}` : base;
}

/**
 * 统一判断一条记忆是否已在本会话提醒过：兼容旧版 Set<key> 与新版 Map<key, versionString>。
 */
export function isEntryAlreadyReminded(entry, excluded) {
  if (!entry?.key || !excluded) return false;
  if (typeof excluded.get === 'function' && typeof excluded.has === 'function') {
    if (!excluded.has(entry.key)) return false;
    return excluded.get(entry.key) === memoryRevisionToken(entry);
  }
  if (typeof excluded.has === 'function') {
    return excluded.has(entry.key);
  }
  return false;
}

function isExcludedEntry(entry, excludedKeys, remindedVersions) {
  if (isEntryAlreadyReminded(entry, excludedKeys)) return true;
  if (remindedVersions && remindedVersions !== excludedKeys && isEntryAlreadyReminded(entry, remindedVersions)) {
    return true;
  }
  return false;
}

/**
 * 判断该条记忆渲染出的详情正文（去掉首行标题后）是否已完整包含在本轮 `memory_get` 成功返回的正文中（且不含截断省略号 `…`）。
 */
export function isReminderFullTextSeenInTurn(readTexts, entry, block) {
  const texts = typeof readTexts === 'string'
    ? [readTexts]
    : (readTexts && typeof readTexts[Symbol.iterator] === 'function'
      ? [...readTexts].filter((t) => typeof t === 'string' && t.trim())
      : []);
  if (texts.length === 0) return false;

  let resolvedBlock = typeof block === 'string' ? block : '';
  if (!resolvedBlock.trim() && entry && typeof entry === 'object') {
    const safe = redactMemoryRecord(entry);
    resolvedBlock = renderMatchedReminderBlock(safe, null);
  }
  if (!resolvedBlock.trim()) return false;

  const normBlock = resolvedBlock.replace(/\r\n?/g, '\n').trim();
  const nlIdx = normBlock.indexOf('\n');
  const detail = nlIdx >= 0 ? normBlock.slice(nlIdx + 1).trim() : '';
  if (!detail || detail.includes('…')) return false;

  const detailParts = parseDetailLines(detail);
  const entryKey = typeof entry?.key === 'string' ? entry.key.trim() : '';
  const entryId = parsePositiveInt(entry?.id);

  for (const rawRead of texts) {
    const readStr = String(rawRead).replace(/\r\n?/g, '\n');
    if (isTruncatedText(readStr)) continue;

    const sections = readStr.split(/\n{1,2}---\n{1,2}(?=#)/);
    let handledAsFullBlock = false;
    let hasMemoryHeaderMismatch = false;
    for (const rawSection of sections) {
      const section = rawSection.trim();
      if (!section || isTruncatedText(section)) continue;
      const parsed = parseFullMemorySection(section);
      const firstLine = section.split('\n', 1)[0] || '';
      const looksLikeMemoryHeader = /^#([1-9]\d*)(?:\s+\[|.*\bkey=[^\s,)]+)/.test(firstLine)
        || /\bkey=[^\s,)]+/.test(firstLine);
      const idMismatch = parsed.id !== null && entryId !== null && parsed.id !== entryId;
      const keyMismatch = Boolean(parsed.key && entryKey && parsed.key !== entryKey);
      if (!parsed.hasFullBlockLabels) {
        if (looksLikeMemoryHeader && (idMismatch || keyMismatch)) {
          hasMemoryHeaderMismatch = true;
        }
        continue;
      }
      handledAsFullBlock = true;
      if (keyMismatch || idMismatch) continue;
      const bodyOk = detailParts.body ? parsed.body === detailParts.body : !parsed.body;
      const whyOk = !detailParts.why || parsed.why === detailParts.why;
      const howOk = !detailParts.howToApply || parsed.howToApply === detailParts.howToApply;
      if (bodyOk && whyOk && howOk && (detailParts.body || detailParts.why || detailParts.howToApply)) {
        return true;
      }
    }

    if (!handledAsFullBlock && !hasMemoryHeaderMismatch && matchesDetailInPlainText(readStr, detail)) {
      return true;
    }
  }

  return false;
}

/**
 * 评估工具执行结果是否命中活跃记忆的 `errorCategories` 触发器。
 */
export function evaluateErrorCategoryTrigger(entries, { result, resultText, excludedKeys, remindedVersions } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const rawText = typeof resultText === 'string' ? resultText : extractToolResultText(result);
  const text = stripResultEnvelope(rawText);
  if (isNonTerminalNoiseResult(result, text)) return [];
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
    if (isExcludedEntry(entry, excludedKeys, remindedVersions)) continue;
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
 * 评估工具路径参数是否命中活跃记忆的 `paths` Glob 触发器（支持只读提问场景过滤仅写入改造类路径提醒）。
 */
export function evaluatePathTriggers(
  entries,
  {
    exec,
    arguments: directArgs,
    args,
    workspaceRoot = '',
    excludedKeys,
    remindedVersions,
    latestUserInput,
    userInput,
    hasWriteToolInTurn,
    sessionInputTracker,
  } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const rawArgs = exec?.arguments ?? exec?.args ?? directArgs ?? args;
  const relPaths = extractRelativePaths(rawArgs, workspaceRoot);
  if (relPaths.length === 0) return [];

  let resolvedInput = '';
  if (typeof latestUserInput === 'string' && latestUserInput.trim()) {
    resolvedInput = latestUserInput;
  } else if (typeof userInput === 'string' && userInput.trim()) {
    resolvedInput = userInput;
  } else if (typeof sessionInputTracker?.getLatestUserInput === 'function') {
    try {
      resolvedInput = sessionInputTracker.getLatestUserInput(exec) || '';
    } catch {
      resolvedInput = '';
    }
  }

  const resolvedWriteInTurn = typeof hasWriteToolInTurn === 'boolean'
    ? hasWriteToolInTurn
    : (Boolean(sessionInputTracker?.hasWriteToolInTurn?.(exec))
      || isWriteToolName(exec?.name ?? exec?.toolName ?? ''));
  const filterWriteOnly = Boolean(
    resolvedInput && isReadOnlyQuestionPrompt(resolvedInput) && !resolvedWriteInTurn,
  );

  const ordered = entries.slice().sort(compareMemoryDeliveryPriority);
  const matched = [];

  for (const entry of ordered) {
    if (!entry || entry.disabled || !entry.key) continue;
    if (isExcludedEntry(entry, excludedKeys, remindedVersions)) continue;
    if (filterWriteOnly) {
      const how = String(entry.howToApply || '');
      if (WRITE_HOW_TO_APPLY_RE.test(how) && !READ_HOW_TO_APPLY_RE.test(how)) {
        continue;
      }
    }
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
 * 评估新用户消息是否命中活跃记忆的 `keywords` 触发器（边界匹配及有限同义词）。
 */
export function evaluateKeywordTriggers(entries, { messages, text, excludedKeys, remindedVersions } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const texts = [];
  if (typeof text === 'string' && text.trim()) {
    texts.push(text);
  }
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg?.source?.kind !== 'user' || msg.source.form === 'notice') continue;
      const msgText = extractMessageText(msg);
      if (msgText.trim()) texts.push(msgText);
    }
  }

  const query=classify(texts.at(-1));
  if (!query.text) return [];

  const ordered = entries.slice().sort(compareMemoryDeliveryPriority);
  const matched = [];

  for (const entry of ordered) {
    if (!entry || entry.disabled || !entry.key) continue;
    if (isExcludedEntry(entry, excludedKeys, remindedVersions)) continue;
    const keywords = Array.isArray(entry.triggers?.keywords) ? entry.triggers.keywords : [];
    let hitKeyword = '';
    let score=0;
    for (const kw of keywords) {
      const clean = stripControlAndBidi(kw || '').trim();
      if (!clean) continue;
      const rank=relevance(query,clean);
      if (rank>score) {hitKeyword=clean;score=rank;}
    }

    if (!keywords.length) hitKeyword=learnedTrigger(entry,query);
    if (hitKeyword) {
      matched.push({
        entry,
        trigger: { kind: 'keyword', value: hitKeyword },
      });
    }
  }

  return matched;
}

// 同类同文只展示首项，整组一起冷却。不同风险通道保留各自的触发原因。
function concise(items) {
  const groups=new Map();
  for (const item of items) {
    const text=String(item.entry.body||item.entry.key).normalize('NFKC').replace(/\s+/g,' ').trim();
    const key=JSON.stringify([item.trigger.kind,text]);
    if (!groups.has(key) && groups.size<3) groups.set(key,[]);
    groups.get(key)?.push(item);
  }
  const selected=[...groups.values()];
  return {unseenMatched:selected.map(group=>group[0]),covered:selected.flat()};
}

/**
 * 构造对齐 DSH 原生消息结构的只读冻结提醒消息。
 */
export function buildReminderMessage(matchedItems, { maxCharsPerBlock } = {}) {
  const list = (Array.isArray(matchedItems) ? matchedItems : [])
    .map((item) => (item?.entry ? item : { entry: item, trigger: null }))
    .filter((item) => Boolean(item.entry));

  if (list.length === 0) return null;

  const safeList = list.map(({ entry, trigger }) => sanitizeMatchedItem(entry, trigger));
  const blocks = safeList.map(({ entry, trigger }) => renderMatchedReminderBlock(entry, trigger, maxCharsPerBlock));

  const text = redactTextForOutput([REMINDER_HEADER, ...blocks].join('\n\n'));
  const titleSummary = safeList
    .map(({ entry }) => (entry.id == null ? '' : '#'+entry.id+' ') + String(entry.title || '').trim())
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
  const expectedByKey = new Map();
  for (const item of matched) {
    const entry = item?.entry;
    if (!entry || entry.readOnly) continue;
    if (entry.source !== 'project' && entry.source !== 'global') continue;
    if (entry.key) expectedByKey.set(entry.key, entry);
  }
  if (!expectedByKey.size) return;
  Promise.resolve(memoryService.recordHits([...expectedByKey.keys()], { workspaceRoot, expectedByKey })).catch((err) => {
    logger?.warn?.(`[tiangong-reminders] Failed to record memory hits: ${err?.message ?? err}`);
  });
}

function extractToolName(exec) {
  if (typeof exec?.name === 'string' && exec.name.trim()) return exec.name.trim();
  if (typeof exec?.toolName === 'string' && exec.toolName.trim()) return exec.toolName.trim();
  return '';
}

function isMemoryGetToolName(toolName) {
  if (typeof toolName !== 'string' || !toolName.trim()) return false;
  return MEMORY_GET_TOOL_RE.test(toolName.trim());
}

function extractMemoryGetItemsFromObject(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const containers = [obj, obj.value, obj.result, obj.data];
  const out = [];
  for (const candidate of containers) {
    if (!candidate || typeof candidate !== 'object') continue;
    if (Array.isArray(candidate.items)) {
      for (const item of candidate.items) {
        if (item && typeof item === 'object') out.push(item);
      }
    } else if (candidate.item && typeof candidate.item === 'object') {
      out.push(candidate.item);
    }
  }
  return out;
}

function isMemoryGetErrorResult(result) {
  if (!result || typeof result !== 'object') return false;
  return Boolean(result.isError || result.is_error || result.ok === false || result.error);
}

function formatMemoryGetItemDetail(rawItem) {
  const safeItem = redactMemoryRecord(rawItem);
  if (
    rawItem?.truncated === true
    || rawItem?.isTruncated === true
    || safeItem?.truncated === true
    || safeItem?.isTruncated === true
  ) {
    return { id: null, key: '', text: '' };
  }
  const safeBody = redactTextForOutput(String(safeItem.body ?? '')).trim();
  const safeWhy = oneLineText(redactTextForOutput(String(safeItem.why ?? '')));
  const safeHow = oneLineText(redactTextForOutput(String(safeItem.howToApply ?? '')));
  if (isTruncatedText(safeBody) || isTruncatedText(safeWhy) || isTruncatedText(safeHow)) {
    return { id: null, key: '', text: '' };
  }
  const id = parsePositiveInt(safeItem.id);
  const key = typeof safeItem.key === 'string' ? safeItem.key.trim() : '';
  const title = oneLineText(redactTextForOutput(String(safeItem.title ?? '')));
  const memoryType = String(safeItem.memoryType || 'lesson');
  const scope = safeItem.scope === 'global' ? 'global' : 'project';
  const source = String(safeItem.source || scope);
  const headerParts = [`${scope}/${source}`];
  if (safeItem.readOnly) headerParts.push('read-only');
  if (key) headerParts.push(`key=${key}`);
  const lines = [`#${id ?? '?'} [${memoryType}] ${title} (${headerParts.join(', ')})`];
  if (safeBody) lines.push(`Body:\n${safeBody}`);
  if (safeWhy) lines.push(`Why: ${safeWhy}`);
  if (safeHow) lines.push(`How to apply: ${safeHow}`);
  if (lines.length === 1) {
    return { id, key, text: '' };
  }
  return {
    id,
    key,
    text: lines.join('\n'),
  };
}

function extractMemoryGetObservation(result, resultText) {
  if (!result || isMemoryGetErrorResult(result)) return [];
  if (result.truncated === true || result.isTruncated === true) return [];

  const rawText = typeof resultText === 'string' ? resultText : extractToolResultText(result);
  if (rawText && isTruncatedText(rawText)) return [];

  let items = extractMemoryGetItemsFromObject(result);
  let parsedJsonFromText = false;
  if (items.length === 0 && typeof rawText === 'string' && rawText.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object') {
        parsedJsonFromText = true;
        if (isMemoryGetErrorResult(parsed) || parsed.truncated === true || parsed.isTruncated === true) {
          return [];
        }
        items = extractMemoryGetItemsFromObject(parsed);
      }
    } catch {
      // not JSON
    }
  }

  const entries = [];

  for (const item of items) {
    const formatted = formatMemoryGetItemDetail(item);
    if (formatted.text) {
      entries.push(formatted);
    }
  }

  const hasNonJsonText = typeof rawText === 'string'
    && rawText.trim()
    && !parsedJsonFromText
    && items.length === 0;
  if (hasNonJsonText) {
    const safeText = redactTextForOutput(rawText).replace(/\r\n?/g, '\n');
    if (safeText.trim() && !isTruncatedText(safeText)) {
      const sections = safeText.split(/\n{1,2}---\n{1,2}(?=#)/);
      for (const rawSection of sections) {
        const section = rawSection.trim();
        if (!section || isTruncatedText(section)) continue;
        const firstLine = section.split('\n', 1)[0] || '';
        const looksLikeMemoryHeader = /^#([1-9]\d*)(?:\s+\[|.*\bkey=[^\s,)]+)/.test(firstLine)
          || /\bkey=[^\s,)]+/.test(firstLine);
        const idMatch = looksLikeMemoryHeader ? /^#([1-9]\d*)\b/.exec(firstLine) : null;
        const keyMatch = looksLikeMemoryHeader ? /\bkey=([^\s,)]+)/.exec(firstLine) : null;
        entries.push({
          id: idMatch ? parsePositiveInt(idMatch[1]) : null,
          key: keyMatch ? keyMatch[1].trim() : '',
          text: section,
        });
      }
    }
  }

  return entries;
}

/**
 * 在 DSH Host 上挂载 3 类情境触发提醒（tools/post-execute 与 agent/pre-step）。
 * 返回幂等清理函数，卸载时自动移除监听并清空会话去重状态。
 */
export function installMemoryReminders(
  ctx,
  { store, memoryService, defaultWorkspaceRoot = '', onWorkspaceResolved, sessionInputTracker, feedback, logger, assistance, approvedForDelivery } = {},
) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-reminders') : ctx?.logger);
  let sessionObjMap = new WeakMap();
  const sessionIdMap = new Map();
  const pending = new Map();
  let disposed = false;

  // 只把实际出现在相同会话 user/message 中的提醒计为送达。下游拦截、换根和取消均不推断使用。
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const expectDelivery = (source, message, matches, workspaceRoot) => {
    const sessionId = extractSessionId(source);
    if (!feedback || !sessionId || !workspaceRoot) return;
    const rows = matches.filter(m => !m.entry.readOnly && ['project', 'global'].includes(m.entry.source))
      .slice(0, 100).map(({ entry }) => ({
        taskRef: hash([sessionId, source.turn ?? source.toolStep?.turn ?? message.id]),
        sourceEventRef: hash([message.id, entry.key]), memoryVersion: hash(memoryRevisionToken(entry)),
        fingerprint: hash(['reminder-v1', entry.key]), exposure: true, outcome: 'unknown',
      }));
    const session=extractSessionObject(source);
    if (rows.length) lruSet(pending, message.id, { sessionId, workspaceRoot, content: hash(message.content), rows,
      scope:assistance?.scope(session,workspaceRoot),ref:session && new WeakRef(session) }, 128);
  };
  const onDelivery = (session, event) => {
    if (disposed || event?.type !== 'user/message' || !pending.size) return;
    const message = event.data?.message ?? event.data;
    const expected = pending.get(message?.id);
    if (!expected || expected.sessionId !== session?.id) return;
    pending.delete(message.id);
    try {
      if (assistance && (expected.ref?.deref()!==session || !expected.scope
        || assistance.scope(session,expected.workspaceRoot)!==expected.scope)) return;
      if (message.source?.kind !== REMINDER_MESSAGE_SOURCE_KIND || expected.content !== hash(message.content)
        || resolveWorkspaceFromSessionOrExec(ctx, { session }, '') !== expected.workspaceRoot) return;
      for (const row of expected.rows) {
        Promise.resolve(feedback({ ...row, workspaceRoot: expected.workspaceRoot })).catch(() => {});
      }
    } catch { /* 观察失败不改变宿主事件流。 */ }
  };

  const createFreshSessionState = () => ({
    remindedVersions: new Map(),
    errors:new Map(),
    readEntriesByTurn: [],
    readTurn: -1,
    lastTrackerInput: '',
    lastUserMsgSig: '',
    localTurn: 0,
    localWriteTurn: -1,
    latestUserInput: '',
  });

  const getSessionState = (source) => {
    const sessionObj = extractSessionObject(source);
    const sessionId = extractSessionId(source);

    if (sessionObj && sessionObjMap.has(sessionObj)) {
      const state = sessionObjMap.get(sessionObj);
      if (sessionId && !sessionIdMap.has(sessionId)) {
        const sessionRef = typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
        lruSet(sessionIdMap, sessionId, { state, sessionRef }, MEMORY_LIMITS.maxSessionCacheEntries);
      }
      return state;
    }

    if (sessionId && sessionIdMap.has(sessionId) &&
        (!sessionObj || !sessionIdMap.get(sessionId)?.sessionRef || sessionIdMap.get(sessionId).sessionRef.deref()===sessionObj)) {
      const entry = lruGet(sessionIdMap, sessionId);
      if (entry?.state) {
        if (sessionObj) {
          sessionObjMap.set(sessionObj, entry.state);
        }
        return entry.state;
      }
    }

    const fresh = createFreshSessionState();
    if (sessionObj) {
      sessionObjMap.set(sessionObj, fresh);
    }
    if (sessionId) {
      const sessionRef = sessionObj && typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
      lruSet(sessionIdMap, sessionId, { state: fresh, sessionRef }, MEMORY_LIMITS.maxSessionCacheEntries);
    }
    return fresh;
  };

  function scoped(source,root) {
    const session=extractSessionObject(source);
    const assist=assistance?.scope(session,root);
    const state=getSessionState(source);
    const stamp=JSON.stringify([identity(root,session)||root,assist?.epoch]);
    if (stamp!==state.stamp) Object.assign(state,createFreshSessionState(),{stamp});
    return {state,assist,stamp};
  }

  const resetTurnReadState = (sessionState) => {
    sessionState.readEntriesByTurn = [];
  };

  const syncTurnState = (sessionState, source, { latestUserMsgSig = '' } = {}) => {
    if (typeof sessionInputTracker?.getCurrentTurn === 'function') {
      const trackerTurn = sessionInputTracker.getCurrentTurn(source);
      if (Number.isInteger(trackerTurn)) {
        if (sessionState.readTurn === -1) {
          sessionState.readTurn = trackerTurn;
        } else if (trackerTurn !== sessionState.readTurn) {
          sessionState.readTurn = trackerTurn;
          resetTurnReadState(sessionState);
        }
      }
    }

    if (typeof sessionInputTracker?.getLatestUserInput === 'function') {
      const trackerLatest = sessionInputTracker.getLatestUserInput(source);
      if (trackerLatest) {
        if (!sessionState.lastTrackerInput) {
          sessionState.lastTrackerInput = trackerLatest;
        } else if (trackerLatest !== sessionState.lastTrackerInput) {
          sessionState.lastTrackerInput = trackerLatest;
          resetTurnReadState(sessionState);
        }
      }
    }

    if (latestUserMsgSig) {
      if (!sessionState.lastUserMsgSig) {
        sessionState.lastUserMsgSig = latestUserMsgSig;
      } else if (latestUserMsgSig !== sessionState.lastUserMsgSig) {
        sessionState.lastUserMsgSig = latestUserMsgSig;
        resetTurnReadState(sessionState);
      }
    }
  };

  const recordMemoryGetObservation = (sessionState, observations) => {
    if (!Array.isArray(observations) || observations.length === 0) return;
    for (const obs of observations) {
      if (!obs?.text) continue;
      const dup = sessionState.readEntriesByTurn.some(
        (existing) => existing.id === obs.id && existing.key === obs.key && existing.text === obs.text,
      );
      if (dup) continue;
      if (sessionState.readEntriesByTurn.length >= MAX_READ_BODIES_PER_TURN) {
        sessionState.readEntriesByTurn.shift();
      }
      sessionState.readEntriesByTurn.push(obs);
    }
  };

  const filterUnseenInTurn = (sessionState, items) => items.filter((item) => {
    const safeItem = sanitizeMatchedItem(item.entry, item.trigger);
    const block = renderMatchedReminderBlock(safeItem.entry, safeItem.trigger);
    const entryKey = typeof item.entry?.key === 'string' ? item.entry.key.trim() : '';
    const entryId = parsePositiveInt(item.entry?.id);
    const eligibleTexts = sessionState.readEntriesByTurn
      .filter((obs) => {
        if (obs.key && entryKey && obs.key !== entryKey) return false;
        if (obs.id !== null && entryId !== null && obs.id !== entryId) return false;
        return true;
      })
      .map((obs) => obs.text);
    return !isReminderFullTextSeenInTurn(eligibleTexts, item.entry, block);
  });

  const clearSessionState = () => {
    sessionObjMap = new WeakMap();
    sessionIdMap.clear();
    pending.clear();
  };

  if (typeof ctx?.on !== 'function' || !memoryService || typeof memoryService.listActiveForDelivery !== 'function') {
    activeLogger?.warn?.('[tiangong-reminders] ctx.on or memoryService is unavailable; skipping reminder hooks.');
    const noop = () => {
      clearSessionState();
    };
    noop.clearSessionState = clearSessionState;
    return noop;
  }

  const ref=m=>hash([m.entry.key,memoryRevisionToken(m.entry)]);
  const onPostExecute = async (exec, result, next) => {
    const runNext = () => (typeof next === 'function' ? next() : result);
    if (disposed || exec?.signal?.aborted) {
      return runNext();
    }

    let toolName = '';
    let sessionState = null;
    let matched = [];
    let workspaceRoot = '';
    let remindedVersions = null;
    let assist, stamp;

    try {
      toolName = extractToolName(exec);
      if (isWriteToolName(toolName)) sessionInputTracker?.recordWriteToolInTurn?.(exec,toolName);
      workspaceRoot=resolveWorkspaceFromSessionOrExec(ctx,exec,defaultWorkspaceRoot,onWorkspaceResolved);
      ({state:sessionState,assist,stamp}=scoped(exec,workspaceRoot));
      if (assistance && (!assist || assist.quiet || assist.skip || !assistance.toolMatches(exec,assist,result))) return runNext();
      if (isWriteToolName(toolName)) {
        sessionState.localWriteTurn = sessionState.localTurn;
      }
      syncTurnState(sessionState, exec);

      if (store?.backend === 'initializing') await store.ready();
      if (remindersEnabled(store)) {
        const resultText = extractToolResultText(result);
        if (isMemoryGetToolName(toolName) && !isMemoryGetErrorResult(result)) {
          const obs = extractMemoryGetObservation(result, resultText);
          recordMemoryGetObservation(sessionState, obs);
        }

        const strippedResultText = stripResultEnvelope(resultText);
        if (isNonTerminalNoiseResult(result, strippedResultText) || isNonTerminalNoiseResult(result?.value, '')
          || [result, result?.value].some(part => part?.sandbox?.denied || part?.sandbox?.runnerFailed
            || /Approval|Abort|Cancel/i.test(part?.error?.info?.name))) return runNext();
        const hasErrorSignal = Boolean(result?.isError) || ERROR_SIGNAL_RE.test(strippedResultText);
        const rawPathCandidates = extractRawPathsFromArgs(exec?.arguments ?? exec?.args);
        if (hasErrorSignal || rawPathCandidates.length > 0) {
          if (disposed) return runNext();
          let activeEntries = [];
          try {
            const fields = [];
            if (hasErrorSignal) fields.push('errorCategories');
            if (rawPathCandidates.length) fields.push('paths');
            if (memoryService.hasReminderTriggers?.({ workspaceRoot, fields }) !== false) {
              activeEntries = await memoryService.listActiveForDelivery({ workspaceRoot, reminderFields:fields });
            }
          } catch (err) {
            activeLogger?.warn?.(`[tiangong-reminders] Failed to load active memories on tools/post-execute: ${err?.message ?? err}`);
            activeEntries = [];
          }

          if (
            !disposed
            && !exec?.signal?.aborted
            && Array.isArray(activeEntries)
            && activeEntries.length > 0
            && remindersEnabled(store)
          ) {
            remindedVersions = sessionState.remindedVersions;
            const errorMatches = hasErrorSignal
              ? evaluateErrorCategoryTrigger(activeEntries, { result, resultText, remindedVersions:assistance?sessionState.errors:remindedVersions })
              : [];

            const excludedForPath = new Map(remindedVersions);
            for (const m of errorMatches) {
              if (m.entry?.key) {
                excludedForPath.set(m.entry.key, memoryRevisionToken(m.entry));
              }
            }

            const latestUserInput = (typeof sessionInputTracker?.getLatestUserInput === 'function'
              ? sessionInputTracker.getLatestUserInput(exec)
              : '') || sessionState.latestUserInput || '';
            const hasWriteToolInTurn = sessionInputTracker
              ? Boolean(sessionInputTracker.hasWriteToolInTurn?.(exec))
              : sessionState.localWriteTurn === sessionState.localTurn;

            const pathMatches = rawPathCandidates.length > 0
              ? evaluatePathTriggers(activeEntries, {
                  exec,
                  workspaceRoot,
                  remindedVersions: excludedForPath,
                  latestUserInput,
                  hasWriteToolInTurn,
                })
              : [];

            matched = [...errorMatches, ...pathMatches];
          }
        }
      }
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-reminders] tools/post-execute pre-check failed (fail-open): ${err?.message ?? err}`);
      matched = [];
    }

    const downstream = await runNext();
    if (downstream && ((downstream.kind != null && downstream.kind !== 'accept')
        || Object.hasOwn(downstream, 'value') || Object.hasOwn(downstream, 'content'))) return downstream;
    if (disposed || matched.length === 0 || !sessionState || !remindedVersions || exec?.signal?.aborted || !remindersEnabled(store)) {
      return downstream;
    }

    try {
      // 并发场景下再次复核版本去重，避免同会话并发工具调用重复提醒同一版本记忆
      // 下游工具可能等待审批。仅有实际命中时才复核记忆版本、禁用和撤销。
      if (resolveWorkspaceFromSessionOrExec(ctx, exec, defaultWorkspaceRoot) !== workspaceRoot) return downstream;
      const active = typeof memoryService.recheckForDelivery === 'function'
        ? await memoryService.recheckForDelivery(matched.map(item => item.entry), { workspaceRoot })
        : await memoryService.listActiveForDelivery({ workspaceRoot });
      if (disposed || exec?.signal?.aborted || !remindersEnabled(store)
        || resolveWorkspaceFromSessionOrExec(ctx, exec, defaultWorkspaceRoot) !== workspaceRoot) return downstream;
      const versions = new Map(active.filter(entry => !entry.disabled).map(entry => [entry.key, memoryRevisionToken(entry)]));
      if (stamp!==scoped(exec,workspaceRoot).stamp || assist?.quiet || assist?.skip) return downstream;
      if (assistance && !assistance.toolMatches(exec,assist,result)) return downstream;
      const freshMatched = matched.filter((m) => m.entry?.key && !assist?.dismissed.has(ref(m))
        && versions.get(m.entry.key) === memoryRevisionToken(m.entry)
        && !isEntryAlreadyReminded(m.entry, assistance && m.trigger.kind==='error_category'?sessionState.errors:remindedVersions));
      if (freshMatched.length === 0) {
        return downstream;
      }

      const {unseenMatched,covered} = concise(filterUnseenInTurn(sessionState, freshMatched));
      if (unseenMatched.length === 0) {
        return downstream;
      }

      const reminderMsg = buildReminderMessage(unseenMatched);
      if (!reminderMsg) {
        return downstream;
      }

      for (const m of covered) {
        if (assist && m.trigger.kind==='error_category') {
          if (isEntryAlreadyReminded(m.entry,remindedVersions)) assist.stats.escalations++;
          sessionState.errors.set(m.entry.key,memoryRevisionToken(m.entry));
        }
        remindedVersions.set(m.entry.key, memoryRevisionToken(m.entry));
      }
      recordNativeHitsAsync(memoryService, unseenMatched, workspaceRoot, activeLogger);

      const base = downstream && typeof downstream === 'object' ? downstream : {};
      const prevContexts = Array.isArray(base.additionalContexts) ? base.additionalContexts : [];
      const merged=assistance?.merge(assist,prevContexts,reminderMsg,covered.map(ref))
        ?? {messages:prevContexts,notice:reminderMsg};
      expectDelivery(exec,merged.notice,unseenMatched,workspaceRoot);
      return {
        ...base,
        additionalContexts: [...merged.messages, merged.notice],
      };
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-reminders] tools/post-execute merge failed (fail-open): ${err?.message ?? err}`);
      return downstream;
    }
  };

  const prepareStep = async (payload, next) => {
    const session=extractSessionObject(payload);
    let original,origin;
    if (assistance) try {
      const last=payload?.messages?.findLast(m=>m?.role==='user' && m.source?.kind==='user');
      const content=userText({type:'user/message',data:last},last?.turn);
      if (content) original=hash([last.id,content]);
      origin=assistance.scope(session,resolveWorkspaceFromSessionOrExec(ctx,payload,defaultWorkspaceRoot));
    } catch { /* 未绑定的工作区不参与自动召回 */ }
    const decision = typeof next === 'function' ? await next() : undefined;
    if (
      disposed
      || payload?.signal?.aborted
      || !decision
      || decision.kind === 'reject'
      || decision.kind === 'cancel'
      || !Array.isArray(decision.messages)
    ) {
      return decision;
    }

    try {
      const candidateMessages = decision.messages.length > 0
        ? decision.messages
        : (Array.isArray(payload?.messages) ? payload.messages : []);
      const userMessages = candidateMessages.filter((m) => m?.source?.kind === 'user'
        && m.source.form !== 'notice' && (!m.role || m.role === 'user'));
      if (userMessages.length === 0) {
        return decision;
      }

      const latestUserMsg = userMessages.at(-1);
      const latestUserText = extractMessageText(latestUserMsg);
      const workspaceRoot = resolveWorkspaceFromSessionOrExec(ctx,payload,defaultWorkspaceRoot,onWorkspaceResolved);
      const {state:sessionState,assist,stamp}=scoped(payload,workspaceRoot);
      if (assistance && (!original || !assist || assist!==origin || extractSessionObject(payload)!==session ||
        original!==hash([latestUserMsg.id,userText({type:'user/message',data:latestUserMsg},latestUserMsg.turn)])
        || assist.current!==original)) return decision;
      const latestUserMsgSig = `${userMessages.length}:${typeof latestUserMsg?.id === 'string' ? latestUserMsg.id : ''}:${latestUserText}`;

      const changed = Boolean(sessionState.lastUserMsgSig && latestUserMsgSig !== sessionState.lastUserMsgSig);
      if (changed) {
        sessionState.localTurn += 1;
      }
      sessionState.latestUserInput = latestUserText;
      sessionInputTracker?.observeStepInput?.(payload, latestUserText, changed);
      syncTurnState(sessionState, payload, { latestUserMsgSig });
      if (assist?.quiet || assist?.skip) return decision;

      if (store?.backend === 'initializing') await store.ready();
      if (!remindersEnabled(store)) return decision;

      const query=classify(latestUserText);
      if (!query.text) return decision;
      if (!query.topics.size && !/test|测试/.test(query.text)
        && memoryService.hasReminderTriggers?.({ workspaceRoot, fields: ['keywords'] }) === false) return decision;
      let activeEntries = [];
      try {
        activeEntries = await memoryService.listActiveForDelivery({ workspaceRoot, reminderFields:['keywords'], query });
      } catch (err) {
        activeLogger?.warn?.(`[tiangong-reminders] Failed to load active memories on agent/pre-step: ${err?.message ?? err}`);
        return decision;
      }

      if (
        disposed
        || payload?.signal?.aborted
        || !remindersEnabled(store)
        || !Array.isArray(activeEntries)
        || activeEntries.length === 0
      ) {
        return decision;
      }

      const remindedVersions = sessionState.remindedVersions;
      const matched = evaluateKeywordTriggers(activeEntries, {
        messages: [latestUserMsg],
        remindedVersions,
      });
      if (matched.length === 0) {
        return decision;
      }
      if (resolveWorkspaceFromSessionOrExec(ctx, payload, defaultWorkspaceRoot) !== workspaceRoot) return decision;

      let fresh=matched;
      if (typeof memoryService.recheckForDelivery==='function') {
        const rows=await memoryService.recheckForDelivery(matched.map(m=>m.entry),{workspaceRoot});
        const versions=new Map(rows.map(v=>[v.key,memoryRevisionToken(v)]));
        fresh=matched.filter(m=>versions.get(m.entry.key)===memoryRevisionToken(m.entry));
      }
      if (disposed || payload?.signal?.aborted || !remindersEnabled(store)
        || resolveWorkspaceFromSessionOrExec(ctx,payload,defaultWorkspaceRoot)!==workspaceRoot
        || stamp!==scoped(payload,workspaceRoot).stamp
        || assist && (assist.current!==original || assist.quiet || assist.skip)) return decision;
      const inferred=fresh.filter(m=>!m.entry.triggers?.keywords?.length).map(m=>m.entry);
      if (inferred.length) {
        const approved=approvedForDelivery?.(workspaceRoot,inferred);
        fresh=fresh.filter(m=>m.entry.triggers?.keywords?.length || approved?.has(m.entry.key));
      }
      const {unseenMatched,covered} = concise(filterUnseenInTurn(sessionState,
        fresh.filter(m=>!assist?.dismissed.has(ref(m)) && !isEntryAlreadyReminded(m.entry,remindedVersions))));
      if (unseenMatched.length === 0) {
        return decision;
      }

      const reminderMsg = buildReminderMessage(unseenMatched);
      if (!reminderMsg) {
        return decision;
      }

      for (const m of covered) {
        if (m.entry?.key) {
          remindedVersions.set(m.entry.key, memoryRevisionToken(m.entry));
        }
      }
      recordNativeHitsAsync(memoryService, unseenMatched, workspaceRoot, activeLogger);
      const merged=assistance?.merge(assist,decision.messages,reminderMsg,covered.map(ref))
        ?? {messages:decision.messages,notice:reminderMsg};
      expectDelivery(payload, merged.notice, unseenMatched, workspaceRoot);

      return {
        ...decision,
        messages: [...merged.messages, merged.notice],
      };
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-reminders] agent/pre-step failed (fail-open): ${err?.message ?? err}`);
      return decision;
    }
  };

  // 下游可能在读盘或审批期间切换项目。只移除本次生成的普通提示，绝不吞掉其他通知。
  const guarded=(fn,field)=>async (input,...args)=>{
    if (!assistance) return fn(input,...args);
    let original;
    const current=()=>assistance.scope(extractSessionObject(input),
      resolveWorkspaceFromSessionOrExec(ctx,input,defaultWorkspaceRoot));
    try { original=current(); } catch { /* 未确认绑定 */ }
    const result=await fn(input,...args);
    if (!original || !Array.isArray(result?.[field])) return result;
    try {
      if (!disposed && !input.signal?.aborted && remindersEnabled(store) && original===current()) return result;
    } catch { /* 作用域丢失 */ }
    const cleaned=assistance.clean(result[field],original);
    return cleaned.length===result[field].length?result:{...result,[field]:cleaned};
  };
  const onPreStep=guarded(prepareStep,'messages');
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
    registerHook('tools/post-execute', guarded(onPostExecute,'additionalContexts'));
    registerHook('agent/pre-step', onPreStep);
    if (typeof feedback === 'function') registerHook('session/event', onDelivery);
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
