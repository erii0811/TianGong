/**
 * 天工 DSH P4 开发服务器生命周期监管器（Supervisor）
 * - 零第三方依赖，零 Antigravity 耦合
 * - 支持 list / configure / start（含 dependsOn 拓扑启动与环检测）/ stop（进程树清理）/ logs（脱敏检索）/ dispose（幂等零残留）
 * - start 传入的临时 env 仅在进程内存传递给子进程，绝不落盘、绝不在对外 DTO 暴露明文值
 */

import { execFileSync, spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DEV_SERVER_ERROR_CODES,
  assertSafeWorkspaceCwd,
  createDevServerError,
  deleteServerConfig,
  loadWorkspaceServersInternal,
  resolveDevServerConfigPaths,
  upsertServerConfig,
} from './config.mjs';
import { detectWorkspaceServers } from './detector.mjs';
import { createLogBuffer, extractLocalUrl } from './log-buffer.mjs';
import {
  assertLoopbackReadyUrl,
  isPortOpen,
  probeHttpReady,
  waitForServerReady,
} from './ports.mjs';
import { BIDI_CONTROL_RE } from '../../upstream/privacy-redact.mjs';
import {
  findCredentialsWithBidiCuts,
  redactTextForOutput,
} from '../memory/types.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WIN_NODE_CLI_TOOLS = Object.freeze({
  npm: ['node_modules/npm/bin/npm-cli.js'],
  npx: ['node_modules/npm/bin/npx-cli.js'],
  pnpm: ['node_modules/pnpm/bin/pnpm.cjs', 'node_modules/corepack/dist/pnpm.js'],
  yarn: ['node_modules/yarn/bin/yarn.js', 'node_modules/corepack/dist/yarn.js'],
});
const WIN_CMD_EXT_RE = /\.(?:cmd|bat)$/i;
const WIN_CMD_UNSAFE_CHARS_RE = /[&|<>^%!"\r\n\0()]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function hasBidiChars(value) {
  if (typeof value !== 'string') return false;
  BIDI_CONTROL_RE.lastIndex = 0;
  const hit = BIDI_CONTROL_RE.test(value);
  BIDI_CONTROL_RE.lastIndex = 0;
  return hit;
}

function validateServerIdArg(serverId) {
  if (typeof serverId !== 'string' || !serverId.trim()) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'serverId is required.');
  }
  if (findCredentialsWithBidiCuts(serverId).length > 0) {
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.SECRET_DETECTED,
      'Refused dev server operation: suspected credential detected in id.',
      { fields: ['id'] },
    );
  }
  if (serverId.includes('\0') || CONTROL_CHAR_RE.test(serverId) || hasBidiChars(serverId)) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Invalid serverId.');
  }
  return serverId.trim();
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeWorkspaceRuntimeKey(normalizedRoot) {
  return process.platform === 'win32'
    ? String(normalizedRoot).toLowerCase()
    : String(normalizedRoot);
}

function makeRuntimeMapKey(wsKey, serverId) {
  return `${wsKey}\u0000${serverId}`;
}

function makeAbortError(message = 'Operation aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = DEV_SERVER_ERROR_CODES.CANCELLED;
  return err;
}

function validateTransientEnv(rawEnv) {
  if (rawEnv === undefined || rawEnv === null) {
    return {};
  }
  if (!isPlainRecord(rawEnv)) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Transient env must be a plain object.');
  }
  const clean = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (findCredentialsWithBidiCuts(k).length > 0) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.SECRET_DETECTED,
        'Refused transient env: suspected credential detected in env key.',
        { fields: ['env'] },
      );
    }
    if (FORBIDDEN_KEYS.has(k) || !k || k.includes('=') || k.includes('\0') || CONTROL_CHAR_RE.test(k) || hasBidiChars(k)) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Invalid transient env key.');
    }
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `Transient env "${k}" must be a primitive value.`);
    }
    const strVal = String(v);
    if (strVal.includes('\0')) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `Transient env "${k}" contains null byte.`);
    }
    clean[k] = strVal;
  }
  return clean;
}

function buildStatusEntry(dto, runtime) {
  const transientKeys = Array.isArray(runtime?.transientEnvKeys)
    ? runtime.transientEnvKeys.map((k) => redactTextForOutput(String(k)))
    : [];
  const mergedEnvKeys = transientKeys.length > 0
    ? [...new Set([...(dto.envKeys || []), ...transientKeys])]
    : [...(dto.envKeys || [])];

  return {
    id: dto.id,
    name: dto.name,
    command: dto.command,
    args: [...(dto.args || [])],
    cwd: dto.cwd,
    port: dto.port ?? null,
    readyUrl: dto.readyUrl ?? null,
    envKeys: mergedEnvKeys,
    dependsOn: [...(dto.dependsOn || [])],
    source: dto.source || 'dsh',
    readOnlySource: Boolean(dto.readOnlySource),
    status: runtime?.status || 'stopped',
    ready: runtime?.status === 'running' && runtime.ready === true,
    pid: runtime?.pid ?? null,
    detectedUrl: runtime?.detectedUrl ?? null,
    startedAt: runtime?.startedAt ?? null,
    exitCode: runtime?.exitCode ?? null,
    lastError: runtime?.lastError ? redactTextForOutput(runtime.lastError) : null,
  };
}

