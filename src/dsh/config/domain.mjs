/** 配置与守卫共享的 v1 存储适配。仅插件自己的 JSON 文件需要兼容旧表名。 */
import { createHash } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  acquireFileLockSync,
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync,
} from '../../upstream/atomic-fs.mjs';
import { parseLosslessJson } from '../../upstream/checked-json.mjs';
import { assertManagedFile } from '../../upstream/tiangong-home.mjs';
import { GUARD_STORAGE_TABLES, STORAGE_TABLES } from '../shared/constants.mjs';
import { assertNoSecretsInMemoryInput } from '../memory/types.mjs';

const TABLES = { ...STORAGE_TABLES, ...GUARD_STORAGE_TABLES };
const IDENTIFIERS = {
  [TABLES.memoryMeta]: 'key',
  [TABLES.usageSummary]: 'sessionId',
  [TABLES.auditEntries]: 'id',
};
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function storageError(code = 'invalid') {
  return Object.assign(new Error(`TianGong store ${code}. Original data preserved.`), {
    code: `tiangong/store-${code}`,
  });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 允许旧版缺字段时由 schema 补默认值，拒绝把未知字段、类型错误或越界值静默丢掉。
function containsFields(value, original) {
  if (!isRecord(original)) return isDeepStrictEqual(value, original);
  return isRecord(value) && Object.entries(original).every(([key, field]) =>
    Object.hasOwn(value, key) && containsFields(value[key], field));
}

function emptyState(spec) {
  return {
    version: spec.version,
    global: structuredClone(spec.global.initial),
    tables: Object.fromEntries(Object.keys(spec.tables).map((name) => [name, {}])),
  };
}

function decodeState(spec, bytes) {
  const state = emptyState(spec);
  if (bytes === null) return state;
  const data = parseLosslessJson(utf8.decode(bytes));
  if (!isRecord(data) || data.version !== spec.version || !isRecord(data.tables)
    || Object.keys(data).some((key) => !Object.hasOwn(state, key))) throw storageError();

  state.global = spec.global.schema.parse(data.global);
  if (!containsFields(state.global, data.global)) throw storageError();
  for (const [alias, rows] of Object.entries(data.tables)) {
    const name = Object.hasOwn(TABLES, alias) ? TABLES[alias] : alias;
    if (!Object.hasOwn(spec.tables, name)) throw storageError();
    const id = IDENTIFIERS[name];
    const entries = name === TABLES.auditEntries && Array.isArray(rows)
      ? rows.map((row) => [row?.id, row])
      : isRecord(rows) ? Object.entries(rows) : null;
    if (!entries) throw storageError();

    const target = state.tables[name];
    for (const [key, row] of entries) {
      if (typeof key !== 'string' || !key.trim() || RESERVED.has(key) || !isRecord(row)) throw storageError();
      const candidate = { [id]: key, ...row };
      if (candidate[id] !== key) throw storageError();
      if (name === TABLES.memoryMeta) {
        // 保证重试迁移时缺失的时间戳不会每次变成新的 Date.now()。
        candidate.updatedMs ??= 0;
        assertNoSecretsInMemoryInput({ triggers: row.triggers });
      }
      const value = spec.tables[name].valueSchema.parse(candidate);
      if (value[id] !== key || (name !== TABLES.auditEntries && !containsFields(value, row))) throw storageError();
      if (Object.hasOwn(target, key) && !isDeepStrictEqual(target[key], value)) throw storageError('conflict');
      target[key] = value;
    }
  }
  return state;
}

function fileAccess(root, path) {
  function check(file) {
    if (file.split(sep).some((part) => part.toLowerCase() === '.tiangong')) throw storageError('unsafe-path');
    return assertManagedFile(root, file);
  }
  function read(file = path) {
    const stat = check(file);
    if (!stat) return null;
    const bytes = readFileSyncWithRetry(file, { encoding: null });
    if (bytes?.length !== stat.size) throw storageError('changed');
    return bytes;
  }
  function verify(expected) {
    const current = read();
    if (current === null || expected === null ? current !== expected : !current.equals(expected)) {
      throw storageError('changed');
    }
  }
  const lock = `${path}.lock`;
  return {
    read,
    verify,
    acquire() {
      check(lock);
      // 迁移可能跨过 await，同进程另一个打开者不能阻塞事件循环等待这把锁。
      return acquireFileLockSync(lock, { timeoutMs: 0 });
    },
    write(expected, bytes, receipt) {
      check(lock);
      withFileLockSync(lock, () => {
        // 本句柄可能早于另一个实例完成原生迁移，不能再改动其回滚原件。
        if (receipt?.read()) throw storageError('read-only');
        verify(expected);
        atomicWriteFileSync(path, bytes, { beforeReplace: () => verify(expected) });
      }, { timeoutMs: 2500 });
    },
  };
}

function jsonDomain(spec, file, receipt, logger, readOnly) {
  let state = emptyState(spec);
  let original = null;
  let closed = false;
  if (file) {
    try {
      original = file.read();
      state = decodeState(spec, original);
    } catch {
      readOnly = true;
      logger?.warn?.(`[${spec.name}] JSON store unavailable or invalid. Writes disabled.`);
    }
  }

  // 变更只作用于新快照，写盘失败时读接口和后续写入都保留上一次成功状态。
  async function commit(next) {
    if (closed) throw storageError('closed');
    if (readOnly) throw storageError('read-only');
    if (file) {
      // JSON v1 始终保留旧表名，只有宿主域要求下划线命名。
      const tables = Object.fromEntries(Object.entries(TABLES)
        .filter(([, key]) => Object.hasOwn(next.tables, key))
        .map(([alias, key]) => [alias, next.tables[key]]));
      const bytes = Buffer.from(JSON.stringify({ ...next, tables }, null, 2) + '\n');
      file.write(original, bytes, receipt);
      original = bytes;
    }
    state = next;
  }

  function table(name) {
    if (!Object.hasOwn(state.tables, name)) throw storageError();
    const rows = () => state.tables[name];
    const replace = (data) => commit({ ...state, tables: { ...state.tables, [name]: data } });
    async function deleteMany(keys) {
      const next = { ...rows() };
      let count = 0;
      for (const key of keys) {
        if (Object.hasOwn(next, key)) {
          delete next[key];
          count++;
        }
      }
      if (count) await replace(next);
      return count;
    }
    return {
      get: (key) => Object.hasOwn(rows(), key) ? rows()[key] : undefined,
      entries: () => Object.entries(rows()).values(),
      keys: () => Object.keys(rows()).values(),
      get size() { return Object.keys(rows()).length; },
      async put(key, value) {
        if (RESERVED.has(key)) throw storageError();
        await replace({ ...rows(), [key]: value });
      },
      delete: async (key) => (await deleteMany([key])) !== 0,
      deleteMany,
    };
  }

  return {
    get readOnly() {
      if (readOnly || closed) return true;
      try {
        if (receipt?.read()) return true;
        file?.verify(original);
        return false;
      } catch {
        return true;
      }
    },
    global: {
      get: () => state.global,
      set: (global) => commit({ ...state, global }),
    },
    table,
    async close() { closed = true; },
  };
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// 旧文件始终留作回滚依据。回执只记录来源指纹和进度，禁止重放已导入后又被删除的记录。
async function importLegacy(spec, domain, file, receipt, ownDomain) {
  const original = file.read();
  const previous = receipt.read();
  if (!original && !previous) return;
  const source = original && digest(original);
  if (previous) {
    const record = parseLosslessJson(utf8.decode(previous));
    if (record?.domain !== spec.name || record?.version !== spec.version
      || typeof record.source !== 'string' || (source && source !== record.source)) {
      throw storageError('conflict');
    }
    if (record.status === 'complete') return;
    if (record.status !== 'pending') throw storageError();
  }
  if (!original || !ownDomain) throw storageError('conflict');

  const release = file.acquire();
  try {
    file.verify(original);
    receipt.verify(previous);
    const state = decodeState(spec, original);
    // 只迁移用户数据。旧的派生摘要保留在原件中，后续由 DSH 会话投影重建。
    delete state.tables[TABLES.usageSummary];
    const global = domain.global.get();
    const needsGlobal = !isDeepStrictEqual(global, state.global);
    if (needsGlobal && !isDeepStrictEqual(global, spec.global.initial)) throw storageError('conflict');
    const pending = [];
    for (const [name, rows] of Object.entries(state.tables)) {
      const table = domain.table(name);
      for (const [key, row] of table.entries()) {
        if (!Object.hasOwn(rows, key) || !isDeepStrictEqual(row, rows[key])) throw storageError('conflict');
      }
      for (const [key, row] of Object.entries(rows)) {
        if (table.get(key) === undefined) pending.push({ table, key, row });
      }
    }

    const stamp = (status) => Buffer.from(JSON.stringify({ domain: spec.name, version: spec.version, source, status }) + '\n');
    const started = previous ?? stamp('pending');
    if (!previous) receipt.write(null, started);
    for (const { table, key, row } of pending) {
      if (table.get(key) !== undefined) throw storageError('conflict');
      await table.put(key, row);
      if (!isDeepStrictEqual(table.get(key), row)) throw storageError('verification-failed');
    }
    if (needsGlobal) {
      if (!isDeepStrictEqual(domain.global.get(), global)) throw storageError('conflict');
      await domain.global.set(state.global);
    }
    if (!isDeepStrictEqual(domain.global.get(), state.global)) throw storageError('verification-failed');
    file.verify(original);
    receipt.write(started, stamp('complete'));
  } finally {
    release();
  }
}

function storageService(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('storageDomain') : ctx?.storageDomain;
}

export async function openStoreDomain(ctx, spec, options, defaultName) {
  const { dshHome, logger, memoryOnly, fallbackFilePath, forceJsonFallback } = options;
  const custom = typeof fallbackFilePath === 'string' && fallbackFilePath.trim();
  const path = custom ? resolve(custom) : join(dshHome, 'tiangong', defaultName);
  const root = custom ? dirname(path) : dshHome;
  const file = memoryOnly ? null : fileAccess(root, path);
  const receipt = file && fileAccess(root, `${path}.migration-v1.json`);
  let readOnly = false;
  try {
    const service = forceJsonFallback ? null : storageService(ctx);
    if (typeof service?.open === 'function') {
      let domain;
      let ownDomain = true;
      try {
        domain = await service.open(spec);
      } catch (err) {
        if (err?.code !== 'already-open' || !(domain = service.get?.(spec.name))) throw err;
        ownDomain = false;
      }
      try {
        if (file) await importLegacy(spec, domain, file, receipt, ownDomain);
        return { domain, backend: 'storageDomain', ownDomain };
      } catch (err) {
        if (ownDomain) await domain.close();
        throw err;
      }
    }
    if (receipt?.read()) readOnly = true;
  } catch {
    // 已配置的宿主域打开/迁移失败时不能继续写另一份旧状态。
    readOnly = true;
  }
  if (readOnly) logger?.warn?.(`[${spec.name}] Native storage or migration unavailable. JSON is read-only.`);
  const domain = jsonDomain(spec, file, receipt, logger, readOnly);
  return { domain, backend: memoryOnly ? 'memory' : 'json-file', ownDomain: true };
}
