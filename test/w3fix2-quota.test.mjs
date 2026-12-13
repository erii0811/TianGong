import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sampleQuotaOnce } from '../src/core/quota-sampler.mjs';
import { readQuotaSamples, readQuotaHistory } from '../src/core/antigravity-db.mjs';
import { migrateLegacyQuotaStoreIfNeeded } from '../src/core/quota-store.mjs';
import { automaticGate, schedulerSettings } from '../src/core/evolution-scheduler-gates.mjs';
import { triggerSemanticEvolveSession } from '../src/core/evolution-engine.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';

const MINUTE = 60_000;

function fixture(t, json) {
  const root = mkdtempSync(join(tmpdir(), 'tg-quota-gap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sub = name => mkdirSync(join(root, name), { recursive: true });
  const now = Date.now();
  const dataDir = sub('data'), workspaceRoot = sub('workspace');
  const ctx = { dataDir, appDataDir: sub('app'), now };
  if (json) ctx.quotaSamplesPath = join(dataDir, 'quota-samples.json');
  const put = (five, week, age, { mode, email = 'example@example.test', byok = false, reset } = {}) => {
    const buckets = [
      { bucketId: 'gemini-5h', remainingFraction: five, resetTime: reset ?? now + 300 * MINUTE },
      { bucketId: 'gemini-weekly', remainingFraction: week, resetTime: now + 7 * 1440 * MINUTE }
    ].filter(b => b.remainingFraction !== null);
    return sampleQuotaOnce({
      ...ctx, now: now - age, accountEmail: email, lsAddress: 'localhost:54321', csrfToken: 'fixture',
      fetcher: async () => {
        if (mode === 'timeout') throw new Error('合成超时');
        const body = mode === 'empty' ? {} : { groups: [{ displayName: 'Gemini', buckets }], isUsingLocalGeminiApiKey: byok };
        return { ok: true, status: 200, json: async () => body };
      }
    });
  };
  const tool = (name = 'invoke_subagent', lastUserInput = '核验', at = now) => dispatchHookEvent('PreToolUse', {
    conversationId: 'ordinary', workspacePaths: [workspaceRoot], lastUserInput,
    toolCall: { name, args: { TypeName: 'research', Model: 'flash', Prompt: '核验', CommandLine: 'node --version' } }
  }, { ...ctx, now: at }).decision;
  // 不提供会话服务凭据。通过配额检查时入口应继续到 LS_UNAVAILABLE。
  const manual = async () => (await triggerSemanticEvolveSession({ ...ctx, workspaceRoot, env: {} })).code;
  const guard = (at = now) => readQuotaSamples({ ...ctx, now: at, forProtection: true });
  const auto = () => automaticGate(ctx, schedulerSettings(dataDir), now);
  return { ctx, now, put, tool, manual, guard, auto };
}

for (const json of [false, true]) {
  const label = json ? 'JSON' : '热库';
  for (const mode of ['timeout', 'empty', 'partial', 'invalid']) {
    test(label + ' 周额度触线后' + mode + '，新派与手动入口继续保护，自动入口必须等完整采样', async t => {
      const f = fixture(t, json);
      await f.put(0.8, 0.01, 90_000);
      assert.equal(f.tool(), 'deny');
      await f.put(0.8, mode === 'invalid' ? 1.2 : null, 30_000, { mode });
      assert.equal(f.auto(), 'quota_unknown');
      assert.equal(readQuotaSamples(f.ctx).weekly, null);
      assert.deepEqual([f.tool(), await f.manual()], ['deny', 'LOW_QUOTA']);
      assert.equal(f.tool('run_command'), 'allow');
      assert.equal(f.tool('invoke_subagent', '#continue'), 'allow');
      await f.put(0.8, 0.8, 0);
      assert.equal(f.tool(), 'allow');
      assert.equal(await f.manual(), 'LS_UNAVAILABLE');
    });
  }

  for (const [key, bucketId, high, low] of [
    ['fiveHour', 'gemini-5h', 0.0503, 0.0499], ['weekly', 'gemini-weekly', 0.0203, 0.0199]
  ]) {
    test(label + ' ' + key + ' 微幅触线后连续缺报与迟到，按原始余额和原时刻保护', async t => {
      const f = fixture(t, json);
      const put = (v, age) => key === 'fiveHour' ? f.put(v, 0.8, age) : f.put(0.8, v, age);
      await put(high, 5 * MINUTE);
      await put(low, 4 * MINUTE);
      await put(null, 3 * MINUTE);
      await f.put(0.8, 0.8, MINUTE, { mode: 'timeout' });
      await put(0.8, 2 * MINUTE);
      const entry = f.guard()[key];
      assert.equal(entry?.fraction, low);
      assert.equal(entry.lastAt, f.now - 4 * MINUTE);
      const [cycle] = readQuotaHistory({ ...f.ctx, bucketId }).cycles;
      assert.equal(cycle.fraction, high);
      assert.equal(f.auto(), 'quota_unknown');
      assert.equal(f.tool('run_workflow'), 'deny');
      assert.equal(await f.manual(), 'LOW_QUOTA');
      assert.equal(f.tool('run_workflow', '核验', f.now + 6 * MINUTE), 'deny');
      assert.equal(f.tool('run_workflow', '核验', f.now + 6 * MINUTE + 1), 'allow');
      await put(high, 0);
      assert.equal(f.tool('run_workflow'), 'allow');
      assert.equal(await f.manual(), 'LS_UNAVAILABLE');
    });
  }

  test(label + ' 五小时低额遇超时，保护不跨重置、切号或 BYOK', async t => {
    const f = fixture(t, json);
    await f.put(0.8, 0.8, 6 * MINUTE, { mode: 'timeout' });
    assert.equal(f.tool(), 'allow');
    await f.put(0.01, 0.8, 5 * MINUTE, { reset: f.now + 1 });
    await f.put(0.8, 0.8, 4 * MINUTE, { mode: 'timeout' });
    assert.equal(f.tool(), 'deny');
    assert.equal(f.tool('invoke_subagent', '核验', f.now + 1), 'allow');
    await f.put(0.8, 0.8, 3 * MINUTE, { mode: 'empty', email: 'second@example.test' });
    assert.equal(f.tool(), 'allow');
    await f.put(0.01, 0.8, 2 * MINUTE, { byok: true });
    await f.put(null, 0.8, MINUTE, { byok: true });
    assert.equal(f.guard().fiveHour?.fraction, 0.01);
    assert.equal(f.tool(), 'allow');
    assert.equal(await f.manual(), 'LS_UNAVAILABLE');
    assert.equal(f.auto(), 'quota_unknown');
  });

  test(label + ' 已过期的高额报文不能替换当前周期的低额，新的有效周期恢复正常', async t => {
    const f = fixture(t, json);
    await f.put(0.01, 0.8, 3 * MINUTE);
    await f.put(0.8, 0.8, 2 * MINUTE, { reset: f.now - 4 * MINUTE });
    assert.equal(f.auto(), 'quota_unknown');
    assert.equal(f.tool(), 'deny');
    assert.equal(f.guard().fiveHour.lastAt, f.now - 3 * MINUTE);
    await f.put(0.8, 0.8, MINUTE, { reset: f.now + 600 * MINUTE });
    assert.equal(f.tool(), 'allow');
    await f.put(null, 0.8, 0);
    assert.equal(f.tool(), 'allow');
    assert.equal(f.auto(), 'quota_unknown');
  });
}

test('缺报期间迁移旧 JSON，保护读数与自动判空分别保留', async t => {
  const f = fixture(t, true);
  await f.put(0.8, 0.0203, 3 * MINUTE);
  await f.put(0.8, 0.0199, 2 * MINUTE);
  await f.put(0.8, null, MINUTE);
  const path = f.ctx.quotaSamplesPath, before = readFileSync(path);
  delete f.ctx.quotaSamplesPath;
  assert.equal(migrateLegacyQuotaStoreIfNeeded(f.ctx).importedCycles, 2);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(f.auto(), 'quota_unknown');
  assert.equal(f.guard().weekly?.fraction, 0.0199);
  assert.equal(f.tool(), 'deny');
});
