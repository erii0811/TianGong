/**
 * 天工 DSH P4 开发服务器配置解析、读写隔离与安全校验模块
 * - 严格写隔离：所有写删操作仅允许作用于 <workspace>/.tiangong-dsh/launch.json（withFileLockSync + atomicWriteFileSync）
 * - 只读回退合并：同时只读读取 <workspace>/.tiangong/launch.json（若存在且未符号链接逃逸）；同 id 以 .tiangong-dsh 为准
 * - 拒绝删除仅存在于 .tiangong/launch.json 的条目（返回 tiangong/dev-server-readonly-source）
 * - 写入前强制校验凭据（含 Bidi 切点防粘连）与工作区内 cwd 安全边界，对外 DTO 绝不暴露明文 env 值
 */

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DEV_SERVER_CONFIG_REL_PATH,
  LEGACY_DEV_SERVER_CONFIG_REL_PATH,
} from '../shared/constants.mjs';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync,
} from '../../upstream/atomic-fs.mjs';
import { BIDI_CONTROL_RE } from '../../upstream/privacy-redact.mjs';
import { decodeUtf8Text } from '../../upstream/text-file-encoding.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import {
  normalizeWorkspaceRoot,
  realpathWithNearestAncestor,
} from '../../upstream/workspace-key.mjs';
import {
  findCredentialsWithBidiCuts,
  redactObjectForOutput,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import {
  INVALID_READY_URL_CODE,
  assertLoopbackReadyUrl,
  isValidPort,
} from './ports.mjs';

export const DEV_SERVER_ERROR_CODES = Object.freeze({
  SECRET_DETECTED: 'tiangong/secret-detected',
  READ_ONLY_SOURCE: 'tiangong/dev-server-readonly-source',
  PATH_VIOLATION: 'tiangong/path-violation',
  WORKSPACE_REQUIRED: 'tiangong/workspace-required',
  VALIDATION: 'tiangong/dev-server-invalid-argument',
  NOT_FOUND: 'tiangong/dev-server-not-found',
  INVALID_URL: INVALID_READY_URL_CODE,
  DEPENDENCY_CYCLE: 'tiangong/dev-server-dependency-cycle',
  START_FAILED: 'tiangong/dev-server-start-failed',
  CONFIG_UNREADABLE: 'tiangong/dev-server-config-unreadable',
  CANCELLED: 'tiangong/cancelled',
});

const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_ID_CHARS = 64;
const MAX_NAME_CHARS = 120;
const MAX_COMMAND_CHARS = 512;
const MAX_ARGS_COUNT = 128;
const MAX_ARG_CHARS = 2048;
const MAX_ENV_ENTRIES = 128;
const MAX_ENV_KEY_CHARS = 128;
const MAX_ENV_VALUE_CHARS = 4096;
const MAX_DEPENDS_ON = 32;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_SERVER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasBidiChars(value) {
  if (typeof value !== 'string') return false;
  BIDI_CONTROL_RE.lastIndex = 0;
  const hit = BIDI_CONTROL_RE.test(value);
  BIDI_CONTROL_RE.lastIndex = 0;
  return hit;
}

function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 回退标准 realpathSync
    }
  }
  return realpathSync(targetPath);
}

function isRealPathInside(rootReal, targetReal, { allowEqual = false } = {}) {
  const normRoot = process.platform === 'win32' ? resolve(rootReal).toLowerCase() : resolve(rootReal);
  const normTarget = process.platform === 'win32' ? resolve(targetReal).toLowerCase() : resolve(targetReal);
  const rel = relative(normRoot, normTarget);
  if (!rel) return allowEqual;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function createDevServerError(code, message, details = {}) {
  const safeMsg = redactTextForOutput(String(message || 'Dev server operation failed.'));
  const err = new Error(safeMsg);
  err.code = typeof code === 'string' && code ? code : DEV_SERVER_ERROR_CODES.VALIDATION;
  err.details = isPlainRecord(details) ? redactObjectForOutput(details) : {};
  return err;
}

function resolveWorkspaceAnchor(workspaceRoot, { requireExists = false } = {}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.WORKSPACE_REQUIRED, 'Workspace root is required.');
  }
  if (workspaceRoot.includes('\0') || hasBidiChars(workspaceRoot) || unsafeMemoryPath(workspaceRoot)) {
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
      'Workspace root path contains unsafe characters or suspected credentials.',
    );
  }
  const trimmed = workspaceRoot.trim();
  const absCandidate = resolve(trimmed);
  const st = lstatSync(absCandidate, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) {
    if (st.isSymbolicLink()) {
      let targetSt;
      try {
        targetSt = statSync(absCandidate);
      } catch {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.WORKSPACE_REQUIRED, 'Workspace root directory is inaccessible.');
      }
      if (!targetSt.isDirectory()) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Workspace root must be a directory.');
      }
    } else {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Workspace root must be a directory.');
    }
  }

  let normalized;
  try {
    normalized = normalizeWorkspaceRoot(trimmed, {
      collapseWorktree: false,
      requireExists: Boolean(requireExists),
    });
  } catch (err) {
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.WORKSPACE_REQUIRED,
      err?.message || 'Workspace root does not exist or is invalid.',
    );
  }

  const rootAbs = resolve(normalized);
  let realRoot = rootAbs;
  try {
    realRoot = realpathWithNearestAncestor(rootAbs);
  } catch {
    realRoot = rootAbs;
  }

  return { rootAbs, realRoot };
}

