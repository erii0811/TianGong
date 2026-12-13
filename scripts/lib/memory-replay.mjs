/**
 * 天工（TianGong）记忆送达与「记一下」回放（W1 验收③④，开发与验收工具，不随插件分发）
 * - 样本只留在本机，路径由命令行传入；AG 会话 transcript 与会话摘要库只读
 * - ③ 复发回放：主会话开始晚于记忆采纳时间的按开局补注（首轮补注里有该记忆）验收，早于采纳时间（或采纳时间未知）的
 *   只按出错前已触发的情境提醒验收；出错那一步用与线上 collectLastStepCommandErrors 相同的判定定位；
 *   蜂群 worker 不触发钩子，按父会话采纳后每次 swarm(add) 派出的每个 worker 自己那份改写结果都包含该记忆、且本 worker
 *   的派工早于首次复发验收。worker 名取线上派工补注写下的送达记账（与 computeDispatchBriefRewrite 同一套命名：任务对象
 *   带 name 的用它，否则 `<name>-<序号>`），批量派工（tasks、n）逐个 worker 核对
 * - ④「记一下」回放：每个会话用全新的采集状态调 extractTranscriptFrictionSignals，按时间把样本对齐到线索（同一会话多次
 *   「记一下」各自对齐）；当轮记下的只取本轮（与采集器同一口径：到下一条用户消息或 10 分钟无新活动为止）结果未失败的
 *   memory_save 入参核对路由表去向，并输出原话按兜底补记规则归入的类别供人工对照 §2.5；没记下的经线上同一套
 *   createFallbackMemoryProposals 写进临时库的收件箱，按入库结果判定
 * - 送达判断直接调用线上同一套 Hook 函数（evaluateMemoryDeliveryPreInvocation / applyMemoryDeliveryPreToolUse）
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConversationSummaries } from '../../src/core/antigravity-db.mjs';
import { listInboxProposals } from '../../src/core/evolution-store.mjs';
import { createFallbackMemoryProposals, extractTranscriptFrictionSignals } from '../../src/core/friction-collector.mjs';
import { getPendingSignalsPath } from '../../src/core/friction-log.mjs';
import { unwrapJsonString } from '../../src/core/insights-contract.mjs';
import { estimateInjectionTokens } from '../../src/core/memory-delivery-format.mjs';
import { buildIntentProposal, cleanUserInputText, detectMemoryIntent, isMemoryWriteToolName } from '../../src/core/memory-intent.mjs';
import { MEMORY_ROUTES, routeMemorySaveInput } from '../../src/core/memory-routing.mjs';
import { workspaceHash as computeWorkspaceHash } from '../../src/core/workspace-key.mjs';
import {
  applyMemoryDeliveryPreToolUse,
  collectLastStepCommandErrors,
  evaluateMemoryDeliveryPreInvocation
} from '../../src/modules/quota-guard/memory-delivery.mjs';

const ID_MARK = (id) => new RegExp(`(^|[^0-9])#${id} \\[`);
/** ④ 样本时间与线索时间对齐的容差 */
const INTENT_ALIGN_TOLERANCE_MS = 2 * 60 * 1000;
/** ④ 一轮在 10 分钟无新活动后结束（与采集器的收口口径一致） */
const INTENT_TURN_IDLE_MS = 10 * 60 * 1000;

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

/**
 * 条目时间（与采集器同一取法：数值 ts，其次 created_at、timestamp；都没有返回 0）
 */
