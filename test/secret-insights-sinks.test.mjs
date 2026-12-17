import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';
import { getSearchFtsDbPath, indexSessionsBatch, searchSessions } from '../src/core/session-search-fts.mjs';
import { getContextLedgerPath, scanContextLedgerOnce } from '../src/core/context-ledger.mjs';
import { getCacheStatsPath, scanCacheTelemetryOnce } from '../src/core/cache-monitor.mjs';
import { getModelCatalogCachePath, maybeUpdateModelCatalog } from '../src/core/model-catalog-cache.mjs';
import { findPrefixChangeBetween, getPrefixFingerprintPath, scanPrefixFingerprintsOnce } from '../src/core/prefix-fingerprint.mjs';
import { getUpdateStatePath, reconcileReleaseNotesState, runUpdateCheck } from '../src/core/updater.mjs';
import { mergeAndSaveQuotaSamples, parseQuotaSummaryResponse } from '../src/core/quota-sampler.mjs';
import { getQuotaHotDbPath, recordByokStateInStore, runQuotaSamplerTransaction } from '../src/core/quota-store.mjs';
import { recordByokStateJsonFile } from '../src/core/host-byok.mjs';
import { getPricingCachePath, parseModelsDevCatalog, readPricingCache } from '../src/core/pricing-store.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';

const password = 'Y9g4!NqT57';
const sql = 'sqlcmd -S . -P ' + password;
const token = 'ghp_' + 'W8y4D2r9V1k5P6n3T7a8C9w2G1z4Q3d5K6p8';
const other = 'ghp_' + 'D6a3C8o4K9i7R3j2S1u4M5t9B6z7X8w2V4e5';
const crossLimit = limit => 'a'.repeat(limit - 16) + ' ' + token;

// 连同改过大小写、被截断的前后缀一起核对。
function checkClean(value) {
  const text = (Buffer.isBuffer(value) ? value.toString() : JSON.stringify(value)).toLowerCase();
  for (const raw of [password, token, other]) {
    for (let i = 0; i + 8 <= raw.length; i++) {
      assert.ok(!text.includes(raw.slice(i, i + 8).toLowerCase()), '不应留下凭据或连续八字残片');
    }
  }
}

function save(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'tg-insights-'));
  const dataDir = join(home, 'data');
  const appDataDir = join(home, 'agy');
  const workspaceRoot = join(home, 'ws');
  const pluginRoot = join(home, 'plugin');
  const portFile = join(home, 'absent-port');
  const env = {
    HOME: home, USERPROFILE: home, PLUGIN_DATA: dataDir,
    APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    TIANGONG_HOME: join(home, 'tg'), CLAUDE_CONFIG_DIR: join(home, 'no-claude'),
    ANTIGRAVITY_CDP_PORT_FILE: portFile, TIANGONG_SIDECAR_NO_AUTOSTART: '1'
  };
  for (const name of ['BG_UPDATER', 'CACHE_MONITOR', 'CONTEXT_LEDGER', 'EVOLUTION', 'PRICING_SYNC',
    'PRODUCT_MIGRATION', 'QUOTA_SAMPLER', 'REMINDER_ENGINE', 'SESSION_SEARCH']) {
    env['TIANGONG_DISABLE_' + name] = '1';
  }
  const previous = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^ANTIGRAVITY_/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) delete process.env[key];
    Object.assign(process.env, previous);
    rmSync(home, { recursive: true, force: true });
  });
  for (const dir of [workspaceRoot, pluginRoot, join(appDataDir, 'conversations')]) mkdirSync(dir, { recursive: true });
  save(join(dataDir, 'settings.json'), { modules: { devServers: { autoEnableCdp: false } } });
  return {
    dataDir, appDataDir, workspaceRoot, pluginRoot, home, portFile, env,
    configRoot: join(home, 'config'), now: Date.now(),
    transcript: join(appDataDir, 'brain', 'sample', '.system_generated', 'logs', 'transcript.jsonl')
  };
}

function withDb(path, fn) {
  const db = new DatabaseSync(path);
  try { fn(db); } finally { db.close(); }
}

