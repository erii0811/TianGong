/**
 * 天工 DSH 记忆统一服务层
 * - 聚合原生项目记忆（<workspace>/.tiangong-dsh/memory）、原生全局记忆（<dshHome>/tiangong/memory）
 *   以及开启挂载后的只读 ~/.tiangong/memory 外部源
 * - 按记忆键合入扩展元数据（pinned / disabled / triggers / hitCount / lastHitMs）
 * - 强制写入凭据拒绝、读出统一脱敏、只读外部源拦截与同作用域标题查重
 */

import { candidateKey, relevance } from '../context/relevance.mjs';
import { boundWorkspace } from '../host/workspaces.mjs';
import { lstatSync } from 'node:fs';
import { MEMORY_LIMITS, createDefaultSettings } from '../shared/constants.mjs';
import { hasMemoryTriggers } from '../config/store.mjs';
import { compareMemoryDeliveryPriority } from '../../upstream/evolution-contract.mjs';
import { extractRelevanceTerms, scoreTaskRelevance } from '../../upstream/memory-delivery-format.mjs';
import { MEMORY_INDEX_FILENAME, readMemoryFile } from '../../upstream/memory-files.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { normalizeWorkspaceRoot } from '../../upstream/workspace-key.mjs';
import { readLegacyMemories, resolveLegacyMemoryDir } from './legacy-source.mjs';
import {
  createRootMemory,
  deleteRootMemory,
  listRootMemories,
  updateRootMemory,
} from './markdown-repo.mjs';
import { assertSafeMemoryPath, resolveGlobalMemoryDir, resolveMemoryMetaKey, resolveProjectMemoryDir } from './paths.mjs';
import { deliveryModes } from './maintenance-store.mjs';
import { createMetaReader, getMemorySettings } from './store-access.mjs';
import {
  MEMORY_ERROR_CODES,
  buildMemorySnippet,
  createMemoryError,
  normalizeTitleKey,
  parsePositiveInt,
  redactMemoryRecord,
  stripControlAndBidi,
  validateSaveInput,
  validateUpdateInput,
} from './types.mjs';

const CONTENT_PATCH_FIELDS = Object.freeze([
  'memoryType',
  'title',
  'description',
  'body',
  'why',
  'howToApply',
  'hosts',
]);

const META_PATCH_FIELDS = Object.freeze(['pinned', 'disabled', 'triggers']);

function createInMemoryStoreFallback() {
  const metaMap = new Map();
  const settings = createDefaultSettings();
  return {
    async ready() {},
    getSettingsSnapshot() {
      return settings;
    },
    getMemoryMeta(key) {
      return metaMap.get(key) ?? null;
    },
    hasMemoryTriggers(fields, appliesToKey) {
      return hasMemoryTriggers(metaMap, fields, appliesToKey);
    },
    async putMemoryMeta(key, patch) {
      const prev = metaMap.get(key) ?? {
        key,
        pinned: false,
        disabled: false,
        triggers: { errorCategories: [], paths: [], keywords: [] },
        hitCount: 0,
        lastHitMs: 0,
        updatedMs: Date.now(),
      };
      const next = {
        ...prev,
        ...patch,
        key,
        triggers: patch?.triggers ? { ...prev.triggers, ...patch.triggers } : prev.triggers,
      };
      metaMap.set(key, next);
      return structuredClone(next);
    },
    async deleteMemoryMeta(key) {
      return metaMap.delete(key);
    },
  };
}

function parsePositiveId(raw) {
  return parsePositiveInt(raw);
}

function matchesScopeFilter(item, scopeFilter) {
  const clean = String(scopeFilter || 'all').trim().toLowerCase();
  if (!clean || clean === 'all') return true;
  if (clean === 'project' || clean === 'project_private') return item.scope === 'project';
  if (clean === 'global') return item.scope === 'global';
  return item.scope === clean;
}

function matchesSourceFilter(item, sourceFilter) {
  const clean = String(sourceFilter || 'all').trim().toLowerCase();
  if (!clean || clean === 'all') return true;
  if (clean === 'native') return item.source === 'project' || item.source === 'global';
  if (clean === 'legacy') return Boolean(item.readOnly);
  return item.source === clean;
}

function matchesQuerySubstring(item, lowerQuery) {
  if (!lowerQuery) return true;
  const haystack = [
    `#${item.id}`,
    item.key,
    item.title,
    item.description,
    item.body,
    item.why,
    item.howToApply,
    ...(item.triggers?.keywords || []),
    ...(item.triggers?.paths || []),
    ...(item.triggers?.errorCategories || []),
  ]
    .join('\n')
    .toLowerCase();
  return haystack.includes(lowerQuery);
}

