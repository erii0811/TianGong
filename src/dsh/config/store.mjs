/**
 * 天工 DSH 持久化配置与元数据仓库（M1 Wave 0 冻结契约）
 * - 优先复用 DSH 原生 `storageDomain.open(TIANGONG_STORAGE_SPEC)`（布局 `single`，底层原子写至 `~/.dsh/storages/`）
 * - 在无宿主环境（单测/独立进程）下自动回退至基于 `src/upstream/atomic-fs.mjs` 的原子 JSON 文件存储或纯内存模式
 * - 对接 M1 记忆元数据（置顶/禁用/触发器/命中统计）与 M2 跨会话用量摘要缓存
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_PRICE_TABLE,
  GUARD_LIMITS,
  MEMORY_LIMITS,
  REPO_HYGIENE_PERSONAL_PATH_MODES,
  SIDEBAR_TRAILING_MODES,
  STORAGE_DOMAIN_NAME,
  STORAGE_DOMAIN_VERSION,
  STORAGE_TABLES,
  createDefaultSettings,
  createSchema,
} from '../shared/constants.mjs';
import { openStoreDomain } from './domain.mjs';
import {
  assertNoSecretsInMemoryInput,
  findCredentialsWithBidiCuts,
  stripControlAndBidi,
} from '../memory/types.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_LEGACY_PATH_CHARS = 512;
const MAX_CURRENCY_CHARS = 12;
const MAX_PRICE_MODELS = 64;

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function isNumericLikeForStrict(raw) {
  if (typeof raw === 'number') return true;
  if (typeof raw === 'string') return /^-?\d+$/.test(raw.trim());
  return false;
}

function isNonEmptyNumericInput(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw);
  if (typeof raw === 'string') return raw.trim() !== '' && Number.isFinite(Number(raw));
  return false;
}

function normalizeGuardBoundedInt(rawInput, rawBase, defaultValue, min, max, fieldName, { strict = false } = {}) {
  const baseVal = isNonEmptyNumericInput(rawBase)
    ? clampInt(rawBase, defaultValue, min, max)
    : defaultValue;

  if (rawInput === undefined) return baseVal;

  if (strict) {
    const num = isNumericLikeForStrict(rawInput) ? Number(rawInput) : Number.NaN;
    if (!Number.isInteger(num) || num < min || num > max) {
      const err = new Error(`guards.${fieldName} must be an integer between ${min} and ${max}.`);
      err.code = 'tiangong/invalid-argument';
      throw err;
    }
    return num === 0 ? 0 : num;
  }

  if (!isNonEmptyNumericInput(rawInput)) {
    return baseVal;
  }
  const clamped = clampInt(rawInput, baseVal, min, max);
  return clamped === 0 ? 0 : clamped;
}

function normalizeGuardPersonalPathsMode(rawInput, rawBase, defaultValue, { strict = false } = {}) {
  const baseVal = typeof rawBase === 'string' && REPO_HYGIENE_PERSONAL_PATH_MODES.includes(rawBase)
    ? rawBase
    : defaultValue;

  if (rawInput === undefined) return baseVal;

  if (typeof rawInput === 'string' && REPO_HYGIENE_PERSONAL_PATH_MODES.includes(rawInput)) {
    return rawInput;
  }

  if (strict) {
    const err = new Error(`Invalid guards.repoHygienePersonalPaths mode. Allowed: ${REPO_HYGIENE_PERSONAL_PATH_MODES.join(', ')}.`);
    err.code = 'tiangong/invalid-argument';
    throw err;
  }

  return baseVal;
}

function sanitizeStringList(list, maxItems, maxChars) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const cleaned = stripControlAndBidi(item).replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length > maxChars) continue;
    const dedupKey = cleaned.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizePriceEntry(entry, fallback) {
  const safeFallback = isPlainRecord(fallback) ? fallback : null;
  if (!isPlainRecord(entry)) return safeFallback ? { ...safeFallback } : null;
  const pick = (key, def) => {
    const n = Number(entry[key]);
    return Number.isFinite(n) && n >= 0 && n <= 1e6 ? n : def;
  };
  return {
    inputPer1M: pick('inputPer1M', safeFallback?.inputPer1M ?? 0),
    cacheHitPer1M: pick('cacheHitPer1M', safeFallback?.cacheHitPer1M ?? 0),
    cacheWritePer1M: pick('cacheWritePer1M', safeFallback?.cacheWritePer1M ?? 0),
    outputPer1M: pick('outputPer1M', safeFallback?.outputPer1M ?? 0),
  };
}

function sanitizePriceTable(raw, baseTable, { strict = false } = {}) {
  const base = isPlainRecord(baseTable) ? baseTable : DEFAULT_PRICE_TABLE;
  if (!isPlainRecord(raw)) return structuredClone(base);
  const out = {};
  let count = 0;
  for (const [modelName, spec] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(modelName)) continue;
    const key = stripControlAndBidi(modelName).trim();
    if (!key || key.length > 120 || FORBIDDEN_KEYS.has(key)) continue;
    if (
      findCredentialsWithBidiCuts(String(modelName)).length > 0
      || findCredentialsWithBidiCuts(key).length > 0
    ) {
      if (strict) {
        const err = new Error('priceTable model name contains suspected credentials and was rejected.');
        err.code = 'tiangong/secret-detected';
        throw err;
      }
      continue;
    }
    const baseSpec = Object.hasOwn(base, key) ? base[key] : undefined;
    const normalized = sanitizePriceEntry(spec, baseSpec);
    if (!normalized) continue;
    out[key] = normalized;
    count += 1;
    if (count >= MAX_PRICE_MODELS) break;
  }
  return Object.keys(out).length > 0 ? out : structuredClone(DEFAULT_PRICE_TABLE);
}

/**
 * 校验并归一化插件配置。
 * - `strict: true` 时遇非法路径/凭据抛错（用于写操作拦截）；
 * - `strict: false` 时宽容兜底（用于读取旧配置与 schema 校验）。
 */
