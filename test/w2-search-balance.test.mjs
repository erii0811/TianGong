/**
 * 天工 DSH（@erii0811/tiangong-dsh）W2-S2 跨会话检索、余额服务与预算提醒单元测试
 * 覆盖：
 * 1. `searchSessions`：空查询（searched:false）、不可用服务（supported:false）、ctx.get 守卫、limit 夹断 1..50、
 *    不透明 cursor 透传与 nextCursor 返回、多返回形态适配、明文/Bidi 粘连凭据脱敏、AbortSignal 取消与错误脱敏
 * 2. `createBalanceService` / `normalizeBalanceWallets` / `evaluateBalanceThreshold`：
 *    多钱包形态归一化、非法/NaN/null 钱包过滤、60s TTL 缓存命中与实例隔离、forceRefresh/clearCache、
 *    `deepseekAccount` 不可用/未登录/抛错绝不按 0 处理
 * 3. `installBalanceBudgetReminder`：
 *    默认阈值 0 零触发零开销、跨阈值 <= threshold 每会话每币种仅提醒 1 次、余额回升 > threshold 重新武装、
 *    不可用余额绝不误报、Fail-Open 不阻断对话、WeakMap + 有界 LRU 状态隔离、dispose() 零残留
 * 4. `usage-rpc` + `carrier` 端到端集成：
 *    无 usageAggregator 时 usage.search / usage.balance 正常工作、403 非 loopback 拦截、AbortSignal、错误脱敏与兼容旧 4 方法
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PLUGIN_VERSION,
  REMINDER_MESSAGE_SOURCE_KIND,
  RPC_CHANNELS,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import {
  USAGE_ERROR_CODES,
  USAGE_RPC_METHODS,
} from '../src/dsh/usage/types.mjs';
import {
  normalizeSessionSearchHit,
  searchSessions,
} from '../src/dsh/usage/search.mjs';
import {
  buildBalanceReminderMessage,
  createBalanceService,
  evaluateBalanceThreshold,
  installBalanceBudgetReminder,
  normalizeBalanceWallets,
} from '../src/dsh/usage/balance.mjs';
import { createUsageRpcHandler, installUsageRpc } from '../src/dsh/rpc/usage-rpc.mjs';
import { callTiangongRpc } from '../src/dsh/rpc/carrier.mjs';

function makeTestCredentials() {
  const sk = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
  return {
    sk,
    ghp: ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
    // Bidi 粘连与 Bidi 拆分凭据：若先 stripControlAndBidi 会粘连成 abcsk-... 从而漏检，必须直接走 redactTextForOutput
    bidiGluedSk: `abc\u202e${sk}`,
    bidiSk: ['sk', '\u202eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
  };
}

function makeMockRequest({
  host = '127.0.0.1:9863',
  origin = null,
  method = 'POST',
  contentType = 'application/json',
  body = '',
  signal,
} = {}) {
  const headersMap = new Map();
  if (host !== null && host !== undefined) headersMap.set('host', host);
  if (origin !== null && origin !== undefined) headersMap.set('origin', origin);
  if (contentType !== null && contentType !== undefined) headersMap.set('content-type', contentType);
  return {
    method,
    signal,
    headers: {
      get(headerName) {
        return headersMap.get(String(headerName).toLowerCase()) ?? null;
      },
    },
    async json() {
      return JSON.parse(body);
    },
  };
}

function makeRpcEnvelope(endpoint, method, payload, rpcId = 'rpc-w2-1') {
  return JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: {
      method,
      payload,
    },
  });
}

function createMockHostContext({ services = {} } = {}) {
  const routes = new Map();
  const listeners = new Map();
  const serviceMap = new Map(Object.entries(services));

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          if (routes.get(route.path) === route) {
            routes.delete(route.path);
          }
        };
      },
    },
  };
  serviceMap.set('connection', connection);

  const ctx = {
    connection,
    routes,
    listeners,
    get(key) {
      return serviceMap.get(key);
    },
    on(eventName, fn) {
      let arr = listeners.get(eventName);
      if (!arr) {
        arr = [];
        listeners.set(eventName, arr);
      }
      arr.push(fn);
      return () => {
        const current = listeners.get(eventName);
        if (!current) return;
        const idx = current.indexOf(fn);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    async emitPreStep(payload, baseDecision = { kind: 'enter', messages: [] }) {
      const fns = [...(listeners.get('agent/pre-step') || [])];
      let idx = -1;
      const run = async (i) => {
        if (i <= idx) throw new Error('next() called multiple times');
        idx = i;
        if (i >= fns.length) return baseDecision;
        return fns[i](payload, () => run(i + 1));
      };
      return run(0);
    },
    logger() {
      return {
        warn() {},
        info() {},
        debug() {},
      };
    },
  };

  return ctx;
}

function createMockStore(initialThreshold = 0) {
  let settings = createDefaultSettings();
  settings.usage.balanceAlertThreshold = initialThreshold;
  return {
    getSettings() {
      return structuredClone(settings);
    },
    setThreshold(nextVal) {
      settings.usage.balanceAlertThreshold = nextVal;
    },
  };
}

// ---------------------------------------------------------------------------
// 套件 1：跨会话全文检索 (src/dsh/usage/search.mjs)
// ---------------------------------------------------------------------------
describe('Suite 1: Cross-Session Search (searchSessions)', () => {
  it('returns supported:false when sessionQuery service is unavailable and respects ctx.get without reading ctx.sessionQuery', async () => {
    const noSvc = await searchSessions({ get: () => undefined }, { query: 'hello' });
    assert.deepEqual(noSvc, {
      supported: false,
      searched: false,
      query: 'hello',
      items: [],
      nextCursor: null,
      reason: 'session_query_unavailable',
    });

    const brokenSvc = await searchSessions({ get: () => ({}) }, { query: 'hello' });
    assert.equal(brokenSvc.supported, false);
    assert.equal(brokenSvc.searched, false);
    assert.equal(brokenSvc.reason, 'session_query_unavailable');

    // 当 ctx.get 存在时绝不能回退直读 ctx.sessionQuery（防 Cordis 告警）
    const trapCtx = {
      get: () => undefined,
    };
    Object.defineProperty(trapCtx, 'sessionQuery', {
      get() {
        throw new Error('must not access ctx.sessionQuery directly when ctx.get is a function');
      },
    });
    const trapped = await searchSessions(trapCtx, { query: 'hello' });
    assert.equal(trapped.supported, false);
    assert.equal(trapped.reason, 'session_query_unavailable');

    // 无 ctx.get 时兼容读取 ctx.sessionQuery
    const directRes = await searchSessions(
      {
        sessionQuery: {
          async search() {
            return [];
          },
        },
      },
      { query: 'hello' },
    );
    assert.equal(directRes.supported, true);
    assert.equal(directRes.searched, true);
    assert.deepEqual(directRes.items, []);
  });

  it('distinguishes empty/whitespace/bidi-only query (searched:false) from zero-hit search without invoking host', async () => {
    let called = 0;
    const ctx = {
      get: (k) => (k === 'sessionQuery' ? {
        async search() {
          called += 1;
          return { items: [], nextCursor: null };
        },
      } : undefined),
    };

    for (const emptyPayload of [undefined, null, {}, { query: '' }, { query: '   \t\n ' }, { query: '\u202e\u200f' }]) {
      const res = await searchSessions(ctx, emptyPayload);
      assert.deepEqual(res, {
        supported: true,
        searched: false,
        query: '',
        items: [],
        nextCursor: null,
        reason: '',
      });
    }
    assert.equal(called, 0, 'empty query must never invoke host sessionQuery.search');

    const zeroHit = await searchSessions(ctx, { query: 'nonexistent-term' });
    assert.equal(called, 1);
    assert.deepEqual(zeroHit, {
      supported: true,
      searched: true,
      query: 'nonexistent-term',
      items: [],
      nextCursor: null,
      reason: '',
    });
  });

  it('clamps limit to 1..50 (default 20), passes opaque cursor verbatim, and adapts multiple host response shapes', async () => {
    const calls = [];
    const opaqueCursor = 'cur_v1:eyJvZmZzZXQiOjIwLCJzZWVkIjoiKysvPSJ9';
    const nextOpaque = 'cur_v1:bmV4dC1wYWdlPTEyMw==';

    const ctx = {
      get: (k) => (k === 'sessionQuery' ? {
        async search(req) {
          calls.push(req);
          if (req.query === 'hits-shape') {
            return {
              hits: [
                {
                  sessionId: 'sess-flat-1',
                  createdAt: '2026-12-14T10:00:00Z',
                  cwd: 'C:/repo/alpha',
                  live: 1,
                  persisted: 0,
                  formatStatus: 'ok',
                  match: { seq: 4, type: 'user/message', time: 1765706400000, surface: 'user', snippet: 'matched hit' },
                },
              ],
              cursor: nextOpaque,
            };
          }
          if (req.query === 'array-shape') {
            return [
              {
                header: { id: 'sess-arr-1', createdAt: 1765700000000, cwd: '/tmp/ws', origin: 'subagent', parentSession: 'root-1' },
                live: false,
                persisted: true,
                bestMatch: null,
              },
            ];
          }
          return {
            items: [
              {
                header: { id: 'sess-std-1', createdAt: 1765706400000, cwd: 'D:/work/demo', parentSession: 'p-1', origin: 'side' },
                live: true,
                persisted: true,
                formatStatus: 'current',
                bestMatch: { seq: 0, type: 'assistant/message', time: 1765706500000, surface: 'text', snippet: 'found snippet' },
              },
            ],
            nextCursor: nextOpaque,
          };
        },
      } : undefined),
    };

    // limit > 50 夹到 50，opaque cursor 原样透传
    const res1 = await searchSessions(ctx, { query: '  alpha  ', limit: 999, cursor: opaqueCursor });
    assert.equal(calls[0].query, 'alpha');
    assert.equal(calls[0].limit, 50);
    assert.equal(calls[0].cursor, opaqueCursor);
    assert.equal(res1.nextCursor, nextOpaque);
    assert.equal(res1.items.length, 1);
    assert.deepEqual(res1.items[0], {
      sessionId: 'sess-std-1',
      createdAt: 1765706400000,
      cwd: 'D:/work/demo',
      parentSession: 'p-1',
      origin: 'side',
      live: true,
      persisted: true,
      formatStatus: 'current',
      bestMatch: {
        seq: 0,
        type: 'assistant/message',
        time: 1765706500000,
        surface: 'text',
        snippet: 'found snippet',
      },
    });

    // limit <= 0 或 NaN 回退默认 20；0.5 夹到 1
    await searchSessions(ctx, { query: 'hits-shape', limit: -10 });
    assert.equal(calls[1].limit, 20);
    assert.equal(Object.hasOwn(calls[1], 'cursor'), false);

    const hitsRes = await searchSessions(ctx, { query: 'hits-shape', limit: 0.5 });
    assert.equal(calls[2].limit, 1);
    assert.equal(hitsRes.nextCursor, nextOpaque);
    assert.equal(hitsRes.items[0].sessionId, 'sess-flat-1');
    assert.equal(hitsRes.items[0].live, true);
    assert.equal(hitsRes.items[0].persisted, false);
    assert.equal(hitsRes.items[0].bestMatch.seq, 4);

    // 兼容 searchSessions 方法名与数组返回
    const fallbackMethodCtx = {
      get: (k) => (k === 'sessionQuery' ? {
        async searchSessions(req) {
          calls.push(req);
          return [
            {
              header: { id: 'sess-legacy-1', createdAt: 1765700000000, cwd: '/tmp/legacy', origin: 'rewind', parentSession: 'root-0' },
              live: false,
              persisted: true,
              bestMatch: null,
            },
          ];
        },
      } : undefined),
    };
    const arrRes = await searchSessions(fallbackMethodCtx, { query: 'array-shape' });
    assert.equal(arrRes.nextCursor, null);
    assert.equal(arrRes.items[0].sessionId, 'sess-legacy-1');
    assert.equal(arrRes.items[0].origin, 'rewind');
    assert.equal(arrRes.items[0].bestMatch, null);
  });

  it('redacts plaintext and Bidi-stitched credentials in cwd, snippet, and error messages without stripping Bidi first', async () => {
    const creds = makeTestCredentials();
    const ctx = {
      get: (k) => (k === 'sessionQuery' ? {
        async search() {
          return {
            items: [
              {
                header: {
                  id: 'sess-sec-1',
                  createdAt: 1765706400000,
                  cwd: `C:/repo/${creds.ghp}/app`,
                  parentSession: `parent:${creds.sk}`,
                  origin: `ori\u202egin`,
                },
                live: true,
                persisted: false,
                bestMatch: {
                  seq: 2,
                  type: 'tool/result',
                  time: 1765706401000,
                  surface: 'tool',
                  snippet: `token=${creds.bidiGluedSk} and ${creds.bidiSk}`,
                },
              },
            ],
            nextCursor: null,
          };
        },
      } : undefined),
    };

    const res = await searchSessions(ctx, { query: 'token' });
    assert.equal(res.items.length, 1);
    const hit = res.items[0];
    assert.equal(hit.cwd.includes(creds.ghp), false);
    assert.match(hit.cwd, /\[已脱敏:/);
    assert.equal(hit.parentSession.includes(creds.sk), false);
    assert.match(hit.parentSession, /\[已脱敏:/);
    assert.equal(hit.origin, 'origin');
    assert.equal(hit.bestMatch.snippet.includes(creds.sk), false);
    assert.equal(hit.bestMatch.snippet.includes(creds.bidiGluedSk), false);
    assert.equal(hit.bestMatch.snippet.includes(creds.bidiSk), false);
    assert.equal(hit.bestMatch.snippet.includes('\u202e'), false);
    assert.match(hit.bestMatch.snippet, /\[已脱敏:/);

    // normalizeSessionSearchHit 独立校验
    assert.equal(normalizeSessionSearchHit(null), null);

    // 宿主检索抛错时抛出 USAGE_ERROR_CODES.UNAVAILABLE 并脱敏报错消息
    const errCtx = {
      get: (k) => (k === 'sessionQuery' ? {
        async search() {
          throw new Error(`sqlite failed near ${creds.bidiGluedSk}`);
        },
      } : undefined),
    };
    await assert.rejects(
      () => searchSessions(errCtx, { query: 'boom' }),
      (err) => err.code === USAGE_ERROR_CODES.UNAVAILABLE
        && !err.message.includes(creds.bidiGluedSk)
        && !err.message.includes(creds.sk)
        && /\[已脱敏:/.test(err.message),
    );
  });

  it('handles pre-aborted AbortSignal and passes host AbortError through verbatim', async () => {
    let called = 0;
    const ac = new AbortController();
    ac.abort();

    const ctx = {
      get: (k) => (k === 'sessionQuery' ? {
        async search() {
          called += 1;
          return { items: [] };
        },
      } : undefined),
    };

    await assert.rejects(
      () => searchSessions(ctx, { query: 'abc' }, { signal: ac.signal }),
      (err) => err.name === 'AbortError',
    );
    assert.equal(called, 0, 'pre-aborted signal must return early before calling host');

    const hostAbortErr = Object.assign(new Error('host aborted'), { name: 'AbortError' });
    const hostAbortCtx = {
      get: (k) => (k === 'sessionQuery' ? {
        async search(_req, signal) {
          assert.ok(signal instanceof AbortSignal);
          throw hostAbortErr;
        },
      } : undefined),
    };
    const liveAc = new AbortController();
    await assert.rejects(
      () => searchSessions(hostAbortCtx, { query: 'abc' }, { signal: liveAc.signal }),
      (err) => err === hostAbortErr,
    );
  });
});

// ---------------------------------------------------------------------------
// 套件 2：DSH 余额服务与归一化 (src/dsh/usage/balance.mjs)
// ---------------------------------------------------------------------------
describe('Suite 2: Balance Service, Wallet Normalization & Fail-Safe Unknowns', () => {
  it('normalizes wallets across formats and filters NaN/null/empty-string/invalid wallets without coercing to 0', () => {
    assert.deepEqual(normalizeBalanceWallets({
      wallets: [
        { currency: 'cny', totalBalance: '18.5', grantedBalance: '2.5', toppedUpBalance: '16' },
        { currency: 'USD', totalBalance: 0, grantedBalance: 0, toppedUpBalance: 0 },
        { currency: 'CNY', totalBalance: Number.NaN },
        { currency: 'CNY', totalBalance: null },
        { currency: 'CNY', totalBalance: '' },
        { currency: 'CNY', totalBalance: Number.POSITIVE_INFINITY },
        null,
        { currency: 'EUR' },
      ],
    }), [
      { currency: 'CNY', totalBalance: 18.5, grantedBalance: 2.5, toppedUpBalance: 16 },
      { currency: 'USD', totalBalance: 0, grantedBalance: 0, toppedUpBalance: 0 },
    ]);

    assert.deepEqual(normalizeBalanceWallets({
      balance_infos: [
        { currency: 'CNY', total_balance: '12.34', granted_balance: '2.34', topped_up_balance: '10.00' },
      ],
    }), [
      { currency: 'CNY', totalBalance: 12.34, grantedBalance: 2.34, toppedUpBalance: 10 },
    ]);

    assert.deepEqual(normalizeBalanceWallets([
      { totalBalance: 42 },
    ]), [
      { currency: 'CNY', totalBalance: 42, grantedBalance: 0, toppedUpBalance: 0 },
    ]);

    // DSH 原生 { status: 'ready', value, bonusWallets } 形态
    assert.deepEqual(normalizeBalanceWallets({
      status: 'ready',
      value: [{ currency: 'CNY', balance: '12.50' }],
      bonusWallets: [{ currency: 'CNY', balance: '3' }],
    }), [
      { currency: 'CNY', totalBalance: 15.5, grantedBalance: 3, toppedUpBalance: 12.5 },
    ]);
  });

  it('caches balance for 60s per instance, supports forceRefresh/clearCache, and reflects updated threshold', async () => {
    const store = createMockStore(10);
    let callCount = 0;
    let currentTotal = 35;
    let capturedArgs = null;

    const ctx = {
      get: (k) => (k === 'deepseekAccount' ? {
        async getBalance(args) {
          callCount += 1;
          capturedArgs = args;
          return {
            wallets: [{ currency: 'CNY', totalBalance: currentTotal, grantedBalance: 5, toppedUpBalance: currentTotal - 5 }],
          };
        },
      } : undefined),
    };
    Object.defineProperty(ctx, 'deepseekAccount', {
      get() {
        throw new Error('must not access ctx.deepseekAccount directly when ctx.get is a function');
      },
    });

    const svcA = createBalanceService(ctx, { store, ttlMs: 60_000 });
    const svcB = createBalanceService(ctx, { store, ttlMs: 60_000 });

    const r1 = await svcA.getBalance({ nowMs: 1_000_000, locale: 'zh-CN' });
    assert.equal(r1.ok, true);
    assert.equal(r1.available, true);
    assert.equal(r1.threshold, 10);
    assert.equal(r1.wallets[0].totalBalance, 35);
    assert.equal(callCount, 1);
    assert.deepEqual(capturedArgs, { version: PLUGIN_VERSION, locale: 'zh-CN' });

    // 修改余额与阈值后，60s TTL 内命中缓存仍返回 35，但 threshold 反映最新设置
    currentTotal = 99;
    store.setThreshold(25);
    const r2 = await svcA.getBalance({ nowMs: 1_030_000 });
    assert.equal(callCount, 1);
    assert.equal(r2.wallets[0].totalBalance, 35);
    assert.equal(r2.threshold, 25);

    // 不同实例隔离缓存
    const rB = await svcB.getBalance({ nowMs: 1_030_000 });
    assert.equal(callCount, 2);
    assert.equal(rB.wallets[0].totalBalance, 99);

    // forceRefresh 穿透缓存
    currentTotal = 12;
    const r3 = await svcA.getBalance({ nowMs: 1_040_000, forceRefresh: true });
    assert.equal(callCount, 3);
    assert.equal(r3.wallets[0].totalBalance, 12);

    // clearCache 清空缓存
    currentTotal = 88;
    svcA.clearCache();
    const r4 = await svcA.getBalance({ nowMs: 1_045_000 });
    assert.equal(callCount, 4);
    assert.equal(r4.wallets[0].totalBalance, 88);

    // 超过 60s TTL 自动失效重新查询
    currentTotal = 5;
    const r5 = await svcA.getBalance({ nowMs: 1_045_000 + 60_000 });
    assert.equal(callCount, 5);
    assert.equal(r5.wallets[0].totalBalance, 5);
  });

  it('never treats unavailable, signed-out, invalid-payload, or throwing deepseekAccount as 0 balance', async () => {
    const store = createMockStore(50);

    const missingRes = await createBalanceService({ get: () => undefined }, { store }).getBalance();
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.available, false);
    assert.deepEqual(missingRes.wallets, []);
    assert.equal(missingRes.reason, 'account_service_unavailable');
    assert.equal(missingRes.threshold, 50);

    for (const payload of [
      null,
      { status: 'signed_out' },
      { status: 'unavailable' },
      { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0' }] },
      { status: 'ready', wallets: [] },
      { wallets: [{ currency: 'CNY', totalBalance: Number.NaN }] },
    ]) {
      const svc = createBalanceService({
        get: (k) => (k === 'deepseekAccount' ? { getBalance: async () => payload } : undefined),
      }, { store });
      const res = await svc.getBalance();
      assert.equal(res.ok, false, `payload ${JSON.stringify(payload)} must yield ok:false`);
      assert.equal(res.available, false);
      assert.deepEqual(res.wallets, []);
    }

    const throwingSvc = createBalanceService({
      get: (k) => (k === 'deepseekAccount' ? {
        async getBalance() {
          throw new Error('network error');
        },
      } : undefined),
    }, { store });
    const errRes = await throwingSvc.getBalance();
    assert.equal(errRes.ok, false);
    assert.equal(errRes.available, false);
    assert.deepEqual(errRes.wallets, []);
    assert.equal(errRes.reason, 'balance_query_failed');
  });

  it('evaluateBalanceThreshold triggers <= threshold once, preserves input Set, and re-arms above threshold', () => {
    const initialSet = new Set();
    const low = [{ currency: 'CNY', totalBalance: 10, grantedBalance: 0, toppedUpBalance: 10 }];
    const ev1 = evaluateBalanceThreshold(low, 10, initialSet);
    assert.equal(ev1.shouldAlert, true);
    assert.equal(ev1.triggered.length, 1);
    assert.equal(ev1.triggered[0].currency, 'CNY');
    assert.equal(initialSet.size, 0, 'pure function must not mutate caller Set');
    assert.equal(ev1.nextReminded.has('CNY'), true);

    const ev2 = evaluateBalanceThreshold(low, 10, ev1.nextReminded);
    assert.equal(ev2.shouldAlert, false);
    assert.equal(ev2.reason, 'already_reminded');

    // 仅返回 USD 钱包时不解除 CNY 状态
    const onlyUsd = [{ currency: 'USD', totalBalance: 50, grantedBalance: 0, toppedUpBalance: 50 }];
    const evUsd = evaluateBalanceThreshold(onlyUsd, 10, ev2.nextReminded);
    assert.equal(evUsd.shouldAlert, false);
    assert.equal(evUsd.nextReminded.has('CNY'), true);

    // CNY 回升 > 10 时重新武装
    const high = [{ currency: 'CNY', totalBalance: 10.01, grantedBalance: 0, toppedUpBalance: 10.01 }];
    const evRearm = evaluateBalanceThreshold(high, 10, evUsd.nextReminded);
    assert.equal(evRearm.shouldAlert, false);
    assert.deepEqual(evRearm.rearmed, ['CNY']);
    assert.equal(evRearm.nextReminded.has('CNY'), false);

    // 不可知响应绝不误报
    const evUnknown = evaluateBalanceThreshold({ ok: false, available: false, wallets: [] }, 10, ev1.nextReminded);
    assert.equal(evUnknown.shouldAlert, false);
    assert.equal(evUnknown.nextReminded.has('CNY'), true);

    // 构造冻结消息经过脱敏
    const creds = makeTestCredentials();
    const msg = buildBalanceReminderMessage({
      threshold: 10,
      triggered: [{ currency: creds.sk, totalBalance: 5 }],
    });
    assert.ok(msg);
    assert.equal(Object.isFrozen(msg), true);
    assert.equal(msg.source.kind, REMINDER_MESSAGE_SOURCE_KIND);
    assert.equal(msg.source.form, 'notice');
    assert.equal(msg.content[0].text.includes(creds.sk), false);
    assert.equal(msg.source.summary.includes(creds.sk), false);
  });
});

// ---------------------------------------------------------------------------
// 套件 3：低余额一次性预算提醒 (installBalanceBudgetReminder)
// ---------------------------------------------------------------------------
describe('Suite 3: Balance Budget Reminder (agent/pre-step)', () => {
  it('stays completely silent with zero getBalance calls when balanceAlertThreshold is 0', async () => {
    const store = createMockStore(0);
    let balanceCalls = 0;
    const ctx = createMockHostContext({
      services: {
        deepseekAccount: {
          async getBalance() {
            balanceCalls += 1;
            return { wallets: [{ currency: 'CNY', totalBalance: 0 }] };
          },
        },
      },
    });

    const dispose = installBalanceBudgetReminder(ctx, { store });
    const decision = await ctx.emitPreStep({ session: { id: 's-zero' } });
    assert.equal(balanceCalls, 0);
    assert.equal(decision.messages.length, 0);

    dispose();
  });

  it('alerts once per session per currency <= threshold, re-arms after recovery > threshold, and supports WeakMap/LRU', async () => {
    const store = createMockStore(20);
    let wallets = [{ currency: 'CNY', totalBalance: 15, grantedBalance: 0, toppedUpBalance: 15 }];
    const ctx = createMockHostContext({
      services: {
        deepseekAccount: {
          async getBalance() {
            return { wallets };
          },
        },
      },
    });
    const balanceService = createBalanceService(ctx, { store, ttlMs: 0 });
    const dispose = installBalanceBudgetReminder(ctx, { store, balanceService, maxEntries: 2 });

    const sessObj = {}; // 无 id 的会话对象，验证 WeakMap 路径
    const d1 = await ctx.emitPreStep({ session: sessObj });
    assert.equal(d1.messages.length, 1);
    assert.equal(d1.messages[0].role, 'user');
    assert.equal(d1.messages[0].source.kind, REMINDER_MESSAGE_SOURCE_KIND);
    assert.equal(d1.messages[0].source.form, 'notice');
    assert.match(d1.messages[0].content[0].text, /CNY 余额 15/);
    assert.equal(Object.isFrozen(d1.messages[0]), true);

    // 同会话再次 pre-step 不重复提醒
    const d2 = await ctx.emitPreStep({ session: sessObj });
    assert.equal(d2.messages.length, 0);

    // 不同币种同时/先后跌破应各提醒 1 次
    wallets = [
      { currency: 'CNY', totalBalance: 15 },
      { currency: 'USD', totalBalance: 20 },
    ];
    const d3 = await ctx.emitPreStep({ session: sessObj });
    assert.equal(d3.messages.length, 1);
    assert.match(d3.messages[0].content[0].text, /USD 余额 20/);
    assert.doesNotMatch(d3.messages[0].content[0].text, /CNY/);

    // CNY 回升 > 20（重新武装），USD 保持低位不重报
    wallets = [
      { currency: 'CNY', totalBalance: 50 },
      { currency: 'USD', totalBalance: 10 },
    ];
    const d4 = await ctx.emitPreStep({ session: sessObj });
    assert.equal(d4.messages.length, 0);

    // CNY 再次跌破 <= 20 时重新触发
    wallets = [
      { currency: 'CNY', totalBalance: 19 },
      { currency: 'USD', totalBalance: 10 },
    ];
    const d5 = await ctx.emitPreStep({ session: sessObj });
    assert.equal(d5.messages.length, 1);
    assert.match(d5.messages[0].content[0].text, /CNY 余额 19/);

    // 另一字符串会话 ID 独立触发；且验证 maxEntries=2 LRU 淘汰最久未用会话
    const sA = await ctx.emitPreStep({ sessionId: 'sess-a' });
    assert.equal(sA.messages.length, 1);
    const sB = await ctx.emitPreStep({ sessionId: 'sess-b' });
    assert.equal(sB.messages.length, 1);
    const sC = await ctx.emitPreStep({ sessionId: 'sess-c' });
    assert.equal(sC.messages.length, 1);
    // sess-a 被淘汰后再次访问视作新会话可重新提醒
    const sAAgain = await ctx.emitPreStep({ sessionId: 'sess-a' });
    assert.equal(sAAgain.messages.length, 1);

    // reject / cancel 决策直接透传，不触发提醒
    const rejected = await ctx.emitPreStep({ sessionId: 'sess-reject' }, { kind: 'reject', reason: 'blocked' });
    assert.equal(rejected.kind, 'reject');
    assert.equal(rejected.messages, undefined);

    const cancelledDecision = await ctx.emitPreStep({ sessionId: 'sess-cancel' }, { kind: 'cancel', messages: [] });
    assert.equal(cancelledDecision.kind, 'cancel');
    assert.equal(cancelledDecision.messages.length, 0);

    // dispose 幂等且移除监听、清空状态与缓存
    assert.equal(ctx.listeners.get('agent/pre-step').length, 1);
    dispose();
    dispose();
    assert.equal(ctx.listeners.get('agent/pre-step').length, 0);
    const afterDispose = await ctx.emitPreStep({ sessionId: 'sess-after' });
    assert.equal(afterDispose.messages.length, 0);
  });

  it('fails open when balance is unavailable, balanceService throws, or store.getSettings throws', async () => {
    const brokenStore = {
      getSettings() {
        throw new Error('store read failure');
      },
    };
    const ctx1 = createMockHostContext({
      services: {
        deepseekAccount: {
          async getBalance() {
            throw new Error('boom');
          },
        },
      },
    });
    const dispose1 = installBalanceBudgetReminder(ctx1, { store: brokenStore });
    const res1 = await ctx1.emitPreStep({ sessionId: 's-fail-store' });
    assert.equal(res1.kind, 'enter');
    assert.equal(res1.messages.length, 0);
    dispose1();

    const store = createMockStore(50);
    const ctx2 = createMockHostContext({});
    const throwingBalanceService = {
      async getBalance() {
        throw new Error('unexpected rejection');
      },
      clearCache() {},
    };
    const dispose2 = installBalanceBudgetReminder(ctx2, { store, balanceService: throwingBalanceService });
    const res2 = await ctx2.emitPreStep({ sessionId: 's-fail-bal' });
    assert.equal(res2.kind, 'enter');
    assert.equal(res2.messages.length, 0);
    dispose2();
  });
});

// ---------------------------------------------------------------------------
// 套件 4：Usage RPC + Carrier 路由集成 (src/dsh/rpc/usage-rpc.mjs)
// ---------------------------------------------------------------------------
describe('Suite 4: Usage RPC Search & Balance Dispatch over Loopback Carrier', () => {
  it('dispatches usage.search and usage.balance without usageAggregator, enforces 403/cancel/redaction, and preserves legacy methods', async () => {
    const creds = makeTestCredentials();
    const store = createMockStore(15);
    let balanceFetchCount = 0;

    const ctx = createMockHostContext({
      services: {
        sessionQuery: {
          async search(req) {
            if (req.query === 'fail') {
              throw new Error(`index broke near ${creds.sk}`);
            }
            return {
              items: [
                {
                  header: { id: 'sess-rpc-1', createdAt: 1765706400000, cwd: `C:/ws/${creds.ghp}` },
                  live: true,
                  persisted: true,
                  bestMatch: {
                    seq: 7,
                    type: 'assistant/message',
                    time: 1765706500000,
                    surface: 'text',
                    snippet: `matched ${creds.bidiSk}`,
                  },
                },
              ],
              nextCursor: 'opaque-next-2',
            };
          },
        },
        deepseekAccount: {
          async getBalance() {
            balanceFetchCount += 1;
            return {
              wallets: [
                { currency: 'CNY', totalBalance: 12.5, grantedBalance: 2.5, toppedUpBalance: 10 },
              ],
            };
          },
        },
      },
    });

    // 注意：此处故意不传 usageAggregator，验证 search 与 balance 不被阻塞
    const disposeRpc = installUsageRpc(ctx, { store });
    const route = ctx.routes.get('/api/tiangong-dsh/usage');
    assert.ok(route);

    const clientConn = {
      rpc: {
        async call(carrierPath, endpoint, callPayload, signal) {
          assert.equal(carrierPath, '/api');
          const target = ctx.routes.get(`/api/${endpoint}`);
          const res = await target.fetch(makeMockRequest({
            host: '127.0.0.1:9863',
            origin: 'http://127.0.0.1:9863',
            body: makeRpcEnvelope(endpoint, callPayload.method, callPayload.payload, 'rpc-w2-u'),
            signal,
          }));
          assert.equal(res.status, 200);
          return (await res.json()).result;
        },
      },
    };

    // 1. usage.search 正常响应 + 脱敏 + nextCursor 透传
    const searchRes = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.search, {
      query: 'matched',
      limit: 100,
      cursor: 'opaque-prev-1',
    });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.value.supported, true);
    assert.equal(searchRes.value.searched, true);
    assert.equal(searchRes.value.nextCursor, 'opaque-next-2');
    assert.equal(searchRes.value.items.length, 1);
    assert.equal(searchRes.value.items[0].cwd.includes(creds.ghp), false);
    assert.match(searchRes.value.items[0].cwd, /\[已脱敏:/);
    assert.equal(searchRes.value.items[0].bestMatch.snippet.includes(creds.sk), false);
    assert.equal(searchRes.value.items[0].bestMatch.snippet.includes(creds.bidiSk), false);
    assert.match(searchRes.value.items[0].bestMatch.snippet, /\[已脱敏:/);

    // 2. usage.search 宿主异常 -> UNAVAILABLE 且脱敏
    const searchErrRes = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.search, {
      query: 'fail',
    });
    assert.equal(searchErrRes.ok, false);
    assert.equal(searchErrRes.error.code, USAGE_ERROR_CODES.UNAVAILABLE);
    assert.equal(searchErrRes.error.message.includes(creds.sk), false);
    assert.match(searchErrRes.error.message, /\[已脱敏:/);

    // 3. usage.balance 60s 缓存与 forceRefresh 穿透
    const bal1 = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.balance, {});
    assert.equal(bal1.ok, true);
    assert.equal(bal1.value.ok, true);
    assert.equal(bal1.value.available, true);
    assert.equal(bal1.value.threshold, 15);
    assert.equal(bal1.value.wallets[0].totalBalance, 12.5);
    assert.equal(balanceFetchCount, 1);

    const bal2 = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.balance, {});
    assert.equal(bal2.ok, true);
    assert.equal(balanceFetchCount, 1);

    const bal3 = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.balance, { forceRefresh: true });
    assert.equal(bal3.ok, true);
    assert.equal(balanceFetchCount, 2);

    // 4. 缺失 usageAggregator 时调用旧 4 方法仍返回 UNAVAILABLE（不误走 unknown）
    const ovMissing = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.overview, {});
    assert.equal(ovMissing.ok, false);
    assert.equal(ovMissing.error.code, USAGE_ERROR_CODES.UNAVAILABLE);

    // 5. 非 loopback Origin 拒止 (403)
    const badOrigin = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      origin: 'https://attacker.example',
      body: makeRpcEnvelope('tiangong-dsh/usage', USAGE_RPC_METHODS.balance, {}),
    }));
    assert.equal(badOrigin.status, 403);

    // 6. AbortSignal 取消返回 tiangong/cancelled
    const ac = new AbortController();
    ac.abort();
    const cancelledSearch = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.search, { query: 'x' }, ac.signal);
    assert.equal(cancelledSearch.ok, false);
    assert.equal(cancelledSearch.error.code, USAGE_ERROR_CODES.CANCELLED);

    const cancelledBal = await callTiangongRpc(clientConn, RPC_CHANNELS.usage, USAGE_RPC_METHODS.balance, {}, ac.signal);
    assert.equal(cancelledBal.ok, false);
    assert.equal(cancelledBal.error.code, USAGE_ERROR_CODES.CANCELLED);

    // 7. 向后兼容：传入 usageAggregator 时旧 4 方法正常分发
    const legacyHandler = createUsageRpcHandler({
      usageAggregator: {
        async getOverview() { return { marker: 'overview' }; },
        async getToday() { return { marker: 'today' }; },
        async getSessionDetail({ sessionId }) { return { marker: 'detail', sessionId }; },
        async refresh() { return { marker: 'refresh' }; },
      },
    });
    assert.equal((await legacyHandler(USAGE_RPC_METHODS.overview, {})).value.marker, 'overview');
    assert.equal((await legacyHandler(USAGE_RPC_METHODS.today, {})).value.marker, 'today');
    assert.equal((await legacyHandler(USAGE_RPC_METHODS.sessionDetail, { sessionId: 's-1' })).value.sessionId, 's-1');
    assert.equal((await legacyHandler(USAGE_RPC_METHODS.refresh, {})).value.marker, 'refresh');

    disposeRpc();
    disposeRpc();
    assert.equal(ctx.routes.size, 0);
  });
});
