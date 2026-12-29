/**
 * 天工 DSH 首轮记忆索引注入层（M1）
 * - 通过 ctx.systemPrompt.section 注册同步段落 `tiangong:memory-index`（order 1200, interpolate: false）
 * - 严格同步构建索引并遵守 maxIndexTokens 预算（默认 <= 2000）
 * - 单会话首轮冻结（WeakMap<session> + 有界 LRU Map<sessionId>），保护 Prompt 前缀 KV Cache 零失效
 */

import { classify, relevance, identity as physicalIdentity } from '../context/relevance.mjs';
import { matchGlob } from '../../upstream/path-glob.mjs';
import { isReadOnlyQuestionPrompt } from '../guards/escape-hatch.mjs';
import { deliveryModes } from './maintenance-store.mjs';
import { explicitIntent } from './intent.mjs';
import { sessionWorkspaceById } from '../host/workspaces.mjs';
import { remoteWorkspace } from '../shared/workspace.mjs';
import {
  MEMORY_LIMITS,
  MEMORY_PROMPT_SECTION_NAME,
  MEMORY_PROMPT_SECTION_ORDER,
} from '../shared/constants.mjs';
import { asksForProjectConventions } from '../guards/escape-hatch.mjs';
import { compareMemoryDeliveryPriority } from '../../upstream/evolution-contract.mjs';
import {
  SESSION_START_HEADER,
  estimateInjectionTokens,
  renderSessionStartIndex,
} from '../../upstream/memory-delivery-format.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { normalizeWorkspaceRoot } from '../../upstream/workspace-key.mjs';
import { readLegacyMemories } from './legacy-source.mjs';
import { listRootMemories } from './markdown-repo.mjs';
import { resolveGlobalMemoryDir, resolveProjectMemoryDir } from './paths.mjs';
import { createMetaReader, getMemorySettings } from './store-access.mjs';
import { redactMemoryRecord, redactTextForOutput, stripControlAndBidi } from './types.mjs';

export const COLD_INDEX_LOOKUP_NOTICE = '【天工·约定查找】本次没有可展示的项目索引。只核对本项目说明和项目范围的 memory_search；查不到就按用户给出的缺省要求回应，未指定则说明缺口。不要猜测、枚举短词、翻查历史、插件源码或底层库。';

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

function resolveWorkspaceForPrompt(ctx, context, defaultWorkspaceRoot, onWorkspaceResolved, fallbackCtx) {
  const session = extractSessionObject(context);
  if (!session) {
    try {
      const root = sessionWorkspaceById(ctx, extractSessionId(context), fallbackCtx);
      if (root) {
        notifyWorkspaceResolved(onWorkspaceResolved, root);
        return root;
      }
    } catch { return ''; }
  }
  const direct = (
    extractPathString(context?.workspaceRoot)
    || extractPathString(context?.cwd)
    || extractPathString(context?.workingDirectory)
  );
  // 当前原生会话目录优先。旧消息快照中的 cwd 可能已经过期。

  const wdService = getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory');
  if (wdService && typeof wdService.get === 'function') {
    if (session !== undefined && session !== null) {
      try {
        const val = extractPathString(wdService.get(session));
        if (val) {
          notifyWorkspaceResolved(onWorkspaceResolved, val);
          return val;
        }
      } catch { /* 不使用先前会话的后备目录 */ }
      return '';
    }
  }
  if (direct) {
    notifyWorkspaceResolved(onWorkspaceResolved,direct);
    return direct;
  }

  const agentCwd = extractPathString(context?.agent?.cwd) || extractPathString(session?.header?.cwd);
  if (agentCwd) {
    notifyWorkspaceResolved(onWorkspaceResolved, agentCwd);
    return agentCwd;
  }

  return readDefaultWorkspaceRoot(defaultWorkspaceRoot) || '';
}

function sortSourceRecordsDeterministically(records) {
  return records.slice().sort((a, b) => {
    const aId = Number.isInteger(a.id) && a.id > 0 ? a.id : Number.MAX_SAFE_INTEGER;
    const bId = Number.isInteger(b.id) && b.id > 0 ? b.id : Number.MAX_SAFE_INTEGER;
    return (aId - bId) || String(a.fileName || a.key).localeCompare(String(b.fileName || b.key));
  });
}

