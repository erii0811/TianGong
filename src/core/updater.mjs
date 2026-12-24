/**
 * 龙骑士（Dragon Rider）独立热更新核心引擎（契约 updater-engine-v1）
 * - 零第三方运行时依赖（仅 Node.js 内置模块），零原版天工模块耦合
 * - 全链路拦截上游原版仓 jlxzl/TianGong 与非龙骑士发行包，严格 HTTPS GitHub 下载白名单 + 流式字节上限 + SHA-256 校验
 * - 基于 dragon-runs 账本 + Hook 活跃窗口的空闲判定，跨进程文件锁保护，先释锁再触发 Sidecar 停止/自重启
 * - 全路径 Fail-Open，不阻断宿主正常运行
 */

import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  atomicWriteFileSync,
  isPidAlive,
  readFileSyncWithRetry,
  sleepSyncMs,
  withFileLockSync
} from './atomic-fs.mjs';
import {
  FORK_ORIGIN,
  PLUGIN_REPOSITORY,
  PLUGIN_VERSION,
  SIDECAR_ID,
  requirePlainPath
} from './plugin-meta.mjs';
import { DEFAULT_AUTO_UPDATE, getPluginDataDir, loadSettings } from './settings.mjs';
import {
  MAX_BUNDLE_RAW_BYTES,
  applyBundleToPluginDir,
  decodeReleaseBundle,
  isBlockedUpstreamRepo,
  releaseBundleFilename,
  releaseChecksumFilename,
  sha256Hex
} from './release-package.mjs';
import { appendEvent } from './events.mjs';
import {
  detectCredentialLabel,
  redactCredentialText,
  redactCredentialsDeep
} from './privacy-redact.mjs';
import { createDragonRunReader } from '../sidecar/cat-ride-dragon-runs.mjs';

const DEFAULT_FALLBACK_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined'
  ? __DRAGON_RIDER_VERSION__
  : PLUGIN_VERSION;
const DEFAULT_REPO = PLUGIN_REPOSITORY;

const SEMVER_PARSE_REGEX = /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const REPO_SLUG_REGEX = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHA256_REGEX = /^[a-f0-9]{64}$/;
const CHECKSUM_LINE_REGEX = /^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i;
const SIDECAR_TOKEN_REGEX = /^[a-f0-9]{48}$/;

const MAX_RELEASE_JSON_BYTES = 1024 * 1024;
const MAX_CHECKSUM_BYTES = 16 * 1024;
const MAX_CHANGELOG_READ_BYTES = 256 * 1024;
const MAX_RUNTIME_RECORD_BYTES = 64 * 1024;
const MAX_NOTES_CHARS = 6000;
const MAX_ERROR_CHARS = 240;
const MAX_REDIRECT_HOPS = 5;

const STALE_IN_PROGRESS_MS = 180_000;
const EMPTY_LOCK_GRACE_MS = 2_000;
const DEFAULT_IDLE_WINDOW_MS = 120_000;
const DEFAULT_STALE_RUNNING_MS = 24 * 3600 * 1000;
const DEFAULT_RECENT_LIMIT = 8;
const DEFAULT_STARTUP_DELAY_MS = 45_000;
const DEFAULT_POLL_INTERVAL_MS = 300_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 250;

const FORK_SOURCE_BLOCKED_ERROR = '当前为独立插件「龙骑士（dragon-rider）」，已拦截上游原版天工仓库更新源';
const LOCK_RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const IN_PROGRESS_STATUSES = new Set(['checking', 'downloading', 'verifying', 'installing']);
const VALID_STATUSES = new Set([
  'idle',
  'checking',
  'downloading',
  'verifying',
  'installing',
  'available',
  'current',
  'no-release',
  'unsupported-release',
  'rate-limited',
  'fork-source-blocked',
  'invalid-config',
  'completed',
  'rolled-back',
  'failed',
]);
const CACHEABLE_CHECK_STATUSES = new Set(['available', 'current', 'no-release', 'unsupported-release']);

const CHANGELOG_HEADING_RE = /^##\s+\[?[vV]?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*(?:[（(]([^）)]+)[）)]|[-—–]\s*(\d{4}-\d{2}-\d{2})))?(?:\s*[:：\-—].*)?\s*$/;
const INCOMPATIBLE_BUNDLE_ERR_RE = /发行包(?:结构无效| id 不匹配|来源(?:或版本结构)?不匹配|结构版本不匹配| repository 字段无效|版本号(?:无效|不匹配)|缺少\s*(?:files 清单|核心文件)|包含未授权路径|文件条目损坏|文件清单为空|内 plugin\.json)|拒收上游原版天工来源发行包|目标路径越界/;

function cleanVersionStr(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/^[vV]/, '');
  return trimmed && compareVersions(trimmed, '0.0.0') !== null ? trimmed : '';
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function getHeaderValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    return typeof val === 'string' ? val : '';
  }
  if (typeof headers === 'object') {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && typeof v === 'string') return v;
    }
  }
  return '';
}

function isBlockedRepoReference(raw) {
  return isBlockedUpstreamRepo(raw);
}

function createForkSourceBlockedResult(currentVersion) {
  return {
    status: 'fork-source-blocked',
    currentVersion: String(currentVersion || '').trim().replace(/^[vV]/, ''),
    latestVersion: '',
    releaseUrl: '',
    publishedAt: '',
    notes: '',
    canInstall: false,
    asset: null,
    error: FORK_SOURCE_BLOCKED_ERROR,
  };
}

/**
 * 标准 SemVer 版本比较：a > b 返回 1，a < b 返回 -1，相等返回 0，任一格式非法返回 null
 */
export function compareVersions(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return null;
  const x = a.trim().match(SEMVER_PARSE_REGEX);
  const y = b.trim().match(SEMVER_PARSE_REGEX);
  if (!x || !y) return null;

  for (let i = 1; i <= 3; i += 1) {
    const left = BigInt(x[i]);
    const right = BigInt(y[i]);
    if (left !== right) return left > right ? 1 : -1;
  }

  if (!x[4] && !y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;

  const leftParts = x[4].split('.');
  const rightParts = y[4].split('.');
  for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i += 1) {
    if (leftParts[i] === undefined) return -1;
    if (rightParts[i] === undefined) return 1;
    if (leftParts[i] === rightParts[i]) continue;
    const lNum = /^\d+$/.test(leftParts[i]);
    const rNum = /^\d+$/.test(rightParts[i]);
    if (lNum && rNum) return BigInt(leftParts[i]) > BigInt(rightParts[i]) ? 1 : -1;
    if (lNum !== rNum) return lNum ? -1 : 1;
    return leftParts[i] > rightParts[i] ? 1 : -1;
  }
  return 0;
}

/**
 * 严格解析 GitHub 仓库标识为 `{ owner, repo, slug }`，支持安全 HTTPS URL 剥离并拦截控制字符、凭据与越界路径
 */
export function parseRepositorySlug(raw) {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  if (/\s/.test(trimmed)) return null;
  if (detectCredentialLabel(trimmed)) return null;
  if (/[?#\\@%]/.test(trimmed)) return null;

  let candidate = trimmed.replace(/^git\+(?=https?:\/\/)/i, '');

  if (candidate.includes('://')) {
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return null;
    const rawPath = candidate.replace(/^https?:\/\/[^/]+/i, '');
    if (!rawPath.startsWith('/') || rawPath.includes('//') || rawPath.split('/').some((seg) => seg === '.' || seg === '..')) {
      return null;
    }
    candidate = rawPath.replace(/^\/+/, '');
  }

  const slug = candidate
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');

  if (!slug || slug.length > 128) return null;
  const match = slug.match(REPO_SLUG_REGEX);
  if (!match) return null;

  const owner = match[1];
  const repo = match[2];
  if (
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    /\.git$/i.test(repo)
  ) {
    return null;
  }

  return {
    owner,
    repo,
    slug: `${owner}/${repo}`,
  };
}

export function getUpdateStatePath(dataDir) {
  return join(getPluginDataDir(dataDir), 'update-state.json');
}

function getUpdateLockPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'update.lock');
}

/**
 * 读取插件安装目录下 plugin.json 中的版本号（仅读取常规非符号链接文件，失败回退 fallbackVersion）
 */
export function readInstalledVersion(pluginRoot, fallbackVersion = DEFAULT_FALLBACK_VERSION) {
  try {
    if (typeof pluginRoot === 'string' && pluginRoot.trim() && !pluginRoot.includes('\0')) {
      const manifestPath = join(pluginRoot, 'plugin.json');
      const st = lstatSync(manifestPath, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= 256 * 1024) {
        const raw = readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        if (typeof parsed?.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim().replace(/^[vV]/, '');
        }
      }
    }
  } catch {
    // Fail-Open 回退默认版本
  }
  return fallbackVersion;
}

function sanitizeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return '';
  if (/%2e|%2f|%5c|\\/i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (parsed.port !== '') return '';
    if (parsed.hostname.toLowerCase() !== 'github.com') return '';
    const rawPath = trimmed.replace(/^https:\/\/[^/?#]+/i, '').split(/[?#]/)[0];
    if (
      !rawPath.startsWith('/') ||
      rawPath.includes('//') ||
      !rawPath.split('/').every((seg) => seg !== '.' && seg !== '..')
    ) {
      return '';
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length < 2) return '';
    const repoRef = `${segs[0]}/${segs[1]}`;
    if (!parseRepositorySlug(repoRef)) return '';
    if (isBlockedRepoReference(repoRef) || isBlockedRepoReference(parsed.toString())) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function buildReleaseTagUrl(repository, version) {
  const safeRepo = isBlockedRepoReference(repository) ? DEFAULT_REPO : (repository || DEFAULT_REPO);
  const parsedRepo = parseRepositorySlug(safeRepo) || parseRepositorySlug(DEFAULT_REPO);
  const clean = cleanVersionStr(version);
  if (!parsedRepo || !clean) return '';
  return `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/releases/tag/${encodeURIComponent(`v${clean}`)}`;
}

function buildRepositoryUrl(repository) {
  const safeRepo = isBlockedRepoReference(repository) ? DEFAULT_REPO : (repository || DEFAULT_REPO);
  const parsedRepo = parseRepositorySlug(safeRepo) || parseRepositorySlug(DEFAULT_REPO);
  return parsedRepo
    ? `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}`
    : `https://github.com/${DEFAULT_REPO}`;
}

function parseEntryBodyStructure(bodyLines) {
  const summaryLines = [];
  const sections = [];
  let currentSection = null;
  let seenStructured = false;
  let inFence = false;
  let fenceChar = '';

  const ensureSection = (title) => {
    currentSection = { title: redactCredentialText(title), items: [] };
    sections.push(currentSection);
    seenStructured = true;
    return currentSection;
  };

  for (const rawLine of bodyLines) {
    const trimmed = rawLine.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      if (currentSection && currentSection.items.length > 0) {
        currentSection.items[currentSection.items.length - 1] += `\n${rawLine}`;
      } else if (!seenStructured) {
        summaryLines.push(rawLine);
      }
      continue;
    }

    if (!inFence) {
      const subHeading = trimmed.match(/^###\s+(.+)$/);
      if (subHeading) {
        ensureSection(subHeading[1].trim());
        continue;
      }
      const bulletMatch = rawLine.match(/^\s*(?:[-*+]|\d+\.)\s+(.+)$/);
      if (bulletMatch) {
        if (!currentSection) {
          ensureSection('更新内容');
        }
        currentSection.items.push(redactCredentialText(bulletMatch[1].trim()));
        continue;
      }
    }

    if (!trimmed) {
      if (!seenStructured && summaryLines.length > 0 && summaryLines[summaryLines.length - 1] !== '') {
        summaryLines.push('');
      }
      continue;
    }

    if (currentSection) {
      if (currentSection.items.length > 0 && /^\s{2,}/.test(rawLine)) {
        currentSection.items[currentSection.items.length - 1] += ` ${redactCredentialText(trimmed)}`;
      } else {
        currentSection.items.push(redactCredentialText(trimmed));
      }
    } else if (!seenStructured) {
      summaryLines.push(redactCredentialText(trimmed));
    }
  }

  const cleanSummary = redactCredentialText(summaryLines.join('\n').trim());
  const nonEmptySections = sections
    .map((sec) => ({
      title: sec.title,
      items: sec.items.map((item) => redactCredentialText(item).trim()).filter(Boolean),
    }))
    .filter((sec) => sec.items.length > 0);

  return {
    summary: cleanSummary,
    sections: nonEmptySections,
  };
}

/**
 * 解析 CHANGELOG.md 中按 `## v<version>（日期）` 组织的近期版本记录（忽略围栏代码块内的伪标题）
 */
export function parseChangelogEntries(markdownText, { limit, maxEntries } = {}) {
  if (typeof markdownText !== 'string' || !markdownText.trim()) return [];
  const cap = clampInt(limit ?? maxEntries, 1, 50, 12);
  const lines = markdownText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  const entries = [];
  let active = null;
  let inFence = false;
  let fenceChar = '';

  const flush = () => {
    if (!active) return;
    const body = redactCredentialText(active.lines.join('\n')).trim();
    const { summary, sections } = parseEntryBodyStructure(active.lines);
    entries.push({
      version: active.version,
      date: redactCredentialText(active.date),
      summary,
      body,
      sections,
    });
    active = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      if (active) active.lines.push(line);
      continue;
    }

    if (!inFence) {
      const heading = line.match(CHANGELOG_HEADING_RE);
      if (heading) {
        flush();
        if (entries.length >= cap) break;
        active = {
          version: heading[1].trim(),
          date: String(heading[2] || heading[3] || '').trim(),
          lines: [],
        };
        continue;
      }
    }

    if (active) {
      active.lines.push(line);
    }
  }
  flush();
  return entries.slice(0, cap);
}

/**
 * 安全读取插件目录 CHANGELOG.md 头部前缀（最多 256KB，超长时按换行安全截断防半行/半字符/OOM）
 */
function readChangelogHeadText(pluginRoot) {
  if (typeof pluginRoot !== 'string' || !pluginRoot.trim() || pluginRoot.includes('\0')) return '';
  try {
    const changelogPath = join(pluginRoot, 'CHANGELOG.md');
    const st = lstatSync(changelogPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size <= 0) return '';
    if (st.size <= MAX_CHANGELOG_READ_BYTES) {
      return readFileSync(changelogPath, 'utf8');
    }
    const fd = openSync(changelogPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(MAX_CHANGELOG_READ_BYTES);
      const bytesRead = readSync(fd, buf, 0, MAX_CHANGELOG_READ_BYTES, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lastNewline = text.lastIndexOf('\n');
      return lastNewline > 0 ? text.slice(0, lastNewline) : '';
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * 从插件目录的 CHANGELOG.md 读取指定版本的更新说明正文
 */
export function readChangelogEntryForVersion(pluginRoot, version) {
  const cleanVer = cleanVersionStr(version);
  if (!pluginRoot || !cleanVer) return '';
  try {
    const raw = readChangelogHeadText(pluginRoot);
    if (!raw) return '';
    const entries = parseChangelogEntries(raw, { limit: 50 });
    const hit = entries.find((entry) => compareVersions(entry.version, cleanVer) === 0);
    return hit ? hit.body : '';
  } catch {
    return '';
  }
}

function normalizePendingReleaseNotes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const toVersion = cleanVersionStr(raw.toVersion);
  if (!toVersion) return null;
  const fromVersion = cleanVersionStr(raw.fromVersion);
  const source = raw.source === 'auto' || raw.source === 'manual' || raw.source === 'external'
    ? raw.source
    : 'auto';
  return {
    fromVersion,
    toVersion,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    source,
    releaseUrl: sanitizeHttpsUrl(raw.releaseUrl),
    notes: typeof raw.notes === 'string' ? redactCredentialText(raw.notes).slice(0, MAX_NOTES_CHARS) : '',
    sidecarNotice: typeof raw.sidecarNotice === 'string' ? redactCredentialText(raw.sidecarNotice).slice(0, 400) : '',
    needsManualRefresh: Boolean(raw.needsManualRefresh),
  };
}

function createEmptyUpdateState(currentVersion = '') {
  return {
    forkOrigin: FORK_ORIGIN,
    status: 'idle',
    currentVersion: cleanVersionStr(currentVersion) || String(currentVersion || '').trim().replace(/^[vV]/, ''),
    latestVersion: '',
    releaseUrl: '',
    notes: '',
    publishedAt: '',
    canInstall: false,
    lastCheckedAt: 0,
    lastUpdatedAt: 0,
    restarted: false,
    needsManualRefresh: false,
    sidecarNotice: '',
    lastSeenReleaseNotesVersion: '',
    pendingReleaseNotes: null,
    incompatibleVersion: '',
    error: '',
    at: 0,
  };
}

function normalizeUpdateStateRecord(rawObj, currentVersion, now) {
  const empty = createEmptyUpdateState(currentVersion);
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    return empty;
  }

  const resolvedCurrent = cleanVersionStr(currentVersion)
    || cleanVersionStr(rawObj.currentVersion)
    || empty.currentVersion;

  if (rawObj.forkOrigin !== FORK_ORIGIN) {
    return {
      ...empty,
      forkOrigin: FORK_ORIGIN,
      status: 'idle',
      currentVersion: resolvedCurrent,
      latestVersion: '',
      pendingReleaseNotes: null,
      lastSeenReleaseNotesVersion: '',
      incompatibleVersion: '',
      error: '',
      at: 0,
    };
  }

  const rawStatus = typeof rawObj.status === 'string' && VALID_STATUSES.has(rawObj.status)
    ? rawObj.status
    : 'idle';
  const at = Number.isFinite(Number(rawObj.at)) ? Number(rawObj.at) : 0;

  const state = {
    forkOrigin: FORK_ORIGIN,
    status: rawStatus,
    currentVersion: resolvedCurrent,
    latestVersion: cleanVersionStr(rawObj.latestVersion),
    releaseUrl: sanitizeHttpsUrl(rawObj.releaseUrl),
    notes: typeof rawObj.notes === 'string' ? redactCredentialText(rawObj.notes).slice(0, MAX_NOTES_CHARS) : '',
    publishedAt: typeof rawObj.publishedAt === 'string' ? redactCredentialText(rawObj.publishedAt).slice(0, 64) : '',
    canInstall: Boolean(rawObj.canInstall),
    lastCheckedAt: Number.isFinite(Number(rawObj.lastCheckedAt)) ? Number(rawObj.lastCheckedAt) : 0,
    lastUpdatedAt: Number.isFinite(Number(rawObj.lastUpdatedAt)) ? Number(rawObj.lastUpdatedAt) : 0,
    restarted: Boolean(rawObj.restarted),
    needsManualRefresh: Boolean(rawObj.needsManualRefresh),
    sidecarNotice: typeof rawObj.sidecarNotice === 'string' ? redactCredentialText(rawObj.sidecarNotice).slice(0, 400) : '',
    lastSeenReleaseNotesVersion: cleanVersionStr(rawObj.lastSeenReleaseNotesVersion),
    pendingReleaseNotes: normalizePendingReleaseNotes(rawObj.pendingReleaseNotes),
    incompatibleVersion: cleanVersionStr(rawObj.incompatibleVersion),
    error: typeof rawObj.error === 'string' ? redactCredentialText(rawObj.error).slice(0, MAX_ERROR_CHARS) : '',
    at,
  };

  // 进行中状态超时 180s 自动重置为 idle，防止异常退出后死锁残留
  if (IN_PROGRESS_STATUSES.has(state.status) && now - state.at > STALE_IN_PROGRESS_MS) {
    state.status = 'idle';
    state.canInstall = false;
    state.error = '';
  }

  const verCmp = (state.latestVersion && state.currentVersion)
    ? compareVersions(state.currentVersion, state.latestVersion)
    : null;
  if (verCmp !== null && verCmp >= 0 && state.status === 'available') {
    state.status = 'current';
    state.canInstall = false;
  }

  return state;
}

/**
 * 读取并规范化 update-state.json
 */
export function readUpdateState({ dataDir, currentVersion = '', now = Date.now() } = {}) {
  const empty = createEmptyUpdateState(currentVersion);
  const filePath = getUpdateStatePath(dataDir);
  let raw;
  try {
    const st = lstatSync(filePath, { throwIfNoEntry: false });
    if (!st) return empty;
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > 512 * 1024) return empty;
    raw = readFileSyncWithRetry(filePath);
  } catch {
    return empty;
  }
  if (raw === null) return empty;

  try {
    const parsed = redactCredentialsDeep(JSON.parse(raw.replace(/^\uFEFF/, ''))).value;
    return normalizeUpdateStateRecord(parsed, currentVersion, now);
  } catch {
    return empty;
  }
}

function notifyStateWritten(onStateWritten, state) {
  if (typeof onStateWritten === 'function') {
    try {
      onStateWritten(state);
    } catch {
      // Fail-Open
    }
  }
}

function writeUpdateState(dataDir, patch, now = Date.now(), onStateWritten) {
  try {
    const filePath = getUpdateStatePath(dataDir);
    const parent = dirname(filePath);
    requirePlainPath(parent, { directory: true, optional: true });
    mkdirSync(parent, { recursive: true });
    requirePlainPath(parent, { directory: true });
    const saved = withFileLockSync(`${filePath}.lock`, () => {
      requirePlainPath(filePath, { directory: false, optional: true });
      const prev = readUpdateState({ dataDir, now });
      const resolved = typeof patch === 'function' ? patch(prev) : patch;
      const mergedRaw = {
        ...prev,
        ...(resolved && typeof resolved === 'object' ? resolved : {}),
        forkOrigin: FORK_ORIGIN,
        at: now,
      };
      const next = normalizeUpdateStateRecord(mergedRaw, mergedRaw.currentVersion, now);
      next.at = now;
      atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, {
        beforeReplace: () => {
          requirePlainPath(filePath, { directory: false, optional: true });
        },
      });
      return next;
    });
    notifyStateWritten(onStateWritten, saved);
    return saved;
  } catch {
    const fallback = typeof patch === 'function'
      ? readUpdateState({ dataDir, now })
      : normalizeUpdateStateRecord({ ...readUpdateState({ dataDir, now }), ...patch, forkOrigin: FORK_ORIGIN, at: now }, patch?.currentVersion || '', now);
    return fallback;
  }
}

function computeReconciledReleaseNotesPatch(state, { installedVersion, pluginRoot, repository, now }) {
  if (!installedVersion || compareVersions(installedVersion, '0.0.0') === null) return null;
  if (IN_PROGRESS_STATUSES.has(state.status)) return null;

  const seen = state.lastSeenReleaseNotesVersion || '';
  const pending = state.pendingReleaseNotes;

  if (pending) {
    if (seen && compareVersions(seen, pending.toVersion) >= 0) {
      return { pendingReleaseNotes: null };
    }
    if (compareVersions(installedVersion, pending.toVersion) > 0) {
      const nextNotes = redactCredentialText(
        readChangelogEntryForVersion(pluginRoot, installedVersion) || pending.notes || ''
      ).slice(0, MAX_NOTES_CHARS);
      return {
        currentVersion: installedVersion,
        pendingReleaseNotes: {
          ...pending,
          toVersion: installedVersion,
          updatedAt: now,
          releaseUrl: buildReleaseTagUrl(repository, installedVersion) || pending.releaseUrl,
          notes: nextNotes,
        },
      };
    }
    if (!pending.notes && pluginRoot) {
      const localNotes = redactCredentialText(
        readChangelogEntryForVersion(pluginRoot, pending.toVersion)
      ).slice(0, MAX_NOTES_CHARS);
      if (localNotes) {
        return {
          pendingReleaseNotes: { ...pending, notes: localNotes },
        };
      }
    }
    return null;
  }

  if (!seen) {
    const completedUpgrade =
      (state.status === 'completed' || state.status === 'current') &&
      Number(state.lastUpdatedAt || 0) > 0 &&
      Boolean(state.latestVersion) &&
      compareVersions(installedVersion, state.latestVersion) === 0;

    if (completedUpgrade) {
      const localNotes = redactCredentialText(
        state.notes || readChangelogEntryForVersion(pluginRoot, installedVersion)
      ).slice(0, MAX_NOTES_CHARS);
      return {
        currentVersion: installedVersion,
        pendingReleaseNotes: {
          fromVersion: '',
          toVersion: installedVersion,
          updatedAt: Number(state.lastUpdatedAt) || now,
          source: 'auto',
          releaseUrl: state.releaseUrl || buildReleaseTagUrl(repository, installedVersion),
          notes: localNotes,
          sidecarNotice: state.sidecarNotice || '',
          needsManualRefresh: Boolean(state.needsManualRefresh),
        },
      };
    }

    // 首次全新安装：静默记录基线版本，不弹出更新说明
    return {
      currentVersion: installedVersion,
      lastSeenReleaseNotesVersion: installedVersion,
    };
  }

  if (compareVersions(installedVersion, seen) > 0) {
    const localNotes = redactCredentialText(
      readChangelogEntryForVersion(pluginRoot, installedVersion) || (
        state.latestVersion && compareVersions(state.latestVersion, installedVersion) === 0 ? state.notes : ''
      )
    ).slice(0, MAX_NOTES_CHARS);
    return {
      currentVersion: installedVersion,
      pendingReleaseNotes: {
        fromVersion: seen,
        toVersion: installedVersion,
        updatedAt: now,
        source: 'external',
        releaseUrl: buildReleaseTagUrl(repository, installedVersion),
        notes: localNotes,
        sidecarNotice: '',
        needsManualRefresh: false,
      },
    };
  }

  return null;
}

/**
 * 校对本地已安装版本与发版说明已读状态
 */
export function reconcileReleaseNotesState({
  dataDir,
  pluginRoot,
  currentVersion = '',
  repository = '',
  now = Date.now(),
  onStateWritten,
} = {}) {
  const installedVersion = cleanVersionStr(currentVersion || readInstalledVersion(pluginRoot, ''));
  const initial = readUpdateState({ dataDir, currentVersion: installedVersion, now });
  if (!installedVersion) return initial;

  const rawRepo = repository || loadSettings({ dataDir }).autoUpdate?.repository || DEFAULT_REPO;
  const repo = isBlockedRepoReference(rawRepo) ? DEFAULT_REPO : rawRepo;
  const quickPatch = computeReconciledReleaseNotesPatch(initial, {
    installedVersion,
    pluginRoot,
    repository: repo,
    now,
  });
  if (!quickPatch) return initial;

  try {
    const filePath = getUpdateStatePath(dataDir);
    const parent = dirname(filePath);
    requirePlainPath(parent, { directory: true, optional: true });
    mkdirSync(parent, { recursive: true });
    requirePlainPath(parent, { directory: true });
    const nextState = withFileLockSync(`${filePath}.lock`, () => {
      requirePlainPath(filePath, { directory: false, optional: true });
      const fresh = readUpdateState({ dataDir, currentVersion: installedVersion, now });
      const patch = computeReconciledReleaseNotesPatch(fresh, {
        installedVersion,
        pluginRoot,
        repository: repo,
        now,
      });
      if (!patch) return fresh;
      const mergedRaw = { ...fresh, ...patch, forkOrigin: FORK_ORIGIN, at: now };
      const next = normalizeUpdateStateRecord(mergedRaw, installedVersion, now);
      next.at = now;
      atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, {
        beforeReplace: () => {
          requirePlainPath(filePath, { directory: false, optional: true });
        },
      });
      return next;
    });
    notifyStateWritten(onStateWritten, nextState);
    return nextState;
  } catch {
    return normalizeUpdateStateRecord({ ...initial, ...quickPatch, forkOrigin: FORK_ORIGIN, at: now }, installedVersion, now);
  }
}

/**
 * 标记指定版本的发版说明为已读并清理相应 pendingReleaseNotes
 */
export function acknowledgeReleaseNotes({
  dataDir,
  version = '',
  currentVersion = '',
  now = Date.now(),
  onStateWritten,
} = {}) {
  const cleanTarget = cleanVersionStr(version);
  try {
    const filePath = getUpdateStatePath(dataDir);
    const parent = dirname(filePath);
    requirePlainPath(parent, { directory: true, optional: true });
    mkdirSync(parent, { recursive: true });
    requirePlainPath(parent, { directory: true });
    const nextState = withFileLockSync(`${filePath}.lock`, () => {
      requirePlainPath(filePath, { directory: false, optional: true });
      const prev = readUpdateState({ dataDir, currentVersion, now });
      const candidate = cleanTarget || prev.pendingReleaseNotes?.toVersion || prev.currentVersion || '';
      let nextSeen = prev.lastSeenReleaseNotesVersion || '';
      if (candidate && compareVersions(candidate, '0.0.0') !== null) {
        if (!nextSeen || compareVersions(candidate, nextSeen) > 0) {
          nextSeen = candidate;
        }
      }
      let nextPending = prev.pendingReleaseNotes;
      if (nextPending && nextSeen && compareVersions(nextSeen, nextPending.toVersion) >= 0) {
        nextPending = null;
      }
      const mergedRaw = {
        ...prev,
        forkOrigin: FORK_ORIGIN,
        lastSeenReleaseNotesVersion: nextSeen,
        pendingReleaseNotes: nextPending,
        at: now,
      };
      const next = normalizeUpdateStateRecord(mergedRaw, prev.currentVersion, now);
      next.at = now;
      atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, {
        beforeReplace: () => {
          requirePlainPath(filePath, { directory: false, optional: true });
        },
      });
      return next;
    });
    notifyStateWritten(onStateWritten, nextState);
    return nextState;
  } catch {
    return readUpdateState({ dataDir, currentVersion, now });
  }
}