export function normalizeSettings(input, base = createDefaultSettings(), { strict = false } = {}) {
  const defaults = createDefaultSettings();
  const baseMem = isPlainRecord(base?.memory) ? base.memory : defaults.memory;
  const baseUi = isPlainRecord(base?.ui) ? base.ui : defaults.ui;
  const baseUsage = isPlainRecord(base?.usage) ? base.usage : defaults.usage;
  const baseGuards = isPlainRecord(base?.guards) ? base.guards : defaults.guards;

  if (input === null || !isPlainRecord(input)) {
    if (strict) {
      const err = new Error('Settings payload must be a plain object.');
      err.code = 'tiangong/invalid-argument';
      throw err;
    }
    return structuredClone(defaults);
  }

  const memIn = isPlainRecord(input.memory) ? input.memory : {};
  const official = input.officialSkills;
  const validOfficial = official === undefined || (isPlainRecord(official) &&
    Object.keys(official).every(k => Object.hasOwn(defaults.officialSkills,k) && typeof official[k] === 'boolean'));
  if (!validOfficial && strict) {
    throw Object.assign(new Error('Invalid official skill settings.'), { code: 'tiangong/invalid-argument' });
  }
  const uiIn = isPlainRecord(input.ui) ? input.ui : {};
  const usageIn = isPlainRecord(input.usage) ? input.usage : {};
  const guardsIn = isPlainRecord(input.guards) ? input.guards : {};

  const rawLegacyPath = typeof memIn.legacyTiangongPath === 'string'
    ? memIn.legacyTiangongPath.trim()
    : '';
  let legacyPath = typeof memIn.legacyTiangongPath === 'string'
    ? stripControlAndBidi(memIn.legacyTiangongPath).trim()
    : String(baseMem.legacyTiangongPath ?? '');

  if (legacyPath.includes('\0') || rawLegacyPath.includes('\0') || legacyPath.length > MAX_LEGACY_PATH_CHARS) {
    if (strict) {
      const err = new Error('Invalid legacyTiangongPath.');
      err.code = 'tiangong/invalid-argument';
      throw err;
    }
    legacyPath = '';
  } else if (
    (rawLegacyPath && findCredentialsWithBidiCuts(rawLegacyPath).length > 0)
    || (legacyPath && findCredentialsWithBidiCuts(legacyPath).length > 0)
  ) {
    if (strict) {
      const err = new Error('legacyTiangongPath contains suspected credentials and was rejected.');
      err.code = 'tiangong/secret-detected';
      throw err;
    }
    legacyPath = '';
  }

  let sidebarTrailing = typeof uiIn.sidebarTrailing === 'string'
    ? uiIn.sidebarTrailing
    : baseUi.sidebarTrailing;
  if (!SIDEBAR_TRAILING_MODES.includes(sidebarTrailing)) {
    if (strict && uiIn.sidebarTrailing !== undefined) {
      const err = new Error('Invalid sidebarTrailing mode.');
      err.code = 'tiangong/invalid-argument';
      throw err;
    }
    sidebarTrailing = defaults.ui.sidebarTrailing;
  }

  let currency = typeof usageIn.currency === 'string'
    ? stripControlAndBidi(usageIn.currency).trim().toUpperCase().slice(0, MAX_CURRENCY_CHARS)
    : String(baseUsage.currency || defaults.usage.currency);
  if (!currency) currency = defaults.usage.currency;

  const nextMaxTokens = memIn.maxIndexTokens !== undefined
    ? clampInt(
        memIn.maxIndexTokens,
        baseMem.maxIndexTokens ?? defaults.memory.maxIndexTokens,
        MEMORY_LIMITS.minMaxIndexTokens,
        MEMORY_LIMITS.maxMaxIndexTokens,
      )
    : clampInt(
        baseMem.maxIndexTokens,
        defaults.memory.maxIndexTokens,
        MEMORY_LIMITS.minMaxIndexTokens,
        MEMORY_LIMITS.maxMaxIndexTokens,
      );

  let balanceAlertThreshold = Number(baseUsage.balanceAlertThreshold ?? defaults.usage.balanceAlertThreshold);
  if (!Number.isFinite(balanceAlertThreshold) || balanceAlertThreshold < 0 || balanceAlertThreshold > 1e7) {
    balanceAlertThreshold = 0;
  }
  if (usageIn.balanceAlertThreshold !== undefined) {
    const rawThreshold = usageIn.balanceAlertThreshold;
    const invalidRaw = typeof rawThreshold === 'boolean'
      || rawThreshold === null
      || (typeof rawThreshold === 'string' && rawThreshold.trim() === '');
    const parsedThreshold = invalidRaw ? Number.NaN : Number(rawThreshold);
    if (!Number.isFinite(parsedThreshold) || parsedThreshold < 0 || parsedThreshold > 1e7) {
      if (strict) {
        const err = new Error('usage.balanceAlertThreshold must be a finite number between 0 and 10000000.');
        err.code = 'tiangong/invalid-argument';
        throw err;
      }
    } else {
      balanceAlertThreshold = parsedThreshold;
    }
  }

  return {
    officialSkills: Object.fromEntries(Object.entries(defaults.officialSkills).map(([key, fallback]) =>
      [key, validOfficial && (official?.[key] ?? base.officialSkills?.[key] ?? fallback)])),
    memory: {
      enabled: typeof memIn.enabled === 'boolean' ? memIn.enabled : Boolean(baseMem.enabled ?? defaults.memory.enabled),
      injectIndex: typeof memIn.injectIndex === 'boolean'
        ? memIn.injectIndex
        : Boolean(baseMem.injectIndex ?? defaults.memory.injectIndex),
      maxIndexTokens: nextMaxTokens,
      remindersEnabled: typeof memIn.remindersEnabled === 'boolean'
        ? memIn.remindersEnabled
        : Boolean(baseMem.remindersEnabled ?? defaults.memory.remindersEnabled),
      mountLegacyTiangong: typeof memIn.mountLegacyTiangong === 'boolean'
        ? memIn.mountLegacyTiangong
        : Boolean(baseMem.mountLegacyTiangong ?? defaults.memory.mountLegacyTiangong),
      legacyTiangongPath: legacyPath,
    },
    ui: {
      sidebarTrailing,
      showTurnTail: typeof uiIn.showTurnTail === 'boolean'
        ? uiIn.showTurnTail
        : Boolean(baseUi.showTurnTail ?? defaults.ui.showTurnTail),
    },
    usage: {
      costEnabled: typeof usageIn.costEnabled === 'boolean'
        ? usageIn.costEnabled
        : Boolean(baseUsage.costEnabled ?? defaults.usage.costEnabled),
      currency,
      priceTable: usageIn.priceTable !== undefined
        ? sanitizePriceTable(usageIn.priceTable, baseUsage.priceTable, { strict })
        : sanitizePriceTable(baseUsage.priceTable, DEFAULT_PRICE_TABLE, { strict: false }),
      balanceAlertThreshold,
    },
    guards: {
      commandRetryEnabled: typeof guardsIn.commandRetryEnabled === 'boolean'
        ? guardsIn.commandRetryEnabled
        : Boolean(baseGuards.commandRetryEnabled ?? defaults.guards.commandRetryEnabled),
      dangerousCommandEnabled: typeof guardsIn.dangerousCommandEnabled === 'boolean'
        ? guardsIn.dangerousCommandEnabled
        : Boolean(baseGuards.dangerousCommandEnabled ?? defaults.guards.dangerousCommandEnabled),
      commitReviewEnabled: typeof guardsIn.commitReviewEnabled === 'boolean'
        ? guardsIn.commitReviewEnabled
        : Boolean(baseGuards.commitReviewEnabled ?? defaults.guards.commitReviewEnabled),
      dangerousGitMaxAskPerTurn: normalizeGuardBoundedInt(
        guardsIn.dangerousGitMaxAskPerTurn,
        baseGuards.dangerousGitMaxAskPerTurn,
        defaults.guards.dangerousGitMaxAskPerTurn,
        GUARD_LIMITS.minMaxGitAskPerTurn,
        GUARD_LIMITS.maxMaxGitAskPerTurn,
        'dangerousGitMaxAskPerTurn',
        { strict },
      ),
      repoHygieneEnabled: typeof guardsIn.repoHygieneEnabled === 'boolean'
        ? guardsIn.repoHygieneEnabled
        : Boolean(baseGuards.repoHygieneEnabled ?? defaults.guards.repoHygieneEnabled),
      repoHygienePersonalPaths: normalizeGuardPersonalPathsMode(
        guardsIn.repoHygienePersonalPaths,
        baseGuards.repoHygienePersonalPaths,
        defaults.guards.repoHygienePersonalPaths,
        { strict },
      ),
      commitReviewMinFiles: normalizeGuardBoundedInt(
        guardsIn.commitReviewMinFiles,
        baseGuards.commitReviewMinFiles,
        defaults.guards.commitReviewMinFiles,
        GUARD_LIMITS.minReviewFiles,
        GUARD_LIMITS.maxReviewFiles,
        'commitReviewMinFiles',
        { strict },
      ),
      commitReviewMinLines: normalizeGuardBoundedInt(
        guardsIn.commitReviewMinLines,
        baseGuards.commitReviewMinLines,
        defaults.guards.commitReviewMinLines,
        GUARD_LIMITS.minReviewLines,
        GUARD_LIMITS.maxReviewLines,
        'commitReviewMinLines',
        { strict },
      ),
      liveVerificationEnabled: typeof guardsIn.liveVerificationEnabled === 'boolean'
        ? guardsIn.liveVerificationEnabled
        : Boolean(baseGuards.liveVerificationEnabled ?? defaults.guards.liveVerificationEnabled),
      protocolInjectEnabled: typeof guardsIn.protocolInjectEnabled === 'boolean'
        ? guardsIn.protocolInjectEnabled
        : Boolean(baseGuards.protocolInjectEnabled ?? defaults.guards.protocolInjectEnabled),
    },
  };
}

