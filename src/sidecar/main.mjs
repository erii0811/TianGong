/**
 * 龙骑士（Dragon Rider）独立 Sidecar 主入口（打包至 dist/sidecar.mjs）
 * - 独立运行时记录：`${PLUGIN_DATA}/runtime/<pid>-<uuid>.json`（id: 'dragon-rider-bridge'）
 * - 启动认证环回控制 HTTP API + 被动式 CDP 桥接 + 设置文件变更广播
 * - 零第三方依赖，完全独立于原版天工 Sidecar
 */

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_VERSION, SIDECAR_ID, getPluginDataDir } from '../core/plugin-meta.mjs';
import { getSettingsPath, loadSettings } from '../core/settings.mjs';
import { activation, clientWorkspaces, workspacePaths } from '../core/activation.mjs';
import {
  createGatewayCatalogStore,
  isGatewayConfirmed,
  readGateway,
  refreshGatewayCatalog,
} from '../core/gateway-models.mjs';
import {
  compareVersions,
  readUpdateState,
  reconcileReleaseNotesState,
  startBackgroundUpdater,
} from '../core/updater.mjs';
import { createCdpBridge } from './cdp-bridge.mjs';
import { createControlServer } from './control-server.mjs';
import { createDragonPanelRpc } from './dragon-panel-rpc.mjs';

const FALLBACK_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined' ? __DRAGON_RIDER_VERSION__ : PLUGIN_VERSION;
const SELF_FILE_PATH = fileURLToPath(import.meta.url);

function normalizeComparePath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const resolved = resolve(p);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

const isDirectEntry = Boolean(
  process.argv[1]
  && normalizeComparePath(SELF_FILE_PATH)
  && normalizeComparePath(SELF_FILE_PATH) === normalizeComparePath(process.argv[1])
);

export function isManagedSidecarEntry(
  entryPath = process.argv[1],
  selfPath = SELF_FILE_PATH,
) {
  const entryNorm = normalizeComparePath(entryPath);
  const selfNorm = normalizeComparePath(selfPath);
  if (!entryNorm || !selfNorm) return false;
  if (entryNorm === selfNorm) return true;
  const selfDir = dirname(resolve(selfPath));
  const candidateRoots = [
    resolve(selfDir, '..'),
    resolve(selfDir, '..', '..'),
  ];
  for (const root of candidateRoots) {
    if (normalizeComparePath(join(root, 'sidecars', 'dragon-bridge', 'main.mjs')) === entryNorm) {
      return true;
    }
  }
  return false;
}