/**
 * 解析工作区开发服务器配置路径（DSH 可写路径与只读遗留继承路径）。
 */
export function resolveDevServerConfigPaths(workspaceRoot) {
  const { rootAbs } = resolveWorkspaceAnchor(workspaceRoot, { requireExists: false });
  return {
    workspaceRoot: rootAbs,
    configDir: join(rootAbs, '.tiangong-dsh'),
    configPath: resolve(rootAbs, DEV_SERVER_CONFIG_REL_PATH),
    lockPath: resolve(rootAbs, `${DEV_SERVER_CONFIG_REL_PATH}.lock`),
    legacyConfigDir: join(rootAbs, '.tiangong'),
    legacyConfigPath: resolve(rootAbs, LEGACY_DEV_SERVER_CONFIG_REL_PATH),
  };
}

function assertSafeConfigFileTarget(rootAbs, realRoot, targetPath, { expectExists = false, allowMissing = true } = {}) {
  const targetAbs = resolve(targetPath);
  const rel = relative(rootAbs, targetAbs);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Config path escapes workspace root.');
  }

  const parts = rel.split(sep).filter(Boolean);
  let cur = rootAbs;
  let lastExisting = lstatSync(rootAbs, { throwIfNoEntry: false }) ? rootAbs : '';

  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      if (expectExists || !allowMissing) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Config path does not exist.');
      }
      break;
    }
    if (st.isSymbolicLink()) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
        'Symbolic links are forbidden for dev server config paths.',
      );
    }
    const isLeaf = i === parts.length - 1;
    if (!isLeaf) {
      if (!st.isDirectory()) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Config parent path is not a directory.');
      }
    } else if (!st.isFile() || st.nlink > 1) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
        'Dev server config must be a regular file without hard links.',
      );
    }
    lastExisting = cur;
  }

  if (lastExisting) {
    let realTarget;
    try {
      realTarget = safeRealpath(lastExisting);
    } catch {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Failed to resolve config realpath.');
    }
    if (!isRealPathInside(realRoot, realTarget, { allowEqual: true })) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Resolved config path escapes workspace root.');
    }
  }
  return targetAbs;
}

/**
 * 校验工作区内 cwd 安全边界：禁止空字节、Bidi、.. 越界、符号链接逃逸与 unsafeMemoryPath。
 */
export function assertSafeWorkspaceCwd(workspaceRoot, rawCwd = '.', { requireExists = false } = {}) {
  const { rootAbs, realRoot } = resolveWorkspaceAnchor(workspaceRoot, { requireExists });

  let candidate = rawCwd;
  if (candidate === undefined || candidate === null || candidate === '') {
    candidate = '.';
  }
  if (typeof candidate !== 'string') {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'cwd must be a string.');
  }

  if (findCredentialsWithBidiCuts(candidate).length > 0) {
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.SECRET_DETECTED,
      'Refused dev server config: suspected credential detected in cwd.',
      { fields: ['cwd'] },
    );
  }
  if (candidate.includes('\0') || CONTROL_CHAR_RE.test(candidate) || hasBidiChars(candidate) || unsafeMemoryPath(candidate)) {
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
      'cwd contains unsafe control characters, Bidi overrides, or redacted tokens.',
    );
  }

  let cleaned = candidate.trim();
  if (/^\$\{workspace(?:Folder|Root)\}(?:[\\/]|$)/i.test(cleaned)) {
    cleaned = cleaned.replace(/^\$\{workspace(?:Folder|Root)\}[\\/]?/i, '') || '.';
  }
  if (!cleaned) cleaned = '.';

  if (cleaned.split(/[\\/]+/).includes('..')) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'cwd must not contain ".." segments.');
  }

  const targetAbs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(rootAbs, cleaned);
  const rel = relative(rootAbs, targetAbs);
  if (rel && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'cwd escapes the workspace root directory.');
  }

  const parts = rel ? rel.split(sep).filter(Boolean) : [];
  let cur = rootAbs;
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      if (requireExists) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, `cwd directory does not exist: ${cleaned}`);
      }
      break;
    }
    if (st.isSymbolicLink()) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
        'Symbolic links and junctions are forbidden in dev server cwd.',
      );
    }
    if (!st.isDirectory()) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'cwd must point to a directory.');
    }
  }

  let realTarget;
  try {
    realTarget = realpathWithNearestAncestor(targetAbs);
  } catch {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Failed to resolve cwd realpath.');
  }
  if (!isRealPathInside(realRoot, realTarget, { allowEqual: true })) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.PATH_VIOLATION, 'Resolved cwd escapes the workspace root.');
  }

  const relNorm = relative(realRoot, realTarget).split(sep).filter(Boolean).join('/') || '.';
  return {
    relCwd: relNorm,
    absCwd: realTarget,
    workspaceRoot: rootAbs,
  };
}