/**
 * 归一化单条记忆的扩展元数据记录（存储在 `memoryMeta` 表中）。
 */
export function normalizeMemoryMeta(input, keyFallback = '') {
  if (!isPlainRecord(input)) return null;
  const key = typeof input.key === 'string' && input.key.trim() ? input.key.trim() : String(keyFallback || '').trim();
  if (!key) return null;
  const triggersIn = isPlainRecord(input.triggers) ? input.triggers : {};
  const maxVals = MEMORY_LIMITS.maxTriggerValues;
  const maxChars = MEMORY_LIMITS.maxTriggerValueChars;

  const errorCategories = sanitizeStringList(triggersIn.errorCategories, maxVals, maxChars)
    .map((v) => v.toLowerCase());
  const paths = sanitizeStringList(triggersIn.paths, maxVals, maxChars);
  const keywords = sanitizeStringList(triggersIn.keywords, maxVals, maxChars);

  return {
    key,
    pinned: Boolean(input.pinned),
    disabled: Boolean(input.disabled),
    triggers: {
      errorCategories,
      paths,
      keywords,
    },
    hitCount: clampInt(input.hitCount, 0, 0, 1e9),
    lastHitMs: clampInt(input.lastHitMs, 0, 0, Number.MAX_SAFE_INTEGER),
    updatedMs: clampInt(input.updatedMs, Date.now(), 0, Number.MAX_SAFE_INTEGER),
  };
}

