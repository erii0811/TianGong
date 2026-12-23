import { createDefaultSettings } from '../shared/constants.mjs';
import { resolveMemoryMetaKey } from './paths.mjs';

// 热路径仅读取快照。兼容只提供 getSettings 的宿主替身，读取失败时禁止自动交付。
export function getMemorySettings(store) {
  try {
    const settings = store?.getSettingsSnapshot?.() ?? store?.getSettings?.();
    return settings?.memory ?? createDefaultSettings().memory;
  } catch {
    return { enabled: false };
  }
}

// 仅在本次同步扫描内复用工作区哈希。下次扫描重新检查 worktree / 链接与已提交元数据。
export function createMetaReader(store, workspaceRoot) {
  const byKey = typeof store?.getMemoryMeta === 'function';
  const fallback = byKey ? null : store?.listMemoryMeta?.();
  let projectPrefix;
  return (record) => {
    if (record.readOnly) return null;
    let key = record.key;
    if (key.startsWith('project:')) {
      projectPrefix ??= resolveMemoryMetaKey('project:', workspaceRoot);
      if (!projectPrefix) return null;
      key = projectPrefix + key.slice('project:'.length);
    }
    return byKey ? store.getMemoryMeta(key) : fallback?.get(key);
  };
}
