/**
 * 天工 DSH Host 插件入口（M0 探针 + M1 记忆运行时 + M2 用量引擎 + M3 围栏与检索/余额 + M4 开发服务器）
 * - 遵循 DSH Cordis 标准插件契约：仅声明最小必需注入 ['connection']，其余可选服务按需 via ctx.get 读取。
 * - 第一个 ctx.effect 保留 M0 探针 RPC（tiangong-dsh: probe rpc），保证 M0 重跑隔离兼容；
 * - 第二个 ctx.effect 挂载 M1–M4 运行时（Store + MemoryService + UsageAggregator + BalanceService +
 *   DevServerSupervisor + /memory & /settings & /usage & /dev-servers RPC + 10 工具 + systemPrompt.section +
 *   提醒/纠偏/安全围栏 + tiangongUsage 投影）。
 */

import { HOST_PLUGIN_NAME } from '../shared/constants.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { createTiangongStoreController, resolveDshHome } from '../config/store.mjs';
import { createDevServerSupervisor } from '../dev-servers/supervisor.mjs';
import { installDevServerTools } from '../dev-servers/tools.mjs';
import { installCommandRetryHints } from '../guards/command-retry.mjs';
import { installSafetyGuards } from '../guards/safety-guard.mjs';
import { createSessionInputTracker } from '../guards/session-input.mjs';
import { installMemoryPromptSection } from '../memory/injection.mjs';
import { installMemoryReminders } from '../memory/reminders.mjs';
import { createMemoryService } from '../memory/service.mjs';
import { installMemoryTools } from '../memory/tools.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { installDevServersRpc } from '../rpc/dev-servers-rpc.mjs';
import { installMemoryAndSettingsRpc } from '../rpc/memory-rpc.mjs';
import { installProbeRpc } from '../rpc/probe-rpc.mjs';
import { installUsageRpc } from '../rpc/usage-rpc.mjs';
import { createUsageAggregator } from '../usage/aggregator.mjs';
import { createBalanceService, installBalanceBudgetReminder } from '../usage/balance.mjs';
import { installTiangongUsageProjection } from '../usage/projection.mjs';

export const name = HOST_PLUGIN_NAME;
export const inject = ['connection'];

function getService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(key);
    } catch {
      return undefined;
    }
  }
  return ctx[key];
}

function extractWorkspaceString(val) {
  if (typeof val !== 'string') return '';
  return stripControlAndBidi(val).trim();
}

function extractPathCandidate(val) {
  if (typeof val === 'string') {
    if (val.includes('\0')) return '';
    const cleaned = stripControlAndBidi(val).trim();
    if (!cleaned || unsafeMemoryPath(val) || unsafeMemoryPath(cleaned) || findCredentialsWithBidiCuts(val).length > 0) {
      return '';
    }
    return cleaned;
  }
  if (val && typeof val === 'object') {
    for (const key of ['workspaceRoot', 'cwd', 'path', 'root', 'dir', 'directory']) {
      if (typeof val[key] === 'string' && val[key].trim()) {
        const candidate = extractPathCandidate(val[key]);
        if (candidate) return candidate;
      }
    }
  }
  return '';
}

function toSyncEntries(raw) {
  if (!raw || typeof raw.then === 'function') return [];
  if (Array.isArray(raw)) return raw;
  if (raw instanceof Map) return [...raw.values()];
  if (raw instanceof Set) return [...raw];
  if (typeof raw[Symbol.iterator] === 'function') {
    try {
      return [...raw];
    } catch {
      return [];
    }
  }
  return [];
}

function probeWorkspaceFromEntry(wdService, entry) {
  if (entry === undefined || entry === null) return '';
  if (wdService && typeof wdService.get === 'function') {
    const sessionTarget = entry?.session ?? entry;
    if (sessionTarget !== undefined && sessionTarget !== null) {
      try {
        const direct = extractPathCandidate(wdService.get(sessionTarget));
        if (direct) return direct;
      } catch {
        // ignore and continue probing
      }
    }
    const sid = typeof entry?.sessionId === 'string'
      ? entry.sessionId
      : (typeof entry?.id === 'string' ? entry.id : '');
    if (sid) {
      try {
        const byId = extractPathCandidate(wdService.get(sid));
        if (byId) return byId;
      } catch {
        // ignore and continue probing
      }
    }
  }
  return (
    extractPathCandidate(entry?.cwd)
    || extractPathCandidate(entry?.workspaceRoot)
    || extractPathCandidate(entry?.workingDirectory)
    || ''
  );
}