/**
 * 读取近期发版说明（优先离线读取 CHANGELOG.md，缺失时回退 update-state.json 摘要）
 */
export function readRecentReleaseNotes({
  dataDir,
  pluginRoot,
  currentVersion = '',
  limit = DEFAULT_RECENT_LIMIT,
  repository = '',
  now = Date.now(),
} = {}) {
  const settings = loadSettings({ dataDir });
  const rawRepoSlug = repository || settings.autoUpdate?.repository || DEFAULT_REPO;
  const repoSlug = isBlockedRepoReference(rawRepoSlug) ? DEFAULT_REPO : rawRepoSlug;
  const repositoryUrl = buildRepositoryUrl(repoSlug);
  const installedVer = cleanVersionStr(currentVersion || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION))
    || DEFAULT_FALLBACK_VERSION;
  const cap = clampInt(limit, 1, 30, DEFAULT_RECENT_LIMIT);

  const state = reconcileReleaseNotesState({
    dataDir,
    pluginRoot,
    currentVersion: installedVer,
    repository: repoSlug,
    now,
  });

  let entries = [];
  try {
    const raw = readChangelogHeadText(pluginRoot);
    if (raw) {
      entries = parseChangelogEntries(raw, { limit: cap });
    }
  } catch {
    entries = [];
  }

  const pending = state.pendingReleaseNotes || null;
  const fallbackVer = pending?.toVersion || installedVer;
  const fallbackNotes = pending?.notes || (
    state.latestVersion && compareVersions(state.latestVersion, fallbackVer) === 0 ? state.notes : ''
  );

  if (fallbackVer && !entries.some((e) => compareVersions(e.version, fallbackVer) === 0) && fallbackNotes) {
    const cleanFallbackBody = redactCredentialText(fallbackNotes).slice(0, MAX_NOTES_CHARS).trim();
    const { summary, sections } = parseEntryBodyStructure(cleanFallbackBody.split(/\r?\n/));
    entries.unshift({
      version: fallbackVer,
      date: state.publishedAt ? String(state.publishedAt).slice(0, 10) : '',
      summary,
      body: cleanFallbackBody,
      sections,
    });
    entries = entries.slice(0, cap);
  }

  const highlightVersions = [];
  if (pending?.toVersion) {
    const fromVer = pending.fromVersion || '';
    const toVer = pending.toVersion;
    for (const entry of entries) {
      const leTo = compareVersions(entry.version, toVer);
      if (leTo === null || leTo > 0) continue;
      if (fromVer) {
        const gtFrom = compareVersions(entry.version, fromVer);
        if (gtFrom !== null && gtFrom > 0) {
          highlightVersions.push(entry.version);
        }
      } else if (leTo === 0) {
        highlightVersions.push(entry.version);
      }
    }
    if (highlightVersions.length === 0) {
      highlightVersions.push(toVer);
    }
  }

  const releaseUrl = sanitizeHttpsUrl(pending?.releaseUrl) || sanitizeHttpsUrl(state.releaseUrl) || `${repositoryUrl}/releases`;

  return {
    currentVersion: installedVer,
    pendingReleaseNotes: pending,
    entries,
    highlightVersions,
    releaseUrl,
  };
}

/**
 * 判定独立龙骑士当前是否处于活跃/忙碌状态（零 SQLite / 零原版天工依赖，Fail-Closed）
 * - 扫描 `${dataDir}/dragon-runs`：不完整或存在未归档且未超时的 RUNNING 任务 -> true
 * - 检查 `${dataDir}/state/host.json` 与 `${dataDir}/events.jsonl` 的 mtimeMs：在 idleWindowMs 内活跃写入（非符号链接）-> true
 */
export async function isDragonRiderBusy({
  dataDir,
  now = Date.now(),
  idleWindowMs = DEFAULT_IDLE_WINDOW_MS,
  staleRunningMs = DEFAULT_STALE_RUNNING_MS,
} = {}) {
  const resolvedDataDir = getPluginDataDir(dataDir);

  // 1. 扫描 dragon-runs 账本（失败或不完整时 Fail-Closed 返回 true）
  try {
    const readRuns = createDragonRunReader(join(resolvedDataDir, 'dragon-runs'));
    const snapshot = await readRuns(true);
    if (!snapshot || snapshot.complete !== true) {
      return true;
    }
    for (const entry of snapshot.entries) {
      if (!entry || entry.archived === true) continue;
      if (entry.state !== 'RUNNING') continue;
      const isStale =
        staleRunningMs > 0 &&
        Number.isFinite(entry.time) &&
        now - entry.time > staleRunningMs;
      if (!isStale) {
        return true;
      }
    }
  } catch {
    return true;
  }

  // 2. 检查 Hook 活跃写入窗口（state/host.json 与 events.jsonl，符号链接或异常时 Fail-Closed 返回 true）
  if (Number.isFinite(idleWindowMs) && idleWindowMs > 0) {
    const stateDirPath = join(resolvedDataDir, 'state');
    let stateDirExists = false;
    try {
      const stateDirStat = lstatSync(stateDirPath, { throwIfNoEntry: false });
      if (stateDirStat) {
        if (stateDirStat.isSymbolicLink() || !stateDirStat.isDirectory()) {
          return true;
        }
        stateDirExists = true;
      }
    } catch {
      return true;
    }

    const activityTargets = [
      ...(stateDirExists ? [join(stateDirPath, 'host.json')] : []),
      join(resolvedDataDir, 'events.jsonl'),
    ];

    for (const targetPath of activityTargets) {
      try {
        const st = lstatSync(targetPath, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isSymbolicLink() || !st.isFile()) return true;
        if (st.mtimeMs > 0 && now - st.mtimeMs <= idleWindowMs) {
          return true;
        }
      } catch {
        return true;
      }
    }
  }

  return false;
}

