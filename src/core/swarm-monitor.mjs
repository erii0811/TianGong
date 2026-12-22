import { isAbsolute, relative, sep } from 'node:path';
import { workspacePaths } from './activation.mjs';
import { isAutomationHookPayload, readConversationFamilySummaries } from './antigravity-transcript.mjs';
import { isSafeConversationId } from './plugin-meta.mjs';
import { redactCredentialsDeep, redactIndexSecrets, redactSensitiveText } from './privacy-redact.mjs';

const MARKER = '【龙骑士看门狗自检】';
const SIGNALS = '暂停 [paused]、完成 [done]、取消 [cancelled] 或交接 [handoff]';
export const MONITOR_NOTICE =
  `本任务${SIGNALS}时，在本根会话公告板点名通知自己的 Monitor 停止轮询。暂停后仅由原协调者明确唤醒，交接后旧 Monitor 不跟随。不要强杀成员。`;
const EXIT_GUIDE =
  `\n${MARKER}仅在原任务允许监控时，每次发送 [stall] 或续订 schedule 前，先核对本根会话公告板上原协调者对本次委派的最新通知。` +
  `遇到${SIGNALS}，或无法确认仍归本任务，停止 [stall] 和轮询，不再续订。用 manage_task 仅取消自己为本任务设置且能确认归属的定时器，静默休眠。` +
  '忽略其他任务、成员和引用中的信号。暂停后只等原协调者明确恢复，完成、取消或交接后退出，不跟随新任务。不得强杀成员。';

// Native workers may receive no hooks. Scope the advisory to the coordinator
// creating this monitor, never to a task found by searching the workspace.
export function isMonitorCoordinator(payload, self) {
  const id = payload.conversationId;
  if (!isSafeConversationId(id) || self?.conversationId !== id || !self.projectId?.trim() ||
      (payload.projectId && payload.projectId !== self.projectId) ||
      (payload.rootConversationId && payload.rootConversationId !== id)) return false;
  for (const row of [payload, self]) {
    if (row.parentConversationId || row.nestingDepth || row.isChild || row.isForked || row.killed ||
        row.forkParentConversationId || isAutomationHookPayload(row) ||
        (row.agentName && !/^coordinator$/i.test(row.agentName))) return false;
  }
  const roots = self.workspaces?.map(ws => ws.path).filter(path => path && isAbsolute(path));
  if (!roots?.length) return false;
  const declared = payload.workspaceRoot || payload.workspacePaths?.length;
  if (!declared && !payload.cwd) return false;
  if (declared && !workspacePaths(payload).every(path => isAbsolute(path) &&
      roots.some(root => !relative(root, path)))) return false;
  if (!payload.cwd) return true;
  const [cwd] = workspacePaths({ cwd: payload.cwd });
  return isAbsolute(cwd) && roots.some(root => {
    const path = relative(root, cwd);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  });
}

export function attachMonitorGuide(payload, route, ctx) {
  const { result, role } = route;
  if (result.decision !== 'allow' || role !== 'monitor') return result;
  const args = payload.toolCall.args;
  // Narrator shares model routing but has no watchdog duties. Skip batches
  // where one brief may also be used by other members.
  if (!/^(?:add|create)$/i.test(args.action.trim()) || /narrator/i.test(args.name) ||
      args.tasks !== undefined || (args.n !== undefined && args.n !== 1)) return result;
  const brief = result.overwrite?.brief ?? args.brief;
  if (typeof brief !== 'string' || !brief.trim() || brief.includes(MARKER) ||
      brief.includes('【天工看门狗暂停守卫】') || !isSafeConversationId(payload.conversationId)) return result;
  const [self] = readConversationFamilySummaries(payload.conversationId, {
    appDataDir: ctx.appDataDir, maxAncestorHops: 0, maxDescendantDepth: 0,
  });
  if (!isMonitorCoordinator(payload, self)) return result;
  // A brief rewrite echoes the entire input to the host. If it isn't safe,
  // retain the independent model and effort patch without echoing any text.
  const overwrite = { ...result.overwrite, brief: brief + EXIT_GUIDE };
  const check = redactCredentialsDeep(overwrite);
  if (check.failed || check.count || check.value.brief !== overwrite.brief ||
      redactSensitiveText(brief) !== brief || redactIndexSecrets(brief) !== brief) return result;
  return { ...result, overwrite };
}
