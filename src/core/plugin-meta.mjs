/**
 * 龙骑士（Dragon Rider）独立插件元信息、路径解析与安全基础原语
 * 零第三方运行时依赖（仅 Node.js 内置模块）
 */

import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'dragon-rider';
export const PLUGIN_DISPLAY_NAME = '龙骑士';
export const PACKAGE_ID = 'dragon-rider';
export const SIDECAR_ID = 'dragon-rider-bridge';
export const FORK_ORIGIN = 'dragon-rider';
export const FORK_SCHEMA_VERSION = 1;
export const PLUGIN_VERSION = '0.6.0';

export const PLUGIN_REPOSITORY = 'erii0811/TianGong';
export const PLUGIN_REPOSITORY_URL = `https://github.com/${PLUGIN_REPOSITORY}`;
export const UPSTREAM_FORK_REPOSITORY = 'erii08110821/TianGong-cat-ride-dragon';
export const UPSTREAM_REPOSITORY = 'jlxzl/TianGong';
export const UPSTREAM_REPOSITORY_URL = `https://github.com/${UPSTREAM_REPOSITORY}`;
export const UPSTREAM_BASE_VERSION = '1.0.1';

export const PLUGIN_META = Object.freeze({
  id: PLUGIN_ID,
  displayName: PLUGIN_DISPLAY_NAME,
  packageId: PACKAGE_ID,
  sidecarId: SIDECAR_ID,
  version: PLUGIN_VERSION,
  forkOrigin: FORK_ORIGIN,
  forkSchemaVersion: FORK_SCHEMA_VERSION,
  repository: PLUGIN_REPOSITORY,
  repositoryUrl: PLUGIN_REPOSITORY_URL,
  upstreamForkRepository: UPSTREAM_FORK_REPOSITORY,
  upstreamRepository: UPSTREAM_REPOSITORY,
  upstreamRepositoryUrl: UPSTREAM_REPOSITORY_URL,
  upstreamBaseVersion: UPSTREAM_BASE_VERSION,
});

/**
 * 判断仓库标识是否指向原版天工仓库（防止误拉取上游天工覆盖独立插件）
 */
export function isBlockedUpstreamRepo(repoSlug) {
  let clean = String(repoSlug || '').trim();
  if (!clean) return false;
  clean = clean
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  return clean.toLowerCase() === UPSTREAM_REPOSITORY.toLowerCase();
}

/**
 * 解析龙骑士独立插件数据目录（与天工完全隔离）
 */
export function getPluginDataDir(overrideDir) {
  if (overrideDir && typeof overrideDir === 'string' && overrideDir.trim()) {
    return overrideDir.trim();
  }
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return join(hostAppDir(), 'plugin_data', PLUGIN_ID);
}

export function hostAppDir() {
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) return process.env.ANTIGRAVITY_APP_DATA_DIR;
  const data = process.env.PLUGIN_DATA;
  if (data && basename(data) === PLUGIN_ID && basename(dirname(data)) === 'plugin_data') {
    return dirname(dirname(data));
  }
  return join(process.env.GEMINI_HOME || join(homedir(), '.gemini'), 'antigravity');
}

/**
 * 解析龙骑士默认插件安装根目录
 */
export function getDefaultPluginRoot() {
  return join(process.env.ANTIGRAVITY_CONFIG_DIR || process.env.AGY_CONFIG_DIR ||
    join(process.env.GEMINI_HOME || join(homedir(), '.gemini'), 'config'), 'plugins', PLUGIN_ID);
}

/**
 * 校验目标路径及其每一层祖先均为普通非符号链接文件/目录（且非硬链接）
 */
export function requirePlainPath(targetPath, { directory = false, optional = false } = {}) {
  const target = resolve(targetPath);
  const chain = [];
  for (let p = target; dirname(p) !== p; p = dirname(p)) {
    chain.push(p);
  }
  for (const p of chain.reverse()) {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (optional && !st) return undefined;
    const expectDir = p !== target || directory;
    if (!st || st.isSymbolicLink() || (expectDir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) {
      throw new Error('文件或目录不可安全访问');
    }
    if (p === target) return st;
  }
  throw new Error('不处理文件系统根目录');
}

/**
 * 规范化事件与状态键里的标识符，剔除控制字符并限制长度
 */
export function safeSignalIdentifier(raw, maxLen = 128) {
  const clean = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
  return clean.slice(0, maxLen);
}

/**
 * 解包可能被单层或多层 JSON 字符串化的字段值
 */
export function unwrapJsonString(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

/**
 * 解析 Antigravity workspace URI 为本地路径与显示名
 */
export function parseWorkspaceUri(rawUri) {
  const uri = String(rawUri || '').trim();
  if (!uri) return { uri: '', path: '', name: '' };
  if (/^file:\/\//i.test(uri)) {
    try {
      const localPath = fileURLToPath(uri);
      return {
        uri,
        path: localPath,
        name: basename(localPath) || localPath,
      };
    } catch {
      // 回落为路径解析
    }
  }
  const clean = uri.replace(/\/+$/, '');
  return {
    uri,
    path: clean,
    name: basename(clean) || clean,
  };
}

/**
 * 校验会话 ID 是否为安全的纯标识字符（防路径穿越、`.` / `..` 与首尾空白）
 */
export function isSafeConversationId(raw) {
  return typeof raw === 'string' && raw !== '.' && raw !== '..' && /^[A-Za-z0-9._-]{1,128}$/.test(raw);
}
