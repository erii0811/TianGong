/**
 * 天工 DSH Host 健康探针 RPC（M0）
 * - 通过公共 /api/tiangong-dsh/probe 载体暴露 probe.status 与 probe.ping 方法。
 * - probe.ping 复用上游 privacy-redact 对 echo 脱敏，防止调试回显泄露明文凭据。
 */

import {
  PACKAGE_NAME,
  PLUGIN_ID,
  PLUGIN_VERSION,
  RPC_CHANNELS,
  UPSTREAM_MODULES_COUNT,
  USAGE_PROJECTION_VERSION,
} from '../shared/constants.mjs';
import { redactTextForOutput } from '../memory/types.mjs';
import { registerTiangongRpc } from './carrier.mjs';

const MAX_PROBE_ECHO_CHARS = 4096;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export const DSH_PROBE_SERVICES = Object.freeze([
  'connection',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'sessionProjectionCache',
  'storageDomain',
  'sessions',
  'agents',
  'sessionQuery',
  'deepseekAccount',
]);

export { UPSTREAM_MODULES_COUNT };

function hasDshService(ctx, key) {
  try {
    return Boolean(typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]);
  } catch {
    return false;
  }
}

function collectDshServices(ctx) {
  const dshServices = {};
  for (const key of DSH_PROBE_SERVICES) {
    dshServices[key] = hasDshService(ctx, key);
  }
  return dshServices;
}

function extractEchoText(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return '';
  }
  const raw = payload.echo;
  if (raw === undefined || raw === null) {
    return '';
  }
  if (typeof raw === 'string') {
    return raw;
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') {
    return String(raw);
  }
  try {
    return JSON.stringify(raw) ?? '';
  } catch {
    return String(raw);
  }
}

/**
 * 创建天工探针 RPC 分发处理器。
 * @param {object} ctx - DSH Host Cordis Context
 * @param {{ packageName?: string, version?: string, pluginId?: string }} [options]
 */
export function createProbeHandler(ctx, options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};

  return async function handleProbeRpc(method, payload, signal) {
    if (signal?.aborted) {
      return {
        ok: false,
        error: {
          code: 'tiangong/cancelled',
          message: 'Probe request cancelled.',
          details: {},
        },
      };
    }

    if (method === 'probe.status') {
      return {
        ok: true,
        value: {
          packageName: safeOptions.packageName ?? PACKAGE_NAME,
          version: safeOptions.version ?? PLUGIN_VERSION,
          pluginId: safeOptions.pluginId ?? PLUGIN_ID,
          nodeVersion: process.versions.node,
          dshServices: collectDshServices(ctx),
          projectionVersion: USAGE_PROJECTION_VERSION,
          readOnly: safeOptions.isReadOnly?.() ?? false,
          storageBackend: safeOptions.readBackend?.() ?? 'unavailable',
          upstreamModulesCount: UPSTREAM_MODULES_COUNT,
          ready: true,
          timestamp: new Date().toISOString(),
        },
      };
    }

    if (method === 'probe.ping') {
      const boundedEcho = extractEchoText(payload).slice(0, MAX_PROBE_ECHO_CHARS);
      const cutMarkedEcho = boundedEcho.replace(CONTROL_CHARS_RE, '\u200E');
      const redactedEcho = redactTextForOutput(cutMarkedEcho).replace(CONTROL_CHARS_RE, '');
      const cleanEcho = redactedEcho.trim().length > 0 ? redactedEcho : 'pong';
      return {
        ok: true,
        value: {
          pong: true,
          echo: cleanEcho,
          timestamp: new Date().toISOString(),
        },
      };
    }

    const safeMethod = redactTextForOutput(String(method).replace(CONTROL_CHARS_RE, '\u200E')).replace(CONTROL_CHARS_RE, '');
    return {
      ok: false,
      error: {
        code: 'tiangong/unknown-method',
        message: `Unknown probe RPC method: ${safeMethod}`,
        details: { method: safeMethod },
      },
    };
  };
}

/**
 * 在 DSH Host 上挂载 /api/tiangong-dsh/probe 路由，返回清理函数。
 * @param {object} ctx - DSH Host Cordis Context
 * @param {object} [options]
 */
export function installProbeRpc(ctx, options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const handler = createProbeHandler(ctx, safeOptions);
  return registerTiangongRpc(ctx, RPC_CHANNELS.probe, handler, safeOptions);
}
