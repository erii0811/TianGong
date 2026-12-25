/**
 * 龙骑士（Dragon Rider）网关配置、目录查询、严格档位解析与 WeakMap 可信绑定模块
 * - 零第三方运行时依赖（仅 Node.js 内置模块），UTF-8 无 BOM
 * - 严格按 管理员设置 > 宿主进程环境变量 > 用户文件 逐字段合并，绝不拼接不同宿主版本文件
 * - 绝不读取、保存、哈希或输出任何网关凭据（apiKey / AGY_LLM_GATEWAY_API_KEY）
 * - 派工 Hook 永不触发网络或 CLI 目录刷新；目录刷新仅供面板/后台按需调用
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { detectCredentialLabel } from './privacy-redact.mjs';
import { DEFAULT_ROUTING } from './swarm-routing.mjs';

const execFileAsync = promisify(execFile);

export const GATEWAY_TIERS = Object.freeze(['pro', 'flash', 'flash_lite', 'inherit']);
export const GATEWAY_EXPLICIT_TIERS = Object.freeze(['pro', 'flash', 'flash_lite']);
export const GATEWAY_EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const GATEWAY_EFFORT_LABELS = Object.freeze({
  none: '关闭',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
});
export const GATEWAY_ROLES = Object.freeze([
  'l1Core',
  'codeReviewer',
  'lightReviewer',
  'visualReviewer',
  'l2Worker',
  'fixer',
  'monitor',
]);
export const UNBOUND_GATEWAY = '未绑定';
export const DEFAULT_GATEWAY_ROUTING = Object.freeze({
  roles: Object.freeze({
    l1Core: '',
    codeReviewer: '',
    lightReviewer: '',
    visualReviewer: '',
    l2Worker: '',
    fixer: '',
    monitor: '',
  }),
  researchSubagentModel: '',
  workflowModel: '',
});

const MAX_CONFIG_FILE_BYTES = 1048576;
const MAX_DESKTOP_BODY_BYTES = 1048576;
const DEFAULT_DESKTOP_TIMEOUT_MS = 5000;
const DEFAULT_CLI_TIMEOUT_MS = 12000;
const DEFAULT_CLI_MAX_BUFFER = 512 * 1024;
const MAX_MAGPIE_MODELS = 256;

const GATEWAY_EFFORT_SET = new Set(GATEWAY_EFFORTS);
const GATEWAY_EXPLICIT_TIER_SET = new Set(GATEWAY_EXPLICIT_TIERS);
const GATEWAY_TIER_SET = new Set(GATEWAY_TIERS);

// 严格完整网关模型 ID：保留大小写与强度、保留无后缀与显式 :none、拒绝空白/控制符/URL/路径穿越/凭据
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f\s\u200B-\u200F\u202A-\u202E\u2066-\u2069]/;
const GATEWAY_MODEL_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._+-]*)+(?::[A-Za-z0-9][A-Za-z0-9_-]*)?$/;
export const MODEL_CREDENTIAL_SEG_RE = /(?:^|[^a-z0-9])(?:sk-(?:proj-|ant-|svcacct-)?[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{20,}|aiza[0-9a-z_-]{20,}|(?:akia|asia|aida)[a-z0-9]{12,}|xox[baprs]-[a-z0-9-]{12,}|npm_[a-z0-9]{16,}|eyj[a-z0-9_-]{10,}\.eyj)/i;
const LOCAL_LIST_SOURCE_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\/v1\/models\?format=antigravity$/;
const HOST_VERSION_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][A-Za-z0-9._-]+)?$/i;
const MAGPIE_CONNECTED_RE = /^\s*Antigravity\s+magpie\//m;
const MAGPIE_LABEL_UNSAFE_RE = /[<>\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2066-\u2069]|:\/\//;
const CONFIG_VERSION_RE = /^[a-f0-9]{16}$/;

const TIER_JSON_KEY_MAP = Object.freeze({
  pro: 'pro',
  flash: 'flash',
  flash_lite: 'flashLite',
});

const TIER_ENV_KEY_MAP = Object.freeze({
  pro: 'AGY_LLM_GATEWAY_TIER_PRO',
  flash: 'AGY_LLM_GATEWAY_TIER_FLASH',
  flash_lite: 'AGY_LLM_GATEWAY_TIER_FLASH_LITE',
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

/**
 * 拆分并校验完整网关模型 ID（保留大小写与强度；严格区分无后缀与显式 :none）
 */
export function splitGatewayModelId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return null;
  if (CONTROL_OR_SPACE_RE.test(value) || value.includes('://')) return null;
  if (!GATEWAY_MODEL_ID_RE.test(value)) return null;
  if (MODEL_CREDENTIAL_SEG_RE.test(value) || detectCredentialLabel(value)) return null;
  const colonIdx = value.indexOf(':');
  const baseId = colonIdx === -1 ? value : value.slice(0, colonIdx);
  const effort = colonIdx === -1 ? '' : value.slice(colonIdx + 1);
  return {
    id: value,
    fullId: value,
    baseId,
    effort,
    hasEffort: colonIdx !== -1,
  };
}

export function isValidGatewayModelId(value) {
  return splitGatewayModelId(value) !== null;
}

export function composeGatewayModelId(baseId, effort = '') {
  if (typeof baseId !== 'string' || baseId.includes(':')) return '';
  if (effort === '' || effort === null || effort === undefined) {
    return isValidGatewayModelId(baseId) ? baseId : '';
  }
  if (typeof effort !== 'string') return '';
  const combined = `${baseId}:${effort}`;
  return isValidGatewayModelId(combined) ? combined : '';
}

export function isValidGatewayTier(value) {
  return typeof value === 'string' && GATEWAY_TIER_SET.has(value);
}

export function isValidLocalListSource(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false;
  if (CONTROL_OR_SPACE_RE.test(value)) return false;
  const match = LOCAL_LIST_SOURCE_RE.exec(value);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function sanitizeGatewayUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_OR_SPACE_RE.test(trimmed)) return '';
  if (detectCredentialLabel(trimmed)) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

function parseHostVersion(rawVersion) {
  if (typeof rawVersion !== 'string') return { raw: '', mode: 'unknown' };
  const trimmed = rawVersion.trim();
  if (!trimmed) return { raw: '', mode: 'unknown' };
  const match = HOST_VERSION_RE.exec(trimmed);
  if (!match) return { raw: '', mode: 'unknown' };
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const mode = (major > 2 || (major === 2 && minor >= 30)) ? 'modern' : 'legacy';
  return { raw: trimmed, mode };
}

/**
 * 解析各来源路径（全部支持通过 options 隔离注入）
 */
