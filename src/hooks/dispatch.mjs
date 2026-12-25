/**
 * 龙骑士（Dragon Rider）统一钩子调度入口
 * - 仅分发龙骑士自身的 PreToolUse / PreInvocation / Stop，与原版天工零冲突并行
 * - 派工 Hook 永不触发 CLI 或网关网络请求；本机可信网关激活或未确认时跳过原生目录 HTTP 刷新
 * - 全链路 Fail-Open：明确的规则拒绝完整返回宿主；意外异常放行绝不计作路由成功或写入待核验快照
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadSettings, getPluginDataDir } from '../core/settings.mjs';
import { isGatewayConfirmed, projectRouting, readGateway } from '../core/gateway-models.mjs';
import { dragonRiderHookModule } from '../modules/cat-ride-dragon/guard.mjs';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { activation, hookWorkspaces } from '../core/activation.mjs';
import { cachedCatalog, rememberCatalog, refreshCatalog } from '../core/host-catalog.mjs';
import { nativeSwarm } from './native-swarm.mjs';

export const REGISTERED_MODULES = Object.freeze([
  nativeSwarm,
  dragonRiderHookModule,
]);

export function defaultHookResult(eventName) {
  return eventName === 'PreToolUse' ? { decision: 'allow' } : {};
}

function isGatewayActiveState(gateway) {
  return Boolean(gateway && (isGatewayConfirmed(gateway) || gateway.sourceStatus === 'unconfirmed'));
}

function sanitizeOutboundOverwrite(overwrite) {
  try {
    const checked = redactCredentialsDeep(overwrite);
    const rawJson = JSON.stringify(overwrite);
    if (!checked.failed && !checked.count && rawJson && JSON.stringify(checked.value) === rawJson) {
      return JSON.parse(rawJson);
    }
  } catch {
    // Non-serializable or tainted overwrite is safely dropped.
  }
  return undefined;
}

function mergeHookResults(eventName, results, prepareInjection) {
  if (!results.length) return defaultHookResult(eventName);
  if (eventName === 'PreToolUse') {
    let decision = '';
    let overwrite;
    const reasons = [];
    for (const r of results) {
      if (!r || typeof r !== 'object') continue;
      if (r.overwrite && typeof r.overwrite === 'object' && !Array.isArray(r.overwrite)) {
        overwrite = { ...overwrite, ...r.overwrite };
      }
      if (r.reason) reasons.push(redactCredentialText(r.reason));
      if (r.decision === 'deny') {
        return { decision: 'deny', ...(reasons.length ? { reason: reasons.join('\n') } : {}) };
      }
      if (r.decision === 'force_ask') {
        decision = 'force_ask';
      } else if (r.decision === 'ask' && decision !== 'force_ask') {
        decision = 'ask';
      } else if (r.decision === 'allow' && !decision) {
        decision = 'allow';
      }
    }
    const out = { decision: decision || 'allow' };
    if (overwrite) {
      const cleanOverwrite = sanitizeOutboundOverwrite(overwrite);
      if (cleanOverwrite) out.overwrite = cleanOverwrite;
    }
    if (reasons.length) out.reason = reasons.join('\n');
    return out;
  }

  if (eventName === 'PreInvocation') {
    const injectSteps = [];
    for (const r of results) {
      if (!r || typeof r !== 'object') continue;
      if (Array.isArray(r.injectSteps)) injectSteps.push(...r.injectSteps);
    }
    return injectSteps.length ? { injectSteps: injectSteps.map(prepareInjection) } : {};
  }

  if (eventName === 'Stop') {
    for (const r of results) {
      if (r && r.decision === 'continue') {
        return { decision: 'continue', ...(r.reason ? { reason: redactCredentialText(r.reason) } : {}) };
      }
    }
    return {};
  }

  return {};
}

/**
 * 纯函数式钩子分发入口（便于单测与 CLI 复用）
 */
