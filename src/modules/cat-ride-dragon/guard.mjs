/**
 * 龙骑士（Dragon Rider）独立 Hook 守卫与按需注入模块
 * 1. PreToolUse (run_command):
 *    - 礼让检查活跃的天工工程蓝图只读写锁（dispatch/resume/handoff/roles/reopen/apply）
 *    - 当前会话存在未审结龙骑士任务时拦截 git commit（支持 #skip-dragon-guard）
 * 2. PreInvocation:
 *    - 命中 /ride-dragon、骑龙/龙骑士/派给龙娘/codex 攻坚或 M3 自然语言分工句时按需注入 1 句协议锚点
 * 3. Stop:
 *    - 当前会话存在未审结龙骑士任务时拦截结束对话（仅顶层非子代理/非自动化会话，支持 #skip-dragon-guard）
 * 零第三方运行时依赖，全链路 Fail-Open
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PENDING_GATE_STATES,
  listPendingRuns,
} from '../../../packages/cat-ride-dragon/src/index.mjs';
import { parseRoleInstruction } from '../../../packages/cat-ride-dragon/src/instruction.mjs';
import {
  countTranscriptCompactions,
  getConversationHierarchy,
  isAutomationHookPayload,
} from '../../core/antigravity-transcript.mjs';
import { appendEvent } from '../../core/events.mjs';
import { getDefaultPluginRoot } from '../../core/plugin-meta.mjs';
import { resolveEffectivePolicy } from '../../core/project-policy.mjs';
import {
  extractFirstProgram,
  extractNestedSubcommands,
  extractWrappedShellInnerCommand,
  hasEscapeHatch,
  isGitCommitCommand,
  splitPipelineStages,
  splitShellSegments,
  stripCodeBlocksAndInlineCode,
  tokenizeShellArgs,
} from '../../core/shell-parse.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import { findDragonWriteLock, redactDragonText } from './bridge.mjs';

const BLOCKED_COORDINATOR_SUBCOMMANDS = new Set(['dispatch', 'resume', 'handoff', 'roles', 'reopen', 'apply']);
const NODE_BINARIES = new Set(['node', 'node.exe', 'bun', 'deno', 'tsx']);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--conditions', '-c', '--env-file', '--env-file-if-exists',
  '--input-type', '--title', '--max-old-space-size', '--inspect',
  '--inspect-brk', '--watch-path', '--test-name-pattern', '--config',
]);
const CATDRAGON_VALUE_FLAGS = new Set([
  '--data-dir', '--conversation-id', '--conversation', '--workspace',
  '--contract', '--verdict', '--run', '--round', '--reason', '--attempt',
]);
const WRAPPED_SHELL_PROGRAMS = new Set(['pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh']);

const RIDE_DRAGON_SLASH_RE = /(?:^|[\s(\[{\u3000,;，；])\/ride-dragon(?=$|[\s)\]}\u3000,;，；.!。！？?])/i;
const RIDE_DRAGON_PHRASE_RE = /(?:猫猫骑龙|龙骑士|骑龙|派给龙娘|让龙娘(?:写|改|修|攻坚|审查|复核)|codex\s*攻坚)/i;
const NON_EDIT_DISCUSSION_RE = /(?:只读|别改|不要改|先别动|仅讨论|仅评估|介绍一下|解释一下|什么是)/;
const PURE_QUESTION_LEAD_RE = /^(?:请问|想问|为什么|怎么|如何|能不能|是否|有没有)/;

function isReadOnlyDiscussionOrQuestion(text) {
  const stripped = stripCodeBlocksAndInlineCode(String(text || '')).trim();
  if (!stripped) return false;
  if (NON_EDIT_DISCUSSION_RE.test(stripped)) return true;
  if (PURE_QUESTION_LEAD_RE.test(stripped) && /[？?]\s*$/.test(stripped)) return true;
  return false;
}

/**
 * 检测用户输入是否命中龙骑士显式触发或 M3 分工指令信号
 */
export function hasRideDragonSignal(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput.trim()) return false;
  const stripped = stripCodeBlocksAndInlineCode(lastUserInput);
  if (!stripped.trim()) return false;
  if (RIDE_DRAGON_SLASH_RE.test(stripped)) return true;
  if (isReadOnlyDiscussionOrQuestion(lastUserInput)) return false;
  if (/不要|禁止|别让|别用|举例|[“”「」"]|[?？]/.test(stripped)) return false;
  return RIDE_DRAGON_PHRASE_RE.test(stripped)
    || parseRoleInstruction(stripped).ok
    || parseRoleInstruction(stripped, 'gemini').ok;
}

export function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return envRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch { /* ignore */ }
  return getDefaultPluginRoot().replace(/\\/g, '/');
}

