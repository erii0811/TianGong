/**
 * 天工 DSH 原生 Markdown 记忆文件仓库（单根目录：project 或 global）
 * - 复用 src/upstream/memory-files.mjs 的序列化、解析、哈希与 MEMORY.md 索引渲染
 * - 复用 src/upstream/atomic-fs.mjs 的文件锁与原子写入
 * - 所有读写删与索引重建均经 paths.mjs 的 assertSafeMemoryPath 守卫，不调用绑定 ~/.tiangong 的 upstream 写入函数
 */

import { lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { MEMORY_LIMITS, MEMORY_TYPES } from '../shared/constants.mjs';
import { atomicWriteFileSync, withFileLockSync } from '../../upstream/atomic-fs.mjs';
import {
  MEMORY_INDEX_FILENAME,
  computeMemoryContentHash,
  hashMemoryFileBytes,
  readMemoryFile,
  renderMemoryIndex,
  serializeMemoryFile,
  slugifyMemoryTitle,
} from '../../upstream/memory-files.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { assertSafeMemoryPath, isSafeMemoryPath } from './paths.mjs';
import {
  MEMORY_ERROR_CODES,
  assertNoSecretsInMemoryInput,
  createMemoryError,
  normalizeHosts,
  normalizeMemoryScope,
  normalizeMemoryType,
  parsePositiveInt,
  redactMemoryRecord,
  redactTextForOutput,
  stripControlAndBidi,
} from './types.mjs';

const MAX_MEMORY_FILE_BYTES = 256 * 1024;

// Persist the identity of the exact object about to be renamed. A matching body
// alone is insufficient when a different process recreates a memory.
function replaceMemory(root, path, bytes, scope, prepare, options) {
  if (!prepare) return atomicWriteFileSync(path, bytes, options);
  const stage = assertSafeMemoryPath(root, '.review-' + prepare.id + '.tmp');
  if (lstatSync(stage, { throwIfNoEntry: false })) throw createMemoryError(MEMORY_ERROR_CODES.CONFLICT, 'Review stage changed.');
  atomicWriteFileSync(stage, bytes, { beforeReplace() {
    options.beforeReplace();
    assertSafeMemoryPath(root, stage);
    if (lstatSync(stage, { throwIfNoEntry: false })) throw createMemoryError(MEMORY_ERROR_CODES.CONFLICT, 'Review stage changed.');
  } });
  const hash = computeMemoryContentHash(bytes);
  const original = lstatSync(stage, { bigint: true });
  const verify = () => {
    assertSafeMemoryPath(root, stage, {allowMissing:false});
    const now = lstatSync(stage, { bigint: true });
    if (!now.isFile() || now.nlink !== 1n || !now.ino || now.dev !== original.dev || now.ino !== original.ino
      || now.birthtimeNs !== original.birthtimeNs || now.mtimeNs !== original.mtimeNs
      || hashMemoryFileBytes(stage) !== hash) throw createMemoryError(MEMORY_ERROR_CODES.CONFLICT, 'Review stage changed.');
  };
  try {
    verify();
    prepare.record({ key: scope + ':' + basename(path), contentHash: hash, filePath: stage });
    options.beforeReplace();
    verify();
    renameSync(stage, path);
  } catch (err) {
    try { verify(); unlinkSync(stage); } catch { /* leave any unrecognized replacement untouched */ }
    throw err;
  }
}

function toLocalDateStr(ms) {
  const d = new Date(ms);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function resolveTimestampMs(rawDateStr, fallbackMs) {
  const fallback = Number.isFinite(Number(fallbackMs)) && Number(fallbackMs) > 0
    ? Math.trunc(Number(fallbackMs))
    : Date.now();
  const str = String(rawDateStr || '').trim();
  if (!str) return fallback;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str) && toLocalDateStr(fallback) === str) {
    return fallback;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function buildRecordFromParsed(parsed, st, { scope, fileName, filePath }) {
  const fallbackCreatedMs = st.birthtimeMs > 0 ? Math.trunc(st.birthtimeMs) : Math.trunc(st.mtimeMs || Date.now());
  const fallbackUpdatedMs = Math.trunc(st.mtimeMs || fallbackCreatedMs);
  const createdMs = resolveTimestampMs(parsed.created, fallbackCreatedMs);
  const updatedMs = resolveTimestampMs(parsed.updated, fallbackUpdatedMs);
  const rawTitle = redactTextForOutput(parsed.title || '').trim();
  const fallbackTitle = redactTextForOutput(basename(fileName, extname(fileName))).trim() || 'Untitled';
  const memoryType = MEMORY_TYPES.includes(parsed.memoryType) ? parsed.memoryType : 'lesson';
  const origin = redactTextForOutput(parsed.source || 'tiangong-dsh').trim() || 'tiangong-dsh';

  return redactMemoryRecord({
    key: `${scope}:${fileName}`,
    id: Number.isInteger(parsed.id) && parsed.id > 0 && !parsed.invalidId ? parsed.id : null,
    scope,
    source: scope,
    readOnly: false,
    memoryType,
    title: rawTitle || fallbackTitle,
    description: redactTextForOutput(parsed.description || '').trim(),
    body: redactTextForOutput(parsed.body || '').trim(),
    why: redactTextForOutput(parsed.why || '').trim(),
    howToApply: redactTextForOutput(parsed.howToApply || '').trim(),
    fileName,
    filePath,
    contentHash: parsed.contentHash || hashMemoryFileBytes(filePath),
    createdAt: new Date(createdMs).toISOString(),
    updatedAt: new Date(updatedMs).toISOString(),
    createdMs,
    updatedMs,
    hosts: normalizeHosts(parsed.hosts),
    origin,
    triggers: { errorCategories: [], paths: [], keywords: [] },
  });
}

function isSkippableFileName(name) {
  if (!name || name.startsWith('.')) return true;
  if (/\.(?:tmp|lock)$/i.test(name)) return true;
  if (!/\.md$/i.test(name)) return true;
  if (name.toUpperCase() === MEMORY_INDEX_FILENAME.toUpperCase()) return true;
  if (name.includes('\0') || unsafeMemoryPath(name)) return true;
  return false;
}

function assertNotIndexFile(targetPath) {
  if (!targetPath || basename(targetPath).toUpperCase() === MEMORY_INDEX_FILENAME.toUpperCase()) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Cannot overwrite or delete MEMORY.md directly.');
  }
}

/**
 * 扫描单个原生根目录下的记忆 Markdown 文件并返回经脱敏的记录数组。
 */
export function listRootMemories(rootDir, scope, includeKey) {
  const normalizedScope = normalizeMemoryScope(scope);
  if (typeof rootDir !== 'string' || !rootDir.trim()) return [];
  const rootAbs = resolve(rootDir);
  const rootSt = lstatSync(rootAbs, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];

  let names;
  try {
    names = readdirSync(rootAbs);
  } catch {
    return [];
  }

  names.sort((a, b) => a.localeCompare(b));
  const records = [];

  for (const name of names) {
    if (isSkippableFileName(name)) continue;
    if (includeKey && !includeKey(normalizedScope + ':' + name)) continue;
    const record = readNativeRecord(rootAbs,normalizedScope,name);
    if (record) records.push(record);
  }
  return records;
}

// 维护扫描逐文件让出执行权，沿用前台的安全目录、大小、编码和脱敏限制。
export function readNativeRecord(rootAbs,scope,name,charge) {
  if (isSkippableFileName(name) || basename(name)!==name) return null;
  const filePath = join(rootAbs,name);
  if (!isSafeMemoryPath(rootAbs,filePath,{allowMissing:false,expectDirectory:false})) return null;
  const st = lstatSync(filePath,{throwIfNoEntry:false});
  if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_MEMORY_FILE_BYTES) return null;
  charge?.(st.size);
  const parsed = readMemoryFile(filePath);
  if (!parsed || parsed.encodingBlocked) return null;
  return buildRecordFromParsed(parsed,st,{scope,fileName:name,filePath});
}

