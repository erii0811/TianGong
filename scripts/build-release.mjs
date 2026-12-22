/**
 * 龙骑士（Dragon Rider）离线发行包构建脚本
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeReleaseArtifacts } from '../src/core/release-package.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

try {
  const res = writeReleaseArtifacts(REPO_ROOT);
  console.log(`[龙骑士] 发行包生成完成 v${res.version}`);
  console.log(`- Bundle: ${res.bundlePath} (sha256: ${res.bundleSha})`);
  console.log(`- Checksum: ${res.shaPath}`);
  console.log(`- ZIP: ${res.zipPath} (sha256: ${res.zipSha})`);
} catch (err) {
  console.error(`[龙骑士] 发行包构建失败：${err?.message || err}`);
  process.exit(1);
}
