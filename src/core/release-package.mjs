/**
 * 龙骑士（Dragon Rider）独立发行包清单、防穿越校验与打包构建工具
 * 零第三方运行时依赖（仅 Node.js 内置模块）
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import {
  FORK_ORIGIN,
  FORK_SCHEMA_VERSION,
  PACKAGE_ID,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_REPOSITORY,
  PLUGIN_REPOSITORY_URL,
  UPSTREAM_REPOSITORY,
  isBlockedUpstreamRepo as isBlockedUpstreamSlug,
  requirePlainPath
} from './plugin-meta.mjs';

export { PACKAGE_ID, FORK_ORIGIN, FORK_SCHEMA_VERSION, PLUGIN_REPOSITORY, PLUGIN_REPOSITORY_URL, UPSTREAM_REPOSITORY };

export const DEPLOY_FILES = Object.freeze([
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'NOTICE-FORK.md',
  'assets/logo.svg',
  'skills/ride-dragon/SKILL.md',
  'dist/hook-dispatch.mjs',
  'dist/sidecar.mjs',
  'dist/catdragon-cli.mjs',
  'sidecars/dragon-bridge/main.mjs',
  'sidecars/dragon-bridge/sidecar.json',
  'hooks.json',
  'plugin.json',
]);

export const REQUIRED_CORE_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'assets/logo.svg',
  'skills/ride-dragon/SKILL.md',
  'dist/hook-dispatch.mjs',
  'dist/sidecar.mjs',
  'dist/catdragon-cli.mjs',
  'sidecars/dragon-bridge/main.mjs',
  'sidecars/dragon-bridge/sidecar.json',
]);

const DEPLOY_FILE_SET = new Set(DEPLOY_FILES);
export const MAX_BUNDLE_RAW_BYTES = 16 * 1024 * 1024;
const MAX_BUNDLE_JSON_BYTES = MAX_BUNDLE_RAW_BYTES;
export const LEGACY_STATIC_RULE_PATH = 'rules/AGENTS.md';
export const LEGACY_STATIC_RULE_SHA256 = '5485ff099a217044cffd3e9a7e937eec257b37c1dc9ac6bb5f8cf126733dfebc';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function releaseBundleFilename(version) {
  return `${PACKAGE_ID}-v${version}.bundle.gz`;
}

export function releaseChecksumFilename(version) {
  return `${PACKAGE_ID}-v${version}.bundle.gz.sha256`;
}

export function releaseZipFilename(version) {
  return `${PACKAGE_ID}-v${version}.zip`;
}

export function sha256Hex(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex');
}

export function isAllowedDeployPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.includes('..') || normalized.includes('\0')) return false;
  return DEPLOY_FILE_SET.has(normalized);
}

/**
 * 构建龙骑士发行 Bundle 对象（纯 JSON，可 gzip 压缩并计算 SHA-256）
 */
export function buildReleaseBundle(repoRoot) {
  const absRoot = resolve(repoRoot);
  const pluginPath = join(absRoot, 'plugin.json');
  const pkgPath = join(absRoot, 'package.json');
  const pluginJson = JSON.parse(readFileSync(pluginPath, 'utf8'));
  const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'));

  if (pluginJson.name !== PACKAGE_ID) {
    throw new Error(`plugin.json name 必须为 "${PACKAGE_ID}"，当前为 "${pluginJson.name}"`);
  }
  if (pkgJson.name !== PACKAGE_ID) {
    throw new Error(`package.json name 必须为 "${PACKAGE_ID}"，当前为 "${pkgJson.name}"`);
  }
  if (!SEMVER_RE.test(String(pluginJson.version || ''))) {
    throw new Error(`非法语义版本号：${pluginJson.version}`);
  }
  if (pluginJson.version !== pkgJson.version) {
    throw new Error(`版本号不一致：plugin.json=${pluginJson.version}, package.json=${pkgJson.version}`);
  }
  const pluginRepo = extractRepoUrl(pluginJson.repository, 'plugin.json 的 repository');
  if (pluginJson.homepage !== undefined && typeof pluginJson.homepage !== 'string') {
    throw new Error('plugin.json 的 homepage 字段无效');
  }
  const pluginHomepage = pluginJson.homepage || '';
  if (isBlockedUpstreamRepo(pluginRepo) || isBlockedUpstreamRepo(pluginHomepage)) {
    throw new Error(`禁止将原版天工仓库配置为独立插件仓库：${pluginRepo || pluginHomepage}`);
  }

  const files = {};
  for (const rel of DEPLOY_FILES) {
    const abs = join(absRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`缺少发行必需文件：${rel}`);
    }
    const bytes = readFileSync(abs);
    files[rel] = {
      encoding: 'base64',
      size: bytes.length,
      sha256: sha256Hex(bytes),
      content: bytes.toString('base64'),
    };
  }

  return {
    schemaVersion: 1,
    id: PACKAGE_ID,
    displayName: PLUGIN_DISPLAY_NAME,
    forkOrigin: FORK_ORIGIN,
    forkSchemaVersion: FORK_SCHEMA_VERSION,
    repository: PLUGIN_REPOSITORY,
    version: pluginJson.version,
    createdAt: new Date().toISOString(),
    files,
  };
}

