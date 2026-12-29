/**
 * 天工 DSH Host 插件入口（M0 探针 + M1 记忆运行时 + M2 用量引擎 + M3 围栏与检索/余额 + M4 开发服务器）
 * - 遵循 DSH Cordis 标准插件契约：仅声明最小必需注入 ['connection']，其余可选服务按需 via ctx.get 读取。
 * - 第一个 ctx.effect 保留 M0 探针 RPC（tiangong-dsh: probe rpc），保证 M0 重跑隔离兼容；
 * - 第二个 ctx.effect 挂载 M1–M4 运行时（Store + MemoryService + UsageAggregator + BalanceService +
 *   DevServerSupervisor + /memory & /settings & /usage & /dev-servers RPC + 10 工具 + systemPrompt.section +
 *   提醒/纠偏/安全围栏 + tiangongUsage 投影）。
 */

import { remoteWorkspace } from '../shared/workspace.mjs';
import { HOST_PLUGIN_NAME, PLUGIN_VERSION } from '../shared/constants.mjs';
import { rpcBusy } from '../rpc/carrier.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { createTiangongStoreController, resolveDshHome } from '../config/store.mjs';
import { createDevServerSupervisor } from '../dev-servers/supervisor.mjs';
import { installDevServerTools } from '../dev-servers/tools.mjs';
import { installCommandRetryHints } from '../guards/command-retry.mjs';
import { createGuardAuditStore } from '../guards/audit-store.mjs';
import { installProtocol, installVerification } from '../guards/verification.mjs';
import { createEngineeringService } from '../engineering/service.mjs';
import { createMaintenance } from '../memory/maintenance.mjs';
import { installIdleMaintenance } from '../memory/idle.mjs';
import { createLearning } from '../memory/learning.mjs';
import { createMemoryReview } from '../memory/review.mjs';
import { createSkillService } from '../skills/service.mjs';
import { installOfficialSkills } from '../skills/official.mjs';
import { installKnowledge } from '../knowledge/tool.mjs';
import { createKnowledgeReview } from '../knowledge/review.mjs';
import { installWorkbenchRpc } from '../rpc/workbench-rpc.mjs';
import { installContext, overviewHints, scopedVerification } from '../context/hooks.mjs';
import { withPersonalSearch } from '../context/personal.mjs';
import { installSafetyGuards, recheckCommit } from '../guards/safety-guard.mjs';
import { createSessionInputTracker } from '../guards/session-input.mjs';
import { installMemoryPromptSection } from '../memory/injection.mjs';
import { createAssistance } from '../context/assistance.mjs';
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
  }
  return (
    extractPathCandidate(entry?.cwd)
    || extractPathCandidate(entry?.workspaceRoot)
    || extractPathCandidate(entry?.workingDirectory)
    || extractPathCandidate((entry?.session ?? entry)?.header?.cwd)
    || ''
  );
}

