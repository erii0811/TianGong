/**
 * 天工 DSH 账号余额服务与一次性低余额预算提醒（W2-S2）
 * - 接入宿主 `deepseekAccount` 服务（严格走 `ctx.get` 避免 Cordis 告警）
 * - 60s TTL 内存缓存（按实例隔离，支持 forceRefresh 与 clearCache）
 * - 核心红线：余额不可知/未登录/失败/无有效钱包时绝不按 0 处理、绝不误报低余额、绝不阻断对话
 * - 预算提醒：同一会话同一币种（WeakMap<session> + 有界 LRU Map<sessionId>）余额 <= threshold 提醒 1 次，回升至 > threshold 重新武装
 */

import { randomUUID } from 'node:crypto';
import {
  MEMORY_LIMITS,
  PLUGIN_VERSION,
  REMINDER_MESSAGE_SOURCE_KIND,
} from '../shared/constants.mjs';
import { redactTextForOutput } from '../memory/types.mjs';
import { USAGE_ERROR_CODES } from './types.mjs';

const DEFAULT_BALANCE_TTL_MS = 60_000;
const MAX_SUMMARY_CHARS = 180;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(key);
    } catch {
      return undefined;
    }
  }
  return ctx[key];
}

function parseFiniteNumber(raw) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function normalizeCurrency(raw) {
  if (typeof raw !== 'string') return 'CNY';
  const clean = redactTextForOutput(raw).trim().toUpperCase().slice(0, 16);
  if (!clean || FORBIDDEN_KEYS.has(clean)) return 'CNY';
  return clean;
}

function createAbortError() {
  const err = new Error('Balance request cancelled.');
  err.name = 'AbortError';
  err.code = USAGE_ERROR_CODES.CANCELLED;
  return err;
}

function normalizeSingleWallet(raw) {
  if (!isPlainRecord(raw)) return null;
  const currency = normalizeCurrency(raw.currency);
  const totalRaw = raw.totalBalance ?? raw.total_balance ?? raw.balance;
  const grantedRaw = raw.grantedBalance ?? raw.granted_balance;
  const toppedUpRaw = raw.toppedUpBalance ?? raw.topped_up_balance;

  const granted = parseFiniteNumber(grantedRaw);
  const toppedUp = parseFiniteNumber(toppedUpRaw);
  let total = parseFiniteNumber(totalRaw);

  if (total === null) {
    if (totalRaw !== undefined) {
      return null;
    }
    if (granted !== null || toppedUp !== null) {
      total = (granted ?? 0) + (toppedUp ?? 0);
    } else {
      return null;
    }
  }

  return {
    currency,
    totalBalance: total,
    grantedBalance: granted ?? 0,
    toppedUpBalance: toppedUp ?? 0,
  };
}

function normalizeDshSplitWallets(raw) {
  const byCurrency = new Map();
  const accumulate = (list, kind) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!isPlainRecord(item)) continue;
      const val = parseFiniteNumber(
        item.balance ?? item.totalBalance ?? item.total_balance ?? (kind === 'bonus' ? item.grantedBalance : item.toppedUpBalance),
      );
      if (val === null) continue;
      const currency = normalizeCurrency(item.currency);
      let entry = byCurrency.get(currency);
      if (!entry) {
        entry = { currency, totalBalance: 0, grantedBalance: 0, toppedUpBalance: 0 };
        byCurrency.set(currency, entry);
      }
      if (kind === 'bonus') {
        entry.grantedBalance += val;
      } else {
        entry.toppedUpBalance += val;
      }
      entry.totalBalance = entry.toppedUpBalance + entry.grantedBalance;
    }
  };
  accumulate(raw.value, 'recharge');
  accumulate(raw.bonusWallets, 'bonus');
  return [...byCurrency.values()];
}

/**
 * 归一化钱包列表，兼容 `{ wallets }`、`{ balance_infos }`、直接数组与 DSH 原生 `{ value, bonusWallets }`；
 * 自动过滤非法或 NaN 钱包，绝不将不可知金额强转为 0。
 * @param {unknown} raw
 * @returns {Array<{ currency: string, totalBalance: number, grantedBalance: number, toppedUpBalance: number }>}
 */
