/**
 * DSH 的原生检查点按会话读取。只保留会话头和清洗后的摘要，不缓存完整投影。
 * domain/changed 在持久化成功后发出，只用作失效信号，读数仍经过宿主身份校验。
 */
import { isValidUsageSessionId } from './types.mjs';

function sameHeader(a, b) {
  return a && b && a.createdAt === b.createdAt && a.cwd === b.cwd
    && a.version === (b.formatVersion ?? b.version) && (a.isSeeded ?? false) === (b.isSeeded ?? false);
}

export function createNativeUsageCache({ ctx, decode, validHeader, runWithConcurrency }) {
  const controller = new AbortController();
  const { signal } = controller;
  const summaries = new Map();
  const detailReads = new Set();
  let headers = new Map();
  let initialized = false;
  let unwatch;
  let generation = 0;
  let observedGeneration = -1;
  let lastCheck = 0;

  // 被动校准用于通知遗漏与服务热替换，不创建定时任务。
  const stale = () => generation !== observedGeneration
    || performance.now() - lastCheck >= 60_000;
  let pending = new Map();
  let relist = false;
  let unsubscribe;

  function changed(event) {
    if (signal.aborted || event?.domain !== 'session_projcache' || event.table !== 'sessions') return;
    const id = event.key;
    if (!isValidUsageSessionId(id)) return;
    for (const request of detailReads) {
      if (request.id === id) request.invalidated = true;
    }
    if (event.operation === 'deleted') {
      relist = true;
      pending.set(id, 'deleted');
    } else if (event.operation === 'put') {
      const identity = event.value?.identity;
      if (!headers.has(id) || pending.get(id) === 'deleted' || (identity && !sameHeader(headers.get(id), identity))) {
        relist = true;
      }
      pending.set(id, 'put');
    }
  }

  // 先订阅再列举，列表或行读取期间到达的通知交给下一批处理。
  if (typeof ctx?.on === 'function') {
    try {
      const handle = ctx.on('domain/changed', changed);
      if (typeof handle === 'function') unsubscribe = handle;
      else if (typeof handle?.dispose === 'function') unsubscribe = () => handle.dispose();
      else if (typeof ctx.off === 'function') unsubscribe = () => ctx.off('domain/changed', changed);
    } catch {
      // 无变更通知能力时，每次查询重新校验。
    }
  }

  // Cordis 每次取服务可能返回不同代理，按宿主服务变更事件识别换代。
  function serviceChanged(name) {
    if (name === 'sessionProjectionCache' || name === 'sessionQuery') {
      generation++;
      initialized = false;
      pending.clear();
      summaries.clear();
      headers.clear();
      for (const request of detailReads) request.invalidated = true;
    }
  }
  if (typeof ctx?.on === 'function') {
    try {
      const handle = ctx.on('internal/service', serviceChanged);
      if (typeof handle === 'function') unwatch = handle;
      else if (typeof handle?.dispose === 'function') unwatch = () => handle.dispose();
      else if (typeof ctx.off === 'function') unwatch = () => ctx.off('internal/service', serviceChanged);
    } catch {
      // 未提供服务事件的环境保留按需校准。
    }
  }

  async function list(query) {
    const records = await query.listSessions(signal);
    if (!Array.isArray(records)) throw new TypeError('Invalid DSH session list');
    const result = new Map();
    for (const record of records) {
      const header = record?.header;
      if (record?.formatStatus !== 'migration-required' && validHeader(header)) {
        result.set(header.id, header);
      }
    }
    return result;
  }

  async function read(cache, header) {
    if (signal.aborted) return null;
    const rows = await cache.checkpointRowsForHeader(header);
    return rows && !signal.aborted ? decode(header, rows) : null;
  }

  function currentServices() {
    const get = name => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
    return { query: get('sessionQuery'), cache: get('sessionProjectionCache') };
  }

  async function sync(services, forceRefresh) {
    for (let pass = 0; pass < 3 && !signal.aborted; pass++) {
      const version = generation;
      const result = await syncGeneration(pass ? currentServices() : services, forceRefresh || pass > 0);
      if (version === generation) return result;
      summaries.clear();
      initialized = false;
    }
    return { summaries: new Map(), cacheHits: 0, cacheMisses: 0, cacheErrors: 1 };
  }

  async function syncGeneration({ query, cache }, forceRefresh) {
    const version = generation;
    let full = forceRefresh || !initialized || !unsubscribe || stale();
    let cacheMisses = 0;
    let cacheErrors = 0;
    const retry = new Set();
    // 流式写入不能令 RPC 永远无法结束。最后一批执行中的新通知保留到下次查询。
    for (let pass = 0; pass < 3 && !signal.aborted && (full || pending.size || relist); pass++) {
      const changes = pending;
      pending = new Map();
      const ids = new Set();
      if (full || relist) {
        relist = false;
        let fresh;
        try {
          fresh = await list(query);
        } catch {
          // 列表不可用时拒绝拿旧目录伪装为新快照。下次查询会重新全量校验。
          initialized = false;
          summaries.clear();
          if (!signal.aborted) cacheErrors++;
          break;
        }
        if (signal.aborted || version !== generation) break;
        for (const id of summaries.keys()) {
          if (!fresh.has(id)) summaries.delete(id);
        }
        for (const [id, header] of fresh) {
          if (full || !sameHeader(headers.get(id), header)) ids.add(id);
        }
        headers = fresh;
        initialized = true;
        if (full) {
          observedGeneration = version;
          lastCheck = performance.now();
        }
      }
      for (const id of changes.keys()) if (headers.has(id)) ids.add(id);
      await runWithConcurrency([...ids], 32, async (id) => {
        if (signal.aborted || generation !== version || pending.has(id)) return;
        cacheMisses++;
        try {
          const extracted = await read(cache, headers.get(id));
          if (signal.aborted || generation !== version || pending.has(id)) return;
          if (extracted) {
            summaries.set(id, extracted.summary);
            retry.delete(id);
          } else {
            // 无持久检查点是正常状态。仅在刚丢失已有记录时补查一次。
            if (summaries.delete(id)) retry.add(id);
          }
        } catch {
          summaries.delete(id);
          retry.add(id);
          cacheErrors++;
        }
      });
      if (generation !== version) break;
      full = false;
    }
    if (!signal.aborted && generation === version) {
      for (const id of retry) if (!pending.has(id) && headers.has(id)) pending.set(id, 'put');
    }
    return { summaries, cacheHits: Math.max(0, summaries.size - cacheMisses), cacheMisses, cacheErrors };
  }

  async function detail({ query, cache }, id) {
    // 详情只读目标行。即使同时进行的汇总已消费了删除/重建通知，也不能返回旧值。
    const request = { id, invalidated: false };
    detailReads.add(request);
    try {
      for (let pass = 0; pass < 3 && !signal.aborted; pass++) {
        if (pass > 0) ({ query, cache } = currentServices());
        request.invalidated = false;
        const header = initialized && unsubscribe && !relist && !stale() && headers.has(id)
          ? headers.get(id) : (await list(query)).get(id);
        if (request.invalidated) continue;
        if (!header || signal.aborted) return null;
        const result = await read(cache, header);
        if (!request.invalidated) {
          // 详情是更新的宿主观察。重新检查单行即可修正可能遗漏的通知。
          if (initialized && (result || summaries.has(id))) pending.set(id, 'put');
          return result;
        }
      }
      return null;
    } finally {
      detailReads.delete(request);
    }
  }

  function dispose() {
    if (signal.aborted) return;
    controller.abort();
    headers.clear();
    summaries.clear();
    pending.clear();
    detailReads.clear();
    try { unwatch?.(); } finally { unsubscribe?.(); }
  }

  return { sync, detail, dispose };
}