function resolveStartupOrder(targetId, entriesById) {
  if (!entriesById.has(targetId)) {
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.NOT_FOUND,
      `Dev server "${targetId}" not found.`,
      { id: targetId },
    );
  }

  const visiting = new Set();
  const visited = new Set();
  const stack = [];
  const order = [];

  const visit = (id) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      const idx = stack.indexOf(id);
      const cycle = [...(idx >= 0 ? stack.slice(idx) : stack), id];
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.DEPENDENCY_CYCLE,
        `Dependency cycle detected: ${cycle.join(' -> ')}`,
        { cycle },
      );
    }
    const entry = entriesById.get(id);
    if (!entry) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.NOT_FOUND,
        `Dependency dev server "${id}" not found.`,
        { id },
      );
    }

    visiting.add(id);
    stack.push(id);
    for (const depId of entry.dto.dependsOn || []) {
      visit(depId);
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    order.push(id);
  };

  visit(targetId);
  return order;
}

function waitForProcessClose(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (closed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve(closed);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), Math.max(50, timeoutMs));
    timer.unref?.();
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

function runTaskkillTree(pid, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    let killer;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        killer?.kill('SIGKILL');
      } catch {
        // ignore killer cleanup
      }
      finish(false);
    }, Math.max(200, timeoutMs));
    timer.unref?.();

    try {
      killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', () => finish(false));
      killer.once('exit', (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
}

async function terminateChildProcessTree(child, { timeoutMs = 5000 } = {}) {
  if (!child) return;
  const pid = child.pid;
  const boundedTimeout = Math.max(200, Math.min(30000, Math.trunc(Number(timeoutMs) || 5000)));

  const destroyStreams = () => {
    try { child.stdin?.destroy(); } catch { /* ignore */ }
    try { child.stdout?.destroy(); } catch { /* ignore */ }
    try { child.stderr?.destroy(); } catch { /* ignore */ }
  };

  if (child.exitCode !== null || child.signalCode !== null || !pid) {
    destroyStreams();
    return;
  }

  if (process.platform === 'win32') {
    const taskkillOk = await runTaskkillTree(pid, Math.min(boundedTimeout, 4000));
    const exitedAfterTaskkill = await waitForProcessClose(child, taskkillOk ? 500 : 250);
    if (!exitedAfterTaskkill) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore fallback kill error
      }
      await waitForProcessClose(child, Math.min(1000, boundedTimeout));
    }
    destroyStreams();
    return;
  }

  // POSIX: 优先按独立进程组杀整棵子进程树，失败时回退单进程 kill
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  const graceMs = Math.min(2000, Math.max(200, Math.floor(boundedTimeout / 2)));
  const exitedGracefully = await waitForProcessClose(child, graceMs);
  if (!exitedGracefully) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    await waitForProcessClose(child, Math.max(200, boundedTimeout - graceMs));
  }
  destroyStreams();
}

function isRegularScriptFile(candidatePath, allowedRootDir = '') {
  try {
    const st = lstatSync(candidatePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) return false;
    if (allowedRootDir) {
      const realBase = realpathSync(allowedRootDir);
      const realTarget = realpathSync(candidatePath);
      const rel = relative(realBase.toLowerCase(), realTarget.toLowerCase());
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function extractJsTargetFromWinCmdShim(cmdFilePath) {
  try {
    const st = lstatSync(cmdFilePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 8192) return '';
    const text = readFileSync(cmdFilePath, 'utf8');
    const dir = dirname(cmdFilePath);
    const match = /"%~?dp0\\([^"\r\n]+\.(?:js|cjs|mjs))"/i.exec(text);
    if (!match || !match[1]) return '';
    const candidate = resolve(dir, match[1]);
    return isRegularScriptFile(candidate, dir) ? candidate : '';
  } catch {
    return '';
  }
}

function resolveWindowsNodeCliScript(command, cwd) {
  const trimmed = String(command || '').trim();
  if (!trimmed || WIN_CMD_UNSAFE_CHARS_RE.test(trimmed)) return '';

  const baseName = basename(trimmed).toLowerCase();
  const toolKey = baseName.endsWith('.cmd') ? baseName.slice(0, -4) : baseName;
  const knownRelPaths = WIN_NODE_CLI_TOOLS[toolKey];
  if (!knownRelPaths && !WIN_CMD_EXT_RE.test(trimmed)) return '';

  const searchDirs = [];
  const hasDirPart = trimmed.includes('\\') || trimmed.includes('/');
  if (hasDirPart) {
    const absCmd = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
    if (WIN_CMD_EXT_RE.test(absCmd)) {
      const fromShim = extractJsTargetFromWinCmdShim(absCmd);
      if (fromShim) return fromShim;
    }
    searchDirs.push(dirname(absCmd));
  } else {
    searchDirs.push(dirname(process.execPath));
    for (const part of String(process.env.PATH || '').split(delimiter)) {
      const cleanDir = part.trim();
      if (cleanDir) searchDirs.push(cleanDir);
    }
  }

  for (const dir of searchDirs) {
    if (knownRelPaths) {
      for (const rel of knownRelPaths) {
        const direct = resolve(dir, rel);
        if (isRegularScriptFile(direct, dir)) return direct;
        if (basename(dir).toLowerCase() === '.bin' && basename(dirname(dir)).toLowerCase() === 'node_modules') {
          const pkgRoot = dirname(dirname(dir));
          const underPkg = resolve(pkgRoot, rel);
          if (isRegularScriptFile(underPkg, pkgRoot)) return underPkg;
        }
      }
    }
    if (!hasDirPart && toolKey) {
      const fromPathShim = extractJsTargetFromWinCmdShim(join(dir, `${toolKey}.cmd`));
      if (fromPathShim) return fromPathShim;
    }
  }
  return '';
}

function quoteWinCmdToken(token, label) {
  const str = String(token ?? '');
  if (WIN_CMD_UNSAFE_CHARS_RE.test(str)) {
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.VALIDATION,
      `Refused Windows batch ${label}: contains unsafe shell metacharacters or variable expansion.`,
    );
  }
  if (/[\s\t;,=]/.test(str)) {
    if (str.endsWith('\\')) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.VALIDATION,
        `Refused Windows batch ${label}: spaced token must not end with trailing backslash.`,
      );
    }
    return `"${str}"`;
  }
  return str;
}