export function normalizeBalanceWallets(raw) {
  if (Array.isArray(raw)) {
    const out = [];
    for (const w of raw) {
      const normalized = normalizeSingleWallet(w);
      if (normalized) out.push(normalized);
    }
    return out;
  }
  if (!isPlainRecord(raw)) return [];

  const list = Array.isArray(raw.wallets)
    ? raw.wallets
    : (Array.isArray(raw.balance_infos)
      ? raw.balance_infos
      : (Array.isArray(raw.balanceInfos) ? raw.balanceInfos : null));

  if (list) {
    const out = [];
    for (const w of list) {
      const normalized = normalizeSingleWallet(w);
      if (normalized) out.push(normalized);
    }
    return out;
  }

  if (Array.isArray(raw.value) || Array.isArray(raw.bonusWallets)) {
    return normalizeDshSplitWallets(raw);
  }

  return [];
}

function readAlertThreshold(store) {
  try {
    const raw = (store?.getSettingsSnapshot?.() ?? store?.getSettings?.())?.usage?.balanceAlertThreshold;
    const parsed = parseFiniteNumber(raw);
    return parsed !== null && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function cloneCurrencySet(remindedCurrencies) {
  const out = new Set();
  if (!remindedCurrencies) return out;
  if (remindedCurrencies instanceof Set) {
    for (const c of remindedCurrencies) {
      if (typeof c === 'string' && c) out.add(c);
    }
    return out;
  }
  if (remindedCurrencies instanceof Map) {
    for (const [k, v] of remindedCurrencies.entries()) {
      if (v && typeof k === 'string' && k) out.add(k);
    }
    return out;
  }
  if (Array.isArray(remindedCurrencies)) {
    for (const c of remindedCurrencies) {
      if (typeof c === 'string' && c) out.add(c);
    }
    return out;
  }
  if (typeof remindedCurrencies === 'object') {
    for (const [k, v] of Object.entries(remindedCurrencies)) {
      if (v && !FORBIDDEN_KEYS.has(k) && k) out.add(k);
    }
  }
  return out;
}

/**
 * 纯函数：根据预算阈值与当前已提醒币种集合评估钱包水位。
 * - `totalBalance <= threshold` 时触发尚未提醒的币种；
 * - 同一币种所有返回钱包均回升至 `> threshold` 时自动解除标记（重新武装）；
 * - 余额不可用或阈值 `<= 0` 时保持原状态不误报。
 * @param {unknown} walletsOrResponse
 * @param {number} threshold
 * @param {Set<string> | Map<string, boolean> | string[]} [remindedCurrencies]
 */
export function evaluateBalanceThreshold(walletsOrResponse, threshold, remindedCurrencies) {
  const nextReminded = cloneCurrencySet(remindedCurrencies);
  const limit = parseFiniteNumber(threshold);
  if (limit === null || !(limit > 0)) {
    return {
      threshold: 0,
      triggered: [],
      rearmed: [],
      lowWallets: [],
      nextReminded,
      shouldAlert: false,
      reason: 'threshold_disabled',
    };
  }

  if (isPlainRecord(walletsOrResponse)) {
    if (walletsOrResponse.ok === false || walletsOrResponse.available === false) {
      return {
        threshold: limit,
        triggered: [],
        rearmed: [],
        lowWallets: [],
        nextReminded,
        shouldAlert: false,
        reason: String(walletsOrResponse.reason || 'balance_unavailable'),
      };
    }
  }

  const wallets = Array.isArray(walletsOrResponse)
    ? normalizeBalanceWallets(walletsOrResponse)
    : normalizeBalanceWallets(walletsOrResponse?.wallets ?? walletsOrResponse);

  if (wallets.length === 0) {
    return {
      threshold: limit,
      triggered: [],
      rearmed: [],
      lowWallets: [],
      nextReminded,
      shouldAlert: false,
      reason: 'balance_unavailable',
    };
  }

  const byCurrency = new Map();
  for (const wallet of wallets) {
    let group = byCurrency.get(wallet.currency);
    if (!group) {
      group = {
        currency: wallet.currency,
        lowestWallet: wallet,
        anyLow: wallet.totalBalance <= limit,
      };
      byCurrency.set(wallet.currency, group);
    } else {
      if (wallet.totalBalance < group.lowestWallet.totalBalance) {
        group.lowestWallet = wallet;
      }
      if (wallet.totalBalance <= limit) {
        group.anyLow = true;
      }
    }
  }

  const lowWallets = [];
  const triggered = [];
  const rearmed = [];

  for (const [currency, group] of byCurrency.entries()) {
    if (group.anyLow) {
      lowWallets.push(group.lowestWallet);
      if (!nextReminded.has(currency)) {
        triggered.push(group.lowestWallet);
        nextReminded.add(currency);
      }
    } else if (nextReminded.has(currency)) {
      rearmed.push(currency);
      nextReminded.delete(currency);
    }
  }

  return {
    threshold: limit,
    triggered,
    rearmed,
    lowWallets,
    nextReminded,
    shouldAlert: triggered.length > 0,
    reason: triggered.length > 0
      ? 'below_threshold'
      : (lowWallets.length > 0 ? 'already_reminded' : 'above_threshold'),
  };
}

/**
 * 创建实例隔离的 DSH 余额查询服务（默认 60s TTL 内存缓存）。
 * @param {object} ctx
 * @param {{ store?: object, ttlMs?: number, logger?: object }} [options]
 */
export function createBalanceService(ctx, { store, ttlMs = DEFAULT_BALANCE_TTL_MS, logger } = {}) {
  const effectiveTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0
    ? Number(ttlMs)
    : DEFAULT_BALANCE_TTL_MS;
  let cache = null;
  let cacheEpoch = 0;
  let latestRequestSeq = 0;
  let inFlight = null;

  const clearCache = () => {
    cache = null;
    cacheEpoch += 1;
    inFlight = null;
  };

  // Cordis 可以在每次取服务时生成不同的代理，不能用代理地址充当账号标识。
  // 稳定引用的替换同步失效，原生账号切换由 Host 订阅的生命周期事件失效。
  let provider;
  let stable = true;
  const account = () => {
    const next = getService(ctx, 'deepseekAccount');
    if (!next || !provider || (stable && next !== provider)) {
      if (provider !== next) clearCache();
      provider = next;
      stable = !next || next === getService(ctx, 'deepseekAccount');
    }
    return next;
  };

  const awaitWithAbort = (promise, signal) => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(createAbortError());
    return new Promise((resolveFn, rejectFn) => {
      const onAbort = () => {
        rejectFn(createAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolveFn(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          rejectFn(err);
        },
      );
    });
  };

  const getBalance = async (options = {}) => {
    const opts = isPlainRecord(options) ? options : {};
    const signal = opts.signal;
    if (signal?.aborted) {
      throw createAbortError();
    }

    const service = account();
    const forceRefresh = Boolean(opts.forceRefresh);
    const now = parseFiniteNumber(opts.nowMs) ?? Date.now();
    const threshold = readAlertThreshold(store);
    const locale = typeof opts.locale === 'string' && opts.locale.trim() ? opts.locale.trim() : 'zh-CN';

    if (!forceRefresh && cache && now >= cache.fetchedAt && now - cache.fetchedAt < effectiveTtlMs) {
      return {
        ok: true,
        available: true,
        wallets: cache.wallets.map((w) => ({ ...w })),
        reason: '',
        fetchedAt: cache.fetchedAt,
        threshold,
      };
    }

    const epoch = cacheEpoch;
    const current = () => {
      account();
      return epoch === cacheEpoch;
    };
    const obsolete = () => ({ ok: false, available: false, wallets: [], reason: 'account_changed', fetchedAt: now, threshold });
    if (!forceRefresh && inFlight && inFlight.epoch === cacheEpoch && inFlight.locale === locale) {
      const shared = await awaitWithAbort(inFlight.promise, signal);
      if (shared?.ok && !current()) return obsolete();
      return {
        ...shared,
        wallets: Array.isArray(shared.wallets) ? shared.wallets.map((w) => ({ ...w })) : [],
        threshold: readAlertThreshold(store),
      };
    }

    const reqSeq = ++latestRequestSeq;
    const reqEpoch = cacheEpoch;
    const clearCacheIfLatest = () => {
      if (forceRefresh && reqEpoch === cacheEpoch && reqSeq === latestRequestSeq) {
        cache = null;
        cacheEpoch += 1;
        if (inFlight && inFlight.epoch < cacheEpoch) {
          inFlight = null;
        }
      }
    };

    if (!service || typeof service.getBalance !== 'function') {
      clearCacheIfLatest();
      return {
        ok: false,
        available: false,
        wallets: [],
        reason: 'account_service_unavailable',
        fetchedAt: now,
        threshold,
      };
    }

    const executeFetch = async () => {
      let rawDetail;
      try {
        rawDetail = await service.getBalance({
          version: PLUGIN_VERSION,
          locale,
        });
      } catch (err) {
        if (err?.name === 'AbortError' || err?.code === USAGE_ERROR_CODES.CANCELLED) {
          throw err;
        }
        clearCacheIfLatest();
        const safeErr = redactTextForOutput(err instanceof Error ? err.message : String(err || 'unknown error'));
        logger?.warn?.(`[tiangong-balance] deepseekAccount.getBalance failed: ${safeErr}`);
        return {
          ok: false,
          available: false,
          wallets: [],
          reason: 'balance_query_failed',
          fetchedAt: now,
        };
      }

      if (!current()) return obsolete();
      if (!rawDetail) {
        clearCacheIfLatest();
        return {
          ok: false,
          available: false,
          wallets: [],
          reason: 'signed_out',
          fetchedAt: now,
        };
      }

      if (isPlainRecord(rawDetail)) {
        if (rawDetail.is_available === false || rawDetail.available === false || rawDetail.ok === false) {
          clearCacheIfLatest();
          const reason = typeof rawDetail.reason === 'string' && rawDetail.reason.trim()
            ? redactTextForOutput(rawDetail.reason).trim()
            : 'balance_unavailable';
          return {
            ok: false,
            available: false,
            wallets: [],
            reason,
            fetchedAt: now,
          };
        }
        if (typeof rawDetail.status === 'string' && rawDetail.status !== 'ready' && rawDetail.status !== 'ok') {
          clearCacheIfLatest();
          const reason = rawDetail.status === 'signed_out' ? 'signed_out' : 'balance_unavailable';
          return {
            ok: false,
            available: false,
            wallets: [],
            reason,
            fetchedAt: now,
          };
        }
      }

      const wallets = normalizeBalanceWallets(rawDetail);
      if (wallets.length === 0) {
        clearCacheIfLatest();
        return {
          ok: false,
          available: false,
          wallets: [],
          reason: 'no_valid_wallets',
          fetchedAt: now,
        };
      }

      if (reqEpoch === cacheEpoch && (!cache || (now >= cache.fetchedAt && reqSeq >= cache.seq))) {
        cache = {
          wallets: wallets.map((w) => ({ ...w })),
          fetchedAt: now,
          seq: reqSeq,
        };
      }

      return {
        ok: true,
        available: true,
        wallets: wallets.map((w) => ({ ...w })),
        reason: '',
        fetchedAt: now,
      };
    };

    const fetchPromise = executeFetch();
    const flightEntry = {
      promise: fetchPromise,
      epoch: reqEpoch,
      locale,
      seq: reqSeq,
    };
    inFlight = flightEntry;
    fetchPromise.finally(() => {
      if (inFlight === flightEntry) {
        inFlight = null;
      }
    }).catch(() => {});

    const settled = await awaitWithAbort(fetchPromise, signal);
    if (settled?.ok && !current()) return obsolete();
    return {
      ...settled,
      wallets: Array.isArray(settled.wallets) ? settled.wallets.map((w) => ({ ...w })) : [],
      threshold: readAlertThreshold(store),
    };
  };

  return {
    getBalance,
    clearCache,
    generation() { account(); return cacheEpoch; },
  };
}

function formatBalanceNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  if (Number.isInteger(num)) return String(num);
  return String(Number(num.toFixed(4)));
}

/**
 * 构造对齐 DSH 原生消息结构的只读冻结预算提醒消息。
 * @param {{ triggered?: Array<object>, threshold?: number }} evaluation
 * @param {{ threshold?: number }} [options]
 */
export function buildBalanceReminderMessage(evaluation, { threshold } = {}) {
  const triggered = Array.isArray(evaluation?.triggered) ? evaluation.triggered : [];
  if (triggered.length === 0) return null;

  const effectiveThreshold = parseFiniteNumber(threshold ?? evaluation?.threshold);
  const thresholdStr = effectiveThreshold !== null ? formatBalanceNumber(effectiveThreshold) : '0';
  const parts = triggered.map((w) => `${normalizeCurrency(w.currency)} 余额 ${formatBalanceNumber(w.totalBalance)}`);
  const rawText = `【天工预算提醒】${parts.join('；')} 已达到或低于告警阈值 ${thresholdStr}。新派工或长任务前建议确认账户余额；余额来源为宿主账号服务，若刚充值请忽略。`;
  const text = redactTextForOutput(rawText);
  const rawSummary = `天工预算提醒：${parts.join('；')} <= ${thresholdStr}`;
  const summary = Array.from(redactTextForOutput(rawSummary)).slice(0, MAX_SUMMARY_CHARS).join('');

  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([
      Object.freeze({
        type: 'text',
        text,
      }),
    ]),
    source: Object.freeze({
      kind: REMINDER_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary,
    }),
  });
}

