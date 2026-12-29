/**
 * 天工 DSH 记忆双根目录解析与路径安全守卫
 * - 全局记忆：<dshHome>/tiangong/memory
 * - 项目记忆：<normalizedWorkspaceRoot>/.tiangong-dsh/memory
 * - 逐段校验符号链接与硬链接，并使用 realpathSync.native 守卫包含关系
 */

import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { GLOBAL_MEMORY_REL_DIR, PROJECT_MEMORY_REL_DIR } from '../shared/constants.mjs';
import { resolveDshHome } from '../config/store.mjs';
import { BIDI_CONTROL_RE } from '../../upstream/privacy-redact.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { normalizeWorkspaceRoot, realpathWithNearestAncestor, workspaceHash } from '../../upstream/workspace-key.mjs';
import { MEMORY_ERROR_CODES, createMemoryError, stripControlAndBidi } from './types.mjs';

/**
 * 优先调用 realpathSync.native 以还原 Windows 磁盘真实大小写，异常时回落至 realpathSync。
 */
export function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 某些虚拟卷或测试替身不支持 native，回退标准 realpathSync
    }
  }
  return realpathSync(targetPath);
}

/**
 * 判断真实路径 targetReal 是否位于 rootReal 之内（兼容 Windows 大小写无关比较）。
 */
export function isRealPathInside(rootReal, targetReal, { allowEqual = false } = {}) {
  const normRoot = process.platform === 'win32' ? resolve(rootReal).toLowerCase() : resolve(rootReal);
  const normTarget = process.platform === 'win32' ? resolve(targetReal).toLowerCase() : resolve(targetReal);
  const rel = relative(normRoot, normTarget);
  if (!rel) return allowEqual;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function hasNullOrBidiOrUnsafe(value) {
  if (typeof value !== 'string') return true;
  if (value.includes('\0') || BIDI_CONTROL_RE.test(value)) {
    BIDI_CONTROL_RE.lastIndex = 0;
    return true;
  }
  BIDI_CONTROL_RE.lastIndex = 0;
  return unsafeMemoryPath(value);
}

function hasDotDotSegment(rawPath) {
  return String(rawPath).split(/[\\/]+/).includes('..');
}

function assertSafeRootAndAncestors(rootAbs, allowMissing) {
  const rootSt = lstatSync(rootAbs, { throwIfNoEntry: false });
  if (rootSt) {
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw createMemoryError(
        MEMORY_ERROR_CODES.PATH_VIOLATION,
        'Memory root directory must be a regular directory (symlinks are forbidden).',
      );
    }
    return true;
  }
  if (!allowMissing) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root directory does not exist.');
  }

  let cur = dirname(rootAbs);
  while (true) {
    const lst = lstatSync(cur, { throwIfNoEntry: false });
    if (lst) {
      let st;
      try {
        st = statSync(cur);
      } catch {
        throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root ancestor is inaccessible.');
      }
      if (!st.isDirectory()) {
        throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root ancestor is not a directory.');
      }
      return false;
    }
    const parent = dirname(cur);
    if (parent === cur) {
      throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory root filesystem anchor does not exist.');
    }
    cur = parent;
  }
}

/**
 * 断言 targetPath 严格位于 rootDir 安全边界内，拒绝空字节、脱敏回灌路径、`..` 越界、符号链接与硬链接。
 */
export function assertSafeMemoryPath(rootDir, targetPath, options = {}) {
  return verifyPath(rootDir,targetPath,options,3);
}

