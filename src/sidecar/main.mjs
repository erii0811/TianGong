/**
 * 龙骑士（Dragon Rider）独立 Sidecar 主入口（打包至 dist/sidecar.mjs）
 * - 独立运行时记录：`${PLUGIN_DATA}/runtime/<pid>-<uuid>.json`（id: 'dragon-rider-bridge'）
 * - 启动认证环回控制 HTTP API + 被动式 CDP 桥接 + 设置文件变更广播
 * - 零第三方依赖，完全独立于原版天工 Sidecar
 */

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_VERSION, SIDECAR_ID, getPluginDataDir } from '../core/plugin-meta.mjs';
import { getSettingsPath, loadSettings } from '../core/settings.mjs';
import { activation, clientWorkspaces, workspacePaths } from '../core/activation.mjs';
import { createCdpBridge } from './cdp-bridge.mjs';
import { createControlServer } from './control-server.mjs';
import { createDragonPanelRpc } from './dragon-panel-rpc.mjs';

const FALLBACK_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined' ? __DRAGON_RIDER_VERSION__ : PLUGIN_VERSION;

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
  let onSignalHandler = null;
  let runtimeFilePath = '';
  let shuttingDown = false;
  let activationTimer = null;
  let attached = false;
  let draining = false;

  function currentMode() {
    try {
      const roots = [...(options.workspaceRoots || options.knownWorkspaces || []), ...clientWorkspaces(dataDir)];
      return activation({ settings: loadSettings({ dataDir }), configDir: options.configDir,
        roots: workspacePaths({ workspaceRoot: process.env.ANTIGRAVITY_WORKSPACE_ROOT, workspacePaths: roots }) });
    } catch { return { active: false, reason: 'unknown' }; }
  }

  async function reconcile() {
    if (shuttingDown || !bridge || draining) return;
    const { active } = currentMode();
    if (active === attached) return;
    if (active) {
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
    getBridgeStatus: () => (bridge ? bridge.getStatus() : { connected: false, attachedTargets: 0, cdpPort: null }),
    onSettingsChanged: (saved) => {
      bridge?.broadcast('settings_updated', { settings: saved });
    },
    runDoctorAsync: options.runDoctorAsync,
    scanLimits: options.scanLimits,
  });

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(activationTimer);
    if (settingsDebounceTimer) {
      clearTimeout(settingsDebounceTimer);
      settingsDebounceTimer = null;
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
  }

  function guardedRpc(method, params) {
    const mode = currentMode();
    const revoke = method === 'panel.trustWorkspace' && params?.revoke === true;
    if (!revoke && (!mode.active || (params?.workspace && !activation({
      roots: [params.workspace], configDir: options.configDir,
    }).active))) {
      throw Object.assign(new Error('龙骑士待命'), { code: 'PASSIVE', status: 409 });
    }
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

  if (options.watchSettings !== false) {
    try {
      getSettingsPath(dataDir);
      settingsWatcher = watch(dataDir, { persistent: false }, (_eventType, filename) => {
        if (!filename || String(filename) !== 'settings.json') return;
        if (settingsDebounceTimer) clearTimeout(settingsDebounceTimer);
        settingsDebounceTimer = setTimeout(() => {
          settingsDebounceTimer = null;
          if (shuttingDown) return;
          const latest = loadSettings({ dataDir });
          bridge?.broadcast('settings_updated', { settings: latest });
        }, 120);
      });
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
    bridge,
    shutdown,
  };
}

const isDirectEntry = Boolean(
  process.argv[1]
  && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  startSidecar().catch((err) => {
    try {
      process.stderr.write(`[dragon-rider] sidecar error: ${err?.message || err}\n`);
    } catch { /* ignore */ }
    process.exit(1);
  });
}