function prepareIndexEntries(sourceEntries) {
  return sourceEntries
    .map((entry) => redactMemoryRecord(entry))
    .filter((entry) => entry && entry.filePath && !unsafeMemoryPath(entry.filePath))
    .map((entry) => ({
      ...entry,
      id: Number.isInteger(Number(entry.id)) && Number(entry.id) > 0 ? Math.trunc(Number(entry.id)) : '?',
    }))
    .sort((a, b) => {
      const aNum = typeof a.id === 'number' ? a.id : Number.MAX_SAFE_INTEGER;
      const bNum = typeof b.id === 'number' ? b.id : Number.MAX_SAFE_INTEGER;
      return (aNum - bNum) || String(a.fileName || a.filePath).localeCompare(String(b.fileName || b.filePath));
    });
}

/**
 * 原子重建根目录的 MEMORY.md 索引文件（锁内读盘渲染 + 原子写 + beforeReplace 路径二次校验）。
 */
export function rebuildRootIndex(rootDir, scope, entries) {
  const normalizedScope = normalizeMemoryScope(scope);
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root directory is required.');
  }
  const rootAbs = resolve(rootDir);
  const indexPath = join(rootAbs, MEMORY_INDEX_FILENAME);
  const lockPath = `${indexPath}.lock`;

  assertSafeMemoryPath(rootAbs, indexPath, { allowMissing: true, expectDirectory: false });
  assertSafeMemoryPath(rootAbs, lockPath, { allowMissing: true, expectDirectory: false });
  mkdirSync(rootAbs, { recursive: true });
  assertSafeMemoryPath(rootAbs, rootAbs, { allowMissing: false, expectDirectory: true });

  const heading = normalizedScope === 'global' ? '天工全局记忆索引' : '天工项目记忆索引';
  let count = 0;

  withFileLockSync(lockPath, () => {
    const sourceEntries = Array.isArray(entries) ? entries : listRootMemories(rootAbs, normalizedScope);
    const safeEntries = prepareIndexEntries(sourceEntries);
    count = safeEntries.length;
    assertSafeMemoryPath(rootAbs, indexPath, { allowMissing: true, expectDirectory: false });
    atomicWriteFileSync(indexPath, renderMemoryIndex(safeEntries, { heading }), {
      beforeReplace: () => {
        assertSafeMemoryPath(rootAbs, indexPath, { allowMissing: true, expectDirectory: false });
      },
    });
  }, { timeoutMs: 3000, staleMs: 30000 });

  return { filePath: indexPath, count };
}