function verifyPath(rootDir,targetPath,{allowMissing=true,expectDirectory=false},remaining) {
  if (typeof rootDir !== 'string' || !rootDir.trim() || hasNullOrBidiOrUnsafe(rootDir)) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Invalid memory root directory.');
  }
  if (typeof targetPath !== 'string' || !targetPath.trim() || hasNullOrBidiOrUnsafe(targetPath)) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Invalid or unsafe memory target path.');
  }
  if (hasDotDotSegment(targetPath)) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory target path must not contain ".." segments.');
  }

  const rootAbs = resolve(rootDir);
  const targetAbs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootAbs, targetPath);
  const rel = relative(rootAbs, targetAbs);

  if (!rel) {
    if (!expectDirectory) {
      throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory file path must be inside the root directory.');
    }
  } else if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory target path escapes the memory root directory.');
  }

  const rootExists = assertSafeRootAndAncestors(rootAbs, allowMissing);
  const parts = rel ? rel.split(sep).filter(Boolean) : [];
  let current = rootAbs;
  let lastExisting = rootExists ? rootAbs : '';
  let leafExists = rootExists && parts.length === 0;

  for (let i = 0; i < parts.length; i += 1) {
    current = join(current, parts[i]);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (!st) {
      if (!allowMissing) {
        throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory target path does not exist.');
      }
      break;
    }
    if (st.isSymbolicLink()) {
      throw createMemoryError(
        MEMORY_ERROR_CODES.PATH_VIOLATION,
        'Symbolic links and junctions are forbidden inside memory directory.',
      );
    }
    const isLeaf = i === parts.length - 1;
    if (expectDirectory || !isLeaf) {
      if (!st.isDirectory()) {
        throw createMemoryError(
          MEMORY_ERROR_CODES.PATH_VIOLATION,
          'Expected a regular directory along memory path.',
        );
      }
    } else if (!st.isFile() || st.nlink > 1) {
      throw createMemoryError(
        MEMORY_ERROR_CODES.PATH_VIOLATION,
        'Memory file must be a regular file without hard links.',
      );
    }
    lastExisting = current;
    if (isLeaf) leafExists = true;
  }

  if (!allowMissing && !leafExists) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Memory target path does not exist.');
  }

  if (rootExists) {
    let realRoot;
    let realLast;
    let fellBackToParent = false;
    try {
      realRoot = safeRealpath(rootAbs);
      try {
        realLast = safeRealpath(lastExisting || rootAbs);
      } catch (leafErr) {
        // 并发跨进程场景下（例如相邻进程刚释放并删除 .lock 文件），allowMissing 的叶节点可能在 lstatSync 与 realpathSync 之间消失；
        // 仅在 ENOENT 且允许缺失时回退核验已逐段校验过的直接父目录，不放宽符号链接或越界防护。
        if (allowMissing && lastExisting && lastExisting === targetAbs && leafErr?.code === 'ENOENT') {
          const parentPath = dirname(targetAbs);
          realLast = safeRealpath(parentPath);
          fellBackToParent = true;
        } else {
          throw leafErr;
        }
      }
    } catch {
      throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Failed to resolve realpath for memory directory.');
    }
    const allowEqual = expectDirectory
      || (parts.length > 0 && (lastExisting === rootAbs || (fellBackToParent && dirname(targetAbs) === rootAbs)));
    if (!isRealPathInside(realRoot, realLast, { allowEqual })) {
      // Windows 释放锁时，原文件句柄可能短暂解析到 NTFS 删除队列。不能接受那个路径。
      // 只对可缺失的锁文件从根重新逐段核验。普通文件、持久越界和链接仍拒绝。
      if (remaining>0 && process.platform==='win32' && allowMissing && !expectDirectory
        && lastExisting===targetAbs && targetAbs.endsWith('.lock')
        && /^[a-z]:\\\$Extend\\\$Deleted\\[a-f0-9]+$/i.test(realLast)) {
        return verifyPath(rootDir,targetPath,{allowMissing,expectDirectory},remaining-1);
      }
      throw createMemoryError(
        MEMORY_ERROR_CODES.PATH_VIOLATION,
        'Resolved memory path escapes the memory root boundary.',
      );
    }
  } else {
    let realRootVirtual;
    let realTargetVirtual;
    try {
      realRootVirtual = realpathWithNearestAncestor(rootAbs);
      realTargetVirtual = realpathWithNearestAncestor(targetAbs);
    } catch {
      throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Failed to resolve ancestor realpath for memory path.');
    }
    if (!isRealPathInside(realRootVirtual, realTargetVirtual, { allowEqual: expectDirectory })) {
      throw createMemoryError(
        MEMORY_ERROR_CODES.PATH_VIOLATION,
        'Resolved memory path escapes the memory root boundary.',
      );
    }
  }

  return targetAbs;
}

