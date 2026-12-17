import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readQuotaHistory, readQuotaSamples } from '../src/core/antigravity-db.mjs';
import { automaticGate, schedulerSettings } from '../src/core/evolution-scheduler-gates.mjs';
import { MCP_FALLBACK_MIN_INTERVAL_MS, readAccountTimeline, sampleQuotaOnce } from '../src/core/quota-sampler.mjs';
import { getQuotaHotDbPath, migrateLegacyQuotaStoreIfNeeded } from '../src/core/quota-store.mjs';

const A = 'alpha@example.test', B = 'beta@example.test';

function fixture(t, json) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-order-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.now();
  const appDataDir = mkdirSync(join(dataDir, 'app'), { recursive: true });
  const ctx = { dataDir, appDataDir, now };
  if (json) ctx.quotaSamplesPath = join(dataDir, 'quota-samples.json');
  const host = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    host.exec("CREATE TABLE conversation_summaries(killed INTEGER,status TEXT,not_fully_idle INTEGER);" +
      "INSERT INTO conversation_summaries VALUES (0,'CASCADE_RUN_STATUS_IDLE',0)");
  } finally { host.close(); }
  const sample = (email, fraction, age, pause) => sampleQuotaOnce({
    ...ctx, now: now - age, resolveAccountEmail: true, minIntervalMs: pause ? MCP_FALLBACK_MIN_INTERVAL_MS : 0,
    csrfToken: 'fixture', lsAddress: 'localhost:54321',
    fetcher: async url => {
      if (!email) throw new Error('合成超时');
      if (url.endsWith('/GetUserStatus')) {
        if (pause) await pause();
        return { ok: true, json: async () => ({ userStatus: { email, isUsingLocalGeminiApiKey: Boolean(pause) } }) };
      }
      const buckets = [
        { bucketId: 'gemini-5h', remainingFraction: fraction, resetTime: now + 18_000_000 },
        { bucketId: 'gemini-weekly', remainingFraction: fraction, resetTime: now + 604_800_000 }
      ];
      return { ok: true, json: async () => fraction === null ? {} : { groups: [{ displayName: 'Gemini', buckets }] } };
    }
  });
  const gate = () => automaticGate(ctx, schedulerSettings(dataDir), now);
  const trace = () => readAccountTimeline(ctx).map(item => item.email === A ? 'A' : 'B');
  const state = () => {
    const live = readQuotaSamples({ ...ctx, forProtection: true });
    const history = readQuotaHistory({ ...ctx, includeCheckpoints: true }).cycles;
    return [gate(), live.fiveHour?.fraction, live.weekly?.fraction, live.byok.active, trace(),
      history.map(row => [row.active, row.lastAt, row.checkpoints])];
  };
  // 在 GetUserStatus 返回前暂停首个采样器，等另一个采样器写完再放行。
  async function overlap(fraction, age, write) {
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    const slow = sample(A, fraction, age, () => { pending.resolve(); return release.promise; });
    await pending.promise;
    try { await write(); } finally { release.resolve(); }
    return slow;
  }
  return { ctx, sample, gate, trace, state, overlap };
}