/**
 * 创建单条原生记忆文件并在释放目录锁后原子重建 MEMORY.md 索引。
 */
export function createRootMemory(rootDir, scope, mem = {}, { verifyWrite, prepareWrite, afterWrite } = {}) {
  const normalizedScope = normalizeMemoryScope(scope);
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root directory is required.');
  }
  if (!mem || typeof mem !== 'object' || Array.isArray(mem)) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Memory payload must be an object.');
  }

  assertNoSecretsInMemoryInput(mem);

  const title = stripControlAndBidi(mem.title || '').trim();
  if (!title) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'title must not be empty.');
  }
  const description = stripControlAndBidi(mem.description || '').trim();
  const body = stripControlAndBidi(mem.body ?? mem.guidance ?? '').trim();
  const why = stripControlAndBidi(mem.why || '').trim();
  const howToApply = stripControlAndBidi(mem.howToApply || '').trim();
  const memoryType = normalizeMemoryType(mem.memoryType ?? mem.type ?? 'lesson', { required: false, fallback: 'lesson' });
  const hosts = normalizeHosts(mem.hosts);
  const origin = stripControlAndBidi(mem.origin || 'tiangong-dsh').trim() || 'tiangong-dsh';
  const createdMs = Number.isFinite(Number(mem.createdMs)) && Number(mem.createdMs) > 0
    ? Math.trunc(Number(mem.createdMs))
    : Date.now();
  const updatedMs = Number.isFinite(Number(mem.updatedMs)) && Number(mem.updatedMs) > 0
    ? Math.trunc(Number(mem.updatedMs))
    : createdMs;

  assertNoSecretsInMemoryInput({ title, description, body, why, howToApply, hosts });

  const rootAbs = resolve(rootDir);
  assertSafeMemoryPath(rootAbs, join(rootAbs, MEMORY_INDEX_FILENAME), { allowMissing: true, expectDirectory: false });
  mkdirSync(rootAbs, { recursive: true });
  assertSafeMemoryPath(rootAbs, rootAbs, { allowMissing: false, expectDirectory: true });

  const repoLockPath = join(rootAbs, '.repo.lock');
  assertSafeMemoryPath(rootAbs, repoLockPath, { allowMissing: true, expectDirectory: false });

  const slug = slugifyMemoryTitle(title);
  let createdRecord = null;

  withFileLockSync(repoLockPath, () => {
    let id = parsePositiveInt(mem.id) ?? 0;
    if (!id) {
      const current = listRootMemories(rootAbs, normalizedScope);
      id = current.reduce((max, item) => (Number.isInteger(item.id) && item.id > max ? item.id : max), 0) + 1;
    }

    const stem = `${id}-${slug}`;
    let fileName = `${stem}.md`;
    let targetPath = join(rootAbs, fileName);
    for (let i = 1; lstatSync(targetPath, { throwIfNoEntry: false }); i += 1) {
      if (i > 1000) {
        throw createMemoryError(MEMORY_ERROR_CODES.CONFLICT, 'Unable to allocate unique filename for memory.');
      }
      fileName = `${stem}-${i + 1}.md`;
      targetPath = join(rootAbs, fileName);
    }

    assertNotIndexFile(targetPath);
    assertSafeMemoryPath(rootAbs, targetPath, { allowMissing: true, expectDirectory: false });

    const serialized = serializeMemoryFile({
      id,
      title,
      description,
      memoryType,
      scope: normalizedScope,
      hosts,
      createdMs,
      updatedMs,
      source: origin,
      body,
      why,
      howToApply,
    });

    if (Buffer.byteLength(serialized, 'utf8') > MAX_MEMORY_FILE_BYTES) {
      throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Serialized memory file exceeds 256 KB limit.');
    }

    replaceMemory(rootAbs, targetPath, serialized, normalizedScope, prepareWrite, {
      beforeReplace: () => {
        assertSafeMemoryPath(rootAbs, targetPath, { allowMissing: true, expectDirectory: false });
        if (lstatSync(targetPath, { throwIfNoEntry: false })) {
          throw createMemoryError(MEMORY_ERROR_CODES.CONFLICT, 'Target memory file appeared concurrently.');
        }
        verifyWrite?.();
      },
    });

    const st = lstatSync(targetPath, { throwIfNoEntry: false });
    const parsed = st ? readMemoryFile(targetPath) : null;
    if (st && parsed && !parsed.encodingBlocked) {
      createdRecord = buildRecordFromParsed(parsed, st, { scope: normalizedScope, fileName, filePath: targetPath });
      afterWrite?.(createdRecord);
    } else {
      createdRecord = redactMemoryRecord({
        key: `${normalizedScope}:${fileName}`,
        id,
        scope: normalizedScope,
        source: normalizedScope,
        readOnly: false,
        memoryType,
        title,
        description,
        body,
        why,
        howToApply,
        fileName,
        filePath: targetPath,
        contentHash: computeMemoryContentHash(serialized),
        createdAt: new Date(createdMs).toISOString(),
        updatedAt: new Date(updatedMs).toISOString(),
        createdMs,
        updatedMs,
        hosts,
        origin: redactTextForOutput(origin),
        triggers: { errorCategories: [], paths: [], keywords: [] },
      });
    }
  }, { timeoutMs: 3000, staleMs: 30000 });

  rebuildRootIndex(rootAbs, normalizedScope);
  return createdRecord;
}