function assignDeterministicIds(orderedRecords) {
  const usedIds = new Set();
  const assignedIds = new Map();
  let maxId = 0;

  for (const rec of orderedRecords) {
    const rawId = Number.isInteger(rec.id) && rec.id > 0 ? rec.id : null;
    if (rawId !== null && !usedIds.has(rawId)) {
      usedIds.add(rawId);
      assignedIds.set(rec.key, rawId);
      if (rawId > maxId) maxId = rawId;
    }
  }

  let nextId = maxId + 1;
  for (const rec of orderedRecords) {
    if (assignedIds.has(rec.key)) continue;
    while (usedIds.has(nextId)) nextId += 1;
    assignedIds.set(rec.key, nextId);
    usedIds.add(nextId);
    nextId += 1;
  }

  return assignedIds;
}

function clampTokenBudget(rawMaxTokens) {
  const num = Number(rawMaxTokens);
  if (!Number.isFinite(num)) return MEMORY_LIMITS.defaultMaxIndexTokens;
  return Math.min(
    MEMORY_LIMITS.maxMaxIndexTokens,
    Math.max(MEMORY_LIMITS.minMaxIndexTokens, Math.trunc(num)),
  );
}

function enforceTokenCap(text, maxTokens) {
  if (!text) return '';
  const redacted = redactTextForOutput(text);
  if (estimateInjectionTokens(redacted) <= maxTokens) {
    return redacted;
  }
  const lines = redacted.split('\n');
  if (lines.length <= 1) return '';
  const header = lines[0] || SESSION_START_HEADER;
  const bodyLines = lines.slice(1);
  while (bodyLines.length > 0) {
    const candidate = [header, ...bodyLines].join('\n');
    if (estimateInjectionTokens(candidate) <= maxTokens) {
      return candidate;
    }
    bodyLines.pop();
  }
  return '';
}

function extractSessionObject(context) {
  if (context?.session && typeof context.session === 'object') {
    return context.session;
  }
  if (context?.agent?.session && typeof context.agent.session === 'object') {
    return context.agent.session;
  }
  if (context && typeof context === 'object' && !('session' in context) && !('sessionId' in context) && !('agent' in context)) {
    // 兼容直接传入 session 对象进行查询/清理的场景
    if (typeof context.id === 'string' || typeof context.sessionId === 'string') {
      return context;
    }
  }
  return null;
}

