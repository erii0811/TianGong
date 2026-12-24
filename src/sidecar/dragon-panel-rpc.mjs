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
import { cachedCatalog, refreshCatalog } from '../core/host-catalog.mjs';
import { isValidModel, DEFAULT_ROUTING } from '../core/swarm-routing.mjs';
import { PLUGIN_META, PLUGIN_VERSION, getPluginDataDir, requirePlainPath, safeSignalIdentifier } from '../core/plugin-meta.mjs';
import { isBlockedUpstreamRepo } from '../core/release-package.mjs';
import { resolveEffectivePolicy } from '../core/project-policy.mjs';
import { cloneDefaults, loadSettings, saveSettings } from '../core/settings.mjs';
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

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function createInvalidParamsError(message) {
  const err = new Error(message);
  err.code = 'INVALID_PARAMS';
  err.status = 400;
  return err;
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
  updaterDeps = null,
  fetchImpl = null,
  isBusyFn = null,
  onRequestSelfRestart = null,
  onUpdateStateWritten = null,
} = {}) {
  const resolvedDataDir = getPluginDataDir(dataDir);
  const getSettings = () => loadSettings({ dataDir: resolvedDataDir });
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
  function checkRouting(patch) {
    const current = getSettings().modules.quotaGuard.modelRouting;
    if (Object.hasOwn(patch, 'modelRouting') && Object.hasOwn(patch.modules?.quotaGuard || {}, 'modelRouting')) {
      throw createInvalidParamsError('请只提供一份模型配表。');
    }
    const routing = patch.modelRouting ?? patch.modules?.quotaGuard?.modelRouting;
    if (routing === undefined) return;
    if (!isPlainObject(routing) || ('roles' in routing && !isPlainObject(routing.roles))) {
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
      check(value, current.roles[key]);
    }
    if ('researchSubagentModel' in routing) check(routing.researchSubagentModel, current.researchSubagentModel);
    if (routing.workflowModel) check(routing.workflowModel, current.workflowModel);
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
      const settings = getSettings();
      choices = await getCatalog(resolvedDataDir);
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
        updateState,
        modelCatalog: choices,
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

    if (method === 'panel.saveSettings') {
      if (!isPlainObject(params)) {
        throw createInvalidParamsError('settings 参数必须是对象。');
      }
      let patch;
      if (Object.hasOwn(params, 'patch')) {
        if (!isPlainObject(params.patch)) throw createInvalidParamsError('patch 参数必须是非数组对象。');
        patch = params.patch;
      } else if (Object.hasOwn(params, 'settings')) {
        if (!isPlainObject(params.settings)) throw createInvalidParamsError('settings 参数必须是非数组对象。');
        patch = params.settings;
      } else {
        patch = params;
      }
      checkAutoUpdate(patch);
      checkRouting(patch);
      const saved = saveSettings(patch, { dataDir: resolvedDataDir });
      notifySettingsChanged(saved);
      return { ok: true, settings: saved };
    }

    if (method === 'panel.resetSettings') {
      const saved = saveSettings(cloneDefaults(), { dataDir: resolvedDataDir, replace: true });
      notifySettingsChanged(saved);
      return { ok: true, settings: saved };
    }

    if (method === 'panel.importSettings') {
      if (!isPlainObject(params) || params.confirmOverwrite !== true || !isPlainObject(params.settings)) {
        throw createInvalidParamsError('导入配置需要 confirmOverwrite=true 及合法的非数组 settings 对象。');
      }
      checkAutoUpdate(params.settings);
      checkRouting(params.settings);
      const saved = saveSettings(params.settings, { dataDir: resolvedDataDir, replace: true });
      notifySettingsChanged(saved);
      return { ok: true, settings: saved };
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
      const settings = getSettings();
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
