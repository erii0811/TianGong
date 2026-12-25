import { createHash } from 'node:crypto';
import { countTranscriptCompactions, getConversationHierarchy, isAutomationHookPayload, readConversationFamilySummaries } from '../core/antigravity-transcript.mjs';
import { isGatewayConfirmed, MODEL_CREDENTIAL_SEG_RE, readGateway } from '../core/gateway-models.mjs';
import { stripCodeBlocksAndInlineCode } from '../core/shell-parse.mjs';
import { getStateKey, markStateKey } from '../core/state.mjs';
import { isSafeConversationId } from '../core/plugin-meta.mjs';
import { formatRoleTable, routeTool, sanitizeRouting } from '../core/swarm-routing.mjs';
import { attachMonitorGuide, isMonitorCoordinator, MONITOR_NOTICE } from '../core/swarm-monitor.mjs';
import { recordDecision, recordToolCompletion, verifyPending } from '../core/swarm-receipts.mjs';
import { detectCredentialLabel, redactCredentialsDeep } from '../core/privacy-redact.mjs';

const pendingDecisionByCtx = new WeakMap();

function isGatewayActive(gateway) {
  return Boolean(gateway && (isGatewayConfirmed(gateway) || gateway.sourceStatus === 'unconfirmed'));
}

function resolveHookGateway(ctx) {
  if (ctx && Object.hasOwn(ctx, 'gateway') && ctx.gateway !== undefined) {
    return ctx.gateway;
  }
  return readGateway(ctx?.gatewayOptions);
}

function selectRoutingInputs(ctx, gateway) {
  const qg = ctx?.settings?.modules?.quotaGuard;
  const gatewayActive = isGatewayActive(gateway);
  const modelRouting = (!gatewayActive && qg?.modelRouting?.gateway === true && qg?.nativeRouting)
    ? qg.nativeRouting
    : qg?.modelRouting;
  const gatewayRouting = qg?.gatewayRouting;
  return { modelRouting, gatewayRouting, gatewayActive };
}

function extractCallerModel(payload, ctx) {
  const raw = (typeof payload?.callerModel === 'string' && payload.callerModel)
    ? payload.callerModel
    : (typeof payload?.model === 'string' && payload.model)
      ? payload.model
      : (typeof ctx?.callerModel === 'string' && ctx.callerModel)
        ? ctx.callerModel
        : '';
  if (!raw) return '';
  if (MODEL_CREDENTIAL_SEG_RE.test(raw) || detectCredentialLabel(raw)) return '';
  return raw;
}

function isOverwriteClean(overwrite) {
  if (!overwrite || typeof overwrite !== 'object' || Array.isArray(overwrite)) return false;
  try {
    const check = redactCredentialsDeep(overwrite);
    if (check.failed || check.count) return false;
    const rawJson = JSON.stringify(overwrite);
    return Boolean(rawJson) && JSON.stringify(check.value) === rawJson;
  } catch {
    return false;
  }
}

function commitRouteDecision(payload, pending, finalResult, ctx) {
  const { route, gateway, callerModel } = pending;
  const mode = route.mode === 'gateway' ? 'gateway' : 'native';
  const roleSelection = typeof route.roleSelection === 'string' ? route.roleSelection : '';
  const gatewayConfigVersion = mode === 'gateway'
    ? (route.gatewayConfigVersion || (isGatewayActive(gateway) ? (gateway.configVersion || '') : ''))
    : '';
  try {
    recordDecision(payload, route, ctx, {
      finalResult,
      gateway,
      mode,
      callerModel: Object.hasOwn(route, 'callerModel')
        ? (typeof route.callerModel === 'string' ? route.callerModel : '')
        : callerModel,
      roleSelection,
      gatewayConfigVersion,
    });
  } catch {
    /* logging is optional */
  }
}