function probeActiveSessionWorkspace(ctx) {
  const wdService = getService(ctx, 'workingDirectory');
  const roots = new Set();
  let remote = false;
  const probe = entry => {
    if (remoteWorkspace(wdService, entry)) { remote = true; return ''; }
    return probeWorkspaceFromEntry(wdService, entry);
  };
  const agentsService = getService(ctx, 'agents');
  const sessionsService = getService(ctx, 'sessions');

  if (agentsService && typeof agentsService.list === 'function') {
    try {
      for (const item of toSyncEntries(agentsService.list())) {
        const resolved = probe(item);
        if (resolved) roots.add(resolved);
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
          const resolved = probe(item);
          if (resolved) roots.add(resolved);
        }
      } catch {
        // ignore session list probe error
      }
    }
    for (const single of [sessionsService.current, sessionsService.activeSession]) {
      const resolved = probe(single);
      if (resolved) roots.add(resolved);
    }
  }

  // 多个活跃工作区无法归属于同一面板，必须由请求指定。
  if (remote) return '';
  if (roots.size) return roots.size === 1 ? [...roots][0] : '';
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
    return fn();
  } else if (typeof fn?.dispose === 'function') {
    return fn.dispose();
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
    if (typeof ctx.on === 'function') {
      // 只观察变更通知，不接触账号凭据。热替换服务也必须淘汰旧在途结果。
      disposers.push(ctx.on('credentials/record-updated', balanceService.clearCache));
      disposers.push(ctx.on('deepseek-account/signed-out', balanceService.clearCache));
      disposers.push(ctx.on('internal/service', name => {
        if (name === 'deepseekAccount') balanceService.clearCache();
      }));
    }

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
  // 仅无宿主会话服务的旧环境允许沿用唯一观测值，发现第二个根后永久停止推测。
  const observed = new Set();
  const rememberWorkspaceRoot = (ws) => {
    const valid = extractPathCandidate(ws);
    if (valid && observed.size < 2) observed.add(valid);
  };
  const resolveActiveWorkspaceRoot = () => {
    if (explicitWorkspaceRoot) return explicitWorkspaceRoot;
    if (getService(ctx, 'agents') || getService(ctx, 'sessions')) return probeActiveSessionWorkspace(ctx);
    if (observed.size > 0) return observed.size === 1 ? [...observed][0] : '';
    return probeActiveSessionWorkspace(ctx);
  };

  const store = createTiangongStoreController(ctx, {
    dshHome,
    fallbackFilePath: safeConfig.fallbackFilePath,
    memoryOnly: Boolean(safeConfig.memoryOnly),
    forceJsonFallback: Boolean(safeConfig.forceJsonFallback),
    logger,
  });

  safeConfig.runtimeStatus?.(store);
  const memoryService = createMemoryService({
    ctx,
    store,
    dshHome,
    defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
    logger,
  });

  const devServerSupervisor = createDevServerSupervisor({ logger });
  let auditStore;
  let engineering;
  let review;
  let skills;
  const deferred = [];
  let cleanupFailed = false;
  const closeServices = async () => {
    const results = await Promise.allSettled([...deferred, ...[skills, engineering, review, auditStore, devServerSupervisor]
      .map(async service => service?.dispose?.())]);
    await store.dispose();
    const drained = !cleanupFailed && results.every(item=>item.status==='fulfilled');
    if (!drained) logger?.warn?.('[tiangong] Incomplete runtime cleanup');
    // Transient Cordis notification, never a DSH session event or an authorization.
    try { ctx.emit?.('tiangong-dsh/drain',{drained}); } catch {}
  };

  const disposers = [];
  let disposed = false;

  const rollbackSyncDisposers = () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        const pending = runCleanup(fn);
        if (pending && typeof pending.then==='function') deferred.push(pending);
      } catch {
        cleanupFailed = true;
        // 清理尽力而为，不阻断后续释放
      }
    }
  };

  try {
    const sessionInputTracker = createSessionInputTracker(ctx, { logger });
    disposers.push(() => sessionInputTracker.dispose());
    const common = { store, dshHome, defaultWorkspaceRoot: resolveActiveWorkspaceRoot, logger };
    auditStore = createGuardAuditStore(ctx, {
      dshHome, memoryOnly: Boolean(safeConfig.memoryOnly), forceJsonFallback: Boolean(safeConfig.forceJsonFallback), logger,
    });
    const assistance=createAssistance();
    const maintenance = createMaintenance(common);
    review = createMemoryReview({ctx,...common,memoryService,maintenance,checkSource:(...args)=>engineering.checkSource(...args)});
    const learning = createLearning(ctx,{store,dshHome,review,logger,onStep:(p,s)=>skills?.observe(p,s),
      fence:(session,root)=>engineering.fence(session,root),tracker:sessionInputTracker});
    disposers.push(()=>learning.dispose());
    const commits = new WeakMap();
    engineering = createEngineeringService(ctx, { ...common, liveAuthority:safeConfig.liveAuthority,
      learning, feedback: row => review?.observe(row),
      getActiveTurn: sessionInputTracker.getActiveTurn,
      finalCheck(exec) {
        const previous = commits.get(exec);
        if (!previous) return;
        commits.delete(exec);
        const result = recheckCommit(exec,previous,{ctx,store,defaultWorkspaceRoot:resolveActiveWorkspaceRoot,sessionInputTracker,auditStore,requiresLive:engineering.requiresLive});
        if (!result.approved) throw Object.assign(new Error(result.reason),{code:'tiangong/conflict'});
      },
    });
    skills = createSkillService({ctx,...common,enabled:maintenance.enabled});
    if (typeof ctx.inject === 'function') {
      disposers.push(ctx.inject(['skills'], child => {
        if (disposed) return () => {};
        const cleanup = installOfficialSkills(child, store);
        if (child !== ctx) child.effect?.(() => cleanup);
        return cleanup;
      }));
    } else {
      disposers.push(installOfficialSkills(ctx, store));
    }
    const toolMemory = withPersonalSearch(memoryService, dshHome, store);
    if (typeof ctx.inject === 'function') {
      disposers.push(ctx.inject(['tools'], child => {
        if (disposed) return () => {};
        const cleanup = installKnowledge(child, { store, dshHome, skills, engineering });
        if (child !== ctx) child.effect?.(() => cleanup);
        return cleanup;
      }));
    } else {
      disposers.push(installKnowledge(ctx, { store, dshHome, skills, engineering }));
    }
    const workbench = { ...engineering, async resources(payload,signal) {
      const snapshot = await engineering.resources(payload,signal);
      return { ...snapshot, comparison: {
        version:'2.1.2', commit:'a55a86d6d624c6c08a59580cbed9ca31eb414276',
        changed:['evolution-contract','tiangong-home','workspace-key'],
      } };
    }, async overview(payload, signal) {
      const data = await engineering.overview(payload, signal);
      if (!data.workspaceRoot || disposed || signal?.aborted) return data;
      return { ...data, hints: overviewHints(data.workspaceRoot) };
    }};
    const knowledge=createKnowledgeReview(ctx,{store,dshHome});
    disposers.push(knowledge.dispose);
    disposers.push(installWorkbenchRpc(ctx, { audit: auditStore, engineering: workbench, review, skills, knowledge, isDisposed: () => disposed }));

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
            memoryService: toolMemory, onSaveResult: learning.saveResult,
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
          const promptHandle = installMemoryPromptSection(spCtx, { focused:true,
            store,
            dshHome,
            defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
            onWorkspaceResolved: rememberWorkspaceRoot,
            fallbackCtx: ctx,
            sessionInputTracker,
            logger,
          });
          let stopProtocol;
          try { stopProtocol = installProtocol(spCtx, store); } catch (err) { promptHandle?.dispose?.(); throw err; }
          const cleanup = () => { try { stopProtocol(); } finally { promptHandle?.dispose?.(); } };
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
          memoryService: toolMemory, onSaveResult: learning.saveResult,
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
      const promptHandle = installMemoryPromptSection(ctx, { focused:true,
        store,
        dshHome,
        defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
        onWorkspaceResolved: rememberWorkspaceRoot,
        sessionInputTracker,
        logger,
      });
      disposers.push(() => promptHandle?.dispose?.());
      disposers.push(installProtocol(ctx, store));
    }

    disposers.push(
      installMemoryReminders(ctx, {
        assistance,
        approvedForDelivery: review.approvedForDelivery,
        feedback: row => review?.observe(row),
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

    const verificationTracker = scopedVerification(ctx, sessionInputTracker);
    disposers.push(installIdleMaintenance(ctx,{store,maintenance,logger,skills}));
    disposers.push(installContext(ctx, { store, dshHome, tracker: verificationTracker, audit: auditStore, learning, maintenance, skills, assistance }));
    disposers.push(installVerification(ctx, { store, auditStore, sessionInputTracker: verificationTracker }));
    let safetyReady = false;
    disposers.push(
      installSafetyGuards(ctx, {
        onReady: () => { safetyReady = true; },
        reviewPolicy: engineering.reviewPolicy,
        requiresLive: engineering.requiresLive,
        beforeCommit: args => commits.set(args.exec,args),
        store,
        auditStore,
        defaultWorkspaceRoot: resolveActiveWorkspaceRoot,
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
    // 仅在安装完运行时和围栏后响应本机更新器，永不向会话日志写入事件。
    if (safetyReady && typeof ctx.emit === 'function' && typeof ctx.on === 'function') {
      disposers.push(ctx.on('tiangong-dsh/update-ready', report => {
        if (!disposed) report({ version: PLUGIN_VERSION, busy: rpcBusy(ctx) || devServerSupervisor.busy() });
      }));
    }
  } catch (err) {
    disposed = true;
    rollbackSyncDisposers();
    void closeServices().catch(() => {});
    throw err;
  }

  let disposePromise = null;
  return () => {
    if (disposed) return disposePromise;
    disposed = true;
    rollbackSyncDisposers();
    disposePromise = closeServices().then(() => undefined);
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

      let activeStore;
      const runtimeConfig = { ...safeConfig, runtimeStatus: (store) => { activeStore = store; } };
      const installProbeOnce = () => {
        let disposed = false;
        let disposeProbe = startProbeRpc(ctx, { ...safeConfig, readBackend: () => activeStore?.backend, isReadOnly: () => activeStore?.readOnly === true });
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
        let disposeMemory = startMemoryRuntime(ctx, runtimeConfig);
        return () => {
          if (disposed) return undefined;
          disposed = true;
          const fn = disposeMemory;
          disposeMemory = null;
          activeStore = undefined;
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
