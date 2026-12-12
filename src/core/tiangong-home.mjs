/**
 * 天工（TianGong）用户级目录契约（~/.tiangong，可用环境变量 TIANGONG_HOME 改位置）
 * - 跨宿主共享：记忆文件、常驻规则、技能库、演进数据库；各宿主插件数据目录只保留本宿主运行状态
 * - 项目记忆目录名为「工作区目录名-工作区哈希前 8 位」，内含 MEMORY.md 索引与 workspace.json
 * - 零第三方依赖、全链路 Fail-Open、所有写入 UTF-8 无 BOM
 */

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry } from './atomic-fs.mjs';

export const TIANGONG_HOME_ENV = 'TIANGONG_HOME';
/**
 * 隔离开关：置为 1 时，显式传入的插件数据目录（或 PLUGIN_DATA）各自带一个嵌套天工目录 <dataDir>/.tiangong-home，
 * 供单元测试与隔离实机实例在同一进程内使用多个互不干扰的天工目录；正式运行不设置
 */
export const TIANGONG_HOME_PER_DATA_DIR_ENV = 'TIANGONG_HOME_PER_DATA_DIR';
export const NESTED_TIANGONG_HOME_DIRNAME = '.tiangong-home';
export const TIANGONG_HOME_DIRNAME = '.tiangong';
export const TIANGONG_DIR_VERSION = 1;
export const PROJECT_DIR_HASH_CHARS = 8;
export const MAX_PROJECT_DIR_NAME_CHARS = 40;

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_WORKSPACE_JSON_BYTES = 16 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// 进程内「工作区哈希 -> 项目记忆目录」解析缓存（键含天工目录，目录被删除时自动失效）
const projectDirCache = new Map();
const MAX_PROJECT_DIR_CACHE = 512;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 解析天工用户级目录：显式传入 > 环境变量 TIANGONG_HOME > ~/.tiangong
 * @param {string | { tiangongHome?: string }} [opts]
 */
export function resolveTiangongHome(opts) {
  if (typeof opts === 'string' && opts.trim()) {
    return resolve(opts.trim());
  }
  const explicit = isPlainObject(opts) ? opts.tiangongHome : '';
  if (typeof explicit === 'string' && explicit.trim()) {
    return resolve(explicit.trim());
  }
  const envHome = process.env[TIANGONG_HOME_ENV];
  if (typeof envHome === 'string' && envHome.trim()) {
    return resolve(envHome.trim());
  }
  return join(homedir(), TIANGONG_HOME_DIRNAME);
}

/**
 * 供接收插件数据目录参数的数据模块解析天工目录：显式 tiangongHome > 隔离开关下的嵌套目录 > resolveTiangongHome()
 * @param {string | { dataDir?: string, appDataDir?: string, tiangongHome?: string }} [dataDirOrOpts]
 */
export function resolveTiangongHomeForData(dataDirOrOpts) {
  const opts = typeof dataDirOrOpts === 'string'
    ? { dataDir: dataDirOrOpts }
    : (isPlainObject(dataDirOrOpts) ? dataDirOrOpts : {});
  if (typeof opts.tiangongHome === 'string' && opts.tiangongHome.trim()) {
    return resolve(opts.tiangongHome.trim());
  }
  if (process.env[TIANGONG_HOME_PER_DATA_DIR_ENV] === '1') {
    let explicitDir = '';
    if (typeof opts.dataDir === 'string' && opts.dataDir.trim()) {
      explicitDir = opts.dataDir.trim();
    } else if (typeof opts.appDataDir === 'string' && opts.appDataDir.trim()) {
      explicitDir = join(opts.appDataDir.trim(), 'plugin_data', 'tiangong');
    } else if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) {
      explicitDir = process.env.PLUGIN_DATA.trim();
    }
    if (explicitDir) return join(resolve(explicitDir), NESTED_TIANGONG_HOME_DIRNAME);
  }
  return resolveTiangongHome();
}

