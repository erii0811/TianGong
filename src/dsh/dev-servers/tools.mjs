/**
 * 天工 DSH P4 开发服务器模型工具注册层
 * - 通过 ctx.tools.register 注册 5 个工具：
 *   dev_server_list / dev_server_configure / dev_server_start / dev_server_stop / dev_server_logs
 * - 严格遵守 DSH 0.3.0-rc.1 assertToolDefinition 契约：纯对象、受限 JSON Schema 子集、presentCall 卡牌对象、
 *   临时 env 仅内存传递且 presentCall 严禁回显明文值（仅展示键名）、输出与报错全量脱敏、卸载时幂等逆序注销。
 */

import { sessionWorkspaceById } from '../host/workspaces.mjs';
import { remoteWorkspace } from '../shared/workspace.mjs';
import { DEV_SERVER_TOOL_NAMES } from '../shared/constants.mjs';
import {
  redactObjectForOutput,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import {
  DEV_SERVER_ERROR_CODES,
  createDevServerError,
} from './config.mjs';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ENV_MAP_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: {
    oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }],
  },
  description: 'Key-value map of environment variables (primitive string, number, or boolean values).',
});

const DEV_SERVER_STATUS_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'name',
    'command',
    'args',
    'cwd',
    'port',
    'readyUrl',
    'envKeys',
    'dependsOn',
    'source',
    'readOnlySource',
    'status',
    'ready',
    'pid',
    'detectedUrl',
    'startedAt',
    'exitCode',
    'lastError',
  ],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    command: { type: 'string' },
    args: { type: 'array', items: { type: 'string' } },
    cwd: { type: 'string' },
    port: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    readyUrl: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    envKeys: { type: 'array', items: { type: 'string' } },
    dependsOn: { type: 'array', items: { type: 'string' } },
    source: { type: 'string' },
    readOnlySource: { type: 'boolean' },
    status: { type: 'string' },
    ready: { type: 'boolean' },
    pid: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    detectedUrl: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    startedAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    lastError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  },
});

const DETECTED_SERVER_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'name',
    'command',
    'args',
    'cwd',
    'port',
    'readyUrl',
    'envKeys',
    'dependsOn',
    'source',
    'readOnlySource',
  ],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    command: { type: 'string' },
    args: { type: 'array', items: { type: 'string' } },
    cwd: { type: 'string' },
    port: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    readyUrl: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    envKeys: { type: 'array', items: { type: 'string' } },
    dependsOn: { type: 'array', items: { type: 'string' } },
    source: { type: 'string' },
    readOnlySource: { type: 'boolean' },
    framework: { type: 'string' },
    detectedFrom: { type: 'string' },
  },
});

const LOG_LINE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['seq', 'ts', 'stream', 'text'],
  properties: {
    seq: { type: 'integer' },
    ts: { type: 'string' },
    stream: { type: 'string' },
    text: { type: 'string' },
  },
});

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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

function extractPathString(val) {
  if (typeof val === 'string') {
    return stripControlAndBidi(val).trim();
  }
  if (val && typeof val === 'object') {
    for (const key of ['workspaceRoot', 'cwd', 'path', 'root', 'dir', 'directory']) {
      if (typeof val[key] === 'string' && val[key].trim()) {
        return stripControlAndBidi(val[key]).trim();
      }
    }
  }
  return '';
}

function resolveWorkspaceFromExec(ctx, exec, fallbackCtx) {
  const wdService = getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory');
  const session = exec?.agent?.session ?? exec?.session;
  if (!session || typeof session === 'string') {
    const root = sessionWorkspaceById(ctx, session || exec?.sessionId || exec?.agent?.sessionId, fallbackCtx);
    if (root) return root;
  } else if (typeof wdService?.get === 'function') {
    try {
      const direct = extractPathString(wdService.get(session));
      if (direct) return direct;
    } catch {
      // ignore and fall back
    }
  }
  return (
    extractPathString(exec?.cwd)
    || extractPathString(exec?.workspaceRoot)
    || extractPathString(exec?.agent?.cwd)
    || extractPathString(session?.header?.cwd)
    || ''
  );
}