function collectSecretFindings(field, text, findings) {
  if (typeof text !== 'string' || !text) return;
  const hits = findCredentialsWithBidiCuts(text);
  if (hits.length > 0) {
    findings.push({
      field,
      count: hits.length,
      ruleIds: hits.map((h) => String(h.id || 'credential')),
    });
  }
}

function assertNoSecretsInServerFields({
  id = '',
  name = '',
  command = '',
  args = [],
  cwd = '',
  readyUrl = '',
  envEntries = [],
  dependsOn = [],
}) {
  const findings = [];
  collectSecretFindings('id', id, findings);
  collectSecretFindings('name', name, findings);
  collectSecretFindings('command', command, findings);
  for (const arg of args) {
    collectSecretFindings('args', arg, findings);
  }
  if (args.length > 0) {
    collectSecretFindings('args', args.join(' '), findings);
    const quotedCmd = /\s/.test(command) ? `"${command}"` : command;
    collectSecretFindings('command', `${quotedCmd} ${args.join(' ')}`, findings);
  }
  collectSecretFindings('cwd', cwd, findings);
  collectSecretFindings('readyUrl', readyUrl, findings);
  for (const [k, v] of envEntries) {
    collectSecretFindings('env', k, findings);
    collectSecretFindings('env', v, findings);
    collectSecretFindings('env', `${k}=${v}`, findings);
    if (/[\s"'`\\]/.test(v)) {
      collectSecretFindings('env', `${k}=${JSON.stringify(v)}`, findings);
    }
  }
  for (const dep of dependsOn) {
    collectSecretFindings('dependsOn', dep, findings);
  }

  if (findings.length > 0) {
    const fields = [...new Set(findings.map((f) => f.field))];
    const ruleIds = [...new Set(findings.flatMap((f) => f.ruleIds))];
    const totalCount = findings.reduce((acc, f) => acc + f.count, 0);
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.SECRET_DETECTED,
      `Refused dev server config: detected ${totalCount} suspected credential(s) in ${fields.join(', ')}. Use transient start env instead of storing secrets in launch.json.`,
      { count: totalCount, fields, ruleIds },
    );
  }
}

function splitStringArgs(rawText) {
  const src = String(rawText || '').trim();
  if (!src) return [];
  const out = [];
  let cur = '';
  let quote = '';
  let hasToken = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < src.length) {
        cur += src[i + 1];
        i += 1;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) out.push(cur);
  return out;
}

function slugifyId(raw) {
  const cleaned = stripControlAndBidi(String(raw ?? ''))
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || FORBIDDEN_KEYS.has(cleaned)) {
    return '';
  }
  return cleaned.slice(0, MAX_ID_CHARS);
}

function normalizeServerId(rawId, fallbackName, { strict = true } = {}) {
  const hasExplicitId = rawId !== undefined && rawId !== null && String(rawId).trim() !== '';
  if (hasExplicitId) {
    if (typeof rawId !== 'string') {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server id must be a string.');
    }
    if (rawId.includes('\0') || CONTROL_CHAR_RE.test(rawId) || hasBidiChars(rawId)) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server id contains invalid control or Bidi characters.');
    }
    const trimmed = rawId.trim();
    if (FORBIDDEN_KEYS.has(trimmed) || trimmed === '.' || trimmed === '..') {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Invalid server id.');
    }
    if (strict) {
      if (!VALID_SERVER_ID_RE.test(trimmed)) {
        throw createDevServerError(
          DEV_SERVER_ERROR_CODES.VALIDATION,
          'Server id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$.',
        );
      }
      return trimmed;
    }
    if (VALID_SERVER_ID_RE.test(trimmed)) return trimmed;
    const slug = slugifyId(trimmed);
    if (slug) return slug;
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Invalid server id.');
  }

  const slug = slugifyId(fallbackName);
  if (!slug) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server id (or valid name) is required.');
  }
  return slug;
}