/**
 * 布尔版安全路径检查（内部调用 assertSafeMemoryPath，越界或非法返回 false）。
 */
export function isSafeMemoryPath(rootDir, targetPath, options = {}) {
  try {
    assertSafeMemoryPath(rootDir, targetPath, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析全局天工 DSH 记忆目录：<dshHome>/tiangong/memory。
 */
export function resolveGlobalMemoryDir({ dshHome, create = false } = {}) {
  const baseHome = resolveDshHome({ dshHome });
  if (hasNullOrBidiOrUnsafe(baseHome)) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Invalid DSH home directory.');
  }
  const memoryDir = resolve(baseHome, GLOBAL_MEMORY_REL_DIR);
  assertSafeMemoryPath(baseHome, memoryDir, { allowMissing: true, expectDirectory: true });
  if (create) {
    mkdirSync(memoryDir, { recursive: true });
    assertSafeMemoryPath(baseHome, memoryDir, { allowMissing: false, expectDirectory: true });
  }
  return memoryDir;
}

/**
 * 解析项目级天工 DSH 记忆目录：<normalizedWorkspaceRoot>/.tiangong-dsh/memory。
 */
export function resolveProjectMemoryDir(workspaceRoot, { create = false, requireExists = create } = {}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw createMemoryError(MEMORY_ERROR_CODES.WORKSPACE_REQUIRED, 'Workspace root is required for project memory.');
  }
  if (hasNullOrBidiOrUnsafe(workspaceRoot)) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Workspace root path contains unsafe characters.');
  }

  const trimmed = workspaceRoot.trim();
  const existingSt = lstatSync(resolve(trimmed), { throwIfNoEntry: false });
  if (existingSt && !existingSt.isDirectory()) {
    if (existingSt.isSymbolicLink()) {
      let resolvedTarget;
      try {
        resolvedTarget = statSync(resolve(trimmed));
      } catch {
        throw createMemoryError(MEMORY_ERROR_CODES.WORKSPACE_REQUIRED, 'Workspace root directory is inaccessible.');
      }
      if (!resolvedTarget.isDirectory()) {
        throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Workspace root must be a directory.');
      }
    } else {
      throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, 'Workspace root must be a directory.');
    }
  }

  let normalizedRoot;
  try {
    normalizedRoot = normalizeWorkspaceRoot(trimmed, {
      collapseWorktree: true,
      requireExists: Boolean(requireExists),
    });
  } catch (err) {
    throw createMemoryError(
      MEMORY_ERROR_CODES.WORKSPACE_REQUIRED,
      err?.message || 'Workspace root does not exist or is invalid.',
    );
  }

  const rootAbs = resolve(normalizedRoot);
  const memoryDir = resolve(rootAbs, PROJECT_MEMORY_REL_DIR);
  assertSafeMemoryPath(rootAbs, memoryDir, { allowMissing: true, expectDirectory: true });
  if (create) {
    mkdirSync(memoryDir, { recursive: true });
    assertSafeMemoryPath(rootAbs, memoryDir, { allowMissing: false, expectDirectory: true });
  }
  return memoryDir;
}

/**
 * 将外部记忆键（`global:<fileName>` / `project:<fileName>`）映射为全局 `memoryMeta` 表中的隔离存储键。
 * - 全局记忆保持 `global:<fileName>`；
 * - 项目记忆加入折叠 worktree 后的工作区哈希 `project:<wsHash>:<fileName>`，防止多工作区互相覆盖/误删。
 */
export function resolveMemoryMetaKey(recordKey, workspaceRoot = '') {
  const cleanKey = String(recordKey || '').trim();
  if (cleanKey.startsWith('global:')) return cleanKey;
  if (!cleanKey.startsWith('project:')) return '';
  const cleanWs = typeof workspaceRoot === 'string' ? stripControlAndBidi(workspaceRoot).trim() : '';
  if (!cleanWs || cleanWs.includes('\0') || unsafeMemoryPath(cleanWs)) return '';
  try {
    const wsHash = workspaceHash(cleanWs, { collapseWorktree: true, requireExists: false });
    return wsHash ? `project:${wsHash}:${cleanKey.slice('project:'.length)}` : '';
  } catch {
    return '';
  }
}