function resolveWorkingDirectoryDefault(ctx, fallbackCtx) {
  const wdService = getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory');
  if (!wdService || typeof wdService !== 'object') return '';
  try {
    const rawDefaultDir = typeof wdService.defaultDirectory === 'function'
      ? wdService.defaultDirectory()
      : wdService.defaultDirectory;
    const defaultDir = extractPathString(rawDefaultDir);
    if (defaultDir) return defaultDir;
  } catch {
    // ignore defaultDirectory probe error
  }
  if (typeof wdService.get === 'function') {
    try {
      const directDefault = extractPathString(wdService.get());
      if (directDefault) return directDefault;
    } catch {
      // ignore zero-arg workingDirectory.get() failure
    }
  }
  return '';
}

function readDefaultWorkspaceRoot(defaultWorkspaceRoot) {
  let rawDefault = '';
  try {
    rawDefault = typeof defaultWorkspaceRoot === 'function'
      ? defaultWorkspaceRoot()
      : defaultWorkspaceRoot;
  } catch {
    rawDefault = '';
  }
  return typeof rawDefault === 'string' ? stripControlAndBidi(rawDefault).trim() : '';
}

function resolveEffectiveWorkspace(ctx, args, exec, defaultWorkspaceRoot, onWorkspaceResolved, fallbackCtx) {
  let fromArgs = '';
  if (args?.workspaceRoot !== undefined) {
    if (typeof args.workspaceRoot !== 'string') {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'workspaceRoot must be a string.');
    }
    // 保留控制符/Bidi 给下游路径与凭据校验拦截，防止剥离后隐蔽绕过
    fromArgs = args.workspaceRoot.trim();
    if (!fromArgs) throw createDevServerError(DEV_SERVER_ERROR_CODES.WORKSPACE_REQUIRED, '工作区路径不能为空。');
  }

  if (remoteWorkspace(getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory'), exec)) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, '远程工作区不能操作本地文件。');
  }
  const fromExec = resolveWorkspaceFromExec(ctx, exec, fallbackCtx);
  if (fromExec && typeof onWorkspaceResolved === 'function') {
    try {
      onWorkspaceResolved(fromExec);
    } catch {
      // ignore observer error
    }
  }
  if (fromArgs) return fromArgs;
  if (fromExec) return fromExec;
  const fromDefault = readDefaultWorkspaceRoot(defaultWorkspaceRoot);
  if (fromDefault || typeof defaultWorkspaceRoot === 'function') return fromDefault;
  return resolveWorkingDirectoryDefault(ctx, fallbackCtx);
}

function requireSupervisor(supervisor) {
  if (!supervisor || typeof supervisor !== 'object') {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Dev server supervisor is unavailable.');
  }
  return supervisor;
}

function assertArgsRecordOrEmpty(args, toolName) {
  if (args === undefined || args === null) return {};
  if (!isPlainRecord(args)) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `${toolName} arguments must be an object.`);
  }
  return args;
}

function makeAbortError(message = 'Operation cancelled.') {
  const err = new Error(redactTextForOutput(String(message || 'Operation cancelled.')));
  err.name = 'AbortError';
  err.code = DEV_SERVER_ERROR_CODES.CANCELLED;
  err.details = {};
  return err;
}

function sanitizeThrownError(err) {
  if (err?.name === 'AbortError' || err?.code === DEV_SERVER_ERROR_CODES.CANCELLED) {
    const abortErr = makeAbortError(err instanceof Error ? err.message : String(err || 'Operation cancelled.'));
    if (isPlainRecord(err?.details)) {
      abortErr.details = redactObjectForOutput(err.details);
    }
    return abortErr;
  }
  const code = typeof err?.code === 'string' && err.code ? err.code : DEV_SERVER_ERROR_CODES.VALIDATION;
  const rawMessage = err instanceof Error ? err.message : String(err || 'Dev server operation failed.');
  return createDevServerError(code, rawMessage, isPlainRecord(err?.details) ? err.details : {});
}

function clipRedacted(text, maxChars) {
  const safe = redactTextForOutput(text).replace(/\s+/g, ' ').trim();
  return Array.from(safe).slice(0, maxChars).join('');
}