function assertNoSecretsInRawInput(input) {
  if (!isPlainRecord(input)) return;
  const rawCommand = input.command ?? input.runtimeExecutable ?? input.cmd;
  const rawArgs = input.args ?? input.runtimeArgs;
  const rawCwd = input.cwd;
  const rawReadyUrl = input.readyUrl ?? input.url;
  const rawEnv = input.env;
  const rawDependsOn = input.dependsOn;

  const argsList = Array.isArray(rawArgs)
    ? rawArgs.filter((x) => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean').map(String)
    : (typeof rawArgs === 'string' ? splitStringArgs(rawArgs) : []);
  const envEntries = [];
  if (isPlainRecord(rawEnv)) {
    for (const [k, v] of Object.entries(rawEnv)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        envEntries.push([k, String(v)]);
      }
    }
  }
  const depsList = Array.isArray(rawDependsOn)
    ? rawDependsOn.filter((x) => typeof x === 'string')
    : [];

  assertNoSecretsInServerFields({
    id: typeof input.id === 'string' ? input.id : '',
    name: typeof input.name === 'string' ? input.name : '',
    command: typeof rawCommand === 'string' ? rawCommand : '',
    args: argsList,
    cwd: typeof rawCwd === 'string' ? rawCwd : '',
    readyUrl: typeof rawReadyUrl === 'string' ? rawReadyUrl : '',
    envEntries,
    dependsOn: depsList,
  });
}