function extractSessionObject(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.session && typeof source.session === 'object') return source.session;
  if (source.agent?.session && typeof source.agent.session === 'object') return source.agent.session;
  return null;
}

function extractSessionId(source) {
  const candidates = [
    typeof source === 'string' ? source : '',
    source?.sessionId,
    typeof source?.session === 'string' ? source.session : '',
    source?.session?.id,
    source?.session?.sessionId,
    source?.agent?.session?.id,
    source?.agent?.session?.sessionId,
    source?.agent?.sessionId,
    source?.conversationId,
    source?.agent?.conversationId,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, val, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

/**
 * 在 DSH Host 上挂载一次性低余额预算提醒（监听 `agent/pre-step`，严格 Fail-Open）。
 * 返回幂等 `dispose()`，卸载时注销监听并清空缓存与会话去重状态。
 * @param {object} ctx
 * @param {{ store?: object, balanceService?: object, logger?: object, maxEntries?: number }} [options]
 * @returns {() => void}
 */
export function installBalanceBudgetReminder(
  ctx,
  { store, balanceService, logger, maxEntries = MEMORY_LIMITS.maxSessionCacheEntries } = {},
) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-balance-reminder') : ctx?.logger);
  const activeBalanceService = balanceService && typeof balanceService.getBalance === 'function'
    ? balanceService
    : createBalanceService(ctx, { store, logger: activeLogger });
  const boundedMaxEntries = Number.isInteger(maxEntries) && maxEntries > 0
    ? maxEntries
    : MEMORY_LIMITS.maxSessionCacheEntries;

  let sessionObjMap = new WeakMap();
  const sessionIdMap = new Map();
  let disposed = false;

  const clearSessionState = () => {
    sessionObjMap = new WeakMap();
    sessionIdMap.clear();
  };

  const getSessionState = (source) => {
    const sessionObj = extractSessionObject(source);
    const sessionId = extractSessionId(source);

    if (sessionObj && sessionObjMap.has(sessionObj)) {
      const state = sessionObjMap.get(sessionObj);
      if (sessionId && !sessionIdMap.has(sessionId)) {
        const sessionRef = typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
        lruSet(sessionIdMap, sessionId, { state, sessionRef }, boundedMaxEntries);
      }
      return state;
    }

    if (sessionId && sessionIdMap.has(sessionId)) {
      const entry = lruGet(sessionIdMap, sessionId);
      if (entry?.state) {
        if (sessionObj) {
          sessionObjMap.set(sessionObj, entry.state);
        }
        return entry.state;
      }
    }

    const fresh = {
      remindedCurrencies: new Set(),
    };
    if (sessionObj) {
      sessionObjMap.set(sessionObj, fresh);
    }
    if (sessionId) {
      const sessionRef = sessionObj && typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
      lruSet(sessionIdMap, sessionId, { state: fresh, sessionRef }, boundedMaxEntries);
    }
    return fresh;
  };

  if (typeof ctx?.on !== 'function') {
    const noopDispose = () => {
      if (disposed) return;
      disposed = true;
      clearSessionState();
      try {
        activeBalanceService?.clearCache?.();
      } catch {
        // ignore cleanup error
      }
    };
    noopDispose.clearSessionState = clearSessionState;
    return noopDispose;
  }

  const onPreStep = async (payload, next) => {
    const decision = typeof next === 'function' ? await next() : undefined;
    if (
      disposed
      || payload?.signal?.aborted
      || !decision
      || typeof decision !== 'object'
      || decision.kind === 'reject'
      || decision.kind === 'deny'
      || decision.kind === 'cancel'
    ) {
      return decision;
    }

    try {
      const threshold = readAlertThreshold(store);
      if (!(threshold > 0)) {
        return decision;
      }

      const generation = activeBalanceService.generation?.();
      const res = await activeBalanceService.getBalance({ signal: payload?.signal });
      if (
        disposed
        || payload?.signal?.aborted
        || !res
        || res.ok !== true
        || res.available !== true
        || !Array.isArray(res.wallets)
        || res.wallets.length === 0
      ) {
        return decision;
      }

      if (generation !== activeBalanceService.generation?.()) return decision;
      const sessionState = getSessionState(payload);
      if (sessionState.generation !== generation) {
        sessionState.remindedCurrencies.clear();
        sessionState.generation = generation;
      }
      const evaluation = evaluateBalanceThreshold(res.wallets, threshold, sessionState.remindedCurrencies);

      for (const currency of evaluation.rearmed) {
        sessionState.remindedCurrencies.delete(currency);
      }

      if (!evaluation.shouldAlert) {
        return decision;
      }

      const noticeMsg = buildBalanceReminderMessage(evaluation, { threshold });
      if (!noticeMsg) {
        return decision;
      }

      for (const wallet of evaluation.triggered) {
        sessionState.remindedCurrencies.add(wallet.currency);
      }

      const existingMessages = Array.isArray(decision.messages) ? decision.messages : [];
      return {
        ...decision,
        messages: [...existingMessages, noticeMsg],
      };
    } catch (err) {
      const safeMsg = redactTextForOutput(err instanceof Error ? err.message : String(err || 'unknown error'));
      activeLogger?.warn?.(`[tiangong-balance-reminder] agent/pre-step Fail-Open: ${safeMsg}`);
      return decision;
    }
  };

  const unsubscribers = [];
  const off = ctx.on('agent/pre-step', onPreStep);
  unsubscribers.push(() => {
    if (typeof off === 'function') {
      off();
    } else if (typeof off?.dispose === 'function') {
      off.dispose();
    } else if (typeof ctx?.off === 'function') {
      ctx.off('agent/pre-step', onPreStep);
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    while (unsubscribers.length > 0) {
      const fn = unsubscribers.pop();
      try {
        fn();
      } catch {
        // 卸载清理尽力而为
      }
    }
    clearSessionState();
    try {
      activeBalanceService?.clearCache?.();
    } catch {
      // ignore cache clear error
    }
  };
  dispose.clearSessionState = clearSessionState;

  return dispose;
}
