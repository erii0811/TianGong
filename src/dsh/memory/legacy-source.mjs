/**
 * 天工 DSH 只读外部源读取器（~/.tiangong/memory）
 * - 严格纯只读访问：绝不对 ~/.tiangong 执行任何修改操作
 * - 严格过滤符号链接与 realpath 逃逸；目录不存在或不可读时 Fail-Open 返回空数组
 * - 所有读取出的记忆条目强制经过 redactMemoryRecord 脱敏并标记 readOnly: true
 */

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MEMORY_TYPES } from '../shared/constants.mjs';
import { MEMORY_INDEX_FILENAME, hashMemoryFileBytes, readMemoryFile } from '../../upstream/memory-files.mjs';
import { BIDI_CONTROL_RE } from '../../upstream/privacy-redact.mjs';
import { findProjectMemoryDir, resolveTiangongHome, unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import { workspaceHash } from '../../upstream/workspace-key.mjs';
import {
  findCredentialsWithBidiCuts,
  normalizeHosts,
  redactMemoryRecord,
  redactTextForOutput,
  stripControlAndBidi,
} from './types.mjs';

const MAX_MEMORY_FILE_BYTES = 256 * 1024;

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

function resolveLegacyLayout(legacyPath) {
  const defaultTiangongHome = resolveTiangongHome();
  const defaultLegacyMemoryDir = join(defaultTiangongHome, 'memory');

  if (typeof legacyPath === 'string' && legacyPath.trim()) {
    const cleaned = stripControlAndBidi(legacyPath).trim();
    if (
      !cleaned
      || legacyPath.includes('\0')
      || unsafeMemoryPath(legacyPath)
      || unsafeMemoryPath(cleaned)
      || findCredentialsWithBidiCuts(legacyPath).length > 0
    ) {
      return {
        unsafe: true,
        tiangongHome: '',
        legacyMemoryDir: '',
        defaultTiangongHome,
        defaultLegacyMemoryDir,
      };
    }
    const resolved = resolve(cleaned);
    if (basename(resolved).toLowerCase() === 'memory') {
      return {
        unsafe: false,
        tiangongHome: dirname(resolved),
        legacyMemoryDir: resolved,
        defaultTiangongHome,
        defaultLegacyMemoryDir,
      };
    }
    return {
      unsafe: false,
      tiangongHome: resolved,
      legacyMemoryDir: join(resolved, 'memory'),
      defaultTiangongHome,
      defaultLegacyMemoryDir,
    };
  }

  return {
    unsafe: false,
    tiangongHome: defaultTiangongHome,
    legacyMemoryDir: defaultLegacyMemoryDir,
    defaultTiangongHome,
    defaultLegacyMemoryDir,
  };
}

/**
 * 纯计算解析只读外部源 `~/.tiangong/memory` 路径（零磁盘 I/O）。
 */
export function resolveLegacyMemoryDir(legacyPath = '') {
  return resolveLegacyLayout(legacyPath).legacyMemoryDir;
}

function resolveSafeSubdir(dirPath, realMemRoot) {
  if (!dirPath) return { ok: false, reason: 'not_found' };
  let st;
  try {
    st = lstatSync(dirPath, { throwIfNoEntry: false });
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (!st) return { ok: false, reason: 'not_found' };
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink_blocked' };
  if (!st.isDirectory()) return { ok: false, reason: 'not_directory' };
  try {
    const realDir = safeRealpath(dirPath);
    if (!isRealPathInside(realMemRoot, realDir, { allowEqual: false })) {
      return { ok: false, reason: 'symlink_blocked' };
    }
    return { ok: true, realDir };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

function resolveLegacyProjectDir(tiangongHome, workspaceRoot) {
  if (!tiangongHome || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return '';
  const cleanedWs = stripControlAndBidi(workspaceRoot).trim();
  if (
    !cleanedWs
    || workspaceRoot.includes('\0')
    || unsafeMemoryPath(workspaceRoot)
    || unsafeMemoryPath(cleanedWs)
    || findCredentialsWithBidiCuts(workspaceRoot).length > 0
  ) {
    return '';
  }
  try {
    const wsHash = workspaceHash(cleanedWs, { collapseWorktree: true, requireExists: false });
    if (!wsHash) return '';
    return findProjectMemoryDir(wsHash, { tiangongHome }) || '';
  } catch {
    return '';
  }
}

function scanLegacyDir(dirPath, realMemRoot, { source, scope, budget }) {
  const checkedDir = resolveSafeSubdir(dirPath, realMemRoot);
  if (!checkedDir.ok) return [];

  let names;
  try {
    names = readdirSync(dirPath);
  } catch {
    return [];
  }

  names.sort((a, b) => a.localeCompare(b));
  const out = [];

  for (const name of names) {
    if (budget && --budget.entries<0) { budget.partial=true; break; }
    if (!name || name.startsWith('.')) continue;
    if (/\.(?:tmp|lock)$/i.test(name)) continue;
    if (!/\.md$/i.test(name)) continue;
    if (name.toUpperCase() === MEMORY_INDEX_FILENAME.toUpperCase()) continue;
    const hasBidi = BIDI_CONTROL_RE.test(name);
    BIDI_CONTROL_RE.lastIndex = 0;
    if (name.includes('\0') || hasBidi || unsafeMemoryPath(name)) continue;

    const filePath = join(dirPath, name);
    let st;
    try {
      st = lstatSync(filePath, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) continue;
    if (st.size <= 0 || st.size > MAX_MEMORY_FILE_BYTES) continue;

    try {
      const realFile = safeRealpath(filePath);
      if (!isRealPathInside(realMemRoot, realFile, { allowEqual: false })) continue;
    } catch {
      continue;
    }

    if (budget && (budget.left-=st.size)<0) { budget.partial=true; break; }
    const parsed = readMemoryFile(filePath);
    if (!parsed || parsed.encodingBlocked) continue;

    const fallbackCreatedMs = st.birthtimeMs > 0 ? Math.trunc(st.birthtimeMs) : Math.trunc(st.mtimeMs || Date.now());
    const fallbackUpdatedMs = Math.trunc(st.mtimeMs || fallbackCreatedMs);
    const createdMs = resolveTimestampMs(parsed.created, fallbackCreatedMs);
    const updatedMs = resolveTimestampMs(parsed.updated, fallbackUpdatedMs);
    const rawTitle = redactTextForOutput(parsed.title || '').trim();
    const fallbackTitle = redactTextForOutput(basename(name, extname(name))).trim() || 'Untitled';
    const memoryType = MEMORY_TYPES.includes(parsed.memoryType) ? parsed.memoryType : 'lesson';
    const origin = redactTextForOutput(parsed.source || 'tiangong-legacy').trim() || 'tiangong-legacy';

    out.push(redactMemoryRecord({
      key: `${source}:${name}`,
      id: Number.isInteger(parsed.id) && parsed.id > 0 && !parsed.invalidId ? parsed.id : null,
      scope,
      source,
      readOnly: true,
      memoryType,
      title: rawTitle || fallbackTitle,
      description: redactTextForOutput(parsed.description || '').trim(),
      body: redactTextForOutput(parsed.body || '').trim(),
      why: redactTextForOutput(parsed.why || '').trim(),
      howToApply: redactTextForOutput(parsed.howToApply || '').trim(),
      fileName: name,
      filePath,
      contentHash: parsed.contentHash || hashMemoryFileBytes(filePath),
      createdAt: new Date(createdMs).toISOString(),
      updatedAt: new Date(updatedMs).toISOString(),
      createdMs,
      updatedMs,
      hosts: normalizeHosts(parsed.hosts),
      origin,
      triggers: { errorCategories: [], paths: [], keywords: [] },
    }));
  }

  return out;
}

/**
 * 只读探测 ~/.tiangong/memory 外部源目录状态与路径解析结果（Fail-Open）。
 */
export function inspectLegacySource({ legacyPath = '', workspaceRoot = '' } = {}) {
  const layout = resolveLegacyLayout(legacyPath);
  const baseResult = {
    tiangongHome: layout.tiangongHome,
    legacyMemoryDir: layout.legacyMemoryDir,
    defaultTiangongHome: layout.defaultTiangongHome,
    defaultLegacyMemoryDir: layout.defaultLegacyMemoryDir,
    exists: false,
    readable: false,
    globalDir: layout.legacyMemoryDir ? join(layout.legacyMemoryDir, 'global') : '',
    globalExists: false,
    projectDir: '',
    projectExists: false,
    blockedReason: '',
  };

  if (layout.unsafe || !layout.legacyMemoryDir) {
    return { ...baseResult, blockedReason: 'unsafe_path' };
  }

  let memSt;
  try {
    memSt = lstatSync(layout.legacyMemoryDir, { throwIfNoEntry: false });
  } catch {
    return { ...baseResult, blockedReason: 'unreadable' };
  }

  if (!memSt) {
    return { ...baseResult, blockedReason: 'not_found' };
  }
  if (memSt.isSymbolicLink() || !memSt.isDirectory()) {
    return { ...baseResult, blockedReason: 'symlink_blocked' };
  }

  let realMemRoot;
  try {
    const homeSt = lstatSync(layout.tiangongHome, { throwIfNoEntry: false });
    if (homeSt?.isSymbolicLink()) {
      return { ...baseResult, blockedReason: 'symlink_blocked' };
    }
    realMemRoot = safeRealpath(layout.legacyMemoryDir);
    readdirSync(layout.legacyMemoryDir);
  } catch {
    return { ...baseResult, exists: true, readable: false, blockedReason: 'unreadable' };
  }

  const globalCheck = resolveSafeSubdir(baseResult.globalDir, realMemRoot);
  const projectDir = resolveLegacyProjectDir(layout.tiangongHome, workspaceRoot);
  const projectCheck = projectDir ? resolveSafeSubdir(projectDir, realMemRoot) : { ok: false };

  return {
    ...baseResult,
    exists: true,
    readable: true,
    globalExists: globalCheck.ok,
    projectDir: projectCheck.ok ? projectDir : '',
    projectExists: projectCheck.ok,
    blockedReason: '',
  };
}

/**
 * 只读加载 ~/.tiangong/memory 的全局记忆与同工作区项目记忆（Fail-Open 返回经脱敏数组）。
 */
export function readLegacyMemories({ legacyPath = '', workspaceRoot = '', budget } = {}) {
  try {
    const layout = resolveLegacyLayout(legacyPath);
    if (layout.unsafe || !layout.legacyMemoryDir) return [];

    const homeSt = lstatSync(layout.tiangongHome, { throwIfNoEntry: false });
    if (homeSt?.isSymbolicLink()) return [];

    const memSt = lstatSync(layout.legacyMemoryDir, { throwIfNoEntry: false });
    if (!memSt || memSt.isSymbolicLink() || !memSt.isDirectory()) return [];

    const realMemRoot = safeRealpath(layout.legacyMemoryDir);
    const projectDir = resolveLegacyProjectDir(layout.tiangongHome, workspaceRoot);
    const projectRecords = projectDir
      ? scanLegacyDir(projectDir, realMemRoot, { source: 'legacy-project', scope: 'project', budget })
      : [];
    const globalDir = join(layout.legacyMemoryDir, 'global');
    const globalRecords = scanLegacyDir(globalDir, realMemRoot, { source: 'legacy-global', scope: 'global', budget });

    return [...projectRecords, ...globalRecords];
  } catch {
    return [];
  }
}