function normalizeServerSpecInternal(input, { workspaceRoot, strict = true } = {}) {
  if (!isPlainRecord(input)) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server configuration must be a plain object.');
  }

  // 先于任何 Bidi/控制符格式拒止执行 Bidi 切点感知凭据检测，保证凭据含 Bidi 时稳定报 tiangong/secret-detected
  assertNoSecretsInRawInput(input);

  const rawId = input.id;
  const rawName = input.name;
  const rawCommand = input.command ?? input.runtimeExecutable ?? input.cmd;
  const rawArgs = input.args ?? input.runtimeArgs;
  const rawCwd = input.cwd ?? '.';
  const rawPort = input.port;
  const rawReadyUrl = input.readyUrl ?? input.url;
  const rawEnv = input.env;
  const rawDependsOn = input.dependsOn;

  if (rawCommand === undefined || rawCommand === null || typeof rawCommand !== 'string') {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server command is required and must be a string.');
  }
  if (rawCommand.includes('\0') || CONTROL_CHAR_RE.test(rawCommand) || hasBidiChars(rawCommand)) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server command contains invalid control characters.');
  }
  const command = rawCommand.trim();
  if (!command) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server command must not be empty.');
  }
  if (Array.from(command).length > MAX_COMMAND_CHARS) {
    throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server command exceeds maximum length.');
  }

  let args = [];
  if (rawArgs !== undefined && rawArgs !== null) {
    if (Array.isArray(rawArgs)) {
      if (rawArgs.length > MAX_ARGS_COUNT) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `args exceeds maximum of ${MAX_ARGS_COUNT} items.`);
      }
      for (const item of rawArgs) {
        if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Each entry in args must be a string or primitive.');
        }
        const str = String(item);
        if (str.includes('\0') || CONTROL_CHAR_RE.test(str) || hasBidiChars(str)) {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'args contains invalid control characters.');
        }
        if (Array.from(str).length > MAX_ARG_CHARS) {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'An entry in args exceeds maximum length.');
        }
        args.push(str);
      }
    } else if (typeof rawArgs === 'string') {
      if (rawArgs.includes('\0') || CONTROL_CHAR_RE.test(rawArgs) || hasBidiChars(rawArgs)) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'args contains invalid control characters.');
      }
      args = splitStringArgs(rawArgs);
      if (args.length > MAX_ARGS_COUNT) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `args exceeds maximum of ${MAX_ARGS_COUNT} items.`);
      }
      for (const str of args) {
        if (Array.from(str).length > MAX_ARG_CHARS) {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'An entry in args exceeds maximum length.');
        }
      }
    } else {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'args must be an array of strings or a string.');
    }
  }

  let nameStr = '';
  if (rawName !== undefined && rawName !== null) {
    if (typeof rawName !== 'string') {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server name must be a string.');
    }
    if (rawName.includes('\0') || CONTROL_CHAR_RE.test(rawName) || hasBidiChars(rawName)) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Server name contains invalid control characters.');
    }
    nameStr = rawName.trim();
  }

  const id = normalizeServerId(rawId, nameStr, { strict });
  const name = Array.from(nameStr || id).slice(0, MAX_NAME_CHARS).join('');

  const envEntries = [];
  const envMap = {};
  if (rawEnv !== undefined && rawEnv !== null) {
    if (!isPlainRecord(rawEnv)) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'env must be a plain key-value object.');
    }
    const keys = Object.keys(rawEnv);
    if (keys.length > MAX_ENV_ENTRIES) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `env exceeds maximum of ${MAX_ENV_ENTRIES} entries.`);
    }
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k) || !k || k.includes('=') || k.includes('\0') || CONTROL_CHAR_RE.test(k) || hasBidiChars(k)) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `Invalid environment variable key "${k}".`);
      }
      if (k.length > MAX_ENV_KEY_CHARS) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `Environment variable key exceeds max length.`);
      }
      const rawVal = rawEnv[k];
      if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `env.${k} must be a string, number, or boolean.`);
      }
      const v = String(rawVal);
      if (v.includes('\0') || hasBidiChars(v) || v.length > MAX_ENV_VALUE_CHARS) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `env.${k} contains invalid characters or exceeds max length.`);
      }
      envEntries.push([k, v]);
      envMap[k] = v;
    }
  }

  let dependsOn = [];
  if (rawDependsOn !== undefined && rawDependsOn !== null) {
    if (!Array.isArray(rawDependsOn)) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'dependsOn must be an array of server IDs.');
    }
    const seen = new Set();
    for (const rawDep of rawDependsOn) {
      if (typeof rawDep !== 'string') {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Each entry in dependsOn must be a string.');
      }
      if (rawDep.includes('\0') || CONTROL_CHAR_RE.test(rawDep) || hasBidiChars(rawDep)) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'dependsOn contains invalid control characters.');
      }
      const dep = rawDep.trim();
      if (!dep) continue;
      if (dep === id) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.DEPENDENCY_CYCLE, `Server "${id}" cannot depend on itself.`);
      }
      if (!VALID_SERVER_ID_RE.test(dep)) {
        throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `Invalid dependency server id "${dep}".`);
      }
      if (!seen.has(dep)) {
        seen.add(dep);
        dependsOn.push(dep);
        if (dependsOn.length > MAX_DEPENDS_ON) {
          throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, `dependsOn exceeds maximum of ${MAX_DEPENDS_ON} entries.`);
        }
      }
    }
  }

  let port = null;
  if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
    const num = typeof rawPort === 'number' ? rawPort : Number(String(rawPort).trim());
    if (isValidPort(num)) {
      port = num;
    } else if (strict) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'port must be an integer between 1 and 65535.');
    }
  }

  let readyUrl = null;
  if (rawReadyUrl !== undefined && rawReadyUrl !== null && String(rawReadyUrl).trim() !== '') {
    if (typeof rawReadyUrl !== 'string') {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.INVALID_URL, 'readyUrl must be a string.');
    }
    if (findCredentialsWithBidiCuts(rawReadyUrl).length > 0) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.SECRET_DETECTED,
        'Refused dev server config: suspected credential detected in readyUrl.',
        { fields: ['readyUrl'] },
      );
    }
    readyUrl = assertLoopbackReadyUrl(rawReadyUrl);
  }

  // 在 cwd 路径检查前先检查全部用户输入字段的明文凭据（含 Bidi 粘连绕过），确保命中即明确报 tiangong/secret-detected
  assertNoSecretsInServerFields({
    id: typeof rawId === 'string' ? rawId : id,
    name: typeof rawName === 'string' ? rawName : name,
    command: rawCommand,
    args,
    cwd: typeof rawCwd === 'string' ? rawCwd : '',
    readyUrl: typeof rawReadyUrl === 'string' ? rawReadyUrl : '',
    envEntries,
    dependsOn,
  });

  const cwdCheck = assertSafeWorkspaceCwd(workspaceRoot, rawCwd, { requireExists: false });

  const dto = {
    id,
    name: redactTextForOutput(name),
    command: redactTextForOutput(command),
    args: args.map((item) => redactTextForOutput(item)),
    cwd: cwdCheck.relCwd,
    port,
    readyUrl,
    envKeys: Object.keys(envMap),
    dependsOn,
  };

  return {
    dto,
    persisted: {
      id,
      name,
      command,
      args,
      cwd: cwdCheck.relCwd,
      ...(port !== null ? { port } : {}),
      ...(readyUrl !== null ? { readyUrl } : {}),
      ...(envEntries.length > 0 ? { env: envMap } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
    },
    env: envMap,
    absCwd: cwdCheck.absCwd,
  };
}

