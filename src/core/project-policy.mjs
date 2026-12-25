/**
 * 龙骑士（Dragon Rider）项目级单调收紧策略引擎
 * - 优先读取 `<workspace>/.dragon-rider/policy.json`
 * - 仅当 `.dragon-rider/policy.json` 不存在时，只读兼容 `<workspace>/.tiangong/policy.json`（绝不写入或迁移 `.tiangong/`）
 * - 强制逐层符号链接校验（requirePlainPath + realpath 根目录约束）、无损防重复键与防凭据校验
 * - 仓库策略只允许单调收紧，禁止放宽全局边界或覆盖可执行路径/模型/角色等高危键
 */

import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import { parseCheckedJson } from './checked-json.mjs';
import { requirePlainPath } from './plugin-meta.mjs';
import { sanitizeSettings } from './settings.mjs';
import { gatewayForRoles, projectRouting } from './gateway-models.mjs';

export const REPO_DRAGON_DIRNAME = '.dragon-rider';
export const MAX_REPO_POLICY_BYTES = 64 * 1024;

const TIGHTEN_MAX_BOUNDS = Object.freeze({
  timeoutSec: [30, 7200],
  maxRounds: [1, 10],
  maxDiffFiles: [1, 200],
  maxDiffLines: [10, 20000],
});

const TIGHTEN_BOOL_TRUE_ONLY = new Set([
  'stopGuardEnabled',
  'disableCodexMcp',
  'runHygieneAudit',
]);

const TIGHTEN_BOOL_FALSE_ONLY = new Set([
  'enabled',
  'autoInjectEnabled',
  'roleSwitchEnabled',
  'externalReviewEnabled',
  'autoDeleteThreadOnClose',
  'syncBlueprint',
]);

const ENUM_STRICTNESS = Object.freeze({
  defaultSandbox: ['workspace-write', 'read-only'],
  defaultWorkspaceMode: ['in-place', 'worktree', 'patch-only'],
  proxyMode: ['inherit_system', 'none'],
});

