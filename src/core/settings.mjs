/**
 * 龙骑士（Dragon Rider）独立插件配置存储与边界校验模块
 * - 数据独立落盘至 `${PLUGIN_DATA}/settings.json`（默认 `~/.gemini/antigravity/plugin_data/dragon-rider/settings.json`）
 * - 零第三方运行时依赖，全链路 Fail-Open + 原型污染防护 + 文件锁原子读写
 */

import { join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import {
  getPluginDataDir,
  PLUGIN_ID,
  PLUGIN_REPOSITORY
} from './plugin-meta.mjs';
import { isBlockedUpstreamRepo } from './release-package.mjs';
import { DEFAULT_ROUTING, sanitizeRouting } from './swarm-routing.mjs';
import {
  DEFAULT_GATEWAY_ROUTING,
  GATEWAY_ROLES,
  isGatewayConfirmed,
  isValidGatewayModelId,
  projectRouting,
  readGateway,
  sanitizeGatewayRouting,
} from './gateway-models.mjs';
import { parseLosslessJson } from './checked-json.mjs';

export const DEFAULT_CAT_RIDE_DRAGON = Object.freeze({
  schemaVersion: 1,
  enabled: true,
  autoInjectEnabled: true,
  stopGuardEnabled: true,
  adapter: 'codex-exec',
  codexPath: 'codex',
  defaultModel: '',
  defaultReasoningEffort: '',
  proxyMode: 'inherit_system',
  defaultSandbox: 'workspace-write',
  defaultWorkspaceMode: 'in-place',
  roleSwitchEnabled: false,
  externalReviewEnabled: false,
  defaultExecutor: 'gpt',
  defaultReviewer: 'auto',
  disableCodexMcp: true,
  autoDeleteThreadOnClose: false,
  extraDenyReadGlobs: [],
  timeoutSec: 900,
  maxRounds: 3,
  maxDiffFiles: 25,
  maxDiffLines: 1500,
  runHygieneAudit: true,
  syncBlueprint: false,
});

export const DEFAULT_AUTO_UPDATE = Object.freeze({
  autoCheckOnStart: true,
  autoInstallOnIdle: false,
  checkIntervalHours: 6,
  repository: PLUGIN_REPOSITORY,
});

export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: 1,
  pluginId: PLUGIN_ID,
  enabled: true,
  geminiModel: 'gemini-3-pro',
  autoUpdate: DEFAULT_AUTO_UPDATE,
  dailyReview: Object.freeze({
    minSubstantiveFiles: 3,
    minChangedLines: 60,
  }),
  modules: Object.freeze({
    quotaGuard: Object.freeze({
      modelRouting: DEFAULT_ROUTING,
      gatewayRouting: DEFAULT_GATEWAY_ROUTING,
    }),
    catRideDragon: DEFAULT_CAT_RIDE_DRAGON,
  }),
});

const VALID_DRAGON_ADAPTERS = new Set(['codex-exec']);
const VALID_DRAGON_REASONING_EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh']);
const VALID_DRAGON_PROXY_MODES = new Set(['inherit_system', 'none']);
const VALID_DRAGON_SANDBOXES = new Set(['workspace-write', 'read-only']);
const VALID_DRAGON_WORKSPACE_MODES = new Set(['in-place', 'worktree', 'patch-only']);
const VALID_DRAGON_EXECUTORS = new Set(['gpt', 'gemini']);
const VALID_DRAGON_REVIEWERS = new Set(['auto', 'dual', ...VALID_DRAGON_EXECUTORS]);
const MAX_DRAGON_DENY_GLOBS = 64;
const MAX_DRAGON_DENY_GLOB_LEN = 256;
const DRAGON_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export { getPluginDataDir };

export function getSettingsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'settings.json');
}