/**
 * 校验并归一化单个开发服务器规格（对外不返回明文 env，仅返回 envKeys）。
 */
export function normalizeServerSpec(input, { workspaceRoot, strict = true } = {}) {
  return normalizeServerSpecInternal(input, { workspaceRoot, strict }).dto;
}

function extractRawServerEntries(parsed) {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (!isPlainRecord(parsed)) {
    return null;
  }
  if (Array.isArray(parsed.servers)) {
    return parsed.servers;
  }
  if (Array.isArray(parsed.configurations)) {
    return parsed.configurations;
  }
  if (isPlainRecord(parsed.servers)) {
    return Object.entries(parsed.servers).map(([id, val]) => (isPlainRecord(val) ? { id, ...val } : val));
  }
  if (isPlainRecord(parsed.configurations)) {
    return Object.entries(parsed.configurations).map(([id, val]) => (isPlainRecord(val) ? { id, ...val } : val));
  }
  return [];
}

function readLaunchFileInternal(rootAbs, realRoot, filePath, { isLegacy = false } = {}) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) {
    return { exists: false, items: [], warnings: [] };
  }

  try {
    assertSafeConfigFileTarget(rootAbs, realRoot, filePath, { expectExists: true, allowMissing: false });
  } catch (err) {
    if (isLegacy) {
      return { exists: true, blocked: true, items: [], warnings: [err.message] };
    }
    throw err;
  }

  if (st.size > MAX_CONFIG_BYTES) {
    const err = createDevServerError(
      DEV_SERVER_ERROR_CODES.CONFIG_UNREADABLE,
      `Launch config exceeds maximum size of ${MAX_CONFIG_BYTES} bytes.`,
    );
    if (isLegacy) {
      return { exists: true, blocked: true, items: [], warnings: [err.message] };
    }
    throw err;
  }

  let buf;
  try {
    buf = readFileSyncWithRetry(filePath, { encoding: null });
  } catch (err) {
    const wrapped = createDevServerError(
      DEV_SERVER_ERROR_CODES.CONFIG_UNREADABLE,
      `Failed to read launch config: ${err?.message || err}`,
    );
    if (isLegacy) {
      return { exists: true, blocked: true, items: [], warnings: [wrapped.message] };
    }
    throw wrapped;
  }
  if (!buf) {
    return { exists: false, items: [], warnings: [] };
  }

  const text = decodeUtf8Text(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  if (text === null) {
    const err = createDevServerError(DEV_SERVER_ERROR_CODES.CONFIG_UNREADABLE, 'Launch config is not valid UTF-8.');
    if (isLegacy) {
      return { exists: true, blocked: true, items: [], warnings: [err.message] };
    }
    throw err;
  }
  if (!text.trim()) {
    return { exists: true, items: [], warnings: [] };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const parseErr = createDevServerError(
      DEV_SERVER_ERROR_CODES.CONFIG_UNREADABLE,
      `Invalid JSON in launch config: ${err?.message || err}`,
    );
    if (isLegacy) {
      return { exists: true, blocked: true, items: [], warnings: [parseErr.message] };
    }
    throw parseErr;
  }

  const rawEntries = extractRawServerEntries(parsed);
  if (!rawEntries) {
    const shapeErr = createDevServerError(
      DEV_SERVER_ERROR_CODES.CONFIG_UNREADABLE,
      'Launch config root must be an array or an object with servers/configurations.',
    );
    if (isLegacy) {
      return { exists: true, blocked: true, items: [], warnings: [shapeErr.message] };
    }
    throw shapeErr;
  }

  const items = [];
  const warnings = [];
  const seenIds = new Set();

  for (let i = 0; i < rawEntries.length; i += 1) {
    const rawEntry = rawEntries[i];
    try {
      const normalized = normalizeServerSpecInternal(rawEntry, {
        workspaceRoot: rootAbs,
        strict: !isLegacy,
      });
      if (seenIds.has(normalized.dto.id)) {
        warnings.push(`Duplicate server id "${normalized.dto.id}" skipped.`);
        continue;
      }
      seenIds.add(normalized.dto.id);
      items.push(normalized);
    } catch (err) {
      warnings.push(`Skipped invalid server entry #${i + 1}: ${err?.message || err}`);
    }
  }

  return { exists: true, items, warnings };
}