for (const json of [false, true]) {
  const label = json ? 'JSON' : '热库';
  for (const [name, first, late, latest, age] of [
    ['缺报后迟到高值', 0.01, 0.8, null, 1200],
    ['缺报后迟到低值', 0.01, 0.008, null, 1200],
    ['同毫秒切号后新值无效', 0.75, 0.74, 1.2, 600],
    ['同毫秒切号后新值触线', 0.75, 0.74, 0.01, 600]
  ]) {
    test(label + ' ' + name + '，账号、BYOK、余额和历史只采纳后发的请求', async t => {
      const f = fixture(t, json);
      await f.sample(A, first, 120_000);
      let before;
      const result = await f.overlap(late, age, async () => {
        await f.sample(B, latest, 600);
        before = f.state();
      });
      assert.equal(before[0], latest === 0.01 ? 'low_quota' : 'quota_unknown');
      assert.deepEqual(f.state(), before);
      assert.deepEqual(f.trace(), ['A', 'B']);
      assert.equal(result.skipped, true);
      assert.equal(result.accountEmail === B, true);
      await f.sample(B, 0.75, 400);
      assert.equal(f.gate(), '');
      await f.sample(A, 0.01, 200);
      assert.equal(f.gate(), 'low_quota');
      assert.deepEqual(f.trace(), ['A', 'B', 'A']);
    });
  }

  test(label + ' 空库的另一个进程同毫秒先提交缺报后退出，仍须拒收迟到包', async t => {
    const f = fixture(t, json);
    await f.overlap(0.8, 600, () => {
      const url = new URL('../src/core/quota-sampler.mjs', import.meta.url);
      const opts = { ...f.ctx, missingResponse: true, now: f.ctx.now - 600 };
      execFileSync(process.execPath, ['--input-type=module', '-e',
        `import { mergeAndSaveQuotaSamples } from ${JSON.stringify(url.href)}; mergeAndSaveQuotaSamples([], JSON.parse(process.argv[1]));`,
        JSON.stringify(opts)], { windowsHide: true });
    });
    assert.equal(f.gate(), 'quota_unknown');
    assert.deepEqual(f.trace(), []);
    assert.deepEqual(f.state().at(-1), []);
    await f.sample(B, 0.8, 0);
    assert.equal(f.gate(), '');
  });

  test(label + ' 满额空转周期被清除后再次超时，早于超时的缺报也不能改写身份', async t => {
    const f = fixture(t, json);
    await f.sample(A, 1, 120_000);
    await f.sample(B, null, 2000);
    await f.sample('', null, 600);
    await f.sample(A, null, 1200);
    assert.deepEqual(f.trace(), ['A', 'B']);
    assert.equal(f.gate(), 'quota_unknown');
    assert.deepEqual(f.state().at(-1), []);
  });
}

test('切号后没有活跃额度的 JSON 迁入热库，保留拒绝迟到包的依据和原件', async t => {
  const f = fixture(t, true);
  await f.sample(A, 0.75, 120_000);
  await f.sample(B, null, 600);
  const file = f.ctx.quotaSamplesPath, original = readFileSync(file);
  delete f.ctx.quotaSamplesPath;
  assert.equal(migrateLegacyQuotaStoreIfNeeded(f.ctx).importedCycles, 2);
  await f.sample(A, 0.74, 1200);
  assert.equal(f.gate(), 'quota_unknown');
  assert.deepEqual(f.trace(), ['A', 'B']);
  assert.deepEqual(readFileSync(file), original);
});

test('热库余额提交中断，账号和请求顺序随同回滚，已提交的缺报仍拦住旧响应', async t => {
  const f = fixture(t, false);
  await f.sample(A, 0.75, 120_000);
  await f.sample(B, null, 1200);
  const db = new DatabaseSync(getQuotaHotDbPath(f.ctx));
  try {
    db.exec("CREATE TRIGGER abort_live BEFORE INSERT ON schema_meta WHEN NEW.key='live_gemini-weekly' " +
      "BEGIN SELECT RAISE(ABORT,'合成中断'); END;");
    assert.equal((await f.sample(A, 0.74, 300)).ok, false);
    db.exec('DROP TRIGGER abort_live');
  } finally { db.close(); }
  await f.sample(A, 0.74, 1800);
  assert.deepEqual(f.trace(), ['A', 'B']);
  assert.equal(f.gate(), 'quota_unknown');
  await f.sample(B, 0.8, 600);
  assert.equal(f.gate(), '');
});

test('额度 JSON 无法解析时，不能当空库覆盖，也不向采样结果回显原文', async t => {
  const f = fixture(t, true);
  const original = '[无法读取的合成记录';
  writeFileSync(f.ctx.quotaSamplesPath, original);
  const failed = await f.sample(A, 0.74, 1200);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason.includes('合成记录'), false);
  assert.equal(readFileSync(f.ctx.quotaSamplesPath, 'utf8'), original);
  assert.deepEqual(f.trace(), []);
});