export function resolveGatewayPaths(options = {}) {
  const opts = typeof options === 'string' ? { home: options } : (options || {});
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home || homedir();

  const legacyPath = opts.legacyPath !== undefined
    ? (opts.legacyPath || '')
    : join(home, '.antigravity', 'settings.json');

  let modernPath;
  if (opts.modernPath !== undefined) {
    modernPath = opts.modernPath || '';
  } else if (opts.home === undefined && (env.ANTIGRAVITY_CONFIG_DIR || env.AGY_CONFIG_DIR)) {
    modernPath = join(env.ANTIGRAVITY_CONFIG_DIR || env.AGY_CONFIG_DIR, 'config.json');
  } else if (opts.home === undefined && env.GEMINI_HOME) {
    modernPath = join(env.GEMINI_HOME, 'config', 'config.json');
  } else {
    modernPath = join(home, '.gemini', 'config', 'config.json');
  }

  let adminSettingsPath;
  if (opts.adminSettingsPath !== undefined) {
    adminSettingsPath = opts.adminSettingsPath || '';
  } else if (platform === 'win32') {
    const programData = env.ProgramData || env.PROGRAMDATA || (opts.env ? '' : 'C:\\ProgramData');
    adminSettingsPath = programData ? join(programData, 'Antigravity', 'admin_settings.json') : '';
  } else if (platform === 'darwin') {
    adminSettingsPath = '/Library/Application Support/Antigravity/admin_settings.json';
  } else {
    adminSettingsPath = '/etc/antigravity/admin_settings.json';
  }

  return { home, platform, adminSettingsPath, legacyPath, modernPath };
}

/**
 * 严格原始单元素档位校验（绝不去重、绝不先过滤非法项）
 */
function parseRawTierBinding(raw, { fromEnv = false, source = 'default' } = {}) {
  if (fromEnv) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.trim().length === 0) {
      return { valid: false, modelId: '', reason: 'empty', rawCount: 0, source };
    }
    if (raw.includes(',')) {
      return { valid: false, modelId: '', reason: 'multiple_elements', rawCount: raw.split(',').length, source };
    }
    if (!isValidGatewayModelId(raw)) {
      return { valid: false, modelId: '', reason: 'invalid_element', rawCount: 1, source };
    }
    return { valid: true, modelId: raw, reason: '', rawCount: 1, source };
  }

  if (raw === undefined) {
    return { valid: false, modelId: '', reason: 'missing', rawCount: 0, source };
  }
  if (!Array.isArray(raw)) {
    return { valid: false, modelId: '', reason: 'not_array', rawCount: 0, source };
  }
  if (raw.length === 0) {
    return { valid: false, modelId: '', reason: 'empty', rawCount: 0, source };
  }
  if (raw.length > 1) {
    return { valid: false, modelId: '', reason: 'multiple_elements', rawCount: raw.length, source };
  }
  if (!isValidGatewayModelId(raw[0])) {
    return { valid: false, modelId: '', reason: 'invalid_element', rawCount: 1, source };
  }
  return { valid: true, modelId: raw[0], reason: '', rawCount: 1, source };
}

/**
 * 仅从配置文件中提取允许的网关字段（严禁读取或保留 apiKey 等凭据键）
 */
function extractSafeConfigFields(doc, sourceLabel) {
  const gatewayShapeValid = !Object.hasOwn(doc, 'gateway') || doc.gateway === undefined || doc.gateway === null || isPlainObject(doc.gateway);
  const modelsShapeValid = !Object.hasOwn(doc, 'models') || doc.models === undefined || doc.models === null || isPlainObject(doc.models);
  const gateway = isPlainObject(doc.gateway) ? doc.gateway : null;
  const models = isPlainObject(doc.models) ? doc.models : null;
  const tiersShapeValid = !models || !Object.hasOwn(models, 'tiers') || models.tiers === undefined || models.tiers === null || isPlainObject(models.tiers);
  const rawTiers = models && isPlainObject(models.tiers) ? models.tiers : null;

  const hasEnabled = Boolean(gateway && Object.hasOwn(gateway, 'enabled'));
  const enabledValid = !hasEnabled || typeof gateway.enabled === 'boolean';
  const shapeValid = gatewayShapeValid && modelsShapeValid && tiersShapeValid && enabledValid;
  const enabled = hasEnabled && typeof gateway.enabled === 'boolean' ? gateway.enabled : undefined;

  const hasGatewayUrl = Boolean(gateway && Object.hasOwn(gateway, 'url') && typeof gateway.url === 'string');
  const gatewayUrl = hasGatewayUrl ? sanitizeGatewayUrl(gateway.url) : '';

  const hasDefaultModelId = Boolean(models && Object.hasOwn(models, 'defaultModelId'));
  const defaultModelId = hasDefaultModelId && isValidGatewayModelId(models.defaultModelId)
    ? models.defaultModelId
    : '';

  const hasListSource = Boolean(models && Object.hasOwn(models, 'listSource'));
  const rawListSourceValid = !hasListSource || (typeof models.listSource === 'string' && models.listSource === '');
  const listSource = hasListSource && isValidLocalListSource(models.listSource) ? models.listSource : '';
  const listSourceInvalid = hasListSource && !rawListSourceValid && !listSource;

  const tiers = {};
  const hasTier = {};
  for (const tier of GATEWAY_EXPLICIT_TIERS) {
    const jsonKey = TIER_JSON_KEY_MAP[tier];
    const present = Boolean(rawTiers && Object.hasOwn(rawTiers, jsonKey));
    hasTier[tier] = present;
    tiers[tier] = present
      ? parseRawTierBinding(rawTiers[jsonKey], { fromEnv: false, source: sourceLabel })
      : { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' };
  }

  return {
    shapeValid,
    hasEnabled,
    enabledValid,
    enabled,
    hasGatewayUrl,
    gatewayUrl,
    hasDefaultModelId,
    defaultModelId,
    hasListSource,
    listSource,
    listSourceInvalid,
    hasTier,
    tiers,
  };
}

function readGatewayConfigFile(filePath, sourceLabel) {
  if (!filePath) return { exists: false, status: 'missing', fields: null };
  try {
    const leafStat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!leafStat) return { exists: false, status: 'missing', fields: null };
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) {
      return { exists: true, status: 'corrupt', fields: null };
    }
    const raw = readFileSync(filePath, 'utf8');
    const clean = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
    const parsed = JSON.parse(clean);
    if (!isPlainObject(parsed)) {
      return { exists: true, status: 'corrupt', fields: null };
    }
    const fields = extractSafeConfigFields(parsed, sourceLabel);
    if (!fields.shapeValid) {
      return { exists: true, status: 'corrupt', fields: null };
    }
    return { exists: true, status: 'ok', fields };
  } catch {
    return { exists: true, status: 'corrupt', fields: null };
  }
}