/**
 * DSH `storageDomain` 全局配置 Schema（严格拒绝 null，满足 defineDomain 哨兵不变量）。
 */
export const SETTINGS_SCHEMA = createSchema((input) => {
  if (!isPlainRecord(input)) {
    return { ok: false, error: 'settings must be a non-null plain object' };
  }
  return { ok: true, value: normalizeSettings(input, createDefaultSettings(), { strict: false }) };
}, 'tiangong settings');

/**
 * DSH `storageDomain` 记忆元数据表 Schema。
 */
export const MEMORY_META_SCHEMA = createSchema((input) => {
  const normalized = normalizeMemoryMeta(input);
  if (!normalized) {
    return { ok: false, error: 'memoryMeta record must be an object with a non-empty key' };
  }
  return { ok: true, value: normalized };
}, 'tiangong memoryMeta');

/**
 * DSH `storageDomain` 跨会话用量摘要表 Schema（供 M2 复用，避免升版迁移）。
 */
export const USAGE_SUMMARY_SCHEMA = createSchema((input) => {
  if (!isPlainRecord(input) || typeof input.sessionId !== 'string' || !input.sessionId.trim()) {
    return { ok: false, error: 'usageSummary record must contain non-empty sessionId' };
  }
  return { ok: true, value: structuredClone(input) };
}, 'tiangong usageSummary');