function extractSessionId(context) {
  const candidates = [
    typeof context === 'string' ? context : '',
    context?.sessionId,
    typeof context?.session === 'string' ? context.session : '',
    context?.session?.id,
    context?.session?.sessionId,
    context?.agent?.session?.id,
    context?.agent?.session?.sessionId,
    context?.agent?.sessionId,
    context?.id,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const entry = map.get(key);
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function lruSet(map, key, entry, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, entry);
}

function resolvePromptTaskText(context, sessionInputTracker) {
  const directCandidates = [
    context?.taskText,
    context?.lastUserInput,
  ];
  for (const val of directCandidates) {
    if (typeof val === 'string') {
      const clean = stripControlAndBidi(val);
      if (clean.trim()) return clean;
    }
  }
  const trackerGetters = [
    () => sessionInputTracker?.getFirstUserInput?.(context),
    () => sessionInputTracker?.getLatestUserInput?.(context),
  ];
  for (const readInput of trackerGetters) {
    try {
      const val = readInput();
      if (typeof val === 'string') {
        const clean = stripControlAndBidi(val);
        if (clean.trim()) return clean;
      }
    } catch {
      // ignore tracker read error
    }
  }
  return '';
}

/**
 * 完全同步地构建单会话首轮天工记忆索引文本（无记忆或关闭注入时返回空串 ''；冷索引命中约定查找意图时返回边界提示）。
 */
export function buildSessionMemoryIndexText({ store, dshHome, workspaceRoot = '', taskText = '', focused=false } = {}) {
  try {
    if (store?.readOnly) return '';
    const memory = getMemorySettings(store);
    if (memory.enabled === false || memory.injectIndex === false) {
      return '';
    }

    const cleanWs = typeof workspaceRoot === 'string' ? stripControlAndBidi(workspaceRoot).trim() : '';
    let normalizedWs = '';
    let projectDir = '';
    if (cleanWs && !cleanWs.includes('\0') && !unsafeMemoryPath(cleanWs)) {
      try {
        normalizedWs = normalizeWorkspaceRoot(cleanWs, { collapseWorktree: true, requireExists: false });
      } catch {
        normalizedWs = cleanWs;
      }
      try {
        projectDir = resolveProjectMemoryDir(cleanWs, { create: false, requireExists: false });
      } catch {
        projectDir = '';
      }
    }

    let globalDir = '';
    try {
      globalDir = resolveGlobalMemoryDir({ dshHome, create: false });
    } catch {
      globalDir = '';
    }

    const nativeProject = projectDir
      ? sortSourceRecordsDeterministically(listRootMemories(projectDir, 'project'))
      : [];
    const nativeGlobal = globalDir
      ? sortSourceRecordsDeterministically(listRootMemories(globalDir, 'global'))
      : [];

    let legacyProject = [];
    let legacyGlobal = [];
    if (memory.mountLegacyTiangong === true) {
      const legacyAll = readLegacyMemories({
        legacyPath: String(memory.legacyTiangongPath || ''),
        workspaceRoot: normalizedWs || cleanWs,
      });
      legacyProject = sortSourceRecordsDeterministically(legacyAll.filter((item) => item.source === 'legacy-project'));
      legacyGlobal = sortSourceRecordsDeterministically(legacyAll.filter((item) => item.source === 'legacy-global'));
    }

    const cleanTaskText = typeof taskText === 'string' ? stripControlAndBidi(taskText) : '';
    const request=classify(cleanTaskText);
    const paths=request.text && !isReadOnlyQuestionPrompt(request.text)
      ? (request.text.match(/[\w.-]+(?:\/[\w.-]+)+/g)??[]).slice(0,12) : [];
    const maxTokens = clampTokenBudget(memory.maxIndexTokens);
    const orderedRaw = [...nativeProject, ...nativeGlobal, ...legacyProject, ...legacyGlobal];
    const activeEntries = [];

    if (orderedRaw.length > 0) {
      const assignedIds = assignDeterministicIds(orderedRaw);
      const readMeta = createMetaReader(store, normalizedWs || cleanWs);

      const modes=deliveryModes(dshHome,normalizedWs,orderedRaw,store);
      for (const rec of orderedRaw) {
        if (modes.has(rec.key)) continue;
        const meta = readMeta(rec);
        if (!rec.readOnly && meta?.disabled) continue;
        const mergedTriggers = !rec.readOnly && meta?.triggers
          ? {
              errorCategories: [...(meta.triggers.errorCategories || [])],
              paths: [...(meta.triggers.paths || [])],
              keywords: [...(meta.triggers.keywords || [])],
            }
          : rec.triggers;
        const redacted = redactMemoryRecord({
          ...rec,
          id: assignedIds.get(rec.key),
          pinned: !rec.readOnly && Boolean(meta?.pinned),
          disabled: false,
          triggers: mergedTriggers,
          lastHitMs: !rec.readOnly ? Number(meta?.lastHitMs || 0) : 0,
        });
        // 补记的描述是审计来源，只在索引投影中替换为本轮仍符合低风险规则的约定。
        // 人工改写后的任意正文不能借原有来源标记进入索引。
        let description = redacted.description;
        if (!redacted.readOnly && /^(用户纠正|用户偏好) · [a-f0-9]{64}$/.test(description)) {
          const current = explicitIntent('记住，' + redacted.body);
          description = current?.scope === redacted.scope ? current.body : '请按编号核对当前约定';
        }
        if (focused) {
          // 可随时撤回的偏好只在当前步骤复核，避免把旧正文固化在首轮前缀。
          if (/^(用户纠正|用户偏好|复测记录|测试记录) · [a-f0-9]{64}$/.test(redacted.description)) continue;
          if (!redacted.pinned && !asksForProjectConventions(request.text)
            && !relevance(request,redacted.title)
            && !redacted.triggers?.keywords?.some(word=>relevance(request,word))
            && !redacted.triggers?.paths?.some(glob=>paths.some(p=>matchGlob(glob,p)))) continue;
        }
        const mappedScope = redacted.scope === 'project' ? 'project_private' : redacted.scope;
        activeEntries.push({
          ...redacted,
          description,
          sourceType: redacted.readOnly ? 'external' : 'local',
          scope: mappedScope,
          pathGlobs: Array.isArray(redacted.triggers?.paths) ? redacted.triggers.paths : [],
          keywords: Array.isArray(redacted.triggers?.keywords) ? redacted.triggers.keywords : [],
          guidance: redacted.body,
          bodyFull: redacted.body,
        });
      }
    }

    if (activeEntries.length === 0) {
      if (normalizedWs && asksForProjectConventions(focused?request.text:cleanTaskText)) {
        return enforceTokenCap(COLD_INDEX_LOOKUP_NOTICE, maxTokens);
      }
      return '';
    }

    activeEntries.sort(compareMemoryDeliveryPriority);

    const rendered = renderSessionStartIndex(focused?activeEntries.slice(0,8):activeEntries, {
      tokenTarget: maxTokens,
      taskText: cleanTaskText,
    });
    if (!rendered || typeof rendered.text !== 'string' || !rendered.text) {
      return '';
    }

    return enforceTokenCap(rendered.text, maxTokens);
  } catch {
    return '';
  }
}

/**
 * 向 DSH ctx.systemPrompt 注册单会话冻结的天工记忆索引段落。
 * 返回 `{ dispose, clearSessionCache, getFrozenIndexForSession }`。
 */
export function installMemoryPromptSection(
  ctx,
  { store, dshHome, defaultWorkspaceRoot = '', onWorkspaceResolved, fallbackCtx, sessionInputTracker, logger, focused=false } = {},
) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-injection') : ctx?.logger);
  let sessionObjCache = new WeakMap();
  const sessionIdCache = new Map();
  let disposed = false;

  // 原生 Session 按对象隔离。同一对象也可能换目录；只有旧版缺对象的调用才按 ID 回退。
  // 冻结命中时只核验根目录身份，不重扫记忆、工作树文件或旧源。
  const identity = (session, id, workspaceRoot, memory) => JSON.stringify([
    id, workspaceRoot, physicalIdentity(workspaceRoot), session?.header?.createdAt, session?.header?.cwd,
    memory.mountLegacyTiangong === true ? String(memory.legacyTiangongPath || '') : null,
  ]);

  const getFrozenIndexForSession = (sessionOrId) => {
    if (disposed || sessionOrId === undefined || sessionOrId === null) {
      return undefined;
    }
    if (typeof sessionOrId === 'string') {
      const sid = sessionOrId.trim();
      if (!sid) return undefined;
      const cached=lruGet(sessionIdCache,sid);
      const owner=cached?.sessionRef?.deref();
      if (owner) return getFrozenIndexForSession(owner);
      if (focused) {
        const root=resolveWorkspaceForPrompt(ctx,{sessionId:sid},defaultWorkspaceRoot,null,fallbackCtx);
        if (!root || cached?.identity!==identity(null,sid,root,getMemorySettings(store))) return undefined;
      }
      return cached?.text;
    }
    if (typeof sessionOrId === 'object') {
      const sid = extractSessionId(sessionOrId);
      const session = extractSessionObject(sessionOrId);
      const cached = session ? sessionObjCache.get(session) : lruGet(sessionIdCache, sid);
      if (!cached || remoteWorkspace(getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory'), sessionOrId)) return undefined;
      const root = resolveWorkspaceForPrompt(ctx, sessionOrId, defaultWorkspaceRoot, null, fallbackCtx);
      if (cached.identity === identity(session, sid, root, getMemorySettings(store))) return cached.text;
    }
    return undefined;
  };

  const clearSessionCache = (sessionOrId) => {
    if (sessionOrId === undefined || sessionOrId === null) {
      sessionObjCache = new WeakMap();
      sessionIdCache.clear();
      return;
    }
    if (typeof sessionOrId === 'string') {
      const sid = sessionOrId.trim();
      if (!sid) return;
      const cached = sessionIdCache.get(sid);
      const refObj = cached?.sessionRef?.deref?.();
      if (refObj) sessionObjCache.delete(refObj);
      sessionIdCache.delete(sid);
      return;
    }
    if (typeof sessionOrId === 'object') {
      const sObj = extractSessionObject(sessionOrId) ?? sessionOrId;
      sessionObjCache.delete(sObj);
      const sid = extractSessionId(sessionOrId);
      if (sid) {
        const cached = sessionIdCache.get(sid);
        const refObj = cached?.sessionRef?.deref?.();
        if (refObj) sessionObjCache.delete(refObj);
        sessionIdCache.delete(sid);
      }
    }
  };

  const renderSectionText = (context) => {
    if (disposed || store?.readOnly) return '';
    const memory = getMemorySettings(store);
    if (memory?.enabled === false || memory?.injectIndex === false) return '';

    if (remoteWorkspace(getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory'), context)) return '';
    const sessionObj = extractSessionObject(context);
    const sessionId = extractSessionId(context);

    const workspaceRoot = resolveWorkspaceForPrompt(
      ctx,
      context,
      defaultWorkspaceRoot,
      null,
      fallbackCtx,
    );
    if (focused && !physicalIdentity(workspaceRoot,sessionObj)) return '';
    const stamp = identity(sessionObj, sessionId, workspaceRoot, memory);
    const cached = sessionObj ? sessionObjCache.get(sessionObj) : lruGet(sessionIdCache, sessionId);
    if (cached?.identity === stamp) return cached.text;
    notifyWorkspaceResolved(onWorkspaceResolved, workspaceRoot);
    const taskText = resolvePromptTaskText(context, sessionInputTracker);
    const renderedText = buildSessionMemoryIndexText({
      store,
      dshHome,
      workspaceRoot,
      taskText, focused:focused && (!!sessionObj || !!taskText),
    });

    if (renderedText === COLD_INDEX_LOOKUP_NOTICE) {
      try {
        sessionInputTracker?.markColdNoticeSent?.(context);
      } catch {
        // ignore tracker error
      }
    }

    const entry = { text: renderedText, identity: stamp };
    if (sessionObj) sessionObjCache.set(sessionObj, entry);
    if (sessionId) {
      const sessionRef = sessionObj && typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
      lruSet(
        sessionIdCache,
        sessionId,
        { ...entry, sessionRef },
        MEMORY_LIMITS.maxSessionCacheEntries,
      );
    }

    return renderedText;
  };

  const systemPrompt = getService(ctx, 'systemPrompt');
  let sectionCleanup = null;

  if (systemPrompt && typeof systemPrompt.section === 'function') {
    try {
      sectionCleanup = systemPrompt.section({
        name: MEMORY_PROMPT_SECTION_NAME,
        order: MEMORY_PROMPT_SECTION_ORDER,
        interpolate: false,
        text: renderSectionText,
      });
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-injection] Failed to register systemPrompt section: ${err?.message ?? err}`);
    }
  } else {
    activeLogger?.warn?.('[tiangong-injection] DSH systemPrompt service is unavailable; skipping prompt section registration.');
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const cleanup = sectionCleanup;
    sectionCleanup = null;
    try {
      if (typeof cleanup === 'function') {
        cleanup();
      } else if (typeof cleanup?.dispose === 'function') {
        cleanup.dispose();
      } else if (typeof systemPrompt?.remove === 'function') {
        systemPrompt.remove(MEMORY_PROMPT_SECTION_NAME);
      }
    } catch {
      // 卸载清理尽力而为
    }
    sessionObjCache = new WeakMap();
    sessionIdCache.clear();
  };

  return {
    dispose,
    clearSessionCache,
    getFrozenIndexForSession,
  };
}