function tierStatesEqual(a, b) {
  return a.valid === b.valid
    && a.modelId === b.modelId
    && a.reason === b.reason
    && a.rawCount === b.rawCount;
}

function findDualFileConflicts(legacyFields, modernFields) {
  const conflicts = [];
  if ((legacyFields.enabled === true) !== (modernFields.enabled === true)) {
    conflicts.push('gateway.enabled');
  }
  for (const tier of GATEWAY_EXPLICIT_TIERS) {
    if (!tierStatesEqual(legacyFields.tiers[tier], modernFields.tiers[tier])) {
      conflicts.push(`models.tiers.${TIER_JSON_KEY_MAP[tier]}`);
    }
  }
  if (legacyFields.listSource !== modernFields.listSource || legacyFields.listSourceInvalid !== modernFields.listSourceInvalid) {
    conflicts.push('models.listSource');
  }
  if (legacyFields.gatewayUrl !== modernFields.gatewayUrl) {
    conflicts.push('gateway.url');
  }
  if (legacyFields.defaultModelId !== modernFields.defaultModelId) {
    conflicts.push('models.defaultModelId');
  }
  return conflicts;
}

function parseEnvEnabled(env) {
  if (!Object.hasOwn(env, 'AGY_LLM_GATEWAY_ENABLED') || env.AGY_LLM_GATEWAY_ENABLED === undefined) {
    return { present: false, valid: true, value: undefined };
  }
  const raw = String(env.AGY_LLM_GATEWAY_ENABLED).trim().toLowerCase();
  if (raw === '') return { present: false, valid: true, value: undefined };
  if (raw === 'true' || raw === '1') return { present: true, valid: true, value: true };
  if (raw === 'false' || raw === '0') return { present: true, valid: true, value: false };
  return { present: true, valid: false, value: undefined };
}

function computeConfigVersion({ sourceStatus, enabled, gatewayUrl, defaultModelId, listSource, tierDetails, diagnosticCode }) {
  const canonical = {
    sourceStatus,
    enabled: Boolean(enabled),
    diagnosticCode: diagnosticCode || '',
    gatewayUrl: gatewayUrl || '',
    defaultModelId: defaultModelId || '',
    listSource: listSource || '',
    tiers: {
      pro: tierDetails.pro.valid ? tierDetails.pro.modelId : `invalid:${tierDetails.pro.reason}`,
      flash: tierDetails.flash.valid ? tierDetails.flash.modelId : `invalid:${tierDetails.flash.reason}`,
      flash_lite: tierDetails.flash_lite.valid ? tierDetails.flash_lite.modelId : `invalid:${tierDetails.flash_lite.reason}`,
    },
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16);
}