/**
 * DSH `ctx.storageDomain.open(TIANGONG_STORAGE_SPEC)` 冻结规范。
 */
export const TIANGONG_STORAGE_SPEC = Object.freeze({
  name: STORAGE_DOMAIN_NAME,
  version: STORAGE_DOMAIN_VERSION,
  layout: 'single',
  invalidRecords: 'backup-and-skip',
  tables: Object.freeze({
    [STORAGE_TABLES.memoryMeta]: Object.freeze({ valueSchema: MEMORY_META_SCHEMA }),
    [STORAGE_TABLES.usageSummary]: Object.freeze({ valueSchema: USAGE_SUMMARY_SCHEMA }),
  }),
  global: Object.freeze({
    schema: SETTINGS_SCHEMA,
    initial: createDefaultSettings(),
  }),
});

/**
 * 解析当前 DSH 用户主目录（环境变量 DSH_HOME > 显式 options.dshHome > ~/.dsh）。
 */
export function resolveDshHome(options = {}) {
  const explicit = typeof options?.dshHome === 'string' ? options.dshHome.trim() : '';
  if (explicit) return resolve(explicit);
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  if (envHome) return resolve(envHome);
  return join(homedir(), '.dsh');
}

// 只检查已提交行，不复制触发器或向调用者传出表对象。共享域写入后下次查询直接可见。
export function hasMemoryTriggers(entries, fields, appliesToKey) {
  for (const [key, row] of entries) {
    if (row?.disabled || !row?.triggers) continue;
    for (const field of fields) {
      if (row.triggers[field]?.length && appliesToKey(key)) return true;
    }
  }
  return false;
}