function spawnServerProcess(command, args, { cwd, env }) {
  const isWin = process.platform === 'win32';
  const trimmedCmd = String(command || '').trim();
  const argList = Array.isArray(args) ? args : [];

  if (isWin) {
    const baseLower = basename(trimmedCmd).toLowerCase();
    const isBatchCandidate = Boolean(WIN_NODE_CLI_TOOLS[baseLower]) || WIN_CMD_EXT_RE.test(trimmedCmd);

    if (isBatchCandidate) {
      if (WIN_CMD_UNSAFE_CHARS_RE.test(trimmedCmd)) {
        throw createDevServerError(
          DEV_SERVER_ERROR_CODES.VALIDATION,
          'Refused Windows batch command: contains unsafe shell metacharacters.',
        );
      }

      const cliScript = resolveWindowsNodeCliScript(trimmedCmd, cwd);
      if (cliScript) {
        return spawn(process.execPath, [cliScript, ...argList], {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }

      const quotedParts = [
        quoteWinCmdToken(trimmedCmd, 'command'),
        ...argList.map((arg) => quoteWinCmdToken(arg, 'argument')),
      ];
      const comSpec = process.env.ComSpec || 'cmd.exe';
      return spawn(comSpec, ['/d', '/s', '/c', `"${quotedParts.join(' ')}"`], {
        cwd,
        env,
        shell: false,
        windowsVerbatimArguments: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
  }

  return spawn(trimmedCmd, argList, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: !isWin,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      reject(makeAbortError());
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = null;
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    timer.unref?.();
  });
}

/**
 * 创建开发服务器生命周期监管器实例。
 */
export function createDevServerSupervisor({ logger, waitForServerReady: waitReadyOverride } = {}) {
  const waitReadyFn = typeof waitReadyOverride === 'function' ? waitReadyOverride : waitForServerReady;
  const runtimes = new Map();
  let disposed = false;
  let disposePromise = null;
  let exitListenerAttached = false;

  const isLiveRuntime = (rt) => Boolean(rt?.child && rt.child.exitCode === null && rt.child.signalCode === null && !rt.exited);

  const onProcessExit = () => {
    for (const rt of runtimes.values()) {
      const pid = rt?.child?.pid;
      if (!pid || rt.exited || rt.child.exitCode !== null) continue;
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch {
          try { rt.child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      } else {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try { rt.child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
  };

  const syncExitListener = () => {
    let hasLive = false;
    for (const rt of runtimes.values()) {
      if (isLiveRuntime(rt)) {
        hasLive = true;
        break;
      }
    }
    if (hasLive && !exitListenerAttached && !disposed) {
      process.on('exit', onProcessExit);
      exitListenerAttached = true;
    } else if (!hasLive && exitListenerAttached) {
      process.off('exit', onProcessExit);
      exitListenerAttached = false;
    }
  };

  const awaitWithSignal = (promise, signal) => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(makeAbortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(makeAbortError());
      signal.addEventListener?.('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener?.('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener?.('abort', onAbort);
          reject(err);
        },
      );
    });
  };

  const getOrCreateRuntime = (wsKey, serverId) => {
    const key = makeRuntimeMapKey(wsKey, serverId);
    let rt = runtimes.get(key);
    if (!rt) {
      rt = {
        key,
        wsKey,
        serverId,
        status: 'stopped',
        pid: null,
        child: null,
        exited: true,
        stopping: false,
        detectedUrl: null,
        startedAt: null,
        exitCode: null,
        lastError: null,
        transientEnvKeys: [],
        logBuffer: createLogBuffer(),
        startPromise: null,
        startAbortController: null,
        stopPromise: null,
        closePromise: null,
      };
      runtimes.set(key, rt);
    }
    return rt;
  };

  const stopRuntime = async (rt, { timeoutMs = 5000 } = {}) => {
    if (!rt) return false;
    if (rt.stopPromise) {
      return rt.stopPromise;
    }

    const doStop = async () => {
      const hadLiveProcess = isLiveRuntime(rt) || Boolean(rt.startPromise);
      const childToStop = rt.child;
      const pendingClose = rt.closePromise;
      rt.stopping = true;
      if (rt.startAbortController && !rt.startAbortController.signal.aborted) {
        try {
          rt.startAbortController.abort();
        } catch {
          // ignore
        }
      }

      if (childToStop) {
        await terminateChildProcessTree(childToStop, { timeoutMs });
      }
      if (pendingClose) {
        await Promise.race([pendingClose, sleepAbortable(250).catch(() => {})]);
      }
      if (rt.startPromise) {
        try {
          await rt.startPromise;
        } catch {
          // ignore cancelled start error during stop
        }
      }

      rt.logBuffer.flush();
      if (!rt.child || rt.child === childToStop) {
        rt.child = null;
        rt.pid = null;
        rt.exited = true;
        rt.closePromise = null;
      }
      rt.stopping = false;
      rt.status = 'stopped';
      rt.transientEnvKeys = [];
      rt.startAbortController = null;
      syncExitListener();
      return hadLiveProcess;
    };

    rt.stopPromise = doStop().finally(() => {
      rt.stopPromise = null;
    });
    return rt.stopPromise;
  };

  // 只在显式刷新和重复启动时复核，不增加后台轮询。旧进程探针不得写回新进程。
  const refreshReady = async (rt, signal) => {
    if (!rt || rt.status !== 'running' || !isLiveRuntime(rt)) return false;
    const child = rt.child;
    const url = rt.probeUrl || (!rt.probePort && rt.detectedUrl);
    const probe = Symbol();
    rt.probe = probe;
    let ready = false;
    try {
      if (url) ready = await probeHttpReady(url, { timeoutMs: 500, signal });
      else if (rt.probePort) {
        const open = await Promise.all(['127.0.0.1', '::1'].map(host =>
          isPortOpen(rt.probePort, { host, timeoutMs: 300 })));
        ready = open.some(Boolean);
      }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw makeAbortError();
    }
    if (signal?.aborted) throw makeAbortError();
    if (disposed || rt.child !== child || !isLiveRuntime(rt) || rt.status !== 'running') return false;
    if (rt.probe === probe) rt.ready = ready;
    return ready;
  };

  const list = async (workspaceRoot, { includeDetected = false, signal } = {}) => {
    const loaded = loadWorkspaceServersInternal(workspaceRoot);
    const wsKey = makeWorkspaceRuntimeKey(loaded.workspaceRoot);

    const servers = await Promise.all(loaded.entries.map(async entry => {
      const rt = runtimes.get(makeRuntimeMapKey(wsKey, entry.dto.id));
      const ready = await refreshReady(rt, signal);
      return { ...buildStatusEntry(entry.dto, rt), ready };
    }));

    let detected = [];
    if (includeDetected) {
      const configuredIds = new Set(servers.map((s) => s.id));
      const rawDetected = detectWorkspaceServers(loaded.workspaceRoot);
      detected = rawDetected.filter((cand) => !configuredIds.has(cand.id));
    }

    return {
      workspaceRoot: loaded.workspaceRoot,
      configPath: loaded.configPath,
      legacyConfigPath: loaded.legacyConfigPath,
      servers,
      detected,
    };
  };

  const configure = async (workspaceRoot, { action = 'upsert', id, server } = {}) => {
    if (disposed) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Dev server supervisor has been disposed.');
    }

    const cleanAction = typeof action === 'string' ? action.trim().toLowerCase() : 'upsert';
    if (cleanAction === 'upsert') {
      if (!isPlainRecord(server)) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'configure(upsert) requires a server object.');
      }
      const payload = (id !== undefined && id !== null && server.id === undefined)
        ? { id, ...server }
        : server;
      const root = resolveDevServerConfigPaths(workspaceRoot).workspaceRoot;
      const prior = runtimes.get(makeRuntimeMapKey(makeWorkspaceRuntimeKey(root), String(payload.id ?? '').trim()));
      if (prior && (isLiveRuntime(prior) || prior.startPromise || prior.stopPromise)) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, '请先停止正在运行的开发服务器，再修改其配置。');
      }
      const res = upsertServerConfig(workspaceRoot, payload);
      const wsKey = makeWorkspaceRuntimeKey(res.workspaceRoot);
      const servers = res.servers.map((dto) => buildStatusEntry(dto, runtimes.get(makeRuntimeMapKey(wsKey, dto.id))));
      const updatedServer = servers.find((s) => s.id === res.server.id) || buildStatusEntry(res.server, null);
      return {
        workspaceRoot: res.workspaceRoot,
        configPath: res.configPath,
        server: updatedServer,
        servers,
      };
    }

    if (cleanAction === 'delete') {
      const rawTargetId = id !== undefined && id !== null && String(id).trim() !== '' ? id : server?.id;
      const targetId = validateServerIdArg(rawTargetId);
      const res = deleteServerConfig(workspaceRoot, targetId);
      const wsKey = makeWorkspaceRuntimeKey(res.workspaceRoot);
      const rt = runtimes.get(makeRuntimeMapKey(wsKey, res.deletedId));
      if (rt) {
        await stopRuntime(rt);
        runtimes.delete(rt.key);
      }
      const servers = res.servers.map((dto) => buildStatusEntry(dto, runtimes.get(makeRuntimeMapKey(wsKey, dto.id))));
      return {
        workspaceRoot: res.workspaceRoot,
        configPath: res.configPath,
        deletedId: res.deletedId,
        servers,
      };
    }

    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.VALIDATION,
      `Unsupported configure action "${cleanAction}". Allowed: upsert, delete.`,
    );
  };

  const startSingleServer = async (loadedWorkspace, entry, { transientEnv = {}, timeoutMs = 15000, signal } = {}) => {
    if (disposed) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Dev server supervisor has been disposed.');
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }

    const wsKey = makeWorkspaceRuntimeKey(loadedWorkspace.workspaceRoot);
    const rt = getOrCreateRuntime(wsKey, entry.dto.id);

    while (rt.stopPromise || rt.startPromise) {
      if (rt.stopPromise) {
        await rt.stopPromise;
        if (disposed) {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Dev server supervisor has been disposed.');
        }
        if (signal?.aborted) {
          throw makeAbortError();
        }
        continue;
      }
      if (rt.startPromise) {
        const inFlight = await awaitWithSignal(rt.startPromise, signal);
        return {
          ...inFlight,
          alreadyRunning: true,
        };
      }
    }

    if (rt.status === 'running' && isLiveRuntime(rt)) {
      const ready = await refreshReady(rt, signal);
      const url = rt.probeUrl
        || rt.detectedUrl
        || (entry.dto.port ? `http://127.0.0.1:${entry.dto.port}` : null);
      return {
        alreadyRunning: true,
        server: { ...buildStatusEntry(entry.dto, rt), ready },
        ready,
        url,
      };
    }

    // 清理任何非 running 态下的残留活子进程，防止孤儿进程泄漏
    if (rt.child && isLiveRuntime(rt)) {
      const staleChild = rt.child;
      const staleClose = rt.closePromise;
      await terminateChildProcessTree(staleChild, { timeoutMs: 3000 });
      if (staleClose) {
        await Promise.race([staleClose, sleepAbortable(200).catch(() => {})]);
      }
      if (rt.child === staleChild) {
        rt.child = null;
        rt.pid = null;
        rt.exited = true;
        rt.closePromise = null;
      }
    }

    // 启动前再次验证 cwd 存在且无符号链接逃逸，并校验 readyUrl（防手工改写配置文件绕过）
    const cwdCheck = assertSafeWorkspaceCwd(loadedWorkspace.workspaceRoot, entry.dto.cwd, { requireExists: true });
    if (entry.dto.readyUrl) {
      assertLoopbackReadyUrl(entry.dto.readyUrl);
    }

    const internalAbort = new AbortController();
    const onExternalAbort = () => {
      try {
        internalAbort.abort();
      } catch {
        // ignore
      }
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    rt.startAbortController = internalAbort;
    rt.status = 'starting';
    rt.ready = false;
    rt.probeUrl = entry.dto.readyUrl;
    rt.probePort = entry.dto.port;
    rt.pid = null;
    rt.exited = false;
    rt.stopping = false;
    rt.detectedUrl = null;
    rt.startedAt = new Date().toISOString();
    rt.exitCode = null;
    rt.lastError = null;
    rt.transientEnvKeys = Object.keys(transientEnv).map((k) => redactTextForOutput(String(k)));
    rt.logBuffer.clear();

    const runStart = async () => {
      const spawnEnv = {
        ...process.env,
        ...(entry.env || {}),
        ...transientEnv,
      };

      let child;
      let spawnError = null;
      let closePromise;

      try {
        // 只在本次启动前检查配置的回环端点，绝不结束已经占用该端口的进程。
        const endpoints = new Set();
        const hosts = new Set(['127.0.0.1', '::1']);
        if (entry.dto.port) endpoints.add(Number(entry.dto.port));
        if (entry.dto.readyUrl) {
          const u = new URL(entry.dto.readyUrl);
          if (u.hostname.startsWith('127.')) hosts.add(u.hostname);
          endpoints.add(Number(u.port || (u.protocol === 'https:' ? 443 : 80)));
        }
        for (const port of endpoints) {
          const occupied = await Promise.all([...hosts].map(host =>
            isPortOpen(port, { host, timeoutMs: 300 })));
          if (occupied.some(Boolean)) throw new Error('本地端口 ' + port + ' 已被占用。');
        }
        if (internalAbort.signal.aborted || disposed) throw makeAbortError();
        child = spawnServerProcess(entry.persisted.command, entry.persisted.args || [], {
          cwd: cwdCheck.absCwd,
          env: spawnEnv,
        });
      } catch (err) {
        rt.status = 'error';
        rt.exited = true;
        rt.pid = null;
        rt.child = null;
        rt.closePromise = null;
        rt.transientEnvKeys = [];
        rt.lastError = redactTextForOutput(err?.message || String(err));
        if (internalAbort.signal.aborted || disposed) {
          rt.status = 'stopped';
          rt.lastError = null;
          throw makeAbortError();
        }
        if (err?.code === DEV_SERVER_ERROR_CODES.VALIDATION) throw err;
        throw createDevServerError(
          DEV_SERVER_ERROR_CODES.START_FAILED,
          `Failed to spawn server "${entry.dto.id}": ${rt.lastError}`,
          { id: entry.dto.id },
        );
      }

      rt.child = child;
      rt.pid = child.pid ?? null;
      syncExitListener();

      const handleStreamChunk = (streamName, chunk) => {
        const added = rt.logBuffer.push(streamName, chunk);
        if (!rt.detectedUrl) {
          for (const line of added) {
            const url = extractLocalUrl(line.text);
            if (url) {
              rt.detectedUrl = url;
              break;
            }
          }
          if (!rt.detectedUrl) {
            const snap = rt.logBuffer.query({ tail: 4 });
            for (const line of snap.lines) {
              const url = extractLocalUrl(line.text);
              if (url) {
                rt.detectedUrl = url;
                break;
              }
            }
          }
        }
      };

      child.stdout?.on('data', (chunk) => {
        if (rt.child !== child) return;
        handleStreamChunk('stdout', chunk);
      });
      child.stderr?.on('data', (chunk) => {
        if (rt.child !== child) return;
        handleStreamChunk('stderr', chunk);
      });

      child.once('error', (err) => {
        if (rt.child !== child) return;
        spawnError = err;
        rt.exited = true;
        rt.pid = null;
        rt.lastError = redactTextForOutput(err?.message || String(err));
        rt.logBuffer.push('system', `Process error: ${rt.lastError}\n`);
        syncExitListener();
      });

      closePromise = new Promise((resolveClose) => {
        child.once('close', (code, sig) => {
          try {
            if (rt.child !== child) return;
            rt.logBuffer.flush();
            if (!rt.detectedUrl) {
              const snap = rt.logBuffer.query({ tail: 10 });
              for (const line of snap.lines) {
                const url = extractLocalUrl(line.text);
                if (url) {
                  rt.detectedUrl = url;
                  break;
                }
              }
            }
            rt.exited = true;
            rt.pid = null;
            rt.exitCode = code ?? null;
            rt.transientEnvKeys = [];
            if (rt.stopping) {
              rt.status = 'stopped';
            } else if (spawnError || (code !== 0 && code !== null) || sig) {
              rt.status = 'error';
              if (!rt.lastError) {
                rt.lastError = sig
                  ? `Process terminated by signal ${sig}`
                  : `Process exited with code ${code}`;
              }
            } else {
              rt.status = 'stopped';
            }
            syncExitListener();
          } finally {
            resolveClose();
          }
        });
      });
      rt.closePromise = closePromise;

      child.once('exit', (code) => {
        if (rt.child !== child) return;
        rt.exited = true;
        rt.pid = null;
        if (code !== null && code !== undefined) {
          rt.exitCode = code;
        }
      });

      const boundedTimeout = Math.max(200, Math.min(120000, Math.trunc(Number(timeoutMs) || 15000)));
      let readiness = { ready: false, url: null, reason: 'no_probe_target' };

      try {
        if (entry.dto.readyUrl || entry.dto.port) {
          readiness = await waitReadyFn({
            port: entry.dto.port,
            readyUrl: entry.dto.readyUrl,
            timeoutMs: boundedTimeout,
            isExited: () => rt.child !== child || rt.exited || Boolean(spawnError),
            signal: internalAbort.signal,
          });
        } else {
          // 未配置端口/readyUrl 时短暂观测：若从 stdout 提取到本地 URL 则立即探针确认
          const probeBudgetMs = Math.min(boundedTimeout, 1500);
          const deadline = Date.now() + probeBudgetMs;
          while (Date.now() < deadline) {
            if (internalAbort.signal.aborted) {
              throw makeAbortError();
            }
            if (rt.child !== child || rt.exited || spawnError) {
              readiness = { ready: false, url: null, reason: 'process_exited' };
              break;
            }
            if (rt.detectedUrl) {
              const ok = await probeHttpReady(rt.detectedUrl, {
                timeoutMs: Math.min(500, Math.max(50, deadline - Date.now())),
                signal: internalAbort.signal,
              }).catch((err) => {
                if (err?.name === 'AbortError' || err?.code === DEV_SERVER_ERROR_CODES.CANCELLED) throw err;
                return false;
              });
              if (ok) {
                readiness = { ready: true, url: rt.detectedUrl, reason: 'detected_url_ready' };
                break;
              }
            }
            await sleepAbortable(Math.min(80, Math.max(10, deadline - Date.now())), internalAbort.signal);
          }
          if (rt.child === child && !rt.exited && !spawnError && !readiness.ready && Date.now() >= deadline) {
            readiness = {
              ready: false,
              url: rt.detectedUrl || null,
              reason: rt.detectedUrl ? 'probe_timeout' : 'running_without_probe',
            };
          }
        }

        if (readiness.ready && (!rt.detectedUrl || rt.logBuffer.size === 0)) {
          await sleepAbortable(25, internalAbort.signal);
        }
      } catch (err) {
        const wasAborted = err?.name === 'AbortError' || err?.code === DEV_SERVER_ERROR_CODES.CANCELLED || internalAbort.signal.aborted;
        rt.stopping = true;
        try {
          await terminateChildProcessTree(child, { timeoutMs: 3000 });
          await Promise.race([closePromise, sleepAbortable(250).catch(() => {})]);
        } catch {
          // 启动失败时的子进程树回收尽力而为
        }
        if (rt.child === child) {
          rt.child = null;
          rt.pid = null;
          rt.exited = true;
          rt.closePromise = null;
          rt.transientEnvKeys = [];
          rt.stopping = false;
          if (wasAborted) {
            rt.status = 'stopped';
          } else {
            rt.status = 'error';
            const rawMsg = err instanceof Error ? err.message : String(err || 'Dev server start failed.');
            rt.lastError = redactTextForOutput(rawMsg);
          }
          syncExitListener();
        }
        if (wasAborted) {
          throw makeAbortError('Dev server start cancelled.');
        }
        throw err;
      }

      if (rt.exited || spawnError || readiness.reason === 'process_exited') {
        await Promise.race([closePromise, sleepAbortable(150).catch(() => {})]);
        if (rt.child === child || !rt.child) {
          rt.status = 'error';
          rt.child = null;
          rt.pid = null;
          rt.exited = true;
          rt.closePromise = null;
          rt.transientEnvKeys = [];
          const tailErr = rt.logBuffer.query({ tail: 3 }).lines.map((l) => l.text).join(' | ');
          const detailMsg = rt.lastError || tailErr || `Process exited prematurely (code=${rt.exitCode ?? 'unknown'})`;
          rt.lastError = redactTextForOutput(detailMsg);
          syncExitListener();
        }
        throw createDevServerError(
          DEV_SERVER_ERROR_CODES.START_FAILED,
          `Dev server "${entry.dto.id}" failed to stay running: ${rt.lastError}`,
          { id: entry.dto.id, exitCode: rt.exitCode },
        );
      }

      if (!readiness.ready && (entry.dto.readyUrl || entry.dto.port)) {
        rt.stopping = true;
        await terminateChildProcessTree(child, { timeoutMs: 3000 });
        await Promise.race([closePromise, sleepAbortable(250).catch(() => {})]);
        if (rt.child === child || !rt.child) {
          rt.child = null;
          rt.pid = null;
          rt.exited = true;
          rt.closePromise = null;
          rt.stopping = false;
          rt.transientEnvKeys = [];
          rt.status = 'error';
          rt.lastError = `Readiness probe timed out after ${boundedTimeout}ms`;
          syncExitListener();
        }
        throw createDevServerError(
          DEV_SERVER_ERROR_CODES.START_FAILED,
          `Dev server "${entry.dto.id}" readiness probe timed out after ${boundedTimeout}ms`,
          { id: entry.dto.id, reason: readiness.reason },
        );
      }

      rt.status = 'running';
      rt.ready = Boolean(readiness.ready);
      if (!rt.detectedUrl && readiness.url) {
        rt.detectedUrl = readiness.url;
      }

      const finalUrl = entry.dto.readyUrl || rt.detectedUrl || readiness.url || (entry.dto.port ? `http://127.0.0.1:${entry.dto.port}` : null);
      return {
        alreadyRunning: false,
        server: buildStatusEntry(entry.dto, rt),
        ready: Boolean(readiness.ready),
        url: finalUrl,
      };
    };

    rt.startPromise = runStart().finally(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onExternalAbort);
      }
      rt.startPromise = null;
      rt.startAbortController = null;
    });

    return rt.startPromise;
  };

  const start = async (workspaceRoot, serverId, { env, timeoutMs = 15000, signal } = {}) => {
    if (disposed) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Dev server supervisor has been disposed.');
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
    const cleanId = validateServerIdArg(serverId);
    const transientEnv = validateTransientEnv(env);
    const loaded = loadWorkspaceServersInternal(workspaceRoot);
    const entriesById = new Map(loaded.entries.map((e) => [e.dto.id, e]));

    const wsKey = makeWorkspaceRuntimeKey(loaded.workspaceRoot);
    const startupOrder = resolveStartupOrder(cleanId, entriesById);
    const startedDependencies = [];

    try {
      for (let i = 0; i < startupOrder.length; i += 1) {
        const currentId = startupOrder[i];
        const isTarget = i === startupOrder.length - 1;
        let activeLoaded = loaded;
        let entry = entriesById.get(currentId);
        if (i > 0) {
          activeLoaded = loadWorkspaceServersInternal(workspaceRoot);
          entry = activeLoaded.entries.find((e) => e.dto.id === currentId);
          if (!entry) {
            throw createDevServerError(
              DEV_SERVER_ERROR_CODES.NOT_FOUND,
              `Dev server "${currentId}" was removed before startup.`,
              { id: currentId },
            );
          }
        }
        const res = await startSingleServer(activeLoaded, entry, {
          transientEnv: isTarget ? transientEnv : {},
          timeoutMs,
          signal,
        });
        if (!isTarget) {
          if (!res.alreadyRunning) {
            startedDependencies.push(currentId);
          }
        } else {
          return {
            server: res.server,
            startedDependencies,
            ready: res.ready,
            url: res.url,
            alreadyRunning: Boolean(res.alreadyRunning),
          };
        }
      }
    } catch (err) {
      for (let i = startedDependencies.length - 1; i >= 0; i -= 1) {
        const depRt = runtimes.get(makeRuntimeMapKey(wsKey, startedDependencies[i]));
        if (depRt) {
          await stopRuntime(depRt, { timeoutMs: 3000 }).catch(() => {});
        }
      }
      throw err;
    }

    throw createDevServerError(DEV_SERVER_ERROR_CODES.NOT_FOUND, `Dev server "${cleanId}" not found.`);
  };

  const stop = async (workspaceRoot, serverId, { timeoutMs = 5000 } = {}) => {
    const cleanId = validateServerIdArg(serverId);
    const loaded = loadWorkspaceServersInternal(workspaceRoot);
    const wsKey = makeWorkspaceRuntimeKey(loaded.workspaceRoot);
    const entry = loaded.entries.find((e) => e.dto.id === cleanId);
    const rt = runtimes.get(makeRuntimeMapKey(wsKey, cleanId));

    if (!entry && !rt) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.NOT_FOUND, `Dev server "${cleanId}" not found.`, { id: cleanId });
    }

    const stopped = rt ? await stopRuntime(rt, { timeoutMs }) : false;
    const baseDto = entry?.dto || {
      id: cleanId,
      name: cleanId,
      command: '',
      args: [],
      cwd: '.',
      port: null,
      readyUrl: null,
      envKeys: [],
      dependsOn: [],
      source: 'dsh',
      readOnlySource: false,
    };

    return {
      server: buildStatusEntry(baseDto, rt),
      stopped,
    };
  };

  const logs = async (workspaceRoot, serverId, { tail = 100, query = '' } = {}) => {
    const cleanId = validateServerIdArg(serverId);
    const paths = resolveDevServerConfigPaths(workspaceRoot);
    const wsKey = makeWorkspaceRuntimeKey(paths.workspaceRoot);
    const rt = runtimes.get(makeRuntimeMapKey(wsKey, cleanId));

    if (!rt) {
      const loaded = loadWorkspaceServersInternal(paths.workspaceRoot);
      const exists = loaded.entries.some((e) => e.dto.id === cleanId);
      if (!exists) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.NOT_FOUND, `Dev server "${cleanId}" not found.`, { id: cleanId });
      }
      return {
        id: cleanId,
        status: 'stopped',
        totalLines: 0,
        lines: [],
      };
    }

    const queried = rt.logBuffer.query({ tail, query });
    return {
      id: cleanId,
      status: rt.status,
      totalLines: queried.totalLines,
      lines: queried.lines,
    };
  };

  const dispose = async () => {
    if (disposePromise) {
      return disposePromise;
    }
    disposed = true;
    disposePromise = (async () => {
      const listRuntimes = [...runtimes.values()];
      try {
        await Promise.allSettled(
          listRuntimes.map((rt) =>
            stopRuntime(rt, { timeoutMs: 5000 }).catch((err) => {
              logger?.warn?.(`[tiangong-dev-servers] dispose stop failed for ${rt.serverId}: ${err?.message ?? err}`);
            }),
          ),
        );
      } finally {
        if (exitListenerAttached) {
          process.off('exit', onProcessExit);
          exitListenerAttached = false;
        }
      }
      for (const rt of listRuntimes) {
        rt.logBuffer.clear();
      }
      runtimes.clear();
    })();
    return disposePromise;
  };

  return {
    busy: () => [...runtimes.values()].some(rt => rt.status === 'starting' || isLiveRuntime(rt)),
    list,
    configure,
    start,
    stop,
    logs,
    dispose,
  };
}
