/**
 * 龙骑士（Dragon Rider）发行产物与零冲突边界校验脚本
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_VERSION } from '../src/core/plugin-meta.mjs';
import {
  DEPLOY_FILES,
  FORK_ORIGIN,
  PACKAGE_ID,
  decodeBundleGz,
  releaseBundleFilename,
  releaseChecksumFilename,
  releaseZipFilename,
  sha256Hex
} from '../src/core/release-package.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function verifyDistribution(repoRoot = REPO_ROOT, { requireReleaseArtifacts = true } = {}) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const plugin = JSON.parse(readFileSync(join(repoRoot, 'plugin.json'), 'utf8'));
  const hooks = JSON.parse(readFileSync(join(repoRoot, 'hooks.json'), 'utf8'));

  if (pkg.name !== PACKAGE_ID) throw new Error(`package.json name 应为 ${PACKAGE_ID}`);
  if (plugin.name !== PACKAGE_ID) throw new Error(`plugin.json name 应为 ${PACKAGE_ID}`);
  if (plugin.displayName !== '龙骑士') throw new Error(`plugin.json displayName 应为 龙骑士`);
  if (pkg.version !== plugin.version) throw new Error('package.json 与 plugin.json 版本不一致');
  if (pkg.version !== PLUGIN_VERSION) throw new Error('插件回退版本与发布版本不一致');
  if (!hooks[PACKAGE_ID] || hooks.tiangong) {
    throw new Error('hooks.json 必须仅声明 dragon-rider 且不得包含 tiangong');
  }
  if (existsSync(join(repoRoot, 'mcp_config.json'))) {
    throw new Error('独立轻装龙骑士插件不得包含 mcp_config.json（避免与天工 MCP 冲突）');
  }

  const skillDirs = readdirSync(join(repoRoot, 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  if (skillDirs.length !== 1 || skillDirs[0] !== 'ride-dragon') {
    throw new Error(`skills/ 必须仅包含 ride-dragon，当前为：${skillDirs.join(', ')}`);
  }

  for (const rel of DEPLOY_FILES) {
    if (!existsSync(join(repoRoot, rel))) {
      throw new Error(`缺少必需部署文件：${rel}`);
    }
  }

  // 验证 packages/cat-ride-dragon/ 零反向依赖
  const coreDir = join(repoRoot, 'packages', 'cat-ride-dragon', 'src');
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.mjs')) {
        const src = readFileSync(full, 'utf8');
        if (/from\s+['"](?:\.\.\/){2,}src\//.test(src)) {
          throw new Error(`packages/cat-ride-dragon 存在违规反向依赖：${full}`);
        }
      }
    }
  };
  walk(coreDir);

  if (requireReleaseArtifacts) {
    const releaseDir = join(repoRoot, 'release');
    const bundlePath = join(releaseDir, releaseBundleFilename(pkg.version));
    const shaPath = join(releaseDir, releaseChecksumFilename(pkg.version));
    const zipPath = join(releaseDir, releaseZipFilename(pkg.version));
    if (!existsSync(bundlePath) || !existsSync(shaPath) || !existsSync(zipPath)) {
      throw new Error('release/ 目录缺少发行包产物，请先执行 npm run build:release');
    }
    const gz = readFileSync(bundlePath);
    const expectedSha = readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0];
    if (sha256Hex(gz) !== expectedSha) {
      throw new Error('bundle.gz SHA-256 校验失败');
    }
    const { bundle, decoded } = decodeBundleGz(gz);
    if (bundle.forkOrigin !== FORK_ORIGIN || bundle.id !== PACKAGE_ID) {
      throw new Error('bundle 身份元数据校验失败');
    }
    for (const rel of DEPLOY_FILES) {
      if (!decoded.has(rel)) throw new Error(`bundle 缺少文件：${rel}`);
    }
    const zipRaw = readFileSync(zipPath);
    if (zipRaw.length < 22 || zipRaw.readUInt32LE(0) !== 0x04034b50) {
      throw new Error('ZIP 文件头无效');
    }
    const zipText = zipRaw.toString('latin1');
    const zipPrefix = `${PACKAGE_ID}-v${pkg.version}/`;
    for (const rel of DEPLOY_FILES) {
      if (!zipText.includes(`${zipPrefix}${rel}`)) {
        throw new Error(`ZIP 缺少文件条目：${zipPrefix}${rel}`);
      }
    }
  }

  return { ok: true, version: pkg.version, packageId: PACKAGE_ID, fileCount: DEPLOY_FILES.length };
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (isMain) {
  try {
    const res = verifyDistribution(REPO_ROOT, { requireReleaseArtifacts: !process.argv.includes('--no-release') });
    console.log(`[龙骑士] 发行校验通过：${res.packageId} v${res.version}（${res.fileCount} 项分发文件，零冲突）`);
  } catch (err) {
    console.error(`[龙骑士] 发行校验失败：${err?.message || err}`);
    process.exit(1);
  }
}