function extractRepoUrl(rawField, fieldLabel) {
  if (rawField === undefined) return '';
  if (typeof rawField === 'string') return rawField;
  if (rawField && typeof rawField === 'object' && !Array.isArray(rawField)) {
    if (typeof rawField.url === 'string' && rawField.url.trim()) {
      return rawField.url;
    }
  }
  throw new Error(`${fieldLabel} 字段无效`);
}

/**
 * 单源上游原版仓（jlxzl/TianGong）全形态拦截校验
 * - 覆盖 github.com / www.github.com / api.github.com(/repos/<owner>/<repo>) / raw.githubusercontent.com / codeload.github.com
 * - 覆盖对象 { url }、git+、github:、SCP、//、无协议前缀、显式端口、userinfo、反斜杠、逐段百分号解码与 . / .. 归并及受管主机名兜底
 */
export function isBlockedUpstreamRepo(raw) {
  let candidate = raw;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) && typeof candidate.url === 'string') {
    candidate = candidate.url;
  }
  if (typeof candidate !== 'string') return false;
  let clean = candidate.trim();
  if (!clean) return false;
  if (isBlockedUpstreamSlug(clean)) return true;

  clean = clean
    .replace(/^(?:git\+)+/i, '')
    .replace(/^github:\/*/i, 'https://github.com/')
    .replace(/^(?:ssh:\/\/)?(?:[^@/\s]+@)?(?:www\.)?github\.com\.?:(?!\d+[/\\])/i, 'https://github.com/')
    .replace(/^[\\/]{2,}(?=(?:[^/\s\\]+@)?(?:(?:www\.|api\.|codeload\.)?github\.com|raw\.githubusercontent\.com)\.?(?::[^/\\]*)?[/\\])/i, 'https://')
    .replace(/^(?=(?:[^/\s\\]+@)?(?:(?:www\.|api\.|codeload\.)?github\.com|raw\.githubusercontent\.com)\.?(?::[^/\\]*)?[/\\])/i, 'https://');

  let pathCandidate = '';
  let matchedHost = '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
    const parseable = clean.replace(/^(?:git|ssh):\/\//i, 'https://');
    try {
      const parsed = new URL(parseable);
      const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
      if (
        host !== 'github.com' &&
        host !== 'www.github.com' &&
        host !== 'api.github.com' &&
        host !== 'raw.githubusercontent.com' &&
        host !== 'codeload.github.com'
      ) {
        return false;
      }
      matchedHost = host;
      pathCandidate = parsed.pathname;
    } catch {
      const fallbackMatch = clean.match(
        /^[a-z][a-z0-9+.-]*:\/\/(?:[^/\s\\]+@)?((?:www\.|api\.|codeload\.)?github\.com|raw\.githubusercontent\.com)\.?(?::[^/\\]*)?[/\\](.*)$/i
      );
      if (!fallbackMatch) return false;
      matchedHost = fallbackMatch[1].toLowerCase();
      pathCandidate = fallbackMatch[2]
        .replace(/[?#].*$/, '')
        .replace(/\\/g, '/');
    }
  } else {
    pathCandidate = clean.replace(/[?#].*$/, '').replace(/\\/g, '/');
  }

  const resolvedParts = [];
  for (const rawSeg of pathCandidate.split(/[/\\]/)) {
    if (!rawSeg) continue;
    let decodedSeg = rawSeg;
    try {
      decodedSeg = decodeURIComponent(rawSeg);
    } catch {
      // 保留非法百分号编码段，不阻断其余合法段解码
    }
    for (const part of decodedSeg.split(/[/\\]/)) {
      if (!part || part === '.') continue;
      if (part === '..') {
        resolvedParts.pop();
        continue;
      }
      resolvedParts.push(part);
    }
  }

  if (matchedHost === 'api.github.com') {
    if (resolvedParts.length < 3 || resolvedParts[0].toLowerCase() !== 'repos') return false;
    const owner = resolvedParts[1];
    const repo = resolvedParts[2].replace(/\.git$/i, '');
    if (!owner || !repo) return false;
    return isBlockedUpstreamSlug(`${owner}/${repo}`);
  }

  if (resolvedParts.length < 2) return false;
  const owner = resolvedParts[0];
  const repo = resolvedParts[1].replace(/\.git$/i, '');
  if (!owner || !repo) return false;
  return isBlockedUpstreamSlug(`${owner}/${repo}`);
}

function validatePluginManifestBytes(pluginBytes, expectedVersion) {
  if (!(Buffer.isBuffer(pluginBytes) || pluginBytes instanceof Uint8Array)) {
    throw new Error('发行包内 plugin.json 字节无效');
  }
  const bytes = Buffer.isBuffer(pluginBytes) ? pluginBytes : Buffer.from(pluginBytes);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error('发行包内 plugin.json 禁止包含 UTF-8 BOM');
  }
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    throw new Error(`发行包内 plugin.json 不是合法 JSON：${err?.message || err}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('发行包内 plugin.json 必须是合法 JSON 对象');
  }
  if (manifest.name !== PACKAGE_ID || manifest.version !== expectedVersion) {
    throw new Error('发行包内 plugin.json 与外层元数据不一致');
  }
  const repoCandidate = extractRepoUrl(manifest.repository, '发行包内 plugin.json 的 repository');
  if (manifest.homepage !== undefined && typeof manifest.homepage !== 'string') {
    throw new Error('发行包内 plugin.json 的 homepage 字段无效');
  }
  const homepageCandidate = manifest.homepage || '';
  if (isBlockedUpstreamRepo(repoCandidate) || isBlockedUpstreamRepo(homepageCandidate)) {
    throw new Error(`发行包内 plugin.json 指向被拦截的上游原版天工仓库：${repoCandidate || homepageCandidate}`);
  }
  return manifest;
}

function ensurePlainDir(dirPath) {
  requirePlainPath(dirPath, { directory: true, optional: true });
  mkdirSync(dirPath, { recursive: true });
  requirePlainPath(dirPath, { directory: true });
}

function writePlainFile(filePath, bytes) {
  ensurePlainDir(dirname(filePath));
  requirePlainPath(filePath, { directory: false, optional: true });
  atomicWriteFileSync(filePath, bytes, {
    beforeReplace: () => {
      requirePlainPath(filePath, { directory: false, optional: true });
    },
  });
}

function deployWriteTier(relPath) {
  if (relPath === 'plugin.json') return 3;
  if (relPath === 'hooks.json' || relPath === 'sidecars/dragon-bridge/sidecar.json') return 2;
  return 1;
}

/**
 * 校验解压后的发行 Bundle（防路径穿越、防跨源伪造、防缺核心文件与哈希篡改）
 */
export function validateReleaseBundle(bundle, options = {}) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw new Error('发行包结构无效');
  }
  if (bundle.id !== PACKAGE_ID) {
    throw new Error(`发行包 id 不匹配：期望 ${PACKAGE_ID}，实际 ${bundle.id}`);
  }
  if (bundle.forkOrigin !== FORK_ORIGIN || bundle.forkSchemaVersion !== FORK_SCHEMA_VERSION) {
    throw new Error(`发行包来源或版本结构不匹配：期望 ${FORK_ORIGIN} v${FORK_SCHEMA_VERSION}`);
  }
  const bundleRepo = extractRepoUrl(bundle.repository, '发行包 repository');
  if (isBlockedUpstreamRepo(bundleRepo)) {
    throw new Error(`拒收上游原版天工来源发行包：${bundleRepo}`);
  }
  if (typeof bundle.version !== 'string' || !SEMVER_RE.test(bundle.version)) {
    throw new Error(`发行包版本号无效：${bundle.version}`);
  }
  const rawExpected = typeof options === 'string' ? options : options?.expectedVersion;
  const expected = rawExpected != null ? String(rawExpected).trim() : '';
  if (expected && bundle.version !== expected) {
    throw new Error(`发行包版本号不匹配：期望 ${expected}，实际 ${bundle.version}`);
  }
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) {
    throw new Error('发行包缺少 files 清单');
  }

  const decoded = new Map();
  for (const [rel, entry] of Object.entries(bundle.files)) {
    if (rel.includes('\\') || !isAllowedDeployPath(rel)) {
      throw new Error(`发行包包含未授权路径：${rel}`);
    }
    if (
      !entry ||
      typeof entry !== 'object' ||
      entry.encoding !== 'base64' ||
      typeof entry.content !== 'string' ||
      typeof entry.size !== 'number' ||
      !Number.isInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== 'string'
    ) {
      throw new Error(`发行包文件条目损坏：${rel}`);
    }
    const buf = Buffer.from(entry.content, 'base64');
    if (buf.length !== entry.size || sha256Hex(buf) !== entry.sha256) {
      throw new Error(`发行包文件哈希校验失败：${rel}`);
    }
    decoded.set(rel, buf);
  }

  for (const req of REQUIRED_CORE_FILES) {
    if (!decoded.has(req)) {
      throw new Error(`发行包缺少核心文件：${req}`);
    }
  }

  validatePluginManifestBytes(decoded.get('plugin.json'), bundle.version);

  return { bundle, decoded };
}

