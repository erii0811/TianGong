import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';

// 由 esbuild inject 提供给 cdp-bridge。每份资源只在模块初始化时解压一次。
// 除摘要外校验各客户端自己的 DOM 标识，防止构建时把合法资源接到错误入口。
function unpackClient(asset, marker) {
  if (!asset) return '';
  try {
    const bytes = brotliDecompressSync(Buffer.from(asset.data, 'base64'), { maxOutputLength: asset.size });
    if (bytes.length !== asset.size || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) return '';
    const source = bytes.toString('utf8');
    return source.includes(marker) ? source : '';
  } catch {
    // 损坏的脚本不注入，交由桥接层走原有回退路径，避免影响 Sidecar 其他功能。
    return '';
  }
}

export function unpackEmbeddedClients(json) {
  let assets;
  try {
    assets = JSON.parse(json);
  } catch {
    // 清单损坏不影响模块加载。
  }
  return {
    overview: unpackClient(assets?.overview, 'dev-servers-modal'),
    sidebar: unpackClient(assets?.sidebar, 'tiangong-sidebar-trigger'),
    tabs: unpackClient(assets?.tabs, 'session-tabs-bar')
  };
}

const clients = typeof __TIANGONG_CLIENTS_BR_JSON__ === 'string'
  ? unpackEmbeddedClients(__TIANGONG_CLIENTS_BR_JSON__)
  : {};
export const __TIANGONG_OVERVIEW_CLIENT_SOURCE__ = clients.overview;
export const __TIANGONG_SIDEBAR_PANEL_SOURCE__ = clients.sidebar;
export const __TIANGONG_SESSION_TABS_SOURCE__ = clients.tabs;