function buildEmptyTierDetails() {
  return {
    pro: { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' },
    flash: { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' },
    flash_lite: { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' },
  };
}

function buildFinalState({
  sourceStatus,
  providerStatus,
  enabled,
  diagnostic = '',
  diagnosticCode = '',
  hostVersion = '',
  userConfigKind = 'none',
  gatewayUrl = '',
  defaultModelId = '',
  listSource = '',
  tierDetails = buildEmptyTierDetails(),
  fieldSources = {
    enabled: 'default',
    gatewayUrl: 'default',
    defaultModelId: 'default',
    listSource: 'default',
    pro: 'default',
    flash: 'default',
    flash_lite: 'default',
  },
  runningConfigVersion = '',
}) {
  const confirmed = sourceStatus === 'confirmed' && enabled === true;
  const effectiveTierDetails = confirmed ? tierDetails : buildEmptyTierDetails();
  const effectiveGatewayUrl = confirmed ? gatewayUrl : '';
  const effectiveDefaultModelId = confirmed ? defaultModelId : '';
  const effectiveListSource = confirmed ? listSource : '';
  const configVersion = computeConfigVersion({
    sourceStatus,
    enabled: confirmed,
    diagnosticCode,
    gatewayUrl: effectiveGatewayUrl,
    defaultModelId: effectiveDefaultModelId,
    listSource: effectiveListSource,
    tierDetails: effectiveTierDetails,
  });
  const restartRecommended = Boolean(
    typeof runningConfigVersion === 'string'
    && CONFIG_VERSION_RE.test(runningConfigVersion)
    && runningConfigVersion !== configVersion
  );

  return {
    sourceStatus,
    providerStatus,
    enabled: confirmed,
    diagnostic,
    diagnosticCode,
    configVersion,
    restartRecommended,
    hostVersion,
    userConfigKind,
    gatewayUrl: effectiveGatewayUrl,
    defaultModelId: effectiveDefaultModelId,
    listSource: effectiveListSource,
    tiers: {
      pro: effectiveTierDetails.pro.valid ? effectiveTierDetails.pro.modelId : '',
      flash: effectiveTierDetails.flash.valid ? effectiveTierDetails.flash.modelId : '',
      flash_lite: effectiveTierDetails.flash_lite.valid ? effectiveTierDetails.flash_lite.modelId : '',
    },
    tierDetails: effectiveTierDetails,
    fieldSources,
  };
}

/**
 * 读取并按优先级合并宿主网关配置：管理员设置 > 宿主进程环境变量 > 用户文件
 * 绝不拼接不同版本文件；配置损坏或双文件矛盾时返回 sourceStatus: 'unconfirmed' 与诊断说明。
 */
export function readGateway(options = {}) {
  const opts = typeof options === 'string' ? { home: options } : (options || {});
  const env = opts.env ?? process.env;
  const runningConfigVersion = typeof opts.runningConfigVersion === 'string' ? opts.runningConfigVersion : '';
  const rawHostVersion = opts.hostVersion !== undefined
    ? opts.hostVersion
    : (env.ANTIGRAVITY_VERSION ?? env.AGY_HOST_VERSION ?? '');
  const versionInfo = parseHostVersion(rawHostVersion);
  const paths = resolveGatewayPaths(opts);

  // 1. 管理员设置（最高优先级）
  const adminRes = readGatewayConfigFile(paths.adminSettingsPath, 'admin');
  if (adminRes.status === 'corrupt') {
    return buildFinalState({
      sourceStatus: 'unconfirmed',
      providerStatus: 'unconfirmed',
      enabled: false,
      diagnostic: '管理员网关配置文件（admin_settings.json）损坏或格式非法，已保持原生模式且不生成网关绑定。',
      diagnosticCode: 'admin_file_corrupt',
      hostVersion: versionInfo.raw,
      runningConfigVersion,
    });
  }
  const adminFields = adminRes.status === 'ok' ? adminRes.fields : null;

  // 若管理员明确关闭网关，直接返回 disabled
  if (adminFields?.hasEnabled && adminFields.enabled === false) {
    return buildFinalState({
      sourceStatus: 'disabled',
      providerStatus: 'none',
      enabled: false,
      hostVersion: versionInfo.raw,
      fieldSources: {
        enabled: 'admin',
        gatewayUrl: 'default',
        defaultModelId: 'default',
        listSource: 'default',
        pro: 'default',
        flash: 'default',
        flash_lite: 'default',
      },
      runningConfigVersion,
    });
  }

  // 2. 宿主进程环境变量
  const envEnabled = parseEnvEnabled(env);
  if (!envEnabled.valid && !adminFields?.hasEnabled) {
    return buildFinalState({
      sourceStatus: 'unconfirmed',
      providerStatus: 'unconfirmed',
      enabled: false,
      diagnostic: '环境变量 AGY_LLM_GATEWAY_ENABLED 取值非法，已保持原生模式且不生成网关绑定。',
      diagnosticCode: 'invalid_env_enabled',
      hostVersion: versionInfo.raw,
      runningConfigVersion,
    });
  }
  if (!adminFields?.hasEnabled && envEnabled.present && envEnabled.value === false) {
    return buildFinalState({
      sourceStatus: 'disabled',
      providerStatus: 'none',
      enabled: false,
      hostVersion: versionInfo.raw,
      fieldSources: {
        enabled: 'env',
        gatewayUrl: 'default',
        defaultModelId: 'default',
        listSource: 'default',
        pro: 'default',
        flash: 'default',
        flash_lite: 'default',
      },
      runningConfigVersion,
    });
  }

  // 3. 用户文件（严格按宿主版本选择，版本未知时绝不拼接两套文件）
  let userFields = null;
  let userConfigKind = 'none';

  if (versionInfo.mode === 'legacy') {
    const legacyRes = readGatewayConfigFile(paths.legacyPath, 'user');
    if (legacyRes.status === 'corrupt') {
      return buildFinalState({
        sourceStatus: 'unconfirmed',
        providerStatus: 'unconfirmed',
        enabled: false,
        diagnostic: '旧版网关配置文件（~/.antigravity/settings.json）损坏或格式非法，已保持原生模式且不生成网关绑定。',
        diagnosticCode: 'user_file_corrupt',
        hostVersion: versionInfo.raw,
        userConfigKind: 'legacy',
        runningConfigVersion,
      });
    }
    if (legacyRes.status === 'ok') {
      userFields = legacyRes.fields;
      userConfigKind = 'legacy';
    }
  } else if (versionInfo.mode === 'modern') {
    const modernRes = readGatewayConfigFile(paths.modernPath, 'user');
    if (modernRes.status === 'corrupt') {
      return buildFinalState({
        sourceStatus: 'unconfirmed',
        providerStatus: 'unconfirmed',
        enabled: false,
        diagnostic: '新版网关配置文件（~/.gemini/config/config.json）损坏或格式非法，已保持原生模式且不生成网关绑定。',
        diagnosticCode: 'user_file_corrupt',
        hostVersion: versionInfo.raw,
        userConfigKind: 'modern',
        runningConfigVersion,
      });
    }
    if (modernRes.status === 'ok') {
      userFields = modernRes.fields;
      userConfigKind = 'modern';
    }
  } else {
    const sameUserPath = Boolean(paths.legacyPath && paths.modernPath && paths.legacyPath === paths.modernPath);
    const legacyRes = readGatewayConfigFile(paths.legacyPath, 'user');
    const modernRes = sameUserPath ? { exists: false, status: 'missing', fields: null } : readGatewayConfigFile(paths.modernPath, 'user');

    if (legacyRes.exists && modernRes.exists) {
      if (legacyRes.status === 'corrupt' || modernRes.status === 'corrupt') {
        return buildFinalState({
          sourceStatus: 'unconfirmed',
          providerStatus: 'unconfirmed',
          enabled: false,
          diagnostic: '同时存在新旧两套网关配置文件且至少一份损坏，版本未知时拒绝拼接，已保持原生模式。',
          diagnosticCode: 'dual_file_corrupt',
          hostVersion: versionInfo.raw,
          userConfigKind: 'conflict',
          runningConfigVersion,
        });
      }
      const anyEnabled = (adminFields?.enabled === true)
        || (!adminFields?.hasEnabled && envEnabled.present && envEnabled.value === true)
        || legacyRes.fields.enabled === true
        || modernRes.fields.enabled === true;
      if (!anyEnabled) {
        return buildFinalState({
          sourceStatus: 'disabled',
          providerStatus: 'none',
          enabled: false,
          hostVersion: versionInfo.raw,
          userConfigKind: 'both_disabled',
          fieldSources: {
            enabled: (legacyRes.fields.hasEnabled && modernRes.fields.hasEnabled) ? 'user' : 'default',
            gatewayUrl: 'default',
            defaultModelId: 'default',
            listSource: 'default',
            pro: 'default',
            flash: 'default',
            flash_lite: 'default',
          },
          runningConfigVersion,
        });
      }
      const conflicts = findDualFileConflicts(legacyRes.fields, modernRes.fields);
      if (conflicts.length > 0) {
        return buildFinalState({
          sourceStatus: 'unconfirmed',
          providerStatus: 'unconfirmed',
          enabled: false,
          diagnostic: `同时存在 ~/.antigravity/settings.json 与 ~/.gemini/config/config.json 且存在冲突字段（${conflicts.join(', ')}），拒绝跨版本拼接，已保持原生模式。`,
          diagnosticCode: 'dual_file_conflict',
          hostVersion: versionInfo.raw,
          userConfigKind: 'conflict',
          runningConfigVersion,
        });
      }
      userFields = modernRes.fields;
      userConfigKind = 'both_consistent';
    } else if (legacyRes.exists) {
      if (legacyRes.status === 'corrupt') {
        return buildFinalState({
          sourceStatus: 'unconfirmed',
          providerStatus: 'unconfirmed',
          enabled: false,
          diagnostic: '网关配置文件（~/.antigravity/settings.json）损坏或格式非法，已保持原生模式且不生成网关绑定。',
          diagnosticCode: 'user_file_corrupt',
          hostVersion: versionInfo.raw,
          userConfigKind: 'legacy',
          runningConfigVersion,
        });
      }
      userFields = legacyRes.fields;
      userConfigKind = 'legacy';
    } else if (modernRes.exists) {
      if (modernRes.status === 'corrupt') {
        return buildFinalState({
          sourceStatus: 'unconfirmed',
          providerStatus: 'unconfirmed',
          enabled: false,
          diagnostic: '网关配置文件（~/.gemini/config/config.json）损坏或格式非法，已保持原生模式且不生成网关绑定。',
          diagnosticCode: 'user_file_corrupt',
          hostVersion: versionInfo.raw,
          userConfigKind: 'modern',
          runningConfigVersion,
        });
      }
      userFields = modernRes.fields;
      userConfigKind = 'modern';
    }
  }

  // 4. 逐字段按 管理员 > 环境变量 > 用户文件 合并
  const fieldSources = {
    enabled: 'default',
    gatewayUrl: 'default',
    defaultModelId: 'default',
    listSource: 'default',
    pro: 'default',
    flash: 'default',
    flash_lite: 'default',
  };

  let enabled = false;
  if (adminFields?.hasEnabled) {
    enabled = adminFields.enabled === true;
    fieldSources.enabled = 'admin';
  } else if (envEnabled.present) {
    enabled = envEnabled.value === true;
    fieldSources.enabled = 'env';
  } else if (userFields?.hasEnabled) {
    enabled = userFields.enabled === true;
    fieldSources.enabled = 'user';
  }

  if (!enabled) {
    return buildFinalState({
      sourceStatus: 'disabled',
      providerStatus: 'none',
      enabled: false,
      hostVersion: versionInfo.raw,
      userConfigKind,
      fieldSources,
      runningConfigVersion,
    });
  }

  let gatewayUrl = '';
  if (adminFields?.hasGatewayUrl) {
    gatewayUrl = adminFields.gatewayUrl;
    fieldSources.gatewayUrl = 'admin';
  } else if (Object.hasOwn(env, 'AGY_LLM_GATEWAY_URL') && env.AGY_LLM_GATEWAY_URL !== undefined) {
    gatewayUrl = sanitizeGatewayUrl(String(env.AGY_LLM_GATEWAY_URL));
    fieldSources.gatewayUrl = 'env';
  } else if (userFields?.hasGatewayUrl) {
    gatewayUrl = userFields.gatewayUrl;
    fieldSources.gatewayUrl = 'user';
  }

  let defaultModelId = '';
  if (adminFields?.hasDefaultModelId) {
    defaultModelId = adminFields.defaultModelId;
    fieldSources.defaultModelId = 'admin';
  } else if (Object.hasOwn(env, 'AGY_LLM_GATEWAY_DEFAULT_MODEL_ID') && env.AGY_LLM_GATEWAY_DEFAULT_MODEL_ID !== undefined) {
    const rawDef = String(env.AGY_LLM_GATEWAY_DEFAULT_MODEL_ID);
    defaultModelId = isValidGatewayModelId(rawDef) ? rawDef : '';
    fieldSources.defaultModelId = 'env';
  } else if (userFields?.hasDefaultModelId) {
    defaultModelId = userFields.defaultModelId;
    fieldSources.defaultModelId = 'user';
  }

  let listSource = '';
  if (adminFields?.hasListSource) {
    listSource = adminFields.listSource;
    fieldSources.listSource = 'admin';
  } else if (Object.hasOwn(env, 'AGY_LLM_GATEWAY_MODELS_LIST_SOURCE') && env.AGY_LLM_GATEWAY_MODELS_LIST_SOURCE !== undefined) {
    const rawList = String(env.AGY_LLM_GATEWAY_MODELS_LIST_SOURCE);
    listSource = isValidLocalListSource(rawList) ? rawList : '';
    fieldSources.listSource = 'env';
  } else if (userFields?.hasListSource) {
    listSource = userFields.listSource;
    fieldSources.listSource = 'user';
  }

  const tierDetails = {};
  for (const tier of GATEWAY_EXPLICIT_TIERS) {
    const envKey = TIER_ENV_KEY_MAP[tier];
    if (adminFields?.hasTier[tier]) {
      tierDetails[tier] = { ...adminFields.tiers[tier] };
      fieldSources[tier] = 'admin';
    } else if (Object.hasOwn(env, envKey) && env[envKey] !== undefined) {
      tierDetails[tier] = parseRawTierBinding(String(env[envKey]), { fromEnv: true, source: 'env' });
      fieldSources[tier] = 'env';
    } else if (userFields?.hasTier[tier]) {
      tierDetails[tier] = { ...userFields.tiers[tier] };
      fieldSources[tier] = 'user';
    } else {
      tierDetails[tier] = { valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' };
      fieldSources[tier] = 'default';
    }
  }

  return buildFinalState({
    sourceStatus: 'confirmed',
    providerStatus: 'gateway_enabled',
    enabled: true,
    hostVersion: versionInfo.raw,
    userConfigKind,
    gatewayUrl,
    defaultModelId,
    listSource,
    tierDetails,
    fieldSources,
    runningConfigVersion,
  });
}

export function isGatewayConfirmed(state) {
  return Boolean(state && state.sourceStatus === 'confirmed' && state.enabled === true);
}

function boundModelForTier(state, tier) {
  if (!isGatewayConfirmed(state) || !GATEWAY_EXPLICIT_TIER_SET.has(tier)) return '';
  if (state.tierDetails && Object.hasOwn(state.tierDetails, tier)) {
    const detail = state.tierDetails[tier];
    return detail?.valid && isValidGatewayModelId(detail.modelId) ? detail.modelId : '';
  }
  const direct = state.tiers?.[tier];
  return isValidGatewayModelId(direct) ? direct : '';
}

/**
 * 严格反向查找：检查全部有效显式档位；唯一匹配返回 bound，零匹配返回 unbound，多档同值返回 ambiguous（绝不自动选档）
 */
export function resolveGatewayTierForModel(state, fullModelId) {
  const validId = isValidGatewayModelId(fullModelId) ? fullModelId : '';
  if (!isGatewayConfirmed(state) || !validId) {
    return { status: 'unbound', tier: '', tiers: [], modelId: validId };
  }
  const matches = [];
  for (const tier of GATEWAY_EXPLICIT_TIERS) {
    if (boundModelForTier(state, tier) === validId) {
      matches.push(tier);
    }
  }
  if (matches.length === 1) {
    return { status: 'bound', tier: matches[0], tiers: matches, modelId: validId };
  }
  if (matches.length > 1) {
    return { status: 'ambiguous', tier: '', tiers: matches, modelId: validId };
  }
  return { status: 'unbound', tier: '', tiers: [], modelId: validId };
}

/**
 * 显式单档查询：仅核验指定单个档位（用于显式档位放行，不受其他档位绑同模型影响）
 */
export function resolveExplicitTierModel(state, tier) {
  const tierName = typeof tier === 'string' ? tier : '';
  if (!isGatewayConfirmed(state)) {
    return { status: 'unconfirmed', tier: tierName, modelId: '', reason: state?.sourceStatus || 'disabled' };
  }
  if (tierName === 'inherit') {
    return { status: 'inherit', tier: 'inherit', modelId: '', reason: 'inherit' };
  }
  if (!GATEWAY_EXPLICIT_TIER_SET.has(tierName)) {
    return { status: 'invalid_tier', tier: tierName, modelId: '', reason: 'invalid_tier' };
  }
  const boundId = boundModelForTier(state, tierName);
  if (boundId) {
    return { status: 'bound', tier: tierName, modelId: boundId, reason: '' };
  }
  const reason = state.tierDetails?.[tierName]?.reason || 'missing';
  return { status: 'unbound', tier: tierName, modelId: '', reason };
}

function collectAmbiguousBindings(state) {
  if (!isGatewayConfirmed(state)) return [];
  const byModel = new Map();
  for (const tier of GATEWAY_EXPLICIT_TIERS) {
    const modelId = boundModelForTier(state, tier);
    if (!modelId) continue;
    let list = byModel.get(modelId);
    if (!list) {
      list = [];
      byModel.set(modelId, list);
    }
    list.push(tier);
  }
  const out = [];
  for (const [modelId, tiers] of byModel.entries()) {
    if (tiers.length > 1) out.push({ modelId, tiers });
  }
  return out;
}

/**
 * 解析 `magpie models antigravity` 输出：保留大小写，支持无后缀与 7 级强度，拒绝非法/凭据/URL 行
 */
export function parseMagpieModels(output) {
  if (typeof output !== 'string' || !output) return [];
  const models = new Map();
  for (const line of output.split(/\r?\n/)) {
    const row = /^\s*([^\s:]+)\s{2,}(.{1,100}?)(?:\s{2,}(-|[A-Za-z]+(?:\/[A-Za-z]+)*))?\s*$/.exec(line);
    if (!row) continue;
    const id = row[1];
    const label = row[2].trim();
    if (!isValidGatewayModelId(id) || id.includes(':')) continue;
    if (!label || MAGPIE_LABEL_UNSAFE_RE.test(label) || detectCredentialLabel(label)) continue;
    const rawEfforts = row[3] && row[3] !== '-' ? row[3].split('/') : [];
    const efforts = [];
    const seen = new Set();
    for (const item of rawEfforts) {
      const lower = item.toLowerCase();
      if (GATEWAY_EFFORT_SET.has(lower) && !seen.has(lower)) {
        seen.add(lower);
        efforts.push(lower);
      }
    }
    models.set(id, { id, label, efforts });
    if (models.size >= MAX_MAGPIE_MODELS) break;
  }
  return [...models.values()];
}

/**
 * 仅从严格验证的本机回环 listSource 读取桌面端模型 ID 集合（限时、限体、禁止重定向、不转发凭据）
 */
export async function readDesktopIds(url, options = {}) {
  if (!isValidLocalListSource(url)) {
    throw Object.assign(new Error('桌面模型目录地址不在本机回环白名单内'), { code: 'INVALID_LIST_SOURCE' });
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(30000, Math.max(50, Math.floor(options.timeoutMs)))
    : DEFAULT_DESKTOP_TIMEOUT_MS;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.min(MAX_DESKTOP_BODY_BYTES, Math.floor(options.maxBytes))
    : MAX_DESKTOP_BODY_BYTES;
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (response.status >= 300 && response.status < 400) {
    throw Object.assign(new Error('拒绝跟随桌面目录重定向'), { code: 'REDIRECT_REJECTED' });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`桌面目录不可用（HTTP ${response.status}）`), { code: 'DESKTOP_HTTP_ERROR' });
  }

  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    response.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error('桌面目录响应超过大小上限'), { code: 'BODY_TOO_LARGE' });
  }

  let text = '';
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > maxBytes) {
        throw Object.assign(new Error('桌面目录响应超过大小上限'), { code: 'BODY_TOO_LARGE' });
      }
      chunks.push(buf);
    }
    text = Buffer.concat(chunks).toString('utf8');
  } else if (typeof response.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw Object.assign(new Error('桌面目录响应超过大小上限'), { code: 'BODY_TOO_LARGE' });
    }
    text = buf.toString('utf8');
  } else if (typeof response.text === 'function') {
    text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error('桌面目录响应超过大小上限'), { code: 'BODY_TOO_LARGE' });
    }
  } else {
    throw Object.assign(new Error('桌面目录响应体不可读'), { code: 'DESKTOP_UNREADABLE' });
  }

  const parsed = JSON.parse(text);
  if (!parsed || !Array.isArray(parsed.list)) {
    throw Object.assign(new Error('桌面目录格式异常'), { code: 'DESKTOP_INVALID_FORMAT' });
  }
  const ids = new Set();
  for (const item of parsed.list) {
    const candidate = typeof item === 'string' ? item : item?.modelId;
    if (isValidGatewayModelId(candidate)) {
      ids.add(candidate);
    }
  }
  return ids;
}

