// DSH list() 只列无主作业，list(sessionId) 还包含该会话的作业。不可依据命令行推断归属。
const valid = id => typeof id === 'string' && id.length <= 512 && !!id.trim();
const unknown = () => ({ unknown: true, live: [] });

export function jobInventory(service, owners, hostWide = false, now = () => performance.now()) {
  try {
    // Automatic updates can wait for another idle tick. Explicit handoff and shutdown can
    // encounter contention on the workspace ledger, so budget a longer bounded observation.
    const deadline = now() + (hostWide ? 200 : 2000);
    if (typeof service?.list !== 'function' || owners.length > 1024 || !owners.every(valid)) return unknown();
    const scope = new Set(owners);
    const seen = new Map(), live = [];
    let budget = 65536;
    for (const owner of hostWide ? [undefined, ...scope] : scope) {
      if (now() > deadline) return unknown();
      const rows = owner === undefined ? service.list() : service.list(owner);
      if (!Array.isArray(rows) || (budget -= rows.length) < 0) {
        // 公开协议为同步快照。异步替代不能参与本次决定。
        if (rows instanceof Promise) void rows.catch(() => {});
        return unknown();
      }
      for (const row of rows) {
        const { id, owner: caller, status } = row;
        if (!valid(id) || (caller !== undefined && !valid(caller))) return unknown();
        if (!hostWide && !scope.has(caller)) continue;
        const previous = seen.get(id);
        if (previous) {
          if (previous.owner !== caller || previous.status !== status) return unknown();
          continue;
        }
        seen.set(id, { owner: caller, status });
        if (status === 'running' || status === 'stopping') live.push({ id, status });
        else if (!['completed', 'killed', 'failed'].includes(status)) return unknown();
      }
    }
    // A synchronous provider cannot be preempted, but an over-budget snapshot cannot authorize a switch.
    return now() > deadline ? unknown() : { unknown: false, live };
  } catch { return unknown(); }
}