function scoreMemorySearch(item, lowerQuery, queryTerms) {
  const relevance = scoreTaskRelevance(
    { ...item, keywords: item.triggers?.keywords || [] },
    lowerQuery,
    queryTerms,
  );

  let bonus = 0;
  const titleLower = String(item.title || '').toLowerCase();
  const descLower = String(item.description || '').toLowerCase();
  const howLower = String(item.howToApply || '').toLowerCase();
  const bodyLower = String(item.body || '').toLowerCase();
  const whyLower = String(item.why || '').toLowerCase();
  const trigLower = [
    ...(item.triggers?.keywords || []),
    ...(item.triggers?.paths || []),
    ...(item.triggers?.errorCategories || []),
  ]
    .join('\n')
    .toLowerCase();

  if (String(item.id) === lowerQuery || `#${item.id}` === lowerQuery || String(item.key || '').toLowerCase() === lowerQuery) {
    bonus += 6;
  }
  if (titleLower.includes(lowerQuery)) bonus += 5;
  if (howLower.includes(lowerQuery) || descLower.includes(lowerQuery)) bonus += 3;
  if (trigLower.includes(lowerQuery)) bonus += 3;
  if (bodyLower.includes(lowerQuery) || whyLower.includes(lowerQuery)) bonus += 2;

  if (queryTerms.size > 0) {
    const extraText = `${bodyLower}\n${whyLower}\n${trigLower}`;
    for (const term of queryTerms) {
      if (extraText.includes(term)) bonus += 1;
    }
  }

  return relevance + bonus;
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

/**
 * 创建天工 DSH 记忆服务实例。
 */
export function createMemoryService({ ctx, store, dshHome, defaultWorkspaceRoot = '', logger } = {}) {
  const activeStore = store || createInMemoryStoreFallback();
  let writeChain = Promise.resolve();

  const enqueueMutation = (fn) => {
    const next = writeChain.then(() => {
      if (activeStore?.readOnly) throw createMemoryError(MEMORY_ERROR_CODES.READ_ONLY, '存储只读，记忆未修改。');
      return fn();
    });
    writeChain = next.then(() => {}, () => {});
    return next;
  };

  const ensureReady = async () => {
    if (typeof activeStore?.ready === 'function') {
      await activeStore.ready();
    }
  };

  const readDefaultWorkspaceRoot = () => {
    let rawDefault = '';
    try {
      rawDefault = typeof defaultWorkspaceRoot === 'function'
        ? defaultWorkspaceRoot()
        : defaultWorkspaceRoot;
    } catch {
      rawDefault = '';
    }
    return typeof rawDefault === 'string' ? stripControlAndBidi(rawDefault).trim() : '';
  };

  // 只有省略工作区才能使用旧版默认值。空字符串代表无项目，排队后也不能重新推断。
  const explicitRoot = root => root === undefined ? readDefaultWorkspaceRoot()
    : typeof root === 'string' ? stripControlAndBidi(root).trim() : '';
  const mutationRoot = (workspaceRoot, workspaceId) =>
    boundWorkspace(ctx, { workspaceId, workspaceRoot }, { allowGlobal: true }) ?? explicitRoot(workspaceRoot);

  const normalizeWorkspace = (workspaceRoot) => {
    const raw = explicitRoot(workspaceRoot);

    if (!raw) {
      return { raw: '', normalized: '' };
    }
    if (raw.includes('\0') || unsafeMemoryPath(raw)) {
      throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Workspace root contains unsafe characters.');
    }

    let normalized = raw;
    try {
      normalized = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: false });
    } catch {
      normalized = raw;
    }

    return { raw, normalized };
  };

  const resolveEffectiveWorkspace = (workspaceRoot) => {
    const { raw, normalized } = normalizeWorkspace(workspaceRoot);
    if (!raw) return { raw, normalized, projectDir: '' };
    let projectDir = '';
    try {
      projectDir = resolveProjectMemoryDir(raw, { create: false, requireExists: false });
    } catch {
      projectDir = '';
    }

    return { raw, normalized, projectDir };
  };

  const loadAggregated = (workspaceRoot, { forceIncludeLegacy = false, memory = getMemorySettings(activeStore), reminderFields, query } = {}) => {
    const wsInfo = resolveEffectiveWorkspace(workspaceRoot);
    const legacyMounted = Boolean(memory.mountLegacyTiangong);
    const legacyPathSetting = String(memory.legacyTiangongPath || '');
    const legacyPath = resolveLegacyMemoryDir(legacyPathSetting);

    const globalDir = resolveGlobalMemoryDir({ dshHome, create: false });
    const readMeta = createMetaReader(activeStore, wsInfo.normalized || wsInfo.raw);
    // Only native entries have reminder metadata. Filter before reading Markdown. Avoid
    // assigning a display number from a partial list (unrelated entries can remap IDs).
    let partial = false;
    const select = reminderFields ? key => {
      const meta=readMeta({key});
      if (!meta?.disabled && (candidateKey(key,query) || reminderFields.some(field=>
        field==='keywords' && query ? meta?.triggers?.keywords?.some(term=>relevance(query,term))
          : meta?.triggers?.[field]?.length))) return true;
      partial=true;
      return false;
    } : null;
    const nativeProject = wsInfo.projectDir
      ? sortSourceRecordsDeterministically(listRootMemories(wsInfo.projectDir, 'project',select))
      : [];
    const nativeGlobal = sortSourceRecordsDeterministically(listRootMemories(globalDir, 'global',select));

    let legacyProject = [];
    let legacyGlobal = [];
    if (reminderFields && legacyMounted) partial=true;
    if (!reminderFields && (legacyMounted || forceIncludeLegacy)) {
      const legacyAll = readLegacyMemories({
        legacyPath: legacyPathSetting,
        workspaceRoot: wsInfo.normalized || wsInfo.raw,
      });
      legacyProject = sortSourceRecordsDeterministically(legacyAll.filter((item) => item.source === 'legacy-project'));
      legacyGlobal = sortSourceRecordsDeterministically(legacyAll.filter((item) => item.source === 'legacy-global'));
    }

    // 严格按 project -> global -> legacy-project -> legacy-global 优先级保留编号并重映射冲突
    const orderedRaw = [...nativeProject, ...nativeGlobal, ...legacyProject, ...legacyGlobal];
    const rawByKey = new Map(orderedRaw.map((rec) => [rec.key, rec]));
    const assignedIds = assignDeterministicIds(orderedRaw);

    const items = orderedRaw.map((rec) => {
      const meta = readMeta(rec);
      return redactMemoryRecord({
        ...rec,
        id: partial ? null : assignedIds.get(rec.key),
        pinned: !rec.readOnly && Boolean(meta?.pinned),
        disabled: !rec.readOnly && Boolean(meta?.disabled),
        triggers: !rec.readOnly && meta?.triggers
          ? {
              errorCategories: [...(meta.triggers.errorCategories || [])],
              paths: [...(meta.triggers.paths || [])],
              keywords: [...(meta.triggers.keywords || [])],
            }
          : { errorCategories: [], paths: [], keywords: [] },
        hitCount: !rec.readOnly ? Number(meta?.hitCount || 0) : 0,
        lastHitMs: !rec.readOnly ? Number(meta?.lastHitMs || 0) : 0,
      });
    });

    const stats = {
      total: items.length,
      active: items.filter((item) => !item.disabled).length,
      disabled: items.filter((item) => item.disabled).length,
      pinned: items.filter((item) => item.pinned).length,
      projectCount: items.filter((item) => item.source === 'project').length,
      globalCount: items.filter((item) => item.source === 'global').length,
      legacyCount: items.filter((item) => item.readOnly).length,
      legacyMounted,
      workspaceRoot: wsInfo.normalized || wsInfo.raw || '',
    };

    return {
      items,
      rawByKey,
      stats,
      wsInfo,
      globalDir,
      legacyMounted,
      legacyPath,
    };
  };

  // 仅复查已命中的原生键。重新解析根和元数据，校验原始字节，不复用上次扫描的文件路径。
  // 在下游等待和命中写队列中分别调用，以免把旧提醒计到刚刚更改的规则上。
  const deliveryReader = (workspaceRoot) => {
    const ws = resolveEffectiveWorkspace(workspaceRoot);
    const metaWorkspace = ws.normalized || ws.raw;
    const readMeta = createMetaReader(activeStore, metaWorkspace);
    let globalDir;
    return (key, expected) => {
      if (typeof key !== 'string' || stripControlAndBidi(key) !== key) return null;
      const match = /^(project|global):([^\\/:]+\.md)$/i.exec(key);
      if (!match || match[2].startsWith('.') || match[2].toUpperCase() === MEMORY_INDEX_FILENAME.toUpperCase()) return null;
      const [, scope, fileName] = match;
      if (scope !== 'project' && scope !== 'global') return null;
      try {
        const dir = scope === 'project' ? ws.projectDir : (globalDir ??= resolveGlobalMemoryDir({ dshHome }));
        if (!dir) return null;
        const path = assertSafeMemoryPath(dir, fileName, { allowMissing: false });
        if (expected && (expected.readOnly || expected.source !== scope || expected.filePath !== path)) return null;
        const before = lstatSync(path, { bigint: true });
        const file = readMemoryFile(path);
        if (!file || file.encodingBlocked || (expected && file.contentHash !== expected.contentHash)) return null;
        const after = lstatSync(path, { bigint: true });
        if (!after.isFile() || after.nlink !== 1n || after.dev !== before.dev || after.ino !== before.ino
          || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || after.size !== before.size) return null;
        const meta = readMeta({ key });
        if (meta?.disabled) return null;
        if (expected) {
          const current = redactMemoryRecord({ ...expected, triggers: meta?.triggers });
          if (JSON.stringify(current.triggers) !== JSON.stringify(expected.triggers)) return null;
        }
        return { meta, metaWorkspace };
      } catch {
        return null;
      }
    };
  };

  const resolveSingleItem = (items, { id, key } = {}) => {
    const cleanKey = typeof key === 'string' && key.trim() ? stripControlAndBidi(key).trim() : '';
    if (cleanKey) {
      return items.find((item) => item.key === cleanKey) ?? null;
    }
    const numId = parsePositiveId(id);
    if (numId !== null) {
      return items.find((item) => item.id === numId) ?? null;
    }
    return null;
  };

  const allocateNextNativeId = (wsInfo) => {
    const globalDir = resolveGlobalMemoryDir({ dshHome, create: false });
    const nativeGlobal = listRootMemories(globalDir, 'global');
    const nativeProject = wsInfo.projectDir ? listRootMemories(wsInfo.projectDir, 'project') : [];
    let maxId = 0;
    for (const rec of [...nativeProject, ...nativeGlobal]) {
      if (Number.isInteger(rec.id) && rec.id > maxId) {
        maxId = rec.id;
      }
    }
    return maxId + 1;
  };

  return {
    async list({
      workspaceRoot,
      scope = 'all',
      source = 'all',
      type = '',
      query = '',
      includeDisabled = true,
    } = {}) {
      await ensureReady();
      const loaded = loadAggregated(workspaceRoot);
      const cleanType = String(type || '').trim().toLowerCase();
      const cleanQuery = stripControlAndBidi(query || '').trim().toLowerCase();

      const filtered = loaded.items
        .filter((item) => matchesScopeFilter(item, scope))
        .filter((item) => matchesSourceFilter(item, source))
        .filter((item) => (!cleanType || cleanType === 'all' ? true : item.memoryType === cleanType))
        .filter((item) => (includeDisabled ? true : !item.disabled))
        .filter((item) => matchesQuerySubstring(item, cleanQuery))
        .sort(compareMemoryDeliveryPriority)
        .map((item) => redactMemoryRecord(item));

      return {
        items: filtered,
        stats: loaded.stats,
        workspaceRoot: loaded.stats.workspaceRoot,
        legacyMounted: loaded.legacyMounted,
        legacyPath: loaded.legacyPath,
      };
    },

    // 外部只读源没有可交付触发器。仅在表中出现对应类别的项目规则后才解析工作区。
    hasReminderTriggers({ workspaceRoot, fields }) {
      if (activeStore.backend === 'initializing') return true;
      if (activeStore.readOnly) return false;
      if (typeof activeStore.hasMemoryTriggers !== 'function') return true;
      let projectPrefix;
      try {
        return activeStore.hasMemoryTriggers(fields, (key) => {
          if (key.startsWith('global:')) return true;
          if (!key.startsWith('project:')) return false;
          // 与 loadAggregated 的 worktree 折叠顺序一致。无法确定作用域时交给完整扫描。
          if (!workspaceRoot) return true;
          projectPrefix ??= resolveMemoryMetaKey('project:', normalizeWorkspace(workspaceRoot).normalized);
          return !projectPrefix || key.startsWith(projectPrefix);
        });
      } catch {
        // 元数据预筛不可用时沿用完整交付与脱敏路径。
        return true;
      }
    },

    async listActiveForDelivery({ workspaceRoot, reminderFields, query } = {}) {
      await ensureReady();
      if (activeStore?.readOnly) return [];
      const memory = getMemorySettings(activeStore);
      if (memory.enabled === false) return [];
      const loaded = loadAggregated(workspaceRoot, { memory, reminderFields, query });
      const modes=deliveryModes(dshHome,loaded.wsInfo.normalized,loaded.items,activeStore);
      return loaded.items
        .filter((item) => !item.disabled && !modes.has(item.key))
        .sort(compareMemoryDeliveryPriority)
        .map((item) => redactMemoryRecord(item));
    },

    async recheckForDelivery(entries, { workspaceRoot } = {}) {
      await ensureReady();
      const memory = getMemorySettings(activeStore);
      if (activeStore.readOnly || memory.enabled === false || memory.remindersEnabled === false) return [];
      const check = deliveryReader(workspaceRoot);
      return entries.filter(entry => entry && check(entry.key, entry));
    },

    async get({ id, key, ids, workspaceRoot } = {}) {
      await ensureReady();
      const cleanKey = typeof key === 'string' && key.trim() ? stripControlAndBidi(key).trim() : '';
      const numId = parsePositiveId(id);
      const hasBatch = Array.isArray(ids) && ids.length > 0;

      if (!cleanKey && numId === null && !hasBatch) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'get requires "id", "key", or "ids".');
      }

      const loaded = loadAggregated(workspaceRoot);
      const byKey = new Map(loaded.items.map((item) => [item.key, item]));
      const byId = new Map(loaded.items.map((item) => [item.id, item]));
      const seenKeys = new Set();
      const matched = [];

      const pushIfMatched = (candidate) => {
        if (!candidate || seenKeys.has(candidate.key)) return;
        seenKeys.add(candidate.key);
        matched.push(redactMemoryRecord(candidate));
      };

      if (hasBatch) {
        for (const token of ids.slice(0, MEMORY_LIMITS.maxGetIds)) {
          if (typeof token === 'string' && token.includes(':')) {
            pushIfMatched(byKey.get(stripControlAndBidi(token).trim()));
          } else {
            const parsedId = parsePositiveId(token);
            if (parsedId !== null) {
              pushIfMatched(byId.get(parsedId));
            }
          }
        }
      } else if (cleanKey) {
        pushIfMatched(byKey.get(cleanKey));
      } else if (numId !== null) {
        pushIfMatched(byId.get(numId));
      }

      return {
        item: matched[0] ?? null,
        items: matched,
      };
    },

    async search({
      query = '',
      workspaceRoot,
      scope = 'all',
      type = '',
      limit = MEMORY_LIMITS.defaultSearchLimit,
      includeDisabled = false,
    } = {}) {
      await ensureReady();
      const loaded = loadAggregated(workspaceRoot);
      const cleanType = String(type || '').trim().toLowerCase();
      const cleanQuery = stripControlAndBidi(query || '').trim();
      const safeLimit = Math.min(
        MEMORY_LIMITS.maxSearchLimit,
        Math.max(1, Math.trunc(Number(limit) || MEMORY_LIMITS.defaultSearchLimit)),
      );

      const modes=deliveryModes(dshHome,loaded.wsInfo.normalized,loaded.items,activeStore);
      const candidates = loaded.items
        .filter(item=>!modes.has(item.key) || (cleanQuery && modes.get(item.key)==='demand'))
        .filter((item) => matchesScopeFilter(item, scope))
        .filter((item) => (!cleanType || cleanType === 'all' ? true : item.memoryType === cleanType))
        .filter((item) => (includeDisabled ? true : !item.disabled));

      if (!cleanQuery) {
        const sorted = candidates.slice().sort(compareMemoryDeliveryPriority);
        const items = sorted.slice(0, safeLimit).map((item) => ({
          ...redactMemoryRecord(item),
          score: 0,
          snippet: buildMemorySnippet(item),
        }));
        return { items, total: sorted.length };
      }

      const lowerQuery = cleanQuery.toLowerCase();
      const queryTerms = extractRelevanceTerms(lowerQuery);

      const scored = [];
      for (const item of candidates) {
        const score = scoreMemorySearch(item, lowerQuery, queryTerms);
        if (score > 0) {
          scored.push({ item, score });
        }
      }

      scored.sort((a, b) => (b.score - a.score) || compareMemoryDeliveryPriority(a.item, b.item));
      const items = scored.slice(0, safeLimit).map(({ item, score }) => ({
        ...redactMemoryRecord(item),
        score,
        snippet: buildMemorySnippet(item),
      }));

      return { items, total: scored.length };
    },

    async save(rawInput, { verifyWrite, prepareWrite, afterWrite } = {}) {
      await ensureReady();
      const input = validateSaveInput(rawInput);

      return enqueueMutation(async () => {
        const effectiveWs = mutationRoot(rawInput.workspaceRoot, rawInput.workspaceId);
        const rootDir = input.scope === 'project'
          ? resolveProjectMemoryDir(effectiveWs, { create: true })
          : resolveGlobalMemoryDir({ dshHome, create: true });

        const existingInRoot = listRootMemories(rootDir, input.scope);
        const targetTitleKey = normalizeTitleKey(input.title);
        const dup = existingInRoot.find((item) => normalizeTitleKey(item.title) === targetTitleKey);

        if (dup) {
          if (!input.overwriteDuplicate) {
            const loaded = loadAggregated(effectiveWs);
            const unified = loaded.items.find((item) => item.key === dup.key);
            throw createMemoryError(
              MEMORY_ERROR_CODES.DUPLICATE,
              `Memory with title "${dup.title}" already exists in ${input.scope} scope.`,
              {
                existingId: unified?.id ?? dup.id,
                existingKey: dup.key,
                existingTitle: dup.title,
              },
            );
          }

          const nowMs = Date.now();
          updateRootMemory(rootDir, input.scope, dup, {
            id: dup.id,
            title: input.title,
            description: input.description,
            memoryType: input.memoryType,
            body: input.body,
            why: input.why,
            howToApply: input.howToApply,
            hosts: input.hosts,
            updatedMs: nowMs,
          });

          const dupMetaKey = resolveMemoryMetaKey(dup.key, effectiveWs);
          if (dupMetaKey) {
            await activeStore.putMemoryMeta(dupMetaKey, {
              pinned: input.pinned,
              disabled: false,
              triggers: input.triggers,
              updatedMs: nowMs,
            });
          }

          const reloaded = loadAggregated(effectiveWs);
          const item = reloaded.items.find((entry) => entry.key === dup.key);
          return {
            item: redactMemoryRecord(item),
            duplicate: true,
            updatedExisting: true,
          };
        }

        const wsInfo = resolveEffectiveWorkspace(effectiveWs);
        const nextId = allocateNextNativeId(wsInfo);
        const nowMs = Date.now();
        const created = createRootMemory(rootDir, input.scope, {
          id: nextId,
          title: input.title,
          description: input.description,
          memoryType: input.memoryType,
          body: input.body,
          why: input.why,
          howToApply: input.howToApply,
          hosts: input.hosts,
          origin: 'tiangong-dsh',
          createdMs: nowMs,
          updatedMs: nowMs,
        }, { verifyWrite, prepareWrite, afterWrite });

        const createdMetaKey = resolveMemoryMetaKey(created.key, effectiveWs);
        if (createdMetaKey) {
          await activeStore.putMemoryMeta(createdMetaKey, {
            pinned: input.pinned,
            disabled: false,
            triggers: input.triggers,
            hitCount: 0,
            lastHitMs: 0,
            updatedMs: nowMs,
          });
        }

        const reloaded = loadAggregated(effectiveWs);
        const item = reloaded.items.find((entry) => entry.key === created.key) ?? created;
        return {
          item: redactMemoryRecord(item),
          duplicate: false,
          updatedExisting: false,
        };
      });
    },

    async update(rawInput, { verifyWrite, prepareWrite, afterWrite } = {}) {
      await ensureReady();
      const { id, key, patch, expectedHash } = validateUpdateInput(rawInput);

      return enqueueMutation(async () => {
        const effectiveWs = mutationRoot(rawInput.workspaceRoot, rawInput.workspaceId);
        const loaded = loadAggregated(effectiveWs);
        const target = resolveSingleItem(loaded.items, { id, key });

        if (!target) {
          throw createMemoryError(MEMORY_ERROR_CODES.NOT_FOUND, 'Target memory not found.', { id, key });
        }
        if (target.readOnly) {
          throw createMemoryError(
            MEMORY_ERROR_CODES.READ_ONLY,
            'Read-only ~/.tiangong memory cannot be modified.',
            { id: target.id, key: target.key, source: target.source },
          );
        }

        const rawRecord = loaded.rawByKey.get(target.key) ?? target;
        const rootDir = target.scope === 'project'
          ? resolveProjectMemoryDir(effectiveWs, { create: true })
          : resolveGlobalMemoryDir({ dshHome, create: true });

        if (patch.title !== undefined) {
          const newTitleKey = normalizeTitleKey(patch.title);
          const sameRootEntries = listRootMemories(rootDir, target.scope);
          const conflict = sameRootEntries.find(
            (entry) => entry.key !== target.key && normalizeTitleKey(entry.title) === newTitleKey,
          );
          if (conflict) {
            const conflictUnified = loaded.items.find((entry) => entry.key === conflict.key);
            throw createMemoryError(
              MEMORY_ERROR_CODES.DUPLICATE,
              `Another memory with title "${conflict.title}" already exists in ${target.scope} scope.`,
              {
                existingId: conflictUnified?.id ?? conflict.id,
                existingKey: conflict.key,
                existingTitle: conflict.title,
              },
            );
          }
        }

        const hasContentChange = CONTENT_PATCH_FIELDS.some((field) => patch[field] !== undefined);
        const hasMetaChange = META_PATCH_FIELDS.some((field) => patch[field] !== undefined);
        const nowMs = Date.now();

        if (hasContentChange) {
          const contentPatch = {};
          for (const field of CONTENT_PATCH_FIELDS) {
            if (patch[field] !== undefined) contentPatch[field] = patch[field];
          }
          updateRootMemory(
            rootDir,
            target.scope,
            rawRecord,
            { ...contentPatch, updatedMs: nowMs },
            { expectedHash, verifyWrite: () => verifyWrite?.(target), prepareWrite, afterWrite },
          );
        } else if (expectedHash && target.contentHash && target.contentHash !== expectedHash) {
          throw createMemoryError(MEMORY_ERROR_CODES.CONFLICT, 'Memory file hash mismatch.', {
            key: target.key,
            expectedHash,
            actualHash: target.contentHash,
          });
        }

        if (hasMetaChange) {
          const metaKey = resolveMemoryMetaKey(target.key, effectiveWs);
          if (metaKey) {
            const metaPatch = { updatedMs: nowMs };
            if (patch.pinned !== undefined) metaPatch.pinned = patch.pinned;
            if (patch.disabled !== undefined) metaPatch.disabled = patch.disabled;
            if (patch.triggers !== undefined) metaPatch.triggers = patch.triggers;
            await activeStore.putMemoryMeta(metaKey, metaPatch);
          }
        }

        const reloaded = loadAggregated(effectiveWs);
        const updatedItem = reloaded.items.find((entry) => entry.key === target.key);
        return {
          item: redactMemoryRecord(updatedItem),
        };
      });
    },

    async forget({ id, key, workspaceId, workspaceRoot, reason = '' } = {}, { expectedHash, verifyDeletion, afterDelete } = {}) {
      await ensureReady();
      const cleanKey = typeof key === 'string' && key.trim() ? stripControlAndBidi(key).trim() : '';
      const numId = parsePositiveId(id);
      if (!cleanKey && numId === null) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Forget requires a valid "id" or "key".');
      }
      if (reason && typeof reason === 'string' && Array.from(reason).length > MEMORY_LIMITS.maxReasonChars) {
        throw createMemoryError(
          MEMORY_ERROR_CODES.VALIDATION,
          `reason exceeds maximum length of ${MEMORY_LIMITS.maxReasonChars} characters.`,
        );
      }

      return enqueueMutation(async () => {
        const effectiveWs = mutationRoot(workspaceRoot, workspaceId);
        const loaded = loadAggregated(effectiveWs);
        const target = resolveSingleItem(loaded.items, { id: numId, key: cleanKey });

        if (!target) {
          throw createMemoryError(MEMORY_ERROR_CODES.NOT_FOUND, 'Target memory not found.', { id: numId, key: cleanKey });
        }
        if (target.readOnly) {
          throw createMemoryError(
            MEMORY_ERROR_CODES.READ_ONLY,
            'Read-only ~/.tiangong memory cannot be deleted.',
            { id: target.id, key: target.key, source: target.source },
          );
        }

        const rootDir = target.scope === 'project'
          ? resolveProjectMemoryDir(effectiveWs, { create: false })
          : resolveGlobalMemoryDir({ dshHome, create: false });
        const rawRecord = loaded.rawByKey.get(target.key) ?? target;

        // 评审撤销和普通修改共用队列，在持有文件锁时再核对身份与当前元数据。
        const result = deleteRootMemory(rootDir, target.scope, rawRecord, {
          expectedHash, beforeDelete: () => verifyDeletion?.(target),
        });
        if (expectedHash && !result.deleted) throw createMemoryError(MEMORY_ERROR_CODES.CONFLICT, '记忆已变化。');
        const forgetMetaKey = resolveMemoryMetaKey(target.key, effectiveWs);
        if (forgetMetaKey) {
          await activeStore.deleteMemoryMeta(forgetMetaKey);
        }
        if (result.deleted) afterDelete?.();

        return {
          deleted: true,
          id: target.id,
          key: target.key,
        };
      });
    },

    async pin({ id, key, pinned = true, workspaceId, workspaceRoot } = {}) {
      await ensureReady();
      const cleanKey = typeof key === 'string' && key.trim() ? stripControlAndBidi(key).trim() : '';
      const numId = parsePositiveId(id);
      if (!cleanKey && numId === null) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Pin requires a valid "id" or "key".');
      }

      return enqueueMutation(async () => {
        const effectiveWs = mutationRoot(workspaceRoot, workspaceId);
        const loaded = loadAggregated(effectiveWs);
        const target = resolveSingleItem(loaded.items, { id: numId, key: cleanKey });

        if (!target) {
          throw createMemoryError(MEMORY_ERROR_CODES.NOT_FOUND, 'Target memory not found.', { id: numId, key: cleanKey });
        }
        if (target.readOnly) {
          throw createMemoryError(
            MEMORY_ERROR_CODES.READ_ONLY,
            'Read-only ~/.tiangong memory cannot be pinned.',
            { id: target.id, key: target.key, source: target.source },
          );
        }

        const pinMetaKey = resolveMemoryMetaKey(target.key, effectiveWs);
        if (pinMetaKey) {
          await activeStore.putMemoryMeta(pinMetaKey, {
            pinned: Boolean(pinned),
            updatedMs: Date.now(),
          });
        }

        const reloaded = loadAggregated(effectiveWs);
        const item = reloaded.items.find((entry) => entry.key === target.key);
        return { item: redactMemoryRecord(item) };
      });
    },

    async setDisabled({ id, key, disabled = true, workspaceId, workspaceRoot } = {}) {
      await ensureReady();
      const cleanKey = typeof key === 'string' && key.trim() ? stripControlAndBidi(key).trim() : '';
      const numId = parsePositiveId(id);
      if (!cleanKey && numId === null) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'setDisabled requires a valid "id" or "key".');
      }

      return enqueueMutation(async () => {
        const effectiveWs = mutationRoot(workspaceRoot, workspaceId);
        const loaded = loadAggregated(effectiveWs);
        const target = resolveSingleItem(loaded.items, { id: numId, key: cleanKey });

        if (!target) {
          throw createMemoryError(MEMORY_ERROR_CODES.NOT_FOUND, 'Target memory not found.', { id: numId, key: cleanKey });
        }
        if (target.readOnly) {
          throw createMemoryError(
            MEMORY_ERROR_CODES.READ_ONLY,
            'Read-only ~/.tiangong memory cannot be disabled.',
            { id: target.id, key: target.key, source: target.source },
          );
        }

        const disableMetaKey = resolveMemoryMetaKey(target.key, effectiveWs);
        if (disableMetaKey) {
          await activeStore.putMemoryMeta(disableMetaKey, {
            disabled: Boolean(disabled),
            updatedMs: Date.now(),
          });
        }

        const reloaded = loadAggregated(effectiveWs);
        const item = reloaded.items.find((entry) => entry.key === target.key);
        return { item: redactMemoryRecord(item) };
      });
    },

    async recordHits(keys, { nowMs = Date.now(), workspaceRoot, expectedByKey, explicit = false, verifyUse } = {}) {
      await ensureReady();
      if (!Array.isArray(keys) || keys.length === 0) {
        return { updatedKeys: [], count: 0 };
      }

      return enqueueMutation(async () => {
        const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0
          ? Math.trunc(Number(nowMs))
          : Date.now();
        const uniqueKeys = [];
        const seen = new Set();

        for (const rawKey of keys) {
          if (typeof rawKey !== 'string') continue;
          if (rawKey !== stripControlAndBidi(rawKey)) continue;
          const clean = rawKey.trim();
          if (!clean || seen.has(clean)) continue;
          // 绝不处理只读外部源，仅对原生 project:/global: 键累加命中
          if (!clean.startsWith('project:') && !clean.startsWith('global:')) continue;
          seen.add(clean);
          uniqueKeys.push(clean);
        }

        if (uniqueKeys.length === 0) {
          return { updatedKeys: [], count: 0 };
        }

        const check = deliveryReader(workspaceRoot);
        const updatedKeys = [];

        for (const key of uniqueKeys) {
          if (expectedByKey) {
            const memory = getMemorySettings(activeStore);
            if (memory.enabled === false || (!explicit && memory.remindersEnabled === false) || !expectedByKey.has(key)) continue;
          }
          verifyUse?.();
          const item = check(key, expectedByKey?.get(key));
          if (!item) continue;
          const metaKey = resolveMemoryMetaKey(key, item.metaWorkspace);
          if (!metaKey) {
            continue;
          }
          const existingMeta = item.meta;
          const prevCount = Number.isFinite(Number(existingMeta?.hitCount)) ? Math.trunc(Number(existingMeta.hitCount)) : 0;
          try {
            await activeStore.putMemoryMeta(metaKey, {
              hitCount: prevCount + 1,
              lastHitMs: safeNow,
              updatedMs: safeNow,
            });
            updatedKeys.push(key);
          } catch (err) {
            logger?.warn?.(`[tiangong-memory] Failed to record hit for ${key}: ${err?.message ?? err}`);
          }
        }

        return { updatedKeys, count: updatedKeys.length };
      });
    },

    async stats({ workspaceRoot } = {}) {
      await ensureReady();
      const loaded = loadAggregated(workspaceRoot);
      return loaded.stats;
    },
  };
}
