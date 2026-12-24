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
    quotaGuard: Object.freeze({ modelRouting: DEFAULT_ROUTING }),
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

/**
 * 规范化并严格校验龙骑士全部配置项
 */
export function sanitizeSettings(rawInput) {
  const base = cloneDefaults();
  const input = isPlainObject(rawInput) ? rawInput : {};

  // 兼容顶层直接传入 catRideDragon 或嵌套 modules.catRideDragon（顶层快捷写法优先叠加）
  const normalizedInput = { ...input };
  if (isPlainObject(input.modelRouting)) {
    normalizedInput.modules = deepMergeObjects(input.modules || {}, {
      quotaGuard: { modelRouting: input.modelRouting },
    });
  }
  if (isPlainObject(input.catRideDragon)) {
    const existingNested = isPlainObject(input.modules?.catRideDragon) ? input.modules.catRideDragon : {};
    normalizedInput.modules = {
      ...(isPlainObject(normalizedInput.modules) ? normalizedInput.modules : {}),
      catRideDragon: deepMergeObjects(existingNested, input.catRideDragon),
    };
    delete normalizedInput.catRideDragon;
  }

  const merged = deepMergeObjects(base, normalizedInput);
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
    : (isPlainObject(merged.modules?.quotaGuard?.dailyReview) ? merged.modules.quotaGuard.dailyReview : {});
  const geminiModelIn = typeof merged.geminiModel === 'string' && merged.geminiModel.trim()
    ? merged.geminiModel
    : (merged.modules?.quotaGuard?.modelRouting?.roles?.l1Core || DEFAULT_SETTINGS.geminiModel);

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
      quotaGuard: { modelRouting: sanitizeRouting(merged.modules?.quotaGuard?.modelRouting) },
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
 * 首次运行使用默认值。损坏或不可读时静默，避免恢复已关闭的派工。
 */
export function loadSettings({ dataDir, strict = false } = {}) {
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
 * 在文件锁保护下合并并原子写入龙骑士设置
 */
export function saveSettings(patchOrFull, { dataDir, replace = false } = {}) {
  const filePath = getSettingsPath(dataDir);
  return withFileLockSync(`${filePath}.lock`, () => {
    const current = replace ? cloneDefaults() : loadSettings({ dataDir, strict: true });
    let normalizedPatch = patchOrFull;
    if (isPlainObject(patchOrFull) && isPlainObject(patchOrFull.catRideDragon)) {
      const existingNested = isPlainObject(patchOrFull.modules?.catRideDragon) ? patchOrFull.modules.catRideDragon : {};
      normalizedPatch = {
        ...patchOrFull,
        modules: {
          ...(isPlainObject(patchOrFull.modules) ? patchOrFull.modules : {}),
          catRideDragon: deepMergeObjects(existingNested, patchOrFull.catRideDragon),
        },
      };
      delete normalizedPatch.catRideDragon;
    }
    const nextRaw = isPlainObject(normalizedPatch)
      ? (replace ? normalizedPatch : deepMergeObjects(current, normalizedPatch))
      : current;
    const sanitized = sanitizeSettings(nextRaw);
    atomicWriteFileSync(filePath, `${JSON.stringify(sanitized, null, 2)}\n`);
    return sanitized;
  });
}