export function getTiangongConfigPath(opts) {
  return join(resolveTiangongHome(opts), 'config.json');
}

export function getTiangongDbDir(opts) {
  return join(resolveTiangongHome(opts), 'db');
}

export function getTiangongMemoryDir(opts) {
  return join(resolveTiangongHome(opts), 'memory');
}

export function getGlobalMemoryDir(opts) {
  return join(getTiangongMemoryDir(opts), 'global');
}

export function getProjectsMemoryRoot(opts) {
  return join(getTiangongMemoryDir(opts), 'projects');
}

export function getTiangongBackupsDir(opts) {
  return join(resolveTiangongHome(opts), 'backups');
}

/**
 * 默认配置：
 * - hosts.<宿主>.enabled：天工技能库生成到该宿主的用户级技能目录（AG 默认开；Claude 默认关，没有 Claude 配置目录时不可开）
 * - imports.<来源>：外部记忆导入（默认关闭）；links 为编码目录名到工作区的手动关联，hintDismissedAt 为一次性提示关闭时间，
 *   everEnabledAt 为第一次开启导入的时间（开启过又关闭的来源不再低频检测、不再提示）
 */
export function buildDefaultTiangongConfig(now = Date.now()) {
  return {
    dirVersion: TIANGONG_DIR_VERSION,
    createdAt: new Date(Number(now) || Date.now()).toISOString(),
    hosts: {
      antigravity: { enabled: true },
      claude: { enabled: false }
    },
    imports: {
      claude: { enabled: false, links: {}, hintDismissedAt: 0, everEnabledAt: 0 }
    }
  };
}