function extractSafeEnvKeys(rawEnv) {
  if (!isPlainRecord(rawEnv)) return [];
  return Object.keys(rawEnv)
    .filter((k) => !FORBIDDEN_KEYS.has(k))
    .map((k) => redactTextForOutput(String(k)));
}

function sanitizeServerInputForPresentCall(rawServer) {
  if (!isPlainRecord(rawServer)) return rawServer;
  const copy = {};
  for (const [k, v] of Object.entries(rawServer)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (k === 'env') {
      copy.envKeys = extractSafeEnvKeys(v);
      continue;
    }
    copy[k] = v;
  }
  return copy;
}

function sanitizeArgsForPresentCall(args, { stripTopLevelEnv = false, stripServerEnv = false } = {}) {
  if (!isPlainRecord(args)) return args;
  const copy = {};
  for (const [k, v] of Object.entries(args)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (stripTopLevelEnv && k === 'env') {
      copy.envKeys = extractSafeEnvKeys(v);
      continue;
    }
    if (stripServerEnv && k === 'server') {
      copy.server = sanitizeServerInputForPresentCall(v);
      continue;
    }
    copy[k] = v;
  }
  return copy;
}

function makePresentCall(title, args) {
  return {
    card: 'generic',
    title: redactTextForOutput(title),
    kind: 'other',
    rawInput: redactObjectForOutput(args),
  };
}

function makeTextOutput(text) {
  return [{ type: 'text', text: redactTextForOutput(text) }];
}

function toStringList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => redactTextForOutput(String(item ?? '')));
}

function toNullableInt(val) {
  return typeof val === 'number' && Number.isInteger(val) ? val : null;
}

function toNullableRedactedString(val) {
  return typeof val === 'string' && val.length > 0 ? redactTextForOutput(val) : null;
}

function toServerStatusDto(raw) {
  const safe = redactObjectForOutput(isPlainRecord(raw) ? raw : {});
  const id = redactTextForOutput(String(safe.id ?? ''));
  return {
    id,
    name: redactTextForOutput(String(safe.name ?? id)),
    command: redactTextForOutput(String(safe.command ?? '')),
    args: toStringList(safe.args),
    cwd: redactTextForOutput(String(safe.cwd ?? '.')),
    port: toNullableInt(safe.port),
    readyUrl: toNullableRedactedString(safe.readyUrl),
    envKeys: toStringList(safe.envKeys),
    dependsOn: toStringList(safe.dependsOn),
    source: redactTextForOutput(String(safe.source || 'dsh')),
    readOnlySource: Boolean(safe.readOnlySource),
    status: redactTextForOutput(String(safe.status || 'stopped')),
    ready: safe.status === 'running' && safe.ready === true,
    pid: toNullableInt(safe.pid),
    detectedUrl: toNullableRedactedString(safe.detectedUrl),
    startedAt: toNullableRedactedString(safe.startedAt),
    exitCode: toNullableInt(safe.exitCode),
    lastError: toNullableRedactedString(safe.lastError),
  };
}

function toDetectedServerDto(raw) {
  const safe = redactObjectForOutput(isPlainRecord(raw) ? raw : {});
  const id = redactTextForOutput(String(safe.id ?? ''));
  const dto = {
    id,
    name: redactTextForOutput(String(safe.name ?? id)),
    command: redactTextForOutput(String(safe.command ?? '')),
    args: toStringList(safe.args),
    cwd: redactTextForOutput(String(safe.cwd ?? '.')),
    port: toNullableInt(safe.port),
    readyUrl: toNullableRedactedString(safe.readyUrl),
    envKeys: toStringList(safe.envKeys),
    dependsOn: toStringList(safe.dependsOn),
    source: redactTextForOutput(String(safe.source || 'detected')),
    readOnlySource: Boolean(safe.readOnlySource),
  };
  if (typeof safe.framework === 'string' && safe.framework) {
    dto.framework = redactTextForOutput(safe.framework);
  }
  if (typeof safe.detectedFrom === 'string' && safe.detectedFrom) {
    dto.detectedFrom = redactTextForOutput(safe.detectedFrom);
  }
  return dto;
}