/**
 * 更新单条原生记忆文件并在释放数据锁后原子重建 MEMORY.md 索引；如传递 expectedHash 则执行并发版本校验。
 */
export function updateRootMemory(rootDir, scope, existing, nextMem = {}, { expectedHash = '', verifyWrite, prepareWrite, afterWrite } = {}) {
  const normalizedScope = normalizeMemoryScope(scope);
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root directory is required.');
  }
  if (!nextMem || typeof nextMem !== 'object' || Array.isArray(nextMem)) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Memory update payload must be an object.');
  }

  const rootAbs = resolve(rootDir);
  const rawTarget = existing?.filePath
    ? resolve(existing.filePath)
    : (existing?.fileName ? join(rootAbs, String(existing.fileName)) : '');

  assertNotIndexFile(rawTarget);
  const targetPath = assertSafeMemoryPath(rootAbs, rawTarget, { allowMissing: true, expectDirectory: false });

  if (!lstatSync(rootAbs, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(targetPath, { throwIfNoEntry: false })) {
    throw createMemoryError(MEMORY_ERROR_CODES.NOT_FOUND, 'Target memory file does not exist.', { filePath: targetPath });
  }

  assertNoSecretsInMemoryInput(nextMem);

  const cleanExpected = typeof expectedHash === 'string' ? expectedHash.trim() : '';
  const lockPath = `${targetPath}.lock`;
  assertSafeMemoryPath(rootAbs, lockPath, { allowMissing: true, expectDirectory: false });

  const fileName = basename(targetPath);
  let updatedRecord = null;

  withFileLockSync(lockPath, () => {
    const stBefore = lstatSync(targetPath, { throwIfNoEntry: false });
    if (!stBefore) {
      throw createMemoryError(MEMORY_ERROR_CODES.NOT_FOUND, 'Target memory file does not exist.', { filePath: targetPath });
    }
    assertSafeMemoryPath(rootAbs, targetPath, { allowMissing: false, expectDirectory: false });

    if (cleanExpected) {
      const actualHash = hashMemoryFileBytes(targetPath);
      if (!actualHash || actualHash !== cleanExpected) {
        throw createMemoryError(
          MEMORY_ERROR_CODES.CONFLICT,
          'Memory file was modified concurrently on disk.',
          { filePath: targetPath, expectedHash: cleanExpected, actualHash },
        );
      }
    }

    const diskParsed = readMemoryFile(targetPath);
    if (diskParsed?.encodingBlocked) {
      throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Target memory file encoding is unsupported.');
    }

    const resolvedId = nextMem.id !== undefined
      ? parsePositiveInt(nextMem.id)
      : (parsePositiveInt(diskParsed?.id) ?? parsePositiveInt(existing?.id));

    const title = stripControlAndBidi(nextMem.title ?? diskParsed?.title ?? existing?.title ?? '').trim();
    if (!title) {
      throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'title must not be empty.');
    }
    const description = stripControlAndBidi(nextMem.description ?? diskParsed?.description ?? existing?.description ?? '').trim();
    const body = stripControlAndBidi(nextMem.body ?? nextMem.guidance ?? diskParsed?.body ?? existing?.body ?? '').trim();
    if (!body && nextMem.body !== undefined && !stripControlAndBidi(nextMem.body).trim()) {
      throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'body must not be empty.');
    }
    const why = stripControlAndBidi(nextMem.why ?? diskParsed?.why ?? existing?.why ?? '').trim();
    const howToApply = stripControlAndBidi(nextMem.howToApply ?? diskParsed?.howToApply ?? existing?.howToApply ?? '').trim();
    const memoryType = normalizeMemoryType(
      nextMem.memoryType ?? nextMem.type ?? diskParsed?.memoryType ?? existing?.memoryType ?? 'lesson',
      { required: false, fallback: 'lesson' },
    );
    const hosts = nextMem.hosts !== undefined
      ? normalizeHosts(nextMem.hosts)
      : normalizeHosts(diskParsed?.hosts ?? existing?.hosts ?? []);
    const origin = stripControlAndBidi(nextMem.origin ?? diskParsed?.source ?? existing?.origin ?? 'tiangong-dsh').trim()
      || 'tiangong-dsh';
    const createdFallbackMs = Number.isFinite(Number(existing?.createdMs)) && Number(existing.createdMs) > 0
      ? Math.trunc(Number(existing.createdMs))
      : (stBefore.birthtimeMs > 0 ? Math.trunc(stBefore.birthtimeMs) : Math.trunc(stBefore.mtimeMs || Date.now()));
    const createdMs = resolveTimestampMs(diskParsed?.created, createdFallbackMs);
    const updatedMs = Number.isFinite(Number(nextMem.updatedMs)) && Number(nextMem.updatedMs) > 0
      ? Math.trunc(Number(nextMem.updatedMs))
      : Date.now();

    assertNoSecretsInMemoryInput({ title, description, body, why, howToApply, hosts });

    if (Buffer.byteLength(body, 'utf8') > MEMORY_LIMITS.maxBodyChars * 4) {
      throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Memory body exceeds maximum supported size.');
    }

    const serialized = serializeMemoryFile({
      id: resolvedId,
      title,
      description,
      memoryType,
      scope: normalizedScope,
      hosts,
      createdMs,
      updatedMs,
      source: origin,
      body,
      why,
      howToApply,
    });

    if (Buffer.byteLength(serialized, 'utf8') > MAX_MEMORY_FILE_BYTES) {
      throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Serialized memory file exceeds 256 KB limit.');
    }

    replaceMemory(rootAbs, targetPath, serialized, normalizedScope, prepareWrite, {
      beforeReplace: () => {
        assertSafeMemoryPath(rootAbs, targetPath, { allowMissing: false, expectDirectory: false });
        if (cleanExpected) {
          const currentHash = hashMemoryFileBytes(targetPath);
          if (!currentHash || currentHash !== cleanExpected) {
            throw createMemoryError(
              MEMORY_ERROR_CODES.CONFLICT,
              'Memory file changed concurrently before write.',
              { filePath: targetPath, expectedHash: cleanExpected, actualHash: currentHash },
            );
          }
        }
        verifyWrite?.();
      },
    });

    const stAfter = lstatSync(targetPath, { throwIfNoEntry: false });
    const parsedAfter = stAfter ? readMemoryFile(targetPath) : null;
    if (stAfter && parsedAfter && !parsedAfter.encodingBlocked) {
      updatedRecord = buildRecordFromParsed(parsedAfter, stAfter, {
        scope: normalizedScope,
        fileName,
        filePath: targetPath,
      });
      afterWrite?.(updatedRecord);
    } else {
      updatedRecord = redactMemoryRecord({
        key: `${normalizedScope}:${fileName}`,
        id: resolvedId,
        scope: normalizedScope,
        source: normalizedScope,
        readOnly: false,
        memoryType,
        title,
        description,
        body,
        why,
        howToApply,
        fileName,
        filePath: targetPath,
        contentHash: computeMemoryContentHash(serialized),
        createdAt: new Date(createdMs).toISOString(),
        updatedAt: new Date(updatedMs).toISOString(),
        createdMs,
        updatedMs,
        hosts,
        origin: redactTextForOutput(origin),
        triggers: { errorCategories: [], paths: [], keywords: [] },
      });
    }
  }, { timeoutMs: 3000, staleMs: 30000 });

  rebuildRootIndex(rootAbs, normalizedScope);
  return updatedRecord;
}

