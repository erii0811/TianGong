/**
 * 龙骑士（Dragon Rider）控制台统一 RPC 路由器
 * - 复用 cat-ride-dragon-rpc.mjs 的安全 Doctor / Runs 能力
 * - 完整实现状态查询、设置保存/重置/导入、策略查询、工作区信任管理（支持 wsHash 精准撤销）与 G4 脱敏诊断导出
 * - 零第三方依赖，严禁透出原始凭据、events.jsonl 原文、Run ID/工作区明文路径或拦截目标字段
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { readEventWindow, swarmFields } from '../core/events.mjs';
import {
  DEFAULT_GATEWAY_ROUTING,
  GATEWAY_EFFORT_LABELS,
  GATEWAY_EXPLICIT_TIERS,
  GATEWAY_ROLES,
  UNBOUND_GATEWAY,
  createGatewayCatalogStore,
  gatewayCatalog,
  gatewayForRoles,
  isGatewayConfirmed,
  isValidGatewayModelId,
  readGateway,
  refreshGatewayCatalog,
  resolveGatewayTierForModel,
} from '../core/gateway-models.mjs';
import { cachedCatalog, refreshCatalog } from '../core/host-catalog.mjs';
import { FALLBACK_CATALOG, isValidModel, DEFAULT_ROUTING } from '../core/swarm-routing.mjs';
import { PLUGIN_META, PLUGIN_VERSION, getPluginDataDir, requirePlainPath, safeSignalIdentifier } from '../core/plugin-meta.mjs';
import { isBlockedUpstreamRepo } from '../core/release-package.mjs';
import { resolveEffectivePolicy } from '../core/project-policy.mjs';
import { cloneDefaults, importSettings, loadSettings, loadStoredSettings, saveSettings } from '../core/settings.mjs';
import {
  acknowledgeReleaseNotes,
  parseRepositorySlug,
  readRecentReleaseNotes,
  readUpdateState,
  runUpdateCheck,
  runUpdateInstall,
} from '../core/updater.mjs';
import { workspaceHash } from '../core/workspace-key.mjs';
import { setWorkspaceTrust } from '../../packages/cat-ride-dragon/src/index.mjs';
import { readTrustStore, setTrustEntry } from '../../packages/cat-ride-dragon/src/store.mjs';
import {
  createCatRideDragonRpc,
  redactDragonText,
  summarizeCatRideDragonForDiagnostics
} from './cat-ride-dragon-rpc.mjs';
import { detectCoexistingCdpManagers } from './paths.mjs';

const WS_HASH_RE = /^[a-f0-9]{16}$/;
const HEX_16_RE = /^[a-f0-9]{16}$/;
const GATEWAY_ROUTING_KEYS = new Set(['roles', 'researchSubagentModel', 'workflowModel']);
const GATEWAY_EXPLICIT_TIER_SET = new Set(GATEWAY_EXPLICIT_TIERS);
const GATEWAY_SOURCE_STATUSES = new Set(['disabled', 'confirmed', 'unconfirmed']);
const GATEWAY_PROVIDER_STATUSES = new Set(['none', 'gateway_enabled', 'magpie_confirmed', 'unconfirmed']);
const GATEWAY_DIAGNOSTIC_CODES = new Set([
  'admin_file_corrupt',
  'invalid_env_enabled',
  'user_file_corrupt',
  'dual_file_corrupt',
  'dual_file_conflict',
]);
const GATEWAY_TIER_REASONS = new Set(['', 'missing', 'not_array', 'empty', 'multiple_elements', 'invalid_element']);
const GATEWAY_FIELD_SOURCES = new Set(['default', 'user', 'env', 'admin']);
const NATIVE_EFFORT_LABELS = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function createInvalidParamsError(message) {
  const err = new Error(message);
  err.code = 'INVALID_PARAMS';
  err.status = 400;
  return err;
}

function createGatewayConflictError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = 409;
  Object.assign(err, extra);
  return err;
}

function computePausedRoles(gwState, settings) {
  if (!isGatewayConfirmed(gwState)) return [];
  const gwRouting = isPlainObject(settings?.modules?.quotaGuard?.gatewayRouting)
    ? settings.modules.quotaGuard.gatewayRouting
    : DEFAULT_GATEWAY_ROUTING;
  const paused = [];

  function inspectSlot(slotName, rawId, allowEmpty) {
    const modelId = typeof rawId === 'string' && isValidGatewayModelId(rawId) ? rawId : '';
    if (!modelId) {
      if (allowEmpty) return;
      paused.push({
        role: slotName,
        modelId: '',
        status: 'unselected',
        reason: 'unselected',
        tiers: [],
      });
      return;
    }
    const lookup = resolveGatewayTierForModel(gwState, modelId);
    if (lookup.status === 'bound') return;
    paused.push({
      role: slotName,
      modelId,
      status: lookup.status,
      reason: lookup.status,
      tiers: [...lookup.tiers],
    });
  }

  for (const role of GATEWAY_ROLES) {
    inspectSlot(role, gwRouting.roles?.[role], false);
  }
  inspectSlot('researchSubagentModel', gwRouting.researchSubagentModel, false);
  inspectSlot('workflowModel', gwRouting.workflowModel, true);
  return paused;
}

function cloneTierDetailSafe(detail) {
  const valid = Boolean(detail?.valid) && isValidGatewayModelId(detail?.modelId);
  return {
    valid,
    modelId: valid ? detail.modelId : '',
    reason: valid ? '' : (GATEWAY_TIER_REASONS.has(detail?.reason) ? detail.reason : 'missing'),
    rawCount: Number.isSafeInteger(detail?.rawCount) && detail.rawCount >= 0 ? detail.rawCount : 0,
    source: GATEWAY_FIELD_SOURCES.has(detail?.source) ? detail.source : 'default',
  };
}

function buildGatewayPayload(gwState, settings, store) {
  const confirmed = isGatewayConfirmed(gwState);
  const cat = gatewayCatalog(gwState, { store });
  const sourceStatus = GATEWAY_SOURCE_STATUSES.has(gwState?.sourceStatus) ? gwState.sourceStatus : 'disabled';
  const providerStatus = GATEWAY_PROVIDER_STATUSES.has(cat.providerStatus) ? cat.providerStatus : 'none';
  const diagnosticCode = GATEWAY_DIAGNOSTIC_CODES.has(gwState?.diagnosticCode) ? gwState.diagnosticCode : '';
  const configVersion = HEX_16_RE.test(gwState?.configVersion || '') ? gwState.configVersion : '';
  const tierDetails = {
    pro: cloneTierDetailSafe(cat.tierDetails?.pro),
    flash: cloneTierDetailSafe(cat.tierDetails?.flash),
    flash_lite: cloneTierDetailSafe(cat.tierDetails?.flash_lite),
  };
  const tiers = {
    pro: tierDetails.pro.valid ? tierDetails.pro.modelId : '',
    flash: tierDetails.flash.valid ? tierDetails.flash.modelId : '',
    flash_lite: tierDetails.flash_lite.valid ? tierDetails.flash_lite.modelId : '',
  };

  return {
    mode: confirmed ? 'gateway' : 'native',
    active: confirmed,
    sourceStatus,
    providerStatus,
    diagnostic: gwState?.diagnostic ? redactDragonText(gwState.diagnostic) : '',
    diagnosticCode,
    configVersion,
    restartRecommended: Boolean(gwState?.restartRecommended),
    tiers,
    tierDetails,
    bound: [...cat.bound],
    ambiguous: cat.ambiguous.map((item) => ({
      modelId: item.modelId,
      tiers: [...item.tiers],
    })),
    desktopStatus: cat.desktopStatus === 'known' ? 'known' : 'unknown',
    desktopIds: cat.desktopStatus === 'known' && Array.isArray(cat.desktopIds) ? [...cat.desktopIds] : null,
    models: cat.models.map((m) => ({ id: m.id, label: m.label, efforts: [...m.efforts] })),
    effortLabels: { ...GATEWAY_EFFORT_LABELS },
    stale: Boolean(cat.stale),
    failed: Boolean(cat.failed),
    fetchedAt: Number(cat.fetchedAt) || 0,
    defaultModelId: confirmed && isValidGatewayModelId(gwState?.defaultModelId) ? gwState.defaultModelId : '',
    pausedRoles: computePausedRoles(gwState, settings),
  };
}

function summarizeGatewayForDiagnostics(gateway) {
  const summarizeTier = (detail) => ({
    bound: Boolean(detail?.valid && detail?.modelId),
    modelId: detail?.valid && isValidGatewayModelId(detail?.modelId) ? detail.modelId : '',
    reason: GATEWAY_TIER_REASONS.has(detail?.reason) ? detail.reason : 'missing',
    source: GATEWAY_FIELD_SOURCES.has(detail?.source) ? detail.source : 'default',
  });
  return {
    mode: gateway.mode === 'gateway' ? 'gateway' : 'native',
    active: Boolean(gateway.active),
    sourceStatus: GATEWAY_SOURCE_STATUSES.has(gateway.sourceStatus) ? gateway.sourceStatus : 'disabled',
    providerStatus: GATEWAY_PROVIDER_STATUSES.has(gateway.providerStatus) ? gateway.providerStatus : 'none',
    configVersion: HEX_16_RE.test(gateway.configVersion || '') ? gateway.configVersion : '',
    diagnosticCode: GATEWAY_DIAGNOSTIC_CODES.has(gateway.diagnosticCode) ? gateway.diagnosticCode : '',
    restartRecommended: Boolean(gateway.restartRecommended),
    desktopStatus: gateway.desktopStatus === 'known' ? 'known' : 'unknown',
    stale: Boolean(gateway.stale),
    failed: Boolean(gateway.failed),
    catalogModelCount: Array.isArray(gateway.models) ? gateway.models.length : 0,
    boundCount: Array.isArray(gateway.bound) ? gateway.bound.length : 0,
    ambiguousCount: Array.isArray(gateway.ambiguous) ? gateway.ambiguous.length : 0,
    tiers: {
      pro: summarizeTier(gateway.tierDetails?.pro),
      flash: summarizeTier(gateway.tierDetails?.flash),
      flash_lite: summarizeTier(gateway.tierDetails?.flash_lite),
    },
    pausedRoles: Array.isArray(gateway.pausedRoles)
      ? gateway.pausedRoles.map((item) => ({
          role: safeSignalIdentifier(item?.role || '', 32),
          reason: safeSignalIdentifier(item?.reason || '', 24),
          tiers: Array.isArray(item?.tiers)
            ? item.tiers.filter((t) => GATEWAY_EXPLICIT_TIER_SET.has(t))
            : [],
        }))
      : [],
  };
}

function parseTrustedAtMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function listTrustedWorkspacesSafe(dataDir) {
  try {
    const store = readTrustStore(dataDir);
    const entries = Object.entries(store?.workspaces || {});
    return entries
      .map(([wsHash, rec]) => {
        const displayPath = redactDragonText(rec?.workspacePath || rec?.workspaceName || '');
        return {
          wsHash,
          workspace: displayPath,
          workspaceName: redactDragonText(rec?.workspaceName || ''),
          trustedAt: typeof rec?.trustedAt === 'string' ? rec.trustedAt : (parseTrustedAtMs(rec?.trustedAt) ? new Date(parseTrustedAtMs(rec.trustedAt)).toISOString() : ''),
          _sortMs: parseTrustedAtMs(rec?.trustedAt),
          note: redactDragonText(rec?.note || ''),
        };
      })
      .sort((a, b) => b._sortMs - a._sortMs)
      .map(({ _sortMs, ...pub }) => pub);
  } catch {
    return [];
  }
}

export function createDragonPanelRpc({
  dataDir,
  pluginRoot = '',
  version = PLUGIN_VERSION,
  onSettingsChanged = null,
  getBridgeStatus = null,
  runDoctorAsync = null,
  scanLimits = null,
  knownWorkspaces = [],
  getCatalog = refreshCatalog,
  getMode,
  gatewayOptions = null,
  catalogStore = null,
  runningConfigVersion = '',
  updaterDeps = null,
  fetchImpl = null,
  isBusyFn = null,
  onRequestSelfRestart = null,
  onUpdateStateWritten = null,
} = {}) {
  const resolvedDataDir = getPluginDataDir(dataDir);
  const resolvedCatalogStore = catalogStore || createGatewayCatalogStore();

  function resolveGatewayOpts() {
    const base = typeof gatewayOptions === 'function'
      ? (gatewayOptions() || {})
      : (isPlainObject(gatewayOptions) ? gatewayOptions : {});
    if (runningConfigVersion && !base.runningConfigVersion) {
      return { ...base, runningConfigVersion };
    }
    return { ...base };
  }

  function readCurrentGateway() {
    return readGateway(resolveGatewayOpts());
  }

  const getSettings = (gwState) => loadSettings({
    dataDir: resolvedDataDir,
    gateway: gwState !== undefined ? gwState : readCurrentGateway(),
  });
  const updater = {
    readUpdateState: updaterDeps?.readUpdateState || readUpdateState,
    runUpdateCheck: updaterDeps?.runUpdateCheck || runUpdateCheck,
    runUpdateInstall: updaterDeps?.runUpdateInstall || runUpdateInstall,
    readRecentReleaseNotes: updaterDeps?.readRecentReleaseNotes || readRecentReleaseNotes,
    acknowledgeReleaseNotes: updaterDeps?.acknowledgeReleaseNotes || acknowledgeReleaseNotes,
    parseRepositorySlug: updaterDeps?.parseRepositorySlug || parseRepositorySlug,
  };
  const effectiveFetchImpl = fetchImpl || updaterDeps?.fetchImpl || undefined;
  const effectiveIsBusyFn = isBusyFn || updaterDeps?.isBusyFn || undefined;
  const effectiveOnRequestSelfRestart = onRequestSelfRestart || updaterDeps?.onRequestSelfRestart || undefined;
  const effectiveOnUpdateStateWritten = onUpdateStateWritten || updaterDeps?.onUpdateStateWritten || updaterDeps?.onStateWritten || null;
  let choices = [];
  function checkAutoUpdate(patch) {
    if (!Object.hasOwn(patch, 'autoUpdate') || patch.autoUpdate === undefined) return;
    const au = patch.autoUpdate;
    if (!isPlainObject(au)) {
      throw createInvalidParamsError('自动更新配置必须是对象。');
    }
    if (Object.hasOwn(au, 'repository') && au.repository !== undefined) {
      if (typeof au.repository !== 'string' || !au.repository.trim()) {
        throw createInvalidParamsError('发行仓库标识不能为空。');
      }
      if (isBlockedUpstreamRepo(au.repository)) {
        throw createInvalidParamsError('禁止将上游原版天工仓库配置为龙骑士更新源。');
      }
      const parsed = updater.parseRepositorySlug(au.repository);
      if (!parsed) {
        throw createInvalidParamsError('发行仓库标识格式无效，请使用合法的 owner/repo 格式。');
      }
      if (isBlockedUpstreamRepo(parsed.slug)) {
        throw createInvalidParamsError('禁止将上游原版天工仓库配置为龙骑士更新源。');
      }
    }
  }
  function assertNoDuplicateRoutingObjects(patch) {
    if (Object.hasOwn(patch, 'modelRouting') && Object.hasOwn(patch.modules?.quotaGuard || {}, 'modelRouting')) {
      throw createInvalidParamsError('请只提供一份模型配表。');
    }
    if (Object.hasOwn(patch, 'gatewayRouting') && Object.hasOwn(patch.modules?.quotaGuard || {}, 'gatewayRouting')) {
      throw createInvalidParamsError('请只提供一份网关模型配表。');
    }
  }

  function validateGatewayRoutingPatch(gwRouting) {
    if (!isPlainObject(gwRouting)) {
      throw createInvalidParamsError('网关模型配表格式无效。');
    }
    for (const key of Object.keys(gwRouting)) {
      if (!GATEWAY_ROUTING_KEYS.has(key)) {
        throw createInvalidParamsError(`网关模型配表包含不支持的字段：${key}。`);
      }
    }
    if (Object.hasOwn(gwRouting, 'roles') && gwRouting.roles !== undefined) {
      if (!isPlainObject(gwRouting.roles)) {
        throw createInvalidParamsError('网关角色配表必须是对象。');
      }
      for (const [role, value] of Object.entries(gwRouting.roles)) {
        if (!Object.hasOwn(DEFAULT_GATEWAY_ROUTING.roles, role)) {
          throw createInvalidParamsError('未知的网关角色。');
        }
        if (value === undefined) continue;
        if (typeof value !== 'string' || (value !== '' && !isValidGatewayModelId(value))) {
          throw createInvalidParamsError('网关模型标识格式无效，请使用合法的完整模型 ID（不得填写显示名、档位名或凭据）。');
        }
      }
    }
    if (Object.hasOwn(gwRouting, 'researchSubagentModel') && gwRouting.researchSubagentModel !== undefined) {
      const value = gwRouting.researchSubagentModel;
      if (typeof value !== 'string' || (value !== '' && !isValidGatewayModelId(value))) {
        throw createInvalidParamsError('子代理网关模型标识格式无效，请使用合法的完整模型 ID。');
      }
    }
    if (Object.hasOwn(gwRouting, 'workflowModel') && gwRouting.workflowModel !== undefined) {
      const value = gwRouting.workflowModel;
      if (typeof value !== 'string' || (value !== '' && !isValidGatewayModelId(value))) {
        throw createInvalidParamsError('工作流网关模型标识格式无效，请留空或使用合法的完整模型 ID。');
      }
    }
  }

  function validateProjectedModelRouting(mr, gwRouting) {
    if (!isPlainObject(mr)) {
      throw createInvalidParamsError('模型配表格式无效。');
    }
    const isProjectedValue = (v) => (
      typeof v === 'string'
      && (v === '' || v === UNBOUND_GATEWAY || GATEWAY_EXPLICIT_TIER_SET.has(v) || isValidGatewayModelId(v))
    );
    if (Object.hasOwn(mr, 'roles') && mr.roles !== undefined) {
      if (!isPlainObject(mr.roles)) {
        throw createInvalidParamsError('模型配表格式无效。');
      }
      for (const [role, value] of Object.entries(mr.roles)) {
        if (!Object.hasOwn(DEFAULT_GATEWAY_ROUTING.roles, role)) {
          throw createInvalidParamsError('未知的原生角色。');
        }
        if (value === undefined) continue;
        if (!isProjectedValue(value)) {
          throw createInvalidParamsError('网关投影模型配表包含非法模型值。');
        }
        if (
          isPlainObject(gwRouting)
          && isValidGatewayModelId(value)
          && (!isPlainObject(gwRouting.roles) || !Object.hasOwn(gwRouting.roles, role) || gwRouting.roles[role] !== value)
        ) {
          throw createInvalidParamsError('请勿提交冲突的双份网关路由配置。');
        }
      }
    }
    for (const field of ['researchSubagentModel', 'workflowModel']) {
      if (!Object.hasOwn(mr, field) || mr[field] === undefined) continue;
      const value = mr[field];
      if (!isProjectedValue(value)) {
        throw createInvalidParamsError('网关投影模型配表包含非法模型值。');
      }
      if (
        isPlainObject(gwRouting)
        && isValidGatewayModelId(value)
        && (!Object.hasOwn(gwRouting, field) || gwRouting[field] !== value)
      ) {
        throw createInvalidParamsError('请勿提交冲突的双份网关路由配置。');
      }
    }
  }

  function checkNativeRouting(routing) {
    const current = loadStoredSettings({ dataDir: resolvedDataDir }).modules.quotaGuard.modelRouting;
    if (!isPlainObject(routing) || ('roles' in routing && routing.roles !== undefined && !isPlainObject(routing.roles))) {
      throw createInvalidParamsError('模型配表格式无效。');
    }
    const catalog = getCatalog === refreshCatalog ? cachedCatalog(resolvedDataDir) : choices;
    function check(value, previous) {
      if (value !== previous && !isValidModel(value, catalog)) {
        throw createInvalidParamsError('模型与思考强度不在宿主可用目录中，请刷新后重选。');
      }
    }
    for (const [key, value] of Object.entries(routing.roles || {})) {
      if (!Object.hasOwn(DEFAULT_ROUTING.roles, key)) throw createInvalidParamsError('未知的原生角色。');
      if (value !== undefined) check(value, current.roles[key]);
    }
    if (Object.hasOwn(routing, 'researchSubagentModel') && routing.researchSubagentModel !== undefined) {
      check(routing.researchSubagentModel, current.researchSubagentModel);
    }
    if (Object.hasOwn(routing, 'workflowModel') && routing.workflowModel !== undefined && routing.workflowModel !== '') {
      check(routing.workflowModel, current.workflowModel);
    }
  }

  function checkRoutingForSave(patch, gwState) {
    assertNoDuplicateRoutingObjects(patch);
    const gwRouting = Object.hasOwn(patch, 'gatewayRouting')
      ? patch.gatewayRouting
      : patch.modules?.quotaGuard?.gatewayRouting;
    const mr = Object.hasOwn(patch, 'modelRouting')
      ? patch.modelRouting
      : patch.modules?.quotaGuard?.modelRouting;

    if (gwRouting !== undefined) {
      validateGatewayRoutingPatch(gwRouting);
    }

    if (isGatewayConfirmed(gwState)) {
      if (mr !== undefined) {
        if (!isPlainObject(mr)) {
          throw createInvalidParamsError('模型配表格式无效。');
        }
        if (mr.gateway === true) {
          validateProjectedModelRouting(mr, gwRouting);
        } else {
          checkNativeRouting(mr);
        }
      }
      return;
    }

    if (mr !== undefined) {
      if (!isPlainObject(mr)) {
        throw createInvalidParamsError('模型配表格式无效。');
      }
      if (mr.gateway === true) {
        throw createInvalidParamsError('当前处于原生模式，禁止保存网关投影模型配表。');
      }
      checkNativeRouting(mr);
    }
  }

  function extractSaveParams(params) {
    if (!isPlainObject(params)) {
      throw createInvalidParamsError('settings 参数必须是对象。');
    }
    let rawPatch;
    let wrapped = false;
    if (Object.hasOwn(params, 'patch')) {
      if (!isPlainObject(params.patch)) throw createInvalidParamsError('patch 参数必须是非数组对象。');
      rawPatch = params.patch;
      wrapped = true;
    } else if (Object.hasOwn(params, 'settings')) {
      if (!isPlainObject(params.settings)) throw createInvalidParamsError('settings 参数必须是非数组对象。');
      rawPatch = params.settings;
      wrapped = true;
    } else {
      rawPatch = params;
    }

    const pickMeta = (key) => {
      const fromOuter = Object.hasOwn(params, key) ? params[key] : undefined;
      const fromInner = wrapped && Object.hasOwn(rawPatch, key) ? rawPatch[key] : undefined;
      if (
        fromOuter !== undefined && fromOuter !== null && fromOuter !== ''
        && fromInner !== undefined && fromInner !== null && fromInner !== ''
        && String(fromOuter) !== String(fromInner)
      ) {
        throw createInvalidParamsError(`参数 ${key} 存在冲突值。`);
      }
      return (fromOuter !== undefined && fromOuter !== null && fromOuter !== '') ? fromOuter : fromInner;
    };

    const expectedMode = pickMeta('expectedMode');
    const expectedConfigVersion = pickMeta('expectedConfigVersion');
    const cleanPatch = { ...rawPatch };
    delete cleanPatch.expectedMode;
    delete cleanPatch.expectedConfigVersion;
    return { cleanPatch, expectedMode, expectedConfigVersion };
  }

  function assertExpectedGatewayState(gwState, { expectedMode, expectedConfigVersion }) {
    const actualMode = isGatewayConfirmed(gwState) ? 'gateway' : 'native';
    const actualConfigVersion = gwState?.configVersion || '';

    if (expectedMode !== undefined && expectedMode !== null && expectedMode !== '') {
      if ((expectedMode !== 'native' && expectedMode !== 'gateway') || expectedMode !== actualMode) {
        throw createGatewayConflictError(
          'GATEWAY_MODE_MISMATCH',
          actualMode === 'gateway'
            ? '当前已处于网关模式，与提交时的原生模式不一致，请刷新后再保存。'
            : '当前并非已确认的网关模式，与提交时的模式不一致，请刷新后再保存。',
          {
            expectedMode: String(expectedMode),
            actualMode,
            sourceStatus: gwState?.sourceStatus || 'disabled',
          }
        );
      }
    }

    if (expectedConfigVersion !== undefined && expectedConfigVersion !== null && expectedConfigVersion !== '') {
      if (String(expectedConfigVersion) !== actualConfigVersion) {
        throw createGatewayConflictError(
          'GATEWAY_CONFIG_STALE',
          '宿主网关配置版本已变更，请刷新后再保存。',
          {
            expectedConfigVersion: String(expectedConfigVersion),
            actualConfigVersion,
            sourceStatus: gwState?.sourceStatus || 'disabled',
          }
        );
      }
    }
  }

  // 进程内维护当前会话已显式传入的未脱敏工作区根目录，供 Doctor 工作区下拉定向核验（不落盘明文）
  const sessionKnownWorkspaces = new Map();
  if (Array.isArray(knownWorkspaces)) {
    for (const raw of knownWorkspaces) {
      const ws = typeof raw === 'string' ? raw.trim() : (typeof raw?.workspaceRoot === 'string' ? raw.workspaceRoot.trim() : '');
      if (!ws || !isAbsolute(ws)) continue;
      try {
        const hash = workspaceHash(ws, { requireExists: false });
        if (hash) sessionKnownWorkspaces.set(hash, { workspaceHash: hash, workspaceRoot: ws });
      } catch { /* ignore */ }
    }
  }

  const dragonCoreRpc = createCatRideDragonRpc({
    dataDir: resolvedDataDir,
    pluginRoot,
    getSettings,
    runDoctorAsync: runDoctorAsync || undefined,
    createInvalidParamsError,
    collectKnownWorkspaces: () => [...sessionKnownWorkspaces.values()],
    ...(scanLimits ? { scanLimits } : {}),
  });

  function listDoctorWorkspaces() {
    return [...sessionKnownWorkspaces.values()].map((item) => ({
      wsHash: item.workspaceHash,
      workspace: redactDragonText(item.workspaceRoot),
    }));
  }

  function notifySettingsChanged(saved) {
    if (typeof onSettingsChanged === 'function') {
      try {
        onSettingsChanged(saved);
      } catch { /* Fail-Open */ }
    }
  }

  function notifyUpdateStateChanged(state) {
    if (typeof effectiveOnUpdateStateWritten === 'function' && state) {
      try {
        effectiveOnUpdateStateWritten(state);
      } catch { /* Fail-Open */ }
    }
  }

  function readPreservedUpdateState() {
    const diskState = updater.readUpdateState({ dataDir: resolvedDataDir });
    if (diskState?.status === 'completed' && diskState.currentVersion) {
      return diskState;
    }
    return updater.readUpdateState({ dataDir: resolvedDataDir, currentVersion: version });
  }

  async function dispatch(method, params = {}) {
    if (dragonCoreRpc.handles(method)) {
      return dragonCoreRpc.dispatch(method, params);
    }

    if (method === 'panel.getState') {
      const gwState = readCurrentGateway();
      const settings = getSettings(gwState);
      const gateway = buildGatewayPayload(gwState, settings, resolvedCatalogStore);
      if (!gateway.active) {
        const nativeChoices = await getCatalog(resolvedDataDir);
        choices = Array.isArray(nativeChoices) ? nativeChoices : [];
      }
      const trusted = listTrustedWorkspacesSafe(resolvedDataDir);
      const runsSummary = await dragonCoreRpc.diagnostics();
      const bridge = typeof getBridgeStatus === 'function' ? getBridgeStatus() : {};
      const coexistence = { ...detectCoexistingCdpManagers(), mode: getMode?.() };
      const updateState = readPreservedUpdateState();
      return {
        ok: true,
        plugin: {
          ...PLUGIN_META,
          version,
        },
        settings,
        gateway,
        updateState,
        modelCatalog: gateway.active ? gateway.models : choices,
        trustedWorkspaces: trusted,
        doctorWorkspaces: listDoctorWorkspaces(),
        runsSummary,
        bridge: {
          connected: Boolean(bridge.connected),
          attachedTargets: Number(bridge.attachedTargets) || 0,
          cdpPort: bridge.cdpPort || null,
        },
        coexistence,
      };
    }

    if (method === 'panel.refreshModelCatalog') {
      if (!isPlainObject(params)) {
        throw createInvalidParamsError('refreshModelCatalog 参数必须是对象。');
      }
      const force = Boolean(params.force);
      const initialGw = readCurrentGateway();
      if (isGatewayConfirmed(initialGw)) {
        await refreshGatewayCatalog({
          ...resolveGatewayOpts(),
          state: initialGw,
          store: resolvedCatalogStore,
          force,
        });
      } else {
        try {
          const refreshed = await getCatalog(resolvedDataDir);
          choices = Array.isArray(refreshed) ? refreshed : [];
        } catch {
          choices = getCatalog === refreshCatalog ? cachedCatalog(resolvedDataDir) : choices;
        }
      }

      const latestGw = readCurrentGateway();
      if (
        isGatewayConfirmed(latestGw)
        && (!isGatewayConfirmed(initialGw) || latestGw.configVersion !== initialGw.configVersion)
      ) {
        await refreshGatewayCatalog({
          ...resolveGatewayOpts(),
          state: latestGw,
          store: resolvedCatalogStore,
          force,
        });
      } else if (isGatewayConfirmed(initialGw) && !isGatewayConfirmed(latestGw)) {
        try {
          const refreshed = await getCatalog(resolvedDataDir);
          choices = Array.isArray(refreshed) ? refreshed : [];
        } catch {
          choices = getCatalog === refreshCatalog ? cachedCatalog(resolvedDataDir) : choices;
        }
      }

      const settings = getSettings(latestGw);
      const gateway = buildGatewayPayload(latestGw, settings, resolvedCatalogStore);
      if (gateway.active) {
        const cat = gatewayCatalog(latestGw, { store: resolvedCatalogStore });
        const catalog = {
          mode: 'gateway',
          source: cat.source,
          models: gateway.models,
          effortLabels: gateway.effortLabels,
          desktopStatus: gateway.desktopStatus,
          desktopIds: gateway.desktopIds,
          bound: gateway.bound,
          tiers: gateway.tiers,
          tierDetails: gateway.tierDetails,
          ambiguous: gateway.ambiguous,
          stale: gateway.stale,
          failed: gateway.failed,
          fetchedAt: gateway.fetchedAt,
          configVersion: gateway.configVersion,
        };
        return {
          ok: true,
          mode: 'gateway',
          configVersion: gateway.configVersion,
          gateway,
          catalog,
          modelCatalog: gateway.models,
          settings,
          fetchedAt: gateway.fetchedAt,
        };
      }

      const fetchedAt = choices.length > 0 ? Date.now() : 0;
      const catalogModels = choices.length > 0
        ? choices.map((m) => ({ id: m.id, label: m.label, efforts: [...(m.efforts || [])] }))
        : FALLBACK_CATALOG.map((m) => ({ id: m.id, label: m.label, efforts: [...m.efforts] }));
      const catalog = {
        mode: 'native',
        source: choices.length > 0 ? 'host' : 'builtin',
        models: catalogModels,
        effortLabels: { ...NATIVE_EFFORT_LABELS },
        fetchedAt,
      };
      return {
        ok: true,
        mode: 'native',
        configVersion: gateway.configVersion,
        gateway,
        catalog,
        modelCatalog: choices,
        settings,
        fetchedAt,
      };
    }

    if (method === 'panel.saveSettings') {
      const { cleanPatch, expectedMode, expectedConfigVersion } = extractSaveParams(params);
      const gwState = readCurrentGateway();
      assertExpectedGatewayState(gwState, { expectedMode, expectedConfigVersion });
      checkAutoUpdate(cleanPatch);
      checkRoutingForSave(cleanPatch, gwState);
      const saved = saveSettings(cleanPatch, {
        dataDir: resolvedDataDir,
        gatewayOptions: resolveGatewayOpts(),
        expectedMode,
        expectedConfigVersion,
      });
      const finalGw = gatewayForRoles(saved?.modules?.quotaGuard?.modelRouting?.roles) || readCurrentGateway();
      const gateway = buildGatewayPayload(finalGw, saved, resolvedCatalogStore);
      notifySettingsChanged(saved);
      return {
        ok: true,
        mode: gateway.mode,
        configVersion: gateway.configVersion,
        settings: saved,
        gateway,
      };
    }

    if (method === 'panel.resetSettings') {
      const saved = saveSettings(cloneDefaults(), {
        dataDir: resolvedDataDir,
        replace: true,
        gatewayOptions: resolveGatewayOpts(),
      });
      const finalGw = gatewayForRoles(saved?.modules?.quotaGuard?.modelRouting?.roles) || readCurrentGateway();
      const gateway = buildGatewayPayload(finalGw, saved, resolvedCatalogStore);
      notifySettingsChanged(saved);
      return {
        ok: true,
        mode: gateway.mode,
        configVersion: gateway.configVersion,
        settings: saved,
        gateway,
      };
    }

    if (method === 'panel.importSettings') {
      if (!isPlainObject(params) || params.confirmOverwrite !== true || !isPlainObject(params.settings)) {
        throw createInvalidParamsError('导入配置需要 confirmOverwrite=true 及合法的非数组 settings 对象。');
      }
      checkAutoUpdate(params.settings);
      assertNoDuplicateRoutingObjects(params.settings);
      const rawMr = Object.hasOwn(params.settings, 'modelRouting')
        ? params.settings.modelRouting
        : params.settings.modules?.quotaGuard?.modelRouting;
      if (rawMr !== undefined && !isPlainObject(rawMr)) {
        throw createInvalidParamsError('模型配表格式无效。');
      }
      const rawGw = Object.hasOwn(params.settings, 'gatewayRouting')
        ? params.settings.gatewayRouting
        : params.settings.modules?.quotaGuard?.gatewayRouting;
      if (rawGw !== undefined && !isPlainObject(rawGw)) {
        throw createInvalidParamsError('网关模型配表格式无效。');
      }
      const saved = importSettings(params.settings, {
        dataDir: resolvedDataDir,
        gatewayOptions: resolveGatewayOpts(),
      });
      const finalGw = gatewayForRoles(saved?.modules?.quotaGuard?.modelRouting?.roles) || readCurrentGateway();
      const gateway = buildGatewayPayload(finalGw, saved, resolvedCatalogStore);
      notifySettingsChanged(saved);
      return {
        ok: true,
        mode: gateway.mode,
        configVersion: gateway.configVersion,
        settings: saved,
        gateway,
      };
    }

    if (method === 'panel.checkUpdate') {
      if (!isPlainObject(params)) {
        throw createInvalidParamsError('checkUpdate 参数必须是对象。');
      }
      const updateState = await updater.runUpdateCheck({
        dataDir: resolvedDataDir,
        pluginRoot,
        settings: getSettings(),
        currentVersion: version,
        force: Boolean(params.force),
        ...(effectiveFetchImpl ? { fetchImpl: effectiveFetchImpl } : {}),
        onStateWritten: notifyUpdateStateChanged,
      });
      return { ok: true, updateState };
    }

    if (method === 'panel.applyUpdate') {
      if (!isPlainObject(params)) {
        throw createInvalidParamsError('applyUpdate 参数必须是对象。');
      }
      const res = await updater.runUpdateInstall({
        dataDir: resolvedDataDir,
        pluginRoot,
        settings: getSettings(),
        currentVersion: version,
        triggerSource: 'manual',
        force: Boolean(params.force),
        ...(effectiveFetchImpl ? { fetchImpl: effectiveFetchImpl } : {}),
        ...(effectiveIsBusyFn ? { isBusyFn: effectiveIsBusyFn } : {}),
        ...(effectiveOnRequestSelfRestart ? { onRequestSelfRestart: effectiveOnRequestSelfRestart } : {}),
        deferRestartMs: typeof updaterDeps?.deferRestartMs === 'number' ? updaterDeps.deferRestartMs : 350,
        onStateWritten: (st) => {
          if (st?.status === 'completed' && !st.needsManualRefresh) return;
          notifyUpdateStateChanged(st);
        },
      });
      return {
        ok: Boolean(res?.ok),
        applied: Boolean(res?.applied),
        willSelfRestart: Boolean(res?.willSelfRestart),
        updateState: res?.updateState,
        ...(res?.error ? { error: res.error } : {}),
      };
    }

    if (method === 'panel.getReleaseNotes') {
      if (!isPlainObject(params)) {
        throw createInvalidParamsError('getReleaseNotes 参数必须是对象。');
      }
      const notes = updater.readRecentReleaseNotes({
        dataDir: resolvedDataDir,
        pluginRoot,
        currentVersion: version,
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
      return {
        ok: true,
        currentVersion: notes.currentVersion,
        pendingReleaseNotes: notes.pendingReleaseNotes,
        entries: notes.entries,
        highlightVersions: notes.highlightVersions,
        releaseUrl: notes.releaseUrl,
      };
    }

    if (method === 'panel.ackUpdateNotes') {
      if (!isPlainObject(params) || (params.version !== undefined && typeof params.version !== 'string')) {
        throw createInvalidParamsError('ackUpdateNotes 参数无效，version 须为字符串。');
      }
      const prev = readPreservedUpdateState();
      const updateState = updater.acknowledgeReleaseNotes({
        dataDir: resolvedDataDir,
        version: typeof params.version === 'string' ? params.version : '',
        currentVersion: (prev?.status === 'completed' && prev.currentVersion) ? prev.currentVersion : version,
        onStateWritten: notifyUpdateStateChanged,
      });
      return { ok: true, updateState };
    }

    if (method === 'policy.getEffective') {
      const workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
      const base = getSettings();
      const resolved = resolveEffectivePolicy(base, workspaceRoot);
      const tightened = new Set(resolved.tightenedKeys || []);
      const repoSource = resolved.policySources.length > 1 ? 'repo' : 'global';
      const crd = resolved.settings?.modules?.catRideDragon || {};
      const entries = Object.entries(crd).map(([key, value]) => {
        const fullKey = `catRideDragon.${key}`;
        return {
          key: fullKey,
          value,
          source: tightened.has(fullKey) ? repoSource : 'global',
        };
      });
      return {
        ok: true,
        settings: resolved.settings,
        policySources: resolved.policySources,
        tightenedKeys: resolved.tightenedKeys,
        ignoredKeys: resolved.ignoredKeys,
        entries,
      };
    }

    if (method === 'panel.trustWorkspace') {
      const revoke = Boolean(params?.revoke);
      const rawHash = typeof params?.wsHash === 'string' ? params.wsHash.trim().toLowerCase() : '';
      const workspace = typeof params?.workspace === 'string' ? params.workspace.trim() : '';
      const note = typeof params?.note === 'string' ? params.note.trim().slice(0, 160) : '';

      // 支持按 wsHash 直接撤销信任（避免对已脱敏的 <USER_HOME> 路径重复哈希导致撤销失败）
      if (revoke && rawHash) {
        if (!WS_HASH_RE.test(rawHash)) {
          throw createInvalidParamsError('无效的工作区哈希格式。');
        }
        const existing = readTrustStore(resolvedDataDir)?.workspaces?.[rawHash];
        if (!existing) {
          return {
            ok: false,
            trusted: false,
            wsHash: rawHash,
            reason: 'workspace_not_found',
            message: '未找到对应工作区的信任记录。',
            trustedWorkspaces: listTrustedWorkspacesSafe(resolvedDataDir),
            doctorWorkspaces: listDoctorWorkspaces(),
          };
        }
        setTrustEntry(resolvedDataDir, { wsHash: rawHash, trusted: false });
        sessionKnownWorkspaces.delete(rawHash);
        return {
          ok: true,
          trusted: false,
          wsHash: rawHash,
          reason: '',
          message: '已撤销该工作区信任授权。',
          trustedWorkspaces: listTrustedWorkspacesSafe(resolvedDataDir),
          doctorWorkspaces: listDoctorWorkspaces(),
        };
      }

      if (!workspace || /[\x00-\x1f\x7f]/.test(workspace)) {
        throw createInvalidParamsError('请提供合法的工作区绝对路径。');
      }
      if (!isAbsolute(workspace)) {
        throw createInvalidParamsError('工作区路径必须是绝对路径。');
      }
      const res = setWorkspaceTrust(
        {
          dataDir: resolvedDataDir,
          workspace,
          revoke,
          note,
        },
        {
          workspaceKey: (ws) => workspaceHash(ws, { requireExists: false }),
          redact: (t) => redactDragonText(t),
        }
      );
      if (res?.ok && res?.wsHash) {
        if (res.trusted) {
          sessionKnownWorkspaces.set(res.wsHash, { workspaceHash: res.wsHash, workspaceRoot: workspace });
        } else {
          sessionKnownWorkspaces.delete(res.wsHash);
        }
      }
      const trusted = listTrustedWorkspacesSafe(resolvedDataDir);
      return {
        ok: Boolean(res?.ok),
        trusted: Boolean(res?.trusted),
        wsHash: res?.wsHash || '',
        reason: res?.reason || '',
        message: redactDragonText(res?.message || ''),
        trustedWorkspaces: trusted,
        doctorWorkspaces: listDoctorWorkspaces(),
      };
    }

    if (method === 'panel.exportDiagnostics') {
      const gwState = readCurrentGateway();
      const settings = getSettings(gwState);
      const gateway = buildGatewayPayload(gwState, settings, resolvedCatalogStore);
      const gatewaySummary = summarizeGatewayForDiagnostics(gateway);
      const runsSummary = await dragonCoreRpc.diagnostics();
      const crdSummary = summarizeCatRideDragonForDiagnostics(settings);
      const updateState = readPreservedUpdateState();
      const autoUpdateSummary = {
        currentVersion: safeSignalIdentifier(updateState?.currentVersion || version, 64),
        latestVersion: safeSignalIdentifier(updateState?.latestVersion || '', 64),
        status: safeSignalIdentifier(updateState?.status || 'idle', 32) || 'idle',
        lastCheckedAt: Number(updateState?.lastCheckedAt) || 0,
        lastUpdatedAt: Number(updateState?.lastUpdatedAt) || 0,
        canInstall: Boolean(updateState?.canInstall),
        autoCheckOnStart: settings?.autoUpdate?.autoCheckOnStart !== false,
        autoInstallOnIdle: Boolean(settings?.autoUpdate?.autoInstallOnIdle),
        checkIntervalHours: Number(settings?.autoUpdate?.checkIntervalHours) || 6,
      };
      const recentEvents = (readEventWindow({ dataDir: resolvedDataDir })?.events || [])
        .slice(-20)
        .map((ev) => ({
          ts: Number(ev.ts) || 0,
          event: safeSignalIdentifier(ev.event || '', 48),
          rule: safeSignalIdentifier(ev.rule || '', 64),
          action: safeSignalIdentifier(ev.action || '', 32),
          ...swarmFields(ev),
        }));
      const trusted = listTrustedWorkspacesSafe(resolvedDataDir);
      const exportedAt = new Date().toISOString();

      const diagnostics = {
        schemaVersion: 1,
        exportedAt,
        plugin: {
          id: PLUGIN_META.id,
          displayName: PLUGIN_META.displayName,
          version,
        },
        sidecar: {
          id: PLUGIN_META.sidecarId,
          version,
          dataDir: '<LOCAL_PATH>',
        },
        gateway: gatewaySummary,
        settingsSummary: {
          enabled: Boolean(settings.enabled),
          modules: {
            catRideDragon: crdSummary,
          },
        },
        autoUpdate: autoUpdateSummary,
        modules: {
          catRideDragon: {
            runs: runsSummary,
          },
        },
        trustedWorkspaceCount: trusted.length,
        recentEvents,
      };

      const diagDir = join(resolvedDataDir, 'diagnostics');
      mkdirSync(diagDir, { recursive: true });
      requirePlainPath(diagDir, { directory: true });
      const filePath = join(diagDir, `dragon-rider-diag-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
      writeFileSync(filePath, `${JSON.stringify(diagnostics, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

      return {
        ok: true,
        exportedAt,
        filePath,
        diagnostics,
        plugin: diagnostics.plugin,
        gateway: gatewaySummary,
        settingsSummary: crdSummary,
        runsSummary,
        trustedWorkspaceCount: trusted.length,
        recentEvents,
      };
    }

    const err = new Error(`Unknown RPC method: ${method}`);
    err.code = 'UNKNOWN_METHOD';
    err.status = 404;
    throw err;
  }

  return {
    dispatch,
    diagnostics: () => dragonCoreRpc.diagnostics(),
  };
}
