/**
 * 天工（TianGong）送达即记账（§6.6）与 W1a 遗留缺口修复的单元测试
 * - 送达线索归并为证据账本、派工补注与 memory_get 的会话编号回填、全局送达索引
 * - 触发器按类别替换（保留精确指纹与证据）、复核日期、自动记忆开关管住兜底补记、rule_patch 不可达、迁移进入 T2
 * - 全部使用独立临时目录，不读写本机真实天工目录与插件数据目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { GLOBAL_MEMORY_INDEX_KEY, MEMORY_REVIEW_DAYS } from '../src/core/evolution-contract.mjs';
import {
  backfillDispatchBriefConversations,
  consumeMemoryFeedbackSignals,
  createInboxProposal,
  insertFrictionSignals,
  listInboxProposals,
  listMemoryEvents,
  listProjectMemories,
  mergeTriggerUpdate,
  readMemoryIndex,
  rebuildAllMemoryIndexes,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { collectFrictionSignalsOnce } from '../src/core/friction-collector.mjs';
import { MEMORY_ROUTE_KINDS, inferRouteKind, routeMemory } from '../src/core/memory-routing.mjs';
import { getMemories, saveMemory, updateMemory } from '../src/core/memory-service.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const DAY_MS = 24 * 3600 * 1000;
const tempDirs = [];

function makeEnv(prefix = 'tg-ledger-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(base);
  const dataDir = join(base, 'plugin-data');
  const appDataDir = join(base, 'agy');
  const ws = join(base, 'Demo Repo');
  for (const d of [dataDir, appDataDir, ws]) mkdirSync(d, { recursive: true });
  return { base, dataDir, appDataDir, ws, wsHash: workspaceHash(ws) };
}

function writeTranscript(appDataDir, convId, entries) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return filePath;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test('送达记账: memory_delivery 线索归并为 delivered 事件（渠道、会话、子会话、worker 名称），情境提醒同时计一次命中', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T01:00:00Z');
  const a = saveMemory({ type: 'lesson', title: '甲', body: '甲正文', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const b = saveMemory({ type: 'lesson', title: '乙', body: '乙正文', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  insertFrictionSignals([
    { uid: 'd1', ts: now + 1, conversationId: 'conv-main', workspaceHash: env.wsHash, signalType: 'memory_delivery', target: 'session_start', fingerprint: 'x1', payload: { channel: 'session_start', ids: [a.id, b.id], isSubsession: false, tokens: 300 } },
    { uid: 'd2', ts: now + 2, conversationId: '', workspaceHash: env.wsHash, signalType: 'memory_delivery', target: 'dispatch_brief', fingerprint: 'x2', payload: { channel: 'dispatch_brief', ids: [a.id], isSubsession: true, parentConversationId: 'conv-main', workerName: 'fixer-1' } },
    { uid: 'd3', ts: now + 3, conversationId: 'conv-child', workspaceHash: env.wsHash, signalType: 'memory_delivery', target: 'context_reminder', fingerprint: 'x3', payload: { channel: 'context_reminder', ids: [b.id], isSubsession: true, parentConversationId: 'conv-main', trigger: { kind: 'error_category', value: 'pwsh_parser_error' } } }
  ], { dataDir: env.dataDir, now });
  const res = consumeMemoryFeedbackSignals({ dataDir: env.dataDir, now: now + 10 });
  assert.equal(res.processedDeliveries, 3);
  assert.equal(res.deliveryEvents, 4);
  const evA = listMemoryEvents(a.id, { dataDir: env.dataDir }).filter((e) => e.eventType === 'delivered');
  assert.deepEqual(evA.map((e) => e.channel).sort(), ['dispatch_brief', 'session_start']);
  const brief = evA.find((e) => e.channel === 'dispatch_brief');
  assert.equal(brief.conversationId, '');
  assert.equal(brief.parentConversationId, 'conv-main');
  assert.equal(brief.isSubsession, true);
  assert.equal(brief.detail.workerName, 'fixer-1');
  const evB = listMemoryEvents(b.id, { dataDir: env.dataDir }).filter((e) => e.eventType === 'delivered');
  const reminder = evB.find((e) => e.channel === 'context_reminder');
  assert.equal(reminder.conversationId, 'conv-child');
  assert.deepEqual(reminder.detail.trigger, { kind: 'error_category', value: 'pwsh_parser_error' });
  const rows = listProjectMemories({ dataDir: env.dataDir, ids: [a.id, b.id] });
  assert.equal(rows.find((m) => m.id === a.id).hitCount, 0, '开局与派工补注只算送达，不算用到');
  assert.equal(rows.find((m) => m.id === b.id).hitCount, 1, '情境提醒按触发器命中计一次');

  // 派工补注回填 worker 会话编号：同一次派工的多条事件归到同一个子会话
  const filled = backfillDispatchBriefConversations({
    dataDir: env.dataDir,
    now: now + 20,
    resolveChildren: (parent) => (parent === 'conv-main' ? [{ conversationId: 'conv-worker-1', agentName: 'fixer-1' }] : [])
  });
  assert.equal(filled.updated, 1);
  assert.equal(listMemoryEvents(a.id, { dataDir: env.dataDir }).find((e) => e.channel === 'dispatch_brief').conversationId, 'conv-worker-1');
});

test('memory_get 送达: MCP 先记事件，采集器按 transcript 里的调用回填会话编号与父会话', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T02:00:00Z');
  const mem = saveMemory({ type: 'lesson', title: '丙', body: '丙正文', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const got = getMemories({ ids: [mem.id] }, { dataDir: env.dataDir, now: now + 1000 });
  assert.equal(got.ok, true);
  const before = listMemoryEvents(mem.id, { dataDir: env.dataDir }).find((e) => e.channel === 'memory_get');
  assert.equal(before.conversationId, '');
  const convId = 'aaaaaaaa-0000-4000-8000-000000000001';
  writeTranscript(env.appDataDir, convId, [
    { type: 'USER_INPUT', created_at: new Date(now).toISOString(), content: '看看记忆' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now + 900).toISOString(), tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'tiangong', ToolName: 'memory_get', Arguments: { ids: [mem.id] } } }] },
    { type: 'GENERIC', created_at: new Date(now + 1100).toISOString(), content: `#${mem.id} [lesson] 丙` }
  ]);
  const res = collectFrictionSignalsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 60_000, workspaceByConversation: { [convId]: env.wsHash } });
  assert.equal(res.deliveryBackfill.memoryGet, 1);
  const after = listMemoryEvents(mem.id, { dataDir: env.dataDir }).find((e) => e.channel === 'memory_get');
  assert.equal(after.conversationId, convId);
});

test('全局送达索引: _global 只含全局记忆，供无工作区会话使用', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T03:00:00Z');
  upsertProjectMemory({ scope: 'global', title: '全局一条', guidance: 'g', memoryType: 'lesson', hosts: ['antigravity'] }, { dataDir: env.dataDir, now });
  upsertProjectMemory({ scope: 'project_private', workspaceHash: env.wsHash, title: '项目一条', guidance: 'p' }, { dataDir: env.dataDir, now });
  const rebuilt = rebuildAllMemoryIndexes({ dataDir: env.dataDir, now });
  assert.ok(rebuilt.includes(GLOBAL_MEMORY_INDEX_KEY));
  const idx = readMemoryIndex(GLOBAL_MEMORY_INDEX_KEY, { dataDir: env.dataDir });
  assert.deepEqual(idx.entries.map((e) => e.title), ['全局一条']);
  assert.deepEqual(idx.entries[0].hosts, ['antigravity']);
});

test('缺口 1: 修订只替换入参里出现的触发器类别，保留精确指纹与原有证据；{} 视为不改', () => {
  const merged = mergeTriggerUpdate(
    [
      { kind: 'fingerprint', value: '0123456789abcdef', evidence: { from: 'error_signature' } },
      { kind: 'error_category', value: 'pwsh_parser_error', evidence: { from: 'fingerprint_signal' } },
      { kind: 'keyword', value: 'node -e', evidence: { from: 'legacy_keywords' } }
    ],
    [{ kind: 'keyword', value: 'NODE -E', evidence: { from: 'memory_update' } }, { kind: 'keyword', value: 'python -c', evidence: { from: 'memory_update' } }],
    ['keyword']
  );
  assert.deepEqual(merged.map((t) => `${t.kind}:${t.value}:${t.evidence.from}`), [
    'fingerprint:0123456789abcdef:error_signature',
    'error_category:pwsh_parser_error:fingerprint_signal',
    'keyword:node -e:legacy_keywords',
    'keyword:python -c:memory_update'
  ]);
  assert.equal(mergeTriggerUpdate([{ kind: 'path', value: 'a', evidence: {} }], [], []).length, 1, '空类别列表不改');

  const env = makeEnv();
  const now = Date.parse('2026-12-12T04:00:00Z');
  const saved = saveMemory({
    type: 'lesson',
    title: 'PowerShell 内联脚本',
    body: '改用临时脚本',
    workspaceRoot: env.ws,
    triggers: { errorCategories: ['pwsh_parser_error'], keywords: ['node -e'] }
  }, { dataDir: env.dataDir, now });
  upsertProjectMemory({ scope: 'project_private', workspaceHash: env.wsHash, title: 'PowerShell 内联脚本', errorSignatures: ['0123456789abcdef'] }, { dataDir: env.dataDir, now });
  const upd = updateMemory({ id: saved.id, reason: '补充写法', triggers: { keywords: ['python -c'] } }, { dataDir: env.dataDir, now: now + 1000 });
  assert.equal(upd.ok, true, upd.message);
  const row = listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0];
  assert.deepEqual(row.errorSignatures, ['0123456789abcdef'], '精确指纹保留');
  assert.deepEqual(row.errorCategories, ['pwsh_parser_error'], '未传的类别保留');
  assert.deepEqual(row.keywords, ['python -c'], '传入的类别按新值替换');
  assert.equal(row.triggers.find((t) => t.kind === 'error_category').evidence.from, 'memory_save', '保留原有证据');
  assert.equal(row.triggers.find((t) => t.kind === 'keyword').evidence.from, 'memory_update');

  const empty = updateMemory({ id: saved.id, reason: '无变化', triggers: {} }, { dataDir: env.dataDir, now: now + 2000 });
  assert.equal(empty.code, 'EMPTY_PATCH', '{} 视为不改');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].triggers.length, 3);

  // memory_save 同标题修订同样按类别替换
  const again = saveMemory({ type: 'lesson', title: 'PowerShell 内联脚本', body: '改用临时 .mjs', workspaceRoot: env.ws, triggers: { commands: ['node -e'] } }, { dataDir: env.dataDir, now: now + 3000 });
  assert.equal(again.action, 'update');
  const row2 = listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0];
  assert.deepEqual(row2.errorSignatures, ['0123456789abcdef']);
  assert.deepEqual(row2.keywords, ['python -c']);
  assert.deepEqual(row2.commands, ['node -e']);
  assert.equal(updateMemory({ id: saved.id, reason: '行为条件', triggers: { behaviors: ['unknown_behavior'] } }, { dataDir: env.dataDir, now }).code, 'INVALID_PARAMS');
});

test('缺口 1: 全局记忆的修订提案批准后同样只替换列出的类别', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T05:00:00Z');
  const up = upsertProjectMemory({
    scope: 'global',
    title: '全局 PowerShell 经验',
    guidance: '正文',
    memoryType: 'lesson',
    errorSignatures: ['0123456789abcdef'],
    errorCategories: ['inline_script_syntax'],
    keywords: ['pwsh']
  }, { dataDir: env.dataDir, now });
  const proposal = updateMemory({ id: up.id, reason: '补关键词', triggers: { keywords: ['powershell', 'pwsh'] } }, { dataDir: env.dataDir, now });
  assert.equal(proposal.governance, 'inbox');
  const decided = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: proposal.proposalId, decision: 'approved', now: now + 1000 });
  assert.equal(decided.ok, true, decided.error);
  const row = listProjectMemories({ dataDir: env.dataDir, ids: [up.id] })[0];
  assert.deepEqual(row.errorSignatures, ['0123456789abcdef']);
  assert.deepEqual(row.errorCategories, ['inline_script_syntax']);
  assert.deepEqual(row.keywords.sort(), ['powershell', 'pwsh']);
});

test('缺口 3: 新建或修订 project、reference 类记忆写入复核日期（当前时间加 90 天），其余类型不设', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T06:00:00Z');
  const proj = saveMemory({ type: 'project', title: '数据存储暂不迁移', body: '等新服务器（2026-12-09）', why: '性能不够', howToApply: '涉及存储时', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const lesson = saveMemory({ type: 'lesson', title: '普通经验', body: 'x', workspaceRoot: env.ws }, { dataDir: env.dataDir, now });
  const rows = listProjectMemories({ dataDir: env.dataDir, ids: [proj.id, lesson.id] });
  assert.equal(rows.find((m) => m.id === proj.id).reviewDueMs, now + MEMORY_REVIEW_DAYS * DAY_MS);
  assert.equal(rows.find((m) => m.id === lesson.id).reviewDueMs, null);
  const later = now + 10 * DAY_MS;
  updateMemory({ id: proj.id, reason: '更新进展', body: '新服务器已下单（2026-12-20 到货）' }, { dataDir: env.dataDir, now: later });
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [proj.id] })[0].reviewDueMs, later + MEMORY_REVIEW_DAYS * DAY_MS, '修订时刷新');

  // 审批入库的 reference 类全局记忆同样写复核日期
  const ref = saveMemory({ type: 'reference', title: '监控面板地址', body: 'http://grafana.local/d/abc', scope: 'global' }, { dataDir: env.dataDir, now });
  const decided = applyInboxProposalDecision({ dataDir: env.dataDir, proposalId: ref.proposalId, decision: 'approved', now });
  assert.equal(decided.ok, true, decided.error);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [decided.memoryId] })[0].reviewDueMs, now + MEMORY_REVIEW_DAYS * DAY_MS);
});

test('缺口 2: 自动记忆开关关闭时线索照常入库，但不生成兜底补记提案', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T07:00:00Z');
  const convId = 'bbbbbbbb-0000-4000-8000-000000000002';
  writeTranscript(env.appDataDir, convId, [
    { type: 'USER_INPUT', created_at: new Date(now - 20 * 60_000).toISOString(), content: '记一下：发版说明直接写进发布信息' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 19 * 60_000).toISOString(), content: '好的' }
  ]);
  saveSettings({ modules: { quotaGuard: { evolution: { instantMemoryEnabled: false } } } }, { dataDir: env.dataDir });
  const off = collectFrictionSignalsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now, workspaceByConversation: { [convId]: env.wsHash } });
  assert.equal(off.signalsByType.memory_intent, 1, '线索照常入库');
  assert.equal(off.fallbackProposals.disabled, true);
  assert.equal(listInboxProposals({ dataDir: env.dataDir }).length, 0);

  const env2 = makeEnv();
  writeTranscript(env2.appDataDir, convId, [
    { type: 'USER_INPUT', created_at: new Date(now - 20 * 60_000).toISOString(), content: '记一下：发版说明直接写进发布信息' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 19 * 60_000).toISOString(), content: '好的' }
  ]);
  const on = collectFrictionSignalsOnce({ dataDir: env2.dataDir, appDataDir: env2.appDataDir, now, workspaceByConversation: { [convId]: env2.wsHash } });
  assert.equal(on.fallbackProposals.created, 1);
});

test('缺口 4: W1 没有任何写入路径会生成 rule_patch / project_material 提案，收件箱拒收未定义类型', () => {
  for (const type of ['user', 'feedback', 'project', 'reference', 'lesson']) {
    for (const scope of ['project', 'global', 'repo']) {
      for (const hosts of [[], ['antigravity']]) {
        for (const hasWorkspace of [true, false]) {
          const kind = inferRouteKind({ type, scope, hosts, hasWorkspace });
          assert.ok(MEMORY_ROUTE_KINDS.includes(kind));
          const route = routeMemory(kind);
          assert.notEqual(route.inboxKind, 'rule_patch');
          assert.notEqual(kind, 'project_material');
          assert.notEqual(kind, 'reusable_workflow');
        }
      }
    }
  }
  const env = makeEnv();
  const res = createInboxProposal({ targetKind: 'rule_patch', title: 'x', rationale: 'y', draftPayload: {} }, { dataDir: env.dataDir });
  assert.equal(res.rejected, true);
});

test('产品迁移: 带触发条件的旧经验进入情境提醒档（T2）；新写入未指定档位时按触发器定档', () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-12T08:00:00Z');
  const withTrig = upsertProjectMemory({ scope: 'global', title: '旧经验', guidance: 'g', tier: 'T1', keywords: ['a', 'b'] }, { dataDir: env.dataDir, now });
  const noTrig = upsertProjectMemory({ scope: 'global', title: '无触发器', guidance: 'g', tier: 'T1' }, { dataDir: env.dataDir, now });
  const defaulted = upsertProjectMemory({ scope: 'global', title: '默认档位', guidance: 'g', pathGlobs: ['src/**'] }, { dataDir: env.dataDir, now });
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [defaulted.id] })[0].tier, 'T2');
  const res = runProductMigration({ dataDir: env.dataDir, now, force: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.report.memories.tieredForReminders, 1);
  const rows = listProjectMemories({ dataDir: env.dataDir, ids: [withTrig.id, noTrig.id] });
  assert.equal(rows.find((m) => m.id === withTrig.id).tier, 'T2');
  assert.equal(rows.find((m) => m.id === noTrig.id).tier, 'T1');
});