/**
 * 校验体积并解压 .bundle.gz 发行包，返回 `{ bundle, decodedFiles }`（`Map<string, Buffer>`）
 */
export function decodeReleaseBundle(gzBytes, expectedVersion = '') {
  if (!(Buffer.isBuffer(gzBytes) || gzBytes instanceof Uint8Array)) {
    throw new Error('发行包数据必须是 Buffer 或 Uint8Array');
  }
  if (gzBytes.byteLength === 0) {
    throw new Error('发行包数据为空');
  }
  if (gzBytes.byteLength > MAX_BUNDLE_RAW_BYTES) {
    throw new Error(`发行包压缩体积超出上限（>${MAX_BUNDLE_RAW_BYTES} 字节）`);
  }
  const jsonBuf = gunzipSync(gzBytes, { maxOutputLength: MAX_BUNDLE_JSON_BYTES });
  if (jsonBuf.length > MAX_BUNDLE_JSON_BYTES) {
    throw new Error('发行包解压体积超出上限');
  }
  let parsed;
  try {
    parsed = JSON.parse(jsonBuf.toString('utf8'));
  } catch (err) {
    throw new Error(`发行包 JSON 解析失败：${err?.message || err}`);
  }
  const { bundle, decoded } = validateReleaseBundle(parsed, { expectedVersion });
  return { bundle, decodedFiles: decoded };
}