function toLogLineDto(raw) {
  const safe = redactObjectForOutput(isPlainRecord(raw) ? raw : {});
  return {
    seq: Number.isInteger(safe.seq) ? safe.seq : 0,
    ts: redactTextForOutput(String(safe.ts ?? '')),
    stream: redactTextForOutput(String(safe.stream || 'stdout')),
    text: redactTextForOutput(String(safe.text ?? '')),
  };
}

function assertPositiveNumberIfDefined(raw, fieldName) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `${fieldName} must be a positive number.`);
  }
  return raw;
}

function assertNonNegativeIntIfDefined(raw, fieldName) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `${fieldName} must be a non-negative integer.`);
  }
  return raw;
}

function formatServerSummaryLine(srv) {
  const parts = [`${srv.id} [${srv.status}]`, `source=${srv.source}`];
  if (srv.readOnlySource) parts.push('read-only');
  if (srv.status === 'running') parts.push(srv.ready ? 'ready=yes' : 'ready=no');
  if (srv.port !== null) parts.push(`port=${srv.port}`);
  if (srv.pid !== null) parts.push(`pid=${srv.pid}`);
  const url = srv.detectedUrl || srv.readyUrl;
  if (url) parts.push(`url=${url}`);
  if (srv.lastError) parts.push(`error=${srv.lastError}`);
  return `- ${parts.join(', ')}`;
}

/**
 * 构造符合 DSH 0.3.0-rc.1 assertToolDefinition 契约的 5 个开发服务器工具定义。
 * @param {{ ctx?: object, fallbackCtx?: object, supervisor?: object, defaultWorkspaceRoot?: string | (() => string), onWorkspaceResolved?: Function, logger?: object }} [options]
 */