export function createGatewayCatalogStore() {
  return {
    seq: 0,
    entries: new Map(),
    inFlight: null,
  };
}

const defaultCatalogStore = createGatewayCatalogStore();

export function resetGatewayCatalogCache(store = defaultCatalogStore) {
  store.seq += 1;
  store.entries.clear();
  store.inFlight = null;
}

function defaultMagpieExe(platform, env, home) {
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'magpie', 'magpie.com');
  }
  return 'magpie';
}

async function runMagpieCommand(args, options) {
  const timeout = Number.isFinite(options.cliTimeoutMs) && options.cliTimeoutMs > 0
    ? Math.min(30000, Math.max(50, Math.floor(options.cliTimeoutMs)))
    : DEFAULT_CLI_TIMEOUT_MS;
  const maxBuffer = Number.isFinite(options.maxBuffer) && options.maxBuffer > 0
    ? Math.min(1024 * 1024, Math.floor(options.maxBuffer))
    : DEFAULT_CLI_MAX_BUFFER;

  if (typeof options.execMagpie === 'function') {
    const res = await options.execMagpie([...args], { timeout, maxBuffer });
    return typeof res === 'string' ? res : String(res?.stdout ?? '');
  }

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home || homedir();
  const exe = typeof options.magpieExe === 'string' && options.magpieExe.trim()
    ? options.magpieExe.trim()
    : defaultMagpieExe(platform, env, home);

  const { stdout } = await execFileAsync(exe, args, {
    timeout,
    maxBuffer,
    windowsHide: true,
    cwd: home,
  });
  return String(stdout ?? '');
}