function roleTable(payload, ctx) {
  const id = payload.conversationId;
  if (!isSafeConversationId(id) || isAutomationHookPayload(payload) ||
      (payload.rootConversationId && payload.rootConversationId !== id)) return;
  const input = stripCodeBlocksAndInlineCode(String(payload.lastUserInput || ''));
  if (/不要开启|不(?:允许|要)派|do not use|解释一下|举例|什么是|how to use|what is/i.test(input)) return;
  if (/(?:不要|禁止|不许|别|勿|无需)\s*(?:使用|用|开|启用|调用)?\s*(?:派工|子代理|蜂群|\/swarm)|\b(?:no swarm|do not delegate)\b/i.test(input)) return;
  const explicit = /(?:^|[\s，。；])\/swarm(?=$|[\s，。；,.!?！？])/i.test(input);
  const key = id + '::swarmTable';
  const previous = getStateKey(key, ctx);
  const family = readConversationFamilySummaries(id, { appDataDir: ctx.appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
  const self = family.find(row => row.conversationId === id);
  if (self?.parentConversationId || self?.nestingDepth || isAutomationHookPayload(self) ||
    /^(?:swarm[-_])?(monitor|narrator)(?:[-_]?\d+)?$/i.test(self?.agentName)) return;
  if (!explicit && !family.some(row => row.parentConversationId === id && row.isRunning && row.agentName)) return;

  const gateway = resolveHookGateway(ctx);
  const { modelRouting, gatewayRouting, gatewayActive } = selectRoutingInputs(ctx, gateway);
  const routing = sanitizeRouting(modelRouting);
  const tableText = gatewayActive
    ? formatRoleTable(modelRouting, { gateway, gatewayRouting })
    : formatRoleTable(routing);
  const notice = isMonitorCoordinator(payload, self) ? MONITOR_NOTICE : '';
  const modeTag = gatewayActive ? `${gateway.sourceStatus}:${gateway.configVersion || ''}` : 'native';
  const digest = createHash('sha256')
    .update(JSON.stringify(routing))
    .update('\0')
    .update(modeTag)
    .update('\0')
    .update(tableText)
    .update('\0')
    .update(notice)
    .digest('hex')
    .slice(0, 16);
  const compactions = countTranscriptCompactions(id, ctx);
  if (previous?.digest === digest && previous.compactions === compactions) return;
  markStateKey(key, { digest, compactions }, ctx);
  return { injectSteps: [ctx.prepareSystemMessage([
    '【龙骑士 · 原生 Swarm】由 Coordinator 按授权范围用 swarm(action="add") 创建 Worker，切换使用 swarm(action="model")。',
    tableText,
    routing.requireExplicitSwarmModel ? '创建成员须显式提供 model。' : '创建时可省略 model。',
    routing.autoFillModelByRoleName && routing.requireExplicitSwarmModel ? '可识别角色漏填时自动补齐。' : '',
    routing.enforceMonitorModel ? 'monitor 与 narrator 锁定看门狗模型。' : '',
    notice,
    '审查员独立只读，不得自审放行。Monitor 只观察并报告停滞，任务结束停止轮询。原生派工不授权外部 Codex，禁止借派工绕过工作区信任与沙箱。',
  ].filter(Boolean).join('\n'))] };
}

export const nativeSwarm = {
  id: 'native-swarm',
  handlers: {
    PreInvocation(payload, ctx) {
      verifyPending(payload.conversationId, ctx);
      return roleTable(payload, ctx);
    },
    PreToolUse(payload, ctx) {
      if (ctx && typeof ctx === 'object') pendingDecisionByCtx.delete(ctx);
      const call = payload.toolCall;
      const selfName = String(call?.args?.action).trim().toLowerCase() === 'model'
        ? getConversationHierarchy(payload.conversationId, ctx)?.self?.agentName || payload.agentName : '';
      const gateway = resolveHookGateway(ctx);
      const { modelRouting, gatewayRouting } = selectRoutingInputs(ctx, gateway);
      const callerModel = extractCallerModel(payload, ctx);
      const route = routeTool(payload, modelRouting, {
        catalog: ctx.catalog,
        selfName,
        gateway,
        gatewayRouting,
        callerModel,
      });
      if (!route) return;

      let output = route.result;
      if (output.decision === 'allow') {
        if (output.overwrite && !isOverwriteClean(output.overwrite)) {
          // Never echo a sensitive prompt through an overwrite or the decision log.
          output = { decision: 'allow' };
        } else {
          try { output = attachMonitorGuide(payload, route, ctx); }
          catch { output = route.result; } // Optional guidance cannot weaken model routing.
        }
      }

      const pending = { route, gateway, callerModel };
      if (ctx?.deferReceiptRecord === true) {
        pendingDecisionByCtx.set(ctx, pending);
      } else {
        commitRouteDecision(payload, pending, output, ctx);
      }
      return output;
    },
    PostToolUse(payload, ctx) { recordToolCompletion(payload, ctx); },
    Stop(payload, ctx) { verifyPending(payload.conversationId, ctx); },
  },
  afterPreToolUseFinal(payload, finalResult, ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    const pending = pendingDecisionByCtx.get(ctx);
    pendingDecisionByCtx.delete(ctx);
    if (!pending) return;
    commitRouteDecision(payload, pending, finalResult, ctx);
  },
};