test('全文检索在工作区规范化、工具参数提取和搜索摘要前去除凭据', async t => {
  const ctx = fixture(t);
  const cwd = join(ctx.workspaceRoot, token);
  mkdirSync(cwd);
  const rows = [
    { type: 'USER_INPUT', title: crossLimit(200), cwd, content: 'keyword ' + sql },
    { type: 'PLANNER_RESPONSE', tool_calls: [
      { name: 'run_command', args: JSON.stringify({ CommandLine: sql, Cwd: cwd }) },
      { name: 'edit', args: { Arguments: { TargetFile: join(cwd, 'example.js') } } }
    ] },
    { type: 'ERROR_MESSAGE', content: 'keyword', error: { dbPassword: password } }
  ];
  save(ctx.transcript, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.equal((await indexSessionsBatch(ctx)).indexedDocs, 3);
  const path = getSearchFtsDbPath(ctx);
  withDb(path, db => {
    checkClean(db.prepare('SELECT * FROM search_docs').all());
    checkClean(db.prepare('SELECT * FROM docs_fts').all());
  });
  checkClean(readFileSync(path));
  const results = searchSessions({ query: 'keyword', workspaceRoot: cwd }, ctx);
  assert.equal(results.total, 2);
  checkClean(results);
  assert.equal(searchSessions({ query: password }, ctx).total, 0);
  assert.ok(readFileSync(ctx.transcript, 'utf8').includes(token));
});

test('旧索引回显从完整安全文本生成高亮，兼顾 FTS 与 LIKE', async t => {
  const ctx = fixture(t);
  save(ctx.transcript, JSON.stringify({ type: 'USER_INPUT', content: 'keyword' }) + '\n');
  assert.equal((await indexSessionsBatch(ctx)).indexedDocs, 1);
  withDb(getSearchFtsDbPath(ctx), db => {
    db.prepare('UPDATE search_docs SET body=?, title=?, file_paths=?').run('keyword ' + sql, token, other);
  });
  for (const query of ['keyword', 'ke']) {
    const res = searchSessions({ query }, ctx);
    assert.equal(res.total, 1);
    assert.ok(res.items[0].highlight.length);
    checkClean(res);
  }
});

function seedLedger(ctx) {
  const { appDataDir, workspaceRoot, now, transcript } = ctx;
  withDb(join(appDataDir, 'conversation_summaries.db'), db => {
    db.exec('CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time, agent_name)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run('sample', '', '预览 ' + sql, JSON.stringify([workspaceRoot]), new Date(now).toISOString(), token);
  });
  withDb(join(appDataDir, 'conversations', 'sample.db'), db => {
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type, status, has_subtrajectory, metadata, error_details, step_payload, step_format)');
    for (const [idx, modelName] of [token, other, 'gemini-2.5-pro'].entries()) {
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(idx,
        buildGenMetadataBlob({ modelName, stepIndex: idx, inputTokens: 1000, outputTokens: 100 }));
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, 0, ?, NULL, NULL, ?)').run(
        idx, 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', 'CORTEX_STEP_STATUS_DONE', buildStepMetadataBlob(now - 3000 + idx), 'proto');
    }
  });
  const rows = [
    { type: 'USER_INPUT', content: '<USER_REQUEST>\n' + crossLimit(160) + ' 后续正常消息需要按原有长度截断\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: token + ' --help' } }] }
  ];
  save(transcript, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

test('洞察台账的预览、最近消息、命令与模型按原文检查，保留调用和正常模型归类', t => {
  const ctx = fixture(t);
  seedLedger(ctx);
  assert.equal(scanContextLedgerOnce(ctx).ok, true);
  const file = getContextLedgerPath(ctx.dataDir);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  const conv = state.conversations.sample;
  assert.match(conv.title, /预览/);
  assert.equal(conv.totalInputTokens, 3000);
  assert.equal(Object.keys(conv.byModel).length, 3);
  assert.match(conv.model, /gemini/);
  assert.equal(conv.lastUserMessage.length, 160);
  checkClean(state);
});

test('缓存监测在模型名转小写前区分不同的敏感标识', t => {
  const ctx = fixture(t);
  seedLedger(ctx);
  assert.equal(scanCacheTelemetryOnce(ctx).ok, true);
  const state = JSON.parse(readFileSync(getCacheStatsPath(ctx.dataDir), 'utf8'));
  assert.equal(Object.keys(state.conversations.sample.models).length, 3);
  checkClean(state);
});

test('模型目录标签先检查再限长，正常标识和努力级别保留', t => {
  const ctx = fixture(t);
  const models = [{ id: 'gemini-5-alpha', label: crossLimit(128), efforts: ['high'] }];
  assert.ok(maybeUpdateModelCatalog(models, { ...ctx, source: sql }).updated);
  const state = JSON.parse(readFileSync(getModelCatalogCachePath(ctx), 'utf8'));
  assert.equal(state.models[0].id, 'gemini-5-alpha');
  assert.deepEqual(state.models[0].efforts, ['high']);
  assert.ok(state.models[0].label.length <= 128);
  checkClean(state);
});

test('前缀文件名只留安全展示和独立键，仍能检测修改及删除', t => {
  const ctx = fixture(t);
  const rule = name => join(ctx.workspaceRoot, '.agents', 'rules', name + '.md');
  save(rule(token), '内容');
  save(rule(other), '内容');
  const initial = scanPrefixFingerprintsOnce(ctx);
  assert.equal(initial.ok, true);
  assert.equal(initial.breakdown.byKind.rule.count, 2);
  save(rule(token), '更新内容');
  rmSync(rule(other));
  const next = scanPrefixFingerprintsOnce({ ...ctx, now: ctx.now + 2000 });
  assert.deepEqual(next.newChanges.map(x => x.changeType).sort(), ['modified', 'removed']);
  assert.equal(findPrefixChangeBetween(ctx.now, ctx.now + 2000, ctx).length, 2);
  checkClean([initial, next]);
  checkClean(readFileSync(getPrefixFingerprintPath(ctx.dataDir)));
});

test('本地更新说明、在线发布说明和异常在限长前检查', async t => {
  const ctx = fixture(t);
  save(join(ctx.pluginRoot, 'CHANGELOG.md'), '## v0.2.0（新版本）\n\n- 已更新 ' + sql);
  reconcileReleaseNotesState({ ...ctx, currentVersion: '0.1.0' });
  const local = reconcileReleaseNotesState({ ...ctx, currentVersion: '0.2.0' });
  assert.match(local.pendingReleaseNotes.notes, /已更新/);
  const remote = await runUpdateCheck({
    ...ctx, currentVersion: '0.2.0',
    fetcher: async () => Response.json({ tag_name: 'v0.3.0', body: crossLimit(6000) })
  });
  assert.equal(remote.result.status, 'available');
  assert.ok(remote.result.notes.length <= 6000);
  const failure = await runUpdateCheck({
    ...ctx, currentVersion: '0.2.0', fetcher: async () => { throw new Error(crossLimit(240)); }
  });
  assert.equal(failure.result.status, 'failed');
  checkClean([local, remote, failure]);
  checkClean(readFileSync(getUpdateStatePath(ctx.dataDir)));
});

test('外部价格表与旧缓存剔除带凭据的模型、提供方及别名，保留正常单价', t => {
  const ctx = fixture(t);
  const cost = { input: 1, output: 10 };
  const rates = parseModelsDevCatalog({
    [other]: { models: { hidden: { cost } } },
    vendor: { models: { ok: { cost }, [token]: { cost }, alias: { cost, canonical_model_id: other } } }
  });
  save(getPricingCachePath(ctx.dataDir), { rates: [{ model: token, input: 1, cache: 1, output: 10 }] });
  checkClean([rates, readPricingCache(ctx)]);
  assert.deepEqual(rates.map(rate => rate.model), ['ok']);
  assert.equal(rates[0].output, 10);
});

test('额度分组、BYOK 来源和旧样本写入 JSON 及 SQLite 时去除凭据', t => {
  const ctx = fixture(t);
  const rows = parseQuotaSummaryResponse({ groups: [{
    displayName: sql, buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.5, resetTime: new Date(ctx.now + 500000).toISOString() }]
  }] }, ctx);
  assert.equal(rows.length, 1);
  const quotaSamplesPath = join(ctx.dataDir, 'quota-samples.json');
  const json = mergeAndSaveQuotaSamples(rows, { ...ctx, quotaSamplesPath });
  assert.equal(json.records[0].id, 'tiangong::gemini-5h');
  mergeAndSaveQuotaSamples(rows, ctx);
  recordByokStateInStore(true, { ...ctx, source: other });
  const dbPath = getQuotaHotDbPath(ctx);
  withDb(dbPath, db => {
    const entries = db.prepare('SELECT * FROM quota_cycles').all();
    assert.equal(entries.length, 1);
    checkClean(entries);
    checkClean(db.prepare('SELECT * FROM byok_timeline').all());
  });
  checkClean(readFileSync(quotaSamplesPath));
  checkClean(readFileSync(dbPath));
  checkClean(rows);
});

test('额度周期标识有凭据时回滚同批时间线和合法记录', t => {
  const ctx = fixture(t);
  const row = { id: 'demo::gemini-5h', cycleKey: 'stable', group: 'Gemini Models', fraction: 0.8 };
  runQuotaSamplerTransaction(ctx, () => ({ upserts: [row] }));
  assert.throws(() => runQuotaSamplerTransaction(ctx, ({ recordByokState }) => {
    recordByokState(true, 'local');
    return { upserts: [{ ...row, fraction: 0.5 }, { ...row, cycleKey: token }] };
  }), /额度标识/);
  withDb(getQuotaHotDbPath(ctx), db => {
    assert.deepEqual(db.prepare('SELECT fraction FROM quota_cycles').all().map(x => x.fraction), [0.8]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM byok_timeline').get().n, 0);
  });
});

test('BYOK 时间线在切换时保留布尔状态，不抄回旧来源的凭据', t => {
  const ctx = fixture(t);
  const path = join(ctx.dataDir, 'byok-state.json');
  save(path, { state: { active: false, source: token }, timeline: [{ active: false, sinceMs: 0, source: sql }] });
  const res = recordByokStateJsonFile(path, true, { source: other });
  assert.deepEqual(res.timeline.map(x => x.active), [false, true]);
  checkClean(res);
  checkClean(readFileSync(path));
});

function offlineBridge(ctx, t) {
  const supervisor = createServerSupervisor(ctx);
  t.after(() => supervisor.dispose());
  // 不启动轮询和服务进程，只调用桥接器的进程内分派。
  return createCdpBridge({ ...ctx, supervisor });
}

test('诊断导出先识别事件与配置凭据，再做原有路径和授权信息遮蔽', async t => {
  const ctx = fixture(t);
  const bridge = offlineBridge(ctx, t);
  save(join(ctx.dataDir, 'events.jsonl'), JSON.stringify({
    id: 'event', event: 'PreToolUse', rule: 'danger', ts: ctx.now, action: 'deny',
    target: sql, reason: '查看 C:/Users/syntheticPerson/notes.txt'
  }) + '\n');
  save(join(ctx.dataDir, 'settings.json'), {
    modules: { devServers: { autoEnableCdp: false, extra: { description: sql, dbPassword: password } } }
  });
  const result = await bridge.dispatchRpc('panel.exportDiagnostics', {});
  assert.equal(result.ok, true);
  assert.equal(result.diagnostics.recentEvents.length, 1);
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /syntheticPerson/i);
  checkClean(result.diagnostics);
  checkClean(readFileSync(result.filePath));
  assert.equal(existsSync(ctx.portFile), false);
});

test('服务器 RPC 对旧配置只返回展示副本，错误不回显凭据，拒绝占位回填', async t => {
  const ctx = fixture(t);
  const bridge = offlineBridge(ctx, t);
  const { workspaceRoot } = ctx;
  const config = { name: 'api', runtimeExecutable: 'sqlcmd', runtimeArgs: ['-P', password], port: 4200 };
  const file = join(workspaceRoot, '.claude', 'launch.json');
  save(file, { configurations: [config] });
  const original = readFileSync(file);
  const listed = await bridge.dispatchRpc('servers.list', { workspaceRoot, includeDetected: false });
  assert.equal(listed.servers.length, 1);
  checkClean(listed);
  await assert.rejects(bridge.dispatchRpc('panel.devServersAction', { workspaceRoot, name: 'api', action: sql }), err => {
    checkClean(err.message);
    assert.match(err.message, /服务器操作/);
    return true;
  });
  await assert.rejects(bridge.dispatchRpc('servers.configure', {
    workspaceRoot, config: { ...config, runtimeArgs: ['[已脱敏:启动参数]'] }
  }), { code: 'SENSITIVE_SERVER_CONFIG' });
  assert.deepEqual(readFileSync(file), original);
});