/**
 * 面板/后台异步刷新网关模型目录与桌面端列表（派工 Hook 永不调用）
 * - 支持并发去重与请求序号保护（旧响应绝不覆盖新结果）
 * - 同一 configVersion 下刷新失败保留旧结果并标 stale: true, failed: true
 */
export async function refreshGatewayCatalog(options = {}) {
  const store = options.store || defaultCatalogStore;
  const state = options.state || readGateway(options);
  if (!isGatewayConfirmed(state)) {
    return gatewayCatalog(state, { store });
  }

  const configVersion = state.configVersion;
  if (!options.force && store.inFlight && store.inFlight.configVersion === configVersion && store.inFlight.seq === store.seq) {
    return store.inFlight.promise;
  }

  const seq = ++store.seq;
  const nowFn = typeof options.now === 'function' ? options.now : () => (Number.isFinite(options.now) ? options.now : Date.now());

  const request = { seq, configVersion, promise: null };
  store.inFlight = request;

  request.promise = (async () => {
    try {
      const desktopPromise = state.listSource
        ? readDesktopIds(state.listSource, {
            timeoutMs: options.desktopTimeoutMs,
            maxBytes: options.maxDesktopBytes,
            fetchImpl: options.fetchImpl,
          }).then(
            (set) => ({ status: 'known', ids: [...set] }),
            () => ({ status: 'unknown', ids: null })
          )
        : Promise.resolve({ status: 'unknown', ids: null });

      let magpieOk = false;
      let parsedModels = [];
      let magpieError = '';

      try {
        const [agentOut, modelsOut] = await Promise.all([
          runMagpieCommand(['antigravity'], options),
          runMagpieCommand(['models', 'antigravity'], options),
        ]);
        if (!MAGPIE_CONNECTED_RE.test(agentOut)) {
          magpieError = 'magpie_not_connected';
        } else {
          parsedModels = parseMagpieModels(modelsOut);
          if (parsedModels.length === 0) {
            magpieError = 'magpie_empty_catalog';
          } else {
            magpieOk = true;
          }
        }
      } catch {
        magpieError = 'magpie_cli_failed';
      }

      const desktopRes = await desktopPromise;
      const now = nowFn();

      // 请求序号防乱序：已被更新请求取代的慢响应直接丢弃，不覆盖缓存
      if (seq !== store.seq) {
        return gatewayCatalog(state, { store });
      }

      const prior = store.entries.get(configVersion);
      if (magpieOk) {
        store.entries.set(configVersion, {
          seq,
          configVersion,
          providerStatus: 'magpie_confirmed',
          source: 'magpie',
          models: parsedModels,
          desktopStatus: desktopRes.status,
          desktopIds: desktopRes.ids,
          fetchedAt: now,
          failedAt: 0,
          stale: false,
          failed: false,
          lastError: '',
        });
      } else if (prior && prior.models.length > 0) {
        // 同一 configVersion 下刷新失败：保留旧结果并标记 stale + failed
        store.entries.set(configVersion, {
          ...prior,
          seq,
          failedAt: now,
          stale: true,
          failed: true,
          lastError: magpieError,
        });
      } else {
        // 初次不可用或新 configVersion 失败：不沿用旧版本缓存，不伪造默认绑定
        store.entries.set(configVersion, {
          seq,
          configVersion,
          providerStatus: state.providerStatus,
          source: 'gateway',
          models: [],
          desktopStatus: desktopRes.status,
          desktopIds: desktopRes.ids,
          fetchedAt: 0,
          failedAt: now,
          stale: false,
          failed: true,
          lastError: magpieError,
        });
      }

      return gatewayCatalog(state, { store });
    } finally {
      if (store.inFlight === request) store.inFlight = null;
    }
  })();

  return request.promise;
}

