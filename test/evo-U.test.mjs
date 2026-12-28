import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createTranslator } from '../src/dsh/client/i18n.js';
import { upsertServerConfig } from '../src/dsh/dev-servers/config.mjs';
import { createLogBuffer } from '../src/dsh/dev-servers/log-buffer.mjs';
import { createDevServerSupervisor } from '../src/dsh/dev-servers/supervisor.mjs';
import { createUsageAggregator } from '../src/dsh/usage/aggregator.mjs';
import { createBalanceService, evaluateBalanceThreshold } from '../src/dsh/usage/balance.mjs';
import { estimateByModelCost } from '../src/dsh/usage/pricing.mjs';
import { createTiangongUsageProjectionDefinition } from '../src/dsh/usage/projection.mjs';
import { searchSessions } from '../src/dsh/usage/search.mjs';

// 只执行首次挂载的副作用，等模拟 RPC 完成后再次渲染源码。无需读取 lib 或宿主 DOM。
const react = `
  export const Fragment = Symbol('fragment');
  export const createElement = (type, props, ...children) => ({ type, props, children: children.flat() });
  export const useSyncExternalStore = (_, snapshot) => snapshot();
  let state, index, effects;
  export function draw(component, props, mount) {
    if (mount) state = [];
    index = 0;
    effects = [];
    const tree = component(props);
    return { tree, cleanups: mount ? effects.map(run => run()).filter(Boolean) : [] };
  }
  export function useState(initial) {
    const id = index++;
    if (!(id in state)) state[id] = initial;
    return [state[id], value => { state[id] = typeof value === 'function' ? value(state[id]) : value; }];
  }
  export const useRef = current => useState({ current })[0];
  export const useEffect = run => effects.push(run);
`;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== 'react') return next(name, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(react) };
  },
});
const [{ draw }, { UsageTab }, { TurnTailBar }, { DevServersTab }] = await Promise.all([
  import('react'),
  import('../src/dsh/client/panels/UsageTab.js'),
  import('../src/dsh/client/slots/TurnTailBar.js'),
  import('../src/dsh/client/panels/DevServersTab.js'),
]).finally(() => hooks.deregister());

