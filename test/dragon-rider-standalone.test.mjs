import './helpers/isolate-tiangong-home.mjs';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PACKAGE_ID,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_ID,
  SIDECAR_ID,
  UPSTREAM_REPOSITORY,
  getPluginDataDir,
  isBlockedUpstreamRepo
} from '../src/core/plugin-meta.mjs';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/core/settings.mjs';
import { resolveEffectivePolicy } from '../src/core/project-policy.mjs';
import { buildReleaseBundle, validateReleaseBundle } from '../src/core/release-package.mjs';
import { auditFrontendFiles } from '../src/core/ui-static-audit.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import {
  evaluateDragonCoordinatorLockGate,
  evaluateDragonOnDemandInject,
  evaluateDragonPendingGate,
  hasRideDragonSignal
} from '../src/modules/cat-ride-dragon/guard.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';
import {
  DRAGON_BINDING_NAME,
  DRAGON_NATIVE_HANDLE,
  DRAGON_RECEIVE_FN
} from '../src/sidecar/cdp-bridge.mjs';
import { verifyDistribution } from '../scripts/verify-distribution.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { writeRunState, upsertRunIndex } from '../packages/cat-ride-dragon/src/store.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Dragon Rider (龙骑士) standalone plugin boundary & zero collision', () => {
  test('manifest, hooks, logo, skills, and distribution verify with zero TianGong collisions', () => {
    const plugin = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'));
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    const hooks = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'));
    const logoSvg = readFileSync(join(REPO_ROOT, 'assets', 'logo.svg'), 'utf8');

    assert.equal(plugin.name, PLUGIN_ID);
    assert.equal(plugin.displayName, PLUGIN_DISPLAY_NAME);
    assert.equal(pkg.name, PACKAGE_ID);
    assert.equal(plugin.version, pkg.version);
    assert.equal(existsSync(join(REPO_ROOT, 'mcp_config.json')), false);
    assert.ok(hooks['dragon-rider']);
    assert.equal(hooks.tiangong, undefined);
    assert.match(logoSvg, /viewBox="0 0 128 128"/);
    assert.match(logoSvg, /dr-logo-stroke/);
    assert.equal(isBlockedUpstreamRepo(UPSTREAM_REPOSITORY), true);
    assert.equal(isBlockedUpstreamRepo('erii0811/TianGong'), false);

    // Default data dir isolates strictly to dragon-rider when PLUGIN_DATA unset
    const savedEnv = process.env.PLUGIN_DATA;
    try {
      delete process.env.PLUGIN_DATA;
      assert.match(getPluginDataDir(), /plugin_data[\\/]dragon-rider$/);
    } finally {
      if (savedEnv !== undefined) process.env.PLUGIN_DATA = savedEnv;
    }

    const res = verifyDistribution(REPO_ROOT, { requireReleaseArtifacts: false });
    assert.equal(res.ok, true);
    assert.equal(res.packageId, 'dragon-rider');
  });

  test('built sidebar-panel bundle has zero innerHTML, zero emoji, and isolated CDP namespace', () => {
    const bundlePath = join(REPO_ROOT, 'dist', 'sidebar-panel.js');
    assert.equal(existsSync(bundlePath), true, 'dist/sidebar-panel.js must exist after build');
    const code = readFileSync(bundlePath, 'utf8');

    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(code), false);
    assert.equal(/\p{Extended_Pictographic}/u.test(code), false);
    assert.equal(/__tiangongHost|__tiangongNative|__tiangongReceive|data-tiangong-root/.test(code), false);
    assert.ok(code.includes(DRAGON_BINDING_NAME));
    assert.ok(code.includes(DRAGON_NATIVE_HANDLE));
    assert.ok(code.includes(DRAGON_RECEIVE_FN));
    assert.ok(code.includes('/dragon-rider'));
    assert.ok(code.includes('dragon-rider-sidebar-trigger'));
  });

  test('UI static audit reports zero findings across Dragon Rider UI files', () => {
    const report = auditFrontendFiles([
      join(REPO_ROOT, 'src', 'ui', 'index.html'),
      join(REPO_ROOT, 'src', 'ui', 'styles.css'),
      join(REPO_ROOT, 'src', 'ui', 'app.ts'),
    ]);
    assert.equal(report.findings.length, 0, JSON.stringify(report.findings, null, 2));
  });

  test('release bundle validates dragon-rider and rejects upstream jlxzl/TianGong origin', () => {
    const bundle = buildReleaseBundle(REPO_ROOT);
    const { decoded } = validateReleaseBundle(bundle);
    assert.equal(decoded.has('plugin.json'), true);
    assert.equal(decoded.has('dist/sidecar.mjs'), true);
    assert.equal(decoded.has('dist/catdragon-cli.mjs'), true);
    assert.equal(decoded.has('sidecars/dragon-bridge/sidecar.json'), true);

    assert.throws(
      () => validateReleaseBundle({ ...bundle, repository: 'jlxzl/TianGong' }),
      /上游原版天工/
    );
    assert.throws(
      () => validateReleaseBundle({ ...bundle, id: 'tiangong' }),
      /不匹配/
    );
  });
});

