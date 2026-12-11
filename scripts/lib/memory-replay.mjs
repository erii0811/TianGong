/**
 * 天工（TianGong）记忆送达与「记一下」回放（W1 验收③④，开发与验收工具，不随插件分发）
 * - 样本只留在本机，路径由命令行传入；AG 会话 transcript 与会话摘要库只读
 * - ③ 复发回放：主会话按开局补注（首轮补注里有该记忆）与情境提醒（出错那一步的报错类别提醒）验收；
 *   蜂群 worker 不触发钩子，按父会话每次 swarm(add) 的派工改写结果里都包含该记忆验收
 * - ④「记一下」回放：每个会话用全新的采集状态调 extractTranscriptFrictionSignals，按原话前缀对样本；
 *   当轮记下的解析 memory_save 入参核对路由表去向，没记下的核对兜底补记提案进收件箱
 * - 送达判断直接调用线上同一套 Hook 函数（evaluateMemoryDeliveryPreInvocation / applyMemoryDeliveryPreToolUse）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConversationSummaries } from '../../src/core/antigravity-db.mjs';
import { extractTranscriptFrictionSignals } from '../../src/core/friction-collector.mjs';
import { unwrapJsonString } from '../../src/core/insights-contract.mjs';
import { estimateInjectionTokens } from '../../src/core/memory-delivery-format.mjs';
import { buildIntentProposal, cleanUserInputText, isMemoryWriteToolName } from '../../src/core/memory-intent.mjs';
import { routeMemorySaveInput } from '../../src/core/memory-routing.mjs';
import { workspaceHash as computeWorkspaceHash } from '../../src/core/workspace-key.mjs';
import {
  applyMemoryDeliveryPreToolUse,
  evaluateMemoryDeliveryPreInvocation
} from '../../src/modules/quota-guard/memory-delivery.mjs';

const ID_MARK = (id) => new RegExp(`(^|[^0-9])#${id} \\[`);

function readJsonl(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  const out = [];
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // 跳过截断行
    }
  }
  return out;
}

export function transcriptPaths(appDataDir, conversationId) {
  const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  return { full: join(dir, 'transcript_full.jsonl'), plain: join(dir, 'transcript.jsonl') };
}

function parseArgs(raw) {
  let args = raw;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return {};
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) out[k] = unwrapJsonString(v);
  return out;
}

function entryTs(entry) {
  const ms = Date.parse(String(entry?.created_at || ''));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 解析会话所在工作区根目录：优先会话摘要库记录的工作区，哈希与样本一致时采用
 */
export function resolveWorkspaceRootFor(summary, expectedHash) {
  for (const ws of Array.isArray(summary?.workspaces) ? summary.workspaces : []) {
    const p = String(ws?.path || '').trim();
    if (!p) continue;
    try {
      if (!expectedHash || computeWorkspaceHash(p, { requireExists: false }) === expectedHash) return p;
    } catch {
      // 忽略无法归一化的路径
    }
  }
  return '';
}

/**
 * 找到样本事件对应的失败输出条目（同一命令前缀、时间最近），返回其在 transcript 里的下标
 */
export function locateFailureIndex(entries, event) {
  const target = Date.parse(String(event?.at || ''));
  const prefix = String(event?.command || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  let best = -1;
  let bestGap = Infinity;
  let pendingCommand = '';
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const type = String(e?.type || '').toUpperCase();
    if (type === 'PLANNER_RESPONSE' && Array.isArray(e.tool_calls)) {
      for (const tc of e.tool_calls) {
        const args = parseArgs(tc?.args ?? tc?.arguments);
        const cmd = String(args.CommandLine ?? args.command ?? '');
        if (cmd) pendingCommand = cmd;
      }
      continue;
    }
    if (type !== 'GENERIC' || typeof e.content !== 'string') continue;
    if (!/Command exited with code [1-9]/.test(e.content)) continue;
    const cmdNorm = pendingCommand.replace(/\s+/g, ' ').trim();
    if (prefix && cmdNorm && !cmdNorm.startsWith(prefix.slice(0, 20)) && !prefix.startsWith(cmdNorm.slice(0, 20))) continue;
    const gap = Number.isFinite(target) ? Math.abs(entryTs(e) - target) : 0;
    if (gap < bestGap) {
      bestGap = gap;
      best = i;
    }
  }
  return best;
}

function firstUserText(entries) {
  const first = entries.find((e) => String(e?.type || '').toUpperCase() === 'USER_INPUT');
  return cleanUserInputText(first?.content || '');
}

function listSwarmAddCalls(entries) {
  const calls = [];
  for (const e of entries) {
    if (String(e?.type || '').toUpperCase() !== 'PLANNER_RESPONSE' || !Array.isArray(e.tool_calls)) continue;
    for (const tc of e.tool_calls) {
      if (String(tc?.name || '').toLowerCase() !== 'swarm') continue;
      const args = parseArgs(tc.args ?? tc.arguments);
      if (String(args.action || '').toLowerCase() !== 'add') continue;
      calls.push({ ts: entryTs(e), stepIndex: e.step_index, args });
    }
  }
  return calls;
}