const translate = createTranslator({ locale: { getLocale: () => ({ active: 'zh-CN' }) } });
async function render(component, responses, extra = {}) {
  const connection = { rpc: { call: async (_, endpoint, { method }) => ({ ok: true, value: responses[method] }) } };
  const props = { t: translate, connection, ...extra };
  const { cleanups } = draw(component, props, true);
  try {
    await setImmediate();
    const nodes = [];
    function visit(node) {
      if (!node?.children) return;
      nodes.push(node);
      node.children.forEach(visit);
    }
    visit(draw(component, props, false).tree);
    return nodes;
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
  }
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'tiangong-evo-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

async function week(t) {
  const nowMs = new Date(2026, 11, 23, 12).getTime();
  const headers = ['today', 'edge', 'outside'].map((id, i) => ({
    header: { version: 4, id, createdAt: new Date(2026, 11, [23, 17, 16][i], 12).getTime(), cwd: '/demo' },
  }));
  const agg = createUsageAggregator({
    dshHome: workspace(t),
    ctx: {
      sessionQuery: { listSessions: async () => headers },
      sessionProjectionCache: { checkpointRowsForHeader({ id }) {
        const totals = id === 'today'
          ? { uncachedInputTokens: 6000, cacheReadTokens: 3000, cacheWriteTokens: 1000, outputTokens: 5000 }
          : { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: id === 'edge' ? 150 : 900 };
        return {
          tokenUsage: { ver: 2, seq: 1, val: { totals } },
          title: { ver: 1, seq: 1, val: id + ' title' },
        };
      } },
    },
  });
  t.after(() => agg.dispose());
  return agg.getOverview({ range: '7d' }, { nowMs });
}

test('U01 毫秒流跳过越界的纳秒时间戳并使用下一条有效记录', () => {
  const projection = createTiangongUsageProjectionDefinition();
  const time = new Date(2026, 11, 23, 12).getTime();
  const data = { turn: 0, step: 0 };
  const start = projection.apply(projection.init({ createdAt: time }), { type: 'step/start', time, data });
  const fragment = time => ({ type: 'chunk', time, chunk: { type: 'text-delta', text: 'a' } });
  const state = projection.apply(start, {
    type: 'assistant/message', time: time + 100,
    data: { ...data, usage: { inputTokens: 1, outputTokens: 2 }, stream: [
      fragment(String(BigInt(time + 10) * 1000000n)), fragment(time + 30),
    ] },
  });
  const turn = projection.wire.view(state).turns[0];
  assert.deepEqual([turn.ttftMs, turn.decodeMs], [30, 70], '越界时间戳不得盖过有效毫秒片段');
});

test('U03 七日窗口包含第七个自然日，排除前一天', async t => {
  const view = await week(t);
  assert.equal(view.summary.totalTokens, 15150, '七日合计必须为 15150');
  assert.deepEqual(view.sessions.items.map(x => x.sessionId), ['today', 'edge']);
});

test('U04 热力图按日显示真实计数，排行只列所选范围', async t => {
  const nodes = await render(UsageTab, { 'usage.overview': await week(t), 'usage.balance': { available: false } });
  const cells = nodes.filter(n => n.type === 'rect');
  assert.equal(cells.length, 90);
  assert.match(cells.at(-2).props['aria-label'], /2026-12-22 · 0 tokens/);
  assert.match(cells.at(-7).props['aria-label'], /2026-12-17 · 150 tokens/, '热力图每格应显示当日用量');
  assert.deepEqual(nodes.filter(n => n.type === 'article').map(n => n.props.key), ['today', 'edge'], '排行必须展示窗口内两个会话');
});

test('U05 缺失费率和显式免费使用不同的成本值', () => {
  const estimate = priceTable => estimateByModelCost({ sample: { outputTokens: 500000 } }, { costEnabled: true, priceTable });
  const missing = estimate({});
  assert.equal(missing.totalCost, null, '未定价不能显示免费');
  assert.deepEqual(missing.unpricedModels, ['sample']);
  assert.equal(estimate({ sample: { inputPer1M: 0, outputPer1M: 0 } }).totalCost, 0);
  assert.equal(estimate({ sample: { inputPer1M: 0, outputPer1M: 4 } }).totalCost, 2);
});

test('U07 缓存读量只占输入侧，写入和输出均不计为命中', async t => {
  const view = await week(t);
  assert.equal(view.summary.promptTokens, 10000);
  assert.equal(view.summary.cacheHitRate, 0.3, '命中率应为缓存读取除以全部输入');
  assert.equal(view.sessions.items.find(x => x.sessionId === 'edge').cacheHitRate, null);
});

test('U10 指定轮次的行内条不得引用相邻轮数据', async () => {
  const turns = { 0: { outputTokens: 700 }, 1: { uncachedInputTokens: 14, outputTokens: 3 } };
  const nodes = await render(TurnTailBar, {}, {
    turn: { turn: 1 },
    useProjection: name => name === 'tiangongUsage' ? { turns } : undefined,
  });
  const tokens = nodes.find(n => n.props?.key === 'tokens');
  assert.equal(tokens?.props.title, '17 tok · 入 14 · 出 3', '行内用量应来自指定轮次');
});

test('U11 原生索引命中保留片段和续页位置，禁用索引时告知原因', async () => {
  const sessionQuery = { searchSessions: async ({ query }) => ({
    items: [{ header: { id: 'sample' }, bestMatch: { seq: 17, snippet: 'contains ' + query } }],
    nextCursor: 'continue-2',
  }) };
  const run = () => searchSessions({ sessionQuery }, { query: 'snippet' });
  const result = await run();
  assert.equal(result.items[0]?.bestMatch?.snippet, 'contains snippet', '检索应保留原生最佳命中片段');
  assert.equal(result.nextCursor, 'continue-2');
  sessionQuery.searchSessions = async () => { throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' }); };
  assert.equal((await run()).reason, 'session_query_disabled', '宿主禁用索引时必须说明原因');
});

test('U12 索引服务卸载后不得沿用之前的命中或伪报已检索', async () => {
  const ctx = { sessionQuery: { searchSessions: async () => [{ sessionId: 'sample' }] } };
  const run = () => searchSessions(ctx, { query: 'sample' });
  assert.equal((await run()).items.length, 1);
  delete ctx.sessionQuery;
  const result = await run();
  assert.deepEqual([result.supported, result.searched, result.items, result.reason],
    [false, false, [], 'session_query_unavailable'], '宿主索引缺席时必须报告不支持');
});

test('U13 空账户与确有零余额的钱包必须区分', async () => {
  const query = wallets => createBalanceService({ deepseekAccount: { getBalance: async () => ({ wallets }) } }).getBalance();
  const empty = await query([]);
  assert.deepEqual([empty.available, empty.wallets, empty.reason], [false, [], 'no_valid_wallets'], '空账户不能展示可用余额');
  const zero = await query([{ currency: 'CNY', totalBalance: 0 }]);
  assert.equal(zero.available, true);
  assert.equal(zero.wallets[0].totalBalance, 0);
});

test('U14 低水位按币种独立去重，回升后可再提醒', () => {
  let seen;
  const alert = (cny, usd) => {
    const result = evaluateBalanceThreshold([
      { currency: 'CNY', totalBalance: cny }, { currency: 'USD', totalBalance: usd },
    ], 10, seen);
    seen = result.nextReminded;
    return result.triggered.map(wallet => wallet.currency);
  };
  assert.deepEqual(alert(10, 20), ['CNY']);
  assert.deepEqual(alert(8, 9), ['USD'], '持续低余额的币种不得重复提醒');
  assert.deepEqual(alert(11, 9), []);
  assert.deepEqual(alert(8, 9), ['CNY']);
});

test('D01 本地同名配置优先，删除覆写后恢复旧配置只读来源', async t => {
  const root = workspace(t);
  const legacy = join(root, '.tiangong', 'launch.json');
  mkdirSync(join(root, '.tiangong'));
  const server = { id: 'web', command: 'node', args: ['old.js'] };
  const original = JSON.stringify({ servers: [server] });
  writeFileSync(legacy, original);
  const svc = createDevServerSupervisor();
  t.after(() => svc.dispose());
  await svc.configure(root, { server: { ...server, args: ['new.js'] } });
  const rows = async () => (await svc.list(root)).servers.map(x => [x.args[0], x.readOnlySource]);
  assert.deepEqual(await rows(), [['new.js', false]], '覆写后同名旧配置不得并列');
  await svc.configure(root, { action: 'delete', id: server.id });
  assert.deepEqual(await rows(), [['old.js', true]], '删除覆写后应回到只读来源');
  assert.equal(readFileSync(legacy, 'utf8'), original);
});

test('D02 探测只读，采纳后同名候选退出预览', async t => {
  const root = workspace(t);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'vite --port 4356' } }));
  const svc = createDevServerSupervisor();
  t.after(() => svc.dispose());
  const list = () => svc.list(root, { includeDetected: true });
  const before = await list();
  assert.equal(existsSync(before.configPath), false);
  assert.equal(before.servers.length, 0);
  assert.deepEqual(before.detected.map(x => [x.id, x.port]), [['dev', 4356]]);
  await svc.configure(root, { server: before.detected[0] });
  assert.equal(existsSync(before.configPath), true);
  const after = await list();
  assert.deepEqual(after.servers.map(x => x.id), ['dev']);
  assert.equal(after.detected.length, 0, '已采纳的服务不得重复显示为候选');
});

