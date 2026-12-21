import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getLockPath } from './lock.mjs';
import { resolveGitBinary } from './codex-discovery.mjs';
import { isTrustedEntry } from './store.mjs';
import { identify, worktreeOwner } from './worktree.mjs';

export function roleReviewWarning({ executor, reviewer = 'auto' }, policy, cliAvailable = true) {
  const needsGpt = reviewer === 'gpt' || reviewer === 'dual' || (reviewer === 'auto' && executor === 'gemini');
  if (!needsGpt) return '';
  if (!policy.externalReviewEnabled) return 'external_review_disabled';
  return cliAvailable ? '' : 'review_cli_unavailable';
}

// A task preview checks an explicit worktree request against the same policy.
// It never takes a lock, grants trust or substitutes for dispatch-time checks.
export async function checkDispatchReadiness({ workspace, dataDir, globalEnabled, policy, report, executor, reviewer }, deps) {
  const status = (dispatchReason, dispatchReady = false) => ({ dispatchReady, dispatchReason });
  try {
    if (!globalEnabled || !policy.enabled) return status('disabled');
    if (!dataDir || !workspace || !isAbsolute(workspace) || !statSync(workspace).isDirectory()) {
      return status('workspace_unknown', null);
    }
    const wsHash = deps.workspaceKey(workspace);
    if (!wsHash) return status('workspace_unknown', null);
    if (!isTrustedEntry(dataDir, wsHash)) return status('workspace_untrusted');
    if (deps.isCoordinatorWriteLocked({ dataDir, workspaces: [workspace], conversationIds: [] })) {
      return status('coordinator_write_locked');
    }
    if (existsSync(getLockPath(dataDir, wsHash))) return status('lock_conflict');
    if (worktreeOwner(dataDir, wsHash)) return status('worktree_pending');
    const preview = executor !== undefined || reviewer !== undefined;
    const roles = {
      executor: executor === undefined ? policy.defaultExecutor || 'gpt' : executor,
      reviewer: reviewer === undefined ? policy.defaultReviewer || 'auto' : reviewer,
    };
    if (!['gemini', 'gpt'].includes(roles.executor) || !['gemini', 'gpt', 'dual', 'auto'].includes(roles.reviewer)) {
      return status('invalid_roles');
    }
    const mode = preview && policy.defaultWorkspaceMode !== 'patch-only' ? 'worktree' : policy.defaultWorkspaceMode;
    const gemini = roles.executor === 'gemini';
    if (preview || gemini || roles.reviewer !== 'auto') {
      if (!policy.roleSwitchEnabled) return status('role_switch_disabled');
      if (mode !== 'worktree') return status('worktree_required');
    }
    if (mode === 'worktree') {
      if (!report.git?.ok) return status('worktree_unavailable');
      try {
        const gitBin = deps.gitBin || resolveGitBinary({ env: deps.env, platform: deps.platform }).command;
        const identity = identify({ gitBin }, workspace);
        if (existsSync(join(identity.gitDir[0], 'index.lock'))) return status('lock_conflict');
      } catch { return status('worktree_unavailable'); }
    }
    if (mode !== 'patch-only' && policy.defaultSandbox === 'read-only') return status('read_only');
    if (gemini) {
      let model;
      try { model = deps.resolveGeminiModel?.({ workspace, dataDir }); }
      catch { return status('gemini_model_unavailable'); }
      if (typeof model !== 'string' || !/^gemini-[a-z0-9._-]+$/i.test(model)) return status('gemini_model_unavailable');
    } else {
      if (!report.ok) return status('cli_unavailable');
      if (mode !== 'patch-only' && deps.platform === 'win32' && !report.windowsSandbox) {
        return status('windows_sandbox_missing');
      }
    }
    if ((await deps.checkLowQuota({ dataDir }))?.blocked) return status('low_quota');
    const reviewWarning = roleReviewWarning(roles, policy, !!report.ok);
    return { ...status('ready', true), ...(reviewWarning ? { reviewWarning } : {}) };
  } catch {
    return status('workspace_unknown', null);
  }
}
