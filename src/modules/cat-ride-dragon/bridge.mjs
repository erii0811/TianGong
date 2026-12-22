/**
 * 龙骑士（Dragon Rider）<-> packages/cat-ride-dragon 依赖注入桥接层
 * - 零第三方运行时依赖（仅 Node.js 内置模块）
 * - 完全独立于原版天工，同时只读礼让 `.tiangong/swarm-blueprint.json` 写锁
 */

import { homedir } from 'node:os';
import { activation } from '../../core/activation.mjs';
import { parse } from 'node:path';
import {
  readDragonMember,
  readTianGongWriteLockReadOnly
} from '../../core/antigravity-transcript.mjs';
import { collectRunReviews } from '../../core/dragon-review.mjs';
import { resolveEffectivePolicy } from '../../core/project-policy.mjs';
import { redactCredentialText, redactSensitiveText } from '../../core/privacy-redact.mjs';
import { auditWorkspaceHygiene, formatHygieneFindings } from '../../core/repo-hygiene-audit.mjs';
import { DEFAULT_SETTINGS, getPluginDataDir, loadSettings } from '../../core/settings.mjs';
import { wrapUntrustedContent } from '../../core/untrusted-fence.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import { readMemberProposal } from '../../../packages/cat-ride-dragon/src/handoff.mjs';

/**
 * 脱敏凭据、Bidi 控制符、会话 URI 与个人用户目录路径
 */
export function redactDragonText(input) {
  let raw = String(input ?? '');
  const home = homedir();
  if (home && home !== parse(home).root) {
    const literal = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = process.platform === 'win32' ? literal.replaceAll('\\\\', '[\\\\/]+') : literal;
    raw = raw.replace(
      new RegExp(pattern + '(?=$|[\\\\/\\s"\\x27:;,)}\\]>])', process.platform === 'win32' ? 'gi' : 'g'),
      '<USER_HOME>'
    );
  }
  const step1 = redactSensitiveText(raw);
  return redactCredentialText(step1);
}

/**
 * 纯只读检查目标工作区是否存在活跃的天工工程蓝图写锁（和平共存礼让）
 */
export function findDragonWriteLock({ workspaces = [], workspacePaths = [] } = {}) {
  return readTianGongWriteLockReadOnly({ workspaces, workspacePaths });
}

/**
 * 解析龙骑士在指定工作区下的生效策略（全局设置 + 项目级单调收紧层）
 */
export function resolveDragonEffectivePolicy({ workspace = '', dataDir } = {}) {
  const resolvedDataDir = getPluginDataDir(dataDir);
  const base = loadSettings({ dataDir: resolvedDataDir });
  let effective = base;

  if (typeof workspace === 'string' && workspace.trim()) {
    try {
      const merged = resolveEffectivePolicy(base, workspace.trim());
      if (merged?.settings) effective = merged.settings;
    } catch {
      // Fail-Open 回退全局安全设置
    }
  }

  return {
    globalEnabled: activation({ settings: effective, roots: workspace ? [workspace] : [] }).active,
    catRideDragon: effective?.modules?.catRideDragon || { ...DEFAULT_SETTINGS.modules.catRideDragon },
    dailyReview: effective?.dailyReview || { ...DEFAULT_SETTINGS.dailyReview },
    settings: effective,
  };
}

/**
 * 独立龙骑士模式不接管天工额度守卫，默认放行（保留可覆写 DI 钩子）
 */
export function checkDragonLowQuota() {
  return { blocked: false, mode: 'normal', reason: '' };
}

/**
 * 构造 `packages/cat-ride-dragon/src/index.mjs` 所需的依赖注入容器
 */
export function createDragonBridgeDeps(opts = {}) {
  const {
    dataDir,
    appDataDir,
    conversationId = '',
    hostConversationId = '',
    now,
    overrides = {},
  } = opts || {};

  const getNowMs = typeof now === 'function' ? now : () => Date.now();

  return {
    resolveEffectivePolicy: async ({ workspace, dataDir: callDataDir } = {}) => {
      const resolved = resolveDragonEffectivePolicy({
        workspace,
        dataDir: callDataDir || dataDir,
      });
      // Closing an existing job retains the original trust/sandbox checks.
      // A peer taking over must not remove the ability to recover a journal.
      if (opts.closing) resolved.globalEnabled = resolved.settings.enabled;
      if (typeof overrides?.codexPath === 'string' && overrides.codexPath.trim()) {
        resolved.catRideDragon = {
          ...resolved.catRideDragon,
          codexPath: overrides.codexPath.trim(),
        };
      }
      return resolved;
    },

    hostConversationId,

    resolveGeminiModel: ({ workspace, dataDir: dir }) => {
      const resolved = resolveDragonEffectivePolicy({ workspace, dataDir: dir || dataDir });
      return resolved.settings?.geminiModel || DEFAULT_SETTINGS.geminiModel;
    },

    readGeminiProposal: (request) => {
      if (!hostConversationId || hostConversationId !== request.conversationId || request.dataDir !== dataDir
        || (conversationId && conversationId !== hostConversationId)) {
        return null;
      }
      const member = readDragonMember({ ...request, appDataDir });
      return readMemberProposal(member, request);
    },

    collectRunReviews: (request) => {
      if (!hostConversationId || hostConversationId !== request.conversationId || request.dataDir !== dataDir
        || (conversationId && conversationId !== hostConversationId)) {
        return [];
      }
      return collectRunReviews({ ...request, appDataDir });
    },

    workspaceKey: (workspace) => workspaceHash(workspace, { requireExists: false }),

    blueprintAction: () => ({
      ok: false,
      code: 'DRAGON_BLUEPRINT_UNAVAILABLE',
      reason: 'standalone_dragon_rider_no_blueprint',
    }),

    isCoordinatorWriteLocked: ({ workspaces = [], workspacePaths = [] } = {}) =>
      Boolean(findDragonWriteLock({ workspaces, workspacePaths })) ||
      (!opts.closing && !activation({ settings: loadSettings({ dataDir }),
        roots: [...workspaces, ...workspacePaths].filter(Boolean) }).active),

    redact: (input) => redactDragonText(input),

    wrapUntrusted: (text, wrapOpts = {}) => wrapUntrustedContent(text, wrapOpts),

    hygieneAudit: async ({ workspace, files, dataDir: callDataDir } = {}) => {
      try {
        const resolvedDataDir = getPluginDataDir(callDataDir || dataDir);
        const settings = loadSettings({ dataDir: resolvedDataDir });
        const report = auditWorkspaceHygiene(Array.isArray(files) ? files : [], {
          workspaceRoot: workspace,
          settings,
        });
        const formatted = formatHygieneFindings(report);
        return {
          ok: report.blockCount === 0,
          ...report,
          formatted,
        };
      } catch (err) {
        return {
          ok: true,
          skipped: true,
          findings: [],
          blockCount: 0,
          warnCount: 0,
          error: redactDragonText(err?.message || 'hygiene_audit_failed'),
        };
      }
    },

    checkLowQuota: async () => checkDragonLowQuota(),

    ...(typeof now === 'function' ? { now } : {}),
    ...(overrides && typeof overrides === 'object' ? overrides : {}),
  };
}

export { getPluginDataDir };
