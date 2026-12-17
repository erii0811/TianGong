/**
 * 推进验证时的事件和周期补采使用同一阶段编号。蓝图转交其他会话、收口、重写执行板
 * 都会改变更新时间，但不会产生第二次降级验证。
 */
import { createHash } from 'node:crypto';
import { safeSignalIdentifier } from './friction-log.mjs';
import { redactCredentialText } from './privacy-redact.mjs';

export const BLUEPRINT_DEGRADE_RULE = 'blueprint_verify_degraded';

export function blueprintDegradeEvent(bp, phase, { workspaceHash, conversationId, ts } = {}) {
  const verify = phase?.stages?.verify;
  if (verify?.mode !== 'degraded') return null;
  // 预案中未来才会执行的验证不当作既成事实。旧蓝图没有状态时保留明确的 degraded 声明。
  if (verify.status && !['completed', 'skipped'].includes(verify.status)) return null;
  const phaseId = String(phase.id || '').trim();
  if (!phaseId || !workspaceHash) return null;
  const key = JSON.stringify([workspaceHash, bp.id, bp.createdAt, phaseId]);
  const id = createHash('sha256').update(key).digest('hex').slice(0, 24);
  const reason = String(verify.degradedReason || '').trim() || String(bp.envCheck?.degradationPlan || '').trim();
  const detail = [reason, verify.evidence, ...(Array.isArray(bp.envCheck?.gaps) ? bp.envCheck.gaps : [])]
    .filter((v) => typeof v === 'string' && v.trim()).map((v) => redactCredentialText(v)).join('\n');
  return {
    id, ts, event: 'Blueprint', rule: BLUEPRINT_DEGRADE_RULE, action: 'info',
    conversationId: safeSignalIdentifier(conversationId || bp.activeConversationId || ''),
    workspaceHash, target: safeSignalIdentifier(phaseId), reason: detail || '蓝图验证模式为 degraded'
  };
}