/**
 * 安全停止本机其他存活的龙骑士 Sidecar 实例（严格校验 runtime/*.json，仅连 127.0.0.1，Fail-Open）
 */
export async function stopDragonSidecars({
  dataDir,
  excludePid = process.pid,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { stopped: 0, attempted: 0 };
  }
  const runtimeDir = join(getPluginDataDir(dataDir), 'runtime');
  let entries;
  try {
    const dirStat = lstatSync(runtimeDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { stopped: 0, attempted: 0 };
    }
    entries = readdirSync(runtimeDir);
  } catch {
    return { stopped: 0, attempted: 0 };
  }

  const effectiveTimeout = Math.max(100, Number(timeoutMs) || 3000);
  let stopped = 0;
  let attempted = 0;

  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const fullPath = join(runtimeDir, name);
    let rec;
    try {
      const st = lstatSync(fullPath, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
      if (st.size <= 0 || st.size > MAX_RUNTIME_RECORD_BYTES) continue;
      rec = JSON.parse(readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }

    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    if (rec.id !== SIDECAR_ID) continue;
    if (typeof rec.pid !== 'number' || !Number.isInteger(rec.pid) || rec.pid <= 0) continue;
    if (rec.pid === excludePid) continue;
    if (typeof rec.port !== 'number' || !Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535) continue;
    if (typeof rec.token !== 'string' || !SIDECAR_TOKEN_REGEX.test(rec.token)) continue;
    if (rec.host !== undefined && rec.host !== '127.0.0.1') continue;
    if (!isPidAlive(rec.pid)) continue;

    attempted += 1;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${rec.port}/runtime/stop`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rec.token}`,
          'Content-Type': 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(effectiveTimeout),
      });
      if (res?.ok) {
        stopped += 1;
      }
    } catch {
      // Fail-Open：单个实例不可达不阻断其余清理
    }
  }

  return { stopped, attempted };
}

function sameFileStat(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function isPlainLockObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function inspectUpdateLockPath(lockPath) {
  const st = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!st) return { kind: 'missing' };
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return { kind: 'unusable' };
  return { kind: 'file', st };
}

function parseUpdateLockContent(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { existing: null, parseFailed: true };
  }
  try {
    const parsed = JSON.parse(raw);
    if (isPlainLockObject(parsed)) {
      return { existing: parsed, parseFailed: false };
    }
    return { existing: null, parseFailed: true };
  } catch {
    return { existing: null, parseFailed: true };
  }
}

function isUpdateLockActive(dataDir, now = Date.now()) {
  const lockPath = getUpdateLockPath(dataDir);
  try {
    const info = inspectUpdateLockPath(lockPath);
    if (info.kind !== 'file') return false;
    const raw = readFileSync(lockPath, 'utf8');
    const { existing, parseFailed } = parseUpdateLockContent(raw);
    if (parseFailed) {
      return info.st.mtimeMs > 0 && now - info.st.mtimeMs <= EMPTY_LOCK_GRACE_MS;
    }
    const pid = Number(existing.pid);
    const at = Number(existing.at || 0);
    if (!(Number.isInteger(pid) && pid > 0) && !(at > 0)) {
      return info.st.mtimeMs > 0 && now - info.st.mtimeMs <= EMPTY_LOCK_GRACE_MS;
    }
    const expired = now - at > STALE_IN_PROGRESS_MS;
    return !expired && isPidAlive(pid);
  } catch (err) {
    if (LOCK_RETRYABLE_CODES.has(err?.code)) return true;
    return false;
  }
}

export function acquireUpdateLock(dataDir, now = Date.now(), ops = {}) {
  const dir = getPluginDataDir(dataDir);
  requirePlainPath(dir, { directory: true, optional: true });
  mkdirSync(dir, { recursive: true });
  requirePlainPath(dir, { directory: true });
  const lockPath = getUpdateLockPath(dir);
  const nonce = randomUUID();

  const effectiveOps = ops && typeof ops === 'object' ? ops : {};
  const openFn = effectiveOps.openSync || openSync;
  const fstatFn = effectiveOps.fstatSync || fstatSync;
  const writeFn = effectiveOps.writeFileSync || writeFileSync;
  const fsyncFn = effectiveOps.fsyncSync || fsyncSync;
  const ftruncateFn = effectiveOps.ftruncateSync || ftruncateSync;
  const closeFn = effectiveOps.closeSync || closeSync;
  const readFn = effectiveOps.readFileSync || readFileSync;
  const unlinkFn = effectiveOps.unlinkSync || unlinkSync;
  const lstatFn = effectiveOps.lstatSync || lstatSync;
  const nowFn = effectiveOps.nowFn || Date.now;
  const sleepFn = effectiveOps.sleepFn || sleepSyncMs;

  const inspectPath = (targetPath) => {
    const st = lstatFn(targetPath, { throwIfNoEntry: false });
    if (!st) return { kind: 'missing' };
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return { kind: 'unusable' };
    return { kind: 'file', st };
  };

  let retryableCount = 0;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = inspectPath(lockPath);
    if (before.kind === 'unusable') {
      throw new Error('更新锁路径不可安全访问');
    }

    const started = nowFn();
    let fd;
    try {
      fd = openFn(lockPath, 'wx');
    } catch (err) {
      if (LOCK_RETRYABLE_CODES.has(err?.code)) {
        if (retryableCount < 3) {
          sleepFn(10 * (retryableCount + 1));
          retryableCount += 1;
          attempt -= 1;
          continue;
        }
        throw err;
      }
      if (err?.code !== 'EEXIST') throw err;

      const existingInfo = inspectPath(lockPath);
      if (existingInfo.kind === 'unusable') {
        throw new Error('更新锁路径不可安全访问');
      }
      if (existingInfo.kind === 'missing') continue;

      let raw;
      try {
        raw = readFn(lockPath, 'utf8');
      } catch (readErr) {
        if (readErr?.code === 'ENOENT') continue;
        throw new Error('已有更新任务正在执行中');
      }

      const { existing, parseFailed } = parseUpdateLockContent(raw);
      if (parseFailed) {
        if (existingInfo.st.mtimeMs > 0 && nowFn() - existingInfo.st.mtimeMs <= EMPTY_LOCK_GRACE_MS) {
          throw new Error('已有更新任务正在执行中');
        }
      } else {
        const pid = Number(existing.pid);
        const at = Number(existing.at || 0);
        if (!(Number.isInteger(pid) && pid > 0) && !(at > 0)) {
          if (existingInfo.st.mtimeMs > 0 && nowFn() - existingInfo.st.mtimeMs <= EMPTY_LOCK_GRACE_MS) {
            throw new Error('已有更新任务正在执行中');
          }
        } else {
          const expired = now - at > STALE_IN_PROGRESS_MS;
          if (!expired && isPidAlive(pid)) {
            throw new Error('已有更新任务正在执行中');
          }
        }
      }

      // 通过旁锁串行回收陈旧锁，二次核验 dev/ino/mtimeMs 与原文完全未变后再删除，杜绝误删新活锁
      try {
        withFileLockSync(
          `${lockPath}.reap`,
          () => {
            const recheck = inspectPath(lockPath);
            if (recheck.kind === 'unusable') {
              throw new Error('更新锁路径不可安全访问');
            }
            if (
              recheck.kind !== 'file' ||
              !sameFileStat(existingInfo.st, recheck.st) ||
              existingInfo.st.mtimeMs !== recheck.st.mtimeMs ||
              readFn(lockPath, 'utf8') !== raw
            ) {
              return false;
            }
            unlinkFn(lockPath);
            return true;
          },
          { timeoutMs: 0, staleMs: STALE_IN_PROGRESS_MS }
        );
      } catch (reapErr) {
        if (reapErr?.message === '更新锁路径不可安全访问') throw reapErr;
        // 旁锁竞争或状态变化时交由下轮复核
      }
      continue;
    }

    const record = JSON.stringify({ pid: process.pid, nonce, at: now });
    let fdStat = null;
    let pastGrace = false;
    let writeFailed = false;
    let fdClosed = false;
    const closeFdSafe = () => {
      if (fdClosed) return;
      fdClosed = true;
      closeFn(fd);
    };

    try {
      try {
        fdStat = fstatFn(fd);
      } catch {
        fdStat = null;
      }
      writeFn(fd, record, 'utf8');
      try {
        fsyncFn(fd);
      } catch (syncErr) {
        if (!['EINVAL', 'ENOTSUP', 'ENOSYS'].includes(syncErr?.code)) {
          throw syncErr;
        }
      }

      // 写入刷盘耗时跨越空锁宽限期时，复核无在途回收且文件身份与内容均未易主，防停顿被回收后双持锁
      if (nowFn() - started >= EMPTY_LOCK_GRACE_MS) {
        pastGrace = true;
        const reapState = inspectPath(`${lockPath}.reap`);
        const currentState = inspectPath(lockPath);
        let currentRaw = '';
        if (currentState.kind === 'file') {
          try {
            currentRaw = readFn(lockPath, 'utf8');
          } catch {
            currentRaw = '';
          }
        }
        const stillOwned = Boolean(
          reapState.kind === 'missing' &&
          currentState.kind === 'file' &&
          fdStat &&
          sameFileStat(fdStat, currentState.st) &&
          currentRaw === record
        );
        if (!stillOwned) {
          throw new Error('更新锁写入超时已失效');
        }
      }
    } catch (writeErr) {
      writeFailed = true;
      if (!pastGrace && nowFn() - started >= EMPTY_LOCK_GRACE_MS) {
        pastGrace = true;
      }
      // 保持 fd 打开直至 finally 关闭（杜绝 POSIX inode 复用 ABA）：
      // 宽限期内且无在途回收时允许按路径删除；已过宽限期严禁按路径 unlink，仅对自有句柄 ftruncate(fd, 0) 抹除活 PID
      if (fdStat) {
        try {
          if (!pastGrace) {
            const reapCheck = inspectPath(`${lockPath}.reap`);
            if (reapCheck.kind === 'missing') {
              const cur = inspectPath(lockPath);
              if (cur.kind === 'file' && sameFileStat(fdStat, cur.st)) {
                const diskRaw = readFn(lockPath, 'utf8');
                if (record.startsWith(diskRaw)) {
                  unlinkFn(lockPath);
                }
              }
            }
          } else {
            const cur = inspectPath(lockPath);
            if (cur.kind === 'file' && sameFileStat(fdStat, cur.st)) {
              const diskRaw = readFn(lockPath, 'utf8');
              if (record.startsWith(diskRaw)) {
                ftruncateFn(fd, 0);
              }
            }
          }
        } catch {
          // 保留原写入或超时失效异常
        }
      }
      throw writeErr;
    } finally {
      if (writeFailed) {
        try {
          closeFdSafe();
        } catch {
          // 保留原写入或超时失效异常
        }
      } else {
        try {
          closeFdSafe();
        } catch (closeErr) {
          releaseUpdateLock(dir, nonce, effectiveOps);
          throw closeErr;
        }
      }
    }
    return nonce;
  }
  throw new Error('获取更新锁失败');
}