/**
 * 内部读取：合并 .tiangong-dsh/launch.json 与只读 .tiangong/launch.json（同 id 以 .tiangong-dsh 为准），保留运行时 env 供 spawn 使用。
 */
export function loadWorkspaceServersInternal(workspaceRoot) {
  const { rootAbs, realRoot } = resolveWorkspaceAnchor(workspaceRoot, { requireExists: false });
  const paths = resolveDevServerConfigPaths(rootAbs);

  const dshLoaded = readLaunchFileInternal(rootAbs, realRoot, paths.configPath, { isLegacy: false });
  const legacyLoaded = readLaunchFileInternal(rootAbs, realRoot, paths.legacyConfigPath, { isLegacy: true });

  const mergedById = new Map();
  const ordered = [];

  for (const item of dshLoaded.items) {
    const entry = {
      dto: {
        ...item.dto,
        source: 'dsh',
        readOnlySource: false,
      },
      persisted: item.persisted,
      env: item.env,
      absCwd: item.absCwd,
    };
    mergedById.set(entry.dto.id, entry);
    ordered.push(entry);
  }

  for (const item of legacyLoaded.items) {
    if (mergedById.has(item.dto.id)) continue;
    const entry = {
      dto: {
        ...item.dto,
        source: 'legacy-tiangong',
        readOnlySource: true,
      },
      persisted: item.persisted,
      env: item.env,
      absCwd: item.absCwd,
    };
    mergedById.set(entry.dto.id, entry);
    ordered.push(entry);
  }

  return {
    workspaceRoot: paths.workspaceRoot,
    configPath: paths.configPath,
    legacyConfigPath: paths.legacyConfigPath,
    dshItems: dshLoaded.items,
    legacyItems: legacyLoaded.items,
    entries: ordered,
    servers: ordered.map((e) => e.dto),
    warnings: [...dshLoaded.warnings, ...legacyLoaded.warnings],
  };
}

/**
 * 只读加载并合并工作区开发服务器配置（绝不写入任何文件，不返回明文 env）。
 */
export function loadWorkspaceServers(workspaceRoot) {
  const loaded = loadWorkspaceServersInternal(workspaceRoot);
  return {
    workspaceRoot: loaded.workspaceRoot,
    configPath: loaded.configPath,
    legacyConfigPath: loaded.legacyConfigPath,
    servers: loaded.servers,
    warnings: loaded.warnings,
  };
}

function serializeLaunchDocument(persistedList) {
  return `${JSON.stringify({ version: 1, servers: persistedList }, null, 2)}\n`;
}

/**
 * 新增或覆写开发服务器配置（严格仅写入 <workspace>/.tiangong-dsh/launch.json）。
 */
export function upsertServerConfig(workspaceRoot, spec) {
  const { rootAbs, realRoot } = resolveWorkspaceAnchor(workspaceRoot, { requireExists: true });
  const paths = resolveDevServerConfigPaths(rootAbs);
  const normalized = normalizeServerSpecInternal(spec, { workspaceRoot: rootAbs, strict: true });
  const shouldPreserveExistingEnv = !Object.hasOwn(spec, 'env') || spec.env === undefined;

  assertSafeConfigFileTarget(rootAbs, realRoot, paths.lockPath, { allowMissing: true });
  assertSafeConfigFileTarget(rootAbs, realRoot, paths.configPath, { allowMissing: true });

  withFileLockSync(paths.lockPath, () => {
    assertSafeConfigFileTarget(rootAbs, realRoot, paths.configPath, { allowMissing: true });
    const existing = readLaunchFileInternal(rootAbs, realRoot, paths.configPath, { isLegacy: false });
    const prevDshItem = existing.items.find((item) => item.dto.id === normalized.dto.id);
    let entryToPersist = normalized.persisted;

    if (shouldPreserveExistingEnv) {
      let inheritedEnv = prevDshItem?.env;
      if (!inheritedEnv) {
        const legacy = readLaunchFileInternal(rootAbs, realRoot, paths.legacyConfigPath, { isLegacy: true });
        inheritedEnv = legacy.items.find((item) => item.dto.id === normalized.dto.id)?.env;
      }
      if (inheritedEnv && Object.keys(inheritedEnv).length > 0) {
        entryToPersist = {
          ...normalized.persisted,
          env: { ...inheritedEnv },
        };
      }
    }

    const nextPersisted = [];
    let replaced = false;

    for (const item of existing.items) {
      if (item.dto.id === normalized.dto.id) {
        nextPersisted.push(entryToPersist);
        replaced = true;
      } else {
        nextPersisted.push(item.persisted);
      }
    }
    if (!replaced) {
      nextPersisted.push(entryToPersist);
    }

    const content = serializeLaunchDocument(nextPersisted);
    if (Buffer.byteLength(content, 'utf8') > MAX_CONFIG_BYTES) {
      throw createDevServerError(DEV_SERVER_ERROR_CODES.VALIDATION, 'Launch config exceeds maximum size.');
    }
    atomicWriteFileSync(paths.configPath, content);
  });

  const merged = loadWorkspaceServers(rootAbs);
  const savedDto = merged.servers.find((item) => item.id === normalized.dto.id) || {
    ...normalized.dto,
    source: 'dsh',
    readOnlySource: false,
  };

  return {
    workspaceRoot: merged.workspaceRoot,
    configPath: merged.configPath,
    server: savedDto,
    servers: merged.servers,
  };
}