function updateStateFingerprint(state) {
  if (!state || typeof state !== 'object') return '';
  const pending = state.pendingReleaseNotes && typeof state.pendingReleaseNotes === 'object'
    ? {
        fromVersion: state.pendingReleaseNotes.fromVersion || '',
        toVersion: state.pendingReleaseNotes.toVersion || '',
        updatedAt: Number(state.pendingReleaseNotes.updatedAt) || 0,
        source: state.pendingReleaseNotes.source || '',
        releaseUrl: state.pendingReleaseNotes.releaseUrl || '',
        notes: state.pendingReleaseNotes.notes || '',
        sidecarNotice: state.pendingReleaseNotes.sidecarNotice || '',
        needsManualRefresh: Boolean(state.pendingReleaseNotes.needsManualRefresh),
      }
    : null;
  return JSON.stringify({
    status: state.status || 'idle',
    currentVersion: state.currentVersion || '',
    latestVersion: state.latestVersion || '',
    releaseUrl: state.releaseUrl || '',
    notes: state.notes || '',
    publishedAt: state.publishedAt || '',
    canInstall: Boolean(state.canInstall),
    lastCheckedAt: Number(state.lastCheckedAt) || 0,
    lastUpdatedAt: Number(state.lastUpdatedAt) || 0,
    restarted: Boolean(state.restarted),
    needsManualRefresh: Boolean(state.needsManualRefresh),
    sidecarNotice: state.sidecarNotice || '',
    lastSeenReleaseNotesVersion: state.lastSeenReleaseNotesVersion || '',
    pendingReleaseNotes: pending,
    incompatibleVersion: state.incompatibleVersion || '',
    error: state.error || '',
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function cleanupStaleDragonRuntimeFiles(runtimeDir) {
  try {
    if (!existsSync(runtimeDir)) return;
    for (const name of readdirSync(runtimeDir)) {
      if (!name.endsWith('.json')) continue;
      const fullPath = join(runtimeDir, name);
      try {
        const st = lstatSync(fullPath, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isFile()) continue;
        const rec = JSON.parse(readFileSync(fullPath, 'utf8'));
        if (rec?.id !== SIDECAR_ID) continue;
        if (!isPidAlive(Number(rec.pid))) {
          unlinkSync(fullPath);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

export async function startSidecar(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir);
  const pluginRoot = options.pluginRoot
    || process.env.PLUGIN_ROOT
    || process.env.AGY_PLUGIN_ROOT
    || resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const version = options.version || FALLBACK_VERSION;
  const runtimeDir = join(dataDir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  cleanupStaleDragonRuntimeFiles(runtimeDir);

  let bridge = null;
  let controlServer = null;
  let settingsWatcher = null;
  let settingsDebounceTimer = null;
  let updateStateDebounceTimer = null;
  let backgroundUpdater = null;
  let onSignalHandler = null;
  let runtimeFilePath = '';
  let shuttingDown = false;
  let shutdownPromise = null;
  let selfRestartRequested = false;
  let selfRestartPromise = null;
  let activationTimer = null;
  let gatewayPrewarmTimer = null;
  let attached = false;
  let draining = false;
  let lastUpdateStateFingerprint = '';
  const catalogStore = options.catalogStore || createGatewayCatalogStore();
  let runningConfigVersion = typeof options.runningConfigVersion === 'string'
    ? options.runningConfigVersion
    : '';
  let lastPrewarmedConfigVersion = '';
  let gatewayPrewarmInFlight = null;

  const exitOnSelfRestart = options.exitOnSelfRestart ?? isManagedSidecarEntry();

  try {
    const initialUpdateState = reconcileReleaseNotesState({
      dataDir,
      pluginRoot,
      currentVersion: version,
    });
    lastUpdateStateFingerprint = updateStateFingerprint(initialUpdateState);
  } catch { /* Fail-Open */ }

  function handleUpdateStateWritten(updateState) {
    if (shuttingDown || !updateState || typeof updateState !== 'object') return;
    const fp = updateStateFingerprint(updateState);
    if (!fp || fp === lastUpdateStateFingerprint) return;
    lastUpdateStateFingerprint = fp;
    // 即将自重启或跨进程已升级至更高版本的 completed 终态不提前广播，避免旧 UI 抢弹更新说明
    if (
      updateState.status === 'completed'
      && !updateState.needsManualRefresh
      && Boolean(updateState.pendingReleaseNotes)
      && (
        !updateState.restarted
        || selfRestartRequested
        || Boolean(selfRestartPromise)
        || (compareVersions(updateState.pendingReleaseNotes.toVersion, version) ?? 0) > 0
      )
    ) {
      return;
    }
    bridge?.broadcast('update_state_changed', { updateState });
  }

  function triggerSelfRestart(info = {}) {
    if (selfRestartPromise) return selfRestartPromise;
    selfRestartPromise = (async () => {
      await shutdown();
      if (typeof options.onSelfRestart === 'function') {
        try {
          await options.onSelfRestart(info);
        } catch { /* Fail-Open */ }
      }
      if (exitOnSelfRestart) {
        const exitTimer = setTimeout(() => {
          process.exit(0);
        }, 25);
        exitTimer.unref?.();
      }
      return { restarted: true };
    })();
    return selfRestartPromise;
  }

  const requestSelfRestart = async (...args) => {
    selfRestartRequested = true;
    try {
      const res = await (options.onRequestSelfRestart || triggerSelfRestart)(...args);
      if (!selfRestartPromise && res?.restarted === false) {
        selfRestartRequested = false;
      }
      return res;
    } catch (err) {
      if (!selfRestartPromise) {
        selfRestartRequested = false;
      }
      throw err;
    }
  };

  function resolveGatewayOptions() {
    const base = typeof options.gatewayOptions === 'function'
      ? (options.gatewayOptions() || {})
      : (options.gatewayOptions && typeof options.gatewayOptions === 'object' && !Array.isArray(options.gatewayOptions)
          ? options.gatewayOptions
          : {});
    return runningConfigVersion && !base.runningConfigVersion
      ? { ...base, runningConfigVersion }
      : { ...base };
  }

  function syncRunningConfigVersion() {
    if (runningConfigVersion) return runningConfigVersion;
    try {
      const gw = readGateway(resolveGatewayOptions());
      if (gw?.configVersion) {
        runningConfigVersion = gw.configVersion;
      }
    } catch { /* Fail-Open */ }
    return runningConfigVersion;
  }

  function scheduleGatewayPrewarm() {
    if (shuttingDown || options.enableGatewayPrewarm === false || gatewayPrewarmTimer) return;
    gatewayPrewarmTimer = setTimeout(() => {
      gatewayPrewarmTimer = null;
      if (shuttingDown || !currentMode().active) return;
      syncRunningConfigVersion();
      let gwState;
      try {
        gwState = readGateway(resolveGatewayOptions());
      } catch {
        return;
      }
      if (!isGatewayConfirmed(gwState)) return;
      if (lastPrewarmedConfigVersion === gwState.configVersion) return;
      lastPrewarmedConfigVersion = gwState.configVersion;
      const refreshOpts = {
        ...resolveGatewayOptions(),
        state: gwState,
        store: catalogStore,
      };
      const job = Promise.resolve()
        .then(() => refreshGatewayCatalog(refreshOpts))
        .catch(() => {})
        .finally(() => {
          if (gatewayPrewarmInFlight === job) gatewayPrewarmInFlight = null;
        });
      gatewayPrewarmInFlight = job;
    }, 0);
    gatewayPrewarmTimer.unref?.();
  }

  function currentMode() {
    try {
      const roots = [...(options.workspaceRoots || options.knownWorkspaces || []), ...clientWorkspaces(dataDir)];
      return activation({ settings: loadSettings({ dataDir, project: false }), configDir: options.configDir,
        roots: workspacePaths({ workspaceRoot: process.env.ANTIGRAVITY_WORKSPACE_ROOT, workspacePaths: roots }) });
    } catch { return { active: false, reason: 'unknown' }; }
  }

  async function reconcile() {
    if (shuttingDown || !bridge || draining) return;
    const { active } = currentMode();
    if (active === attached) return;
    if (active) {
      syncRunningConfigVersion();
      scheduleGatewayPrewarm();
      bridge.start();
      attached = true;
    } else {
      attached = false;
      draining = true;
      try { await bridge.stop(); } finally { draining = false; }
    }
  }

  const panelRpc = createDragonPanelRpc({
    dataDir,
    getMode: currentMode,
    pluginRoot,
    version,
    knownWorkspaces: options.knownWorkspaces || options.workspaceRoots || [],
    gatewayOptions: resolveGatewayOptions,
    catalogStore,
    ...(typeof options.getCatalog === 'function' ? { getCatalog: options.getCatalog } : {}),
    getBridgeStatus: () => (bridge ? bridge.getStatus() : { connected: false, attachedTargets: 0, cdpPort: null }),
    onSettingsChanged: (saved) => {
      bridge?.broadcast('settings_updated', { settings: saved });
    },
    onUpdateStateWritten: handleUpdateStateWritten,
    onRequestSelfRestart: requestSelfRestart,
    fetchImpl: options.updaterFetchImpl || options.fetchImpl,
    isBusyFn: options.updaterIsBusyFn,
    updaterDeps: options.updaterDeps,
    runDoctorAsync: options.runDoctorAsync,
    scanLimits: options.scanLimits,
  });

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      clearInterval(activationTimer);
      if (gatewayPrewarmTimer) {
        clearTimeout(gatewayPrewarmTimer);
        gatewayPrewarmTimer = null;
      }
      if (backgroundUpdater) {
        try {
          backgroundUpdater.stop();
        } catch { /* ignore */ }
        backgroundUpdater = null;
      }
      if (settingsDebounceTimer) {
        clearTimeout(settingsDebounceTimer);
        settingsDebounceTimer = null;
      }
      if (updateStateDebounceTimer) {
        clearTimeout(updateStateDebounceTimer);
        updateStateDebounceTimer = null;
      }
      if (onSignalHandler) {
        process.removeListener('SIGINT', onSignalHandler);
        process.removeListener('SIGTERM', onSignalHandler);
        onSignalHandler = null;
      }
      try {
        settingsWatcher?.close();
      } catch { /* ignore */ }
      settingsWatcher = null;
      try {
        await bridge?.stop();
      } catch { /* ignore */ }
      try {
        await controlServer?.stop();
      } catch { /* ignore */ }
      if (runtimeFilePath) {
        try {
          unlinkSync(runtimeFilePath);
        } catch { /* ignore */ }
        runtimeFilePath = '';
      }
    })();
    return shutdownPromise;
  }

  function guardedRpc(method, params) {
    const mode = currentMode();
    const revoke = method === 'panel.trustWorkspace' && params?.revoke === true;
    if (!revoke && (!mode.active || (params?.workspace && !activation({
      roots: [params.workspace], configDir: options.configDir,
    }).active))) {
      throw Object.assign(new Error('龙骑士待命'), { code: 'PASSIVE', status: 409 });
    }
    if (!revoke) syncRunningConfigVersion();
    return panelRpc.dispatch(method, params);
  }

  controlServer = createControlServer({
    token: options.token,
    version,
    onRpc: guardedRpc,
    getBridgeStatus: () => (bridge ? bridge.getStatus() : { connected: false, attachedTargets: 0, cdpPort: null }),
    onStopRequest: () => shutdown(),
  });

  const listenInfo = await controlServer.start(options.port || 0);

  runtimeFilePath = join(runtimeDir, `${process.pid}-${randomUUID().slice(0, 8)}.json`);
  const runtimeRecord = {
    id: SIDECAR_ID,
    version,
    pid: process.pid,
    host: listenInfo.host,
    port: listenInfo.port,
    token: listenInfo.token,
    startedAt: Date.now(),
  };
  writeFileSync(runtimeFilePath, `${JSON.stringify(runtimeRecord, null, 2)}\n`, { mode: 0o600 });

  if (currentMode().active) {
    syncRunningConfigVersion();
    scheduleGatewayPrewarm();
  }

  if (options.enableCdp !== false) {
    bridge = (options.bridgeFactory || createCdpBridge)({
      pluginRoot,
      version,
      onRpc: guardedRpc,
      pollIntervalMs: options.cdpPollMs,
      portFileOverride: options.portFileOverride,
      fetchImpl: options.fetchImpl,
      WebSocketCtor: options.WebSocketCtor,
    });
    const tick = () => reconcile().catch(() => {});
    tick();
    activationTimer = setInterval(tick, Math.max(100, options.activationPollMs || 1500));
    activationTimer.unref();
  }

  if (options.enableAutoUpdate ?? (options.enableCdp !== false)) {
    backgroundUpdater = startBackgroundUpdater({
      dataDir,
      pluginRoot,
      currentVersion: version,
      shouldPollFn: () => !shuttingDown && currentMode().active,
      isBusyFn: options.updaterIsBusyFn,
      fetchImpl: options.updaterFetchImpl || options.fetchImpl,
      onRequestSelfRestart: requestSelfRestart,
      onStateWritten: handleUpdateStateWritten,
      ...(options.updaterStartupDelayMs !== undefined ? { startupDelayMs: options.updaterStartupDelayMs } : {}),
      ...(options.updaterPollIntervalMs !== undefined ? { pollIntervalMs: options.updaterPollIntervalMs } : {}),
    });
  }

  if (options.watchSettings !== false) {
    try {
      getSettingsPath(dataDir);
      settingsWatcher = watch(dataDir, { persistent: false }, (_eventType, filename) => {
        const name = filename ? String(filename) : '';
        if (!name) return;
        if (name === 'settings.json') {
          if (settingsDebounceTimer) clearTimeout(settingsDebounceTimer);
          settingsDebounceTimer = setTimeout(() => {
            settingsDebounceTimer = null;
            if (shuttingDown || !currentMode().active) return;
            const latest = loadSettings({ dataDir, gatewayOptions: resolveGatewayOptions() });
            bridge?.broadcast('settings_updated', { settings: latest });
          }, 120);
          settingsDebounceTimer.unref?.();
          return;
        }
        if (name === 'update-state.json') {
          if (updateStateDebounceTimer) clearTimeout(updateStateDebounceTimer);
          updateStateDebounceTimer = setTimeout(() => {
            updateStateDebounceTimer = null;
            if (shuttingDown) return;
            const diskState = readUpdateState({ dataDir });
            const latest = (diskState.status === 'completed' && diskState.currentVersion)
              ? diskState
              : readUpdateState({ dataDir, currentVersion: version });
            handleUpdateStateWritten(latest);
          }, 120);
          updateStateDebounceTimer.unref?.();
        }
      });
      settingsWatcher?.on?.('error', () => {});
    } catch { /* Fail-Open */ }
  }

  if (options.registerSignals !== false) {
    onSignalHandler = () => {
      shutdown().finally(() => process.exit(0));
    };
    process.once('SIGINT', onSignalHandler);
    process.once('SIGTERM', onSignalHandler);
  }

  return {
    id: SIDECAR_ID,
    version,
    dataDir,
    runtimeFilePath,
    host: listenInfo.host,
    port: listenInfo.port,
    token: listenInfo.token,
    rpc: { ...panelRpc, dispatch: guardedRpc },
    currentMode,
    reconcile,
    getRunningConfigVersion: () => runningConfigVersion,
    bridge,
    updater: backgroundUpdater,
    shutdown,
  };
}

if (isDirectEntry) {
  startSidecar().catch((err) => {
    try {
      process.stderr.write(`[dragon-rider] sidecar error: ${err?.message || err}\n`);
    } catch { /* ignore */ }
    process.exit(1);
  });
}