export function decodeBundleGz(gzBuffer, expectedVersion = '') {
  const { bundle, decodedFiles } = decodeReleaseBundle(gzBuffer, expectedVersion);
  return { bundle, decoded: decodedFiles, decodedFiles };
}

/**
 * 将已校验发行包按三档顺序原子写入插件目录；任一步骤失败时按逆序完整回滚。
 * - 仅在 `rules` 目录与 `rules/AGENTS.md` 均非符号链接且 SHA-256 精确匹配历史静态规则时自动清理。
 * - 返回 `{ version, filesWritten, retiredLegacyRule }`
 */
export function applyBundleToPluginDir(pluginRoot, bundleOrDecoded, options = {}) {
  if (typeof pluginRoot !== 'string' || !pluginRoot.trim() || pluginRoot.includes('\0')) {
    throw new Error('插件安装目录路径无效');
  }
  if (!bundleOrDecoded || typeof bundleOrDecoded !== 'object' || Array.isArray(bundleOrDecoded)) {
    throw new Error('发行包参数无效');
  }

  const opts = options && typeof options === 'object' ? options : {};
  const { beforeWriteFile } = opts;

  let bundle;
  let decodedFiles;
  if (
    bundleOrDecoded.bundle &&
    typeof bundleOrDecoded.bundle === 'object' &&
    !Array.isArray(bundleOrDecoded.bundle) &&
    (bundleOrDecoded.decodedFiles instanceof Map || bundleOrDecoded.decoded instanceof Map)
  ) {
    bundle = bundleOrDecoded.bundle;
    decodedFiles = bundleOrDecoded.decodedFiles instanceof Map
      ? bundleOrDecoded.decodedFiles
      : bundleOrDecoded.decoded;
    if (bundle.id !== PACKAGE_ID) {
      throw new Error(`发行包 id 不匹配：期望 ${PACKAGE_ID}，实际 ${bundle.id}`);
    }
    if (bundle.forkOrigin !== FORK_ORIGIN) {
      throw new Error(`发行包来源不匹配：期望 ${FORK_ORIGIN}`);
    }
    if (bundle.forkSchemaVersion !== FORK_SCHEMA_VERSION) {
      throw new Error(`发行包结构版本不匹配：期望 v${FORK_SCHEMA_VERSION}`);
    }
    const bundleRepo = extractRepoUrl(bundle.repository, '发行包 repository');
    if (isBlockedUpstreamRepo(bundleRepo)) {
      throw new Error(`拒收上游原版天工来源发行包：${bundleRepo}`);
    }
    if (typeof bundle.version !== 'string' || !SEMVER_RE.test(bundle.version)) {
      throw new Error(`发行包版本号无效：${bundle.version}`);
    }
    if (decodedFiles.size === 0) {
      throw new Error('发行包文件清单为空');
    }
    for (const req of REQUIRED_CORE_FILES) {
      if (!decodedFiles.has(req)) {
        throw new Error(`发行包缺少核心文件：${req}`);
      }
    }
    validatePluginManifestBytes(decodedFiles.get('plugin.json'), bundle.version);
  } else {
    const validated = validateReleaseBundle(bundleOrDecoded);
    bundle = validated.bundle;
    decodedFiles = validated.decoded;
  }

  const absRoot = resolve(pluginRoot);
  const rootStat = requirePlainPath(absRoot, { directory: true, optional: true });

  const orderedEntries = [...decodedFiles.entries()].sort(([a], [b]) => {
    const tierDiff = deployWriteTier(a) - deployWriteTier(b);
    if (tierDiff !== 0) return tierDiff;
    return a < b ? -1 : (a > b ? 1 : 0);
  });

  const plan = [];
  for (const [rel, rawContent] of orderedEntries) {
    if (typeof rel !== 'string' || rel.includes('\\') || !isAllowedDeployPath(rel)) {
      throw new Error(`发行包包含未授权路径：${String(rel)}`);
    }
    if (!(Buffer.isBuffer(rawContent) || rawContent instanceof Uint8Array)) {
      throw new Error(`发行包文件内容无效：${rel}`);
    }
    const absTarget = resolve(absRoot, ...rel.split('/'));
    const relFromRoot = relative(absRoot, absTarget);
    if (!relFromRoot || relFromRoot === '.' || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
      throw new Error(`目标路径越界：${rel}`);
    }
    const targetStat = requirePlainPath(absTarget, { directory: false, optional: true });
    const existed = Boolean(targetStat);
    const previousBytes = existed ? readFileSync(absTarget) : null;
    const nextBytes = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent);
    plan.push({ rel, absPath: absTarget, existed, previousBytes, nextBytes });
  }

  let legacyRulePlan = null;
  if (rootStat) {
    const legacyRulePath = join(absRoot, ...LEGACY_STATIC_RULE_PATH.split('/'));
    let legacyStat;
    try {
      legacyStat = requirePlainPath(legacyRulePath, { directory: false, optional: true });
    } catch {
      legacyStat = undefined;
    }
    if (legacyStat) {
      const legacyBytes = readFileSync(legacyRulePath);
      if (sha256Hex(legacyBytes) === LEGACY_STATIC_RULE_SHA256) {
        legacyRulePlan = { path: legacyRulePath, previousBytes: legacyBytes };
      }
    }
  }

  const applied = [];
  let retiredLegacyRule = false;
  try {
    if (!rootStat) {
      ensurePlainDir(absRoot);
    } else {
      requirePlainPath(absRoot, { directory: true });
    }
    for (const step of plan) {
      if (typeof beforeWriteFile === 'function') {
        beforeWriteFile(step.rel, step.absPath);
      }
      const parentDir = dirname(step.absPath);
      if (parentDir !== absRoot) {
        ensurePlainDir(parentDir);
      } else {
        requirePlainPath(absRoot, { directory: true });
      }
      requirePlainPath(step.absPath, { directory: false, optional: true });
      atomicWriteFileSync(step.absPath, step.nextBytes, {
        beforeReplace: () => {
          requirePlainPath(step.absPath, { directory: false, optional: true });
        },
      });
      applied.push(step);
    }
    if (legacyRulePlan) {
      let currentStat;
      try {
        currentStat = requirePlainPath(legacyRulePlan.path, { directory: false, optional: true });
      } catch {
        currentStat = undefined;
      }
      if (currentStat && sha256Hex(readFileSync(legacyRulePlan.path)) === LEGACY_STATIC_RULE_SHA256) {
        unlinkSync(legacyRulePlan.path);
        retiredLegacyRule = true;
      }
    }
  } catch (err) {
    let rolledBack = true;
    if (retiredLegacyRule && legacyRulePlan) {
      try {
        writePlainFile(legacyRulePlan.path, legacyRulePlan.previousBytes);
      } catch {
        rolledBack = false;
      }
    }
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      const step = applied[i];
      try {
        if (step.existed && step.previousBytes !== null) {
          writePlainFile(step.absPath, step.previousBytes);
        } else {
          const st = requirePlainPath(step.absPath, { directory: false, optional: true });
          if (st) {
            unlinkSync(step.absPath);
          }
        }
      } catch {
        rolledBack = false;
      }
    }
    let outErr = err;
    if (outErr && (typeof outErr === 'object' || typeof outErr === 'function')) {
      try {
        outErr.rolledBack = rolledBack;
      } catch {
        outErr = new Error(`应用发行包失败：${err?.message || String(err)}`, { cause: err });
        outErr.rolledBack = rolledBack;
      }
    } else {
      outErr = new Error(`应用发行包失败：${String(err)}`);
      outErr.rolledBack = rolledBack;
    }
    throw outErr;
  }

  return {
    version: bundle.version,
    filesWritten: applied.length,
    retiredLegacyRule,
  };
}