export function resolveRideDragonSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/ride-dragon/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(getDefaultPluginRoot(), 'skills', 'ride-dragon', 'SKILL.md').replace(/\\/g, '/');
}

export function resolveCatDragonCliPath() {
  const root = resolvePluginRootDir();
  const distCandidate = `${root}/dist/catdragon-cli.mjs`;
  if (existsSync(distCandidate)) return distCandidate;
  const srcCandidate = `${root}/src/cli/catdragon-cli.mjs`;
  if (existsSync(srcCandidate)) return srcCandidate;
  return join(getDefaultPluginRoot(), 'dist', 'catdragon-cli.mjs').replace(/\\/g, '/');
}

function formatRunSummaryList(runs) {
  return runs
    .slice(0, 4)
    .map((r) => `${r.runId} (${r.state}, round ${r.currentRound || 1})`)
    .join(', ');
}

function buildPendingBlockReason(pendingRuns, mode) {
  const cliHint = `node "${resolveCatDragonCliPath()}"`;
  const summary = formatRunSummaryList(pendingRuns);
  const firstRun = pendingRuns[0]?.runId || '<runId>';
  const actionLabel = mode === 'commit' ? 'git commit' : '结束本轮对话';
  return [
    `【龙骑士未审结门禁】检测到当前会话仍有未结案任务：${summary}。`,
    `在未完成审查放行（approve）、回滚（rollback）或转人工升级（escalate）前，拦截本次 ${actionLabel}：`,
    `- 核查差异与审计：${cliHint} audit --run ${firstRun} --json`,
    `- 审查通过结案：${cliHint} approve --run ${firstRun} --verdict <verdict.json> --json`,
    `- 放弃并两阶段回滚：${cliHint} rollback --run ${firstRun} --json`,
    `- 升级转人工：${cliHint} escalate --run ${firstRun} --reason "<原因>" --json`,
    '（单次跳过请在用户消息中加入 #skip-dragon-guard。）',
  ].join('\n');
}

function buildOtherPendingHint(otherPendingRuns) {
  const summary = formatRunSummaryList(otherPendingRuns);
  const firstRun = otherPendingRuns[0]?.runId || '<runId>';
  return `【龙骑士提示】当前工作区存在其他历史会话的未结案回合（不阻塞本会话）：${summary}。如需处理可运行 catdragon status --run ${firstRun} 或 catdragon rollback --run ${firstRun}。`;
}

