/**
 * 龙骑士（Dragon Rider）测试入口脚本（基于 node:test，全量自动隔离 PLUGIN_DATA）
 */

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = join(REPO_ROOT, 'test');
const ISOLATE_HELPER = join(TEST_DIR, 'helpers', 'isolate-tiangong-home.mjs');

const args = process.argv.slice(2);
const isQuick = args.includes('--quick');
const isRelated = args.includes('--related');
const isList = args.includes('--list');
const explicitFiles = args.filter((a) => !a.startsWith('-'));

let testFiles = explicitFiles.length > 0
  ? explicitFiles.map((f) => resolve(REPO_ROOT, f))
  : readdirSync(TEST_DIR)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join(TEST_DIR, name));

if ((isQuick || isRelated) && explicitFiles.length === 0) {
  const quickNames = new Set([
    'gateway-models.test.mjs',
    'gateway-receipts.test.mjs',
    'swarm-activation.test.mjs',
    'swarm-routing.test.mjs',
    'swarm-ui.test.mjs',
    'swarm-hooks.test.mjs',
    'dragon-rider-standalone.test.mjs',
    'cat-ride-dragon-core.test.mjs',
    'cat-ride-dragon-m3.test.mjs',
    'cat-ride-dragon-panel.test.mjs',
    'updater.test.mjs',
    'updater-ui.test.mjs',
    'updater-integration.test.mjs',
  ]);
  const filtered = testFiles.filter((f) => quickNames.has(f.split(/[\\/]/).pop()));
  if (filtered.length > 0) testFiles = filtered;
}

if (testFiles.length === 0) {
  console.error('[龙骑士] 未找到任何测试文件。');
  process.exit(1);
}

if (isList) {
  for (const f of testFiles) console.log(f);
  process.exit(0);
}

const nodeArgs = [
  '--import',
  pathToFileURL(ISOLATE_HELPER).href,
  '--test',
  ...testFiles,
];

const res = spawnSync(process.execPath, nodeArgs, {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_NO_WARNINGS: '1',
  },
});

process.exit(res.status ?? 1);
