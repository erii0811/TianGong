/**
 * 龙骑士（Dragon Rider）Antigravity 只读会话与轨迹取证层
 * - 零第三方依赖（仅 Node.js 内置模块含 node:sqlite 只读连接）
 * - 仅服务于：
 *   1. M3 只读子代理提案/复核成员校验（readDragonMember / readConversationFamilySummaries）
 *   2. 宿主命令回执解析（collectDragonReceipts）
 *   3. 钩子子代理/自动化豁免与压缩次数检测（getConversationHierarchy / countTranscriptCompactions）
 *   4. 与官方天工共存时的只读蓝图写锁礼让（readTianGongWriteLockReadOnly）
 */

import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  decodeFields,
  stringField
} from './protobuf.mjs';
import {
  isSafeConversationId,
  hostAppDir,
  parseWorkspaceUri,
  requirePlainPath,
  unwrapJsonString
} from './plugin-meta.mjs';
import {
  classifyToolResult,
  commandExitCode,
  extractBackgroundTaskId,
  isTimerNotificationBody,
  pendingToolBatch,
  resultHeader,
  toolCallKey
} from './tool-result.mjs';
import { dragonCommandReceipt } from './dragon-proof.mjs';
import { normalizeWorkspaceRoot, resolveGitMainWorktreeRoot } from './workspace-key.mjs';
import { digest } from '../../packages/cat-ride-dragon/src/worktree.mjs';

const SUMMARY_IN_CHUNK_SIZE = 400;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_DESCRIPTOR_BYTES = 128 * 1024;
const SUMMARY_FIELDS = [
  'conversation_id', 'title', 'preview', 'step_count', 'last_modified_time',
  'workspace_uris', 'status', 'source', 'project_id', 'agent_name',
  'parent_conversation_id', 'nesting_depth', 'not_fully_idle', 'killed',
  'last_user_input_time', 'last_user_input_step_index', 'group_id',
  'raw_summary', 'trajectory_type',
];

export function getAntigravityRoot(overrideRoot) {
  if (overrideRoot && typeof overrideRoot === 'string' && overrideRoot.trim()) {
    return overrideRoot.trim();
  }
  return hostAppDir();
}

export function isAutomationHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const source = String(payload.source || payload.triggerSource || payload.conversationSource || '').trim().toLowerCase();
  if (source.includes('automation') || source.includes('schedule') || source.includes('cron')) return true;
  if (payload.isAutomation === true || payload.automationId) return true;
  return false;
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');
    return db;
  } catch (err) {
    try { db.close(); } catch { /* noop */ }
    throw err;
  }
}

function getTableColumns(db, tableName) {
  const cols = new Set();
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    for (const r of rows) {
      if (r?.name) cols.add(String(r.name).toLowerCase());
    }
  } catch { /* ignore */ }
  return cols;
}

function hasConversationParentsTable(db) {
  const cols = getTableColumns(db, 'conversation_parents');
  return cols.has('parent_id') && cols.has('conversation_id');
}

function buildSummarySelectSql(cols) {
  return SUMMARY_FIELDS.map((col) => {
    if (cols.has(col)) return col;
    if (col === 'step_count' || col === 'nesting_depth' || col === 'not_fully_idle' || col === 'killed' || col === 'trajectory_type') {
      return `0 AS ${col}`;
    }
    if (col === 'raw_summary' || col === 'last_user_input_step_index') {
      return `NULL AS ${col}`;
    }
    return `'' AS ${col}`;
  }).join(', ');
}

function parseWorkspaceUrisField(raw) {
  if (Array.isArray(raw)) return raw.map((u) => String(u || '').trim()).filter(Boolean);
  const s = String(raw || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map((u) => String(u || '').trim()).filter(Boolean);
    } catch { /* fallback */ }
  }
  if (s.includes('\n')) return s.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
  if (/,(?=(?:file|vscode-remote|ssh):\/\/)/i.test(s)) {
    return s.split(/,(?=(?:file|vscode-remote|ssh):\/\/)/i).map((u) => u.trim()).filter(Boolean);
  }
  return [s];
}

function parseModifiedTimeMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : 0;
}

function decodeSummaryForkParentId(rawSummary, selfId) {
  if (!rawSummary) return '';
  try {
    const fields = decodeFields(rawSummary);
    const parentId = stringField(fields, 24);
    if (parentId && parentId !== selfId) return parentId;
  } catch { /* ignore */ }
  return '';
}

function readConversationForkInfo(conversationId, appDataDir) {
  if (!isSafeConversationId(conversationId)) return false;
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return false;
    const cols = getTableColumns(db, 'parent_references');
    if (!cols.size) return false;
    const row = db.prepare('SELECT COUNT(1) AS cnt FROM parent_references').get();
    return Number(row?.cnt || 0) > 0;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function isTopLevelForkSummaryRow(row, { appDataDir, forkCheckCache, checkDbIfAmbiguous = false } = {}) {
  if (!row) return false;
  const cid = String(row.conversation_id || '').trim();
  if (!cid) return false;
  if (decodeSummaryForkParentId(row.raw_summary, cid)) return true;
  if (Number(row.trajectory_type) === 22) return true;
  if (!checkDbIfAmbiguous) return false;
  if (forkCheckCache?.has(cid)) return forkCheckCache.get(cid);
  const res = readConversationForkInfo(cid, appDataDir);
  forkCheckCache?.set(cid, res);
  return res;
}

function enrichAndFormatSummaryRows(db, rows, { hasParentsTable = false, preloadedParentMap = null, appDataDir, forkCheckCache } = {}) {
  const parentFallbackById = preloadedParentMap ? new Map(preloadedParentMap) : new Map();
  const localForkCache = forkCheckCache || new Map();
  const rowById = new Map();
  const forkParentById = new Map();

  for (const r of rows) {
    const cid = String(r?.conversation_id || '').trim();
    if (!cid) continue;
    rowById.set(cid, r);
    const forkParent = decodeSummaryForkParentId(r.raw_summary, cid);
    if (forkParent) forkParentById.set(cid, forkParent);
  }

  if (hasParentsTable && rows.length > 0) {
    const missingParentIds = [];
    const seen = new Set();
    for (const r of rows) {
      const cid = String(r?.conversation_id || '').trim();
      const directParent = String(r?.parent_conversation_id || '').trim();
      if (!cid || directParent || parentFallbackById.has(cid) || seen.has(cid)) continue;
      if (isTopLevelForkSummaryRow(r, { appDataDir, forkCheckCache: localForkCache, checkDbIfAmbiguous: false })) continue;
      seen.add(cid);
      missingParentIds.push(cid);
    }
    if (missingParentIds.length > 0) {
      try {
        for (let i = 0; i < missingParentIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
          const chunk = missingParentIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          const relRows = db
            .prepare(`SELECT conversation_id, parent_id FROM conversation_parents WHERE conversation_id IN (${placeholders})`)
            .all(...chunk);
          for (const rel of relRows) {
            const cid = String(rel?.conversation_id || '').trim();
            const pid = String(rel?.parent_id || '').trim();
            if (!cid || !pid || parentFallbackById.has(cid)) continue;
            const targetRow = rowById.get(cid);
            if (isTopLevelForkSummaryRow(targetRow, { appDataDir, forkCheckCache: localForkCache, checkDbIfAmbiguous: true })) continue;
            parentFallbackById.set(cid, pid);
          }
        }
      } catch { /* ignore */ }
    }
  }

  const out = [];
  for (const r of rows) {
    const conversationId = String(r?.conversation_id || '').trim();
    if (!conversationId) continue;
    const workspaceUris = parseWorkspaceUrisField(r.workspace_uris);
    const workspaces = workspaceUris.map((u) => parseWorkspaceUri(u)).filter((w) => w.path || w.name);
    const status = String(r.status || '');
    const notFullyIdle = Boolean(r.not_fully_idle);
    const killed = Boolean(r.killed);
    const directParent = String(r.parent_conversation_id || '').trim();
    const isTopFork = !directParent && isTopLevelForkSummaryRow(r, {
      appDataDir,
      forkCheckCache: localForkCache,
      checkDbIfAmbiguous: parentFallbackById.has(conversationId),
    });
    const parentConversationId = directParent || (isTopFork ? '' : (parentFallbackById.get(conversationId) || ''));
    const forkParentConversationId = forkParentById.get(conversationId) || '';
    const rawStepIdx = r.last_user_input_step_index;
    const lastUserInputStepIndex = (rawStepIdx !== null && rawStepIdx !== undefined && rawStepIdx !== '' && Number.isFinite(Number(rawStepIdx)))
      ? Math.trunc(Number(rawStepIdx))
      : null;

    out.push({
      conversationId,
      title: String(r.title || '').trim(),
      preview: String(r.preview || '').trim(),
      stepCount: Math.max(0, Number(r.step_count) || 0),
      lastModifiedTime: String(r.last_modified_time ?? ''),
      lastModifiedMs: parseModifiedTimeMs(r.last_modified_time),
      workspaceUris,
      workspaces,
      status,
      source: String(r.source || ''),
      projectId: String(r.project_id || ''),
      agentName: String(r.agent_name || '').trim(),
      parentConversationId,
      forkParentConversationId,
      isForked: Boolean(forkParentConversationId || isTopFork),
      nestingDepth: Math.max(0, Number(r.nesting_depth) || 0),
      notFullyIdle,
      killed,
      isRunning: !killed && (status === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle),
      lastUserInputTime: String(r.last_user_input_time ?? ''),
      lastUserInputMs: parseModifiedTimeMs(r.last_user_input_time),
      lastUserInputStepIndex,
      groupId: String(r.group_id || ''),
    });
  }
  return out;
}

/**
 * 只读定向查询会话家族摘要（向上查祖先、向下按层查后代，Fail-Open）
 */
export function readConversationFamilySummaries(
  anchorConversationId,
  { appDataDir, maxAncestorHops = 8, maxDescendantDepth = 6 } = {}
) {
  const anchorId = String(anchorConversationId || '').trim();
  if (!anchorId) return [];

  const safeMaxUp = Number.isFinite(Number(maxAncestorHops))
    ? Math.max(0, Math.min(32, Math.floor(Number(maxAncestorHops))))
    : 8;
  const safeMaxDown = Number.isFinite(Number(maxDescendantDepth))
    ? Math.max(0, Math.min(32, Math.floor(Number(maxDescendantDepth))))
    : 6;

  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return [];

    const cols = getTableColumns(db, 'conversation_summaries');
    if (!cols.has('conversation_id')) return [];

    const selectSql = buildSummarySelectSql(cols);
    const hasParentCol = cols.has('parent_conversation_id');
    const hasParentsTable = hasConversationParentsTable(db);

    const rowById = new Map();
    const fetchedIds = new Set();
    const parentByChild = new Map();
    const forkCheckCache = new Map();

    const fetchRowsByIds = (ids) => {
      const pending = [];
      for (const rawId of ids) {
        const cid = String(rawId || '').trim();
        if (cid && !fetchedIds.has(cid)) {
          fetchedIds.add(cid);
          pending.push(cid);
        }
      }
      if (!pending.length) return;
      for (let i = 0; i < pending.length; i += SUMMARY_IN_CHUNK_SIZE) {
        const chunk = pending.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const fetched = db
          .prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
          .all(...chunk);
        for (const r of fetched) {
          const cid = String(r?.conversation_id || '').trim();
          if (cid) rowById.set(cid, r);
        }
        if (hasParentsTable) {
          const needParent = chunk.filter((cid) => {
            const existing = rowById.get(cid);
            const direct = String(existing?.parent_conversation_id || '').trim();
            if (direct || parentByChild.has(cid)) return false;
            if (existing && isTopLevelForkSummaryRow(existing, { appDataDir, forkCheckCache, checkDbIfAmbiguous: false })) return false;
            return true;
          });
          if (needParent.length > 0) {
            try {
              const relPh = needParent.map(() => '?').join(', ');
              const relRows = db
                .prepare(`SELECT conversation_id, parent_id FROM conversation_parents WHERE conversation_id IN (${relPh})`)
                .all(...needParent);
              for (const rel of relRows) {
                const cid = String(rel?.conversation_id || '').trim();
                const pid = String(rel?.parent_id || '').trim();
                if (!cid || !pid || parentByChild.has(cid)) continue;
                const existing = rowById.get(cid);
                if (existing && isTopLevelForkSummaryRow(existing, { appDataDir, forkCheckCache, checkDbIfAmbiguous: true })) continue;
                parentByChild.set(cid, pid);
              }
            } catch { /* ignore */ }
          }
        }
      }
    };

    const resolveParentId = (cid) => {
      const existing = rowById.get(cid);
      const direct = String(existing?.parent_conversation_id || '').trim();
      if (direct) return direct;
      if (existing && isTopLevelForkSummaryRow(existing, { appDataDir, forkCheckCache, checkDbIfAmbiguous: parentByChild.has(cid) })) return '';
      return parentByChild.get(cid) || '';
    };

    fetchRowsByIds([anchorId]);
    let rootId = anchorId;
    let cursorParent = resolveParentId(anchorId);
    const seenUp = new Set([anchorId]);
    let hops = 0;
    while (cursorParent && hops < safeMaxUp && !seenUp.has(cursorParent)) {
      seenUp.add(cursorParent);
      rootId = cursorParent;
      fetchRowsByIds([cursorParent]);
      cursorParent = resolveParentId(cursorParent);
      hops += 1;
    }

    const visitedDown = new Set([rootId]);
    let frontier = [rootId];
    for (let depth = 1; depth <= safeMaxDown && frontier.length > 0; depth += 1) {
      const nextFrontier = [];
      const relCandidates = [];
      const relMissingIds = [];
      const relMissingSeen = new Set();

      for (let i = 0; i < frontier.length; i += SUMMARY_IN_CHUNK_SIZE) {
        const chunk = frontier.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');

        if (hasParentCol) {
          const directRows = db
            .prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE parent_conversation_id IN (${placeholders})`)
            .all(...chunk);
          for (const r of directRows) {
            const cid = String(r?.conversation_id || '').trim();
            if (!cid) continue;
            rowById.set(cid, r);
            fetchedIds.add(cid);
            if (!visitedDown.has(cid)) {
              visitedDown.add(cid);
              nextFrontier.push(cid);
            }
          }
        }

        if (hasParentsTable) {
          try {
            const relRows = db
              .prepare(`SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id IN (${placeholders})`)
              .all(...chunk);
            for (const rel of relRows) {
              const cid = String(rel?.conversation_id || '').trim();
              const pid = String(rel?.parent_id || '').trim();
              if (!cid || !pid || visitedDown.has(cid)) continue;
              relCandidates.push([cid, pid]);
              if (!rowById.has(cid) && !relMissingSeen.has(cid)) {
                relMissingSeen.add(cid);
                relMissingIds.push(cid);
              }
            }
          } catch { /* ignore */ }
        }
      }

      if (relCandidates.length > 0) {
        const tempFetched = new Map();
        for (let i = 0; i < relMissingIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
          const chunk = relMissingIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          try {
            const fetched = db
              .prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
              .all(...chunk);
            for (const r of fetched) {
              const cid = String(r?.conversation_id || '').trim();
              if (cid) tempFetched.set(cid, r);
            }
          } catch { /* ignore */ }
        }
        for (const [cid, pid] of relCandidates) {
          if (visitedDown.has(cid)) continue;
          const candidateRow = rowById.get(cid) || tempFetched.get(cid) || null;
          if (candidateRow && isTopLevelForkSummaryRow(candidateRow, { appDataDir, forkCheckCache, checkDbIfAmbiguous: true })) continue;
          if (candidateRow) {
            rowById.set(cid, candidateRow);
            fetchedIds.add(cid);
          }
          if (!parentByChild.has(cid)) parentByChild.set(cid, pid);
          visitedDown.add(cid);
          nextFrontier.push(cid);
        }
      }

      frontier = nextFrontier;
    }

    const formatted = enrichAndFormatSummaryRows(db, Array.from(rowById.values()), {
      hasParentsTable,
      preloadedParentMap: parentByChild,
      appDataDir,
      forkCheckCache,
    });
    formatted.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
    return formatted;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 识别当前会话层级（是否为子代理 / 自动化任务）
 */
export function getConversationHierarchy(conversationId, { appDataDir } = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  try {
    const family = readConversationFamilySummaries(cid, { appDataDir, maxAncestorHops: 4, maxDescendantDepth: 0 });
    const self = family.find((r) => r.conversationId === cid);
    if (!self) return null;
    const lowerSource = String(self.source || '').toLowerCase();
    return {
      self: {
        conversationId: cid,
        parentConversationId: self.parentConversationId || '',
        isChild: Boolean(self.parentConversationId || self.nestingDepth > 0),
        isAutomation: lowerSource.includes('automation') || lowerSource.includes('schedule') || lowerSource.includes('cron'),
        agentName: self.agentName || '',
      },
    };
  } catch {
    return null;
  }
}

/**
 * 统计会话轨迹中的上下文压缩次数（用于 PreInvocation 压缩后重注入）
 */
export function countTranscriptCompactions(conversationId, { appDataDir } = {}) {
  if (!isSafeConversationId(conversationId)) return 0;
  try {
    const file = join(getAntigravityRoot(appDataDir), 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) return 0;
    const raw = readFileSync(file, 'utf8');
    const matches = raw.match(/"type"\s*:\s*"(?:COMPACTION|CONTEXT_COMPACTION|SUMMARIZATION)"/g);
    return matches ? matches.length : 0;
  } catch {
    return 0;
  }
}

function localPath(root, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const abs = resolve(root, raw.startsWith('file:') ? fileURLToPath(raw) : raw);
    const rel = relative(resolve(root), abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return '';
    return rel;
  } catch {
    return '';
  }
}

function creationReceipt(body, args) {
  try {
    const text = String(body || '');
    const m = /"conversationId"\s*:\s*"([^"]+)"/.exec(text);
    const id = String(m?.[1] || '').trim();
    const typeName = String(unwrapJsonString(args.TypeName || args.typeName || '')).trim();
    const role = String(unwrapJsonString(args.Role || args.role || '')).trim();
    if (!/^[a-z0-9_-]+$/i.test(id) || !role || !typeName) return null;
    return { id: digest(id), typeName, role };
  } catch {
    return null;
  }
}

function delegationBody(args) {
  const fields = ['Prompt', 'prompt', 'Task', 'task', 'Message', 'message', 'Instructions', 'instructions'];
  const present = fields.filter((k) => Object.hasOwn(args, k));
  if (String(unwrapJsonString(args.Role ?? args.role)).trim() === 'M3 Review') {
    if (present.length !== 1 || ['Role', 'TypeName', 'Model'].some((k) => k in args && k[0].toLowerCase() + k.slice(1) in args)
      || Object.keys(args).some((k) => ![...fields, 'TypeName', 'typeName', 'Role', 'role', 'Model', 'model'].includes(k))
      || ['Model', 'model'].some((k) => k in args && (typeof args[k] !== 'string' ||
        !/^(?:[\w.-]+|Gemini [\w. -]{1,64} \((?:Low|Medium|High|XHigh|Max)\))$/.test(args[k])))) {
      return '';
    }
  }
  return String(args[present[0]] || '');
}

// Only a complete, successful, structured review result is exempt. Findings
// and file names may contain "1 skipped" without reporting a skipped command.
function skippedTests(content, proof) {
  return proof.dragon?.operation !== 'review' &&
    /(?:\b[1-9]\d*\s+(?:skipped|pending)\b|\bskipped\s*[:=]?\s*[1-9]|跳过\s*[1-9])/i.test(content || '');
}

/**
 * 解析 Antigravity `transcript_full.jsonl` 中的宿主回执（供 M3 双向交接与独立复核校验）
 */
export function collectDragonReceipts(entries, root, { delegation = false, patchReads = false } = {}) {
  const out = [];
  let batch = null;
  let pending = [];
  let requests = [];
  const bgCommandsByTaskId = new Map();

  const flushIncomplete = () => {
    if (!batch?.remaining.size) return;
    for (const call of requests) {
      if (call.name === 'run_command') {
        const command = String(call.args?.CommandLine || '').trim();
        if (out.some((r) => r.command === command)) {
          out.push({ name: call.name, command, cwd: call.args?.Cwd || call.args?.WorkingDirectory || '', at: call.at, passed: false });
        }
      }
    }
  };

  for (const entry of entries) {
    if (entry.type === 'PLANNER_RESPONSE') {
      flushIncomplete();
      pending = [];
      requests = (entry.tool_calls || []).map((call) => ({
        ...call,
        model: entry.model,
        truncated: Boolean(entry.truncated_fields?.length),
        at: Date.parse(entry.created_at),
        callKey: toolCallKey(call.id ?? call.tool_call_id),
      }));
      batch = pendingToolBatch(requests);
      continue;
    }

    if (entry.type === 'SYSTEM_NOTIFICATION' || entry.type === 'TASK_COMPLETION') {
      const rawBody = String(entry.content || '').trim();
      const header = resultHeader(entry.content);
      if (isTimerNotificationBody(rawBody) || isTimerNotificationBody(header.body)) continue;
      const taskId = String(entry.task_id ?? entry.taskId ?? (extractBackgroundTaskId(rawBody) || extractBackgroundTaskId(header.body))).trim();
      const tracked = taskId ? bgCommandsByTaskId.get(taskId) : null;
      if (tracked) {
        const cls = classifyToolResult(entry, { command: true });
        const explicitCode = entry.exit_code ?? entry.exitCode ?? commandExitCode(header.body);
        const isTruncated = Boolean(entry.truncated_fields?.includes('content') || /The tool's output was truncated/.test(entry.content || ''));
        const passed = cls === 'completed' && explicitCode === 0 && !isTruncated;
        const proof = entry.type === 'TASK_COMPLETION' && !tracked.ambiguous && (passed || explicitCode === 3) &&
          !isTruncated && /catdragon/i.test(tracked.command) && extractBackgroundTaskId(rawBody) === taskId
          ? dragonCommandReceipt(tracked.command, header.body, explicitCode) : {};
        out.push({
          name: 'run_command',
          taskId,
          model: tracked.model,
          at: tracked.at,
          completedAt: Date.parse(header.completed || entry.created_at),
          passed,
          skipped: skippedTests(entry.content, proof),
          patches: [],
          path: '',
          ...proof,
          command: tracked.command,
          cwd: tracked.cwd,
          report: '',
        });
        if (cls !== 'started' && cls !== 'request') bgCommandsByTaskId.delete(taskId);
      }
      continue;
    }

    if (!batch || entry.type !== 'GENERIC') continue;
    const call = batch.take(entry);
    if (!call) continue;

    const { name, args = {}, model, at } = call;
    const lowerName = String(name || '').trim().toLowerCase();
    const header = resultHeader(entry.content);
    const completedAt = Date.parse(header.completed || entry.created_at);
    const command = lowerName === 'run_command';
    const cls = classifyToolResult(entry, { command });
    const range = lowerName === 'read_file' && /^Showing lines (\d+)-(\d+) of (\d+)\b/.exec(header.body);
    const fullRead = (delegation || patchReads) && range &&
      header.body + entry.content.slice(entry.content.trimEnd().length);
    const explicitExit = entry.exit_code ?? entry.exitCode ?? (command ? commandExitCode(header.body) : null);
    const contentTruncated = Boolean(entry.truncated_fields?.includes('content')
      || /The tool's output was truncated/.test(entry.content || '')
      || ((delegation || patchReads) && (call.truncated || call.truncated_fields?.length)));
    const passed = entry.status === 'DONE' && cls === 'completed'
      && (!command || (explicitExit === 0 && !contentTruncated))
      && (lowerName !== 'read_file' || Boolean(range && !contentTruncated));
    const cmd = command ? String(args.CommandLine || '').trim() : '';
    const cwd = args.Cwd || args.WorkingDirectory || '';

    if (command && cls === 'started') {
      const taskId = String(entry.task_id ?? entry.taskId ?? extractBackgroundTaskId(header.body)).trim();
      if (taskId) {
        bgCommandsByTaskId.set(taskId, { command: cmd, cwd, model, at, ambiguous: bgCommandsByTaskId.has(taskId) });
        batch.remaining.delete(call);
      }
    }

    const proof = command && (passed || (entry.status === 'DONE' && explicitExit === 3)) && !contentTruncated &&
      /catdragon/i.test(cmd) ? dragonCommandReceipt(cmd, header.body, explicitExit) : {};
    pending.push({
      name,
      model,
      at,
      passed,
      patches: [],
      ...(name === 'invoke_subagent' && passed ? { created: creationReceipt(header.body, args) } : {}),
      ...(name === 'send_message' && passed && args.Recipient
        ? { recipient: digest(String(unwrapJsonString(args.Recipient || ''))) } : {}),
      completedAt,
      ...(range ? { range: range.slice(1).map(Number) } : {}),
      ...(fullRead && passed && fullRead.includes('\n') ? { readBody: fullRead.slice(fullRead.indexOf('\n') + 1) } : {}),
      ...((delegation || patchReads) && range && typeof args.Path === 'string' && args.Path
        ? { fileDigest: digest(resolve(root, args.Path.startsWith('file:') ? fileURLToPath(args.Path) : args.Path)) } : {}),
      path: localPath(root, args.Path ?? args.TargetFile ?? args.path ?? args.filePath),
      command: cmd,
      ...(command && cls === 'started' ? { started: true } : {}),
      ...proof,
      cwd,
      skipped: command && skippedTests(entry.content, proof),
      report: contentTruncated ? '' : name === 'post_message' ? String(args.text || '').trim()
        : (delegation || patchReads) && name === 'send_message' ? String(args.Message || '')
        : (delegation || patchReads) && name === 'invoke_subagent' ? delegationBody(args) : '',
    });

    if (!batch.remaining.size) {
      out.push(...pending);
      pending = [];
      batch = null;
    }
  }

  flushIncomplete();
  return out;
}

function readDescriptor(row, dir) {
  if (!/^[\w-]+$/.test(row.parentConversationId)) return null;
  const file = join(dir, 'brain', row.parentConversationId, '.system_generated', 'subagents', `${row.conversationId}.json`);
  if (!requirePlainPath(file, { optional: true })) return null;
  if (statSync(file).size > MAX_DESCRIPTOR_BYTES) throw new Error('descriptor_too_large');
  const descriptor = JSON.parse(readFileSync(file, 'utf8'));
  if (descriptor.conversationId !== row.conversationId || !descriptor.subagentDescriptor) throw new Error('descriptor_invalid');
  return descriptor.subagentDescriptor;
}

function readMember(row, dir, root, opts) {
  if (!/^[\w-]+$/.test(row.conversationId)) throw new Error('invalid_member_id');
  const file = join(dir, 'brain', row.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  requirePlainPath(file);
  if (statSync(file).size > MAX_TRANSCRIPT_BYTES) throw new Error('transcript_too_large');
  const entries = readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const replies = entries.filter((e) => e.type === 'PLANNER_RESPONSE');
  const receipts = collectDragonReceipts(entries, root, opts);
  return {
    id: digest(row.conversationId),
    name: row.agentName,
    parent: row.parentConversationId,
    idle: row.status === 'CASCADE_RUN_STATUS_IDLE' && !row.notFullyIdle,
    killed: row.killed,
    descriptor: readDescriptor(row, dir),
    models: [...new Set(replies.map((e) => e.model))],
    receipts,
    tools: replies.flatMap((e) => (e.tool_calls || []).map((c) => c.name)),
    first: Date.parse(entries[0]?.created_at),
  };
}

/**
 * 校验 M3 指定只读子代理（Gemini 工程师或复核员）的宿主身份、工具与委托链路
 */
export function readDragonMember({ conversationId, memberId, workspaceRoot, appDataDir, replay = false }) {
  try {
    if (!conversationId || !memberId || !workspaceRoot || memberId === conversationId) return null;
    const rows = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 2 });
    const root = rows.find((row) => row.conversationId === conversationId);
    const child = rows.find((row) => row.conversationId === memberId);
    if (!root?.projectId || root.parentConversationId || (!replay && root.killed) || root.isForked
      || child?.parentConversationId !== conversationId || child.projectId !== root.projectId || child.isForked
      || child.isRunning || child.notFullyIdle || child.status !== 'CASCADE_RUN_STATUS_IDLE'
      || rows.some((r) => r.parentConversationId === memberId)
      || [root, child].some((row) => row.workspaceUris.length !== 1
        || relative(resolve(workspaceRoot), fileURLToPath(row.workspaceUris[0])))) {
      return null;
    }
    const dir = getAntigravityRoot(appDataDir);
    const member = readMember(child, dir, workspaceRoot, { delegation: true });
    const delegations = readMember(root, dir, workspaceRoot, { delegation: true }).receipts
      .filter((r) => r.passed && (r.created?.id === member.id || r.recipient === member.id));
    const created = delegations.filter((r) => r.created);
    if (created.length !== 1 || !member.descriptor
      || created[0].created.role !== member.descriptor.role
      || created[0].created.typeName !== member.descriptor.typeName
      || member.first < created[0].at) {
      return null;
    }
    return { ...member, delegations };
  } catch {
    return null;
  }
}

/**
 * 与官方天工和平共存时的纯只读蓝图写锁检查：
 * 若目标工作区存在活跃的 `.tiangong/swarm-blueprint.json` 且 `coordinatorWriteLocked === true`，
 * 返回该只读摘要对象供礼让拦截；绝不写入或迁移任何 `.tiangong/` 文件。
 */
export function readTianGongWriteLockReadOnly({ workspaces = [], workspacePaths = [] } = {}) {
  const roots = new Set(
    workspaces.filter((dir) => typeof dir === 'string' && dir.trim() && !dir.includes('\0'))
  );
  if (workspacePaths.length === 1 || roots.size === 0) {
    for (const p of workspacePaths) {
      if (typeof p === 'string' && p.trim() && !p.includes('\0')) roots.add(p);
    }
  }
  const paths = new Set();
  for (const ws of roots) {
    try {
      const norm = normalizeWorkspaceRoot(ws, { collapseWorktree: false, requireExists: false });
      for (let dir = resolve(norm); ; dir = dirname(dir)) {
        paths.add(join(dir, '.tiangong', 'swarm-blueprint.json'));
        if (existsSync(join(dir, '.git'))) {
          const mainRoot = resolveGitMainWorktreeRoot(dir);
          if (mainRoot) paths.add(join(mainRoot, '.tiangong', 'swarm-blueprint.json'));
          break;
        }
        if (dirname(dir) === dir) break;
      }
    } catch { /* ignore */ }
  }
  for (const bpPath of paths) {
    try {
      const parentSt = lstatSync(dirname(bpPath), { throwIfNoEntry: false });
      if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) continue;
      const st = lstatSync(bpPath, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 4 * 1024 * 1024) continue;
      const bp = JSON.parse(readFileSync(bpPath, 'utf8'));
      if (bp?.kind === 'engineering' && bp.runtime?.coordinatorWriteLocked === true
        && !['draft', 'completed', 'abandoned'].includes(bp.status)) {
        return bp;
      }
    } catch { /* ignore */ }
  }
  return null;
}