function resolvePayloadWorkspace(payload = {}) {
  const candidates = [
    payload?.workspaceRoot,
    payload?.cwd,
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function resolveHookEffectiveCtx(payload, ctx) {
  const workspaceRoot = resolvePayloadWorkspace(payload);
  let settings = ctx?.settings;
  if (settings && workspaceRoot) {
    try {
      const merged = resolveEffectivePolicy(settings, workspaceRoot);
      if (merged?.settings) settings = merged.settings;
    } catch { /* Fail-Open */ }
  }
  return {
    ...ctx,
    settings,
    workspaceRoot,
  };
}

/**
 * 评估未审结任务拦截门禁（Stop 与 PreToolUse git commit 共用）
 */
export function evaluateDragonPendingGate({
  payload = {},
  effectiveCtx = {},
  mode = 'stop',
  skipByTag = false,
  getHierarchy,
  dryRun = false,
} = {}) {
  const settings = effectiveCtx?.settings;
  const crd = settings?.modules?.catRideDragon;
  if (!settings?.enabled || !crd?.enabled || !crd?.stopGuardEnabled) {
    return null;
  }

  const dataDir = effectiveCtx?.dataDir;
  if (!dataDir) return null;

  const now = effectiveCtx?.now ?? Date.now();
  const appDataDir = effectiveCtx?.appDataDir;
  const conversationId = String(payload?.conversationId || '').trim();

  if (conversationId && payload?.rootConversationId && payload.rootConversationId !== conversationId) {
    return null;
  }
  const hierarchy = typeof getHierarchy === 'function'
    ? getHierarchy()
    : (conversationId ? getConversationHierarchy(conversationId, { appDataDir }) : null);
  if (hierarchy?.self?.isChild) return null;
  if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

  const listDeps = {
    workspaceKey: (w) => workspaceHash(w, { requireExists: false }),
    now: () => now,
  };

  const ownPendingRes = conversationId
    ? listPendingRuns({ dataDir, conversationId, includeOtherConversations: false }, listDeps)
    : { pending: [] };
  const pendingRuns = (ownPendingRes?.pending || []).filter((r) => Boolean(
    conversationId
    && r?.conversationId
    && r.conversationId === conversationId
    && PENDING_GATE_STATES.includes(r.state)
  ));

  const wsCandidates = [
    payload?.cwd,
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
    payload?.workspaceRoot,
    effectiveCtx?.workspaceRoot,
  ];
  const wsHashes = new Set();
  for (const candidate of wsCandidates) {
    const clean = String(candidate || '').trim();
    if (!clean) continue;
    try {
      const hash = workspaceHash(clean, { requireExists: false });
      if (hash) wsHashes.add(hash);
    } catch { /* ignore */ }
  }

  const seenOtherRunIds = new Set();
  const otherPendingRuns = [];
  for (const wsHash of wsHashes) {
    const hintRes = listPendingRuns(
      { dataDir, conversationId, workspaceKey: wsHash, includeOtherConversations: true },
      listDeps,
    );
    for (const r of (Array.isArray(hintRes?.otherPending) ? hintRes.otherPending : [])) {
      if (!r?.runId || seenOtherRunIds.has(r.runId)) continue;
      if (conversationId && r.conversationId === conversationId) continue;
      seenOtherRunIds.add(r.runId);
      otherPendingRuns.push(r);
    }
  }
  const otherHint = otherPendingRuns.length > 0 ? buildOtherPendingHint(otherPendingRuns) : '';

  if (pendingRuns.length === 0) {
    if (!otherHint) return null;
    return {
      blocked: false,
      skipped: false,
      decision: 'allow',
      reason: '',
      hint: redactDragonText(otherHint),
      pendingRuns: [],
      otherPendingRuns,
    };
  }

  const lastUserInput = String(payload?.lastUserInput || '');
  const skipped = Boolean(skipByTag || hasEscapeHatch(lastUserInput, '#skip-dragon-guard'));
  const targetLabel = pendingRuns.map((r) => `${r.runId}:${r.state}`).slice(0, 4).join(', ');
  const eventName = mode === 'commit' ? 'PreToolUse' : 'Stop';

  if (skipped) {
    if (!dryRun) {
      appendEvent({
        ts: now,
        event: eventName,
        rule: 'dragon_pending_guard',
        action: 'skip',
        conversationId,
        target: targetLabel,
        reason: `使用 #skip-dragon-guard 单次跳过龙骑士未审结门禁（${mode}）`,
      }, { dataDir });
    }
    return {
      blocked: false,
      skipped: true,
      decision: 'allow',
      reason: '',
      hint: otherHint ? redactDragonText(otherHint) : '',
      pendingRuns,
      otherPendingRuns,
    };
  }

  const reason = redactDragonText(buildPendingBlockReason(pendingRuns, mode));
  if (!dryRun) {
    appendEvent({
      ts: now,
      event: eventName,
      rule: 'dragon_pending_guard',
      action: mode === 'commit' ? 'deny' : 'continue',
      conversationId,
      target: targetLabel,
      reason: `检测到当前会话存在未审结龙骑士任务（${targetLabel}），已拦截 ${mode}`,
    }, { dataDir });
  }

  return {
    blocked: true,
    skipped: false,
    decision: mode === 'commit' ? 'deny' : 'continue',
    reason,
    hint: otherHint ? redactDragonText(otherHint) : '',
    pendingRuns,
    otherPendingRuns,
  };
}

function findCatDragonSubcommandInTokens(tokens, startIndex = 0) {
  for (let i = startIndex; i < tokens.length; i += 1) {
    const t = String(tokens[i] || '');
    if (!t || t === '--') continue;
    const lower = t.toLowerCase();
    if (lower.startsWith('--')) {
      if (!lower.includes('=') && CATDRAGON_VALUE_FLAGS.has(lower)) {
        i += 1;
      }
      continue;
    }
    if (lower.startsWith('-')) continue;
    return lower;
  }
  return '';
}

function isCatDragonScriptToken(token) {
  const clean = String(token || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!clean) return false;
  const base = clean.split('/').pop() || '';
  return base === 'catdragon-cli.mjs' || base === 'catdragon.mjs' || base === 'catdragon';
}

function detectBlockedCatDragonSubcommand(commandText, depth = 0) {
  const raw = String(commandText || '');
  if (!raw || depth > 3 || !/catdragon/i.test(raw)) return '';

  for (const nested of extractNestedSubcommands(raw)) {
    const hit = detectBlockedCatDragonSubcommand(nested, depth + 1);
    if (hit) return hit;
  }

  for (const seg of splitShellSegments(raw)) {
    for (const stage of splitPipelineStages(seg)) {
      const { program, tokens } = extractFirstProgram(stage);
      if (!program) continue;

      if (WRAPPED_SHELL_PROGRAMS.has(program)) {
        const inner = extractWrappedShellInnerCommand(program, tokens);
        if (inner) {
          const hit = detectBlockedCatDragonSubcommand(inner, depth + 1);
          if (hit) return hit;
        }
        continue;
      }

      if (program === 'catdragon' || program === 'catdragon-cli') {
        const sub = findCatDragonSubcommandInTokens(tokens, 0);
        if (BLOCKED_COORDINATOR_SUBCOMMANDS.has(sub)) return sub;
        continue;
      }

      if (NODE_BINARIES.has(program)) {
        let idx = (program === 'deno' || program === 'bun') && (tokens[0] || '').toLowerCase() === 'run' ? 1 : 0;
        let scriptIdx = -1;
        for (; idx < tokens.length; idx += 1) {
          const t = String(tokens[idx] || '');
          const lower = t.toLowerCase();
          if (t === '--') break;
          if (lower === '-e' || lower === '--eval' || lower === '-p' || lower === '--print') break;
          if (NODE_VALUE_FLAGS.has(lower)) {
            idx += 1;
            continue;
          }
          if (lower.startsWith('-')) continue;
          scriptIdx = idx;
          break;
        }
        if (scriptIdx >= 0 && isCatDragonScriptToken(tokens[scriptIdx])) {
          const sub = findCatDragonSubcommandInTokens(tokens, scriptIdx + 1);
          if (BLOCKED_COORDINATOR_SUBCOMMANDS.has(sub)) return sub;
        }
      }
    }
  }
  return '';
}

/**
 * 与官方天工共存时的只读主规划写锁礼让门禁
 */
export function evaluateDragonCoordinatorLockGate({
  payload = {},
  args,
  effectiveCtx = {},
} = {}) {
  const settings = effectiveCtx?.settings;
  const crd = settings?.modules?.catRideDragon;
  if (!settings?.enabled || !crd?.enabled) return null;

  const effectiveArgs = args && typeof args === 'object' ? args : (payload?.toolCall?.args || {});
  const cmdText = String(
    effectiveArgs?.CommandLine ?? effectiveArgs?.commandLine ?? effectiveArgs?.command ?? effectiveArgs?.cmd ?? ''
  ).trim();
  if (!cmdText) return null;

  const blockedSubcommand = detectBlockedCatDragonSubcommand(cmdText);
  if (!blockedSubcommand) return null;

  const bp = findDragonWriteLock({
    workspaces: [effectiveArgs.Cwd, effectiveArgs.cwd, payload.workspaceRoot, payload.cwd],
    workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [],
  });
  if (!bp) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  const dataDir = effectiveCtx?.dataDir;
  const now = effectiveCtx?.now ?? Date.now();
  const reason = [
    `【龙骑士写锁礼让】检测到工作区存在活跃的天工工程蓝图（${bp.id || 'unknown'}）写锁，已拦截独立调用 catdragon ${blockedSubcommand}。`,
    '只读查询与收口命令（status / audit / rollback / cancel / doctor）仍可直接执行；如需派单修改代码，请先结案当前蓝图。',
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: 'dragon_coordinator_lock',
    action: 'deny',
    conversationId,
    target: `catdragon ${blockedSubcommand} (${bp.id || 'unknown'})`,
    reason: `礼让天工蓝图写锁，拦截 catdragon ${blockedSubcommand}`,
  }, { dataDir });

  return { decision: 'deny', reason };
}

/**
 * 评估龙骑士按需唤醒（PreInvocation）
 */
export function evaluateDragonOnDemandInject(payload = {}, ctx = {}) {
  const effectiveCtx = resolveHookEffectiveCtx(payload, ctx);
  const settings = effectiveCtx.settings;
  const crd = settings?.modules?.catRideDragon;
  if (!settings?.enabled || !crd?.enabled || !crd?.autoInjectEnabled) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;
  if (payload?.rootConversationId && payload.rootConversationId !== conversationId) return null;

  const hierarchy = getConversationHierarchy(conversationId, { appDataDir: effectiveCtx.appDataDir });
  if (hierarchy?.self?.isChild || hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) {
    return null;
  }

  const lastUserInput = String(payload?.lastUserInput || '').trim();
  if (!lastUserInput || !hasRideDragonSignal(lastUserInput)) return null;

  const parsed = crd.roleSwitchEnabled && parseRoleInstruction(lastUserInput);
  const contextual = crd.roleSwitchEnabled && !parsed?.ok && parseRoleInstruction(lastUserInput, 'gemini');
  const directive = parsed?.ok || contextual?.ok
    ? createHash('sha256').update(lastUserInput).digest('hex')
    : '';

  const dataDir = effectiveCtx.dataDir;
  const now = effectiveCtx.now ?? Date.now();
  const stateKey = `${conversationId}::onDemandDragonRider`;
  const prev = getStateKey(stateKey, { dataDir, now });
  const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: effectiveCtx.appDataDir });

  if (prev && (!directive || prev.directive === directive) && compactionCount <= Number(prev.compactionCount || 0)) {
    return null;
  }

  const skillPath = resolveRideDragonSkillPath();
  const cliPath = resolveCatDragonCliPath();
  const action = directive
    ? ` 当前分工${parsed?.ok ? JSON.stringify(parsed.plan) : '须读取当前执行者'}。先用 status 核对归属和轮次。已授权任务用 roles --instruction 绑定本轮和版本，新任务用 dispatch --instruction，单独指定日常复核用 review --instruction。仅传本次分工句，保留条件，不推断授权。`
    : '';

  markStateKey(stateKey, { compactionCount, directive, injectedAt: now }, { dataDir, now });
  const rules = typeof __DRAGON_RIDER_RULES__ !== 'undefined' ? __DRAGON_RIDER_RULES__ : '';
  const text = `【龙骑士唤醒】请按需 read_file 规范 ${skillPath}，经确定性 CLI（node "${cliPath}"）冻结 TaskContract 并执行双模型攻坚与审改闭环（单次跳过未审结门禁可用 #skip-dragon-guard）。${action}\n${rules}`;
  const step = typeof ctx.prepareSystemMessage === 'function'
    ? ctx.prepareSystemMessage(text)
    : { systemMessage: { systemMessage: text } };

  return { injectSteps: [step] };
}

