/**
 * 龙骑士（Dragon Rider）统一钩子调度入口
 * - 仅分发龙骑士自身的 PreToolUse / PreInvocation / Stop，与原版天工零冲突并行
 * - 全链路 Fail-Open：任何异常绝不阻断宿主运行，永远在 stdout 输出合法 JSON 并以 0 退出
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadSettings, getPluginDataDir } from '../core/settings.mjs';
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
      const checked = redactCredentialsDeep(overwrite);
      if (!checked.failed && !checked.count && JSON.stringify(checked.value) === JSON.stringify(overwrite)) {
        out.overwrite = overwrite;
      }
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
    const dataDir = getPluginDataDir(options.dataDir);
    const settings = options.settings || loadSettings({ dataDir });
    const roots = hookWorkspaces(payload, dataDir);
    const gate = activation({ settings, roots, env: options.env, configDir: options.configDir });
    if (!settings.enabled || !gate.active) return defaultHookResult(eventName);
    const now = options.now ?? Date.now();
    const catalog = options.catalog ?? (payload.availableModels
      ? rememberCatalog(payload.availableModels, dataDir, now) : cachedCatalog(dataDir, now));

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
    };

    const results = [];
    for (const mod of options.modules || REGISTERED_MODULES) {
      const handler = mod?.handlers?.[eventName];
      if (typeof handler !== 'function') continue;
      try {
        const res = handler(payload || {}, ctx);
        if (res && typeof res === 'object' && Object.keys(res).length > 0) {
          results.push(res);
          if (res.decision === 'deny' || res.terminationBehavior === 'terminate') break;
        }
      } catch {
        // 单模块异常 Fail-Open
      }
    }
    return mergeHookResults(eventName, results, prepareInjection);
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

export async function runCli(eventOverride = '') {
  process.stdout.on('error', () => {});
  const cliEventName = eventOverride || process.argv[2] || '';
  try {
    const raw = await readStdinUtf8();
    let payload = {};
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    const eventName = cliEventName || payload.hookEventName || '';
    if (process.env.ANTIGRAVITY_CSRF_TOKEN && !payload.availableModels &&
        (eventName === 'PreInvocation' && /\/swarm\b/i.test(payload.lastUserInput) ||
         eventName === 'PreToolUse' && ['swarm', 'invoke_subagent'].includes(payload.toolCall?.name))) {
      const dataDir = getPluginDataDir();
      if (!cachedCatalog(dataDir).length && activation({ settings: loadSettings({ dataDir }), roots: hookWorkspaces(payload, dataDir) }).active) {
        await refreshCatalog(dataDir);
      }
    }
    const result = dispatchHookEvent(eventName, payload);
    safeWriteStdout(`${JSON.stringify(result || defaultHookResult(eventName))}\n`);
  } catch {
    safeWriteStdout(`${JSON.stringify(defaultHookResult(cliEventName))}\n`);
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