function freezeSnapshot(value) {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) freezeSnapshot(nested);
    Object.freeze(value);
  }
  return value;
}

const DEFAULT_SNAPSHOT = freezeSnapshot(createDefaultSettings());

function wrapDomainAsStore(domain, backend, ownDomain) {
  const settingsListeners = new Set();
  let closed = false;
  let settingsChain = Promise.resolve();
  let metaChain = Promise.resolve();

  const enqueueSettings = (fn) => {
    const next = settingsChain.then(fn);
    settingsChain = next.then(() => {}, () => {});
    return next;
  };

  const enqueueMeta = (fn) => {
    const next = metaChain.then(fn);
    metaChain = next.then(() => {}, () => {});
    return next;
  };

  const notifySettings = (settings) => {
    for (const listener of [...settingsListeners]) {
      try {
        listener(structuredClone(settings));
      } catch {
        // 单个订阅者异常不影响其他订阅者与已持久化状态
      }
    }
  };

  // DSH 与 JSON 回退均仅在成功写入时替换 global 对象，其他持有者修改后按引用立即失效。
  let previous;
  let snapshot;
  const getSettingsSnapshot = () => {
    const raw = domain.global.get();
    if (!snapshot || previous !== raw) {
      snapshot = freezeSnapshot(normalizeSettings(raw));
      previous = raw;
    }
    return snapshot;
  };
  const getSettings = () => structuredClone(getSettingsSnapshot());

  const updateSettings = (patch) => enqueueSettings(async () => {
    const current = getSettings();
    const next = normalizeSettings(patch, current, { strict: true });
    await domain.global.set(next);
    notifySettings(next);
    return structuredClone(next);
  });

  const resetSettings = () => enqueueSettings(async () => {
    const defaults = createDefaultSettings();
    await domain.global.set(defaults);
    notifySettings(defaults);
    return structuredClone(defaults);
  });

  const metaTable = domain.table(STORAGE_TABLES.memoryMeta);
  const usageTable = domain.table(STORAGE_TABLES.usageSummary);

  const getMemoryMeta = (key) => {
    if (typeof key !== 'string' || !key.trim()) return null;
    const raw = metaTable.get(key.trim());
    // 归一化已新建对象和三组触发器数组，调用方修改不会影响表内记录。
    return raw ? normalizeMemoryMeta(raw, key.trim()) : null;
  };

  const listMemoryMeta = () => {
    const map = new Map();
    for (const [key, value] of metaTable.entries()) {
      const normalized = normalizeMemoryMeta(value, key);
      if (normalized) map.set(key, normalized);
    }
    return map;
  };

  const putMemoryMeta = (key, patch) => enqueueMeta(async () => {
    const cleanKey = String(key ?? '').trim();
    if (!cleanKey) {
      const err = new Error('Memory metadata key is required.');
      err.code = 'tiangong/invalid-argument';
      throw err;
    }
    const existing = getMemoryMeta(cleanKey);
    const mergedTriggers = isPlainRecord(patch?.triggers)
      ? {
          errorCategories: patch.triggers.errorCategories ?? patch.triggers.error_categories ?? existing?.triggers?.errorCategories ?? [],
          paths: patch.triggers.paths ?? existing?.triggers?.paths ?? [],
          keywords: patch.triggers.keywords ?? existing?.triggers?.keywords ?? [],
        }
      : (existing?.triggers ?? { errorCategories: [], paths: [], keywords: [] });

    // 必须在 MEMORY_META_SCHEMA.parse 剥离 Bidi 与截断 >160 字之前扫描原始触发器，联合 Bidi 切点与触发器口令规则拒收明文凭据
    if (isPlainRecord(patch?.triggers)) {
      assertNoSecretsInMemoryInput({ triggers: patch.triggers });
    }
    assertNoSecretsInMemoryInput({ triggers: mergedTriggers });

    const candidate = {
      key: cleanKey,
      pinned: patch?.pinned !== undefined ? Boolean(patch.pinned) : Boolean(existing?.pinned),
      disabled: patch?.disabled !== undefined ? Boolean(patch.disabled) : Boolean(existing?.disabled),
      triggers: mergedTriggers,
      hitCount: patch?.hitCount !== undefined ? patch.hitCount : (existing?.hitCount ?? 0),
      lastHitMs: patch?.lastHitMs !== undefined ? patch.lastHitMs : (existing?.lastHitMs ?? 0),
      updatedMs: patch?.updatedMs !== undefined ? patch.updatedMs : Date.now(),
    };

    const parsed = MEMORY_META_SCHEMA.parse(candidate);
    assertNoSecretsInMemoryInput({ triggers: parsed.triggers });

    await metaTable.put(cleanKey, parsed);
    return structuredClone(parsed);
  });

  const deleteMemoryMeta = (key) => enqueueMeta(async () => {
    const cleanKey = String(key ?? '').trim();
    if (!cleanKey) return false;
    return metaTable.delete(cleanKey);
  });

  const getUsageSummary = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
    const raw = usageTable.get(sessionId.trim());
    return raw ? structuredClone(raw) : null;
  };

  const listUsageSummaries = () => {
    const map = new Map();
    for (const [k, v] of usageTable.entries()) {
      map.set(k, structuredClone(v));
    }
    return map;
  };

  const putUsageSummary = async (sessionId, summary) => {
    const cleanId = String(sessionId ?? '').trim();
    const parsed = USAGE_SUMMARY_SCHEMA.parse({ ...summary, sessionId: cleanId });
    await usageTable.put(cleanId, parsed);
    return structuredClone(parsed);
  };

  const deleteUsageSummary = async (sessionId) => {
    const cleanId = String(sessionId ?? '').trim();
    if (!cleanId) return false;
    return usageTable.delete(cleanId);
  };

  return {
    backend,
    get readOnly() { return Boolean(domain.readOnly); },
    getSettings,
    getSettingsSnapshot,
    updateSettings,
    resetSettings,
    onSettingsChange(listener) {
      if (typeof listener !== 'function') return () => {};
      settingsListeners.add(listener);
      return () => {
        settingsListeners.delete(listener);
      };
    },
    getMemoryMeta,
    listMemoryMeta,
    hasMemoryTriggers(fields, appliesToKey) {
      return hasMemoryTriggers(metaTable.entries(), fields, appliesToKey);
    },
    putMemoryMeta,
    deleteMemoryMeta,
    getUsageSummary,
    listUsageSummaries,
    putUsageSummary,
    deleteUsageSummary,
    async close() {
      if (closed) return;
      closed = true;
      settingsListeners.clear();
      await Promise.all([settingsChain, metaChain]);
      if (ownDomain && typeof domain.close === 'function') {
        await domain.close();
      }
    },
  };
}

