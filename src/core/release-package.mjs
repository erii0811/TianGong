/**
 * 龙骑士（Dragon Rider）独立发行包清单、防穿越校验与打包构建工具
 * 零第三方运行时依赖（仅 Node.js 内置模块）
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  FORK_ORIGIN,
  FORK_SCHEMA_VERSION,
  PACKAGE_ID,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_REPOSITORY,
  PLUGIN_REPOSITORY_URL,
  UPSTREAM_REPOSITORY,
  isBlockedUpstreamRepo
} from './plugin-meta.mjs';

export { PACKAGE_ID, FORK_ORIGIN, FORK_SCHEMA_VERSION, PLUGIN_REPOSITORY, PLUGIN_REPOSITORY_URL, UPSTREAM_REPOSITORY, isBlockedUpstreamRepo };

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
const MAX_BUNDLE_JSON_BYTES = 16 * 1024 * 1024;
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
  if (isBlockedUpstreamRepo(pluginJson.repository)) {
    throw new Error(`禁止将原版天工仓库配置为独立插件仓库：${pluginJson.repository}`);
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

/**
 * 校验解压后的发行 Bundle（防路径穿越、防跨源伪造、防缺核心文件与哈希篡改）
 */
export function validateReleaseBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw new Error('发行包结构无效');
  }
  if (bundle.id !== PACKAGE_ID) {
    throw new Error(`发行包 id 不匹配：期望 ${PACKAGE_ID}，实际 ${bundle.id}`);
  }
  if (bundle.forkOrigin !== FORK_ORIGIN || bundle.forkSchemaVersion !== FORK_SCHEMA_VERSION) {
    throw new Error(`发行包来源或版本结构不匹配：期望 ${FORK_ORIGIN} v${FORK_SCHEMA_VERSION}`);
  }
  if (isBlockedUpstreamRepo(bundle.repository)) {
    throw new Error(`拒收上游原版天工来源发行包：${bundle.repository}`);
  }
  if (!SEMVER_RE.test(String(bundle.version || ''))) {
    throw new Error(`发行包版本号无效：${bundle.version}`);
  }
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) {
    throw new Error('发行包缺少 files 清单');
  }

  const decoded = new Map();
  for (const [rel, entry] of Object.entries(bundle.files)) {
    if (!isAllowedDeployPath(rel)) {
      throw new Error(`发行包包含未授权路径：${rel}`);
    }
    if (!entry || entry.encoding !== 'base64' || typeof entry.content !== 'string') {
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

  const manifest = JSON.parse(decoded.get('plugin.json').toString('utf8'));
  if (manifest.name !== PACKAGE_ID || manifest.version !== bundle.version) {
    throw new Error('发行包内 plugin.json 与外层元数据不一致');
  }

  return { bundle, decoded };
}

export function decodeBundleGz(gzBuffer) {
  const jsonBuf = gunzipSync(gzBuffer, { maxOutputLength: MAX_BUNDLE_JSON_BYTES });
  if (jsonBuf.length > MAX_BUNDLE_JSON_BYTES) {
    throw new Error('发行包解压体积超出上限');
  }
  return validateReleaseBundle(JSON.parse(jsonBuf.toString('utf8')));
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