function fallbackModelsFromState(state) {
  if (!isGatewayConfirmed(state)) return [];
  const models = [];
  const byBase = new Map();
  const knownFullIds = new Set([
    state.defaultModelId,
    state.tiers.pro,
    state.tiers.flash,
    state.tiers.flash_lite,
  ].filter(isValidGatewayModelId));

  for (const fullId of knownFullIds) {
    const parsed = splitGatewayModelId(fullId);
    if (!parsed) continue;
    let entry = byBase.get(parsed.baseId);
    if (!entry) {
      entry = { id: parsed.baseId, label: parsed.baseId, efforts: [] };
      byBase.set(parsed.baseId, entry);
      models.push(entry);
    }
    if (parsed.hasEffort && !entry.efforts.includes(parsed.effort)) {
      entry.efforts.push(parsed.effort);
    }
  }
  return models;
}

/**
 * 同步组装网关目录视图（三态分离：models / desktopStatus+desktopIds / bound+tiers+ambiguous）
 * 默认纯同步读缓存，不隐式拉起外部进程；面板如需自动后台刷新可显式传入 autoRefresh: true。
 */
export function gatewayCatalog(state, options = {}) {
  const store = options.store || defaultCatalogStore;
  const confirmed = isGatewayConfirmed(state);
  const configVersion = confirmed ? state.configVersion : '';
  const hit = confirmed ? store.entries.get(configVersion) || null : null;

  if (confirmed && options.autoRefresh === true) {
    const now = typeof options.now === 'function'
      ? options.now()
      : (Number.isFinite(options.now) ? options.now : Date.now());
    const shouldRefresh = !hit || (hit.failedAt ? now - hit.failedAt > 10000 : now - hit.fetchedAt > 60000);
    if (shouldRefresh) {
      void refreshGatewayCatalog({ ...options, state, store });
    }
  }

  const emptyDetails = buildEmptyTierDetails();
  const tiers = confirmed
    ? { pro: state.tiers?.pro || '', flash: state.tiers?.flash || '', flash_lite: state.tiers?.flash_lite || '' }
    : { pro: '', flash: '', flash_lite: '' };
  const tierDetails = confirmed
    ? {
        pro: { ...emptyDetails.pro, ...(state.tierDetails?.pro || {}) },
        flash: { ...emptyDetails.flash, ...(state.tierDetails?.flash || {}) },
        flash_lite: { ...emptyDetails.flash_lite, ...(state.tierDetails?.flash_lite || {}) },
      }
    : emptyDetails;
  const bound = [...new Set(Object.values(tiers).filter(Boolean))];
  const ambiguous = collectAmbiguousBindings(state);

  const models = hit?.models?.length
    ? hit.models.map((m) => ({ id: m.id, label: m.label, efforts: [...m.efforts] }))
    : fallbackModelsFromState(state);

  const desktopStatus = hit?.desktopStatus === 'known' ? 'known' : 'unknown';
  const desktopIds = desktopStatus === 'known' && Array.isArray(hit.desktopIds) ? [...hit.desktopIds] : null;
  const providerStatus = confirmed && hit?.providerStatus === 'magpie_confirmed'
    ? 'magpie_confirmed'
    : (state?.providerStatus || 'none');
  const sourceStatus = state?.sourceStatus || 'disabled';
  const stale = Boolean(hit?.stale);
  const failed = Boolean(hit?.failed);
  const fetchedAt = hit?.fetchedAt || 0;
  const failedAt = hit?.failedAt || 0;
  const source = confirmed ? (hit?.source || 'gateway') : 'none';
  const diagnostic = state?.diagnostic || '';
  const restartRecommended = Boolean(state?.restartRecommended);

  return {
    models,
    effortLabels: { ...GATEWAY_EFFORT_LABELS },
    source,
    sourceStatus,
    providerStatus,
    desktopStatus,
    desktopIds,
    bound,
    tiers,
    tierDetails,
    ambiguous,
    stale,
    failed,
    fetchedAt,
    failedAt,
    configVersion,
    restartRecommended,
    diagnostic,
    gateway: {
      sourceStatus,
      providerStatus,
      configVersion,
      restartRecommended,
      defaultModelId: confirmed ? state.defaultModelId : '',
      listSource: confirmed ? state.listSource : '',
      tiers,
      tierDetails,
      bound,
      ambiguous,
      desktopStatus,
      desktopIds,
      stale,
      failed,
      diagnostic,
    },
  };
}