/**
 * 零依赖生成标准 Store-only（无压缩、确定性跨平台兼容）ZIP 归档
 */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function createStoreZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name.replace(/\\/g, '/'), 'utf8');
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const crc = crc32(body);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x0021, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(body.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(body.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * 生成发行产物（.bundle.gz、.sha256 与标准 .zip）写入 outDir
 */
export function writeReleaseArtifacts(repoRoot, outDir = join(resolve(repoRoot), 'release')) {
  const bundle = buildReleaseBundle(repoRoot);
  const { decoded } = validateReleaseBundle(bundle);
  mkdirSync(outDir, { recursive: true });

  const gzBuf = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 9 });
  const bundleFile = releaseBundleFilename(bundle.version);
  const shaFile = releaseChecksumFilename(bundle.version);
  const zipFile = releaseZipFilename(bundle.version);

  const bundlePath = join(outDir, bundleFile);
  const shaPath = join(outDir, shaFile);
  const zipPath = join(outDir, zipFile);

  const bundleSha = sha256Hex(gzBuf);
  writeFileSync(bundlePath, gzBuf);
  writeFileSync(shaPath, `${bundleSha}  ${bundleFile}\n`, 'utf8');

  const zipPrefix = `${PACKAGE_ID}-v${bundle.version}/`;
  const zipEntries = DEPLOY_FILES.map((rel) => ({
    name: `${zipPrefix}${rel}`,
    data: decoded.get(rel),
  }));
  // 附带安装脚本便于离线 ZIP 解压后直接部署
  for (const scriptRel of ['scripts/install.ps1', 'scripts/install.sh', 'scripts/uninstall.ps1', 'scripts/uninstall.sh']) {
    const abs = join(resolve(repoRoot), scriptRel);
    if (existsSync(abs)) {
      zipEntries.push({
        name: `${zipPrefix}${scriptRel}`,
        data: readFileSync(abs),
      });
    }
  }
  const zipBuf = createStoreZip(zipEntries);
  writeFileSync(zipPath, zipBuf);

  return {
    version: bundle.version,
    bundlePath,
    shaPath,
    zipPath,
    bundleSha,
    zipSha: sha256Hex(zipBuf),
  };
}