function probeActiveSessionWorkspace(ctx) {
  const wdService = getService(ctx, 'workingDirectory');
  const agentsService = getService(ctx, 'agents');
  const sessionsService = getService(ctx, 'sessions');

  if (agentsService && typeof agentsService.list === 'function') {
    try {
      for (const item of toSyncEntries(agentsService.list())) {
        const resolved = probeWorkspaceFromEntry(wdService, item);
        if (resolved) return resolved;
      }
    } catch {
      // ignore agent list probe error
    }
  }

  if (sessionsService && typeof sessionsService === 'object') {
    const sessionSources = [
      () => (typeof sessionsService.list === 'function' ? sessionsService.list() : null),
      () => (typeof sessionsService.active === 'function' ? sessionsService.active() : null),
      () => (typeof sessionsService.getAll === 'function' ? sessionsService.getAll() : null),
    ];
    for (const readList of sessionSources) {
      try {
        for (const item of toSyncEntries(readList())) {
          const resolved = probeWorkspaceFromEntry(wdService, item);
          if (resolved) return resolved;
        }
      } catch {
        // ignore session list probe error
      }
    }
    for (const single of [sessionsService.current, sessionsService.activeSession]) {
      const resolved = probeWorkspaceFromEntry(wdService, single);
      if (resolved) return resolved;
    }
  }

  if (wdService && typeof wdService === 'object') {
    try {
      const rawDefaultDir = typeof wdService.defaultDirectory === 'function'
        ? wdService.defaultDirectory()
        : wdService.defaultDirectory;
      const defaultDir = extractPathCandidate(rawDefaultDir);
      if (defaultDir) return defaultDir;
    } catch {
      // ignore defaultDirectory probe error
    }
    if (typeof wdService.get === 'function') {
      try {
        const directDefault = extractPathCandidate(wdService.get());
        if (directDefault) return directDefault;
      } catch {
        // ignore zero-arg workingDirectory.get() failure
      }
    }
  }

  return '';
}

function resolveDefaultWorkspaceRoot(config) {
  return (
    extractWorkspaceString(config?.defaultWorkspaceRoot)
    || extractWorkspaceString(config?.workspaceRoot)
    || extractWorkspaceString(config?.cwd)
    || ''
  );
}

function runCleanup(fn) {
  if (typeof fn === 'function') {
    fn();
  } else if (typeof fn?.dispose === 'function') {
    fn.dispose();
  }
}

/**
 * 挂载天工 M2 用量引擎运行时（`tiangongUsage` 投影 + `usageAggregator` + `/api/tiangong-dsh/usage` RPC），
 * 复用同一个 `store` Controller，并返回幂等逆序清理函数。
 */
export function installDefaultUsageRuntime(
  ctx,
  { store, dshHome, config = {}, logger, isDisposed } = {},
) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-usage') : ctx?.logger);
  const resolvedDshHome = dshHome || resolveDshHome(safeConfig);
  const usageAggregator = createUsageAggregator({
    store,
    dshHome: resolvedDshHome,
    ctx,
    logger: activeLogger,
    projcacheDir: safeConfig.projcacheDir,
    liveSessionsProvider: safeConfig.liveSessionsProvider,
  });

  const disposers = [() => usageAggregator.dispose()];
  let localDisposed = false;
  const checkDisposed = () => localDisposed || Boolean(isDisposed?.());

  const rollback = () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        runCleanup(fn);
      } catch {
        // 卸载清理尽力而为
      }
    }
  };

  try {
    if (typeof ctx?.inject === 'function') {
      disposers.push(
        ctx.inject(['sessionProjections'], (spCtx) => {
          if (checkDisposed()) return () => {};
          const cleanup = installTiangongUsageProjection(spCtx, { logger: activeLogger });
          if (spCtx && spCtx !== ctx && typeof spCtx.effect === 'function') {
            spCtx.effect(() => cleanup);
          }
          return cleanup;
        }),
      );
    } else {
      disposers.push(installTiangongUsageProjection(ctx, { logger: activeLogger }));
    }

    const balanceService = createBalanceService(ctx, {
      store,
      logger: activeLogger,
    });
    disposers.push(() => balanceService.clearCache());

    disposers.push(
      installUsageRpc(ctx, {
        ctx,
        usageAggregator,
        balanceService,
        store,
        options: safeConfig,
        logger: activeLogger,
      }),
    );

    disposers.push(
      installBalanceBudgetReminder(ctx, {
        store,
        balanceService,
        logger: activeLogger,
      }),
    );
  } catch (err) {
    localDisposed = true;
    rollback();
    throw err;
  }

  return () => {
    if (localDisposed) return;
    localDisposed = true;
    rollback();
  };
}