export function dispatchHookEvent(eventName, payload, options = {}) {
  try {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const dataDir = getPluginDataDir(options.dataDir);
    const rawSettings = options.settings || loadSettings({ dataDir, project: false });
    const roots = hookWorkspaces(safePayload, dataDir);
    const gate = activation({ settings: rawSettings, roots, env: options.env, configDir: options.configDir });
    if (!rawSettings.enabled || !gate.active) return defaultHookResult(eventName);

    const gatewayOptions = options.gatewayOptions ?? (options.env ? { env: options.env } : undefined);
    const gateway = options.gateway !== undefined ? options.gateway : readGateway(gatewayOptions);
    const settings = options.settings
      ? options.settings
      : (isGatewayConfirmed(gateway) ? projectRouting(rawSettings, gateway) : rawSettings);
    const now = options.now ?? Date.now();
    const catalog = options.catalog ?? (safePayload.availableModels
      ? rememberCatalog(safePayload.availableModels, dataDir, now) : cachedCatalog(dataDir, now));

    const prepared = new WeakSet();
    const prepareInjection = (step) => (prepared.has(step) ? step : redactCredentialsDeep(step).value);
    const ctx = {
      prepareSystemMessage(text) {
        const message = Object.freeze({ systemMessage: redactCredentialText(text) });
        const step = Object.freeze({ systemMessage: message });
        prepared.add(step);
        return step;
      },
      settings,
      dataDir,
      appDataDir: options.appDataDir,
      now,
      catalog,
      gateway,
      gatewayOptions,
      deferReceiptRecord: eventName === 'PreToolUse',
    };

    const results = [];
    const completedModules = [];
    for (const mod of options.modules || REGISTERED_MODULES) {
      const handler = mod?.handlers?.[eventName];
      if (typeof handler !== 'function') continue;
      try {
        const res = handler(safePayload, ctx);
        completedModules.push(mod);
        if (res && typeof res === 'object' && Object.keys(res).length > 0) {
          results.push(res);
          if (res.decision === 'deny' || res.terminationBehavior === 'terminate') break;
        }
      } catch {
        // 单模块异常 Fail-Open：绝不计作路由成功或写入待核验快照
      }
    }

    const finalResult = mergeHookResults(eventName, results, prepareInjection);
    if (eventName === 'PreToolUse') {
      for (const mod of completedModules) {
        if (typeof mod?.afterPreToolUseFinal !== 'function') continue;
        try {
          mod.afterPreToolUseFinal(safePayload, finalResult, ctx);
        } catch {
          // 后置记账异常不影响主返回结果
        }
      }
    }
    return finalResult;
  } catch {
    return defaultHookResult(eventName);
  }
}

function readStdinUtf8() {
  return new Promise((resolveStdin) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolveStdin(raw));
    process.stdin.on('error', () => resolveStdin(''));
  });
}

function safeWriteStdout(text) {
  try {
    process.stdout.write(text);
  } catch { /* ignore EPIPE */ }
}

export async function runCli(eventOverride = '', cliOptions = {}) {
  if (!cliOptions.writeStdout) process.stdout.on('error', () => {});
  const writeOut = typeof cliOptions.writeStdout === 'function' ? cliOptions.writeStdout : safeWriteStdout;
  const env = cliOptions.env ?? process.env;
  const cliEventName = eventOverride || process.argv[2] || '';
  try {
    const raw = typeof cliOptions.stdinText === 'string' ? cliOptions.stdinText : await readStdinUtf8();
    let payload = {};
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    const eventName = cliEventName || payload.hookEventName || '';
    const gatewayOptions = cliOptions.gatewayOptions ?? (cliOptions.env ? { env } : undefined);
    let cachedGateway;
    const getGateway = () => {
      if (cachedGateway === undefined) {
        cachedGateway = cliOptions.gateway !== undefined ? cliOptions.gateway : readGateway(gatewayOptions);
      }
      return cachedGateway;
    };
    const toolName = String(payload.toolCall?.name || '').trim().toLowerCase();
    if (env.ANTIGRAVITY_CSRF_TOKEN && !payload.availableModels &&
        (eventName === 'PreInvocation' && /\/swarm\b/i.test(payload.lastUserInput) ||
         eventName === 'PreToolUse' && (toolName === 'swarm' || toolName === 'invoke_subagent'))) {
      const dataDir = getPluginDataDir(cliOptions.dataDir);
      const storedSettings = loadSettings({ dataDir, project: false });
      if (storedSettings.enabled
          && !cachedCatalog(dataDir).length
          && activation({ settings: storedSettings, roots: hookWorkspaces(payload, dataDir), env, configDir: cliOptions.configDir }).active
          && !isGatewayActiveState(getGateway())) {
        const refresher = typeof cliOptions.refreshCatalogFn === 'function' ? cliOptions.refreshCatalogFn : refreshCatalog;
        await refresher(dataDir, { env });
      }
    }
    const result = dispatchHookEvent(eventName, payload, {
      dataDir: cliOptions.dataDir,
      appDataDir: cliOptions.appDataDir,
      env: cliOptions.env,
      configDir: cliOptions.configDir,
      ...(cachedGateway !== undefined
        ? { gateway: cachedGateway }
        : (cliOptions.gateway !== undefined ? { gateway: cliOptions.gateway } : {})),
      gatewayOptions,
      now: cliOptions.now,
    });
    writeOut(`${JSON.stringify(result || defaultHookResult(eventName))}\n`);
  } catch {
    writeOut(`${JSON.stringify(defaultHookResult(cliEventName))}\n`);
  }
}

const isDirectEntry = Boolean(
  process.argv[1]
  && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runCli().catch(() => {
    safeWriteStdout(`${JSON.stringify(defaultHookResult(process.argv[2] || ''))}\n`);
  });
}
