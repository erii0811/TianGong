import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBalanceService, installBalanceBudgetReminder } from '../src/dsh/usage/balance.mjs';

const wallet = totalBalance => ({ wallets: [{ currency: 'CNY', totalBalance }] });
const account = value => ({ getBalance: async () => wallet(value) });
const store = { getSettings: () => ({ usage: { balanceAlertThreshold: 100 } }) };

test('余额缓存随账号替换、服务卸载与在途响应失效', async () => {
  let provider = account(11);
  const service = createBalanceService({ get: () => provider }, { store });
  assert.equal((await service.getBalance()).wallets[0].totalBalance, 11);
  provider = account(88);
  assert.equal((await service.getBalance()).wallets[0].totalBalance, 88);
  provider = null;
  assert.deepEqual((await service.getBalance()).wallets, []);
  for (const clear of [false, true]) {
    const { promise, resolve } = Promise.withResolvers();
    provider = { getBalance: () => promise };
    const slow = [service.getBalance(), service.getBalance()];
    if (clear) service.clearCache();
    else provider = account(55);
    resolve(wallet(42));
    for (const result of await Promise.all(slow)) assert.deepEqual(result.wallets, []);
  }
});

test('同一会话切换账号后低余额提醒重新计算', async () => {
  const ctx = { deepseekAccount: account(11), on(name, hook) { this.hook = hook; return () => {}; } };
  const dispose = installBalanceBudgetReminder(ctx, { store });
  try {
    const payload = { session: { id: 't' } };
    const run = async () => (await ctx.hook(payload, () => ({ kind: 'accept', messages: [] }))).messages.length;
    assert.equal(await run(), 1);
    assert.equal(await run(), 0);
    ctx.deepseekAccount = account(25);
    assert.equal(await run(), 1);
  } finally { dispose(); }
});

test('缓存命中与提醒交付之间切换账号不会借用新代次发旧提醒', async () => {
  const ctx = { deepseekAccount: account(11), on(_, hook) { this.hook = hook; return () => {}; } };
  const balanceService = createBalanceService(ctx, { store });
  const dispose = installBalanceBudgetReminder(ctx, { store, balanceService });
  try {
    await balanceService.getBalance();
    const payload = { session: { id: 'test' } };
    const run = () => ctx.hook(payload, () => ({ kind: 'accept', messages: [] }));
    const first = run();
    queueMicrotask(() => {
      ctx.deepseekAccount.getBalance = account(25).getBalance;
      balanceService.clearCache();
    });
    assert.equal((await first).messages.length, 0);
    assert.equal((await run()).messages.length, 1);
    assert.equal((await run()).messages.length, 0);
  } finally { dispose(); }
});