export function cloneDefaults() {
  return structuredClone(DEFAULT_SETTINGS);
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function deepMergeObjects(base, patch) {
  if (!isPlainObject(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(k) || v === undefined) continue;
    if (isPlainObject(base[k]) && isPlainObject(v)) {
      out[k] = deepMergeObjects(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeSafeString(raw, fallback, maxLen = 256) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (DRAGON_CONTROL_CHAR_RE.test(trimmed)) return fallback;
  if (trimmed.length > maxLen) return trimmed.slice(0, maxLen);
  return trimmed;
}

const AUTO_UPDATE_REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;

function sanitizeAutoUpdateRepository(raw) {
  if (typeof raw !== 'string') return PLUGIN_REPOSITORY;
  if (DRAGON_CONTROL_CHAR_RE.test(raw)) return PLUGIN_REPOSITORY;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return PLUGIN_REPOSITORY;
  if (/\s/.test(trimmed) || /[?#\\@%]/.test(trimmed)) return PLUGIN_REPOSITORY;

  let candidate = trimmed.replace(/^git\+(?=https?:\/\/)/i, '');

  if (candidate.includes('://')) {
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return PLUGIN_REPOSITORY;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return PLUGIN_REPOSITORY;
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
      return PLUGIN_REPOSITORY;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return PLUGIN_REPOSITORY;
    const rawPath = candidate.replace(/^https?:\/\/[^/]+/i, '');
    if (
      !rawPath.startsWith('/') ||
      rawPath.includes('//') ||
      rawPath.split('/').some((seg) => seg === '.' || seg === '..')
    ) {
      return PLUGIN_REPOSITORY;
    }
    candidate = rawPath.replace(/^\/+/, '');
  }

  const slug = candidate
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');

  if (!slug || slug.length > 128 || !AUTO_UPDATE_REPO_SLUG_RE.test(slug)) return PLUGIN_REPOSITORY;
  const [owner, repo] = slug.split('/');
  if (
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    /\.git$/i.test(repo)
  ) {
    return PLUGIN_REPOSITORY;
  }
  return slug;
}

function sanitizeAutoUpdate(raw) {
  const au = isPlainObject(raw) ? raw : {};
  const repository = sanitizeAutoUpdateRepository(au.repository);
  const autoCheckOnStart = typeof au.autoCheckOnStart === 'boolean'
    ? au.autoCheckOnStart
    : DEFAULT_AUTO_UPDATE.autoCheckOnStart;
  const rawInterval = au.checkIntervalHours;
  const checkIntervalHours = (typeof rawInterval === 'number' || (typeof rawInterval === 'string' && rawInterval.trim() !== ''))
    ? clampInt(rawInterval, 1, 168, DEFAULT_AUTO_UPDATE.checkIntervalHours)
    : DEFAULT_AUTO_UPDATE.checkIntervalHours;
  const rawAutoInstall = typeof au.autoInstallOnIdle === 'boolean'
    ? au.autoInstallOnIdle
    : DEFAULT_AUTO_UPDATE.autoInstallOnIdle;
  const autoInstallOnIdle = isBlockedUpstreamRepo(repository) ? false : rawAutoInstall;
  return {
    autoCheckOnStart,
    autoInstallOnIdle,
    checkIntervalHours,
    repository,
  };
}

function sanitizeDenyGlobs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean.length > MAX_DRAGON_DENY_GLOB_LEN || DRAGON_CONTROL_CHAR_RE.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_DRAGON_DENY_GLOBS) break;
  }
  return out;
}

const SHARED_ROUTING_SWITCH_KEYS = Object.freeze([
  'requireExplicitSwarmModel',
  'autoFillModelByRoleName',
  'enforceMonitorModel',
  'enforceResearchSubagentFlash',
  'overrideSubagentFlash',
  'readOnlySubagentTypes',
]);

function pickSharedRoutingSwitches(routingObj) {
  const out = {};
  if (!isPlainObject(routingObj)) return out;
  for (const key of SHARED_ROUTING_SWITCH_KEYS) {
    if (Object.hasOwn(routingObj, key) && routingObj[key] !== undefined) {
      out[key] = routingObj[key];
    }
  }
  return out;
}

function extractGatewayPatchFromProjectedModelRouting(projectedMr) {
  const patch = {};
  if (!isPlainObject(projectedMr)) return patch;
  if (isPlainObject(projectedMr.roles)) {
    const rolesPatch = {};
    for (const role of GATEWAY_ROLES) {
      if (!Object.hasOwn(projectedMr.roles, role)) continue;
      const val = projectedMr.roles[role];
      if (val === '' || isValidGatewayModelId(val)) {
        rolesPatch[role] = val;
      }
    }
    if (Object.keys(rolesPatch).length > 0) patch.roles = rolesPatch;
  }
  if (Object.hasOwn(projectedMr, 'researchSubagentModel')) {
    const val = projectedMr.researchSubagentModel;
    if (val === '' || isValidGatewayModelId(val)) patch.researchSubagentModel = val;
  }
  if (Object.hasOwn(projectedMr, 'workflowModel')) {
    const val = projectedMr.workflowModel;
    if (val === '' || isValidGatewayModelId(val)) patch.workflowModel = val;
  }
  return patch;
}

function createGatewayGuardError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = 409;
  Object.assign(err, extra);
  return err;
}

/**
 * 规范化并严格校验龙骑士全部配置项（始终输出纯持久化形态：原生留在 modelRouting，网关完整 ID 留在 gatewayRouting）
 */
export function sanitizeSettings(rawInput) {
  const base = cloneDefaults();
  const input = isPlainObject(rawInput) ? rawInput : {};

  // 兼容顶层快捷写法（modelRouting / gatewayRouting / catRideDragon）
  const normalizedInput = { ...input };
  if (isPlainObject(input.modelRouting)) {
    normalizedInput.modules = deepMergeObjects(isPlainObject(normalizedInput.modules) ? normalizedInput.modules : {}, {
      quotaGuard: { modelRouting: input.modelRouting },
    });
    delete normalizedInput.modelRouting;
  }
  if (isPlainObject(input.gatewayRouting)) {
    normalizedInput.modules = deepMergeObjects(isPlainObject(normalizedInput.modules) ? normalizedInput.modules : {}, {
      quotaGuard: { gatewayRouting: input.gatewayRouting },
    });
    delete normalizedInput.gatewayRouting;
  }
  if (isPlainObject(input.catRideDragon)) {
    const existingNested = isPlainObject(normalizedInput.modules?.catRideDragon) ? normalizedInput.modules.catRideDragon : {};
    normalizedInput.modules = {
      ...(isPlainObject(normalizedInput.modules) ? normalizedInput.modules : {}),
      catRideDragon: deepMergeObjects(existingNested, input.catRideDragon),
    };
    delete normalizedInput.catRideDragon;
  }

  const rawQg = isPlainObject(normalizedInput.modules?.quotaGuard) ? normalizedInput.modules.quotaGuard : {};
  const isProjectedInput = rawQg.modelRouting?.gateway === true;

  // 绝不把派生网关档位写回原生 modelRouting：
  // 若输入为运行时投影态，原生模型从 nativeRouting 恢复，共享开关从 modelRouting 叠加。
  let nativeRoutingInput;
  if (isProjectedInput) {
    const nativeBase = isPlainObject(rawQg.nativeRouting) ? rawQg.nativeRouting : DEFAULT_ROUTING;
    nativeRoutingInput = {
      ...nativeBase,
      ...pickSharedRoutingSwitches(rawQg.modelRouting),
    };
  } else {
    nativeRoutingInput = rawQg.modelRouting;
  }

  let gatewayRoutingInput = rawQg.gatewayRouting;
  if (!isPlainObject(gatewayRoutingInput) && isProjectedInput) {
    gatewayRoutingInput = extractGatewayPatchFromProjectedModelRouting(rawQg.modelRouting);
  }

  const sanitizedModelRouting = sanitizeRouting(nativeRoutingInput);
  const sanitizedGatewayRouting = sanitizeGatewayRouting(gatewayRoutingInput);

  // 剥离任何不受信任的运行时投影或伪造绑定字段后再合并其余顶层配置
  const cleanedModules = isPlainObject(normalizedInput.modules) ? { ...normalizedInput.modules } : {};
  delete cleanedModules.quotaGuard;
  const merged = deepMergeObjects(base, { ...normalizedInput, modules: cleanedModules });
  const crd = isPlainObject(merged.modules?.catRideDragon)
    ? merged.modules.catRideDragon
    : { ...DEFAULT_CAT_RIDE_DRAGON };

  const adapter = VALID_DRAGON_ADAPTERS.has(crd.adapter) ? crd.adapter : DEFAULT_CAT_RIDE_DRAGON.adapter;
  const codexPath = sanitizeSafeString(crd.codexPath, DEFAULT_CAT_RIDE_DRAGON.codexPath, 512) || 'codex';
  const defaultModel = sanitizeSafeString(crd.defaultModel, '', 128);
  const defaultReasoningEffort = VALID_DRAGON_REASONING_EFFORTS.has(crd.defaultReasoningEffort)
    ? crd.defaultReasoningEffort
    : '';
  const proxyMode = VALID_DRAGON_PROXY_MODES.has(crd.proxyMode)
    ? crd.proxyMode
    : DEFAULT_CAT_RIDE_DRAGON.proxyMode;
  const defaultSandbox = VALID_DRAGON_SANDBOXES.has(crd.defaultSandbox)
    ? crd.defaultSandbox
    : DEFAULT_CAT_RIDE_DRAGON.defaultSandbox;
  const defaultWorkspaceMode = VALID_DRAGON_WORKSPACE_MODES.has(crd.defaultWorkspaceMode)
    ? crd.defaultWorkspaceMode
    : DEFAULT_CAT_RIDE_DRAGON.defaultWorkspaceMode;
  const defaultExecutor = VALID_DRAGON_EXECUTORS.has(crd.defaultExecutor)
    ? crd.defaultExecutor
    : DEFAULT_CAT_RIDE_DRAGON.defaultExecutor;
  const defaultReviewer = VALID_DRAGON_REVIEWERS.has(crd.defaultReviewer)
    ? crd.defaultReviewer
    : DEFAULT_CAT_RIDE_DRAGON.defaultReviewer;

  const dailyReviewIn = isPlainObject(merged.dailyReview)
    ? merged.dailyReview
    : (isPlainObject(rawQg.dailyReview) ? rawQg.dailyReview : {});
  const geminiModelIn = typeof merged.geminiModel === 'string' && merged.geminiModel.trim()
    ? merged.geminiModel
    : (sanitizedModelRouting.roles.l1Core || DEFAULT_SETTINGS.geminiModel);

  const rawGeminiModel = sanitizeSafeString(geminiModelIn, DEFAULT_SETTINGS.geminiModel, 128);
  const geminiModel = /^gemini-[a-z0-9._-]+$/i.test(rawGeminiModel) ? rawGeminiModel : DEFAULT_SETTINGS.geminiModel;

  return {
    schemaVersion: 1,
    pluginId: PLUGIN_ID,
    enabled: merged.enabled !== false,
    geminiModel,
    autoUpdate: sanitizeAutoUpdate(merged.autoUpdate),
    dailyReview: {
      minSubstantiveFiles: clampInt(dailyReviewIn.minSubstantiveFiles, 1, 50, DEFAULT_SETTINGS.dailyReview.minSubstantiveFiles),
      minChangedLines: clampInt(dailyReviewIn.minChangedLines, 1, 5000, DEFAULT_SETTINGS.dailyReview.minChangedLines),
    },
    modules: {
      quotaGuard: {
        modelRouting: sanitizedModelRouting,
        gatewayRouting: sanitizedGatewayRouting,
      },
      catRideDragon: {
        schemaVersion: 1,
        enabled: crd.enabled !== false,
        autoInjectEnabled: crd.autoInjectEnabled !== false,
        stopGuardEnabled: crd.stopGuardEnabled !== false,
        adapter,
        codexPath,
        defaultModel,
        defaultReasoningEffort,
        proxyMode,
        defaultSandbox,
        defaultWorkspaceMode,
        roleSwitchEnabled: Boolean(crd.roleSwitchEnabled),
        externalReviewEnabled: Boolean(crd.externalReviewEnabled),
        defaultExecutor,
        defaultReviewer,
        disableCodexMcp: crd.disableCodexMcp !== false,
        autoDeleteThreadOnClose: Boolean(crd.autoDeleteThreadOnClose),
        extraDenyReadGlobs: sanitizeDenyGlobs(crd.extraDenyReadGlobs),
        timeoutSec: clampInt(crd.timeoutSec, 30, 7200, DEFAULT_CAT_RIDE_DRAGON.timeoutSec),
        maxRounds: clampInt(crd.maxRounds, 1, 10, DEFAULT_CAT_RIDE_DRAGON.maxRounds),
        maxDiffFiles: clampInt(crd.maxDiffFiles, 1, 200, DEFAULT_CAT_RIDE_DRAGON.maxDiffFiles),
        maxDiffLines: clampInt(crd.maxDiffLines, 10, 20000, DEFAULT_CAT_RIDE_DRAGON.maxDiffLines),
        runHygieneAudit: crd.runHygieneAudit !== false,
        syncBlueprint: Boolean(crd.syncBlueprint),
      },
    },
  };
}

/**
 * 读取纯持久化设置（不含运行时网关投影）；损坏或不可读时静默停用以保护已关闭的派工。
 */
export function loadStoredSettings({ dataDir, strict = false } = {}) {
  try {
    const filePath = getSettingsPath(dataDir);
    const raw = readFileSyncWithRetry(filePath);
    if (raw === null) return cloneDefaults();
    const clean = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
    const parsed = parseLosslessJson(clean);
    if (!isPlainObject(parsed) || ('enabled' in parsed && typeof parsed.enabled !== 'boolean')) throw Error('invalid_settings');
    return sanitizeSettings(parsed);
  } catch (error) {
    if (strict) throw error;
    return { ...cloneDefaults(), enabled: false };
  }
}

/**
 * 读取设置并在可信网关（sourceStatus === 'confirmed'）时投影运行时路由视图。
 */
export function loadSettings({ dataDir, strict = false, gateway, gatewayOptions, project = true } = {}) {
  const stored = loadStoredSettings({ dataDir, strict });
  if (project === false) return stored;
  const trustedGateway = gateway !== undefined ? gateway : readGateway(gatewayOptions);
  return isGatewayConfirmed(trustedGateway) ? projectRouting(stored, trustedGateway) : stored;
}

/**
 * 导出纯持久化配置（剥离运行时投影、nativeRouting 与 WeakMap 绑定，保留原生与网关双路配置及显式空 workflowModel）
 */
export function exportSettings(settingsOrOptions) {
  if (isPlainObject(settingsOrOptions) && (
    Object.hasOwn(settingsOrOptions, 'modules')
    || Object.hasOwn(settingsOrOptions, 'schemaVersion')
    || Object.hasOwn(settingsOrOptions, 'modelRouting')
    || Object.hasOwn(settingsOrOptions, 'gatewayRouting')
    || Object.hasOwn(settingsOrOptions, 'catRideDragon')
  )) {
    return sanitizeSettings(settingsOrOptions);
  }
  return loadStoredSettings(isPlainObject(settingsOrOptions) ? settingsOrOptions : {});
}

function normalizeIncomingPatch(patchOrFull, current, replace) {
  if (!isPlainObject(patchOrFull)) return current;
  let normalizedPatch = { ...patchOrFull };

  if (isPlainObject(patchOrFull.modelRouting)) {
    normalizedPatch.modules = deepMergeObjects(isPlainObject(normalizedPatch.modules) ? normalizedPatch.modules : {}, {
      quotaGuard: { modelRouting: patchOrFull.modelRouting },
    });
    delete normalizedPatch.modelRouting;
  }
  if (isPlainObject(patchOrFull.gatewayRouting)) {
    normalizedPatch.modules = deepMergeObjects(isPlainObject(normalizedPatch.modules) ? normalizedPatch.modules : {}, {
      quotaGuard: { gatewayRouting: patchOrFull.gatewayRouting },
    });
    delete normalizedPatch.gatewayRouting;
  }
  if (isPlainObject(patchOrFull.catRideDragon)) {
    const existingNested = isPlainObject(normalizedPatch.modules?.catRideDragon) ? normalizedPatch.modules.catRideDragon : {};
    normalizedPatch.modules = {
      ...(isPlainObject(normalizedPatch.modules) ? normalizedPatch.modules : {}),
      catRideDragon: deepMergeObjects(existingNested, patchOrFull.catRideDragon),
    };
    delete normalizedPatch.catRideDragon;
  }

  if (replace) {
    return normalizedPatch;
  }

  const incomingQg = isPlainObject(normalizedPatch.modules?.quotaGuard) ? normalizedPatch.modules.quotaGuard : null;
  if (incomingQg?.modelRouting?.gateway === true) {
    const sharedSwitches = pickSharedRoutingSwitches(incomingQg.modelRouting);
    const gatewayPatch = isPlainObject(incomingQg.gatewayRouting)
      ? incomingQg.gatewayRouting
      : extractGatewayPatchFromProjectedModelRouting(incomingQg.modelRouting);
    const nextQuotaGuard = { ...incomingQg };
    delete nextQuotaGuard.nativeRouting;
    nextQuotaGuard.modelRouting = { ...current.modules.quotaGuard.modelRouting, ...sharedSwitches };
    nextQuotaGuard.gatewayRouting = deepMergeObjects(current.modules.quotaGuard.gatewayRouting, gatewayPatch);
    normalizedPatch = {
      ...normalizedPatch,
      modules: {
        ...normalizedPatch.modules,
        quotaGuard: nextQuotaGuard,
      },
    };
  }

  return deepMergeObjects(current, normalizedPatch);
}

/**
 * 在文件锁保护下合并并原子写入龙骑士设置
 * - 支持 expectedMode（'native' | 'gateway'）与 expectedConfigVersion（16 hex）乐观并发校验，不匹配时抛结构化错误且不写盘
 * - 持久化永远只写纯净配置，绝不落盘派生档位或运行时绑定
 */
export function saveSettings(
  patchOrFull,
  {
    dataDir,
    replace = false,
    gateway,
    gatewayOptions,
    expectedMode,
    expectedConfigVersion,
    project = true,
  } = {}
) {
  const filePath = getSettingsPath(dataDir);
  return withFileLockSync(`${filePath}.lock`, () => {
    const trustedGateway = gateway !== undefined ? gateway : readGateway(gatewayOptions);
    const actualMode = isGatewayConfirmed(trustedGateway) ? 'gateway' : 'native';
    const actualConfigVersion = trustedGateway?.configVersion || '';

    if (expectedMode !== undefined && expectedMode !== null && expectedMode !== '') {
      if ((expectedMode !== 'native' && expectedMode !== 'gateway') || expectedMode !== actualMode) {
        throw createGatewayGuardError(
          'GATEWAY_MODE_MISMATCH',
          actualMode === 'gateway'
            ? '当前已处于网关模式，与提交时的原生模式不一致，请刷新后再保存。'
            : '当前并非已确认的网关模式，与提交时的模式不一致，请刷新后再保存。',
          {
            expectedMode: String(expectedMode),
            actualMode,
            sourceStatus: trustedGateway?.sourceStatus || 'disabled',
          }
        );
      }
    }

    if (expectedConfigVersion !== undefined && expectedConfigVersion !== null && expectedConfigVersion !== '') {
      if (String(expectedConfigVersion) !== actualConfigVersion) {
        throw createGatewayGuardError(
          'GATEWAY_CONFIG_STALE',
          '宿主网关配置版本已变更，请刷新后再保存。',
          {
            expectedConfigVersion: String(expectedConfigVersion),
            actualConfigVersion,
            sourceStatus: trustedGateway?.sourceStatus || 'disabled',
          }
        );
      }
    }

    const current = replace ? cloneDefaults() : loadStoredSettings({ dataDir, strict: true });
    const nextRaw = normalizeIncomingPatch(patchOrFull, current, replace);
    const sanitized = sanitizeSettings(nextRaw);
    atomicWriteFileSync(filePath, `${JSON.stringify(sanitized, null, 2)}\n`);
    return project !== false && isGatewayConfirmed(trustedGateway)
      ? projectRouting(sanitized, trustedGateway)
      : sanitized;
  });
}

/**
 * 导入配置：严禁信任任何导入对象携带的运行时网关绑定/派生档位，清洗后按 replace 模式原子写盘
 */
export function importSettings(rawSettings, options = {}) {
  if (!isPlainObject(rawSettings)) {
    const err = new Error('导入的配置必须是非数组 JSON 对象。');
    err.code = 'INVALID_PARAMS';
    err.status = 400;
    throw err;
  }
  const cleaned = sanitizeSettings(rawSettings);
  return saveSettings(cleaned, { ...options, replace: true });
}