export function releaseUpdateLock(dataDir, nonce, ops = {}) {
  if (!nonce) return;
  const lockPath = getUpdateLockPath(dataDir);
  const effectiveOps = ops && typeof ops === 'object' ? ops : {};
  const lstatFn = effectiveOps.lstatSync || lstatSync;
  const readFn = effectiveOps.readFileSync || readFileSync;
  const unlinkFn = effectiveOps.unlinkSync || unlinkSync;
  const sleepFn = effectiveOps.sleepFn || sleepSyncMs;
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      const st = lstatFn(lockPath, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return;
      const existing = JSON.parse(readFn(lockPath, 'utf8'));
      if (isPlainLockObject(existing) && existing.nonce === nonce && existing.pid === process.pid) {
        unlinkFn(lockPath);
      }
      return;
    } catch (err) {
      if (attempt < 3 && LOCK_RETRYABLE_CODES.has(err?.code)) {
        sleepFn(10 * (attempt + 1));
        continue;
      }
      return;
    }
  }
}

/**
 * 校验下载/重定向目标 URL 白名单：仅 HTTPS、禁 userinfo、仅默认端口、禁止上游仓，
 * 首跳仅 github.com / api.github.com，重定向后仅 github.com 或 *.githubusercontent.com
 */
export function assertAllowedDownloadUrl(rawUrl, allowRedirectHosts = false) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error('更新下载地址格式无效');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('更新下载地址格式无效');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('仅允许安全 HTTPS 更新地址');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error('更新下载地址端口不受支持');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith('.') || host.includes('..')) {
    throw new Error('更新下载域名格式无效');
  }
  const allowed = allowRedirectHosts
    ? (host === 'github.com' || (host.endsWith('.githubusercontent.com') && host.length > '.githubusercontent.com'.length && !host.startsWith('.')))
    : (host === 'github.com' || host === 'api.github.com');
  if (!allowed) {
    throw new Error(`不允许的更新下载域名：${host}`);
  }
  if (isBlockedRepoReference(parsed.toString())) {
    throw new Error(FORK_SOURCE_BLOCKED_ERROR);
  }
  return parsed;
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readResponseBufferWithLimit(response, maxBytes) {
  const contentLengthHeader = getHeaderValue(response?.headers, 'content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await response.body?.cancel?.(); } catch { /* noop */ }
      throw new Error('下载内容超出大小上限');
    }
  }

  if (response?.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        try { await response.body?.cancel?.(); } catch { /* noop */ }
        throw new Error('下载内容超出大小上限');
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  if (typeof response?.arrayBuffer === 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error('下载内容超出大小上限');
    }
    return Buffer.from(ab);
  }

  if (typeof response?.text === 'function') {
    const text = await response.text();
    const buf = Buffer.from(String(text), 'utf8');
    if (buf.length > maxBytes) {
      throw new Error('下载内容超出大小上限');
    }
    return buf;
  }

  throw new Error('响应体不可读取');
}

async function fetchWithSafeRedirects(initialUrl, {
  method = 'GET',
  headers = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('缺少可用 HTTP 客户端（fetch）');
  }
  let currentUrl = initialUrl;
  assertAllowedDownloadUrl(currentUrl, false);

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    assertAllowedDownloadUrl(currentUrl, hop > 0);
    const response = await fetchImpl(currentUrl, {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || DEFAULT_DOWNLOAD_TIMEOUT_MS)),
    });

    if (isRedirectStatus(response?.status)) {
      const location = getHeaderValue(response?.headers, 'location');
      try { await response?.body?.cancel?.(); } catch { /* noop */ }
      if (!location) {
        throw new Error(`下载重定向缺少目标地址（HTTP ${response.status}）`);
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error('下载重定向次数超出上限');
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new Error('下载重定向目标格式无效');
      }
      assertAllowedDownloadUrl(nextUrl, true);
      currentUrl = nextUrl;
      continue;
    }

    if (response?.url) {
      const allowRedirectHost = hop > 0 || response.url !== currentUrl;
      assertAllowedDownloadUrl(response.url, allowRedirectHost);
    }
    return response;
  }

  throw new Error('下载重定向次数超出上限');
}

function isNonTransientFetchError(err) {
  const msg = String(err?.message || '');
  return /HTTP 4(?!08|29)\d\d|上限|域名|HTTPS|端口|重定向|拦截上游|格式无效/.test(msg);
}