/**
 * 删除单条原生记忆文件并在释放数据锁后原子重建 MEMORY.md 索引；严禁删除 MEMORY.md。
 */
export function deleteRootMemory(rootDir, scope, existing, { expectedHash = '', beforeDelete } = {}) {
  const normalizedScope = normalizeMemoryScope(scope);
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root directory is required.');
  }

  const rootAbs = resolve(rootDir);
  const rawTarget = typeof existing === 'string'
    ? resolve(existing)
    : (existing?.filePath
      ? resolve(existing.filePath)
      : (existing?.fileName ? join(rootAbs, String(existing.fileName)) : ''));

  assertNotIndexFile(rawTarget);
  const targetPath = assertSafeMemoryPath(rootAbs, rawTarget, { allowMissing: true, expectDirectory: false });

  if (!lstatSync(rootAbs, { throwIfNoEntry: false })?.isDirectory()) {
    return { deleted: false, filePath: targetPath };
  }

  const cleanExpected = typeof expectedHash === 'string' ? expectedHash.trim() : '';
  const lockPath = `${targetPath}.lock`;
  assertSafeMemoryPath(rootAbs, lockPath, { allowMissing: true, expectDirectory: false });

  let deleted = false;
  withFileLockSync(lockPath, () => {
    const st = lstatSync(targetPath, { throwIfNoEntry: false });
    if (!st) {
      deleted = false;
      return;
    }

    assertSafeMemoryPath(rootAbs, targetPath, { allowMissing: false, expectDirectory: false });

    if (cleanExpected) {
      const actualHash = hashMemoryFileBytes(targetPath);
      if (!actualHash || actualHash !== cleanExpected) {
        throw createMemoryError(
          MEMORY_ERROR_CODES.CONFLICT,
          'Memory file changed concurrently before delete.',
          { filePath: targetPath, expectedHash: cleanExpected, actualHash },
        );
      }
    }

    beforeDelete?.();
    unlinkSync(targetPath);
    deleted = true;
  }, { timeoutMs: 3000, staleMs: 30000 });

  if (lstatSync(rootAbs, { throwIfNoEntry: false })?.isDirectory()) {
    rebuildRootIndex(rootAbs, normalizedScope);
  }
  return { deleted, filePath: targetPath };
}