/**
 * 清洗持久化的网关完整模型选择：
 * - 保留合法完整 ID（保留大小写、无后缀与显式 :none）
 * - 始终保留显式空 workflowModel: ''
 * - 目录或配置缺失时绝不制造默认绑定，不接纳 v1.11.0 档位字符串过渡格式
 */
export function sanitizeGatewayRouting(raw) {
  const roles = {};
  for (const role of GATEWAY_ROLES) {
    const candidate = isPlainObject(raw?.roles) ? raw.roles[role] : '';
    roles[role] = isValidGatewayModelId(candidate) ? candidate : '';
  }
  const researchSubagentModel = isValidGatewayModelId(raw?.researchSubagentModel) ? raw.researchSubagentModel : '';
  const workflowModel = raw?.workflowModel === ''
    ? ''
    : (isValidGatewayModelId(raw?.workflowModel) ? raw.workflowModel : '');
  return { roles, researchSubagentModel, workflowModel };
}

function freezeGatewayStateSnapshot(state) {
  const emptyTier = Object.freeze({ valid: false, modelId: '', reason: 'missing', rawCount: 0, source: 'default' });
  return Object.freeze({
    ...state,
    tiers: Object.freeze({
      pro: state.tiers?.pro || '',
      flash: state.tiers?.flash || '',
      flash_lite: state.tiers?.flash_lite || '',
    }),
    tierDetails: Object.freeze({
      pro: Object.freeze({ ...(state.tierDetails?.pro || emptyTier) }),
      flash: Object.freeze({ ...(state.tierDetails?.flash || emptyTier) }),
      flash_lite: Object.freeze({ ...(state.tierDetails?.flash_lite || emptyTier) }),
    }),
    fieldSources: Object.freeze({ ...(state.fieldSources || {}) }),
  });
}

function freezeGatewaySelectionSnapshot(selection) {
  const cloned = structuredClone(selection);
  return Object.freeze({
    roles: Object.freeze({ ...(cloned?.roles || {}) }),
    researchSubagentModel: cloned?.researchSubagentModel || '',
    workflowModel: cloned?.workflowModel || '',
  });
}

// 仅将本轮可信网关状态与原始选择快照绑定在新建的运行时 roles 对象上，拒绝接纳导入或伪造的持久化绑定
const roleGateways = new WeakMap();
const roleSelections = new WeakMap();

export function gatewayForRoles(roles) {
  if (!roles || typeof roles !== 'object') return undefined;
  return roleGateways.get(roles);
}

export function gatewaySelectionForRoles(roles) {
  if (!roles || typeof roles !== 'object') return null;
  return roleSelections.get(roles) || null;
}

/**
 * 仅在可信网关（sourceStatus === 'confirmed' && enabled === true）时派生运行时路由视图：
 * - 原生配置完整保留于 nativeRouting，绝不写回派生档位
 * - 在新建的 modelRouting.roles 上用 WeakMap 绑定只读可信网关快照与原始选择快照
 * - 显式空 workflowModel: '' 保持 ''；非空且无法唯一映射的完整 ID 映射为 UNBOUND_GATEWAY
 */
export function projectRouting(settings, trustedState) {
  if (!isPlainObject(settings) || !isPlainObject(settings.modules?.quotaGuard)) return settings;
  const state = trustedState === undefined ? readGateway() : trustedState;
  if (!isGatewayConfirmed(state)) return settings;

  const qg = settings.modules.quotaGuard;
  const baseNative = qg.modelRouting?.gateway === true
    ? (isPlainObject(qg.nativeRouting) ? qg.nativeRouting : DEFAULT_ROUTING)
    : (isPlainObject(qg.modelRouting) ? qg.modelRouting : DEFAULT_ROUTING);
  const nativeRouting = structuredClone(baseNative);
  const selection = sanitizeGatewayRouting(qg.gatewayRouting);

  const resolveDerived = (fullId) => {
    if (!fullId) return UNBOUND_GATEWAY;
    const res = resolveGatewayTierForModel(state, fullId);
    return res.status === 'bound' ? res.tier : UNBOUND_GATEWAY;
  };

  const projectedRoles = {};
  for (const role of GATEWAY_ROLES) {
    projectedRoles[role] = resolveDerived(selection.roles[role]);
  }

  const frozenState = freezeGatewayStateSnapshot(state);
  const frozenSelection = freezeGatewaySelectionSnapshot(selection);
  roleGateways.set(projectedRoles, frozenState);
  roleSelections.set(projectedRoles, frozenSelection);

  qg.nativeRouting = nativeRouting;
  qg.gatewayRouting = selection;
  qg.modelRouting = {
    ...nativeRouting,
    gateway: true,
    gatewayConfigVersion: frozenState.configVersion,
    roles: projectedRoles,
    researchSubagentModel: resolveDerived(selection.researchSubagentModel),
    workflowModel: selection.workflowModel === '' ? '' : resolveDerived(selection.workflowModel),
  };
  return settings;
}