async function fetchGitHubAssetBytes(url, {
  fetchImpl = globalThis.fetch,
  maxBytes,
  currentVersion = DEFAULT_FALLBACK_VERSION,
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
} = {}) {
  assertAllowedDownloadUrl(url, false);
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchWithSafeRedirects(url, {
        method: 'GET',
        headers: {
          'User-Agent': `dragon-rider/${currentVersion || DEFAULT_FALLBACK_VERSION}`,
        },
        fetchImpl,
        timeoutMs,
      });
      if (!response?.ok) {
        throw new Error(`下载更新文件失败（HTTP ${response?.status ?? 'unknown'}）`);
      }
      return await readResponseBufferWithLimit(response, maxBytes);
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && !isNonTransientFetchError(err)) {
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function headGitHubAssetExists(url, {
  fetchImpl = globalThis.fetch,
  currentVersion = DEFAULT_FALLBACK_VERSION,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  try {
    const response = await fetchWithSafeRedirects(url, {
      method: 'HEAD',
      headers: {
        'User-Agent': `dragon-rider/${currentVersion || DEFAULT_FALLBACK_VERSION}`,
      },
      fetchImpl,
      timeoutMs,
    });
    return Boolean(response?.ok);
  } catch {
    return false;
  }
}

/**
 * GitHub API 403/429 降级：通过 github.com/<owner>/<repo>/releases/latest 302 跳转解析最新版本
 * 并 HEAD 探测 dragon-rider-v<ver>.bundle.gz 与 .sha256 存在性
 */
export async function checkReleaseViaWebRedirect(repoSlug, options = {}) {
  let rawRepo = repoSlug;
  let opts = options;
  if (repoSlug && typeof repoSlug === 'object') {
    opts = repoSlug;
    rawRepo = opts.repository || (opts.owner && opts.repo ? `${opts.owner}/${opts.repo}` : '');
  }
  const {
    currentVersion = '',
    fetchImpl = opts?.fetcher || globalThis.fetch,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = opts || {};

  if (isBlockedRepoReference(rawRepo)) {
    return createForkSourceBlockedResult(currentVersion);
  }
  const parsed = parseRepositorySlug(rawRepo);
  if (!parsed) {
    return {
      status: 'invalid-config',
      currentVersion: String(currentVersion || '').trim().replace(/^[vV]/, ''),
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
      error: '仓库标识格式无效',
    };
  }
  if (isBlockedRepoReference(parsed.slug)) {
    return createForkSourceBlockedResult(currentVersion);
  }
  if (typeof fetchImpl !== 'function') {
    return null;
  }

  const latestUrl = `https://github.com/${parsed.owner}/${parsed.repo}/releases/latest`;
  const res = await fetchImpl(latestUrl, {
    method: 'GET',
    headers: { 'User-Agent': `dragon-rider/${currentVersion || DEFAULT_FALLBACK_VERSION}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS)),
  });

  if (res?.status === 404) {
    return {
      status: 'no-release',
      currentVersion: cleanVersionStr(currentVersion),
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  if (!isRedirectStatus(res?.status)) return null;
  const location = getHeaderValue(res?.headers, 'location');
  if (!location) return null;

  let locUrl;
  try {
    locUrl = new URL(location, latestUrl);
  } catch {
    return null;
  }
  if (locUrl.protocol !== 'https:' || locUrl.username || locUrl.password) return null;
  if (locUrl.hostname.toLowerCase() !== 'github.com') return null;
  if (locUrl.port !== '' && locUrl.port !== '443') return null;
  if (isBlockedRepoReference(locUrl.toString())) {
    return createForkSourceBlockedResult(currentVersion);
  }

  const normalizedPath = locUrl.pathname.replace(/\/+$/, '');
  const expectedPrefix = `/${parsed.owner}/${parsed.repo}/releases`.toLowerCase();
  if (normalizedPath.toLowerCase() === expectedPrefix) {
    return {
      status: 'no-release',
      currentVersion: cleanVersionStr(currentVersion),
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  const tagMatch = normalizedPath.match(/^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/?#]+)$/);
  if (!tagMatch) return null;
  if (
    tagMatch[1].toLowerCase() !== parsed.owner.toLowerCase() ||
    tagMatch[2].toLowerCase() !== parsed.repo.toLowerCase()
  ) {
    return null;
  }

  let tag;
  try {
    tag = decodeURIComponent(tagMatch[3]).trim();
  } catch {
    tag = String(tagMatch[3] || '').trim();
  }
  if (compareVersions(tag, '0.0.0') === null) {
    return {
      status: 'unsupported-release',
      currentVersion: cleanVersionStr(currentVersion),
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  const cleanCurrent = cleanVersionStr(currentVersion);
  const cmp = cleanCurrent ? compareVersions(tag, cleanCurrent) : 1;
  if (cmp === null) {
    return {
      status: 'unsupported-release',
      currentVersion: cleanCurrent,
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  const latestVersion = tag.replace(/^[vV]/, '');
  const expectedAssetName = releaseBundleFilename(latestVersion);
  const expectedChecksumName = releaseChecksumFilename(latestVersion);
  const downloadBase = `https://github.com/${parsed.owner}/${parsed.repo}/releases/download/${encodeURIComponent(tag)}/`;
  const assetUrl = downloadBase + encodeURIComponent(expectedAssetName);
  const checksumUrl = downloadBase + encodeURIComponent(expectedChecksumName);
  const releaseUrl = `https://github.com/${parsed.owner}/${parsed.repo}/releases/tag/${encodeURIComponent(tag)}`;

  const [hasBundle, hasChecksum] = await Promise.all([
    headGitHubAssetExists(assetUrl, { fetchImpl, currentVersion: cleanCurrent, timeoutMs }),
    headGitHubAssetExists(checksumUrl, { fetchImpl, currentVersion: cleanCurrent, timeoutMs }),
  ]);

  if (!hasBundle) {
    return {
      status: 'unsupported-release',
      currentVersion: cleanCurrent,
      latestVersion,
      releaseUrl,
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  const canInstall = cmp > 0 && hasBundle && hasChecksum;
  return {
    status: cmp > 0 ? 'available' : 'current',
    currentVersion: cleanCurrent,
    latestVersion,
    releaseUrl,
    publishedAt: '',
    notes: '',
    canInstall,
    asset: {
      name: expectedAssetName,
      url: assetUrl,
      ...(hasChecksum ? { checksumUrl } : {}),
    },
  };
}

function isUsableReleaseAsset(asset) {
  if (!asset || typeof asset !== 'object') return false;
  return asset.state === undefined || asset.state === 'uploaded';
}

/**
 * 查询 GitHub Releases 最新稳定龙骑士版本（全链路拦截上游天工仓与非龙骑士附件，403/429 自动降级 Web Redirect）
 */
export async function checkForRelease({
  repository = DEFAULT_REPO,
  currentVersion = '',
  fetchImpl,
  fetcher,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  const resolvedFetch = fetchImpl || fetcher || globalThis.fetch;
  const cleanCurrent = cleanVersionStr(currentVersion) || String(currentVersion || '').trim().replace(/^[vV]/, '');

  if (isBlockedRepoReference(repository)) {
    return createForkSourceBlockedResult(cleanCurrent);
  }
  const parsedRepo = parseRepositorySlug(repository);
  if (!parsedRepo) {
    return {
      status: 'invalid-config',
      currentVersion: cleanCurrent,
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
      error: '仓库标识格式无效',
    };
  }
  if (isBlockedRepoReference(parsedRepo.slug)) {
    return createForkSourceBlockedResult(cleanCurrent);
  }
  if (typeof resolvedFetch !== 'function') {
    throw new Error('缺少可用 HTTP 客户端（fetch）');
  }

  const apiUrl = `https://api.github.com/repos/${parsedRepo.owner}/${parsedRepo.repo}/releases/latest`;
  assertAllowedDownloadUrl(apiUrl, false);

  const response = await resolvedFetch(apiUrl, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `dragon-rider/${cleanCurrent || DEFAULT_FALLBACK_VERSION}`,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS)),
  });

  if (response?.url) {
    const parsedRespUrl = assertAllowedDownloadUrl(response.url, false);
    const expectedApiPrefix = `/repos/${parsedRepo.owner}/${parsedRepo.repo}/`.toLowerCase();
    if (
      parsedRespUrl.hostname.toLowerCase() !== 'api.github.com' ||
      !parsedRespUrl.pathname.toLowerCase().startsWith(expectedApiPrefix)
    ) {
      throw new Error('GitHub Releases 接口响应地址与配置仓库不匹配');
    }
  }

  if (response?.status === 404) {
    return {
      status: 'no-release',
      currentVersion: cleanCurrent,
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  if (response?.status === 403 || response?.status === 429) {
    try {
      const fallback = await checkReleaseViaWebRedirect(parsedRepo.slug, {
        currentVersion: cleanCurrent,
        fetchImpl: resolvedFetch,
        timeoutMs,
      });
      if (fallback) return fallback;
    } catch {
      // 降级失败回落 rate-limited
    }
    return {
      status: 'rate-limited',
      currentVersion: cleanCurrent,
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
      error: 'GitHub Releases API 请求受限（限流）',
    };
  }

  if (!response?.ok) {
    throw new Error(`GitHub Releases 接口返回 HTTP ${response?.status ?? 'unknown'}`);
  }

  const rawText = (await readResponseBufferWithLimit(response, MAX_RELEASE_JSON_BYTES)).toString('utf8');
  const release = JSON.parse(rawText);

  if (!release || typeof release !== 'object' || release.draft || release.prerelease) {
    return {
      status: 'unsupported-release',
      currentVersion: cleanCurrent,
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  const tag = String(release.tag_name || '').trim();
  if (compareVersions(tag, '0.0.0') === null) {
    return {
      status: 'unsupported-release',
      currentVersion: cleanCurrent,
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  const cmp = cleanCurrent ? compareVersions(tag, cleanCurrent) : 1;
  if (cmp === null) {
    return {
      status: 'unsupported-release',
      currentVersion: cleanCurrent,
      latestVersion: '',
      releaseUrl: '',
      publishedAt: '',
      notes: '',
      canInstall: false,
      asset: null,
    };
  }

  const latestVersion = tag.replace(/^[vV]/, '');
  const expectedAssetName = releaseBundleFilename(latestVersion);
  const expectedChecksumName = releaseChecksumFilename(latestVersion);
  const releaseUrl = `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/releases/tag/${encodeURIComponent(tag)}`;
  const publishedAt = typeof release.published_at === 'string'
    ? redactCredentialText(release.published_at).slice(0, 64)
    : '';
  const notes = typeof release.body === 'string'
    ? redactCredentialText(release.body).slice(0, MAX_NOTES_CHARS)
    : '';

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const bundleAsset = assets.find((a) => a?.name === expectedAssetName && isUsableReleaseAsset(a));
  const checksumAsset = assets.find((a) => a?.name === expectedChecksumName && isUsableReleaseAsset(a));

  // 若远端最新 Release 不含龙骑士 .bundle.gz 附件，明确返回 unsupported-release，绝不误拉天工包
  if (!bundleAsset) {
    return {
      status: 'unsupported-release',
      currentVersion: cleanCurrent,
      latestVersion,
      releaseUrl,
      publishedAt,
      notes,
      canInstall: false,
      asset: null,
    };
  }

  const downloadBase = `https://github.com/${parsedRepo.owner}/${parsedRepo.repo}/releases/download/${encodeURIComponent(tag)}/`;
  const assertSameRepoAssetUrl = (rawAssetUrl) => {
    const parsedAssetUrl = assertAllowedDownloadUrl(rawAssetUrl, false);
    const host = parsedAssetUrl.hostname.toLowerCase();
    const lowerPath = parsedAssetUrl.pathname.toLowerCase();
    const expectedWebPrefix = `/${parsedRepo.owner}/${parsedRepo.repo}/`.toLowerCase();
    const expectedApiPrefix = `/repos/${parsedRepo.owner}/${parsedRepo.repo}/`.toLowerCase();
    if (
      (host === 'github.com' && !lowerPath.startsWith(expectedWebPrefix)) ||
      (host === 'api.github.com' && !lowerPath.startsWith(expectedApiPrefix))
    ) {
      throw new Error('更新下载地址与配置的 GitHub 仓库不匹配');
    }
    return parsedAssetUrl.toString();
  };

  const bundleUrl = assertSameRepoAssetUrl(
    typeof bundleAsset.browser_download_url === 'string' && bundleAsset.browser_download_url.trim()
      ? bundleAsset.browser_download_url.trim()
      : downloadBase + encodeURIComponent(expectedAssetName)
  );

  let checksumUrl;
  if (checksumAsset) {
    checksumUrl = assertSameRepoAssetUrl(
      typeof checksumAsset.browser_download_url === 'string' && checksumAsset.browser_download_url.trim()
        ? checksumAsset.browser_download_url.trim()
        : downloadBase + encodeURIComponent(expectedChecksumName)
    );
  }

  const apiDigest = String(bundleAsset.digest || '').match(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase() || '';
  const asset = {
    name: expectedAssetName,
    url: bundleUrl,
    ...(apiDigest ? { sha256: apiDigest } : {}),
    ...(checksumUrl ? { checksumUrl } : {}),
  };

  const canInstall = cmp > 0 && Boolean(asset.sha256 || asset.checksumUrl);

  return {
    status: cmp > 0 ? 'available' : 'current',
    currentVersion: cleanCurrent,
    latestVersion,
    releaseUrl,
    publishedAt,
    notes,
    canInstall,
    asset,
  };
}

function repoMatchesReleaseUrl(repoSlug, releaseUrl) {
  const parsedRepo = parseRepositorySlug(repoSlug);
  if (!parsedRepo || isBlockedRepoReference(parsedRepo.slug)) return false;
  if (!releaseUrl) return false;
  const safeUrl = sanitizeHttpsUrl(releaseUrl);
  if (!safeUrl) return false;
  try {
    const u = new URL(safeUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    return (
      segs.length >= 2 &&
      segs[0].toLowerCase() === parsedRepo.owner.toLowerCase() &&
      segs[1].toLowerCase() === parsedRepo.repo.toLowerCase()
    );
  } catch {
    return false;
  }
}

function recordBlockedUpstreamState({ dataDir, version, now = Date.now(), onStateWritten }) {
  const blockedPatch = {
    status: 'fork-source-blocked',
    currentVersion: version,
    latestVersion: '',
    releaseUrl: '',
    notes: '',
    publishedAt: '',
    canInstall: false,
    lastCheckedAt: now,
    error: FORK_SOURCE_BLOCKED_ERROR,
  };
  const buildMemoryBlockedState = (prev) => {
    const next = normalizeUpdateStateRecord({
      ...prev,
      ...blockedPatch,
      forkOrigin: FORK_ORIGIN,
      at: now,
    }, version, now);
    next.at = now;
    return next;
  };
  const filePath = getUpdateStatePath(dataDir);
  const parent = dirname(filePath);
  try {
    requirePlainPath(parent, { directory: true, optional: true });
    mkdirSync(parent, { recursive: true });
    requirePlainPath(parent, { directory: true });
    let wrote = false;
    const finalState = withFileLockSync(`${filePath}.lock`, () => {
      requirePlainPath(filePath, { directory: false, optional: true });
      const prev = readUpdateState({ dataDir, now });
      const busyUpdating =
        isUpdateLockActive(dataDir, now) ||
        IN_PROGRESS_STATUSES.has(prev.status);
      const installedNewer = Boolean(
        prev.status === 'completed' &&
        prev.currentVersion &&
        compareVersions(prev.currentVersion, version) > 0
      );
      if (busyUpdating || installedNewer) {
        return buildMemoryBlockedState(prev);
      }
      const next = buildMemoryBlockedState(prev);
      atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, {
        beforeReplace: () => {
          requirePlainPath(filePath, { directory: false, optional: true });
        },
      });
      wrote = true;
      return next;
    });
    if (wrote) {
      notifyStateWritten(onStateWritten, finalState);
    }
    return finalState;
  } catch {
    const prev = readUpdateState({ dataDir, currentVersion: version, now });
    return buildMemoryBlockedState(prev);
  }
}

/**
 * 执行一次检查更新并持久化 UpdateState（支持 force 强制刷新、TOCTOU 并发防覆写与 onStateWritten 回调）
 */
export async function runUpdateCheck(options = {}) {
  const hasExplicitNow = Boolean(options && Object.hasOwn(options, 'now') && options.now !== undefined);
  const {
    dataDir,
    pluginRoot,
    settings,
    currentVersion,
    repository,
    force = false,
    fetchImpl,
    fetcher,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    onStateWritten,
    now: initialNow = Date.now(),
  } = options || {};
  const getNow = () => (hasExplicitNow ? initialNow : Date.now());
  const startNow = getNow();
  const resolvedFetch = fetchImpl || fetcher || globalThis.fetch;
  const effectiveSettings = settings || loadSettings({ dataDir });
  const version = cleanVersionStr(currentVersion) || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION);
  const repo = repository !== undefined
    ? repository
    : (effectiveSettings?.autoUpdate?.repository || DEFAULT_REPO);

  if (isBlockedRepoReference(repo)) {
    return recordBlockedUpstreamState({
      dataDir,
      version,
      now: startNow,
      onStateWritten,
    });
  }

  const existingState = readUpdateState({ dataDir, currentVersion: version, now: startNow });
  if (
    isUpdateLockActive(dataDir, startNow) ||
    ['downloading', 'verifying', 'installing'].includes(existingState.status)
  ) {
    return existingState;
  }

  const intervalHours = clampInt(
    effectiveSettings?.autoUpdate?.checkIntervalHours,
    1,
    168,
    DEFAULT_AUTO_UPDATE.checkIntervalHours
  );
  const intervalMs = intervalHours * 3600 * 1000;

  if (
    !force &&
    existingState.lastCheckedAt > 0 &&
    startNow - existingState.lastCheckedAt < intervalMs &&
    existingState.currentVersion === version &&
    CACHEABLE_CHECK_STATUSES.has(existingState.status) &&
    repoMatchesReleaseUrl(repo, existingState.releaseUrl)
  ) {
    return existingState;
  }

  // 在同一 update-state.json.lock 临界区内完成接管检测与原子落盘，避免并发安装状态被倒退覆写
  const commitCheckState = (buildPatch) => {
    const checkNow = getNow();
    const filePath = getUpdateStatePath(dataDir);
    const parent = dirname(filePath);
    try {
      requirePlainPath(parent, { directory: true, optional: true });
      mkdirSync(parent, { recursive: true });
      requirePlainPath(parent, { directory: true });
      let wrote = false;
      const finalState = withFileLockSync(`${filePath}.lock`, () => {
        requirePlainPath(filePath, { directory: false, optional: true });
        // 严禁传入旧 version，必须以磁盘真实 prev.currentVersion 判定并发升级是否已完成
        const prev = readUpdateState({ dataDir, now: checkNow });
        const installedNewer = Boolean(
          prev.status === 'completed' &&
          prev.currentVersion &&
          compareVersions(prev.currentVersion, version) > 0
        );
        if (
          isUpdateLockActive(dataDir, checkNow) ||
          IN_PROGRESS_STATUSES.has(prev.status) ||
          installedNewer
        ) {
          return prev;
        }
        const patch = buildPatch(prev, checkNow);
        const mergedRaw = {
          ...prev,
          ...patch,
          forkOrigin: FORK_ORIGIN,
          at: checkNow,
        };
        const next = normalizeUpdateStateRecord(mergedRaw, mergedRaw.currentVersion, checkNow);
        next.at = checkNow;
        atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, {
          beforeReplace: () => {
            requirePlainPath(filePath, { directory: false, optional: true });
          },
        });
        wrote = true;
        return next;
      });
      if (wrote) {
        notifyStateWritten(onStateWritten, finalState);
      }
      return finalState;
    } catch {
      return readUpdateState({ dataDir, now: checkNow });
    }
  };

  try {
    const result = await checkForRelease({
      repository: repo,
      currentVersion: version,
      fetchImpl: resolvedFetch,
      timeoutMs,
    });

    return commitCheckState((prev, checkNow) => {
      const shouldClearIncompatible = Boolean(
        prev.incompatibleVersion &&
        result.latestVersion &&
        compareVersions(result.latestVersion, prev.incompatibleVersion) !== 0
      );
      return {
        status: result.status,
        currentVersion: version,
        latestVersion: result.latestVersion || '',
        releaseUrl: result.releaseUrl || '',
        notes: result.notes || '',
        publishedAt: result.publishedAt || '',
        canInstall: Boolean(result.canInstall),
        lastCheckedAt: checkNow,
        ...(shouldClearIncompatible ? { incompatibleVersion: '' } : {}),
        error: result.error || '',
      };
    });
  } catch (err) {
    const error = redactCredentialText(err?.message || '检查更新失败').slice(0, MAX_ERROR_CHARS);
    return commitCheckState((_prev, checkNow) => ({
      status: 'failed',
      currentVersion: version,
      canInstall: false,
      lastCheckedAt: checkNow,
      error,
    }));
  }
}

function statusErrorFallback(status) {
  switch (status) {
    case 'fork-source-blocked': return FORK_SOURCE_BLOCKED_ERROR;
    case 'invalid-config': return '仓库标识格式无效';
    case 'rate-limited': return 'GitHub Releases API 请求受限（限流）';
    case 'unsupported-release': return '远端最新版本不含龙骑士独立发行包';
    default: return '';
  }
}

/**
 * 下载、SHA-256 校验、原子落盘更新龙骑士插件并在释放锁后按需停止 Sidecar 或请求自重启
 * 返回 `{ ok, applied, willSelfRestart, updateState, error }`
 */
export async function runUpdateInstall(options = {}) {
  const hasExplicitNow = Boolean(options && Object.hasOwn(options, 'now') && options.now !== undefined);
  const {
    dataDir,
    pluginRoot,
    settings,
    currentVersion,
    repository,
    triggerSource = 'manual',
    force = false,
    fetchImpl,
    fetcher,
    isBusyFn,
    onRequestSelfRestart,
    stopOtherSidecars = false,
    deferRestartMs = 0,
    onStateWritten,
    beforeWriteFile,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    now: initialNow = Date.now(),
  } = options || {};
  const getNow = () => (hasExplicitNow ? initialNow : Date.now());
  const resolvedFetch = fetchImpl || fetcher || globalThis.fetch;
  const effectiveSettings = settings || loadSettings({ dataDir });
  const version = cleanVersionStr(currentVersion) || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION);
  const repo = repository !== undefined
    ? repository
    : (effectiveSettings?.autoUpdate?.repository || DEFAULT_REPO);
  const isAuto = triggerSource === 'auto';
  const effectiveIsBusy = typeof isBusyFn === 'function'
    ? isBusyFn
    : () => isDragonRiderBusy({ dataDir, now: getNow() });

  if (typeof pluginRoot !== 'string' || !pluginRoot.trim()) {
    const error = '缺少插件安装目录（PLUGIN_ROOT），无法执行覆盖更新';
    const state = readUpdateState({ dataDir, currentVersion: version, now: getNow() });
    return { ok: false, applied: false, willSelfRestart: false, updateState: state, error };
  }

  if (isBlockedRepoReference(repo)) {
    const blockedNow = getNow();
    const blockedState = recordBlockedUpstreamState({
      dataDir,
      version,
      now: blockedNow,
      onStateWritten,
    });
    return {
      ok: false,
      applied: false,
      willSelfRestart: false,
      updateState: blockedState,
      error: FORK_SOURCE_BLOCKED_ERROR,
    };
  }

  if (isAuto && !force) {
    let busy = true;
    try {
      busy = Boolean(await effectiveIsBusy());
    } catch {
      busy = true;
    }
    if (busy) {
      return {
        ok: true,
        applied: false,
        willSelfRestart: false,
        skipped: true,
        reason: 'busy',
        updateState: readUpdateState({ dataDir, currentVersion: version, now: getNow() }),
        error: '',
      };
    }
  }

  let lockNonce = '';
  try {
    lockNonce = acquireUpdateLock(dataDir, getNow());
  } catch (lockErr) {
    const error = redactCredentialText(lockErr?.message || '已有更新任务正在执行中').slice(0, MAX_ERROR_CHARS);
    return {
      ok: false,
      applied: false,
      willSelfRestart: false,
      updateState: readUpdateState({ dataDir, currentVersion: version, now: getNow() }),
      error,
    };
  }

  const prevState = readUpdateState({ dataDir, currentVersion: version, now: getNow() });
  const pendingFromVersion = prevState.pendingReleaseNotes?.fromVersion || version;
  let targetVersion = '';

  try {
    writeUpdateState(dataDir, {
      status: 'checking',
      currentVersion: version,
      error: '',
    }, getNow(), onStateWritten);

    const check = await checkForRelease({
      repository: repo,
      currentVersion: version,
      fetchImpl: resolvedFetch,
      timeoutMs,
    });

    if (check.status !== 'available') {
      const checkedNow = getNow();
      const state = writeUpdateState(dataDir, {
        status: check.status,
        currentVersion: version,
        latestVersion: check.latestVersion || '',
        releaseUrl: check.releaseUrl || '',
        notes: check.notes || '',
        publishedAt: check.publishedAt || '',
        canInstall: Boolean(check.canInstall),
        lastCheckedAt: checkedNow,
        error: check.error || '',
      }, checkedNow, onStateWritten);
      const ok = check.status === 'current' || check.status === 'no-release';
      return {
        ok,
        applied: false,
        willSelfRestart: false,
        updateState: state,
        error: ok ? '' : (state.error || statusErrorFallback(check.status)),
      };
    }

    targetVersion = check.latestVersion;

    // 自动更新遇历史不兼容版本退避，手动触发或 force 可重置重试
    if (
      isAuto &&
      !force &&
      prevState.incompatibleVersion &&
      compareVersions(prevState.incompatibleVersion, targetVersion) === 0
    ) {
      const backoffNow = getNow();
      const state = writeUpdateState(dataDir, {
        status: 'available',
        currentVersion: version,
        latestVersion: targetVersion,
        releaseUrl: check.releaseUrl || '',
        notes: check.notes || '',
        publishedAt: check.publishedAt || '',
        canInstall: Boolean(check.canInstall),
        lastCheckedAt: backoffNow,
        incompatibleVersion: prevState.incompatibleVersion,
        error: '',
      }, backoffNow, onStateWritten);
      return {
        ok: true,
        applied: false,
        willSelfRestart: false,
        skipped: true,
        reason: 'incompatible_version',
        updateState: state,
        error: '',
      };
    }

    if (!check.canInstall || !check.asset) {
      throw new Error(`发现新版本 v${targetVersion}，但 Release 缺少可校验的安装包或 SHA-256 文件`);
    }

    const downloadNow = getNow();
    writeUpdateState(dataDir, {
      status: 'downloading',
      currentVersion: version,
      latestVersion: targetVersion,
      releaseUrl: check.releaseUrl || '',
      notes: check.notes || '',
      publishedAt: check.publishedAt || '',
      lastCheckedAt: downloadNow,
      error: '',
    }, downloadNow, onStateWritten);

    // 1. 解析并校验期望 SHA-256（支持 GitHub asset digest 与 .sha256 文件双重口径）
    let expectedSha = check.asset.sha256 || '';
    if (!expectedSha && check.asset.checksumUrl) {
      const checksumBytes = await fetchGitHubAssetBytes(check.asset.checksumUrl, {
        fetchImpl: resolvedFetch,
        maxBytes: MAX_CHECKSUM_BYTES,
        currentVersion: version,
        timeoutMs,
        retryDelayMs,
      });
      const checksumText = checksumBytes.toString('utf8').trim();
      const match = checksumText.match(CHECKSUM_LINE_REGEX);
      if (!match || match[2].trim() !== check.asset.name) {
        throw new Error('SHA-256 校验文件格式或文件名不匹配');
      }
      expectedSha = match[1].toLowerCase();
    }
    if (!SHA256_REGEX.test(expectedSha)) {
      throw new Error('缺少合法的 SHA-256 摘要，已中止更新');
    }

    // 2. 流式下载 .bundle.gz（瞬态错误最多重试 1 次）
    const gzBytes = await fetchGitHubAssetBytes(check.asset.url, {
      fetchImpl: resolvedFetch,
      maxBytes: MAX_BUNDLE_RAW_BYTES,
      currentVersion: version,
      timeoutMs: Math.max(timeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS),
      retryDelayMs,
    });

    // 3. 校验整包 SHA-256 与解包内部白名单/逐文件哈希
    writeUpdateState(dataDir, {
      status: 'verifying',
      currentVersion: version,
      latestVersion: targetVersion,
      error: '',
    }, getNow(), onStateWritten);

    const actualSha = sha256Hex(gzBytes);
    if (actualSha !== expectedSha) {
      throw new Error(`安装包 SHA-256 校验失败（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
    }

    const decoded = decodeReleaseBundle(gzBytes, targetVersion);

    // 4. 自动安装落盘前二次复核空闲状态（防下载校验期间任务变为运行中）
    if (isAuto && !force) {
      let busyBeforeApply = true;
      try {
        busyBeforeApply = Boolean(await effectiveIsBusy());
      } catch {
        busyBeforeApply = true;
      }
      if (busyBeforeApply) {
        const deferNow = getNow();
        const deferredState = writeUpdateState(dataDir, {
          status: 'available',
          currentVersion: version,
          latestVersion: targetVersion,
          releaseUrl: check.releaseUrl || '',
          notes: check.notes || '',
          publishedAt: check.publishedAt || '',
          canInstall: true,
          lastCheckedAt: deferNow,
          error: '',
        }, deferNow, onStateWritten);
        return {
          ok: true,
          applied: false,
          willSelfRestart: false,
          skipped: true,
          reason: 'busy',
          updateState: deferredState,
          error: '',
        };
      }
    }

    // 5. 三档顺序原子写入插件目录（失败逆序回滚）
    writeUpdateState(dataDir, {
      status: 'installing',
      currentVersion: version,
      latestVersion: targetVersion,
      error: '',
    }, getNow(), onStateWritten);

    const applied = applyBundleToPluginDir(
      pluginRoot,
      decoded,
      typeof beforeWriteFile === 'function' ? { beforeWriteFile } : undefined
    );

    const finishNow = getNow();
    const willSelfRestart = typeof onRequestSelfRestart === 'function';
    const needsManualRefresh = !willSelfRestart;
    const resolvedReleaseUrl = check.releaseUrl || buildReleaseTagUrl(repo, targetVersion);
    const resolvedNotes = redactCredentialText(
      check.notes || readChangelogEntryForVersion(pluginRoot, targetVersion)
    ).slice(0, MAX_NOTES_CHARS);

    const pendingReleaseNotes = {
      fromVersion: pendingFromVersion,
      toVersion: targetVersion,
      updatedAt: finishNow,
      source: isAuto ? 'auto' : 'manual',
      releaseUrl: resolvedReleaseUrl,
      notes: resolvedNotes,
      sidecarNotice: '',
      needsManualRefresh,
    };

    // 6. 落盘完成状态并写入审计日志
    const finishState = writeUpdateState(dataDir, {
      status: 'completed',
      currentVersion: targetVersion,
      latestVersion: targetVersion,
      releaseUrl: resolvedReleaseUrl,
      notes: resolvedNotes,
      publishedAt: check.publishedAt || '',
      canInstall: false,
      lastCheckedAt: downloadNow,
      lastUpdatedAt: finishNow,
      restarted: false,
      needsManualRefresh,
      sidecarNotice: '',
      pendingReleaseNotes,
      incompatibleVersion: '',
      error: '',
    }, finishNow, onStateWritten);

    appendEvent({
      ts: finishNow,
      event: 'AutoUpdate',
      rule: 'auto_update',
      action: 'updated',
      conversationId: '',
      target: `v${version} -> v${targetVersion}`,
      reason: `已通过 SHA-256 校验并更新 ${applied.filesWritten} 个插件文件`,
      estimatedSavedUsd: 0,
    }, { dataDir });

    // 7. 关键安全顺序：必须在触发重启或停止 Sidecar 之前释放 update.lock！
    releaseUpdateLock(dataDir, lockNonce);
    lockNonce = '';

    // 8. 可选停止本机其余龙骑士 Sidecar 实例
    if (stopOtherSidecars) {
      await stopDragonSidecars({ dataDir, fetchImpl: resolvedFetch }).catch(() => ({ stopped: 0, attempted: 0 }));
    }

    // 9. 按 deferRestartMs 触发自重启回调
    let finalState = finishState;
    if (willSelfRestart) {
      const runRestart = async () => {
        try {
          const outcome = await onRequestSelfRestart({
            fromVersion: version,
            toVersion: targetVersion,
            updateState: finishState,
          });
          const ok = outcome?.restarted !== false;
          return writeUpdateState(dataDir, (prev) => ({
            restarted: ok,
            needsManualRefresh: !ok,
            ...(prev.pendingReleaseNotes && prev.pendingReleaseNotes.toVersion === targetVersion
              ? { pendingReleaseNotes: { ...prev.pendingReleaseNotes, needsManualRefresh: !ok } }
              : {}),
          }), getNow(), onStateWritten);
        } catch {
          return writeUpdateState(dataDir, (prev) => ({
            restarted: false,
            needsManualRefresh: true,
            ...(prev.pendingReleaseNotes && prev.pendingReleaseNotes.toVersion === targetVersion
              ? { pendingReleaseNotes: { ...prev.pendingReleaseNotes, needsManualRefresh: true } }
              : {}),
          }), getNow(), onStateWritten);
        }
      };

      const delayMs = Number.isFinite(Number(deferRestartMs)) && Number(deferRestartMs) > 0
        ? Math.floor(Number(deferRestartMs))
        : 0;

      if (delayMs > 0) {
        const timer = setTimeout(() => {
          void runRestart();
        }, delayMs);
        timer.unref?.();
      } else {
        finalState = await runRestart();
      }
    }

    return {
      ok: true,
      applied: true,
      willSelfRestart,
      updateState: finalState,
      error: '',
    };
  } catch (err) {
    const errNow = getNow();
    const rawMsg = String(err?.message || '自动更新失败');
    const errorMsg = redactCredentialText(rawMsg).slice(0, MAX_ERROR_CHARS);
    const status = err?.rolledBack === true ? 'rolled-back' : 'failed';
    const isIncompatible = Boolean(targetVersion && INCOMPATIBLE_BUNDLE_ERR_RE.test(rawMsg));

    const failState = writeUpdateState(dataDir, {
      status,
      currentVersion: version,
      latestVersion: targetVersion || prevState.latestVersion || '',
      canInstall: false,
      ...(isIncompatible ? { incompatibleVersion: targetVersion } : {}),
      error: errorMsg,
    }, errNow, onStateWritten);

    appendEvent({
      ts: errNow,
      event: 'AutoUpdate',
      rule: 'auto_update',
      action: status,
      conversationId: '',
      target: targetVersion ? `v${version} -> v${targetVersion}` : `v${version}`,
      reason: errorMsg,
      estimatedSavedUsd: 0,
    }, { dataDir });

    return {
      ok: false,
      applied: false,
      willSelfRestart: false,
      updateState: failState,
      error: errorMsg,
    };
  } finally {
    if (lockNonce) {
      releaseUpdateLock(dataDir, lockNonce);
    }
  }
}

async function checkShouldPoll(shouldPollFn) {
  if (typeof shouldPollFn !== 'function') return true;
  try {
    return Boolean(await shouldPollFn());
  } catch {
    return false;
  }
}

/**
 * 单次后台静默轮询判定：
 * 1. shouldPollFn() === false 时立即跳过，不做任何网络请求或安装
 * 2. autoCheckOnStart 且间隔已到 -> 检查最新龙骑士发行版
 * 3. autoInstallOnIdle 且存在可安装新版本、无不兼容退避且空闲 -> 执行自动热更新
 */
export async function runBackgroundPollOnce(options = {}) {
  const hasExplicitNow = Boolean(options && Object.hasOwn(options, 'now') && options.now !== undefined);
  const {
    dataDir,
    pluginRoot,
    settings,
    currentVersion,
    shouldPollFn,
    isBusyFn,
    fetchImpl,
    fetcher,
    onRequestSelfRestart,
    onStateWritten,
    stopOtherSidecars = false,
    deferRestartMs = 0,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    now: initialNow = Date.now(),
  } = options || {};
  const getNow = () => (hasExplicitNow ? initialNow : Date.now());

  if (!(await checkShouldPoll(shouldPollFn))) {
    return { skipped: true, updated: false, checkedNow: false, reason: 'poller_gated' };
  }

  const effectiveSettings = settings || loadSettings({ dataDir });
  if (!effectiveSettings.enabled) {
    return { skipped: true, updated: false, checkedNow: false, reason: 'plugin_disabled' };
  }

  const au = effectiveSettings.autoUpdate || DEFAULT_AUTO_UPDATE;
  if (!au.autoCheckOnStart && !au.autoInstallOnIdle) {
    return { skipped: true, updated: false, checkedNow: false, reason: 'disabled' };
  }

  const startNow = getNow();
  const resolvedFetch = fetchImpl || fetcher || globalThis.fetch;
  const version = cleanVersionStr(currentVersion) || readInstalledVersion(pluginRoot, DEFAULT_FALLBACK_VERSION);
  const intervalHours = clampInt(au.checkIntervalHours, 1, 168, DEFAULT_AUTO_UPDATE.checkIntervalHours);
  const intervalMs = intervalHours * 3600 * 1000;
  let state = readUpdateState({ dataDir, currentVersion: version, now: startNow });
  let checkedNow = false;

  if (au.autoCheckOnStart && (state.lastCheckedAt <= 0 || startNow - state.lastCheckedAt >= intervalMs)) {
    state = await runUpdateCheck({
      dataDir,
      pluginRoot,
      settings: effectiveSettings,
      currentVersion: version,
      force: true,
      fetchImpl: resolvedFetch,
      timeoutMs,
      onStateWritten,
      ...(hasExplicitNow ? { now: initialNow } : {}),
    });
    checkedNow = true;
  }

  if (
    au.autoInstallOnIdle &&
    pluginRoot &&
    !isBlockedRepoReference(au.repository) &&
    state.status === 'available' &&
    state.canInstall &&
    state.latestVersion &&
    compareVersions(state.latestVersion, version) > 0
  ) {
    if (state.incompatibleVersion && compareVersions(state.incompatibleVersion, state.latestVersion) === 0) {
      return {
        skipped: true,
        updated: false,
        checkedNow,
        reason: 'incompatible_version',
        status: state.status,
        updateState: state,
      };
    }

    if (!(await checkShouldPoll(shouldPollFn))) {
      return {
        skipped: true,
        updated: false,
        checkedNow,
        reason: 'poller_gated',
        status: state.status,
        updateState: state,
      };
    }

    const effectiveIsBusy = typeof isBusyFn === 'function'
      ? isBusyFn
      : () => isDragonRiderBusy({ dataDir, now: getNow() });
    let busy = true;
    try {
      busy = Boolean(await effectiveIsBusy());
    } catch {
      busy = true;
    }
    if (busy) {
      return {
        skipped: true,
        updated: false,
        checkedNow,
        reason: 'busy',
        status: state.status,
        updateState: state,
      };
    }

    const installOut = await runUpdateInstall({
      dataDir,
      pluginRoot,
      settings: effectiveSettings,
      currentVersion: version,
      triggerSource: 'auto',
      force: false,
      fetchImpl: resolvedFetch,
      isBusyFn: effectiveIsBusy,
      onRequestSelfRestart,
      stopOtherSidecars,
      deferRestartMs,
      onStateWritten,
      timeoutMs,
      ...(hasExplicitNow ? { now: initialNow } : {}),
    });
    return {
      ...installOut,
      skipped: Boolean(installOut.skipped),
      updated: Boolean(installOut.applied),
      checkedNow,
      status: installOut.updateState?.status || state.status,
    };
  }

  return {
    skipped: !checkedNow,
    updated: false,
    checkedNow,
    reason: checkedNow ? '' : 'interval_not_elapsed',
    status: state.status,
    updateState: state,
  };
}

/**
 * 启动后台静默定时轮询器（全部定时器 .unref()，且 shouldPollFn() === false 时彻底静默）
 */
export function startBackgroundUpdater({
  dataDir,
  pluginRoot,
  settings,
  currentVersion,
  shouldPollFn,
  isBusyFn,
  fetchImpl,
  fetcher,
  onRequestSelfRestart,
  onStateWritten,
  stopOtherSidecars = false,
  deferRestartMs = 0,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  startupDelayMs = DEFAULT_STARTUP_DELAY_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  let stopped = false;
  let running = false;

  const triggerNow = async () => {
    if (stopped) {
      return { skipped: true, updated: false, checkedNow: false, reason: 'stopped' };
    }
    if (running) {
      return { skipped: true, updated: false, checkedNow: false, reason: 'already_running' };
    }
    running = true;
    try {
      return await runBackgroundPollOnce({
        dataDir,
        pluginRoot,
        settings,
        currentVersion,
        shouldPollFn,
        isBusyFn,
        fetchImpl: fetchImpl || fetcher,
        onRequestSelfRestart,
        onStateWritten,
        stopOtherSidecars,
        deferRestartMs,
        timeoutMs,
      });
    } catch {
      return { skipped: true, updated: false, checkedNow: false, reason: 'poll_error' };
    } finally {
      running = false;
    }
  };

  const safeStartupMs = Number.isFinite(Number(startupDelayMs))
    ? Math.max(0, Math.floor(Number(startupDelayMs)))
    : DEFAULT_STARTUP_DELAY_MS;
  const safePollMs = Number.isFinite(Number(pollIntervalMs))
    ? Math.max(10, Math.floor(Number(pollIntervalMs)))
    : DEFAULT_POLL_INTERVAL_MS;

  const initialTimer = setTimeout(() => {
    if (!stopped) void triggerNow();
  }, safeStartupMs);
  initialTimer.unref?.();

  const periodicTimer = setInterval(() => {
    if (!stopped) void triggerNow();
  }, safePollMs);
  periodicTimer.unref?.();

  return {
    stop() {
      stopped = true;
      clearTimeout(initialTimer);
      clearInterval(periodicTimer);
    },
    triggerNow,
  };
}
