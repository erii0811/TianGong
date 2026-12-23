/**
 * 传入仅含事件的匿名会话数组，默认与相邻阶段二源码交替回放。只调用守卫钩子。
 * 不注册命令执行器，不访问工程目录，不输出工具参数、结果与会话标识。
 */
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadCode, loadHooks } from './bench-runtime.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

export async function replayGuardBatch(sessions, reference = resolve(root, '../stage2'), rounds = 31) {
  const candidates = await Promise.all([reference, root].map(loadCode));
  const mounts = candidates.map(loadHooks);
  const cases = sessions.map((events, index) => {
    // 不使用原会话工作区。非本地标识也会禁止任何仓库探测。
    const session = { id: 'fixture-' + index, header: { host: 'replay' } };
    const agent = { id: session.id, session };
    const active = new Map();
    const batch = [];
    for (const { type, data, seq, time } of events) {
      if (['turn/start', 'turn/end', 'user/message'].includes(type)) batch.push({ session, event: { type, data, seq, time } });
      if (type === 'tool/call') {
        const { name, callId } = data;
        let args = data.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { /* 保留不可解析输入 */ }
        }
        const exec = { agent, name, callId, arguments: args };
        active.set(callId, exec);
        batch.push({ exec });
      }
      if (type === 'tool/result') {
        const id = data.message?.source?.callId ?? data.callId;
        if (!active.has(id)) continue;
        batch.push({ exec: active.get(id), result: data.message });
        active.delete(id);
      }
    }
    return batch;
  });
  const allow = () => ({ kind: 'allow' });
  const accept = () => ({ kind: 'accept', additionalContexts: [] });
  const times = [[], []];
  const median = a => a.toSorted((x, y) => x - y)[a.length >> 1];
  async function measure(i, record) {
    const h = await mounts[i]();
    const results = [];
    try {
      const start = performance.now();
      for (const batch of cases) for (const { session, event, exec, result } of batch) {
        if (event) h.event(session, event);
        else if (result) results.push(await h.post(exec, result, accept));
        else results.push(await h.pre(exec, allow));
      }
      if (record) times[i].push(performance.now() - start);
      for (const item of results) if (item.additionalContexts?.length) {
        item.additionalContexts = item.additionalContexts.map(x => ({ ...x, id: null }));
      }
      return results;
    } finally { await h.dispose(); }
  }
  let differences;
  for (let n = -5; n < rounds; n++) {
    const first = n & 1;
    const a = await measure(first, n >= 0);
    const b = await measure(1 - first, n >= 0);
    if (a.length !== b.length) throw Error('回放调用数不一致');
    differences = a.filter((v,i) => !isDeepStrictEqual(v, b[i])).length;
    if (candidates[0].modern === candidates[1].modern && differences) throw Error('同策略回放结果有变化');
  }
  const [before, after] = times.map(median);
  return { sessions: cases.length, tools: cases.flat().filter(x => x.result).length,
    rounds, before, after, differences, reductionPercent: 100 * (1 - after / before) };
}
