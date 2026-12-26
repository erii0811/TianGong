import { workspaceOf } from './observers.mjs';
import { localGraph } from './inspection.mjs';
import { digest, reject } from './ledger.mjs';
import { UPSTREAM_MODULES_COUNT } from '../shared/constants.mjs';

const get = (ctx, key) => typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
const formats = { image: ['generate_image', 'image_generate', 'text_to_image'],
  model3d: ['generate_3d', 'text_to_3d', 'image_to_3d'], graph: ['codegraph_query', 'code_search_graph'] };

// 只看当前本地会话的有效工具集。没有会话时不拿全局注册表猜测实际可用能力。
export function resources(ctx, root, tasks, graph = false, lead) {
  const start = performance.now();
  const tools = get(ctx, 'tools');
  let scopes = 0;
  let availableScopes = 0;
  const seen = new Set();
  for (const agent of get(ctx, 'agents')?.list?.() ?? []) {
    try {
      if (agent.id !== agent.session?.id || agent.session.header?.origin === 'subagent'
        || workspaceOf(ctx, agent.session) !== root || !tools?.getAll) continue;
      availableScopes++;
      if (lead !== undefined && digest(agent.id).slice(0, 16) !== lead) continue;
      const current = tools.getAll(agent);
      for (const entry of current) seen.add(entry.name);
      scopes++;
    } catch { /* 不将未加载的会话计入 */ }
  }
  if (lead !== undefined && scopes !== 1) reject('conflict');
  const capabilities = Object.fromEntries(Object.entries(formats).map(([id, names]) =>
    [id, names.filter(name => seen.has(name))]));
  const local = graph ? localGraph(root, tasks) : undefined;
  const { rss, heapUsed } = process.memoryUsage();
  const providers = get(ctx, 'llm')?.listProviders?.();
  return { scopes, availableScopes, capabilities, providers: Array.isArray(providers) ? providers.length : null, local,
    memory: { rss, heapUsed }, inspectedMs: +(performance.now() - start).toFixed(2),
    upstream: { version: '1.10.1', commit: '96a54ed1c03324a4bd69ae11f52d03c14b7328ea',
      pinned: UPSTREAM_MODULES_COUNT, changed: ['error-fingerprint','tiangong-home','workspace-key'] } };
}