function entryTs(entry) {
  if (typeof entry?.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) return Math.trunc(entry.ts);
  const ms = Date.parse(String(entry?.created_at || entry?.timestamp || ''));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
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
 * 是否为一次命令失败的输出：与线上情境提醒（collectLastStepCommandErrors）同一套判定——去掉时间头后以
 * 「Command exited with code N（N≠0）」开头且含错误特征；读文件等工具输出里夹带的同样文字不算
 */
export function isCommandFailureEntry(entry) {
  if (String(entry?.type || '').toUpperCase() !== 'GENERIC' || typeof entry.content !== 'string') return false;
  return collectLastStepCommandErrors([entry]).length > 0;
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
    if (!isCommandFailureEntry(e)) continue;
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

function firstEntryTs(entries) {
  for (const e of entries) {
    const ts = entryTs(e);
    if (ts > 0) return ts;
  }
  return 0;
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

function fileSizeOf(filePath) {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * 读出待归并线索队列在 offset 之后新追加的记录（队列被截短时从头读）
 */
function readAppendedSignals(filePath, offset) {
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch {
    return [];
  }
  const out = [];
  for (const line of buf.subarray(buf.length >= offset ? offset : 0).toString('utf8').split('\n')) {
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

/**
 * 回放父会话的一次 swarm(add)：调用线上 applyMemoryDeliveryPreToolUse 改写派工参数，再从它写下的送达记账
 * （channel 为 dispatch_brief，每个收到补注的 worker 一条，worker 名由线上 computeDispatchBriefRewrite 给出）展开本次
 * 派出的 worker，逐个核对它自己那份改写结果：送达记账里的记忆编号含该记忆，且它自己的 brief（各带 brief 的任务按顺序
 * 对应改写过的任务，共用顶层 brief 的用顶层 brief）里有这条记忆。
 * 返回 { ts, included（本次派出的每个 worker 都带上了）, workers: [{ name, included, appendedTokens }], namedInArgs }
 */
function replaySwarmAdd(call, { parentId, parentWsRoot, ctx, mark, memoryId }) {
  const pendingPath = getPendingSignalsPath(ctx.dataDir);
  const offset = fileSizeOf(pendingPath);
  const res = applyMemoryDeliveryPreToolUse({
    conversationId: parentId,
    rootConversationId: parentId,
    workspacePaths: parentWsRoot ? [parentWsRoot] : [],
    lastUserInput: '',
    toolCall: { name: 'swarm', args: call.args }
  }, ctx, {});
  const deliveries = readAppendedSignals(pendingPath, offset).filter((s) => s?.signalType === 'memory_delivery'
    && s.payload?.channel === 'dispatch_brief'
    && String(s.payload?.parentConversationId || '') === parentId);
  const overwrite = res?.overwrite && typeof res.overwrite === 'object' ? res.overwrite : {};
  const origTasks = Array.isArray(call.args.tasks) ? call.args.tasks : [];
  const newTasks = Array.isArray(overwrite.tasks) ? overwrite.tasks : null;
  const briefOf = (t) => (t && typeof t === 'object' ? String(t.brief ?? '') : '');
  // 各自带 brief 的批量形态：线上逐个任务改写，送达记账按任务顺序对应改写过的那些任务
  const own = newTasks
    ? newTasks.map((t, i) => ({ before: briefOf(origTasks[i]), after: briefOf(t) })).filter((x) => x.after !== x.before)
    : null;
  const sharedBefore = String(call.args.brief ?? '');
  const sharedAfter = String(overwrite.brief ?? '');
  const workers = deliveries.map((d, k) => {
    const text = own ? own[k] || { before: '', after: '' } : { before: sharedBefore, after: sharedAfter };
    // 线上改写是「原 brief 去尾部空白 + 空行 + 补注」，补注 token 只算追加的部分
    const prefix = text.before.trimEnd();
    const appended = text.after.startsWith(prefix) ? text.after.slice(prefix.length) : text.after;
    const ids = Array.isArray(d.payload?.ids) ? d.payload.ids.map(Number) : [];
    return {
      name: String(d.payload?.workerName || ''),
      included: ids.includes(Number(memoryId)) && mark.test(text.after),
      appendedTokens: appended ? estimateInjectionTokens(appended) : 0
    };
  });
  // 本次派出的每个 worker 都带上了：各带 brief 的形态要求改写后的每个任务都有这条记忆，共用顶层 brief 的要求顶层 brief 有
  const everyTaskHasIt = newTasks
    ? newTasks.length > 0 && newTasks.every((t) => mark.test(briefOf(t)))
    : mark.test(sharedAfter);
  const namedInArgs = [String(call.args.name || ''), ...origTasks.map((t) => (t && typeof t === 'object' ? String(t.name || '') : ''))]
    .map((n) => n.trim())
    .filter(Boolean);
  return { ts: call.ts, included: workers.length > 0 && everyTaskHasIt && workers.every((w) => w.included), workers, namedInArgs };
}

/**
 * ③ 复发回放。ctx：{ settings, dataDir（迁移后快照副本所在的插件数据目录）, appDataDir（AG 根目录，只读）, agConfigRoot?, scratchDir, now }
 * adoptedMs：记忆采纳（写入）时间，缺省取样本 sample.memory.createdMs；未知时不认开局补注、只认出错前的情境提醒
 */
export function replayRecurrenceDelivery({ sample, memoryId, ctx, adoptedMs = null }) {
  const events = Array.isArray(sample?.events) ? sample.events : [];
  const adoptedAt = Number(adoptedMs ?? sample?.memory?.createdMs) || 0;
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
      const sessionStartMs = firstEntryTs(entries);
      // 会话开始晚于采纳时间，开局补注才可能带上这条记忆；否则只能靠出错前已触发的情境提醒
      const startedAfterAdoption = adoptedAt > 0 && sessionStartMs > 0 && sessionStartMs > adoptedAt;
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
      // 情境提醒在出错之后才注入：某次复发之前已触发过的提醒才算「出错前收到」；第一次复发之前没有可用的提醒
      const coveredByReminder = reminders.map((_, i) => reminders.slice(0, i).some((r) => r.fired));
      const covered = startedAfterAdoption && startIncludes ? reminders.map(() => true) : coveredByReminder;
      sessions.push({
        conversationId: convId,
        kind: 'main',
        workspaceHash: wsHash,
        workspaceResolved: Boolean(wsRoot),
        recurrences: convEvents.length,
        sessionStartMs,
        startedAfterAdoption,
        sessionStartIncludes: startIncludes,
        sessionStartLines: startText ? startText.split('\n').length - 1 : 0,
        sessionStartTokens: startText ? estimateInjectionTokens(startText) : 0,
        reminders,
        basis: startedAfterAdoption ? 'session_start' : 'reminders_only',
        coveredRecurrences: covered.filter(Boolean).length,
        pass: covered.length > 0 && covered.every(Boolean)
      });
      continue;
    }

    const parentId = String(summary?.parentConversationId || '');
    const parentSummary = summaries.get(parentId) || null;
    const parentEntries = parentId ? readJsonl(transcriptPaths(ctx.appDataDir, parentId).full) : [];
    const parentWsRoot = resolveWorkspaceRootFor(parentSummary, wsHash) || resolveWorkspaceRootFor(summary, wsHash);
    // 采纳之前的派工不可能带上这条记忆，不计入
    const adds = listSwarmAddCalls(parentEntries).filter((call) => !(adoptedAt > 0) || call.ts > adoptedAt);
    const checks = adds.map((call) => replaySwarmAdd(call, { parentId, parentWsRoot, ctx, mark, memoryId }));
    const workerName = String(summary?.agentName || '');
    const sameName = (name) => Boolean(name) && name.toLowerCase() === workerName.toLowerCase();
    const firstRecurrenceMs = Date.parse(String(convEvents[0]?.at || '')) || 0;
    // 本 worker 的派工：线上送达记账里有它名字的那几次 swarm(add)，各取它自己那份改写结果
    const ownCalls = checks
      .map((c) => ({ ts: c.ts, own: c.workers.filter((w) => sameName(w.name)) }))
      .filter((c) => c.own.length > 0);
    // 本 worker 的派工要早于它的首次复发，补注才来得及送到
    const ownBeforeRecurrence = ownCalls.filter((c) => !(firstRecurrenceMs > 0) || !(c.ts > 0) || c.ts <= firstRecurrenceMs);
    const ownIncluding = ownBeforeRecurrence.length > 0 && ownBeforeRecurrence.every((c) => c.own.every((w) => w.included));
    sessions.push({
      conversationId: convId,
      kind: 'worker',
      workspaceHash: wsHash,
      parentConversationId: parentId,
      workerName,
      recurrences: convEvents.length,
      parentSwarmAdds: checks.length,
      parentSwarmAddsIncluding: checks.filter((c) => c.included).length,
      parentDispatchedWorkers: checks.reduce((n, c) => n + c.workers.length, 0),
      ownDispatchFound: ownCalls.length > 0,
      // 派工参数里写着本 worker 的名字、线上却没有给它记下任何送达（没有改写）的次数：说明这次派工没带上任何记忆
      ownDispatchUndelivered: checks.filter((c) => c.namedInArgs.some(sameName) && !c.workers.some((w) => sameName(w.name))).length,
      ownDispatchBeforeRecurrence: ownBeforeRecurrence.length > 0,
      ownDispatchIncluding: ownIncluding,
      maxBriefTokens: checks.reduce((m, c) => Math.max(m, ...c.workers.map((w) => w.appendedTokens)), 0),
      dispatches: checks.map((c) => ({ ts: c.ts, included: c.included, workers: c.workers.map((w) => ({ name: w.name, included: w.included })) })),
      pass: checks.length > 0 && checks.every((c) => c.included) && ownBeforeRecurrence.length > 0 && ownIncluding
    });
  }
  const passed = sessions.filter((s) => s.pass).length;
  return {
    memoryId,
    adoptedMs: adoptedAt,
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

function isExplicitUserInput(entry) {
  if (String(entry?.type || '').toUpperCase() !== 'USER_INPUT') return false;
  const source = String(entry.source || '').toUpperCase();
  return !source || source === 'USER_EXPLICIT';
}

/**
 * 记忆写入工具调用的类别与入参：memory_save / memory_update（含急加载工具名与 call_mcp_tool 内层工具名），其余返回 null
 */
function memoryWriteCallOf(tc) {
  const name = String(tc?.name || '');
  const args = parseArgs(tc?.args ?? tc?.arguments);
  if (isMemoryWriteToolName(name)) return { tool: /memory_save$/i.test(name) ? 'memory_save' : 'memory_update', args };
  if (name.toLowerCase() === 'call_mcp_tool') {
    const inner = String(args.ToolName ?? args.toolName ?? '');
    if (isMemoryWriteToolName(inner)) {
      return { tool: /memory_save$/i.test(inner) ? 'memory_save' : 'memory_update', args: parseArgs(args.Arguments ?? args.arguments) };
    }
  }
  return null;
}

/**
 * 本轮的记忆写入（与采集器同一口径）：一轮从时间为 intentTs、带记忆意图的那条用户消息开始，到下一条用户消息（来源为空或
 * USER_EXPLICIT）或 10 分钟无新活动（模型回复与记忆写入的结果算活动）为止；工具调用与随后的工具结果按先进先出配对，
 * 结果以「记忆已保存 / 记忆已修订」开头为 ok，以「记忆未保存 / 记忆未修订」开头为 failed，没等到结果为 unknown。
 * 返回 [{ tool, args, status, ts }]
 */
export function findTurnMemoryWrites(entries, intentTs) {
  const list = Array.isArray(entries) ? entries : [];
  let start = list.findIndex((e) => isExplicitUserInput(e) && entryTs(e) === intentTs && detectMemoryIntent(cleanUserInputText(e.content)));
  if (start < 0) start = list.findIndex((e) => isExplicitUserInput(e) && entryTs(e) === intentTs);
  if (start < 0) return [];
  const out = [];
  const queue = [];
  let lastActivity = entryTs(list[start]);
  for (let i = start + 1; i < list.length; i += 1) {
    const e = list[i];
    const ts = entryTs(e);
    if (isExplicitUserInput(e)) break;
    if (lastActivity > 0 && ts > 0 && ts - lastActivity >= INTENT_TURN_IDLE_MS) break;
    const type = String(e?.type || '').toUpperCase();
    if (type === 'PLANNER_RESPONSE') {
      if (ts > 0) lastActivity = ts;
      for (const tc of Array.isArray(e.tool_calls) ? e.tool_calls : []) {
        const write = memoryWriteCallOf(tc);
        const item = write ? { ...write, status: 'unknown', ts } : null;
        if (item) out.push(item);
        queue.push(item);
      }
      continue;
    }
    if (type === 'GENERIC' && typeof e.content === 'string' && queue.length > 0) {
      const item = queue.shift();
      if (!item) continue;
      if (ts > 0) lastActivity = ts;
      if (e.content.includes('记忆已保存') || e.content.includes('记忆已修订')) item.status = 'ok';
      else if (e.content.includes('记忆未保存') || e.content.includes('记忆未修订')) item.status = 'failed';
    }
  }
  return out;
}

/**
 * 把样本按时间对齐到采集器产出的记忆意图线索：取时间差最小、且在容差内的线索，每条线索只对齐一次
 * （同一会话多次「记一下」各自对齐，不按原话前缀匹配）
 */
export function alignIntentSignals(intents, signals, { toleranceMs = INTENT_ALIGN_TOLERANCE_MS } = {}) {
  const used = new Set();
  return intents.map((intent) => {
    const target = Date.parse(String(intent?.at || ''));
    let best = null;
    let bestGap = Infinity;
    for (const s of signals) {
      if (s.signalType !== 'memory_intent' || used.has(s)) continue;
      const gap = Number.isFinite(target) ? Math.abs(Number(s.ts) - target) : Infinity;
      if (gap <= toleranceMs && gap < bestGap) {
        best = s;
        bestGap = gap;
      }
    }
    if (best) used.add(best);
    return best;
  });
}

/**
 * ④「记一下」回放：返回每条样本的识别、是否当轮记下与去向。dataDir 为临时插件数据目录：没记下的样本经线上同一套
 * createFallbackMemoryProposals 写进它的收件箱，按入库结果判定（新建或合并到已有待审提案都算进了收件箱）
 */
export function replayMemoryIntents({ sample, appDataDir, dataDir, now = Date.now() }) {
  if (!dataDir) throw new Error('replayMemoryIntents 需要临时插件数据目录 dataDir（兜底提案写进它的收件箱）');
  const intents = Array.isArray(sample?.intents) ? sample.intents : [];
  const summaries = new Map(readConversationSummaries({
    appDataDir,
    conversationIds: Array.from(new Set(intents.map((i) => i.conversationId)))
  }).map((s) => [s.conversationId, s]));
  const byConv = new Map();
  intents.forEach((intent, index) => {
    if (!byConv.has(intent.conversationId)) byConv.set(intent.conversationId, []);
    byConv.get(intent.conversationId).push({ intent, index });
  });
  const results = new Array(intents.length);
  for (const [conversationId, items] of byConv.entries()) {
    const paths = transcriptPaths(appDataDir, conversationId);
    const entries = readJsonl(paths.plain).length > 0 ? readJsonl(paths.plain) : readJsonl(paths.full);
    // 与采集器一致：会话所属工作区取会话摘要库记录（无工作区会话为空，兜底提案进全局）
    const wsRoot = resolveWorkspaceRootFor(summaries.get(conversationId), '');
    let wsHash = '';
    try {
      wsHash = wsRoot ? computeWorkspaceHash(wsRoot, { requireExists: false }) : '';
    } catch {
      wsHash = '';
    }
    const signals = extractTranscriptFrictionSignals(entries, freshCollectorState(), { conversationId, workspaceHash: wsHash, now });
    const aligned = alignIntentSignals(items.map((x) => x.intent), signals);
    items.forEach(({ intent, index }, i) => {
      const hit = aligned[i];
      const row = { conversationId, at: intent.at, detected: Boolean(hit), signalTs: hit ? Number(hit.ts) : 0, saved: false, destination: '', inbox: '', pass: false };
      if (hit) {
        row.saved = hit.payload.saved === true;
        // 原话按兜底补记的同一套规则归入的 §2.5 类别（本轮写入落点 + 语气与内容），供人工对照去向
        const quoteRoute = buildIntentProposal({
          conversationId,
          workspaceHash: wsHash,
          workspaceRoot: wsRoot,
          ts: Number(hit.ts) || 0,
          quote: String(hit.payload.quote || ''),
          writes: Array.isArray(hit.payload.writes) ? hit.payload.writes : []
        }).evidence.route;
        row.quoteRoute = quoteRoute;
        row.quoteRouteLabel = MEMORY_ROUTES[quoteRoute]?.label || '';
        if (row.saved) {
          // 只认本轮（到下一条用户消息或 10 分钟无新活动为止）结果没有失败的写入，后面轮次的 memory_save 不算
          const writes = findTurnMemoryWrites(entries, Number(hit.ts) || 0).filter((w) => w.status !== 'failed');
          const routes = writes
            .filter((w) => w.tool === 'memory_save')
            .map((w) => routeMemorySaveInput({ ...w.args, type: w.args.type, workspaceRoot: w.args.workspaceRoot || '' }))
            .filter(Boolean);
          row.turnWrites = writes.map((w) => ({ tool: w.tool, status: w.status, ...(w.tool === 'memory_update' ? { id: Number(w.args.id) || 0 } : {}) }));
          row.destination = routes.map((r) => `${r.kind}:${r.target}:${r.governance}`).join('、');
          row.routeMatchesQuote = routes.some((r) => r.kind === quoteRoute);
          row.pass = routes.length > 0;
        } else {
          const res = createFallbackMemoryProposals([hit], { dataDir, skipIfLocked: false, now, resolveWorkspaceRoot: () => wsRoot });
          const dedupeKey = `memory_intent:${conversationId}:${Number(hit.ts) || 0}`;
          const proposal = listInboxProposals({ dataDir, status: 'pending' }).find((p) => p.dedupeKey === dedupeKey) || null;
          row.inbox = res.created > 0 ? 'created' : (res.merged > 0 ? 'merged' : 'rejected');
          row.proposalId = proposal?.id || 0;
          row.destination = proposal ? `inbox:${proposal.targetKind}` : '';
          row.proposalRoute = String(proposal?.evidence?.route || '');
          row.pass = Boolean(proposal);
        }
      }
      results[index] = row;
    });
  }
  const passed = results.filter((r) => r.pass).length;
  return { total: results.length, passed, allPassed: passed === results.length && results.length > 0, results };
}