/**
 * ③ 复发回放。ctx：{ settings, dataDir（迁移后快照副本所在的插件数据目录）, appDataDir（AG 根目录，只读）, agConfigRoot?, scratchDir, now }
 */
export function replayRecurrenceDelivery({ sample, memoryId, ctx }) {
  const events = Array.isArray(sample?.events) ? sample.events : [];
  const byConv = new Map();
  for (const ev of events) {
    if (!byConv.has(ev.conversationId)) byConv.set(ev.conversationId, []);
    byConv.get(ev.conversationId).push(ev);
  }
  const convIds = Array.from(byConv.keys());
  const summaries = new Map(readConversationSummaries({ appDataDir: ctx.appDataDir, conversationIds: convIds }).map((s) => [s.conversationId, s]));
  const parentIds = Array.from(new Set(Array.from(summaries.values()).map((s) => s.parentConversationId).filter(Boolean)));
  for (const s of readConversationSummaries({ appDataDir: ctx.appDataDir, conversationIds: parentIds })) summaries.set(s.conversationId, s);
  const mark = ID_MARK(memoryId);
  const sessions = [];

  for (const [convId, convEvents] of byConv.entries()) {
    convEvents.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const wsHash = convEvents[0].workspaceHash;
    const summary = summaries.get(convId) || null;
    const isChild = convEvents[0].childSession === true;
    if (!isChild) {
      const entries = readJsonl(transcriptPaths(ctx.appDataDir, convId).full);
      const wsRoot = resolveWorkspaceRootFor(summary, wsHash);
      const base = { conversationId: convId, rootConversationId: convId, workspacePaths: wsRoot ? [wsRoot] : [] };
      const start = evaluateMemoryDeliveryPreInvocation({
        ...base,
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: firstUserText(entries)
      }, ctx, { nowPerf: () => 0 });
      // 首轮调用可能同时带关键词提醒：开局补注只取索引那一段
      const startText = (start.injectSteps || []).map((s) => s.systemMessage.systemMessage).find((t) => t.startsWith('【天工记忆索引】')) || '';
      const reminders = [];
      for (const ev of convEvents) {
        const idx = locateFailureIndex(entries, ev);
        if (idx < 0) {
          reminders.push({ signalId: ev.signalId, category: ev.category, located: false, fired: false });
          continue;
        }
        const tmpPath = join(ctx.scratchDir, `${convId}-${ev.signalId}.jsonl`);
        mkdirSync(ctx.scratchDir, { recursive: true });
        writeFileSync(tmpPath, entries.slice(0, idx + 1).map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
        const res = evaluateMemoryDeliveryPreInvocation({ ...base, invocationNum: 1, transcriptPath: tmpPath, lastUserInput: '' }, ctx, { nowPerf: () => 0 });
        const text = (res.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
        reminders.push({ signalId: ev.signalId, category: ev.category, located: true, fired: mark.test(text) });
      }
      const startIncludes = mark.test(startText);
      sessions.push({
        conversationId: convId,
        kind: 'main',
        workspaceHash: wsHash,
        workspaceResolved: Boolean(wsRoot),
        recurrences: convEvents.length,
        sessionStartIncludes: startIncludes,
        sessionStartLines: startText ? startText.split('\n').length - 1 : 0,
        sessionStartTokens: startText ? estimateInjectionTokens(startText) : 0,
        reminders,
        pass: startIncludes
      });
      continue;
    }

    const parentId = String(summary?.parentConversationId || '');
    const parentSummary = summaries.get(parentId) || null;
    const parentEntries = parentId ? readJsonl(transcriptPaths(ctx.appDataDir, parentId).full) : [];
    const parentWsRoot = resolveWorkspaceRootFor(parentSummary, wsHash) || resolveWorkspaceRootFor(summary, wsHash);
    const adds = listSwarmAddCalls(parentEntries);
    const checks = adds.map((call) => {
      const res = applyMemoryDeliveryPreToolUse({
        conversationId: parentId,
        rootConversationId: parentId,
        workspacePaths: parentWsRoot ? [parentWsRoot] : [],
        lastUserInput: '',
        toolCall: { name: 'swarm', args: call.args }
      }, ctx, {});
      const brief = String(res?.overwrite?.brief || '');
      const tasks = Array.isArray(res?.overwrite?.tasks) ? res.overwrite.tasks : [];
      const included = mark.test(brief) || tasks.some((t) => mark.test(String(t?.brief || '')));
      const appended = brief ? brief.slice(String(call.args.brief || '').length) : '';
      return { workerName: String(call.args.name || ''), included, appendedTokens: appended ? estimateInjectionTokens(appended) : 0 };
    });
    const workerName = String(summary?.agentName || '');
    const ownCalls = checks.filter((c) => c.workerName && c.workerName.toLowerCase() === workerName.toLowerCase());
    sessions.push({
      conversationId: convId,
      kind: 'worker',
      workspaceHash: wsHash,
      parentConversationId: parentId,
      workerName,
      recurrences: convEvents.length,
      parentSwarmAdds: checks.length,
      parentSwarmAddsIncluding: checks.filter((c) => c.included).length,
      ownDispatchFound: ownCalls.length > 0,
      ownDispatchIncluding: ownCalls.length > 0 && ownCalls.every((c) => c.included),
      maxBriefTokens: checks.reduce((m, c) => Math.max(m, c.appendedTokens), 0),
      pass: checks.length > 0 && checks.every((c) => c.included) && ownCalls.length > 0
    });
  }
  const passed = sessions.filter((s) => s.pass).length;
  return {
    memoryId,
    totalEvents: events.length,
    sessions,
    passedSessions: passed,
    totalSessions: sessions.length,
    mainSessions: sessions.filter((s) => s.kind === 'main').length,
    workerSessions: sessions.filter((s) => s.kind === 'worker').length,
    allPassed: passed === sessions.length && sessions.length > 0
  };
}

function freshCollectorState() {
  return {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: '',
    pendingToolCalls: [],
    lastCommand: null,
    recentFailedCmds: [],
    editCounts: {},
    emittedRepeats: [],
    evolveChecked: true,
    evolveExcluded: false,
    userTurns: 0,
    lastAssistantSummary: '',
    openIntent: null
  };
}

function findMemorySaveArgs(entries, fromTs) {
  const out = [];
  for (const e of entries) {
    if (String(e?.type || '').toUpperCase() !== 'PLANNER_RESPONSE' || !Array.isArray(e.tool_calls)) continue;
    if (entryTs(e) < fromTs) continue;
    for (const tc of e.tool_calls) {
      const name = String(tc?.name || '');
      const args = parseArgs(tc.args ?? tc.arguments);
      if (isMemoryWriteToolName(name) && /memory_save$/i.test(name)) out.push(args);
      if (name.toLowerCase() === 'call_mcp_tool' && /memory_save$/i.test(String(args.ToolName || ''))) {
        out.push(parseArgs(args.Arguments ?? args.arguments));
      }
    }
  }
  return out;
}

/**
 * ④「记一下」回放：返回每条样本的识别、是否当轮记下与去向
 */
export function replayMemoryIntents({ sample, appDataDir, now = Date.now() }) {
  const intents = Array.isArray(sample?.intents) ? sample.intents : [];
  const results = [];
  const summaries = new Map(readConversationSummaries({
    appDataDir,
    conversationIds: Array.from(new Set(intents.map((i) => i.conversationId)))
  }).map((s) => [s.conversationId, s]));
  for (const intent of intents) {
    const paths = transcriptPaths(appDataDir, intent.conversationId);
    const entries = readJsonl(paths.plain).length > 0 ? readJsonl(paths.plain) : readJsonl(paths.full);
    // 与采集器一致：会话所属工作区取会话摘要库记录（无工作区会话为空，兜底提案进全局）
    const wsRoot = resolveWorkspaceRootFor(summaries.get(intent.conversationId), '');
    let wsHash = '';
    try {
      wsHash = wsRoot ? computeWorkspaceHash(wsRoot, { requireExists: false }) : '';
    } catch {
      wsHash = '';
    }
    const signals = extractTranscriptFrictionSignals(entries, freshCollectorState(), {
      conversationId: intent.conversationId,
      workspaceHash: wsHash,
      now
    });
    const prefix = Array.from(cleanUserInputText(intent.text)).slice(0, 16).join('');
    const hit = signals.find((s) => s.signalType === 'memory_intent' && String(s.payload?.quote || '').startsWith(prefix));
    const row = { conversationId: intent.conversationId, at: intent.at, detected: Boolean(hit), saved: false, destination: '', pass: false };
    if (hit) {
      row.saved = hit.payload.saved === true;
      if (row.saved) {
        const saves = findMemorySaveArgs(entries, Number(hit.ts) || 0);
        const routes = saves.map((args) => routeMemorySaveInput({ ...args, type: args.type, workspaceRoot: args.workspaceRoot || '' })).filter(Boolean);
        row.destination = routes.map((r) => `${r.kind}:${r.target}:${r.governance}`).join('、');
        row.pass = routes.length > 0;
      } else {
        const proposal = buildIntentProposal({
          conversationId: intent.conversationId,
          workspaceHash: hit.workspaceHash || '',
          ts: hit.ts,
          quote: hit.payload.quote,
          contextSummary: hit.payload.contextSummary || '',
          writes: hit.payload.writes || []
        });
        row.destination = `inbox:${proposal.targetKind}`;
        row.pass = Boolean(proposal.targetKind);
      }
    }
    results.push(row);
  }
  const passed = results.filter((r) => r.pass).length;
  return { total: results.length, passed, allPassed: passed === results.length && results.length > 0, results };
}