const HARD_DENIED_KEYS = new Set([
  'schemaVersion',
  'adapter',
  'codexPath',
  'defaultModel',
  'defaultReasoningEffort',
  'defaultExecutor',
  'defaultReviewer',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DENY_GLOBS = 64;
const MAX_DENY_GLOB_LEN = 256;
const CTRL_RE = /[\x00-\x1f\x7f]/;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function readSafeRepoPolicyFile(absRoot, filePath) {
  const leafSt = lstatSync(filePath, { throwIfNoEntry: false });
  if (!leafSt) return { status: 'missing', doc: null };
  try {
    const st = requirePlainPath(filePath);
    if (!st || st.size > MAX_REPO_POLICY_BYTES) return { status: 'invalid', doc: null };
    const realRoot = realpathSync(absRoot);
    const realFile = realpathSync(filePath);
    const rel = relative(realRoot, realFile);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      return { status: 'invalid', doc: null };
    }
    const raw = readFileSyncWithRetry(filePath);
    if (!raw || !raw.trim()) return { status: 'invalid', doc: null };
    const parsed = parseCheckedJson(raw);
    if (!isPlainObject(parsed)) return { status: 'invalid', doc: null };
    return { status: 'ok', doc: parsed };
  } catch {
    return { status: 'invalid', doc: null };
  }
}

function extractRepoDragonOverrides(doc) {
  const out = Object.create(null);
  if (!isPlainObject(doc)) return out;

  const setSafe = (k, v) => {
    if (!k || FORBIDDEN_KEYS.has(k)) return;
    out[k] = v;
  };

  const mergeSource = (obj) => {
    if (!isPlainObject(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      setSafe(k, v);
    }
  };

  if (isPlainObject(doc.catRideDragon)) mergeSource(doc.catRideDragon);
  if (isPlainObject(doc.modules?.catRideDragon)) mergeSource(doc.modules.catRideDragon);
  if (isPlainObject(doc.overrides)) {
    for (const [k, v] of Object.entries(doc.overrides)) {
      if (k.startsWith('catRideDragon.')) {
        setSafe(k.slice('catRideDragon.'.length), v);
      } else if (k.startsWith('modules.catRideDragon.')) {
        setSafe(k.slice('modules.catRideDragon.'.length), v);
      }
    }
  }
  return out;
}

/**
 * 解析龙骑士工作区生效策略（全局配置 + 仓库单调收紧层）
 * - 以纯净原生配置 + 持久化网关完整 ID 为基础，绝不把派生档位写回原生 modelRouting
 * - 结束时用本轮可信 gatewayForRoles(baseSettings.modules.quotaGuard.modelRouting.roles) 在新角色对象上重新绑定 WeakMap
 */
export function resolveEffectivePolicy(baseSettings, workspaceRoot = '') {
  const trustedGateway = gatewayForRoles(baseSettings?.modules?.quotaGuard?.modelRouting?.roles);
  const sanitized = sanitizeSettings(baseSettings);
  const result = {
    settings: sanitized,
    policySources: ['global'],
    tightenedKeys: [],
    ignoredKeys: [],
  };

  const finalize = (settingsObj) => {
    result.settings = trustedGateway ? projectRouting(settingsObj, trustedGateway) : settingsObj;
    return result;
  };

  const ws = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  if (!ws) return finalize(sanitized);

  const absRoot = resolve(ws);
  const dragonPolicyPath = join(absRoot, REPO_DRAGON_DIRNAME, 'policy.json');
  const legacyTiangongPath = join(absRoot, '.tiangong', 'policy.json');

  let sourceLabel = '';
  let doc = null;
  const primary = readSafeRepoPolicyFile(absRoot, dragonPolicyPath);
  if (primary.status === 'ok') {
    doc = primary.doc;
    sourceLabel = '.dragon-rider/policy.json';
  } else if (primary.status === 'invalid') {
    // 明确存在但无效/不安全的 .dragon-rider/policy.json 不得静默回退到 .tiangong/policy.json
    result.policySources.push('.dragon-rider/policy.json (ignored: invalid)');
    return finalize(sanitized);
  } else {
    const legacy = readSafeRepoPolicyFile(absRoot, legacyTiangongPath);
    if (legacy.status === 'ok') {
      doc = legacy.doc;
      sourceLabel = '.tiangong/policy.json (read-only)';
    }
  }
  if (!doc) return finalize(sanitized);

  result.policySources.push(sourceLabel);
  const overrides = extractRepoDragonOverrides(doc);
  const crd = { ...sanitized.modules.catRideDragon };

  for (const [key, rawVal] of Object.entries(overrides)) {
    if (HARD_DENIED_KEYS.has(key)) {
      result.ignoredKeys.push(`catRideDragon.${key}`);
      continue;
    }

    if (Object.hasOwn(TIGHTEN_MAX_BOUNDS, key)) {
      const [minBound, maxBound] = TIGHTEN_MAX_BOUNDS[key];
      const n = Number(rawVal);
      if (Number.isFinite(n)) {
        const clamped = Math.max(minBound, Math.min(maxBound, Math.floor(n)));
        if (clamped < crd[key]) {
          crd[key] = clamped;
          result.tightenedKeys.push(`catRideDragon.${key}`);
        } else if (clamped > crd[key]) {
          result.ignoredKeys.push(`catRideDragon.${key}`);
        }
      } else {
        result.ignoredKeys.push(`catRideDragon.${key}`);
      }
      continue;
    }

    if (TIGHTEN_BOOL_TRUE_ONLY.has(key)) {
      if (rawVal === true) {
        if (!crd[key]) {
          crd[key] = true;
          result.tightenedKeys.push(`catRideDragon.${key}`);
        }
      } else if (rawVal === false) {
        result.ignoredKeys.push(`catRideDragon.${key}`);
      }
      continue;
    }

    if (TIGHTEN_BOOL_FALSE_ONLY.has(key)) {
      if (rawVal === false) {
        if (crd[key]) {
          crd[key] = false;
          result.tightenedKeys.push(`catRideDragon.${key}`);
        }
      } else if (rawVal === true) {
        result.ignoredKeys.push(`catRideDragon.${key}`);
      }
      continue;
    }

    if (Object.hasOwn(ENUM_STRICTNESS, key)) {
      const order = ENUM_STRICTNESS[key];
      const curRank = order.indexOf(crd[key]);
      const nextRank = order.indexOf(rawVal);
      if (nextRank >= 0 && nextRank > curRank) {
        crd[key] = rawVal;
        result.tightenedKeys.push(`catRideDragon.${key}`);
      } else {
        result.ignoredKeys.push(`catRideDragon.${key}`);
      }
      continue;
    }

    if (key === 'extraDenyReadGlobs') {
      if (Array.isArray(rawVal)) {
        const merged = new Set(crd.extraDenyReadGlobs || []);
        let added = false;
        for (const item of rawVal) {
          if (typeof item !== 'string') continue;
          const clean = item.trim();
          if (!clean || clean.length > MAX_DENY_GLOB_LEN || CTRL_RE.test(clean)) continue;
          if (!merged.has(clean) && merged.size < MAX_DENY_GLOBS) {
            merged.add(clean);
            added = true;
          }
        }
        if (added) {
          crd.extraDenyReadGlobs = [...merged];
          result.tightenedKeys.push('catRideDragon.extraDenyReadGlobs');
        }
      } else {
        result.ignoredKeys.push('catRideDragon.extraDenyReadGlobs');
      }
      continue;
    }

    result.ignoredKeys.push(`catRideDragon.${key}`);
  }

  return finalize({
    ...sanitized,
    modules: {
      ...sanitized.modules,
      catRideDragon: crd,
    },
  });
}