/**
 * 挂载天工 M1 后端记忆运行时与 M2 用量引擎运行时，并返回幂等卸载函数（按逆序注销路由/投影/工具/提示段/监听并关闭 store）。
 */
export function installDefaultMemoryRuntime(ctx, config = {}) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const logger = typeof ctx?.logger === 'function' ? ctx.logger('tiangong-host') : ctx?.logger;
  const dshHome = resolveDshHome(safeConfig);
  const explicitWorkspaceRoot = resolveDefaultWorkspaceRoot(safeConfig);
  let lastObservedWorkspaceRoot = '';

  const rememberWorkspaceRoot = (ws) => {
    const valid = extractPathCandidate(ws);
    if (valid) {
      lastObservedWorkspaceRoot = valid;
    }
  };

  // 动态工作区优先级：① 显式 config -> ② 最近会话观测 -> ③ 活跃 agents/sessions -> ④ workingDirectory.defaultDirectory
  const resolveActiveWorkspaceRoot = () => {
    if (explicitWorkspaceRoot) return explicitWorkspaceRoot;
    if (lastObservedWorkspaceRoot) return lastObservedWorkspaceRoot;
    return probeActiveSessionWorkspace(ctx);
  };

  const store = createTiangongStoreController(ctx, {
    dshHome,
    fallbackFilePath: safeConfig.fallbackFilePath,
    memoryOnly: Boolean(safeConfig.memoryOnly),
    forceJsonFallback: Boolean(safeConfig.forceJsonFallback),
    logger,
  });

  const memoryService = createMemoryService({
    store,
    dshHome,
    defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
    logger,
  });

  const devServerSupervisor = createDevServerSupervisor({ logger });

  const disposers = [];
  let disposed = false;

  const rollbackSyncDisposers = () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        runCleanup(fn);
      } catch {
        // 清理尽力而为，不阻断后续释放
      }
    }
  };

  try {
    const sessionInputTracker = createSessionInputTracker(ctx, { logger });
    disposers.push(() => sessionInputTracker.dispose());

    disposers.push(
      installMemoryAndSettingsRpc(ctx, {
        store,
        memoryService,
        dshHome,
        defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
        options: safeConfig,
      }),
    );

    disposers.push(
      installDevServersRpc(ctx, {
        supervisor: devServerSupervisor,
        defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
        options: safeConfig,
        logger,
      }),
    );

    if (typeof ctx?.inject === 'function') {
      disposers.push(
        ctx.inject(['tools'], (tCtx) => {
          if (disposed) return () => {};
          const cleanup = installMemoryTools(tCtx, {
            store,
            memoryService,
            defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
            onWorkspaceResolved: rememberWorkspaceRoot,
            fallbackCtx: ctx,
            logger,
          });
          if (tCtx && tCtx !== ctx && typeof tCtx.effect === 'function') {
            tCtx.effect(() => cleanup);
          }
          return cleanup;
        }),
      );
      disposers.push(
        ctx.inject(['tools'], (tCtx) => {
          if (disposed) return () => {};
          const cleanup = installDevServerTools(tCtx, {
            supervisor: devServerSupervisor,
            defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
            onWorkspaceResolved: rememberWorkspaceRoot,
            fallbackCtx: ctx,
            logger,
          });
          if (tCtx && tCtx !== ctx && typeof tCtx.effect === 'function') {
            tCtx.effect(() => cleanup);
          }
          return cleanup;
        }),
      );
      disposers.push(
        ctx.inject(['systemPrompt'], (spCtx) => {
          if (disposed) return () => {};
          const promptHandle = installMemoryPromptSection(spCtx, {
            store,
            dshHome,
            defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
            onWorkspaceResolved: rememberWorkspaceRoot,
            fallbackCtx: ctx,
            sessionInputTracker,
            logger,
          });
          const cleanup = () => promptHandle?.dispose?.();
          if (spCtx && spCtx !== ctx && typeof spCtx.effect === 'function') {
            spCtx.effect(() => cleanup);
          }
          return cleanup;
        }),
      );
    } else {
      disposers.push(
        installMemoryTools(ctx, {
          store,
          memoryService,
          defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
          onWorkspaceResolved: rememberWorkspaceRoot,
          logger,
        }),
      );
      disposers.push(
        installDevServerTools(ctx, {
          supervisor: devServerSupervisor,
          defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
          onWorkspaceResolved: rememberWorkspaceRoot,
          logger,
        }),
      );
      const promptHandle = installMemoryPromptSection(ctx, {
        store,
        dshHome,
        defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
        onWorkspaceResolved: rememberWorkspaceRoot,
        sessionInputTracker,
        logger,
      });
      disposers.push(() => promptHandle?.dispose?.());
    }

    disposers.push(
      installMemoryReminders(ctx, {
        store,
        memoryService,
        defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
        onWorkspaceResolved: rememberWorkspaceRoot,
        sessionInputTracker,
        logger,
      }),
    );

    disposers.push(
      installCommandRetryHints(ctx, {
        store,
        sessionInputTracker,
        logger,
      }),
    );

    disposers.push(
      installSafetyGuards(ctx, {
        store,
        sessionInputTracker,
        logger,
      }),
    );

    disposers.push(
      installDefaultUsageRuntime(ctx, {
        store,
        dshHome,
        config: safeConfig,
        logger,
        isDisposed: () => disposed,
      }),
    );
  } catch (err) {
    disposed = true;
    rollbackSyncDisposers();
    void Promise.resolve().then(() => devServerSupervisor.dispose()).catch(() => {});
    void Promise.resolve().then(() => store.dispose()).catch(() => {});
    throw err;
  }

  let disposePromise = null;
  return () => {
    if (disposed) return disposePromise;
    disposed = true;
    rollbackSyncDisposers();
    disposePromise = Promise.allSettled([
      Promise.resolve().then(() => devServerSupervisor.dispose()),
      Promise.resolve().then(() => store.dispose()),
    ]).then(() => undefined);
    return disposePromise;
  };
}