export function createDevServerToolDefinitions({
  ctx,
  fallbackCtx,
  supervisor,
  defaultWorkspaceRoot = '',
  onWorkspaceResolved,
  logger: _logger,
} = {}) {
  const listDef = {
    name: DEV_SERVER_TOOL_NAMES[0], // dev_server_list
    host: 'independent',
    description:
      'List configured workspace dev servers (from .tiangong-dsh/launch.json and read-only .tiangong/launch.json) with runtime status, and optionally include read-only auto-detected candidates.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
        includeDetected: {
          type: 'boolean',
          default: false,
          description: 'Include read-only auto-detected server candidates from package.json or Python manifests.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['workspaceRoot', 'configPath', 'legacyConfigPath', 'servers', 'detected'],
        properties: {
          workspaceRoot: { type: 'string' },
          configPath: { type: 'string' },
          legacyConfigPath: { type: 'string' },
          servers: { type: 'array', items: DEV_SERVER_STATUS_SCHEMA },
          detected: { type: 'array', items: DETECTED_SERVER_SCHEMA },
        },
      },
      render(_args, value) {
        const servers = Array.isArray(value?.servers) ? value.servers : [];
        const detected = Array.isArray(value?.detected) ? value.detected : [];
        const lines = [];
        if (servers.length === 0) {
          lines.push('No configured dev servers.');
        } else {
          lines.push(`Configured dev servers (${servers.length}):`);
          for (const srv of servers) {
            lines.push(formatServerSummaryLine(srv));
          }
        }
        if (detected.length > 0) {
          lines.push(`Detected candidates (${detected.length}):`);
          for (const cand of detected) {
            const cmdLine = [cand.command, ...(cand.args || [])].filter(Boolean).join(' ');
            const portPart = cand.port !== null ? `, port=${cand.port}` : '';
            lines.push(`- ${cand.id} (${cmdLine}${portPart}, from=${cand.detectedFrom || 'auto'})`);
          }
        }
        return makeTextOutput(lines.join('\n'));
      },
    },
    presentCall(args) {
      const suffix = args?.includeDetected ? ' (with auto-detect)' : '';
      return makePresentCall(`List dev servers${suffix}`, sanitizeArgsForPresentCall(args));
    },
    async execute(args, exec) {
      try {
        const cleanArgs = assertArgsRecordOrEmpty(args, 'dev_server_list');
        const svc = requireSupervisor(supervisor);
        const workspaceRoot = resolveEffectiveWorkspace(
          ctx,
          cleanArgs,
          exec,
          defaultWorkspaceRoot,
          onWorkspaceResolved,
          fallbackCtx,
        );
        const res = await svc.list(workspaceRoot, {
          includeDetected: Boolean(cleanArgs.includeDetected),
        });
        return {
          workspaceRoot: redactTextForOutput(String(res?.workspaceRoot ?? workspaceRoot)),
          configPath: redactTextForOutput(String(res?.configPath ?? '')),
          legacyConfigPath: redactTextForOutput(String(res?.legacyConfigPath ?? '')),
          servers: (Array.isArray(res?.servers) ? res.servers : []).map(toServerStatusDto),
          detected: (Array.isArray(res?.detected) ? res.detected : []).map(toDetectedServerDto),
        };
      } catch (err) {
        throw sanitizeThrownError(err);
      }
    },
  };

  const configureDef = {
    name: DEV_SERVER_TOOL_NAMES[1], // dev_server_configure
    host: 'independent',
    description:
      'Create, update, or delete a dev server configuration in <workspace>/.tiangong-dsh/launch.json. Never modifies read-only .tiangong/launch.json and rejects plaintext credentials.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
        action: {
          type: 'string',
          enum: ['upsert', 'delete'],
          default: 'upsert',
          description: 'Configuration action: "upsert" (default) or "delete".',
        },
        id: {
          type: 'string',
          description: 'Server ID (required for delete, or optional fallback id for upsert).',
        },
        server: {
          type: 'object',
          additionalProperties: false,
          required: ['command'],
          description: 'Dev server specification for upsert.',
          properties: {
            id: { type: 'string', description: 'Unique server ID.' },
            name: { type: 'string', description: 'Display name.' },
            command: { type: 'string', description: 'Executable or script runner command.' },
            args: {
              type: 'array',
              items: { type: 'string' },
              description: 'Command arguments.',
            },
            cwd: {
              type: 'string',
              description: 'Working directory inside workspaceRoot (defaults to ".").',
            },
            port: {
              type: 'integer',
              description: 'Expected local TCP port (1-65535).',
            },
            readyUrl: {
              type: 'string',
              description: 'Loopback HTTP/HTTPS readiness probe URL.',
            },
            env: ENV_MAP_SCHEMA,
            dependsOn: {
              type: 'array',
              items: { type: 'string' },
              description: 'IDs of dependency dev servers to start first.',
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'workspaceRoot', 'configPath', 'server', 'deletedId', 'servers'],
        properties: {
          action: { type: 'string', enum: ['upsert', 'delete'] },
          workspaceRoot: { type: 'string' },
          configPath: { type: 'string' },
          server: { oneOf: [DEV_SERVER_STATUS_SCHEMA, { type: 'null' }] },
          deletedId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          servers: { type: 'array', items: DEV_SERVER_STATUS_SCHEMA },
        },
      },
      render(_args, value) {
        if (value?.action === 'delete') {
          return makeTextOutput(`Deleted dev server "${value?.deletedId || ''}" from ${value?.configPath || '.tiangong-dsh/launch.json'}.`);
        }
        const srv = value?.server || {};
        return makeTextOutput(
          `Saved dev server "${srv.id || ''}" (${srv.command || ''}${srv.port !== null && srv.port !== undefined ? `, port=${srv.port}` : ''}) to ${value?.configPath || '.tiangong-dsh/launch.json'}.`,
        );
      },
    },
    presentCall(args) {
      const action = typeof args?.action === 'string' && args.action.trim().toLowerCase() === 'delete'
        ? 'delete'
        : 'upsert';
      const targetId = typeof args?.id === 'string' && args.id.trim()
        ? clipRedacted(args.id, 60)
        : (typeof args?.server?.id === 'string' && args.server.id.trim()
          ? clipRedacted(args.server.id, 60)
          : (typeof args?.server?.name === 'string' && args.server.name.trim()
            ? clipRedacted(args.server.name, 60)
            : 'dev server'));
      const verb = action === 'delete' ? 'Delete' : 'Configure';
      return makePresentCall(
        `${verb} dev server ${targetId}`,
        sanitizeArgsForPresentCall(args, { stripServerEnv: true }),
      );
    },
    async execute(args, exec) {
      try {
        const cleanArgs = assertArgsRecordOrEmpty(args, 'dev_server_configure');
        const svc = requireSupervisor(supervisor);
        if (cleanArgs.action !== undefined && cleanArgs.action !== null && typeof cleanArgs.action !== 'string') {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'action must be "upsert" or "delete".');
        }
        if (cleanArgs.id !== undefined && cleanArgs.id !== null && typeof cleanArgs.id !== 'string') {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'id must be a string.');
        }
        const actionNormalized = typeof cleanArgs.action === 'string'
          ? cleanArgs.action.trim().toLowerCase()
          : 'upsert';
        if (actionNormalized !== 'upsert' && actionNormalized !== 'delete') {
          throw createDevServerError(
            DEV_SERVER_ERROR_CODES.VALIDATION,
            `Unsupported configure action "${actionNormalized}". Allowed: upsert, delete.`,
          );
        }

        const workspaceRoot = resolveEffectiveWorkspace(
          ctx,
          cleanArgs,
          exec,
          defaultWorkspaceRoot,
          onWorkspaceResolved,
          fallbackCtx,
        );
        const res = await svc.configure(workspaceRoot, {
          action: actionNormalized,
          id: cleanArgs.id,
          server: cleanArgs.server,
        });
        return {
          action: actionNormalized,
          workspaceRoot: redactTextForOutput(String(res?.workspaceRoot ?? workspaceRoot)),
          configPath: redactTextForOutput(String(res?.configPath ?? '')),
          server: res?.server ? toServerStatusDto(res.server) : null,
          deletedId: typeof res?.deletedId === 'string' ? redactTextForOutput(res.deletedId) : null,
          servers: (Array.isArray(res?.servers) ? res.servers : []).map(toServerStatusDto),
        };
      } catch (err) {
        throw sanitizeThrownError(err);
      }
    },
  };

  const startDef = {
    name: DEV_SERVER_TOOL_NAMES[2], // dev_server_start
    host: 'independent',
    description:
      'Start a configured dev server (along with any dependsOn dependencies in topological order) and wait for loopback port/HTTP readiness. Transient env is passed in memory only and never persisted.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
        id: {
          type: 'string',
          description: 'Dev server ID to start.',
        },
        env: {
          ...ENV_MAP_SCHEMA,
          description: 'Optional transient environment variables passed in memory to the child process only (never written to disk and never echoed in UI presentation).',
        },
        timeoutMs: {
          type: 'integer',
          default: 15000,
          description: 'Readiness timeout in milliseconds (200-120000).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['server', 'startedDependencies', 'ready', 'url'],
        properties: {
          server: DEV_SERVER_STATUS_SCHEMA,
          startedDependencies: { type: 'array', items: { type: 'string' } },
          ready: { type: 'boolean' },
          url: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
      render(_args, value) {
        const srv = value?.server || {};
        const deps = Array.isArray(value?.startedDependencies) && value.startedDependencies.length > 0
          ? `, dependenciesStarted=[${value.startedDependencies.join(', ')}]`
          : '';
        const pidPart = srv.pid !== null && srv.pid !== undefined ? `, pid=${srv.pid}` : '';
        const urlPart = value?.url ? `, url=${value.url}` : '';
        return makeTextOutput(
          `Dev server "${srv.id || ''}" status=${srv.status || 'unknown'}, ready=${value?.ready ? 'yes' : 'no'}${pidPart}${urlPart}${deps}.`,
        );
      },
    },
    presentCall(args) {
      const target = typeof args?.id === 'string' && args.id.trim()
        ? clipRedacted(args.id, 60)
        : 'dev server';
      const envKeys = extractSafeEnvKeys(args?.env);
      const envNote = envKeys.length > 0
        ? ` (env keys: ${clipRedacted(envKeys.join(', '), 80)})`
        : '';
      // 严禁在 presentCall 中回显任何 env 明文值，仅展示键名
      return makePresentCall(
        `Start dev server ${target}${envNote}`,
        sanitizeArgsForPresentCall(args, { stripTopLevelEnv: true }),
      );
    },
    async execute(args, exec) {
      try {
        const cleanArgs = assertArgsRecordOrEmpty(args, 'dev_server_start');
        const signal = exec?.signal ?? exec?.abortSignal;
        if (signal?.aborted) {
          throw makeAbortError();
        }
        const svc = requireSupervisor(supervisor);
        const timeoutMs = assertPositiveNumberIfDefined(cleanArgs.timeoutMs, 'timeoutMs');
        const workspaceRoot = resolveEffectiveWorkspace(
          ctx,
          cleanArgs,
          exec,
          defaultWorkspaceRoot,
          onWorkspaceResolved,
          fallbackCtx,
        );
        const res = await svc.start(workspaceRoot, cleanArgs.id, {
          env: cleanArgs.env,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) {
          throw makeAbortError();
        }
        return {
          server: toServerStatusDto(res?.server),
          startedDependencies: toStringList(res?.startedDependencies),
          ready: Boolean(res?.ready),
          url: toNullableRedactedString(res?.url),
        };
      } catch (err) {
        throw sanitizeThrownError(err);
      }
    },
  };

  const stopDef = {
    name: DEV_SERVER_TOOL_NAMES[3], // dev_server_stop
    host: 'independent',
    description: 'Stop a running dev server process tree.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
        id: {
          type: 'string',
          description: 'Dev server ID to stop.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['server', 'stopped'],
        properties: {
          server: DEV_SERVER_STATUS_SCHEMA,
          stopped: { type: 'boolean' },
        },
      },
      render(_args, value) {
        const srv = value?.server || {};
        return makeTextOutput(
          `Stopped dev server "${srv.id || ''}" (stopped=${value?.stopped ? 'yes' : 'no'}, status=${srv.status || 'stopped'}).`,
        );
      },
    },
    presentCall(args) {
      const target = typeof args?.id === 'string' && args.id.trim()
        ? clipRedacted(args.id, 60)
        : 'dev server';
      return makePresentCall(`Stop dev server ${target}`, sanitizeArgsForPresentCall(args));
    },
    async execute(args, exec) {
      try {
        const cleanArgs = assertArgsRecordOrEmpty(args, 'dev_server_stop');
        const svc = requireSupervisor(supervisor);
        const workspaceRoot = resolveEffectiveWorkspace(
          ctx,
          cleanArgs,
          exec,
          defaultWorkspaceRoot,
          onWorkspaceResolved,
          fallbackCtx,
        );
        const res = await svc.stop(workspaceRoot, cleanArgs.id);
        return {
          server: toServerStatusDto(res?.server),
          stopped: Boolean(res?.stopped),
        };
      } catch (err) {
        throw sanitizeThrownError(err);
      }
    },
  };

  const logsDef = {
    name: DEV_SERVER_TOOL_NAMES[4], // dev_server_logs
    host: 'independent',
    description: 'Read redacted stdout/stderr ring-buffer logs for a dev server, with optional tail count and substring query.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
        id: {
          type: 'string',
          description: 'Dev server ID.',
        },
        tail: {
          type: 'integer',
          default: 100,
          description: 'Maximum trailing lines to return (0-500).',
        },
        query: {
          type: 'string',
          default: '',
          description: 'Optional case-insensitive substring filter.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'status', 'totalLines', 'lines'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string' },
          totalLines: { type: 'integer' },
          lines: { type: 'array', items: LOG_LINE_SCHEMA },
        },
      },
      render(_args, value) {
        const lines = Array.isArray(value?.lines) ? value.lines : [];
        if (lines.length === 0) {
          return makeTextOutput(
            `No matching logs for dev server "${value?.id || ''}" (status=${value?.status || 'stopped'}, totalLines=${value?.totalLines ?? 0}).`,
          );
        }
        const formatted = lines.map((line) => {
          const ts = line.ts ? `[${line.ts}] ` : '';
          return `${ts}[${line.stream || 'stdout'}] ${line.text || ''}`;
        });
        return makeTextOutput(
          `Logs for "${value?.id || ''}" (${lines.length}/${value?.totalLines ?? lines.length} lines, status=${value?.status || 'stopped'}):\n${formatted.join('\n')}`,
        );
      },
    },
    presentCall(args) {
      const target = typeof args?.id === 'string' && args.id.trim()
        ? clipRedacted(args.id, 60)
        : 'dev server';
      const queryClipped = typeof args?.query === 'string' ? clipRedacted(args.query, 40) : '';
      const suffix = queryClipped ? ` (query: ${queryClipped})` : '';
      return makePresentCall(`Read logs for ${target}${suffix}`, sanitizeArgsForPresentCall(args));
    },
    async execute(args, exec) {
      try {
        const cleanArgs = assertArgsRecordOrEmpty(args, 'dev_server_logs');
        const svc = requireSupervisor(supervisor);
        const tail = assertNonNegativeIntIfDefined(cleanArgs.tail, 'tail');
        if (cleanArgs.query !== undefined && cleanArgs.query !== null && typeof cleanArgs.query !== 'string') {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'query must be a string.');
        }
        const workspaceRoot = resolveEffectiveWorkspace(
          ctx,
          cleanArgs,
          exec,
          defaultWorkspaceRoot,
          onWorkspaceResolved,
          fallbackCtx,
        );
        const res = await svc.logs(workspaceRoot, cleanArgs.id, {
          ...(tail !== undefined ? { tail } : {}),
          ...(cleanArgs.query !== undefined && cleanArgs.query !== null ? { query: cleanArgs.query } : {}),
        });
        return {
          id: redactTextForOutput(String(res?.id ?? cleanArgs.id ?? '')),
          status: redactTextForOutput(String(res?.status || 'stopped')),
          totalLines: Number.isInteger(res?.totalLines) ? res.totalLines : 0,
          lines: (Array.isArray(res?.lines) ? res.lines : []).map(toLogLineDto),
        };
      } catch (err) {
        throw sanitizeThrownError(err);
      }
    },
  };

  return [
    listDef,
    configureDef,
    startDef,
    stopDef,
    logsDef,
  ];
}