/**
 * 异步打开天工配置与元数据仓库（优先 DSH `storageDomain`，缺失时原子 JSON 回退）。
 */
export async function openTiangongStore(ctx, options = {}) {
  const safeOpts = isPlainRecord(options) ? options : {};
  const logger = safeOpts.logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-store') : ctx?.logger);
  const { domain, backend, ownDomain } = await openStoreDomain(ctx, TIANGONG_STORAGE_SPEC, {
    ...safeOpts, logger, dshHome: resolveDshHome(safeOpts),
  }, 'store.json');
  try {
    return wrapDomainAsStore(domain, backend, ownDomain);
  } catch (err) {
    if (ownDomain) await domain.close();
    throw err;
  }
}

/**
 * 同步可挂载的 Store 控制器（适配 `host/index.mjs` 同步 `apply(ctx)` 与 `ctx.effect` 清理契约）。
 * - 构造后立即启动 `openTiangongStore`，就绪前同步读返回默认配置；
 * - 若在 `open` 完成前触发 `dispose()`，则待 `open` 完成后自动关闭域句柄，杜绝泄漏。
 */
export function createTiangongStoreController(ctx, options = {}) {
  let activeStore = null;
  let disposed = false;
  let disposePromise = null;
  const listeners = new Set();
  let unsubscribeInner = null;

  const readyPromise = openTiangongStore(ctx, options)
    .then(async (store) => {
      if (disposed) {
        await store.close();
        return null;
      }
      activeStore = store;
      unsubscribeInner = store.onSettingsChange((settings) => {
        for (const listener of [...listeners]) {
          try {
            listener(structuredClone(settings));
          } catch {
            // ignore
          }
        }
      });
      return store;
    })
    .catch(() => null);

  const ensureStore = async () => {
    if (disposed) {
      const err = new Error('TianGong store controller is disposed.');
      err.code = 'tiangong/store-closed';
      throw err;
    }
    if (activeStore) return activeStore;
    const store = await readyPromise;
    if (!store || disposed) {
      const err = new Error('TianGong store is unavailable.');
      err.code = 'tiangong/store-unavailable';
      throw err;
    }
    return store;
  };

  return {
    get backend() {
      return activeStore?.backend ?? 'initializing';
    },
    get readOnly() {
      return activeStore?.readOnly ?? true;
    },
    async ready() {
      return ensureStore();
    },
    getSettings() {
      return activeStore ? activeStore.getSettings() : createDefaultSettings();
    },
    getSettingsSnapshot() {
      return activeStore ? activeStore.getSettingsSnapshot() : DEFAULT_SNAPSHOT;
    },
    async updateSettings(patch) {
      const store = await ensureStore();
      return store.updateSettings(patch);
    },
    async resetSettings() {
      const store = await ensureStore();
      return store.resetSettings();
    },
    onSettingsChange(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getMemoryMeta(key) {
      return activeStore ? activeStore.getMemoryMeta(key) : null;
    },
    listMemoryMeta() {
      return activeStore ? activeStore.listMemoryMeta() : new Map();
    },
    hasMemoryTriggers(fields, appliesToKey) {
      return activeStore?.hasMemoryTriggers(fields, appliesToKey) ?? true;
    },
    async putMemoryMeta(key, patch) {
      const store = await ensureStore();
      return store.putMemoryMeta(key, patch);
    },
    async deleteMemoryMeta(key) {
      const store = await ensureStore();
      return store.deleteMemoryMeta(key);
    },
    getUsageSummary(sessionId) {
      return activeStore ? activeStore.getUsageSummary(sessionId) : null;
    },
    listUsageSummaries() {
      return activeStore ? activeStore.listUsageSummaries() : new Map();
    },
    async putUsageSummary(sessionId, summary) {
      const store = await ensureStore();
      return store.putUsageSummary(sessionId, summary);
    },
    async deleteUsageSummary(sessionId) {
      const store = await ensureStore();
      return store.deleteUsageSummary(sessionId);
    },
    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      listeners.clear();
      const unsub = unsubscribeInner;
      unsubscribeInner = null;
      if (typeof unsub === 'function') unsub();
      disposePromise = (async () => {
        const store = activeStore ?? (await readyPromise);
        activeStore = null;
        if (store) {
          await store.close();
        }
      })();
      return disposePromise;
    },
  };
}