/**
 * 构造可注入测试替身（internals）的 Host 插件实例，便于单测与 M1/M2 扩展。
 * @param {{ installProbeRpc?: Function, installMemoryRuntime?: Function }} [internals]
 */
export function createTiangongHostPlugin(internals = {}) {
  const safeInternals = internals && typeof internals === 'object' ? internals : {};
  const startProbeRpc = safeInternals.installProbeRpc ?? installProbeRpc;
  const startMemoryRuntime = safeInternals.installMemoryRuntime ?? installDefaultMemoryRuntime;

  return Object.freeze({
    name,
    inject,
    apply(ctx, config = {}) {
      const safeConfig = config && typeof config === 'object' ? config : {};

      const installProbeOnce = () => {
        let disposed = false;
        let disposeProbe = startProbeRpc(ctx, safeConfig);
        return () => {
          if (disposed) return;
          disposed = true;
          const fn = disposeProbe;
          disposeProbe = null;
          runCleanup(fn);
        };
      };

      const installMemoryOnce = () => {
        let disposed = false;
        let disposeMemory = startMemoryRuntime(ctx, safeConfig);
        return () => {
          if (disposed) return undefined;
          disposed = true;
          const fn = disposeMemory;
          disposeMemory = null;
          if (typeof fn === 'function') {
            return fn();
          }
          if (typeof fn?.dispose === 'function') {
            return fn.dispose();
          }
          return undefined;
        };
      };

      if (typeof ctx?.effect === 'function') {
        ctx.effect(installProbeOnce, 'tiangong-dsh: probe rpc');
        ctx.effect(installMemoryOnce, 'tiangong-dsh: memory runtime');
        return undefined;
      }

      const disposeProbe = installProbeOnce();
      let disposeMemory;
      try {
        disposeMemory = installMemoryOnce();
      } catch (err) {
        try {
          disposeProbe();
        } catch {
          // ignore rollback error
        }
        throw err;
      }

      let disposedAll = false;
      let disposePromise = null;
      return () => {
        if (disposedAll) return disposePromise;
        disposedAll = true;
        let memResult;
        try {
          memResult = disposeMemory();
        } finally {
          disposeProbe();
        }
        if (memResult && typeof memResult.then === 'function') {
          disposePromise = memResult.catch(() => {});
          return disposePromise;
        }
        return undefined;
      };
    },
  });
}

/**
 * DSH Cordis Host 插件标准启动入口。
 * @param {object} ctx
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  return createTiangongHostPlugin().apply(ctx, config);
}