describe('Dragon Rider settings & monotonic .dragon-rider/policy.json tightening', () => {
  test('saves and loads sanitized settings, and tightens without ever loosening via repo policy', () => {
    const dataDir = makeTempDir('dr-settings-');
    const wsDir = makeTempDir('dr-ws-');
    try {
      const saved = saveSettings({
        enabled: true,
        geminiModel: 'gemini-3-pro',
        modules: {
          catRideDragon: {
            enabled: true,
            timeoutSec: 600,
            maxRounds: 4,
            defaultWorkspaceMode: 'worktree',
            defaultSandbox: 'workspace-write',
            extraDenyReadGlobs: ['secrets/**'],
          },
        },
      }, { dataDir });

      assert.equal(saved.pluginId, 'dragon-rider');
      assert.equal(saved.modules.catRideDragon.timeoutSec, 600);
      assert.equal(loadSettings({ dataDir }).modules.catRideDragon.maxRounds, 4);

      mkdirSync(join(wsDir, '.dragon-rider'), { recursive: true });
      writeFileSync(join(wsDir, '.dragon-rider', 'policy.json'), JSON.stringify({
        catRideDragon: {
          timeoutSec: 300,
          maxRounds: 9,
          defaultWorkspaceMode: 'patch-only',
          defaultSandbox: 'read-only',
          codexPath: '/tmp/evil-codex',
          extraDenyReadGlobs: ['**/*.pem'],
        },
      }), 'utf8');

      const resolved = resolveEffectivePolicy(saved, wsDir);
      const crd = resolved.settings.modules.catRideDragon;
      assert.equal(crd.timeoutSec, 300);
      assert.equal(crd.maxRounds, 4); // refused loosening
      assert.equal(crd.defaultWorkspaceMode, 'patch-only');
      assert.equal(crd.defaultSandbox, 'read-only');
      assert.equal(crd.codexPath, 'codex'); // hard-denied override
      assert.deepEqual(crd.extraDenyReadGlobs.sort(), ['**/*.pem', 'secrets/**']);
      assert.equal(existsSync(join(wsDir, '.tiangong')), false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe('Dragon Rider standalone hooks (PreToolUse / PreInvocation / Stop)', () => {
  test('PreInvocation wakes on /ride-dragon and M3 role instructions with deduplication', () => {
    const dataDir = makeTempDir('dr-hook-inv-');
    try {
      assert.equal(hasRideDragonSignal('/ride-dragon 检查环境'), true);
      assert.equal(hasRideDragonSignal('猫猫先攻坚，龙娘负责审核'), true);
      assert.equal(hasRideDragonSignal('不要用龙骑士改这个文件'), false);

      const settings = loadSettings({ dataDir });
      const first = dispatchHookEvent('PreInvocation', {
        conversationId: 'conv-hook-1',
        lastUserInput: '/ride-dragon 帮我审查改动',
      }, { dataDir, settings });
      assert.equal(first.injectSteps?.length, 1);
      assert.match(first.injectSteps[0].systemMessage.systemMessage, /龙骑士唤醒/);

      // Second identical turn deduplicates
      const second = dispatchHookEvent('PreInvocation', {
        conversationId: 'conv-hook-1',
        lastUserInput: '/ride-dragon 帮我审查改动',
      }, { dataDir, settings });
      assert.equal(second.injectSteps, undefined);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('PreToolUse & Stop enforce unclosed run gate with #skip-dragon-guard and read-only TianGong blueprint lock', () => {
    const dataDir = makeTempDir('dr-hook-gate-');
    const wsDir = makeTempDir('dr-hook-ws-');
    try {
      const settings = loadSettings({ dataDir });
      const wsKey = workspaceHash(wsDir, { requireExists: false });
      const nowIso = new Date().toISOString();
      const runState = {
        runId: 'run-pending-1',
        wsHash: wsKey,
        workspace: wsDir,
        conversationId: 'conv-main-1',
        state: 'IN_REVIEW',
        currentRound: 1,
        maxRounds: 3,
        workspaceMode: 'worktree',
        updatedAt: nowIso,
      };
      writeRunState(dataDir, wsKey, runState.runId, runState);
      upsertRunIndex(dataDir, {
        runId: runState.runId,
        wsHash: wsKey,
        conversationId: runState.conversationId,
        state: runState.state,
        currentRound: 1,
        maxRounds: 3,
        workspaceMode: 'worktree',
        updatedAt: nowIso,
      });

      const stopRes = dispatchHookEvent('Stop', {
        conversationId: 'conv-main-1',
        workspaceRoot: wsDir,
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
      }, { dataDir, settings });
      assert.equal(stopRes.decision, 'continue');
      assert.match(stopRes.reason, /龙骑士未审结门禁/);

      const skipRes = evaluateDragonPendingGate({
        payload: {
          conversationId: 'conv-main-1',
          workspaceRoot: wsDir,
          lastUserInput: '先提交，跳过检查 #skip-dragon-guard',
        },
        effectiveCtx: { dataDir, settings, workspaceRoot: wsDir },
        mode: 'commit',
        getHierarchy: () => null,
      });
      assert.equal(skipRes.blocked, false);
      assert.equal(skipRes.skipped, true);

      const commitDeny = dispatchHookEvent('PreToolUse', {
        conversationId: 'conv-main-1',
        workspaceRoot: wsDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "test"' } },
      }, { dataDir, settings });
      assert.equal(commitDeny.decision, 'deny');

      // PowerShell 5.1 trailing backslash, wrapped shells with inner quotes, combined flags, and $(...) subexpressions
      for (const trickyCmd of [
        'cd "C:\\repo\\"; git commit -m "hi"',
        'git commit -m "--help"',
        'git commit -am "--dry-run"',
        'Write-Output $(git commit -m "x")',
        'Write-Output "$(git commit -m x)"',
        'pwsh -Command \'git commit -m "hello world"\'',
        'bash -c \'git commit -m "hello world"\'',
      ]) {
        const res = dispatchHookEvent('PreToolUse', {
          conversationId: 'conv-main-1',
          workspaceRoot: wsDir,
          toolCall: { name: 'run_command', args: { CommandLine: trickyCmd } },
        }, { dataDir, settings });
        assert.equal(res.decision, 'deny', `must block tricky commit: ${trickyCmd}`);
      }

      // Read-only TianGong blueprint lock coexistence
      mkdirSync(join(wsDir, '.tiangong'), { recursive: true });
      writeFileSync(join(wsDir, '.tiangong', 'swarm-blueprint.json'), JSON.stringify({
        id: 'bp-coexist-1',
        kind: 'engineering',
        status: 'in_progress',
        runtime: { coordinatorWriteLocked: true },
      }), 'utf8');

      const lockDeny = evaluateDragonCoordinatorLockGate({
        payload: { conversationId: 'conv-other', workspaceRoot: wsDir },
        args: { CommandLine: 'node dist/catdragon-cli.mjs dispatch --contract c.json' },
        effectiveCtx: { dataDir, settings },
      });
      assert.equal(lockDeny?.decision, 'deny');
      assert.match(lockDeny?.reason || '', /龙骑士写锁礼让/);

      const readOnlyAllow = evaluateDragonCoordinatorLockGate({
        payload: { conversationId: 'conv-other', workspaceRoot: wsDir },
        args: { CommandLine: 'node dist/catdragon-cli.mjs status --json' },
        effectiveCtx: { dataDir, settings },
      });
      assert.equal(readOnlyAllow, null);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe('Dragon Rider live Sidecar HTTP + RPC + built CLI', () => {
  test('live sidecar serves authenticated /health, /rpc (state/settings/trust/runs/diagnostics), and stops cleanly', async () => {
    const dataDir = makeTempDir('dr-sidecar-');
    const wsDir = makeTempDir('dr-sidecar-ws-');
    const sidecar = await startSidecar({
      dataDir,
      pluginRoot: REPO_ROOT,
      enableCdp: false,
      watchSettings: false,
      registerSignals: false,
    });
    try {
      const baseUrl = `http://${sidecar.host}:${sidecar.port}`;
      const unauth = await fetch(`${baseUrl}/health`);
      assert.equal(unauth.status, 401);

      const authHeaders = {
        Authorization: `Bearer ${sidecar.token}`,
        'Content-Type': 'application/json',
      };

      const healthRes = await fetch(`${baseUrl}/health`, { headers: authHeaders });
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.id, SIDECAR_ID);

      const callRpc = async (method, params = {}) => {
        const resp = await fetch(`${baseUrl}/rpc`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ method, params }),
        });
        assert.equal(resp.status, 200);
        const body = await resp.json();
        assert.equal(body.ok, true);
        return body.result;
      };

      const state = await callRpc('panel.getState');
      assert.equal(state.plugin.id, 'dragon-rider');
      assert.equal(state.plugin.displayName, '龙骑士');
      assert.equal(state.runsSummary.cleanupPending, 0);
      assert.equal(state.settings.modules.catRideDragon.defaultWorkspaceMode, DEFAULT_SETTINGS.modules.catRideDragon.defaultWorkspaceMode);

      const saved = await callRpc('panel.saveSettings', {
        settings: { modules: { catRideDragon: { maxRounds: 5, defaultReviewer: 'dual' } } },
      });
      assert.equal(saved.settings.modules.catRideDragon.maxRounds, 5);
      assert.equal(saved.settings.modules.catRideDragon.defaultReviewer, 'dual');

      const trusted = await callRpc('panel.trustWorkspace', {
        workspace: wsDir,
        note: 'standalone test',
        revoke: false,
      });
      assert.equal(trusted.ok, true);
      assert.equal(trusted.trusted, true);
      assert.equal(trusted.trustedWorkspaces.length, 1);
      assert.ok(trusted.trustedWorkspaces[0].workspace, 'trusted workspace display path must be populated');
      assert.ok(trusted.trustedWorkspaces[0].trustedAt, 'trustedAt ISO timestamp must be populated');

      const runs = await callRpc('panel.catRideDragonRuns', { summaryOnly: true, limit: 20 });
      assert.equal(runs.ok, true);
      assert.equal(runs.summary.total, 0);

      const diag = await callRpc('panel.exportDiagnostics');
      assert.equal(diag.ok, true);
      assert.equal(diag.plugin.id, 'dragon-rider');
      assert.equal(diag.trustedWorkspaceCount, 1);

      // Revoke by wsHash (the exact path used by UI revoke button)
      const revoked = await callRpc('panel.trustWorkspace', { wsHash: trusted.wsHash, revoke: true });
      assert.equal(revoked.ok, true);
      assert.equal(revoked.trusted, false);
      assert.equal(revoked.trustedWorkspaces.length, 0);
    } finally {
      await sidecar.shutdown();
      assert.equal(existsSync(sidecar.runtimeFilePath), false);
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('built dist/catdragon-cli.mjs and dist/hook-dispatch.mjs execute end-to-end as real binaries', () => {
    const cliRun = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'dist', 'catdragon-cli.mjs'), 'intent', '--instruction', '猫猫先攻坚，龙娘负责审核，修两轮没解决交给龙娘', '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const parsedIntent = JSON.parse(cliRun.stdout);
    assert.equal(parsedIntent.ok, true);
    assert.equal(parsedIntent.plan.executor, 'gemini');
    assert.equal(parsedIntent.plan.reviewer, 'gpt');

    const hookRun = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'dist', 'hook-dispatch.mjs'), 'PreToolUse'],
      {
        input: JSON.stringify({
          conversationId: 'conv-live-check',
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
        }),
        encoding: 'utf8',
      }
    );
    assert.equal(hookRun.status, 0, hookRun.stderr);
    assert.deepEqual(JSON.parse(hookRun.stdout), { decision: 'allow' });
  });
});