/**
 * 从 <workspace>/.tiangong-dsh/launch.json 删除开发服务器配置；拒绝修改只读的 .tiangong/launch.json。
 */
export function deleteServerConfig(workspaceRoot, serverId) {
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
  const cleanId = serverId.trim();

  const { rootAbs, realRoot } = resolveWorkspaceAnchor(workspaceRoot, { requireExists: true });
  const paths = resolveDevServerConfigPaths(rootAbs);

  assertSafeConfigFileTarget(rootAbs, realRoot, paths.configPath, { allowMissing: true });

  // 若 .tiangong-dsh/launch.json 尚不存在，先只读排查遗留配置再报错，严禁创建空 .tiangong-dsh/ 目录或锁文件
  if (!lstatSync(paths.configPath, { throwIfNoEntry: false })) {
    const legacy = readLaunchFileInternal(rootAbs, realRoot, paths.legacyConfigPath, { isLegacy: true });
    if (legacy.items.some((item) => item.dto.id === cleanId)) {
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.READ_ONLY_SOURCE,
        `Cannot delete "${cleanId}": it is inherited read-only from ${LEGACY_DEV_SERVER_CONFIG_REL_PATH}. Override it in ${DEV_SERVER_CONFIG_REL_PATH} or edit the original file manually.`,
        { id: cleanId, source: 'legacy-tiangong' },
      );
    }
    throw createDevServerError(
      DEV_SERVER_ERROR_CODES.NOT_FOUND,
      `Dev server "${cleanId}" not found.`,
      { id: cleanId },
    );
  }

  assertSafeConfigFileTarget(rootAbs, realRoot, paths.lockPath, { allowMissing: true });

  withFileLockSync(paths.lockPath, () => {
    assertSafeConfigFileTarget(rootAbs, realRoot, paths.configPath, { allowMissing: true });
    const existing = readLaunchFileInternal(rootAbs, realRoot, paths.configPath, { isLegacy: false });
    const idx = existing.items.findIndex((item) => item.dto.id === cleanId);

    if (idx < 0) {
      const legacy = readLaunchFileInternal(rootAbs, realRoot, paths.legacyConfigPath, { isLegacy: true });
      if (legacy.items.some((item) => item.dto.id === cleanId)) {
        throw createDevServerError(
          DEV_SERVER_ERROR_CODES.READ_ONLY_SOURCE,
          `Cannot delete "${cleanId}": it is inherited read-only from ${LEGACY_DEV_SERVER_CONFIG_REL_PATH}. Override it in ${DEV_SERVER_CONFIG_REL_PATH} or edit the original file manually.`,
          { id: cleanId, source: 'legacy-tiangong' },
        );
      }
      throw createDevServerError(
        DEV_SERVER_ERROR_CODES.NOT_FOUND,
        `Dev server "${cleanId}" not found.`,
        { id: cleanId },
      );
    }

    const nextPersisted = existing.items
      .filter((item) => item.dto.id !== cleanId)
      .map((item) => item.persisted);
    const content = serializeLaunchDocument(nextPersisted);
    atomicWriteFileSync(paths.configPath, content);
  });

  const merged = loadWorkspaceServers(rootAbs);
  return {
    workspaceRoot: merged.workspaceRoot,
    configPath: merged.configPath,
    deletedId: cleanId,
    servers: merged.servers,
  };
}