/**
 * 龙骑士独立 Hook 模块（注册到 src/hooks/dispatch.mjs）
 */
export const dragonRiderHookModule = Object.freeze({
  id: 'dragon-rider',
  handlers: {
    PreToolUse(payload = {}, ctx = {}) {
      const toolName = String(payload?.toolCall?.name || payload?.toolName || '').trim().toLowerCase();
      if (toolName !== 'run_command') return { decision: 'allow' };

      const effectiveCtx = resolveHookEffectiveCtx(payload, ctx);
      const args = payload?.toolCall?.args || {};
      const cmdText = String(args?.CommandLine ?? args?.commandLine ?? args?.command ?? args?.cmd ?? '').trim();
      if (!cmdText) return { decision: 'allow' };

      const lockBlock = evaluateDragonCoordinatorLockGate({ payload, args, effectiveCtx });
      if (lockBlock) return lockBlock;

      if (isGitCommitCommand(cmdText)) {
        const pendingRes = evaluateDragonPendingGate({ payload, effectiveCtx, mode: 'commit' });
        if (pendingRes?.blocked) {
          return { decision: 'deny', reason: pendingRes.reason };
        }
      }
      return { decision: 'allow' };
    },

    PreInvocation(payload = {}, ctx = {}) {
      return evaluateDragonOnDemandInject(payload, ctx) || {};
    },

    Stop(payload = {}, ctx = {}) {
      if (payload?.fullyIdle === false || payload?.continuationActive === true) return {};
      const execNum = Number(payload?.executionNum ?? 0);
      if (Number.isFinite(execNum) && execNum > 0) return {};

      const effectiveCtx = resolveHookEffectiveCtx(payload, ctx);
      const pendingRes = evaluateDragonPendingGate({ payload, effectiveCtx, mode: 'stop' });
      if (pendingRes?.blocked) {
        return { decision: 'continue', reason: pendingRes.reason };
      }
      return {};
    },
  },
});
