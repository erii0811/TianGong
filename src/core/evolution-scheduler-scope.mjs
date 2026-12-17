import { readPrivatePolicyByHash } from './project-policy.mjs';

export function allowsAutomaticEvolution(hash, dataDir) {
  if (hash === '') return true; // 项目外
  try {
    const overrides = readPrivatePolicyByHash(hash, { dataDir })?.overrides;
    return ['evolution.enabled', 'evolution.autoEvolveEnabled'].every(key =>
      overrides?.[key] === undefined || overrides[key] === true);
  } catch {
    return false;
  }
}

// 一次扫描对每个项目只读一次。临门重新读取，连只提供覆盖标题或统计的项目也不能漏。
export function automaticScope(dataDir) {
  const decisions = new Map();
  return {
    allows(hash) {
      if (!decisions.has(hash)) decisions.set(hash, allowsAutomaticEvolution(hash, dataDir));
      return decisions.get(hash);
    },
    check() {
      for (const [hash, included] of decisions) {
        if (included && !allowsAutomaticEvolution(hash, dataDir)) return false;
      }
      return true;
    }
  };
}
