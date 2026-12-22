/**
 * 龙骑士（Dragon Rider）Sidecar 内嵌客户端脚本解析器
 * - 构建期由 esbuild define 宏直接内联；开发态回退读取 dist/sidebar-panel.js
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_VERSION } from '../core/plugin-meta.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, '../..');

function readTextSafe(filePath) {
  try {
    if (!existsSync(filePath)) return '';
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

export function getEmbeddedClientVersion() {
  if (typeof __DRAGON_RIDER_CLIENT_VERSION__ !== 'undefined' && __DRAGON_RIDER_CLIENT_VERSION__) {
    return String(__DRAGON_RIDER_CLIENT_VERSION__);
  }
  return PLUGIN_VERSION;
}

export function getSidebarPanelClientSource(pluginRoot = '') {
  if (typeof __DRAGON_RIDER_SIDEBAR_PANEL_SOURCE__ !== 'undefined' && __DRAGON_RIDER_SIDEBAR_PANEL_SOURCE__) {
    return String(__DRAGON_RIDER_SIDEBAR_PANEL_SOURCE__);
  }
  const candidates = [
    pluginRoot ? resolve(pluginRoot, 'dist', 'sidebar-panel.js') : '',
    resolve(REPO_ROOT, 'dist', 'sidebar-panel.js'),
  ].filter(Boolean);
  for (const file of candidates) {
    const src = readTextSafe(file);
    if (src) return src;
  }
  return '';
}
