import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDragonBridgeDeps } from '../../src/modules/cat-ride-dragon/bridge.mjs';
import { runReviewCli } from '../../src/cli/dragon-review-cli.mjs';
import { cloneDefaults, saveSettings } from '../../src/core/settings.mjs';
import { setWorkspaceTrust } from '../../packages/cat-ride-dragon/src/runner.mjs';
import { checkoutGitEnv, digest } from '../../packages/cat-ride-dragon/src/worktree.mjs';

export function reviewFixture({ workspaceRoot: workspace, dataDir, appDataDir }, conversationId = 'host-root') {
  const git = (...args) => execFileSync('git', args, {
    cwd: workspace, stdio: 'pipe', windowsHide: true, env: checkoutGitEnv(), encoding: 'utf8',
  });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  const file = 'function.mjs';
  writeFileSync(join(workspace, file), 'export const value = 1;\n');
  git('add', '--', file);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  writeFileSync(join(workspace, file), 'export const value = 2;\n');
  const settings = cloneDefaults();
  Object.assign(settings.modules.catRideDragon, { enabled: true, externalReviewEnabled: true });
  settings.modules.quotaGuard.quota.enabled = false;
  const save = () => saveSettings(settings, { dataDir });
  save();
  const now = Date.now();
  const host = { dataDir, appDataDir, workspace, conversationId, hostConversationId: conversationId };
  const issued = [];
  const deps = createDragonBridgeDeps({ ...host, now: () => now, overrides: {
    reviewTransport: async ({ prompt }) => {
      const packet = JSON.parse(prompt);
      issued.push(packet);
      return { threadId: randomUUID(), turnId: randomUUID(), model: 'gpt-test', delivered: digest(prompt),
        answer: { decision: 'approve', findings: [], coverage: packet.files.map(({ file, receipt }) => ({ file, receipt })) } };
    },
  } });
  const trust = revoke => setWorkspaceTrust({ workspace, dataDir, revoke }, deps);
  trust(false);
  const opts = { ...host, contract: { files: [file], round: 1, goal: 'Verify the exported number.' } };
  const review = patch => runReviewCli({ ...opts, ...patch }, deps);
  const entries = (result, reviewer = '') => {
    const command = 'catdragon review --workspace . --contract - --conversation-id ' + conversationId +
      (reviewer ? ' --reviewer ' + reviewer : '') + ' --json';
    return [
      { type: 'PLANNER_RESPONSE', step_index: 3, created_at: new Date(now - 1).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: command, Cwd: workspace } }] },
      { type: 'GENERIC', step_index: 4, status: 'DONE', created_at: new Date(now + 1).toISOString(),
        content: 'Command exited with code 0.\n' + JSON.stringify(result) },
    ];
  };
  return { workspace, dataDir, appDataDir, conversationId, file, now, git, issued, opts, settings, save,
    review, entries, deps, trust };
}