function isToolAlreadyRegistered(toolsService, toolName) {
  try {
    if (typeof toolsService.registered === 'function' && toolsService.registered(toolName)) {
      return true;
    }
    if (typeof toolsService.get === 'function' && toolsService.get(toolName)) {
      return true;
    }
    if (typeof toolsService.listTools === 'function') {
      const list = toolsService.listTools();
      if (Array.isArray(list)) {
        return list.some((item) => (typeof item === 'string' ? item === toolName : item?.name === toolName));
      }
      if (list instanceof Set || list instanceof Map) {
        return list.has(toolName);
      }
      if (list && typeof list[Symbol.iterator] === 'function') {
        for (const item of list) {
          if ((typeof item === 'string' ? item : item?.name) === toolName) return true;
        }
      }
    }
  } catch {
    // 冲突检测异常时放行注册，由 tools.register 自行决定
  }
  return false;
}

/**
 * 向 DSH ctx.tools 注册 5 个开发服务器工具；若已有同名工具则记录告警并跳过。
 * 返回幂等清理函数，卸载时逆序注销全部已注册工具。
 */
export function installDevServerTools(
  ctx,
  { supervisor, defaultWorkspaceRoot = '', onWorkspaceResolved, fallbackCtx, logger } = {},
) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-dev-servers-tools') : ctx?.logger);
  const toolsService = getService(ctx, 'tools');

  if (!toolsService || typeof toolsService.register !== 'function') {
    activeLogger?.warn?.('[tiangong-dev-servers-tools] DSH tools service is unavailable; skipping dev server tool registration.');
    return () => {};
  }

  const definitions = createDevServerToolDefinitions({
    ctx,
    fallbackCtx,
    supervisor,
    defaultWorkspaceRoot,
    onWorkspaceResolved,
    logger: activeLogger,
  });

  const disposers = [];

  for (const def of definitions) {
    if (isToolAlreadyRegistered(toolsService, def.name)) {
      activeLogger?.warn?.(`[tiangong-dev-servers-tools] Tool "${def.name}" is already registered; skipping conflict.`);
      continue;
    }

    try {
      const cleanup = toolsService.register(def);
      disposers.push(() => {
        if (typeof cleanup === 'function') {
          cleanup();
        } else if (typeof cleanup?.dispose === 'function') {
          cleanup.dispose();
        } else if (typeof toolsService.unregister === 'function') {
          toolsService.unregister(def.name);
        }
      });
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-dev-servers-tools] Failed to register tool "${def.name}": ${err?.message ?? err}`);
    }
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        fn();
      } catch {
        // 卸载清理尽力而为，不阻断后续工具注销
      }
    }
  };
}