function mergeConfigDefaults(defaults, current) {
  if (!isPlainObject(current)) return defaults;
  const out = { ...defaults };
  for (const [key, val] of Object.entries(current)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (isPlainObject(val) && isPlainObject(defaults[key])) {
      out[key] = mergeConfigDefaults(defaults[key], val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * 读取 config.json（缺失、BOM、超限或损坏时返回默认配置，不写盘）
 */
export function readTiangongConfig(opts) {
  const defaults = buildDefaultTiangongConfig();
  try {
    const cfgPath = getTiangongConfigPath(opts);
    if (!existsSync(cfgPath)) return defaults;
    const buf = readFileSyncWithRetry(cfgPath, { encoding: null });
    if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_CONFIG_BYTES) return defaults;
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return defaults;
    const parsed = JSON.parse(buf.toString('utf8'));
    return mergeConfigDefaults(defaults, parsed);
  } catch {
    return defaults;
  }
}

/**
 * 按浅层对象合并写入 config.json（原子落盘，无 BOM）
 */
export function updateTiangongConfig(patch, opts) {
  const current = readTiangongConfig(opts);
  const next = mergeConfigDefaults(current, isPlainObject(patch) ? patch : {});
  next.dirVersion = TIANGONG_DIR_VERSION;
  atomicWriteFileSync(getTiangongConfigPath(opts), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * 确保天工目录骨架存在：config.json、db/、memory/global/、memory/projects/
 * 幂等、Fail-Open，返回 { ok, home, created }
 */
export function ensureTiangongHome(opts, { now = Date.now() } = {}) {
  const home = resolveTiangongHome(opts);
  let created = false;
  try {
    if (!existsSync(home)) created = true;
    for (const dir of [home, getTiangongDbDir(home), getGlobalMemoryDir(home), getProjectsMemoryRoot(home)]) {
      mkdirSync(dir, { recursive: true });
    }
    const cfgPath = getTiangongConfigPath(home);
    if (!existsSync(cfgPath)) {
      atomicWriteFileSync(cfgPath, `${JSON.stringify(buildDefaultTiangongConfig(now), null, 2)}\n`);
    }
    return { ok: true, home, created };
  } catch (err) {
    return { ok: false, home, created, error: String(err?.message || err) };
  }
}

/**
 * 把工作区目录名清洗为可跨平台使用的目录名片段（去掉非法字符与首尾点空格，限长）
 */
export function sanitizeProjectDirName(rawName) {
  const cleaned = String(rawName ?? '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '');
  const chars = Array.from(cleaned).slice(0, MAX_PROJECT_DIR_NAME_CHARS).join('');
  return chars.replace(/[.\-\s]+$/g, '') || 'workspace';
}

function normalizeHash(workspaceHash) {
  const raw = String(workspaceHash ?? '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw) && !/^[.-]+$/.test(raw) ? raw : '';
}

function readWorkspaceJsonHash(dirPath) {
  try {
    const p = join(dirPath, 'workspace.json');
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_WORKSPACE_JSON_BYTES) return '';
    const parsed = JSON.parse(String(readFileSyncWithRetry(p) || ''));
    return normalizeHash(parsed?.workspaceHash);
  } catch {
    return '';
  }
}

function setProjectDirCache(key, value) {
  if (!projectDirCache.has(key) && projectDirCache.size >= MAX_PROJECT_DIR_CACHE) {
    const oldest = projectDirCache.keys().next().value;
    if (oldest !== undefined) projectDirCache.delete(oldest);
  }
  projectDirCache.set(key, value);
}

/**
 * 查找工作区对应的项目记忆目录（按「-哈希前 8 位」后缀匹配并以 workspace.json 的完整哈希消歧）
 * 未找到返回空串；不创建目录
 */
export function findProjectMemoryDir(workspaceHash, opts) {
  const wsHash = normalizeHash(workspaceHash);
  if (!wsHash) return '';
  const root = getProjectsMemoryRoot(opts);
  const cacheKey = `${root}\u0000${wsHash}`;
  const cached = projectDirCache.get(cacheKey);
  if (cached && existsSync(cached)) return cached;
  projectDirCache.delete(cacheKey);
  if (!existsSync(root)) return '';
  const suffix = `-${wsHash.slice(0, PROJECT_DIR_HASH_CHARS)}`.toLowerCase();
  let fallback = '';
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith(suffix)) continue;
      const full = join(root, entry.name);
      const storedHash = readWorkspaceJsonHash(full);
      if (storedHash && storedHash.toLowerCase() === wsHash.toLowerCase()) {
        setProjectDirCache(cacheKey, full);
        return full;
      }
      if (!storedHash && !fallback) fallback = full;
    }
  } catch {
    return '';
  }
  if (fallback) setProjectDirCache(cacheKey, fallback);
  return fallback;
}

/**
 * 解析（必要时创建）工作区的项目记忆目录：<memory/projects>/<名称>-<哈希前 8 位>
 * 名称取 workspaceRoot 末级目录名，缺失时用 workspace；目录名一经创建不再随名称改变
 */
export function resolveProjectMemoryDir(workspaceHash, { workspaceRoot = '', name = '', create = false, tiangongHome } = {}) {
  const wsHash = normalizeHash(workspaceHash);
  if (!wsHash) return '';
  const opts = { tiangongHome };
  const existing = findProjectMemoryDir(wsHash, opts);
  if (existing) return existing;
  const rawName = String(name || '').trim() ||
    (workspaceRoot ? basename(String(workspaceRoot).replace(/[\\/]+$/, '')) : '');
  const dirName = `${sanitizeProjectDirName(rawName)}-${wsHash.slice(0, PROJECT_DIR_HASH_CHARS)}`;
  const full = join(getProjectsMemoryRoot(opts), dirName);
  if (create) {
    try {
      mkdirSync(full, { recursive: true });
      setProjectDirCache(`${getProjectsMemoryRoot(opts)}\u0000${wsHash}`, full);
    } catch {
      return '';
    }
  }
  return full;
}

/**
 * 列出全部项目记忆目录（只读，Fail-Open）
 */
export function listProjectMemoryDirs(opts) {
  const root = getProjectsMemoryRoot(opts);
  try {
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name));
  } catch {
    return [];
  }
}

/**
 * 清空项目目录解析缓存（供单元测试隔离）
 */
export function clearProjectDirCache() {
  projectDirCache.clear();
}