test('D05 保存包含凭据的环境变量时拒绝写入', t => {
  const root = workspace(t);
  const secret = 'ghp_' + 'aB9v1r'.repeat(6);
  assert.throws(() => upsertServerConfig(root, {
    id: 'demo', command: 'node', env: { API_TOKEN: secret },
  }), { code: 'tiangong/secret-detected' }, '配置凭据必须在写入前被拒绝');
  assert.equal(existsSync(join(root, '.tiangong-dsh', 'launch.json')), false);
});

test('D06 尾部日志中跨块凭据必须完整脱敏', () => {
  const buf = createLogBuffer();
  const secret = 'ghp_' + 'aB9v1r'.repeat(6);
  buf.push('stdout', 'discard\nreceived ' + secret.slice(0, 12));
  buf.push('stdout', secret.slice(12) + '\n');
  const { lines } = buf.query({ tail: 1 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text.includes(secret), false, '日志不得回显跨块凭据');
  assert.match(lines[0].text, /received .*已脱敏/);
});

test('D08 面板展示候选，运行服务禁止编辑，停止服务可以编辑', async () => {
  const servers = ['running', 'stopped'].map(status => ({ id: status, status, command: 'node' }));
  const detected = [{ id: 'preview', command: 'npm', args: ['run', 'dev'] }];
  const nodes = await render(DevServersTab, { 'devServers.list': { servers, detected } }, { t: key => key });
  const buttons = key => nodes.filter(node => node.type === 'button' && node.children.includes(key));
  assert.equal(buttons('devServers.adopt').length, 1);
  assert.deepEqual(buttons('devServers.editServer').map(n => n.props.disabled), [true, false], '运行中的服务必须禁用编辑');
});
